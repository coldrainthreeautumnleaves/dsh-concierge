/**
 * dsh-concierge-routing — 本地网关路由（宿主半边）。
 *
 * 这个插件只做一件事：把本机几个网关（magpie / CCR）的状态和模型列表
 * 端出来，让 Claude Code 能选一个用。界面本身挂在维护中心的一个标签页里，
 * 通过 window.__dshConcierge.registerTab 注册，不在这个插件里画。
 *
 * 现在有：网关探测、模型列表、切换、测试框，以及把 Claude Code 接进
 * DSH 聊天框的适配器（走 llm 服务，选 claude-code 那个 provider）。
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { ClaudeCodeAdapter, PROVIDER_ID } from './adapter.js'
import { poolStatus, dropAll } from './cli-session.js'

export const name = 'dsh-concierge-routing'

// webServer 暴露 HTTP 路由；llm 用来注册 Claude Code 适配器。
export const inject = ['webServer', 'llm']

const ROUTE = '/dsh-concierge-routing'

// 本机网关。端口只写在这一处 —— 探测、列模型、切换都读这张表，
// 加一个网关只改这里。
//
// enabled 是「用户想不想看到它」，存在配置里，默认跟着表里的值走。
// 关掉的网关不探测、不列模型、不出现在界面上 —— 装都没装的软件不该
// 在列表里永远灰着一条。
const LOCAL_GATEWAYS = [
  { id: 'magpie', name: 'Magpie', base: 'http://127.0.0.1:3425', enabled: true },
  { id: 'ccr', name: 'Claude Code Router', base: 'http://127.0.0.1:3456', enabled: false },
]

// 开关存这里。放 ~/.dsh 下，和插件其他数据同一处。
const SETTINGS_PATH = path.join(homedir(), '.dsh', 'dsh-concierge-routing.json')
// 探测超时。本机端口，800ms 足够；再久就是没开，没必要等。
const PROBE_TIMEOUT_MS = 800

// magpie 的 CLI。切换模型走它自己的命令，不由我们去改 settings.json ——
// 那个文件里还有 token、上下文上限这些字段，我们不该有写入权。
const MAGPIE_EXE = path.join(homedir(), 'AppData', 'Local', 'Programs', 'magpie', 'magpie.com')

const SWITCH_TIMEOUT_MS = 30_000

function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

/* 读开关。文件不在、读坏了、字段不对，一律退回表里的默认值 ——
 * 配置坏了不该让整块界面打不开。 */
async function readSettings() {
  let stored = {}
  try {
    stored = JSON.parse(await readFile(SETTINGS_PATH, 'utf8'))
  } catch {
    stored = {}
  }
  const toggles = stored && typeof stored.gateways === 'object' && stored.gateways ? stored.gateways : {}
  return {
    gateways: LOCAL_GATEWAYS.map((gw) => ({
      ...gw,
      enabled: typeof toggles[gw.id] === 'boolean' ? toggles[gw.id] : gw.enabled,
    })),
    // 会话复用默认关：它会把「每句独立」变成「一段有记忆的对话」。
    resume: stored && stored.resume === true,
  }
}

/* 网关最近一次探测到的模型，给 Claude Code 适配器当模型列表用。
 *
 * 没缓存就现探一次：DSH 可能在插件刚起来、还没人打开路由标签页的时候就来问
 * 模型列表，那时候缓存是空的。空列表等于「这个 provider 没有模型」，选择器
 * 里就什么都不显示。
 *
 * 探测失败（网关没开）就返回空数组 —— 那时候确实没有模型可列，报错也没用。 */
let cachedModels = []
let cacheAt = 0

const MODEL_CACHE_TTL_MS = 60 * 1000

async function modelsForAdapter() {
  if (cachedModels.length > 0 && Date.now() - cacheAt < MODEL_CACHE_TTL_MS) {
    return cachedModels
  }
  try {
    const settings = await readSettings()
    const active = settings.gateways.filter((gw) => gw.enabled)
    const gateways = await Promise.all(active.map(probeGateway))
    cachedModels = gateways.flatMap((gw) => (gw.up ? (gw.models || []) : []))
    cacheAt = Date.now()
  } catch {
    /* 探不到就保持原样，别把已有缓存冲掉 */
  }
  return cachedModels
}

async function writeSettings(settings) {  const payload = {
    gateways: Object.fromEntries(settings.gateways.map((gw) => [gw.id, Boolean(gw.enabled)])),
    resume: settings.resume === true,
  }
  await writeFile(SETTINGS_PATH, JSON.stringify(payload, null, 2), 'utf8')
  return payload
}

function sendJson(response, payload, status = 200) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(payload))
}

/* 探一个网关：在不在，以及它有哪些模型。
 *
 * 用 /v1/models 当探针 —— 它同时是 OpenAI 兼容口，也是模型列表的来源。
 * 一次请求回答两个问题，不用后面再补一次。
 *
 * 只留我们真的会用的字段：id（调用时要用的）、显示名、上下文长度。
 * 网关还会回 pricing、modalities 之类，现在没用，不往界面上搬。 */
async function probeGateway(gateway) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    const response = await fetch(gateway.base + '/v1/models', { signal: controller.signal })
    if (!response.ok) {
      return {
        id: gateway.id,
        name: gateway.name,
        base: gateway.base,
        up: false,
        status: response.status,
        models: [],
      }
    }
    let models = []
    try {
      const payload = await response.json()
      const rows = payload && Array.isArray(payload.data) ? payload.data : []
      models = rows
        .filter((row) => row && typeof row.id === 'string' && row.id)
        .map((row) => ({
          id: row.id,
          // 名字优先用 magpie_label。
          //
          // magpie 自己的界面显示的就是这个字段（形如「DeepSeek V4.1 Flash · codeflow」），
          // 用户在那边看到什么，在这里就应该看到什么 —— 同一个模型在两处两个
          // 名字，会让人以为是两个不同的东西。display_name 没有渠道后缀，只在
          // 没有 label 时兜底。
          label: String(row.magpie_label || row.display_name || row.id),
          // 上下文长度两个字段都有，取到哪个算哪个。
          contextLength: Number(row.context_length || row.context_window) || 0,
          ownedBy: String(row.owned_by || ''),
        }))
    } catch {
      // 网关活着但回的不是 JSON：仍然算在线，只是没有模型可列。
      models = []
    }
    return {
      id: gateway.id,
      name: gateway.name,
      base: gateway.base,
      up: true,
      status: response.status,
      models,
    }
  } catch (error) {
    return {
      id: gateway.id,
      name: gateway.name,
      base: gateway.base,
      up: false,
      error: messageOf(error),
      models: [],
    }
  } finally {
    clearTimeout(timer)
  }
}

/* 调 magpie 的 CLI。用 execFile 而不是 exec：参数走数组，不经过 shell，
 * 模型 id 里就算带了引号或分号也只会当成普通字符串传过去。
 *
 * 可以传 cwd / timeout —— 测试会话要跑在自己的目录里、给的等待也更长。 */
function runMagpieCli(args, options = {}) {
  return new Promise((resolve) => {
    if (!existsSync(MAGPIE_EXE)) {
      resolve({ ok: false, error: '没找到 magpie（magpie.com）' })
      return
    }
    execFile(MAGPIE_EXE, args, {
      timeout: options.timeout || SWITCH_TIMEOUT_MS,
      cwd: options.cwd,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || '').trim() || String(error.message || '').trim()
        resolve({ ok: false, error: detail || 'magpie 命令失败', stdout: String(stdout || '') })
        return
      }
      resolve({ ok: true, output: String(stdout || '').trim() })
    })
  })
}

// 模型 id 的合法形状。网关回什么我们都不该直接往命令行里塞，
// 这一层是形状检查，不是安全边界（真正的边界是 execFile 不经过 shell）。
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9/_.:-]{0,160}$/

async function switchClaudeModel(gatewayId, model) {
  if (gatewayId !== 'magpie') {
    return { ok: false, error: '只有 magpie 能从这里切；' + gatewayId + ' 还没有对应的写入口' }
  }
  if (typeof model !== 'string' || !MODEL_ID_RE.test(model)) {
    return { ok: false, error: '模型 id 形状不对' }
  }
  return runMagpieCli(['claude', model])
}

/* 读 Claude Code 现在用的是哪个模型。
 *
 * 问的是 `magpie claude model`，它只回一行：
 *   Claude Code model codeflow-2/…/DeepSeek-V4.1-Flash[1m]
 *
 * 末尾的 [1m] 是 magpie 加的上下文后缀，不是模型 id 的一部分 ——
 * 不去掉的话跟 /v1/models 给的 id 对不上，界面标不出「正在用」。
 * 没设过模型时它回的是 Claude 自己的名字（sonnet / opus 之类），
 * 那种情况同样去掉后缀，对不上任何网关模型就是没人选中。 */
const CURRENT_MODEL_RE = /^Claude Code model (\S+)/

/* 测试会话的工作目录。
 *
 * 走的是完整的 Claude Code，工具全开着 —— 它在哪个目录，就能读写哪个目录。
 * 所以给一个专属的空目录，工具照常能用，碰不到用户的任何项目。 */
const SANDBOX_DIR = path.join(homedir(), '.dsh', 'dsh-concierge-routing', 'sandbox')

// 测试会话的等待上限。带工具调用会比纯聊天慢不少，给足。
const TEST_TIMEOUT_MS = 180_000

/* 会话复用。
 *
 * 一次调用四秒，其中一点八秒是进程启动和会话初始化 —— 每问一句都重新付一次。
 * `--resume <session-id>` 接上上一轮，那部分就不用再付了。
 *
 * 但复用不是纯粹的提速：接上会话意味着前一句的内容进了上下文，测试框就从一个
 * 「每句独立」的试验台变成一段有记忆的对话。这会让「测这个模型现在回什么」
 * 变成「测这个模型在这个上下文里回什么」。所以它是开关，默认关。
 *
 * 只记内存，不落盘：进程重启就没了，不会在几天后接上一段用户早忘了的对话。
 * 换模型时也清掉 —— 拿 A 的上下文去问 B，比不复用更容易误导。 */
let liveSession = { model: '', sessionId: '' }

function forgetSession() {
  liveSession = { model: '', sessionId: '' }
}

/* 流式跑一句测试。
 *
 * 和直连那条同一个命令，多两个参数：
 *   --output-format stream-json  每行一个 JSON 事件，能边跑边读
 *   --verbose                    不加它 stream-json 什么都不吐
 *
 * 为什么要流式：一次调用 4 秒上下，其中模型只想 0.7 秒，1.8 秒花在进程启动和
 * 会话初始化上。等整段结束再显示，用户看到的是一次 4 秒的白等；边跑边吐，
 * 初始化一完成就能先给一句「已连接」，剩下的时间有东西可看。
 *
 * 事件长这样（节选）：
 *   {"type":"system","subtype":"init","session_id":"…"}
 *   {"type":"assistant","message":{"content":[{"type":"text","text":"可以"}]}}
 *   {"type":"result","usage":{…},"total_cost_usd":…}
 *
 * 一次回答可能拆成好几个 assistant 事件（思考、正文、工具前后各一段），
 * 所以要把 text 拼起来，而不是只取最后一段。
 *
 * options.resume 为真且上一轮留下了同模型的会话 id 时，接上那一段：省掉初始化的
 * 一点八秒，代价是上一句进了这一句的上下文。 */
function streamTestChat(model, message, onEvent, options = {}) {
  return new Promise((resolve) => {
    if (typeof model !== 'string' || !MODEL_ID_RE.test(model)) {
      resolve({ ok: false, error: '模型 id 形状不对' })
      return
    }
    if (typeof message !== 'string' || !message.trim()) {
      resolve({ ok: false, error: '没有内容' })
      return
    }
    if (!existsSync(MAGPIE_EXE)) {
      resolve({ ok: false, error: '没找到 magpie（magpie.com）' })
      return
    }

    // 换模型就不能接旧会话 —— 拿 A 的上下文去问 B，比不复用更容易误导。
    const canResume = Boolean(
      options.resume
      && liveSession.sessionId
      && liveSession.model === model,
    )

    const started = Date.now()
    const args = ['claude', 'run', '-p', message, '--model', model, '--output-format', 'stream-json', '--verbose']
    if (canResume) args.push('--resume', liveSession.sessionId)
    const child = spawn(MAGPIE_EXE, args, {
      cwd: SANDBOX_DIR,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    // 用户关掉页面或点了停止：立刻杀掉子进程。
    // 不杀的话进程还在跑、模型还在烧 token，而界面上已经什么都没有了 ——
    // 用户看到的就是「点了没反应」。
    if (options.signal) {
      const onAbort = () => {
        try { child.kill() } catch { /* 已经退了 */ }
      }
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }

    let buffer = ''
    let text = ''
    let usage = null
    let sessionId = ''
    let stderr = ''
    // result 帧里带回来的失败说明。优先于 stderr —— 那是 CLI 自己写的，
    // 比进程退出时残留的调试输出准确得多。
    let resultError = ''
    let settled = false
    let timer = null

    const finish = (payload) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(payload)
    }

    const emit = (event) => {
      try {
        onEvent(event)
      } catch {
        /* 界面那边出错不该影响这条流 */
      }
    }

    const handleLine = (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let event = null
      try {
        event = JSON.parse(trimmed)
      } catch {
        return
      }
      if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
        sessionId = event.session_id
        emit({ kind: 'ready', sessionId, model: event.model || '' })
        return
      }
      if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
        for (const block of event.message.content) {
          if (!block) continue
          if (block.type === 'text' && typeof block.text === 'string' && block.text) {
            text += block.text
            emit({ kind: 'delta', text: block.text })
            continue
          }
          // 工具调用也要显示出来。这个框存在的意义就是「看见命令框里发生了什么」，
          // 只显示文字的话，Claude 跑了一堆 Bash/Read 用户完全不知道。
          if (block.type === 'tool_use' && block.name) {
            emit({ kind: 'tool', name: String(block.name) })
          }
        }
        return
      }
      if (event.type === 'result') {
        if (event.usage) usage = event.usage
        if (typeof event.total_cost_usd === 'number') {
          usage = { ...(usage || {}), cost: event.total_cost_usd }
        }
        if (event.session_id) sessionId = event.session_id
        // 失败原因优先取这里。
        //
        // CLI 在上游出错时仍然发 subtype:"success"，只在 is_error 上标 true，
        // 真正的说明在 result 字段里。以前不读它，退出码是 0、stderr 是空的，
        // 界面上就只剩一句「没有输出」—— 明明有原因，却什么也看不到。
        if (event.is_error === true || (event.subtype && event.subtype !== 'success')) {
          const why = typeof event.result === 'string' ? event.result.trim() : ''
          resultError = why
            || ('CLI 报了失败但没给原因（subtype=' + String(event.subtype) + '）')
        }
        emit({ kind: 'result', usage })
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let at = buffer.indexOf('\n')
      while (at >= 0) {
        handleLine(buffer.slice(0, at))
        buffer = buffer.slice(at + 1)
        at = buffer.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
      if (stderr.length > 32 * 1024) stderr = stderr.slice(-32 * 1024)
    })

    timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经退了 */ }
      finish({ ok: false, error: '超时了（' + Math.round(TEST_TIMEOUT_MS / 1000) + ' 秒）', elapsed: Date.now() - started })
    }, TEST_TIMEOUT_MS)

    child.on('error', (error) => {
      finish({ ok: false, error: messageOf(error), elapsed: Date.now() - started })
    })

    child.on('close', (code) => {
      if (buffer.trim()) handleLine(buffer)
      const elapsed = Date.now() - started
      if (text.trim()) {
        // 留着这一轮的会话 id，下一句接得上。只留同模型的。
        if (sessionId) liveSession = { model, sessionId }
        finish({ ok: true, reply: text.trim(), elapsed, usage, sessionId, resumed: canResume })
        return
      }
      // 没有正文就失败 —— stderr 里通常是能看懂的原因，优先用它。
      // 会话 id 也一并作废：下一句从新会话开始，不要接一条已经坏掉的。
      if (canResume) forgetSession()
      // 顺序：CLI 自己写的失败说明 → stderr → 退出码。
      const detail = String(resultError || stderr || '').trim()
      finish({
        ok: false,
        error: detail || ('没有输出（退出码 ' + code + '）'),
        elapsed,
      })
    })
  })
}

async function readCurrentModel() {
  const result = await runMagpieCli(['claude', 'model'])
  if (!result.ok) return { ok: false, error: result.error, model: '' }
  const line = String(result.output || '').trim()
  const match = CURRENT_MODEL_RE.exec(line)
  if (!match) return { ok: true, model: '' }
  return { ok: true, model: match[1].replace(/\[[^\]]*\]$/, '') }
}

export function apply(ctx) {
  /* 把 Claude Code 注册成 DSH 的一个模型提供方。
   *
   * 注册之后 DSH 的模型选择器里会多一个 claude-code，选它就走 Claude Code
   * 通道 —— 这是唯一能用到 Claude 系模型的路（直连网关会 403）。
   *
   * 模型列表从网关那拿：网关说有哪些 Claude 模型，这里就列哪些。
   * 拿不到就留空，DSH 那边会显示「没有模型」。 */
  try {
    const adapter = new ClaudeCodeAdapter(() => modelsForAdapter())
    ctx.llm.registerAdapter([PROVIDER_ID], adapter)
    // 插件卸载时把常驻会话一起收掉，别留孤儿进程。
    ctx.effect(() => () => dropAll(), 'dsh-concierge-routing: resident sessions')

    /* Claude 调用的工具，DSH 不要重跑。
     *
     * adapter 会把 Claude 的 tool_use 转成 DSH 的 tool-call 块，好让会话里
     * 留下一份可审计的记录。但 DSH 看到 tool-call 就会去执行它，而 Claude
     * Code 那边**已经执行过了**（MCP 工具由 SDK 自己调，结果也回到它手上）。
     * 不拦的话每个工具都跑两遍。
     *
     * 拦法是用 waterfall 返回 cancel + 一条说明：执行不跑，但 tool/result
     * 照常落进会话，模型和历史里都能看到「它调过这个工具」。
     * 只拦我们这一路 provider 的调用，别的模型不受影响。 */
    if (typeof ctx.on === 'function') {
      ctx.on('tools/pre-execute', (exec, next) => {
        // 判据是这一轮用的 provider。Agent 上没有直接的 provider 字段，
        // 但 agent.model.current() 会给出当前这一步的选择。
        let provider
        try {
          const choice = exec && exec.agent && exec.agent.model && typeof exec.agent.model.current === 'function'
            ? exec.agent.model.current()
            : undefined
          provider = choice && choice.provider
        } catch { /* 拿不到就当成别人的调用，照常执行 */ }
        if (provider !== PROVIDER_ID) return next()
        return {
          kind: 'cancel',
          reason: '这一步由 Claude Code 自己执行，结果已经回到模型手上，DSH 只记录不重跑。',
        }
      })
    }
  } catch (error) {
    // 注册失败不该让整个插件起不来 —— 网关那些功能还是能用的。
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[dsh-concierge-routing] Claude Code 适配器注册失败：' + messageOf(error))
    }
  }

  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE}/gateways`,
      handler: async (request, response) => {
        try {
          const settings = await readSettings()
          // 关掉的网关不探测 —— 用户说不想看，就别为它花那 800ms。
          const active = settings.gateways.filter((gw) => gw.enabled)
          const gateways = await Promise.all(active.map(probeGateway))
          // 顺手把模型缓存给适配器 —— 它列模型时读这一份。
          cachedModels = gateways.flatMap((gw) => (gw.up ? (gw.models || []) : []))
          cacheAt = Date.now()
          // 当前模型跟网关探测并行跑：两者互不依赖，串起来白等一个 CLI 进程。
          const current = await readCurrentModel()
          sendJson(response, {
            ok: true,
            checkedAt: Date.now(),
            gateways,
            current,
            // 把完整开关表也带上：界面要靠它画「想用哪个」那一排。
            toggles: settings.gateways.map((gw) => ({
              id: gw.id,
              name: gw.name,
              enabled: gw.enabled,
            })),
            upCount: gateways.filter((gw) => gw.up).length,
            modelCount: gateways.reduce((sum, gw) => sum + gw.models.length, 0),
            resume: settings.resume === true,
          })
        } catch (error) {
          sendJson(response, { ok: false, error: messageOf(error) }, 500)
        }
      },
    }),
    'dsh-concierge-routing: gateways route',
  )

  // 切换：选一个模型交给 magpie 写进 Claude Code 的配置。
  // 我们不碰 settings.json —— 那个文件里还有 token 和上下文上限。
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE}/switch`,
      handler: (request, response) => {
        if (String(request.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(response, { ok: false, error: '只接受 POST' }, 405)
          return
        }
        let body = ''
        request.setEncoding('utf8')
        request.on('data', (chunk) => {
          if (body.length < 8 * 1024) body += chunk
        })
        request.on('end', async () => {
          let payload = null
          try {
            payload = JSON.parse(body || '{}')
          } catch {
            sendJson(response, { ok: false, error: '请求体不是 JSON' }, 400)
            return
          }
          try {
            const result = await switchClaudeModel(
              String(payload.gateway || ''),
              String(payload.model || ''),
            )
            sendJson(response, result, result.ok ? 200 : 400)
          } catch (error) {
            sendJson(response, { ok: false, error: messageOf(error) }, 500)
          }
        })
      },
    }),
    'dsh-concierge-routing: switch route',
  )

  // 开关：想用哪个网关就开哪个。关掉的不探测、不显示。
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE}/toggles`,
      handler: (request, response) => {
        if (String(request.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(response, { ok: false, error: '只接受 POST' }, 405)
          return
        }
        let body = ''
        request.setEncoding('utf8')
        request.on('data', (chunk) => {
          if (body.length < 8 * 1024) body += chunk
        })
        request.on('end', async () => {
          let payload = null
          try {
            payload = JSON.parse(body || '{}')
          } catch {
            sendJson(response, { ok: false, error: '请求体不是 JSON' }, 400)
            return
          }
          try {
            const settings = await readSettings()
            const id = String(payload.id || '')
            const target = settings.gateways.find((gw) => gw.id === id)
            if (!target) {
              sendJson(response, { ok: false, error: '没有这个网关：' + id }, 404)
              return
            }
            target.enabled = Boolean(payload.enabled)
            const saved = await writeSettings(settings)
            sendJson(response, { ok: true, toggles: saved.gateways })
          } catch (error) {
            sendJson(response, { ok: false, error: messageOf(error) }, 500)
          }
        })
      },
    }),
    'dsh-concierge-routing: toggles route',
  )

  // 会话复用的开关。关着就是「每句独立」，开着才接上一句。
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE}/resume`,
      handler: (request, response) => {
        if (String(request.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(response, { ok: false, error: '只接受 POST' }, 405)
          return
        }
        let body = ''
        request.setEncoding('utf8')
        request.on('data', (chunk) => {
          if (body.length < 8 * 1024) body += chunk
        })
        request.on('end', async () => {
          let payload = null
          try {
            payload = JSON.parse(body || '{}')
          } catch {
            sendJson(response, { ok: false, error: '请求体不是 JSON' }, 400)
            return
          }
          try {
            const settings = await readSettings()
            settings.resume = payload.enabled === true
            // 关掉就把手上那段会话忘掉，免得再打开时接上一段早就断了的对话。
            if (!settings.resume) forgetSession()
            await writeSettings(settings)
            sendJson(response, { ok: true, resume: settings.resume })
          } catch (error) {
            sendJson(response, { ok: false, error: messageOf(error) }, 500)
          }
        })
      },
    }),
    'dsh-concierge-routing: resume route',
  )

  // 测试：发一句话给选中的模型，走 Claude Code 命令，在一个空目录里跑。
  // 流式：边跑边把事件写给浏览器，第一段文字出来得比整段返回早。
  ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE}/test`,
      handler: (request, response) => {
        if (String(request.method || 'GET').toUpperCase() !== 'POST') {
          sendJson(response, { ok: false, error: '只接受 POST' }, 405)
          return
        }
        let body = ''
        request.setEncoding('utf8')
        request.on('data', (chunk) => {
          if (body.length < 16 * 1024) body += chunk
        })
        request.on('end', () => {
          let payload = null
          try {
            payload = JSON.parse(body || '{}')
          } catch {
            sendJson(response, { ok: false, error: '请求体不是 JSON' }, 400)
            return
          }

          // SSE：一行一个事件，客户端边读边画。
          response.statusCode = 200
          response.setHeader('content-type', 'text/event-stream; charset=utf-8')
          response.setHeader('cache-control', 'no-store')
          response.setHeader('connection', 'keep-alive')
          response.setHeader('x-accel-buffering', 'no')

          let closed = false
          let abortTest = null
          const send = (event) => {
            if (closed) return
            response.write('data: ' + JSON.stringify(event) + '\n\n')
          }
          // 只认 response 自己关了 —— request 的 close 在正常收完请求体之后
          // 也会触发，绑在它上面会把整条流提前掐掉。
          //
          // 关掉之后要把底下那个 Claude Code 会话也停掉：只置 closed 的话
          // 事件不再往前送，但进程还在跑、模型还在烧 token，用户看到的却是
          // 「点了一下没反应」。
          response.on('close', () => {
            closed = true
            if (typeof abortTest === 'function') abortTest()
          })

          // 这一轮的中断入口。streamTestChat 拿到它之后会在 signal 触发时
          // 杀掉子进程。
          const controller = new AbortController()
          abortTest = () => {
            try { controller.abort() } catch { /* 已经结束 */ }
          }

          mkdir(SANDBOX_DIR, { recursive: true })
            .then(() => streamTestChat(
              String(payload.model || ''),
              String(payload.message || ''),
              send,
              { resume: payload.resume === true, signal: controller.signal },
            ))
            .then((result) => {
              send(result.ok
                ? { kind: 'done', elapsed: result.elapsed, usage: result.usage, resumed: result.resumed === true }
                : { kind: 'error', error: result.error, elapsed: result.elapsed })
            })
            .catch((error) => {
              send({ kind: 'error', error: messageOf(error) })
            })
            .finally(() => {
              if (!closed) {
                closed = true
                response.end()
              }
            })
        })
      },
    }),
    'dsh-concierge-routing: test route',
  )
}
