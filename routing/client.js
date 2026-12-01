/**
 * dsh-concierge-routing — 客户端半边。
 *
 * 这个插件不自己画设置页，它往维护中心的标签栏里注册一个「路由」标签。
 * 接口在 window.__dshConcierge 上（见 dsh-concierge 的 README），版本 1。
 *
 * 注意文件格式：DSH 的客户端模块走的是 window.__ModuleLoader__.load，
 * 不是 ESM 的 export。写成 export 的话这个文件根本不会被执行 —— 界面
 * 不出现，控制台也不报错。
 */

window.__ModuleLoader__.load({

  id: 'dsh-concierge-routing',

  factory() {

    const TAB_KEY = 'routing'

    const TAB_TITLE = '路由'

    // 等多久就放弃。30 秒还没等到，说明维护中心没装或版本太旧。
    const WAIT_LIMIT_MS = 30000

    const API = '/dsh-concierge-routing'

    function whenConciergeReady(done) {
      if (typeof window === 'undefined') return
      if (window.__dshConcierge && window.__dshConcierge.apiVersion >= 1) {
        done(window.__dshConcierge)
        return
      }
      const started = Date.now()
      const timer = setInterval(() => {
        if (window.__dshConcierge && window.__dshConcierge.apiVersion >= 1) {
          clearInterval(timer)
          done(window.__dshConcierge)
          return
        }
        if (Date.now() - started > WAIT_LIMIT_MS) {
          clearInterval(timer)
          console.warn('[dsh-concierge-routing] 30 秒内没等到维护中心的标签接口，这个标签不会出现')
        }
      }, 150)
    }

    // ── 样式：跟着维护中心的观感走，但不依赖它的类名 ──
    const CSS = [
      '.cr-root{display:flex;flex-direction:column;gap:14px;min-width:0;max-width:100%}',
      '.cr-card{border:1px solid rgba(127,127,127,.22);border-radius:12px;background:rgba(127,127,127,.06);overflow:hidden}',
      '.cr-head{display:flex;align-items:baseline;gap:10px;padding:14px 16px 0}',
      '.cr-title{font-size:13px;font-weight:600;line-height:1.4}',
      '.cr-sub{font-size:11px;line-height:1.5;opacity:.6}',
      '.cr-list{display:flex;flex-direction:column;padding:8px 8px 10px}',
      '.cr-row{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:8px}',
      '.cr-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto}',
      '.cr-dot[data-up="1"]{background:#2fbf71}',
      '.cr-dot[data-up="0"]{background:rgba(127,127,127,.45)}',
      '.cr-name{font-size:12.5px;line-height:1.5;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.cr-state{margin-left:auto;font-size:11.5px;line-height:1.5;opacity:.7;flex:0 0 auto}',
      '.cr-empty{padding:14px 16px;font-size:12px;line-height:1.6;opacity:.7}',
      '.cr-models{display:flex;flex-direction:column;gap:1px;padding:0 10px 8px 27px}',
      '.cr-model{display:flex;align-items:baseline;gap:8px;padding:5px 8px;border-radius:6px;font-size:12px;line-height:1.5}',
      '.cr-model-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.cr-model-id{margin-left:auto;font-size:11px;line-height:1.5;opacity:.5;flex:0 0 auto;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.cr-model-ctx{font-size:10.5px;opacity:.45;flex:0 0 auto}',
      '.cr-model[data-clickable="1"]{cursor:pointer}',
      '.cr-model[data-clickable="1"]:hover{background:rgba(127,127,127,.14)}',
      '.cr-model[data-state="busy"]{opacity:.55}',
      '.cr-model[data-state="done"]{background:rgba(47,191,113,.18)}',
      '.cr-model[data-current="1"]{background:rgba(47,191,113,.13)}',
      '.cr-model[data-current="1"] .cr-model-label{font-weight:600}',
      '.cr-current-tag{margin-left:6px;font-size:10px;line-height:1.4;padding:1px 6px;border-radius:999px;background:rgba(47,191,113,.22);flex:0 0 auto}',
      '.cr-model[data-state="failed"]{background:rgba(220,80,80,.18)}',
      '.cr-toggles{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px 16px 0}',
      '.cr-toggle{appearance:none;font:inherit;font-size:12px;line-height:1.5;padding:4px 12px;border-radius:999px;cursor:pointer;border:1px solid rgba(127,127,127,.3);background:transparent;color:inherit;opacity:.55;transition:opacity .12s ease,background-color .12s ease,border-color .12s ease}',
      '.cr-toggle:hover{opacity:.85}',
      '.cr-toggle[data-on="1"]{opacity:1;border-color:transparent;background:rgba(47,191,113,.16);color:inherit;font-weight:500}',
      '.cr-test-controls{display:flex;gap:8px;align-items:center;padding:10px 16px 0}',
      '.cr-test-select{appearance:none;font:inherit;font-size:12px;line-height:1.5;padding:5px 8px;border-radius:8px;border:1px solid rgba(127,127,127,.3);background:transparent;color:inherit;max-width:38%;cursor:pointer}',
      '.cr-test-input{flex:1;min-width:0;font:inherit;font-size:12.5px;line-height:1.5;padding:6px 10px;border-radius:8px;border:1px solid rgba(127,127,127,.3);background:transparent;color:inherit;outline:none}',
      '.cr-test-input:focus{border-color:rgba(47,191,113,.6)}',
      '.cr-test-input:disabled{opacity:.55}',
      '.cr-test-send{appearance:none;font:inherit;font-size:12px;line-height:1.5;padding:6px 14px;border-radius:8px;border:0;cursor:pointer;background:rgba(47,191,113,.85);color:#fff;flex:0 0 auto}',
      '.cr-test-send:disabled{opacity:.5;cursor:default}',
      '.cr-test-options{display:flex;align-items:center;gap:8px;padding:8px 16px 0}',
      '.cr-test-check{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;line-height:1.5;opacity:.7;cursor:pointer}',
      '.cr-test-check input{accent-color:rgba(47,191,113,.9);cursor:pointer}',
      '.cr-test-log{display:flex;flex-direction:column;gap:6px;padding:12px 16px 14px;max-height:280px;overflow-y:auto;font-size:12.5px;line-height:1.6}',
      '.cr-test-line{white-space:pre-wrap;word-break:break-word}',
      '.cr-test-line[data-kind="me"]{opacity:.6}',
      '.cr-test-line[data-kind="reply"]{}',
      '.cr-test-line[data-pending="1"]{opacity:.5;font-style:italic}',
      '.cr-test-line[data-kind="meta"]{font-size:11px;opacity:.45}',
      '.cr-test-line[data-kind="error"]{color:rgba(220,80,80,.95)}',
    ].join('')

    function ensureStyle() {
      if (document.getElementById('cr-style')) return
      const style = document.createElement('style')
      style.id = 'cr-style'
      style.textContent = CSS
      document.head.appendChild(style)
    }

    function el(tag, className, text) {
      const node = document.createElement(tag)
      if (className) node.className = className
      if (text !== undefined) node.textContent = text
      return node
    }

    /* 切到某个模型。走宿主，宿主再交给 magpie 的 CLI —— 我们不改
     * settings.json，那个文件里还有 token 和上下文上限。
     *
     * onDone 在成功之后调，用来把「使用中」挪到这一行、并让测试框跟上。 */
    function switchTo(gateway, model, node, onDone) {
      if (node.dataset.busy === '1') return
      node.dataset.busy = '1'
      const before = node.dataset.state || ''
      node.dataset.state = 'busy'
      fetch(`${API}/switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gateway, model }),
      })
        .then((response) => response.json())
        .then((payload) => {
          const ok = Boolean(payload && payload.ok)
          node.dataset.state = ok ? 'done' : 'failed'
          node.title = ok
            ? '已切换'
            : '切换失败：' + ((payload && payload.error) || '未知原因')
          if (ok) {
            if (typeof onDone === 'function') onDone(model)
          } else {
            console.warn('[dsh-concierge-routing] 切换失败：' + ((payload && payload.error) || '未知原因'))
          }
        })
        .catch((error) => {
          node.dataset.state = 'failed'
          node.title = '切换失败：' + (error && error.message ? error.message : String(error))
        })
        .finally(() => {
          node.dataset.busy = ''
          setTimeout(() => {
            if (node.dataset.state === 'done') node.dataset.state = before
          }, 2000)
        })
    }

    function formatContext(value) {
      const n = Number(value)
      if (!n) return ''
      if (n >= 1048576) return Math.round(n / 1048576) + 'M'
      if (n >= 1024) return Math.round(n / 1024) + 'K'
      return String(n)
    }

    /* 测试框：选一个模型，发一句话，看它回什么。     *
     * 走的是 `magpie claude run`，不是直连网关 —— 网关对 Claude 系列是
     * 403，只有走 Claude Code 这条通道两种模型都能用。宿主会把会话放在
     * 一个空目录里跑，工具全开着但碰不到用户的任何项目。
     *
     * 串行：上一句没回来之前不发下一句。每句话背后都是一个真的 Claude Code
     * 进程，并发几个就够把这台机器拖慢。 */
    function createTestPanel(container, onPick) {
      const card = el('section', 'cr-card')
      const head = el('div', 'cr-head')
      head.appendChild(el('div', 'cr-title', '测试'))
      const hint = el('div', 'cr-sub', '走 Claude Code 命令，跑在空目录里')
      head.appendChild(hint)
      card.appendChild(head)

      const controls = el('div', 'cr-test-controls')
      const select = document.createElement('select')
      select.className = 'cr-test-select'
      controls.appendChild(select)

      const input = document.createElement('input')
      input.className = 'cr-test-input'
      input.type = 'text'
      input.placeholder = '发一句话试试'
      controls.appendChild(input)

      const send = el('button', 'cr-test-send', '发送')
      send.type = 'button'
      controls.appendChild(send)
      card.appendChild(controls)

      // 会话复用：接上上一句，快一半，但前一句会进上下文。
      const options = el('div', 'cr-test-options')
      const resumeLabel = document.createElement('label')
      resumeLabel.className = 'cr-test-check'
      const resume = document.createElement('input')
      resume.type = 'checkbox'
      resumeLabel.appendChild(resume)
      resumeLabel.appendChild(document.createTextNode('接上上一句（更快，但前一句会影响这一句）'))
      options.appendChild(resumeLabel)
      card.appendChild(options)

      resume.addEventListener('change', () => {
        fetch(`${API}/resume`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: resume.checked }),
        })
          .then((response) => response.json())
          .then((payload) => {
            if (payload && payload.ok) return
            throw new Error((payload && payload.error) || '保存失败')
          })
          .catch((error) => {
            resume.checked = !resume.checked
            appendLine('error', '开关没保存上：' + (error && error.message ? error.message : String(error)))
          })
      })

      const log = el('div', 'cr-test-log')
      card.appendChild(log)

      container.appendChild(card)

      let busy = false
      let cancelled = false

      const setBusy = (value) => {
        busy = value
        send.disabled = value
        send.textContent = value ? '跑着…' : '发送'
        input.disabled = value
      }

      const appendLine = (kind, text) => {
        const line = el('div', 'cr-test-line')
        line.dataset.kind = kind
        line.textContent = text
        log.appendChild(line)
        log.scrollTop = log.scrollHeight
      }

      const submit = () => {
        if (busy || cancelled) return
        const message = input.value.trim()
        if (!message) return
        const model = select.value
        if (!model) {
          appendLine('error', '没有可测的模型 —— 先在上面打开一个网关')
          return
        }
        appendLine('me', message)
        input.value = ''
        setBusy(true)
        const startedAt = Date.now()

        // 回答边到边画。先挂一行空的，收到第一段文字再往里填，
        // 这样「已连接」和「正在回答」能分得开 —— 初始化那 1.8 秒不该是空白。
        let replyLine = null
        let replyText = ''
        let readyAt = 0

        const ensureReplyLine = () => {
          if (replyLine) return replyLine
          replyLine = el('div', 'cr-test-line')
          replyLine.dataset.kind = 'reply'
          log.appendChild(replyLine)
          return replyLine
        }

        const handleEvent = (event) => {
          if (!event || !event.kind) return
          if (event.kind === 'ready') {
            readyAt = Date.now() - startedAt
            ensureReplyLine().textContent = '（已连接，等模型回话…）'
            replyLine.dataset.pending = '1'
            return
          }
          if (event.kind === 'delta') {
            const line = ensureReplyLine()
            if (line.dataset.pending === '1') {
              line.dataset.pending = ''
              line.textContent = ''
            }
            replyText += event.text
            line.textContent = replyText
            log.scrollTop = log.scrollHeight
            return
          }
          if (event.kind === 'done') {
            const line = ensureReplyLine()
            if (line.dataset.pending === '1') {
              line.dataset.pending = ''
              line.textContent = '（没有正文）'
            }
            const cost = event.usage && typeof event.usage.cost === 'number'
              ? ' · $' + event.usage.cost.toFixed(5)
              : ''
            const ready = readyAt ? ` · 连接 ${readyAt} ms` : ''
            const resumed = event.resumed ? ' · 接上了上一句' : ''
            appendLine('meta', `${event.elapsed} ms${ready} · ${model}${cost}${resumed}`)
            return
          }
          if (event.kind === 'error') {
            if (replyLine && replyLine.dataset.pending === '1') replyLine.remove()
            appendLine('error', '失败：' + (event.error || '未知原因'))
          }
        }

        fetch(`${API}/test`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, message, resume: resume.checked }),
        })
          .then((response) => {
            if (!response.ok || !response.body) {
              throw new Error('HTTP ' + response.status)
            }
            const reader = response.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ''
            const pump = () => reader.read().then(({ done, value }) => {
              if (cancelled) return
              if (done) {
                if (buffer.trim()) drain(buffer)
                return
              }
              buffer += decoder.decode(value, { stream: true })
              let at = buffer.indexOf('\n\n')
              while (at >= 0) {
                drain(buffer.slice(0, at))
                buffer = buffer.slice(at + 2)
                at = buffer.indexOf('\n\n')
              }
              return pump()
            })
            const drain = (chunk) => {
              for (const line of chunk.split('\n')) {
                if (!line.startsWith('data: ')) continue
                try {
                  handleEvent(JSON.parse(line.slice(6)))
                } catch {
                  /* 坏掉的一行跳过，不影响其余 */
                }
              }
            }
            return pump()
          })
          .catch((error) => {
            if (cancelled) return
            if (replyLine && replyLine.dataset.pending === '1') replyLine.remove()
            appendLine('error', '请求失败：' + (error && error.message ? error.message : String(error)))
          })
          .finally(() => {
            if (!cancelled) setBusy(false)
          })
      }

      send.addEventListener('click', submit)
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          submit()
        }
      })
      // 在下拉里换模型，列表上的「使用中」也要跟着换。
      select.addEventListener('change', () => {
        if (typeof onPick === 'function') onPick(select.value)
      })

      return {
        /* 网关列表变了就重填下拉。选项内容没变就不动，免得把用户选的那个重置掉。 */
        setModels(models, currentId) {          const wanted = models.map((m) => m.id).join('\n')
          if (select.dataset.signature === wanted) return
          const previous = select.value
          select.dataset.signature = wanted
          select.textContent = ''
          for (const model of models) {
            const option = document.createElement('option')
            option.value = model.id
            option.textContent = model.label + '  ·  ' + model.id
            select.appendChild(option)
          }
          // 优先留住用户刚选的；否则落到 Claude Code 当前那个；再否则第一个。
          if (previous && models.some((m) => m.id === previous)) select.value = previous
          else if (currentId && models.some((m) => m.id === currentId)) select.value = currentId
          else if (models.length) select.value = models[0].id
        },
        /* 会话复用的开关状态由宿主存，这里只是把它画出来。 */
        setResume(enabled) {
          resume.checked = enabled === true
        },
        /* 下拉里换了一个模型。列表上的「使用中」跟着它走 ——
         * 用户在这一页选了谁，谁就是这一页正在用的那个。 */
        select(modelId) {
          if (!modelId) return
          const exists = Array.from(select.options).some((option) => option.value === modelId)
          if (exists) select.value = modelId
        },
        dispose() {
          cancelled = true
        },
      }
    }

    /* 网关卡片：先答「在不在」，在线的话把它有哪些模型一起列出来。
     * 模型是跟着探测结果一起来的 —— 同一个请求已经在拿这份数据了，
     * 没有理由为了显示它再发一次。 */
    function renderGateways(container, testPanel, registerMarkSelected) {
      const card = el('section', 'cr-card')

      const head = el('div', 'cr-head')
      head.appendChild(el('div', 'cr-title', '本地网关'))
      const sub = el('div', 'cr-sub', '正在探测…')
      head.appendChild(sub)
      card.appendChild(head)

      const list = el('div', 'cr-list')
      card.appendChild(list)

      // 「想用哪个」那一排开关。放在列表上面 —— 先决定看谁，再看它怎么样。
      const toggleBar = el('div', 'cr-toggles')
      card.insertBefore(toggleBar, list)

      /* 画开关。每一项是一个按钮，按下去就切，切完重新拉一次网关状态 ——
       * 关掉的网关宿主不会探测，列表也得跟着变。 */
      function renderToggles(toggles) {
        toggleBar.textContent = ''
        if (!toggles.length) return
        for (const item of toggles) {
          const pill = el('button', 'cr-toggle')
          pill.type = 'button'
          pill.dataset.on = item.enabled ? '1' : '0'
          pill.textContent = item.name || item.id
          pill.title = item.enabled ? '点一下关掉' : '点一下打开'
          pill.addEventListener('click', () => {
            if (pill.dataset.busy === '1') return
            pill.dataset.busy = '1'
            fetch(`${API}/toggles`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: item.id, enabled: !item.enabled }),
            })
              .then((response) => response.json())
              .then((payload) => {
                if (!payload || !payload.ok) throw new Error((payload && payload.error) || '保存失败')
                if (!cancelled) load()
              })
              .catch((error) => {
                console.warn('[dsh-concierge-routing] 开关保存失败：' + (error && error.message ? error.message : String(error)))
                pill.dataset.busy = ''
              })
          })
          toggleBar.appendChild(pill)
        }
      }

      container.appendChild(card)

      let cancelled = false

      /* 列表里「使用中」那个模型。
       *
       * 它不是 Claude Code 配置里那个 —— 是用户在这里选中的那个，测试框
       * 也跟着它走。两者分开是有意的：测试用 --model 临时指定，不该去改
       * 配置文件；但用户在看这个页面时，「我选的」才是他要的那个。
       *
       * 第一次加载时没有选择，落到 Claude Code 配置里那个，这样打开就能
       * 看到现在的实际状态。 */
      let selectedId = ''
      let loadedOnce = false

      const renderList = (gateways, allModels) => {
        list.textContent = ''
        for (const gw of gateways) {
          const row = el('div', 'cr-row')
          const dot = el('span', 'cr-dot')
          dot.dataset.up = gw.up ? '1' : '0'
          row.appendChild(dot)
          row.appendChild(el('span', 'cr-name', gw.name || gw.id))
          const state = el('span', 'cr-state')
          state.textContent = gw.up
            ? (gw.base || '').replace(/^https?:\/\//, '')
            : (gw.error ? '没响应' : '未运行')
          row.appendChild(state)
          list.appendChild(row)

          // 在线就把它有哪些模型列在下面
          const models = Array.isArray(gw.models) ? gw.models : []
          if (gw.up && models.length) {
            const box = el('div', 'cr-models')
            for (const model of models) {
              const item = el('div', 'cr-model')
              item.dataset.modelId = model.id
              item.appendChild(el('span', 'cr-model-label', model.label || model.id))
              const ctx = formatContext(model.contextLength)
              if (ctx) item.appendChild(el('span', 'cr-model-ctx', ctx))
              item.appendChild(el('span', 'cr-model-id', model.id))
              // 正在用的那个标出来 —— 不然点完只能靠一闪的绿色猜。
              if (selectedId && model.id === selectedId) {
                item.dataset.current = '1'
                item.appendChild(el('span', 'cr-current-tag', '使用中'))
              }
              // 点一下切过去。只有 magpie 有写入口，别的网关先不给点击。
              if (gw.id === 'magpie') {
                item.dataset.clickable = '1'
                item.title = '切到 ' + (model.label || model.id)
                item.addEventListener('click', () => {
                  switchTo(gw.id, model.id, item, markSelected)
                })
              }
              box.appendChild(item)
            }
            list.appendChild(box)
          } else if (gw.up) {
            list.appendChild(el('div', 'cr-models cr-model', '这个网关没有列出任何模型'))
          }
        }
        void allModels
      }

      /* 切换成功之后：这一行变成「使用中」，别的行摘掉。
       * 不重新拉整份列表 —— 换一次高亮不值得再探一遍网关。 */
      function markSelected(modelId) {
        selectedId = modelId
        for (const node of list.querySelectorAll('.cr-model')) {
          if (node.dataset.modelId === modelId) {
            node.dataset.current = '1'
            if (!node.querySelector('.cr-current-tag')) {
              node.appendChild(el('span', 'cr-current-tag', '使用中'))
            }
          } else if (node.dataset.current === '1') {
            node.dataset.current = ''
            const tag = node.querySelector('.cr-current-tag')
            if (tag) tag.remove()
          }
        }
        // 测试框跟着切 —— 列表选谁，就测谁。
        testPanel.select(modelId)
      }

      // 把「使用中」的更新交给外面 —— 测试框下拉换模型时要回调到这里。
      if (typeof registerMarkSelected === 'function') registerMarkSelected(markSelected)

      const load = () => {
        fetch(`${API}/gateways`, { cache: 'no-store' })          .then((response) => response.json())
          .then((payload) => {
            if (cancelled) return
            if (!payload || !payload.ok) throw new Error((payload && payload.error) || '宿主返回异常')
            renderToggles(Array.isArray(payload.toggles) ? payload.toggles : [])
            const configuredId = payload.current && payload.current.ok ? payload.current.model : ''
            const gateways = Array.isArray(payload.gateways) ? payload.gateways : []
            list.textContent = ''
            if (!gateways.length) {
              list.appendChild(el('div', 'cr-empty', '没有启用任何网关 —— 在上面打开一个'))
              sub.textContent = ''
              return
            }

            // 测试框的模型下拉跟着网关列表走 —— 列表里有什么就能测什么。
            const allModels = []
            for (const gw of gateways) {
              for (const model of (gw.models || [])) {
                allModels.push({ gateway: gw.id, id: model.id, label: model.label || model.id })
              }
            }

            // 首次加载（或选中的那个被关掉/下线了）时回到配置里那个。
            if (!loadedOnce || !allModels.some((m) => m.id === selectedId)) {
              selectedId = configuredId
              loadedOnce = true
            }

            renderList(gateways, allModels)

            const modelTotal = Number(payload.modelCount) || 0
            const shown = allModels.some((m) => m.id === selectedId)
            const currentNote = selectedId && !shown ? ` · 当前 ${selectedId}（不在已启用的网关里）` : ''
            sub.textContent = (payload.upCount > 0
              ? `${payload.upCount} / ${gateways.length} 在线 · ${modelTotal} 个模型`
              : '一个都没开') + currentNote

            testPanel.setModels(allModels, selectedId)
            testPanel.setResume(Boolean(payload.resume))
          })
          .catch((error) => {
            if (cancelled) return
            list.textContent = ''
            list.appendChild(el('div', 'cr-empty', '取不到网关状态：' + (error && error.message ? error.message : String(error))))
            sub.textContent = ''
          })
      }

      load()

      return () => {
        cancelled = true
      }
    }

    function renderRouting(host) {
      ensureStyle()
      const root = el('div', 'cr-root')
      host.appendChild(root)
      // 测试框要在网关卡片之后创建，但网关卡片要能反过来喂它模型列表 ——
      // 所以先建对象、再把它交进去。
      //
      // 反向那条线也通着：在测试框下拉里换模型，列表上的「使用中」跟着走。
      // 用户在这一页选了谁，谁就是这一页正在用的那个。
      let markSelectedRef = null
      const testPanel = createTestPanel(root, (modelId) => {
        if (typeof markSelectedRef === 'function') markSelectedRef(modelId)
      })
      const gateways = renderGateways(root, testPanel, (fn) => { markSelectedRef = fn })
      const disposers = [gateways, () => testPanel.dispose()]
      return () => {
        for (const dispose of disposers) {
          if (typeof dispose === 'function') {
            try { dispose() } catch { /* 单个清理失败不影响其他 */ }
          }
        }
        if (root.parentNode) root.parentNode.removeChild(root)
      }
    }

    return {

      inject: [],

      apply() {
        whenConciergeReady((api) => {
          api.registerTab({
            key: TAB_KEY,
            title: TAB_TITLE,
            order: 70,
            render: renderRouting,
          })
        })
      },

    }

  },

})
