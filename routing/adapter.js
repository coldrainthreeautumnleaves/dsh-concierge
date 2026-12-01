/**
 * Claude Code 适配器：把 magpie 上的 Claude 模型接进 DSH 的聊天框。
 *
 * 为什么要它：Claude 系模型直连网关会 403，只有经 Claude Code 通道才通。
 * DSH 原生连不上，所以这里做一个 LlmAdapter，把 DSH 的请求转成 Claude Code
 * 的会话，再把回答转回 DSH 的 StreamChunk。
 *
 * 接口按 @deepseek-ai/dsh-llm 的真实形状写：
 *   providerInfo(provider)  描述这一路 provider
 *   listModels(provider)    可选模型
 *   stream(options)         真正干活的地方
 *   prepareCall()           基类默认实现就够，不用覆盖
 *
 * 为什么没有 extends LlmAdapter：那个包在 DSH 的 asar 里，插件按名字 import
 * 不到。registerAdapter 收的是对象、只看方法在不在，所以实现同样的方法就够了
 * —— 少一个对宿主内部包路径的依赖，也少一处版本差异。
 *
 * 工具调用怎么办：Claude Code 用它自己那套工具干活，DSH 这边把过程画出来。
 * 但 DSH 自己注册的工具（concierge_remember / concierge_add_knowledge 等）
 * Claude 原本一个都调不到 —— options.tools 从来没被读过。现在把它们做成一个
 * SDK MCP server 挂进去，模型就能像调别的工具一样调用，执行仍回到 DSH。
 *
 * 上下文：DSH 每轮发完整历史，但常驻会话自己记得前面说过什么，所以只喂
 * 这一轮新增的用户消息。
 */

import { mkdir } from 'node:fs/promises'
/* Claude Agent SDK 的两个符号，只在「把 DSH 工具交给 Claude Code」时用到。
 *
 * 动态导入的理由和 resident.js 里一样：这个包只有路由用得到，装不上时
 * 路由应该自己降级（没有工具转接，但模型照样能对话），而不是在加载阶段
 * 就把整个插件链拖垮。 */
let sdkToolsReady = false
let sdkCreateServer = null
let sdkToolFn = null

async function loadSdkTools() {
  if (sdkToolsReady) return { createSdkMcpServer: sdkCreateServer, tool: sdkToolFn }
  sdkToolsReady = true
  try {
    const mod = await import('@anthropic-ai/claude-agent-sdk')
    sdkCreateServer = mod.createSdkMcpServer || null
    sdkToolFn = mod.tool || null
  } catch {
    // 没有 SDK 就不转接工具，模型仍然能对话 —— 只是用不上 DSH 自己的工具。
    sdkCreateServer = null
    sdkToolFn = null
  }
  return { createSdkMcpServer: sdkCreateServer, tool: sdkToolFn }
}
import { z } from 'zod'
import { SANDBOX_DIR, takeSession, peekSession, dropSession } from './cli-session.js'
import { createToolBridge } from './mcp-bridge.js'

export const PROVIDER_ID = 'claude-code'

// 网关没报上下文长度时用的保守值。
const DEFAULT_CONTEXT_WINDOW = 200_000

/* 从模型 id 里取一个能看的名字。
 *
 * 网关给的 id 长这样：codeflow-2/claude-haiku-5-5。原样摆到模型选择器里
 * 既长又难认。这里取最后一段，把连字符换成空格，并把常见缩写还原：
 *   claude-haiku-5-5   →  Claude Haiku 5.5
 *   deepseek-flash     →  DeepSeek Flash
 *   DeepSeek-V4.1-Flash → DeepSeek V4.1 Flash
 */
function prettyModelName(id) {
  const raw = String(id || '').split('/').pop() || String(id || '')
  return raw
    .replace(/-/g, ' ')
    // 数字之间的小数点：5 5 → 5.5（只处理「单位数字 + 空格 + 单位数字」）
    .replace(/(\d)\s(\d)/g, '$1.$2')
    // 已知品牌名的大小写
    .replace(/\bclaude\b/gi, 'Claude')
    .replace(/\bhaiku\b/gi, 'Haiku')
    .replace(/\bsonnet\b/gi, 'Sonnet')
    .replace(/\bopus\b/gi, 'Opus')
    .replace(/\bdeepseek\b/gi, 'DeepSeek')
    .replace(/\bflash\b/gi, 'Flash')
    .replace(/\bpro\b/gi, 'Pro')
    // 版本号前缀统一大写：v4 → V4
    .replace(/\bv(\d)/g, 'V$1')
    .trim()
}

/* 把 SDK 的消息转成 DSH 的 StreamChunk。
 * 一个块必须成对：block-start → deltas → block-end；换类型时先关前一个。 */
class ChunkWriter {
  constructor() {
    this.nextIndex = 0
    this.open = null
  }

  close() {
    if (!this.open) return []
    const { kind, index, text } = this.open
    this.open = null
    return [{
      type: 'block-end',
      index,
      block: kind === 'text' ? { type: 'text', text } : { type: 'reasoning', text },
    }]
  }

  append(kind, text) {
    if (!text) return []
    const out = []
    if (!this.open || this.open.kind !== kind) {
      out.push(...this.close())
      this.open = { kind, index: this.nextIndex++, text: '' }
      out.push({ type: 'block-start', index: this.open.index, blockType: kind })
    }
    this.open.text += text
    out.push({
      type: kind === 'text' ? 'text-delta' : 'reasoning-delta',
      index: this.open.index,
      text,
    })
    return out
  }

  /* 一个工具调用。Claude 的 tool_use 带 id/name/input，DSH 要的是
   * { type:'tool-call', id, name, arguments }，arguments 是**原始 JSON 字符串**。
   * 以前这里被降级成一行 reasoning，结果 DSH 根本不知道发生过工具调用，
   * 下一轮换回 DeepSeek 时也看不到 Claude 调过什么。
   *
   * ⚠️ 这里有个必须配合处理的地方：DSH 看到 tool-call 块会**自己去执行**它
   * （agent-loop 里 filter 出 tool-call 就调 tools.execute）。而 Claude Code
   * 那边其实已经执行过了 —— MCP 工具由 SDK 自己调，结果也回到它手上。两边
   * 都执行就是跑两遍。
   *
   * 所以由 adapter 发出去的工具调用会带一个 `claudeHandled` 标记，宿主侧注册
   * 的 tools/pre-execute 看到它就返回 cancel + 已有结果，只落记录不重跑。 */
  toolCall(id, name, input) {
    if (!id || !name) return []
    const out = [...this.close()]
    const index = this.nextIndex++
    out.push({ type: 'block-start', index, blockType: 'tool-call' })
    out.push({
      type: 'block-end',
      index,
      block: {
        type: 'tool-call',
        id: String(id),
        name: String(name),
        arguments: JSON.stringify(input && typeof input === 'object' ? input : {}),
      },
    })
    return out
  }
}

/* 从 DSH 的消息数组里取这一轮要发出去的内容。
 *
 * 不能只取最后一条 user 消息：DSH 的 agent/pre-step 会把检索到的知识库、
 * 启用的提示词作为额外的 user 消息插在本轮之前（source.kind 是
 * concierge-knowledge 之类）。只取最后一条，等于把它们全丢掉 ——
 * 用 DeepSeek 时模型看得到，换成 Claude Code 就看不到了。
 *
 * 所以：从后往前找真正的用户发言，把它和紧挨在它前面、属于同一批的
 * 注入消息一起拼起来。判断「是不是注入」靠 source.kind：DSH 给程序自己
 * 塞的内容都带这个标记，真人的 source.kind 是 'user'。
 *
 * 更早的历史平时不拼 —— 常驻会话自己记着，重复发只会浪费 token。
 * 但会话是**新建成刚被回收**的时候它什么都不记得，那种情况下要把最近几轮
 * 补给它（见 historyText），否则用户会看到「聊到一半突然忘了」。 */
function promptText(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : []

  const textOf = (message) => (Array.isArray(message && message.content) ? message.content : [])
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()

  const isInjected = (message) => {
    const kind = message && message.source && message.source.kind
    return typeof kind === 'string' && kind !== 'user'
  }

  // 最后一条真正的用户发言
  let last = -1
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i]
    if (!message || message.role !== 'user') continue
    if (isInjected(message)) continue
    if (!textOf(message)) continue
    last = i
    break
  }
  if (last < 0) return ''

  // 往前收集紧挨着的注入消息（中间不能夹别的用户发言）
  const injected = []
  for (let i = last - 1; i >= 0; i -= 1) {
    const message = list[i]
    if (!message) continue
    if (message.role !== 'user') break
    if (!isInjected(message)) break
    const text = textOf(message)
    if (text) injected.unshift(text)
  }

  const own = textOf(list[last])

  // 新会话：把这条消息之前的内容补成一段背景，让它接得上。
  const history = options.coldStart ? historyText(list, last) : ''
  const parts = []
  if (history) parts.push(history)
  if (injected.length) parts.push(injected.join('\n\n'))
  if (own) parts.push(own)
  return parts.join('\n\n')
}

/* 把 last 之前、最近 keep 轮的对话压成一段纯文本背景。
 *
 * 只在会话是新建的时候用。常驻会话跑起来以后自己记得，再发一遍就是重复。
 * 用文本而不是结构化消息：SDK 的输入通道只收用户消息，塞 assistant 角色进去
 * 它也不认；一段「以下是之前的对话」反而更清楚，模型不会误当成新指令。 */
function historyText(messages, last, keep = 6) {
  const list = Array.isArray(messages) ? messages.slice(0, Math.max(0, last)) : []
  const lines = []
  let count = 0
  for (let i = list.length - 1; i >= 0 && count < keep * 2; i -= 1) {
    const message = list[i]
    if (!message) continue
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const text = (Array.isArray(message.content) ? message.content : [])
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (!text) continue
    // 注入的参考资料不进背景：它们是那一轮检索的产物，重新拼进来只会误导。
    const kind = message.source && message.source.kind
    if (message.role === 'user' && typeof kind === 'string' && kind !== 'user') continue
    lines.unshift(`${message.role === 'user' ? '用户' : '助手'}：${text.slice(0, 1200)}`)
    count += 1
  }
  if (lines.length === 0) return ''
  return `以下是这次对话之前的内容，供你接续上下文：\n\n${lines.join('\n\n')}`
}

/* 把 DSH 组装好的系统提示词取出来。
 *
 * 它是一条 role:'system' 的消息，DSH 每轮都会带上。以前这里只读 user 消息，
 * 于是系统提示词整条被丢掉 —— 用户在 Concierge 里设的长期记忆、提示词、
 * 模板变量，Claude 一样都看不到。而 Claude Code 自己有一套 system prompt，
 * 两边对「规则是什么」的认知就一直不一致。
 *
 * 多条 system 消息时按顺序拼起来：DSH 支持把变化的部分追加在尾部（保护
 * 前缀缓存），所以最新那条在最后。 */
function systemText(messages) {
  const list = Array.isArray(messages) ? messages : []
  const parts = []
  for (const message of list) {
    if (!message || message.role !== 'system') continue
    const text = (Array.isArray(message.content) ? message.content : [])
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
    if (text) parts.push(text)
  }
  return parts.join('\n\n')
}

/* 把 DSH 的 JSON Schema 转成 zod 的原始形状。
 *
 * SDK 的 tool() 只收 zod，而 DSH 给的是 JSON Schema。只需要覆盖我们工具
 * 真正用到的类型：string / number / boolean / array / object。没见过的类型
 * 退化成「任意值」而不是报错 —— 少一个类型约束，总好过整组工具挂掉。 */
function zodShapeFrom(schema) {
  const properties = (schema && schema.properties) || {}
  const required = new Set(Array.isArray(schema && schema.required) ? schema.required : [])
  const shape = {}
  for (const [key, spec] of Object.entries(properties)) {
    const type = spec && spec.type
    let field
    if (type === 'number' || type === 'integer') field = z.number()
    else if (type === 'boolean') field = z.boolean()
    else if (type === 'array') field = z.array(z.string())
    else if (type === 'object') field = z.record(z.string(), z.unknown())
    else field = z.string()
    if (spec && typeof spec.description === 'string') field = field.describe(spec.description)
    shape[key] = required.has(key) ? field : field.optional()
  }
  return shape
}

/* 给模型名加一道渠道标记。
 *
 * 网关自己也会列出同名的模型，显示成「Claude Haiku 4.5 · codeflow」。那条是
 * 直连网关的，Claude 系会被上游 403；我们这条走 Claude Code 命令行，是通的。
 * 两个名字一样的话，用户在列表里挑中的多半是坏的那条，还以为插件坏了。
 *
 * 已经在名字里带 Claude Code 的就不重复加。
 */
function withChannel(name) {
  const text = String(name || '')
  if (!text) return text
  if (/claude\s*code/i.test(text)) return text
  return text + ' · Claude Code'
}

/* 把 Claude 报上来的工具名还原成 DSH 认识的那个。
 *
 * 为什么需要：SDK 把 MCP 工具挂成 `mcp__<server>__<tool>`，而 DSH 只认识
 * 自己给出的 `tool`。不还原的话，模型调了工具、DSH 那边一张卡片都不出现。
 *
 * 判断顺序：先看是不是原样，再看有没有 mcp__ 前缀且尾巴对得上，最后才看
 * 纯后缀 —— 最后这条是给那些 server 名里带连字符、前缀切不干净的版本兜底。
 * 认不出来就返回空，调用方据此判定「这是 Claude 自己的工具」。
 */
function originalToolName(name, known) {
  if (!name) return ''
  if (known.has(name)) return name
  const parts = String(name).split('__')
  if (parts.length >= 3 && parts[0] === 'mcp') {
    // mcp__<server>__<tool>：工具名是最后一段，但工具名本身可能带 __
    const tool = parts.slice(2).join('__')
    if (known.has(tool)) return tool
  }
  for (const candidate of known) {
    if (String(name).endsWith('__' + candidate)) return candidate
  }
  return ''
}

/* 把 DSH 这一轮的 tools 做成一个 MCP server。
 *
 * 没有工具、或者宿主没给执行入口时返回 undefined —— 不挂空 server，
 * 那只会给模型多一份「什么也做不了」的噪音。 */
async function buildToolServer(tools) {
  const list = Array.isArray(tools) ? tools : []
  const usable = list.filter((t) => t && typeof t.name === 'string' && t.name)
  if (usable.length === 0) return null

  const sdk = await loadSdkTools()
  // 没有 SDK 就不转接工具。模型照样能对话，只是看不见 DSH 的工具。
  if (typeof sdk.tool !== 'function' || typeof sdk.createSdkMcpServer !== 'function') return null

  const definitions = []
  for (const spec of usable) {
    const description = typeof spec.description === 'string' ? spec.description : spec.name
    const shape = zodShapeFrom(spec.parameters)
    definitions.push(
      sdk.tool(spec.name, description, shape, async (args) => {
        // 执行交回 DSH：adapter 自己不知道工具怎么跑，宿主知道。
        // 这里不 await 结果内容以外的任何东西，也不吞错 —— 工具失败要让
        // 模型看见，它才有机会换个做法。
        const run = spec.execute
        if (typeof run !== 'function') {
          return { content: [{ type: 'text', text: `工具 ${spec.name} 没有可用的执行入口` }], isError: true }
        }
        try {
          const value = await run(args)
          const text = typeof value === 'string' ? value : JSON.stringify(value)
          return { content: [{ type: 'text', text: text || '（没有输出）' }] }
        } catch (error) {
          return { content: [{ type: 'text', text: String((error && error.message) || error) }], isError: true }
        }
      }),
    )
  }

  return sdk.createSdkMcpServer({ name: 'dsh-tools', version: '1.0.0', tools: definitions })
}

/* 把 SDK 的失败原因翻成 DSH 认识的错误码。
 *
 * 为什么值得做：默认所有失败都落到 UNKNOWN，界面上就是一句「本轮运行失败」
 * 加一段英文原文。用户看不出是自己没登录、额度用完了、还是网关在限流 ——
 * 而这三种的处理方式完全不同（去登录 / 去充值 / 等一会儿再试）。
 *
 * 映射依据是 api_error_status（HTTP 状态码）和结果里的文字。有状态码时只信
 * 状态码，没有才去匹配文字 —— 状态码比文字稳。
 */
function errorCodeOf(msg) {
  const status = Number(msg && msg.api_error_status) || 0
  const text = String((msg && msg.result) || '').toLowerCase()

  // 先看上游自己怎么说。
  //
  // 网关的 403 不一定是「你没登录」—— codeflow 在上游拒绝时也回 403，
  // 但它自己的报错写的是 upstream_error。按状态码直接判 AUTH 会让界面显示
  // 「认证失败」，把人引去重新登录，而实际上该等一等或者换通道。
  if (/upstream_error|upstream service error/.test(text)) return 'PROVIDER_ERROR'

  if (status === 401 || status === 403) return 'AUTH'
  if (status === 402) return 'BILLING'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 529) return 'OVERLOADED'
  if (status >= 500) return 'PROVIDER_ERROR'

  if (!text) return 'AGENT'
  if (/please run \/login|not logged in|invalid api key|unauthorized|authentication/.test(text)) return 'AUTH'
  if (/credit|billing|quota exceeded|insufficient/.test(text)) return 'BILLING'
  if (/rate.?limit|too many requests|429/.test(text)) return 'RATE_LIMIT'
  if (/overloaded|529/.test(text)) return 'OVERLOADED'
  if (/max.?tokens|context.*(length|window).*exceed/.test(text)) return 'MAX_TOKENS'
  if (/bad gateway|service unavailable|5\d\d/.test(text)) return 'PROVIDER_ERROR'
  return 'AGENT'
}

export class ClaudeCodeAdapter {
  /* 模型列表由外面注入 —— 网关那边有什么，这里就能选什么。
   *
   * 注入的是一个函数而不是数组：DSH 可能在插件刚起来、网关还没探测过的时候
   * 就问模型列表。传数组就只能拿到那一刻的空值；传函数则每次问都现取，
   * 调用方那边可以「没缓存就去探一次」。 */
  constructor(availableModels = () => []) {
    this.availableModels = availableModels
  }

  providerInfo(provider) {
    return { id: provider, name: 'Claude Code' }
  }

  /* 重试策略交给宿主默认值：这条链路每次都是真的起一个会话，自动重试只会
   * 把一次失败变成几次。 */
  providerRetryPolicy() {
    // 不重试。
    //
    // Claude Code 自己会重试它发出去的请求（429、5xx 都有退避）。宿主这边
    // 再包一层重试，同一个请求就被打两遍 —— 额度烧双份，而且用户看到的
    // 等待时间是两层退避叠加起来的。
    //
    // 真的失败了就把错误交回去，让用户看见原因，而不是闷头再试一次。
    return { maxRetries: 0 }
  }

/* 把模型 id 解析成一个 DSH 认的模型描述。
   *
   * 宿主在调 stream() 之前先走这一步（prepareCall 里），所以它必须存在 ——
   * 少了它就是「resolveModel is not a function」，整条链路起不来。
   *
   * 我们这边不需要解析出什么额外东西：模型 id 就是网关给的那个字符串，
   * 原样传给 Claude Code。所以查一下目录、有就带上上下文长度，没有也照常返回
   * —— 目录只是「已知的模型」，不是「允许的模型」。 */
  async resolveModel(provider, model) {
    const models = await this.availableModels()
    const found = (Array.isArray(models) ? models : []).find((entry) => entry && entry.id === model)
    // 上下文长度必须**始终**给，而且必须嵌在 `context` 里。
    //
    // DSH 切换模型前要先压缩上下文，它读的是
    //   resolved.context.contextWindow
    // 顶层写 contextWindow 是无效的 —— 校验只看 resolved.context，
    // 读不到就当这个模型没有上下文容量，直接报
    // 「no context capacity for ...」拒绝切换。
    //
    // 之前只在网关报了 contextLength 时才给，而且给错了层级，于是换模型必失败。
    const reported = found && Number(found.contextLength) > 0 ? Number(found.contextLength) : 0
    return {
      provider,
      id: model,
      // 名字后面加一道渠道标记。
      //
      // 必须加：网关自己也提供同名的模型（显示成「Claude Haiku 4.5 · codeflow」），
      // 而那条路是直连网关的，Claude 系会 403。两条在列表里长得一模一样，
      // 用户挑中的多半是坏的那条，然后以为是插件的问题。
      //
      // 加上「· Claude Code」之后，能选的两条一眼就分得开。
      name: withChannel((found && found.label) || prettyModelName(model)),
      inputModalities: ['text'],
      context: { contextWindow: reported > 0 ? reported : DEFAULT_CONTEXT_WINDOW },
    }
  }

  /* 这个模型支持多大的上下文。宿主用它算「还能放多少」。
   * 网关报了就用它的，没报给一个保守值 —— 宁可显示得少，也不要撑爆请求。 */
  modelContext(provider, model) {
    void provider
    void model
    return { contextWindow: DEFAULT_CONTEXT_WINDOW }
  }

  /* 宿主每一轮真正入口。它先解析模型、再把 stream 交出去。
   *
   * 这个方法在基类里是有默认实现的（就是下面这几行），但我们没继承基类，
   * 所以得自己写一遍 —— 少了它就是「prepareCall is not a function」，
   * 一轮对话都起不来。 */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  /* 图片计价。我们只走文本，没有可报的 —— 返回 undefined 让宿主用自己的估算。
   * 基类的默认实现就是空方法，这里写出来是为了让「接口完整」这件事看得见，
   * 不是因为它做了什么。 */
  imageRequestPricing() {
    return undefined
  }

  /* 图片送出去之前的目标尺寸。基类默认「原样送」；我们同理，
   * 不改尺寸也不改字节上限 —— 反正没有图片路径。 */
  imageRequestTarget(provider, model, image) {
    void provider
    void model
    return {
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
    }
  }

  /* 模型列表。
   *
   * 三项不能省：
   *   provider          每一项都要说自己属于哪一路 —— 少了归不到本 provider 下
   *   inputModalities   不给等于明确声明「什么都不支持」，会被过滤掉；
   *                     Claude Code 这边走的是纯文本，就写 text
   *   contextWindow     有就带上，选择器里显示上下文长度用
   *
   * availableModels 可能返回 Promise（调用方现探），两种都收。 */
  async listModels(provider) {
    const models = await this.availableModels()
    return (Array.isArray(models) ? models : []).map((model) => ({
      provider,
      id: model.id,
      // 和 resolveModel 保持同一套命名，否则选择器显示一个名字、
      // 选中之后底栏显示另一个，用户会以为是两个模型。
      name: withChannel(model.label || model.id),
      inputModalities: ['text'],
      ...(Number(model.contextLength) > 0 ? { contextWindow: Number(model.contextLength) } : {}),
    }))
  }

  async *stream(options) {
    const model = String((options && options.model) || '')

    // 一次性诊断：把每条消息的角色、来源、字数打出来，确认 DSH 到底送了
    // 什么过来。注入的知识库和提示词长什么样，只有真机能看到。
    // 设 DSH_CLAUDE_DEBUG=1 才输出，平时不吵。
    if (process.env.DSH_CLAUDE_DEBUG === '1') {
      const list = Array.isArray(options && options.messages) ? options.messages : []
      console.log('[claude-code] 收到 ' + list.length + ' 条消息：')
      for (const m of list) {
        const kind = (m && m.source && m.source.kind) || '?'
        const chars = (Array.isArray(m && m.content) ? m.content : [])
          .reduce((n, b) => n + (b && typeof b.text === 'string' ? b.text.length : 0), 0)
        const head = (Array.isArray(m && m.content) ? m.content : [])
          .map((b) => (b && typeof b.text === 'string' ? b.text : ''))
          .join('')
          .replace(/\s+/g, ' ')
          .slice(0, 60)
        console.log(`  ${m && m.role} | source=${kind} | ${chars} 字 | ${head}`)
      }
    }

    // prompt 为空是「对话永远停在分析中」最常见的原因：SDK 收不到输入，
    // 进程就一直挂着等，界面那边看起来就是在分析。这种情况必须立刻报错，
    // 而不是把空字符串喂进去。
    {
      const probe = promptText(options && options.messages, { coldStart: !peekSession(model) })
      if (!probe) {
        const list = Array.isArray(options && options.messages) ? options.messages : []
        const detail = list.map((m) => {
          const kind = (m && m.source && m.source.kind) || '?'
          const n = (Array.isArray(m && m.content) ? m.content : []).filter((b) => b && b.type === 'text').length
          return `${m && m.role}/${kind}/${n}块`
        }).join(' ')
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'EMPTY_PROMPT',
              message: `这一轮没有可发送的内容（${list.length} 条消息：${detail || '空'}）`,
            },
          },
        }
        return
      }
    }

    const signal = options && options.signal

    if (!model) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    // 用户点停止时 DSH 会 abort 这个 signal。不接的话这边什么都不做：
    // Claude Code 继续跑、token 继续烧，界面上那个按钮看着就是死的。
    if (signal && signal.aborted) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    await mkdir(SANDBOX_DIR, { recursive: true })

    const writer = new ChunkWriter()

    // 流式要真的流式。
    //
    // 以前这里是 `const chunks = []`，回调把块 push 进去，最后一次性
    // `for (const chunk of chunks) yield chunk` —— 等于把整段回答攒完再发。
    // 用户看到的是「转很久，然后整段蹦出来」，DSH 也要等最后那一下才知道
    // 输出结束，所以按钮总是晚一步变回来。
    //
    // 生成器里没法在回调中 yield，所以用一个队列桥接：回调 push，主循环
    // shift 并 yield。waiters 是等待新块的一方。
    const pending = []
    const waiters = []
    let finished = false
    const push = (items) => {
      if (!items || items.length === 0) return
      for (const item of items) pending.push(item)
      const wake = waiters.shift()
      if (wake) wake()
    }
    // 叫醒所有等待者：会话结束了，队列里没有新东西会再来。
    const finish = () => {
      finished = true
      while (waiters.length > 0) {
        const wake = waiters.shift()
        if (wake) wake()
      }
    }
    // 取下一块。返回 undefined 表示「结束了，没有更多」。
    const take = async () => {
      for (;;) {
        if (pending.length > 0) return pending.shift()
        if (finished) return undefined
        await new Promise((resolve) => waiters.push(resolve))
      }
    }

    let session
    let coldStart = false
    let bridge = null
    try {
      // 工具这一轮才拿得到（宿主每轮传 options.tools），而常驻会话是跨轮复用的。
      // 会话已经建好、工具列表又变了的话，只能重建 —— 旧进程里没有这些工具，
      // 硬塞进去它也看不见。
      const toolList = Array.isArray(options && options.tools) ? options.tools : []
      // 工具指纹：名字排序后拼起来。CLI 只在启动时读一次 mcp 配置，
      // 所以工具集变了必须换进程，否则新工具它永远看不见。
      const toolsKey = toolList.map((t) => t && t.name).filter(Boolean).sort().join(',')
      // 工作目录决定会话身份（keyOf = model + cwd）。
      //
      // 辅助请求（比如记忆蒸馏）带自己的 cwd，就会拿到一个**独立的常驻会话**，
      // 不会往用户正在聊的那个会话里塞东西。不给就还是默认沙箱，行为不变。
      const cwd = typeof (options && options.cwd) === 'string' && options.cwd ? options.cwd : undefined
      const existing = peekSession(model, cwd)
      if (existing && existing.toolsKey !== toolsKey) dropSession(model, cwd)

      // 没有可用会话 = 这是新开的进程，它不知道之前聊过什么。
      coldStart = !peekSession(model, cwd)

      // 工具桥只在**新建会话**时起。
      //
      // CLI 进程启动时读一次 mcp 配置，之后一直连着那个端口 —— 所以桥必须
      // 跟着会话活着，不能在每轮结束时关掉，否则下一轮它就断开了。
      // 复用的会话已经带着自己的桥，不用再起。
      let mcpConfig = null
      if (coldStart && toolList.length > 0) {
        bridge = createToolBridge(toolList)
        await bridge.start()
        mcpConfig = bridge.config()
      }

      session = takeSession(model, cwd, systemText(options && options.messages), mcpConfig, toolsKey)
      if (coldStart && bridge) session.bridge = bridge
    } catch (error) {
      if (bridge) bridge.close()
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'SPAWN', message: String((error && error.message) || error) } },
      }
      return
    }

    // 到这一步才知道会话是不是新的，所以 prompt 也在这里组装。
    const prompt = promptText(options && options.messages, { coldStart })
    if (!prompt) {
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    // 这一轮被中止时要能从 await 里跳出来 —— session.ask 本身不认 signal，
    // 所以用一个本地 Promise 和它赛跑，谁先完成算谁。
    //
    // 光「不再等」是不够的：Claude Code 那边还在跑，token 还在烧，只是没人
    // 收结果。所以同时调 session.interrupt()，那是 SDK 的 Query.interrupt()，
    // 官方给的中断入口，比杀进程干净。
    let aborted = false
    let onAbort = null
    const abortRace = new Promise((resolve) => {
      if (!signal) return
      onAbort = () => {
        aborted = true
        // 不 await：中断请求发出去就走，界面不必等模型那边收手。
        Promise.resolve(session.interrupt()).catch(() => {})
        resolve({ ok: false, aborted: true })
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })

    let failure = null
    // 失败时的错误码。默认 AGENT，具体原因由 errorCodeOf 判定。
    let failureCode = 'AGENT'
    // result 里带回来的用量，等这一轮结算完再发出去（原因见下面 usage 那一段）
    let pendingUsage = null
    // 这一条 assistant 期间有没有收到过 text_delta。没有就说明 CLI 没发增量，
    // 得用完整消息兜底，否则用户看到空回复。
    // 用局部变量而不是实例字段：多个会话可能同时在跑，实例字段会串。
    let deltaSinceAssistant = false
    // 这一轮到底有没有产出。既没文字也没工具调用，就是一次空回合 ——
    // 界面上会显示「已完成」但一片空白，用户完全不知道发生了什么。
    // 与其这样，不如明说模型没返回内容。
    let sawText = false
    let sawToolCall = false
    // 这一轮我们挂了哪些工具，以及已经发过 tool-call 的 id。
    //
    // 为什么要过滤：Claude Code 有一整套自己的内建工具（Bash/Read/Edit…），
    // 那些它自己执行、自己回答，DSH 不该看见，更不该当成 step 边界去调度。
    // 只有名字在我们这一轮 tools 里的，才是要交给 DSH 跑的。
    //
    // 为什么要去重：同一条 tool_use 可能因为消息分片出现两次。重复发
    // tool-call 会让宿主那边收到两个同名同 id 的调用，卡片画两遍。
    const ourTools = new Set(
      (Array.isArray(options && options.tools) ? options.tools : [])
        .map((t) => t && t.name)
        .filter((n) => typeof n === 'string' && n),
    )
    const emittedCalls = new Set()
    const askPromise = session.ask(prompt, (msg) => {
      // 增量：SDK 开了 includePartialMessages 之后，每来一小段文字都会有一条
      // stream_event。这里立刻推给队列，界面才能逐字长出来。
      //
      // 只认 text_delta：thinking_delta 是内部思考，不给用户看；
      // 完整内容随后还会以 assistant 消息再来一遍，所以这里不能重复发。
      if (msg.type === 'stream_event' && msg.event) {
        const ev = msg.event
        if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta' && ev.delta.text) {
          deltaSinceAssistant = true
          sawText = true
          push(writer.append('text', ev.delta.text))
        }
        return
      }
      if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
        // 单次 API 请求的用量。
        //
        // 必须是这一条 assistant 的 usage，不能等 result 里那份 ——
        // result.usage 是整个回合的累计值，一轮里有几次工具调用就有几个
        // step，累计值会把 cacheRead 加好几遍。实测一个 3 次工具调用的
        // 回合：result 报 cacheRead 34150，而每一步真实只有几千，算出来的
        // 命中率被拉到 66%，和实际的 99% 差得离谱。
        //
        // DSH 的 token 表把 input + cacheRead + cacheWrite 当作**一次请求**
        // 的提示占用，喂累计值会让它算出超过上下文窗口的数字，然后 clamp
        // 成假的 100%。所以这里每次 assistant 消息覆盖一次，最后留下的
        // 就是最后那一步 —— 那才是「这一轮最后看到的上下文规模」。
        if (msg.message.usage) {
          const u = msg.message.usage
          pendingUsage = {
            inputTokens: Number(u.input_tokens) || 0,
            outputTokens: Number(u.output_tokens) || 0,
            cacheReadTokens: Number(u.cache_read_input_tokens) || 0,
            cacheWriteTokens: Number(u.cache_creation_input_tokens) || 0,
          }
          pendingUsage.totalTokens = pendingUsage.inputTokens + pendingUsage.outputTokens
            + pendingUsage.cacheReadTokens + pendingUsage.cacheWriteTokens
        }
        // 开了增量之后，assistant 消息是「这一段的完整版」，文字已经逐字发过了，
        // 不能再整段重发一遍（会重复）。这里只处理工具调用。
        //
        // 但有一种情况必须补发：CLI 不发增量。某些版本/配置下
        // include-partial-messages 不生效，只给完整消息 —— 那时候如果这里
        // 也不发，用户看到的是一条空回复，而模型明明回答了。
        // 判断依据是这一条 assistant 期间有没有收到过 text_delta。
        let sawDelta = false
        for (const block of msg.message.content) {
          if (!block) continue
          if (block.type === 'tool_use' && block.name) {
            // 只转发我们自己挂上去的工具。Claude 的内建工具由它自己执行，
            // 交给 DSH 会变成一次凭空多出来的调用。
            //
            // 名字要按「原始名」比：SDK 会把 MCP 工具挂成
            // mcp__<server>__<tool>，直接拿它比永远对不上。
            const original = originalToolName(block.name, ourTools)
            if (process.env.DSH_CLAUDE_DEBUG === '1') {
              console.log(`[claude-code] tool_use: ${block.name} → ${original || '（不是我们的）'}`)
            }
            if (!original) continue
            const id = String(block.id || '')
            if (!id || emittedCalls.has(id)) continue
            emittedCalls.add(id)
            sawToolCall = true
            // 真正的工具调用块，不再降级成一行思考。DSH 看到它才会去执行，
            // 也才会把结果作为 tool 消息记进会话 —— 换模型时那份记录还在。
            //
            // 用原始名而不是 mcp__ 前缀那个：DSH 只认识自己给的名字。
            push(writer.toolCall(block.id, original, block.input))
          }
        }
        // 没收到增量才补，收到过就不再重复。
        if (!deltaSinceAssistant) {
          const text = msg.message.content
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text)
            .map((b) => b.text)
            .join('')
          if (text) {
            sawText = true
            push(writer.append('text', text))
          }
        }
        deltaSinceAssistant = false
      }
      // CLI 正在重试上游请求。
      //
      // 这个帧平时看不见，但它正是「界面卡住不动」最常见的成因：CLI 拿到
      // 429/5xx/首字节超时之后会按退避重试，重试期间一个 token 都不发。
      // 用户看到的是「正在分析请求」一动不动，以为死了。
      //
      // 把它写进思考轨，用户就知道是在等重试，而不是卡死。no_response 说明
      // 上游连响应头都没给，那种最值得说出来。
      if (msg.type === 'system' && msg.subtype === 'api_retry') {
        const attempt = Number(msg.attempt) || 0
        const max = Number(msg.max_retries) || 0
        const delay = Math.round((Number(msg.retry_delay_ms) || 0) / 1000)
        const status = msg.error_status == null ? '无响应' : `HTTP ${msg.error_status}`
        const waited = msg.no_response && Number(msg.no_response.waited_ms)
          ? `，上一轮等了 ${Math.round(msg.no_response.waited_ms / 1000)} 秒没等到响应`
          : ''
        push(writer.append('reasoning',
          `上游出错（${status}）${waited}。正在第 ${attempt}/${max} 次重试，等 ${delay} 秒。`))
      }

      // 工具执行结果不在这里回传。DSH 的 StreamChunk 协议没有 tool-result
      // 块，工具结果是 session 里的一条 tool/result 消息，由宿主执行完自己写。
      // 我们这边让宿主「只记录不重跑」（见 index.js 的 tools/pre-execute 拦截）。
      if (msg.type === 'result' && msg.subtype && msg.subtype !== 'success') {
        failure = msg.result || msg.subtype
        failureCode = errorCodeOf(msg)
      }

      // 用量。
      //
      // Claude Code 在 result 里带一份 usage，包含缓存读写。之前这里没读，
      // 于是 DSH 底栏一直不显示 Claude 会话的 token 和花费 —— 用户看到的
      // 是「这个模型不花钱」。实测同一会话第三轮 cache_read 已经到 16884、
      // 命中 99.4%，这些数字值得让用户看到。
      //
      // 不能 push 进队列：result 到达时，收尾往往已经触发、队列已关，
      // push 进去没人消费。这里只记下来，等 outcome 结算后由主循环发。
      //
      // ⚠️ 只当兜底：result.usage 是整个回合的累计值，上面按 assistant 消息
      // 逐条记下来的才是单次请求的真实值。只有在一条 assistant 都没带
      // usage 时才用它。
      if (msg.type === 'result' && msg.usage && !pendingUsage) {
        const u = msg.usage
        pendingUsage = {
          inputTokens: Number(u.input_tokens) || 0,
          outputTokens: Number(u.output_tokens) || 0,
          cacheReadTokens: Number(u.cache_read_input_tokens) || 0,
          cacheWriteTokens: Number(u.cache_creation_input_tokens) || 0,
        }
        pendingUsage.totalTokens = pendingUsage.inputTokens + pendingUsage.outputTokens
          + pendingUsage.cacheReadTokens + pendingUsage.cacheWriteTokens
      }
    })

    // 边收边发：主循环每拿到一块就立刻交给 DSH，不再攒到最后。
    const outcome = Promise.race([askPromise, abortRace]).finally(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      finish()
    })

    for (;;) {
      const chunk = await take()
      if (chunk === undefined) break
      yield chunk
    }

    // 把收尾块（关掉还开着的 text 块）也发出去。
    const tail = writer.close()
    for (const chunk of tail) yield chunk

    const result = await outcome

    // 被中止：这一轮作废，会话也要丢掉 —— 它可能停在半句话上，
    // 接下去只会把残缺的上下文带进下一轮。
    //
    // 必须带上 cwd：会话是按 (model, cwd) 分的，只给 model 会关掉**另一个
    // 目录**下同模型的会话，而真正该丢的这个反而留在池子里。
    if (aborted) {
      dropSession(model, cwd)
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    // 收尾块（关掉还开着的 text 块）在流式循环之后已经发过了，这里不再重复。
    if (!result.ok) {
      dropSession(model, cwd)
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'AGENT', message: String((result.error && result.error.message) || result.error || '会话失败') } },
      }
      return
    }

    // 用量发在 finish 之前 —— DSH 收到 usage 会记进会话，finish 之后
    // 这一轮就结算了，再发容易赶不上。
    if (pendingUsage) {
      yield { type: 'usage', usage: pendingUsage }
    }

    if (failure) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: failureCode, message: String(failure) } } }
      return
    }

    // 空回合：既没说话也没调工具。
    //
    // 这种情况以前直接发 finish stop，界面上是「已完成」加一片空白 ——
    // 用户看不出是模型真的无话可说、还是通道半路断了。说清楚比装作成功好。
    if (!sawText && !sawToolCall) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'EMPTY_RESPONSE',
            message: '这一轮模型没有返回任何内容。可能是上游中断、额度用尽，或上下文被拒；换个模型或稍后重试。',
          },
        },
      }
      return
    }

    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
