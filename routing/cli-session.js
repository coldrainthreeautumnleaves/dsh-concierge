// 直接和 `claude` 命令行通信的常驻会话。
//
// 为什么不用 Agent SDK：SDK 就是给 `claude -p` 套的一层壳，但它把事件过滤了
// 一遍 —— 拿不到 control 帧、hook 事件、后台任务状态，出问题只能猜。直接用
// 命令行，每一帧都看得见。另外省掉 102 个 npm 依赖。
//
// 协议：stdin 一行一个 JSON 喂用户消息，stdout 一行一个 JSON 出事件。
// 进程不结束，所以是常驻的。
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

// 测试会话的工作目录。工具全开着，但碰不到用户的任何项目。
//
// **这个目录必须稳定，不能每次换。**
//
// Claude 的提示词缓存是按「机器 + 目录」隔离的：系统提示里嵌了目录路径，
// 对话开头也带着 cwd。换一个目录就是换一个前缀，缓存一条也命中不了。
//
// 实测（同一个模型，同一句话）：
//   随机临时目录，第 1 轮   首字 64783ms   缓存读 0
//   固定目录，第 2 轮       首字  2906ms   缓存读 23509
//   固定目录，第 3 轮       首字  2909ms   缓存读 23697
//
// 那 60 多秒是冷启动在写缓存，不是模型慢。所以别用临时目录测性能 ——
// 测出来的是冷启动，不是用户实际会遇到的等待。
export const SANDBOX_DIR = path.join(homedir(), '.dsh', 'dsh-concierge-routing', 'sandbox')

// 一轮最多挂多久。没有它，上游一挂起就是永久等待。
const TURN_TIMEOUT_MS = 30 * 60 * 1000
// 工具执行中给两倍时间 —— 跑构建、跑测试的时候没输出是正常的。
const TOOL_ACTIVITY_FACTOR = 2
// 空闲多久回收
const IDLE_TIMEOUT_MS = 30 * 60 * 1000

/* 找启动器。
 *
 * **必须优先走 magpie 的 `claude run`，不能直接跑 claude.exe。**
 *
 * 这是踩了很久才定位到的：直接 spawn claude.exe 时，Claude 模型一律回
 * 403 upstream_error，而同一台机器上用命令框（magpie claude run）是通的。
 * 差别就在这一层包装 —— magpie 启动时会把网关地址、鉴权方式这些东西
 * 布置好，直接跑就没有。
 *
 * 返回值统一成「命令 + 前置参数」，调用方拼上自己的参数即可。
 * 没有 magpie 时退回直接跑 claude，那种情况下只能靠 ~/.claude/settings.json
 * 里的配置，能不能通取决于用户环境。
 */
export function findLauncher() {
  const magpie = process.platform === 'win32'
    ? path.join(homedir(), 'AppData', 'Local', 'Programs', 'magpie', 'magpie.com')
    : path.join(homedir(), '.local', 'bin', 'magpie')
  if (existsSync(magpie)) return { command: magpie, baseArgs: ['claude', 'run'], via: 'magpie' }
  return { command: findClaude(), baseArgs: [], via: 'direct' }
}

/* 找 claude 可执行文件。
 *
 * 优先用插件自带的那个（SDK 包里那份二进制），找不到再看 PATH。
 * 顺序有讲究：自带那份版本固定，不会被用户升级 CLI 弄坏。 */
export function findClaude() {
  const candidates = [
    // 插件自带的
    path.join(import.meta.dirname || '', '..', 'node_modules', '@anthropic-ai',
      'claude-agent-sdk-win32-x64', 'claude.exe'),
    path.join(import.meta.dirname || '', '..', 'node_modules', '@anthropic-ai',
      'claude-agent-sdk-linux-x64', 'claude'),
    path.join(import.meta.dirname || '', '..', 'node_modules', '@anthropic-ai',
      'claude-agent-sdk-darwin-arm64', 'claude'),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  // 退回到 PATH 里的 claude（Windows 要 .exe）
  return process.platform === 'win32' ? 'claude.exe' : 'claude'
}

/* 一个常驻会话。
 *
 * 输入用队列喂给 stdin，进程就一直活着 —— 这是「热会话第二轮 1 秒」的来源，
 * 因为 CLI 的初始化（约 1 秒）和系统提示缓存（约 20k token）都不用重来。 */
class CliSession {
  constructor(model, cwd) {
    this.model = model
    // 必须兜底。DSH 不一定传 cwd —— 不给的话这里是 undefined，
    // 后面 mkdir(undefined) 直接抛，spawn 也会退回到 DSH 自己的目录，
    // 那意味着 Claude 的工具能碰到插件的源码。
    this.cwd = cwd || SANDBOX_DIR
    this.child = null
    this.ready = null
    this.closed = false
    this.lastUsed = Date.now()
    this.sessionId = ''
    this.pending = null
    this.turnSeq = 0
    this.lastEventAt = Date.now()
    this.toolActive = false
    this.stderr = ''
    this.stray = ''
    // 每轮的工具桥。CLI 启动时读一次 mcp 配置，所以工具集变了要重建进程。
    this.toolsKey = ''
    this.mcpConfig = null
    this.systemPrompt = ''
    // 工具桥跟着会话走。CLI 进程活着就一直连着它，所以不能在每轮结束时关掉。
    this.bridge = null
  }

  /* 起进程。第一次 ask 时调，之后复用。 */
  async start() {
    if (this.child) return
    if (this.ready) return this.ready

    this.ready = (async () => {
      try {
        await mkdir(this.cwd, { recursive: true })
      } catch { /* 建不了就让 CLI 自己报 */ }

      const args = [
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        // --verbose 不能省。
        //
        // 少了它 CLI 直接退出（退出码 1），stderr 写的是
        //   "When using --print, --output-format=stream-json requires --verbose"
        // 看起来像「启动失败」，实际只是漏了一个开关。它不是「多说点话」的意思，
        // 是 stream-json 输出的前提条件。
        '--verbose',
        '--include-partial-messages',
        '--model', this.model,
        '--permission-mode', 'bypassPermissions',
      ]

      // 系统提示：追加到 Claude Code 自己那套后面，而不是替换 ——
      // 替换会丢掉工具说明，它就不能用 Bash/Read 了。
      //
      // snapshot 必须关掉。CLI 默认把第一次请求的系统提示记进会话，之后
      // 每次续接都回放那一份 —— 用户在 Concierge 里改了记忆或提示词，这边
      // 收到的还是旧的，而且不会有任何报错。
      if (this.systemPrompt) {
        args.push('--append-system-prompt', this.systemPrompt)
        args.push('--system-prompt-snapshot', 'off')
      }

      // 工具桥。CLI 只在启动时读一次，所以工具集变了要重建进程。
      if (this.mcpConfig) {
        args.push('--mcp-config', JSON.stringify(this.mcpConfig))
      }

      const launcher = findLauncher()
      const child = spawn(launcher.command, [...launcher.baseArgs, ...args], {
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          // 缓存活一小时。默认五分钟，用户读完一段回答再回来就过期了，
          // 下一轮要把整个前缀重新写一遍 —— 那才是「等十几秒」的主因。
          ENABLE_PROMPT_CACHING_1H: '1',
          // 关掉工具搜索。
          //
          // 开着的话模型要先调一次 ToolSearch 去查工具 schema，然后才真正调
          // 工具 —— 白白多一个来回（实测 600ms 左右），而且这一轮会在
          // ToolSearch 之后直接结束，工具根本没跑到。
          //
          // 我们挂上去的工具本来就都写清楚了参数，不需要它去搜。
          ENABLE_TOOL_SEARCH: 'false',
        },
      })
      this.child = child

      child.on('error', (error) => {
        this.fail(new Error(`启动 claude 失败：${error.message}`))
      })

      child.on('exit', (code, signal) => {
        this.child = null
        this.ready = null
        if (this.closed) return
        const tail = (this.stderr || this.stray || '').trim().slice(-400)
        this.fail(new Error(
          `claude 退出了（code=${code}${signal ? ' signal=' + signal : ''}）`
          + (tail ? `：${tail}` : ''),
        ))
      })

      child.stderr.on('data', (chunk) => {
        this.stderr = (this.stderr + chunk.toString()).slice(-4000)
      })

      // stdout 一行一个 JSON。用 readline 处理半行和换行差异。
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      rl.on('line', (line) => {
        const text = line.trim()
        if (!text) return
        let msg
        try {
          msg = JSON.parse(text)
        } catch {
          // 非 JSON 行留着当错误信息，不静默丢
          this.stray = (this.stray + text + '\n').slice(-2000)
          return
        }
        if (!msg || typeof msg.type !== 'string') {
          this.stray = (this.stray + text + '\n').slice(-2000)
          return
        }
        this.dispatch(msg)
      })
    })()

    return this.ready
  }

  /* 收到一帧。 */
  dispatch(msg) {
    this.lastEventAt = Date.now()

    if (msg.type === 'system' && msg.subtype === 'init') {
      if (msg.session_id) this.sessionId = msg.session_id
      // 初始化完才算真的能用
      this.started = true
    }

    // CLI 发来的控制请求必须回，否则它会一直等。
    //
    // 我们是用 --permission-mode bypassPermissions 起的进程，语义就是
    // 「都允许」，所以这里统一放行。不回的话 CLI 卡在等应答上，
    // 表现和「会话失败」一模一样，很难查。
    if (msg.type === 'control_request') {
      this.answerControl(msg)
      return
    }

    // 迟到的、属于别的轮次的消息：只记时间，不结算、不转发。
    const handler = this.pending
    if (handler) handler(msg)
  }

  /* 回应一个控制请求。 */
  answerControl(msg) {
    const request = msg.request || {}
    const subtype = request.subtype || ''
    const requestId = msg.request_id || ''
    if (!requestId || !this.child) return

    // 工具授权：放行，并把原参数原样带回（CLI 要求 updatedInput 与请求一致）
    const response = subtype === 'can_use_tool'
      ? { behavior: 'allow', updatedInput: request.input }
      : {}

    try {
      this.child.stdin.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      }) + '\n')
    } catch { /* 进程没了就算了 */ }
  }

  /* 把失败帧翻成一句能定位问题的话。
   *
   * 为什么值得费这个劲：CLI 的失败帧经常只有 is_error，result 是空的，
   * subtype 也只是 error_during_execution 这种没信息量的值。那时候界面上
   * 只剩一句「会话失败」，既不知道是上游拒绝、额度用完，还是进程死了。
   * 把能拿到的线索都拼上，下次出问题至少有个方向。 */
  describeFailure(msg) {
    const parts = []
    const text = typeof msg.result === 'string' ? msg.result.trim() : ''
    if (text) parts.push(text)
    const subtype = msg.subtype && msg.subtype !== 'success' ? String(msg.subtype) : ''
    if (subtype && !text.includes(subtype)) parts.push(`[${subtype}]`)
    if (Number(msg.api_error_status) > 0) parts.push(`HTTP ${msg.api_error_status}`)
    if (Number(msg.num_turns) > 0) parts.push(`第 ${msg.num_turns} 轮`)
    if (msg.is_error === true && !text) {
      // 没有正文时才去翻 stderr，那是最后的线索
      const tail = String(this.stderr || '').trim().slice(-300)
      const stray = String(this.stray || '').trim().slice(-200)
      if (tail) parts.push(tail)
      else if (stray) parts.push(stray)
    }
    return parts.length ? parts.join('  ') : 'CLI 报了失败但没给原因'
  }

  /* 让当前这一轮失败。 */
  fail(error) {
    const handler = this.pending
    if (!handler) return
    this.pending = null
    try {
      handler({ type: 'error', error })
    } catch { /* 调用方处理失败不影响这里 */ }
  }

  /* 发一轮。onEvent 收到原始帧，调用方自己转。 */
  async ask(content, onEvent, signal) {
    if (this.closed) throw new Error('会话已经关了')
    this.lastUsed = Date.now()
    this.toolActive = false
    this.lastEventAt = Date.now()
    const turn = (this.turnSeq += 1)

    await this.start()
    if (!this.child) throw new Error('claude 进程没起来')

    // 看门狗在发问之前就武装。之前放在 await 之后，等于从来没跑过。
    const watchdog = setInterval(() => {
      if (this.turnSeq !== turn || !this.pending) return
      const idle = Date.now() - this.lastEventAt
      const limit = this.toolActive ? TURN_TIMEOUT_MS * TOOL_ACTIVITY_FACTOR : TURN_TIMEOUT_MS
      if (idle < limit) return
      clearInterval(watchdog)
      const handler = this.pending
      this.pending = null
      this.interrupt()
      if (handler) {
        try {
          handler({
            type: 'error',
            error: new Error(
              `这一轮超过 ${Math.round(limit / 60000)} 分钟没有任何输出，已中断。`
              + '上游可能已经断开，检查网关状态后重试。',
            ),
          })
        } catch { /* 忽略 */ }
      }
    }, 30_000)
    watchdog.unref?.()

    let result
    try {
      result = await new Promise((resolve) => {
        this.pending = (msg) => {
          if (this.turnSeq !== turn) return
          this.lastEventAt = Date.now()
          if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
            this.toolActive = msg.message.content.some((b) => b && b.type === 'tool_use')
          }
          if (msg.type === 'result') this.toolActive = false
          if (msg.type === 'error') {
            this.pending = null
            resolve({ ok: false, error: msg.error })
            return
          }
          try {
            onEvent(msg)
          } catch { /* 界面出错不影响这一轮 */ }
          if (msg.type === 'result') {
            this.pending = null
            // subtype 是 success 不代表成功。
            //
            // CLI 在上游返回 4xx 时仍然发 subtype:"success"，只在 is_error
            // 上标 true —— 只比 subtype 的话，一次 403 会被当成正常结束，
            // 界面显示「已完成」但一个字都没有。
            const failed = msg.is_error === true || (msg.subtype && msg.subtype !== 'success')
            resolve({
              ok: !failed,
              result: msg,
              // 失败原因要尽量凑全。以前只取 msg.result，它为空时就落到一句
              // 「会话失败」—— 用户看到的是这句话，我们查的时候也是这句话，
              // 什么线索都没有。现在把 subtype、轮数、stderr 尾巴都带上。
              failure: failed ? this.describeFailure(msg) : '',
              status: Number(msg.api_error_status) || 0,
            })
          }
        }

        const line = JSON.stringify({
          type: 'user',
          message: { role: 'user', content },
          parent_tool_use_id: null,
        }) + '\n'
        try {
          this.child.stdin.write(line)
        } catch (error) {
          this.pending = null
          resolve({ ok: false, error })
        }

        if (signal) {
          const onAbort = () => {
            if (!this.pending) return
            this.pending = null
            this.interrupt()
            resolve({ ok: false, aborted: true })
          }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    } finally {
      clearInterval(watchdog)
    }

    return result
  }

  /* 打断当前这一轮。发 control_request，CLI 会回一个 result 并保持存活。 */
  interrupt() {
    if (!this.child) return false
    try {
      this.child.stdin.write(JSON.stringify({
        type: 'control_request',
        request_id: `int-${Date.now()}`,
        request: { subtype: 'interrupt' },
      }) + '\n')
      return true
    } catch {
      return false
    }
  }

  /* 关掉。先关 stdin 让 CLI 干净退出，再兜底杀。
   *
   * 不能只 kill：CLI 会把会话写到一半，下次 resume 读到残缺记录。 */
  close() {
    if (this.closed) return
    this.closed = true
    // 工具桥跟着会话一起关 —— CLI 走了，这个端口再开着也没人连。
    try { this.bridge?.close() } catch { /* 忽略 */ }
    this.bridge = null
    const handler = this.pending
    if (handler) {
      this.pending = null
      try {
        handler({ type: 'error', error: new Error('会话已关闭') })
      } catch { /* 忽略 */ }
    }
    const child = this.child
    if (!child) return
    try {
      child.stdin.end()
    } catch { /* 忽略 */ }
    // 给它一点时间自己退，超时就杀
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 忽略 */ }
    }, 2000)
    timer.unref?.()
  }

  idleTooLong(now) {
    return this.closed || now - this.lastUsed > IDLE_TIMEOUT_MS
  }
}

/* 会话池：按 (model, cwd) 分组。
 *
 * 为什么按模型分：接上一段 A 模型的上下文去问 B 模型，比不复用更容易误导。
 * 为什么按目录分：工作目录不同，工具能碰到的东西就不同，混用会串。 */
const pool = new Map()

function keyOf(model, cwd) {
  // 和构造函数保持同一套兜底，否则「不传 cwd」和「传沙箱目录」会被当成
  // 两个不同的会话，白起一个进程。
  return model + '\u0000' + (cwd || SANDBOX_DIR)
}

function sweep(now) {
  for (const [key, session] of pool) {
    if (session.idleTooLong(now)) {
      session.close()
      pool.delete(key)
    }
  }
}

setInterval(() => sweep(Date.now()), 60 * 1000).unref?.()

/* 拿一个常驻会话。工具集或系统提示变了就重建 —— CLI 只在启动时读这两样。 */
export function takeSession(model, cwd, systemPrompt, mcpConfig, toolsKey) {
  sweep(Date.now())
  const key = keyOf(model, cwd)
  const existing = pool.get(key)
  const nextTools = String(toolsKey || '')
  if (existing && !existing.closed) {
    const sameTools = existing.toolsKey === nextTools
    const samePrompt = existing.systemPrompt === String(systemPrompt || '')
    if (sameTools && samePrompt) return existing
    // 变了就重建：不重建的话新工具它永远看不见。
    //
    // 但重建的代价很大 —— 新进程没有缓存，第一轮要重新写两万多个 token，
    // 实测冷启动六十多秒。所以这里留一行日志：如果它每轮都在重建，
    // 说明上游（DSH 的注入内容）在抖，那才是「怎么这么慢」的真凶。
    if (process.env.DSH_CLAUDE_DEBUG === '1') {
      const why = []
      if (!sameTools) why.push('工具变了')
      if (!samePrompt) why.push('系统提示变了')
      console.log(`[claude-code] 重建会话（${why.join('、')}）—— 这一轮是冷启动，会明显变慢`)
    }
    existing.close()
    pool.delete(key)
  }
  const session = new CliSession(model, cwd)
  session.systemPrompt = String(systemPrompt || '')
  session.mcpConfig = mcpConfig || null
  session.toolsKey = nextTools
  pool.set(key, session)
  return session
}

export function peekSession(model, cwd) {
  const session = pool.get(keyOf(model, cwd))
  if (!session || session.closed) return null
  return session
}

export function dropSession(model, cwd) {
  const key = keyOf(model, cwd)
  const session = pool.get(key)
  if (!session) return
  session.close()
  pool.delete(key)
}

export function dropAll() {
  for (const [key, session] of pool) {
    session.close()
    pool.delete(key)
  }
}

export function poolStatus() {
  const now = Date.now()
  return [...pool.entries()].map(([key, s]) => ({
    key,
    model: s.model,
    cwd: s.cwd,
    idleMs: now - s.lastUsed,
    hasProcess: Boolean(s.child),
    sessionId: s.sessionId,
  }))
}
