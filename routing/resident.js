/**
 * 常驻会话：把一个 Claude Code 进程留在后台，多轮复用它。
 *
 * 为什么要它：每次 `magpie claude run` 都要重新起进程、重新初始化，四秒里
 * 一点八秒花在这上面。进程留着，第二轮开始就只用等模型本身。
 *
 * 用 SDK 而不是 CLI：SDK 的 streamInput 能在同一个进程里喂多轮输入，CLI 的
 * `-p` 是一次性的。实测 SDK 第二轮 0.5 秒，CLI 每轮 4 秒。
 *
 * 但 SDK 不能绕过 magpie —— 它读 ~/.claude/settings.json 里的 ANTHROPIC_BASE_URL，
 * 所以模型路由还是走 magpie 那套，这点实测确认过。
 */

/* Claude Agent SDK。
 *
 * 用动态导入而不是顶层 import：这个包只有路由用得到，万一没装上
 * （比如用户装的是精简版、或者 npm 安装时跳过了可选依赖），路由应该
 * 自己报错、自己不可用，而不是在加载阶段就把整个插件链拖垮。
 *
 * 顶层 import 的失败发生在模块求值之前 —— 那时主插件可能已经加载了，
 * 也可能还没，取决于加载顺序，这种不确定性不能留。 */
let sdkQuery = null
let sdkError = null
let sdkLoaded = false

async function loadSdk() {
  if (sdkLoaded) return { query: sdkQuery, error: sdkError }
  sdkLoaded = true
  try {
    const mod = await import('@anthropic-ai/claude-agent-sdk')
    sdkQuery = mod.query
    if (typeof sdkQuery !== 'function') {
      sdkError = 'claude-agent-sdk 里没有 query 导出'
      sdkQuery = null
    }
  } catch (error) {
    sdkError = `装不上 claude-agent-sdk：${error && error.message ? error.message : String(error)}`
  }
  return { query: sdkQuery, error: sdkError }
}
import { homedir } from 'node:os'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'

// 测试会话的工作目录。工具全开着，但碰不到用户的任何项目。
export const SANDBOX_DIR = path.join(homedir(), '.dsh', 'dsh-concierge-routing', 'sandbox')

// 空闲多久回收。常驻不等于永远占着，没人用就放掉。
//
// 30 分钟：和社区里同类插件的默认值一致。太短的话，用户去开个会回来就要
// 重新付一次十几秒的冷启动；太长的话每个闲着的进程都占一份内存（一份
// 384MB 的 CLI），几个会话攒下来就是几个 G。
const IDLE_TIMEOUT_MS = 30 * 60 * 1000

// 一轮对话最多挂多久。
//
// 没有这个上限的话，上游一挂起就是永久等待 —— DSH 本体没有回合级超时，
// 界面那边只会一直转「正在分析请求」，用户没法判断是模型在思考还是早就断了。
//
// 30 分钟：正常的单轮哪怕带着跑测试、构建这种重工具也很少超过它。真的
// 超过了，报一个明确的错，比无限等下去强。
const TURN_TIMEOUT_MS = 30 * 60 * 1000

// 工具调用进行中给两倍时间。构建、测试套件、大文件读取都可能跑很久，
// 那些时候没输出是正常的，不该被当成卡死。
const TOOL_ACTIVITY_FACTOR = 2

/* 一个常驻会话。
 *
 * 输入通过一个异步队列喂进去 —— SDK 的 prompt 参数接受 AsyncIterable，
 * 生成器一直挂着，进程就一直活着。 */
class ResidentSession {
  constructor(model, cwd) {
    this.model = model
    this.cwd = cwd || SANDBOX_DIR
    this.queue = []
    this.waiters = []
    this.closed = false
    this.lastUsed = Date.now()
    this.sessionId = ''
    this.pending = null
    this.abort = null
    // 看门狗用：最后一次收到消息的时间，以及当前是否在等工具结果。
    this.lastEventAt = Date.now()
    this.toolActive = false
    // 系统提示词在会话创建时定下来。它只在建进程那一次生效，之后再改也没用 ——
    // 所以由调用方在建会话前设好，这里只负责用。
    this.systemPrompt = ''
    // 同理：DSH 的工具做成 MCP server 挂进来，也只能在建进程时挂。
    this.mcpServer = null

    this.input = this.createInput()
    this.consume = this.createConsumer()
  }

  /* 异步队列：有输入就交给 SDK，没有就等着。
   * 结束（closed）时返回，生成器自然收尾，进程退出。 */
  async *createInput() {
    for (;;) {
      if (this.closed) return
      if (this.queue.length === 0) {
        await new Promise((resolve) => {
          this.waiters.push(resolve)
        })
        continue
      }
      const item = this.queue.shift()
      if (item === null) return
      yield item
    }
  }

  /* 消费者：把 SDK 的事件分发给当前这一轮。
   * 一轮结束后 pending 清空，事件不再往那边送。
   *
   * query() 返回的 Query 对象带 interrupt() —— 官方给的中断入口，
   * 比杀进程干净：它让当前这一轮停下来，会话本身还活着，下一轮能接着用。 */
  async createConsumer() {
    try {
      // 先确保 SDK 能加载。装不上就在这里抛，路由自己不可用，
      // 主插件的其他功能不受影响。
      const sdk = await loadSdk()
      if (!sdk.query) throw new Error(sdk.error || 'claude-agent-sdk 不可用')

      // 工作目录必须存在。
      //
      // SDK 起子进程时把 cwd 传下去，目录不在子进程就直接退出 —— 而 SDK 报的
      // 是「二进制存在但启动失败，可能是 libc 不匹配」，跟真实原因毫无关系。
      // 调用方（比如记忆蒸馏）会传一个自己算出来的目录，不保证已经建好。
      try {
        await mkdir(this.cwd, { recursive: true })
      } catch { /* 建不了就让 SDK 自己报，至少不是这里编的 */ }

      const q = sdk.query({
        prompt: this.input,
        options: {
          cwd: this.cwd,
          model: this.model,
          permissionMode: 'bypassPermissions',
          settingSources: ['user', 'project', 'local'],
          // 提示词缓存放 1 小时。
          //
          // Claude 的缓存默认只活 5 分钟 —— 用户读完一段回答、去开个会再回来，
          // 上一轮写好的缓存已经过期，下一轮要把整个前缀重新写一遍，那正是
          // 我们看到的「冷启动十几秒」。拉到 1 小时，这个窗口放大 12 倍，
          // 常见的对话间隔就都落在缓存有效期内了。
          //
          // 代价：1 小时的缓存写入费率比 5 分钟高。我们是长会话、长间隔的
          // 场景，命中一次省下的远超多付的写入费。
          env: {
            ...process.env,
            ENABLE_PROMPT_CACHING_1H: '1',
          },
          // 把 DSH 组装好的系统提示词接进来。
          //
          // 不接的话 Claude 用的是 Claude Code 自带那一套 —— 用户在 Concierge
          // 里设的长期记忆、提示词、模板变量，一样都到不了它眼前。之前看起来
          // 「Claude 记得」其实只是知识库检索的结果，不是系统提示词。
          //
          // 用 preset 打底再 append：完全替换会丢掉 Claude Code 自己的工具说明，
          // 那些是它能用 Bash/Read 的前提。
          //
          // snapshot: false 是必须的。默认行为是 CLI 在第一次请求时把系统提示
          // 记进会话文件，之后每次续接都回放那一份 —— 用户在 Concierge 里改了
          // 记忆或提示词，Claude 那边收到的还是旧的，而且不会有任何报错。
          ...(this.systemPrompt
            ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: this.systemPrompt, snapshot: false } }
            : {}),
          // DSH 自己的工具（concierge_remember 等）做成 MCP server 挂进来，
          // 否则 Claude 一个都调不到，记忆写入对它是断的。
          ...(this.mcpServer ? { mcpServers: [this.mcpServer] } : {}),
          // 让 SDK 把增量也发过来。
          //
          // 不开这个，它只在整段说完之后发一条完整的 assistant 消息 ——
          // 我们在 adapter 里再怎么排队、再怎么边收边发都没用，因为收到
          // 的第一块就是全部。用户看到的永远是「等一下，然后整段蹦出来」。
          includePartialMessages: true,
        },
      })
      this.query = q
      for await (const message of q) {
        if (message.type === 'system' && message.subtype === 'init' && message.session_id) {
          this.sessionId = message.session_id
        }
        const handler = this.pending
        if (handler) handler(message)
      }
    } catch (error) {
      const handler = this.pending
      if (handler) handler({ type: 'error', error })
    }
  }

  /* 让当前这一轮停下来。返回 Promise，中断请求发出去就算完，
   * 不保证模型那边立刻收手 —— 但界面不必等它。 */
  async interrupt() {
    const q = this.query
    if (!q || typeof q.interrupt !== 'function') return false
    try {
      await q.interrupt()
      return true
    } catch {
      return false
    }
  }

  /* 发一轮。返回一个 Promise，resolve 时这一轮结束。
   * onEvent 收到 SDK 的原始消息，调用方自己决定怎么转。 */
  async ask(message, onEvent, signal) {
    if (this.closed) throw new Error('会话已经关了')
    this.lastUsed = Date.now()
    // 每一轮开始，工具状态清零。上一轮留下的 true 会让这一轮的看门狗
    // 一直按两倍时间算，等于放宽了上限。
    this.toolActive = false
    this.lastEventAt = Date.now()

    // 轮次编号。
    //
    // 上一轮提前收尾之后，SDK 还会把它自己的 result 送上来（那是上一轮的
    // 结算，不是这一轮的）。如果这一轮已经开始等，那条迟到的 result 会把
    // 这一轮当场判成「完成」，用户看到的是空回复。所以每次发问换一个编号，
    // 回调里对不上号的消息一律只记时间、不结算。
    const turn = (this.turnSeq = (this.turnSeq || 0) + 1)

    // 看门狗必须在发问之前就武装。
    //
    // 之前的写法是先 await 这一轮的结果、再去建定时器，然后紧接着
    // clearInterval —— 等于它从来没跑过。上游一旦不吭声，就是永久等待，
    // 界面一直转「正在分析请求」。
    const watchdog = setInterval(() => {
      if (this.turnSeq !== turn || !this.pending) return
      const idleFor = Date.now() - this.lastEventAt
      const limit = this.toolActive ? TURN_TIMEOUT_MS * TOOL_ACTIVITY_FACTOR : TURN_TIMEOUT_MS
      if (idleFor < limit) return
      clearInterval(watchdog)
      const handler = this.pending
      this.pending = null
      try { this.interrupt() } catch { /* 尽力而为 */ }
      if (handler) {
        try {
          handler({
            type: 'error',
            error: new Error(
              `这一轮超过 ${Math.round(limit / 60000)} 分钟没有任何输出，已中断。`
              + '上游可能已经断开，检查网关状态后重试。',
            ),
          })
        } catch { /* 调用方处理失败不影响超时本身 */ }
      }
    }, 30_000)
    watchdog.unref?.()

    let result
    try {
      result = await new Promise((resolve) => {
        this.pending = (msg) => {
          // 迟到的、属于别的轮次的消息：只记时间，不结算、不转发。
          if (this.turnSeq !== turn) {
            this.lastEventAt = Date.now()
            return
          }
          // 每收到一条消息就记一次时间 —— 看门狗靠它判断「多久没动静了」。
          this.lastEventAt = Date.now()
          // 有工具调用在跑就给看门狗放宽时间。tool_use 出现算开始，
          // 拿到 result（或下一条 assistant 继续）算结束。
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
          } catch {
            /* 界面那边出错不影响这一轮 */
          }
          if (msg.type === 'result') {
            this.pending = null
            resolve({ ok: true, result: msg })
            return
          }
          // 提前收尾：最后一段回答已经说完，不必等 SDK 的 result。
          //
          // Claude Code 说完话之后还要收尾（落会话文件、结算 token），才发
          // result —— 那段时间界面上的发送按钮一直是「进行中」，用户以为
          // 还在跑。一条 assistant 消息里没有工具调用，就说明这轮不会再调
          // 工具了，回答到此为止。
          //
          // 判断条件要严：有 tool_use 就说明还要接着跑，不能提前结束。
          if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
            const blocks = msg.message.content
            const hasToolUse = blocks.some((b) => b && b.type === 'tool_use')
            const hasText = blocks.some((b) => b && b.type === 'text' && String(b.text || '').trim())
            if (!hasToolUse && hasText) {
              // 不立刻 resolve：SDK 后面可能还会补一段，给它一个很短的窗口。
              // 80ms 足够收掉同一批里紧随其后的收尾消息，又不会让用户等。
              if (this.settleTimer) clearTimeout(this.settleTimer)
              this.settleTimer = setTimeout(() => {
                this.settleTimer = null
                if (!this.pending || this.turnSeq !== turn) return
                this.pending = null
                resolve({ ok: true, result: { type: 'result', subtype: 'success', early: true } })
              }, 80)
              this.settleTimer.unref?.()
            }
          }
        }
        this.queue.push({ type: 'user', message: { role: 'user', content: message } })
        const wake = this.waiters.shift()
        if (wake) wake()
      })
    } finally {
      clearInterval(watchdog)
    }

    if (this.settleTimer) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
    if (signal && signal.aborted) this.close()
    return result
  }

  /* 关掉这个会话。
   *
   * 两件事必须都做，缺一件就会挂住：
   *
   * ① 让输入生成器返回 —— 往队列推一个 null，生成器读到就 return，
   *    SDK 看到 stdin EOF，CLI 干净退出。这是「正常关」。
   *
   * ② 唤醒所有等待者并让它们看到「结束」—— 否则正在 await take() 的
   *    消费者会永远停在那儿，界面那边就是「一直在分析」。
   *
   * 还有一条不能碰的：**绝不用 iterator.return() 去关 SDK 的 query**。
   * 开放式输入下那个调用会排在永不兑现的 next() 后面，永久挂起
   * （社区实测结论，别人踩过这个坑）。
   */
  close() {
    if (this.closed) return
    this.closed = true
    // 唤醒等待者：让生成器走到检查 closed 的那一步然后返回
    this.queue.push(null)
    const wake = this.waiters.shift()
    if (wake) wake()
    // 唤醒正在等这一轮结果的调用方。它们等的 pending 回调不会再被调用，
    // 所以直接推一条错误进去，让 ask() 立刻结算，而不是干等。
    const handler = this.pending
    if (handler) {
      this.pending = null
      try {
        handler({ type: 'error', error: new Error('会话已关闭') })
      } catch { /* 调用方处理失败不影响关闭 */ }
    }
  }

  idleTooLong(now) {
    return this.closed || now - this.lastUsed > IDLE_TIMEOUT_MS
  }
}

/* 会话池：按 (model, cwd) 分组。同一个模型同一个目录才复用。
 *
 * 为什么按模型分：接上一段 A 模型的上下文去问 B 模型，比不复用更容易误导。
 * 为什么按目录分：工作目录不同，工具能碰到的东西就不同，混用会串。 */
const pool = new Map()

function keyOf(model, cwd) {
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

/* 拿一个常驻会话。
 *
 * systemPrompt 只在**新建**时生效 —— 系统提示词是在 SDK 建进程那一刻定下的，
 * 已经跑起来的会话改它不会有什么效果。所以这里只在建新会话时写，复用的
 * 老会话保持它出生时那份。同一份提示词在多轮之间本来也不会变（它来自
 * Concierge 的设置），变了通常意味着用户改了设置，那种情况下重启 DSH 更稳。 */
export function takeSession(model, cwd, systemPrompt, mcpServer) {
  sweep(Date.now())
  const key = keyOf(model, cwd)
  const existing = pool.get(key)
  if (existing && !existing.closed) return existing
  const session = new ResidentSession(model, cwd)
  if (typeof systemPrompt === 'string' && systemPrompt) session.systemPrompt = systemPrompt
  if (mcpServer) session.mcpServer = mcpServer
  pool.set(key, session)
  return session
}

/* 看一眼池子里有没有这个会话，不创建、不刷新它的使用时间。
 * 调用方用它判断「已有的会话还能不能接上」——比如工具列表变了，就得重建。 */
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
  for (const session of pool.values()) session.close()
  pool.clear()
}

export function poolStatus() {
  const now = Date.now()
  return [...pool.entries()].map(([key, session]) => ({
    key: key.replace('\u0000', ' | '),
    model: session.model,
    cwd: session.cwd,
    sessionId: session.sessionId,
    idleMs: now - session.lastUsed,
    busy: session.pending !== null,
  }))
}
