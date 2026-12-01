// MCP 工具桥：让 Claude Code 命令行通过 HTTP 调用 DSH 的工具。
//
// 为什么走 HTTP 而不是 stdio：stdio 需要另起一个进程，而工具的执行函数活在
// 插件进程里。HTTP 让 CLI 直接连回插件，不需要任何 IPC。
//
// 另一个好处是 schema 不用转：DSH 给的是 JSON Schema，MCP 要的也是 JSON
// Schema。SDK 那条路要先转成 zod 再转回去，嵌套结构会被抹平 —— 这里原样转发。
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'

const KEY_HEADER = 'x-dsh-concierge-key'
const PROTOCOL_VERSION = '2024-11-05'

/* 把 DSH 的工具列表包成一个 MCP 服务端。
 *
 * 每轮对话工具可能不同（DSH 按会话给），所以 server 是跟着轮次走的：
 * 调用方每次 stream() 建一个，用完关掉。 */
export function createToolBridge(tools) {
  const list = (Array.isArray(tools) ? tools : [])
    .filter((t) => t && typeof t.name === 'string' && t.name)
  const byName = new Map(list.map((t) => [t.name, t]))
  const key = randomBytes(16).toString('hex')

  let server = null
  let port = 0

  const json = (res, body, status = 200) => {
    const payload = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    })
    res.end(payload)
  }

  const rpcError = (id, code, message) => ({
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code, message },
  })

  const handle = async (msg) => {
    const { id, method, params } = msg || {}

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          // 回客户端自己报的版本，它比我们更清楚自己要什么
          protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'dsh-concierge', version: '1.0.0' },
        },
      }
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: list.map((t) => ({
            name: t.name,
            description: typeof t.description === 'string' ? t.description : t.name,
            // 原样转发，不做任何转换
            inputSchema: t.parameters && typeof t.parameters === 'object'
              ? t.parameters
              : { type: 'object', properties: {} },
            // _meta 默认不发。
            //
            // 它本来是 Anthropic 的扩展字段，用来让工具「预先加载」而不是
            // 延迟加载 —— 不给的话模型会先调一次 ToolSearch 去查 schema，
            // 白多一个来回。
            //
            // 但实测 codeflow 这个网关不接受它：只要工具定义里带 _meta，
            // 整个请求就被回 403 upstream_error，表现是「一加工具就认证失败」，
            // 和工具本身毫无关系。查了很久才定位到这一个字段。
            //
            // 所以默认关掉。想要回那个加速的话，设 DSH_CLAUDE_ALWAYS_LOAD=1，
            // 但只有在你确认网关能接受时才有效。
            ...(process.env.DSH_CLAUDE_ALWAYS_LOAD === '1'
              ? { _meta: { 'anthropic/alwaysLoad': true } }
              : {}),
          })),
        },
      }
    }

    if (method === 'tools/call') {
      const name = params && params.name
      const spec = byName.get(name)
      if (!spec) return rpcError(id, -32602, `未知工具：${name}`)
      const run = spec.execute
      if (typeof run !== 'function') {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `工具 ${name} 没有可用的执行入口` }], isError: true },
        }
      }
      try {
        const value = await run((params && params.arguments) || {})
        const text = typeof value === 'string' ? value : JSON.stringify(value)
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: text || '（没有输出）' }] } }
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String((error && error.message) || error) }],
            isError: true,
          },
        }
      }
    }

    // 客户端会发 notifications/initialized 之类的通知（没有 id），
    // 那类消息不需要回包，返回 null 让调用方回 202。
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }

    return rpcError(id, -32601, `不支持的方法：${method}`)
  }

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      // 工具参数可能很大，给 32MB 上限，超过就断开
      if (size > 32 * 1024 * 1024) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

  return {
    /* 起服务，返回 CLI 要用的 URL。
     * 只绑 127.0.0.1 —— 这个端口不做鉴权之外的任何防护，不能暴露到外网。 */
    async start() {
      if (server) return this.url()
      server = createServer(async (req, res) => {
        // 鉴权：密钥在启动时随机生成，只通过命令行参数传给 CLI。
        // 本机其它进程猜不到，也就不可能调我们的工具。
        if (req.headers[KEY_HEADER] !== key) {
          json(res, { error: 'forbidden' }, 403)
          return
        }
        if (req.method !== 'POST') {
          json(res, { error: 'method not allowed' }, 405)
          return
        }
        let body
        try {
          body = await readBody(req)
        } catch (error) {
          json(res, { error: String(error.message) }, 400)
          return
        }
        let parsed
        try {
          parsed = JSON.parse(body)
        } catch {
          json(res, { error: 'bad json' }, 400)
          return
        }
        // 支持批量
        const messages = Array.isArray(parsed) ? parsed : [parsed]
        const replies = []
        for (const m of messages) {
          try {
            const r = await handle(m)
            if (r) replies.push(r)
          } catch (error) {
            replies.push(rpcError(m && m.id, -32603, String((error && error.message) || error)))
          }
        }
        if (!replies.length) {
          res.writeHead(202).end()
          return
        }
        json(res, Array.isArray(parsed) ? replies : replies[0])
      })

      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      port = server.address().port
      return this.url()
    },

    url() {
      return `http://127.0.0.1:${port}/mcp`
    },

    /* CLI 的 --mcp-config 要的东西。
     * timeout 必须给：CLI 对长时间不返回的 MCP 调用有它自己的上限，
     * 不显式给的话跑构建、跑测试那种长工具会被它掐掉。
     *
     * 服务器名**不能正好是 dsh**。
     *
     * CLI 把工具挂成 mcp__<服务器名>__<工具名>。实测 codeflow 对这个位置
     * 恰好是 dsh 的请求回 403，其它名字都正常：
     *   mcp__dsh__x               403
     *   mcp__concierge__x         200
     *   mcp__dsh-concierge__x     200
     * 换个名字没有代价，就换了。 */
    config() {
      return {
        mcpServers: {
          concierge: {
            type: 'http',
            url: this.url(),
            headers: { [KEY_HEADER]: key },
            timeout: 3600000,
          },
        },
      }
    },

    close() {
      if (server) {
        server.close()
        server = null
      }
    },
  }
}
