

/**

 * dsh-concierge — Client half.

 * A dashboard-style settings page plus a top notification strip.

 */

window.__ModuleLoader__.load({

  id: 'dsh-concierge',

  factory(require) {

    const React = require('react')

    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      /* react-dom 不在共享模块表里时退回原来的内联渲染 */
    }

    const h = React.createElement

    const NS = 'dsh-concierge'

    const API = '/dsh-concierge'

    /* 功能总开关的客户端镜像。
     *
     * 宿主那份（features.json）是唯一真值，这里只缓存它，供各个 install / apply
     * 函数同步判断。默认全关：还没读到宿主之前，一律当关处理 —— 宁可不生效，
     * 也不要在用户没开的时候先把样式和监听挂上去。
     *
     * 关掉之后的动作分两种：
     *   - 挂上去的东西要撤干净（样式表、全屏节点、观察器、定时器）；
     *   - 撤不掉的（已经注册的 rAF）要自己判断开关，不再产出。 */
    const features = { look: false, prompts: false, perf: false }
    let featuresReady = false
    const featureListeners = new Set()

    function featureOn(key) {
      return featuresReady === true && features[key] === true
    }

    function notifyFeatureListeners() {
      for (const listener of [...featureListeners]) {
        try {
          listener()
        } catch {
          /* 一个监听出错不影响别的 */
        }
      }
    }

    function featureUpdate(patch) {
      let changed = false
      for (const key of ['look', 'prompts', 'perf']) {
        if (typeof patch[key] === 'boolean' && features[key] !== patch[key]) {
          features[key] = patch[key]
          changed = true
        }
      }
      if (changed) notifyFeatureListeners()
      return changed
    }

    function useFeaturesReady() {
      const [ready, setReady] = React.useState(featuresReady)
      React.useEffect(() => {
        const listener = () => setReady(featuresReady)
        featureListeners.add(listener)
        return () => featureListeners.delete(listener)
      }, [])
      return ready
    }

    let featuresRetryTimer = 0

    async function loadFeatures(attempt = 0) {
      try {
        const response = await fetch(`${API}/features`, { cache: 'no-store' })
        const body = await response.json().catch(() => null)
        if (!response.ok || !body || body.ok !== true) throw new Error('features unavailable')
        const wasReady = featuresReady
        featuresReady = true
        const changed = featureUpdate(body)
        if (!wasReady && !changed) notifyFeatureListeners()
      } catch {
        // 读不到就保持全关（不偷偷开），但不能因为一次启动抖动整个会话都当关闭：
        // 过几秒自动重试几次，宿主起来后功能自己恢复。
        if (attempt < 3 && typeof setTimeout === 'function') {
          if (featuresRetryTimer) clearTimeout(featuresRetryTimer)
          featuresRetryTimer = setTimeout(() => { void loadFeatures(attempt + 1) }, 2000 * (attempt + 1))
        }
      }
    }

    async function saveFeatures(patch) {
      const response = await fetch(`${API}/features`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || !body || body.ok === false) {
        throw new Error(body && body.error ? body.error : `HTTP ${response.status}`)
      }
      const wasReady = featuresReady
      featuresReady = true
      const changed = featureUpdate(body)
      if (!wasReady && !changed) notifyFeatureListeners()
      return body
    }

    // Present only inside the Desktop shell (dsh-app://app); Web has no native updater.

    const DESKTOP_UPDATES = (() => {

      try {

        return window.dshDesktop && window.dshDesktop.updates ? window.dshDesktop.updates : null

      } catch {

        return null

      }

    })()

    function createStore() {

      let state = null

      const listeners = new Set()

      return {

        get: () => state,

        set(next) {

          state = next

          for (const listener of [...listeners]) listener()

        },

        subscribe(listener) {

          listeners.add(listener)

          return () => listeners.delete(listener)

        },

      }

    }

    const bannerStore = createStore()

    // The Host owns the restart helper now that dsh-desktop-restart is gone.

    async function requestRestart() {

      try {

        const response = await fetch(`${API}/restart`, { method: 'POST' })

        const body = await response.json().catch(() => null)

        if (!response.ok || !body || body.ok === false) {

          return { ok: false, error: body && body.error ? body.error : `HTTP ${response.status}` }

        }

        return { ok: true }

      } catch (error) {

        return { ok: false, error: error && error.message ? error.message : String(error) }

      }

    }

    /* ---------------------------------------------------------- performance -- */

    const perf = {

      fps: 60,

      refresh: 60,

      refreshOverride: 0,

      history: [],

      peak: 0,

      samples: [],

      rows: 0,

      streaming: false,

      longTasks: 0,

      blocking: 0,

      mode: 'normal',

      // Off by default. Auto degrade flips between normal and low mode based
      // on sampled FPS, and each flip changes animations and transitions
      // across the page, which reads as stutter that comes and goes. The
      // sample is taken while streaming, i.e. exactly when FPS is lowest, so
      // it tends to oscillate. Turn it on only if a slow machine needs it.
      auto: false,

      // 壁纸渲染：和全局性能共用一套设置。

      // 画质只调分辨率倍率和特效，帧率由 refreshOverride 约束，

      // 所以「低」档也是流畅的，只是画面糊一点。

      // 0 = 跟随上面的刷新率上限

      // 默认关：笔记本拔电就停壁纸，用户会以为「视频切了不播」。

      // 真要用这个开关再手动打开。

      // Off by default: freezing every animation in the chat flow also freezes

      // the thinking/streaming indicators, which reads as "the app is stuck".

      longPref: false,

      forced: false,

      // Opt-in: make the sidebar collapse instant instead of animated.

      noAnim: false,

      low: false,

      longActive: false,

    }

    const perfListeners = new Set()

    const perfUpdate = (patch) => {

      Object.assign(perf, patch)

      for (const listener of [...perfListeners]) listener()

    }

    const longTaskLog = []

    // v2: the older key remembered auto/long modes that are now opt-in.

    const PERF_STORAGE_KEY = 'dsh-concierge:perf:v2'

    // 只记录用户手动打开过的那几个降档开关。和上面那份总存档分开存，
    // 是为了让「默认关闭」不被历史存档里的旧 true 劫持（见 readPerfPrefs）。
    const PERF_TOGGLES_KEY = 'dsh-concierge:perf:toggles:v1'

    const PERF_TOGGLE_NAMES = ['auto', 'longPref']

    function readPerfToggles() {

      try {

        const raw = localStorage.getItem(PERF_TOGGLES_KEY)

        if (!raw) return

        const parsed = JSON.parse(raw)

        if (!parsed || typeof parsed !== 'object') return

        for (const name of PERF_TOGGLE_NAMES) {

          if (typeof parsed[name] === 'boolean') perf[name] = parsed[name]

        }

      } catch {

        /* keep defaults */

      }

    }

    function writePerfToggles() {

      try {

        const out = {}

        for (const name of PERF_TOGGLE_NAMES) out[name] = Boolean(perf[name])

        localStorage.setItem(PERF_TOGGLES_KEY, JSON.stringify(out))

      } catch {

        /* storage unavailable */

      }

    }

    // Only animation timing is touched: changing backdrop-filter or box-shadow

    // repaints the whole chat and reads as a flash, so those are left alone.

    const PERF_CSS = `

html[data-dsh-perf="low"] [data-conversation-region] *,

html[data-dsh-perf="low"] [data-conversation-region] {

  animation-duration: 0s !important;

  animation-delay: 0s !important;

  transition-duration: 0s !important;

}

html[data-dsh-perf="long"] [data-slot="conversation.chat.flow"] * {

  animation-duration: 0s !important;

  animation-delay: 0s !important;

  transition-duration: 0s !important;

}

/* The sidebar itself is cheap to lay out but expensive to repaint while it

   changes width; isolating it keeps that work off the conversation. */

[data-animating] [data-dsh-sidebar] {

  contain: layout paint;

}

/* Opt-in: zero out the 0.3s width animation. The collapse then costs exactly

   one reflow instead of ~36, at the price of the sliding motion. */

html[data-dsh-noanim="1"] [data-animating] {

  --ds-transition-duration-slow: 0s !important;

}

`

    // Glass skin: a wallpaper layer behind everything plus backdrop-filter on the

    // surfaces that paint a background. The tokens stay translucent (set through

    // the official theme service), so the frost reads as real depth instead of a

    // flat tint. Inert unless html[data-dsh-glass="1"] is on.

    const LOOK_CSS = `

/* Keep the root OPAQUE. Chromium can only treat the frame as opaque (and let

   Windows composite it without a per-frame blend) when the root background has

   no alpha; a transparent root forces the compositor to blend the page with the

   window surface every frame. The wallpaper layer sits at z-index: -1, i.e.

   above this background, so nothing changes visually. */

/* 画布色在这里定义：玻璃一套、原生一套。玻璃的根层、壁纸基色、过渡兜底全部从

   --dsh-canvas 派生；原生用官方的 #fff / #151517，不覆盖任何 token。

   根层必须不透明：Chromium 只在「整帧判定为不透明」时才允许在窗口尺寸跳变时

   拉伸上一帧；非不透明的帧只能等下一次提交，那一两帧就露出窗口表面色

   （拖边框白带、全屏闪白都是这个原因）。 */

html[data-dsh-glass="1"] {

  --dsh-canvas: #eef1f8;

  background-color: var(--dsh-canvas) !important;

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] {

  --dsh-canvas: #0e1116;

  background-color: var(--dsh-canvas) !important;

}

html[data-dsh-glass="1"] body,

html[data-dsh-glass="1"] #root { background-color: var(--dsh-canvas) !important; }

/* 「原生」没有壁纸层，画布同样从 --dsh-canvas 派生。深色用 body 上的

   data-ds-dark-theme 判断：原生不走玻璃那套 scheme 属性。

   值必须是**官方**的画布色（neutral-bluish-00 / -950 = #fff / #151517），

   不能用玻璃那套 #eef3fa：原生下的卡片是官方白 #fff，画布一旦偏蓝，

   卡片和周围就对不上——「原生（纯白）」也就名不副实了。 */

html[data-dsh-skin="native"] { --dsh-canvas: #ffffff; }

html[data-dsh-skin="native"]:has(body[data-ds-dark-theme]) { --dsh-canvas: #151517; }

html[data-dsh-skin="native"],

html[data-dsh-skin="native"] body,

html[data-dsh-skin="native"] #root { background-color: var(--dsh-canvas) !important; }

/* The frost lives on the wallpaper itself: one blurred layer covers every

   translucent surface, instead of paying a backdrop-filter per panel (each one

   reads the pixels behind it and runs a blur kernel, so the cost scales with

   area). Panels only keep a light blur where depth reads best: overlays.

   It is a real element (not body::before) so no ancestor stacking context can

   swallow it. */

/* 玻璃的统一色温：所有面板、侧边栏、顶栏的半透明底都从这一个值派生，

   避免「有的面是纯白、有的是冷调」这种不一致。 */

html[data-dsh-glass="1"] {

  --dsh-tint-rgb: 248, 250, 252;

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] {

  --dsh-tint-rgb: 26, 28, 32;

}

#dsh-concierge-glass { display: none; }

html[data-dsh-glass="1"] #dsh-concierge-glass {

  display: block;

  position: fixed;

  inset: 0;

  z-index: -1;

  pointer-events: none;

  overflow: hidden;

}

/* 应用在 boot 时给 body 写了不透明背景：

     body{background-color:#fff}   （深色 #151517，见 bootThemeStyle）

   而壁纸层是 z-index: -1——**正好被 body 的背景盖住**。于是无论怎么改壁纸、

   怎么调光斑，看到的永远是 body 那层白。玻璃皮肤必须把这一层让开。

   **只让 body 和 #root 透明，html 必须不透明。** 这条是 0.7.0 定的，别改回去：

   html 一透明，整帧就被 Chromium 判定为非不透明，窗口尺寸跳变时它不肯拉伸

   上一帧，只能等下一次提交 —— 拖边框白带、全屏闪白、缩放时边缘露色，

   都是这一个机制。完整排查过程（15 条死路）见 docs/RESIZE-BAND.md。

   排查这类问题的一个坑：CUA 截图会带上窗口外的桌面像素，按窗口 rect 用

   CopyFromScreen 抓图也会。判断「边缘颜色」之前先确认抓到的确实是窗口内容。 */


html[data-dsh-glass="1"],

html[data-dsh-glass="1"] body,

html[data-dsh-glass="1"] #root {

  background: transparent !important;

}

/* 无边框窗口。窗口本身是 backgroundColor #00000000 + backgroundMaterial acrylic，

   DWM 一直在窗口后面画桌面壁纸的模糊——只是被页面铺满的不透明底盖住了。

   做法按 Electron 官方「自定义窗口样式」的配方：**内容自己内缩，外圈留空**。

   不用 clip-path——它的 inset 是相对元素自己的参考盒算的，元素盒子不在窗口原点

   时整个切口会跟着偏移。

   内缩用 body 的透明 border：border 参与布局，所以菜单栏、#root 这些 body 的

   子节点会一起向内缩；overflow: hidden 把绘制裁在 padding box 上。

   现在 --dsh-edge 和 --dsh-edge-radius 都是 0：内容铺满窗口、方角、没有透明角。

   两个值只在这里定义一次，要留边或圆角就改它们。 */

html[data-dsh-edge="1"] {

  /* 0 = 内容铺满窗口，只保留无边框。想要「留一圈露出桌面」就把它调大

     （10px 是之前试过的值），但那样窗口边缘会多出一条 10px 的亚克力带。 */

  --dsh-edge: 0px;

  /* 0 = 方角。圆角会让四角没有页面像素，窗口又是透明的，于是四个角透出桌面；

     不想要透明角就保持 0。 */

  --dsh-edge-radius: 0px;

  /* 顶部 40px 是 Windows 的 WCO 遮罩，颜色来自这个 token。玻璃皮肤给的是

     alpha 0.004——几乎透明但不是零，它会在顶部盖一层极淡的白，和左右下三边

     形成一条线。留边模式下必须完全透明。

     用 rgba(1,0,0,0) 而不是 rgba(0,0,0,0)：后者在部分 Electron 版本会回退成

     默认帧色，前者是实测可用的逃生值。 */

  --dsw-specific-sidebar-fill: rgba(1, 0, 0, 0) !important;

}

html[data-dsh-edge="1"],

html[data-dsh-edge="1"] body,

html[data-dsh-edge="1"] #root { background: transparent !important; }

html[data-dsh-edge="1"] body {

  box-sizing: border-box;

  border: var(--dsh-edge) solid transparent;

  /* 外半径 = 内半径 + 边距，padding box 上剩下的圆角正好是 --dsh-edge-radius */

  border-radius: calc(var(--dsh-edge) + var(--dsh-edge-radius));

  overflow: hidden;

}

/* 壁纸是 fixed，不参与 body 的 border 布局，所以自己内缩同样的距离、用同样的

   内半径，才能和内容严丝合缝。 */

html[data-dsh-edge="1"] #dsh-concierge-glass {

  inset: var(--dsh-edge);

  border-radius: var(--dsh-edge-radius);

  overflow: hidden;

}

/* 全屏 / 改尺寸的过渡期（约 200ms）把根层铺实。窗口是真透明的，新露出的区域在

   下一帧提交前会露出桌面；铺成和壁纸同色的实色之后整帧重新判定为不透明，

   合成器就能拉伸上一帧，露出来的是内容。颜色同样走 --dsh-canvas。 */

html[data-dsh-edge="1"][data-dsh-edge-settle="1"],

html[data-dsh-edge="1"][data-dsh-edge-settle="1"] body,

html[data-dsh-edge="1"][data-dsh-edge-settle="1"] #root {

  background-color: var(--dsh-canvas) !important;

}

/* The wallpaper stays SHARP. Frost comes from each panel blurring what is

   behind it (backdrop-filter); pre-blurring the wallpaper leaves nothing to

   blur, so panels read as tinted boxes instead of glass. */

#dsh-concierge-glass > div:first-child {

  position: absolute;

  inset: 0;

  /* 单层渐变：多层 background-image + background-size/repeat 一旦有一处写错，

     整条声明会被丢弃，表现为「这一层什么都不画」。单层最不容易出错。 */

  /* 配色可切（LOOK_PALETTES）：--dsh-wall 由 applyPalette() 写到 html 上，

     没设就用默认这组粉蓝紫。 */

  background: linear-gradient(160deg, #ffe6f2 0%, #e8efff 46%, #efe6ff 100%);

}

/* 配色切换：默认那条规则永远画字面渐变，选别的配色时靠 html 上的

   data-dsh-palette 覆盖。不用 var(--dsh-wall, 默认值) 兜底——变量一旦被

   赋成非法值，var 的默认值也会失效，壁纸层就什么都不画（整页露出画布色）。 */

html[data-dsh-palette="sunset"] #dsh-concierge-glass > div:first-child {

  background: linear-gradient(160deg, #ffe9e0 0%, #fff0f5 46%, #f5e9ff 100%);

}

html[data-dsh-palette="custom"] #dsh-concierge-glass > div:first-child {

  background: var(--dsh-wall-custom, linear-gradient(160deg, #ffe6f2 0%, #e8efff 46%, #efe6ff 100%));

}

/* 彩色光斑用伪元素各铺一层：每个元素只有**一条** background，不会像多层

   background-image 那样一处不合法就整条丢弃（0.17.4 之前就是这么白的）。 */

#dsh-concierge-glass > div:first-child::before,

#dsh-concierge-glass > div:first-child::after {

  content: "";

  position: absolute;

  inset: 0;

  pointer-events: none;

}

#dsh-concierge-glass > div:first-child::before {

  background: var(--dsh-blob-a, radial-gradient(1150px 860px at 14% -8%, rgba(255, 224, 240, 0.95) 0%, rgba(255, 224, 240, 0) 58%));

}

#dsh-concierge-glass > div:first-child::after {

  background: var(--dsh-blob-b, radial-gradient(1000px 780px at 90% 2%, rgba(212, 228, 255, 0.95) 0%, rgba(212, 228, 255, 0) 60%));

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] #dsh-concierge-glass > div:first-child {

  background: var(--dsh-wall-dark, linear-gradient(160deg, #12161f 0%, #0f141c 46%, #141220 100%));

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] #dsh-concierge-glass > div:first-child::before {

  background: radial-gradient(1150px 860px at 14% -8%, rgba(72, 44, 78, 0.75) 0%, rgba(72, 44, 78, 0) 58%);

}

/* 自定义壁纸（图片/视频）时把两层彩色光斑藏掉。

   它们是给预设渐变加氛围的，但伪元素画在壁纸层的**上面**：

   图片模式下两个都在图片上，视频模式下 ::after 压在视频右上角，

   表现就是「壁纸被一层粉/蓝光晕洗掉了」。 */

html[data-dsh-wall="custom"] #dsh-concierge-glass > div:first-child::before,

html[data-dsh-wall="custom"] #dsh-concierge-glass > div:first-child::after {

  display: none;

}

/* 场景壁纸（WebWallGL）的容器：铺满媒体盒子，独占一层合成。
   contain: layout paint 让它不影响祖先布局、也不让每帧的重绘扩散出去；
   transform: translateZ(0) 把它钉成独立合成层 —— 与 <video> 那条同一个理由：
   壁纸每帧都在变，上面每一层半透明都要重新混合一遍。 */
#dsh-concierge-glass > div:first-child > .dsh-concierge-scene {
  position: absolute;
  inset: 0;
  contain: layout paint;
  transform: translateZ(0);
  opacity: 0;
  transition: opacity 320ms ease-out;
}

/* 视频壁纸下把顶栏和侧栏改成实底。

   它们原来盖在壁纸上做半透明，壁纸是静态渐变时合成器可以缓存；

   但视频每帧都在变，上面每一层半透明都要跟着重新混合一遍 —— 这是

   视频壁纸下最贵的一项，比解码还贵。改成实底之后它们就是静态层。 */

html[data-dsh-wall-video="1"] [class*="_sidebarCol"],

html[data-dsh-wall-video="1"] #dsh-concierge-top,

html[data-dsh-wall-video="1"] [class*="_bottomRow"] {

  background-color: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 100%, transparent) !important;

  backdrop-filter: none !important;

  -webkit-backdrop-filter: none !important;

}

/* 视频模式下关掉颗粒层。

   颗粒是铺在玻璃根层上的一个全屏 SVG 噪声伪元素。静态壁纸下它是缓存好的

   静态层；视频下它每帧都要和变化的画面重新混合一次，等于给整屏加了一次

   per-frame 全屏 blend。

   官方从来不这么干——它全站 24 处无限动画全是图标级小元素。 */

/* 整窗纱帘 —— 对所有壁纸类型生效（预设渐变 / 图片 / 视频）。
   之前只挂在视频模式下，切到图片或预设渐变就没了。
   现在挂在 #dsh-concierge-glass 的 ::before 上：它铺满整个窗口、
   在壁纸之上、所有内容之下，侧栏 / 顶栏 / 对话区 / 输入区一处不漏。
   （::after 是颗粒层的位置，不能用，所以用 ::before。）

   强度刻意压低（.26 / .18）：用户明确要求**壁纸必须看得见**，
   宁可字弱一点也不能把画面盖成一片白。 */
html[data-dsh-glass="1"] #dsh-concierge-glass::before {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  /* 必须抬到子元素之上。::before 是元素自己的伪元素，绘制顺序在子元素**之前**，
     而视频是它的真实子元素 —— 不加 z-index 的话视频永远盖在纱帘上面，
     纱帘强度调到多少都没用（这正是之前调 .26→.42 全无效果的原因）。
     glass 根层本身 z-index:-1 且自成 stacking context，所以这里的 z-index:1
     只在它内部起作用，不会跑到内容上面去。 */
  z-index: 1;
  /* 均匀，不做上厚下薄。之前是 .26→.18 的渐变，导致顶部提亮过、
     底部（刷新与重启那一串）几乎没有纱帘。 */
  background-color: rgba(255, 255, 255, var(--dsh-concierge-veil, .34));
}
html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] #dsh-concierge-glass::before {
  background-color: rgba(0, 0, 0, var(--dsh-concierge-veil, .34));
}
/* 侧栏底部的条目（刷新与重启 / 会话与工作区 / 用户名）也是层级灰，
   而且它们是 button，被上面那条 :is(span, p, a, small, time) 排除了。
   侧栏的按钮都是透明底，提字色不会出现深底深字。 */
html[data-dsh-glass="1"] [class*="_sidebarCol"] button,
html[data-dsh-glass="1"] [class*="_sidebarCol"] button :is(span, div, small, time) {
  color: var(--dsw-alias-label-primary) !important;
}
html[data-dsh-glass="1"] [class*="_sidebarCol"] :is(svg, svg *) {
  color: var(--dsw-alias-label-secondary) !important;
}

/* 顶栏的字也是层级灰（应用 / 编辑 那一排），压在亮壁纸上同样发灰。
   和侧栏一样提到主字色。
   顶栏的按钮都是透明底的图标钮，提字色不会出现「深底深字」。 */
/* 品牌区（deepseek 字 + 鲸鱼 logo）也是中灰，压在亮壁纸上糊。
   选择器沿用本文件 L864 已经在用的那组（_logo / _wordmark / _appTitle / _brand），
   是插件里已验证过的锚点，不是新猜的。
   鲸鱼是 svg，fill 写死的话改 color 没用，所以 fill 一起改成 currentColor，
   让它跟着字色走。 */
html[data-dsh-glass="1"] :is(
  [class*="_logo"], [class*="_Logo"], [class*="_wordmark"], [class*="_appTitle"], [class*="_brand"]
) {
  color: var(--dsw-alias-label-primary) !important;
}
/* 注意：不要给这些 svg 强制 fill。
   实测结构：品牌区是一个 <button class="..._brand">，里面两个 svg。
   「deepseek」字形和鲸鱼、以及 HARNESS 的深色底片，都是 fill="currentColor"
   —— 只要把外层的 color 提到主字色，它们会自己跟上。
   但 HARNESS 那三个字用的是 fill="var(--dsw-alias-label-primary-inverted)"（白），
   强行 fill: currentColor 会把它们刷成深色，压在深底片上就看不见了。 */

/* 品牌区（deepseek 字 + 鲸鱼 + HARNESS 徽标）实测结构：
   <button class="wtg9ga_brand"> → span.wtg9ga_brandIdentity
     → span.wtg9ga_brandMark  (鲸鱼 svg，path fill="currentColor")
     → span.wtg9ga_brandName  (deepseek svg + HARNESS 底片 rect fill="currentColor"
                               + HARNESS 三字 fill="var(--dsw-alias-label-primary-inverted)")
   灰的是外层 button 的 color（次级 token）。只提 color，不动 fill。 */
html[data-dsh-glass="1"] [class*="_brandIdentity"],
html[data-dsh-glass="1"] [class*="_brandName"],
html[data-dsh-glass="1"] [class*="_brandMark"],
html[data-dsh-glass="1"] [class*="_brand"] {
  color: var(--dsw-alias-label-primary) !important;
  -webkit-text-fill-color: var(--dsw-alias-label-primary) !important;
}

/* 顶栏「应用 / 编辑」那排菜单项。
   实测 HTML：<button type="button" role="menuitem" aria-haspopup="menu" ...>
   —— role 是**真实属性**，不是浏览器算出来的隐式角色，所以这条锚点是可靠的。
   和下面那条 token 提亮并存：token 管全局，这条保证顶栏一定生效。 */
html[data-dsh-glass="1"] [role="menuitem"],
html[data-dsh-glass="1"] [role="menuitem"] :is(span, div, small) {
  color: var(--dsw-alias-label-primary) !important;
  /* 关键：如果宿主用 -webkit-text-fill-color 设过字色，
     只改 color 是不生效的 —— 那个属性优先于 color 决定文字最终颜色。
     这是「改了没反应」最典型的原因之一。 */
  -webkit-text-fill-color: var(--dsw-alias-label-primary) !important;
}

/* 次级字色整体提亮一档 —— 不再逐个元素去盖。
   DevTools 看到的 #5D6470 不是硬编码，它正是 --dsw-alias-label-secondary
   在浅色主题下的值（本文件 L4601：pair('#5d6470', '#9aa3b2')）。
   所以顶栏、侧栏图标、菜单项那些「发灰」的地方都是继承这一个 token 来的。

   覆盖 token 比猜选择器稳得多：不需要知道任何类名 / role / 属性，
   一次覆盖所有用到 secondary 的地方，DSH 以后加新元素也自动跟上。
   层次还在 —— 只是把「淡」变成「稍微淡一点」，不是全拉平成 primary。

   之前按 role 为 menu 项去命中是错的：那是浏览器算出来的隐式 ARIA 角色，
   HTML 里并没有这个属性，所以那条规则永远不会生效。 */
html[data-dsh-glass="1"] {
  --dsw-alias-label-secondary: color-mix(in srgb, var(--dsw-alias-label-primary) 42%, #5d6470);
  --dsw-alias-label-tertiary: color-mix(in srgb, var(--dsw-alias-label-primary) 30%, #7a8290);
}
html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] {
  --dsw-alias-label-secondary: color-mix(in srgb, var(--dsw-alias-label-primary) 48%, #9aa3b2);
  --dsw-alias-label-tertiary: color-mix(in srgb, var(--dsw-alias-label-primary) 34%, #7c8595);
}

/* 玻璃皮肤下表格边框被洗掉了：表头和分隔线都没了，两列直接并成一行行文字。
   用已知的 [data-conversation-region] 做作用域，不猜内部类名。 */
html[data-dsh-glass="1"] [data-conversation-region] table {
  border-collapse: collapse;
}
html[data-dsh-glass="1"] [data-conversation-region] :is(th, td) {
  border: 1px solid var(--dsw-alias-border-l2) !important;
  padding: 4px 8px !important;
}
html[data-dsh-glass="1"] [data-conversation-region] th {
  background: var(--uc-surface-2);
  font-weight: 600;
}

/* 侧栏的次级灰字提一档到主字色。
   侧栏用的是 --dsw-alias-label-secondary / tertiary，本来就是比正文浅一档的
   层级色；而侧栏底下是蓝紫天空、亮度比对话区低，同样的纱帘压上去，
   深灰字就更不明显。
   这里只提字色，不动纱帘 —— 既不把壁纸盖厚，也不会出现「侧栏比对话区亮」
   的分界。按钮不在此列，它的字色要跟自己的底色配套。 */
html[data-dsh-glass="1"] [class*="_sidebarCol"] :is(span, p, a, small, time) {
  color: var(--dsw-alias-label-primary) !important;
}
/* tooltip 必须排除在外。
   上面那条的 !important 作用域太宽：tooltip 如果挂在侧栏 DOM 里（不是 portal
   到 body），里面的 span 会被刷成主字色 —— 而 tooltip 的底是近黑的
   rgba(26,28,32,.94)，深底深字就看不见了。
   这里把 tooltip 的字色明确交回它自己的 token（白色）。 */
html[data-dsh-glass="1"] [class*="_sidebarCol"] :is(span, p, a, small, time):not([role="tooltip"] *) {
  color: var(--dsw-alias-label-primary) !important;
}
html[data-dsh-glass="1"] [role="tooltip"],
html[data-dsh-glass="1"] [role="tooltip"] * {
  color: var(--dsw-alias-label-primary) !important;
}

/* 视频模式下颗粒层照旧关掉（颗粒每帧和变化的画面重新混合，太贵） */
html[data-dsh-glass="1"][data-dsh-wall-video="1"] #dsh-concierge-glass::after {
  display: none !important;
}

/* 视频壁纸下的蒙层 —— 强度走 CSS 变量，不写死在规则里。
   同类插件的通行做法（dsh-background / dsh-wallpaper-bg / wallpaper-engine 系列）：
   都是「壁纸上面盖一层蒙层，文字交回宿主」，没有一个改字色。
   它们的三条共性这里都照做：
   ① 强度是一个变量（--dsh-concierge-veil），调数字不重绘；
   ② 浅色主题用**白**蒙层提亮（配深色字），深色主题用深蒙层；
   ③ 用 mask 横向淡出，画面另一侧保持干净。

   强度参考业界：浅色主题 55%~70%（dsh-wallpaper-bg 写死 55，
   dsh-background 默认 70）。这里取 52 / 38，比之前那档 38 / 28 提一档。 */

/* 蒙层只给「画面不可控」的壁纸加。
 *
 * 三色渐变是用户自己挑的，本来就适合看字 —— 再盖一层白只会把它冲淡，
 * 三个色看起来就剩一个色。所以那种壁纸不加蒙层。
 *
 * 视频和图片不一样：画面是外面来的，明暗不可控，浅色底上的深色字随时会被
 * 一张亮图吃掉，所以这两类保留蒙层。
 *
 * 判断靠 html 上的 data-dsh-wall 系列属性，它们由壁纸切换时写在根节点上。 */
html[data-dsh-glass="1"][data-dsh-wall-video="1"],
html[data-dsh-glass="1"][data-dsh-wall-image="1"] {
  --dsh-concierge-veil: .34;
  --dsh-concierge-veil-2: .18;
}

/* 三色渐变（预设或自定义）不加蒙层。 */
html[data-dsh-glass="1"] {
  --dsh-concierge-veil: 0;
  --dsh-concierge-veil-2: 0;
}
html[data-dsh-glass-scheme="dark"][data-dsh-wall-video="1"],
html[data-dsh-glass-scheme="dark"][data-dsh-wall-image="1"] {
  --dsh-concierge-veil: .34;
  --dsh-concierge-veil-2: .17;
}

/* 这里原来在动态壁纸下给会话区加 position: relative，为了给蒙层的 ::before
   做定位参照。那个 ::before 后来被预模糊层取代（见下面的 content: none），
   参照已经没有用户了，这条规则却还在。

   它有害：relative 让会话区成为包含块，而输入框座位（composerSeat）是靠
   JS 写 transform 固定在滚动口底部的 —— 包含块一变，它算出来的位置就跟着
   正文走。这也正好解释「只有动态壁纸时才有」：这条规则挂在
   [data-dsh-wall-video="1"] 上。 */

/* 这条规则不再改 position —— 保持宿主自己的布局。
   原来带的 :has(#dsh-concierge-glass video) 分支已删：视频在播时
   data-dsh-wall-video 一定会被设上，热路径上不必再做 :has 子树匹配。 */

/* 视频壁纸下不改文字颜色。
   白纱帘是把画面**提亮**的，那是为了配**深色字** —— 字白就自相矛盾了：
   亮的地方白字浮在亮底上照样看不清。
   所以这里不覆盖字色，交回宿主自己的深色；纱帘负责把画面提亮到够对比。
   这也是 dsh-background / deepseek-harness-background 那批插件的做法：
   蒙层解决可读性，不动文字。 */
/* 深色方案反过来：深色柔光 */
html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"][data-dsh-wall-video="1"] [data-conversation-region] :is(p, li, span, h1, h2, h3, h4, h5, h6, blockquote, td, th, dd, dt, strong, em, small, time),
html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"][data-dsh-wall-video="1"] [class*="_sidebarCol"] :is(span, div, p, a, small, time) {
  text-shadow: 0 1px 3px rgba(0, 0, 0, .72), 0 0 8px rgba(0, 0, 0, .48);
}

/* 视频壁纸下不改文字颜色。

   七天前 tooltip 那个 bug 是同一个成因：容器刷成浅色实底，字还是纯白，

   白字压浅底整块看不见。当时的修法是「保持深底白字」——底色和字色必须配套。

   现在气泡、刷新弹窗、品牌徽标的底色都在宿主手里，没有稳定选择器能一起改，

   所以这里不单方面改字色，交回宿主自己的配色（浅底深字）。 */

/* 这里原来有一条空的 :has(video) 规则，已删。 */

/* 品牌区只退出差值混合，不动颜色。

   之前这里连 color 一起强制成正文色，结果把 HARNESS 徽标自己的配色盖掉了

   （徽标底和字同源，一改就成了一个白块）。退出混合就够了。 */

html[data-dsh-glass="1"][data-dsh-wall-video="1"] :is(

  [class*="_logo"], [class*="_Logo"], [class*="_wordmark"], [class*="_appTitle"], [class*="_brand"]

),

html[data-dsh-glass="1"][data-dsh-wall-video="1"] :is(

  [class*="_logo"], [class*="_Logo"], [class*="_wordmark"], [class*="_appTitle"], [class*="_brand"]

) * {

  mix-blend-mode: normal !important;

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"][data-dsh-wall-video="1"] [data-conversation-region] :is(p, li, span, div, h1, h2, h3, h4, h5, h6, blockquote, td, th, dd, dt, strong, em, small, time),

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"][data-dsh-wall-video="1"] [class*="_sidebarCol"] :is(span, div, p, a, small, time) {

  text-shadow: 0 1px 3px rgba(0, 0, 0, .70), 0 0 10px rgba(0, 0, 0, .45);

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] #dsh-concierge-glass > div:first-child::after {

  background: radial-gradient(1000px 780px at 90% 2%, rgba(36, 56, 92, 0.8) 0%, rgba(36, 56, 92, 0) 60%);

}

/* 颗粒：铺在玻璃根层上的一个全屏伪元素，背景就是 SVG 噪声。

   变量 --dsh-grain 由 applyGrainImage() 写在 #dsh-concierge-glass 上；

   颗粒为 0、非玻璃皮肤或外观关掉时它是 none，这条规则就什么都不画。

   用独立的伪元素而不是并进壁纸层的 background：壁纸层那条 background 是

   单层渐变（多层的写法一处不合法就整条丢弃，0.17.4 白屏就是那么来的），

   再叠一层噪声会把那个坑重新挖回来。伪元素只画一条 background-image，

   和渐变互不影响。强度仍然烘进 SVG 自己的 opacity，元素上不挂 opacity。 */

html[data-dsh-glass="1"] #dsh-concierge-glass::after {

  content: "";

  position: absolute;

  inset: 0;

  pointer-events: none;

  /* 必须抬到子元素之上，和纱帘同一个道理。
   *
   * ::after 是元素自己的伪元素，绘制顺序在**子元素之前** —— 不设 z-index
   * 时颗粒被视频 / 壁纸层整个盖住，滑块从 0 拖到 60 画面一动不动，
   * 反馈就是「颗粒没生效」。
   *
   * 2 而不是 1：纱帘（::before）是 1，颗粒要压在纱帘上面，
   * 否则被纱帘那层半透明白再洗一遍，颗粒又淡到看不见。
   * 玻璃根层自身 z-index:-1 且自成 stacking context，
   * 这里的 2 只在它内部生效，不会盖到正文上。 */
  z-index: 2;

  background-image: var(--dsh-grain, none);

  background-repeat: repeat;

}

/* 顶部那条 40px（窗口按钮所在的标题栏）：它是外壳的原生 WCO 遮罩，插件只能改它的

   颜色（token → windowsAppearance IPC → setTitleBarOverlay），改不了它是不是盖着页面。

   所以这里做两件事：

   1. token 给一个几乎透明的值——透明通道生效时页面就能透上来，和聊天区一样；

   2. 页面自己在这一条上画磨砂（这一层），tint 对齐聊天区的 bg-base（约 0.36 白），

      这样就算 overlay 完全透明，顶部看起来也还是「一块玻璃」，不是空的。

   参考 dsh-web-bg-2 的结论：顶栏那条属于外壳，页面只能在下面补一层；

   dsh-glass-skin 则干脆改 app.asar 的窗口材质（backgroundMaterial: acrylic）。

   全屏时标题栏高度归零，这条跟着藏起来。 */

#dsh-concierge-top { display: none; }

html[data-dsh-glass="1"] #dsh-concierge-top {

  display: block;

  position: absolute;

  inset: 0 0 auto;

  height: var(--dsh-windows-titlebar-height, 40px);

  pointer-events: none;

  /* 标题栏和内容区必须是同一块：这条不再自己算底色，直接透明，

     露出和会话区同一层壁纸。窗口框架的背景也一起透明，否则会露出一条

     侧边栏色的带子，形成分界。 */

  background: transparent;

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] #dsh-concierge-top {

  background: transparent;

}

html[data-dsh-glass="1"][data-fullscreen] #dsh-concierge-top { display: none; }

/* 别的插件的「DSH 控制台」浮层：面板是 aside.dsh-console-modal，遮罩是它没有类名的父 div。

   面板改成半透明，只让里面的卡片自己带底；遮罩也调淡，才能看见后面的主界面。 */

html[data-dsh-glass="1"] .dsh-console-modal {

  background: rgba(var(--dsh-tint-rgb), 0.72) !important;

  border-color: transparent !important;

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] .dsh-console-modal {

  background: rgba(26, 28, 32, 0.74) !important;

}

html[data-dsh-glass="1"] div:has(> aside.dsh-console-modal) {

  background: rgba(0, 0, 0, 0.12) !important;

}

/* 侧边栏：从「压回实色」改成半透明，和聊天区一样透出壁纸。这里**不加**

   backdrop-filter——侧边栏里挂着 fixed 定位的弹层，给容器加 filter 会把它们的

   包含块换成侧边栏，弹层会错位（dsh-glass-skin 的 README 也提到这一点）。

   壁纸是柔和的冷调渐变，不糊也看不出锯齿。 */

/* 侧边栏必须和会话区完全同色。会话区根节点（an3WzG_root）自己铺的是

   --dsw-alias-bg-base，所以侧边栏不能再用 transparent——那会直接露壁纸，

   两块并排差一大截。这里统一走同一个 token。

   两边同色之后需要一条「竖杠」把左栏和内容分开：用 inset 阴影画 1px 发丝线，

   不占布局（border 会把列宽挤掉 1px，缩放时还会闪）。 */

html[data-dsh-glass="1"] [class*="_sidebarCol"] {

  background: transparent !important;

  border-right: none !important;

  box-shadow: inset -1px 0 0 rgba(15, 15, 20, 0.08);

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] [class*="_sidebarCol"] {

  background: transparent !important;

  border-right: none !important;

  box-shadow: inset -1px 0 0 rgba(15, 15, 20, 0.08);

}

/* 所有背景层统一到不透明的画布色。

   之前每层都是半透明白（0.42 / 0.62 / 0.72…），叠起来就是一层层「磨砂纸」，

   越叠越白、越叠越灰。改成一层实底之后：颜色只有一个来源（--dsh-canvas），

   层次交给卡片自身的填充和那条发丝线。

   钩子取自 dsh-theme-mist 的层级实测：

     1 AppFrame        = [id='root'] > div[data-slot='root'] > div

     4 ConversationRoot= [data-slot='main.conversation'] > div */

html[data-dsh-glass="1"] [id='root'] > div[data-slot='root'] > div,

html[data-dsh-glass="1"] [data-slot='main.conversation'] > div,

html[data-dsh-glass="1"] [class*="_centerCol"],

html[data-dsh-glass="1"] [class*="_bottomRow"] {

  background: transparent !important;

}

/* 新会话页（hero）的根节点：.an3WzG_root 自己铺 var(--dsw-alias-bg-base)，

   0.6 的白铺在渐变上就是「整页发白」。它带 data-phase / data-content-phase，

   按这个属性清掉，聊天页和 hero 页才是同一张底。 */

html[data-dsh-glass="1"] [class*="_root"][data-phase],

html[data-dsh-glass="1"] [class*="_root"][data-content-phase] {

  background: transparent !important;

}

/* 底座打孔（社区壁纸主题的通行做法，见 dsh-theme-theresa / dsh-ui-appearance）：

   --dsw-alias-bg-base 是「应用底色」，几乎所有页面的根容器都铺它。

   用 overrideTokens 给半透明不够——宿主的偏好写入会盖回来，而且 0.6 的白

   铺在渐变上就是整页发白。这里在样式表里直接把它打成 transparent，

   渐变才能从每一页透出来。 */

html[data-dsh-glass="1"] body {

  --dsw-alias-bg-base: transparent !important;

  /* 模态遮罩（更新提示、确认框）默认是 #0000003d 的 24% 黑，压在渐变上就是

     一块死灰。这里在样式表里压薄，能看见后面的界面——和 bg-base 一样，

     overrideTokens 写这几个名字不生效，只能走 CSS。 */

  --dsw-alias-bg-mask-1: rgba(0, 0, 0, 0.08) !important;

  --dsw-alias-bg-mask-2: rgba(0, 0, 0, 0.05) !important;

  --dsw-alias-bg-mask-3: rgba(0, 0, 0, 0.12) !important;

}

/* Modal 原语的遮罩是画在 ::after 伪元素上的（._mask_1ytzq_18:after），

   只改 body 上的 token 在伪元素里不一定吃到。这里按伪元素直接压——

   设置页、插件市场、更新提示共用这个遮罩。 */

html[data-dsh-glass="1"] [class*='_mask_']::after {

  background: rgba(0, 0, 0, 0.08) !important;

}

/* 官方 Windows 布局在内容列左上角留 16px 圆角（--dsh-windows-content-radius），

   壁纸铺满整窗之后，那个圆角会切出一块露壁纸的缺口，看着就是「一块空的」。

   玻璃皮肤下把它归零，内容铺满、不留弧度。 */

html[data-dsh-glass="1"] [class*="_frame"] {

  --dsh-windows-content-radius: 0px !important;

}

/* 标题栏那一条是 frame 的 padding-top（应用规则：[data-windows-titlebar] .frame

   { padding-top: var(--dsh-windows-titlebar-height); background: sidebar-fill }），

   而 sidebar-fill 在玻璃下是 0.004，几乎透明 → 那条直接露出桌面 → 整条发蓝。

   data-windows-titlebar 可能挂在 html 上，也可能挂在 body 上（应用那段 JS 读的是

   documentElement，但属性未必加在那儿），所以两种写法都写上，别赌。 */

html[data-dsh-glass="1"][data-windows-titlebar] [class*="_frame"],

html[data-dsh-glass="1"] [data-windows-titlebar] [class*="_frame"],

html[data-dsh-glass="1"][data-windows-titlebar] [class*="_frame"]::before,

html[data-dsh-glass="1"] [data-windows-titlebar] [class*="_frame"]::before {

  /* 和系统画的标题栏用同一个值：补丁把 titleBarOverlay.color 改成了

     chromeFallbackFill() = #eef3fa / #0e1116，也就是 --dsh-canvas。

     这里不要再叠 bg-base——那会多出 0.55 层白，和系统那条差一档。 */

  /* 不再铺实色：窗口本身已经不透明（补丁把底色改成 #ffeef3fa），而壁纸层

     往上多铺了一个标题栏高度——让它直接透上来，标题栏就是渐变的一部分。

     以前铺 --dsh-canvas 是因为窗口透明、不铺会露桌面（整条发蓝）；现在铺了

     反而在顶部留一条和渐变对不上的色带。 */

  background: transparent !important;

}

/* 壁纸层往上多铺一个标题栏高度。

   frame 有 padding-top: 40px（放标题栏），而壁纸层是 position: fixed; inset: 0——

   如果它的包含块是 frame 的 padding box，那 inset:0 就从内容区开始，窗口最上面

   那 40px 直接漏出桌面（实测 #B1D2DE，两列颜色还不一样，说明各透各的）。 */

html[data-dsh-glass="1"] #dsh-concierge-glass {

  top: calc(-1 * var(--dsh-windows-titlebar-height, 0px));

}

html[data-dsh-glass="1"][data-dsh-edge="1"] #dsh-concierge-glass {

  top: calc(var(--dsh-edge) - var(--dsh-windows-titlebar-height, 0px));

}

html[data-dsh-skin="native"][data-windows-titlebar] [class*="_frame"]::before,

html[data-dsh-skin="native"] [data-windows-titlebar] [class*="_frame"]::before {

  background: var(--dsw-alias-bg-base) !important;

}

/* 颜色切换（浅/深、切皮肤、改主题）不要硬跳：主要表面给一段短过渡。

   只挂在顶层容器上，流式输出时不会每帧重算。

   注意排除「过渡期兜底」那个状态——它要求根层**立刻**变成不透明，加了过渡

   反而会把白带放回来。 */

html, body, #root,

html[data-dsh-glass="1"] [class*="_frame"],

html[data-dsh-glass="1"] [class*="_sidebarCol"],

html[data-dsh-glass="1"] [class*="_centerCol"],

html[data-dsh-glass="1"] [class*="_bottomRow"] {

  transition: background-color 240ms ease, color 240ms ease;

}
/* 缩放窗口时关掉过渡。
 *
 * 拖窗口边缘是连续 resize，每一帧都触发一次背景色 / 文字的 240ms 过渡，
 * 结果是动画永远追不上，看起来像在抖。关掉过渡让颜色直接跳到目标值。
 *
 * 两个属性都要管：
 *   data-dsh-settle       窗口 resize 时无条件挂上（260ms）
 *   data-dsh-edge-settle  只在开了边缘玻璃时挂上（200ms）
 *
 * 原来只写了 edge-settle，于是默认配置下（不开边缘玻璃）缩放动画根本没被抑制 ——
 * markSettling 一直在设 settle 属性，但没有任何规则读它。
 */

html[data-dsh-settle="1"],

html[data-dsh-settle="1"] body,

html[data-dsh-settle="1"] #root,

html[data-dsh-edge-settle="1"],

html[data-dsh-edge-settle="1"] body,

html[data-dsh-edge-settle="1"] #root {

  transition: none !important;

}

@media (prefers-reduced-motion: reduce) {

  html, body, #root,

  html[data-dsh-glass="1"] [class*="_frame"],

  html[data-dsh-glass="1"] [class*="_sidebarCol"],

  html[data-dsh-glass="1"] [class*="_centerCol"],

  html[data-dsh-glass="1"] [class*="_bottomRow"] {

    transition: none;

  }

}

/* 底部那一行（grid-column: 1/-1，横贯整窗）自带 --dsw-alias-bg-base 的浅底。

   窗口缩放时这一行的行高会滞后，它被拉高就铺出一条横贯整窗的浅色带——

   也就是录屏里那条「露底」。让它透明之后，任何滞后露出来的都是壁纸，不是浅色块。

   输入卡本身不是用 input-major 画的：应用给卡片挂了一个 ::before，底色取

   --dsw-specific-menu（和菜单共用同一个 token）。直接改 token 会把菜单一起变透，

   所以在底栏这个作用域里单独给它一个值：

     0.87（token 原值）太实，看着像块白板；完全透明又没了边界。

     0.55 是中间档——卡片还在、投影还在，但不再是死白，和会话区更接近。 */

html[data-dsh-glass="1"] [class*="_bottomRow"] {

  /* 和会话区用同一个底。之前这里是 transparent（为了防缩放时露底），但会话区

     现在统一铺 bg-base，底栏透明就会直接露出壁纸——实测底栏 #CEE7EA、内容区

     #E4EAED，输入框周围那一圈因此发青。 */

  background: var(--dsw-alias-bg-base) !important;

  --dsw-specific-menu: rgba(var(--dsh-tint-rgb), 0.55);

}

/* 输入框座位（composer seat）自带一条 36px 渐隐：

     linear-gradient(180deg, color-mix(bg-base 0%, transparent) 0, var(--dsw-alias-bg-base) 36px)

   玻璃下 bg-base 是半透明的，渐变的「终点」等于没有底，壁纸从底下透上来——输入框

   底下那块就像垫了一张磨砂纸。

   这是官方记录过的坑（dsh-web#98），官方修法是把渐变的终点换成**皮肤正文色**

   （不透明），而不是继续用 bg-base：

     fix(skins): opaque composer seat fade for background skins (#98)

   座位节点的稳定钩子是属性 [data-composer-seat]（见 dsh-theme-mist 的视觉规范

   阶段 0 实测：第 5 层 = [data-composer-seat]）。 */

html[data-dsh-glass="1"] [data-composer-seat],

html[data-dsh-glass="1"] [class*="_composerSeat"] {

  background: transparent !important;

}

html[data-dsh-glass="1"] [class*="_composerStack"] {

  background: transparent !important;

}

/* 玻璃的边界靠「棱」，不靠「白」：填充降下来之后，用 1px 内高光把卡片和底分开。

   参考 art-direction 的故障对照表——「Milky plastic slab（奶白塑料）」的修法就是

   收窄高光、恢复 1px 边缘、降低填充。 */

html[data-dsh-glass="1"] [data-composer-card] {

  box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .28), var(--dsw-elevation-soft) !important;
  /* 底色原来是宿主约 .87 的实底 —— 全画面唯一一块完全不透明的白，
     和旁边通透的纱帘格格不入。降到 .62，和对话区同一档。 */
  background-color: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 62%, transparent) !important;

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] [data-composer-card] {

  box-shadow:

    inset 0 0 0 1px rgba(255, 255, 255, 0.16),

    var(--dsw-elevation-soft) !important;

}

html[data-dsh-glass="1"] [class*="_centerCol"] {

  border-radius: 0 !important;

}

/* 聊天区标题栏（会话标题 + 右侧图标 + 对话/轨迹/统计那排标签）是中心列的直接子元素，

   它自己带一层应用底色，侧边栏和会话区清零之后它就显出来了。这里让中心列的所有

   直接子元素都不铺底色，整列和壁纸同一层，标题栏和内容之间不再有分界。 */

html[data-dsh-glass="1"] [class*="_centerCol"] > * {

  background: transparent !important;

}

/* 会话标题栏（标题 + 图标 + 对话/轨迹/统计 标签行）只压一点点色，把壁纸的蓝→紫

   渐变压住，保证文字可读；但它和下面的内容区之间不能出现新的边界，所以底部 16px

   用一条很短的 alpha 渐变收到 0。这里排除掉包含会话区的那个子元素，避免连累内容区。

   只在「中心列里有会话区」时生效。设置页（插件 / 插件市场 / 维护中心）也是中心列的

   直接子元素，但里面没有会话区——原来的写法会把它整页也压上一层 0.16 的色，页面顶部

   和下面的内容各压一层，交界处就是一条横带。 */

/* 原写法在中心列上挂了两层 :has()，会话区每次 DOM 变动都要重新做子树匹配。
   但实测当前 DSH（0.4.1）的结构是 centerCol 只有一个直接子元素 mainPanel，
   而会话区在 mainPanel 里面 —— 规则里的 :has(chat) > *:not(:has(chat)) 永远
   匹配不到任何元素。整条删掉：视觉不变，热路径上少两条 :has()。 */

/* 玻璃皮肤里不要任何「毛玻璃」：

   1) 全局关掉 backdrop-filter——应用有硬编码的 blur(10px)（拖放遮罩之类），

      菜单那条 token 已经设成 none，但写死的压不住；

   2) 搜索框 / 筛选胶囊这类控件，半透明白铺在渐变上就是毛玻璃观感，改成实色画布。 */

html[data-dsh-glass="1"] *,

html[data-dsh-glass="1"] *::before,

html[data-dsh-glass="1"] *::after {

  backdrop-filter: none !important;

  -webkit-backdrop-filter: none !important;

}

/* 新会话的「工作区 / 标准模式」选择器：应用给它们铺的是

   var(--dsw-alias-bg-module-platform)（默认浅灰蓝），在白页面上看不见，

   铺到渐变上就是一块白板。token 改了不一定生效（主题运行时可能丢非法值），

   这里再直接压一层，不经过 token。 */

html[data-dsh-glass="1"] [class*='_selector'] {

  background: transparent !important;

}

/* 新会话页的「工作区 / 标准模式」选择器。真实类名是 m2hUqa_seat（用户从

   DevTools 里贴出来的）。它自己的规则是 background: 0 0（透明），只在 hover

   和 [aria-expanded=true] 时取 --dsw-alias-interactive-bg-hover。这两条都试过，

   白块仍在，说明还有别的东西在画底——这里按真类名直接压死。 */

html[data-dsh-glass="1"] [class*='_seat'],

html[data-dsh-glass="1"] [class*='_menuAnchor'] {

  background: transparent !important;

  background-image: none !important;

  box-shadow: none !important;

}

/* 应用在中心列左边画了 .5px 的 border-left，在标签行下面画了 border-bottom——

   底色清零之后这两条线就是仅剩的分界，一并去掉。 */

html[data-dsh-glass="1"] [class*="_centerCol"] {

  border-left: none !important;

  border-right: none !important;

}

html[data-dsh-glass="1"] [class*="_centerCol"] [class*="_tabs"] {

  border-bottom: none !important;

}

/* Real frosted glass: every surface blurs the pixels behind it, then gets the

   rim highlight and shadow that make it read as a pane instead of a tint.

   Only surfaces are listed (not every element): each backdrop-filter samples

   the area behind it, so cost grows with the number of layers. */

/* 会话区不再把 backdrop-filter 挂在元素自己身上：Chromium 里带模糊的元素只要

   自己内部在滚动、在流式更新，就会连同模糊整块重画；把模糊挪到独立的

   ::before 一层（这一层背后只有静态壁纸），它只算一次，上面的文字照常重排。

   同一招（模糊单独成层 + isolation）在 unsloth PR #16942 里把设置面板滚动的

   CPU 压掉了 10–22 倍。 */

/* 会话区改成**不透明**。半透明面板每帧都要和壁纸混合，而且半透明会挡住 Chromium

   的遮挡剔除——它必须先把底下的壁纸画出来再盖上去。不透明之后这块走纯色 quad

   快路径，底下那层壁纸也能被剔掉。玻璃感留给面积小的侧边栏和顶栏。

   颜色取壁纸同色系的实色，仍然是「雾面」而不是纯白。 */

/* 玻璃皮肤这里**不铺底色**：会话区保持半透明，壁纸从下面透出来，这才是那套

   调过的观感。0.1.72 为了帧率把它做成了实色，代价是玻璃感没了——现在两条路

   分开：想要观感用「玻璃」，想要官方纯色底用「原生」。 */

html[data-dsh-glass="1"] [data-conversation-region="chat"],

html[data-dsh-glass="1"] [class*="_centerCol"] {

  background: transparent;

}

/* 局部预模糊层：会话区上方盖一份「壁纸的模糊副本」，按会话区的 rect 裁剪。

   关键在于 filter: blur() 作用在**静止元素**上只栅格化一次，之后每帧只是一次普通

   贴图；而 backdrop-filter 是每帧重新采样背后像素。壁纸是静态的，模糊结果永远

   不变，天然适合烘一次。 */

#dsh-concierge-frost { display: none; }

html[data-dsh-glass="1"] #dsh-concierge-frost {

  /* 关掉。这一层是「预模糊的壁纸副本」，铺在整页底下，所有半透明面板都压在它

     上面——填充一降，透出来的就是这层糊过的壁纸，看着像垫了一张磨砂纸。

     壁纸本身由 #dsh-concierge-glass 铺，去掉这层不影响底色，只是不再糊。 */

  display: none;

}

/* 会话区磨砂现在由上面那层预模糊负责，::before 不再挂 backdrop-filter。 */

/* 这里原来有一条 isolation: isolate。它的用处是把会话区做成独立层叠上下文，
   让里面的 z-index 不外溢到壁纸层。

   副作用是：输入框是 position: sticky; bottom: 0，挂在会话滚动口里，而
   层叠上下文会让 sticky 的粘性约束矩形换一个参照——滚动时输入框不再贴底，
   而是跟着正文一起走。官方布局没这一层，所以关掉外观就正常。

   会话区自己的层叠问题由壁纸层的 z-index: -1 兜住，不需要这里再隔一次。 */

html[data-dsh-glass="1"] [data-conversation-region="chat"] {

  isolation: auto;

}

html[data-dsh-glass="1"] [data-conversation-region="chat"]::before {

  content: none;

}

/* 会话区那层模糊已经从 backdrop-filter 换成预模糊层（#dsh-concierge-frost），

   所以「轻玻璃 / 视频壁纸 / 自动降级 / 流式」这四条原本用来临时撤掉模糊的规则

   全部失效——留着它们只会让人以为还有第二条模糊在跑，直接删掉。 */

/* 浮层一律「实底 + 不模糊」：下面那条 :is() 给它们 0.96 的不透明底，并把

   backdrop-filter 关掉。底已经不透明，模糊本来也糊不出东西，纯属每帧白花一次

   采样——所以这里不再有任何 blur 规则，也没有「关掉浮层模糊」这种开关。 */

/* 「盖在内容上」的浮层必须给足不透明底：它们背后就是正在显示的对话/侧边栏，半透明

   会让两套文字叠在一起变成重影。这类面板宁可牺牲一点玻璃感，也要保证只有一层字。

   光认 role="dialog" 不够——实际会透的是菜单、悬浮卡、提示卡这些 popover 容器，

   所以按「容器特征」一起收：role 属性 + 外壳覆盖层 + 常见浮层类名后缀。 */

html[data-dsh-glass="1"] :is(

  [role="dialog"],

  [role="alertdialog"],

  [role="menu"],

  [role="listbox"],

  [data-shell-overlay="true"] [data-slot] > *,

  [class*="_popover"],

  [class*="_hovercard"],

  [class*="_menu_"],

  [class*="_portal_"] > *,

  [data-composer-dock] > div,

  .uc-card,

  .uc-banner,

  .uc-help-menu

) {

  background-color: rgba(var(--dsh-tint-rgb), var(--dsh-solid-alpha, 0.96)) !important;

  /* 底已经不透明，模糊没有东西可糊 */

  backdrop-filter: none !important;

  -webkit-backdrop-filter: none !important;

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] :is(

  [role="dialog"],

  [role="alertdialog"],

  [role="menu"],

  [role="listbox"],

  [data-shell-overlay="true"] [data-slot] > *,

  [class*="_popover"],

  [class*="_hovercard"],

  [class*="_menu_"],

  [class*="_portal_"] > *,

  [data-composer-dock] > div,

  .uc-card,

  .uc-banner,

  .uc-help-menu

) {

  background-color: rgba(26, 28, 32, var(--dsh-solid-alpha, 0.96)) !important;

}

/* 控制台外壳：降到半透明，让后面透一点出来；内容由内窗口承载。 */

html[data-dsh-glass="1"] [data-shell-overlay="true"] [data-slot] > * {

  background-color: rgba(var(--dsh-tint-rgb), 0.76) !important;

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] [data-shell-overlay="true"] [data-slot] > * {

  background-color: rgba(26, 28, 32, 0.78) !important;

}

/* tooltip 单独处理：它的文字色 token 就是白色（--dsw-alias-tooltip-label =

   neutral-bluish-00），刷成浅底会变成白字压浅底，整行看不见。tooltip 本来就该是

   深色小浮条，所以这里保持深底白字，不参与上面那条浅色实底。 */

/* 浮层回到宿主原生的浅底 + 深字。
   之前刷成 rgba(26,28,32,.94) 的深色小浮条，是因为当时正文是白字、
   深底才配套。现在正文交回宿主的深色，浮层就该跟宿主一致 —— 原生的就是白的。
   宿主自己会给浮层配好文字色，这里只放回底色和边框，不写 color。 */
html[data-dsh-glass="1"] [role="tooltip"] {
  /* tooltip 就是深底白字，token 设计定死的：
     --dsw-alias-tooltip-label 是白色，--dsw-alias-tooltip-bg 是深色半透明（本文件已定义）。
     所以底必须走 tooltip-bg，换成 bg-elevated（浅色）就是白字压白底。 */
  background-color: var(--dsw-alias-bg-elevated, #ffffff) !important;
  border: 1px solid var(--dsw-alias-border-l2) !important;
  backdrop-filter: none !important;
  -webkit-backdrop-filter: none !important;
}

/* MattSkillsDeck 的「关闭整个 MattSkillsDeck」确认卡。

   它自己按点击时抓的锚点算位置，锚点一旦过期（窗口改过尺寸、上一轮点过）

   就会算到窗口右下角，甚至贴到边缘外面。

   这里只用一条**静态** CSS 规则把它摆回会话区：

   写一次就生效，没有 MutationObserver、没有 JS 反复写 !important，

   所以不会像之前那样和 deck 的渲染来回拉、把弹窗弄闪。

   纵向不能用 50%：矮窗口下视口正中正好压在输入框上。

   这里取 38% 并设上下限，让它落在会话区、避开输入区。

   用独立的 translate 属性而不是 transform，是为了不覆盖 deck 自己的动效。 */

[role="dialog"][aria-modal="true"][aria-label*="MattSkillsDeck"] {

  left: 50% !important;

  top: clamp(96px, 38%, calc(100% - 300px)) !important;

  right: auto !important;

  bottom: auto !important;

  margin: 0 !important;

  translate: -50% -50% !important;

}

html[data-dsh-glass="1"] [role="dialog"],

html[data-dsh-glass="1"] [role="menu"],

html[data-dsh-glass="1"] [role="listbox"],

html[data-dsh-glass="1"] .uc-card,

html[data-dsh-glass="1"] .uc-banner {

  border: 1px solid rgba(255, 255, 255, 0.38);

  box-shadow:

    inset 0 1px 0 rgba(255, 255, 255, 0.5),

    0 10px 30px rgba(10, 15, 30, 0.1);

}

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] [role="dialog"],

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] [role="menu"],

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] [role="listbox"],

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] .uc-card,

html[data-dsh-glass="1"][data-dsh-glass-scheme="dark"] .uc-banner {

  border-color: rgba(255, 255, 255, 0.14);

  box-shadow:

    inset 0 1px 0 rgba(255, 255, 255, 0.12),

    0 10px 30px rgba(0, 0, 0, 0.35);

}

/* 这里曾经有一条规则，专门把 MattSkillsDeck 的「关闭整个 MattSkillsDeck」

   确认卡按视口 50%/50% 拉回正中（配一个 MutationObserver 再按会话区精修）。

   删掉了。那是**别的插件的界面**，它的卡片位置由 deck 自己按锚点算

   （computeTipPlace + deckDoorCorrectRef），维护中心去写 left/top !important

   等于两个插件抢同一个元素：deck 每次重渲染写回自己的值，我们又盖回去，

   最后落点谁也算不准——实测就是「位置不对」和「干脆看不见」。

   现在维护中心不碰任何别的插件的对话框。下面 [data-composer-dock] 那两条

   只约束我们自己的兜底尺寸，不针对任何插件。 */

/* 输入框底座的兜底：底栏上的工具条收起后，dock 偶尔会塌成很小的一块

   （实测 280×26），整块输入区被顶到上面，下面留一大片空白。

   这里只约束「最小可用尺寸」，不参与正常布局——尺寸正常时这条不生效。 */

html[data-dsh-glass="1"] [data-composer-dock] {

  min-width: min(100%, 320px);

}

html[data-dsh-glass="1"] [data-composer-dock] > * {

  min-width: 0;

}

/* 0.25.0 曾在这里写过一条「输入区塌陷」的兜底：

     div[class*="_root"]:has([data-composer-dock]) { height: auto !important }

   0.25.2 删掉。原因有两条，都是实测过的：

   1) 它对症的那个现象（root 124px / stack 166px）根本没被它改变——同一份

      dockChain 探针在加规则前后完全一致，说明它压根没修到东西；

   2) div[class*="_root"] 是 CSS Modules 里最常见的类名后缀，一条 :has() 会把

      **所有** 祖先都算进去。HeroShell 的 .root（height: 100% + 垂直居中）

      和会话区的 root 都在其中，它们一变成 auto，整页就按内容高度收缩：

      新会话页的标题和输入框被顶到窗口最上面、下面留一大片空壁纸，

      聊天页则是会话区只剩两百多像素、底栏被挤成一条。

   官方布局本身是满高的，玻璃皮肤不该去动任何祖先的高度：

     AppFrame.module.css   .frame { grid-template-rows: minmax(0,1fr) auto; height: 100% }

     HeroShell.module.css  .root  { display: flex; align-items: center; justify-content: center; height: 100% }

   输入框塌陷真要再修，得先拿到「哪个祖先掉了高度」的实测数据，不能再按类名

   通配压 height。 */

`

    function installLookCss() {

      if (typeof document === 'undefined') return

      if (document.getElementById('dsh-concierge-look-css')) return

      const style = document.createElement('style')

      style.id = 'dsh-concierge-look-css'

      style.textContent = LOOK_CSS

      document.head.appendChild(style)

    }

    // 外观总开关关掉时把这张表整张撤掉：留着它等于 90KB 的规则一直挂在页面上，
    // 只是靠属性门控不生效 —— 用户说的「没开却还在」就是这一类。
    function removeLookCss() {

      if (typeof document === 'undefined') return

      const style = document.getElementById('dsh-concierge-look-css')

      if (style) style.remove()

    }

    // 宿主在启动过程中还会往 head 里追加样式表，追加在后面的同权重规则会赢。

    // 每次应用外观时把这张表挪到 head 末尾，保证玻璃/留边的规则始终压在上面。

    // 只有它后面确实还有别的节点时才挪：重复插入同一个 <style> 会让浏览器把整张

    // 表重新解析一遍，拖透明度滑杆时 applyLook 是连续触发的，那会变成整页重算。

    function promoteLookCss() {

      if (typeof document === 'undefined') return

      const style = document.getElementById('dsh-concierge-look-css')

      if (!style || style.parentNode !== document.head) return

      if (style.nextElementSibling !== null) document.head.appendChild(style)

    }

    // 本地路径走宿主的 /wallpaper 路由（页面是 dsh-app:// 文档，读不了 file://），

    // http(s)/data/blob 直接用。

    function wallpaperUrl(src) {

      const value = String(src || '').trim()

      if (!value) return ''

      if (/^(?:https?:|data:|blob:)/i.test(value)) return value

      return `/dsh-concierge/wallpaper?path=${encodeURIComponent(value)}`

    }

    /* 壁纸视频的暂停/恢复。

       「全屏时暂停」「电池时暂停」这两个开关以前只存不生效：视频一旦挂上就

       一直按源帧率解码，窗口最小化、拔掉电源都不停。这里把它们接上。

       暂停的依据（按可靠性排序）：

       - document.hidden：Chromium 的遮挡追踪，窗口被完全遮住 / 别的应用全屏

         时页面会被标记 hidden。这条不可靠（Chromium 有长期 issue），所以不单靠它。

       - 电池：navigator.getBattery()，Chromium 支持。

       两个开关任一命中就 pause，全不命中才 resume。 */

    let wallVideoBattery = null

    // 窗口有没有焦点。用事件维护而不是每次问 document.hasFocus()：
    // webview 里的 hasFocus 偶尔滞后一拍，blur/focus 事件更及时。
    let wallFocused = true

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {

      window.addEventListener('blur', () => { wallFocused = false; syncWallVideo() })

      window.addEventListener('focus', () => { wallFocused = true; syncWallVideo() })

    }

    // 低频复核：原生模态（confirm / alert）会把焦点交给它自己的窗口，
    // 而回头的 focus 事件不保证送达 —— 只靠事件的话判定会永久停在「失焦」，
    // 壁纸停住、直到重载才恢复。每 5 秒问一次真实的 hasFocus，只在
    // 「事件说失焦、实际却拿着焦点」时纠正；反方向不纠正，免得 hasFocus
    // 本身不可靠时把该有的暂停吃掉。
    if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {

      window.setInterval(() => {

        if (typeof document === 'undefined' || typeof document.hasFocus !== 'function') return

        if (!wallFocused && document.hasFocus()) { wallFocused = true; syncWallVideo() }

      }, 5000)

    }

    function wallVideoShouldPause() {

      // 壁纸不再因为「电池」暂停。

      //

      // 之前用的是 navigator.getBattery().charging，但它判断的是「电池正在充电」，

      // 不是「有没有插电」。笔记本普遍有电池保护模式（充到 60~80% 就停充），

      // 这时 Windows 报 charging: false —— 插着电也被当成在用电池，壁纸就停了。

      // 用户插着电、正在用，视频却莫名暂停，就是这么来的。

      //

      // 真要省电，用户可以直接把壁纸切成预设渐变或图片，比这条不可靠的判断靠谱。

      // 但「窗口看不见」这条是可靠的，必须停：最小化、切到别的应用、被完全
      // 遮住时，视频还在按源帧率解码 —— 白烧核显和内存带宽。场景壁纸的暂停
      // 策略也是 visibilitychange + blur，两边保持一致。
      if (typeof document !== 'undefined' && document.hidden) return true

      return !wallFocused

    }

/* ── 帧率诊断 ────────────────────────────────────────────────────────────
   每 5 秒打一行，回答「卡的是壁纸还是整页」这个反复争论的问题：

     ui   整页帧率（requestAnimationFrame 实际回调次数）
     web  壁纸视频自己真正呈现的帧数（requestVideoFrameCallback）
     cap  当前上限

   判读：
     web 低、ui 正常  → 壁纸自己的开销（解码/合成跟不上）
     ui 也低          → 整页代价（正文重绘、滚动、布局在抢）

   只在有动态壁纸时跑，静态壁纸完全不启动，不占任何东西。 */
let fpsProbe = null

// 场景壁纸的实时帧率，由 iframe 的心跳推进来。给探针的 web 字段用。
let sceneFpsForProbe = -1

function startFpsProbe() {
  if (fpsProbe || typeof window === 'undefined') return
  if (typeof window.requestAnimationFrame !== 'function') return
  const probe = { raf: 0, frames: 0, webFrames: 0, last: performance.now(), timer: 0, video: null, rvfcId: 0, alive: true }
  fpsProbe = probe

  const tick = () => {
    if (!probe.alive) return
    probe.frames += 1
    probe.raf = window.requestAnimationFrame(tick)
  }
  probe.raf = window.requestAnimationFrame(tick)

  // 视频真正呈现的帧数。没有 rVFC 就退回 getVideoPlaybackQuality。
  const watchVideo = () => {
    if (!probe.alive) return
    const video = document.querySelector('#dsh-concierge-glass video')
    if (video !== probe.video) {
      probe.video = video
      probe.webFrames = 0
      if (video && typeof video.requestVideoFrameCallback === 'function') {
        const onFrame = () => {
          if (!probe.alive || probe.video !== video) return
          probe.webFrames += 1
          video.requestVideoFrameCallback(onFrame)
        }
        video.requestVideoFrameCallback(onFrame)
      }
    }
    probe.timer = setTimeout(watchVideo, 1000)
  }
  watchVideo()

  const report = setInterval(() => {
    if (!probe.alive) return
    const now = performance.now()
    const elapsed = (now - probe.last) / 1000
    if (elapsed < 4) return
    const ui = Math.round(probe.frames / elapsed)
    let web = null
    const video = probe.video
    if (video && typeof video.requestVideoFrameCallback === 'function') {
      web = Math.round(probe.webFrames / elapsed)
    } else if (video && typeof video.getVideoPlaybackQuality === 'function') {
      const q = video.getVideoPlaybackQuality()
      web = Math.round((q.totalVideoFrames - (probe.lastQuality || 0)) / elapsed)
      probe.lastQuality = q.totalVideoFrames
    }
    const capped = video && video.playbackRate !== 1 ? String(video.playbackRate) : '—'
    // 场景壁纸没有 <video>，帧率由 iframe 每秒推上来。有就一并报出来 ——
    // 「界面多少帧 / 壁纸多少帧」这一对数字是判断瓶颈的唯一依据。
    if (web === null && sceneFpsForProbe >= 0) web = Math.round(sceneFpsForProbe)
    /* 没有视频、也没有场景在跑，说明探针已经没东西可量了 —— 自己停。
     *
     * 以前只有「视频被移除」「场景被卸载」两条路会停它；切到图片壁纸、或者
     * 干脆关掉壁纸时两条都不触发，于是它在后台一直申请动画帧、每 5 秒往控制台
     * 打一行。用户用静态壁纸也会看到这行日志，像插件在偷跑。 */
    // 只摘计时器，不 cancelAnimationFrame：report 自己就是那个 timer，而 probe.stop
    // 里会清同一个句柄，在这里调它会把「清自己」这件事做重。
    if (!video && sceneFpsForProbe < 0) {
      probe.alive = false
      try { clearTimeout(probe.timer) } catch { /* 已经清过 */ }
      try { window.cancelAnimationFrame(probe.raf) } catch { /* 已经取消 */ }
      return
    }
    // 日志只在性能总开关开着时才打。
    if (featureOn('perf')) {
      console.log('[concierge:fps] ui=' + ui + ' web=' + (web === null ? '—' : web) + ' cap=' + capped + ' paused=' + (video ? video.paused : '—'))
    }
    probe.frames = 0
    probe.webFrames = 0
    probe.last = now
  }, 5000)

  probe.stop = () => {
    probe.alive = false
    try { window.cancelAnimationFrame(probe.raf) } catch { /* 忽略 */ }
    try { clearTimeout(probe.timer) } catch { /* 忽略 */ }
    try { clearInterval(report) } catch { /* 忽略 */ }
    fpsProbe = null
  }
}

function stopFpsProbe() {
  if (fpsProbe && typeof fpsProbe.stop === 'function') fpsProbe.stop()
  fpsProbe = null
}

/* ── 外部插件注册标签页的接口 ──────────────────────────────────────────
 *
 * 维护中心自己那六个标签是固定的。这个接口是留给**别的插件**用的：
 * 它们把一块界面注册进来，维护中心负责把它显示成一个标签页。
 *
 * 默认什么都不显示 —— 没有注册就没有标签，不占位置、不留空壳。
 *
 * 用法（在另一个插件的客户端代码里）：
 *
 *   window.__dshConcierge.registerTab({
 *     key: 'my-feature',            // 必填，全局唯一
 *     title: '我的功能',             // 标签上显示的字
 *     order: 100,                   // 可选，越小越靠前（基础标签是 10..60）
 *     render(host) {                // 必填，往 host 里塞 DOM，返回清理函数可选
 *       host.appendChild(document.createElement('div'))
 *       return () => { ... }
 *     },
 *     dispose() { ... },            // 可选，切走标签时调用
 *   })
 *
 * 返回一个反注册函数。
 *
 * 为什么是 window 全局而不是 cordis 服务：两边是独立的客户端 bundle，
 * 没有共享的服务容器；window 上挂一个带版本号的 API 是唯一不需要互相
 * 依赖的做法。apiVersion 变了说明接口不兼容，调用方自己判断。
 */
const EXT_TABS = new Map()

const extTabListeners = new Set()

function notifyExtTabs() {
  for (const listener of extTabListeners) {
    try {
      listener()
    } catch {
      /* 某个监听者炸了不影响别人 */
    }
  }
}

function registerConciergeApi() {
  if (typeof window === 'undefined') return
  if (window.__dshConcierge && window.__dshConcierge.apiVersion >= 1) return
  window.__dshConcierge = {
    apiVersion: 1,
    registerTab(spec) {
      if (!spec || typeof spec.key !== 'string' || !spec.key) {
        throw new Error('dsh-concierge: registerTab 需要 key')
      }
      if (typeof spec.render !== 'function') {
        throw new Error('dsh-concierge: registerTab 需要 render(host) 函数')
      }
      EXT_TABS.set(spec.key, {
        key: spec.key,
        title: String(spec.title || spec.key),
        order: Number.isFinite(spec.order) ? Number(spec.order) : 100,
        render: spec.render,
        dispose: typeof spec.dispose === 'function' ? spec.dispose : null,
      })
      notifyExtTabs()
      return () => {
        if (window.__dshConcierge) window.__dshConcierge.unregisterTab(spec.key)
      }
    },
    unregisterTab(key) {
      if (EXT_TABS.delete(key)) notifyExtTabs()
    },
    tabs() {
      return [...EXT_TABS.values()]
        .sort((a, b) => a.order - b.order)
        .map((entry) => ({ key: entry.key, title: entry.title, order: entry.order }))
    },
  }
}

registerConciergeApi()

/* 外部标签页的宿主容器。插件只拿到一个空 div，往里塞 DOM 就行 ——
 * 不要求它用我们的 React，也不要求它知道任何内部结构。 */
function ExtTabPanel(props) {
  const spec = props.spec
  const ref = React.useRef(null)
  React.useEffect(() => {
    const host = ref.current
    if (!host || !spec) return undefined
    let cleanup = null
    try {
      const returned = spec.render(host)
      if (typeof returned === 'function') cleanup = returned
    } catch (error) {
      host.textContent = '这个标签页渲染失败：' + (error && error.message ? error.message : String(error))
    }
    return () => {
      if (typeof cleanup === 'function') {
        try { cleanup() } catch { /* 插件自己的清理失败不影响切标签 */ }
      }
      if (typeof spec.dispose === 'function') {
        try { spec.dispose() } catch { /* 同上 */ }
      }
      if (host) host.textContent = ''
    }
  }, [spec && spec.key])
  return h('div', { className: 'uc-ext-tab', ref })
}


function measurePageFps(ms, done) {
  if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
    done(0)
    return
  }
  let frames = 0
  let raf = 0
  const start = performance.now()
  const tick = () => {
    frames += 1
    const elapsed = performance.now() - start
    if (elapsed >= ms) {
      done(Math.round(frames / (elapsed / 1000)))
      return
    }
    raf = window.requestAnimationFrame(tick)
  }
  raf = window.requestAnimationFrame(tick)
}

    /* 动态壁纸是否真的在播（视频在播）。
     * 上报给宿主：只有视频真的在播时窗口才关掉后台节流（防止系统把正在播的
     * 壁纸误判为不可见而停掉解码）。静态壁纸、外观关闭、视频暂停或不存在时
     * 一律恢复后台节流，这样窗口被盖住/最小化后 Chromium 才会真正降频。
     * 场景壁纸（WebWallGL）由自己的 iframe 在失焦/隐藏时暂停，不需要宿主关节流。 */
    let wallThrottleLast = null
    let wallThrottleLastAt = 0
    let wallThrottleSeq = 0
    function reportWallThrottle(active) {
      const next = active === true
      // 状态没变就不发；但每 20 秒重报一次当前状态 —— 宿主侧状态可能在
      // 插件重挂/重启后回到默认，不重报就会一直停在「后台节流开着」。
      if (next === wallThrottleLast && Date.now() - wallThrottleLastAt < 20000) return
      wallThrottleLast = next
      wallThrottleLastAt = Date.now()
      const seq = ++wallThrottleSeq
      try {
        fetch(`${API}/throttle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ active: next }),
        }).then((response) => response.json()).then((body) => {
          if (seq !== wallThrottleSeq) return
          if (!body || body.ok !== true) wallThrottleLast = null
        }).catch(() => {
          if (seq === wallThrottleSeq) wallThrottleLast = null
        })
      } catch {
        wallThrottleLast = null
      }
    }

    function syncWallVideo() {

      const node = typeof document !== 'undefined' && document.querySelector('#dsh-concierge-glass video')

      if (!node) {
        reportWallThrottle(false)
        return
      }

      if (wallVideoShouldPause()) {

        if (!node.paused) node.pause()

        // 角标已停用：电池暂停那条规则删掉之后，插件这边不会再主动暂停壁纸。

      } else if (node.paused) {

        noteWallPause('')

        const played = node.play()

        if (played && typeof played.catch === 'function') played.catch(() => {})

      }

      reportWallThrottle(Boolean(look.enabled) && isGlassSkin() && !node.paused && look.wall && look.wall.mode === 'video')

    }

    /* 壁纸暂停时给个角标说明原因。暂停本身是对的（省电），

       但用户看不出为什么停，只会以为坏了。 */

    let wallPauseNote = ''

    function noteWallPause(reason) {

      if (wallPauseNote === reason) return

      wallPauseNote = reason

      if (typeof document === 'undefined' || !document.body) return

      return

      let node = document.getElementById('dsh-concierge-wall-note')

      if (!reason) {

        if (node) node.remove()

        return

      }

      if (!node) {

        node = document.createElement('div')

        node.id = 'dsh-concierge-wall-note'

        node.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:40;padding:4px 10px;border-radius:999px;font:12px/1.5 system-ui,sans-serif;color:#fff;background:rgba(20,24,32,.72);pointer-events:none;opacity:0;transition:opacity 200ms'

        document.body.appendChild(node)

        requestAnimationFrame(() => { node.style.opacity = '1' })

      }

      node.textContent = reason

    }

    let wallVisWired = false


    function bindWallVideo() {

      // 电池状态只取一次，变化时再同步

      if (!wallVideoBattery && typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function') {

        navigator.getBattery().then((battery) => {

          wallVideoBattery = battery

          battery.addEventListener('chargingchange', syncWallVideo)

          battery.addEventListener('levelchange', syncWallVideo)

          syncWallVideo()

        }).catch(() => {})

      }

      // 页签切回来 / 页面重新可见时立刻同步一次，不用等两秒的看门狗。
      if (typeof document !== 'undefined' && !wallVisWired) {

        wallVisWired = true
        document.addEventListener('visibilitychange', syncWallVideo)

      }

      // 启动时校准一次焦点：如果窗口本来就在后台，第一帧就别启动解码。
      if (typeof document !== 'undefined' && typeof document.hasFocus === 'function') {

        wallFocused = document.hasFocus()

      }

      syncWallVideo()

    }

    /* 补播看门狗。

       Chromium 有 WebMediaPlayerImpl::ShouldDisableVideoWhenHidden：它认为页面

       隐藏时会主动停掉视频解码。而 Windows 上的遮挡判定并不可靠 —— 窗口被别的

       窗口盖住、焦点不在、甚至拖了一下都可能被标记 hidden，视频就停了。

       这一层 JS 拦不住它，但可以定期检查：该播却在暂停状态就重新 play()。

       两秒一次，开销可以忽略。 */

    if (typeof window !== 'undefined' && typeof window.setInterval === 'function') {

      window.setInterval(syncWallVideo, 2000)

    }

    /* 全屏 / 最大化切换都会走 resize。跳变后的 260ms 内打一个 settle 标记，

       让合成器拿到一帧不透明画面，避免露出窗口表面色 —— 那就是全屏时闪一下。 */

    let settleTimer = 0

    const markSettling = () => {

      if (typeof document === 'undefined') return

      const root = document.documentElement

      root.dataset.dshSettle = '1'

      if (settleTimer) clearTimeout(settleTimer)

      settleTimer = setTimeout(() => {

        settleTimer = 0

        delete root.dataset.dshSettle

      }, 260)

    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {

      window.addEventListener('resize', markSettling, { passive: true })

    }

    /* ── 场景壁纸（WebWallGL 实时渲染）──────────────────────────────────
     *
     * scene 型壁纸是 3D 场景：scene.pkg 里装着 LZ4 压缩的贴图、shader、粒子配置
     * 和场景脚本，预览图只是它的一张缩略图。要真的动起来，得把 npm 依赖
     * `webwallgl`（MIT，WebGL2）挂进媒体盒子。
     *
     * 三条硬约束，下面的实现逐条对应：
     *   ① 引擎 1.1MB —— 只有 scene 模式才用 <script> 引入；用图片/视频壁纸的人
     *      不该为它付下载和解析成本。
     *   ② 限 30fps —— 交给引擎自己的 vsync 对齐跳帧（mount 的 fps），不用定时器：
     *      setTimeout 会抖成 17/33/50ms，肉眼可见。
     *   ③ 看不见就停 —— 窗口失焦 / 最小化 / 被遮挡时 pause()，回来再 resume()。
     *      核显机器上这条比降分辨率管用。
     *
     * 失败链（照参考实现的口径）：首帧看门狗 8s → 心跳每秒一拍、连续无帧先
     * resume 自救一次、到两倍仍无帧判 stall → 记进 localStorage 的失败记忆，
     * 之后这张壁纸直接走静态图，不再重试。任何一步失败都只是没有壁纸，
     * 绝不影响对话功能。
     */
    const SCENE_FILES_URL = '/dsh-concierge/wallpaper-engine/scene-files'

    const SCENE_PROGRESS_URL = '/dsh-concierge/wallpaper-engine/scene-files-progress'

    const SCENE_FRAME_URL = '/dsh-concierge/wallpaper-engine/scene-frame'

    // 沙箱 iframe 是不透明源，location.origin 在里面是 "null"，所以绝对 base
    // 必须由宿主这边算好传过去。拿不到 origin（老环境）就退回空串 —— iframe
    // 内会用相对路径，至少 http 环境还能跑。
    function sceneFrameBase() {
      try {
        const origin = typeof location !== 'undefined' ? String(location.origin || '') : ''
        return origin && origin !== 'null' ? origin : ''
      } catch {
        return ''
      }
    }

    const SCENE_FAIL_KEY = 'dsh-concierge:scene-failed'

    const SCENE_FAIL_LIMIT = 50

    // 壁纸帧率。分辨率不降，清晰度不动；能让给界面的只有「每秒画几次」。
    const SCENE_FPS = 24

    // 交互时也**不再降档**。原来这里是 10，想让界面优先；实际效果是帧率在
    // 两档之间来回切，而每次 setFps 都会重排引擎的渲染循环 —— 画面看着像
    // 卡住。帧率稳定比「省那几帧」重要得多。
    const SCENE_FPS_BUSY = 24

    // 动态壁纸的准入线：开起来之后整页还保不住这个帧率，就说明它不值得，
    // 直接退回静态图。120Hz 屏满血是 110 左右，掉到 45 以下已经是肉眼可感的卡。
    const SCENE_MIN_PAGE_FPS = 45

    // 挂载后等多久再测。要给首帧、纹理上传、粒子装配留出时间，
    // 太早测到的都是启动开销。
    const SCENE_FPS_SETTLE_MS = 3500

    // 测多久。2 秒足够滤掉单帧抖动，又不至于让用户等太久。
    const SCENE_FPS_SAMPLE_MS = 2000

    // 最后一次交互多久之后算「静止」。1.2 秒：够覆盖一次滚动的惯性尾巴，
    // 又不会让用户觉得壁纸反应迟钝。
    const SCENE_BUSY_MS = 1200

    const SCENE_FIRST_FRAME_MS = 12000

    // 首帧预算会被「载荷还在传」延长：130MB 的包冷读要 4s+，慢盘上超 8s 很正常。
    // 把「在下载」误判成「渲染不出来」会永久拉黑这张壁纸，所以最多再给 6 轮。
    const SCENE_WATCHDOG_EXTENSIONS = 6

    const SCENE_HEARTBEAT_MS = 1000

    const SCENE_STALL_RESUME_TICKS = 5

    const SCENE_STALL_FAIL_TICKS = 10

    // 像素总量上限。这不是「能画多大」的余量，而是「能画多快」的账：
    // 壁纸每帧要铺满整屏，和界面合成抢同一块核显。3840×2160（830 万）会把
    // 整页压到二十几帧；2560×1440（370 万）是 2K 屏的物理像素 1:1 —— 再往下
    // 就是拿清晰度换帧率，那条不换。帧率才是可以动的那一项。
    const SCENE_MAX_PIXELS = 2560 * 1440

    // 降分辨率重试的总次数上限。超过就认了，退回静态图。
    const SCENE_MAX_RETRIES = 2

    // 这次会话里的降级上限：初始不限制，超时一次后压到 1 倍（DPR 1 是实测能跑的下限，
    // 再低就比静态图还糊）。不写进存储 —— 换机器、换壁纸都该从满分辨率重新试。
    let sceneDprScale = Number.POSITIVE_INFINITY

    let sceneRetryCount = 0

    // 显卡能力探测：只探一次，结果缓存。
    //
    // 判的是「能不能跑动态壁纸」，不是跑分。核显（Intel UHD/Iris、AMD APU）
    // 跑 2K 场景会把整页压到二十几帧，独显基本不会 —— 所以默认按这条分档：
    // 核显只给静态图，独显才放开动态。用户可以在设置里覆盖。
    //
    // 名字匹配必然有误判（Intel Arc 是独显、某些老独显很弱），所以它只是
    // 「默认值」，不是硬门槛：设置里那个开关永远优先。
    let gpuProbe

    function gpuInfo() {
      if (gpuProbe !== undefined) return gpuProbe
      gpuProbe = { tier: 'integrated', name: '', software: false }
      try {
        if (typeof document === 'undefined') return gpuProbe
        const canvas = document.createElement('canvas')
        const gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
        if (!gl) {
          gpuProbe = { tier: 'software', name: 'no-webgl', software: true }
          return gpuProbe
        }
        const ext = gl.getExtension('WEBGL_debug_renderer_info')
        const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : ''
        // 探完就释放上下文，别白占一个
        try {
          const lose = gl.getExtension('WEBGL_lose_context')
          if (lose) lose.loseContext()
        } catch { /* ignore */ }
        if (/swiftshader|llvmpipe|softpipe|microsoft basic render|angle \(software/i.test(name)) {
          gpuProbe = { tier: 'software', name, software: true }
        } else if (/nvidia|geforce|quadro|radeon rx|radeon pro|\barc\b|arc\(tm\)/i.test(name)) {
          gpuProbe = { tier: 'discrete', name, software: false }
        } else {
          gpuProbe = { tier: 'integrated', name, software: false }
        }
      } catch {
        /* 探不出来就按核显算，保守 */
      }
      return gpuProbe
    }

    function softwareRendererName() {
      const info = gpuInfo()
      return info.software ? info.name || 'software' : ''
    }

    // 动态壁纸（视频 / 场景）现在允不允许。
    //   'auto' = 允许尝试，由**实测帧率**裁决去留（挂载后量整页帧率，
    //            保不住 SCENE_MIN_PAGE_FPS 就退回静态并记住这张）。
    //            只有软件渲染直接不给 —— 那个必然跑不动，没必要试。
    //   'on'   = 强制保留，跳过帧率检查
    //   'off'  = 强制只给静态图
    function dynamicWallpapersAllowed() {
      const pref = look && look.wallDynamic
      if (pref === 'on') return true
      if (pref === 'off') return false
      return !gpuInfo().software
    }

    // 是否跳过帧率准入检查（用户明确要求强制保留时才跳）。
    // 页面不可见时 rAF 被节流，整页已进入精简模式时那笔开销也不是壁纸造成的 ——
    // 这两种情况都不该把壁纸记进黑名单。
    function fpsGateWorthMeasuring() {
      if (typeof document === 'undefined') return false
      if (document.hidden) return false
      if (document.documentElement && document.documentElement.dataset.dshPerf === 'low') return false
      return true
    }
    function dynamicFpsGateDisabled() {
      return look && look.wallDynamic === 'on'
    }

    /* 「这张动态壁纸跑不动」的记忆。
     *
     * 场景壁纸按工坊 id 记；视频壁纸没有 id，用它的路径当键。两者共用一套
     * 判定：只要记住过，下次选它就直接给静态图，不再花几秒去试。
     * 同样带版本号和一天过期 —— 换了机器、改了渲染逻辑都该重新试。 */
    const SLOW_WALL_KEY = 'dsh-concierge:wall-slow'

    const SLOW_WALL_VERSION = 3

    const SLOW_WALL_TTL_MS = 24 * 60 * 60 * 1000

    function slowWallKey(mode, src) {
      const value = String(src || '')
      if (!value) return ''
      // 只用路径尾段：整条绝对路径又长又没必要，同一张壁纸在不同盘符下也该认得出
      const tail = value.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
      return String(mode || '') + ':' + tail
    }

    function slowWallEntries() {
      try {
        const raw = JSON.parse(localStorage.getItem(SLOW_WALL_KEY) || 'null')
        if (!raw || raw.v !== SLOW_WALL_VERSION || !Array.isArray(raw.items)) return []
        const now = Date.now()
        return raw.items.filter((entry) => (
          entry
          && typeof entry.key === 'string'
          && typeof entry.at === 'number'
          && now - entry.at < SLOW_WALL_TTL_MS
        ))
      } catch {
        return []
      }
    }

    function isSlowWall(mode, src) {
      const key = slowWallKey(mode, src)
      if (!key) return false
      return slowWallEntries().some((entry) => entry.key === key)
    }

    function rememberSlowWall(mode, src) {
      const key = slowWallKey(mode, src)
      if (!key) return
      try {
        const now = Date.now()
        const kept = slowWallEntries().filter((entry) => entry.key !== key)
        kept.push({ key, at: now })
        localStorage.setItem(SLOW_WALL_KEY, JSON.stringify({ v: SLOW_WALL_VERSION, items: kept.slice(-50) }))
      } catch {
        /* 存不进去只影响这一次 */
      }
    }

    let sceneLive = null

    // 失败记忆带时间戳，一天后自动过期。原来的实现是纯 id 数组、永久有效：
    // 一次首帧超时（比如分辨率太高、机器正忙）就永久拉黑这张壁纸，用户只能
    // 手工清 localStorage。现在超时只是「这次不行」，明天还会再试。
    const SCENE_FAIL_TTL_MS = 24 * 60 * 60 * 1000

    // 渲染逻辑每次改，旧的黑名单就该作废：那批记录是旧代码判的，新代码可能
    // 根本不会失败。版本对不上就整份丢掉，让所有壁纸重新试一次。
    const SCENE_FAIL_VERSION = 5

    function sceneFailEntries() {
      try {
        const raw = JSON.parse(localStorage.getItem(SCENE_FAIL_KEY) || 'null')
        if (!raw || raw.v !== SCENE_FAIL_VERSION || !Array.isArray(raw.items)) return []
        const now = Date.now()
        const out = []
        for (const entry of raw.items) {
          if (!entry || typeof entry !== 'object') continue
          if (typeof entry.id !== 'string' || !/^\d+$/.test(entry.id)) continue
          if (typeof entry.at !== 'number' || now - entry.at >= SCENE_FAIL_TTL_MS) continue
          out.push(entry)
        }
        return out
      } catch {
        return []
      }
    }

    function sceneFailedIds() {
      return sceneFailEntries().map((entry) => entry.id)
    }

    function rememberSceneFailure(id) {
      try {
        const now = Date.now()
        const kept = sceneFailEntries().filter((entry) => entry.id !== id)
        kept.push({ id, at: now })
        localStorage.setItem(SCENE_FAIL_KEY, JSON.stringify({ v: SCENE_FAIL_VERSION, items: kept.slice(-SCENE_FAIL_LIMIT) }))
      } catch {
        /* 存不进去只影响这一次 */
      }
    }

    // 手工重试：控制台里 __dshConciergeSceneFailures() 看被拉黑的 id，
    // __dshConciergeSceneReset() 清空并重挂当前壁纸。
    if (typeof window !== 'undefined') {
      window.__dshConciergeSceneFailures = sceneFailedIds
      window.__dshConciergeWallDiag = () => {
        const media = typeof document === 'undefined' ? null : document.querySelector('#dsh-concierge-glass > div:first-child')
        const video = media ? media.querySelector('video') : null
        return {
          epoch: wallEpoch,
          mode: look.wall && look.wall.mode,
          src: look.wall && look.wall.src,
          enabled: look.enabled,
          skin: look.skin,
          filter: media ? media.style.filter : null,
          background: media ? media.style.backgroundImage : null,
          video: video ? { paused: video.paused, readyState: video.readyState, src: video.currentSrc } : null,
          scene: sceneLive ? { id: sceneLive.id, ready: sceneLive.ready, failed: sceneLive.failed } : null,
          slowWalls: slowWallEntries().map((entry) => entry.key),
          failedScenes: sceneFailedIds(),
        }
      }
      window.__dshConciergeWallReset = () => {
        try {
          localStorage.removeItem(SLOW_WALL_KEY)
          localStorage.removeItem(SCENE_FAIL_KEY)
        } catch { /* 清不掉也不影响重画 */ }
        applyWallpaper()
        return { slowWalls: slowWallEntries().length, failedScenes: sceneFailedIds().length }
      }
      window.__dshConciergeSceneReset = () => {
        try {
          localStorage.removeItem(SCENE_FAIL_KEY)
        } catch {
          /* ignore */
        }
        applyWallpaper()
        return sceneFailedIds()
      }
    }

    function disposeSceneLive() {
      const live = sceneLive
      sceneLive = null
      if (!live) return
      try {
        live.teardown()
      } catch {
        /* 已经拆过 */
      }
    }

    // 宿主侧的载荷账本：这张壁纸的字节还在往这边流吗？
    // known=false 表示宿主一次都没见过这次传输 —— 那是「未知」，不是「没在动」。
    async function scenePayloadFlowing(id) {
      try {
        const response = await fetch(`${SCENE_PROGRESS_URL}?id=${encodeURIComponent(id)}`, { cache: 'no-store' })
        if (!response.ok) return false
        const payload = await response.json()
        if (!payload || payload.known !== true) return false
        const age = Number(payload.ageMs)
        return Number(payload.served) > 0 && age >= 0 && age < 2500
      } catch {
        return false
      }
    }

    function mountSceneWallpaper(media, markCustom) {
      const wall = look.wall || {}
      const id = String(wall.sceneId || '').replace(/[^\d]/g, '')
      if (!id) {
        markCustom(false)
        return
      }
      // 同一张已经在跑：不重挂（applyWallpaper 会被外观改动、尺寸变化反复调用）
      if (sceneLive && sceneLive.id === id && sceneLive.media === media) return
      disposeSceneLive()
      const fallback = wallpaperUrl(wall.src)
      if (sceneFailedIds().includes(id)) {
        // 失败记忆命中：不再重试，直接静态图 —— 预览图就是兜底，连引擎都不引。
        // 这里必须真的把预览图铺上：只 markCustom(false) 会让用户看到「壁纸没了、
        // 连预览图也没有」，比降级更糟。
        if (fallback) {
          media.style.backgroundImage = `url("${fallback.replace(/"/g, '%22')}")`
          media.style.backgroundSize = 'cover'
          media.style.backgroundPosition = 'center'
        }
        markCustom(Boolean(fallback))
        return
      }
      // 软件渲染（SwiftShader / llvmpipe / 没有 WebGL）：实时渲染会把渲染主线程
      // 占满、又出不了好画质，宁可这张壁纸直接走静态图。这里不写失败记忆 ——
      // 那是「这台机器/这次会话」的问题，换台有 GPU 的机器就该能播。
      const soft = softwareRendererName()
      if (soft) {
        if (fallback) {
          media.style.backgroundImage = `url("${fallback.replace(/"/g, '%22')}")`
          media.style.backgroundSize = 'cover'
          media.style.backgroundPosition = 'center'
        }
        markCustom(Boolean(fallback))
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[dsh-concierge] 这台机器在用软件渲染（' + soft + '），场景壁纸实时渲染会拖慢整页，已退回静态图。')
        }
        return
      }
      // 跨源沙箱 iframe：不给 allow-same-origin，浏览器就把它放进独立渲染进程，
      // 壁纸每帧的 WebGL 开销不再算在 UI 的渲染主线程上。代价是 iframe 里 fetch
      // 宿主文件属于跨源 —— 宿主那两条路由已经回了 CORS 头。
      const frame = document.createElement('iframe')
      frame.className = 'dsh-concierge-scene'
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.setAttribute('referrerpolicy', 'no-referrer')
      frame.setAttribute('title', 'scene wallpaper')
      frame.src = SCENE_FRAME_URL
      // 注意最后两条：`.dsh-concierge-scene` 那条旧样式带着 translateZ(0) 和
      // contain，它们是给同页面 canvas 用的。套在 OOPIF 上会把 iframe 变成一个
      // 独立的合成层，而跨进程 iframe 在这个层里经常按 1x 光栅化 —— DPR 2 的
      // 屏幕上就是「能动，但糊」。这里用内联样式显式压回去。
      frame.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0;background:transparent;opacity:0;transition:opacity 320ms ease-out;pointer-events:none;transform:none;contain:none'
      media.appendChild(frame)
      // 预览图先铺上：它就是这次渲染的兜底，引擎出画后再撤。
      if (fallback) {
        media.style.backgroundImage = `url("${fallback.replace(/"/g, '%22')}")`
        media.style.backgroundSize = 'cover'
        media.style.backgroundPosition = 'center'
      }
      // 复用视频那条「壁纸在动」的标记：顶栏/侧栏改实底、颗粒层关掉 ——
      // 半透明面板每帧重新混合是视频/场景壁纸下最贵的一项。
      document.documentElement.dataset.dshWallVideo = '1'
      markCustom(true)

      const live = {
        id,
        media,
        frame,
        ready: false,
        failed: false,
        stopped: false,
        frameReady: false,
        engineMissing: false,
        watchdog: 0,
        extensions: 0,
        stallTicks: 0,
        rescued: false,
        ticks: 0,
        pausedByUs: false,
        pauseReasons: new Set(),
      }
      sceneLive = live

      const post = (message) => {
        if (live.stopped) return
        try {
          if (frame.contentWindow) frame.contentWindow.postMessage(message, '*')
        } catch {
          /* 窗口已经没了 */
        }
      }

      const restoreFallback = () => {
        if (!fallback) return
        media.style.backgroundImage = `url("${fallback.replace(/"/g, '%22')}")`
        media.style.backgroundSize = 'cover'
        media.style.backgroundPosition = 'center'
      }

      const fail = (reason, options) => {
        if (live.failed || sceneLive !== live) return
        // 超时类失败先降一档分辨率重试：多半是这台机器扛不住当前像素量
        // （核显 + DPR 2 = 四倍像素），不是这张壁纸坏了。
        if (!(options && options.noRetry) && retryLowerDpr(reason)) return
        live.failed = true
        // 引擎自己没加载起来（依赖没装 / 脚本 404）是环境问题，不是这张壁纸的问题。
        // 写进失败记忆的话，用户补装依赖之后它还躺在黑名单里，只能手工清。
        if (!live.engineMissing) rememberSceneFailure(id)
        disposeSceneLive()
        restoreFallback()
        // 退回静态图之后面板不该继续按「壁纸在动」处理：实底 + 关颗粒是为每帧
        // 重绘付的代价，静态图不需要。下一次 applyWallpaper 会按真实模式重设。
        if (typeof document !== 'undefined') delete document.documentElement.dataset.dshWallVideo
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[dsh-concierge] 场景壁纸渲染失败，已退回静态图：' + reason)
        }
      }

      // 降分辨率重试。只对「跑不动」这类失败用：第一次超时直接把 DPR 压到 1 ——
      // 那是实测能跑的下限，再低就比静态图还糊，不如退回静态图。
      const retryLowerDpr = (reason) => {
        if (live.retried) return false
        if (sceneRetryCount >= SCENE_MAX_RETRIES) return false
        if (sceneDprScale <= 1) return false
        live.retried = true
        sceneRetryCount += 1
        sceneDprScale = 1
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[dsh-concierge] 场景壁纸' + reason + '，降到 1 倍分辨率重试')
        }
        // 摘掉这一次，让 applyWallpaper 用新倍率重挂
        setTimeout(() => {
          if (sceneLive === live) {
            disposeSceneLive()
            applyWallpaper()
          }
        }, 0)
        return true
      }

      // 太慢，主动退回静态图。和 fail 的区别是：这不是「渲染失败」，是
      // 「不值得」—— 降分辨率能救，但那要拿清晰度换，用户已经说了不换。
      // 所以直接认了，并记进失败记忆，下次选这张直接给静态图。
      const giveUpToStatic = (reason) => {
        if (live.failed || sceneLive !== live) return
        live.failed = true
        rememberSceneFailure(id)
        disposeSceneLive()
        restoreFallback()
        if (typeof document !== 'undefined') delete document.documentElement.dataset.dshWallVideo
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[dsh-concierge] 动态壁纸' + reason + '，已退回静态图')
        }
      }

      const armWatchdog = () => {
        if (live.watchdog) clearTimeout(live.watchdog)
        live.watchdog = setTimeout(async () => {
          live.watchdog = 0
          if (sceneLive !== live || live.ready) return
          const flowing = live.extensions < SCENE_WATCHDOG_EXTENSIONS && await scenePayloadFlowing(id)
          if (sceneLive !== live || live.ready) return
          if (flowing) {
            live.extensions += 1
            armWatchdog()
            return
          }
          fail('首帧看门狗 ' + SCENE_FIRST_FRAME_MS + 'ms 内没出画')
        }, SCENE_FIRST_FRAME_MS)
      }

      // 心跳不再由宿主定时轮询引擎，而是吃 iframe 每秒推上来的 beat —— 跨进程之后
      // 宿主看不到引擎内部状态，只能靠它自己报。
      const beat = (data) => {
        if (sceneLive !== live || !live.ready) return
        // 第一次拿到画布尺寸时核对一次：明显小于窗口 = 渲染分辨率不够，
        // 直接说出来。「糊」最容易被误判成纹理问题，其实是画布被缩了。
        if (!live.sizeChecked && data && data.canvasW) {
          live.sizeChecked = true
          const cssW = Number(data.cssW) || (typeof window !== 'undefined' ? window.innerWidth : 0)
          if (cssW && Number(data.canvasW) < cssW * 0.9) {
            if (typeof console !== 'undefined' && console.warn) {
              console.warn('[dsh-concierge] 场景画布 ' + data.canvasW + 'px 宽，窗口 ' + cssW + 'px（dpr ' + data.dpr + '），渲染分辨率不足，画面会糊。')
            }
          }
        }
        // 我们自己停的（失焦/遮挡）不算「没帧」
        if (live.pausedByUs) return
        // 头两拍跳过：引擎的 fps 是一秒滑动平均，刚出首帧时还是 0
        live.ticks += 1
        if (live.ticks <= 2) return
        const drawing = Boolean(data && data.running) && Number(data && data.fps) > 0
        sceneFpsForProbe = Number(data && data.fps) || 0
        if (drawing) {
          live.stallTicks = 0
          live.rescued = false
          return
        }
        live.stallTicks += 1
        if (live.stallTicks >= SCENE_STALL_RESUME_TICKS && !live.rescued) {
          // 第一层自救：可能只是被别的东西暂停了，resume 一次看看
          live.rescued = true
          post({ type: 'resume' })
          return
        }
        if (live.stallTicks >= SCENE_STALL_FAIL_TICKS) fail('心跳连续 ' + live.stallTicks + ' 拍没有帧')
      }

      const syncPause = () => {
        if (sceneLive !== live) return
        const paused = live.pauseReasons.size > 0
        if (paused === live.pausedByUs) return
        live.pausedByUs = paused
        post({ type: paused ? 'pause' : 'resume' })
      }

      const setReason = (reason, on) => {
        if (on) live.pauseReasons.add(reason)
        else live.pauseReasons.delete(reason)
        syncPause()
      }

      /* ── 交互让路 ─────────────────────────────────────────────────────
       *
       * 整页掉到二十几帧，瓶颈在 GPU 填充率：壁纸每帧要铺满整屏，和界面
       * 合成抢同一块核显。沙箱 iframe 隔离的是**主线程**，隔离不了 GPU，
       * 所以光靠进程隔离治不好这个。
       *
       * 但看壁纸和用界面不是同时发生的：静止时该给满帧，一旦开始滚动、
       * 打字、或者模型正在流式输出，界面比壁纸重要得多。这里在这些时刻
       * 把壁纸降到一半帧率，把 GPU 让回去。
       */
      let lastActivity = Date.now()
      let currentFps = SCENE_FPS
      let activityObserver = null

      const markActive = () => {
        lastActivity = Date.now()
      }

      window.addEventListener('scroll', markActive, { passive: true, capture: true })
      window.addEventListener('wheel', markActive, { passive: true, capture: true })
      window.addEventListener('keydown', markActive, { passive: true })
      document.addEventListener('input', markActive, { passive: true })

      // 流式输出：对话区每个 token 都会改 DOM。只更新时间戳，别的什么都不做。
      //
      // 注意这里**不能**拿 document.body 兜底。页面本身一直在变（状态栏的
      // token 计数、缓存命中率、时钟），监听 body 等于把「整页任何动静」都
      // 当成「用户在操作」，于是帧率在两个档之间反复切换，每切一次引擎都要
      // 重排渲染循环 —— 表现就是画面卡住不动。找不到对话区就不监听。
      if (typeof MutationObserver === 'function') {
        try {
          const flow = document.querySelector('[data-slot="conversation.chat.flow"]')
          if (flow) {
            activityObserver = new MutationObserver(markActive)
            activityObserver.observe(flow, { childList: true, subtree: true, characterData: true })
          }
        } catch {
          /* 结构不认识就算了，剩下那几个事件也够用 */
        }
      }

      // 帧率切换要克制。setFps 会重排引擎的渲染循环，来回切等于不断打断它；
      // 两次切换之间至少隔 3 秒，且只在档位真的变了才发。
      let lastFpsSwitch = 0
      const syncFps = () => {
        if (sceneLive !== live || live.stopped) return
        const busy = Date.now() - lastActivity < SCENE_BUSY_MS
        const want = busy ? SCENE_FPS_BUSY : SCENE_FPS
        if (want === currentFps) return
        const now = Date.now()
        if (now - lastFpsSwitch < 3000) return
        lastFpsSwitch = now
        currentFps = want
        post({ type: 'fps', fps: want })
      }
      live.fpsTimer = setInterval(syncFps, 500)

      const onVisibility = () => setReason('hidden', document.visibilityState === 'hidden')
      const onBlur = () => setReason('blur', true)
      const onFocus = () => setReason('blur', false)
      let observer = null

      document.addEventListener('visibilitychange', onVisibility)
      window.addEventListener('blur', onBlur)
      window.addEventListener('focus', onFocus)
      if (typeof IntersectionObserver === 'function') {
        observer = new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1]
          setReason('offscreen', Boolean(entry) && !entry.isIntersecting)
        }, { threshold: 0 })
        try {
          observer.observe(frame)
        } catch {
          /* ignore */
        }
      }
      onVisibility()

      const onFrameMessage = (event) => {
        if (sceneLive !== live || live.stopped) return
        if (event.source !== frame.contentWindow) return
        const data = event.data || {}
        if (data.type === 'frame-ready') {
          live.frameReady = true
          // dpr 必须由宿主传：沙箱 iframe 是不透明源，里面 window.devicePixelRatio
          // 恒为 1，引擎按它算画布就只有一半分辨率。
          const hostDpr = typeof window !== 'undefined' ? Number(window.devicePixelRatio) || 1 : 1
          const cssW = Math.max(1, Number(window.innerWidth) || 1)
          const cssH = Math.max(1, Number(window.innerHeight) || 1)
          // 面积封顶：满 DPR 在 2K 窗口上就是 1470 万像素，核显跑不动、首帧超时。
          // 封到 4K 量级之后仍然比 1 倍清晰得多。
          const areaCap = Math.sqrt(SCENE_MAX_PIXELS / (cssW * cssH))
          // 下限保 1：不做低于 1 倍的降采样。宁可壁纸帧率低，也不让它糊。
          const dpr = Math.max(1, Math.min(hostDpr, areaCap, sceneDprScale))
          live.dpr = dpr
          post({ type: 'load', base: sceneFrameBase(), id, fps: SCENE_FPS, dpr })
          return
        }
        if (data.type === 'loaded') {
          if (live.ready) return
          live.ready = true
          if (live.watchdog) clearTimeout(live.watchdog)
          live.watchdog = 0
          frame.style.opacity = '1'
          // 引擎接管画面之后再撤掉预览图，避免两层同时画
          media.style.removeProperty('background-image')
          media.style.removeProperty('background-size')
          media.style.removeProperty('background-position')
          syncPause()
          // 出画之后验一次「值不值」：等它稳定下来，量整页真实帧率。
          // 壁纸自己跑得动不代表整页还能用 —— 判据必须是界面还顺不顺。
          live.fpsCheckTimer = setTimeout(() => {
            if (sceneLive !== live || live.failed || live.stopped) return
            // 用户明确要求「始终允许」时不测，直接留。
            if (dynamicFpsGateDisabled() || !fpsGateWorthMeasuring()) return
            measurePageFps(SCENE_FPS_SAMPLE_MS, (fps) => {
              if (sceneLive !== live || live.failed || live.stopped) return
              if (fps >= SCENE_MIN_PAGE_FPS) {
                live.pageFps = fps
                if (typeof console !== 'undefined' && console.log) {
                  console.log('[dsh-concierge] 动态壁纸准入：整页 ' + fps + ' 帧，保留')
                }
                return
              }
              // 太慢。记进失败记忆，下次选这张直接给静态图，不再重复试。
              live.pageFps = fps
              giveUpToStatic('整页只有 ' + fps + ' 帧（门槛 ' + SCENE_MIN_PAGE_FPS + '）')
            })
          }, SCENE_FPS_SETTLE_MS)
          return
        }
        if (data.type === 'failed') {
          const reason = String(data.reason || '')
          if (/引擎/.test(reason)) live.engineMissing = true
          // 引擎明确报错（贴图缺失、pkg 读不出来）不是分辨率问题，降 DPR 也救不回来，
          // 别浪费两轮重试。
          fail('渲染失败：' + reason, { noRetry: true })
          return
        }
        if (data.type === 'diag') {
          if (typeof console !== 'undefined' && console.warn) {
            console.warn('[dsh-concierge] webwallgl: ' + data.message)
          }
          return
        }
        if (data.type === 'beat') beat(data)
      }
      window.addEventListener('message', onFrameMessage)

      live.teardown = () => {
        live.stopped = true
        if (live.watchdog) clearTimeout(live.watchdog)
        live.watchdog = 0
        if (live.frameReadyTimer) clearTimeout(live.frameReadyTimer)
        live.frameReadyTimer = 0
        if (live.fpsTimer) clearInterval(live.fpsTimer)
        live.fpsTimer = 0
        if (live.fpsCheckTimer) clearTimeout(live.fpsCheckTimer)
        live.fpsCheckTimer = 0
        sceneFpsForProbe = -1
        stopFpsProbe()
        if (activityObserver) {
          try {
            activityObserver.disconnect()
          } catch {
            /* ignore */
          }
          activityObserver = null
        }
        window.removeEventListener('scroll', markActive, { capture: true })
        window.removeEventListener('wheel', markActive, { capture: true })
        window.removeEventListener('keydown', markActive)
        document.removeEventListener('input', markActive)
        document.removeEventListener('visibilitychange', onVisibility)
        window.removeEventListener('blur', onBlur)
        window.removeEventListener('focus', onFocus)
        window.removeEventListener('message', onFrameMessage)
        if (observer) {
          try {
            observer.disconnect()
          } catch {
            /* ignore */
          }
        }
        // 摘掉 iframe 就是销毁它的渲染进程；这里不需要再给引擎发 dispose。
        try {
          frame.remove()
        } catch {
          /* ignore */
        }
      }

      // 沙箱 iframe 就绪检测。iframe 加载失败时不会有任何消息回来（跨源听不到
      // 它的 error），表现就是干等 12 秒看门狗。dsh-app:// 是自定义协议，沙箱
      // 组合在这里没验证过，所以单独给一条 5 秒的判据，失败原因写清楚 ——
      // 这一层挂掉的话，下面所有渲染逻辑都不会被执行到。
      // 帧率诊断：每 5 秒在 console 打一行 ui=整页帧率 web=壁纸帧率。
      // 有了这对数字，「卡是壁纸还是整页」就不用再猜。
      startFpsProbe()

      live.frameReadyTimer = setTimeout(() => {
        if (sceneLive !== live || live.frameReady) return
        fail('沙箱 iframe 5 秒内没有就绪（dsh-app:// 下可能不支持 sandbox iframe）', { noRetry: true })
      }, 5000)

      armWatchdog()
    }

    let wallEpoch = 0

    function applyWallpaper() {

      if (typeof document === 'undefined') return

      const epoch = ++wallEpoch

      // 场景壁纸不是 <video>，也不吃 background-image：它的存活条件是「选中的还是
      // 这张、而且还在 scene 模式」。不满足就先拆掉引擎（WebGL 上下文 + 音频节点 + 心跳）。
      if (sceneLive) {
        const keepScene = look.enabled && look.skin === 'glass' && look.wall && look.wall.mode === 'scene' && dynamicWallpapersAllowed()
        if (!keepScene || String(look.wall.sceneId || '') !== sceneLive.id) disposeSceneLive()
      }

      const root = document.getElementById('dsh-concierge-glass')

      const media = root && root.firstElementChild

      if (!media) return

      const video = media.querySelector('video')

      // applyLook / applyWallpaper 会被反复调用（外观改动、尺寸变化、状态刷新）。

      // 每次重建 <video> 都要重新加载并从头淡入，表现就是「暂停一下又播放」。

      // 所以同一个源、还在播的情况下直接返回，不动它。

      if (video) {

        const wanted = look.wall && look.wall.mode === 'video' ? wallpaperUrl(look.wall.src) : ''

        const same = wanted && video.getAttribute('src') === wanted

        if (same && look.enabled && look.skin === 'glass' && dynamicWallpapersAllowed()) return

        // 必须显式释放解码器，不能只 remove()。
        // pause() + removeAttribute('src') + load() 三件套才会让 Chromium
        // 真的关掉解码器；只把元素摘掉的话解码器会挂一阵子，
        // 切几次壁纸就积起来 —— 表现就是「放一会儿卡一下、甚至暂停」。
        // 这是 dsh-wallpaper-bg 的做法，它的注释里也写了这一条。
        try {
          video.pause()
          video.removeAttribute('src')
          video.load()
        } catch { /* 忽略 */ }
        video.remove()
        stopFpsProbe()
        // 视频被拆掉后立刻恢复后台节流，不用等 2 秒看门狗。
        reportWallThrottle(false)

      }

      // 注意：`style.backgroundImage = ''` 不会清掉内联属性（CSSOM 会忽略空值），

      // 必须用 removeProperty。否则上一次写进去的 url(...) 会一直盖住样式表里的

      // 渐变——壁纸文件失效时，那一层就什么都不画，整页露出窗口底色。

      // 视频要加载一会儿，这两三百 MB 的文件尤其明显。先记下当前壁纸，

      // 加载期间继续显示它，能播了再切过去 —— 不然会先露出一段空白/渐变。

      const previousBg = media.style.backgroundImage

      const previousSize = media.style.backgroundSize

      const previousPos = media.style.backgroundPosition

      media.style.removeProperty('filter')



      delete media.dataset.dshSoftWall


      media.style.removeProperty('background-image')

      media.style.removeProperty('background-size')

      media.style.removeProperty('background-position')

      // 只有真正画上自定义壁纸时才摘掉彩色光斑；退不回去就会留下「壁纸没了、光斑也没了」的空层

      const markCustom = (on) => {

        if (on) document.documentElement.dataset.dshWall = 'custom'

        else delete document.documentElement.dataset.dshWall

      }

      // 标记要在这里就按模式定下来，不能等视频元素建好再打：

      // 236MB 的视频要加载几秒，那几秒里白字规则必须已经生效，

      // 否则加载画面（预览图）上还是默认的黑字。

      if (typeof document !== 'undefined') {

        // 只有「真的会动」才打这个标记。动态被关掉时下面会退回静态图，
        // 那就不该让面板继续按每帧重绘的代价处理。
        if (look.enabled && look.skin === 'glass' && look.wall && (look.wall.mode === 'video' || look.wall.mode === 'scene') && dynamicWallpapersAllowed()) document.documentElement.dataset.dshWallVideo = '1'

        else delete document.documentElement.dataset.dshWallVideo

        // 图片壁纸单独标一个。蒙层只给「画面不可控」的壁纸加 —— 视频和图片
        // 是外面来的画面，明暗说不准；三色渐变是自己挑的，不加。
        if (look.wall && look.wall.mode === 'image' && look.enabled && look.skin === 'glass') document.documentElement.dataset.dshWallImage = '1'

        else delete document.documentElement.dataset.dshWallImage

      }

      if (!look.enabled || look.skin !== 'glass') { markCustom(false); return }

      const mode = look.wall && look.wall.mode

      // 动态壁纸（场景 / 视频）在这台机器上允不允许。
      // 核显跑 2K 场景只有个位数帧，画面看着像静止；与其让它「假死」，
      // 不如直接给静态图。判据见 dynamicWallpapersAllowed()。
      if (!dynamicWallpapersAllowed()) {
        if (mode === 'video') {
          // 视频退回它自己的封面图；没有封面就退回预设渐变。
          const poster = look.wall && look.wall.poster ? wallpaperUrl(look.wall.poster) : ''
          if (poster) {
            media.style.backgroundImage = `url("${poster.replace(/"/g, '%22')}")`
            media.style.backgroundSize = 'cover'
            media.style.backgroundPosition = 'center'
            markCustom(true)
          } else {
            markCustom(false)
          }
          return
        }
        if (mode === 'scene') {
          // 场景模式下 src 存的本来就是预览图，直接按图片铺上。
          const still = look.wall && look.wall.src ? wallpaperUrl(look.wall.src) : ''
          if (still) {
            media.style.backgroundImage = `url("${still.replace(/"/g, '%22')}")`
            media.style.backgroundSize = 'cover'
            media.style.backgroundPosition = 'center'
            markCustom(true)
          } else {
            markCustom(false)
          }
          return
        }
      }

      // 场景壁纸走 WebWallGL 实时渲染：预览图先铺上（它就是失败时的兜底），
      // 引擎出画后再把预览图撤掉。失败记忆命中时 mountSceneWallpaper 直接返回，
      // 只留静态图 —— 不再重试。
      if (mode === 'scene') {
        mountSceneWallpaper(media, markCustom)
        return
      }

      const url = wallpaperUrl(look.wall && look.wall.src)

      if (!url) { markCustom(false); return }

      if (mode === 'image') {

        // 先探一次：加载失败就保持样式表里的渐变，不留一层空白。

        const probe = new Image()

        probe.onload = () => {

          // 图片这条保留 epoch 判断：图片没有独立节点，靠 media 的背景图，
          // 而新的一次 apply 会直接把它覆盖掉 —— 所以「过期就别写」是对的，
          // 也不会卡住任何东西（图片没有 opacity 淡入这种需要揭示的状态）。
          if (epoch !== wallEpoch) return

          media.style.backgroundImage = `url("${url.replace(/"/g, '%22')}")`

          media.style.backgroundSize = 'cover'

          media.style.backgroundPosition = 'center'

          markCustom(true)
          // 非视频类壁纸（scene / web）只能拿到 WE 的 preview 缩略图，
          // 有时只有 192×192，铺满 2560 宽等于放大十几倍。
          // 这里只做很轻的一层柔化（3px），把硬放大的锯齿边缘磨掉，
          // 画面结构完全保留 —— 26px 那种会把桥、樱花全糊成灰雾，试过，不行。
          if (probe.naturalWidth && probe.naturalWidth < 1400) {
            media.style.filter = 'blur(3px) saturate(1.05)'
            media.dataset.dshSoftWall = '1'
          } else {
            // 换到一张够大的图时必须撤掉，否则会一直糊着。
            media.style.filter = ''
            delete media.dataset.dshSoftWall
          }

        }

        probe.onerror = () => {

        if (epoch !== wallEpoch) return

          media.style.removeProperty('background-image')

          media.style.removeProperty('background-size')

          media.style.removeProperty('background-position')

          markCustom(false)

        }

        probe.src = url

        return

      }

      if (mode === 'video') {

        // 这张之前被测过「跑不动」：直接给静态图，别再花几秒去试。
        // 判据和场景壁纸同一套（整页帧率），记忆也共用一份。
        if (isSlowWall('video', look.wall && look.wall.src)) {
          const poster = look.wall && look.wall.poster ? wallpaperUrl(look.wall.poster) : ''
          if (poster) {
            media.style.backgroundImage = `url("${poster.replace(/"/g, '%22')}")`
            media.style.backgroundSize = 'cover'
            media.style.backgroundPosition = 'center'
            markCustom(true)
          } else {
            markCustom(false)
          }
          return
        }

        const videoSrc = look.wall && look.wall.src


        const node = document.createElement('video')

        node.src = url

        node.autoplay = true

        node.loop = true

        // 用「有声音但音量为 0」代替 muted。

        // Chromium 的后台停轨道（Optimize background video playback /

        // ShouldDisableVideoWhenHidden）优先停掉 muted 视频，而一个「正在播放

        // 音频」的媒体会话不会被当成可停对象。所以不设 muted，改成 volume = 0：

        // 听不见，但媒体会话是活的。这是渲染进程里唯一能绕开的招。

        node.muted = false

        node.volume = 0

        node.setAttribute('playsinline', '')

        // contain: strict 让视频不影响任何祖先的 layout/paint（官方对固定尺寸容器

        // 就是这么用的）；translateZ(0) 把它钉成单一合成层，避免每帧重新判定层叠。

        node.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;contain:strict;transform:translateZ(0)'

        // 236 MB 的文件不该全量预载。metadata 拿得到时长和尺寸就够，
        // 首帧按需拉，磁盘和内存压力都小得多。
        node.preload = 'metadata'

        node.disablePictureInPicture = true

        // 加载期间保持透明，底下铺这张壁纸自己的预览图。

        // 优先 poster（用户选的那张），没有再退回上一张壁纸。

        node.style.opacity = '0'

        node.style.transition = 'opacity 240ms ease-out'

        const posterPath = look.wall && look.wall.poster ? String(look.wall.poster) : ''

        const posterUrl = posterPath ? wallpaperUrl(posterPath) : ''

        if (posterUrl) {

          media.style.backgroundImage = `url("${posterUrl.replace(/"/g, '%22')}")`

          media.style.backgroundSize = 'cover'

          media.style.backgroundPosition = 'center'

        } else if (previousBg && previousBg !== 'none') {

          media.style.backgroundImage = previousBg

          if (previousSize) media.style.backgroundSize = previousSize

          if (previousPos) media.style.backgroundPosition = previousPos

        }

        // 播不了就立刻认账，别让人对着黑屏等。
        //
        // 以前这里没有任何 error 监听：视频编解码不支持、文件被移走、路径写错，
        // 表现都是「壁纸黑掉了」，而且每次刷新都要再失败一遍 —— 因为什么都没记住。
        //
        // 现在的规则：
        //   ① 第一次播放失败 → 记住这张（rememberSlowWall），立刻换成静态图；
        //   ② 之后每次启动，isSlowWall 直接命中，不再尝试播放，直接上图；
        //   ③ 记录 24 小时后自动过期，所以「一次失败」不会永久拉黑这张壁纸。
        //
        // 静态图优先用用户选的 poster；没有 poster 就退到这张壁纸自己的
        // 第一帧（视频元素还在 DOM 里，可以让它把当前帧画进 canvas）。
        // revealed 必须在 setTimeout 之前声明：
        // 8 秒计时器是个闭包，触发时才会读 revealed；如果它声明在计时器之后，
        // 那一刻还没执行到声明，会抛 TDZ（Cannot access 'revealed' before
        // initialization），失败降级就永远走不到。
        let revealed = false
        let gaveUp = false

        const giveUpToStill = (why) => {
          if (gaveUp) return
          if (!node.isConnected) return
          gaveUp = true
          rememberSlowWall('video', videoSrc)

          // 先把当前帧抠出来当静态图，再释放解码器。
          // 顺序不能反：removeAttribute('src') 之后就没有帧可画了。
          let still = posterUrl
          if (!still) {
            try {
              const cw = node.videoWidth
              const ch = node.videoHeight
              if (cw > 0 && ch > 0) {
                const canvas = document.createElement('canvas')
                // 太大的帧没必要按原尺寸抠，1280 宽足够当背景
                const scale = Math.min(1, 1280 / cw)
                canvas.width = Math.round(cw * scale)
                canvas.height = Math.round(ch * scale)
                const g = canvas.getContext('2d')
                if (g) {
                  g.drawImage(node, 0, 0, canvas.width, canvas.height)
                  still = canvas.toDataURL('image/jpeg', 0.82)
                }
              }
            } catch {
              /* 跨域或解码失败拿不到帧，退回上一张背景 */
            }
          }

          try {
            node.pause()
            node.removeAttribute('src')
            node.load()
          } catch {
            /* 已经断了 */
          }
          node.remove()

          if (still) {
            media.style.backgroundImage = `url("${String(still).replace(/"/g, '%22')}")`
            media.style.backgroundSize = 'cover'
            media.style.backgroundPosition = 'center'
          } else if (previousBg && previousBg !== 'none') {
            media.style.backgroundImage = previousBg
            if (previousSize) media.style.backgroundSize = previousSize
            if (previousPos) media.style.backgroundPosition = previousPos
          }

          if (typeof document !== 'undefined') delete document.documentElement.dataset.dshWallVideo
          stopFpsProbe()

          if (typeof console !== 'undefined' && console.warn) {
            console.warn(`[dsh-concierge] 视频壁纸播放失败（${why}），已换成静态图，24 小时内不再尝试`)
          }
        }

        // 解码 / 网络层面的硬失败。
        node.addEventListener('error', () => giveUpToStill('加载失败'))

        // 有些文件元数据能读到、但解码出不了帧：给 8 秒，还看不到画面就认。
        // 8 秒比首帧正常的加载时间宽很多，不会误伤慢盘上的大文件。
        const firstFrameTimer = setTimeout(() => {
          if (!revealed) giveUpToStill('8 秒内没有解出画面')
        }, 8000)

        // 幂等：三条「有帧了」的信号和定时检查可能同时到；重复撤背景图没事，
        // 但重复触发淡入会闪一下。（revealed 已在上面声明，这里只做说明。）

        const reveal = () => {

          // 只认「这个节点还在页面上」。
          //
          // 原来这里比的是 epoch !== wallEpoch，那是错的：applyWallpaper 会被
          // 外观改动、尺寸变化反复调用，每调一次 wallEpoch 就 +1；视频加载要
          // 几秒，这期间只要又跑过一次 applyWallpaper，这个 reveal 就被判成
          // 「过期」直接返回 —— 视频永远停在 opacity:0，看着就是「动态壁纸
          // 不加载」，底下只剩那张低分辨率预览图，也就是「糊」。
          //
          // isConnected 问的是 DOM 本身：这个视频还在吗？新的 apply 会先把旧
          // 节点摘掉，摘掉了才该作废；还在就说明还是当前这一张。
          if (!node.isConnected) return

          if (revealed) return

          revealed = true

          // 已经出画面了，失败计时器没用了，撤掉。
          clearTimeout(firstFrameTimer)

          node.style.opacity = '1'

          // 视频接管画面之后再把旧壁纸撤掉，避免两层同时画

          media.style.removeProperty('background-image')

          media.style.removeProperty('background-size')

          media.style.removeProperty('background-position')

          // 出画之后验一次「值不值」：和场景壁纸同一套判据。
          // 视频没有分辨率可降（那是文件本身），所以慢了只能退回静态图。
          if (!dynamicFpsGateDisabled() && fpsGateWorthMeasuring()) {

            setTimeout(() => {

              if (!node.isConnected) return

              measurePageFps(SCENE_FPS_SAMPLE_MS, (fps) => {

                if (!node.isConnected) return

                if (fps >= SCENE_MIN_PAGE_FPS) {

                  if (typeof console !== 'undefined' && console.log) {

                    console.log('[dsh-concierge] 视频壁纸准入：整页 ' + fps + ' 帧，保留')

                  }

                  return

                }

                rememberSlowWall('video', videoSrc)

                // 三件套释放解码器，再摘元素 —— 只 remove 会让解码器挂一阵子
                try {

                  node.pause()

                  node.removeAttribute('src')

                  node.load()

                } catch { /* 已经断了 */ }

                node.remove()

                stopFpsProbe()

                const fallbackPoster = look.wall && look.wall.poster ? wallpaperUrl(look.wall.poster) : ''

                if (fallbackPoster) {

                  media.style.backgroundImage = `url("${fallbackPoster.replace(/"/g, '%22')}")`

                  media.style.backgroundSize = 'cover'

                  media.style.backgroundPosition = 'center'

                  markCustom(true)

                } else if (previousBg && previousBg !== 'none') {

                  // 没有 poster 时不能只摘掉视频：那会把底下的渐变/光斑一起留空。
                  media.style.backgroundImage = previousBg

                  media.style.backgroundSize = previousSize || 'cover'

                  media.style.backgroundPosition = previousPos || 'center'

                  markCustom(true)

                } else {

                  markCustom(false)

                }

                if (typeof document !== 'undefined') delete document.documentElement.dataset.dshWallVideo

                if (typeof console !== 'undefined' && console.warn) {

                  console.warn('[dsh-concierge] 视频壁纸整页只有 ' + fps + ' 帧（门槛 ' + SCENE_MIN_PAGE_FPS + '），已退回静态图')

                }

              })

            }, SCENE_FPS_SETTLE_MS)

          }

        }

        // canplay 不一定会触发（大文件、或浏览器挂起解码），所以多留几条路：
        // loadeddata（有第一帧了）、playing、以及定时检查兜底。
        // 之前只挂 canplay，一旦它不触发，视频就永远停在 opacity 0，
        // 表现就是「一直加载」。
        node.addEventListener('loadeddata', reveal, { once: true })

        node.addEventListener('canplay', reveal, { once: true })

        node.addEventListener('playing', reveal, { once: true })

        // 不能 3 秒无条件 reveal：preload=metadata 时 3 秒内很可能还没解出第一帧，
        // 这时把预览图撤掉就是露出底下一块黑。每秒看一次 readyState
        // （≥2 = HAVE_CURRENT_DATA，手上确实有帧了），15 秒还没有就按解码失败
        // 退回预览图 —— 和上面 error 分支同一个收尾。
        const firstFrameDeadline = Date.now() + 15000

        const checkFirstFrame = () => {

          // 同上：按节点是否还在判断，不比 epoch —— 理由见 reveal 那一段。
          if (!node.isConnected) return

          if (revealed) return

          if (node.readyState >= 2) { reveal(); return }

          if (Date.now() > firstFrameDeadline) {

            console.warn('[dsh-concierge] 视频壁纸 15 秒内没解出首帧，已退回预览图。')

            node.remove()

            if (previousBg && previousBg !== 'none') media.style.backgroundImage = previousBg

            return

          }

          setTimeout(checkFirstFrame, 1000)

        }

        setTimeout(checkFirstFrame, 3000)

        // 加载失败就保持原样，别留一块黑的

        node.addEventListener('error', () => {

          // 同上：按节点是否还在判断。比 epoch 会让「加载期间又跑过一次
          // applyWallpaper」的错误处理整个失效，连失败原因都不会说。
          if (!node.isConnected) return

          // 解不了时把原因说出来，别只留一块预览图让人猜。
          // WE 里 HEVC(H.265) 的视频壁纸不少：Chrome 带解码器能播，Edge 不带就黑屏。
          // canPlayType 返回空串 = 这个浏览器没有对应解码器。
          try {

            const mime = node.currentSrc || node.src || ''

            const hevc = /\.(hevc|h265)/i.test(mime) || (!node.canPlayType('video/mp4; codecs="hvc1"') && !node.canPlayType('video/mp4; codecs="hev1"'))

            if (hevc && /\.(mp4|mov)/i.test(mime)) {

              console.warn('[dsh-concierge] 视频壁纸解码失败：这张可能是 HEVC/H.265，当前浏览器不带该解码器。已退回预览图。')

            } else {

              const detail = node.error && node.error.message ? node.error.message : (node.error && node.error.code) || '未知错误'

              console.warn('[dsh-concierge] 视频壁纸解码失败：' + detail + '。已退回预览图。')

            }

          } catch { /* 诊断本身不能影响退回 */ }

          node.remove()

          if (previousBg && previousBg !== 'none') media.style.backgroundImage = previousBg

        }, { once: true })

        media.appendChild(node)
        startFpsProbe()

        bindWallVideo(node)

        // 视频在动，叠在它上面的半透明面板每帧都要重新混合。

        // 打个标记让顶栏和侧栏变实底，合成器就能把它们当静态层缓存。

        document.documentElement.dataset.dshWallVideo = '1'

        markCustom(true)

      }

    }

    // 壁纸用真元素，不用 body::before：有的容器会建层叠上下文，把 -1 的伪元素

    // 压到看不见的地方。

    function ensureGlassNodes() {

      if (typeof document === 'undefined' || !document.body) return

      let root = document.getElementById('dsh-concierge-glass')

      if (!root) {

        root = document.createElement('div')

        root.id = 'dsh-concierge-glass'

        const media = document.createElement('div')

        root.appendChild(media)

        document.body.appendChild(root)

      } else if (!root.isConnected) {

        // 之前被「外观关闭」摘掉过：节点还在内存里但已经不在文档上，重新挂回去。

        document.body.appendChild(root)

      }

      // 颗粒已经并进壁纸层自己的背景里（见 --dsh-grain），不再单独建元素：

      // 少一个全屏合成层。

      // 顶部标题栏那条磨砂：盖在壁纸和颗粒之上，仍在页面内容之下。

      if (!root.querySelector('#dsh-concierge-top')) {

        const top = document.createElement('div')

        top.id = 'dsh-concierge-top'

        root.appendChild(top)

      }

      // 会话区那层预模糊要跟着窗口尺寸和布局走（侧栏折叠、窗口缩放都会变 rect）。

      if (!frostWired && typeof window !== 'undefined') {

        frostWired = true

        // 拖窗口时 resize 是连续触发的，applyFrostLayer 每次都要 getBoundingClientRect

// （强制布局）+ 写样式。加防抖，只在停手后算一次。

let frostResizeTimer = 0

window.addEventListener('resize', () => {

  if (frostResizeTimer) clearTimeout(frostResizeTimer)

  frostResizeTimer = setTimeout(() => {

    frostResizeTimer = 0

    applyFrostLayer()

  }, 200)

}, { passive: true })

      }

    }

    function applyNoAnim() {

      if (typeof document === 'undefined') return

      // 总开关关着时，小开关一律不生效（属性也不挂）。
      if (featureOn('perf') && perf.noAnim) document.documentElement.dataset.dshNoanim = '1'

      else delete document.documentElement.dataset.dshNoanim

    }













    function installPerfCss() {

      if (typeof document === 'undefined') return

      if (document.getElementById('dsh-concierge-perf-css')) return

      const style = document.createElement('style')

      style.id = 'dsh-concierge-perf-css'

      style.textContent = PERF_CSS

      document.head.appendChild(style)

    }

    function removePerfCss() {

      if (typeof document === 'undefined') return

      const style = document.getElementById('dsh-concierge-perf-css')

      if (style) style.remove()

    }

    /* 输入区补丁（composer patch）。

       1) 停止按钮被顶掉。输入框底部那行是 .row{padding:2px 8px 6px} 加 34px 的
          圆形主按钮，两个叠加，圆按钮的圆心比行框中心高 3px，于是按钮本身
          translateY(-2px) 之后有 5px 挂在行框外面 —— 行框结束的地方正好是卡片
          的下边缘，再被背景圆角一裁，蓝色圆下面就被切掉一块，看起来像没对齐。
          这里给行框补一段底部内边距把这 5px 收进来，再用同等的下边距把卡片
          高度还回去，卡片总高度不变；按钮自身的 transform 照旧生效，停止和
          发送两个状态一起对齐。

       2) 排队提示的占位文字太长。用「Cmd/Ctrl+Enter 插话发送全部排队消息」
          当 placeholder 时，官方给的是 nowrap + 省略号，输入框窄一点就只剩
          「Cmd/Ctrl+Enter 插话发送全部排…」，后半句没了。这里让它换行，并
          用 max-height 钉住两行的高度：占位层是绝对定位，钉住之后编辑器本身
          的高度完全由正文决定，底部那行不会因为提示折行而跳。

       两条都只碰自己的东西，不写死官方的哈希类名：第一条用官方的稳定钩子
       data-composer-card，第二条用 data-composer-placeholder，官方改类名也
       不会误伤别的元素；认不出来时最多退化成「不生效」。 */

    const COMPOSER_CSS = `

/* 底部那行：把主按钮挂出去的 5px 收进行框，再用负边距把卡片高度还回去。 */

[data-composer-card] [class*="_row"] {

  padding-bottom: 11px;

  margin-bottom: -5px;

}

/* 排队提示的占位文字允许换行，最多两行（见上面第 2 条）。

   官方占位层是 div[data-composer-placeholder]，样式是 nowrap + 省略号；
   只在「排队提示」这一句上放开：中英文两版都认（两句都以 Cmd 开头）。
   普通占位（发消息或创建任务…）保持原样，不会因为这条规则突然折成两行。 */

[data-composer-card] [data-composer-placeholder^="Cmd"] {

  white-space: normal;

  max-height: calc(40px + var(--dsh-content-font-delta-secondary, 0px) * 2);

}

`

    function installComposerCss() {

      if (typeof document === 'undefined') return

      if (document.getElementById('dsh-concierge-composer-css')) return

      const style = document.createElement('style')

      style.id = 'dsh-concierge-composer-css'

      style.textContent = COMPOSER_CSS

      document.head.appendChild(style)

    }

    // DSH 的 shell.overlay 层是弹窗的顶层，但布局只给了 z-index: 20；dshmarket 主页
    // 标题栏在自己的容器里用 z-index: 30，会把市场标题/链接画到「DSH控制台」等
    // shell 弹窗之上，正好压住弹窗的关闭键并抢走点击。把 shell.overlay 抬到 1320
    // （低于维护中心自己的 2000 弹窗），让 shell 弹窗始终盖住主内容，且不依赖
    // 外观开关是否打开。
    function installOverlayRaiseCss() {

      if (typeof document === 'undefined' || !document.head) return

      if (document.getElementById('dsh-concierge-overlay-css')) return

      const style = document.createElement('style')

      style.id = 'dsh-concierge-overlay-css'

      style.textContent = '[data-shell-overlay]{z-index:1320 !important;}'

      document.head.appendChild(style)

    }

    /* 功能总开关的唯一出口。
     *
     * 三个功能各自的「挂上去」和「撤下来」都在这里配对写好，别处不要再零散地
     * 判断开关 —— 零散的判断正是以前「关了还在跑」的来源。
     *
     * 每条规则都是幂等的：开着就装（已装则不动），关着就拆（没装则无事）。 */
    /* 外观只有一份状态：宿主 features.json 里的 look。
     *
     * 以前 look.enabled 单独存在 localStorage 里，跟功能总开关是两套 —— 于是
     * 界面上出现了两个都叫「外观」的开关，一个开一个关，用户分不清。
     *
     * 现在 look.enabled 只是 featureOn('look') 的影子：每次开关变化都同步一次，
     * 所有老代码里的 look.enabled 判断照常工作，但只有一个真值。 */
    function syncLookEnabled() {
      look.enabled = featureOn('look')
    }
    function applyFeatureState() {
      // 先把 look.enabled 对齐到唯一真值再装 / 拆：下面 applyLook、applyWallpaper
      // 读的都是 look.enabled，不对齐就会出现「总开关开着、外观却没生效」。
      syncLookEnabled()

      if (typeof document === 'undefined') return

      /* ---- 外观 ---- */
      if (featureOn('look')) {
        installLookCss()
        ensureGlassNodes()
        if (lookCtx) applyLook()
        applyWallpaper()
      } else {
        removeLookCss()
        if (lookCtx) applyLook()
        // 先让壁纸层自己拆（场景心跳/看门狗、视频解码器释放），再把容器摘掉。
        // applyWallpaper 在 look.enabled=false 时会走拆除分支后提前返回。
        applyWallpaper()
        stopFpsProbe()
        // 全屏壁纸层和磨砂条直接摘出文档，而不是留着用 display:none 藏着。
        const glass = document.getElementById('dsh-concierge-glass')
        if (glass && glass.parentNode) glass.parentNode.removeChild(glass)
        reportWallThrottle(false)
      }

      /* ---- 性能 ---- */
      if (featureOn('perf')) {
        installPerfCss()
        startLongTasks()
        startPerfMonitor()

      } else {
        removePerfCss()
        stopLongTasks()
        stopPerfMonitor()
      }
      applyNoAnim()

      applyPerfMode()

      // 开关变了之后要让页面重渲染：外观页的 disabled 条件读 lookSnapshot.enabled，
      // 性能页读的是 perfSnapshot，两边的快照都靠这两个通知刷新。不通知的话页面
      // 会停在上一次渲染 —— 总开关关了，下面那些控件还是亮的。
      lookUpdate()
      perfUpdate({})

      /* ---- 提示词 / 知识库 / 自动记忆 ----
         宿主那边已经按同一个开关门控了；客户端这边只需要把界面上的相关面板
         重新渲染一遍，让用户看到「总开关关着，下面这些都不生效」。 */
      promptsFeatureUpdate()
    }

    const promptsFeatureListeners = new Set()

    function promptsFeatureUpdate() {
      for (const listener of [...promptsFeatureListeners]) {
        try {
          listener()
        } catch {
          /* 一个监听出错不影响别的 */
        }
      }
    }

    function readPerfPrefs() {

      try {

        const raw = localStorage.getItem(PERF_STORAGE_KEY)

        if (!raw) return

        const parsed = JSON.parse(raw)

        // `auto` / `long` 两项改成了「默认关闭」，为的是修滚动

        // 抽搐。旧版本会把它们写进 dsh-concierge:perf:v2，而这份存档只要用户

        // 动过任何一个性能设置就会整个保存一次，于是旧存档里的 true 会在每次

        // 启动时把默认值覆盖回去——表现就是「改了默认也没用」。

        //

        // 所以这两项不再从这个总存档里恢复，改为只认用户**手动打开**时单独

        // 记下的那份（PERF_TOGGLES_KEY）。这样默认值不会被历史存档劫持，

        // 用户主动打开的选择又能跨启动保留。


        if (typeof parsed.forced === 'boolean') perf.forced = parsed.forced



        if (typeof parsed.noAnim === 'boolean') perf.noAnim = parsed.noAnim

        if (typeof parsed.refresh === 'number' && Number.isFinite(parsed.refresh)) perf.refreshOverride = parsed.refresh

        readPerfToggles()

      } catch {

        /* keep defaults */

      }

    }

    function savePerfPrefs() {

      try {

        localStorage.setItem(PERF_STORAGE_KEY, JSON.stringify({

          auto: perf.auto,

          long: perf.longPref,

          forced: perf.forced,





          noAnim: perf.noAnim,

          refresh: perf.refreshOverride,

        }))

        // 顺手把两个降档开关写进它们自己的存档。放在这里而不是各个开关的
        // 回调里，是因为回调漏掉一处就等于那个开关永远记不住；保存函数是所有
        // 性能设置共同的出口，接在这里不会漏。
        writePerfToggles()

      } catch {

        /* storage unavailable */

      }

    }

    // 三个属性每秒都会被重算一次。赋值同一个字符串在 Chromium 里仍算一次属性变更，

    // 而我们的 CSS 到处是 `html[data-dsh-*]` 前缀选择器，等于每秒让整页样式失效一次

    // —— 滚动/流式正好撞上 React 在渲染的时候，就是那几帧 100ms 的来源。所以记下

    // 上次写进去的值，没变就一个字都不写。

    let writtenPerfAttr = null

    // 诊断：把长帧记下来发给宿主落盘。除了流式开始/结束，只要出现 ≥40ms 的

    // 长帧，每 10 秒也补发一次——不然平时卡一下根本留不下证据。

    const probeLongFrames = []

    const probeEvents = []

    let probeReportTimer = 0

    let probeSentAt = 0

    let probeBlurList = null

    let probeComposerTree = null

    let probeDockChain = null

    let probeShell = null

    let probeColumns = null

    let probeWhiteBoxes = null

    let probeBand = null

    function collectBlurringElements() {

      if (typeof document === 'undefined') return []

      const found = []

      for (const el of document.querySelectorAll('body *')) {

        if (found.length >= 24) break

        const style = getComputedStyle(el)

        const blur = style.backdropFilter || style.webkitBackdropFilter

        if (blur && blur !== 'none') {

          found.push({

            tag: el.tagName.toLowerCase(),

            cls: String(el.className || '').slice(0, 90),

            blur,

          })

        }

      }

      return found

    }

    // 输入区那棵子树的结构：标签、类名、计算出来的底色、定位。用来确认「实底到底

    // 挂在哪一层」，不用再靠猜类名。

    function collectComposerTree() {

      if (typeof document === 'undefined') return []

      const dock = document.querySelector('[data-composer-dock]')

      if (!dock) return []

      const rows = []

      const pseudoInfo = (el, name) => {

        const ps = getComputedStyle(el, name)

        const bg = ps.backgroundColor

        const img = ps.backgroundImage && ps.backgroundImage !== 'none' ? ps.backgroundImage : ''

        const shadow = ps.boxShadow && ps.boxShadow !== 'none' ? ps.boxShadow : ''

        const opaque = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent'

        if (!opaque && !img && !shadow) return ''

        return `${name} bg=${bg}${img ? ` img=${img.slice(0, 40)}` : ''}${shadow ? ' shadow' : ''}`

      }

      const walk = (el, depth) => {

        if (rows.length >= 30 || depth > 5) return

        const style = getComputedStyle(el)

        const rect = el.getBoundingClientRect()

        rows.push({

          d: depth,

          tag: el.tagName.toLowerCase(),

          cls: String(el.className || '').slice(0, 60),

          bg: style.backgroundColor,

          img: style.backgroundImage && style.backgroundImage !== 'none' ? style.backgroundImage.slice(0, 50) : '',

          shadow: style.boxShadow && style.boxShadow !== 'none' ? style.boxShadow.slice(0, 50) : '',

          w: Math.round(rect.width),

          h: Math.round(rect.height),

          before: pseudoInfo(el, '::before'),

          after: pseudoInfo(el, '::after'),

        })

        for (const child of el.children) walk(child, depth + 1)

      }

      walk(dock, 0)

      return rows

    }

    // dock 的父级链 + 每层的布局属性。dock 塌掉时只有往上看才知道是谁把它压扁的

    // （display/grid-template/height/min-height/flex 都可能）。

    function collectDockChain() {

      if (typeof document === 'undefined') return []

      const dock = document.querySelector('[data-composer-dock]')

      if (!dock) return []

      const rows = []

      let el = dock

      for (let depth = 0; el && depth < 8; depth++) {

        const style = getComputedStyle(el)

        const rect = el.getBoundingClientRect()

        rows.push({

          d: depth,

          tag: el.tagName.toLowerCase(),

          cls: String(el.className || '').slice(0, 70),

          attr: el.hasAttribute('data-composer-dock') ? 'data-composer-dock' : '',

          display: style.display,

          position: style.position,

          height: style.height,

          minHeight: style.minHeight,

          maxHeight: style.maxHeight,

          flex: style.flex,

          gridTemplate: style.gridTemplateRows ? style.gridTemplateRows.slice(0, 60) : '',

          alignSelf: style.alignSelf,

          overflow: style.overflow,

          w: Math.round(rect.width),

          h: Math.round(rect.height),

        })

        el = el.parentElement

      }

      return rows

    }

    // 页面上「纯白实底」的元素：这类方块压在玻璃上最扎眼（右下角那个百分比徽标就是

    // 一例），列出来才能定位到具体是哪个 token / 类名没跟着色温走。

    // 「亮底」元素：不要求恰好纯白，alpha > 0.5 且 RGB 都 > 245 就算；顺便带上

    // background-image 和屏幕坐标——渐变、半透明白、以及能按位置对号入座的方块

    // 都能被抓到。

    function collectWhiteBoxes() {

      if (typeof document === 'undefined') return []

      const found = []

      for (const el of document.querySelectorAll('body *')) {

        if (found.length >= 24) break

        const style = getComputedStyle(el)

        const bg = style.backgroundColor

        const m = /^rgba?\(([^)]+)\)$/.exec(bg)

        let nearWhite = false

        if (m) {

          const parts = m[1].split(',').map((v) => Number(v.trim()))

          const alpha = parts.length > 3 ? parts[3] : 1

          const [r, g, b] = parts

          nearWhite = alpha > 0.5 && r > 240 && g > 240 && b > 240

        }

        const img = style.backgroundImage && style.backgroundImage !== 'none' ? style.backgroundImage : ''

        if (!nearWhite && !img) continue

        const rect = el.getBoundingClientRect()

        if (rect.width < 8 || rect.height < 8) continue

        // 伪元素也会画底色（应用里就有把底和模糊写在 ::before 上的写法）

        let pseudo = ''

        for (const name of ['::before', '::after']) {

          const ps = getComputedStyle(el, name)

          const pb = ps.backgroundColor

          const pm = /^rgba?\(([^)]+)\)$/.exec(pb)

          if (!pm) continue

          const pp = pm[1].split(',').map((v) => Number(v.trim()))

          const pa = pp.length > 3 ? pp[3] : 1

          if (pa > 0.5 && pp[0] > 240 && pp[1] > 240 && pp[2] > 240) {

            pseudo = `${name} ${pb}`

            break

          }

        }

        found.push({

          tag: el.tagName.toLowerCase(),

          cls: String(el.className || '').slice(0, 70),

          bg,

          img: img.slice(0, 70),

          pseudo,

          x: Math.round(rect.left),

          y: Math.round(rect.top),

          w: Math.round(rect.width),

          h: Math.round(rect.height),

        })

      }

      return found

    }

    // 按「输入卡下方那一条」的屏幕区间扫一遍：不管元素是谁、挂在哪，只要矩形和

    // 这条带子相交就 dump 出来，带三级父链。用来抓那种「外层已经透了、里面还有一块

    // 白底」的情况。

    function collectBand() {

      if (typeof document === 'undefined') return []

      const dock = document.querySelector('[data-composer-dock]')

      if (!dock) return []

      const box = dock.getBoundingClientRect()

      const top = box.top - 14

      const bottom = box.bottom + 14

      const rows = []

      const pseudo = (el, name) => {

        const ps = getComputedStyle(el, name)

        const bg = ps.backgroundColor

        const img = ps.backgroundImage && ps.backgroundImage !== 'none' ? ps.backgroundImage : ''

        const opaque = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent'

        if (!opaque && !img) return ''

        return `${name} bg=${bg}${img ? ` img=${img.slice(0, 36)}` : ''}`

      }

      for (const el of document.querySelectorAll('body *')) {

        if (rows.length >= 30) break

        const rect = el.getBoundingClientRect()

        if (rect.width < 4 || rect.height < 4) continue

        if (rect.bottom < top || rect.top > bottom) continue

        const style = getComputedStyle(el)

        const chain = []

        let parent = el.parentElement

        for (let i = 0; i < 3 && parent; i++) {

          chain.push(String(parent.className || parent.tagName || '').slice(0, 36))

          parent = parent.parentElement

        }

        rows.push({

          tag: el.tagName.toLowerCase(),

          cls: String(el.className || '').slice(0, 60),

          bg: style.backgroundColor,

          img: style.backgroundImage && style.backgroundImage !== 'none' ? style.backgroundImage.slice(0, 44) : '',

          shadow: style.boxShadow && style.boxShadow !== 'none' ? style.boxShadow.slice(0, 44) : '',

          x: Math.round(rect.left),

          y: Math.round(rect.top),

          w: Math.round(rect.width),

          h: Math.round(rect.height),

          before: pseudo(el, '::before'),

          after: pseudo(el, '::after'),

          chain,

        })

      }

      return rows

    }

    // 浮层是「按需插入 DOM」的，4 秒那一刻探针跑的时候它还不存在。所以挂一个

    // MutationObserver：新节点里凡是定位为 fixed/absolute、尺寸像浮层的，就把它的

    // 样式记下来（去重、最多 20 条），然后补发一次报告。

    const floatingLog = []

    let floatingTimer = 0

    let pendingFloating = new Set()

    function noteFloating(el) {

      if (floatingLog.length >= 20) return

      if (!el || el.nodeType !== 1) return

      if (el.closest && el.closest('#dsh-concierge-glass')) return

      const style = getComputedStyle(el)

      if (style.position !== 'fixed' && style.position !== 'absolute') return

      const rect = el.getBoundingClientRect()

      if (rect.width < 40 || rect.height < 14) return

      if (rect.width > 900 || rect.height > 600) return

      const key = `${el.tagName}.${String(el.className || '')}`

      if (floatingLog.some((item) => item.key === key)) return

      floatingLog.push({

        key: key.slice(0, 90),

        cls: String(el.className || '').slice(0, 70),

        bg: style.backgroundColor,

        img: style.backgroundImage && style.backgroundImage !== 'none' ? style.backgroundImage.slice(0, 44) : '',

        shadow: style.boxShadow && style.boxShadow !== 'none' ? style.boxShadow.slice(0, 44) : '',

        z: style.zIndex,

        w: Math.round(rect.width),

        h: Math.round(rect.height),

      })

      scheduleProbeSend(1500)

    }

    let floatingObserver = null
    let floatingWatchTimer = 0

    function stopFloatingWatch() {
      if (floatingWatchTimer) { clearTimeout(floatingWatchTimer); floatingWatchTimer = 0 }
      if (floatingTimer) { clearTimeout(floatingTimer); floatingTimer = 0 }
      pendingFloating = new Set()
      if (floatingObserver && typeof floatingObserver.disconnect === 'function') floatingObserver.disconnect()
      floatingObserver = null
    }

    function startFloatingWatch() {
      if (floatingObserver) return floatingObserver
      if (!featureOn('perf')) return null
      if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return null
      const observer = new MutationObserver((records) => {
        if (!featureOn('perf')) { stopFloatingWatch(); return }
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType === 1) pendingFloating.add(node)
          }
        }
        if (!pendingFloating.size || floatingTimer) return
        floatingTimer = setTimeout(() => {
          floatingTimer = 0
          if (!featureOn('perf')) return
          if (floatingLog.length >= 20) { stopFloatingWatch(); return }
          const nodes = [...pendingFloating].slice(0, 6)
          pendingFloating = new Set()
          for (const node of nodes) {
            noteFloating(node)
            const kids = node.querySelectorAll ? node.querySelectorAll('*') : []
            for (let i = 0; i < kids.length && i < 8; i++) noteFloating(kids[i])
          }
          if (floatingLog.length >= 20) stopFloatingWatch()
        }, 500)
      })
      observer.observe(document.body, { childList: true, subtree: true })
      floatingObserver = observer
      // 诊断只需要启动后的一小段窗口；到点主动断开，避免长期观察整页 DOM。
      floatingWatchTimer = setTimeout(stopFloatingWatch, 15000)
      return observer
    }

    // 主窗口布局树：#root 往下两层，用来确认「外壳 + 内窗口」该挂在哪一层。

    function collectShell() {

      if (typeof document === 'undefined') return []

      const root = document.getElementById('root')

      if (!root) return []

      const rows = []

      const walk = (el, depth) => {

        if (rows.length >= 24 || depth > 2) return

        const rect = el.getBoundingClientRect()

        const style = getComputedStyle(el)

        rows.push({

          d: depth,

          tag: el.tagName.toLowerCase(),

          cls: String(el.className || '').slice(0, 70),

          w: Math.round(rect.width),

          h: Math.round(rect.height),

          pos: style.position,

          bg: style.backgroundColor,

        })

        for (const child of el.children) walk(child, depth + 1)

      }

      walk(root, 0)

      return rows

    }

    // 侧边栏 vs 内容列：各自的计算底色 + 往上五层祖先，用来定位「哪一层不一样」。

    function collectColumns() {

      if (typeof document === 'undefined') return []

      const out = []

      const targets = [

        ['sidebar', '[class*="_sidebarCol"]'],

        ['center', '[class*="_centerCol"]'],

      ]

      for (const [name, selector] of targets) {

        let el = document.querySelector(selector)

        if (name === 'center' && el) {

          for (const child of el.children) {

            const cs = getComputedStyle(child)

            const cr = child.getBoundingClientRect()

            out.push({

              name: 'child',

              d: 0,

              tag: child.tagName.toLowerCase(),

              cls: String(child.className || '').slice(0, 60),

              bg: cs.backgroundColor,

              opacity: cs.opacity,

              filter: cs.filter === 'none' ? '' : cs.filter.slice(0, 30),

              blend: '',

              x: Math.round(cr.left),

              w: Math.round(cr.width),

              h: Math.round(cr.height),

              region: child.getAttribute('data-conversation-region') || '',

            })

          }

        }

        if (name === 'center' && el && el.parentElement) {

          for (const sibling of el.parentElement.children) {

            if (sibling === el) continue

            const sibStyle = getComputedStyle(sibling)

            const sibRect = sibling.getBoundingClientRect()

            out.push({

              name: 'sibling',

              d: 0,

              tag: sibling.tagName.toLowerCase(),

              cls: String(sibling.className || '').slice(0, 60),

              bg: sibStyle.backgroundColor,

              opacity: sibStyle.opacity,

              filter: '',

              blend: sibStyle.mixBlendMode === 'normal' ? '' : sibStyle.mixBlendMode,

              x: Math.round(sibRect.left),

              w: Math.round(sibRect.width),

            })

          }

        }

        let depth = 0

        while (el && depth < 5) {

          const style = getComputedStyle(el)

          out.push({

            name,

            d: depth,

            tag: el.tagName.toLowerCase(),

            cls: String(el.className || '').slice(0, 60),

            bg: style.backgroundColor,

            opacity: style.opacity,

            filter: style.filter === 'none' ? '' : style.filter.slice(0, 40),

            blend: style.mixBlendMode === 'normal' ? '' : style.mixBlendMode,

          })

          el = el.parentElement

          depth += 1

        }

      }

      return out

    }

    // 窗口缩放时按帧采样：底部那块位置上是哪个元素、祖先链底色、视口高度。

    // 静态探针抓不到「正在缩放」那一瞬，所以这里挂在 resize 上连拍 900ms。

    let resizeSamples = []

    let resizeProbeOn = false

    function sampleResizeFrame(tag) {

      if (typeof document === 'undefined' || typeof window === 'undefined') return

      const vw = window.innerWidth

      const vh = window.innerHeight

      const docH = document.documentElement.clientHeight

      // outer* 是操作系统窗口尺寸，inner* 是渲染视口。两者差得比标题栏还多，

      // 就说明「窗口已经变大、渲染进程还没跟上」——那种情况下露出来的区域

      // 在 DOM 里根本不存在，elementFromPoint 也点不到它。

      const ow = window.outerWidth

      const oh = window.outerHeight

      const points = [

        [Math.round(vw / 2), Math.max(0, vh - 12)],

        [Math.round(vw / 2), Math.max(0, vh - 60)],

        [Math.round(vw / 2), Math.max(0, vh - 140)],

        [Math.max(0, vw - 40), Math.max(0, vh - 12)],

      ]

      const hits = points.map(([x, y]) => {

        const el = document.elementFromPoint(x, y)

        if (!el) return { x, y, hit: null, chain: [] }

        const chain = []

        let node = el

        let depth = 0

        while (node && depth < 4) {

          const style = getComputedStyle(node)

          chain.push({

            tag: node.tagName.toLowerCase(),

            cls: String(node.className || '').slice(0, 46),

            bg: style.backgroundColor,

          })

          node = node.parentElement

          depth += 1

        }

        return { x, y, hit: chain[0], chain }

      })

      // 只在尺寸真的变了的时候记：数组只留 40 条，拖完之后那一段会把它冲掉，

      // 所以必须留下「中途」的帧。

      const key = `${vw}x${vh}/${docH}`

      if (resizeSamples.length && resizeSamples[resizeSamples.length - 1].key === key) return

      const frame = document.querySelector('#root > div > [class*="_frame"]')

      const frameRect = frame ? frame.getBoundingClientRect() : null

      resizeSamples.push({

        at: Date.now(),

        tag,

        key,

        vw,

        vh,

        docH,

        ow,

        oh,

        frameH: frameRect ? Math.round(frameRect.height) : null,

        frameBottom: frameRect ? Math.round(frameRect.bottom) : null,

        hits,

      })

      if (resizeSamples.length > 40) resizeSamples.shift()

    }

    let resizeProbeTimer = 0

    function installResizeProbe() {

      if (resizeProbeOn || typeof window === 'undefined') return

      resizeProbeOn = true

      window.addEventListener(

        'resize',

        () => {

          if (!featureOn('perf')) return

          // 原来每来一个 resize 事件就起一段 900ms 的 rAF 爆发。拖窗口时

          // resize 连续触发，等于同时跑好几段爆发，自己把自己拖慢。

          // 改成停手 250ms 之后再采样一次，采到的仍是「拖动结束后」的真实帧。

          if (resizeProbeTimer) clearTimeout(resizeProbeTimer)

          resizeProbeTimer = setTimeout(() => {

            resizeProbeTimer = 0

            if (!featureOn('perf')) return

            const started = Date.now()

            sampleResizeFrame('sync')

            const tick = () => {

              if (!featureOn('perf')) return

              sampleResizeFrame('raf')

              if (Date.now() - started < 900) requestAnimationFrame(tick)

              else scheduleProbeSend(1200)

            }

            requestAnimationFrame(tick)

          }, 250)

        },

        { passive: true },

      )

    }

    function probeLongFrame(elapsed) {

      if (!(elapsed >= 40)) return

      probeLongFrames.push({ at: Date.now(), ms: Math.round(elapsed) })

      if (probeLongFrames.length > 40) probeLongFrames.shift()

    }

    function probeSend() {

      if (typeof fetch !== 'function') return

      probeSentAt = Date.now()

      const payload = {

        at: new Date().toISOString(),

        events: probeEvents.slice(),

        longFrames: probeLongFrames.slice(),

        longTasks: typeof longTaskLog !== 'undefined' ? longTaskLog.slice(-20) : [],

        fps: perf.samples.slice(-8),

        streaming: perf.streaming,

        skin: look.skin,

        enabled: look.enabled,

      }

      // 「页面上还有哪些元素在模糊」只在第一次算，但**每次上报都带上**——报告文件

      // 是覆盖写的，只发一次等于被后面的报告冲掉，等于没发。

      if (probeBlurList === null) probeBlurList = collectBlurringElements()

      payload.blurs = probeBlurList

      if (probeComposerTree === null) probeComposerTree = collectComposerTree()

      payload.composer = probeComposerTree

      if (probeDockChain === null) probeDockChain = collectDockChain()

      payload.dockChain = probeDockChain

      if (probeShell === null) probeShell = collectShell()

      payload.shell = probeShell

      if (probeColumns === null) probeColumns = collectColumns()

      payload.columns = probeColumns

      if (probeWhiteBoxes === null) probeWhiteBoxes = collectWhiteBoxes()

      payload.whites = probeWhiteBoxes

      if (probeBand === null) probeBand = collectBand()

      payload.band = probeBand

      payload.resize = resizeSamples.slice()

      payload.floating = floatingLog.slice()

      fetch(`${API}/perf-report`, {

        method: 'POST',

        headers: { 'content-type': 'application/json' },

        body: JSON.stringify(payload),

      }).catch(() => {})

    }

    installResizeProbe()

    function scheduleProbeSend(delay) {

      if (probeReportTimer) clearTimeout(probeReportTimer)

      probeReportTimer = setTimeout(() => {

        probeReportTimer = 0

        probeSend()

      }, delay)

    }

    function probeEvent(kind) {

      probeEvents.push({ at: Date.now(), kind })

      if (probeEvents.length > 20) probeEvents.shift()

      // 2.5 秒后再发：这样事件之后那几帧也收进来了。

      scheduleProbeSend(2500)

    }

    // 每 10 秒最多补发一次：这十秒里出现过 ≥40ms 的长帧就发，平时不发。

    function probePeriodic() {

      if (probeReportTimer) return

      if (!probeLongFrames.length) return

      const now = Date.now()

      if (now - probeSentAt < 10000) return

      const fresh = probeLongFrames.some((frame) => frame.at > probeSentAt)

      if (!fresh) return

      scheduleProbeSend(1200)

    }

    function applyPerfMode() {

      if (typeof document === 'undefined') return

      const root = document.documentElement

      // 总开关关着：不进入任何降级模式，属性也摘掉。
      const mode = !featureOn('perf')
        ? ''
        : perf.forced || perf.low ? 'low' : perf.longActive ? 'long' : ''

      if (mode !== writtenPerfAttr) {

        writtenPerfAttr = mode

        if (mode) root.dataset.dshPerf = mode

        else delete root.dataset.dshPerf

      }

      const next = mode || 'normal'

      if (perf.mode !== next) perfUpdate({ mode: next })

    }

    let frostWired = false

    // 长任务观察器：可以启动也可以停。以前它无条件常驻，用户关掉性能页也还在观察。
    let longTaskObserver = null

    function startLongTasks() {

      if (typeof PerformanceObserver === 'undefined') return

      if (longTaskObserver) return

      try {

        longTaskObserver = new PerformanceObserver((list) => {

          for (const entry of list.getEntries()) longTaskLog.push({ at: Date.now(), d: entry.duration })

        })

        longTaskObserver.observe({ entryTypes: ['longtask'] })

      } catch {

        longTaskObserver = null

      }

    }

    function stopLongTasks() {

      if (!longTaskObserver) return

      try {

        longTaskObserver.disconnect()

      } catch {

        /* 已经断开 */

      }

      longTaskObserver = null

    }

    // rAF is vsync-locked, so the screen refresh rate is the hard ceiling; track

    // the highest observed second as that ceiling instead of assuming 60.

    const REFRESH_RATES = [60, 75, 90, 100, 120, 144, 165, 240]

    function snapRefresh(fps) {

      let best = 60

      let distance = Infinity

      for (const rate of REFRESH_RATES) {

        const delta = Math.abs(rate - fps)

        if (delta < distance) {

          distance = delta

          best = rate

        }

      }

      return distance <= 10 ? best : Math.max(60, Math.round(fps / 10) * 10)

    }

    let perfMonitorStop = null

    function stopPerfMonitor() {

      if (!perfMonitorStop) return

      const stop = perfMonitorStop

      perfMonitorStop = null

      try { stop() } catch { /* best effort */ }

    }

    function startPerfMonitor() {

      if (perfMonitorStop) return

      if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function') return

      let frames = 0

      let last = performance.now()

      let lowFor = 0

      let goodFor = 0

      // Flipping the lite mode rewrites animations, shadows and backdrop blur,

      // which reads as a blink: never change it more than once every 15 seconds.

      let lastModeAt = 0

      let streamingSince = 0

      let prevFrameAt = 0

      let sampling = false

      let rafId = 0

      const tick = (now) => {

        frames += 1

        if (prevFrameAt) probeLongFrame(now - prevFrameAt)

        prevFrameAt = now

        const elapsed = now - last

        if (elapsed >= 1000) {

          const fps = Math.round((frames * 1000) / elapsed)

          frames = 0

          last = now

          probePeriodic()

          if (perf.refreshOverride === 0 && fps > perf.refresh) {

            const next = snapRefresh(fps)

            if (next > perf.refresh) perfUpdate({ refresh: next })

          }

          const effectiveRefresh = perf.refreshOverride > 0 ? perf.refreshOverride : perf.refresh

          const samples = perf.samples.length >= 5 ? perf.samples.slice(-4) : perf.samples.slice()

          samples.push(fps)

          const average = Math.min(effectiveRefresh, Math.round(samples.reduce((sum, value) => sum + value, 0) / samples.length))

          // Only really bad frame rates should flip the mode; at 75% of a 120Hz

          // panel normal streaming kept crossing the line and the chat flashed.

          const lowThreshold = Math.max(30, Math.round(effectiveRefresh * 0.5))

          const goodThreshold = Math.max(lowThreshold + 5, Math.round(effectiveRefresh * 0.65))

          let low = perf.low

          if (perf.auto) {

            if (average < lowThreshold) {

              lowFor += 1

              goodFor = 0

            } else if (average > goodThreshold) {

              goodFor += 1

              lowFor = 0

            } else {

              lowFor = 0

              goodFor = 0

            }

            if (lowFor >= 3) low = true

            if (goodFor >= 5) low = false

          } else {

            low = false

          }

          if (low !== perf.low) {

            if (now - lastModeAt < 15000) low = perf.low

            else lastModeAt = now

          }

          perfUpdate({ fps: average, samples, low })

          applyPerfMode()

        }

        // 只有「真的需要帧率数字」时才继续申请下一帧。

        // 之前是无条件 requestAnimationFrame，等于 120Hz 常驻申请帧；

        // 而玻璃皮肤下每一帧都要重新合成十几层半透明面 —— 这就是空闲时

        // GPU 3D 还能占 60% 的来源。

        if (wantSampling()) rafId = requestAnimationFrame(tick)

        else stopSampling()

      }

      // 什么时候需要帧率：窗口可见，并且（性能面板开着 或 自动降档在流式时需要样本）。

      // 面板关着、自动降档也关着时，没人要帧率数字，采样纯属空转。

      const wantSampling = () => {

        // 总开关关着：一次都不采样（面板开着也不采）。
        if (!featureOn('perf')) return false

        if (typeof document === 'undefined') return true

        if (document.visibilityState === 'hidden') return false

        return perfListeners.size > 0 || (Boolean(perf.auto) && Boolean(perf.streaming))

      }

      const stopSampling = () => {

        sampling = false

        rafId = 0

        frames = 0

        last = 0

        prevFrameAt = 0

      }

      const ensureSampling = () => {

        if (sampling || !wantSampling()) return

        sampling = true

        frames = 0

        last = performance.now()

        prevFrameAt = 0

        rafId = requestAnimationFrame(tick)

      }

      // 一秒一次的门闩检查，成本可以忽略；它负责在「开始流式 / 面板打开 /

      // 窗口重新可见」时把采样重新拉起来。

      const samplingTimer = setInterval(ensureSampling, 1000)

      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {

        document.addEventListener('visibilitychange', ensureSampling)

      }

      ensureSampling()

      // 浮层是按需插入的，挂个观察者把它们记下来。

      // 加载 4 秒后补一份诊断：即使没有长帧、没有流式，也能拿到「谁还在模糊」的清单。

      const diagTimer = setTimeout(() => {

        if (featureOn('perf') && probeBlurList === null) probeSend()

      }, 4000)

      const statsTimer = setInterval(() => {

        if (!featureOn('perf')) return

        let rows = 0

        let streaming = false

        try {

          rows = document.querySelectorAll('[data-slot="conversation.chat.flow"] > *').length

          streaming = document.querySelector('[data-conversation-region] [data-phase="active"]') !== null

        } catch {

          rows = 0

          streaming = false

        }

        const nowMs = Date.now()

        // Keep the streaming flag for a few seconds after the last detection so

        // a pause between tokens does not toggle the chat backdrop on and off.

        if (streaming) streamingSince = nowMs

        const stickyStreaming = streaming || (streamingSince > 0 && nowMs - streamingSince <= 5000)

        if (stickyStreaming !== perf.streaming) probeEvent(stickyStreaming ? 'stream-start' : 'stream-end')

        const cutoff = nowMs - 10000

        while (longTaskLog.length > 0 && longTaskLog[0].at < cutoff) longTaskLog.shift()

        const blocking = Math.round(longTaskLog.reduce((sum, entry) => sum + entry.d, 0))

        const history = perf.history.length >= 40 ? perf.history.slice(-39) : perf.history.slice()

        history.push({ count: longTaskLog.length, ms: blocking })

        // Peak over the visible window only: a sticky maximum kept showing the

        // startup spike forever, which read as "the peak is always huge".

        const peak = history.reduce((max, item) => Math.max(max, item.ms), 0)

        // Hysteresis on the long-chat mode too: enter above 60 rows, leave below

        // 50, so a conversation hovering at the threshold does not flicker.

        const nextLong = perf.longPref ? (perf.longActive ? rows > 50 : rows > 60) : false

        perfUpdate({

          rows,

          streaming: stickyStreaming,

          longActive: nextLong,

          longTasks: longTaskLog.length,

          blocking,

          history,

          peak,

        })

        applyPerfMode()

      }, 2000)

      perfMonitorStop = () => {

        clearInterval(samplingTimer)

        clearInterval(statsTimer)

        clearTimeout(diagTimer)

        stopFloatingWatch()

        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {

          document.removeEventListener('visibilitychange', ensureSampling)

        }

        if (rafId) cancelAnimationFrame(rafId)

        rafId = 0

        sampling = false

      }

    }

    // 设置行：标题和说明各带一个 id，开关通过 aria-labelledby / aria-describedby 指过来。

    // 之前开关只有焦点环、没有可访问名称，读屏只会念「复选框」。

    let settingRowUid = 0

    function settingRow(title, hint, control) {

      const uid = 'uc-set-' + (++settingRowUid)

      const hintId = hint ? uid + '-hint' : null

      const control_ = typeof control === 'function'

        ? control({ labelId: uid, hintId })

        : control

      return h('div', { className: 'uc-row-setting' },

        h('div', { className: 'uc-row-text' },

          h('div', { className: 'uc-row-title', id: uid }, title),

          hint ? h('div', { className: 'uc-row-hint', id: hintId }, hint) : null,

        ),

        h('div', { className: 'uc-row-control' }, control_),

      )

    }

    // 开关用 role="switch"（语义是「开/关」而不是「勾选」），名称来自所在行的标题。

    // 返回函数是为了拿到 settingRow 分配的 id；单独使用时可以直接传无参调用。

    // disabled 是可选参数：总开关关着时把它传 true，开关就变灰点不动。
    function switchControl(checked, onChange, disabled) {

      return (ids) => h('label', { className: 'uc-switch' },

        h('input', {

          type: 'checkbox',

          role: 'switch',

          checked,

          onChange,

          disabled: disabled === true ? true : undefined,

          'aria-labelledby': ids && ids.labelId ? ids.labelId : undefined,

          'aria-describedby': ids && ids.hintId ? ids.hintId : undefined,

        }),

        h('span', { className: 'uc-switch-track', 'aria-hidden': 'true' }),

      )

    }

    /* ------------------------------------------------------------ typewriter -- */

    // 逐字显示默认开着。

    //

    // 之前是关的（理由是「逐字重排 Markdown 一秒约 20 次，某些版式下像闪」）。

    // 但关掉之后实际观感是「搞完统一蹦出来」：模型和网关经常把一段回答攒成

    // 几块一口气推过来（实测一轮 6 块全落在 300ms 内），原生流式在屏幕上就是

    // 一瞬间。逐字显示是唯一能让它看起来是「写出来的」的手段。

    // 嫌闪的人可以在 维护中心 → 外观 → 打字机 里关掉，选择会存 localStorage。

    //

    // throttle 一直在开：它把应用「每个 token 重渲染一次」批成 80ms 一次提交，

    // 那才是真正压住流式闪烁的东西；33ms 仍然能批，但不会像 80ms 那样一段一段跳。

    const TYPER_MAX_CHARS = 6000

    const typer = { enabled: true, speed: 60, throttle: true, throttleMs: 33 }

    const typerListeners = new Set()

    const TYPER_STORAGE_KEY = 'dsh-concierge:typer'

    const typerUpdate = () => {

      for (const listener of [...typerListeners]) listener()

    }

    function readTyperPrefs() {

      try {

        const raw = localStorage.getItem(TYPER_STORAGE_KEY)

        if (!raw) return

        const parsed = JSON.parse(raw)

        if (typeof parsed.enabled === 'boolean') typer.enabled = parsed.enabled

        if (typeof parsed.throttle === 'boolean') typer.throttle = parsed.throttle

        if (typeof parsed.speed === 'number' && Number.isFinite(parsed.speed)) {

          typer.speed = Math.max(10, Math.min(240, Math.round(parsed.speed)))

        }

      } catch {

        /* keep defaults */

      }

    }

    function saveTyperPrefs() {

      try {

        localStorage.setItem(TYPER_STORAGE_KEY, JSON.stringify({ enabled: typer.enabled, speed: typer.speed, throttle: typer.throttle }))

      } catch {

        /* storage unavailable */

      }

    }

    /* ------------------------------------------------------------ appearance -- */

    // 走官方主题服务（ctx.get('theme').overrideTokens），不是往页面里注 CSS：

    // 官方要求每个 token 给 { light, dark } 一对，深浅色切换自动跟随，

    // DSH 升级也不会失效。

    const LOOK_STORAGE_KEY = 'dsh-concierge:look'

    const look = {

      enabled: false,

      skin: 'glass',

      brand: 'default',

      preference: 'system',

      fontStep: 0,

      codeFont: 'default',

      grain: 0.03,

      // 0 = 最实，100 = 最透；玻璃皮肤用它整体缩放各表面的 alpha

      transparency: 43,

      // 窗口外框直角：走宿主侧的 DWM 调用，和构造参数无关。

      squareWindow: true,

      // 真透明留边：窗口本身是 #00000000 + acrylic，页面四周留一圈不画东西，

      // 露出来的是 DWM 画的桌面壁纸模糊（真毛玻璃），而不是页面自己的假透明。

      edgeGlass: false,

      // 背景：预设渐变 / 图片 / 视频（Wallpaper Engine 导出的 mp4/webm 走视频）
      wall: { mode: 'preset', src: '' },

      // 动态壁纸（视频 / 场景）允不允许。'auto' 按显卡能力判定 —— 核显只给
      // 静态图，独显才放开。这个是默认值，用户可以在设置里覆盖。
      wallDynamic: 'auto',

      palette: 'default',

      // 自定义三色：起 / 中 / 终，palette = 'custom' 时用它拼渐变

      wallColors: ['#ffe6f2', '#e8efff', '#efe6ff'],

      // 存档版本：配色方案改版时用来做一次性迁移

      lookRev: 0,

    }

    const LOOK_REV = 2

    const LOOK_WALL_MODES = ['preset', 'image', 'video', 'scene']

    const LOOK_PREFERENCES = ['system', 'light', 'dark']

    const LOOK_FONT_STEPS = [-1, 0, 1]

    const LOOK_CODE_FONTS = {

      default: null,

      consolas: "'Cascadia Code', Consolas, 'Courier New', monospace",

      jetbrains: "'JetBrains Mono', Consolas, monospace",

      fira: "'Fira Code', Consolas, monospace",

    }

    let lookAppliedFontStep = 0

    let lookOriginalCodeFont = null

    const lookListeners = new Set()

    const lookUpdate = () => {

      for (const listener of [...lookListeners]) listener()

    }

    const LOOK_BRANDS = {

      default: null,

      indigo: { light: '#4f6ef7', dark: '#8ba4ff' },

      violet: { light: '#8b5cf6', dark: '#b79bff' },

      green: { light: '#16a34a', dark: '#4ade80' },

      amber: { light: '#d97706', dark: '#fbbf24' },

    }

    // 整页渐变底色的配色。每组给「底色 + 两团光斑」的浅/深两套；

    // null 表示用 CSS 里的默认（粉蓝紫），不写变量。

    const LOOK_PALETTES = {

      default: null,

      sunset: {

        light: {

          base: 'linear-gradient(160deg, #ffe9e0 0%, #fff0f5 46%, #f5e9ff 100%)',

          a: 'radial-gradient(1150px 860px at 14% -8%, rgba(255, 206, 186, 0.95) 0%, rgba(255, 206, 186, 0) 58%)',

          b: 'radial-gradient(1000px 780px at 90% 2%, rgba(232, 200, 255, 0.92) 0%, rgba(232, 200, 255, 0) 60%)',

        },

        dark: {

          base: 'linear-gradient(160deg, #1a1310 0%, #171218 46%, #15121f 100%)',

          a: 'radial-gradient(1150px 860px at 14% -8%, rgba(96, 56, 40, 0.75) 0%, rgba(96, 56, 40, 0) 58%)',

          b: 'radial-gradient(1000px 780px at 90% 2%, rgba(64, 44, 92, 0.8) 0%, rgba(64, 44, 92, 0) 60%)',

        },

      },

    }

    // 把选中的配色写到 html 上；选「默认」时把变量删掉，回落到 CSS 里的那组。

    function applyPalette() {

      if (typeof document === 'undefined') return

      const root = document.documentElement

      const HEX6 = /^#[0-9a-fA-F]{6}$/

      const wallColors = Array.isArray(look.wallColors) ? look.wallColors.map((x) => String(x || '').trim()) : []

      const customOk = wallColors.length === 3 && wallColors.every((c) => HEX6.test(c))

      const clearBlobs = () => {

        root.style.removeProperty('--dsh-blob-a')

        root.style.removeProperty('--dsh-blob-b')

      }

      if (look.palette === 'custom' && customOk) {

        const grad = `linear-gradient(160deg, ${wallColors[0]} 0%, ${wallColors[1]} 46%, ${wallColors[2]} 100%)`

        root.style.setProperty('--dsh-wall-custom', grad)

        root.style.setProperty('--dsh-wall-dark', grad)

        root.dataset.dshPalette = 'custom'

        clearBlobs()

        return

      }

      root.style.removeProperty('--dsh-wall-custom')

      root.dataset.dshPalette = look.palette === 'sunset' ? 'sunset' : 'default'

      const p = LOOK_PALETTES[look.palette] || null

      if (p && p.dark && p.dark.base) root.style.setProperty('--dsh-wall-dark', p.dark.base)

      else root.style.removeProperty('--dsh-wall-dark')

      if (p && p.light) {

        root.style.setProperty('--dsh-blob-a', p.light.a)

        root.style.setProperty('--dsh-blob-b', p.light.b)

      } else {

        clearBlobs()

      }

    }

    const BRAND_TOKEN_NAMES = [

      '--dsw-alias-brand-primary',

      '--dsw-alias-brand-text',

      '--dsw-alias-button-primary-fill',

      '--dsw-alias-state-business-primary',

    ]

    // 玻璃皮肤要把**所有**画背景的 token 都变半透明，否则总有一块地方是实心的。

    // 官方一共 65 个背景类 token，这里覆盖真正承载表面的那些：底色、层级、

    // 卡片、菜单、悬浮卡、提示、输入框、侧边栏、工具条、边框。

    function glassTokens(transparency = look.transparency) {

      const pair = (light, dark) => ({ light, dark })

      // transparency 0 → ×1.52（基本不透明），100 → ×0.20（很透）。默认 43 仍落在

      // ×0.95，和以前一样——只把两端拉开。

      //

      // 为什么要拉开：面板底色是近白的 rgba(248,250,252,α)，壁纸也是浅色渐变。

      // 旧的 0→100 只把 α 从 0.75 挪到 0.33，叠在浅粉壁纸上合成出来的 G 通道

      // 只差 4/255（约 1.6%），肉眼根本看不出滑块动过——反馈里就是「透明度没效果」。

      // 现在 100 时 α 掉到 0.12 左右，面板会明显透出壁纸。

      const factor = 1.52 - (Math.max(0, Math.min(100, transparency)) / 100) * 1.32

      const scale = (alpha) => Math.max(0.04, Math.min(1, alpha * factor)).toFixed(3)

      // tint 用中性近白 / 近黑，不再偏蓝：壁纸本身已经是冷调，再叠冷色会发青发闷。

      // 层级只靠亮度台阶区分，彩色只留给品牌色。

      const fill = (lightAlpha, darkAlpha) => pair(

        `rgba(248, 250, 252, ${scale(lightAlpha)})`,

        `rgba(26, 28, 32, ${scale(darkAlpha)})`,

      )

      return {

        '--dsw-alias-bg-base': fill(0.6, 0.55),

        '--dsw-alias-bg-layer-1': fill(0.6, 0.55),

        // 设置面板用的就是 layer-2，太薄了字会糊在壁纸上，这里给足不透明度

        '--dsw-alias-bg-layer-2': fill(0.7, 0.68),

        '--dsw-alias-bg-layer-3': fill(0.78, 0.72),

        '--dsw-alias-bg-overlay': fill(0.8, 0.74),

        '--dsw-alias-bg-mask-1': fill(0.2, 0.3),

        '--dsw-alias-bg-mask-2': fill(0.28, 0.38),

        '--dsw-alias-bg-mask-3': fill(0.36, 0.46),

        '--dsw-alias-card-fill': fill(0.66, 0.58),

        '--dsw-alias-card-fill-hover': fill(0.72, 0.74),

        '--dsw-alias-card-tile-fill': fill(0.62, 0.54),

                // 插件市场按官方 THEMING.md 的清单消费这些 alias token，缺一个就在面板里

        // 回落到原色。这里把剩下的 25 个补齐（清单见 dsh-market/THEMING.md）。

        '--dsw-alias-bg-module-platform': pair('rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'),

        '--dsw-alias-border-l3': pair('rgba(120, 130, 150, 0.24)', 'rgba(255, 255, 255, 0.16)'),

        '--dsw-alias-border-l4': pair('rgba(120, 130, 150, 0.32)', 'rgba(255, 255, 255, 0.22)'),

        '--dsw-alias-button-tool-bar-hover': fill(0.3, 0.26),

        '--dsw-alias-interactive-bg-active': fill(0.3, 0.26),

        '--dsw-alias-interactive-bg-hover-danger': pair('rgba(220, 70, 70, 0.12)', 'rgba(255, 90, 90, 0.16)'),

        // 市场吸顶的搜索条 / 分类条用它自己的变量；不设的话钉住时是透明的，

        // 卡片从底下滚过就是「磨砂」。官方文档的 transparent-base contract。

        '--dshm-sticky-bg': pair('rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'),

        '--dshm-stuck-bg': pair('rgba(252, 253, 255, 0.9)', 'rgba(30, 32, 38, 0.9)'),

        '--dsw-alias-settings-card-fill': pair('rgba(252, 253, 255, 1)', 'rgba(30, 32, 38, 1)'),

        '--dsw-alias-settings-card-stroke': pair('rgba(255, 255, 255, 0.6)', 'rgba(255, 255, 255, 0.12)'),

        '--dsw-alias-onboarding-card-fill': fill(0.65, 0.67),

        '--dsw-alias-onboarding-secondary-fill': fill(0.58, 0.6),

        '--dsw-menu-surface-fill': fill(0.92, 0.86),

        '--dsw-specific-menu': fill(0.92, 0.86),

        '--dsw-alias-menu-group-header-fill': fill(0.55, 0.57),

        '--dsw-alias-hovercard-bg': fill(0.9, 0.92),

        // 悬浮卡（会话卡片那种）有自己的 label token，默认是给「深底卡片」准备的

        // 近白色。底被改成半透明白之后，字就白压白了——这里跟着改成正文那组深色。

        '--dsw-alias-hovercard-label-primary': pair('#1a1d23', '#e8ebf1'),

        '--dsw-alias-hovercard-label-secondary': pair('#3f4652', '#b8c0cc'),

        '--dsw-alias-hovercard-label-tertiary': pair('#6f7683', '#8b93a3'),

        // toast / tooltip 是「深底白字」：它们的 label token 是白/近白，把底也改成

        // 半透明白，字就彻底看不见了。这两样保持深色、只把 alpha 降一点，玻璃感靠

        // 背后的壁纸透出来，字还是白的。

        '--dsw-alias-toast-bg': pair('rgba(22, 26, 34, 0.82)', 'rgba(30, 34, 42, 0.86)'),

        '--dsw-alias-tooltip-bg': pair('rgba(22, 26, 34, 0.86)', 'rgba(34, 38, 46, 0.88)'),

        '--dsw-alias-tooltip-key-bg': pair('rgba(255, 255, 255, 0.16)', 'rgba(255, 255, 255, 0.14)'),

        // 输入卡、左下角「+」按钮、卡片下面那条状态栏。

        // 状态栏必须和输入卡**同色**，否则两块之间会出现一条硬边界，看着像贴了

        // 另一块材质；「+」按钮要比卡片亮一点，才看得出它是个控件。

        // 基准跟会话区那一档对齐（bg-base 的 0.55）：之前是 0.76，比页面实一档，

        // 在玻璃上就是一块白板——「输入框是白的」说的就是这个。

        '--dsw-specific-input-major': fill(0.62, 0.6),

        '--dsw-specific-selector': fill(0.82, 0.84),

        '--dsw-specific-tip': fill(0.62, 0.6),

        // 代码块 / 行内代码 / 标签徽章的底默认是 #f9fafb、#f5f6f7 这类近白实色，

        // 在玻璃上同样是一块块死白。跟着色温走，但保留一点层次：块比行内略实。

        '--dsw-alias-markdown-code-block': fill(0.34, 0.36),

        '--dsw-alias-markdown-code-block-banner': fill(0.44, 0.42),

        '--dsw-alias-markdown-inline-code': fill(0.55, 0.5),

        '--dsw-alias-markdown-tag': fill(0.6, 0.5),

        '--dsw-specific-login-input': fill(0.76, 0.78),

        // 标题栏那条是 Windows 原生 WCO 画的，颜色来自 preload 探针读的这个 token。

        // 关键是 alpha 要「几乎 0 但不是 0」：完全 0 会被 Electron 当成没设，回退成

        // 窗口底色（#53004）；而 alpha 只要 < 1，WCO 的图层就不是不透明，#38693 之后

        // 页面就能透上来。1/255 在肉眼上看不见，却刚好落在这个区间里。

        // 侧边栏另用 `[class*="_sidebarCol"]` 的规则给一档半透明，不跟着一起空掉。

        '--dsw-specific-sidebar-fill': pair('rgba(240, 243, 252, 0.004)', 'rgba(21, 27, 43, 0.004)'),

        '--dsw-specific-sidebar-glass-fill': pair('#f0f3fc', '#151b2b'),

        '--dsw-specific-sidebar-glass-collapsed-fill': pair('#f0f3fc', '#151b2b'),

        '--dsw-alias-button-elevated-fill': fill(0.36, 0.4),

        '--dsw-alias-button-floating-fill': fill(0.44, 0.48),

        '--dsw-alias-button-tool-bar-fill': fill(0.3, 0.34),

        '--dsw-alias-turn-trigger-bg': fill(0.34, 0.38),

        '--dsw-alias-turn-trigger-bg-hover': fill(0.46, 0.5),

        // 菜单 / 输入卡 / 弹层都吃这个 token。实测结论：这块模糊背后是「每帧都在动

        // 的聊天记录」——输入卡就压在聊天区上面，滚动和流式时它每帧都要重新采样。

        // 它是全界面唯一一处「背景会动」的模糊，也是外观一开就掉帧的主因，所以直接

        // 关掉：卡片和菜单只留半透明底色，视觉上仍是玻璃，但不再每帧采样。

        // 设置面板那种浮层走的是 [role="dialog"] 那条规则，背后是静止的，保留模糊。

        '--dsw-menu-backdrop-filter': pair('none', 'none'),

        '--dsw-alias-border-l1': pair('rgba(255, 255, 255, 0.6)', 'rgba(255, 255, 255, 0.12)'),

        '--dsw-alias-border-l2': pair('rgba(120, 130, 150, 0.18)', 'rgba(255, 255, 255, 0.18)'),

        // 滚动条默认是浅灰白，压在玻璃上很扎眼（应用自己的 --dsh-scrollbar-thumb 就是

        // 引用这两个 token 的）。改成同色温的半透明。

        '--dsw-alias-scrollbar-bg-l1': pair('rgba(var(--dsh-tint-rgb), 0.3)', 'rgba(255, 255, 255, 0.2)'),

        '--dsw-alias-scrollbar-bg-l2': pair('rgba(var(--dsh-tint-rgb), 0.42)', 'rgba(255, 255, 255, 0.28)'),

        '--dsw-alias-scrollbar-hover-l1': pair('rgba(var(--dsh-tint-rgb), 0.55)', 'rgba(255, 255, 255, 0.36)'),

        '--dsw-alias-scrollbar-hover-l2': pair('rgba(var(--dsh-tint-rgb), 0.66)', 'rgba(255, 255, 255, 0.44)'),

        '--dsw-alias-label-primary': pair('#1a1d23', '#e8ebf1'),

        // 次级文字色。原来是 #5d6470 / #9aa3b2，压在壁纸上太淡 —— 顶栏、
    // 品牌区、菜单项全都发灰就是这个值造成的。
    // 必须改这里（走 ctx.theme.overrideTokens 的官方 token 层），
    // 而不是在外面再盖一层 CSS：CSS 变量覆盖压不过 token 覆盖层。
    '--dsw-alias-label-secondary': pair('#3f4652', '#b8c0cc'),

        // 说明文字、未选中菜单项用的是应用自己的三级/说明色，默认是按**纯白底**调的

        // （#81858c / #adb2b8 / #e1e5ee）。我们的面板现在带冷调、又半透明，这几个值

        // 在上面就明显偏淡——所以一起压深一档。

        '--dsw-alias-label-tertiary': pair('#414852', '#b6bec9'),

        '--dsw-alias-label-caption': pair('#4d5560', '#aab2bf'),

        '--dsw-alias-label-dimmed': pair('#5f6672', '#9aa2b0'),

        // 圆角不要覆盖：--dsw-radius-* 是全局 token，改它等于把整个 DSH 的圆角都改了

        // （之前 md 12→14、lg 16→18、panel 28→18，设置面板自己的 28px 圆角也被改掉了）。

        // 圆角和透明度没有关系，没有理由动它。

      }

    }

    // 每套皮肤是一组官方 token 覆盖，浅色/深色各一份。

    const LOOK_SKINS = {

      glass: { tokens: glassTokens() },

      // 原生：只把「页面画布」对齐到玻璃那套的中性底色，其余全部走官方 token。

      // 卡片仍是官方白，所以整体还是纯白界面，只是画布不再用偏暖的 #fbfcfe——

      // 两套皮肤来回切时底色不会跳。

      // 原生：一个 token 都不覆盖，完全交给官方主题。

      // 之前这里覆盖过 bg-base 和 sidebar-fill 去「对齐玻璃底色」，结果是画布偏蓝、

      // 官方白卡片压在上面像贴了另一块纸。原生就该是官方的纯白。

      native: { tokens: {} },

    }

    let lookCtx = null

    let lookDispose = null

    function readLookPrefs() {

      try {

        const raw = localStorage.getItem(LOOK_STORAGE_KEY)

        if (!raw) return

        const parsed = JSON.parse(raw)

        // 外观只有一个总开关，存在宿主的 features.json 里。localStorage 里那份 enabled

        // 是旧版本留下的第二份状态，不再读 —— 读了就会出现「上面开着、下面关着」。

        // look.enabled 现在完全跟着 featureOn('look') 走，见 syncLookEnabled()。

        if (typeof parsed.skin === 'string' && parsed.skin in LOOK_SKINS) look.skin = parsed.skin

        // 皮肤只剩「玻璃」和「原生」两档：旧的柔和 / 墨色 / 海洋存档统一落到玻璃，

        // 否则下拉框会因为找不到匹配项而显示成空白。

        if (look.skin !== 'glass' && look.skin !== 'native') look.skin = 'glass'

        if (typeof parsed.brand === 'string' && parsed.brand in LOOK_BRANDS) look.brand = parsed.brand

        if (typeof parsed.palette === 'string' && parsed.palette in LOOK_PALETTES) look.palette = parsed.palette

        if (parsed.palette === 'custom') look.palette = 'custom'

        if (Array.isArray(parsed.wallColors) && parsed.wallColors.length === 3) look.wallColors = parsed.wallColors.map((x) => String(x || ''))

        if (typeof parsed.preference === 'string' && LOOK_PREFERENCES.includes(parsed.preference)) look.preference = parsed.preference

        if (LOOK_FONT_STEPS.includes(parsed.fontStep)) look.fontStep = parsed.fontStep

        if (typeof parsed.codeFont === 'string' && parsed.codeFont in LOOK_CODE_FONTS) look.codeFont = parsed.codeFont

        if (typeof parsed.grain === 'number' && Number.isFinite(parsed.grain)) {

          look.grain = Math.max(0, Math.min(0.6, parsed.grain))

        }

        if (typeof parsed.transparency === 'number' && Number.isFinite(parsed.transparency)) {

          look.transparency = Math.max(0, Math.min(100, Math.round(parsed.transparency)))

        }

        if (typeof parsed.squareWindow === 'boolean') look.squareWindow = parsed.squareWindow

        if (typeof parsed.edgeGlass === 'boolean') look.edgeGlass = parsed.edgeGlass

        if (parsed.wallDynamic === 'on' || parsed.wallDynamic === 'off' || parsed.wallDynamic === 'auto') look.wallDynamic = parsed.wallDynamic

        // 0.7.3 重做了玻璃配色：透明度映射和颗粒基准都换了。旧存档里的滑杆值

        // （排查时常见透明度 100、颗粒 7%）在新配色下会明显不对，一次性回落到新默认。

        if ((parsed.lookRev || 0) < LOOK_REV) {

          look.transparency = 43

          look.grain = 0.03

          look.lookRev = LOOK_REV

          saveLookPrefs()

        } else {

          look.lookRev = parsed.lookRev

        }

        // 0.1.87 删掉了「关掉浮层模糊」：旧存档里那条键顺手清掉，别一直躺着。

        if (Object.prototype.hasOwnProperty.call(parsed, 'lightGlass')) saveLookPrefs()

        // 旧版本把原生材质做成玻璃皮肤下的一个开关，现在它是一套独立皮肤。

        if (parsed.nativeMaterial === true && look.skin === 'glass') look.skin = 'native'

        if (parsed.wall && typeof parsed.wall === 'object') {

          const mode = typeof parsed.wall.mode === 'string' && LOOK_WALL_MODES.includes(parsed.wall.mode) ? parsed.wall.mode : 'preset'

          const src = typeof parsed.wall.src === 'string' ? parsed.wall.src : ''

          // 场景壁纸的 src 只是它的预览图（静态兜底），真正要渲染的是 sceneId。
          // 存档里 scene 模式却没有 id（手工改过 / 旧版本）就退回图片模式 ——
          // 留着 scene 只会得到一张空壁纸。
          const sceneId = typeof parsed.wall.sceneId === 'string' && /^\d+$/.test(parsed.wall.sceneId) ? parsed.wall.sceneId : ''

          const safeMode = mode === 'scene' && !sceneId ? 'image' : mode

          look.wall = sceneId ? { mode: safeMode, src, sceneId } : { mode: safeMode, src }

        }

      } catch {

        /* keep defaults */

      }

    }

    // 拖滑杆时每次 onChange 都走 applyLook 会重新 overrideTokens（整棵主题树

    // 重新发布 + 全页重渲染），手感就是一顿一顿的。这里只改那个 CSS 变量，

    // 存储和界面刷新合并到拖完之后。

    let lookSaveTimer = null

    function scheduleLookSave() {

      if (lookSaveTimer !== null) clearTimeout(lookSaveTimer)

      lookSaveTimer = setTimeout(() => {

        lookSaveTimer = null

        saveLookPrefs()

        lookUpdate()

      }, 220)

    }

    // 外观类改动（透明度、颗粒、调色盘三色）改的是 token，必须重新 overrideTokens。

    //

    // 这里原来用 140ms 防抖，结果是拖动时每个 input 都把计时器重置：

    // 拖的过程中界面一直不更新（手感发卡），松手之后计时器才到点、界面才开始变

    // （看起来像「松手了还在动」）。

    // 改成按帧合并：一帧最多应用一次，拖动即时跟手，松手立刻停。

    let lookApplyRaf = 0

    function scheduleLookApply() {

      if (lookApplyRaf) return

      const run = () => {

        lookApplyRaf = 0

        applyLook()

        lookUpdate()

      }

      if (typeof requestAnimationFrame === 'function') lookApplyRaf = requestAnimationFrame(run)

      else run()

    }

    // 拖动结束后的完整收尾。
    //
    // 和上面那个按帧合并的区别：这个不跟手，只在「停下来」之后跑一次，
    // 用来把拖动期间跳过的重活（壁纸层、字号、边角玻璃、主题偏好）补齐。
    // 320ms 比一次拖动的间隔长、比人察觉卡顿的阈值短。
    let fullLookTimer = null

    function scheduleFullLookApply() {

      if (fullLookTimer !== null) clearTimeout(fullLookTimer)

      fullLookTimer = setTimeout(() => {

        fullLookTimer = null

        applyLook()

        // 这里才通知界面。拖动期间数字是直接写 DOM 的，React 那份快照还是旧的；
        // 这一下把两边对齐，同时让其他依赖 look 的地方（壁纸、边角玻璃的显示）
        // 也拿到新值。
        lookUpdate()

      }, 320)

    }

    // 颗粒强度写进 SVG 自己的 opacity：元素上不挂 opacity，合成器就不会把它单独

    // 提成一层、每帧再和壁纸混一次。

    function grainImage(value) {

      // 上限从 0.2 提到 0.6：0.2 叠在浅色壁纸上几乎看不出来，反馈就是「颗粒没效果」。

      // 同时加 feColorMatrix saturate=0 去色——feTurbulence 原样是彩色噪点，

      // 强度一高就变成「彩噪」，去色之后才是胶片的颗粒感。

      const alpha = Math.max(0, Math.min(0.6, value))

      if (alpha <= 0) return ''

      return `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)' opacity='${alpha}'/%3E%3C/svg%3E")`

    }

    // 局部预模糊层：把壁纸的模糊副本裁到会话区的矩形上。模糊只栅格化一次，

    // 之后每帧只是一次普通合成——这是替代 backdrop-filter 的关键。

    function applyFrostLayer() {

      if (typeof document === 'undefined') return

      const root = document.getElementById('dsh-concierge-glass')

      if (!root) return

      let layer = document.getElementById('dsh-concierge-frost')

      if (!layer) {

        layer = document.createElement('div')

        layer.id = 'dsh-concierge-frost'

        layer.appendChild(document.createElement('div'))

        root.appendChild(layer)

      }

      const region = document.querySelector('[data-conversation-region="chat"]')

      if (!region) return

      // 自定义壁纸（图片/视频）时把预模糊层藏起来：那层永远是预设渐变的模糊副本，

      // 和自定义壁纸对不上，会让会话区显示成「另一张壁纸」。这种情况下会话区回到

      // 半透明、不糊。

      const custom = look.wall && look.wall.mode !== 'preset' && String(look.wall.src || '').trim()

      if (custom) {

        layer.style.display = 'none'

        return

      }

      layer.style.display = ''

      const rect = region.getBoundingClientRect()

      if (!rect.width || !rect.height) return

      layer.style.left = `${Math.round(rect.left)}px`

      layer.style.top = `${Math.round(rect.top)}px`

      layer.style.width = `${Math.round(rect.width)}px`

      layer.style.height = `${Math.round(rect.height)}px`

      const fill = layer.firstElementChild

      if (fill) {

        fill.style.left = `${-Math.round(rect.left)}px`

        fill.style.top = `${-Math.round(rect.top)}px`

      }

    }

    function applyGrainImage() {

      if (typeof document === 'undefined') return

      // 挂在玻璃根上而不是壁纸 div：预模糊层要继承同一个颗粒变量。

      const layer = document.getElementById('dsh-concierge-glass')

      if (!layer) return

      // 颗粒是一层全屏纹理，合成器每帧都要把它和上面十几层半透明面混一遍。

      // 精简模式（强制精简 / 自动降级）下直接不生成，等于少一层全屏混合。

      const url = isGlassSkin() && look.enabled ? grainImage(look.grain) : ''

      layer.style.setProperty('--dsh-grain', url || 'none')

    }

    // 拖动颗粒滑块时每帧都会调到这里。
    //
    // 只做一件事：重算那张 SVG 噪声的 data URI 并写进 CSS 变量。
    // 不能顺手调 applyLook() —— 那里面还有 overrideTokens、字体、主题偏好，
    // 一帧跑一遍就是拖动卡顿的来源。存盘和 React 快照由调用方用防抖处理。
    function applyGrain(value) {

      const next = Math.max(0, Math.min(0.6, value))

      // 值没变就别重新拼 SVG（拖动时同一档会被重复通知）。
      if (next === look.grain) return

      look.grain = next

      applyGrainImage()

    }

    function saveLookPrefs() {

      try {

        localStorage.setItem(LOOK_STORAGE_KEY, JSON.stringify({

          // 不再存 enabled：开关状态只存在宿主的 features.json，这里留一份只会分叉。

          skin: look.skin,

          brand: look.brand,

          palette: look.palette,

          wallColors: look.wallColors,

          transparency: look.transparency,

          wall: look.wall,

          wallDynamic: look.wallDynamic,

          preference: look.preference,

          fontStep: look.fontStep,

          codeFont: look.codeFont,

          grain: look.grain,

          squareWindow: look.squareWindow,

          edgeGlass: look.edgeGlass,

          lookRev: LOOK_REV,

        }))

      } catch {

        /* storage unavailable */

      }

    }

    function themeService() {

      if (!lookCtx || typeof lookCtx.get !== 'function') return null

      try {

        const theme = lookCtx.get('theme')

        return theme && typeof theme.overrideTokens === 'function' ? theme : null

      } catch {

        return null

      }

    }

    // 官方主题服务的其余接口：setTheme / adjustFontSizes / setFontFamily。

    function applyThemePreference() {

      const theme = themeService()

      if (!theme || typeof theme.setTheme !== 'function') return

      try {

        theme.setTheme(look.preference)

      } catch {

        /* id rejected: keep current */

      }

    }

    function applyFontStep() {

      const theme = themeService()

      if (!theme || typeof theme.adjustFontSizes !== 'function') return

      const delta = look.fontStep - lookAppliedFontStep

      if (!delta) return

      try {

        theme.adjustFontSizes(delta)

        lookAppliedFontStep = look.fontStep

      } catch {

        /* ignore */

      }

    }

    function applyCodeFont() {

      const theme = themeService()

      if (!theme || typeof theme.setFontFamily !== 'function') return

      if (lookOriginalCodeFont === null) {

        try {

          const snapshot = typeof theme.getTheme === 'function' ? theme.getTheme() : null

          const families = snapshot && snapshot.fontFamilies

          if (families && typeof families.code === 'string') lookOriginalCodeFont = families.code

        } catch {

          /* ignore */

        }

      }

      const family = LOOK_CODE_FONTS[look.codeFont] ?? lookOriginalCodeFont

      if (!family) return

      try {

        theme.setFontFamily('code', family)

      } catch {

        /* ignore */

      }

    }

    // 窗口外框圆角由系统 DWM 画：客户端改不了，交给宿主侧调 DwmSetWindowAttribute。

    // 只在值变化时发一次；失败就清掉记录，下次 applyLook 再试。

    // 同时把「要不要那圈 1px 窗口边框」一起传下去：开留边时去掉它，窗口边框和

    // 内容圆角边才会合成一条线，而不是中间夹着 10px 的两条边。

    let appliedWindowChrome = null

    // 只有页面加载后的第一次请求带 watch：应用在启动收尾时会重写窗口样式，把

    // DWM 属性冲掉，需要盯一段时间；之后改设置再起一个 20 秒的进程只会叠起来。


    // 窗口被 Electron 重写样式之后 DWM 那两个属性会被冲掉：启动收尾的

    // show / setBounds、最大化 / 还原、从最小化恢复，都会重写一次。Host 那边

    // 第一次应用后只盯 20 秒，之后再被冲掉就没人补了——表现为「直角开关拨过去

    // 有效，过一会儿窗口又圆回去了」。这里在缩放和重新可见时再补一次。

    let windowChromeRewire = false

    let windowChromeTimer = 0

    function wireWindowChromeReapply() {

      if (windowChromeRewire || typeof window === 'undefined') return

      windowChromeRewire = true

      // 这里原来挂了 resize 和 visibilitychange：窗口一改尺寸、或切出去再切回来，

      // 就 force 重设一次窗口圆角。但重设要走宿主 → spawn powershell.exe →

      // Add-Type 现场编译 C#（DllImport dwmapi），在 Windows 上要 1–3 秒，

      // 那几秒里主线程被占住，表现就是「整个界面卡一下，过几秒才好」。

      //

      // 而宿主那边本来就有 20 秒的 watcher 在维持窗口样式，客户端这个重设是多余的。

      // 所以只保留「设置真的变了」时的应用（applyLook 里那次），不再监听窗口事件。

    }

/* 采样壁纸层左边缘的颜色。
 *
 * 做法：读壁纸层第一层 div 的 computed background，把里面的颜色停靠点
 * 解析出来，按渐变方向取最靠左的那个。比 canvas 轻，也不用等渲染。
 *
 * 为什么取最左：窗口边框贴在客户区左侧，取边缘色才和边框接得上。
 */
function sampleWallEdgeColor() {

  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return ''

  try {

    const glass = document.getElementById('dsh-concierge-glass')

    const media = glass && glass.firstElementChild

    if (!media) return ''

    // 壁纸是图片或视频时 background 为空，退回壁纸层自己的底色
    const bg = getComputedStyle(media).backgroundImage || ''

    const picks = bg.match(/rgba?\([^)]+\)|#[0-9a-fA-F]{3,8}/g)

    if (picks && picks.length) {

      // 取所有色标的平均值，不是第一个。
      // 渐变从粉到蓝，只取起点会偏粉（实测差 ΔR=+21）。
      let r = 0, g = 0, b = 0, n = 0

      for (const raw of picks) {

        const rgb = raw.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)

        if (rgb) { r += Number(rgb[1]); g += Number(rgb[2]); b += Number(rgb[3]); n++; continue }

        const hex = raw.match(/^#([0-9a-f]{3,8})$/i)

        if (hex) {

          const h = hex[1]

          if (h.length === 3 || h.length === 4) {

            r += parseInt(h[0] + h[0], 16); g += parseInt(h[1] + h[1], 16); b += parseInt(h[2] + h[2], 16); n++

          } else if (h.length === 6 || h.length === 8) {

            r += parseInt(h.slice(0, 2), 16); g += parseInt(h.slice(2, 4), 16); b += parseInt(h.slice(4, 6), 16); n++

          }

        }

      }

      if (n > 0) return 'rgb(' + Math.round(r / n) + ', ' + Math.round(g / n) + ', ' + Math.round(b / n) + ')'

    }

    // 没有渐变（图片/视频壁纸）时，取玻璃层自己的 background-color
    const own = getComputedStyle(glass).backgroundColor || ''

    if (own && own !== 'rgba(0, 0, 0, 0)' && own !== 'transparent') return own

    return ''

  } catch {

    return ''

  }

}

    function applyWindowCorners(force = false) {

      if (typeof fetch !== 'function') return

      if (!look.enabled || !isGlassSkin()) return

      // 把影响边框颜色的设置都算进 key。以前只算直角/留边，换了壁纸也不重发，
      // 边框色停在旧值；而且服务端 watcher 只维持 600 秒，没人续期。
      const edgeColor = sampleWallEdgeColor()
      const key = [
        look.squareWindow,
        look.edgeGlass ? 1 : 0,
        edgeColor,
        look.brand || '',
        look.palette || '',
        look.wall && look.wall.mode || '',
        look.wall && look.wall.src || '',
        (Array.isArray(look.wallColors) ? look.wallColors : []).join(','),
      ].join(':')

      if (!force && appliedWindowChrome === key) return

      appliedWindowChrome = key

      // 每次都传 watch，不只在第一次传。
      const wantWatch = true

      wireWindowChromeReapply()

      fetch(`${API}/window-corners`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          square: look.squareWindow,
          borderless: look.edgeGlass === true,
          // 600 秒（10 分钟）。窗口一重绘边框就被系统覆盖，得有人一直维持；
          // 换壁纸、改设置时都会重新调用这里，等于不断续期。
          watch: 600,
          edgeColor,
        }),
      })
        .then((response) => response.json())
        .then((body) => {
          if (!body || body.ok !== true) {
            appliedWindowChrome = null
            return
          }
          // 服务端 watcher 600 秒后退出；在到期前重发一次，一直续着。
          if (windowChromeTimer) clearTimeout(windowChromeTimer)
          windowChromeTimer = setTimeout(() => {
            windowChromeTimer = 0
            if (look.enabled && isGlassSkin()) applyWindowCorners(true)
          }, 4 * 60 * 1000)
        })
        .catch(() => { appliedWindowChrome = null })

    }

    // 只有「玻璃」会挂壁纸、预模糊和整套半透明 token。「原生」走官方默认样式：

    // 不挂层、不覆盖 token，所以下面所有玻璃专属的开关都用这个判断。

    function isGlassSkin(skin) {

      return (skin || look.skin) === 'glass'

    }

    // 全屏 / 改尺寸的过渡期：窗口是真透明的，新露出的区域在下一帧提交前会露出

    // 桌面。这段时间给根层铺一块和壁纸一致的实色，整帧重新判定为「不透明」，

    // 合成器就能拉伸上一帧，露出来的是内容而不是桌面；200ms 后自动放开。

    let edgeSettleOn = false

    let edgeSettleTimer = 0

    function installEdgeResizeGuard() {

      if (edgeSettleOn || typeof window === 'undefined') return

      edgeSettleOn = true

      window.addEventListener(

        'resize',

        () => {

          if (!look.enabled || !look.edgeGlass) return

          document.documentElement.dataset.dshEdgeSettle = '1'

          if (edgeSettleTimer) clearTimeout(edgeSettleTimer)

          edgeSettleTimer = setTimeout(() => {

            edgeSettleTimer = 0

            delete document.documentElement.dataset.dshEdgeSettle

          }, 200)

        },

        { passive: true },

      )

    }

    // 只应用「透明度」滑块影响的那部分。
//
// 拖动时每帧调一次，所以必须是轻的：只重算 glassTokens 并重新 override，
// 外加 --dsh-solid-alpha 这个变量。不碰字体、主题偏好、壁纸层、边角玻璃 ——
// 那些跟透明度无关，但在 applyLook 里每次都会重跑一遍。
//
// 松手后再走完整 applyLook 收尾。
// 拖动透明度滑块时专用：只写 CSS 变量，不碰 theme 服务。
//
// 为什么不能调 overrideTokens —— 看 DSH 的实现：
//
//   overrideTokens(source, tokens) {
//     this.overrides.set(source, layer)
//     this.publish()          // ← 每次都会
//   }
//   publish() {
//     this.snapshot = this.buildSnapshot()
//     this.ctx.emit('theme/change', this.snapshot)
//   }
//
// 也就是说每调一次，整个应用所有订阅 theme/change 的组件都要重渲染一遍。
// 拖动时一帧一次 = 整页每帧重渲染一次，这是滑块卡顿的真正原因，
// 前面几轮改 applyLook、改样式都没碰到这里。
//
// 而 token 的名字本身就是 CSS 变量名（--dsw-alias-bg-base 之类），
// 直接 setProperty 到 documentElement 上效果一样，但不触发任何订阅。
// 松手后的 applyLook 会把正式的那套 override 装上，两边最终一致。
function applyTransparencyOnly() {

  if (typeof document === 'undefined') return

  const root = document.documentElement

  // 和 applyLook 里同一条公式，保持两边一致。
  const solidAlpha = Math.max(0.70, Math.min(1, 1.345 - (Math.max(0, Math.min(100, look.transparency)) / 100) * 0.895))

  root.style.setProperty('--dsh-solid-alpha', solidAlpha.toFixed(3))

  if (!look.enabled || !isGlassSkin()) return

  const tokens = { ...glassTokens() }

  const brand = LOOK_BRANDS[look.brand]

  if (brand) for (const name of BRAND_TOKEN_NAMES) tokens[name] = brand

  // 深色还是浅色：按根节点上的标记判断，和 CSS 用的是同一个依据。
  const dark = root.dataset.dsThemeSource === 'dark'
    || (root.dataset.dsThemeSource !== 'light' && root.dataset.dshGlassScheme === 'dark')

  // 记下这次写了哪些变量，收尾时要清掉 —— 否则它们会一直盖在
  // overrideTokens 那套之上，松手后数值就再也更新不了了。
  const written = []

  for (const [name, value] of Object.entries(tokens)) {

    if (!name.startsWith('--')) continue

    const resolved = value && typeof value === 'object'
      ? (dark ? value.dark : value.light)
      : value

    if (typeof resolved === 'string' && resolved) {

      root.style.setProperty(name, resolved)

      written.push(name)

    }

  }

  transparencyTouched = written

}

// 拖动期间直接写在根节点上的临时变量。applyLook 收尾前要先清掉它们。
let transparencyTouched = []

function clearTransparencyVars() {

  if (typeof document === 'undefined' || !transparencyTouched.length) return

  const root = document.documentElement

  for (const name of transparencyTouched) root.style.removeProperty(name)

  transparencyTouched = []

}

function applyLook() {

      // 先把拖动期间直接写在根节点上的临时 token 清掉。
      // 那些变量优先级高于 overrideTokens 注入的那套，留着会让松手后的值不生效。
      clearTransparencyVars()

      promoteLookCss()

      if (lookDispose) {

        try {

          lookDispose()

        } catch {

          /* already gone */

        }

        lookDispose = null

      }

      const root = typeof document === 'undefined' ? null : document.documentElement


      // 关掉外观 / 换回非玻璃皮肤时，壁纸层和这些属性都要收干净：漏掉

      // data-dsh-glass 会话区虽然看不见了，`blur(14px)` 还在跑，壁纸层也一直挂着。

      // 所以清理放在所有 early return 之前。

      const clearGlassLayer = () => {

        if (!root) return

        delete root.dataset.dshGlass

        delete root.dataset.dshNative

        delete root.dataset.dshGlassScheme

        delete root.dataset.dshEdge

        delete root.dataset.dshEdgeSettle

        delete root.dataset.dshSkin

        delete root.dataset.dshWall

        delete root.dataset.dshWallImage

        delete root.dataset.dshWallVideo

        root.style.removeProperty('--dsh-solid-alpha')

        applyGrainImage()

      }

      if (!look.enabled || !lookCtx) {

        clearGlassLayer()

        return

      }

      const theme = themeService()

      if (!theme) {

        clearGlassLayer()

        return

      }

      applyThemePreference()

      applyFontStep()

      applyCodeFont()

      // 记下当前皮肤，供 CSS 区分「原生」——它没有壁纸层，窗口底色透明之后

      // 必须自己把根层涂实，否则会真的透出桌面。

      if (root) root.dataset.dshSkin = look.skin

      const skin = isGlassSkin() ? { tokens: glassTokens() } : LOOK_SKINS[look.skin]

      if (!skin) {

        clearGlassLayer()

        return

      }

      const tokens = { ...skin.tokens }

      const brand = LOOK_BRANDS[look.brand]

      if (brand) for (const name of BRAND_TOKEN_NAMES) tokens[name] = brand

      try {

        lookDispose = theme.overrideTokens('dsh-concierge', tokens)

      } catch {

        lookDispose = null

      }

      // 只有玻璃皮肤挂壁纸 + 预模糊层；原生走官方默认样式，不挂任何层。

      if (isGlassSkin() && root) {

        root.dataset.dshGlass = '1'

        // 实底表面的不透明度跟着「透明度」滑块走。

        //

        // 设置卡片、菜单、输入框底座这些面以前在样式表里写死 0.96，滑块对它们

        // 完全无效——而用户看得最多的就是这些面，于是反馈就是「透明度没效果」。

        // 这里算出一个系数交给 CSS：默认 43 仍是 0.96（观感不变），

        // 0 收到 1（全不透明），100 放到 0.45。

        // 下限 0.70：实测半透明卡片低于这个值时，次要文字会掉到 4.5:1 以下

      // （0.45 叠在深壁纸上只有 3.10:1，浅色主题配深色自定义壁纸就是这个状态）。

      // 要更深可以，但不要再往下放——那已经不是「玻璃」，是「看不清」。

      const solidAlpha = Math.max(0.70, Math.min(1, 1.345 - (Math.max(0, Math.min(100, look.transparency)) / 100) * 0.895))

        root.style.setProperty('--dsh-solid-alpha', solidAlpha.toFixed(3))

        if (look.edgeGlass) {

          root.dataset.dshEdge = '1'

          installEdgeResizeGuard()

        } else {

          delete root.dataset.dshEdge

        }

        // WCO 遮罩的颜色由 preload 的探针读 token、经 IPC 送出；探针只监听 head 和

        // body 的 style，而切换留边只改了 html 的 data 属性，不会触发它重发。

        // 这里轻推一下 body 的 style，让探针重新读一次（值没变时它自己会 dedupe）。

        if (look.edgeGlass && typeof document !== 'undefined' && document.body) {

          document.body.style.setProperty('--dsh-edge-ping', String(Date.now()))

        }

        applyGrainImage()

        applyFrostLayer()

        applyWindowCorners()

        syncGlassScheme()

      } else {

        clearGlassLayer()

        // clearGlassLayer 会清掉 dshSkin；原生皮肤也需要这个标记来涂实根层。
        if (root) root.dataset.dshSkin = look.skin

      }

      applyPalette()

      applyWallpaper()

    }

    function syncGlassScheme() {

      if (typeof document === 'undefined') return

      const root = document.documentElement

      if (!isGlassSkin() || !look.enabled) {

        delete root.dataset.dshGlassScheme

        return

      }

      const theme = themeService()

      let scheme = 'light'

      try {

        const snapshot = theme && typeof theme.getTheme === 'function' ? theme.getTheme() : null

        const active = snapshot && snapshot.active

        if (active && (active.colorScheme === 'dark' || active.id === 'dark')) scheme = 'dark'

      } catch {

        /* ignore */

      }

      root.dataset.dshGlassScheme = scheme

    }

    /* 选中聊天文本时先别重绘。

     *

     * Electron 只在 selectionText 非空时给原生右键菜单加「复制」。打字机每 60ms

     * 给流式正文换一次文本、节流门也会成批重绘，选区会在右键落下之前就被冲掉。

     * 只要对话区里有未折叠的选区（或正按着鼠标拖选），就把渲染按在上一帧不动；

     * 选区一松开，下一帧再补上最新内容。 */

    let chatPointerDown = false

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {

      document.addEventListener('pointerdown', (event) => {

        if (event.button !== 0) return

        const target = event.target

        chatPointerDown = Boolean(target && typeof target.closest === 'function' && target.closest('[data-slot="conversation.chat.flow"], [data-conversation-region="chat"]'))

      }, true)

      const releaseChatPointer = () => { chatPointerDown = false }

      document.addEventListener('pointerup', releaseChatPointer, true)

      document.addEventListener('pointercancel', releaseChatPointer, true)

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('blur', releaseChatPointer)

    }

    function chatTextGestureActive() {

      if (chatPointerDown) return true

      if (typeof document === 'undefined' || typeof document.getSelection !== 'function') return false

      try {

        const selection = document.getSelection()

        if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false

        const node = selection.anchorNode

        const element = node ? (node.nodeType === 1 ? node : node.parentElement) : null

        if (!element || typeof element.closest !== 'function') return false

        return Boolean(element.closest('[data-slot="conversation.chat.flow"], [data-conversation-region="chat"]'))

      } catch {

        return false

      }

    }

    function useTypewriter(text, active, speed) {

      const initial = typeof text === 'string' ? text.length : 0

      const [shown, setShown] = React.useState(initial)

      const ref = React.useRef({ shown: initial, acc: 0, last: 0, emit: 0, text })

      React.useEffect(() => {

        const state = ref.current

        if (state.text !== text) {

          // Keep the reveal monotonic: clamp when the text shrinks, and only

          // restart when the block itself was replaced. Resetting to zero on

          // every shrink makes the message blink while it streams.

          const previous = typeof state.text === 'string' ? state.text : ''

          const sameBlock = previous.startsWith(text) || text.startsWith(previous)

          if (!sameBlock) state.shown = 0

          else if (text.length < state.shown) state.shown = text.length

          state.text = text

        }

        if (!active) {

          if (state.shown !== text.length) {

            state.shown = text.length

            setShown(text.length)

          }

          return undefined

        }

        let raf = 0

        const tick = (now) => {

          const current = ref.current

          if (!current.last) current.last = now

          const dt = Math.min(0.1, (now - current.last) / 1000)

          current.last = now

          if (current.shown < text.length) {

            current.acc += dt * speed

            const step = Math.floor(current.acc)

            if (step > 0) {

              current.acc -= step

              current.shown = Math.min(text.length, current.shown + step)

              if (now - current.emit >= 60) {

                current.emit = now

                setShown(current.shown)

              }

            }

          }

          // 文字已经全部显示出来了就别再排下一帧。

          // 之前是无条件重排，等于每个流式回合都在 120Hz 空转，什么也不产出。

          if (current.shown < text.length) raf = requestAnimationFrame(tick)

        }

        raf = requestAnimationFrame(tick)

        return () => cancelAnimationFrame(raf)

      }, [text, active, speed])

      return Math.min(shown, text.length)

    }

    function streamingTextIndex(blocks) {

      if (!Array.isArray(blocks)) return -1

      for (let index = blocks.length - 1; index >= 0; index -= 1) {

        const block = blocks[index]

        if (block && block.kind === 'text') return index

      }

      return -1

    }

    function makeTypewriterWrapper(inner) {

      // 不要用 React.memo 包这一层。memo 默认做浅比较，而节流门补发时传的
      // props.node 和上一轮是同一个引用，memo 会判定「没变化」直接跳过渲染，
      // 于是补发的那次更新永远画不出来：消息在跑，界面却停在旧内容，
      // 只有切走再切回来（组件重新挂载、memo 缓存失效）才显示出来。
      // 渲染频率本来就由下面的节流门控制，memo 在这里只是额外的坑。
      const MemoInner = inner

      function TypewriterAssistant(props) {

        const node = props && props.node

        const data = node && node.data

        const blocks = data && Array.isArray(data.blocks) ? data.blocks : null

        const running = Boolean(data && data.status === 'running')

        const index = blocks ? streamingTextIndex(blocks) : -1

        const target = index >= 0 && blocks[index] && typeof blocks[index].text === 'string' ? blocks[index].text : ''

        const lowPerf = typeof document !== 'undefined' && document.documentElement.dataset.dshPerf === 'low'

        // 只有 status 明确是 running 才算在流式。暂停后官方会把 status 换成
        // 别的值，这里必须跟着停，否则逐字显示会在暂停后继续「补字」。
        const active = typer.enabled && running && data && data.status === 'running' && index >= 0 && target.length > 0 && target.length <= TYPER_MAX_CHARS && !lowPerf

        const shown = useTypewriter(target, active, typer.speed)

        const gate = React.useRef({ props: null, at: 0, timer: 0, latest: null })

        // 补发用：把挂起的最后一次更新真正渲染出去。
        const [, forceRender] = React.useReducer((n) => n + 1, 0)

        const flush = React.useCallback(() => {

          if (typeof forceRender === 'function') forceRender()

        }, [])

        React.useEffect(() => () => {

          const state = gate.current

          if (state.timer) {

            clearTimeout(state.timer)

            state.timer = 0

          }

        }, [])

        const frozen = chatTextGestureActive()

        React.useEffect(() => {

          if (!frozen) return undefined

          const wake = () => { if (!chatTextGestureActive()) forceRender() }

          document.addEventListener('selectionchange', wake)

          window.addEventListener('pointerup', wake, true)

          window.addEventListener('pointercancel', wake, true)

          window.addEventListener('keyup', wake, true)

          return () => {

            document.removeEventListener('selectionchange', wake)

            window.removeEventListener('pointerup', wake, true)

            window.removeEventListener('pointercancel', wake, true)

            window.removeEventListener('keyup', wake, true)

          }

        }, [frozen])

        if (frozen) {

          const state = gate.current

          if (state.timer) {

            clearTimeout(state.timer)

            state.timer = 0

          }

          return h(MemoInner, state.props === null ? props : state.props)

        }

        let nextProps = props

        if (active && shown < target.length) {

          const nextBlocks = blocks.slice()

          nextBlocks[index] = { ...blocks[index], text: target.slice(0, shown) }

          nextProps = { ...props, node: { ...node, data: { ...data, blocks: nextBlocks } } }

        }

        // Batch the app's per-token renders into one commit per interval: a
        // markdown block re-parsed 30 times a second is what reads as flicker.
        //
        // The cache must never swallow the LAST update. It used to return the
        // stale props and drop everything that arrived inside the window, so a
        // final commit landing in that window never rendered: the reply looked
        // stuck (a queued message sat on the composer until the page reloaded)
        // until some unrelated render happened to flush it. Now every skipped
        // update is kept as `latest` and flushed by a timer at the end of the
        // window, and leaving streaming resets the cache completely.

        const state = gate.current

        // 状态变化（开始 / 暂停 / 结束）必须立刻渲染，不能进节流缓存。
        //
        // 之前只看 running：暂停时官方把 status 改成 stopped，但那次更新如果
        // 落在节流窗口里，返回的是缓存里的旧 props（status 还是 running），
        // 界面就一直显示「还在跑」，按暂停看起来没反应；而官方内部其实已经
        // 停了，于是下一条消息进了排队，界面才冒出「插队发送全部排队消息」。
        // 这里用 status 本身做判据：一旦不是 running，直接走下面的立即渲染分支。
        const statusNow = data && typeof data.status === 'string' ? data.status : ''
        const statusChanged = state.status !== statusNow
        state.status = statusNow

        /* 只有「确实在跑」才节流。
       *
       * running 是 Boolean(data.status === 'running')，但那是上一行算出来的；
       * 这里再显式比一次 status，防住「running 为 true 但 status 已经变了」
       * 这种中间态。只要不是 running，一律立刻渲染，不进缓存。 */
        const reallyRunning = running && statusNow === 'running'

        /* 暂停兜底：一旦从 running 变成非 running，立刻清掉挂起的补发。
         *
         * 光靠「这一帧不进缓存」不够 —— 暂停信号来的时候如果正好有
         * 一个补发定时器在跑，它还是会 fire，把旧 props 渲染出去，
         * 界面就又显示「还在跑」了。这里主动清掉它。 */
        if (!reallyRunning && state.wasRunning) {
          if (state.timer) {
            clearTimeout(state.timer)
            state.timer = 0
          }
          state.props = null
          state.latest = null
        }
        state.wasRunning = reallyRunning
        const throttling = reallyRunning && typer.throttle && !lowPerf && !statusChanged

        if (reallyRunning && (active || throttling) && !statusChanged) {

          const now = typeof performance !== 'undefined' ? performance.now() : Date.now()

          const interval = active ? 50 : typer.throttleMs

          state.latest = nextProps

          if (state.props !== null && now - state.at < interval) {

            if (!state.timer) {

              const wait = Math.max(0, interval - (now - state.at))

              const fire = () => {

                state.timer = 0

                if (chatTextGestureActive()) return

                const pending = state.latest

                if (pending === null) return

                state.props = pending

                state.at = typeof performance !== 'undefined' ? performance.now() : Date.now()

                flush()

              }

              if (typeof setTimeout === 'function') {

                state.timer = setTimeout(fire, wait)

              } else {

                fire()

              }

            }

            return h(MemoInner, state.props)

          }

          if (state.timer) {

            clearTimeout(state.timer)

            state.timer = 0

          }

          state.props = nextProps

          state.at = now

        } else {

          // 退出流式：清掉缓存和挂起的补发，下一次流式从干净的起点开始。
          if (state.timer) {

            clearTimeout(state.timer)

            state.timer = 0

          }

          state.props = null

          state.latest = null

        }

        return h(MemoInner, nextProps)

      }

      TypewriterAssistant.__dshTypewriter = true

      return TypewriterAssistant

    }

    function wrapAssistantTypewriter(ctx, restores) {

      const slots = ctx.slots

      if (!slots || typeof slots.entries !== 'function') return

      let entries = []

      try {

        entries = [...slots.entries('conversation.chat.node')]

      } catch {

        return

      }

      for (const entry of entries) {

        if (!entry || !entry.options || entry.options.key !== 'assistant-step') continue

        const current = entry.component

        if (current === undefined || current === null) continue

        if (current.__dshTypewriter === true) continue

        const wrapped = makeTypewriterWrapper(current)

        entry.component = wrapped

        restores.push(() => {

          if (entry.component === wrapped) entry.component = current

        })

      }

    }

    /* ------------------------------------------------------- ignore / diag -- */

    const IGNORE_KEY = 'dsh-concierge:ignore'

    const ignoreMap = {}

    const ignoreListeners = new Set()

    const ignoreUpdate = () => {

      for (const listener of [...ignoreListeners]) listener()

    }

    function replaceIgnoreMap(value) {
      for (const key of Object.keys(ignoreMap)) delete ignoreMap[key]
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [key, version] of Object.entries(value)) {
          if (typeof version === 'string' && version) ignoreMap[key] = version
        }
      }
    }

    const isIgnoredRow = (row) => Boolean(row && ignoreMap[row.name] === row.latest)

    function readIgnore() {

      try {

        const raw = localStorage.getItem(IGNORE_KEY)

        if (!raw) return

        const parsed = JSON.parse(raw)

        if (parsed && typeof parsed === 'object') {

          for (const [key, value] of Object.entries(parsed)) {

            if (typeof value === 'string') ignoreMap[key] = value

          }

        }

      } catch {

        /* keep empty */

      }

      // The host file is the shared source: it is what the timer and the automatic
      // updater read. The localStorage copy above is only a fast first paint.
      void fetch(`${API}/ignore`, { cache: 'no-store' })
        .then((response) => response.json())
        .then((body) => {
          if (!body || body.ok !== true || !body.ignored) return
          replaceIgnoreMap(body.ignored)
          ignoreUpdate()
        })
        .catch(() => {})

    }

    async function setIgnore(name, version) {

      const previous = ignoreMap[name]

      if (version) ignoreMap[name] = version

      else delete ignoreMap[name]

      try {

        localStorage.setItem(IGNORE_KEY, JSON.stringify(ignoreMap))

      } catch {

        /* storage unavailable: the host copy below is authoritative */

      }

      ignoreUpdate()

      try {

        const response = await fetch(`${API}/ignore`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, version: version || null }),
        })
        const body = await response.json().catch(() => null)
        if (!response.ok || !body || body.ok !== true) {
          throw new Error((body && body.error) || `HTTP ${response.status}`)
        }
        replaceIgnoreMap(body.ignored)

      } catch (error) {

        if (previous) ignoreMap[name] = previous

        else delete ignoreMap[name]

        try { console.warn('[dsh-concierge] 忽略版本保存失败：', error) } catch {}

      }

      ignoreUpdate()

    }

    // Common plugin-manager error codes, translated into what to do about them.

    function diagnose(code, lang) {
      if (!code) return null
      const english = String(lang || '').toLowerCase().startsWith('en')
      const map = english ? {
        'invalid-spec': 'Invalid address: use owner/repo for Git, or the package name / name@version for npm',
        'already-installed': 'This plugin is already installed',
        'incompatible-version': 'Incompatible with this DSH version; pick a compatible version',
        pendingBuilds: 'Build scripts need approval: click "Allow" on the Plugins page and try again',
        'not-removable': 'This plugin cannot be removed (bundled with DSH or protected)',
        'bundle-in-use': 'The plugin is in use; restart the app and try again',
        'not-bundle': 'This package is not a DSH plugin (missing dsh.bundle)',
        'stale-approval': 'The approval has expired; click once more',
        'unsupported-platform': 'This platform is not supported',
        'management-required': 'This plugin is managed externally and cannot be changed here',
      } : {
        'invalid-spec': '地址格式不对：Git 用 owner/repo，npm 用 包名 或 包名@版本',
        'already-installed': '这个插件已经装过了',
        'incompatible-version': '与当前 DSH 版本不兼容，换一个兼容版本',
        pendingBuilds: '需要批准构建脚本：去插件页点「允许」再重试',
        'not-removable': '这个插件不能卸载（随 DSH 提供或受保护）',
        'bundle-in-use': '插件正在使用中，重启应用后再试',
        'not-bundle': '这个包不是 DSH 插件（缺少 dsh.bundle 声明）',
        'stale-approval': '授权已过期，再点一次即可',
        'unsupported-platform': '不支持当前平台',
        'management-required': '这个插件由外部管理，不能在这里改',
      }
      const known = map[code]
      if (known) return known
      // 认不出的错误码，再按文本特征认一遍常见情况。
      const text = String(code)
      if (/ERR_PNPM_FETCH_404|404 Not Found|is not in the npm registry/i.test(text)) {
        return english
          ? 'No such package on npm. Check the name (extra dashes?) or install from a GitHub URL.'
          : 'npm 上没有这个包。检查包名是否写对（注意有没有多余的横线），或者换成 GitHub 地址安装。'
      }
      if (/ERR_PNPM_FETCH_401|ERR_PNPM_FETCH_403|401 Unauthorized|403 Forbidden/i.test(text)) {
        return english
          ? 'No permission to download this package. For a private package, configure a GitHub token on the Plugins page first.'
          : '没有权限下载这个包。如果是私有包，先在插件页配置 GitHub Token。'
      }
      if (/ERR_PNPM_NO_MATCHING_VERSION|No matching version/i.test(text)) {
        return english
          ? 'No such version. Try another version or omit the version to install the latest.'
          : '这个包没有你要的版本。换一个版本号，或者不写版本号装最新版。'
      }
      if (/ERR_PNPM_PEER_DEP_ISSUES|unmet peer/i.test(text)) {
        return english
          ? 'Peer dependency versions do not match; it may break. Pick a compatible version.'
          : '这个插件依赖的其它包版本对不上，装上可能出问题。建议换一个兼容版本。'
      }
      if (/ERR_PNPM_NETWORK|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(text)) {
        return english
          ? 'Cannot reach the npm registry. Check the network or try again later.'
          : '网络连不上 npm 源。检查网络，或者稍后重试。'
      }
      if (/ERR_PNPM_TARBALL_INTEGRITY|integrity check/i.test(text)) {
        return english
          ? 'Downloaded file failed its integrity check. Try again.'
          : '下载的文件校验不通过，可能是网络传输出错。重试一次。'
      }
      if (/ERR_PNPM_UNEXPECTED_STORE|store.*corrupt/i.test(text)) {
        return english
          ? 'The local package cache is corrupt. Clear the cache and try again.'
          : '本地包缓存坏了。清一下缓存再重试。'
      }
      if (/approve-builds|build scripts/i.test(text)) {
        return english
          ? 'This plugin needs build scripts, which pnpm blocks by default. On the Plugins page choose "Allow build scripts and retry".'
          : '这个插件需要执行构建脚本，pnpm 默认拦截。到插件页点「允许构建脚本并重试」。'
      }
      if (/No authorization header/i.test(text)) {
        return english
          ? 'Missing authorization. For a private package, configure a GitHub token on the Plugins page first.'
          : '缺少授权信息。如果是私有包，先在插件页配置 GitHub Token。'
      }
      return null

    }

    /* ------------------------------------------------------ background check -- */

    let backgroundStarted = false

    function startBackgroundCheck(t) {

      if (backgroundStarted || typeof setInterval !== 'function') return

      backgroundStarted = true

      // 节流时间持久化：以前存在内存里，重启就重置，于是每次启动都会再弹一次。

      const NOTICE_KEY = 'dsh-concierge:noticeAt'

      const readNotice = () => {

        try {

          return Number(localStorage.getItem(NOTICE_KEY)) || 0

        } catch {

          return 0

        }

      }

      const writeNotice = (at) => {

        try {

          localStorage.setItem(NOTICE_KEY, String(at))

        } catch {

          /* storage unavailable */

        }

      }

      let lastNotice = readNotice()

      const tick = async () => {

        try {

          const response = await fetch(`${API}/status`, { signal: AbortSignal.timeout(30000) })

          const body = await response.json().catch(() => null)

          if (!body || !body.summary) return

          // 宿主开着自动更新时不要提示「发现新版本」：它会被自动装掉，弹了反而吵。

          if (body.auto) return

          const updatable = Number(body.summary.updatable) || 0

          if (updatable <= 0) return

          const currentBanner = bannerStore.get()
          if (currentBanner && currentBanner.kind && currentBanner.kind !== 'update') return

          if (Date.now() - lastNotice < 60 * 60 * 1000) return

          lastNotice = Date.now()

          writeNotice(lastNotice)

          bannerStore.set({

            kind: 'update',

            title: t('foundUpdates', { n: updatable }),

            detail: t('foundUpdatesDetail'),

            action: null,

          })

        } catch {

          /* offline or busy: try again next round */

        }

      }

      setTimeout(tick, 20000)

      setInterval(tick, 10 * 60 * 1000)

    }

    const zh = {

      title: '维护中心',

      subtitle: '更新应用与插件，顺便盯着聊天性能',

      kicker: '应用本体',

      check: '检查更新',

      checking: '检查中',

      auto: '自动更新',

      autoHint: '发现新版本时自动安装',

      autoLastNone: '上次自动更新：{time}，没有需要更新的插件',

      autoLastRun: '上次自动更新：{time}',

      autoLastDone: '上次自动更新：{time}，更新了 {n} 个插件',

      autoLastFailed: '失败：{list}',

      autoNeverRan: '还没跑过自动更新（开启后立即检查，之后每 30 分钟一次）',

      updateChannel: '更新通道',

      updateChannelHint: '正式版和开发版请在上面的官方「更新通道」里选。这里只补一个官方没给的：内部测试版',

      updateChannelDevelop: '内部测试版',

      updateChannelDevelopWarn: '内部测试版是官方没放出来的通道，可能随时消失，版本也可能和插件不兼容。只影响检查，装不装仍由你自己点。',

      statPlugins: '已装插件',

      statUpdates: '可更新',

      statChecked: '上次检查',

      filterAll: '全部',

      filterUpdates: '可更新',

      updateAll: '全部更新',

      plugins: '插件',

      upToDate: '最新',

      statusError: '加载失败',

      statusDisabled: '已禁用',

      statusIgnored: '已忽略',

      statusUpdate: '可更新',

      statusLocal: '本地',

      statusLatest: '已是最新',

      changelogHide: '收起更新内容',

      openHomepage: '打开主页',

      moreActions: '更多操作',

      enableToggleLabel: '{name} 启用开关',

      uninstallTitle: '卸载 {name}？',

      uninstallBody: '该插件的本地配置与缓存会被删除，之后可以从 npm 重新安装。',

      uninstallConfirm: '卸载',

      loading: '正在加载',

      update: '更新',

      updating: '更新中',

      updated: '{name} 已更新到 {version}',

      restart: '更新完成，重启 DSH 后生效',

      restartApp: '重启应用',

      restartingApp: '正在重启…',

      restartRefused: '无法重启：{reason}',

      reloadUi: '刷新界面',

      reloadHint: '重载页面与客户端插件',

      restartHint: '关闭并重新打开 DSH',

      help: '刷新与重启',

      failed: '更新失败：{error}',

      noPlugins: '这个 profile 里还没有可检查的插件',

      noUpdates: '没有可更新的插件',

      local: '本地安装',

      localNote: '本地目录或压缩包安装，不参与更新检查',

      kindRegistry: 'npm',

      kindGit: 'GitHub',

      kindLocal: '本地',

      recheck: '重新检测',

      desktopUpdate: '更新',

      desktopDownload: '去下载',

      cancel: '取消',

      desktopPhase: '桌面端更新：{phase}{percent}',

      phase_checking: '正在检查',

      phase_available: '有新版本',

      phase_downloading: '下载中',

      phase_verifying: '正在校验',

      phase_installing: '正在安装',

      phase_ready: '已就绪',

      phase_starting: '准备中',

      phase_error: '更新失败',

      githubReleases: 'GitHub',

      loadError: '读取更新状态失败：{error}',

      retry: '重试',

      justNow: '刚刚',

      minutesAgo: '{n} 分钟前',

      hoursAgo: '{n} 小时前',

      bannerTitleOk: '插件更新完成',

      bannerTitleFail: '部分插件更新失败',

      bannerHint: '重启 DSH 后生效',

      bannerHintRefresh: '刷新后生效',

      bannerDismiss: '知道了',

      bannerCount: '{n} 个插件',

      bannerFailedCount: '{n} 个失败',

      bannerUpdateTitle: '发现新版本',

      bannerPlugins: '{n} 个插件可更新',

      downloadingTitle: '正在下载更新',

      verifyingTitle: '正在校验更新',

      readyTitle: '更新已下载，准备安装',

      installingTitle: '正在安装更新',

      startingTitle: '正在启动更新',

      groupRegistry: 'npm 插件',

      groupGit: 'GitHub 插件',

      groupLocal: '本地安装',

      boostTitle: '启动加速',

      boostSwitch: 'Defender 排除项',

      boostHint: '加进 Defender 排除项，启动不再逐个扫文件',

      boostOn: '已开启，排除项已添加（{time}）',

      boostStale: '记录已过期：应用或插件目录变了，排除项需要重新应用。点一下开关即可重新添加（会弹一次 UAC）',

      boostOff: '已关闭，排除项已移除',

      boostUnknown: '还没设置过：打开开关会弹一次 UAC，确认后生效',

      boostWaiting: '等待 UAC 确认…',

      boostTimeout: '没等到提权结果：UAC 可能被取消，或系统不允许弹窗。可以稍后重试，或手动把应用目录、~/.dsh 和插件目录加入 Windows Defender 排除项。',

      perfTitle: '聊天性能',

      perfDiagTitle: '性能诊断',

      perfFps: '帧率',

      perfRows: '消息行',

      perfLongTasks: '长任务',

      perfBlocking: '阻塞',

      perfAuto: '自动降级',

      perfLong: '长对话精简',

      perfForced: '强制精简',

      perfTipsTitle: '掉帧时怎么调',

      perfTip1: '收起还卡 → 开「收起不做动画」',

      perfTip3: '接管侧边栏渲染的插件会加重掉帧',

      perfNoAnim: '收起不做动画',

      perfNoAnimHint: '去掉滑动动画，瞬间完成',

      perfHint: '帧率 5 秒平均，长任务看最近 10 秒。',

      perfPeak: '近 80 秒峰值 {ms}ms',

      perfSparkLabel: '过去 80 秒的帧耗时条形图，峰值 {ms} 毫秒',

      perfRefresh: '刷新率',

      perfRefreshHint: '默认跟随屏幕刷新率',

      perfRefreshAuto: '自动识别',

      pendingDisabled: '上次启动时有 {count} 个插件加载失败被禁用：{names}',
      pendingFailed: '上次启动时有 {count} 个插件加载失败：{names}',

      enableAll: '全部启用',
      enableAllFailed: '启用失败：{error}',
      enableAllRestart: '已全部启用，重启应用后生效',

      safetyTitle: '安全',

      lookTitle: '外观',

      lookEnabled: '外观',

      lookEnabledHint: '走官方主题 token，换肤不失效',

      lookPreference: '主题',

      lookPreferenceSystem: '跟随系统',

      lookPreferenceLight: '浅色',

      lookPreferenceDark: '深色',

      lookFont: '字号',

      lookFontSmall: '小',

      lookFontStandard: '标准',

      lookFontLarge: '大',

      lookCodeFont: '代码字体',

      lookCodeFontDefault: '默认',

      lookSkin: '皮肤',

      lookSkinGlass: '玻璃',

      lookSkinNative: '原生（纯白）',

      lookGrain: '颗粒',

      lookTransparency: '透明度',

      lookSquareWindow: '窗口直角',

      lookSquareWindowHint: '去掉窗口外框的系统圆角（DWM 画的），只影响这个窗口',

      lookEdgeGlass: '无边框窗口',

      lookEdgeGlassHint: '去掉窗口那圈 1px 边框，内容铺满窗口。方角，四角不会透出桌面',

      lookNative: '原生材质',

      lookNativeHint: '窗口透明，由 Windows 画 Acrylic；需先给 app.asar 打补丁',

      lookWall: '背景',

      lookWallPreset: '预设渐变',

      lookWallImage: '图片',

      lookWallVideo: '视频',

      lookWallVideoHint: '视频模式下自动关掉会话区模糊',

      lookWallScene: '场景（实时渲染）',

      lookWallSceneHint: '场景壁纸由 WebWallGL 实时渲染；渲染失败会自动退回静态预览图，不影响对话',

      lookWallDynamic: '动态壁纸',

      lookWallDynamicHint: '自动：开起来之后量整页帧率，保不住 45 帧就退回静态图，并记住这张壁纸不再重试。始终允许会跳过这个检查。',

      lookWallDynamicAuto: '自动（按显卡）',

      lookWallDynamicOn: '始终允许',

      lookWallDynamicOff: '始终关闭',

      wePick: '从 Wallpaper Engine 选择',
      wallPickFile: '选择本地图片 / 视频',
      wallPickHint: '支持 JPG、PNG、WebP、AVIF、GIF 和 MP4、WebM、MOV。选完立刻生效，路径会记住。',
      wallPickFailed: '拿不到文件路径：{e}',
      wallPickUnsupported: '这个格式不支持，换一张试试。',
      wallPickDone: '已设为壁纸：{name}',

      weHide: '收起 Wallpaper Engine',

      weScanning: '正在扫描壁纸库…',

      weRefresh: '刷新列表',

      weEmpty: '库里没有找到壁纸。',

      weNoLibrary: '没找到 Wallpaper Engine 的创意工坊目录。',

      wePlayable: '可播放',

      weStatic: '静态预览',

      weStaticOnly: '仅静态图',
      weAnimatedOnly: '动态·播不了',
      weDetect: '自动识别动态与静态',
      weDetectHint: '开启后隐藏这里播不了的动态壁纸。判定依据是预览图有没有多帧，可能误判。',
      weStaticImage: '静态图',

      weSceneLive: '场景 · 实时渲染',

      weActive: '使用中',

      lookWallPlaceholder: '图片或视频的完整路径 / URL（支持 Wallpaper Engine 导出的 mp4、webm）',

      lookWallApply: '应用背景',

      lookBrand: '品牌色',

      lookBrandDefault: '默认',

      lookBrandIndigo: '靛蓝',

      lookBrandViolet: '紫',

      lookBrandGreen: '绿',

      lookBrandAmber: '橙',

      lookPalette: '背景配色',

      lookPaletteHint: '整页渐变底色',

      lookPaletteDefault: '粉蓝紫（默认）',

      lookPaletteSunset: '晚霞',

      lookPaletteCustom: '自定义（三色）',

      lookHint: '默认关闭；这些设置只在玻璃皮肤下生效',

      foldersTitle: '目录与配置',

      safeModeAuto: '自动安全模式',

      safeModeAutoHint: '启动失败时自动进安全模式',

      openPlugins: '打开插件目录',

      openConfig: '打开配置',

      installGit: '从 Git 安装',

      installing: '安装中',

      installGitPlaceholder: 'GitHub 地址，例如 https://github.com/owner/repo',

      installedGit: '已安装 {spec}，重启后生效',

      sourcesTitle: 'GitHub 来源',

      sourcePlaceholder: '添加 GitHub 地址，例如 owner/repo',

      addSource: '添加',

      adding: '添加中',

      sourceEmpty: '还没有来源。添加后会持续检测这些仓库的新版本。',

      sourceLatest: '最新',

      sourceNoRelease: '没有发布版本',

      sourceInstalled: '已装',

      sourceNotInstalled: '未安装',

      sourceHasUpdate: '有更新',

      sourceInstall: '安装',

      sourceReinstall: '重新安装',

      sourceRemove: '移除',

      restartBannerTitle: '更新完成，需要重启',

      restartBannerDetail: '{name} 已更新到 {version}，重启应用后生效',

      refreshBannerTitle: '更新完成',

      refreshBannerDetail: '{name} 已更新到 {version}，刷新界面后生效',

      foundUpdates: '发现 {n} 个插件更新',

      foundUpdatesDetail: '打开 设置 → 维护中心 查看',

      uninstall: '卸载',

      confirmUninstall: '确认卸载？',

      uninstalled: '{name} 已卸载',

      installNpm: '从 npm 安装',

      installNpmPlaceholder: '包名或 包名@版本，例如 dsh-pet',

      installingNpm: '安装中',

      installedNpm: '已安装 {spec}，重启后生效',

      ignoreVersion: '忽略此版本',

      ignoredVersion: '已忽略 {version}',

      unignore: '取消忽略',

      changelog: '更新内容',

      tokenTitle: 'GitHub Token',

      tokenPlaceholder: 'ghp_… 或 github_pat_…',

      tokenReplacePlaceholder: '粘贴新的 token 以替换',

      tokenConfigured: '已配置',

      tokenMissing: '未配置',

      tokenFromEnvChip: '来自环境变量',

      tokenSavedHint: '保存在 ~/.dsh/update-center/settings.json',

      tokenSave: '保存',

      tokenClear: '清除',

      tokenSaved: 'Token 已保存',

      tokenHint: '不配 60 次/时，配了 5000 次/时',

      tokenDocWhy: '为什么要配：GitHub 对匿名请求按 IP 限流，每小时 60 次；带 token 是每小时 5000 次（按账号）。几条来源就能把匿名额度用完。',

      tokenDocHow: '怎么申请：打开下面的页面，',

      tokenLinkFine: '细粒度 token（推荐）',

      tokenLinkClassic: '经典 token',

      tokenDocHow2: 'Repository access 选 Public repositories (read-only)，权限一个都不勾（经典 token 的 Scopes 也不勾）。生成后只显示一次，当场复制。',

      tokenDocWhere: '插件从哪里读：环境变量 GITHUB_TOKEN → GH_TOKEN → 本机 ~/.dsh/update-center/settings.json，环境变量优先。保存后立即生效。',

      tokenFromEnv: '已从环境变量读取 GITHUB_TOKEN，这里的输入会被环境变量覆盖。',
      accessTitle: '访问',
      accessHint: '查看 dsh-concierge 用到的网络线路，并选择 npm 镜像的切换方式。自动模式会先探测，把最快且可达的镜像排在前面；手动模式由你指定优先使用的镜像。当前镜像不可用时会依次尝试其余大厂镜像。',
      accessModeLabel: '切换方式',
      accessModeAuto: '自动',
      accessModeManual: '手动',
      accessRegistryLabel: 'npm 镜像',
      accessRegistry_npmjs: 'npm 官方',
      accessRegistry_aliyun: '阿里云 npmmirror',
      accessRegistry_tencent: '腾讯云',
      accessRegistry_huawei: '华为云',
      accessCurrent: '当前',
      accessEffective: '当前生效',
      accessEffectiveNone: '没有可用镜像',
      accessReprobe: '重新检测',
      accessProbing: '检测中…',
      accessReachable: '可达',
      accessUnreachable: '不可达',
      accessUntested: '未检测',
      accessGithubTitle: 'GitHub 官方 API',
      accessGithubRate: '配额 {remaining}/{limit}',
      accessGithubAlwaysOfficial: 'GitHub 只直连官方 api.github.com，不使用镜像或第三方加速。',
      accessScopeNote: '自动/手动切换作用于 dsh-concierge 的插件版本检查、安装与更新；DSH 插件管理器同样配置了这四家 npm 镜像依次回退。其他插件市场使用各自的设置。',

      safeModeHint: '快捷方式指向 safe-launch.cmd',

      openSafeFolder: '打开目录',

      guideButton: '步骤',

      guideTitle: '安装步骤',

      guideLoading: '读取中…',

      guideEmpty: '没有找到安装步骤，去仓库看说明',

      guideReadme: '打开仓库',

      perfAutoHint: '帧率低时自动精简动画，回升再恢复（会来回切换）',

      perfLongHint: '超过 60 行时关掉聊天动画',

      perfForcedHint: '始终精简，不看帧率',

      typerEnabledHint: '流式文字逐字显示',

      tabUpdate: '更新',

      pendingTitle: '待更新',

      updateSettings: '更新设置',

      startupTitle: '启动',

      autostartTitle: '开机自启动',

      autostartHint: '登录 Windows 后自动打开 DeepSeek Harness（只登记当前桌面应用，随时可以在这里关掉）。',

      autostartUnsupported: '仅 Windows 桌面应用支持',

      maintenanceTitle: '刷新与重启',

      tabPlugins: '插件',

      tabLook: '外观',
    tabPrompts: '记忆',
    tabImage: '生图',
      promptsPromptTitle: '自定义提示词',
      promptsPromptHint: '每轮注入。写在这里的内容会随每条消息一起交给模型。',
      promptsTemplatesTitle: '提示词模板',
      promptsTemplatesHint: '内置的常用写法。点「添加」复制成你自己的条目，之后随便改、随便删，模板本身不会变。',
      promptsTemplatesEmpty: '没有可用模板',
      promptsTemplateAdd: '添加',
      promptsTemplateAdding: '添加中…',
      promptsTemplateInstalled: '已添加',
      promptsTemplateAdded: '已添加「{name}」',
      promptsTemplateAlready: '「{name}」之前就添加过了，没有重复添加',
      autoMemoryTitle: '自动记忆',
      autoMemoryHint: '对话静默 {n} 分钟后，把其中值得长期保留的内容整理进知识库。原文另外存一份，随时能追。',
      autoMemoryOn: '已开启',

      autoMemoryBlocked: '总开关关着',
      autoMemoryOff: '已关闭',
      autoMemoryToggle: '自动整理对话内容',
      autoMemoryNoModel: '还没选蒸馏用的模型。在上面选一个已经连上的，或者切到「自己填一个接口」。',
      autoMemoryNever: '还没运行过。',
      autoMemoryPending: '{n} 个会话正在等静默，满 {m} 分钟就整理一次。',
      autoMemoryIdle: '当前没有会话在等静默 —— 聊几句就会开始计时。',
      autoMemoryLast: '上次运行：{at}　{result}',
      autoMemoryWhere: '原文归档在：{dir}',
      autoMemoryModelTitle: '蒸馏用哪个模型',
      autoMemoryViaLlm: '用已经连上的模型（推荐）',
      autoMemoryViaApi: '自己填一个接口',
      autoMemoryPickModel: '模型',
      autoMemoryPickPlaceholder: '— 还没选 —',
      autoMemoryModelHint: '这里只列 DSH 已经连上的模型。想用别家的服务，先去 DSH 的模型设置里加，加完这里自动出现。',
      autoMemoryNoModels: '没列出任何模型。先去 DSH 的模型设置里配一个能对话的模型。',
      autoMemoryDiag: '为什么是空的：',
      autoMemoryRetryModels: '重新读取',
      autoMemoryBaseUrl: '接口地址',
      autoMemoryModelName: '模型名',
      autoMemoryKey: '密钥',
      autoMemoryKeySaved: '已保存（不显示）',
      autoMemoryKeyHint: '密钥留空就沿用已存的那把。地址要填完整的对话地址，例如 .../v1/chat/completions。',
      autoMemorySave: '保存',
      autoMemorySaving: '保存中…',
      autoMemorySaved: '已保存',
      imgReady: '已配置',
    imgPickNone: '— 选一个 —',
    imgSaveDir: '保存目录',
    imgSaveDirPlaceholder: '留空就用默认目录',
    imgModelsFetch: '获取',
    imgModelsFetching: '获取中…',
    imgModelsFound: '拉到 {n} 个模型',
    imgModelsEmpty: '这个地址没有返回模型，直接手填吧',
    imgModelPlaceholder: '先填地址和密钥，点「获取」',
    imgPickCustom: '自定义…',
    imgTitle: '生图',
      imgHint: '配一个 OpenAI 兼容的生图接口。地址填到 /v1 就行，后面那段 /images/generations 会自动补上；填完整地址也认。配好之后，在对话里让模型画图，它会自己调工具出图。',
      imgEnabled: '启用生图',
      imgEnabledHint: '打开后注册 generate_image 工具；关掉之后模型调不到，不会白跑一轮。',
      imgBaseUrl: '接口地址',
      imgModel: '模型',
      imgKey: '密钥',
      imgKeyPlaceholder: '粘贴生图服务的 API Key',
      imgSize: '默认尺寸',
      imgSaved: '已保存',
      imgTest: '试一张',
      imgTesting: '生成中…',
      imgTestOk: '接口通了，图已生成',
      imgPreviewAt: '图片已存到：{p}',
      imgHowTo: '怎么用：在对话里直接说「画一张…」或「生成一张动图」。模型会调用 generate_image 出图，图片显示在对话里并存进 DSH 附件库，翻旧会话也还在。动图（GIF）由生图模型直接生成，不用本地拼帧。',
      imgQuality: '画质',
      imgQualityAuto: '自动（接口默认）',
      imgQualityLow: '低',
      imgQualityMedium: '中',
      imgQualityHigh: '高',
      imgHistoryTitle: '最近生成',
      imgHistoryEmpty: '还没有生成记录',
      imgHistoryClear: '清空记录',
      imgHistoryClearConfirm: '清空后，最近生成列表会变空。',
      imgHistoryClearTitle: '清空生成记录',
      imgHistoryClearLocal: '同时删除本地图片文件',
      imgHistoryClearLocalHint: '不勾选则只清空记录，图片文件保留在本地。',
      imgHistoryClearing: '正在清空…',
      imgHistoryClearedFiles: '已清空生成记录，删除了 {n} 个本地文件。',
      imgHistoryClearedKeep: '已清空生成记录，本地图片文件保留。',
      imgHistoryClearedFailed: '已清空生成记录，但有 {n} 个本地文件没删掉。',
      imgHistoryDeleteOne: '删除这条记录',
      imgHistoryItemDeleteTitle: '删除生成记录',
      imgHistoryItemDeleteConfirm: '删除后，这条记录会从「最近生成」里消失。',
      imgHistoryItemDeleteLocalHint: '不勾选则只删除记录，图片文件保留在本地。',
      imgHistoryItemDeleting: '正在删除…',
      imgHistoryItemDeleteAction: '删除',
      imgHistoryItemDeletedFiles: '已删除这条生成记录，删除了 {n} 个本地文件。',
      imgHistoryItemDeletedKeep: '已删除这条生成记录，本地图片文件保留。',
      imgHistoryItemDeleteFailed: '已删除这条生成记录，但有 {n} 个本地文件没删掉。',
      imgHistoryRefs: '{n} 张参考图',
      imgHistoryMore: '显示更多',
      imgGenerating: '正在生成，请稍等…',
      imgPreviewAtMs: '图片已存到：{p}（用时 {ms} 秒）',
      imgGifBadge: 'GIF',
      imgTestGif: '试一张时出 GIF 动图',
      promptsMemoryTitle: '全局记忆',
      promptsMemoryHint: '每轮注入。放长期有效的偏好、事实和约定，越短越好。',
      promptsCount: '{n} 条',
      promptsEmpty: '还没有内容',
      promptsEmptyHint: '点下面的「新建」加一条。',
      promptsNew: '新建',
      promptsUntitled: '未命名',
      promptsEdit: '编辑',
      promptsDelete: '删除',
      promptsSave: '保存',
      promptsSaving: '保存中…',
      promptsSaved: '已保存',
      promptsDeleting: '删除中…',
      promptsDeleted: '已删除',
      promptsDeleteTitle: '删除这一条？',
      promptsDeleteBody: '「{name}」将被删除，无法撤销。',
      promptsName: '名字',
      promptsNamePlaceholder: '例如：代码风格',
      promptsNameRequired: '名字不能为空。',
      promptsText: '正文',
      promptsTextPlaceholder: '写提示词正文…',
      promptsEnabled: '启用',
      promptsRetry: '重试',
      promptsLoadFailed: '加载失败：{error}',
      promptsExport: "导出",
      promptsImport: "导入",
      promptsExportTitle: "导出为 JSON",
      promptsImportTitle: "从 JSON 导入",
      promptsXferHint: "一段 JSON：导出时可以复制走做备份；导入时把它粘回来，按 id 或同名条目替换。",
      promptsXferPlaceholder: "粘贴 JSON 数组…",
      promptsXferCopy: "复制",
      promptsXferCopied: "已复制",
      promptsXferCopyFail: "复制失败，请手动选中文本复制",
      promptsXferRun: "开始导入",
      promptsXferImportDone: "已导入 {total} 条（新增 {added}，替换 {replaced}）",
      promptsXferEmpty: "还没有条目，先新建一条再导出",
      promptsXferBad: "这段文本不是合法的条目数组",
      promptsMoveUp: "上移",
      promptsMoveDown: "下移",
      promptsScope: "注入范围",
      promptsScopeAlways: "每轮注入",
      promptsScopeManual: "仅手动",
      promptsScopeHint: "「仅手动」的条目不会每轮注入，只在你需要时用。",
      promptsVarsHint: "正文里可以用 {{date}}、{{time}}、{{weekday}}、{{datetime}}，注入时换成当前时间。",
      kbView: "查看",
      kbChunkCount: "{n} 块",
      kbChunkNo: "第 {n} 块",
      kbChunkChars: "{n} 字",
      kbChunksHint: "这些就是检索时真正参与匹配的块。",
      kbSave: "保存并重新切块",
      kbSaving: "保存中…",
      kbSavedReindex: "已保存，重新切成 {n} 块；索引要重建一次才会生效",
      kbSavedIndexed: "已保存，重新切成 {n} 块，并已更新索引",
      idxClear: "清空索引",
      idxClearing: "清空中…",
      idxClearTitle: "清空索引？",
      idxClearBody: "只删向量，知识库文档都还在，之后可以随时重建索引。",
      idxCleared: "已清空 {n} 个向量",
      autoMemoryTimingTitle: "静默阈值（分钟）与每段轮数",
      autoMemoryIdleLabel: "静默分钟数",
      autoMemoryTurnsLabel: "每段最多轮数",
      autoMemoryTimingHint: "前者是「多久没说话算一段聊完」，后者是单次蒸馏最多读多少轮。",
      autoMemoryRunNow: "立即整理一次",
      autoMemoryRunning: "整理中…",
      autoMemoryRan: "已整理 {n} 个会话",
      autoMemoryRunFailed: "整理失败（{n} 个会话）",
      tabCrashedTitle: "这个页面出错了",
      tabCrashedBody: "可以尝试刷新界面或重启应用；仍然出错就截图反馈。",
      injectTitle: "注入预览",
      injectHint: "每轮真正会拼进系统提示词的文本，以及它占了多少预算。",
      injectRatio: "占 {pct}%",
      injectChars: "合计",
      injectCharsValue: "{n} / {budget} 字",
      injectPrompts: "提示词",
      injectMemory: "长期记忆",
      injectGroupValue: "{n} 条 · {chars} 字",
      injectKbMax: "知识库单次上限",
      injectPreviewShow: "展开完整文本",
      injectEmpty: "当前没有启用的提示词或记忆，每轮不会注入任何内容。",
      healthTitle: "数据体检",
      healthHint: "这些 JSON 文件坏掉时界面只会显示空，这里能分清到底是空的还是读坏了。",
      healthDir: "数据目录",
      healthLast: "上次成功",
      healthIssues: "最近的问题",
      healthClean: "最近没有记录到问题。",
      healthFileOk: "{n} 字节，能正常解析",
      healthFileOkShort: "正常",
      healthFileMissing: "文件还不存在",
      healthFileMissingShort: "未生成",
      healthFileBroken: "读不出来",
      kbFromFile: "从文件读取",
      kbFileHint: "读纯文本类文件（.txt / .md / .json 等）填进正文，之后照常上传。",
      kbFileRead: "已读取 {n}",
      kbFileUnsupported: "这个环境读不了文件内容，请把正文复制粘贴进来",
      kbTitle: '知识库',
      kbHint: '粘贴的文档会被切块索引，回答时按需检索，不占每轮上下文。',
      kbCount: '{n} 篇',
      kbEmpty: '知识库还是空的',
      kbEmptyHint: '上传一篇文档就能开始检索。',
      kbNew: '上传文档',
      kbUpload: '上传',
      kbUploading: '上传中…',
      kbUploaded: '已上传',
      kbDocTitle: '标题',
      kbDocTitlePlaceholder: '文档标题',
      kbDocText: '正文',
      kbDocTextPlaceholder: '把要入库的文本粘贴到这里…',
      kbNeedInput: '标题和正文都要填。',
      kbChunks: '{n} 块',
      kbIndexed: '已索引',
      kbNotIndexed: '未索引',
      idxTitle: '索引',
      idxHint: '配置 embedding 服务后重建索引，下面的检索测试用的就是这份索引。',
      idxEndpoint: '地址',
      idxModel: '模型',
      idxKey: '密钥',
      idxKeyPlaceholder: '填新的密钥',
      idxKeySaved: '已保存（不回显）',
      idxKeyHint: '已保存的密钥不会回显；留空保存表示不修改。',
      idxSave: '保存配置',
      idxSaving: '保存中…',
      idxSaved: '配置已保存',
      idxTest: '测试连接',
      idxTesting: '测试中…',
      idxTestOk: '连接成功 · {dim} 维 · {ms} ms',
      idxTestFail: '连接失败：{error}',
      idxStatusTitle: '索引状态',
      idxChunks: '块数',
      idxDocs: '文档',
      idxDocsFull: '{b} 篇全部已索引',
      idxDocsMissing: '{a} / {b} 篇已索引，缺 {n} 篇',
      idxAutoQueued: '缺的文档会自动补进索引，不用手动点重建。补完刷新即可。',
      idxAutoRunning: '正在后台补索引…',
      idxAutoFailed: '上次自动补索引失败：{e}。可以先点「重建索引」全量来一次。',
      idxModelInUse: '模型',
      idxDim: '维度',
      idxUpdated: '上次更新',
      idxNever: '尚未建立',
      idxBuild: '重建索引',
      idxBuilding: '重建中…',
      idxBuildDone: '已重建 · {chunks} 块 · {ms} ms',
      searchTitle: '检索测试',
      searchPlaceholder: '输入要检索的问题…',
      searchAction: '检索',
      searchSearching: '检索中…',
      searchNoHits: '没有命中',
      searchKeywordFallback: '本次是关键词匹配',
      searchNeedsRebuild: '索引与当前 embedding 配置不一致，需要重建索引',
      searchScore: '相似度 {score}',

      tabPerf: '性能',

      featuresTitle: '功能开关',

      featuresIntro: '三个功能各有一个总开关，默认全关。关掉之后是真的停：不注入、不检索、不挂样式、不跑定时器，不只是界面上藏起来。改完立刻生效，不用重启。',

      featuresLook: '外观',

      featuresLookHint: '玻璃皮肤、壁纸、主题、字号、圆角窗口。关掉后样式表撤掉、壁纸层从页面移除。',

      featuresPrompts: '记忆',

      featuresPromptsHint: '把提示词和长期记忆拼进系统提示词、按提问检索知识库、让模型自己写记忆、自动整理对话。关掉后这些全部停止，连对话归档也不写。',

      featuresPerf: '性能',

      featuresPerfHint: '帧率面板、降级模式、收起动画优化。关掉后不采样、不降级、不观察长任务。',

      featuresSaved: '已保存，立刻生效',

      featureMasterTitle: '这个功能的总开关',

      featureMasterOffHint: '总开关关着：下面这些设置现在都不生效，改了也不会起作用。打开上面的开关才会真正启用。',


      tabAbout: '关于',

      aboutTitle: '关于',

      aboutIntro: '维护中心（dsh-concierge）是 DeepSeek Harness 的插件：检查应用与插件更新、管理已装插件、盯聊天性能。',

      aboutRepo: 'GitHub 仓库',

      changelogTitle: '更新日志',

      changelogCount: '{n} 条',

      changelogHintCount: '最近 3 版 · 展开全部 {n} 版',

      logAdded: '新增',

      logChanged: '变更',

      logFixed: '修复',

      logRemoved: '删除',

      aboutDesignTitle: '功能介绍',

      aboutDesignHint: '点开查看',

      aboutDesignUpdateTitle: '更新',

      aboutDesignUpdate1: '检查应用与插件的可用更新，一键全部更新',

      aboutDesignUpdate2: '支持自动更新、回滚到旧版本',

      aboutDesignPluginTitle: '插件',

      aboutDesignPlugin1: '插件列表：搜索、只看有更新、启用 / 禁用',

      aboutDesignPlugin2: '每行可更新、回滚、卸载、忽略、查看更新日志',

      aboutDesignInstallTitle: '安装来源',

      aboutDesignInstall1: 'GitHub 来源、从 npm 安装、GitHub Token、插件与配置目录',

      aboutDesignLookTitle: '外观',

      aboutDesignLook1: '皮肤：玻璃（预模糊）/ 原生（官方纯色底）',

      aboutDesignLook2: '主题、品牌色、字号、代码字体、透明度、颗粒、窗口直角、背景',

      aboutDesignLook3: '打字机：逐字显示、流式节流、速度',

      aboutDesignPerfTitle2: '性能',

      aboutDesignPerf4: '启动加速（Defender 排除项）、聊天性能开关、刷新率',

      aboutDesignAboutTitle: '关于',

      aboutDesignAbout1: '版本信息、仓库链接、更新日志',

      changelogCollapse: '收起',

      changelogExpandAll: '展开全部 {n} 版',

      changelogEmpty: '还没有更新日志',

      searchPlugins: '查找插件：名称或标题',

      typerTitle: '打字机',

      typerEnabled: '逐字显示',

      typerThrottle: '流式节流',

      typerThrottleHint: '每 33ms 提交一次渲染',

      typerSpeed: '速度',

      typerHint: '只作用于流式输出的那段文字。',

      rollback: '回退',

      enable: '启用',

      disable: '禁用',

      enabledNotice: '{name} 已启用',

      disabledNotice: '{name} 已禁用，重启后生效',

      versionsTitle: '可用版本',

      current: '当前',

      incompatible: '不兼容',

      deprecated: '已废弃',

      installVersion: '安装',

      rolledBack: '{name} 已切换到 {version}',

    }

    const en = {

      title: 'Update center',

      subtitle: 'App and installed plugin versions, with one-step updates',

      kicker: 'Application',

      check: 'Check',

      checking: 'Checking',

      auto: 'Auto-update',

      autoHint: 'Install new versions after a check',

      autoLastNone: 'Last auto-update: {time}, nothing to update',

      autoLastRun: 'Last auto-update: {time}',

      autoLastDone: 'Last auto-update: {time}, {n} plugin(s) updated',

      autoLastFailed: 'failed: {list}',

      autoNeverRan: 'Auto-update has not run yet (starts immediately when enabled, then every 30 minutes)',

      updateChannel: 'Update channel',

      updateChannelHint: 'Pick stable or nightly in the official channel setting above. This adds the one the official switch does not offer: internal builds',

      updateChannelDevelop: 'Internal builds',

      updateChannelDevelopWarn: 'develop is an unreleased channel: it can disappear and its builds may not work with your plugins. This only changes what gets checked; installing is still your call.',

      statPlugins: 'Plugins',

      statUpdates: 'Updatable',

      statChecked: 'Last check',

      filterAll: 'All',

      filterUpdates: 'Updatable',

      updateAll: 'Update all',

      plugins: 'Plugins',

      upToDate: 'Current',

      statusError: 'Failed to load',

      statusDisabled: 'Disabled',

      statusIgnored: 'Ignored',

      statusUpdate: 'Update available',

      statusLocal: 'Local',

      statusLatest: 'Up to date',

      changelogHide: 'Hide changelog',

      openHomepage: 'Open homepage',

      moreActions: 'More actions',

      enableToggleLabel: 'Enable switch for {name}',

      uninstallTitle: 'Uninstall {name}?',

      uninstallBody: 'The plugin local configuration and cache will be deleted. You can reinstall it from npm afterwards.',

      uninstallConfirm: 'Uninstall',

      loading: 'Loading',

      update: 'Update',

      updating: 'Updating',

      updated: '{name} updated to {version}',

      restart: 'Update applied. Restart DSH to load it.',

      restartApp: 'Restart app',

      restartingApp: 'Restarting…',

      restartRefused: 'Could not restart: {reason}',

      reloadUi: 'Reload UI',

      reloadHint: 'Reload the page and client plugins',

      restartHint: 'Close and reopen DSH',

      help: 'Reload & restart',

      failed: 'Update failed: {error}',

      noPlugins: 'No plugins to check in this profile',

      noUpdates: 'Nothing to update',

      local: 'Local',

      localNote: 'Installed from a local path or tarball; not checked',

      kindRegistry: 'npm',

      kindGit: 'GitHub',

      kindLocal: 'Local',

      recheck: 'Check again',

      desktopUpdate: 'Update',

      desktopDownload: 'Download',

      cancel: 'Cancel',

      desktopPhase: 'Desktop updater: {phase}{percent}',

      phase_checking: 'Checking',

      phase_available: 'Update available',

      phase_downloading: 'Downloading',

      phase_verifying: 'Verifying',

      phase_installing: 'Installing',

      phase_ready: 'Ready',

      phase_starting: 'Starting',

      phase_error: 'Update failed',

      githubReleases: 'GitHub',

      loadError: 'Could not read update status: {error}',

      retry: 'Retry',

      justNow: 'just now',

      minutesAgo: '{n} min ago',

      hoursAgo: '{n} h ago',

      bannerTitleOk: 'Plugin updates installed',

      bannerTitleFail: 'Some plugin updates failed',

      bannerHint: 'Restart DSH to load them',

      bannerHintRefresh: 'Refresh to load them',

      bannerDismiss: 'Got it',

      bannerCount: '{n} plugins',

      bannerFailedCount: '{n} failed',

      bannerUpdateTitle: 'Update available',

      bannerPlugins: '{n} plugins can update',

      downloadingTitle: 'Downloading update',

      verifyingTitle: 'Verifying update',

      readyTitle: 'Update downloaded, preparing to install',

      installingTitle: 'Installing update',

      startingTitle: 'Starting update',

      groupRegistry: 'npm plugins',

      groupGit: 'GitHub plugins',

      groupLocal: 'Local installs',

      boostTitle: 'Startup boost',

      boostSwitch: 'Defender exclusions',

      boostHint: 'Add DSH to the Defender exclusions',

      boostOn: 'On — exclusions added ({time})',

      boostStale: 'Stale: the app or plugin folder moved; exclusions need to be re-applied. Toggle the switch to re-add them (one UAC prompt)',

      boostOff: 'Off — exclusions removed',

      boostUnknown: 'Not set yet: turning it on shows one UAC prompt',

      boostWaiting: 'Waiting for the UAC prompt…',

      boostTimeout: 'No result from the elevation prompt: UAC was probably cancelled. You can run fix_startup_speed.cmd by hand instead.',

      perfTitle: 'Chat performance',

      perfDiagTitle: 'Performance diagnostics',

      perfFps: 'FPS',

      perfRows: 'Rows',

      perfLongTasks: 'Long tasks',

      perfBlocking: 'Blocked',

      perfAuto: 'Auto degrade',

      perfLong: 'Long-chat lite',

      perfForced: 'Force lite',

      perfTipsTitle: 'When it still stutters',

      perfTip1: 'Still stutters → turn on "No collapse animation"',

      perfTip3: 'Sidebar-takeover plugins make it worse',

      perfNoAnim: 'No collapse animation',

      perfNoAnimHint: 'Drop the slide, collapse instantly',

      perfHint: 'FPS is a 5s average; long tasks cover 10s.',

      perfPeak: '80s peak {ms}ms',

      perfSparkLabel: 'Frame-time bars for the last 80 seconds; peak {ms} milliseconds.',

      perfRefresh: 'Refresh rate',

      perfRefreshHint: 'Follows the display refresh by default',

      perfRefreshAuto: 'Auto detect',

      pendingDisabled: '{count} plugin(s) failed to load after the last start and were disabled: {names}',
      pendingFailed: '{count} plugin(s) failed to load after the last start: {names}',

      enableAll: 'Enable all',
      enableAllFailed: 'Could not enable: {error}',
      enableAllRestart: 'All enabled; restart the app to apply',

      safetyTitle: 'Safety',

      lookTitle: 'Appearance',

      lookEnabled: 'Appearance',

      lookEnabledHint: 'Native theme tokens, survives updates',

      lookPreference: 'Theme',

      lookPreferenceSystem: 'System',

      lookPreferenceLight: 'Light',

      lookPreferenceDark: 'Dark',

      lookFont: 'Text size',

      lookFontSmall: 'Small',

      lookFontStandard: 'Standard',

      lookFontLarge: 'Large',

      lookCodeFont: 'Code font',

      lookCodeFontDefault: 'Default',

      lookSkin: 'Skin',

      lookSkinGlass: 'Glass',

      lookSkinNative: 'Native (plain white)',

      lookGrain: 'Grain',

      lookTransparency: 'Transparency',

      lookSquareWindow: 'Square window',

      lookSquareWindowHint: 'Drops the Windows 11 corner rounding on this window frame',

      lookEdgeGlass: 'Borderless window',

      lookEdgeGlassHint: 'Drops the 1px window frame so the content fills the window. Square corners, so nothing shows through',

      lookNative: 'Native material',

      lookNativeHint: 'Transparent window, Acrylic drawn by Windows (needs the asar patch)',

      lookWall: 'Background',

      lookWallPreset: 'Preset gradient',

      lookWallImage: 'Image',

      lookWallVideo: 'Video',

      lookWallVideoHint: 'Chat blur stays off in video mode',

      lookWallScene: 'Scene (live render)',

      lookWallSceneHint: 'Scene wallpapers are rendered live by WebWallGL. If rendering fails it falls back to the static preview and chat is unaffected.',

      lookWallDynamic: 'Animated wallpapers',

      lookWallDynamicHint: 'Auto: measures the page frame rate after it starts and falls back to a still image below 45 frames, remembering that wallpaper. Always allow skips the check.',

      lookWallDynamicAuto: 'Auto (by graphics)',

      lookWallDynamicOn: 'Always allow',

      lookWallDynamicOff: 'Always off',

      wePick: 'Pick from Wallpaper Engine',
      wallPickFile: 'Pick a local image / video',
      wallPickHint: 'JPG, PNG, WebP, AVIF, GIF, MP4, WebM, MOV. Applies right away and the path is remembered.',
      wallPickFailed: 'Could not read the file path: {e}',
      wallPickUnsupported: 'That format is not supported.',
      wallPickDone: 'Wallpaper set: {name}',

      weHide: 'Hide Wallpaper Engine',

      weScanning: 'Scanning the wallpaper library...',

      weRefresh: 'Refresh list',

      weEmpty: 'No wallpapers found in the library.',

      weNoLibrary: 'Wallpaper Engine workshop folder not found.',

      wePlayable: 'Playable',

      weStatic: 'Static preview',

      weStaticOnly: 'Static image only',
      weAnimatedOnly: 'Animated, cannot play',
      weDetect: 'Detect animated wallpapers',
      weDetectHint: 'Hide wallpapers that animate and cannot play here. Judged from whether the preview has multiple frames, which can be wrong.',
      weStaticImage: 'Static image',

      weSceneLive: 'Scene · live render',

      weActive: 'In use',

      lookWallPlaceholder: 'Full path or URL of an image/video (mp4, webm exported from Wallpaper Engine work)',

      lookWallApply: 'Apply background',

      lookBrand: 'Brand color',

      lookBrandDefault: 'Default',

      lookBrandIndigo: 'Indigo',

      lookBrandViolet: 'Violet',

      lookBrandGreen: 'Green',

      lookBrandAmber: 'Amber',

      lookPalette: 'Background palette',

      lookPaletteHint: 'Gradient of the whole page',

      lookPaletteDefault: 'Blush blue (default)',

      lookPaletteSunset: 'Sunset',

      lookPaletteCustom: 'Custom (3 colours)',

      lookHint: 'Off by default; these settings apply to the Glass skin only',

      foldersTitle: 'Folders',

      safeModeAuto: 'Automatic safe mode',

      safeModeAutoHint: 'Safe mode if a start fails',

      openPlugins: 'Open plugins folder',

      openConfig: 'Open config',

      installGit: 'Install from Git',

      installing: 'Installing',

      installGitPlaceholder: 'GitHub URL, e.g. https://github.com/owner/repo',

      installedGit: 'Installed {spec}; takes effect after a restart',

      sourcesTitle: 'GitHub sources',

      sourcePlaceholder: 'Add a GitHub repo, e.g. owner/repo',

      addSource: 'Add',

      adding: 'Adding',

      sourceEmpty: 'No sources yet. Added repos are checked for new releases continuously.',

      sourceLatest: 'latest',

      sourceNoRelease: 'no release',

      sourceInstalled: 'installed',

      sourceNotInstalled: 'not installed',

      sourceHasUpdate: 'update',

      sourceInstall: 'Install',

      sourceReinstall: 'Reinstall',

      sourceRemove: 'Remove',

      restartBannerTitle: 'Update finished — restart required',

      restartBannerDetail: '{name} updated to {version}; restart to apply',

      refreshBannerTitle: 'Update finished',

      refreshBannerDetail: '{name} updated to {version}; reload the UI to apply',

      foundUpdates: '{n} plugin update(s) available',

      foundUpdatesDetail: 'Open Settings → Maintenance center to review',

      uninstall: 'Uninstall',

      confirmUninstall: 'Confirm uninstall?',

      uninstalled: '{name} uninstalled',

      installNpm: 'Install from npm',

      installNpmPlaceholder: 'Package name or name@version, e.g. dsh-pet',

      installingNpm: 'Installing',

      installedNpm: 'Installed {spec}; takes effect after a restart',

      ignoreVersion: 'Ignore this version',

      ignoredVersion: 'Ignored {version}',

      unignore: 'Unignore',

      changelog: "What's new",

      tokenTitle: 'GitHub token',

      tokenPlaceholder: 'ghp_… or github_pat_…',

      tokenReplacePlaceholder: 'Paste a new token to replace it',

      tokenConfigured: 'Configured',

      tokenMissing: 'Not configured',

      tokenFromEnvChip: 'From environment',

      tokenSavedHint: 'Stored in ~/.dsh/update-center/settings.json',

      tokenSave: 'Save',

      tokenClear: 'Clear',

      tokenSaved: 'Token saved',

      tokenHint: '60/h without, 5,000/h with',

      tokenDocWhy: 'Why: GitHub rate-limits anonymous requests to 60/hour per IP; with a token it is 5,000/hour per account. A few sources exhaust the anonymous budget.',

      tokenDocHow: 'How to get one: open one of these,',

      tokenLinkFine: 'Fine-grained token (recommended)',

      tokenLinkClassic: 'Classic token',

      tokenDocHow2: 'Repository access → Public repositories (read-only), no permissions (classic: no scopes). It is shown only once, copy it then.',

      tokenDocWhere: 'Where it is read from: GITHUB_TOKEN → GH_TOKEN → ~/.dsh/update-center/settings.json; the environment wins. Saving applies immediately.',

      tokenFromEnv: 'GITHUB_TOKEN is set in the environment; it overrides this field.',
      accessTitle: 'Access',
      accessHint: 'Network routes used by dsh-concierge, and how the npm mirror is chosen. Auto probes first and puts the fastest reachable mirror first; Manual puts your selected mirror first. If it is unreachable, the other big-vendor mirrors are tried in turn.',
      accessModeLabel: 'Switch mode',
      accessModeAuto: 'Auto',
      accessModeManual: 'Manual',
      accessRegistryLabel: 'npm mirror',
      accessRegistry_npmjs: 'npm official',
      accessRegistry_aliyun: 'Alibaba Cloud npmmirror',
      accessRegistry_tencent: 'Tencent Cloud',
      accessRegistry_huawei: 'Huawei Cloud',
      accessCurrent: 'Current',
      accessEffective: 'Active',
      accessEffectiveNone: 'No reachable mirror',
      accessReprobe: 'Probe again',
      accessProbing: 'Probing…',
      accessReachable: 'Reachable',
      accessUnreachable: 'Unreachable',
      accessUntested: 'Not probed',
      accessGithubTitle: 'GitHub official API',
      accessGithubRate: 'Quota {remaining}/{limit}',
      accessGithubAlwaysOfficial: 'GitHub is only reached through the official api.github.com; no mirrors or third-party proxies are used.',
      accessScopeNote: 'Auto/Manual applies to dsh-concierge plugin version checks, installs and updates; DSH\'s plugin manager is likewise configured to fall back across these four npm registries. Other marketplaces keep their own settings.',

      safeModeHint: 'Shortcut → safe-launch.cmd',

      openSafeFolder: 'Open folder',

      guideButton: 'Steps',

      guideTitle: 'Install steps',

      guideLoading: 'Loading…',

      guideEmpty: 'No steps found; open the repository for instructions',

      guideReadme: 'Open repo',

      perfAutoHint: 'Trim animations when FPS drops, restore when it recovers (toggles)',

      perfLongHint: 'Above 60 rows: chat animations off',

      perfForcedHint: 'Always lite, ignore FPS',

      typerEnabledHint: 'Reveal streaming text gradually',

      tabUpdate: 'Update',

      pendingTitle: 'Pending updates',

      updateSettings: 'Update settings',

      startupTitle: 'Startup',

      autostartTitle: 'Launch at sign-in',

      autostartHint: 'Open DeepSeek Harness automatically after signing in to Windows. Registers only this desktop app; turn it off here anytime.',

      autostartUnsupported: 'Windows desktop app only',

      maintenanceTitle: 'Reload and restart',

      tabPlugins: 'Plugins',

      tabLook: 'Appearance',
    tabPrompts: 'Memory',
    tabImage: 'Images',
      promptsPromptTitle: 'Custom prompts',
      promptsPromptHint: 'Injected every turn. Anything here is sent along with each message.',
      promptsTemplatesTitle: 'Prompt templates',
      promptsTemplatesHint: 'Common starting points. Add one to copy it into your own list — edit or delete it freely, the template itself stays unchanged.',
      promptsTemplatesEmpty: 'No templates available',
      promptsTemplateAdd: 'Add',
      promptsTemplateAdding: 'Adding…',
      promptsTemplateInstalled: 'Added',
      promptsTemplateAdded: 'Added “{name}”',
      promptsTemplateAlready: '“{name}” was already added; nothing was duplicated',
      autoMemoryTitle: 'Automatic memory',
      autoMemoryHint: 'After {n} minutes of quiet, whatever a conversation settled is filed into the knowledge base. The full transcript is kept separately.',
      autoMemoryOn: 'On',

      autoMemoryBlocked: 'Master off',
      autoMemoryOff: 'Off',
      autoMemoryToggle: 'File conversations automatically',
      autoMemoryNoModel: 'No model is selected for distilling yet. Pick one above, or switch to your own endpoint.',
      autoMemoryNever: 'Has not run yet.',
      autoMemoryPending: '{n} sessions are waiting out their quiet period; each is filed after {m} minutes.',
      autoMemoryIdle: 'No session is waiting right now — say something and the clock starts.',
      autoMemoryLast: 'Last run: {at}  {result}',
      autoMemoryWhere: 'Transcripts are archived in: {dir}',
      autoMemoryModelTitle: 'Model used for distilling',
      autoMemoryViaLlm: 'Use a model already connected (recommended)',
      autoMemoryViaApi: 'Point at your own endpoint',
      autoMemoryPickModel: 'Model',
      autoMemoryPickPlaceholder: '— none selected —',
      autoMemoryModelHint: "Only models already connected in DSH are listed. To add another service, configure it in the DSH model settings — it then appears here automatically.",
      autoMemoryNoModels: 'No models were listed. First configure a chat-capable model in DSH model settings.',
      autoMemoryDiag: 'Why it is empty:',
      autoMemoryRetryModels: 'Read again',
      autoMemoryBaseUrl: 'Endpoint',
      autoMemoryModelName: 'Model name',
      autoMemoryKey: 'API key',
      autoMemoryKeySaved: 'Saved (not shown)',
      autoMemoryKeyHint: 'Leave the key blank to keep the saved one. The endpoint must be the full chat URL, such as .../v1/chat/completions.',
      autoMemorySave: 'Save',
      autoMemorySaving: 'Saving…',
      autoMemorySaved: 'Saved',
      imgReady: 'Configured',
    imgPickNone: '— pick one —',
    imgSaveDir: 'Save folder',
    imgSaveDirPlaceholder: 'Leave empty for the default folder',
    imgModelsFetch: 'Fetch',
    imgModelsFetching: 'Fetching…',
    imgModelsFound: 'Found {n} models',
    imgModelsEmpty: 'No models returned — type the name instead',
    imgModelPlaceholder: 'Fill endpoint and key, then Fetch',
    imgPickCustom: 'Custom…',
    imgTitle: 'Image generation',
      imgHint: 'Point this at any OpenAI-compatible image endpoint. Filling in up to /v1 is enough — the /images/generations part is appended for you, and a full URL works too. Once configured, ask the model to draw something in chat and it calls the tool itself.',
      imgEnabled: 'Enable image generation',
      imgEnabledHint: 'Registers the generate_image tool. Off means the model cannot call it at all.',
      imgBaseUrl: 'Endpoint',
      imgModel: 'Model',
      imgKey: 'API key',
      imgKeyPlaceholder: 'Paste the image service API key',
      imgSize: 'Default size',
      imgSaved: 'Saved',
      imgTest: 'Generate one',
      imgTesting: 'Generating…',
      imgTestOk: 'Endpoint works, image generated',
      imgPreviewAt: 'Saved to: {p}',
      imgHowTo: 'How to use: just ask for a picture or an animated image in chat. The model calls generate_image; the image appears in the conversation and is stored in the DSH attachment store, so it survives in old sessions. Animated GIFs are generated directly by the image model — no local frame stitching.',
      imgQuality: 'Quality',
      imgQualityAuto: 'Auto (endpoint default)',
      imgQualityLow: 'Low',
      imgQualityMedium: 'Medium',
      imgQualityHigh: 'High',
      imgHistoryTitle: 'Recent generations',
      imgHistoryEmpty: 'No generations yet',
      imgHistoryClear: 'Clear history',
      imgHistoryClearConfirm: 'The recent generations list will be emptied.',
      imgHistoryClearTitle: 'Clear generation history',
      imgHistoryClearLocal: 'Also delete local image files',
      imgHistoryClearLocalHint: 'Leave unchecked to keep the image files on disk.',
      imgHistoryClearing: 'Clearing…',
      imgHistoryClearedFiles: 'Generation history cleared; {n} local file(s) deleted.',
      imgHistoryClearedKeep: 'Generation history cleared; local image files kept.',
      imgHistoryClearedFailed: 'Generation history cleared, but {n} local file(s) could not be deleted.',
      imgHistoryDeleteOne: 'Delete this entry',
      imgHistoryItemDeleteTitle: 'Delete generation entry',
      imgHistoryItemDeleteConfirm: 'This entry will be removed from Recent generations.',
      imgHistoryItemDeleteLocalHint: 'Leave unchecked to keep the image file on disk.',
      imgHistoryItemDeleting: 'Deleting…',
      imgHistoryItemDeleteAction: 'Delete',
      imgHistoryItemDeletedFiles: 'Entry deleted; {n} local file(s) deleted.',
      imgHistoryItemDeletedKeep: 'Entry deleted; the local image file was kept.',
      imgHistoryItemDeleteFailed: 'Entry deleted, but {n} local file(s) could not be deleted.',
      imgHistoryRefs: '{n} reference image(s)',
      imgHistoryMore: 'Show more',
      imgGenerating: 'Generating…',
      imgPreviewAtMs: 'Saved to: {p} ({ms}s)',
      imgGifBadge: 'GIF',
      imgTestGif: 'Generate a GIF when testing',
      promptsMemoryTitle: 'Global memory',
      promptsMemoryHint: 'Injected every turn. Long-lived preferences, facts and rules belong here; shorter is better.',
      promptsCount: '{n} entries',
      promptsEmpty: 'Nothing here yet',
      promptsEmptyHint: 'Use New below to add one.',
      promptsNew: 'New',
      promptsUntitled: 'Untitled',
      promptsEdit: 'Edit',
      promptsDelete: 'Delete',
      promptsSave: 'Save',
      promptsSaving: 'Saving…',
      promptsSaved: 'Saved',
      promptsDeleting: 'Deleting…',
      promptsDeleted: 'Deleted',
      promptsDeleteTitle: 'Delete this entry?',
      promptsDeleteBody: '"{name}" will be removed. This cannot be undone.',
      promptsName: 'Name',
      promptsNamePlaceholder: 'e.g. Code style',
      promptsNameRequired: 'Name cannot be empty.',
      promptsText: 'Body',
      promptsTextPlaceholder: 'Write the prompt body…',
      promptsEnabled: 'Enabled',
      promptsRetry: 'Retry',
      promptsLoadFailed: 'Failed to load: {error}',
      promptsExport: "Export",
      promptsImport: "Import",
      promptsExportTitle: "Export as JSON",
      promptsImportTitle: "Import from JSON",
      promptsXferHint: "One JSON blob: copy it out as a backup, or paste it back to import. Entries are matched by id or by name.",
      promptsXferPlaceholder: "Paste a JSON array…",
      promptsXferCopy: "Copy",
      promptsXferCopied: "Copied",
      promptsXferCopyFail: "Copy failed — select the text and copy it manually",
      promptsXferRun: "Import",
      promptsXferImportDone: "Imported {total} entries ({added} added, {replaced} replaced)",
      promptsXferEmpty: "No entries yet — create one before exporting",
      promptsXferBad: "This text is not a valid entry array",
      promptsMoveUp: "Move up",
      promptsMoveDown: "Move down",
      promptsScope: "Injection scope",
      promptsScopeAlways: "Every turn",
      promptsScopeManual: "Manual only",
      promptsScopeHint: "Manual-only entries are never injected every turn; they are there when you need them.",
      promptsVarsHint: "The body may use {{date}}, {{time}}, {{weekday}} and {{datetime}}; they are replaced with the current time.",
      kbView: "View",
      kbChunkCount: "{n} chunks",
      kbChunkNo: "Chunk {n}",
      kbChunkChars: "{n} chars",
      kbChunksHint: "These are the chunks that retrieval actually matches against.",
      kbSave: "Save and re-chunk",
      kbSaving: "Saving…",
      kbSavedReindex: "Saved, re-chunked into {n} chunks; rebuild the index for it to take effect",
      kbSavedIndexed: "Saved, re-chunked into {n} chunks; the index is up to date",
      idxClear: "Clear index",
      idxClearing: "Clearing…",
      idxClearTitle: "Clear the index?",
      idxClearBody: "Only vectors are removed — documents stay, and you can rebuild the index anytime.",
      idxCleared: "Cleared {n} vectors",
      autoMemoryTimingTitle: "Idle threshold (minutes) and turns per digest",
      autoMemoryIdleLabel: "Idle minutes",
      autoMemoryTurnsLabel: "Max turns per digest",
      autoMemoryTimingHint: "The first decides how long silence counts as a finished stretch; the second caps how many turns one digest reads.",
      autoMemoryRunNow: "Digest now",
      autoMemoryRunning: "Digesting…",
      autoMemoryRan: "Digested {n} sessions",
      autoMemoryRunFailed: "Digest failed ({n} sessions)",
      tabCrashedTitle: "This page crashed",
      tabCrashedBody: "Try reloading the UI or restarting the app; if it still fails, send a screenshot.",
      injectTitle: "Injection preview",
      injectHint: "The text that actually gets merged into the system prompt each turn, and how much budget it uses.",
      injectRatio: "{pct}% of budget",
      injectChars: "Total",
      injectCharsValue: "{n} / {budget} chars",
      injectPrompts: "Prompts",
      injectMemory: "Long-term memory",
      injectGroupValue: "{n} entries · {chars} chars",
      injectKbMax: "Knowledge cap per turn",
      injectPreviewShow: "Show the full text",
      injectEmpty: "No prompts or memories are enabled, so nothing is injected each turn.",
      healthTitle: "Data health",
      healthHint: "When these JSON files break the UI just looks empty; this tells an empty file apart from a broken one.",
      healthDir: "Data directory",
      healthLast: "Last success",
      healthIssues: "Recent issues",
      healthClean: "No issues recorded recently.",
      healthFileOk: "{n} bytes, parses fine",
      healthFileOkShort: "OK",
      healthFileMissing: "File does not exist yet",
      healthFileMissingShort: "Missing",
      healthFileBroken: "Unreadable",
      kbFromFile: "Read from file",
      kbFileHint: "Reads plain-text files (.txt / .md / .json …) into the body; upload as usual after that.",
      kbFileRead: "Loaded {n}",
      kbFileUnsupported: "This environment cannot read file contents — paste the text instead",
      kbTitle: 'Knowledge base',
      kbHint: 'Pasted documents are chunked and indexed, then retrieved on demand instead of taking up context on every turn.',
      kbCount: '{n} docs',
      kbEmpty: 'The knowledge base is empty',
      kbEmptyHint: 'Upload one document to start retrieving from it.',
      kbNew: 'Upload document',
      kbUpload: 'Upload',
      kbUploading: 'Uploading…',
      kbUploaded: 'Uploaded',
      kbDocTitle: 'Title',
      kbDocTitlePlaceholder: 'Document title',
      kbDocText: 'Body',
      kbDocTextPlaceholder: 'Paste the text to index here…',
      kbNeedInput: 'Title and body are both required.',
      kbChunks: '{n} chunks',
      kbIndexed: 'Indexed',
      kbNotIndexed: 'Not indexed',
      idxTitle: 'Index',
      idxHint: 'Configure an embedding service, then rebuild the index. The retrieval test below uses it.',
      idxEndpoint: 'Endpoint',
      idxModel: 'Model',
      idxKey: 'API key',
      idxKeyPlaceholder: 'Enter a new key',
      idxKeySaved: 'Saved (hidden)',
      idxKeyHint: 'A saved key is never shown again; save with the field empty to keep it.',
      idxSave: 'Save config',
      idxSaving: 'Saving…',
      idxSaved: 'Config saved',
      idxTest: 'Test connection',
      idxTesting: 'Testing…',
      idxTestOk: 'Connected · {dim} dims · {ms} ms',
      idxTestFail: 'Connection failed: {error}',
      idxStatusTitle: 'Index status',
      idxChunks: 'Chunks',
      idxDocs: 'Documents',
      idxDocsFull: 'All {b} indexed',
      idxDocsMissing: '{a} of {b} indexed, {n} missing',
      idxAutoQueued: 'Missing documents are indexed automatically — no need to rebuild. Refresh after it finishes.',
      idxAutoRunning: 'Catching up the index in the background…',
      idxAutoFailed: 'Last automatic indexing failed: {e}. You can rebuild the whole index manually.',
      idxModelInUse: 'Model',
      idxDim: 'Dimensions',
      idxUpdated: 'Last updated',
      idxNever: 'Not built yet',
      idxBuild: 'Rebuild index',
      idxBuilding: 'Rebuilding…',
      idxBuildDone: 'Rebuilt · {chunks} chunks · {ms} ms',
      searchTitle: 'Retrieval test',
      searchPlaceholder: 'Ask something to retrieve…',
      searchAction: 'Search',
      searchSearching: 'Searching…',
      searchNoHits: 'No matches',
      searchKeywordFallback: 'This search used keyword matching',
      searchNeedsRebuild: 'The index does not match the current embedding config; rebuild it',
      searchScore: 'Score {score}',

      tabPerf: 'Performance',

      featuresTitle: 'Feature switches',

      featuresIntro: 'One master switch per feature, all off by default. Turning one off really stops it: nothing is injected, retrieved, styled or timed in the background — it is not just hidden from the page. Changes apply immediately, no restart.',

      featuresLook: 'Appearance',

      featuresLookHint: 'Glass skin, wallpaper, theme, font size, window corners. Off removes the stylesheet and takes the wallpaper layer out of the page.',

      featuresPrompts: 'Memory',

      featuresPromptsHint: 'Merges prompts and long-term memory into the system prompt, retrieves the knowledge base per question, lets the model write memory, and digests conversations on its own. Off stops all of it, including the conversation archive.',

      featuresPerf: 'Performance',

      featuresPerfHint: 'FPS panel, degrade modes, collapse animation tuning. Off stops sampling, degrading and long-task observation.',

      featuresSaved: 'Saved, active now',

      featureMasterTitle: 'Master switch',

      featureMasterOffHint: 'Master switch is off: nothing below takes effect right now. Turn the switch on to actually enable this feature.',


      tabAbout: 'About',

      aboutTitle: 'About',

      aboutIntro: 'Maintenance center (dsh-concierge) is a DeepSeek Harness plugin: it checks app and plugin updates, manages installed plugins and watches chat performance.',

      aboutRepo: 'GitHub repository',

      changelogTitle: 'Changelog',

      changelogCount: '{n} changes',

      changelogHintCount: 'Last 3 releases · show all {n}',

      logAdded: 'Added',

      logChanged: 'Changed',

      logFixed: 'Fixed',

      logRemoved: 'Removed',

      aboutDesignTitle: 'Features',

      aboutDesignHint: 'Click to expand',

      aboutDesignUpdateTitle: 'Updates',

      aboutDesignUpdate1: 'Check for app and plugin updates, update everything at once',

      aboutDesignUpdate2: 'Automatic updates and rollback to an older version',

      aboutDesignPluginTitle: 'Plugins',

      aboutDesignPlugin1: 'Plugin list with search, updates-only filter and enable/disable',

      aboutDesignPlugin2: 'Per row: update, roll back, uninstall, ignore, view changelog',

      aboutDesignInstallTitle: 'Sources',

      aboutDesignInstall1: 'GitHub sources, npm install, GitHub token, plugin and config folders',

      aboutDesignLookTitle: 'Appearance',

      aboutDesignLook1: 'Skins: Glass (pre-blurred) or Native (official solid colours)',

      aboutDesignLook2: 'Theme, brand colour, font size, code font, transparency, grain, square corners, background',

      aboutDesignLook3: 'Typewriter: reveal, streaming throttle, speed',

      aboutDesignPerfTitle2: 'Performance',

      aboutDesignPerf4: 'Startup boost (Defender exclusions), chat switches, refresh rate',

      aboutDesignAboutTitle: 'About',

      aboutDesignAbout1: 'Version, repository link, changelog',

      changelogCollapse: 'Collapse',

      changelogExpandAll: 'Show all {n} versions',

      changelogEmpty: 'No changelog yet',

      searchPlugins: 'Find a plugin by name or title',

      typerTitle: 'Typewriter',

      typerEnabled: 'Reveal text gradually',

      typerThrottle: 'Stream throttle',

      typerThrottleHint: 'One render per 33ms',

      typerSpeed: 'Speed',

      typerHint: 'Only affects the streaming text block.',

      rollback: 'Rollback',

      enable: 'Enable',

      disable: 'Disable',

      enabledNotice: '{name} is enabled',

      disabledNotice: '{name} is disabled; takes effect after a restart',

      versionsTitle: 'Available versions',

      current: 'Current',

      incompatible: 'Incompatible',

      deprecated: 'Deprecated',

      installVersion: 'Install',

      rolledBack: '{name} switched to {version}',

    }

    const CSS = `

/* 设计令牌

   字号/圆角对齐 DSH 官方设置页（20/28 · 16/24 · 14/22 · 13/20 · 12/18），

   圆角一律引用官方 token，不再自己写 px。 */

.uc-root {

  --uc-accent: var(--dsw-alias-brand-primary);

  /* 字号阶梯：每一档都配行高——官方没有裸字号 */

  --uc-fs-page: 24px;  --uc-lh-page: 32px;

  --uc-fs-title: 18px; --uc-lh-title: 26px;

  --uc-fs-lead: 15px;  --uc-lh-lead: 24px;

  --uc-fs-body: 14px;  --uc-lh-body: 22px;

  --uc-fs-small: 13px; --uc-lh-small: 20px;

  --uc-fs-meta: 12px;  --uc-lh-meta: 16px;

  /* 散文（更新日志 / 关于 / 引导步骤）跟随用户在 DSH 里设的字号；

     其余 UI 骨架保持固定 px —— 官方设置页也是这么分的，

     正文用 markdown 阶梯（跟着 --dsh-content-font-delta 平移），chrome 用固定阶梯。 */

  --uc-prose-size: calc(14px + var(--dsh-content-font-delta, 0px));

  --uc-prose-small: calc(13px + var(--dsh-content-font-delta, 0px));

  --uc-prose-lh: 1.75;

  /* 圆角走官方 token，不再自己定 12/8 */

  --uc-r-card: var(--dsw-radius-xl, 16px);

  --uc-r-control: var(--dsw-radius-lg, 12px);

  --uc-r-chip: var(--dsw-radius-md, 8px);

  /* 小控件（开关圆钮、滑块拖柄、复选框）的立体感。
   *
   * 这类元素只有十几像素，用 --uc-shadow-* 那套大半径阴影会糊成一团，
   * 所以单独给两档小阴影。之前是 3 处字面 rgba，值还不一样（.25 / .22）。
   */
  --uc-shadow-dot: 0 1px 2px rgba(0, 0, 0, .24);
  --uc-shadow-dot-lg: 0 1px 3px rgba(0, 0, 0, .22);

  /* 间距刻度。4 的倍数，共 6 档，覆盖 8~24 这个常用区间。
   *
   * 为什么要定这个：改之前 gap 在 482 个 .uc-* 类里出现过 12 种值
   * （1 2 3 4 6 8 9 10 12 14 16 28），8px 用了 39 次、12px 9 次，其余零星。
   * 单看每个都说得通，一屏拼起来就是「哪里都差一两像素」，读着不整齐。
   *
   * 1/2/3 这类小值留给图标和圆点，不进刻度。
   */
  --uc-sp-1: 4px;
  --uc-sp-2: 8px;
  --uc-sp-3: 12px;
  --uc-sp-4: 16px;
  --uc-sp-5: 20px;
  --uc-sp-6: 24px;

  /* 控件高度。按「信息密度」而不是「触摸友好」定 —— 这是设置页，
   * 鼠标操作，行高跟着正文 22px 走，控件比行略高一点就够。
   *
   * sm 28 用于行内的次要按钮、标签页里的筛选器
   * md 32 用于普通按钮、输入框、下拉
   * lg 40 用于页面级主操作按钮
   */
  --uc-h-sm: 28px;
  --uc-h-md: 32px;
  --uc-h-lg: 40px;

  /* 行内间距：卡片里的列表行、表单项。比 --uc-sp-* 小一档，
   * 因为这些元素本身就有 padding，gap 只负责它们之间那点缝。 */
  --uc-row-py: 12px;
  --uc-row-px: 16px;

  /* 发丝线：0.5px 在 DPR=1 上渲染成约 1px、50% alpha 的淡线，正是官方的发丝观感。

     官方在 104 个 module.css 里用了 293 处字面 0.5px。 */

  --uc-hairline: 0.5px;

  /* 纵深：阴影半径按 3 倍递增表达层级，比加深不透明度有效得多 */

  --uc-shadow: var(--dsw-elevation-panel);

  /* 描边用 box-shadow 的环而不是 border：border 画在盒子内侧，

     分组灰带这类贴边元素够不到它，边缘就会显出一条缝。

     环画在盒子外侧，带子和卡片边缘重合，没有缝。 */

  --uc-shadow-1: 0 0 0 var(--uc-hairline) var(--dsw-alias-settings-card-stroke), 0 1px 2px rgba(16, 24, 40, .06);

  --uc-shadow-2: 0 8px 24px rgba(16, 24, 40, .10);

  --uc-shadow-3: 0 24px 48px -12px rgba(16, 24, 40, .16);

  /* 动效：240ms 是「能感知但不等待」；最短不低于 120ms（60Hz 下 7 帧，再短曲线被压成直线） */

  --uc-ease-enter: cubic-bezier(0, 0, 0, 1);

  --uc-ease-exit: cubic-bezier(1, 0, 1, 1);

  --uc-ease-std: cubic-bezier(0.2, 0, 0, 1);

  --uc-dur-fast: 120ms;

  --uc-dur-base: 240ms;

  --uc-dur-slow: 320ms;

  /* 一级面 = 卡片自身的填充色，不是 bg-layer-1。

     bg-layer-1 在玻璃皮肤下是 0.6 的**半透明**白：它当卡片底时（卡片另用
     settings-card-fill，所以卡片本身没事）没问题，但按钮、下拉、输入框用它
     当底，就是「半透明的控件压在卡片上」，边界和卡片糊成一片。
     settings-card-fill 在玻璃下是不透明实色，正好和卡片同源 —— 控件落在卡片
     上时读作「卡片上的一块」，而不是「另一层玻璃」。 */

  --uc-surface-1: var(--dsw-alias-settings-card-fill);

  /* 二级面必须比一级面暗一档。之前两者是同一个 RGB、只差 alpha，

     叠在卡片上合成结果逐通道相同（实测 1.00:1），标签/提示条/分段控件等于没有底色。

     混一点正文色进来，造出真实的亮度台阶。 */

  --uc-surface-2: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 88%, var(--dsw-alias-label-primary));
      /* 内嵌块（提示框、版本列表、引导、更新日志、统计卡）。
       *
       * 这类块之前用 --uc-surface-2（灰底），一屏出现好几个时整页显脏。
       * 现在改成：几乎透明的强调色 + 一圈细描边。读作「卡片里圈出来的一块」，
       * 而不是「贴上去的另一块灰」。 */
      --uc-inset: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 97%, var(--dsw-alias-label-primary) 3%);
      --uc-inset-stroke: color-mix(in srgb, var(--dsw-alias-border-l2) 70%, transparent);

  --uc-press: color-mix(in srgb, var(--uc-surface-2) 92%, var(--dsw-alias-label-primary));

  /* 悬停底色。之前 --uc-hover 从没定义过，所有引用它的地方都落到 initial 值，
     等于没有悬停反馈。用它的是 ghost 按钮、菜单项、版本行、日志头、来源行。 */

  --uc-hover: color-mix(in srgb, var(--uc-surface-1) 84%, var(--dsw-alias-label-primary));

  /* 卡片顶部那道 1px 高光。以前从没定义，inset 0 1px 0 拿到无效值整条 box-shadow
     被丢弃 —— 卡片只剩描边，没有「玻璃被光擦过」的那一下。 */

  --uc-highlight: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);

  /* 控件描边。border-l4 在玻璃下是 32% 的灰，压在实底卡片上刚好勾出边界；
     玻璃没有自己的边框时（面板整块半透明）这一圈就是唯一的形。 */

  --uc-stroke: var(--dsw-alias-border-l4);

  /* 危险色。状态红直接当字色时对比度不够（实测 #d33 只有 3.67），
     按主题极性混一档正文色，两种主题都能过 4.5:1。 */

  --uc-danger: color-mix(in srgb, var(--dsw-alias-state-error-primary) 76%, var(--dsw-alias-label-primary));

  --uc-sep: var(--dsw-alias-border-l2);

  display: flex; flex-direction: column; gap: 10px;

  /* 宽度交给 shell：设置面板的 .options 已经有 0 24px 24px 的内边距，

     再自己加 margin/padding 会白扔 56px 内容宽度、白加 28px 顶空。 */

  width: 100%; max-width: 960px;

  /* 面板自己不上色：这一页是嵌在应用的设置窗口里的，外面那层已经有底了。

     再刷一层 bg-base 等于在同一块底上叠两次（玻璃下 0.55 叠 0.55 会明显偏白），

     看起来就成了「插件自己调的一块颜色」。透明之后，这一页和外面完全是同一块底。 */

  background: transparent;

  color: var(--dsw-alias-label-primary);

  font-size: var(--uc-fs-body); line-height: var(--uc-lh-body);

}

.uc-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--uc-sp-4); flex-wrap: wrap; min-width: 0; }

/* 官方设置页没有全大写 + 字距的小标签，那是登录页的做法 */

.uc-kicker { font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); color: var(--dsw-alias-label-tertiary); margin-bottom: 8px; }

/* 标题字重只写一次：以前写了 650 又写 500，后者把前者覆盖掉，实际一直是 500。 */
.uc-title { margin: 0 0 6px; font-size: var(--uc-fs-page); font-weight: 600; line-height: var(--uc-lh-page); min-width: 0; overflow: hidden; text-overflow: ellipsis; }

.uc-sub { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); }

.uc-switch { display: inline-flex; align-items: center; gap: var(--uc-sp-2); font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); cursor: pointer; user-select: none; padding: 6px 0; }

.uc-switch input { position: absolute; opacity: 0; width: 0; height: 0; }

/* 关态轨道原来和卡片同色，等于看不见；补一圈内描边把它勾出来 */

.uc-switch-track { position: relative; width: 44px; height: 24px; border-radius: var(--uc-r-control); background: var(--uc-surface-2); box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2); transition: background var(--uc-dur-fast) var(--uc-ease-std), box-shadow var(--uc-dur-fast) var(--uc-ease-std); }

/* 开关打开时的颜色必须写死成业务蓝。
   --uc-accent 走的是 --dsw-alias-brand-primary，而 DSH 里这个 token
   解析成**中性黑** —— 开关打开就是一个黑块，滑块也一起黑了，看不出开没开。 */
.uc-switch input:checked + .uc-switch-track {
  background: var(--dsw-alias-state-business-primary, #4f46e5);
  box-shadow: none;
}
/* 滑块必须补全骨架：content / 尺寸 / 定位。
   只有 background 的话伪元素不渲染 —— 之前打开状态是一颗纯蓝药丸，
   里面什么都没有，translateX(16px) 在移一个不存在的东西。
   轨道 36×20、滑块 16、四周留 2：关闭 left:2，打开 2+16=18，正好贴右边。 */
.uc-switch-track::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, #ffffff);
  box-shadow: var(--uc-shadow-dot);
  transition: transform var(--uc-dur-fast) var(--uc-ease-std);
}

.uc-switch input:checked + .uc-switch-track::after { transform: translateX(20px); }

.uc-switch input:disabled + .uc-switch-track { opacity: .38; }

.uc-icon-btn svg { opacity: .7; transition: opacity .12s ease; }

.uc-icon-btn:hover:not(:disabled) svg { opacity: 1; }

.uc-icon-btn { appearance: none; width: 28px; height: var(--uc-h-sm); border-radius: var(--dsw-radius-sm); border: none; background: transparent; color: var(--dsw-alias-label-secondary); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; transition: color var(--uc-dur-fast) var(--uc-ease-std), background var(--uc-dur-fast) var(--uc-ease-std); }

.uc-icon-btn:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--uc-surface-1); }

.uc-icon-btn:disabled { opacity: .5; cursor: default; }

/* 焦点环走官方 token。之前是 accent 25% 的 box-shadow（实测 1.36:1，玻璃背景上直接看不见），

   而且 outline:none 之后键盘用户完全没有可见焦点。开关的 input 是 opacity:0 的，

   必须把环画在 track 上，否则它永远不可见。 */

.uc-btn:focus-visible, .uc-icon-btn:focus-visible, .uc-log-head:focus-visible,

.uc-tab:focus-visible, .uc-segment button:focus-visible,

.uc-select:focus-visible, .uc-install input:focus-visible, .uc-search input:focus-visible,

.uc-switch input:focus-visible + .uc-switch-track {

  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));

  outline-offset: 2px;

}

/* 顶部那张大卡。加一道极淡的顶部渐变：左上角亮一点，让「版本号 + 状态」
   读作一块有光源的玻璃，而不是一块纯色板。渐变只铺 120px 高，不压到下面的按钮行。 */

.uc-hero { position: relative; overflow: hidden; display: flex; align-items: flex-start; justify-content: space-between; gap: var(--uc-sp-4); flex-wrap: wrap; padding: 12px 20px; border-radius: var(--uc-r-card); background: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-settings-card-fill)) 0%, var(--dsw-alias-settings-card-fill) 120px); box-shadow: var(--uc-shadow-1), inset 0 1px 0 var(--uc-highlight); }

.uc-glow { display: none; }

.uc-hero-body { position: relative; min-width: 0; }

.uc-hero-kicker { font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); margin-bottom: 8px; }

.uc-hero-line { display: flex; align-items: baseline; gap: var(--uc-sp-2); flex-wrap: wrap; }

.uc-hero-version { font-size: var(--uc-fs-title); font-weight: 600; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }

.uc-hero-arrow { color: var(--dsw-alias-label-secondary); font-size: var(--uc-fs-body); }

/* 「有新版本」那个目标版本号：用品牌色而不是状态绿。
   绿色在深色主题下偏灰，而这一行是全页最该被看到的一个数字。 */
.uc-hero-next { font-size: var(--uc-fs-title); font-weight: 600; letter-spacing: -.02em; color: var(--uc-accent); font-variant-numeric: tabular-nums; }

.uc-hero-meta { display: flex; align-items: center; gap: var(--uc-sp-2); margin-top: 8px; flex-wrap: wrap; }

.uc-hero-actions { position: relative; display: flex; align-items: center; gap: var(--uc-sp-2); flex-wrap: wrap; }

.uc-chip { display: inline-flex; align-items: center; height: 20px; font-size: var(--uc-fs-meta); line-height: var(--uc-lh-meta); font-weight: 500; padding: 0 6px; border-radius: var(--uc-r-chip); background: color-mix(in srgb, var(--uc-accent) 10%, transparent); color: color-mix(in srgb, var(--uc-accent) 72%, var(--dsw-alias-label-primary)); white-space: nowrap; }

/* 状态 chip 的文字色同样按极性压一档，避免浅底淡字 */

.uc-chip-ok { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 76%, var(--dsw-alias-label-primary)); }

.uc-chip-warn { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 76%, var(--dsw-alias-label-primary)); }

.uc-chip-err { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 76%, var(--dsw-alias-label-primary)); }

.uc-btn { appearance: none; height: var(--uc-h-md); border: var(--uc-hairline) solid var(--uc-stroke); background: var(--uc-surface-1); color: var(--dsw-alias-label-primary); font-weight: 500; border-radius: var(--uc-r-control); padding: 0 12px; font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: var(--uc-sp-2); white-space: nowrap; }

.uc-btn { transition: background-color var(--uc-dur-fast) var(--uc-ease-std), color var(--uc-dur-fast) var(--uc-ease-std), border-color var(--uc-dur-fast) var(--uc-ease-std), box-shadow var(--uc-dur-fast) var(--uc-ease-std); }

/* 悬停：底色升一档 + 描边提一档。只换色，不位移不缩放 —— 一行里按钮并排时，
   位移会让相邻按钮看起来在抖。 */

.uc-btn:hover:not(:disabled) { background: var(--uc-press); border-color: color-mix(in srgb, var(--uc-stroke) 55%, var(--dsw-alias-label-primary)); }

.uc-btn:disabled { opacity: .55; cursor: default; }

/* 按下只变色不缩放：原来 80ms 的 scale 会和松手时的 120ms 曲线打架，出现一次可见顿挫 */

.uc-btn:active:not(:disabled) { background: var(--uc-press); }

.uc-row:active { background: var(--uc-press); }

.uc-tab:active { background: transparent; }


.uc-btn-ghost { background: transparent; border-color: transparent; color: var(--dsw-alias-label-secondary); padding: 8px; }

/* 普通 ghost 按钮悬停只提亮，不能变红——之前这一行让「回退/忽略/启停」全部显示成危险操作 */

.uc-btn-ghost:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--uc-hover); }

.uc-btn-danger { color: var(--uc-danger) !important; background: transparent !important; border-color: transparent !important; }

.uc-btn-danger:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent) !important; }

.uc-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--uc-sp-2); }

.uc-stat { border-radius: var(--uc-r-card); background: var(--dsw-alias-settings-card-fill); padding: 16px; box-shadow: var(--uc-shadow-1), inset 0 1px 0 var(--uc-highlight); }

.uc-stat-value { font-size: var(--uc-fs-title); font-weight: 600; font-variant-numeric: tabular-nums; }

.uc-stat-value-hot { color: var(--dsw-alias-state-warn-primary); }

.uc-stat-label { margin-top: 4px; font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); }

.uc-stat-value-text { font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); font-weight: 500; padding-top: 4px; }

/* 三个数字合成一张卡：格子里不再各自画底和投影，只留中间的竖分隔线。 */

.uc-stats-card { gap: 0; }

.uc-stats-card .uc-stat { background: transparent; border: 0; box-shadow: none; border-radius: 0; }

.uc-stats-card .uc-stat + .uc-stat { border-left: var(--uc-hairline) solid var(--uc-sep); }

/* 数值统一等宽数字 + 负字距：版本号、百分比、条数放在一起时数字宽度一致，
   右对齐的那几列才不会跳。 */

.uc-stat-value, .uc-perf-value, .uc-row-value, .uc-vers { font-variant-numeric: tabular-nums; }

.uc-stat-value, .uc-perf-value { letter-spacing: -.01em; }

/* 光标跟随高光的位置变量。

   必须 inherits: true —— 渐变画在 ::after 上，写成 false 时伪元素永远拿到初始值，

   高光会死在中点，而且看起来只是「效果很淡」，极难排查。 */

@property --uc-mx { syntax: '<length-percentage>'; inherits: true; initial-value: 50%; }

@property --uc-my { syntax: '<length-percentage>'; inherits: true; initial-value: 50%; }

.uc-card {

  position: relative;

  border-radius: var(--uc-r-card);

  background: var(--dsw-alias-settings-card-fill);

  overflow: hidden;

  isolation: isolate;

  box-shadow: var(--uc-shadow-1), inset 0 1px 0 var(--uc-highlight);

  transition: border-color var(--uc-dur-fast) var(--uc-ease-std),

              box-shadow var(--uc-dur-fast) var(--uc-ease-std);

  animation: uc-fade var(--uc-dur-fast) var(--uc-ease-std);

}

/* 悬停：描边提亮一档 + 阴影进一层。不位移、不缩放，所以不会引起相邻行抖动。 */

@media (hover: hover) and (pointer: fine) {

  .uc-card:hover {

    border-color: color-mix(in srgb, var(--dsw-alias-settings-card-stroke) 62%, var(--dsw-alias-label-primary));

    box-shadow: var(--uc-shadow-2), inset 0 1px 0 var(--uc-highlight);

  }

}

/* 跟随光标的柔光：半径 220px（约行高 3.7 倍），峰值 10% 白。

   光被 overflow:hidden + 圆角裁在轮廓内，读作「表面被照亮」，不是「发光」。 */

.uc-card::after {

  content: ''; position: absolute; inset: 0; pointer-events: none;

  border-radius: inherit; opacity: 0;

  transition: opacity 160ms var(--uc-ease-std);

  background: radial-gradient(260px circle at var(--uc-mx) var(--uc-my),

    rgba(255, 255, 255, .20), rgba(255, 255, 255, 0) 70%);

}

html[data-dsh-glass-scheme="dark"] .uc-card::after {

  background: radial-gradient(260px circle at var(--uc-mx) var(--uc-my),

    rgba(255, 255, 255, .26), rgba(255, 255, 255, 0) 70%);

}

/* 跟随描边：1px 的光圈跟着光标在卡片边缘走。

   光被 overflow:hidden 裁在轮廓内，所以是「反光」不是「发光」。

   这是三层里最显眼的一层——只有面光的话在大卡片上几乎看不出来。 */

.uc-card::before {

  content: ''; position: absolute; inset: 0; pointer-events: none;

  border-radius: inherit; padding: 1px; opacity: 0;

  transition: opacity 160ms var(--uc-ease-std);

  background: radial-gradient(200px circle at var(--uc-mx) var(--uc-my),

    rgba(255, 255, 255, .85), rgba(255, 255, 255, .18) 42%, rgba(255, 255, 255, 0) 72%);

  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);

  -webkit-mask-composite: xor;

          mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);

          mask-composite: exclude;

}

@media (hover: hover) and (pointer: fine) {

  .uc-card:hover::before { opacity: 1; }

}

.uc-card:focus-within::before { opacity: .6; }

@media (prefers-reduced-motion: reduce) {

  .uc-card::before { display: none; }

}

@media (hover: hover) and (pointer: fine) {

  .uc-card:hover::after { opacity: 1; }

}

/* 键盘用户拿不到鼠标位置：把光源钉在中心，至少给出等效的「这块可交互」提示 */

.uc-card:focus-within::after { opacity: .6; --uc-mx: 50%; --uc-my: 50%; }

@media (prefers-reduced-motion: reduce) {

  .uc-card::after { display: none; }

}

.uc-card-head { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 10px 20px; border-bottom: var(--uc-hairline) solid var(--uc-sep); flex-wrap: wrap; background: color-mix(in srgb, var(--dsw-alias-label-primary) 2.5%, transparent); }

.uc-card-actions { display: flex; align-items: center; gap: var(--uc-sp-2); }

/* 卡片标题：14/500 保持官方的克制，靠左侧一道 2px 品牌色短竖条建立层级 ——
   比加粗或加大字号更稳，也不会和「设置页标题」那一级打架。 */

.uc-card-title { position: relative; padding-left: 10px; font-size: var(--uc-fs-lead); line-height: var(--uc-lh-lead); font-weight: 500; color: var(--dsw-alias-label-primary); }

/* 卡片标题前那根小竖条。以前是 70% 品牌色，和总开关卡片左侧那条强调线撞样式，
   两个都像「选中」。这里降到 38% 并缩短，普通卡片只当个安静的引子，
   强调色留给总开关卡片。 */
.uc-card-title::before { content: ''; position: absolute; left: 0; top: 50%; width: 2px; height: 11px; margin-top: -5.5px; border-radius: 2px; background: color-mix(in srgb, var(--uc-accent) 38%, transparent); }
/* 总开关卡片的标题竖条更实一点，和左侧强调线呼应。 */
.uc-feature-master .uc-card-title::before { height: 13px; margin-top: -6.5px; background: color-mix(in srgb, var(--uc-accent) 72%, transparent); }

.uc-segment { display: inline-flex; padding: 3px; gap: 2px; border-radius: var(--uc-r-control); background: var(--uc-surface-2); box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep); }

.uc-segment button { appearance: none; border: none; background: transparent; color: var(--dsw-alias-label-secondary); font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); padding: 3px 10px; border-radius: calc(var(--uc-r-control) - 2px); cursor: pointer; white-space: nowrap; transition: background-color var(--uc-dur-fast) var(--uc-ease-std), color var(--uc-dur-fast) var(--uc-ease-std); }

.uc-segment button:hover { color: var(--dsw-alias-label-primary); }

/* 选中态：抬到一级面 + 一道极淡的投影，读作「从轨道里浮起来的那一格」。
   原来只有一道 elevation-panel，在深色主题下几乎看不出来，两格分不清谁被选中。 */

.uc-segment button.on { background: var(--uc-surface-1); color: var(--dsw-alias-label-primary); font-weight: 500; box-shadow: 0 1px 2px rgba(16, 24, 40, .12), inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent); }

.uc-rows { display: flex; flex-direction: column; }

.uc-group { display: flex; flex-direction: column; }

.uc-group + .uc-group { margin-top: 8px; }

/* 分组标题带一条浅灰底。

   必须混成不透明色：之前是 color-mix(... 45%, transparent)（alpha 0.42），

   半透明叠在卡片上，边缘被卡片那 1px 边框压住时色差会显出一条缝。

   这里直接和卡片底混，出来的是实色，边缘干净。 */

/* 分组标题：不加底色，只用一条发丝线分隔。

   页面里灰色元素已经够多（状态 pill、图标按钮、开关轨道），

   再铺一条整宽的灰带会变成第二层「块」，看着脏。 */

.uc-group-head { display: flex; align-items: center; gap: var(--uc-sp-2); padding: 10px 20px; border-bottom: var(--uc-hairline) solid var(--uc-sep); background: color-mix(in srgb, var(--dsw-alias-label-primary) 2%, transparent); }

.uc-group-label { font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); font-weight: 600; color: var(--dsw-alias-label-secondary); letter-spacing: .01em; }

/* 计数胶囊：等宽数字，居中；有更新时换成暖色底，扫一眼就知道哪一组有货。 */

.uc-group-count { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 18px; padding: 0 7px; border-radius: 999px; font-size: var(--uc-fs-meta); line-height: var(--uc-lh-meta); font-weight: 600; font-variant-numeric: tabular-nums; background: var(--uc-surface-2); color: var(--dsw-alias-label-secondary); box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep); }

.uc-group-count-hot { color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 80%, var(--dsw-alias-label-primary)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent); }

.uc-versions { background: var(--uc-inset); box-shadow: inset 0 0 0 1px var(--uc-inset-stroke); padding: 8px 16px 12px; }

.uc-versions-head { display: flex; align-items: center; justify-content: space-between; gap: var(--uc-sp-2); font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); margin-bottom: 8px; }

.uc-versions-list { display: flex; flex-direction: column; gap: var(--uc-sp-1); max-height: 192px; overflow: auto; }

.uc-versions-list::-webkit-scrollbar, .uc-changelog::-webkit-scrollbar { width: 6px; }

.uc-versions-list::-webkit-scrollbar-thumb, .uc-changelog::-webkit-scrollbar-thumb { background: var(--uc-sep); border-radius: 999px; border: 2px solid transparent; background-clip: content-box; }

.uc-versions-list:hover::-webkit-scrollbar-thumb, .uc-changelog:hover::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--uc-accent) 22%, transparent); background-clip: content-box; }

.uc-versions-list, .uc-changelog { scrollbar-width: thin; }

.uc-version { display: flex; align-items: center; gap: var(--uc-sp-2); padding: 6px 8px; border-radius: var(--uc-r-control); font-size: var(--uc-fs-small); }

.uc-version { transition: background-color .12s ease; }

.uc-version:hover { background: var(--uc-hover); }

.uc-version-num { font-size: var(--uc-fs-small); min-width: 88px; font-variant-numeric: tabular-nums; }

.uc-version-spacer { flex: 1; }

.uc-row { display: flex; align-items: center; gap: var(--uc-sp-3); padding: var(--uc-row-py) var(--uc-row-px); }

.uc-row + .uc-row { border-top: var(--uc-hairline) solid var(--uc-sep); }

.uc-row { transition: background-color var(--uc-dur-fast) var(--uc-ease-std); }

/* 行不能位移（行间距只有一条发丝线，位移会误触相邻行），

   所以用「底色加深 + 左侧 2px 强调条」表达悬停，比单纯提亮明显得多。 */

.uc-row::before {

  content: ''; position: absolute; left: 0; top: 0; bottom: 0; width: 2px;

  background: color-mix(in srgb, var(--uc-accent) 80%, transparent); opacity: 0;

  transition: opacity var(--uc-dur-fast) var(--uc-ease-std);

}

/* 悬停底色必须和卡片底同源、只混一点点正文色。原来混的是 surface-1（玻璃下是
   半透明白），在实底卡片上合成出来几乎等于没变 —— 悬停只有左边那根条在动。 */

.uc-row:hover { background: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 94%, var(--dsw-alias-label-primary)); }

.uc-row:hover::before, .uc-row:focus-within::before { opacity: 1; }

.uc-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-idle-primary) 16%, transparent); }

.uc-dot-warn { background: var(--dsw-alias-state-warn-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent); }

.uc-dot-err { background: var(--dsw-alias-state-error-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent); }

.uc-dot-ok { background: var(--dsw-alias-state-success-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent); }

.uc-row-main { flex: 1; min-width: 0; }

.uc-row-name { display: flex; align-items: center; gap: var(--uc-sp-2); font-weight: 400; }

.uc-row-name span:first-child { overflow-wrap: anywhere; white-space: normal; line-height: var(--uc-lh-lead); }

/* 状态徽章：图标/文字 pill。高 20，圆角全圆，12/500 —— 一列只放一个状态，

   不要再叠圆点 + 文字 + 标签三重编码。 */

.uc-tag { flex: none; display: inline-flex; align-items: center; gap: var(--uc-sp-1); height: 20px; padding: 0 8px; border-radius: 999px; font-size: var(--uc-fs-meta); line-height: var(--uc-lh-meta); font-weight: 500; background: var(--uc-inset); color: var(--dsw-alias-label-tertiary); box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep); }

.uc-tag-hot { color: var(--dsw-alias-brand-primary); }

/* 状态徽章：连上了用绿，连不上用红。

   状态色直接当文字用时对比度不够（实测 #2a9d6e 只有 2.88、#d33 只有 3.67），

   所以按主题极性压一档：浅色主题混深正文色、深色主题混浅正文色，两种主题都能过 4.5:1。

   颜色只占一小块，不抢地址那行的注意力 */

/* 「连上了」用绿色，不是业务蓝。原来这里用的是 state-business-primary，
   它和品牌色同源 —— 在玻璃皮肤下品牌色是中性黑，于是「已连接」变成一颗黑胶囊，
   和「已断开」的红放在一起完全读不出极性。 */

.uc-tag-ok { color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 72%, var(--dsw-alias-label-primary)); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); box-shadow: none; }

.uc-tag-bad { color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 76%, var(--dsw-alias-label-primary)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); box-shadow: none; }


/* 预览文本改成最多两行。原来是 nowrap + ellipsis，但少了 overflow: hidden，
   所以省略号从来没生效过 —— 96 字的长文本直接溢出，把开关和按钮挤出卡片。 */
.uc-row-pkg {
  margin-top: 4px;
  font-size: var(--uc-fs-small);
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.uc-row-note { margin-top: 4px; font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); }

.uc-row-err { margin-top: 4px; font-size: var(--uc-fs-small); color: var(--uc-danger); }

.uc-row-link { color: var(--dsw-alias-brand-primary); text-decoration: none; font-size: var(--uc-fs-small); margin-left: 4px; }

.uc-row-link:hover { text-decoration: underline; }

.uc-vers { display: flex; align-items: baseline; justify-content: flex-end; gap: var(--uc-sp-2); min-width: 128px; font-variant-numeric: tabular-nums; font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); white-space: nowrap; }

.uc-vers-next { color: var(--dsw-alias-state-success-primary); font-weight: 600; }

/* 行内操作常显：原来 opacity:0、只有 hover 才出现，键盘用户根本找不到目标。

   高频扫视的列表行不做位移（行间距只有一条发丝线，位移必然误触相邻行）。 */

/* 右侧操作区：最挤的一行有「更新 + 开关 + 更多」三个控件，窄窗口下换行后
   第二行会缩到右边参差不齐。给一个下限宽度并允许收窄，换行时也对得齐。 */
.uc-row-act { flex: none; display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: var(--uc-sp-2); opacity: 1; min-width: 0; }
@media (max-width: 560px) {
  .uc-row { flex-wrap: wrap; }
  .uc-row-act { width: 100%; justify-content: flex-start; padding-top: 4px; }
}

.uc-muted { font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); }

/* 空态：左右内边距跟卡片头对齐（原来是 16px，比头窄 4px）。
 * 另给一块极淡的内嵌底，让「这里本该有东西，现在没有」有个落点 ——
 * 以前只是几行居中的灰字飘在卡片里，和上面的说明文字同一层级，
 * 一眼分不清是空状态还是内容没加载出来。 */
.uc-empty { margin: 12px 0; padding: 20px; display: flex; flex-direction: column; align-items: center; gap: 6px; border-radius: var(--uc-r-card); background: var(--uc-inset); color: var(--dsw-alias-label-secondary); font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); text-align: center; }
.uc-empty .uc-muted { color: var(--dsw-alias-label-tertiary); }

.uc-empty-icon { width: 32px; height: var(--uc-h-md); border-radius: var(--uc-r-control); background: color-mix(in srgb, var(--uc-accent) 8%, transparent); display: flex; align-items: center; justify-content: center; color: var(--uc-accent); }

/* 功能总开关卡片：放在每个功能页最上面。开着时左侧一条强调色，关着时整张卡片
   降低饱和度，让「这个功能现在不生效」一眼能看出来。 */
.uc-feature-master { position: relative; }
/* 左侧那条竖线：缩进到卡片内侧，两端不碰圆角；颜色走半透明，不当成「选中边框」。
   关掉时换成更淡的灰，只提示「不生效」，不抢视线。 */
.uc-feature-master::before {
  content: '';
  position: absolute;
  /* 6px：落在 20px 内边距之内、标题 10px 缩进之外。
     内边距从 30 收回 20 之后，竖条也跟着左移，否则会跑到标题右边去。 */
  left: 6px;
  top: 22px;
  bottom: 22px;
  width: 2px;
  border-radius: 2px;
  background: var(--dsw-alias-state-business-primary, #4f46e5);
  opacity: .38;
}
.uc-feature-master[data-on="0"]::before { background: var(--dsw-alias-label-tertiary); opacity: .28; }
/* 竖线缩进去了，标题和正文也要跟着让开，否则文字压在线上。
   这里必须带上 .uc-card 提高权重：通用的 .uc-perf { padding: 4px 20px 12px; }
.uc-feature-master.uc-card .uc-perf { padding-left: 20px; }
.uc-feature-master[data-on="0"] { background: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 92%, var(--dsw-alias-label-primary)); }
.uc-note-warn { color: var(--dsw-alias-state-warn-primary, #b45309); }
.uc-notice { display: flex; align-items: center; justify-content: space-between; gap: var(--uc-sp-3); padding: 12px 16px; border-radius: var(--uc-r-card); background: var(--uc-inset); box-shadow: inset 0 0 0 1px var(--uc-inset-stroke); font-size: var(--uc-fs-body); }

.uc-notice-ok { color: var(--dsw-alias-state-success-primary); }

.uc-notice-err { color: var(--dsw-alias-state-error-primary); }

.uc-spark-wrap { display: flex; align-items: flex-end; gap: var(--uc-sp-2); }

.uc-spark { display: flex; align-items: flex-end; gap: 2px; height: 36px; flex: 1; min-width: 0; border-bottom: var(--uc-hairline) solid var(--uc-sep); }

/* 柱子原来 opacity .55（实测 2.06:1，不合格）。满色 + 顶部 2px 圆角，不要胶囊糖果 */

.uc-spark-bar { flex: 1; min-width: 2px; border-radius: 2px 2px 0 0; background: var(--dsw-alias-brand-primary); }

.uc-spark-cap { font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-tertiary); white-space: nowrap; }

.uc-select { appearance: none; height: var(--uc-h-md); border: var(--uc-hairline) solid var(--uc-stroke); border-radius: var(--uc-r-control); background-color: var(--uc-surface-1); background-image: linear-gradient(45deg, transparent 50%, var(--dsw-alias-label-tertiary) 50%), linear-gradient(135deg, var(--dsw-alias-label-tertiary) 50%, transparent 50%); background-position: calc(100% - 15px) 50%, calc(100% - 10px) 50%; background-size: 5px 5px, 5px 5px; background-repeat: no-repeat; color: var(--dsw-alias-label-primary); font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); padding: 0 30px 0 12px; cursor: pointer; transition: border-color var(--uc-dur-fast) var(--uc-ease-std); }

.uc-select:hover:not(:disabled) { border-color: color-mix(in srgb, var(--uc-stroke) 55%, var(--dsw-alias-label-primary)); }

/* 下拉展开的那一列是系统原生渲染的，不继承我们的样式：深色主题下会变成
   一块亮白底，浅色主题下又是系统灰。给 option 单独上色，跟着主题走。 */
.uc-select option { background-color: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.uc-select optgroup { background-color: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); }
.uc-select:disabled { opacity: .55; cursor: default; }

.uc-select:focus { border-color: color-mix(in srgb, var(--uc-accent) 60%, var(--uc-stroke)); }

.uc-row-setting { display: flex; align-items: center; justify-content: space-between; gap: var(--uc-sp-4); padding: 14px 0; border-bottom: var(--uc-hairline) solid var(--uc-sep); }

.uc-row-setting:last-of-type { border-bottom: none; }

.uc-row-text { min-width: 0; flex: 1 1 auto; }

/* 官方设置行标题是 14/22/400，不是 13/500 —— 层级靠字号和间距，不靠加粗 */

.uc-row-title { font-size: var(--uc-fs-lead); line-height: var(--uc-lh-lead); font-weight: 400; color: var(--dsw-alias-label-primary); }

.uc-row-hint { margin-top: 4px; font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-tertiary); }

.uc-row-control { flex: 0 1 auto; max-width: 62%; text-align: right; overflow-wrap: anywhere; }

/* 右侧的值：和左边标题同字号，只用颜色区分主次——

   原来这里内联写了 12px，比正文 13px 小一档，一行里两种字号看着发虚 */

.uc-row-value { font-size: var(--uc-fs-lead); line-height: var(--uc-lh-lead); color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }

.uc-progress { position: relative; height: 2px; border-radius: 999px; overflow: hidden; background: color-mix(in srgb, var(--uc-accent) 14%, transparent); margin: 0 0 8px; }

.uc-progress::after { content: ''; position: absolute; top: 0; bottom: 0; width: 35%; border-radius: 999px; background: linear-gradient(90deg, transparent, var(--uc-accent) 45%, var(--uc-accent) 55%, transparent); animation: uc-progress-slide 1.1s ease-in-out infinite; }

@keyframes uc-progress-slide { 0% { left: -35%; } 100% { left: 100%; } }

/* 外部插件注册的标签页容器。内容完全由插件自己画，这里只管留白和宽度，
   不预设任何内部结构 —— 对方的 DOM 我们不该有意见。 */
.uc-ext-tab { display: flex; flex-direction: column; gap: var(--uc-sp-3); min-width: 0; max-width: 100%; }

.uc-tab { position: relative; appearance: none; border: 0; background: transparent; padding: 8px 2px 10px; font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); color: var(--dsw-alias-label-tertiary); cursor: pointer; white-space: nowrap; transition: color var(--uc-dur-fast) var(--uc-ease-std); }

/* 非当前标签：悬停时在底部画一道淡下划线，预告「点了会切过去」。 */
.uc-tab::after { content: ''; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 2px 2px 0 0; background: color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent); opacity: 0; transition: opacity var(--uc-dur-fast) var(--uc-ease-std); }
.uc-tab:hover::after { opacity: 1; }

.uc-tab:hover { color: var(--dsw-alias-label-primary); background: transparent; }

.uc-tab[data-active="true"] { color: var(--dsw-alias-label-primary); font-weight: 500; background: transparent; box-shadow: none; }

/* 选中那条横杠。
 *
 * 必须显式写 opacity: 1 —— 上面 .uc-tab::after 的 opacity 是 0（平时藏起来，
 * 悬停才露），而这里只改了 background。同一条 ::after，opacity 不会因为换了
 * 选择器就自动恢复，结果就是选中标签的横杠也是透明的，一个都看不见。 */
.uc-tab[data-active="true"]::after { content: ''; position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; border-radius: 2px 2px 0 0; background: var(--dsw-alias-label-primary); opacity: 1; }

.uc-sources { display: flex; flex-direction: column; padding: 8px 0; }

.uc-source { display: flex; align-items: center; justify-content: space-between; gap: var(--uc-sp-4); padding: 12px 16px; }

.uc-source { transition: background-color .12s ease; }

.uc-source:hover { background: var(--uc-hover); }

.uc-source-main { min-width: 0; }

.uc-source-repo { font-size: var(--uc-fs-body); color: var(--dsw-alias-brand-primary); text-decoration: none; }

.uc-source-repo:hover { text-decoration: underline; }

.uc-source-meta { margin-top: 4px; font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); display: flex; gap: var(--uc-sp-2); flex-wrap: wrap; align-items: center; }

.uc-source-actions { display: flex; gap: var(--uc-sp-2); flex: 0 0 auto; }

.uc-guide { margin: 0 16px 16px; padding: 16px; border-radius: var(--uc-r-card); background: var(--uc-inset); box-shadow: inset 0 0 0 1px var(--uc-inset-stroke); }

.uc-guide-title { font-size: var(--uc-fs-body); font-weight: 600; margin-bottom: 8px; }

.uc-guide-steps { margin: 0; padding-left: 16px; font-size: var(--uc-prose-small); line-height: var(--uc-prose-lh); color: var(--dsw-alias-label-secondary); }

.uc-guide-actions { display: flex; gap: var(--uc-sp-2); margin-top: 12px; }

.uc-collapse { display: grid; grid-template-rows: 0fr; opacity: 0; transition: grid-template-rows .2s cubic-bezier(.4, 0, .2, 1), opacity .2s ease; }

.uc-collapse[data-open="1"] { grid-template-rows: 1fr; opacity: 1; }

.uc-collapse > * { min-height: 0; overflow: hidden; }

@keyframes uc-fade { from { opacity: 0; } to { opacity: 1; } }

.uc-about { display: flex; flex-direction: column; gap: var(--uc-sp-2); padding: 8px 16px 16px; }

.uc-about p { margin: 0; font-size: var(--uc-prose-size); line-height: var(--uc-prose-lh); }

.uc-about-desc { color: var(--dsw-alias-label-secondary); font-size: var(--uc-fs-small); }

.uc-about-links { display: flex; align-items: center; gap: var(--uc-sp-4); font-size: var(--uc-fs-small); }

.uc-about-license { color: var(--dsw-alias-label-secondary); font-size: var(--uc-fs-small); }

.uc-log { display: flex; flex-direction: column; padding: 8px 16px 16px; }

.uc-log-head { appearance: none; width: 100%; border: none; background: transparent; display: flex; align-items: center; gap: var(--uc-sp-2); padding: 8px 0; border-radius: var(--uc-r-control); cursor: pointer; color: var(--dsw-alias-label-primary); text-align: left; font: inherit; }

.uc-log-head { transition: background-color .12s ease, color .12s ease; }

.uc-log-head:hover { background: var(--uc-hover); color: var(--dsw-alias-label-primary); }

.uc-log-head:hover .uc-log-chevron { color: var(--dsw-alias-label-primary); }

.uc-log-chevron { color: var(--dsw-alias-label-secondary); font-size: var(--uc-fs-small); transition: transform .15s ease; }

.uc-log-chevron[data-open="1"] { transform: rotate(90deg); }

.uc-log-version { font-size: var(--uc-fs-body); font-weight: 600; font-variant-numeric: tabular-nums; }

.uc-log-count { margin-left: auto; font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); }

.uc-log-group { margin: 12px 0 4px; font-size: var(--uc-fs-small); font-weight: 600; color: var(--dsw-alias-label-tertiary); }

.uc-log-items { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: var(--uc-sp-1); font-size: var(--uc-prose-size); line-height: var(--uc-prose-lh); color: var(--dsw-alias-label-secondary); }

.uc-log-more { margin: 8px 0 0; padding: 4px 0; border: 0; background: none; color: var(--dsw-alias-brand-primary); font: inherit; font-size: var(--uc-fs-body); cursor: pointer; }

.uc-log-date { margin-left: 8px; font-size: var(--uc-fs-small); color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }

.uc-log-summary { padding: 12px 0; }

.uc-log-summary-head { display: flex; align-items: baseline; gap: var(--uc-sp-2); }

.uc-log-headline { margin-top: 4px; font-size: var(--uc-prose-size); line-height: var(--uc-prose-lh); color: var(--dsw-alias-label-secondary); }

.uc-log-sections { padding: 4px 0 0 16px; }

.uc-log-section + .uc-log-section { margin-top: 8px; }

.uc-design { padding: 8px 16px 16px; }

.uc-design-group { margin-top: 12px; }

.uc-hintbox { margin: 0; padding: 12px 16px; border-radius: var(--uc-r-card); background: var(--uc-inset); box-shadow: inset 0 0 0 1px var(--uc-inset-stroke); }

.uc-hintbox-title { font-size: var(--uc-fs-body); font-weight: 600; color: var(--dsw-alias-label-primary); margin-bottom: 4px; }

.uc-hintbox-list { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: var(--uc-sp-1); font-size: var(--uc-prose-small); line-height: var(--uc-prose-lh); color: var(--dsw-alias-label-secondary); }

.uc-look-text { width: 100%; box-sizing: border-box; min-height: 192px; resize: vertical; border: var(--uc-hairline) solid var(--dsw-alias-border-l4); border-radius: var(--uc-r-control); background: var(--uc-surface-1); color: var(--dsw-alias-label-primary); font-size: var(--uc-fs-small); line-height: 1.6; padding: 12px; outline: none; }

.uc-look-text:focus { border-color: var(--uc-accent); }

.uc-token-current { display: flex; align-items: baseline; gap: var(--uc-sp-2); flex-wrap: wrap; padding: 0 16px 8px; }

.uc-token-mono { font-size: var(--uc-fs-body); color: var(--dsw-alias-label-primary); }

.uc-token-current-hint { color: var(--dsw-alias-label-secondary); font-size: var(--uc-fs-small); }

.uc-token-doc { display: flex; flex-direction: column; gap: var(--uc-sp-2); padding: 8px 16px 16px; font-size: var(--uc-fs-small); line-height: 1.6; color: var(--dsw-alias-label-secondary); }

.uc-token-doc p { margin: 0; }

.uc-token-links { display: flex; flex-wrap: wrap; gap: var(--uc-sp-4); }

.uc-token-link { color: var(--dsw-alias-brand-primary); text-decoration: none; }

.uc-token-link:hover { text-decoration: underline; }

.uc-changelog { margin-top: 8px; padding: 12px 14px; border-radius: var(--uc-r-control); background: var(--uc-inset); box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep); font-size: var(--uc-fs-small); line-height: 1.6; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; max-height: 160px; overflow: auto; }

.uc-install { display: flex; gap: var(--uc-sp-2); padding: 8px 16px 4px; }

.uc-install input, .uc-search input { box-sizing: border-box; border: var(--uc-hairline) solid var(--dsw-alias-border-l4); border-radius: var(--uc-r-control); background: var(--uc-surface-1); color: var(--dsw-alias-label-primary); font-size: var(--uc-fs-body); padding: 8px 12px; outline: none; transition: border-color .15s ease; }

.uc-install input { flex: 1; }

.uc-search { padding: 8px 16px 4px; }

.uc-search input { width: 100%; }

.uc-install input:focus, .uc-search input:focus { border-color: var(--uc-accent); }

.uc-toolbar { display: flex; align-items: center; gap: var(--uc-sp-2); flex-wrap: wrap; }

.uc-perf { padding: 4px 20px 18px; display: flex; flex-direction: column; gap: 0; }

.uc-perf-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--uc-sp-2); }

/* 阴影只写一次：以前两行 box-shadow 叠着，后一行把前一行整个覆盖。 */
.uc-perf-stat { border-radius: var(--uc-r-card); padding: 12px 16px; background: var(--uc-inset); box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep), inset 0 1px 0 var(--uc-highlight); }

.uc-perf-value { font-size: var(--uc-fs-title); font-weight: 600; font-variant-numeric: tabular-nums; }

.uc-perf-cap { font-size: var(--uc-fs-small); font-weight: 400; color: var(--dsw-alias-label-secondary); }

.uc-perf-label { margin-top: 4px; font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); }

.uc-perf-hint { margin: 0; font-size: var(--uc-fs-small); color: var(--dsw-alias-label-secondary); }

.uc-typer { display: flex; align-items: center; gap: var(--uc-sp-2); }

/* 滑块自己画，不用浏览器默认的那套。
 *
 * 只用 accent-color 时，轨道和滑块都是系统原生渲染的：和这个面板的圆角、
 * 配色、高度都对不上，而且拖动时是原生在画，和我们的更新节奏不同步，
 * 手感就是一格一格地跳。
 *
 * 自己画之后有两点好处：
 *   ① 外观和开关、按钮同一套 token，粗细圆角一致；
 *   ② 用 will-change 把滑块提成独立图层，拖动时只挪位置，
 *      不触发周围元素重排 —— 这是「顺不顺」的关键。 */
.uc-typer input[type="range"] {
  -webkit-appearance: none;
  appearance: none;
  width: 160px;
  height: 20px;
  margin: 0;
  background: transparent;
  cursor: pointer;
}

/* 轨道 */
.uc-typer input[type="range"]::-webkit-slider-runnable-track {
  height: 4px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent);
}

.uc-typer input[type="range"]::-moz-range-track {
  height: 4px;
  border-radius: 2px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent);
}

/* 滑块：16px 圆点，和开关的滑块同一档尺寸。
   will-change: transform 让它单独一层，拖动只改合成层位置。 */
.uc-typer input[type="range"]::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 16px;
  height: 16px;
  margin-top: -6px;
  border: 0;
  border-radius: 50%;
  background: var(--dsw-alias-brand-primary);
  box-shadow: var(--uc-shadow-dot-lg);
  will-change: transform;
  transition: box-shadow var(--uc-dur-fast) var(--uc-ease-std);
}

.uc-typer input[type="range"]::-moz-range-thumb {
  width: 16px;
  height: 16px;
  border: 0;
  border-radius: 50%;
  background: var(--dsw-alias-brand-primary);
  box-shadow: var(--uc-shadow-dot-lg);
}

.uc-typer input[type="range"]:hover::-webkit-slider-thumb {
  box-shadow: var(--uc-shadow-dot-lg), 0 0 0 4px color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent);
}

.uc-typer input[type="range"]:active::-webkit-slider-thumb {
  box-shadow: var(--uc-shadow-dot-lg), 0 0 0 6px color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent);
}

.uc-typer input[type="range"]:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
  border-radius: var(--uc-r-control);
}

.uc-typer input[type="range"]:disabled {
  cursor: default;
  opacity: .5;
}

.uc-typer-value { font-size: var(--uc-fs-body); min-width: 32px; text-align: right; font-variant-numeric: tabular-nums; }

.uc-color3-card { margin: 10px 0 14px; animation: none !important; }

.uc-color3 { display: flex; gap: var(--uc-sp-2); align-items: center; padding: 12px 16px; }

.uc-color3-input { width: 44px; height: 26px; padding: 0; border: var(--uc-hairline) solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-sm); background: transparent; cursor: pointer; }

.uc-color3-input::-webkit-color-swatch-wrapper { padding: 2px; }

.uc-color3-input::-webkit-color-swatch { border: none; border-radius: 6px; }

.uc-folder-actions { display: flex; flex-wrap: wrap; gap: var(--uc-sp-2); padding: 8px 16px 12px; }

.uc-folder-hint { margin: 0; padding: 0 16px 16px; font-size: var(--uc-fs-small); line-height: 1.6; color: var(--dsw-alias-label-secondary); }

.uc-foot { display: flex; align-items: center; justify-content: space-between; gap: var(--uc-sp-3); color: var(--dsw-alias-label-secondary); font-size: var(--uc-fs-small); flex-wrap: wrap; }

.uc-foot a { color: var(--dsw-alias-label-secondary); text-decoration: none; }

.uc-foot a:hover { color: var(--dsw-alias-label-primary); }

/* ---- 入场：列表行自上而下依次出现，28ms 一档，第 7 项起不再累加 ----

   单项 240ms + 6×28ms ≈ 408ms；超过 500ms 就像在等加载。

   只靠 data-enter 触发，切标签页回来不会重播。 */

@keyframes uc-row-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }

.uc-root[data-enter] .uc-row { animation: uc-row-in var(--uc-dur-base) var(--uc-ease-enter) both; }

.uc-root[data-enter] .uc-row:nth-child(1) { animation-delay: 0ms; }

.uc-root[data-enter] .uc-row:nth-child(2) { animation-delay: 28ms; }

.uc-root[data-enter] .uc-row:nth-child(3) { animation-delay: 56ms; }

.uc-root[data-enter] .uc-row:nth-child(4) { animation-delay: 84ms; }

.uc-root[data-enter] .uc-row:nth-child(5) { animation-delay: 112ms; }

.uc-root[data-enter] .uc-row:nth-child(6) { animation-delay: 140ms; }

.uc-root[data-enter] .uc-row:nth-child(n+7) { animation-delay: 168ms; }

/* ---- 标签页切换：不做整页动画 ----

   切标签是这一页最高频的动作，加过渡等于每次都在等；下划线的颜色过渡已经够表达状态变化。 */

/* ---- 行内「更多操作」：默认收起，点 ⋯ 在行下方展开 ----

   不做浮层是刻意的：卡片有 overflow:hidden 裁圆角，浮层会被裁掉；

   展开式既不会裁，也不用算坐标。 */

.uc-row { position: relative; }

.uc-row-extra { display: flex; flex-wrap: wrap; align-items: center; gap: var(--uc-sp-2); margin-top: 8px; padding-top: 8px; border-top: var(--uc-hairline) solid var(--uc-sep); }

.uc-row-extra .uc-btn { height: var(--uc-h-sm); font-size: var(--uc-fs-small); }

/* ---- 折叠区：用原生 details/summary，自带展开语义和键盘操作 ---- */

/* 左右内边距跟卡片头对齐。
 *
 * 卡片头是 20px，这里原来是 16px —— 同一张卡片里标题从 20 起、
 * 展开后的内容从 16 起，差 4px 一眼能看出错位。 */
.uc-disclose { padding: 0 20px; }

.uc-disclose-summary { display: flex; align-items: center; gap: var(--uc-sp-2); padding: 10px 20px; cursor: pointer; font-size: var(--uc-fs-lead); line-height: var(--uc-lh-lead); font-weight: 500; color: var(--dsw-alias-label-primary); list-style: none; }

.uc-disclose-summary::-webkit-details-marker { display: none; }

.uc-disclose-summary::after { content: '⌄'; margin-left: auto; color: var(--dsw-alias-label-tertiary); transition: transform var(--uc-dur-fast) var(--uc-ease-std); }

.uc-disclose[open] > .uc-disclose-summary::after { transform: rotate(180deg); }

/* 折叠行悬停：整行可点，就必须整行有反馈。
 *
 * 以前没有这条，鼠标移到「性能诊断」那一行上什么都没变 ——
 * 和提示词页的折叠卡（有悬停底色）是两种手感。这里补上同样的反馈。
 * 负外边距把高亮铺到 20px 内边距之外，视觉上仍是整行，内容不跟着缩进。 */
.uc-disclose-summary { margin: 0 -20px; padding: 16px 20px; transition: background-color var(--uc-dur-fast) var(--uc-ease-std); }
.uc-disclose-summary:hover { background: var(--uc-hover); }
.uc-disclose-summary:active { background: color-mix(in srgb, var(--uc-hover) 70%, var(--dsw-alias-label-primary) 4%); }

.uc-disclose-summary:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; border-radius: var(--dsw-radius-sm); }

.uc-disclose-body { padding-bottom: 8px; }

.uc-disclose-body .uc-row-setting:first-of-type { padding-top: 4px; }

.uc-disclose-meta { margin-left: auto; margin-right: 8px; font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }

.uc-disclose-flat > .uc-disclose-summary::after { margin-left: 0; }

/* 危险区：全页唯一一处红框，用间距（48px）而不是更大的字号表达「这里不一样」 */

.uc-we { margin-top: 8px; }
/* 「从 Wallpaper Engine 选择」和「选择本地图片 / 视频」并排，
   中间留 8px；窄窗口下换行也不会挤在一起。 */
.uc-we-gap { display: inline-block; width: 8px; }
.uc-we-note { margin-top: 8px; }
/* 提示和选择结果不参与并排，各自占一整行。 */
.uc-we > .uc-note, .uc-we > .uc-notice { display: block; }
/* 通用 .uc-notice-inline 是给卡片内边距 16px 的场景写的（margin 0 16px），
   这里外层已经是 20px，再叠 16px 会缩进得莫名其妙，直接归零。 */
.uc-we-notice { margin: 8px 0 0 !important; }
@media (max-width: 560px) {
  .uc-we-gap { display: block; width: auto; height: 8px; }
}

.uc-we-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: var(--uc-sp-2); margin-top: 12px; }

.uc-we-card { appearance: none; position: relative; display: flex; flex-direction: column; gap: 0; padding: 0; overflow: hidden; border: var(--uc-hairline) solid var(--dsw-alias-settings-card-stroke); border-radius: var(--uc-r-card); background: var(--dsw-alias-settings-card-fill); cursor: pointer; text-align: left; transition: border-color var(--uc-dur-fast) var(--uc-ease-std), box-shadow var(--uc-dur-fast) var(--uc-ease-std); }

.uc-we-card:hover { border-color: color-mix(in srgb, var(--dsw-alias-settings-card-stroke) 62%, var(--dsw-alias-label-primary)); box-shadow: var(--uc-shadow-2); }

.uc-we-card:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }

.uc-we-thumb { display: block; width: 100%; aspect-ratio: 16 / 10; object-fit: cover; background: var(--uc-surface-2); }

.uc-we-thumb-empty { display: block; width: 100%; aspect-ratio: 16 / 10; background: var(--uc-surface-2); }

.uc-we-title { padding: 8px 8px 0; font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.uc-we-badge { padding: 2px 8px 8px; font-size: var(--uc-fs-meta); line-height: var(--uc-lh-meta); color: var(--dsw-alias-label-tertiary); }

.uc-we-card[data-active="1"] { border-color: var(--uc-accent); box-shadow: 0 0 0 1px var(--uc-accent); }

.uc-we-card[data-active="1"] .uc-we-badge { color: var(--uc-accent); }

.uc-we-card[data-playable="1"] .uc-we-badge { color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 76%, var(--dsw-alias-label-primary)); }

/* ---- 骨架屏：首次加载用等高骨架，不要空转圈 ---- */

.uc-skeleton { display: flex; flex-direction: column; gap: var(--uc-sp-2); }

.uc-skeleton-row { display: flex; flex-direction: column; gap: var(--uc-sp-2); padding: 16px; border-radius: var(--uc-r-card); background: var(--dsw-alias-settings-card-fill); border: var(--uc-hairline) solid var(--dsw-alias-settings-card-stroke); }

.uc-skeleton-bar { height: 12px; border-radius: var(--dsw-radius-xs); background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); animation: uc-skeleton-pulse 1.4s ease-in-out infinite; }

.uc-skeleton-bar-sm { height: 10px; }

@keyframes uc-skeleton-pulse { 0%, 100% { opacity: .5; } 50% { opacity: .95; } }

.uc-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

/* ---- 确认弹窗 ---- */

.uc-modal-mask { position: fixed; inset: 0; z-index: 2000; display: flex; align-items: center; justify-content: center; padding: 24px; background: var(--dsw-alias-bg-mask-2, rgba(0, 0, 0, .32)); animation: uc-fade 120ms var(--uc-ease-std); }

.uc-modal { width: min(440px, 100%); display: flex; flex-direction: column; gap: var(--uc-sp-3); padding: 20px; border: var(--uc-hairline) solid var(--uc-stroke); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-settings-card-fill); box-shadow: var(--uc-shadow-3), inset 0 1px 0 var(--uc-highlight); }

.uc-modal-title { font-size: var(--uc-fs-lead); line-height: var(--uc-lh-lead); font-weight: 500; color: var(--dsw-alias-label-primary); }

.uc-modal-body { font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); color: var(--dsw-alias-label-tertiary); }

.uc-modal-actions { display: flex; justify-content: flex-end; gap: var(--uc-sp-2); margin-top: 4px; }

.uc-btn-danger-solid:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 88%, var(--dsw-alias-label-primary)); }

/* 无障碍：系统要求减少动效时保留状态反馈，只去掉位移。

   注意是 120ms 而不是 0ms —— 设成 0 会让开关「瞬间跳」，失去因果感。 */

@media (prefers-reduced-motion: reduce) {

  .uc-root, .uc-root *, .uc-root *::before, .uc-root *::after {

    animation-duration: 1ms !important;

    animation-iteration-count: 1 !important;

    transition-duration: 120ms !important;

  }

  .uc-root[data-enter] .uc-row { animation: none; }

}

/* ── 提示词面板 ──────────────────────────────────────────────
   这一块原来被插进了 BANNER_CSS（横幅的样式表），所以面板完全没样式：
   字段横排、输入框溢出、卡片被顶出视口。现在放回主样式表。 */

.uc-prompt-editor-flat { margin-top: 4px; }
/* 输入框 + 按钮并排：模型那一行要在右边放一个「获取」。 */
.uc-field-inline { display: flex; align-items: center; gap: var(--uc-sp-2); }
.uc-field-inline > input, .uc-field-inline > select { flex: 1; min-width: 0; }
.uc-field-inline > .uc-btn { flex: none; }
/* 试出来的图：限宽限高，别把整页撑开。 */
.uc-img-preview { display: flex; flex-direction: column; gap: var(--uc-sp-2); padding: 0 20px 12px; }
.uc-img-preview > img { max-width: 100%; max-height: 320px; border-radius: var(--uc-r-card); box-shadow: var(--uc-shadow-1); align-self: flex-start; }

.uc-img-history { display: flex; flex-direction: column; gap: 8px; padding: 0 20px 12px; }
.uc-img-history-head { display: flex; align-items: center; gap: 10px; }
.uc-img-history-title { font-weight: 600; }
.uc-img-history-clear { margin-left: auto; }
.uc-img-history-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 10px; }
.uc-img-history-item { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.uc-img-history-item img { width: 100%; height: 140px; object-fit: cover; border-radius: var(--uc-r-card); box-shadow: var(--uc-shadow-1); background: var(--uc-inset); }
.uc-img-history-prompt { font-size: 12px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.uc-img-history-meta { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.uc-img-history-empty { color: var(--dsw-alias-label-secondary); font-size: 13px; padding: 4px 0; }

/* 生图等待：转圈 + 文案。 */
.uc-img-loading { display: flex; align-items: center; gap: 8px; padding: 4px 20px 12px; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.uc-img-spinner { width: 14px; height: 14px; border-radius: 50%; border: 2px solid color-mix(in srgb, var(--uc-accent) 25%, transparent); border-top-color: var(--uc-accent); animation: uc-img-spin .7s linear infinite; flex: none; }
@keyframes uc-img-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .uc-img-spinner { animation: none; opacity: .7; } }

.uc-img-gif-toggle { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--dsw-alias-label-secondary); cursor: pointer; margin-left: auto; }
.uc-img-gif-toggle input { width: auto; height: auto; margin: 0; accent-color: var(--uc-accent); }

/* 清空记录弹窗里的勾选项。 */
.uc-img-clear-option { display: flex; align-items: flex-start; gap: 8px; margin-top: 10px; color: var(--dsw-alias-label-primary); cursor: pointer; }
.uc-img-clear-option input { width: auto; height: auto; margin: 2px 0 0; accent-color: var(--uc-accent); flex: none; }
.uc-img-clear-option > span { display: flex; flex-direction: column; gap: 2px; }
.uc-img-clear-option small { font-size: 12px; color: var(--dsw-alias-label-tertiary); }

/* 历史缩略图：GIF 角标。 */
.uc-img-history-thumb { position: relative; }
.uc-img-history-gif { position: absolute; left: 6px; bottom: 6px; padding: 1px 6px; border-radius: 999px; font-size: 11px; line-height: 16px; background: rgba(0,0,0,.62); color: #fff; pointer-events: none; }

/* ── 提示词卡片：头部整条可点，收起 / 展开 ── */
/* 折叠卡的头必须和它上面那张「总开关」卡片用同一套度量。
 *
 * 原来是 14px 16px、无底色、无下边框；总开关那头是 16px 20px、有 2.5% 底色、
 * 有发丝下边框。同一列卡片里，第一张比后面几张高 4px、左右还各窄 4px，
 * 叠在一起就是两套控件拼出来的效果。这里统一到 16px 20px + 同样的底色和下边框。 */
.uc-pp-head { appearance: none; width: 100%; box-sizing: border-box; display: flex; align-items: center; gap: 10px; padding: 16px 20px; border: 0; border-bottom: var(--uc-hairline) solid var(--uc-sep); border-radius: 0; background: color-mix(in srgb, var(--dsw-alias-label-primary) 2.5%, transparent); color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer; transition: background-color var(--uc-dur-fast) var(--uc-ease-std); }
.uc-pp-head:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent); }
.uc-pp-head:active { background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); }
.uc-pp-head:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
/* 箭头挪到最右。
 *
 * 原来箭头在最左、标题跟在后面，而上面那张总开关卡片的标题前面是一道竖条，
 * 两套视觉语言挨着放，第一行像「⌄ 这个功能的总开关」、第二行像「▏标题」，
 * 左边缘对不齐。箭头移到右侧后，左边统一留给标题。 */
.uc-pp-chev { order: 2; flex: none; width: 14px; text-align: center; font-size: 13px; line-height: 1; color: var(--dsw-alias-label-tertiary); transition: transform var(--uc-dur-base) var(--uc-ease-std); }
.uc-pp-card[data-open="0"] .uc-pp-chev { transform: rotate(-90deg); }
.uc-pp-title { order: 0; flex: 1; min-width: 0; font-size: var(--uc-fs-lead); line-height: var(--uc-lh-lead); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 条数胶囊排在标题和箭头之间。 */
.uc-pp-meta { order: 1; flex: none; display: inline-flex; margin-left: auto; }
/* 下边框已经在 .uc-pp-head 上，身体不再重复画一条，否则展开时是两条线。 */
.uc-pp-body { border-top: 0; }
.uc-pp-body[hidden] { display: none; }

.uc-prompt-foot { display: flex; gap: var(--uc-sp-2); padding: 10px 20px 12px; }

/* 提示词面板的编辑器布局。
   之前这些类没有任何样式，所以两个字段直接叠在一起、输入框宽度不受限，
   横向溢出把整张卡片顶出了视口左边。 */
.uc-prompt-editor {
  display: flex;
  flex-direction: column;
  gap: var(--uc-sp-3);
  padding: 14px 16px 16px;
  border-top: var(--uc-hairline) solid var(--uc-sep);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 2%, transparent);
  min-width: 0;
}
.uc-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.uc-field-label {
  font-size: var(--uc-fs-small);
  line-height: var(--uc-lh-small);
  color: var(--dsw-alias-label-secondary);
}

.uc-field input,
.uc-field textarea,
.uc-field select {
  width: 100%;
  box-sizing: border-box;
  min-width: 0;
  font: inherit;
  color: var(--dsw-alias-label-primary);
  background-color: var(--dsw-alias-settings-card-fill);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--uc-r-control);
  height: var(--uc-h-md);
  transition: border-color var(--uc-dur-fast) var(--uc-ease-std);
}

.uc-field input,
.uc-field textarea {
  padding: 9px 12px;
}

/* textarea 的高度由 rows 决定；上面那条 height: var(--uc-h-md) 是给单行控件的。 */
.uc-field textarea {
  height: auto;
  min-height: var(--uc-h-md);
}

/* select 用 32px 高 + 上下 0 内边距，文字才不会被裁；右侧留出箭头的位置。 */
.uc-field select {
  padding: 0 30px 0 12px;
}

    /* 悬停只提边框，不动底色 —— 底色一动，整页又回到「灰块叠灰块」的样子。 */
    .uc-field input:hover:not(:disabled),
    .uc-field textarea:hover:not(:disabled),
    .uc-field select:hover:not(:disabled) {
      border-color: var(--dsw-alias-border-l4);
    }
.uc-field textarea {
  resize: vertical;
  line-height: 1.6;
}
    /* 聚焦不再画 2px 实线框（太跳），改成边框变强调色 + 一圈淡光晕。
     * 键盘用户靠光晕定位，鼠标用户不会觉得界面在闪。 */
    .uc-field input:focus-visible,
    .uc-field textarea:focus-visible,
    .uc-field select:focus-visible {
      outline: none;
      border-color: var(--dsw-alias-state-business-primary, #4f46e5);
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 16%, transparent);
    }
.uc-prompt-editor-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--uc-sp-3);
  flex-wrap: wrap;
}
.uc-prompt-editor-actions {
  display: flex;
  gap: var(--uc-sp-2);
}
/* 行内的输入组（地址 / 模型 / 密钥这种并排的） */
.uc-field-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: var(--uc-sp-3);
  min-width: 0;
}

.uc-field-note { margin: 0; font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-tertiary); }

/* 这四条原来被塞进 BANNER_CSS（按需挂载的横幅样式表），
   没横幅时整段不在 DOM 里，所以它们一直没生效。放回主样式表。 */
.uc-stack { display: flex; flex-direction: column; gap: var(--uc-sp-3); }
/* 标签页保持挂载：display:contents 让子卡片仍按原来的方式排；hidden 时彻底藏起来。 */
.uc-tabpane { display: contents; }
.uc-tabpane[hidden] { display: none !important; }
/* hidden 属性必须真的藏住：浏览器默认的 [hidden] { display: none } 权重最低，
   会被上面那条 display: flex 覆盖，于是 hidden 形同虚设。这里补一条压住它。 */
.uc-stack[hidden] { display: none !important; }

.uc-note { margin: 0; padding: 12px 20px 0; font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-tertiary); }

.uc-notice-inline { margin: 0 16px 12px; }

.uc-group-head h3 { margin: 0; font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); font-weight: 500; color: var(--dsw-alias-label-primary); }


/* ═══════════════════════════════════════════════════════════════════
   排版美化 v2 —— 统一视觉语言
   只覆盖外观：圆角、层次、间距、标签栏、卡片头、按钮、表单、空状态与历史画廊。
   主题色全部走 DSH 官方 token；品牌强调用 state-business-primary（玻璃皮肤下
   brand-primary 可能是中性色，按钮会失去蓝色）。
   ═══════════════════════════════════════════════════════════════════ */

.uc-root {
  --uc-brand: var(--dsw-alias-state-business-primary, #4f46e5);
  --uc-brand-soft: color-mix(in srgb, var(--uc-brand) 12%, transparent);
  --uc-brand-softer: color-mix(in srgb, var(--uc-brand) 6%, transparent);
  --uc-elevate-1: 0 1px 2px rgba(15, 23, 42, .05), 0 10px 28px -18px rgba(15, 23, 42, .24);
  --uc-elevate-2: 0 1px 2px rgba(15, 23, 42, .06), 0 22px 48px -24px rgba(15, 23, 42, .34);
  --uc-h-sm: 30px;
  --uc-h-md: 36px;
  --uc-h-lg: 42px;
  --uc-row-py: 13px;
  --uc-row-px: 22px;
  gap: 14px;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

/* ── 顶部标题卡 ─────────────────────────────────────────────── */

.uc-head {
  position: relative;
  overflow: hidden;
  isolation: isolate;
  display: block;
  padding: 24px 26px 23px;
  border-radius: 22px;
  background:
    radial-gradient(115% 165% at 100% 0%, color-mix(in srgb, var(--uc-brand) 20%, transparent) 0%, transparent 58%),
    radial-gradient(90% 140% at 0% 100%, color-mix(in srgb, #8b5cf6 12%, transparent) 0%, transparent 62%),
    linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 92%, var(--uc-brand) 8%) 0%, var(--dsw-alias-settings-card-fill) 64%);
  box-shadow: 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-settings-card-stroke) 88%, var(--uc-brand) 12%), var(--uc-elevate-2), inset 0 1px 0 var(--uc-highlight);
  backdrop-filter: blur(18px) saturate(1.2);
  -webkit-backdrop-filter: blur(18px) saturate(1.2);
}

.uc-head::after {
  content: '';
  position: absolute;
  z-index: -1;
  right: -48px;
  top: -72px;
  width: 240px;
  height: 240px;
  border-radius: 50%;
  background: radial-gradient(circle at 35% 35%, color-mix(in srgb, var(--uc-brand) 28%, transparent), transparent 66%);
  pointer-events: none;
}

.uc-head-inner { position: relative; z-index: 1; display: flex; align-items: center; gap: 16px; min-width: 0; }

.uc-head-mark {
  flex: none;
  width: 48px;
  height: 48px;
  border-radius: 15px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
  background: linear-gradient(145deg, color-mix(in srgb, var(--uc-brand) 82%, #ffffff) 0%, var(--uc-brand) 46%, color-mix(in srgb, var(--uc-brand) 78%, #000000) 100%);
  box-shadow: 0 10px 20px -10px color-mix(in srgb, var(--uc-brand) 70%, transparent), inset 0 1px 0 rgba(255, 255, 255, .38);
}

.uc-head-mark svg { display: block; }
.uc-head-copy { min-width: 0; }

.uc-kicker {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 9px;
  margin: 0 0 8px;
  border-radius: 999px;
  font-size: 11.5px;
  line-height: 22px;
  letter-spacing: .06em;
  font-weight: 600;
  color: var(--uc-brand);
  background: color-mix(in srgb, var(--uc-brand) 11%, transparent);
  box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 24%, transparent);
}

.uc-title { margin: 0 0 4px; font-size: 28px; line-height: 36px; font-weight: 700; letter-spacing: -.025em; }
.uc-sub { color: var(--dsw-alias-label-secondary); font-size: 14px; line-height: 22px; }

/* ── 标签栏：悬浮胶囊轨 ─────────────────────────────────────── */

.uc-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px;
  margin: 0;
  width: 100%;
  max-width: 100%;
  flex-wrap: nowrap;
  overflow-x: auto;
  scrollbar-width: none;
  border-bottom: 0;
  border-radius: 16px;
  background: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 84%, var(--dsw-alias-label-primary) 16%);
  box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep), 0 1px 2px rgba(15, 23, 42, .04);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}
.uc-root .uc-tabs {
  box-sizing: border-box;
  box-shadow:
    inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 22%, var(--uc-sep)),
    0 3px 10px -6px color-mix(in srgb, var(--uc-brand) 38%, transparent);
  background:
    linear-gradient(90deg,
      color-mix(in srgb, var(--uc-brand) 10%, var(--dsw-alias-settings-card-fill)) 0%,
      color-mix(in srgb, #8b5cf6 6%, var(--dsw-alias-settings-card-fill)) 28%,
      color-mix(in srgb, var(--dsw-alias-settings-card-fill) 96%, #ffffff 4%) 50%,
      color-mix(in srgb, #8b5cf6 6%, var(--dsw-alias-settings-card-fill)) 72%,
      color-mix(in srgb, var(--uc-brand) 10%, var(--dsw-alias-settings-card-fill)) 100%);
}

.uc-tabs::-webkit-scrollbar { display: none; }

.uc-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  flex: none;
  padding: 8px 13px;
  border-radius: 11px;
  font-size: 13.5px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  transition: color var(--uc-dur-fast) var(--uc-ease-std), background-color var(--uc-dur-fast) var(--uc-ease-std), box-shadow var(--uc-dur-fast) var(--uc-ease-std);
}
.uc-tab::after { display: none !important; content: none; }
.uc-tab:hover { color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent); }
.uc-tab:active { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }
.uc-tab[data-active="true"] {
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  background: var(--uc-surface-1);
  box-shadow: 0 1px 2px rgba(15, 23, 42, .10), 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent);
}
.uc-tab-icon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex: none; color: var(--dsw-alias-label-tertiary); transition: color var(--uc-dur-fast) var(--uc-ease-std); }
.uc-tab-icon svg { display: block; }
.uc-tab:hover .uc-tab-icon { color: var(--dsw-alias-label-secondary); }
.uc-tab[data-active="true"] .uc-tab-icon { color: var(--uc-brand); }
.uc-tab-label { white-space: nowrap; }
.uc-tab-badge { display: inline-flex; align-items: center; justify-content: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px; background: var(--uc-brand); color: #ffffff; font-size: 10.5px; line-height: 18px; font-weight: 700; font-variant-numeric: tabular-nums; box-shadow: 0 2px 6px -2px color-mix(in srgb, var(--uc-brand) 60%, transparent); }

/* ── 卡片与卡片头 ──────────────────────────────────────────── */

.uc-stack { gap: 14px; }

.uc-card {
  border-radius: 18px;
  background: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 94%, var(--dsw-alias-label-primary) 6%) 0%, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 97%, var(--dsw-alias-label-primary) 3%) 140px, var(--dsw-alias-settings-card-fill) 100%);
  box-shadow: 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-settings-card-stroke) 92%, transparent), var(--uc-elevate-1), inset 0 1px 0 var(--uc-highlight);
  backdrop-filter: blur(16px) saturate(1.16);
  -webkit-backdrop-filter: blur(16px) saturate(1.16);
}

@media (hover: hover) and (pointer: fine) {
  .uc-card:hover {
    box-shadow: 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-settings-card-stroke) 62%, var(--uc-brand) 16%), var(--uc-elevate-2), inset 0 1px 0 var(--uc-highlight);
  }
}

.uc-card-head {
  padding: 14px 22px;
  gap: 12px;
  background: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-label-primary) 3.4%, transparent), color-mix(in srgb, var(--dsw-alias-label-primary) .8%, transparent));
}

.uc-card-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding-left: 0;
  font-size: 15px;
  line-height: 24px;
  font-weight: 600;
  letter-spacing: -.01em;
}
.uc-card-title::before {
  position: static;
  flex: none;
  width: 6px;
  height: 6px;
  margin: 0;
  border-radius: 50%;
  background: var(--uc-brand);
  box-shadow: 0 0 0 3px var(--uc-brand-soft);
}
.uc-feature-master .uc-card-title::before { display: none; }

.uc-group-head { padding: 10px 22px; gap: 8px; }
.uc-group-label, .uc-group-head h3 { font-weight: 600; letter-spacing: .01em; }
.uc-group-count { min-width: 24px; height: 20px; padding: 0 8px; font-weight: 600; }

/* ── 按钮与开关 ────────────────────────────────────────────── */

.uc-btn { border-radius: 11px; padding: 0 14px; font-size: 13.5px; font-weight: 500; }
.uc-icon-btn { width: 30px; border-radius: 9px; }
.uc-btn-ghost { padding: 0 10px; }



.uc-chip { height: 22px; padding: 0 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600; letter-spacing: .01em; }
.uc-tag { height: 22px; padding: 0 9px; border-radius: 999px; font-weight: 600; }

/* ── 表单 ──────────────────────────────────────────────────── */

.uc-field { gap: 7px; }
.uc-field-label { font-size: 12.5px; line-height: 18px; font-weight: 550; letter-spacing: .01em; color: var(--dsw-alias-label-secondary); }

.uc-field input,
.uc-field textarea,
.uc-field select,
.uc-select {
  border-radius: 11px;
  border-color: color-mix(in srgb, var(--uc-stroke) 80%, transparent);
  background-color: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 96%, var(--dsw-alias-label-primary) 4%);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, .03);
}

.uc-field input,
.uc-field select { height: 36px; }
.uc-field input,
.uc-field textarea { padding: 8px 12px; }
.uc-field select { padding: 0 32px 0 12px; }
.uc-field input::placeholder,
.uc-field textarea::placeholder { color: color-mix(in srgb, var(--dsw-alias-label-tertiary) 80%, transparent); }

.uc-field input:hover:not(:disabled),
.uc-field textarea:hover:not(:disabled),
.uc-field select:hover:not(:disabled),
.uc-select:hover:not(:disabled) { border-color: color-mix(in srgb, var(--uc-brand) 35%, var(--uc-stroke)); }

.uc-field input:focus-visible,
.uc-field textarea:focus-visible,
.uc-field select:focus-visible {
  outline: none;
  border-color: var(--uc-brand);
  box-shadow: 0 0 0 3px var(--uc-brand-soft);
}

.uc-field-row { gap: 14px; }
.uc-field-row-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }

.uc-prompt-editor { gap: 14px; padding: 16px 22px 18px; border-top-color: var(--uc-sep); }
.uc-prompt-editor-flat { margin-top: 0; padding-top: 18px; }

.uc-prompt-foot, .uc-prompt-editor-foot { gap: 10px; align-items: center; }

/* ── 间距节奏：统一横向 22px ───────────────────────────────── */

.uc-note { padding: 12px 22px 0; }
.uc-perf { padding: 4px 22px 18px; }
.uc-feature-master.uc-card .uc-perf { padding-left: 22px; }
.uc-prompt-foot { padding: 12px 22px 14px; }
.uc-pp-head { padding: 15px 22px; gap: 10px; background: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-label-primary) 3.4%, transparent), color-mix(in srgb, var(--dsw-alias-label-primary) .8%, transparent)); }
.uc-pp-head:hover { background: color-mix(in srgb, var(--uc-brand) 5%, color-mix(in srgb, var(--dsw-alias-label-primary) 3.4%, transparent)); }
.uc-pp-head:active { background: color-mix(in srgb, var(--uc-brand) 8%, color-mix(in srgb, var(--dsw-alias-label-primary) 3.4%, transparent)); }
.uc-pp-title { font-size: 15px; line-height: 24px; font-weight: 600; letter-spacing: -.01em; }
.uc-pp-chev { width: 26px; height: 26px; display: inline-flex; align-items: center; justify-content: center; border-radius: 999px; background: var(--uc-surface-2); box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep); font-size: 14px; }
.uc-pp-card[data-open="1"] .uc-pp-chev { color: var(--uc-brand); background: var(--uc-brand-soft); box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 24%, transparent); }

.uc-disclose { padding: 0 22px; }
.uc-disclose-summary { margin: 0 -22px; padding: 15px 22px; }
.uc-source { padding: 13px 22px; }
.uc-guide { margin: 0 22px 18px; padding: 16px 18px; }
.uc-img-preview { padding: 0 22px 14px; gap: 10px; }
.uc-img-preview > img { border-radius: 14px; max-height: 360px; box-shadow: 0 0 0 var(--uc-hairline) var(--uc-sep), 0 14px 30px -18px rgba(15, 23, 42, .35); }
.uc-notice-inline { margin: 0 22px 12px; }
.uc-empty { margin: 14px 22px; padding: 22px; border-radius: 14px; }
.uc-install, .uc-search { padding-left: 22px; padding-right: 22px; }
.uc-install { padding-top: 12px; padding-bottom: 6px; }
.uc-folder-actions { padding-left: 22px; padding-right: 22px; }
.uc-folder-hint { padding-left: 22px; padding-right: 22px; }
.uc-toolbar { padding: 0 2px; }
.uc-foot { padding: 4px 4px 0; font-size: 12px; }

.uc-install input, .uc-search input {
  height: 36px;
  border-radius: 11px;
  border-color: color-mix(in srgb, var(--uc-stroke) 80%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 96%, var(--dsw-alias-label-primary) 4%);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, .03);
}
.uc-install input:focus, .uc-search input:focus { border-color: var(--uc-brand); box-shadow: 0 0 0 3px var(--uc-brand-soft); }

/* ── 统计卡 / 性能页 ───────────────────────────────────────── */

.uc-stats { gap: 12px; }
.uc-stat { padding: 18px 20px; border-radius: 18px; }
.uc-stat-value { font-size: 24px; line-height: 30px; }

.uc-perf-stats { gap: 12px; }
.uc-perf-stat {
  padding: 16px 18px;
  border-radius: 16px;
  background: linear-gradient(155deg, color-mix(in srgb, var(--uc-brand) 7%, var(--dsw-alias-settings-card-fill)) 0%, var(--dsw-alias-settings-card-fill) 72%);
  box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep), 0 1px 2px rgba(15, 23, 42, .04);
}
.uc-perf-value { font-size: 22px; line-height: 28px; font-weight: 650; letter-spacing: -.02em; }
.uc-perf-label { margin-top: 2px; font-size: 12px; }

/* ── 生图页 ────────────────────────────────────────────────── */

.uc-img-foot {
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 22px 16px;
  border-top: var(--uc-hairline) solid var(--uc-sep);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 1.4%, transparent);
}
.uc-img-foot-right { display: flex; align-items: center; gap: 12px; margin-left: auto; flex-wrap: wrap; }
.uc-img-foot .uc-img-gif-toggle { margin-left: 0; }
.uc-img-gif-toggle { font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.uc-img-gif-toggle input { width: auto; height: auto; margin: 0; accent-color: var(--uc-brand); }
.uc-img-clear-option input { accent-color: var(--uc-brand); }
.uc-img-loading { padding: 6px 22px 14px; }
.uc-img-history-clear { margin-left: auto; border-radius: 999px; padding: 0 12px; }

.uc-img-history { gap: 12px; padding: 14px 22px 20px; }
.uc-img-history-grid { gap: 14px; grid-template-columns: repeat(auto-fill, minmax(164px, 1fr)); }
.uc-img-history-item {
  gap: 6px;
  padding: 8px;
  border-radius: 16px;
  background: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 92%, var(--dsw-alias-label-primary) 8%);
  box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep), 0 1px 2px rgba(15, 23, 42, .04);
  transition: transform 180ms var(--uc-ease-std), box-shadow 180ms var(--uc-ease-std);
}
@media (hover: hover) and (pointer: fine) {
  .uc-img-history-item:hover {
    transform: translateY(-2px);
    box-shadow: 0 12px 22px -14px rgba(15, 23, 42, .35), inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 26%, var(--uc-sep));
  }
}
.uc-img-history-thumb { border-radius: 11px; overflow: hidden; background: var(--uc-inset); }
.uc-img-history-item img { display: block; width: 100%; height: auto; aspect-ratio: 1 / 1; object-fit: cover; border-radius: 11px; box-shadow: none; background: var(--uc-inset); }
.uc-img-history-prompt { padding: 2px 2px 0; min-height: 36px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); }
.uc-img-history-meta { display: flex; flex-wrap: wrap; gap: 4px; padding: 0 2px 2px; font-size: 10.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.uc-img-history-meta-item { display: inline-flex; align-items: center; max-width: 100%; padding: 1px 6px; border-radius: 6px; background: var(--uc-surface-2); color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.uc-img-history-gif { left: 8px; bottom: 8px; padding: 2px 8px; border-radius: 999px; font-size: 10.5px; line-height: 16px; font-weight: 600; letter-spacing: .04em; background: rgba(15, 23, 42, .72); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); }
.uc-img-history-empty { margin: 16px 22px 20px; padding: 22px; border-radius: 14px; background: var(--uc-inset); box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-inset-stroke); text-align: center; font-size: 13px; color: var(--dsw-alias-label-tertiary); }
.uc-img-history-notice { padding: 12px 22px 0; }
.uc-img-history-notice .uc-note { padding: 0; }
.uc-img-history .uc-note { padding: 0; }

/* ── 弹窗 ──────────────────────────────────────────────────── */

.uc-modal-mask { backdrop-filter: blur(5px); -webkit-backdrop-filter: blur(5px); background: color-mix(in srgb, var(--dsw-alias-bg-mask-2, rgba(0, 0, 0, .32)) 86%, #000000 14%); }
.uc-modal {
  width: min(456px, 100%);
  gap: 14px;
  padding: 24px;
  border-radius: 20px;
  border: var(--uc-hairline) solid color-mix(in srgb, var(--uc-stroke) 80%, transparent);
  background: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 94%, var(--dsw-alias-label-primary) 6%) 0%, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 97%, var(--dsw-alias-label-primary) 3%) 100%);
  box-shadow: 0 32px 64px -24px rgba(15, 23, 42, .45), 0 2px 6px rgba(15, 23, 42, .08), inset 0 1px 0 var(--uc-highlight);
  backdrop-filter: blur(24px) saturate(1.2);
  -webkit-backdrop-filter: blur(24px) saturate(1.2);
}
.uc-modal-title { font-size: 17px; line-height: 24px; font-weight: 600; letter-spacing: -.01em; }
.uc-modal-body { font-size: 14px; line-height: 22px; }
.uc-modal-actions { gap: 10px; margin-top: 6px; }

/* ── 响应式 ────────────────────────────────────────────────── */

@media (max-width: 720px) {
  .uc-head { padding: 20px; border-radius: 18px; }
  .uc-title { font-size: 24px; line-height: 32px; }
  .uc-tabs { gap: 2px; padding: 5px; border-radius: 14px; }
  .uc-tab { padding: 8px 11px; gap: 6px; }
  .uc-perf-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .uc-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (max-width: 560px) {
  .uc-head-mark { width: 42px; height: 42px; border-radius: 13px; }
  .uc-field-row-2 { grid-template-columns: 1fr; }
  .uc-img-foot { flex-direction: column; align-items: stretch; }
  .uc-img-foot-right { margin-left: 0; justify-content: space-between; }
  .uc-img-history-grid { grid-template-columns: repeat(auto-fill, minmax(138px, 1fr)); gap: 10px; }
}

/* ── 更新页顶部应用卡：和全站卡片同一套圆角、层次与字号 ── */
.uc-hero {
  align-items: center;
  gap: 16px;
  padding: 20px 24px;
  border-radius: 18px;
  background:
    radial-gradient(85% 150% at 100% 0%, color-mix(in srgb, var(--uc-brand) 15%, transparent) 0%, transparent 60%),
    linear-gradient(160deg, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 94%, var(--uc-brand) 6%) 0%, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 97%, var(--dsw-alias-label-primary) 3%) 100%);
  box-shadow: 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-settings-card-stroke) 90%, transparent), var(--uc-elevate-1), inset 0 1px 0 var(--uc-highlight);
  backdrop-filter: blur(16px) saturate(1.16);
  -webkit-backdrop-filter: blur(16px) saturate(1.16);
}
.uc-glow { display: block; position: absolute; z-index: 0; right: -46px; top: -64px; width: 200px; height: 200px; border-radius: 50%; background: radial-gradient(circle at 35% 35%, color-mix(in srgb, var(--uc-brand) 26%, transparent), transparent 68%); pointer-events: none; }
.uc-hero-body { position: relative; z-index: 1; }
.uc-hero-actions { position: relative; z-index: 1; gap: 10px; }
.uc-hero-kicker { font-size: 12.5px; line-height: 18px; color: var(--dsw-alias-label-tertiary); margin-bottom: 6px; }
.uc-hero-version, .uc-hero-next { font-size: 22px; line-height: 28px; font-weight: 650; letter-spacing: -.02em; }
.uc-hero-arrow { font-size: 16px; }
.uc-hero-meta { margin-top: 10px; gap: 8px; }

/* ═══════════════════════════════════════════════════════════════════
   排版美化 v3 —— 标签栏底色、按钮手感、折叠区交互
   ═══════════════════════════════════════════════════════════════════ */


.uc-tab[data-active="true"] {
  box-shadow: 0 1px 2px rgba(15, 23, 42, .10), 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 16%, var(--dsw-alias-label-primary) 6%);
}

/* ── 按钮手感 ─────────────────────────────────────────────── */

.uc-btn {
  border-radius: 12px;
  border-color: color-mix(in srgb, var(--uc-stroke) 72%, transparent);
  background: linear-gradient(180deg, color-mix(in srgb, var(--uc-surface-1) 94%, #ffffff 6%) 0%, var(--uc-surface-1) 100%);
  box-shadow: 0 1px 1.5px rgba(15, 23, 42, .05), inset 0 1px 0 var(--uc-highlight);
  font-weight: 550;
  transition: background-color var(--uc-dur-fast) var(--uc-ease-std), color var(--uc-dur-fast) var(--uc-ease-std), border-color var(--uc-dur-fast) var(--uc-ease-std), box-shadow var(--uc-dur-fast) var(--uc-ease-std), transform 80ms var(--uc-ease-std);
}
.uc-btn:hover:not(:disabled) {
  background: var(--uc-press);
  border-color: color-mix(in srgb, var(--uc-stroke) 42%, var(--dsw-alias-label-primary));
  box-shadow: 0 4px 10px -6px rgba(15, 23, 42, .28), inset 0 1px 0 var(--uc-highlight);
}
.uc-btn:active:not(:disabled) {
  transform: translateY(0.5px);
  box-shadow: inset 0 1px 2px rgba(15, 23, 42, .10);
}

.uc-btn-ghost {
  background: transparent;
  border-color: transparent;
  box-shadow: none;
  color: var(--dsw-alias-label-secondary);
  border-radius: 999px;
}
.uc-btn-ghost:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);
  border-color: transparent;
  color: var(--dsw-alias-label-primary);
  box-shadow: none;
}
.uc-btn-ghost:active:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent);
  box-shadow: none;
}

.uc-icon-btn { border-radius: 999px; }
.uc-icon-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--uc-brand) 8%, transparent);
  color: var(--dsw-alias-label-primary);
}

.uc-img-history-clear {
  height: 30px;
  padding: 0 13px;
  border: var(--uc-hairline) solid var(--uc-sep);
  border-radius: 999px;
  background: color-mix(in srgb, var(--uc-surface-1) 70%, transparent);
  box-shadow: none;
  font-size: 12.5px;
  font-weight: 550;
  color: var(--dsw-alias-label-secondary);
}
.uc-img-history-clear:hover:not(:disabled) {
  background: color-mix(in srgb, var(--uc-brand) 8%, var(--uc-surface-1));
  border-color: color-mix(in srgb, var(--uc-brand) 30%, var(--uc-sep));
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 3px 8px -5px color-mix(in srgb, var(--uc-brand) 40%, transparent);
}

/* ── 折叠卡（记忆页） ─────────────────────────────────────── */

.uc-pp-card[data-open="0"] .uc-pp-head { border-bottom-color: transparent; }
.uc-pp-card[data-open="1"] {
  box-shadow: 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 22%, var(--dsw-alias-settings-card-stroke)), var(--uc-elevate-1), inset 0 1px 0 var(--uc-highlight);
}
.uc-pp-head { transition: background-color var(--uc-dur-fast) var(--uc-ease-std), border-color var(--uc-dur-fast) var(--uc-ease-std); }
.uc-pp-chev {
  font-weight: 700;
  transition: transform var(--uc-dur-base) var(--uc-ease-std), background-color var(--uc-dur-fast) var(--uc-ease-std), color var(--uc-dur-fast) var(--uc-ease-std), box-shadow var(--uc-dur-fast) var(--uc-ease-std);
}
.uc-pp-head:hover .uc-pp-chev {
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, var(--uc-surface-2));
  box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-label-primary) 14%, var(--uc-sep));
}
.uc-pp-card[data-open="1"] .uc-pp-head:hover .uc-pp-chev {
  color: var(--uc-brand);
  background: color-mix(in srgb, var(--uc-brand) 16%, transparent);
  box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 30%, transparent);
}

/* ── 原生 details 折叠区（性能诊断 / 维护操作） ───────────── */

.uc-perf .uc-disclose { padding: 0; }

.uc-disclose-summary {
  border-radius: 12px;
  border-bottom: var(--uc-hairline) solid transparent;
  font-size: 15px;
  line-height: 24px;
  font-weight: 600;
  letter-spacing: -.01em;
  transition: background-color var(--uc-dur-fast) var(--uc-ease-std), border-color var(--uc-dur-fast) var(--uc-ease-std);
}
.uc-disclose-summary::after {
  content: '⌄';
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 26px;
  height: 26px;
  margin-left: auto;
  border-radius: 999px;
  background: var(--uc-surface-2);
  box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep);
  color: var(--dsw-alias-label-tertiary);
  font-size: 14px;
  line-height: 1;
  font-weight: 700;
  transition: transform var(--uc-dur-base) var(--uc-ease-std), background-color var(--uc-dur-fast) var(--uc-ease-std), color var(--uc-dur-fast) var(--uc-ease-std), box-shadow var(--uc-dur-fast) var(--uc-ease-std);
}
.uc-disclose[open] > .uc-disclose-summary::after {
  transform: rotate(180deg);
  background: var(--uc-brand-soft);
  color: var(--uc-brand);
  box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 26%, transparent);
}
.uc-disclose-summary:hover {
  background: color-mix(in srgb, var(--uc-brand) 5%, transparent);
}
.uc-disclose-summary:hover::after {
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, var(--uc-surface-2));
}
.uc-disclose[open] > .uc-disclose-summary {
  border-bottom-color: var(--uc-sep);
  background: linear-gradient(180deg, color-mix(in srgb, var(--uc-brand) 4%, transparent), transparent);
}
.uc-disclose[open] > .uc-disclose-summary:hover::after {
  color: var(--uc-brand);
  background: color-mix(in srgb, var(--uc-brand) 16%, transparent);
}
.uc-disclose-summary:active {
  background: color-mix(in srgb, var(--uc-brand) 8%, transparent);
}
.uc-disclose-body { padding-top: 4px; padding-bottom: 12px; }

/* ═══════════════════════════════════════════════════════════════════
   修饰按钮复位：v3 的通用 .uc-btn 手感冒头不能盖掉主按钮 / 危险按钮。
   ═══════════════════════════════════════════════════════════════════ */

.uc-btn-accent {
  background: linear-gradient(135deg, color-mix(in srgb, var(--uc-brand) 86%, #ffffff) 0%, var(--uc-brand) 46%, color-mix(in srgb, var(--uc-brand) 84%, #000000) 100%);
  color: #ffffff;
  border-color: transparent;
  box-shadow: 0 1px 2px rgba(15, 23, 42, .12), 0 8px 18px -10px color-mix(in srgb, var(--uc-brand) 70%, transparent), inset 0 1px 0 rgba(255, 255, 255, .22);
  font-weight: 600;
}
.uc-btn-accent:hover:not(:disabled) {
  background: linear-gradient(135deg, color-mix(in srgb, var(--uc-brand) 78%, #ffffff) 0%, color-mix(in srgb, var(--uc-brand) 92%, #000000) 100%);
  border-color: transparent;
  color: #ffffff;
  box-shadow: 0 2px 4px rgba(15, 23, 42, .14), 0 10px 22px -10px color-mix(in srgb, var(--uc-brand) 74%, transparent), inset 0 1px 0 rgba(255, 255, 255, .24);
  filter: none;
}
.uc-btn-accent:active:not(:disabled) { transform: translateY(0.5px); }
.uc-btn-accent:disabled {
  opacity: 1;
  background: color-mix(in srgb, var(--uc-brand) 38%, var(--dsw-alias-settings-card-fill));
  color: rgba(255, 255, 255, .92);
  box-shadow: none;
}

.uc-btn-danger-solid {
  background: linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-state-error-primary) 88%, #ffffff) 0%, var(--dsw-alias-state-error-primary) 55%, color-mix(in srgb, var(--dsw-alias-state-error-primary) 84%, #000000) 100%);
  color: #ffffff;
  border-color: transparent;
  box-shadow: 0 1px 2px rgba(15, 23, 42, .12), 0 8px 18px -10px color-mix(in srgb, var(--dsw-alias-state-error-primary) 62%, transparent), inset 0 1px 0 rgba(255, 255, 255, .20);
  font-weight: 600;
}
.uc-btn-danger-solid:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 88%, var(--dsw-alias-label-primary));
  color: #ffffff;
  border-color: transparent;
  box-shadow: 0 2px 4px rgba(15, 23, 42, .14), 0 10px 22px -10px color-mix(in srgb, var(--dsw-alias-state-error-primary) 70%, transparent);
}
.uc-btn-danger-solid:active:not(:disabled) { transform: translateY(0.5px); }

/* ═══════════════════════════════════════════════════════════════════
   折叠箭头与下拉箭头统一成线性 SVG，不再用 > / v / ⌄ 文本字符和渐变拼出来的箭头
   ═══════════════════════════════════════════════════════════════════ */

/* 记忆页折叠卡：圆按钮里的向下箭头，收起时旋转成向右 */
.uc-root .uc-pp-chev {
  box-sizing: border-box;
  border-radius: 50%;
  line-height: 0;
}
.uc-pp-chev svg { display: block; width: 14px; height: 14px; }

/* 原生 details：停用 ::after 文字箭头，改用真实 SVG 元素 */
.uc-root .uc-disclose-summary::after {
  content: none !important;
  display: none !important;
}

.uc-root .uc-disclose-chev,
.uc-root .uc-group-chev {
  flex: none;
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: var(--uc-surface-2);
  box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-sep);
  color: var(--dsw-alias-label-tertiary);
  line-height: 0;
  transform: rotate(-90deg);
  transition: transform var(--uc-dur-base) var(--uc-ease-std), background-color var(--uc-dur-fast) var(--uc-ease-std), color var(--uc-dur-fast) var(--uc-ease-std), box-shadow var(--uc-dur-fast) var(--uc-ease-std);
}
.uc-root .uc-disclose-chev svg,
.uc-root .uc-group-chev svg { display: block; width: 14px; height: 14px; }
.uc-root .uc-disclose-chev { margin-left: auto; }
.uc-root .uc-disclose-meta + .uc-disclose-chev { margin-left: 0; }

.uc-root .uc-disclose-summary:hover .uc-disclose-chev,
.uc-root summary.uc-group-head:hover .uc-group-chev {
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, var(--uc-surface-2));
  box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-label-primary) 14%, var(--uc-sep));
}
.uc-root .uc-disclose[open] > .uc-disclose-summary .uc-disclose-chev,
.uc-root .uc-group[open] > summary.uc-group-head .uc-group-chev {
  transform: rotate(0deg);
  color: var(--uc-brand);
  background: var(--uc-brand-soft);
  box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 26%, transparent);
}
.uc-root .uc-disclose[open] > .uc-disclose-summary:hover .uc-disclose-chev,
.uc-root .uc-group[open] > summary.uc-group-head:hover .uc-group-chev {
  color: var(--uc-brand);
  background: color-mix(in srgb, var(--uc-brand) 16%, transparent);
  box-shadow: inset 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--uc-brand) 32%, transparent);
}

/* 「注入预览」那个 details.uc-group 的 summary：隐藏原生三角，改成同样的圆按钮箭头 */
.uc-root summary.uc-group-head {
  list-style: none;
  cursor: pointer;
  border-bottom-color: transparent;
  transition: background-color var(--uc-dur-fast) var(--uc-ease-std), border-color var(--uc-dur-fast) var(--uc-ease-std);
}
.uc-root summary.uc-group-head::-webkit-details-marker { display: none; }
.uc-root summary.uc-group-head::marker { content: ''; }
.uc-root summary.uc-group-head:hover { background: color-mix(in srgb, var(--uc-brand) 5%, transparent); }
.uc-root summary.uc-group-head:active { background: color-mix(in srgb, var(--uc-brand) 8%, transparent); }
.uc-root summary.uc-group-head:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.uc-root .uc-group[open] > summary.uc-group-head {
  border-bottom-color: var(--uc-sep);
  background: linear-gradient(180deg, color-mix(in srgb, var(--uc-brand) 4%, transparent), transparent);
}
.uc-root summary.uc-group-head .uc-group-chev { margin-left: auto; }

/* 注入预览的正文块 */
.uc-root .uc-inject-pre {
  margin: 12px 22px 16px;
  padding: 12px 14px;
  max-height: 320px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border-radius: 12px;
  background: var(--uc-inset);
  box-shadow: inset 0 0 0 var(--uc-hairline) var(--uc-inset-stroke);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12.5px;
  line-height: 1.65;
}

/* 所有下拉框（含没有 uc-select 类的字段）：干净的单根线性箭头，set 在右侧居中 */
.uc-root select:not([multiple]) {
  appearance: none;
  -webkit-appearance: none;
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='24'%20height='24'%20viewBox='0%200%2024%2024'%20fill='none'%20stroke='%236f7684'%20stroke-width='2.2'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Cpath%20d='M6%209l6%206%206-6'/%3E%3C/svg%3E");
  background-position: calc(100% - 12px) 50%;
  background-size: 16px 16px;
  background-repeat: no-repeat;
  padding-right: 34px;
}
html[data-dsh-glass-scheme="dark"] .uc-root select:not([multiple]) {
  background-image: url("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='24'%20height='24'%20viewBox='0%200%2024%2024'%20fill='none'%20stroke='%23a6adbb'%20stroke-width='2.2'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Cpath%20d='M6%209l6%206%206-6'/%3E%3C/svg%3E");
}

/* ═══════════════════════════════════════════════════════════════════
   配色统一：维护中心自己的面都从宿主主题的卡片底派生，不再自带蓝色 / 紫色染色。
   这样「外观」开（玻璃）和关（原生）时，只是宿主背景变得半透明或纯色，
   这些面跟着同一块背景走，观感一致；层次由圆角、细描边和阴影承担。
   ═══════════════════════════════════════════════════════════════════ */

.uc-root .uc-head,
.uc-root .uc-card,
.uc-root .uc-hero,
.uc-root .uc-modal {
  background-color: var(--dsw-alias-settings-card-fill);
  background-image: linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-label-primary) 2.2%, transparent) 0%, transparent 130px);
}

.uc-root .uc-head::after {
  background: radial-gradient(circle at 35% 35%, color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent), transparent 66%);
}

.uc-root .uc-glow {
  background: radial-gradient(circle at 35% 35%, color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent), transparent 68%);
}

/* 标签栏：回到中性的半透明底，跟所在面板的底色一致；选中胶囊仍抬一层 */


.uc-root .uc-tab[data-active="true"] {
  background: var(--dsw-alias-settings-card-fill);
  box-shadow: 0 1px 2px rgba(15, 23, 42, .10), 0 0 0 var(--uc-hairline) color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent);
}

/* 历史画廊小卡：中性面，不用 8% 的深色混底 */
.uc-root .uc-img-history-item {
  background: color-mix(in srgb, var(--dsw-alias-settings-card-fill) 96%, var(--dsw-alias-label-primary) 4%);
}

/* ═══════════════════════════════════════════════════════════════════
   配色回补：顶部标题卡的蓝紫渐变恢复；下面各页的卡片用同色系的淡蓝/淡紫
   轻染，与顶部卡片成一套，不再各自是中性灰或自带一套颜色。
   卡面仍以宿主 settings-card-fill 为底，所以外观开 / 关时相对观感一致。
   ═══════════════════════════════════════════════════════════════════ */

.uc-root .uc-head {
  background:
    radial-gradient(115% 165% at 100% 0%, color-mix(in srgb, var(--uc-brand) 20%, transparent) 0%, transparent 58%),
    radial-gradient(90% 140% at 0% 100%, color-mix(in srgb, #8b5cf6 12%, transparent) 0%, transparent 62%),
    linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 92%, var(--uc-brand) 8%) 0%, var(--dsw-alias-settings-card-fill) 64%);
}
.uc-root .uc-head::after {
  background: radial-gradient(circle at 35% 35%, color-mix(in srgb, var(--uc-brand) 28%, transparent), transparent 66%);
}



/* 内容卡片：顶部淡蓝、向下过渡到一点淡紫，最后回到卡片底 */
.uc-root .uc-card {
  background:
    linear-gradient(180deg,
      color-mix(in srgb, var(--uc-brand) 6%, var(--dsw-alias-settings-card-fill)) 0%,
      color-mix(in srgb, #8b5cf6 2.5%, var(--dsw-alias-settings-card-fill)) 55%,
      var(--dsw-alias-settings-card-fill) 100%);
}

.uc-root .uc-hero {
  background:
    radial-gradient(90% 150% at 100% 0%, color-mix(in srgb, var(--uc-brand) 12%, transparent) 0%, transparent 62%),
    linear-gradient(160deg,
      color-mix(in srgb, var(--uc-brand) 9%, var(--dsw-alias-settings-card-fill)) 0%,
      color-mix(in srgb, #8b5cf6 4%, var(--dsw-alias-settings-card-fill)) 55%,
      var(--dsw-alias-settings-card-fill) 100%);
}
.uc-root .uc-glow {
  background: radial-gradient(circle at 35% 35%, color-mix(in srgb, var(--uc-brand) 24%, transparent), transparent 68%);
}

.uc-root .uc-card-head,
.uc-root .uc-pp-head {
  background: linear-gradient(180deg,
    color-mix(in srgb, var(--uc-brand) 7%, transparent) 0%,
    color-mix(in srgb, var(--uc-brand) 1.5%, transparent) 100%);
}
.uc-root .uc-pp-head:hover {
  background: color-mix(in srgb, var(--uc-brand) 9%, transparent);
}
.uc-root .uc-pp-head:active {
  background: color-mix(in srgb, var(--uc-brand) 12%, transparent);
}

.uc-root .uc-modal {
  background:
    linear-gradient(180deg,
      color-mix(in srgb, var(--uc-brand) 5%, var(--dsw-alias-settings-card-fill)) 0%,
      color-mix(in srgb, #8b5cf6 2%, var(--dsw-alias-settings-card-fill)) 55%,
      var(--dsw-alias-settings-card-fill) 100%);
}

.uc-root .uc-img-history-item {
  background: color-mix(in srgb, var(--uc-brand) 4%, var(--dsw-alias-settings-card-fill));
}

.uc-root .uc-stat {
  background: color-mix(in srgb, var(--uc-brand) 4%, var(--dsw-alias-settings-card-fill));
}

/* ── 最近生成：单条记录的删除按钮 ───────────────────────── */
.uc-root .uc-img-history-del {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  width: 28px;
  height: 28px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0.5px solid rgba(255, 255, 255, .30);
  border-radius: 50%;
  background: rgba(15, 23, 42, .58);
  color: #ffffff;
  cursor: pointer;
  opacity: .9;
  box-shadow: 0 2px 6px rgba(15, 23, 42, .24);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  transition: background-color var(--uc-dur-fast) var(--uc-ease-std), opacity var(--uc-dur-fast) var(--uc-ease-std);
}
.uc-root .uc-img-history-del svg { display: block; }
.uc-root .uc-img-history-del:hover:not(:disabled) {
  opacity: 1;
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 92%, #000000);
}
.uc-root .uc-img-history-del:focus-visible {
  outline: 2px solid #ffffff;
  outline-offset: 2px;
}
.uc-root .uc-img-history-del:disabled { opacity: .45; cursor: default; }

/* ═══════════════════════════════════════════════════════════════════
   对称化：顶部标题卡的蓝紫柔光左右各半，不再只堆在右边；
   标签栏六个标签等宽撑满整条，左右留白一致。
   ═══════════════════════════════════════════════════════════════════ */

.uc-root .uc-head {
  background:
    radial-gradient(70% 170% at 0% 0%, color-mix(in srgb, #8b5cf6 17%, transparent) 0%, transparent 60%),
    radial-gradient(70% 170% at 100% 0%, color-mix(in srgb, var(--uc-brand) 17%, transparent) 0%, transparent 60%),
    linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 95%, var(--uc-brand) 5%) 0%, var(--dsw-alias-settings-card-fill) 100%);
}
.uc-root .uc-head::after { display: none; }

.uc-root .uc-hero {
  background:
    radial-gradient(60% 150% at 0% 0%, color-mix(in srgb, #8b5cf6 8%, transparent) 0%, transparent 62%),
    radial-gradient(60% 150% at 100% 0%, color-mix(in srgb, var(--uc-brand) 10%, transparent) 0%, transparent 62%),
    linear-gradient(160deg, color-mix(in srgb, var(--uc-brand) 7%, var(--dsw-alias-settings-card-fill)) 0%, color-mix(in srgb, #8b5cf6 3%, var(--dsw-alias-settings-card-fill)) 55%, var(--dsw-alias-settings-card-fill) 100%);
}
.uc-root .uc-glow { display: none; }

.uc-root .uc-tab {
  flex: 1 1 0;
  min-width: max-content;
  justify-content: center;
}

/* ═══════════════════════════════════════════════════════════════════
   对齐 + 真对称：
   1) 标签栏之前 width:100% 还带 6px 内边距，总宽比上下卡片多出 12px，只往右溢出 → 左右不齐；
      改成 border-box，左右边缘与标题卡、内容卡对齐。
   2) 顶部柔光左右用同一种品牌蓝、同强度；中间只留一层很淡的紫，不再左紫右蓝一轻一重。
   ═══════════════════════════════════════════════════════════════════ */



.uc-root .uc-head {
  background:
    radial-gradient(65% 170% at 0% 0%, color-mix(in srgb, var(--uc-brand) 15%, transparent) 0%, transparent 60%),
    radial-gradient(65% 170% at 100% 0%, color-mix(in srgb, var(--uc-brand) 15%, transparent) 0%, transparent 60%),
    radial-gradient(70% 120% at 50% 0%, color-mix(in srgb, #8b5cf6 7%, transparent) 0%, transparent 70%),
    linear-gradient(180deg, color-mix(in srgb, var(--dsw-alias-settings-card-fill) 95%, var(--uc-brand) 5%) 0%, var(--dsw-alias-settings-card-fill) 100%);
}

.uc-root .uc-hero {
  background:
    radial-gradient(55% 150% at 0% 0%, color-mix(in srgb, var(--uc-brand) 10%, transparent) 0%, transparent 62%),
    radial-gradient(55% 150% at 100% 0%, color-mix(in srgb, var(--uc-brand) 10%, transparent) 0%, transparent 62%),
    linear-gradient(90deg,
      color-mix(in srgb, var(--uc-brand) 8%, var(--dsw-alias-settings-card-fill)) 0%,
      color-mix(in srgb, #8b5cf6 3%, var(--dsw-alias-settings-card-fill)) 50%,
      color-mix(in srgb, var(--uc-brand) 8%, var(--dsw-alias-settings-card-fill)) 100%);
}

/* 访问卡片：官方 GitHub API 与大厂 npm 镜像的状态、切换方式 */
.uc-access { padding: 14px 20px 18px; display: flex; flex-direction: column; gap: 12px; }
.uc-access-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.uc-access-hint { margin: 0; font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-secondary); }
.uc-access-controls { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.uc-access-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.uc-access-label { font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-secondary); }
.uc-access-field .uc-select { width: 100%; box-sizing: border-box; }
.uc-access-effective { font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); color: var(--dsw-alias-label-primary); }
.uc-access-list { display: flex; flex-direction: column; border: var(--uc-hairline) solid var(--uc-sep); border-radius: var(--uc-r-control); overflow: hidden; }
.uc-access-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border-bottom: var(--uc-hairline) solid var(--uc-sep); }
.uc-access-row:last-child { border-bottom: none; }
.uc-access-row-on { background: color-mix(in srgb, var(--uc-accent) 6%, transparent); }
.uc-access-main { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.uc-access-name { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: var(--uc-fs-body); line-height: var(--uc-lh-body); color: var(--dsw-alias-label-primary); font-weight: 500; }
.uc-access-url { font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-tertiary); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
.uc-access-status { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
.uc-access-status .uc-chip { max-width: 260px; overflow: hidden; text-overflow: ellipsis; display: inline-block; line-height: 20px; }
.uc-access-github { display: flex; flex-direction: column; gap: 8px; padding-top: 4px; }
.uc-access-github .uc-access-row { border: var(--uc-hairline) solid var(--uc-sep); border-radius: var(--uc-r-control); }
.uc-access-note { margin: 0; font-size: var(--uc-fs-small); line-height: var(--uc-lh-small); color: var(--dsw-alias-label-tertiary); }
.uc-access .uc-notice-inline { margin: 0; }
@media (max-width: 720px) { .uc-access-controls { grid-template-columns: 1fr; } }

`

    // A corner toast, not a centered bar: the centered version covered the

    // conversation header and the first lines of the message.

    const BANNER_CSS = `

/* 不要抬 [data-shell-overlay] 的 z-index：那会把整个宿主 overlay 层抬到 500，

   影响所有其他插件的浮层（右键菜单、重命名弹窗、权限 toast）。

   banner 自己已经有 z-index，够了。 */

.uc-banner{position:fixed;top:46px;right:14px;left:auto;transform:none;width:min(376px,calc(100vw - 28px));z-index:9999;pointer-events:auto;display:flex;flex-direction:column;gap:9px;padding:12px 13px 12px 16px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent);font-size:12px;line-height:1.45;animation:uc-toast-in 220ms cubic-bezier(0,0,0,1);}

@keyframes uc-toast-in{from{opacity:0;transform:translateX(14px)}to{opacity:1;transform:none}}

.uc-banner::before{content:'';position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:0 3px 3px 0;background:var(--dsw-alias-state-success-primary);}

.uc-banner-error::before{background:var(--dsw-alias-state-error-primary);}

.uc-banner-update::before{background:var(--dsw-alias-state-warn-primary);}

.uc-banner-top{display:flex;align-items:flex-start;gap:10px;}

.uc-banner-icon{flex:none;width:28px;height:var(--uc-h-sm);border-radius:9px;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-success-primary);}

.uc-banner-error .uc-banner-icon{color:var(--dsw-alias-state-error-primary);}

.uc-banner-update .uc-banner-icon{color:var(--dsw-alias-state-warn-primary);}

.uc-banner-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px;}

.uc-banner-title{font-weight:600;font-size:12.5px;}

.uc-banner-detail{color:var(--dsw-alias-label-secondary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}

.uc-banner-actions{display:flex;align-items:center;justify-content:flex-end;gap:6px;flex-wrap:wrap;}

.uc-banner-hint{color:var(--dsw-alias-label-secondary);font-size:11px;margin-right:auto;}

.uc-banner-error-text{color:var(--dsw-alias-state-error-primary);font-size:11px;}

.uc-banner-action{appearance:none;border:0.5px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);border-radius:var(--uc-r-chip);padding:5px 10px;font-size:11px;cursor:pointer;}

.uc-banner-action:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}

.uc-banner-action-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff;font-weight:600;}

.uc-banner-action-primary:hover{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff;filter:brightness(1.06);}

.uc-banner-progress{padding-bottom:18px;}

.uc-banner-bar{position:absolute;left:0;right:0;bottom:0;height:3px;background:var(--dsw-alias-border-l1);border-radius:0 0 14px 14px;overflow:hidden;}

.uc-banner-bar-fill{height:100%;background:var(--dsw-alias-brand-primary);transition:width .35s ease;}

.uc-banner-bar-indeterminate{width:30%;animation:uc-indeterminate 1.2s ease-in-out infinite;}

@keyframes uc-indeterminate{0%{margin-left:-30%}100%{margin-left:100%}}

/* 提示词页：四块共用的堆叠、说明文字与表单骨架。沿用上面的 token，不引入新色板。 */


/* 全局更新提示 toast：与维护中心同一套语言（圆角、柔和阴影、品牌主按钮）。 */
.uc-banner {
  top: 54px;
  right: 18px;
  width: min(400px, calc(100vw - 32px));
  gap: 10px;
  padding: 14px 14px 14px 17px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-border-l2) 85%, transparent);
  border-radius: 16px;
  background:
    radial-gradient(120% 140% at 100% 0%, color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 10%, transparent) 0%, transparent 55%),
    linear-gradient(160deg, color-mix(in srgb, var(--dsw-alias-bg-overlay) 92%, #ffffff 8%) 0%, var(--dsw-alias-bg-overlay) 100%);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 20px 46px -22px rgba(15, 23, 42, .38), 0 2px 8px rgba(15, 23, 42, .08), inset 0 1px 0 rgba(255, 255, 255, .10);
  backdrop-filter: blur(20px) saturate(1.22);
  -webkit-backdrop-filter: blur(20px) saturate(1.22);
  font-size: 12.5px;
  line-height: 1.5;
  overflow: hidden;
}
.uc-banner::before { left: 0; top: 10px; bottom: 10px; width: 3px; border-radius: 0 4px 4px 0; }
.uc-banner-top { align-items: flex-start; gap: 11px; }
.uc-banner-icon {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  background: color-mix(in srgb, currentColor 13%, transparent);
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, currentColor 18%, transparent);
}
.uc-banner-icon svg { display: block; }
.uc-banner-copy { gap: 4px; }
.uc-banner-title { font-size: 13px; line-height: 19px; font-weight: 600; letter-spacing: -.01em; }
.uc-banner-detail {
  font-size: 11.5px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
  white-space: normal;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.uc-banner-actions { gap: 6px; padding-top: 2px; }
.uc-banner-hint { font-size: 11px; color: var(--dsw-alias-label-tertiary); margin-right: auto; }
.uc-banner-error-text { font-size: 11.5px; line-height: 17px; }
.uc-banner-action {
  height: 29px;
  padding: 0 12px;
  border-radius: 999px;
  border: 0.5px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  transition: background-color 120ms cubic-bezier(0.2, 0, 0, 1), color 120ms cubic-bezier(0.2, 0, 0, 1), border-color 120ms cubic-bezier(0.2, 0, 0, 1), box-shadow 120ms cubic-bezier(0.2, 0, 0, 1);
}
.uc-banner-action:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); color: var(--dsw-alias-label-primary); }
.uc-banner-action-primary {
  background: linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 86%, #ffffff) 0%, var(--dsw-alias-state-business-primary, #4f46e5) 100%);
  border-color: transparent;
  color: #ffffff;
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, .12), 0 7px 14px -8px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 70%, transparent), inset 0 1px 0 rgba(255, 255, 255, .2);
}
.uc-banner-action-primary:hover {
  background: linear-gradient(135deg, color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 82%, #000000) 0%, var(--dsw-alias-state-business-primary, #4f46e5) 100%);
  border-color: transparent;
  color: #ffffff;
  filter: none;
}
.uc-banner-progress { padding-bottom: 19px; }
.uc-banner-bar { height: 3px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 12%, transparent); border-radius: 0 0 16px 16px; }
.uc-banner-bar-fill { background: linear-gradient(90deg, var(--dsw-alias-state-business-primary, #4f46e5) 0%, #8b5cf6 100%); border-radius: 999px; }
`

    function useLocaleRevision(loc) {

      const subscribe = React.useCallback((callback) => {

        try {

          if (loc && typeof loc.subscribe === 'function') return loc.subscribe(callback)

        } catch {

          /* fall through */

        }

        return () => {}

      }, [loc])

      const snapshot = React.useCallback(() => {

        try {

          if (loc && typeof loc.getSnapshot === 'function') return loc.getSnapshot().revision

        } catch {

          /* fall through */

        }

        return 0

      }, [loc])

      if (typeof React.useSyncExternalStore === 'function') {

        return React.useSyncExternalStore(subscribe, snapshot, snapshot)

      }

      const [revision, setRevision] = React.useState(snapshot)

      React.useEffect(() => subscribe(() => setRevision(snapshot())), [subscribe, snapshot])

      return revision

    }

    function activeLocale(loc) {

      try {

        if (loc && typeof loc.getLocale === 'function') return loc.getLocale().active || 'zh'

      } catch {

        /* fall through */

      }

      return 'zh'

    }

    function localizedText(value, active) {

      if (typeof value === 'string') return value

      if (!value || typeof value !== 'object') return ''

      const keys = String(active || '').toLowerCase().startsWith('en')

        ? ['en', 'zh-CN', 'zh']

        : ['zh-CN', 'zh', 'en']

      for (const key of keys) {

        if (typeof value[key] === 'string') return value[key]

      }

      const first = Object.values(value).find((item) => typeof item === 'string')

      return first || ''

    }

    function phaseLabel(phase, t) {

      const key = `phase_${phase}`

      const label = t(key)

      return label === key ? phase : label

    }

    /** One-line summary of the host's last background auto-update run. */
    function autoLastSummary(t, info) {
      const last = info && info.lastAuto
      if (!last || !last.at) return t('autoNeverRan')
      const results = Array.isArray(last.results) ? last.results : []
      const okCount = results.filter((row) => row && row.ok).length
      const failed = results.filter((row) => row && !row.ok)
      const time = relativeTime(last.at, t)
      const base = results.length === 0
        ? t('autoLastNone', { time })
        : (okCount === 0 && failed.length > 0)
          ? t('autoLastRun', { time })
          : t('autoLastDone', { time, n: okCount })
      return failed.length
        ? `${base} · ${t('autoLastFailed', { list: failed.map((row) => `${row.name}${row.error ? `（${row.error}）` : ''}`).join('；') })}`
        : base
    }

    function relativeTime(ts, t) {

      const minutes = Math.max(0, Math.floor((Date.now() - ts) / 60000))

      if (minutes < 1) return t('justNow')

      if (minutes < 60) return t('minutesAgo', { n: minutes })

      const hours = Math.floor(minutes / 60)

      if (hours < 24) return t('hoursAgo', { n: hours })

      return new Date(ts).toLocaleDateString()

    }

    /* ------------------------------------------------------------ prompts -- */

    // 「提示词」页的四块：自定义提示词 / 全局记忆 / 知识库 / 索引。
    //
    // 前两块共用同一份实现（只有 kind 不同）：列表 + 内联编辑 + 启用开关。
    // 知识库只做「粘贴文本入库」，索引只做「配 embedding / 重建 / 检索测试」——
    // 渲染进程里没有可靠的文件选择路径，所以不做文件选择器。

    async function promptsRequest(path, body) {
      const init = { cache: 'no-store', method: body === undefined ? 'GET' : 'POST' }
      if (body !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(body)
      }
      let response
      try {
        response = await fetch(`${API}/prompts${path}`, init)
      } catch (error) {
        throw new Error(error && error.message ? error.message : String(error))
      }
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        const detail = data && (data.error || data.message)
        throw new Error(detail ? String(detail) : `HTTP ${response.status}`)
      }
      if (!data || typeof data !== 'object') throw new Error(`HTTP ${response.status}`)
      return data
    }

    async function promptsApi(path, body) {
      // 防误用：第二个参数**就是请求体本身**，内部会自己 JSON 序列化。
      // 如果传了 { method, body } 那种 fetch init 结构，后端收到的是整个
      // 对象，字段一个也读不到 —— 保存「成功」但什么也没存，是最难查的
      // 一种失败。宁可当场报错。
      if (body && typeof body === 'object'
        && typeof body.method === 'string'
        && Object.prototype.hasOwnProperty.call(body, 'body')) {
        throw new Error('promptsApi 的第二个参数应该是请求体，不是 { method, body }')
      }
      const data = await promptsRequest(path, body)
      if (data.ok === false) throw new Error(data.error || data.message || 'request failed')
      return data
    }

    function promptsErrorText(error) {
      return error && error.message ? error.message : String(error)
    }

    function promptsPreview(text) {
      const flat = String(text || '').replace(/\s+/g, ' ').trim()
      return flat.length > 96 ? flat.slice(0, 96) + '…' : flat
    }

    function promptsBytes(bytes) {
      const n = Number(bytes)
      if (!Number.isFinite(n) || n < 0) return '—'
      if (n < 1024) return n + ' B'
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
      return (n / (1024 * 1024)).toFixed(1) + ' MB'
    }

    function promptsStamp(value, isEn) {
      const ts = typeof value === 'number' ? value : Date.parse(value)
      if (!Number.isFinite(ts) || ts <= 0) return ''
      try {
        return new Date(ts).toLocaleString(isEn ? 'en-US' : 'zh-CN', {
          month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        })
      } catch {
        return ''
      }
    }

    function promptsScore(value) {
      const n = Number(value)
      return Number.isFinite(n) ? n.toFixed(3) : '—'
    }


    /* 提示词面板包一层错误边界：它里面有很多请求和状态，
     * 任何一处抛错都不该拖垮整个维护中心。 */
    function PromptsPanel(props) {
      return h(TabBoundary, { tab: 'prompts', t: props.t }, h(PromptsPanelInner, props))
    }
    function PromptsPanelInner(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key
      const loc = props.locale
      // 「提示词与记忆」总开关关着时，这一页照常能编辑，但每轮都不会生效 ——
      // 在顶上明说，免得用户改了没反应还以为坏了。
      const [featureOff, setFeatureOff] = React.useState(!featureOn('prompts'))
      React.useEffect(() => {
        const listener = () => setFeatureOff(!featureOn('prompts'))
        promptsFeatureListeners.add(listener)
        return () => promptsFeatureListeners.delete(listener)
      }, [])
      useLocaleRevision(loc)
      const isEn = String(activeLocale(loc) || '').toLowerCase().startsWith('en')
      const stamp = (value) => promptsStamp(value, isEn)

      // ①② 两条注入列表
      const [items, setItems] = React.useState({ prompt: [], memory: [] })
      const [itemsLoading, setItemsLoading] = React.useState(true)
      const [itemsError, setItemsError] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [itemBusy, setItemBusy] = React.useState(null)
      const [itemNotice, setItemNotice] = React.useState(null)

      // ③ 知识库
      const [kbItems, setKbItems] = React.useState([])
      const [kbLoading, setKbLoading] = React.useState(true)
      const [kbError, setKbError] = React.useState(null)
      const [kbDraft, setKbDraft] = React.useState({ title: '', text: '' })
      const [kbOpen, setKbOpen] = React.useState(false)
      const [kbBusy, setKbBusy] = React.useState(null)
      const [kbNotice, setKbNotice] = React.useState(null)

      // ④ 索引
      const [embCfg, setEmbCfg] = React.useState(null)
      const [embDraft, setEmbDraft] = React.useState({ baseUrl: '', model: '', key: '' })
      const [embBusy, setEmbBusy] = React.useState(null)
      const [embNotice, setEmbNotice] = React.useState(null)
      const [indexStatus, setIndexStatus] = React.useState(null)
      const [indexBusy, setIndexBusy] = React.useState(false)
      const [indexNotice, setIndexNotice] = React.useState(null)
      const [searchQuery, setSearchQuery] = React.useState('')
      const [searchBusy, setSearchBusy] = React.useState(false)
      const [searchHits, setSearchHits] = React.useState(null)
      const [searchError, setSearchError] = React.useState(null)
      const [searchNotice, setSearchNotice] = React.useState('')

      // 删除确认（提示词 / 记忆 / 文档共用一张弹层）
      const [confirm, setConfirm] = React.useState(null)
      const [confirmBusy, setConfirmBusy] = React.useState(false)
      const [confirmError, setConfirmError] = React.useState(null)

      // 内置模板：只读列表 + 正在装哪一条
      const [templates, setTemplates] = React.useState(null)
      const [templateBusy, setTemplateBusy] = React.useState(null)
      const [templateNotice, setTemplateNotice] = React.useState(null)

      // 导出 / 导入：共用一张模态，text 里是 JSON 文本
      const [xfer, setXfer] = React.useState(null)
      const [xferBusy, setXferBusy] = React.useState(false)
      const [xferNotice, setXferNotice] = React.useState(null)

      // 数据体检
      const [health, setHealth] = React.useState(null)
      const [healthBusy, setHealthBusy] = React.useState(false)
      const [healthError, setHealthError] = React.useState(null)

      // 排序：正在移动的那一条
      const [moveBusy, setMoveBusy] = React.useState(null)

      // 知识库文档：查看分块 + 编辑正文
      const [kbView, setKbView] = React.useState(null)
      const [kbViewBusy, setKbViewBusy] = React.useState(false)
      const [kbViewError, setKbViewError] = React.useState(null)
      const [kbEditDraft, setKbEditDraft] = React.useState(null)
      const [kbViewNotice, setKbViewNotice] = React.useState(null)

      // 注入预览：这一轮真正会拼进系统提示词的内容
      const [inject, setInject] = React.useState(null)
      const [injectBusy, setInjectBusy] = React.useState(false)
      const [injectError, setInjectError] = React.useState(null)

      // 自动记忆的两个可调参数
      const [timingDraft, setTimingDraft] = React.useState(null)
      const [timingNotice, setTimingNotice] = React.useState(null)

      // 自动记忆：开关 + 状态
      const [autoMemory, setAutoMemory] = React.useState(null)
      const [autoBusy, setAutoBusy] = React.useState(false)
      const [distillModels, setDistillModels] = React.useState(null)
      const [distillDiag, setDistillDiag] = React.useState(null)
      const [distillDraft, setDistillDraft] = React.useState(null)
      const [distillNotice, setDistillNotice] = React.useState(null)

      // ── 卡片折叠 ──
      // 每张卡的头部整条可点，收起/展开。收起只是给正文加 hidden，不卸载，
      // 所以正在编辑的草稿收起再展开还在。展开状态存进 localStorage，下次打开保持原样。
      // 默认展开的是两条注入列表（每轮真正用得到的）；配置类卡片默认收起，页面更短。
      const CARD_DEFAULT_OPEN = {
        prompt: true,
        memory: true,
        templates: false,
        inject: false,
        'auto-memory': false,
        kb: false,
        index: false,
        health: false,
      }
      const CARD_STATE_KEY = 'dsh-concierge:prompts-cards'
      const readCardState = () => {
        try {
          const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(CARD_STATE_KEY) : null
          const parsed = raw ? JSON.parse(raw) : null
          return parsed && typeof parsed === 'object' ? parsed : {}
        } catch {
          return {}
        }
      }
      const [cardOpen, setCardOpen] = React.useState(readCardState)
      const isCardOpen = (id) => (
        Object.prototype.hasOwnProperty.call(cardOpen, id) ? cardOpen[id] === true : CARD_DEFAULT_OPEN[id] === true
      )
      const toggleCard = (id) => {
        const next = { ...cardOpen, [id]: !isCardOpen(id) }
        setCardOpen(next)
        try {
          if (typeof localStorage !== 'undefined') localStorage.setItem(CARD_STATE_KEY, JSON.stringify(next))
        } catch {
          /* storage unavailable: still collapses for this session */
        }
      }

      // 统一的卡片外壳：头部（折叠箭头 + 标题 + 右侧状态）+ 可折叠的正文。
      const pcard = (id, title, meta, ...children) => {
        const open = isCardOpen(id)
        return h('section', { className: 'uc-card uc-pp-card', key: id, 'data-open': open ? '1' : '0' },
          h('button', {
            type: 'button',
            id: 'uc-pp-head-' + id,
            className: 'uc-pp-head',
            'aria-expanded': open ? 'true' : 'false',
            'aria-controls': 'uc-pp-body-' + id,
            onClick: () => toggleCard(id),
          },
            h('span', { className: 'uc-pp-chev', 'aria-hidden': 'true' },
              h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
                h('path', { d: 'M6 9l6 6 6-6' }),
              ),
            ),
            h('span', { className: 'uc-pp-title' }, title),
            meta ? h('span', { className: 'uc-pp-meta' }, meta) : null,
          ),
          h('div', {
            id: 'uc-pp-body-' + id,
            className: 'uc-pp-body',
            role: 'region',
            'aria-labelledby': 'uc-pp-head-' + id,
            hidden: !open,
          }, ...children),
        )
      }

      const loadItems = React.useCallback(async () => {
        setItemsLoading(true)
        setItemsError(null)
        try {
          const [promptBody, memoryBody] = await Promise.all([
            promptsApi('/list?kind=prompt'),
            promptsApi('/list?kind=memory'),
          ])
          setItems({
            prompt: Array.isArray(promptBody.items) ? promptBody.items : [],
            memory: Array.isArray(memoryBody.items) ? memoryBody.items : [],
          })
        } catch (error) {
          setItemsError(promptsErrorText(error))
        } finally {
          setItemsLoading(false)
        }
      }, [])

      // 模板列表是只读的，拉一次就够；失败不影响别的卡片。
      const loadTemplates = React.useCallback(async () => {
        try {
          const body = await promptsApi('/templates')
          setTemplates(Array.isArray(body.items) ? body.items : [])
        } catch {
          setTemplates([])
        }
      }, [])

      // 把一条模板装成自己的提示词。装完刷新列表，让新条目立刻出现在上面。
      const useTemplate = React.useCallback(async (template) => {
        if (!template || templateBusy) return
        setTemplateBusy(template.id)
        setTemplateNotice(null)
        try {
          const body = await promptsApi('/from-template', { templateId: template.id, kind: 'prompt' })
          setTemplateNotice({
            ok: true,
            text: body.reused
              ? t('promptsTemplateAlready', { name: (body.item && body.item.name) || template.name })
              : t('promptsTemplateAdded', { name: (body.item && body.item.name) || template.name }),
          })
          await loadItems()
        } catch (error) {
          setTemplateNotice({ ok: false, text: promptsErrorText(error) })
        } finally {
          setTemplateBusy(null)
        }
      }, [templateBusy, loadItems, t])

      const loadAutoMemory = React.useCallback(async () => {
        try {
          const body = await promptsApi('/auto-memory/status')
          setAutoMemory(body)
          // 用服务端的配置初始化草稿
          const d = body && body.distill ? body.distill : {}
          // 静默阈值与每段轮数：服务端已 clamp 过，这里直接展示。
          setTimingDraft((prev) => prev || {
            idleMinutes: Number(body.idleMinutes) || 30,
            maxTurns: Number(body.maxTurns) || 40,
          })
          setDistillDraft((prev) => prev || {
            provider: d.provider || '',
            model: d.model || '',
          })
        } catch {
          setAutoMemory({ ok: false })
        }
      }, [])

      const loadDistillModels = React.useCallback(async () => {
        try {
          const body = await promptsApi('/auto-memory/models')
          const list = Array.isArray(body.items) ? body.items : []
          setDistillModels(list)
          // 空的时候把诊断信息留着，界面能说清为什么空。
          if (list.length === 0) setDistillDiag(body.diag || { errors: ['接口返回空，也没有诊断信息'] })
          else setDistillDiag(null)
        } catch (error) {
          setDistillModels([])
          // 请求本身失败也要说出来，否则用户只看到空下拉。
          setDistillDiag({ errors: ['读取模型列表失败：' + (error && error.message ? error.message : String(error))] })
        }
      }, [])

      const saveDistill = React.useCallback(async () => {
        if (!distillDraft || autoBusy) return
        setAutoBusy(true)
        setDistillNotice(null)
        try {
          // 第二个参数就是请求体本身 —— promptsApi 内部会 JSON 序列化，
          // 自己再包一层 { method, body } 会被当成普通对象整个发出去，
          // 后端看到的就是 { method: 'POST', body: '...' }，什么也读不到。
          await promptsApi('/auto-memory/save', {
            distill: {
              provider: distillDraft.provider,
              model: distillDraft.model,
            },
          })
          setDistillNotice({ ok: true, text: t('autoMemorySaved') })
          await loadAutoMemory()
        } catch (error) {
          setDistillNotice({ ok: false, text: promptsErrorText(error) })
        } finally {
          setAutoBusy(false)
        }
      }, [distillDraft, autoBusy, loadAutoMemory, t])

      const toggleAutoMemory = React.useCallback(async (next) => {
        if (autoBusy) return
        setAutoBusy(true)
        try {
          await promptsApi('/auto-memory/save', { enabled: next })
          await loadAutoMemory()
        } catch (error) {
          setTimingNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setAutoBusy(false)
        }
      }, [autoBusy, loadAutoMemory])

      const loadKb = React.useCallback(async () => {
        setKbLoading(true)
        setKbError(null)
        try {
          const body = await promptsApi('/kb/list')
          setKbItems(Array.isArray(body.items) ? body.items : [])
        } catch (error) {
          setKbError(promptsErrorText(error))
        } finally {
          setKbLoading(false)
        }
      }, [])

      const loadEmb = React.useCallback(async () => {
        try {
          const body = await promptsApi('/embedding/config')
          const next = {
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : '',
            model: typeof body.model === 'string' ? body.model : '',
            hasKey: body.hasKey === true,
            dim: Number.isFinite(Number(body.dim)) ? Number(body.dim) : 0,
          }
          setEmbCfg(next)
          // 密钥永远不回显：只把地址和模型带进输入框。
          setEmbDraft({ baseUrl: next.baseUrl, model: next.model, key: '' })
        } catch (error) {
          setEmbNotice({ kind: 'err', text: promptsErrorText(error) })
        }
      }, [])

      const loadIndex = React.useCallback(async () => {
        try {
          const body = await promptsApi('/index/status')
          setIndexStatus({
            chunks: Number(body.chunks) || 0,
            indexed: Number(body.indexed) || 0,
            model: typeof body.model === 'string' ? body.model : '',
            dim: Number(body.dim) || 0,
            updatedAt: body.updatedAt || null,
            // 覆盖率：多少篇文档真的进了索引。缺的会自动补，这里只负责让人看见。
            docs: Number(body.docs) || 0,
            docsIndexed: Number(body.docsIndexed) || 0,
            docsMissing: Number(body.docsMissing) || 0,
            autoIndexing: body.autoIndexing === true,
            lastAutoIndexError: typeof body.lastAutoIndexError === 'string' ? body.lastAutoIndexError : '',
          })
        } catch (error) {
          setIndexNotice({ kind: 'err', text: promptsErrorText(error) })
        }
      }, [])

      React.useEffect(() => {
        void loadItems()
        void loadKb()
        void loadEmb()
        void loadIndex()
        void loadTemplates()
        void loadAutoMemory()
        void loadDistillModels()
        // 模型列表是现探来的，第一次可能还没探完。空的话
        // 过两秒再读一次，给探测留时间 —— 比让用户看到空下拉好。
        const retry = setTimeout(() => {
          setDistillModels((current) => {
            if (current && current.length > 0) return current
            void loadDistillModels()
            return current
          })
        }, 2000)
        return () => clearTimeout(retry)
      }, [loadItems, loadKb, loadEmb, loadIndex, loadTemplates, loadAutoMemory, loadDistillModels])

      const openDraft = (kind, item) => {
        setItemNotice(null)
        setDraft(item
          ? {
              kind,
              id: item.id,
              name: item.name || '',
              text: item.text || '',
              enabled: item.enabled !== false,
              scope: item.scope === 'manual' ? 'manual' : 'always',
            }
          : { kind, id: null, name: '', text: '', enabled: true, scope: 'always' })
      }

      const saveDraft = async () => {
        if (!draft || itemBusy !== null) return
        const kind = draft.kind
        const name = String(draft.name || '').trim()
        if (!name) {
          setItemNotice({ kind: 'err', text: t('promptsNameRequired'), scope: kind })
          return
        }
        setItemBusy('save')
        setItemNotice(null)
        try {
          const payload = {
            kind,
            name,
            text: String(draft.text || ''),
            enabled: draft.enabled === true,
            scope: draft.scope === 'manual' ? 'manual' : 'always',
          }
          if (draft.id) payload.id = draft.id
          await promptsApi('/save', payload)
          setDraft(null)
          setItemNotice({ kind: 'ok', text: t('promptsSaved'), scope: kind })
          await loadItems()
        } catch (error) {
          setItemNotice({ kind: 'err', text: promptsErrorText(error), scope: kind })
        } finally {
          setItemBusy(null)
        }
      }

      const toggleItem = async (kind, item) => {
        if (itemBusy !== null) return
        setItemBusy('toggle:' + String(item.id))
        setItemNotice(null)
        try {
          await promptsApi('/save', {
            kind,
            id: item.id,
            name: item.name || '',
            text: item.text || '',
            enabled: item.enabled === false,
          })
          await loadItems()
        } catch (error) {
          setItemNotice({ kind: 'err', text: promptsErrorText(error), scope: kind })
        } finally {
          setItemBusy(null)
        }
      }

      const askDelete = (kind, item) => {
        setConfirmError(null)
        setConfirm({ kind, id: item.id, name: item.name || '' })
      }

      const runConfirm = async () => {
        if (!confirm || confirmBusy) return
        setConfirmBusy(true)
        setConfirmError(null)
        const target = confirm
        try {
          if (target.kind === 'index') {
            await clearIndex()
            setConfirm(null)
            return
          }
          if (target.kind === 'kb') {
            await promptsApi('/kb/delete', { id: target.id })
            await loadKb()
            setKbNotice({ kind: 'ok', text: t('promptsDeleted') })
          } else {
            await promptsApi('/delete', { kind: target.kind, id: target.id })
            await loadItems()
            setItemNotice({ kind: 'ok', text: t('promptsDeleted'), scope: target.kind })
          }
          setConfirm(null)
        } catch (error) {
          setConfirmError(promptsErrorText(error))
        } finally {
          setConfirmBusy(false)
        }
      }

      const uploadKb = async () => {
        if (kbBusy !== null) return
        const title = String(kbDraft.title || '').trim()
        const text = String(kbDraft.text || '')
        if (!title || !text.trim()) {
          setKbNotice({ kind: 'err', text: t('kbNeedInput') })
          return
        }
        setKbBusy('upload')
        setKbNotice(null)
        try {
          await promptsApi('/kb/upload', { title, text })
          setKbDraft({ title: '', text: '' })
          setKbOpen(false)
          setKbNotice({ kind: 'ok', text: t('kbUploaded') })
          await loadKb()
        } catch (error) {
          setKbNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setKbBusy(null)
        }
      }

      const saveEmb = async () => {
        if (embBusy !== null) return
        setEmbBusy('save')
        setEmbNotice(null)
        try {
          const payload = {
            baseUrl: String(embDraft.baseUrl || '').trim(),
            model: String(embDraft.model || '').trim(),
          }
          const key = String(embDraft.key || '')
          if (key.length > 0) payload.key = key
          await promptsApi('/embedding/config', payload)
          setEmbDraft((prev) => ({ ...prev, key: '' }))
          setEmbNotice({ kind: 'ok', text: t('idxSaved') })
          await loadEmb()
        } catch (error) {
          setEmbNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setEmbBusy(null)
        }
      }

      const testEmb = async () => {
        if (embBusy !== null) return
        setEmbBusy('test')
        setEmbNotice(null)
        try {
          const body = await promptsRequest('/embedding/test', {})
          if (body.ok === false || body.error) throw new Error(body.error || 'test failed')
          setEmbNotice({
            kind: 'ok',
            text: t('idxTestOk', { dim: Number(body.dim) || 0, ms: Number(body.ms) || 0 }),
          })
          await loadIndex()
        } catch (error) {
          setEmbNotice({ kind: 'err', text: t('idxTestFail', { error: promptsErrorText(error) }) })
        } finally {
          setEmbBusy(null)
        }
      }

      const buildIndex = async () => {
        if (indexBusy) return
        setIndexBusy(true)
        setIndexNotice(null)
        try {
          const body = await promptsApi('/index/build', {})
          setIndexNotice({
            kind: 'ok',
            text: t('idxBuildDone', { chunks: Number(body.chunks) || 0, ms: Number(body.ms) || 0 }),
          })
          await loadIndex()
        } catch (error) {
          setIndexNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setIndexBusy(false)
        }
      }

      const runSearch = async () => {
        const query = String(searchQuery || '').trim()
        if (!query || searchBusy) return
        setSearchBusy(true)
        setSearchError(null)
        setSearchNotice('')
        try {
          const body = await promptsApi('/search', { query, k: 8 })
          setSearchHits(Array.isArray(body.hits) ? body.hits : [])
          const notes = []
          if (body.mode === 'keyword') {
            notes.push(body.note || t('searchKeywordFallback'))
            if (body.error) notes.push(body.error)
          }
          if (body.needsRebuild) notes.push(t('searchNeedsRebuild'))
          setSearchNotice([...new Set(notes)].join(' · '))
        } catch (error) {
          setSearchHits(null)
          setSearchError(promptsErrorText(error))
        } finally {
          setSearchBusy(false)
        }
      }


      // ── 导出 / 导入 ──────────────────────────────────────────────
      //
      // 宿主早就有 /prompts/export 和 /prompts/import，界面一直没接。导出走
      // 「把 JSON 摆进 textarea」而不是直接下载：渲染进程里点 a[download] 在
      // 某些宿主里会被静默拦掉，用户看到的是「按了没反应」。textarea 里的东西
      // 至少能选中、能复制，退不回也不会丢。

      const openExport = async (kind) => {
        setXfer({ mode: 'export', kind, text: '' })
        setXferNotice(null)
        setXferBusy(true)
        try {
          const body = await promptsApi('/export?kind=' + kind)
          const list = Array.isArray(body.items) ? body.items : []
          setXfer({ mode: 'export', kind, text: JSON.stringify(list, null, 2) })
          if (!list.length) setXferNotice({ kind: 'err', text: t('promptsXferEmpty') })
        } catch (error) {
          setXfer({ mode: 'export', kind, text: '' })
          setXferNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setXferBusy(false)
        }
      }

      const copyXferText = async () => {
        const text = String((xfer && xfer.text) || '')
        if (!text) return
        try {
          if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
            throw new Error('no clipboard api')
          }
          await navigator.clipboard.writeText(text)
          setXferNotice({ kind: 'ok', text: t('promptsXferCopied') })
        } catch {
          setXferNotice({ kind: 'err', text: t('promptsXferCopyFail') })
        }
      }

      const runImport = async () => {
        if (!xfer || xferBusy) return
        const kind = xfer.kind
        let parsed
        try {
          parsed = JSON.parse(String(xfer.text || ''))
        } catch {
          setXferNotice({ kind: 'err', text: t('promptsXferBad') })
          return
        }
        const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null)
        if (!list || !list.length) {
          setXferNotice({ kind: 'err', text: t('promptsXferBad') })
          return
        }
        setXferBusy(true)
        setXferNotice(null)
        try {
          const body = await promptsApi('/import', { kind, items: list })
          setXferNotice({
            kind: 'ok',
            text: t('promptsXferImportDone', {
              added: Number(body.added) || 0,
              replaced: Number(body.replaced) || 0,
              total: Number(body.total) || 0,
            }),
          })
          await loadItems()
        } catch (error) {
          setXferNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setXferBusy(false)
        }
      }

      // ── 排序 ────────────────────────────────────────────────────
      //
      // 整份顺序一起提交：主机侧会重排数组并把 order 重写成新下标，列表顺序和
      // 每轮注入顺序是一致的。只提交「谁和谁换」会让中间插入的条目落单。

      const moveItem = async (kind, index, delta) => {
        const list = items[kind] || []
        const target = index + delta
        if (target < 0 || target >= list.length) return
        const ids = list.map((row) => String(row.id))
        const moved = ids.splice(index, 1)[0]
        ids.splice(target, 0, moved)
        setMoveBusy(String(moved))
        setItemNotice(null)
        try {
          await promptsApi('/reorder', { kind, ids })
          await loadItems()
        } catch (error) {
          setItemNotice({ kind: 'err', text: promptsErrorText(error), scope: kind })
        } finally {
          setMoveBusy(null)
        }
      }

      // ── 数据体检 ────────────────────────────────────────────────

      const loadHealth = React.useCallback(async () => {
        setHealthBusy(true)
        setHealthError(null)
        try {
          const body = await promptsApi('/health')
          setHealth({
            dataDir: typeof body.dataDir === 'string' ? body.dataDir : '',
            lastOkAt: body.lastOkAt || '',
            issues: Array.isArray(body.issues) ? body.issues : [],
            files: body.files && typeof body.files === 'object' ? body.files : {},
            legacy: body.legacy && typeof body.legacy === 'object' ? body.legacy : {},
          })
        } catch (error) {
          setHealthError(promptsErrorText(error))
        } finally {
          setHealthBusy(false)
        }
      }, [])

      // ── 知识库文档：分块 + 编辑 ──────────────────────────────────

      const openKbView = async (doc) => {
        const id = String((doc && doc.id) || '')
        if (!id) return
        setKbView({ id, item: null })
        setKbEditDraft(null)
        setKbViewNotice(null)
        setKbViewError(null)
        setKbViewBusy(true)
        try {
          const body = await promptsApi('/kb/get?id=' + encodeURIComponent(id))
          const item = body.item && typeof body.item === 'object' ? body.item : null
          setKbView({ id, item })
          setKbEditDraft({
            title: item && typeof item.title === 'string' ? item.title : '',
            text: item && typeof item.text === 'string' ? item.text : '',
          })
        } catch (error) {
          setKbViewError(promptsErrorText(error))
        } finally {
          setKbViewBusy(false)
        }
      }

      const saveKbEdit = async () => {
        if (!kbView || !kbEditDraft || kbViewBusy) return
        const title = String(kbEditDraft.title || '').trim()
        const text = String(kbEditDraft.text || '')
        if (!title || !text.trim()) {
          setKbViewNotice({ kind: 'err', text: t('kbNeedInput') })
          return
        }
        setKbViewBusy(true)
        setKbViewNotice(null)
        try {
          const body = await promptsApi('/kb/save', { id: kbView.id, title, text })
          const chunks = Number(body && body.item && body.item.chunks) || 0
          setKbViewNotice({ kind: 'ok', text: t(body && body.needsReindex === false ? 'kbSavedIndexed' : 'kbSavedReindex', { n: chunks }) })
          await loadKb()
          await loadIndex()
          // 保存后重新拉一遍：分块和字数都变了，界面上要立刻反映出来。
          const fresh = await promptsApi('/kb/get?id=' + encodeURIComponent(String(kbView.id)))
          const item = fresh.item && typeof fresh.item === 'object' ? fresh.item : null
          setKbView({ id: String(kbView.id), item })
          setKbEditDraft({
            title: item && typeof item.title === 'string' ? item.title : '',
            text: item && typeof item.text === 'string' ? item.text : '',
          })
        } catch (error) {
          setKbViewNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setKbViewBusy(false)
        }
      }

      // ── 索引清空 ────────────────────────────────────────────────

      const clearIndex = async () => {
        if (indexBusy) return
        setIndexBusy(true)
        setIndexNotice(null)
        try {
          const body = await promptsApi('/index/clear', {})
          setIndexNotice({ kind: 'ok', text: t('idxCleared', { n: Number(body && body.removed) || 0 }) })
          await loadIndex()
          await loadKb()
        } catch (error) {
          setIndexNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setIndexBusy(false)
        }
      }

      // ── 自动记忆：参数 + 立即整理 ────────────────────────────────

      const saveTiming = async () => {
        if (!timingDraft || autoBusy) return
        setAutoBusy(true)
        setTimingNotice(null)
        try {
          const body = await promptsApi('/auto-memory/save', {
            idleMinutes: Number(timingDraft.idleMinutes),
            maxTurns: Number(timingDraft.maxTurns),
          })
          // 服务端会 clamp：把保存后的真实值写回输入框，别让人以为 9999 分钟存进去了。
          setTimingDraft({
            idleMinutes: Number(body.idleMinutes) || 30,
            maxTurns: Number(body.maxTurns) || 40,
          })
          setTimingNotice({ kind: 'ok', text: t('autoMemorySaved') })
          await loadAutoMemory()
        } catch (error) {
          setTimingNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setAutoBusy(false)
        }
      }

      const runAutoNow = async () => {
        if (autoBusy) return
        setAutoBusy(true)
        setTimingNotice(null)
        try {
          const body = await promptsApi('/auto-memory/run', {})
          const ran = Number(body && body.ran) || 0
          const failedCount = Number(body && body.failed) || 0
          const results = Array.isArray(body && body.results) ? body.results : []
          const firstFailure = results.find((item) => item && item.ok === false)
          if (failedCount > 0) {
            const detail = firstFailure && firstFailure.error ? '：' + firstFailure.error : ''
            setTimingNotice({ kind: 'err', text: t('autoMemoryRunFailed', { n: failedCount }) + detail })
          } else if (!ran) {
            const note = body && typeof body.note === 'string' ? body.note : ''
            setTimingNotice({ kind: 'err', text: note || t('autoMemoryNever') })
          } else {
            setTimingNotice({ kind: 'ok', text: t('autoMemoryRan', { n: ran }) })
          }
          await loadAutoMemory()
          await loadKb()
          await loadIndex()
        } catch (error) {
          setTimingNotice({ kind: 'err', text: promptsErrorText(error) })
        } finally {
          setAutoBusy(false)
        }
      }

      // ── 注入预览 ────────────────────────────────────────────────

      const loadInject = React.useCallback(async () => {
        setInjectBusy(true)
        setInjectError(null)
        try {
          const body = await promptsApi('/inject-preview')
          setInject({
            chars: Number(body.chars) || 0,
            budget: Number(body.budget) || 0,
            kbMaxChars: Number(body.kbMaxChars) || 0,
            prompts: body.prompts && typeof body.prompts === 'object' ? body.prompts : { count: 0, chars: 0 },
            memory: body.memory && typeof body.memory === 'object' ? body.memory : { count: 0, chars: 0 },
            text: typeof body.text === 'string' ? body.text : '',
          })
        } catch (error) {
          setInjectError(promptsErrorText(error))
        } finally {
          setInjectBusy(false)
        }
      }, [])

      // 体检与注入预览各拉一次：这两块都是「看一眼就知道状态」的信息，不该
      // 等用户点开才算。失败了卡片自己显示错误，不影响其它块。
      React.useEffect(() => {
        void loadHealth()
        void loadInject()
      }, [loadHealth, loadInject])

      const noticeNode = (notice, key) => (notice
        ? h('div', {
            key,
            className: notice.kind === 'ok' ? 'uc-notice uc-notice-ok uc-notice-inline' : 'uc-notice uc-notice-err uc-notice-inline',
            role: notice.kind === 'ok' ? 'status' : 'alert',
          }, h('span', null, notice.text))
        : null)

      const renderEditor = (state) => h('div', { className: 'uc-prompt-editor', key: 'editor' },
        h('label', { className: 'uc-field' },
          h('span', { className: 'uc-field-label' }, t('promptsName')),
          h('input', {
            type: 'text',
            value: state.name,
            placeholder: t('promptsNamePlaceholder'),
            onChange: (event) => {
              const value = event.target.value
              setDraft((prev) => (prev ? { ...prev, name: value } : prev))
            },
          }),
        ),
        h('label', { className: 'uc-field' },
          h('span', { className: 'uc-field-label' }, t('promptsText')),
          h('textarea', {
            value: state.text,
            rows: 6,
            placeholder: t('promptsTextPlaceholder'),
            onChange: (event) => {
              const value = event.target.value
              setDraft((prev) => (prev ? { ...prev, text: value } : prev))
            },
          }),
        ),
        h('label', { className: 'uc-field' },
          h('span', { className: 'uc-field-label' }, t('promptsScope')),
          h('select', {
            value: state.scope === 'manual' ? 'manual' : 'always',
            onChange: (event) => {
              const value = event.target.value === 'manual' ? 'manual' : 'always'
              setDraft((prev) => (prev ? { ...prev, scope: value } : prev))
            },
          },
            h('option', { value: 'always' }, t('promptsScopeAlways')),
            h('option', { value: 'manual' }, t('promptsScopeManual')),
          ),
          h('span', { className: 'uc-note' }, t('promptsScopeHint')),
        ),
        h('p', { className: 'uc-note' }, t('promptsVarsHint')),
        h('div', { className: 'uc-prompt-editor-foot' },
          h('label', { className: 'uc-switch' },
            h('input', {
              type: 'checkbox',
              role: 'switch',
              checked: state.enabled,
              onChange: () => setDraft((prev) => (prev ? { ...prev, enabled: !prev.enabled } : prev)),
            }),
            h('span', { className: 'uc-switch-track', 'aria-hidden': 'true' }),
            h('span', null, t('promptsEnabled')),
          ),
          h('div', { className: 'uc-prompt-editor-actions' },
            h('button', {
              type: 'button',
              className: 'uc-btn',
              disabled: itemBusy !== null,
              onClick: () => {
                setDraft(null)
                setItemNotice(null)
              },
            }, t('cancel')),
            h('button', {
              type: 'button',
              className: 'uc-btn uc-btn-accent',
              disabled: itemBusy !== null,
              onClick: saveDraft,
            }, itemBusy === 'save' ? t('promptsSaving') : t('promptsSave')),
          ),
        ),
      )

      const renderItemRow = (kind, item, index, total) => {
        const labelId = 'uc-pp-' + kind + '-' + String(item.id)
        const busy = itemBusy !== null
        return h('div', { key: item.id, className: 'uc-row' },
          h('div', { className: 'uc-row-main' },
            h('div', { className: 'uc-row-name', id: labelId },
              item.name || t('promptsUntitled'),
              item.scope === 'manual'
                ? h('span', { className: 'uc-chip uc-chip-soft' }, t('promptsScopeManual'))
                : null,
            ),
            item.text ? h('div', { className: 'uc-row-pkg' }, promptsPreview(item.text)) : null,
            item.updatedAt ? h('div', { className: 'uc-row-note' }, stamp(item.updatedAt)) : null,
          ),
          h('div', { className: 'uc-row-act' },
            // 上下移：整份顺序一起提交，列表顺序和每轮注入顺序保持一致。
            h('button', {
              type: 'button',
              className: 'uc-btn',
              title: t('promptsMoveUp'),
              'aria-label': t('promptsMoveUp'),
              disabled: busy || moveBusy !== null || index === 0,
              onClick: () => moveItem(kind, index, -1),
            }, '↑'),
            h('button', {
              type: 'button',
              className: 'uc-btn',
              title: t('promptsMoveDown'),
              'aria-label': t('promptsMoveDown'),
              disabled: busy || moveBusy !== null || index === total - 1,
              onClick: () => moveItem(kind, index, 1),
            }, '↓'),
            switchControl(item.enabled !== false, () => toggleItem(kind, item))({ labelId }),
            h('button', {
              type: 'button',
              className: 'uc-btn',
              disabled: busy,
              onClick: () => openDraft(kind, item),
            }, t('promptsEdit')),
            h('button', {
              type: 'button',
              className: 'uc-btn uc-btn-danger',
              disabled: busy,
              onClick: () => askDelete(kind, item),
            }, t('promptsDelete')),
          ),
        )
      }

      const renderKindCard = (kind, title, hint) => {
        const list = items[kind] || []
        const editing = draft && draft.kind === kind ? draft : null
        const notice = itemNotice && itemNotice.scope === kind ? itemNotice : null
        return pcard(kind, title, h('span', { className: 'uc-chip' }, t('promptsCount', { n: list.length })),
          h('p', { className: 'uc-note' }, hint),
          itemsLoading && list.length === 0
            ? h('div', { className: 'uc-empty' }, t('loading'))
            : itemsError
              ? h('div', { className: 'uc-notice uc-notice-err uc-notice-inline' },
                  h('span', null, t('promptsLoadFailed', { error: itemsError })),
                  h('button', { type: 'button', className: 'uc-btn', onClick: loadItems }, t('promptsRetry')))
              : list.length === 0
                ? h('div', { className: 'uc-empty' },
                    h('div', null, t('promptsEmpty')),
                    h('div', { className: 'uc-muted' }, t('promptsEmptyHint')))
                : h('div', { className: 'uc-rows' }, list.map((item, index) => renderItemRow(kind, item, index, list.length))),
          editing ? renderEditor(editing) : null,
          noticeNode(notice, 'item-notice'),
          h('div', { className: 'uc-prompt-foot' },
            h('button', {
              type: 'button',
              className: 'uc-btn',
              disabled: editing !== null || itemBusy !== null,
              onClick: () => openDraft(kind, null),
            }, t('promptsNew')),
            h('button', {
              type: 'button',
              className: 'uc-btn',
              disabled: itemsLoading,
              onClick: () => openExport(kind),
            }, t('promptsExport')),
            h('button', {
              type: 'button',
              className: 'uc-btn',
              onClick: () => {
                // 导入复用同一张模态：kind 决定写进提示词还是记忆文件。
                setXferNotice(null)
                setXfer({ mode: 'import', kind, text: '' })
              },
            }, t('promptsImport')),
          ),
        )
      }

      const renderTemplateCard = () => {
        const list = Array.isArray(templates) ? templates : []
        const installed = new Set(
          (items.prompt || []).map((row) => row && row.templateId).filter(Boolean),
        )
        return pcard('templates', t('promptsTemplatesTitle'), h('span', { className: 'uc-chip' }, t('promptsCount', { n: list.length })),
          h('p', { className: 'uc-note' }, t('promptsTemplatesHint')),
          templates === null
            ? h('div', { className: 'uc-empty' }, t('loading'))
            : list.length === 0
              ? h('div', { className: 'uc-empty' }, t('promptsTemplatesEmpty'))
              : h('div', { className: 'uc-rows' }, list.map((tpl) => {
                  const done = installed.has(tpl.id)
                  return h('div', { className: 'uc-row', key: tpl.id },
                    h('div', { className: 'uc-row-main' },
                      h('div', { className: 'uc-row-name' },
                        tpl.name,
                        tpl.category ? h('span', { className: 'uc-chip uc-chip-soft' }, tpl.category) : null,
                      ),
                      h('div', { className: 'uc-row-preview' }, tpl.text),
                    ),
                    h('div', { className: 'uc-row-actions' },
                      h('button', {
                        type: 'button',
                        className: 'uc-btn',
                        // 已经装过的不禁用：用户可能想要两份（比如改一份留一份）。
                        // 后端会用 templateId 拦住重复装 —— 装过就返回原来那条。
                        disabled: templateBusy !== null,
                        onClick: () => useTemplate(tpl),
                      }, templateBusy === tpl.id
                        ? t('promptsTemplateAdding')
                        : done ? t('promptsTemplateInstalled') : t('promptsTemplateAdd')),
                    ),
                  )
                })),
          templateNotice
            ? h('div', {
                className: 'uc-notice uc-notice-inline ' + (templateNotice.ok ? '' : 'uc-notice-err'),
              }, templateNotice.text)
            : null,
        )
      }

      const renderAutoMemoryCard = () => {
        const state = autoMemory || {}
        // 还没读到时不能假装「已开启」：加载失败时用户点开关会误存成关闭。
        const loaded = Boolean(autoMemory && autoMemory.ok !== false && typeof autoMemory.enabled === 'boolean')
        const ready = loaded && state.distillReady === true
        const enabled = loaded && state.enabled === true
        const draft = distillDraft || { viaLlm: true, provider: '', model: '', baseUrl: '', key: '', hasKey: false }
        const models = Array.isArray(distillModels) ? distillModels : []

        // 模型下拉：只显示模型名。
        //
        // 名字本身已经带渠道了（provider 的 label 形如「DeepSeek V4.1 Flash · codeflow」），
        // 再拼一段「中转 · Magpie · Anthropic」就是同一件事说两遍，还把下拉撑得
        // 老长。和聊天框的选择器保持一致。
        const modelOptions = models.map((m) => h('option', {
          key: `${m.provider}::${m.model}`,
          value: `${m.provider}::${m.model}`,
          selected: draft.provider === m.provider && draft.model === m.model,
        }, m.name))

        return pcard('auto-memory', t('autoMemoryTitle'), h('span', { className: 'uc-chip' }, featureOff ? t('autoMemoryBlocked') : !loaded ? t('loading') : enabled ? t('autoMemoryOn') : t('autoMemoryOff')),
          h('p', { className: 'uc-note' }, t('autoMemoryHint', { n: state.idleMinutes || 30 })),

          !loaded || ready
            ? null
            : h('div', { className: 'uc-notice uc-notice-inline uc-notice-err' }, t('autoMemoryNoModel')),

          h('div', { className: 'uc-prompt-foot' },
            h('label', { className: 'uc-switch' },
              h('input', {
                type: 'checkbox',
                checked: enabled,
                disabled: autoBusy || !loaded,
                onChange: (ev) => toggleAutoMemory(ev.target.checked),
              }),
              h('span', null, t('autoMemoryToggle')),
            ),
          ),

          // ── 蒸馏用哪个模型 ──
          h('div', { className: 'uc-field' },
            h('label', { className: 'uc-field-label' }, t('autoMemoryModelTitle')),
            h('select', {
              className: 'uc-input',
              value: `${draft.provider}::${draft.model}`,
              onChange: (ev) => {
                const [provider, model] = String(ev.target.value).split('::')
                setDistillDraft({ ...draft, provider: provider || '', model: model || '' })
              },
            },
              h('option', { value: '::' }, t('autoMemoryPickPlaceholder')),
              modelOptions,
            ),
            h('p', { className: 'uc-note uc-muted' }, t('autoMemoryModelHint')),
            models.length === 0
              ? h('div', null,
                  h('p', { className: 'uc-note uc-muted' }, t('autoMemoryNoModels')),
                  // 空的时候把诊断摆出来：哪些 provider 报了、哪些失败了、走到哪一步。
                  // 不给这个，用户只能看到一个空下拉，无从判断是没配好还是坏了。
                  distillDiag
                    ? h('div', { className: 'uc-notice uc-notice-inline uc-notice-err' },
                        t('autoMemoryDiag'),
                        h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px' } },
                          [
                            ...(Array.isArray(distillDiag.steps) ? distillDiag.steps : []),
                            ...(Array.isArray(distillDiag.errors) ? distillDiag.errors : []),
                          ].slice(0, 10).map((line, idx) => h('li', { key: idx }, String(line)))))
                    : null,
                  h('button', {
                    type: 'button',
                    className: 'uc-btn',
                    onClick: () => { void loadDistillModels() },
                  }, t('autoMemoryRetryModels')))
              : null,
          ),

          h('div', { className: 'uc-prompt-foot' },
            h('button', {
              type: 'button',
              className: 'uc-btn uc-btn-accent',
              disabled: autoBusy,
              onClick: saveDistill,
            }, autoBusy ? t('autoMemorySaving') : t('autoMemorySave')),
          ),
          // ── 静默阈值与每段轮数 ──
          //
          // 这两个数原来是写在代码里的常量，用户只能接受 30 分钟 / 40 轮。现在
          // 存配置：改完下一次会话动静就生效，不用重启。
          timingDraft
            ? h('div', { className: 'uc-field' },
                h('label', { className: 'uc-field-label' }, t('autoMemoryTimingTitle')),
                h('div', { className: 'uc-search' },
                  h('input', {
                    type: 'number',
                    min: 1,
                    max: 1440,
                    value: timingDraft.idleMinutes,
                    'aria-label': t('autoMemoryIdleLabel'),
                    onChange: (ev) => {
                      const value = ev.target.value
                      setTimingDraft((prev) => (prev ? { ...prev, idleMinutes: value } : prev))
                    },
                  }),
                  h('input', {
                    type: 'number',
                    min: 1,
                    max: 200,
                    value: timingDraft.maxTurns,
                    'aria-label': t('autoMemoryTurnsLabel'),
                    onChange: (ev) => {
                      const value = ev.target.value
                      setTimingDraft((prev) => (prev ? { ...prev, maxTurns: value } : prev))
                    },
                  }),
                ),
                h('p', { className: 'uc-note uc-muted' }, t('autoMemoryTimingHint')),
              )
            : null,

          h('div', { className: 'uc-prompt-foot' },
            h('button', {
              type: 'button',
              className: 'uc-btn',
              disabled: autoBusy || !timingDraft,
              onClick: saveTiming,
            }, autoBusy ? t('autoMemorySaving') : t('autoMemorySave')),
            // 不用等静默到期：手动跑一次「归档 → 蒸馏 → 入库」。
            h('button', {
              type: 'button',
              className: 'uc-btn',
              disabled: autoBusy || !enabled || !ready,
              onClick: runAutoNow,
            }, autoBusy ? t('autoMemoryRunning') : t('autoMemoryRunNow')),
          ),
          noticeNode(timingNotice, 'timing-notice'),

          distillNotice
            ? h('div', {
                className: 'uc-notice uc-notice-inline ' + (distillNotice.ok ? '' : 'uc-notice-err'),
              }, distillNotice.text)
            : null,

          // 运行状态：说清楚现在是在等、还是跑过了、还是没配好。
          //
          // 只写「还没运行过」等于没说 —— 用户没法判断它是坏了还是在等。
          state.lastRunAt
            ? h('p', { className: 'uc-note' },
                t('autoMemoryLast', {
                  at: String(state.lastRunAt).replace('T', ' ').slice(0, 16),
                  result: state.lastResult || '',
                }))
            : h('p', { className: 'uc-note' }, t('autoMemoryNever')),

          // 有几个会话正在等静默期。没有就说没有 —— 那通常意味着用户刚打开
          // DSH 还没聊，或者刚蒸完。
          h('p', { className: 'uc-note uc-muted' },
            Number(state.pendingSessions) > 0
              ? t('autoMemoryPending', { n: state.pendingSessions, m: state.idleMinutes || 30 })
              : t('autoMemoryIdle')),

          h('p', { className: 'uc-note uc-muted' },
            t('autoMemoryWhere', { dir: state.dataDir || '' })),
        )
      }

      const renderKbCard = () => pcard('kb', t('kbTitle'), h('span', { className: 'uc-chip' }, t('kbCount', { n: kbItems.length })),
        h('p', { className: 'uc-note' }, t('kbHint')),
        kbLoading && kbItems.length === 0
          ? h('div', { className: 'uc-empty' }, t('loading'))
          : kbError
            ? h('div', { className: 'uc-notice uc-notice-err uc-notice-inline' },
                h('span', null, t('promptsLoadFailed', { error: kbError })),
                h('button', { type: 'button', className: 'uc-btn', onClick: loadKb }, t('promptsRetry')))
            : kbItems.length === 0
              ? h('div', { className: 'uc-empty' },
                  h('div', null, t('kbEmpty')),
                  h('div', { className: 'uc-muted' }, t('kbEmptyHint')))
              : h('div', { className: 'uc-rows' }, kbItems.map((doc) => h('div', {
                  key: doc.id,
                  className: 'uc-row',
                },
                  h('div', { className: 'uc-row-main' },
                    h('div', { className: 'uc-row-name' }, doc.title || t('promptsUntitled')),
                    h('div', { className: 'uc-row-pkg' }, [
                      promptsBytes(doc.bytes),
                      t('kbChunks', { n: Number(doc.chunks) || 0 }),
                      stamp(doc.updatedAt),
                    ].filter(Boolean).join(' · ')),
                  ),
                  h('div', { className: 'uc-row-act' },
                    h('span', {
                      className: doc.indexed ? 'uc-tag uc-tag-ok' : 'uc-tag',
                    }, doc.indexed ? t('kbIndexed') : t('kbNotIndexed')),
                    h('button', {
                      type: 'button',
                      className: 'uc-btn',
                      disabled: kbViewBusy,
                      onClick: () => openKbView(doc),
                    }, t('kbView')),
                    h('button', {
                      type: 'button',
                      className: 'uc-btn uc-btn-danger',
                      disabled: kbBusy !== null,
                      onClick: () => askDelete('kb', doc),
                    }, t('promptsDelete')),
                  ),
                ))),
        kbOpen
          ? h('div', { className: 'uc-prompt-editor', key: 'kb-editor' },
              h('label', { className: 'uc-field' },
                h('span', { className: 'uc-field-label' }, t('kbDocTitle')),
                h('input', {
                  type: 'text',
                  value: kbDraft.title,
                  placeholder: t('kbDocTitlePlaceholder'),
                  onChange: (event) => {
                    const value = event.target.value
                    setKbDraft((prev) => ({ ...prev, title: value }))
                  },
                }),
              ),
              h('label', { className: 'uc-field' },
                h('span', { className: 'uc-field-label' }, t('kbDocText')),
                h('textarea', {
                  value: kbDraft.text,
                  rows: 8,
                  placeholder: t('kbDocTextPlaceholder'),
                  onChange: (event) => {
                    const value = event.target.value
                    setKbDraft((prev) => ({ ...prev, text: value }))
                  },
                }),
              ),              h('label', { className: 'uc-field' },
                h('span', { className: 'uc-field-label' }, t('kbFromFile')),
                // 宿主里能不能拿到 File 不确定，所以不靠它上传：读成功了就填进
                // 正文，读不了就说清楚让人复制粘贴，别让「选了文件没反应」。
                h('input', {
                  type: 'file',
                  accept: '.txt,.md,.markdown,.json,.csv,.log,.yaml,.yml,text/plain',
                  onChange: (event) => {
                    const input = event.target
                    const file = input && input.files && input.files[0]
                    if (!file) return
                    if (typeof file.text !== 'function') {
                      setKbNotice({ kind: 'err', text: t('kbFileUnsupported') })
                      return
                    }
                    file.text().then((text) => {
                      const name = String(file.name || '').replace(/\.[^.]+$/, '')
                      setKbDraft((prev) => ({
                        title: prev && String(prev.title || '').trim() ? prev.title : name,
                        text: String(text || ''),
                      }))
                      setKbNotice({ kind: 'ok', text: t('kbFileRead', { n: String(file.name || '') }) })
                    }).catch((error) => {
                      setKbNotice({ kind: 'err', text: promptsErrorText(error) })
                    })
                    // 允许重复选同一个文件
                    input.value = ''
                  },
                }),
                h('p', { className: 'uc-note uc-muted' }, t('kbFileHint')),
              ),

              h('div', { className: 'uc-prompt-editor-actions' },
                h('button', {
                  type: 'button',
                  className: 'uc-btn',
                  disabled: kbBusy !== null,
                  onClick: () => {
                    setKbOpen(false)
                    setKbNotice(null)
                  },
                }, t('cancel')),
                h('button', {
                  type: 'button',
                  className: 'uc-btn uc-btn-accent',
                  disabled: kbBusy !== null,
                  onClick: uploadKb,
                }, kbBusy === 'upload' ? t('kbUploading') : t('kbUpload')),
              ),
            )
          : null,
        kbView
          ? h('div', { className: 'uc-prompt-editor', key: 'kb-view' },
              kbViewBusy && !kbView.item
                ? h('div', { className: 'uc-empty' }, t('loading'))
                : kbViewError
                  ? h('div', { className: 'uc-notice uc-notice-err uc-notice-inline' }, h('span', null, kbViewError))
                  : h('div', null,
                      h('div', { className: 'uc-card-head' },
                        h('div', { className: 'uc-card-title' }, (kbView.item && kbView.item.title) || t('promptsUntitled')),
                        h('span', { className: 'uc-chip' }, t('kbChunkCount', {
                          n: kbView.item && kbView.item.chunks ? kbView.item.chunks.length : 0,
                        })),
                      ),
                      h('p', { className: 'uc-note' }, t('kbChunksHint')),
                      h('div', { className: 'uc-rows' }, ((kbView.item && kbView.item.chunks) || []).map((chunk) => h('div', {
                        key: 'chunk-' + String(chunk.seq),
                        className: 'uc-row',
                      },
                        h('div', { className: 'uc-row-main' },
                          h('div', { className: 'uc-row-name' }, t('kbChunkNo', { n: Number(chunk.seq) + 1 })),
                          h('div', { className: 'uc-row-preview' }, chunk.text),
                        ),
                        h('div', { className: 'uc-row-act' },
                          h('span', { className: 'uc-tag' }, t('kbChunkChars', { n: Number(chunk.chars) || 0 })),
                        ),
                      ))),
                      kbEditDraft
                        ? h('div', null,
                            h('label', { className: 'uc-field' },
                              h('span', { className: 'uc-field-label' }, t('kbDocTitle')),
                              h('input', {
                                type: 'text',
                                value: kbEditDraft.title,
                                onChange: (event) => {
                                  const value = event.target.value
                                  setKbEditDraft((prev) => (prev ? { ...prev, title: value } : prev))
                                },
                              }),
                            ),
                            h('label', { className: 'uc-field' },
                              h('span', { className: 'uc-field-label' }, t('kbDocText')),
                              h('textarea', {
                                value: kbEditDraft.text,
                                rows: 10,
                                onChange: (event) => {
                                  const value = event.target.value
                                  setKbEditDraft((prev) => (prev ? { ...prev, text: value } : prev))
                                },
                              }),
                            ),
                          )
                        : null,
                      noticeNode(kbViewNotice, 'kb-view-notice'),
                      h('div', { className: 'uc-prompt-editor-actions' },
                        h('button', {
                          type: 'button',
                          className: 'uc-btn',
                          disabled: kbViewBusy,
                          onClick: () => {
                            setKbView(null)
                            setKbEditDraft(null)
                            setKbViewNotice(null)
                            setKbViewError(null)
                          },
                        }, t('cancel')),
                        h('button', {
                          type: 'button',
                          className: 'uc-btn uc-btn-accent',
                          disabled: kbViewBusy || !kbEditDraft,
                          onClick: saveKbEdit,
                        }, kbViewBusy ? t('kbSaving') : t('kbSave')),
                      ),
                    ),
            )
          : null,
        noticeNode(kbNotice, 'kb-notice'),
        h('div', { className: 'uc-prompt-foot' },
          h('button', {
            type: 'button',
            className: 'uc-btn',
            disabled: kbOpen || kbBusy !== null,
            onClick: () => {
              setKbOpen(true)
              setKbNotice(null)
            },
          }, t('kbNew')),
        ),
      )

      const renderIndexCard = () => {
        const cfg = embCfg
        const status = indexStatus
        const embFieldBusy = embBusy !== null
        const statusRow = (label, value) => settingRow(label, null,
          h('span', { className: 'uc-row-value' }, value))
        return pcard('index', t('idxTitle'), cfg && cfg.hasKey ? h('span', { className: 'uc-chip uc-chip-ok' }, t('idxKeySaved')) : null,
          h('p', { className: 'uc-note' }, t('idxHint')),
          h('div', { className: 'uc-prompt-editor uc-prompt-editor-flat' },
            h('label', { className: 'uc-field' },
              h('span', { className: 'uc-field-label' }, t('idxEndpoint')),
              h('input', {
                type: 'text',
                value: embDraft.baseUrl,
                placeholder: 'https://api.openai.com/v1',
                spellCheck: false,
                onChange: (event) => {
                  const value = event.target.value
                  setEmbDraft((prev) => ({ ...prev, baseUrl: value }))
                },
              }),
            ),
            h('label', { className: 'uc-field' },
              h('span', { className: 'uc-field-label' }, t('idxModel')),
              h('input', {
                type: 'text',
                value: embDraft.model,
                placeholder: 'text-embedding-3-small',
                spellCheck: false,
                onChange: (event) => {
                  const value = event.target.value
                  setEmbDraft((prev) => ({ ...prev, model: value }))
                },
              }),
            ),
            h('label', { className: 'uc-field' },
              h('span', { className: 'uc-field-label' }, t('idxKey')),
              h('input', {
                type: 'password',
                value: embDraft.key,
                placeholder: cfg && cfg.hasKey ? t('idxKeySaved') : t('idxKeyPlaceholder'),
                autoComplete: 'new-password',
                spellCheck: false,
                onChange: (event) => {
                  const value = event.target.value
                  setEmbDraft((prev) => ({ ...prev, key: value }))
                },
              }),
            ),
            h('p', { className: 'uc-field-note' }, t('idxKeyHint')),
            h('div', { className: 'uc-prompt-editor-actions' },
              h('button', {
                type: 'button',
                className: 'uc-btn',
                disabled: embFieldBusy,
                onClick: saveEmb,
              }, embBusy === 'save' ? t('idxSaving') : t('idxSave')),
              h('button', {
                type: 'button',
                className: 'uc-btn',
                disabled: embFieldBusy,
                onClick: testEmb,
              }, embBusy === 'test' ? t('idxTesting') : t('idxTest')),
            ),
          ),
          noticeNode(embNotice, 'emb-notice'),
          h('div', { className: 'uc-group' },
            h('div', { className: 'uc-group-head' }, h('h3', null, t('idxStatusTitle'))),
            h('div', { className: 'uc-perf' },
              statusRow(t('idxChunks'), status ? String(status.chunks) : '—'),
              // 文档覆盖率。以前只显示 chunk 总数，79 篇文档配 41 个 chunk 也像没事，
              // 缺的那些在检索里等于不存在。现在把缺口直接摆出来。
              statusRow(t('idxDocs'), status && status.docs
                ? (status.docsMissing > 0
                    ? t('idxDocsMissing')
                        .replace('{a}', String(status.docsIndexed))
                        .replace('{b}', String(status.docs))
                        .replace('{n}', String(status.docsMissing))
                    : t('idxDocsFull').replace('{b}', String(status.docs)))
                : '—'),
              statusRow(t('idxModelInUse'), status && status.model ? status.model : t('idxNever')),
              statusRow(t('idxDim'), status && status.dim ? String(status.dim) : '—'),
              statusRow(t('idxUpdated'), status && status.updatedAt ? stamp(status.updatedAt) : t('idxNever')),
            ),
            // 缺文档时说明会自动补，别让用户以为要手动点。
            status && status.docsMissing > 0
              ? h('p', { className: 'uc-note' }, status.autoIndexing ? t('idxAutoRunning') : t('idxAutoQueued'))
              : null,
            status && status.lastAutoIndexError
              ? h('p', { className: 'uc-note' }, t('idxAutoFailed').replace('{e}', status.lastAutoIndexError))
              : null,
            h('div', { className: 'uc-prompt-foot' },
              h('button', {
                type: 'button',
                className: 'uc-btn',
                disabled: indexBusy,
                onClick: buildIndex,
              }, indexBusy ? t('idxBuilding') : t('idxBuild')),
              h('button', {
                type: 'button',
                className: 'uc-btn uc-btn-danger',
                disabled: indexBusy,
                onClick: () => setConfirm({ kind: 'index', id: '', name: '' }),
              }, t('idxClear')),
            ),
            noticeNode(indexNotice, 'index-notice'),
          ),
          h('div', { className: 'uc-group' },
            h('div', { className: 'uc-group-head' }, h('h3', null, t('searchTitle'))),
            h('div', { className: 'uc-search' },
              h('input', {
                type: 'search',
                value: searchQuery,
                placeholder: t('searchPlaceholder'),
                'aria-label': t('searchTitle'),
                onChange: (event) => setSearchQuery(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void runSearch()
                  }
                },
              }),
            ),
            h('div', { className: 'uc-prompt-foot' },
              h('button', {
                type: 'button',
                className: 'uc-btn',
                disabled: searchBusy || String(searchQuery || '').trim() === '',
                onClick: runSearch,
              }, searchBusy ? t('searchSearching') : t('searchAction')),
            ),
            searchError ? noticeNode({ kind: 'err', text: searchError }, 'search-notice') : null,
            searchNotice ? h('p', { className: 'uc-note uc-muted' }, searchNotice) : null,
            searchHits === null
              ? null
              : searchHits.length === 0
                ? h('div', { className: 'uc-empty' }, t('searchNoHits'))
                : h('div', { className: 'uc-rows' }, searchHits.map((hit, index) => h('div', {
                    key: (hit && hit.docId ? String(hit.docId) : 'hit') + ':' + index,
                    className: 'uc-row',
                  },
                    h('div', { className: 'uc-row-main' },
                      h('div', { className: 'uc-row-name' }, (hit && hit.title) || t('promptsUntitled')),
                      h('div', { className: 'uc-row-pkg' }, promptsPreview(hit && hit.text)),
                    ),
                    h('div', { className: 'uc-row-act' },
                      h('span', { className: 'uc-tag' }, t('searchScore', { score: promptsScore(hit && hit.score) })),
                    ),
                  ))),
          ),
        )
      }

      // ── 注入预览 ────────────────────────────────────────────────
      //
      // 提示词和记忆是「每轮注入」的，但用户看不到拼出来有多长、占了多少预算。
      // 这里把真正会拼进系统提示词的文本端出来，超支也能一眼看见。

      const renderInjectCard = () => {
        const pct = inject && inject.budget > 0
          ? Math.min(100, Math.round((inject.chars / inject.budget) * 100))
          : 0
        return pcard('inject', t('injectTitle'), inject && inject.budget > 0 ? h('span', { className: pct >= 90 ? 'uc-chip uc-chip-err' : 'uc-chip' }, t('injectRatio', { pct })) : null,
          h('p', { className: 'uc-note' }, t('injectHint')),
          injectError
            ? h('div', { className: 'uc-notice uc-notice-err uc-notice-inline' }, h('span', null, injectError))
            : null,
          inject
            ? h('div', { className: 'uc-perf' },
                settingRow(t('injectChars'), null,
                  h('span', { className: 'uc-row-value' }, t('injectCharsValue', { n: inject.chars, budget: inject.budget }))),
                settingRow(t('injectPrompts'), null,
                  h('span', { className: 'uc-row-value' }, t('injectGroupValue', { n: Number(inject.prompts.count) || 0, chars: Number(inject.prompts.chars) || 0 }))),
                settingRow(t('injectMemory'), null,
                  h('span', { className: 'uc-row-value' }, t('injectGroupValue', { n: Number(inject.memory.count) || 0, chars: Number(inject.memory.chars) || 0 }))),
                settingRow(t('injectKbMax'), null,
                  h('span', { className: 'uc-row-value' }, String(inject.kbMaxChars))),
              )
            : null,
          inject && inject.text
            ? h('details', { className: 'uc-group' },
                h('summary', { className: 'uc-group-head' },
                  h('h3', null, t('injectPreviewShow')),
                  h('span', { className: 'uc-group-chev', 'aria-hidden': 'true' },
                    h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
                      h('path', { d: 'M6 9l6 6 6-6' }),
                    ),
                  ),
                ),
                h('pre', { className: 'uc-inject-pre' }, inject.text))
            : (inject ? h('p', { className: 'uc-note uc-muted' }, t('injectEmpty')) : null),
          h('div', { className: 'uc-prompt-foot' },
            h('button', {
              type: 'button',
              className: 'uc-btn',
              disabled: injectBusy,
              onClick: () => { void loadInject() },
            }, injectBusy ? t('loading') : t('promptsRetry')),
          ),
        )
      }

      // ── 数据体检 ────────────────────────────────────────────────
      //
      // 后台动作（自动记忆、知识库、索引）失败时 DSH 里看不到任何东西。健康接口
      // 早就写好了，界面一直没接 —— 于是「它到底有没有在工作」只能靠翻磁盘。

      const renderHealthCard = () => {
        const files = health && health.files ? health.files : {}
        const names = Object.keys(files)
        return pcard('health', t('healthTitle'), healthBusy ? h('span', { className: 'uc-chip' }, t('loading')) : null,
          h('p', { className: 'uc-note' }, t('healthHint')),
          healthError
            ? h('div', { className: 'uc-notice uc-notice-err uc-notice-inline' }, h('span', null, healthError))
            : null,
          health
            ? h('div', null,
                h('div', { className: 'uc-perf' },
                  settingRow(t('healthDir'), null,
                    h('span', { className: 'uc-row-value' }, health.dataDir || '—')),
                  settingRow(t('healthLast'), null,
                    h('span', { className: 'uc-row-value' }, health.lastOkAt ? stamp(health.lastOkAt) : t('idxNever'))),
                ),
                names.length
                  ? h('div', { className: 'uc-rows' }, names.map((name) => {
                      const row = files[name] || {}
                      const missing = row.exists === false
                      const broken = !missing && row.ok !== true
                      return h('div', { className: 'uc-row', key: 'file-' + name },
                        h('div', { className: 'uc-row-main' },
                          h('div', { className: 'uc-row-name' }, name),
                          h('div', { className: 'uc-row-pkg' },
                            missing
                              ? t('healthFileMissing')
                              : broken
                                ? String(row.error || t('healthFileBroken'))
                                : t('healthFileOk', { n: Number(row.bytes) || 0 })),
                        ),
                        h('div', { className: 'uc-row-act' },
                          h('span', {
                            className: missing ? 'uc-tag' : (broken ? 'uc-tag' : 'uc-tag uc-tag-ok'),
                          }, missing ? t('healthFileMissingShort') : (broken ? t('healthFileBroken') : t('healthFileOkShort'))),
                        ),
                      )
                    }))
                  : null,
                Array.isArray(health.issues) && health.issues.length
                  ? h('div', { className: 'uc-notice uc-notice-inline uc-notice-err' },
                      t('healthIssues'),
                      h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px' } },
                        health.issues.slice(0, 8).map((issue, idx) => h('li', { key: idx },
                          `${issue && issue.at ? String(issue.at).replace('T', ' ').slice(0, 16) + ' ' : ''}${(issue && issue.what) || ''}${issue && issue.detail ? '：' + issue.detail : ''}`))))
                  : h('p', { className: 'uc-note uc-muted' }, t('healthClean')),
                health.legacy && health.legacy.autoIngest
                  ? h('p', { className: 'uc-note uc-muted' }, health.legacy.autoIngest)
                  : null,
              )
            : null,
          h('div', { className: 'uc-prompt-foot' },
            h('button', {
              type: 'button',
              className: 'uc-btn',
              disabled: healthBusy,
              onClick: () => { void loadHealth() },
            }, healthBusy ? t('loading') : t('promptsRetry')),
          ),
        )
      }

      // ── 导出 / 导入模态 ─────────────────────────────────────────

      const xferModal = xfer
        ? h('div', {
            className: 'uc-modal-mask',
            onClick: (event) => {
              if (event.target === event.currentTarget && !xferBusy) setXfer(null)
            },
          },
            h('div', {
              className: 'uc-modal',
              role: 'dialog',
              'aria-modal': 'true',
              onKeyDown: (event) => {
                if (event.key === 'Escape' && !xferBusy) setXfer(null)
              },
            },
              h('div', { className: 'uc-modal-title' },
                xfer.mode === 'export' ? t('promptsExportTitle') : t('promptsImportTitle')),
              h('div', { className: 'uc-modal-body' },
                h('p', { className: 'uc-note' }, t('promptsXferHint')),
                h('textarea', {
                  className: 'uc-input',
                  rows: 12,
                  value: xfer.text,
                  spellCheck: false,
                  placeholder: xfer.mode === 'export' ? '' : t('promptsXferPlaceholder'),
                  onChange: (event) => {
                    const value = event.target.value
                    setXfer((prev) => (prev ? { ...prev, text: value } : prev))
                  },
                }),
              ),
              noticeNode(xferNotice, 'xfer-notice'),
              h('div', { className: 'uc-modal-actions' },
                h('button', {
                  type: 'button',
                  className: 'uc-btn',
                  disabled: xferBusy,
                  onClick: () => setXfer(null),
                }, t('cancel')),
                h('button', {
                  type: 'button',
                  className: 'uc-btn',
                  disabled: xferBusy || !xfer.text,
                  onClick: copyXferText,
                }, t('promptsXferCopy')),
                xfer.mode === 'import'
                  ? h('button', {
                      type: 'button',
                      className: 'uc-btn uc-btn-accent',
                      disabled: xferBusy || !xfer.text,
                      onClick: runImport,
                    }, xferBusy ? t('loading') : t('promptsXferRun'))
                  : null,
              ),
            ),
          )
        : null

      const confirmModal = confirm
        ? h('div', {
            className: 'uc-modal-mask',
            onClick: (event) => {
              if (event.target === event.currentTarget && !confirmBusy) setConfirm(null)
            },
          },
            h('div', {
              className: 'uc-modal',
              role: 'alertdialog',
              'aria-modal': 'true',
              'aria-labelledby': 'uc-pp-delete-title',
              onKeyDown: (event) => {
                if (event.key === 'Escape' && !confirmBusy) setConfirm(null)
              },
            },
              h('div', { className: 'uc-modal-title', id: 'uc-pp-delete-title' },
                confirm.kind === 'index' ? t('idxClearTitle') : t('promptsDeleteTitle')),
              h('div', { className: 'uc-modal-body' },
                confirm.kind === 'index'
                  ? t('idxClearBody')
                  : t('promptsDeleteBody', { name: confirm.name || t('promptsUntitled') })),
              confirmError
                ? h('div', { className: 'uc-notice uc-notice-err' }, h('span', null, confirmError))
                : null,
              h('div', { className: 'uc-modal-actions' },
                h('button', {
                  type: 'button',
                  className: 'uc-btn',
                  autoFocus: true,
                  disabled: confirmBusy,
                  onClick: () => setConfirm(null),
                }, t('cancel')),
                h('button', {
                  type: 'button',
                  className: 'uc-btn uc-btn-danger-solid',
                  disabled: confirmBusy,
                  onClick: runConfirm,
                }, confirm.kind === 'index'
                  ? (confirmBusy ? t('idxClearing') : t('idxClear'))
                  : (confirmBusy ? t('promptsDeleting') : t('promptsDelete'))),
              ),
            ),
          )
        : null

      return h('div', { className: 'uc-stack' },
        // 本页总开关放在最上面。
        h(FeatureMasterRow, {
          key: 'prompts-master',
          t,
          settingRow: props.settingRow,
          switchControl: props.switchControl,
          featureKey: 'prompts',
          title: t('featuresPrompts'),
          hint: t('featuresPromptsHint'),
        }),
        // 总开关关着时下面整块收起：只剩「打开上面的开关才会真正启用」。
        h('div', { className: 'uc-stack', hidden: featureOff },
        renderTemplateCard(),
        // 自定义提示词这一块。
        //
        // 这里原来漏了这一行：renderKindCard 只被 memory 调了一次，于是
        // 「全局记忆」在、「自定义提示词」不在 —— 数据明明存着（prompts.json
        // 里有一条），也真的每轮注入进系统提示词了，但界面上看不到，也没法删。
        // 卡片是按 kind 渲染的，两块的实现完全一样，少一次调用就少一整块。
        renderKindCard('prompt', t('promptsPromptTitle'), t('promptsPromptHint')),
        renderKindCard('memory', t('promptsMemoryTitle'), t('promptsMemoryHint')),
        renderInjectCard(),
        renderAutoMemoryCard(),
        renderKbCard(),
        renderIndexCard(),
        renderHealthCard(),
        confirmModal,
        ),
        xferModal,
      )
    }

    /* 标签页的错误边界。
     *
     * 为什么需要：所有标签页的渲染都在 UpdateCenter 里，任何一处抛错
     * 整个维护中心就白屏。有了它，一个标签页崩了只影响它自己，
     * 切到别的标签页照常工作。
     *
     * React 的错误边界必须是 class 组件 —— hooks 做不到 componentDidCatch。
     *
     * 出错时显示具体错误信息，不是一句「出错了」：用户能截图发给我们，
     * 我们才知道是哪里的问题。 */
    class TabBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        // 控制台留一份完整堆栈，界面上只放简短信息
        if (typeof console !== 'undefined' && console.error) {
          console.error('[dsh-concierge] tab "' + this.props.tab + '" crashed:', error, info)
        }
      }

      componentDidUpdate(prevProps) {
        // 切到别的标签页时清掉错误，让那个标签页能正常渲染
        if (prevProps.tab !== this.props.tab && this.state.error) {
          this.setState({ error: null })
        }
      }

      render() {
        if (this.state.error) {
          const t = typeof this.props.t === 'function' ? this.props.t : (key) => key
          return h('section', { className: 'uc-card' },
            h('div', { className: 'uc-card-head' },
              h('div', { className: 'uc-card-title' }, t('tabCrashedTitle')),
            ),
            h('p', { className: 'uc-note' },
              t('tabCrashedBody'),
            ),
            h('pre', {
              className: 'uc-note',
              style: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', marginTop: 8 },
            }, String(this.state.error && this.state.error.message ? this.state.error.message : this.state.error)),
          )
        }
        return this.props.children
      }
    }


    /* 「性能」标签页。
     *
     * 从 UpdateCenter 里抽出来的独立渲染函数。依赖显式传入，
     * 不再靠闭包捕获 —— 这段代码可以单独看、单独改。
     *
     * 依赖：
     *   perf                性能开关的当前值（模块级对象）
     *   perfSnapshot        给界面看的快照
     *   boostState          启动加速状态
     *   boostBusy           启动加速是否在执行
     *   boostTimeout        启动加速超时提示
     *   toggleBoost         切换启动加速
     *   tokenState          GitHub token 状态
     *   toggleSafeModeAuto  切换安全模式自动启用
     *   t                   翻译函数
     *   settingRow          通用行组件
     *   switchControl       通用开关组件
     */
    /* 每个功能页自己的总开关。
     *
     * 总开关就放在它管的那一页最上面，而不是单独开一页 —— 用户在「性能」页调
     * 开关时，抬头就能看到这个功能整体开没开。关掉之后这一页下面的开关会变灰，
     * 点下去也不生效，同时明说「现在调不生效」。
     *
     * 开关直接写宿主的 features.json，改完立刻生效，不用重启。 */
    function FeatureMasterRow(props) {
      const { t, settingRow, switchControl, featureKey, title, hint } = props
      const [on, setOn] = React.useState(featureOn(featureKey))
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const ready = useFeaturesReady()

      React.useEffect(() => {
        const listener = () => setOn(featureOn(featureKey))
        featureListeners.add(listener)
        return () => featureListeners.delete(listener)
      }, [featureKey])

      if (!ready) {
        return h('section', { className: 'uc-card uc-feature-master', 'data-loading': '1' },
          h('div', { className: 'uc-card-head' },
            h('div', { className: 'uc-card-title' }, t('featureMasterTitle')),
          ),
          h('div', { className: 'uc-perf' },
            h('p', { className: 'uc-note uc-muted' }, t('loading')),
          ),
        )
      }

      const toggle = async () => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          await saveFeatures({ [featureKey]: !on })
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }

      return h('section', { className: 'uc-card uc-feature-master', 'data-on': on ? '1' : '0' },
        h('div', { className: 'uc-card-head' },
          h('div', { className: 'uc-card-title' }, t('featureMasterTitle')),
        ),
        h('div', { className: 'uc-perf' },
          settingRow(title, hint, switchControl(on, toggle, busy)),
          // 关掉时这里只说一句，下面整页的设置由 FeaturePage 收起来。
          on ? null : h('p', { className: 'uc-note uc-note-warn' }, t('featureMasterOffHint')),
          error ? h('div', { className: 'uc-notice uc-notice-inline uc-notice-err' }, h('span', null, error)) : null,
        ),
      )
    }

    /* 功能页的外壳：总开关关着时，把这一页下面的所有设置收起来。
     *
     * 关掉一个功能之后，底下还挂着一堆点不动的设置只会让人困惑 —— 要么以为
     * 开关坏了，要么去调那些其实不生效的项。收起之后页面上只剩一句话：
     * 「打开上面的开关才会真正启用」。
     *
     * 用 hidden 属性而不是卸载：重新打开时 DOM 还在，状态不丢，也省得重渲染。 */
    function FeaturePage(props) {
      const { t, featureKey, children } = props
      const [on, setOn] = React.useState(featureOn(featureKey))
      const ready = useFeaturesReady()

      React.useEffect(() => {
        const listener = () => setOn(featureOn(featureKey))
        featureListeners.add(listener)
        return () => featureListeners.delete(listener)
      }, [featureKey])

      if (!ready) {
        return h('div', { className: 'uc-stack uc-feature-page', 'data-loading': '1' },
          h('p', { className: 'uc-note uc-muted' }, t('loading')),
        )
      }

      // 不要写 ...children：只传一个元素时 children 是那个元素本身（不是数组），
      // 展开就会抛「Spread syntax requires ...iterable[Symbol.iterator] to be a function」。
      // 用数组包一层再摊平，单元素、数组、多个子节点都能接。
      const kids = Array.isArray(children) ? children : [children]
      return h('div', { className: 'uc-stack uc-feature-page', hidden: !on, 'data-feature-off': on ? undefined : '' },
        ...kids.flat(),
      )
    }
    /* 生图页。
     *
     * 独立成一个页签而不是塞进「记忆」里：它跟记忆没有关系，
     * 放一起只会让记忆页越滚越长。 */
    function ImagePanel(props) {

      const { t, settingRow, switchControl } = props

      const [config, setConfig] = React.useState(null)

      const [imageLoaded, setImageLoaded] = React.useState(false)

      const [draft, setDraft] = React.useState({ enabled: false, baseUrl: '', model: '', size: '', quality: 'auto', saveDir: '', key: '' })

      const [busy, setBusy] = React.useState(null)

      const [notice, setNotice] = React.useState(null)

      const [preview, setPreview] = React.useState(null)

      // 「试一张」的耗时（毫秒）。生成中显示转圈，完成显示耗时。
      const [testMs, setTestMs] = React.useState(null)

      // 「试一张」是否出 GIF 动图。
      const [testGif, setTestGif] = React.useState(false)

      // 从服务端拉回来的模型列表。null = 还没拉过。
      const [models, setModels] = React.useState(null)

      const [modelsBusy, setModelsBusy] = React.useState(false)

      // 生图历史：最近生成的图（新的在前）。只取前 N 条，点「显示更多」再多取。
      const [history, setHistory] = React.useState(null)
      const [historyLimit, setHistoryLimit] = React.useState(12)
      const [historyBusy, setHistoryBusy] = React.useState(false)
      // 清空记录弹窗：默认不勾「同时删除本地图片文件」，删不删由用户决定。
      const [clearOpen, setClearOpen] = React.useState(false)
      const [clearDeleteFiles, setClearDeleteFiles] = React.useState(false)
      const [clearError, setClearError] = React.useState('')
      // 清空后的结果提示，显示在「最近生成」卡片里。
      const [historyNotice, setHistoryNotice] = React.useState(null)
      // 单条记录删除弹窗：默认不勾「同时删除本地图片文件」。
      const [itemDelete, setItemDelete] = React.useState(null)
      const [itemDeleteLocal, setItemDeleteLocal] = React.useState(false)
      const [itemDeleteError, setItemDeleteError] = React.useState('')

      const load = React.useCallback(async () => {

        try {

          const body = await promptsApi('/image/config')

          const next = body && body.config ? body.config : {}

          setConfig(next)

          setDraft({
            enabled: next.enabled === true,
            baseUrl: typeof next.baseUrl === 'string' ? next.baseUrl : '',
            model: typeof next.model === 'string' ? next.model : '',
            size: typeof next.size === 'string' ? next.size : '',
            quality: typeof next.quality === 'string' ? next.quality : 'auto',
            saveDir: typeof next.saveDir === 'string' ? next.saveDir : '',
            // 密钥不回显：留空表示「保持原来的」，只有真的输入了才覆盖。
            key: '',
          })

        } catch (error) {

          setNotice({ kind: 'err', text: promptsErrorText(error) })

        } finally {
          setImageLoaded(true)
        }

      }, [])

      React.useEffect(() => { void load() }, [load])

      const loadHistory = React.useCallback(async () => {
        try {
          const body = await promptsApi('/image/history')
          setHistory(Array.isArray(body.items) ? body.items : [])
        } catch {
          setHistory([])
        }
      }, [])

      React.useEffect(() => { void loadHistory() }, [loadHistory])

      const save = async () => {

        if (busy) return

        setBusy('save')

        setNotice(null)

        try {

          const body = await promptsApi('/image/config', {
            enabled: draft.enabled,
            baseUrl: draft.baseUrl,
            model: draft.model,
            size: draft.size,
            quality: draft.quality,
            saveDir: draft.saveDir,
            key: draft.key,
          })

          setConfig(body && body.config ? body.config : null)

          setDraft((prev) => ({ ...prev, key: '' }))

          setNotice({ kind: 'ok', text: t('imgSaved') })

          await load()

        } catch (error) {

          setNotice({ kind: 'err', text: promptsErrorText(error) })

        } finally {

          setBusy(null)

        }

      }

      const test = async () => {

        if (busy) return

        setBusy('test')

        setNotice(null)

        setPreview(null)

        setTestMs(null)

        const startedAt = Date.now()

        try {

          const body = await promptsApi('/image/test', testGif ? { prompt: '', output_format: 'gif' } : { prompt: '' })

          setPreview(body && body.path ? String(body.path) : null)

          setTestMs(Date.now() - startedAt)

          void loadHistory()

          setNotice({ kind: 'ok', text: t('imgTestOk') })

        } catch (error) {

          setNotice({ kind: 'err', text: promptsErrorText(error) })

        } finally {

          setBusy(null)

        }

      }

      // 点「获取」：用当前填的地址和密钥去问服务端有哪些模型。
      // 把本地图片路径变成能放进 <img src> 的地址。
      // 复用 /wallpaper?path= 那条路由 —— 它本来就支持任意本地路径、带类型白名单。
      const imageFileUrl = (filePath) => {
        const value = String(filePath || '').trim()
        if (!value) return ''
        if (/^(?:https?:|data:|blob:)/i.test(value)) return value
        return `/dsh-concierge/wallpaper?path=${encodeURIComponent(value)}`
      }

      const fetchModels = async () => {

        if (modelsBusy) return

        setModelsBusy(true)

        setNotice(null)

        try {

          const body = await promptsApi('/image/models', {

            baseUrl: draft.baseUrl,

            key: draft.key || (config && config.hasKey ? '__saved__' : ''),

          })

          const list = Array.isArray(body.models) ? body.models : []

          setModels(list)

          setNotice({
            kind: list.length ? 'ok' : 'err',
            text: list.length ? t('imgModelsFound', { n: String(list.length) }) : t('imgModelsEmpty'),
          })

          // 只拉到一个就直接填上，省一次点击
          if (list.length === 1) setDraft((prev) => ({ ...prev, model: list[0] }))

        } catch (error) {

          setModels([])

          setNotice({ kind: 'err', text: promptsErrorText(error) })

        } finally {

          setModelsBusy(false)

        }

      }

      const configured = Boolean(config && config.enabled && config.baseUrl && config.model && config.hasKey)

      const field = (label, key, opts) => h('label', { className: 'uc-field' },

        h('span', { className: 'uc-field-label' }, label),

        h('input', {

          type: opts && opts.password ? 'password' : 'text',

          value: draft[key] || '',

          placeholder: (opts && opts.placeholder) || '',

          spellCheck: false,

          autoComplete: opts && opts.password ? 'new-password' : 'off',

          onChange: (event) => {

            const value = event.target.value

            setDraft((prev) => ({ ...prev, [key]: value }))

          },

        }),

      )

      const openClearDialog = () => {
        if (historyBusy || !history || !history.length) return
        setClearDeleteFiles(false)
        setClearError('')
        setHistoryNotice(null)
        setClearOpen(true)
      }

      const clearHistory = async () => {
        if (historyBusy) return
        setHistoryBusy(true)
        setClearError('')
        try {
          const body = await promptsApi('/image/history', { action: 'clear', deleteFiles: clearDeleteFiles })
          setHistory([])
          setHistoryLimit(12)
          setClearOpen(false)
          const removed = Number(body && body.removed) || 0
          const failed = Number(body && body.failed) || 0
          const text = !clearDeleteFiles
            ? t('imgHistoryClearedKeep')
            : (failed > 0 ? t('imgHistoryClearedFailed', { n: String(failed) }) : t('imgHistoryClearedFiles', { n: String(removed) }))
          setHistoryNotice({ kind: failed > 0 ? 'err' : 'ok', text })
        } catch (error) {
          setClearError(promptsErrorText(error))
        } finally {
          setHistoryBusy(false)
        }
      }

      const openItemDelete = (item) => {
        if (historyBusy || !item) return
        setItemDelete(item)
        setItemDeleteLocal(false)
        setItemDeleteError('')
      }

      const deleteHistoryItem = async () => {
        if (historyBusy || !itemDelete) return
        setHistoryBusy(true)
        setItemDeleteError('')
        try {
          const targetPath = itemDelete.path
          const body = await promptsApi('/image/history', { action: 'delete', path: targetPath, deleteFiles: itemDeleteLocal })
          setHistory((prev) => (Array.isArray(prev) ? prev.filter((item) => item && item.path !== targetPath) : prev))
          setItemDelete(null)
          const removed = Number(body && body.removed) || 0
          const failed = Number(body && body.failed) || 0
          const text = !itemDeleteLocal
            ? t('imgHistoryItemDeletedKeep')
            : (failed > 0 ? t('imgHistoryItemDeleteFailed', { n: String(failed) }) : t('imgHistoryItemDeletedFiles', { n: String(removed) }))
          setHistoryNotice({ kind: failed > 0 ? 'err' : 'ok', text })
        } catch (error) {
          setItemDeleteError(promptsErrorText(error))
        } finally {
          setHistoryBusy(false)
        }
      }

      return h('div', { className: 'uc-stack' },

        h('section', { className: 'uc-card' },

          h('div', { className: 'uc-card-head' },

            h('div', { className: 'uc-card-title' }, t('imgTitle')),

            configured ? h('span', { className: 'uc-chip uc-chip-ok' }, t('imgReady')) : null,

          ),

          h('p', { className: 'uc-note' }, t('imgHint')),

          h('div', { className: 'uc-perf' },

            settingRow(t('imgEnabled'), t('imgEnabledHint'), imageLoaded
              ? switchControl(draft.enabled, () => {
                  setDraft((prev) => ({ ...prev, enabled: !prev.enabled }))
                }, Boolean(busy))
              : h('span', { className: 'uc-note uc-muted' }, t('loading'))),

          ),

          h('div', { className: 'uc-prompt-editor uc-prompt-editor-flat' },

            field(t('imgBaseUrl'), 'baseUrl', { placeholder: 'https://api.siliconflow.cn/v1' }),

            // 模型：先填地址和密钥，点「获取」从服务端拉，拉回来变成下拉；
            // 没拉也能直接手填（有些网关不开放 /models）。
            h('label', { className: 'uc-field' },

              h('span', { className: 'uc-field-label' }, t('imgModel')),

              h('div', { className: 'uc-field-inline' },

                (models && models.length)
                  ? h('select', {

                      className: 'uc-select',

                      value: draft.model || '',

                      onChange: (event) => {

                        const value = event.target.value

                        setDraft((prev) => ({ ...prev, model: value }))

                      },

                    },

                      h('option', { value: '' }, t('imgPickNone')),

                      ...models.map((id) => h('option', { key: id, value: id }, id)),

                    )
                  : h('input', {

                      type: 'text',

                      value: draft.model || '',

                      placeholder: t('imgModelPlaceholder'),

                      spellCheck: false,

                      onChange: (event) => {

                        const value = event.target.value

                        setDraft((prev) => ({ ...prev, model: value }))

                      },

                    }),

                h('button', {

                  type: 'button',

                  className: 'uc-btn',

                  disabled: modelsBusy || !draft.baseUrl || !(draft.key || (config && config.hasKey)),

                  onClick: fetchModels,

                }, modelsBusy ? t('imgModelsFetching') : t('imgModelsFetch')),

              ),

            ),

            field(t('imgKey'), 'key', { password: true, placeholder: config && config.hasKey ? t('idxKeySaved') : t('imgKeyPlaceholder') }),

            h('div', { className: 'uc-field-row uc-field-row-2' },

              field(t('imgSize'), 'size', { placeholder: '1024x1024' }),

              // 画质：auto 就不传，交给模型默认。
              h('label', { className: 'uc-field' },
                h('span', { className: 'uc-field-label' }, t('imgQuality')),
                h('select', {
                  className: 'uc-select',
                  value: draft.quality || 'auto',
                  onChange: (event) => {
                    const value = event.target.value
                    setDraft((prev) => ({ ...prev, quality: value }))
                  },
                },
                  h('option', { value: 'auto' }, t('imgQualityAuto')),
                  h('option', { value: 'low' }, t('imgQualityLow')),
                  h('option', { value: 'medium' }, t('imgQualityMedium')),
                  h('option', { value: 'high' }, t('imgQualityHigh')),
                ),
              ),

            ),

            // 存图目录：留空就用默认的（下面把默认路径显示出来，用户知道去哪找）。
            field(t('imgSaveDir'), 'saveDir', {
              placeholder: (config && config.defaultSaveDir) || t('imgSaveDirPlaceholder'),
            }),

          ),

          h('div', { className: 'uc-prompt-foot uc-img-foot' },

            h('button', { type: 'button', className: 'uc-btn uc-btn-accent', disabled: Boolean(busy), onClick: save },

              busy === 'save' ? t('promptsSaving') : t('promptsSave')),

            h('div', { className: 'uc-img-foot-right' },

              h('label', { className: 'uc-img-gif-toggle' },
                h('input', {
                  type: 'checkbox',
                  checked: testGif,
                  disabled: Boolean(busy),
                  onChange: (event) => setTestGif(event.target.checked),
                }),
                h('span', null, t('imgTestGif')),
              ),

              h('button', { type: 'button', className: 'uc-btn', disabled: Boolean(busy) || !configured, onClick: test },

                busy === 'test' ? t('imgTesting') : t('imgTest')),

            ),

          ),

          notice ? h('div', {

            className: 'uc-notice uc-notice-inline ' + (notice.kind === 'err' ? 'uc-notice-err' : 'uc-notice-ok'),

            role: notice.kind === 'err' ? 'alert' : 'status',

          }, h('span', null, notice.text)) : null,

          // 生成中：转圈 + 文案，让等待有反馈。
          busy === 'test'
            ? h('div', { className: 'uc-img-loading', role: 'status', 'aria-live': 'polite' },
                h('span', { className: 'uc-img-spinner', 'aria-hidden': 'true' }),
                h('span', { className: 'uc-img-loading-text' }, t('imgGenerating')),
              )
            : null,

          // 试出来的图直接显示，别只给一个路径 —— 生图这东西看一眼就知道对不对。
          preview
            ? h('div', { className: 'uc-img-preview' },
                h('img', {
                  src: imageFileUrl(preview),
                  alt: '',
                  loading: 'lazy',
                }),
                h('p', { className: 'uc-note uc-muted' }, testMs !== null ? t('imgPreviewAtMs', { p: preview, ms: String(Math.round(testMs / 100) / 10) }) : t('imgPreviewAt', { p: preview })),
              )
            : null,

          h('p', { className: 'uc-note uc-muted' }, t('imgHowTo')),

        ),

        // 最近生成：看一眼就知道最近画了什么，不用去文件夹里翻。
        h('section', { className: 'uc-card' },
          h('div', { className: 'uc-card-head' },
            h('div', { className: 'uc-card-title' }, t('imgHistoryTitle')),
            history && history.length
              ? h('button', {
                  type: 'button',
                  className: 'uc-btn uc-btn-ghost uc-img-history-clear',
                  disabled: historyBusy,
                  onClick: openClearDialog,
                }, t('imgHistoryClear'))
              : null,
          ),
          historyNotice
            ? h('div', { className: 'uc-img-history-notice' },
                h('p', { className: 'uc-note', role: historyNotice.kind === 'err' ? 'alert' : 'status' }, historyNotice.text),
              )
            : null,
          !history || history.length === 0
            ? h('div', { className: 'uc-img-history-empty' }, t('imgHistoryEmpty'))
            : h('div', { className: 'uc-img-history' },
                h('div', { className: 'uc-img-history-grid' },
                  ...history.slice(0, historyLimit).map((item) => h('div', { key: item.path + item.at, className: 'uc-img-history-item' },
                    h('div', { className: 'uc-img-history-thumb' },
                      h('img', { src: imageFileUrl(item.path), alt: '', loading: 'lazy' }),
                      item.gif ? h('span', { className: 'uc-img-history-gif' }, t('imgGifBadge')) : null,
                      h('button', {
                        type: 'button',
                        className: 'uc-img-history-del',
                        title: t('imgHistoryDeleteOne'),
                        'aria-label': t('imgHistoryDeleteOne'),
                        disabled: historyBusy,
                        onClick: (event) => {
                          event.stopPropagation()
                          openItemDelete(item)
                        },
                      },
                        h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
                          h('path', { d: 'M4 7h16' }),
                          h('path', { d: 'M9 7V4h6v3' }),
                          h('path', { d: 'M6 7l1 13h10l1-13' }),
                          h('path', { d: 'M10 11v6' }),
                          h('path', { d: 'M14 11v6' }),
                        ),
                      ),
                    ),
                    h('div', { className: 'uc-img-history-prompt', title: item.prompt }, item.prompt),
                    h('div', { className: 'uc-img-history-meta' },
                      [item.model, item.size, item.quality && item.quality !== 'auto' ? item.quality : '', item.refs ? t('imgHistoryRefs', { n: String(item.refs) }) : '']
                        .filter(Boolean).map((part, idx) => h('span', { key: idx, className: 'uc-img-history-meta-item', title: String(part) }, part))),
                  )),
                ),
                history.length > historyLimit
                  ? h('button', {
                      type: 'button',
                      className: 'uc-btn',
                      onClick: () => setHistoryLimit((n) => n + 24),
                    }, t('imgHistoryMore'))
                  : null,
              ),
        ),

        clearOpen
          ? h('div', {
              className: 'uc-modal-mask',
              onClick: (event) => {
                if (event.target === event.currentTarget && !historyBusy) setClearOpen(false)
              },
            },
              h('div', {
                className: 'uc-modal',
                role: 'alertdialog',
                'aria-modal': 'true',
                'aria-labelledby': 'uc-img-clear-title',
                'aria-describedby': 'uc-img-clear-body',
                onKeyDown: (event) => {
                  if (event.key === 'Escape' && !historyBusy) setClearOpen(false)
                },
              },
                h('div', { className: 'uc-modal-title', id: 'uc-img-clear-title' }, t('imgHistoryClearTitle')),
                h('div', { className: 'uc-modal-body', id: 'uc-img-clear-body' },
                  h('div', null, t('imgHistoryClearConfirm')),
                  h('label', { className: 'uc-img-clear-option' },
                    h('input', {
                      type: 'checkbox',
                      checked: clearDeleteFiles,
                      disabled: historyBusy,
                      onChange: (event) => setClearDeleteFiles(event.target.checked),
                    }),
                    h('span', null,
                      h('span', null, t('imgHistoryClearLocal')),
                      h('small', null, t('imgHistoryClearLocalHint')),
                    ),
                  ),
                ),
                clearError
                  ? h('div', { className: 'uc-notice uc-notice-err', role: 'alert' }, h('span', null, clearError))
                  : null,
                h('div', { className: 'uc-modal-actions' },
                  h('button', {
                    type: 'button',
                    className: 'uc-btn',
                    autoFocus: true,
                    disabled: historyBusy,
                    onClick: () => setClearOpen(false),
                  }, t('cancel')),
                  h('button', {
                    type: 'button',
                    className: 'uc-btn ' + (clearDeleteFiles ? 'uc-btn-danger-solid' : 'uc-btn-accent'),
                    disabled: historyBusy,
                    onClick: () => { void clearHistory() },
                  }, historyBusy ? t('imgHistoryClearing') : t('imgHistoryClear')),
                ),
              ),
            )
          : null,

        itemDelete
          ? h('div', {
              className: 'uc-modal-mask',
              onClick: (event) => {
                if (event.target === event.currentTarget && !historyBusy) setItemDelete(null)
              },
            },
              h('div', {
                className: 'uc-modal',
                role: 'alertdialog',
                'aria-modal': 'true',
                'aria-labelledby': 'uc-img-del-title',
                'aria-describedby': 'uc-img-del-body',
                onKeyDown: (event) => {
                  if (event.key === 'Escape' && !historyBusy) setItemDelete(null)
                },
              },
                h('div', { className: 'uc-modal-title', id: 'uc-img-del-title' }, t('imgHistoryItemDeleteTitle')),
                h('div', { className: 'uc-modal-body', id: 'uc-img-del-body' },
                  h('div', null, t('imgHistoryItemDeleteConfirm')),
                  h('label', { className: 'uc-img-clear-option' },
                    h('input', {
                      type: 'checkbox',
                      checked: itemDeleteLocal,
                      disabled: historyBusy,
                      onChange: (event) => setItemDeleteLocal(event.target.checked),
                    }),
                    h('span', null,
                      h('span', null, t('imgHistoryClearLocal')),
                      h('small', null, t('imgHistoryItemDeleteLocalHint')),
                    ),
                  ),
                ),
                itemDeleteError
                  ? h('div', { className: 'uc-notice uc-notice-err', role: 'alert' }, h('span', null, itemDeleteError))
                  : null,
                h('div', { className: 'uc-modal-actions' },
                  h('button', {
                    type: 'button',
                    className: 'uc-btn',
                    autoFocus: true,
                    disabled: historyBusy,
                    onClick: () => setItemDelete(null),
                  }, t('cancel')),
                  h('button', {
                    type: 'button',
                    className: 'uc-btn ' + (itemDeleteLocal ? 'uc-btn-danger-solid' : 'uc-btn-accent'),
                    disabled: historyBusy,
                    onClick: () => { void deleteHistoryItem() },
                  }, historyBusy ? t('imgHistoryItemDeleting') : t('imgHistoryItemDeleteAction')),
                ),
              ),
            )
          : null,
      )

    }

    function PerfTab(props) {
      const { perf, perfSnapshot, boostState, boostLoaded, boostBusy, boostTimeout, toggleBoost, t, settingRow, switchControl } = props
      return [
        /* 总开关不在这里：由外面单独渲染，否则一关会把自己也藏起来。 */
        h('section', { className: 'uc-card' },
        
                  h('div', { className: 'uc-card-head' },
        
                    h('div', { className: 'uc-card-title' }, t('perfTitle')),
        
                  ),
        
                  h('div', { className: 'uc-perf' },
        
                    // 诊断信息默认收起：它是观测，不是配置。
        
                    // 折叠标题那一行摘要已经回答了「现在好不好」，图只在想查是哪几秒掉帧时才需要展开。
        
                    h('details', { className: 'uc-disclose uc-disclose-flat' },
        
                      h('summary', { className: 'uc-disclose-summary' },
        
                        t('perfDiagTitle'),
        
                        h('span', { className: 'uc-disclose-meta' },
        
                          `${perfSnapshot.fps} fps · ${t('perfLongTasks')} ${perfSnapshot.longTasks}`),

                        h('span', { className: 'uc-disclose-chev', 'aria-hidden': 'true' },
                          h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
                            h('path', { d: 'M6 9l6 6 6-6' }),
                          ),
                        ),
        
                      ),
        
                      h('div', { className: 'uc-disclose-body' },
        
                      h('div', { className: 'uc-perf-stats' },
        
                        h('div', { className: 'uc-perf-stat' },
        
                          h('div', { className: 'uc-perf-value' },
        
                            String(perfSnapshot.fps),
        
                            h('span', { className: 'uc-perf-cap' }, ` / ${perfSnapshot.refreshOverride > 0 ? perfSnapshot.refreshOverride : perfSnapshot.refresh}`),
        
                          ),
        
                          h('div', { className: 'uc-perf-label' }, t('perfFps')),
        
                        ),
        
                        h('div', { className: 'uc-perf-stat' },
        
                          h('div', { className: 'uc-perf-value' }, String(perfSnapshot.rows)),
        
                          h('div', { className: 'uc-perf-label' }, t('perfRows')),
        
                        ),
        
                        h('div', { className: 'uc-perf-stat' },
        
                          h('div', { className: 'uc-perf-value' }, String(perfSnapshot.longTasks)),
        
                          h('div', { className: 'uc-perf-label' }, t('perfLongTasks')),
        
                        ),
        
                        h('div', { className: 'uc-perf-stat' },
        
                          h('div', { className: 'uc-perf-value' }, `${perfSnapshot.blocking}ms`),
        
                          h('div', { className: 'uc-perf-label' }, t('perfBlocking')),
        
                        ),
        
                      ),
        
                      // 图表对读屏是一个整体：给整块 role="img" + 一句话摘要，柱子本身不逐根播报
        
                      h('div', {
        
                        className: 'uc-spark-wrap',
        
                        role: 'img',
        
                        'aria-label': t('perfSparkLabel', { ms: perfSnapshot.peak }),
        
                      },
        
                        h('div', { className: 'uc-spark', 'aria-hidden': 'true' },
        
                          (Array.isArray(perfSnapshot.history) ? perfSnapshot.history : []).map((item, index) => h('span', {
        
                            key: index,
        
                            className: 'uc-spark-bar',
        
                            title: `${item.count} · ${item.ms}ms`,
        
                            style: { height: `${Math.max(8, Math.min(100, Math.round((item.ms / Math.max(1, perfSnapshot.peak)) * 100)))}%` },
        
                          })),
        
                        ),
        
                        h('span', { className: 'uc-spark-cap' }, t('perfPeak', { ms: perfSnapshot.peak })),
        
                      ),
        
                      ),
        
                    ),
        
                    settingRow(t('perfAuto'), t('perfAutoHint'), switchControl(perfSnapshot.auto, () => {
        
                      if (!featureOn('perf')) return
        
                      perf.auto = !perf.auto
        
                      savePerfPrefs()
        
                      applyPerfMode()
        
                      perfUpdate({})
        
                    }, !featureOn('perf'))),
        
                    settingRow(t('perfLong'), t('perfLongHint'), switchControl(perfSnapshot.longPref, () => {
        
                      if (!featureOn('perf')) return
        
                      perf.longPref = !perf.longPref
        
                      savePerfPrefs()
        
                      perfUpdate({ longActive: perf.longPref && perf.rows > 60 })
        
                      applyPerfMode()
        
                    }, !featureOn('perf'))),
        
                    settingRow(t('perfForced'), t('perfForcedHint'), switchControl(perfSnapshot.forced, () => {
        
                      if (!featureOn('perf')) return
        
                      perf.forced = !perf.forced
        
                      savePerfPrefs()
        
                      applyPerfMode()
        
                      perfUpdate({})
        
                    }, !featureOn('perf'))),
        
                    settingRow(t('perfNoAnim'), t('perfNoAnimHint'), switchControl(perfSnapshot.noAnim, () => {
        
                      if (!featureOn('perf')) return
        
                      perf.noAnim = !perf.noAnim
        
                      savePerfPrefs()
        
                      applyNoAnim()
        
                      perfUpdate({})
        
                    }, !featureOn('perf'))),
        
                    settingRow(t('perfRefresh'), t('perfRefreshHint'),
        
                      h('select', {
        
                        className: 'uc-select',
        
                        value: String(perfSnapshot.refreshOverride),
        
                        onChange: (event) => {
        
                          const value = Number(event.target.value)
        
                          perf.refreshOverride = Number.isFinite(value) ? value : 0
        
                          savePerfPrefs()
        
                          perfUpdate({})
        
                        },
        
                      },
        
                        h('option', { value: '0' }, t('perfRefreshAuto')),
        
                        [60, 90, 120, 144, 165, 240].map((rate) => h('option', { key: rate, value: String(rate) }, `${rate}Hz`)),
        
                      )),
        
                    h('p', { className: 'uc-perf-hint' }, t('perfHint')),
        
                    h('div', { className: 'uc-hintbox' },
        
                      h('div', { className: 'uc-hintbox-title' }, t('perfTipsTitle')),
        
                      h('ul', { className: 'uc-hintbox-list' },
        
                        h('li', null, t('perfTip1')),
        
                        h('li', null, t('perfTip3')),
        
                      ),
        
                    ),
        
                  ),
        
                ),
        /* 段 2 */
        h('section', { className: 'uc-card' },
        
                  h('div', { className: 'uc-card-head' },
        
                    h('div', { className: 'uc-card-title' }, t('boostTitle')),
        
                  ),
        
                  h('div', { className: 'uc-perf' },
        
                    settingRow(t('boostSwitch'), t('boostHint'), boostLoaded
                      ? switchControl(Boolean(boostState && boostState.enabled), toggleBoost)
                      : h('span', { className: 'uc-note uc-muted' }, t('loading'))),
        
                    h('p', { className: 'uc-perf-hint' },
        
                      boostBusy
        
                        ? t('boostWaiting')
        
                        : boostTimeout
        
                          ? t('boostTimeout')
        
                          : !boostState
        
                            ? t('boostUnknown')
        
                            : boostState.stale

                              ? t('boostStale')

                              : boostState.enabled
        
                                ? t('boostOn', { time: boostState.at ? new Date(boostState.at).toLocaleString() : '' })
        
                                : t('boostOff')),
        
                  ),
        
                ),
      ]
    }

/* 「从 npm 安装」卡片。
 *
 * 从 UpdateCenter 里抽出来的独立组件 —— 那块巨型函数有 4300 多行、97 个 hooks，
 * 改任何一处都要在一整个函数里找。
 *
 * 它没有自己的状态，全靠 props。这样拆出来可以单独改、单独想。
 */
function NpmInstallCard(props) {
  const { t, npmSpec, setNpmSpec, installingNpm, npmNotice, installNpm, restarting, restartNow } = props
  return (
              h('section', { className: 'uc-card' },
    
                  h('div', { className: 'uc-card-head' },
    
                    h('div', { className: 'uc-card-title' }, t('installNpm')),
    
                  ),
    
                  h('div', { className: 'uc-install' },
    
                    h('input', {
    
                      type: 'text',
    
                      value: npmSpec,
    
                      placeholder: t('installNpmPlaceholder'),
    
                      onChange: (event) => setNpmSpec(event.target.value),
    
                      onKeyDown: (event) => {
    
                        if (event.key === 'Enter') installNpm()
    
                      },
    
                    }),
    
                    h('button', {
    
                      type: 'button',
    
                      className: 'uc-btn uc-btn-accent',
    
                      disabled: installingNpm || npmSpec.trim() === '',
    
                      onClick: installNpm,
    
                    }, installingNpm ? t('installingNpm') : t('installNpm')),
    
                  ),
    
                    // 就地结果提示：用户点完按钮就盯着这块，结果必须出现在这里
                    npmNotice
                      ? h('div', {
                          className: npmNotice.kind === 'ok' ? 'uc-notice uc-notice-ok uc-notice-inline' : 'uc-notice uc-notice-err uc-notice-inline',
                          role: npmNotice.kind === 'ok' ? 'status' : 'alert',
                        },
                          h('span', null, npmNotice.text),
                          npmNotice.restart
                            ? h('button', {
                                type: 'button',
                                className: 'uc-btn uc-btn-ghost',
                                disabled: restarting,
                                onClick: restartNow,
                              }, restarting ? t('restartingApp') : t('restartApp'))
                            : null,
                        )
                      : null,
    
                )
  )
}


/* 「文件夹」卡片 —— 三个按钮打开插件/配置/安全模式文件夹。
 *
 * 从 UpdateCenter 里抽出来的。只依赖 t 和 openFolder 两个 props。
 */
function FoldersCard(props) {
  const { t, openFolder } = props
  return (
              h('section', { className: 'uc-card' },
    
                  h('div', { className: 'uc-card-head' },
    
                    h('div', { className: 'uc-card-title' }, t('foldersTitle')),
    
                  ),
    
                  h('div', { className: 'uc-folder-actions' },
    
                    h('button', { type: 'button', className: 'uc-btn uc-btn-ghost', onClick: () => openFolder('plugins') }, t('openPlugins')),
    
                    h('button', { type: 'button', className: 'uc-btn uc-btn-ghost', onClick: () => openFolder('config') }, t('openConfig')),
    
                    h('button', { type: 'button', className: 'uc-btn uc-btn-ghost', onClick: () => openFolder('safe') }, t('openSafeFolder')),
    
                  ),
    
                  h('p', { className: 'uc-folder-hint' }, t('safeModeHint')),
    
                )
  )
}


/* GitHub Token 卡片 —— 配置/清除 GitHub Token。
 *
 * 从 UpdateCenter 里抽出来的独立组件。
 */
function AccessCard(props) {
  const { t, accessState, accessBusy, accessError, changeAccessMode, changeAccessRegistry, reprobeAccess } = props
  const state = accessState
  const registries = state && Array.isArray(state.registries) ? state.registries : []
  const github = state ? state.github : null
  const effective = state ? state.effective : null
  const probeChip = (probe) => {
    if (!probe) return h('span', { className: 'uc-chip' }, t('accessUntested'))
    if (probe.ok) return h('span', { className: 'uc-chip uc-chip-ok' }, `${t('accessReachable')} · ${probe.ms} ms`)
    return h('span', { className: 'uc-chip uc-chip-err', title: probe.error || '' }, `${t('accessUnreachable')}${probe.error ? ' · ' + probe.error : ''}`)
  }
  return (
    h('section', { className: 'uc-card' },
      h('div', { className: 'uc-card-head' },
        h('div', { className: 'uc-card-title' }, t('accessTitle')),
        h('div', { className: 'uc-access-head' },
          state ? h('span', { className: 'uc-chip' }, state.mode === 'auto' ? t('accessModeAuto') : t('accessModeManual')) : null,
          h('button', {
            type: 'button',
            className: 'uc-btn uc-btn-ghost',
            disabled: accessBusy,
            onClick: reprobeAccess,
          }, accessBusy ? t('accessProbing') : t('accessReprobe')),
        ),
      ),
      h('div', { className: 'uc-access' },
        h('p', { className: 'uc-access-hint' }, t('accessHint')),
        accessError ? h('div', { className: 'uc-notice uc-notice-err uc-notice-inline', role: 'alert' }, accessError) : null,
        h('div', { className: 'uc-access-controls' },
          h('label', { className: 'uc-access-field' },
            h('span', { className: 'uc-access-label' }, t('accessModeLabel')),
            h('select', {
              className: 'uc-select',
              value: state ? state.mode : 'auto',
              disabled: accessBusy || !state,
              onChange: (event) => changeAccessMode(event.target.value),
            },
              h('option', { value: 'auto' }, t('accessModeAuto')),
              h('option', { value: 'manual' }, t('accessModeManual')),
            ),
          ),
          h('label', { className: 'uc-access-field' },
            h('span', { className: 'uc-access-label' }, t('accessRegistryLabel')),
            h('select', {
              className: 'uc-select',
              value: state ? state.registry : '',
              disabled: accessBusy || !state || state.mode !== 'manual',
              onChange: (event) => changeAccessRegistry(event.target.value),
            },
              registries.map((item) => h('option', { key: item.id, value: item.id }, t('accessRegistry_' + item.id))),
            ),
          ),
        ),
        state && state.mode === 'auto'
          ? h('div', { className: 'uc-access-effective' }, `${t('accessEffective')}：${effective ? t('accessRegistry_' + effective) : t('accessEffectiveNone')}`)
          : null,
        h('div', { className: 'uc-access-list' },
          registries.map((item) => h('div', {
            key: item.id,
            className: 'uc-access-row' + (effective === item.id ? ' uc-access-row-on' : ''),
          },
            h('div', { className: 'uc-access-main' },
              h('div', { className: 'uc-access-name' },
                t('accessRegistry_' + item.id),
                effective === item.id ? h('span', { className: 'uc-chip uc-chip-ok' }, t('accessCurrent')) : null,
              ),
              h('div', { className: 'uc-access-url' }, item.base),
            ),
            h('div', { className: 'uc-access-status' }, probeChip(item.probe)),
          )),
        ),
        github ? h('div', { className: 'uc-access-github' },
          h('div', { className: 'uc-access-row' },
            h('div', { className: 'uc-access-main' },
              h('div', { className: 'uc-access-name' },
                t('accessGithubTitle'),
                probeChip(github),
              ),
              h('div', { className: 'uc-access-url' }, 'https://api.github.com'),
            ),
            h('div', { className: 'uc-access-status' },
              github.ok && github.limit !== null && github.limit !== undefined
                ? h('span', { className: 'uc-chip' }, t('accessGithubRate', { remaining: github.remaining, limit: github.limit }))
                : (github.error ? h('span', { className: 'uc-chip uc-chip-err' }, github.error) : null),
            ),
          ),
          h('p', { className: 'uc-access-hint' }, t('accessGithubAlwaysOfficial')),
        ) : null,
        h('p', { className: 'uc-access-note' }, t('accessScopeNote')),
      ),
    )
  )
}

function TokenCard(props) {
  const { t, tokenState, tokenInput, setTokenInput, saveToken, clearingToken, clearToken } = props
  return (
              h('section', { className: 'uc-card' },
    
                  h('div', { className: 'uc-card-head' },
    
                    h('div', { className: 'uc-card-title' }, t('tokenTitle')),
    
                    tokenState
    
                      ? h('span', {
    
                          className: tokenState.hasToken ? 'uc-chip uc-chip-ok' : 'uc-chip',
    
                        }, tokenState.fromEnv
    
                          ? t('tokenFromEnvChip')
    
                          : tokenState.hasToken
    
                            ? t('tokenConfigured')
    
                            : t('tokenMissing'))
    
                      : null,
    
                  ),
    
                  tokenState && tokenState.hasToken
    
                    ? h('div', { className: 'uc-token-current' },
    
                        h('span', { className: 'uc-token-mono' }, tokenState.masked || '****'),
    
                        h('span', { className: 'uc-token-current-hint' },
    
                          tokenState.fromEnv ? t('tokenFromEnv') : t('tokenSavedHint')),
    
                      )
    
                    : null,
    
                  h('div', { className: 'uc-install' },
    
                    h('input', {
    
                      type: 'password',
    
                      value: tokenInput,
    
                      placeholder: tokenState && tokenState.hasToken ? t('tokenReplacePlaceholder') : t('tokenPlaceholder'),
    
                      onChange: (event) => setTokenInput(event.target.value),
    
                      onKeyDown: (event) => {
    
                        if (event.key === 'Enter') saveToken()
    
                      },
    
                    }),
    
                    h('button', {
    
                      type: 'button',
    
                      className: 'uc-btn uc-btn-accent',
    
                      disabled: tokenInput.trim() === '',
    
                      onClick: saveToken,
    
                    }, t('tokenSave')),
    
                    tokenState && tokenState.hasToken && !tokenState.fromEnv
    
                      ? h('button', { type: 'button', className: 'uc-btn uc-btn-ghost', disabled: clearingToken, onClick: clearToken }, t('tokenClear'))
    
                      : null,
    
                  ),
    
                  h('div', { className: 'uc-token-doc' },
    
                    h('p', null, tokenState && tokenState.fromEnv ? t('tokenFromEnv') : t('tokenDocWhy')),
    
                    h('p', null, t('tokenDocHow')),
    
                    h('div', { className: 'uc-token-links' },
    
                      h('a', {
    
                        className: 'uc-token-link',
    
                        href: 'https://github.com/settings/personal-access-tokens/new',
    
                        target: '_blank',
    
                        rel: 'noreferrer',
    
                      }, t('tokenLinkFine')),
    
                      h('a', {
    
                        className: 'uc-token-link',
    
                        href: 'https://github.com/settings/tokens',
    
                        target: '_blank',
    
                        rel: 'noreferrer',
    
                      }, t('tokenLinkClassic')),
    
                    ),
    
                    h('p', null, t('tokenDocHow2')),
    
                    h('p', null, t('tokenDocWhere')),
    
                  ),
    
                )
  )
}


/* GitHub 来源卡片 —— 添加 GitHub 仓库来源、查看已加来源、安装/移除。
 *
 * 从 UpdateCenter 里抽出来的独立组件（177 行）。
 */
function SourcesCard(props) {
  const { t, gitUrl, setGitUrl, addSource, addingSource, data, sourceBusy, installSource, loadGuide, removingSource, removeSource, guideRepo, guideLoading, guideData, restarting, restartNow } = props
  return (
              h('section', { className: 'uc-card' },
    
                  h('div', { className: 'uc-card-head' },
    
                    h('div', { className: 'uc-card-title' }, t('sourcesTitle')),
    
                  ),
    
                  h('div', { className: 'uc-install' },
    
                    h('input', {
    
                      type: 'text',
    
                      value: gitUrl,
    
                      placeholder: t('sourcePlaceholder'),
    
                      onChange: (event) => setGitUrl(event.target.value),
    
                      onKeyDown: (event) => {
    
                        if (event.key === 'Enter') addSource()
    
                      },
    
                    }),
    
                    h('button', {
    
                      type: 'button',
    
                      className: 'uc-btn uc-btn-accent',
    
                      disabled: addingSource || gitUrl.trim() === '',
    
                      onClick: addSource,
    
                    }, addingSource ? t('adding') : t('addSource')),
    
                  ),
    
                  Array.isArray(data.sources) && data.sources.length > 0
    
                    ? h('div', { className: 'uc-sources' },
    
                        data.sources.map((item) => [
    
                          h('div', { key: item.repo, className: 'uc-source' },
    
                          h('div', { className: 'uc-source-main' },
    
                            h('a', {
    
                              className: 'uc-source-repo',
    
                              href: item.url,
    
                              target: '_blank',
    
                              rel: 'noreferrer',
    
                            }, item.repo),
    
                            h('div', { className: 'uc-source-meta' },
    
                              item.latest ? `${t('sourceLatest')} ${item.latest}` : t('sourceNoRelease'),
    
                              item.installed ? ` · ${t('sourceInstalled')} ${item.installedVersion}` : ` · ${t('sourceNotInstalled')}`,
    
                              item.updateAvailable ? h('span', { className: 'uc-tag uc-tag-hot' }, t('sourceHasUpdate')) : null,
    
                              item.error ? h('span', { className: 'uc-tag' }, item.error) : null,
    
                            ),
    
                          ),
    
                          h('div', { className: 'uc-source-actions' },
    
                            h('button', {
    
                              type: 'button',
    
                              className: 'uc-btn uc-btn-ghost',
    
                              disabled: sourceBusy !== null,
    
                              onClick: () => installSource(item),
    
                            }, sourceBusy === item.repo ? t('installing') : item.installed ? t('sourceReinstall') : t('sourceInstall')),
    
                            h('button', {
    
                              type: 'button',
    
                              className: 'uc-btn uc-btn-ghost',
    
                              onClick: () => loadGuide(item.repo),
    
                            }, t('guideButton')),
    
                            h('button', {
    
                              type: 'button',
    
                              className: 'uc-btn uc-btn-ghost',
    
                              disabled: Boolean(removingSource), onClick: () => removeSource(item.repo),
    
                            }, t('sourceRemove')),
    
                          ),
    
                        ),
    
                        guideRepo === item.repo
    
                          ? h('div', { key: `${item.repo}-guide`, className: 'uc-guide' },
    
                              guideLoading ? h('div', { className: 'uc-muted' }, t('guideLoading')) : null,
    
                              !guideLoading && guideData && guideData.ok && Array.isArray(guideData.steps) && guideData.steps.length > 0
    
                                ? h('div', null,
    
                                    h('div', { className: 'uc-guide-title' }, t('guideTitle')),
    
                                    h('ol', { className: 'uc-guide-steps' },
    
                                      guideData.steps.map((step, index) => h('li', { key: index }, step)),
    
                                    ),
    
                                    h('div', { className: 'uc-guide-actions' },
    
                                      h('button', { type: 'button', className: 'uc-btn', disabled: restarting, onClick: restartNow }, t('restartApp')),
    
                                      h('a', {
    
                                        className: 'uc-btn uc-btn-ghost',
    
                                        href: guideData.url,
    
                                        target: '_blank',
    
                                        rel: 'noreferrer',
    
                                      }, t('guideReadme')),
    
                                    ),
    
                                  )
    
                                : null,
    
                              !guideLoading && guideData && (!guideData.ok || !Array.isArray(guideData.steps) || guideData.steps.length === 0)
    
                                ? h('div', { className: 'uc-muted' }, t('guideEmpty'))
    
                                : null,
    
                            )
    
                          : null,
    
                        ]),
    
                      )
    
                    : h('div', { className: 'uc-muted', style: { padding: '4px 18px 14px' } }, t('sourceEmpty')),
    
                )
  )
}


/* 插件列表卡片 —— 筛选/搜索/更新/回退/卸载插件。
 *
 * 从 UpdateCenter 里抽出来的最大一块（191 行）。
 * 模块级直接可用的：renderRow, ignoreMap, setIgnore。
 */
function PluginsListCard(props) {
  const { t, filter, setFilter, query, setQuery, visible, rows, groups, active, busy, updatable, updateOne, openRollback, toggleRow, setUninstallTarget, extraOpen, setExtraOpen, uninstallRow, openLog, setOpenLog, rollbackName, rollbackLoading, rollbackError, rollbackData, installVersion, isIgnoredRow } = props
  return (
              h('section', { className: 'uc-card' },
    
                  h('div', { className: 'uc-card-head' },
    
                    h('div', { className: 'uc-card-title' }, t('plugins')),
    
                    h('div', { className: 'uc-card-actions' },
    
                      h('div', { className: 'uc-segment' },
    
                        h('button', {
    
                          type: 'button',
    
                          className: filter === 'all' ? 'on' : undefined,
    
                          onClick: () => setFilter('all'),
    
                        }, `${t('filterAll')} ${rows.length}`),
    
                        h('button', {
    
                          type: 'button',
    
                          className: filter === 'updates' ? 'on' : undefined,
    
                          onClick: () => setFilter('updates'),
    
                        }, `${t('filterUpdates')} ${updatable}`),
    
                      ),
    
                    ),
    
                  ),
    
                  h('div', { className: 'uc-search' },
    
                    h('input', {
    
                      type: 'search',
    
                      value: query,
    
                      placeholder: t('searchPlugins'),
    
                      onChange: (event) => setQuery(event.target.value),
    
                    }),
    
                  ),
    
                  visible.length === 0
    
                    ? h('div', { className: 'uc-empty' },
    
                        h('span', { className: 'uc-empty-icon' },
    
                          h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true },
    
                            h('path', { d: 'M20 6 9 17l-5-5' }),
    
                          ),
    
                        ),
    
                        h('span', null, rows.length === 0 ? t('noPlugins') : t('noUpdates')),
    
                      )
    
                    : h('div', { className: 'uc-rows' },
    
                        groups.map((group) => {
    
                          const hot = group.rows.filter((row) => row.updateAvailable && !isIgnoredRow(row)).length
    
                          return h('div', { key: group.key, className: 'uc-group' },
    
                            h('div', { className: 'uc-group-head' },
    
                              h('span', { className: 'uc-group-label' }, group.label),
    
                              h('span', { className: hot > 0 ? 'uc-group-count uc-group-count-hot' : 'uc-group-count' }, hot > 0 ? `${hot}/${group.rows.length}` : String(group.rows.length)),
    
                            ),
    
                            group.rows.map((row) => [
    
                              renderRow(row, {
    
                                t,
    
                                active,
    
                                busy,
    
                                onUpdate: updateOne,
    
                                onRollback: openRollback,
    
                                onToggle: toggleRow,
    
                                onAskUninstall: (item) => setUninstallTarget(item),
    
                                extraOpen,
    
                                onToggleExtra: (name) => setExtraOpen(extraOpen === name ? null : name),
    
                                onUninstall: uninstallRow,
    
                                ignored: isIgnoredRow(row),
    
                                onIgnore: () => setIgnore(row.name, row.latest),
    
                                onUnignore: () => setIgnore(row.name, null),
    
                                openLog,
    
                                onToggleLog: (name) => setOpenLog(openLog === name ? null : name),
    
                              }),
    
                              rollbackName === row.name
    
                                ? h('div', { key: `${row.name}-versions`, className: 'uc-versions' },
    
                                    h('div', { className: 'uc-versions-head' },
    
                                      h('span', null, t('versionsTitle')),
    
                                      rollbackLoading ? h('span', { className: 'uc-muted' }, t('checking')) : null,
    
                                    ),
    
                                    rollbackError ? h('div', { className: 'uc-row-err' }, rollbackError) : null,
    
                                    rollbackData && Array.isArray(rollbackData.versions)
    
                                      ? h('div', { className: 'uc-versions-list' },
    
                                          rollbackData.versions.map((item) => h('div', { key: item.version, className: 'uc-version' },
    
                                            h('span', { className: 'uc-version-num' }, item.version),
    
                                            item.version === rollbackData.current ? h('span', { className: 'uc-tag' }, t('current')) : null,
    
                                            item.incompatible ? h('span', { className: 'uc-tag' }, t('incompatible')) : null,
    
                                            item.deprecated ? h('span', { className: 'uc-tag' }, t('deprecated')) : null,
    
                                            h('span', { className: 'uc-version-spacer' }),
    
                                            item.version === rollbackData.current
    
                                              ? null
    
                                              : h('button', {
    
                                                  type: 'button',
    
                                                  className: 'uc-btn uc-btn-accent',
    
                                                  disabled: busy !== null || item.incompatible,
    
                                                  onClick: () => installVersion(row, item.version, item.ref),
    
                                                }, t('installVersion')),
    
                                          )),
    
                                        )
    
                                      : null,
    
                                  )
    
                                : null,
    
                            ]),
    
                          )
    
                        }),
    
                      ),
    
                )
  )
}


/* 安全模式卡片 —— 启动失败时自动进入安全模式。
 *
 * 从 UpdateCenter 里抽出来的独立组件。
 */
function SafeModeCard(props) {
  const { t, tokenState, toggleSafeModeAuto } = props
  return (
              h('section', { className: 'uc-card' },
                  h('div', { className: 'uc-card-head' },
                    h('div', { className: 'uc-card-title' }, t('safetyTitle')),
                  ),
                  h('div', { className: 'uc-perf' },
                    settingRow(t('safeModeAuto'), t('safeModeAutoHint'), tokenState
                      ? switchControl(Boolean(tokenState.safeModeAuto), toggleSafeModeAuto)
                      : h('span', { className: 'uc-note uc-muted' }, t('loading'))),
                  ),
                )
  )
}


/* 更新设置卡片 —— 自动更新开关、更新通道切换。
 *
 * 从 UpdateCenter 里抽出来的独立组件。
 */
function UpdateSettingsCard(props) {
  const { t, autoUpdate, autoLoaded, toggleAutoUpdate, channelState, changeChannel, autoInfo } = props
  return (
              h('section', { className: 'uc-card' },
    
                  h('div', { className: 'uc-card-head' },
    
                    h('div', { className: 'uc-card-title' }, t('updateSettings')),
    
                  ),
    
                  h('div', { className: 'uc-perf' },
    
                    settingRow(t('auto'), t('autoHint'), autoLoaded === false
                      ? h('span', { className: 'uc-note uc-muted' }, t('loading'))
                      : switchControl(autoUpdate === true, toggleAutoUpdate, false)),

                    autoUpdate === true
                      ? h('p', { className: 'uc-note' }, autoLastSummary(t, autoInfo))
                      : null,
    
                    // 正式版 / 开发版官方设置里已经有了，这里只补它没有的那一个：
                    // 开 = 去内部测试版查，关 = 回到官方默认。同一件事不摆两个入口。
                    settingRow(t('updateChannel'), t('updateChannelHint'), channelState.loaded === false
                      ? h('span', { className: 'uc-note uc-muted' }, t('loading'))
                      : switchControl(
                          channelState.value === 'develop',
                          () => changeChannel(channelState.value === 'develop' ? 'auto' : 'develop'),
                          channelState.busy,
                        )),
    
                    channelState.error
    
                      ? h('p', { className: 'uc-note uc-note-warn' }, channelState.error)
    
                      : null,
    
                    channelState.value === 'develop'
    
                      ? h('p', { className: 'uc-note uc-note-warn' }, t('updateChannelDevelopWarn'))
    
                      : null,
    
                  ),
    
                )
  )
}


/* 启动卡片 —— 开机自启动开关（Windows 当前用户的 Run 项）。
 *
 * 开机时自动打开 DeepSeek Harness；只登记当前桌面应用的 exe。
 */
function StartupCard(props) {
  const { t, autostartState, toggleAutostart } = props
  const supported = autostartState.supported !== false
  const disabled = autostartState.busy || !supported
  return (
              h('section', { className: 'uc-card' },
                  h('div', { className: 'uc-card-head' },
                    h('div', { className: 'uc-card-title' }, t('startupTitle')),
                  ),
                  h('div', { className: 'uc-perf' },
                    settingRow(
                      t('autostartTitle'),
                      supported ? t('autostartHint') : t('autostartUnsupported'),
                      autostartState.loaded === false
                        ? h('span', { className: 'uc-note uc-muted' }, t('loading'))
                        : switchControl(Boolean(autostartState.enabled), toggleAutostart, disabled),
                    ),
                    autostartState.error
                      ? h('p', { className: 'uc-note uc-note-warn', role: 'alert' }, autostartState.error)
                      : null,
                  ),
                )
  )
}


/* 维护卡片 —— 刷新界面 / 重启应用，收在折叠区里。
 *
 * 从 UpdateCenter 里抽出来的独立组件。
 */
function MaintenanceCard(props) {
  const { t, reloadUi, restarting, restartNow } = props
  return (
              h('section', { className: 'uc-card' },
    
                  h('details', { className: 'uc-disclose' },
    
                    h('summary', { className: 'uc-disclose-summary' }, t('maintenanceTitle'),
                      h('span', { className: 'uc-disclose-chev', 'aria-hidden': 'true' },
                        h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
                          h('path', { d: 'M6 9l6 6 6-6' }),
                        ),
                      ),
                    ),
    
                    h('div', { className: 'uc-disclose-body' },
    
                      settingRow(t('reloadUi'), t('reloadHint'), h('button', {
    
                        type: 'button',
    
                        className: 'uc-btn',
    
                        onClick: reloadUi,
    
                      }, t('reloadUi'))),
    
                      settingRow(t('restartApp'), t('restartHint'), h('button', {
    
                        type: 'button',
    
                        className: 'uc-btn',
    
                        disabled: restarting,
    
                        onClick: restartNow,
    
                      }, restarting ? t('restartingApp') : t('restartApp'))),
    
                    ),
    
                  ),
    
                )
  )
}


/* 待更新列表卡片 —— 更新页只列有更新的那几行。
 *
 * 从 UpdateCenter 里抽出来的独立组件。全量列表在「插件」页。
 */
function PendingUpdatesCard(props) {
  const { t, rows, updatable, active, busy, updateOne, isIgnoredRow } = props
  return (
              h('section', { className: 'uc-card' },
    
                  h('div', { className: 'uc-card-head' },
    
                    h('div', { className: 'uc-card-title' }, t('pendingTitle')),
    
                    h('span', { className: 'uc-about-license' }, String(updatable)),
    
                  ),
    
                  h('div', { className: 'uc-rows' },
    
                    rows.filter((row) => row.updateAvailable && !isIgnoredRow(row)).map((row) =>
    
                      h('div', { key: row.name, className: 'uc-row' },
    
                        h('div', { className: 'uc-row-main' },
    
                          h('div', { className: 'uc-row-name' }, localizedText(row.title, active) || row.name),
    
                          h('div', { className: 'uc-row-pkg' }, row.name),
    
                        ),
    
                        h('div', { className: 'uc-vers' },
    
                          h('span', null, row.version),
    
                          h('span', null, '→'),
    
                          h('span', { className: 'uc-vers-new' }, row.latest),
    
                        ),
    
                        h('button', {
    
                          type: 'button',
    
                          className: 'uc-btn uc-btn-accent',
    
                          disabled: busy !== null,
    
                          onClick: () => updateOne(row),
    
                        }, busy === row.name ? t('updating') : t('update')),
    
                      ),
    
                    ),
    
                  ),
    
                )
  )
}


/* 调色板卡片 —— 三个颜色选择器，改壁纸光斑颜色。
 *
 * 从 UpdateCenter 里抽出来的独立组件（69 行）。
 * applyPalette / scheduleLookSave / applyLook / lookUpdate 是模块级函数。
 */
function PaletteCard(props) {
  const { t, look, lookSnapshot, colorRefs } = props
  return (
                    h('div', { className: 'uc-card uc-color3-card' },
    
                      h('div', { className: 'uc-card-head' },
    
                        h('span', { className: 'uc-card-title' }, t('lookPaletteCustom')),
    
                      ),
    
                      h('div', { className: 'uc-color3' },
    
                        [0, 1, 2].map((idx) => h('input', {
    
                          key: idx,
    
                          type: 'color',
    
                          className: 'uc-color3-input',
    
                          // 不受控：受控的 value 绑在快照上，而拖动时我们不更新快照
                          // （那是重渲染来源），React 就会把颜色按回旧值 ——
                          // 表现是拖动一顿一顿、颜色跳回。
                          // 和三个滑块同一个坑，这里当时漏了。
                          defaultValue: String((look.wallColors && look.wallColors[idx]) || '#ffffff'),
    
                          ref: (node) => { colorRefs.current[idx] = node },
    
                          disabled: !lookSnapshot.enabled,
    
                          // 取色器拖动时 onChange 是连续触发的（一秒几十次）。
                          //
                          // 原来每次进来都 saveLookPrefs() + applyLook() + lookUpdate()：
                          // applyLook 里面有 overrideTokens、字体、主题偏好，lookUpdate 又要
                          // 重渲染整个设置面板 —— 拖一下卡一下，就是这个。
                          //
                          // 现在分两段：
                          //   拖动中  onChange  → 只写 CSS 变量，纯样式，不动 DOM 结构
                          //   松手/失焦 onBlur / onChange 防抖 → 才存盘 + 全量应用 + 通知界面
                          onChange: (event) => {
    
                            const next = Array.isArray(look.wallColors) ? look.wallColors.slice() : ['#ffe6f2', '#e8efff', '#efe6ff']
    
                            next[idx] = event.target.value
    
                            look.wallColors = next
    
                            look.palette = 'custom'
    
                            // 轻量预览：applyPalette 只写 --dsh-blob-a/b/c 三个变量，
                            // 不碰 token、不重渲染组件树。
                            applyPalette()
    
                            scheduleLookSave()
    
                          },
    
                          // 松手之后补一次完整应用，把 token 和壁纸一起对齐。
                          onBlur: () => {
    
                            applyLook()
    
                            lookUpdate()
    
                          },
    
                        })),
    
                      ),
    
                    )
  )
}


/* Wallpaper Engine 面板 —— 选 Wallpaper Engine 库里的壁纸。
 *
 * 从 UpdateCenter 里抽出来的最大一块（166 行）。
 * 只在玻璃皮肤下渲染（lookSnapshot.skin === 'glass'）。
 * dynamicWallpapersAllowed 是模块级函数，直接用。
 */
function WallpaperEnginePanel(props) {
  const { t, look, lookSnapshot, weOpen, setWeOpen, weList, loadWe, weNotice, setWeNotice, weBusy, weDetect, wallFileRef, wallDraft, setWallDraft, applyWallDraft, applyWe, fmtBytes } = props
  return (
                      h('div', { className: 'uc-we' },
    
                          h('button', {
    
                            type: 'button',
    
                            className: 'uc-btn',
    
                            onClick: () => {
    
                              const next = !weOpen
    
                              setWeOpen(next)
    
                            },
    
                          }, weOpen ? t('weHide') : t('wePick')),
                          weOpen
                            ? h('button', {
                                type: 'button',
                                className: 'uc-btn',
                                disabled: weBusy,
                                onClick: () => { void loadWe() },
                              }, weBusy ? t('weScanning') : t('weRefresh'))
                            : null,
                          h('span', { className: 'uc-we-gap', 'aria-hidden': 'true' }),
    
                          // 选本地文件当壁纸。
                          //
                          // 宿主 preload 暴露了 window.__DSH_HOST_PATHS__.pathFor(file)，
                          // 能把 <input type="file"> 选中的 File 换成真实磁盘路径 ——
                          // 而 /dsh-concierge/wallpaper?path= 那条路由本来就支持任意本地路径
                          // （带类型白名单和 Range），所以这里不用上传、不用拷贝，
                          // 只把路径存进 look.wall.src 就行，几十 MB 的视频也不用等。
                          //
                          // 取不到 pathFor（比如换了宿主版本）就说清楚，不静默失败。
                          h('input', {
                            type: 'file',
                            accept: '.jpg,.jpeg,.png,.webp,.avif,.gif,.mp4,.webm,.mov,image/*,video/*',
                            style: { display: 'none' },
                            ref: wallFileRef,
                            onChange: (event) => {
                              const input = event.target
                              const file = input && input.files && input.files[0]
                              // 允许重复选同一个文件
                              input.value = ''
                              if (!file) return
                              const bridge = typeof window !== 'undefined' ? window.__DSH_HOST_PATHS__ : null
                              let filePath = ''
                              try {
                                filePath = bridge && typeof bridge.pathFor === 'function' ? String(bridge.pathFor(file) || '') : ''
                              } catch (error) {
                                filePath = ''
                              }
                              if (!filePath) {
                                setWeNotice({ kind: 'err', text: t('wallPickFailed', { e: t('wallPickUnsupported') }) })
                                return
                              }
                              const ext = (filePath.match(/\.[^.\\/]+$/) || [''])[0].toLowerCase()
                              const okExt = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.mp4', '.webm', '.mov']
                              if (!okExt.includes(ext)) {
                                setWeNotice({ kind: 'err', text: t('wallPickUnsupported') })
                                return
                              }
                              const isVideo = ext === '.mp4' || ext === '.webm' || ext === '.mov'
                              applyWallDraft({ mode: isVideo ? 'video' : 'image', src: filePath })
                              setWallDraft(filePath)
                              setWeNotice({ kind: 'ok', text: t('wallPickDone', { name: String(file.name || '') }) })
                            },
                          }),
                          h('button', {
                            type: 'button',
                            className: 'uc-btn',
                            onClick: () => {
                              const node = wallFileRef.current
                              if (node) node.click()
                            },
                          }, t('wallPickFile')),
                          // 提示放在两个按钮之后，别夹在中间把按钮挤开。
                          h('p', { className: 'uc-note uc-muted uc-we-note' }, t('wallPickHint')),
                          // 这里不能用 noticeNode：它是提示词面板内部的局部函数，
                          // 外观页在另一个组件作用域里，引用会直接 ReferenceError 整页白屏。
                          // 直接用通用的 uc-notice 结构。
                          weNotice
                            ? h('div', {
                                className: 'uc-notice uc-notice-inline uc-we-notice '
                                  + (weNotice.kind === 'err' ? 'uc-notice-err' : 'uc-notice-ok'),
                                // 和提示词面板那边保持同一套无障碍语义：
                                // 成功是状态播报，失败是警报。
                                role: weNotice.kind === 'err' ? 'alert' : 'status',
                              }, h('span', null, weNotice.text))
                            : null,
    
                          weOpen
    
                            ? (weBusy || !weList
    
                                ? h('div', { className: 'uc-muted', style: { padding: '12px 0' } }, t('weScanning'))
    
                                : (weList.items && weList.items.length
    
                                    ? h('div', { className: 'uc-we-grid' },
    
                                        (weList.items.filter((item) => (dynamicWallpapersAllowed() ? (weDetect ? item.capability !== 'animated' : true) : item.capability === 'static'))).map((item) => {
    
                                          // 正在用的那张：视频型比 media，静态型比 preview
    
                                          const active = Boolean(look.wall) && (item.scene
                                            ? look.wall.mode === 'scene' && String(look.wall.sceneId || '') === String(item.id)
                                            : Boolean(look.wall.src) && (item.playable ? look.wall.src === item.media : look.wall.src === item.preview))
    
                                          return h('button', {
    
                                            key: item.id,
    
                                            type: 'button',
    
                                            className: 'uc-we-card',
    
                                            'data-playable': item.playable ? '1' : '0',
    
                                            'data-active': active ? '1' : '0',
    
                                            'aria-pressed': active ? 'true' : 'false',
    
                                            title: item.playable
    
                                              ? item.title
    
                                              : item.scene ? `${item.title}——场景壁纸，由 WebWallGL 实时渲染` : `${item.title}——Scene 型壁纸是 3D 场景，这里只能显示它的预览图`,
    
                                            onClick: () => applyWe(item),
    
                                          },
    
                                            item.thumb
    
                                              ? h('img', { className: 'uc-we-thumb', src: item.thumb, alt: '', loading: 'lazy' })
    
                                              : h('div', { className: 'uc-we-thumb uc-we-thumb-empty' }),
    
                                            h('span', { className: 'uc-we-title' }, item.title),
    
                                            h('span', { className: 'uc-we-badge' },
    
                                              active
    
                                                ? t('weActive') + (item.bytes ? ' · ' + fmtBytes(item.bytes) : '')
    
                                                : item.capability === 'video'
                                                  ? t('wePlayable') + (item.bytes ? ' · ' + fmtBytes(item.bytes) : '')
                                                  : item.capability === 'scene'
                                                    ? t('weSceneLive') + (item.sceneBytes ? ' · ' + fmtBytes(item.sceneBytes) : '')
                                                    : item.capability === 'static'
                                                      ? t('weStaticImage')
                                                      : t('weAnimatedOnly')),
    
                                          )
    
                                        }),
    
                                      )
    
                                    : h('div', { className: 'uc-muted', style: { padding: '12px 0' } },
    
                                        weList.library ? t('weEmpty') : t('weNoLibrary'))))
    
                            : null,
                          weOpen
                            ? h('div', { style: { padding: '8px 0 0' } },
                                h('button', {
                                  type: 'button',
                                  className: 'uc-btn',
                                  onClick: () => { setWeOpen(false) },
                                }, t('weHide')),
                              )
                            : null,
    
                        )
  )
}


/* 打字机面板 —— 打字机效果开关、节流、速度。
 *
 * 从 UpdateCenter 里抽出来的最后一块（98 行）。
 * 模块级直接用：typer, saveTyperPrefs, typerUpdate, settingRow, switchControl
 */
function TyperPanel(props) {
  const { t, typerSnapshot, setTyperSnapshot, typerSpeedRef, typerSettleTimer } = props
  return (
            h('section', { className: 'uc-card' },
    
              h('div', { className: 'uc-card-head' },
    
                h('div', { className: 'uc-card-title' }, t('typerTitle')),
    
              ),
    
              h('div', { className: 'uc-perf' },
    
                settingRow(t('typerEnabled'), t('typerEnabledHint'), switchControl(typerSnapshot.enabled, () => {
    
                  typer.enabled = !typer.enabled
    
                  saveTyperPrefs()
    
                  typerUpdate()
    
                })),
    
                settingRow(t('typerThrottle'), t('typerThrottleHint'), switchControl(typerSnapshot.throttle, () => {
    
                  typer.throttle = !typer.throttle
    
                  saveTyperPrefs()
    
                  typerUpdate()
    
                })),
    
                settingRow(t('typerSpeed'), null,
    
                  h('div', { className: 'uc-typer' },
    
                    h('input', {
    
                    type: 'range',
    
                    min: 10,
    
                    max: 240,
    
                    step: 5,
    
                    // 不受控，理由同上面两个滑块：受控的 value 会把圆点按回旧位置，
                    // 而 key 绑快照值会在拖动中途重建节点、把拖动掐断。
                    defaultValue: typerSnapshot.speed,
    
                    ref: typerSpeedRef,
    
                    disabled: !typerSnapshot.enabled,
    
                    onChange: (event) => {
    
                      const value = Number(event.target.value)
    
                      if (!Number.isFinite(value)) return
    
                      typer.speed = Math.max(10, Math.min(240, Math.round(value)))
    
                      // 数字直接写 DOM，不走 React —— 和另外两个滑块同一个理由：
                      // setTyperSnapshot 会让 UpdateCenter 整体重算，拖动时一帧一次。
                      const label = event.currentTarget.parentNode
                        && event.currentTarget.parentNode.querySelector('.uc-typer-value')
    
                      if (label) label.textContent = String(typer.speed)
    
                      saveTyperPrefs()
    
                      // typerUpdate 只是把新速度推给打字机模块，不碰 React。
                      typerUpdate()
    
                      // 停下来之后再同步 React 快照，让开关等其它依赖 typer 的地方对齐。
                      if (typerSettleTimer.current !== null) clearTimeout(typerSettleTimer.current)
    
                      typerSettleTimer.current = setTimeout(() => {
    
                        typerSettleTimer.current = null
    
                        setTyperSnapshot({ ...typer })
    
                      }, 320)
    
                    },
    
                  }),
    
                    h('span', { className: 'uc-typer-value' }, String(typerSnapshot.speed)),
    
                  ),
    
                ),
    
                h('p', { className: 'uc-perf-hint' }, t('typerHint')),
    
              ),
    
            )
  )
}


/* 外观面板 —— 整个 look 标签页的内容（516 行）。
 *
 * 从 UpdateCenter 里抽出来的最大一块：外观偏好、皮肤、品牌、调色板、
 * 字体、玻璃设置、壁纸、透明度、窗口。
 *
 * 18 个 props 都是从 UpdateCenter 里传进来的状态。
 * 模块级直接用：settingRow, switchControl, look, saveLookPrefs, applyLook,
 *   lookUpdate, applyGrain, scheduleLookSave, scheduleFullLookApply, brand,
 *   palette, PaletteCard, LOOK_FONT_STEPS, isGlassSkin, transparency,
 *   applyTransparencyOnly, squareWindow, applyWindowCorners, edgeGlass, wall,
 *   wallDynamic, applyWallpaper, WallpaperEnginePanel
 */
function LookPanel(props) {
  const { t, lookSnapshot, grainRef, colorRefs, transparencyRef, wallDraft, setWallDraft, applyWallDraft, weOpen, setWeOpen, weList, loadWe, weNotice, setWeNotice, weBusy, weDetect, wallFileRef, applyWe, fmtBytes } = props
  return (
              h(FeaturePage, { t, featureKey: 'look', key: 'look-page' }, h('section', { className: 'uc-card' },
    
                  h('div', { className: 'uc-card-head' },
    
                    h('div', { className: 'uc-card-title' }, t('lookTitle')),
    
                  ),
    
                  h('div', { className: 'uc-perf' },
    
                    // 这一行原来还有一个「外观」开关，和页面顶部那个总开关是同一件事的
    
                    // 两个入口，状态还会分叉。现在只留顶部那一个，见 syncLookEnabled()。
    
                    settingRow(t('lookPreference'), null,
    
                      h('select', {
    
                        className: 'uc-select',
    
                        value: lookSnapshot.preference,
    
                        disabled: !lookSnapshot.enabled,
    
                        onChange: (event) => {
    
                          look.preference = event.target.value
    
                          saveLookPrefs()
    
                          applyLook()
    
                          lookUpdate()
    
                        },
    
                      },
    
                        h('option', { value: 'system' }, t('lookPreferenceSystem')),
    
                        h('option', { value: 'light' }, t('lookPreferenceLight')),
    
                        h('option', { value: 'dark' }, t('lookPreferenceDark')),
    
                      )),
    
                    settingRow(t('lookSkin'), null,
    
                      h('select', {
    
                        className: 'uc-select',
    
                        value: lookSnapshot.skin,
    
                        disabled: !lookSnapshot.enabled,
    
                        onChange: (event) => {
    
                          look.skin = event.target.value
    
                          saveLookPrefs()
    
                          applyLook()
    
                          lookUpdate()
    
                        },
    
                      },
    
                        h('option', { value: 'glass' }, t('lookSkinGlass')),
    
                        h('option', { value: 'native' }, t('lookSkinNative')),
    
                      )),
    
                    lookSnapshot.skin === 'glass'
    
                      ? settingRow(t('lookGrain'), null,
    
                          h('div', { className: 'uc-typer' },
    
                            h('input', {
    
                              type: 'range',
    
                              min: 0,
    
                              max: 60,
    
                              step: 1,
    
                              // 不受控，理由同透明度那条：受控的 value 会把圆点按回旧位置，
                              // 而 key 绑快照值会在拖动中途重建节点、把拖动掐断。
                              defaultValue: Math.round((lookSnapshot.grain || 0) * 100),
    
                              ref: grainRef,
    
                              disabled: !lookSnapshot.enabled,
    
                              onChange: (event) => {
    
                                const value = Number(event.target.value)
    
                                if (!Number.isFinite(value)) return
    
                                applyGrain(Math.round(value) / 100)
    
                                // 数字直接写 DOM，理由同透明度那条：setLookSnapshot 会让
                                // UpdateCenter 那四千多行整体重算，一帧一次就是拖动卡顿。
                                const label = event.currentTarget.parentNode
                                  && event.currentTarget.parentNode.querySelector('.uc-typer-value')
    
                                if (label) label.textContent = `${Math.round(look.grain * 100)}%`
    
                                scheduleLookSave()
    
                                // 停下来之后补一次完整应用并同步 React。
                                scheduleFullLookApply()
    
                              },
    
                            }),
    
                            h('span', { className: 'uc-typer-value' }, `${Math.round((lookSnapshot.grain || 0) * 100)}%`),
    
                          ))
    
                      : null,
    
                    settingRow(t('lookBrand'), null,
    
                      h('select', {
    
                        className: 'uc-select',
    
                        value: lookSnapshot.brand,
    
                        disabled: !lookSnapshot.enabled,
    
                        onChange: (event) => {
    
                          look.brand = event.target.value
    
                          saveLookPrefs()
    
                          applyLook()
    
                          lookUpdate()
    
                        },
    
                      },
    
                        h('option', { value: 'default' }, t('lookBrandDefault')),
    
                        h('option', { value: 'indigo' }, t('lookBrandIndigo')),
    
                        h('option', { value: 'violet' }, t('lookBrandViolet')),
    
                        h('option', { value: 'green' }, t('lookBrandGreen')),
    
                        h('option', { value: 'amber' }, t('lookBrandAmber')),
    
                      )),
    
                    settingRow(t('lookPalette'), t('lookPaletteHint'),
    
                      h('select', {
    
                        className: 'uc-select',
    
                        value: lookSnapshot.palette,
    
                        disabled: !lookSnapshot.enabled,
    
                        onChange: (event) => {
    
                          look.palette = event.target.value
    
                          saveLookPrefs()
    
                          applyLook()
    
                          lookUpdate()
    
                        },
    
                      },
    
                        h('option', { value: 'default' }, t('lookPaletteDefault')),
    
                        h('option', { value: 'sunset' }, t('lookPaletteSunset')),
    
                        h('option', { value: 'custom' }, t('lookPaletteCustom')),
    
                      )),
    
                    h(PaletteCard, { t, look, lookSnapshot, colorRefs }),
    
                    settingRow(t('lookFont'), null,
    
                      h('select', {
    
                        className: 'uc-select',
    
                        value: String(lookSnapshot.fontStep),
    
                        disabled: !lookSnapshot.enabled,
    
                        onChange: (event) => {
    
                          const value = Number(event.target.value)
    
                          if (!LOOK_FONT_STEPS.includes(value)) return
    
                          look.fontStep = value
    
                          saveLookPrefs()
    
                          applyLook()
    
                          lookUpdate()
    
                        },
    
                      },
    
                        h('option', { value: '-1' }, t('lookFontSmall')),
    
                        h('option', { value: '0' }, t('lookFontStandard')),
    
                        h('option', { value: '1' }, t('lookFontLarge')),
    
                      )),
    
                    settingRow(t('lookCodeFont'), null,
    
                      h('select', {
    
                        className: 'uc-select',
    
                        value: lookSnapshot.codeFont,
    
                        disabled: !lookSnapshot.enabled,
    
                        onChange: (event) => {
    
                          look.codeFont = event.target.value
    
                          saveLookPrefs()
    
                          applyLook()
    
                          lookUpdate()
    
                        },
    
                      },
    
                        h('option', { value: 'default' }, t('lookCodeFontDefault')),
    
                        h('option', { value: 'consolas' }, 'Cascadia / Consolas'),
    
                        h('option', { value: 'jetbrains' }, 'JetBrains Mono'),
    
                        h('option', { value: 'fira' }, 'Fira Code'),
    
                      )),
    
                    isGlassSkin(lookSnapshot.skin)
    
                      ? settingRow(t('lookTransparency'), null,
    
                          h('div', { className: 'uc-typer' },
    
                            h('input', {
    
                              type: 'range',
    
                              min: 0,
    
                              max: 100,
    
                              step: 1,
    
                              // 不受控：defaultValue 只在挂载时读一次，之后由浏览器自己管。
                              //
                              // 受控的 value 每次渲染都会把圆点按回旧快照（拖动时我们不更新
                              // React 状态），所以必须是 defaultValue。
                              //
                              // 但**不能**再给 key 绑快照值：key 一变 React 就销毁重建这个
                              // input，拖动正进行到一半被掐断 —— 表现就是「只能往一侧拉」。
                              // 外部改动（载入存档、恢复默认）改由下面的 useEffect 用 ref
                              // 直接写 .value 同步，不重建节点。
                              defaultValue: lookSnapshot.transparency,
    
                              ref: transparencyRef,
    
                              disabled: !lookSnapshot.enabled,
    
                              onChange: (event) => {
    
                                const value = Number(event.target.value)
    
                                if (!Number.isFinite(value)) return
    
                                look.transparency = Math.max(0, Math.min(100, Math.round(value)))
    
                                // 拖动中只改「透明度」真正影响的那两个值，不跑 applyLook。
                                //
                                // applyLook 里有 overrideTokens、applyThemePreference、
                                // applyFontStep、applyCodeFont、重建壁纸层 —— 一帧跑一遍
                                // 就是拖动卡顿的来源。而透明度其实只影响：
                                //   ① --dsh-solid-alpha 这个 CSS 变量
                                //   ② glassTokens() 算出来的那组半透明 token
                                // 下面这个轻量函数只做这两件事。
                                applyTransparencyOnly()
    
                                // 数字直接写 DOM，不走 React。
                                //
                                // 这是拖动卡顿的真正原因：UpdateCenter 一个函数有四千多行，
                                // 五个页签的 JSX 全写在里面。任何一次 setLookSnapshot 都会
                                // 让整棵子树重算 —— 哪怕当前只显示外观页，插件页、提示词页、
                                // 性能页的节点也都在重新构建。一帧一次，拖一下就卡一下。
                                //
                                // 拖动期间只改这个 <span> 的文字，React 完全不介入；
                                // 停下来之后 scheduleFullLookApply 会跑一次完整应用，
                                // 那时 setLookSnapshot 才同步一次，React 和 DOM 重新对齐。
                                const label = event.currentTarget.parentNode
                                  && event.currentTarget.parentNode.querySelector('.uc-typer-value')
    
                                if (label) label.textContent = `${look.transparency}%`
    
                                scheduleLookSave()
    
                                // 兜底收尾：拖动停下来 320ms 后跑一次完整 applyLook。
                                //
                                // 不能只靠 onPointerUp —— 鼠标拖出滑块范围再松手时那个事件
                                // 不一定会到，漏掉就一直是「轻量版」的状态：token 对了，
                                // 但壁纸、字号、边角玻璃没跟上。
                                scheduleFullLookApply()
    
                              },
    
                            }),
    
                            h('span', { className: 'uc-typer-value' }, `${lookSnapshot.transparency}%`),
    
                          ))
    
                      : null,
    
                    isGlassSkin(lookSnapshot.skin)
    
                      ? settingRow(t('lookSquareWindow'), t('lookSquareWindowHint'), switchControl(lookSnapshot.squareWindow, () => {
    
                          // 总开关关着时这一行是灰的，但点下去仍然会走到这里 —— 直接不动。
    
                          if (!look.enabled) return
    
                          look.squareWindow = !look.squareWindow
    
                          saveLookPrefs()
    
                          applyWindowCorners(true)
    
                          lookUpdate()
    
                        }, !lookSnapshot.enabled))
    
                      : null,
    
                    lookSnapshot.skin === 'glass'
    
                      ? settingRow(t('lookEdgeGlass'), t('lookEdgeGlassHint'), switchControl(lookSnapshot.edgeGlass, () => {
    
                          if (!look.enabled) return
    
                          look.edgeGlass = !look.edgeGlass
    
                          saveLookPrefs()
    
                          applyLook()
    
                          lookUpdate()
    
                        }, !lookSnapshot.enabled))
    
                      : null,
    
                    lookSnapshot.skin === 'glass'
    
                      ? settingRow(t('lookWall'), lookSnapshot.wall.mode === 'video' ? t('lookWallVideoHint') : lookSnapshot.wall.mode === 'scene' ? t('lookWallSceneHint') : null,
    
                          h('select', {
    
                            className: 'uc-select',
    
                            value: lookSnapshot.wall.mode,
    
                            disabled: !lookSnapshot.enabled,
    
                            onChange: (event) => {
    
                              look.wall = { ...look.wall, mode: event.target.value }
    
                              saveLookPrefs()
    
                              applyLook()
    
                              lookUpdate()
    
                            },
    
                          },
    
                            h('option', { value: 'preset' }, t('lookWallPreset')),
    
                            h('option', { value: 'image' }, t('lookWallImage')),
    
                            h('option', { value: 'video' }, t('lookWallVideo')),
    
                            lookSnapshot.wall.mode === 'scene' ? h('option', { value: 'scene' }, t('lookWallScene')) : null,
    
                          ))
    
                      : null,
    
                    lookSnapshot.skin === 'glass'
    
                      ? settingRow(t('lookWallDynamic'), t('lookWallDynamicHint'),
    
                          h('select', {
    
                            className: 'uc-select',
    
                            value: lookSnapshot.wallDynamic || 'auto',
    
                            disabled: !lookSnapshot.enabled,
    
                            onChange: (event) => {
    
                              look.wallDynamic = event.target.value
    
                              saveLookPrefs()
    
                              applyLook()
    
                              applyWallpaper()
    
                              lookUpdate()
    
                            },
    
                          },
    
                            h('option', { value: 'auto' }, t('lookWallDynamicAuto')),
    
                            h('option', { value: 'on' }, t('lookWallDynamicOn')),
    
                            h('option', { value: 'off' }, t('lookWallDynamicOff')),
    
                          ))
    
                      : null,
    
                    lookSnapshot.skin === 'glass' && lookSnapshot.wall.mode !== 'preset'
    
                      ? h('div', { className: 'uc-install' },
    
                          h('input', {
    
                            type: 'text',
    
                            value: wallDraft,
    
                            placeholder: t('lookWallPlaceholder'),
    
                            onChange: (event) => setWallDraft(event.target.value),
    
                            // 失去焦点就生效，不用再点按钮。
                            // 「应用背景」那颗按钮是多余的：输入框回车、或者选完文件，
                            // 路径本来就已经确定，再让人点一次只是多一步。
                            onBlur: () => {
                              if (wallDraft.trim() && wallDraft.trim() !== String((look.wall && look.wall.src) || '')) applyWallDraft()
                            },
    
                            onKeyDown: (event) => {
    
                              if (event.key === 'Enter') {
                                event.preventDefault()
                                applyWallDraft()
                                event.currentTarget.blur()
                              }
    
                            },
    
                          }),
    
                        )
    
                      : null,
    
                    // Wallpaper Engine：只在玻璃皮肤下有意义，和上面同一条条件
    
                    lookSnapshot.skin === 'glass' ? h(WallpaperEnginePanel, { t, look, lookSnapshot, weOpen, setWeOpen, weList, loadWe, weNotice, setWeNotice, weBusy, weDetect, wallFileRef, wallDraft, setWallDraft, applyWallDraft, applyWe, fmtBytes }) : null,
    
                    h('p', { className: 'uc-perf-hint' }, t('lookHint')),
    
                  ),
    
                ))
  )
}


/* 更新页顶部 hero —— 版本号、更新状态、下载进度、操作按钮。
 *
 * 从 UpdateCenter 里抽出来的独立组件（143 行）。
 * 模块级直接用：DESKTOP_UPDATES, phaseLabel
 */
function UpdateHero(props) {
  const { t, app, appNew, appNext, desktopPhase, appDismissed, setAppDismissed } = props
  return (
              h('section', { className: 'uc-hero' },
    
                  h('div', { className: 'uc-glow' }),
    
                  h('div', { className: 'uc-hero-body' },
    
                    h('div', { className: 'uc-hero-kicker' }, `${app.packageName || 'DeepSeek Harness'} · ${app.mode === 'desktop' ? t('kicker') : 'Web'}`),
    
                    h('div', { className: 'uc-hero-line' },
    
                      h('span', { className: 'uc-hero-version' }, app.current || '—'),
    
                      appNew && appNext
    
                        ? h('span', { className: 'uc-hero-arrow' }, '→')
    
                        : null,
    
                      appNew && appNext
    
                        ? h('span', { className: 'uc-hero-next' }, appNext)
    
                        : null,
    
                    ),
    
                    h('div', { className: 'uc-hero-meta' },
    
                      app.channel ? h('span', { className: 'uc-chip' }, app.channel) : null,
    
                      appNew
    
                        ? h('span', { className: 'uc-chip uc-chip-warn' }, t('phase_available'))
    
                        : h('span', { className: 'uc-chip uc-chip-ok' }, t('upToDate')),
    
                      desktopPhase
    
                        ? h('span', { className: 'uc-chip' }, t('desktopPhase', {
    
                            phase: phaseLabel(desktopPhase.phase, t),
    
                            percent: typeof desktopPhase.percent === 'number' ? ` ${desktopPhase.percent}%` : '',
    
                          }))
    
                        : null,
    
                    ),
    
                    app.error ? h('div', { className: 'uc-row-err' }, app.error) : null,
    
                  ),
    
                  h('div', { className: 'uc-hero-actions' },
    
                    // 官方更新入口只在「没选非默认通道」时才出：选了内部测试版，它装不了
              // 那个包，下面另给一个「去下载」，两个都摆出来会让人不知道点哪个。
              appNew && !appDismissed && DESKTOP_UPDATES && !app.channelOverride
    
                      ? [
    
                          h('button', {
    
                            key: 'update',
    
                            type: 'button',
    
                            className: 'uc-btn uc-btn-accent',
    
                            onClick: () => {
    
                              try {
    
                                DESKTOP_UPDATES.open()
    
                              } catch {
    
                                /* bridge unavailable */
    
                              }
    
                            },
    
                          }, t('desktopUpdate')),
    
                          h('button', {
    
                            key: 'cancel',
    
                            type: 'button',
    
                            className: 'uc-btn',
    
                            onClick: () => setAppDismissed(true),
    
                          }, t('cancel')),
    
                        ]
    
                      : null,
    
                    appNew && !appDismissed && (!DESKTOP_UPDATES || (app.channelOverride && (app.packageUrl || app.downloadUrl))) && (app.packageUrl || app.downloadUrl)
    
                      ? h('a', {
    
                          key: 'download',
    
                          className: 'uc-btn uc-btn-accent',
    
                          href: app.packageUrl || app.downloadUrl,
    
                          target: '_blank',
    
                          rel: 'noreferrer',
    
                        }, t('desktopDownload'))
    
                      : null,
    
                    app.githubUrl
    
                      ? h('a', {
    
                          key: 'github',
    
                          className: 'uc-btn',
    
                          href: app.githubUrl,
    
                          target: '_blank',
    
                          rel: 'noreferrer',
    
                        }, t('githubReleases'))
    
                      : null,
    
                  ),
    
                )
  )
}


/* 卸载确认弹窗 —— 不可逆操作，说清会丢什么，默认焦点在「取消」。
 *
 * 从 UpdateCenter 里抽出来的独立组件（71 行）。
 */
function UninstallDialog(props) {
  const { t, uninstallTarget, setUninstallTarget, cancelRef, busy, uninstallRow } = props
  return (
              h('div', {
    
                  className: 'uc-modal-mask',
    
                  onClick: (event) => {
    
                    if (event.target === event.currentTarget) setUninstallTarget(null)
    
                  },
    
                },
    
                  h('div', {
    
                    className: 'uc-modal',
    
                    role: 'alertdialog',
    
                    'aria-modal': 'true',
    
                    'aria-labelledby': 'uc-uninstall-title',
    
                    'aria-describedby': 'uc-uninstall-body',
    
                    onKeyDown: (event) => {
    
                      if (event.key === 'Escape') setUninstallTarget(null)
    
                    },
    
                  },
    
                    h('div', { className: 'uc-modal-title', id: 'uc-uninstall-title' },
    
                      t('uninstallTitle', { name: uninstallTarget.name })),
    
                    h('div', { className: 'uc-modal-body', id: 'uc-uninstall-body' }, t('uninstallBody')),
    
                    h('div', { className: 'uc-modal-actions' },
    
                      h('button', {
    
                        type: 'button',
    
                        className: 'uc-btn',
    
                        ref: cancelRef,
    
                        onClick: () => setUninstallTarget(null),
    
                      }, t('cancel')),
    
                      h('button', {
    
                        type: 'button',
    
                        className: 'uc-btn uc-btn-danger-solid',
    
                        disabled: busy !== null,
    
                        onClick: () => uninstallRow(uninstallTarget),
    
                      }, t('uninstallConfirm')),
    
                    ),
    
                  ),
    
                )
  )
}


function TabPane(props) {
  const cached = React.useRef(null)
  // 隐藏时复用上次渲染的同一组元素引用，React 会跳过整棵子树的重渲染；
  // 切回来时才用新的 props.children，让数据/状态正常更新。
  if (props.active) cached.current = props.children
  return h('div', { className: 'uc-tabpane', hidden: !props.active }, props.active ? props.children : (cached.current || props.children))
}

    function UpdateCenter(props) {

      const t = typeof props.t === 'function' ? props.t : (key) => key

      const loc = props.locale

      useLocaleRevision(loc)

      const active = activeLocale(loc)

      const [data, setData] = React.useState(null)

      const [loading, setLoading] = React.useState(true)

      const [loadError, setLoadError] = React.useState(null)

      const [busy, setBusy] = React.useState(null)

      const [notice, setNotice] = React.useState(null)

      const [filter, setFilter] = React.useState('all')

      const [tab, setTab] = React.useState('update')

      // 已经打开过的标签页保持挂载，切回来不再重建整页、重新拉一遍数据。
      const visitedTabs = React.useRef(new Set(['update']))
      visitedTabs.current.add(tab)

      // 外部插件注册/撤销标签时重渲染。注册表是模块级的，React 看不到它变了。
      const [, bumpExtTabs] = React.useReducer((n) => n + 1, 0)

      React.useEffect(() => {
        extTabListeners.add(bumpExtTabs)
        return () => {
          extTabListeners.delete(bumpExtTabs)
        }
      }, [])

      const [query, setQuery] = React.useState('')

      const [gitUrl, setGitUrl] = React.useState('')

      const [addingSource, setAddingSource] = React.useState(false)

      const [sourceBusy, setSourceBusy] = React.useState(null)

      const [guideRepo, setGuideRepo] = React.useState(null)

      const [guideData, setGuideData] = React.useState(null)

      const [guideLoading, setGuideLoading] = React.useState(false)

      const [tokenInput, setTokenInput] = React.useState('')

      const [tokenState, setTokenState] = React.useState(null)
      const [accessState, setAccessState] = React.useState(null)
      const [accessBusy, setAccessBusy] = React.useState(false)
      const [accessError, setAccessError] = React.useState('')

      const [npmSpec, setNpmSpec] = React.useState('')

      const [installingNpm, setInstallingNpm] = React.useState(false)
  // npm 安装专用提示。跟页面共用的 notice 分开，否则 GitHub 的错误会串到这张卡片下面。
  const [npmNotice, setNpmNotice] = React.useState(null)

      // 卸载走确认弹窗：原地两步既没说清会丢什么，也没有取消路径

      const [uninstallTarget, setUninstallTarget] = React.useState(null)

      // 行内「更多操作」展开的是哪一行（一次只开一行）

      const [extraOpen, setExtraOpen] = React.useState(null)

      // 确认弹窗打开时把焦点放到「取消」上：破坏性按钮不该是默认焦点

      const cancelRef = React.useRef(null)

      React.useEffect(() => {

        if (uninstallTarget && cancelRef.current) cancelRef.current.focus()

      }, [uninstallTarget])

      const [openLog, setOpenLog] = React.useState(null)

      const [ignoreTick, setIgnoreTick] = React.useState(0)

      React.useEffect(() => {

        const listener = () => setIgnoreTick((value) => value + 1)

        ignoreListeners.add(listener)

        return () => ignoreListeners.delete(listener)

      }, [])

      // 宿主保存的开关是唯一真相源；先读出来，再允许用户切换。
      const [autoUpdate, setAutoUpdate] = React.useState(null)

      const [autoInfo, setAutoInfo] = React.useState(null)

      const refreshAutoInfo = React.useCallback(() => {
        fetch(`${API}/auto`, { cache: 'no-store' })
          .then((response) => response.json())
          .then((body) => {
            if (!body || body.ok === false) return
            setAutoUpdate(body.enabled === true)
            setAutoInfo({
              lastAuto: body.lastAuto || null,
              autoFailures: Array.isArray(body.autoFailures) ? body.autoFailures : [],
            })
          })
          .catch(() => {})
      }, [])

      React.useEffect(() => {
        let cancelled = false
        fetch(`${API}/auto`, { cache: 'no-store' })
          .then((response) => response.json())
          .then((body) => {
            if (cancelled) return
            if (body && body.ok !== false) {
              setAutoUpdate(body.enabled === true)
              setAutoInfo({
                lastAuto: body.lastAuto || null,
                autoFailures: Array.isArray(body.autoFailures) ? body.autoFailures : [],
              })
            } else {
              setAutoUpdate(false)
            }
          })
          .catch(() => { if (!cancelled) setAutoUpdate(false) })
        return () => { cancelled = true }
      }, [])

      const announceRef = React.useRef((() => {

        try {

          return localStorage.getItem('dsh-concierge:announced') || ''

        } catch {

          return ''

        }

      })())

      const lockRef = React.useRef(false)

      const rootRef = React.useRef(null)

      // 入场只播一次：常驻 data-enter 会让每次轮询刷新数据时重新播一遍，很吵

      const [entering, setEntering] = React.useState(true)

      React.useEffect(() => {

        const id = setTimeout(() => setEntering(false), 700)

        return () => clearTimeout(id)

      }, [])

      // 卡片跟随光标的柔光。

      // 事件委托在根节点上，一帧最多写一次变量；getBoundingClientRect 只在进入新卡片时读一次

      // （每帧现读会强制同步布局，实测代价高 13 倍）。

      React.useEffect(() => {

        const root = rootRef.current

        if (!root) return undefined

        const fine = window.matchMedia('(hover: hover) and (pointer: fine)')

        const still = window.matchMedia('(prefers-reduced-motion: reduce)')

        if (!fine.matches || still.matches) return undefined

        let card = null

        let rect = null

        let raf = 0

        let px = 0

        let py = 0

        const clear = (target) => {

          if (!target) return

          target.style.removeProperty('--uc-mx')

          target.style.removeProperty('--uc-my')

        }

        const flush = () => {

          raf = 0

          if (!card) return

          card.style.setProperty('--uc-mx', px + 'px')

          card.style.setProperty('--uc-my', py + 'px')

        }

        const onOver = (event) => {

          const next = event.target && event.target.closest ? event.target.closest('.uc-card') : null

          if (next === card) return

          clear(card)

          card = next

          rect = card ? card.getBoundingClientRect() : null

        }

        const onMove = (event) => {

          if (!card || !rect) return

          px = event.clientX - rect.left

          py = event.clientY - rect.top

          if (!raf) raf = requestAnimationFrame(flush)

        }

        const onOut = (event) => {

          if (event.relatedTarget && root.contains(event.relatedTarget)) return

          clear(card)

          card = null

          rect = null

        }

        // 面板在 shell 里滚动，滚过之后缓存的矩形就失效了

        const onScroll = () => {

          rect = card ? card.getBoundingClientRect() : null

        }

        root.addEventListener('pointerover', onOver, { passive: true })

        root.addEventListener('pointermove', onMove, { passive: true })

        root.addEventListener('pointerout', onOut, { passive: true })

        window.addEventListener('scroll', onScroll, { passive: true, capture: true })

        return () => {

          root.removeEventListener('pointerover', onOver)

          root.removeEventListener('pointermove', onMove)

          root.removeEventListener('pointerout', onOut)

          window.removeEventListener('scroll', onScroll, true)

          if (raf) cancelAnimationFrame(raf)

        }

      }, [])

      const [desktopState, setDesktopState] = React.useState(null)

      const [appDismissed, setAppDismissed] = React.useState(false)

      const [restarting, setRestarting] = React.useState(false)

      // 「一键启用」正在跑的时候禁用按钮：连点会重复发 toggle 请求。
      const [enableBusy, setEnableBusy] = React.useState(false)

      // 清 Token、删来源也各一个：这两个都会发请求，连点会重复执行。
      const [clearingToken, setClearingToken] = React.useState(false)

      const [removingSource, setRemovingSource] = React.useState('')

      const [restartReady, setRestartReady] = React.useState(false)

      const [perfSnapshot, setPerfSnapshot] = React.useState({ ...perf })

      const [typerSnapshot, setTyperSnapshot] = React.useState({ ...typer })

      // 打字机速度滑块停下来之后同步 React 快照用的计时器。
      // 拖动期间数字是直接写 DOM 的（见 onChange），这里负责收尾。
      // 必须用 ref：普通 let 每次重渲染都会被重置，计时器就丢了。
      const typerSettleTimer = React.useRef(null)

      const [lookSnapshot, setLookSnapshot] = React.useState({ ...look })

      // 三个滑块的节点引用。
      //
      // 滑块是不受控的（拖动时不更新 React 状态，否则每帧重渲染整个面板）。
      // 代价是外部改动（载入存档、恢复默认、切皮肤）不会自动反映到圆点上，
      // 所以用一个 effect 在快照变化时手动写 .value。
      //
      // 不能改成给 input 加 key 绑快照值 —— 那样 React 会在每次值变化时
      // 销毁重建节点，拖动到一半被掐断，表现是「只能往一侧拉」。
      const transparencyRef = React.useRef(null)

      const grainRef = React.useRef(null)

      const typerSpeedRef = React.useRef(null)

      // 调色盘三个取色器。同样是不受控的，外部改动靠下面的 effect 写回。
      const colorRefs = React.useRef([null, null, null])

      const [wallDraft, setWallDraft] = React.useState(() => (look.wall && look.wall.src) || '')

      // Wallpaper Engine 库：点开时才扫，扫库要读十几个 project.json，不该每次渲染都跑

      const [weOpen, setWeOpen] = React.useState(false)

      // 选本地壁纸用：隐藏的 <input type="file"> 的引用，和一个独立的小提示位。
      // 提示不跟 Wallpaper Engine 那块共用，否则选完文件要先展开 WE 面板才看得到。
      const wallFileRef = React.useRef(null)

      const [weNotice, setWeNotice] = React.useState(null)

      const [weList, setWeList] = React.useState(null)
      // 自动识别：开着就隐藏播不了的动态壁纸，关着就全部显示。默认关 ——
      // 判定靠的是「预览图有没有多帧」这个间接信号，不该替用户擅自隐藏东西。
      const [weDetect, setWeDetect] = React.useState(false)

      const [weBusy, setWeBusy] = React.useState(false)

      const weReqRef = React.useRef(0)

      const weRefreshTimer = React.useRef(0)

      const loadWe = async () => {

        const seq = ++weReqRef.current

        setWeBusy(true)

        try {

          const response = await fetch(`${API}/wallpaper-engine/list`, { cache: 'no-store' })

          const payload = await response.json()

          if (seq !== weReqRef.current) return

          setWeList(payload && payload.ok ? payload : { ok: false, items: [] })

          // 后台解主图要几秒：列表里标了 stillPending 就过一会儿再拉一次，拿到最新缩略图。

          if (weRefreshTimer.current) clearTimeout(weRefreshTimer.current)

          weRefreshTimer.current = 0

          if (payload && payload.ok && Array.isArray(payload.items) && payload.items.some((item) => item.stillPending)) {

            weRefreshTimer.current = setTimeout(() => {

              weRefreshTimer.current = 0

              void loadWe()

            }, 4000)

          }

        } catch (error) {

          if (seq !== weReqRef.current) return

          setWeList({ ok: false, items: [], error: error && error.message ? error.message : String(error) })

        } finally {

          if (seq === weReqRef.current) setWeBusy(false)

        }

      }

      React.useEffect(() => () => {

        weReqRef.current += 1

        if (weRefreshTimer.current) clearTimeout(weRefreshTimer.current)

      }, [])

      // 标签页保持挂载后 weOpen 不会重置：每次回到「外观」或重新展开面板都重新扫一次，
      // 这样新加的本地壁纸和刚解出来的主图才会出现在列表里。
      React.useEffect(() => {
        if (tab === 'look' && weOpen) void loadWe()
      }, [tab, weOpen])

      // 选一张 WE 壁纸：video 型直接播那个 mp4，其余把预览图当静态背景

      const applyWe = (item) => {

        // 场景壁纸：能实时渲染就交给 WebWallGL（预览图留作静态兜底）；
        // 盘上没有 scene.pkg 的，还是老行为 —— 只当静态图用。
        if (item && item.scene) {
          look.wall = { mode: 'scene', src: item.preview || '', sceneId: item.id }
          setWallDraft(item.preview || '')
          saveLookPrefs()
          applyLook()
          applyWallpaper()
          lookUpdate()
          return
        }

        const target = item.playable ? item.media : item.preview

        if (!target) return

        // poster = 这张壁纸自己的预览图。视频型要加载几十上百 MB，

        // 加载期间就显示它自己的预览图 —— 用户选的是哪张，就先看到哪张。

        look.wall = { mode: item.playable ? 'video' : 'image', src: target, poster: item.playable ? item.preview : '' }

        setWallDraft(target)

        saveLookPrefs()

        applyLook()

        applyWallpaper()

        lookUpdate()

      }

      // next 可选：选本地文件时要显式指定 mode（视频 / 图片），
      // 不能只按旧 mode 猜 —— 原来预设是 image，选个 mp4 会变成「用视频路径当图片」。
      const applyWallDraft = (next) => {

        const src = next && typeof next.src === 'string' ? next.src.trim() : wallDraft.trim()

        let mode = next && typeof next.mode === 'string'
          ? next.mode
          : (look.wall.mode === 'preset' ? 'image' : look.wall.mode)

        // 手输路径只有 src，没有 sceneId；保留 scene 模式会让当次会话变成空白。
        if (mode === 'scene' && !(next && next.sceneId)) mode = 'image'

        look.wall = next && next.sceneId ? { mode, src, sceneId: next.sceneId } : { mode, src }

        // 不再在这里偷偷把 look.enabled 打开：外观开不开只由总开关决定。
        // 总开关关着时换背景，设置照样存下来，等打开总开关再生效。
        saveLookPrefs()

        applyLook()

        lookUpdate()

      }

      React.useEffect(() => {

        const listener = () => setLookSnapshot({ ...look })

        lookListeners.add(listener)

        return () => lookListeners.delete(listener)

      }, [])

      // 滑块是不受控的，外部改动要靠这里写回圆点位置。
      //
      // 只在「当前值和 DOM 里的值真的不一样」时才写，避免拖动刚结束、
      // 快照追上来的那一刻把圆点抖动一下。
      React.useEffect(() => {

        const sync = (ref, value) => {

          const node = ref.current

          if (!node) return

          const next = String(value)

          if (node.value !== next) node.value = next

        }

        sync(transparencyRef, lookSnapshot.transparency)

        sync(grainRef, Math.round((lookSnapshot.grain || 0) * 100))

        sync(typerSpeedRef, typerSnapshot.speed)

        // 调色盘三个取色器
        const colors = lookSnapshot.wallColors || []

        colorRefs.current.forEach((node, idx) => {

          if (!node) return

          const next = String(colors[idx] || '#ffffff')

          if (node.value !== next) node.value = next

        })

        // 依赖用拼接后的字符串而不是数组本身：setLookSnapshot 每次都浅拷贝，
        // 数组引用永远不同，直接依赖它这个 effect 会每帧跑一遍。
      }, [
        lookSnapshot.transparency,
        lookSnapshot.grain,
        typerSnapshot.speed,
        (lookSnapshot.wallColors || []).join(','),
      ])

      React.useEffect(() => {

        // 只拉一次会让版本号停在面板第一次挂载的那一刻（设置页常驻不卸载，

        // 于是永远显示旧版本）。改成每次切到「关于」都重新拉一遍。

        if (tab !== 'about') return undefined

        let alive = true

        fetch(`${API}/about`, { cache: 'no-store' })

          .then((response) => response.json())

          .then((body) => {

            if (alive && body && body.ok) setAboutData(body)

          })

          .catch(() => {})

        return () => {

          alive = false

        }

      }, [tab])

      const [boostState, setBoostState] = React.useState(null)

      const [boostLoaded, setBoostLoaded] = React.useState(false)

      const [boostBusy, setBoostBusy] = React.useState(false)

      // Batch updates set busy to each row name in turn, so the batch button

      // needs its own flag to show that the whole run is in progress.

      const [bulkBusy, setBulkBusy] = React.useState(false)

      const loadBoost = React.useCallback(async () => {

        try {

          const response = await fetch(`${API}/startup-boost`, { cache: 'no-store' })

          const body = await response.json().catch(() => null)

          if (body && body.ok) setBoostState(body.state || null)

        } catch {

          /* ignore */

        } finally {
          setBoostLoaded(true)
        }

      }, [])

      React.useEffect(() => {

        void loadBoost()

      }, [loadBoost])

      const [boostTimeout, setBoostTimeout] = React.useState(false)

      const toggleBoost = React.useCallback(async () => {

        if (boostBusy) return

        // A stale record (paths moved) means the exclusions were never applied to
        // the current install, so the first click re-applies instead of turning off.
        const next = !(boostState && boostState.enabled && !boostState.stale)

        setBoostBusy(true)

        setBoostTimeout(false)

        let done = false

        try {

          await fetch(`${API}/startup-boost`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ enabled: next }),

          })

          // The elevated script needs a UAC click; poll for its result.

          for (let round = 0; round < 20; round += 1) {

            await new Promise((resolve) => setTimeout(resolve, 1000))

            const response = await fetch(`${API}/startup-boost`, { cache: 'no-store' })

            const body = await response.json().catch(() => null)

            if (body && body.ok && body.state && body.state.enabled === next) {

              setBoostState(body.state)

              done = true

              break

            }

          }

        } catch {

          /* ignore */

        } finally {

          setBoostBusy(false)

          if (!done) setBoostTimeout(true)

        }

      }, [boostState, boostBusy])

      React.useEffect(() => {

        // 只有性能页真正打开时才需要帧率快照。以前这里无条件订阅：
        // 设置面板一挂载 perfListeners 就非空，wantSampling() 永远为真，
        // 120Hz 的 rAF 采样在别的标签页也照跑，还每秒触发整块面板重渲染。
        if (tab !== 'perf') return undefined

        const listener = () => setPerfSnapshot({ ...perf })

        perfListeners.add(listener)

        return () => {

          perfListeners.delete(listener)

        }

      }, [tab])

      // 浮层诊断只在「性能」标签页打开且性能总开关开着时跑，切走立刻断开；不跟着设置页一直监听整页 DOM。
      React.useEffect(() => {
        const sync = () => {
          if (tab === 'perf' && featureOn('perf')) startFloatingWatch()
          else stopFloatingWatch()
        }
        featureListeners.add(sync)
        sync()
        return () => { featureListeners.delete(sync); stopFloatingWatch() }
      }, [tab])

      React.useEffect(() => {

        const listener = () => setTyperSnapshot({ ...typer })

        typerListeners.add(listener)

        return () => typerListeners.delete(listener)

      }, [])

      const [aboutData, setAboutData] = React.useState(null)

      const [openVersions, setOpenVersions] = React.useState({})

      const [openGuide, setOpenGuide] = React.useState(false)

      const [openLogAll, setOpenLogAll] = React.useState(false)

      const [openAbout, setOpenAbout] = React.useState(false)

      const [rollbackName, setRollbackName] = React.useState(null)

      const [rollbackData, setRollbackData] = React.useState(null)

      const [rollbackLoading, setRollbackLoading] = React.useState(false)

      const [rollbackError, setRollbackError] = React.useState(null)

      const load = React.useCallback(async (refresh) => {

        setLoading(true)

        setLoadError(null)

        try {

          const response = await fetch(`${API}/status${refresh ? '?refresh=1' : ''}`, { cache: 'no-store' })

          if (!response.ok) throw new Error(`HTTP ${response.status}`)

          const body = await response.json()

          if (body && body.ok === false && body.error) throw new Error(body.error)

          setData(body)

        } catch (error) {

          setLoadError(error && error.message ? error.message : String(error))

        } finally {

          setLoading(false)

        }

      }, [])

      React.useEffect(() => {

        load(false)

      }, [load])

      // Restart only exists inside the desktop shell.

      React.useEffect(() => {

        setRestartReady(Boolean(DESKTOP_UPDATES))

      }, [])

      React.useEffect(() => {

        if (!DESKTOP_UPDATES) return undefined

        let alive = true

        const apply = (state) => {

          if (alive) setDesktopState(state || null)

        }

        Promise.resolve()

          .then(() => DESKTOP_UPDATES.status())

          .then(apply)

          .catch(() => {})

        const unsubscribe = typeof DESKTOP_UPDATES.subscribe === 'function'

          ? DESKTOP_UPDATES.subscribe(apply)

          : undefined

        return () => {

          alive = false

          if (typeof unsubscribe === 'function') unsubscribe()

        }

      }, [])

      // One update runs at a time: the lock rejects a second click while a batch or a

      // single update is still in flight, including the tail end before the reload.

      const applyUpdate = React.useCallback(async (row) => {

        try {

          const response = await fetch(`${API}/update`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ name: row.name }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            return { ok: false, error: body && body.error ? body.error : `HTTP ${response.status}` }

          }

          const application = body.result && body.result.result ? body.result.result.application : null

          if (application === 'failed' || application === 'cancelled') {

            const reason = body.result.result.error && body.result.result.error.code

              ? body.result.result.error.code

              : application

            return { ok: false, error: reason }

          }

          return {

            ok: true,

            application,

            to: body.result && body.result.to ? body.result.to : (row.latest || ''),

          }

        } catch (error) {

          return { ok: false, error: error && error.message ? error.message : String(error) }

        }

      }, [])

      const updateOne = React.useCallback(async (row) => {

        if (lockRef.current || busy !== null) return

        lockRef.current = true

        setBusy(row.name)

        setNotice(null)

        try {

          const result = await applyUpdate(row)

          if (result.ok) {

            if (result.application === 'restart-required') {

              // Restart prompts live in the top popup, like the app updater's own.

              bannerStore.set({

                kind: 'restart',

                needsRestart: true,

                title: t('restartBannerTitle'),

                detail: t('restartBannerDetail', { name: row.name, version: result.to }),

                // The host can always restart the app, so the button is always

                // there; a failure is reported back in the banner.

                action: { label: t('restartApp'), run: () => requestRestart() },

              })

            } else {

              bannerStore.set({

                kind: 'refresh',

                title: t('refreshBannerTitle'),

                detail: t('refreshBannerDetail', { name: row.name, version: result.to }),

                action: { label: t('reloadUi'), run: () => { try { window.location.reload() } catch { /* ignore */ } } },

              })

            }

          } else {

            setNotice({ kind: 'err', text: t('failed', { error: result.error }) })

          }

          await load(true)

        } finally {

          lockRef.current = false

          setBusy(null)

        }

      }, [applyUpdate, load, t, busy])

      const updateAll = React.useCallback(async () => {

        if (!data || lockRef.current || busy !== null) return

        const pending = data.plugins.filter((row) => row.updateAvailable && !isIgnoredRow(row))

        if (pending.length === 0) return

        lockRef.current = true

        setNotice(null)

        setBulkBusy(true)

        const results = []

        let failed = 0

        try {

          for (const row of pending) {

            setBusy(row.name)

            const result = await applyUpdate(row)

            results.push({

              name: row.name,

              from: row.version,

              to: row.latest,

              ok: result.ok,

              restart: result.application === 'restart-required',

              error: result.ok ? undefined : result.error,

            })

            if (!result.ok) failed += 1

          }

          const needsRestart = results.some((item) => item.ok && item.restart)

          bannerStore.set({

            kind: failed === 0 ? 'ok' : 'error',

            items: results,

            needsRestart,

            action: needsRestart

              ? { label: t('restartApp'), run: () => requestRestart() }

              : (failed === 0 ? { label: t('reloadUi'), run: () => { try { window.location.reload() } catch { /* ignore */ } } } : null),

          })

          await load(true)

        } finally {

          lockRef.current = false

          setBusy(null)

          setBulkBusy(false)

        }

      }, [data, applyUpdate, load])

      // Rollback only for npm-installed plugins, and only one update flow at a time.

      const rollbackReqRef = React.useRef(0)

      const openRollback = React.useCallback(async (row) => {

        if (rollbackName === row.name) {

          rollbackReqRef.current += 1

          setRollbackName(null)

          return

        }

        const seq = ++rollbackReqRef.current

        setRollbackName(row.name)

        setRollbackData(null)

        setRollbackError(null)

        setRollbackLoading(true)

        try {

          const response = await fetch(`${API}/versions?name=${encodeURIComponent(row.name)}`)

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            throw new Error(body && body.error ? body.error : `HTTP ${response.status}`)

          }

          if (seq === rollbackReqRef.current) setRollbackData(body)

        } catch (error) {

          if (seq === rollbackReqRef.current) setRollbackError(error && error.message ? error.message : String(error))

        } finally {

          if (seq === rollbackReqRef.current) setRollbackLoading(false)

        }

      }, [rollbackName])

      const installVersion = React.useCallback(async (row, version, ref) => {

        if (lockRef.current || busy !== null) return

        lockRef.current = true

        setBusy(row.name)

        setNotice(null)

        try {

          const response = await fetch(`${API}/install`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ name: row.name, version, spec: ref || null }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            setNotice({ kind: 'err', text: t('failed', { error: body && body.error ? body.error : `HTTP ${response.status}` }) })

          } else {

            setNotice({ kind: 'ok', text: t('rolledBack', { name: row.name, version }) })

            setRollbackName(null)

          }

          await load(true)

        } finally {

          lockRef.current = false

          setBusy(null)

        }

      }, [busy, load, t])

      const toggleRow = React.useCallback(async (row) => {

        if (busy !== null) return

        setBusy(row.name)

        setNotice(null)

        const nextEnabled = row.enabled === false

        try {

          const response = await fetch(`${API}/toggle`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ name: row.name, enabled: nextEnabled }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            setNotice({ kind: 'err', text: body && body.error ? body.error : `HTTP ${response.status}` })

          } else {

            // 先把这一行改掉：宿主要重新读一遍 profile 才能确认，而那个扫描

            // 有缓存、也可能要重启才反映出来。开关停在原处会让人以为没点中。

            setData((prev) => (prev && Array.isArray(prev.plugins)

              ? {

                  ...prev,

                  plugins: prev.plugins.map((item) => (item.name === row.name ? { ...item, enabled: nextEnabled } : item)),

                }

              : prev))

            setNotice({

              kind: 'ok',

              restart: body.application === 'restart-required',

              text: nextEnabled ? t('enabledNotice', { name: row.name }) : t('disabledNotice', { name: row.name }),

            })

          }

          await load(true)

        } catch (error) {

          setNotice({ kind: 'err', text: error && error.message ? error.message : String(error) })

        } finally {

          setBusy(null)

        }

      }, [busy, load, t])

      const enablePending = React.useCallback(async () => {
        if (enableBusy) return
        setEnableBusy(true)
        setNotice(null)
        const names = data && data.pending && Array.isArray(data.pending.disabled) ? data.pending.disabled : []
        const failed = []
        let needsRestart = false
        try {
          for (const name of names) {
            try {
              const response = await fetch(`${API}/toggle`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name, enabled: true }),
              })
              const body = await response.json().catch(() => null)
              if (!response.ok || !body || body.ok !== true) {
                failed.push(`${name}: ${(body && body.error) || `HTTP ${response.status}`}`)
                continue
              }
              if (body.application === 'restart-required') needsRestart = true
            } catch (error) {
              failed.push(`${name}: ${(error && error.message) || String(error)}`)
            }
          }
          if (failed.length) {
            setNotice({ kind: 'err', text: t('enableAllFailed', { error: failed.join('；') }), restart: needsRestart })
          } else if (needsRestart) {
            setNotice({ kind: 'ok', text: t('enableAllRestart'), restart: true })
          }
          await load(true)
        } finally {
          setEnableBusy(false)
        }
      }, [data, load, enableBusy, t])

      const addSource = React.useCallback(async () => {

        const url = gitUrl.trim()

        if (!url || addingSource) return

        setAddingSource(true)

        setNotice(null)

        try {

          const response = await fetch(`${API}/sources`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ action: 'add', url }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            setNotice({ kind: 'err', text: body && body.error ? body.error : `HTTP ${response.status}` })

          } else {

            setGitUrl('')

            await load(true)

          }

        } catch (error) {

          setNotice({ kind: 'err', text: error && error.message ? error.message : String(error) })

        } finally {

          setAddingSource(false)

        }

      }, [gitUrl, addingSource, load])

      const removeSource = React.useCallback(async (repo) => {

      if (removingSource) return

      setRemovingSource(repo)

        try {

          await fetch(`${API}/sources`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ action: 'remove', url: repo }),

          })

          await load(true)

        } catch {

          /* ignore */

        }

      setRemovingSource('')
    }, [load, removingSource])

      const guideReqRef = React.useRef(0)

      const loadGuide = React.useCallback(async (repo) => {

        if (guideRepo === repo) {

          guideReqRef.current += 1

          setGuideRepo(null)

          return

        }

        const seq = ++guideReqRef.current

        setGuideRepo(repo)

        setGuideData(null)

        setGuideLoading(true)

        try {

          const response = await fetch(`${API}/guide?repo=${encodeURIComponent(repo)}`)

          const body = await response.json().catch(() => null)

          if (seq === guideReqRef.current) setGuideData(body)

        } catch (error) {

          if (seq === guideReqRef.current) setGuideData({ ok: false, error: error && error.message ? error.message : String(error) })

        } finally {

          if (seq === guideReqRef.current) setGuideLoading(false)

        }

      }, [guideRepo])

      const installSource = React.useCallback(async (item) => {

        if (sourceBusy !== null) return

        setSourceBusy(item.repo)

        setNotice(null)

        try {

          const response = await fetch(`${API}/install-git`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ url: `github:${item.repo}` }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            setNotice({ kind: 'err', text: body && body.error ? body.error : `HTTP ${response.status}` })

          } else {

            setNotice({ kind: 'ok', text: t('installedGit', { spec: body.spec || item.repo }) })

            await load(true)

            await loadGuide(item.repo)

          }

        } catch (error) {

          setNotice({ kind: 'err', text: error && error.message ? error.message : String(error) })

        } finally {

          setSourceBusy(null)

        }

      }, [sourceBusy, load, t, loadGuide])

      const openFolder = React.useCallback(async (target) => {

        try {

          const response = await fetch(`${API}/open`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ target }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            setNotice({ kind: 'err', text: body && body.error ? body.error : `HTTP ${response.status}` })

          }

        } catch (error) {

          setNotice({ kind: 'err', text: error && error.message ? error.message : String(error) })

        }

      }, [])

      const loadTokenState = React.useCallback(async () => {

        try {

          const response = await fetch(`${API}/settings`)

          const body = await response.json().catch(() => null)

          if (body && body.ok) setTokenState(body)

        } catch {

          /* ignore */

        }

      }, [])

      React.useEffect(() => {

        void loadTokenState()

      }, [loadTokenState])

      const loadAccessState = React.useCallback(async () => {
        setAccessBusy(true)
        setAccessError('')
        try {
          const response = await fetch(`${API}/access`, { cache: 'no-store' })
          const body = await response.json().catch(() => null)
          if (!response.ok || !body || body.ok === false) {
            setAccessError(body && body.error ? body.error : `HTTP ${response.status}`)
          } else {
            setAccessState(body)
          }
        } catch (error) {
          setAccessError(error && error.message ? error.message : String(error))
        } finally {
          setAccessBusy(false)
        }
      }, [])

      React.useEffect(() => {
        void loadAccessState()
      }, [loadAccessState])

      const postAccess = React.useCallback(async (payload) => {
        setAccessBusy(true)
        setAccessError('')
        try {
          const response = await fetch(`${API}/access`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || !body || body.ok === false) {
            const message = body && body.error ? body.error : `HTTP ${response.status}`
            setAccessError(message)
            setNotice({ kind: 'err', text: message })
          } else {
            setAccessState(body)
          }
        } catch (error) {
          const message = error && error.message ? error.message : String(error)
          setAccessError(message)
          setNotice({ kind: 'err', text: message })
        } finally {
          setAccessBusy(false)
        }
      }, [])

      const changeAccessMode = React.useCallback((mode) => {
        if (!accessState || mode === accessState.mode) return
        void postAccess({ mode })
      }, [accessState, postAccess])

      const changeAccessRegistry = React.useCallback((registry) => {
        if (!accessState || registry === accessState.registry) return
        void postAccess({ registry })
      }, [accessState, postAccess])

      const reprobeAccess = React.useCallback(() => {
        void postAccess({ probe: true })
      }, [postAccess])

      const saveToken = React.useCallback(async () => {

        setNotice(null)

        try {

          const response = await fetch(`${API}/settings`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ githubToken: tokenInput.trim() }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            setNotice({ kind: 'err', text: body && body.error ? body.error : `HTTP ${response.status}` })

          } else {

            setTokenState(body)

            setTokenInput('')

            setNotice({ kind: 'ok', text: t('tokenSaved') })

          }

        } catch (error) {

          setNotice({ kind: 'err', text: error && error.message ? error.message : String(error) })

        }

      }, [tokenInput, t])

      const toggleSafeModeAuto = React.useCallback(async () => {

        const next = !(tokenState && tokenState.safeModeAuto)

        try {

          const response = await fetch(`${API}/settings`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ safeModeAuto: next }),

          })

          const body = await response.json().catch(() => null)

          if (body && body.ok) setTokenState(body)

        } catch {

          /* ignore */

        }

      }, [tokenState])

      const clearToken = React.useCallback(async () => {

      if (clearingToken) return

      setClearingToken(true)

        setNotice(null)

        try {

          const response = await fetch(`${API}/settings`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ githubToken: '' }),

          })

          const body = await response.json().catch(() => null)

          if (body && body.ok) setTokenState(body)

        } catch {

          /* ignore */

        }

      setClearingToken(false)
    }, [clearingToken])

      const installNpm = React.useCallback(async () => {

        const spec = npmSpec.trim()

        if (!spec || installingNpm) return

        setInstallingNpm(true)

        setNpmNotice(null)

        try {

          const response = await fetch(`${API}/install-npm`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ spec }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            const hint = diagnose(body && body.error, active)

            setNpmNotice({ kind: 'err', text: hint || (body && body.error) || `HTTP ${response.status}` })

          } else {

            setNpmNotice({ kind: 'ok', text: t('installedNpm', { spec: body.spec || spec }) })

            setNpmSpec('')

            await load(true)

          }

        } catch (error) {

          setNpmNotice({ kind: 'err', text: error && error.message ? error.message : String(error) })

        } finally {

          setInstallingNpm(false)

        }

      }, [npmSpec, installingNpm, load, t])

      const uninstallRow = React.useCallback(async (row) => {

        if (busy !== null) return

        setBusy(row.name)

        setNotice(null)

        try {

          const response = await fetch(`${API}/uninstall`, {

            method: 'POST',

            headers: { 'content-type': 'application/json' },

            body: JSON.stringify({ name: row.name }),

          })

          const body = await response.json().catch(() => null)

          if (!response.ok || !body || body.ok === false) {

            const hint = diagnose(body && body.error, active)

            setNotice({ kind: 'err', text: hint || (body && body.error) || `HTTP ${response.status}` })

          } else {

            setNotice({ kind: 'ok', text: t('uninstalled', { name: row.name }) })

            await load(true)

          }

        } catch (error) {

          setNotice({ kind: 'err', text: error && error.message ? error.message : String(error) })

        } finally {

          setBusy(null)

          setUninstallTarget(null)

        }

      }, [busy, load, t])

      const reloadUi = () => {

        try {

          window.location.reload()

        } catch {

          /* ignore */

        }

      }

      const restartNow = React.useCallback(async () => {

        if (restarting) return

        setRestarting(true)

        const result = await requestRestart()

        if (!result.ok) {

          setNotice({ kind: 'err', text: t('restartRefused', { reason: result.error }) })

        }

        setRestarting(false)

      }, [restarting, t])

      // 开机自启动：后端读/写 Windows 当前用户的 Run 项。
      const [autostartState, setAutostartState] = React.useState({ enabled: false, supported: true, busy: false, error: '', loaded: false })

      React.useEffect(() => {
        let alive = true
        fetch(`${API}/autostart`, { cache: 'no-store' })
          .then((response) => response.json())
          .then((body) => {
            if (!alive || !body) return
            if (body.ok) {
              setAutostartState((prev) => ({ ...prev, enabled: Boolean(body.enabled), supported: body.supported !== false, loaded: true }))
            } else if (body.error) {
              setAutostartState((prev) => ({ ...prev, error: body.error, loaded: true }))
            }
          })
          .catch(() => { if (alive) setAutostartState((prev) => ({ ...prev, loaded: true })) })
        return () => {
          alive = false
        }
      }, [])

      const toggleAutostart = async () => {
        if (autostartState.busy) return
        const next = !autostartState.enabled
        setAutostartState((prev) => ({ ...prev, busy: true, error: '' }))
        try {
          const response = await fetch(`${API}/autostart`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: next }),
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || !body || body.ok === false) {
            throw new Error(body && body.error ? body.error : `HTTP ${response.status}`)
          }
          setAutostartState({ enabled: Boolean(body.enabled), supported: body.supported !== false, busy: false, error: '' })
        } catch (error) {
          setAutostartState((prev) => ({ ...prev, busy: false, error: error && error.message ? error.message : String(error) }))
        }
      }

      // 更新通道：auto 表示不覆盖，按应用自己的 app-update.yml 走。
      const [channelState, setChannelState] = React.useState({ value: 'auto', busy: false, error: '', loaded: false })

      React.useEffect(() => {
        let alive = true
        fetch(`${API}/update-channel`, { cache: 'no-store' })
          .then((response) => response.json())
          .then((body) => {
            if (!alive || !body || !body.ok) {
              if (alive) setChannelState((prev) => ({ ...prev, loaded: true }))
              return
            }
            setChannelState((prev) => ({ ...prev, value: body.channel || 'auto', loaded: true }))
          })
          .catch(() => { if (alive) setChannelState((prev) => ({ ...prev, loaded: true })) })
        return () => {
          alive = false
        }
      }, [])

      const changeChannel = async (value) => {
        if (channelState.busy) return
        const previous = channelState.value
        setChannelState({ value, busy: true, error: '' })
        try {
          const response = await fetch(`${API}/update-channel`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ channel: value }),
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || !body || body.ok === false) {
            throw new Error(body && body.error ? body.error : `HTTP ${response.status}`)
          }
          setChannelState({ value: body.channel || value, busy: false, error: '' })
          // 新通道查到的应用版本直接刷进状态，不用再手动点「检查」。
          if (body.app) setData((prev) => (prev ? { ...prev, app: body.app } : prev))
        } catch (error) {
          setChannelState({ value: previous, busy: false, error: error && error.message ? error.message : String(error) })
        }
      }
      const toggleAutoUpdate = async () => {
        if (autoUpdate === null) return
        const next = !autoUpdate
        setAutoUpdate(next)
        try {
          const response = await fetch(`${API}/auto`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: next }),
          })
          const body = await response.json().catch(() => null)
          if (!response.ok || !body || body.ok !== true) {
            throw new Error((body && body.error) || `HTTP ${response.status}`)
          }
          setAutoUpdate(body.enabled === true)
          if (body.enabled === true) {
            setTimeout(() => { void load(false); refreshAutoInfo() }, 15000)
          }
        } catch (error) {
          setAutoUpdate(!next)
          setNotice({ kind: 'err', text: (error && error.message) || String(error) })
        }
      }

      const refreshDesktop = () => {

        if (!DESKTOP_UPDATES) return

        try {

          Promise.resolve(DESKTOP_UPDATES.status()).then((state) => setDesktopState(state || null)).catch(() => {})

        } catch {

          /* bridge unavailable */

        }

      }

      // A detected update is announced as the top banner, never as a popup.

      React.useEffect(() => {

        if (!data) return

        const bridgeUpdating = Boolean(DESKTOP_UPDATES && desktopState && (

          desktopState.phase === 'available' ||

          desktopState.phase === 'downloading' ||

          desktopState.phase === 'installing' ||

          desktopState.phase === 'ready' ||

          desktopState.phase === 'starting'

        ))

        // 插件自己查到的有更新也算：官方更新器只认它自己那条通道，选了内部测试版
          // 之后它的状态永远是「没有更新」，光看 bridgeUpdating 横幅不会出现。
          const appNew = Boolean(data.app && (bridgeUpdating || data.app.updateAvailable))

        const appVersion = appNew && desktopState && desktopState.version ? desktopState.version : (data.app ? data.app.latest : null)

        const pending = data.plugins.filter((row) => row.updateAvailable && !isIgnoredRow(row))

        if (!appNew && (pending.length === 0 || autoUpdate !== false)) return

        const key = `${appNew ? appVersion : ''}|${pending.map((row) => `${row.name}@${row.latest}`).join(',')}`

        if (announceRef.current === key) return

        const currentBanner = bannerStore.get()
        if (currentBanner && currentBanner.kind && currentBanner.kind !== 'update') return

        announceRef.current = key

        try {

          localStorage.setItem('dsh-concierge:announced', key)

        } catch {

          /* storage unavailable */

        }

        const parts = []

        if (appNew) parts.push(`DeepSeek Harness ${data.app.current} → ${appVersion}`)

        if (pending.length > 0) parts.push(t('bannerPlugins', { n: pending.length }))

        bannerStore.set({

          kind: 'update',

          title: t('bannerUpdateTitle'),

          detail: parts.join(' · '),

          // 选了非官方通道（内部测试版）时，官方更新入口装不了那个包 —— 它只认
          // 自己的通道。这种情况下按钮改成打开下载页，让用户自己下。
          action: appNew && data.app && data.app.channelOverride && (data.app.packageUrl || data.app.downloadUrl)

            ? {

                label: t('desktopDownload'),

                run: () => {

                  try {

                    window.open(data.app.packageUrl || data.app.downloadUrl, '_blank', 'noreferrer')

                  } catch {

                    /* bridge unavailable */

                  }

                },

              }

            : null,

        })

      }, [data, autoUpdate, desktopState, t])

      const app = data ? data.app : null

      const rows = data ? data.plugins : []

      const updatable = rows.filter((row) => row.updateAvailable && !isIgnoredRow(row)).length

      // 「关于」页折叠头部的摘要：「最近 3 版 · 展开全部 N 版」

      const logTotal = Array.isArray(aboutData && aboutData.changelog)

        ? aboutData.changelog.filter((entry) => !String(entry.version || '').includes('Unreleased')).length

        : 0

      const needle = query.trim().toLowerCase()

      const visible = (filter === 'updates' ? rows.filter((row) => row.updateAvailable && !isIgnoredRow(row)) : rows)

        .filter((row) => {

          if (!needle) return true

          const name = String(row.name || '').toLowerCase()

          const title = String(localizedText(row.title, active) || '').toLowerCase()

          return name.includes(needle) || title.includes(needle)

        })

      const desktopPhase = desktopState && desktopState.phase && desktopState.phase !== 'idle' ? desktopState : null

      // The app card follows the desktop shell's own updater, not the feed: a newer

      // version on the mirror/feed only counts when the shell reports it, because

      // only the shell can run the official update.

      const bridgeUpdate = Boolean(DESKTOP_UPDATES && desktopState && (

        desktopState.phase === 'available' ||

        desktopState.phase === 'downloading' ||

        desktopState.phase === 'installing' ||

        desktopState.phase === 'ready' ||

        desktopState.phase === 'starting'

      ))

      // 同上：插件自己查到有更新也算，否则顶部版本行永远不显示「→ 新版本」。
      const appNew = Boolean(app && (bridgeUpdate || app.updateAvailable))

      const appNext = appNew && desktopState && desktopState.version ? desktopState.version : (app ? app.latest : null)

      // 视频壁纸两三百 MB，标出来才知道「点了为什么要等」

      const fmtBytes = (n) => {

        if (!n || n < 1024 * 1024) return ''

        const mb = n / (1024 * 1024)

        return (mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB')

      }

      const kindOf = (row) => (row.kind === 'git' ? 'git' : row.kind === 'registry' ? 'registry' : 'local')

      const groups = ['registry', 'git', 'local']

        .map((key) => ({

          key,

          label: t(key === 'registry' ? 'groupRegistry' : key === 'git' ? 'groupGit' : 'groupLocal'),

          rows: visible.filter((row) => kindOf(row) === key),

        }))

        .filter((group) => group.rows.length > 0)

      // 标签页：roving tabindex + 方向键 / Home / End。

      // 之前只有 role="tab" 和 aria-selected，键盘进不去也切不动。

      // 「关于」标签页已移除：版本信息、仓库链接、更新日志都不在界面里显示了。
      // 它的渲染代码（4 个 tab === 'about' 分支）也已经删掉。
const BASE_TABS = ['update', 'plugins', 'look', 'prompts', 'image', 'perf']

      // 标签页图标（16px 线性图标）。直接写 path，不依赖图标库。
      const TAB_ICON_PATHS = {
        update: ['M12 4v10', 'M8 10l4 4 4-4', 'M5 19h14'],
        plugins: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
        look: ['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z', 'M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z'],
        prompts: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
        image: ['M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M8 9h.01', 'M21 15l-5-5L5 20'],
        perf: ['M3.34 19a10 10 0 1 1 17.32 0', 'M12 14l4-4'],
        external: ['M21 8l-9-5-9 5 9 5 9-5z', 'M3 8v8l9 5 9-5V8', 'M12 13v8'],
      }

      // 外部插件注册进来的标签。没注册就是空数组，界面上不多任何东西。
      const extTabs = [...EXT_TABS.values()].sort((a, b) => a.order - b.order)

      const TAB_ORDER = [...BASE_TABS, ...extTabs.map((entry) => entry.key)]

      // 外部 key 可能带空格/点/中文；不能直接拼进 querySelector 或 id。
      const tabDomId = (key) => 'uc-tab-' + String(key).replace(/[^A-Za-z0-9_-]/g, '_')

      React.useEffect(() => {
        if (!TAB_ORDER.includes(tab)) setTab('update')
      }, [tab, extTabs.length])

      const tabButton = (key, label) => h('button', {

        type: 'button',

        className: 'uc-tab',

        id: tabDomId(key),

        role: 'tab',

        'data-active': tab === key ? 'true' : 'false',

        'aria-selected': tab === key ? 'true' : 'false',

        tabIndex: tab === key ? 0 : -1,

        onClick: () => setTab(key),

        onKeyDown: (event) => {

          const i = TAB_ORDER.indexOf(tab)

          let next = -1

          if (event.key === 'ArrowRight') next = (i + 1) % TAB_ORDER.length

          else if (event.key === 'ArrowLeft') next = (i - 1 + TAB_ORDER.length) % TAB_ORDER.length

          else if (event.key === 'Home') next = 0

          else if (event.key === 'End') next = TAB_ORDER.length - 1

          if (next < 0) return

          event.preventDefault()

          const host = event.currentTarget ? event.currentTarget.parentElement : null

          setTab(TAB_ORDER[next])

          const el = host ? document.getElementById(tabDomId(TAB_ORDER[next])) : null

          if (el) el.focus()

        },

      }, h('span', { className: 'uc-tab-icon', 'aria-hidden': 'true' },

        h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },

          ...(TAB_ICON_PATHS[key] || TAB_ICON_PATHS.external).map((d, i) => h('path', { key: i, d })),

        ),

      ), h('span', { className: 'uc-tab-label' }, label), key === 'update' && updatable > 0 ? h('span', { className: 'uc-tab-badge' }, String(updatable)) : null)

      return h('div', { className: 'uc-root', ref: rootRef, 'data-enter': entering ? '' : undefined },

        h('style', null, CSS),

        h('header', { className: 'uc-head' },

          h('div', { className: 'uc-head-inner' },

            h('div', { className: 'uc-head-mark', 'aria-hidden': 'true' },

              h('svg', { viewBox: '0 0 24 24', width: 24, height: 24, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },

                h('path', { d: 'M4 8h8' }),

                h('circle', { cx: 15, cy: 8, r: 2.6 }),

                h('path', { d: 'M18 8h2' }),

                h('path', { d: 'M3 16h1' }),

                h('circle', { cx: 7, cy: 16, r: 2.6 }),

                h('path', { d: 'M10 16h11' }),

              ),

            ),

            h('div', { className: 'uc-head-copy' },

              h('div', { className: 'uc-kicker' }, t('kicker')),

              h('h2', { className: 'uc-title' }, t('title')),

              h('p', { className: 'uc-sub' }, t('subtitle')),

            ),

          ),

        ),

        h('div', { className: 'uc-tabs', role: 'tablist', 'aria-label': t('title') },

          tabButton('update', t('tabUpdate')),

          tabButton('plugins', t('tabPlugins')),

          tabButton('look', t('tabLook')),

          tabButton('prompts', t('tabPrompts')),

          tabButton('image', t('tabImage')),

          tabButton('perf', t('tabPerf')),


          // 外部插件注册的标签。它们随时可能注册或撤销，所以每次渲染都从
          // 注册表里重算，而不是写死在 JSX 里。
          ...extTabs.map((entry) => tabButton(entry.key, entry.title)),

        ),

        // 首次加载用等高骨架（内容结构是可预测的，不该空转圈）；

        // 已经有数据时只加一条顶部细进度条，不要把列表清空再重建。

        // 必须按标签门控：不加 tab 条件的话，只要在加载中，这张白卡会出现在所有标签页上

        tab === 'update' && loading && !data

          ? h('div', { className: 'uc-skeleton', 'aria-busy': 'true' },

              h('span', { className: 'uc-sr-only' }, t('loading')),

              // 一张占位卡片就够。原来画了四张，看起来像「有四个东西在加载」，
          // 实际只有一个检查请求在跑。
          [0].map((i) => h('div', { key: i, className: 'uc-skeleton-row' },

                h('div', { className: 'uc-skeleton-bar', style: { width: '38%' } }),

                h('div', { className: 'uc-skeleton-bar uc-skeleton-bar-sm', style: { width: '22%' } }),

              )),

            )

          : loading

            ? h('div', { className: 'uc-progress', role: 'progressbar', 'aria-label': t('loading') })

            : null,

        data && data.pending && Array.isArray(data.pending.disabled) && data.pending.disabled.length > 0

          ? h('div', { className: 'uc-notice uc-notice-err' },

              h('span', null, t('pendingDisabled', {

                count: data.pending.disabled.length,

                names: data.pending.disabled.join('、'),

              })),

              h('button', { type: 'button', className: 'uc-btn', disabled: enableBusy, onClick: enablePending }, t('enableAll')),

            )

          : null,

        data && data.pending && Array.isArray(data.pending.failed) && data.pending.failed.length > 0

          ? h('div', { className: 'uc-notice uc-notice-err' },

              h('span', null, t('pendingFailed', {

                count: data.pending.failed.length,

                names: data.pending.failed.join('、'),

              })),

            )

          : null,

        notice

          ? h('div', { className: notice.kind === 'ok' ? 'uc-notice uc-notice-ok' : 'uc-notice uc-notice-err' },

              h('span', null, notice.text),

              notice.restart && restartReady

                ? h('button', {

                    type: 'button',

                    className: 'uc-btn',

                    disabled: restarting,

                    onClick: restartNow,

                  }, restarting ? t('restartingApp') : t('restartApp'))

                : null,

              h('button', { type: 'button', className: 'uc-btn uc-btn-ghost', onClick: () => setNotice(null) }, t('bannerDismiss')),

            )

          : null,

        loadError

          ? h('div', { className: 'uc-card' },

              h('div', { className: 'uc-row-err', style: { padding: '14px 18px 0' } }, t('loadError', { error: loadError })),

              h('div', { style: { padding: '10px 18px 16px' } },

                h('button', { type: 'button', className: 'uc-btn', onClick: () => load(true) }, t('retry')),

              ),

            )

          : null,

        visitedTabs.current.has('update') ? h(TabPane, { key: 'pane-update', active: tab === 'update' },

        app ? h(UpdateHero, { t, app, appNew, appNext, desktopPhase, appDismissed, setAppDismissed }) : null,

        // 安全模式挪到更新页：它管的是「启动失败时怎么办」，和更新/重启是同一件事。
        h(SafeModeCard, { t, tokenState, toggleSafeModeAuto }),
        h(StartupCard, { t, autostartState, toggleAutostart }),
        h(UpdateSettingsCard, { t, autoUpdate, autoLoaded: autoUpdate !== null, toggleAutoUpdate, channelState, changeChannel, autoInfo: autoInfo || { lastAuto: data ? data.lastAuto : null, autoFailures: data ? data.autoFailures : [] } }),

        h('div', { className: 'uc-toolbar' },

          h('button', {

            type: 'button',

            className: 'uc-btn',

            disabled: loading || busy !== null,

            onClick: () => {

              setAppDismissed(false)

              refreshDesktop()

              load(true)

            },

          }, loading ? t('checking') : t('check')),

          updatable > 0

            ? h('button', {

                type: 'button',

                className: 'uc-btn uc-btn-accent',

                disabled: busy !== null,

                onClick: updateAll,

              }, bulkBusy ? t('updating') : `${t('updateAll')} ${updatable}`)

            : null,

        ),

        // 刷新 / 重启是「更新没生效」时的补救手段，不是常规路径，收进折叠区。

        // 用原生 details/summary：自带展开语义和键盘操作，不用自己写状态。

        h(MaintenanceCard, { t, reloadUi, restarting, restartNow }),

        // 「更新」页只列有更新的那几行；全量列表在「插件」页。

        data && updatable > 0 ? h(PendingUpdatesCard, { t, rows, updatable, active, busy, updateOne, isIgnoredRow }) : null,

        ) : null,

        visitedTabs.current.has('prompts') ? h(TabPane, { key: 'pane-prompts', active: tab === 'prompts' },
          h(PromptsPanel, { t, locale: loc, settingRow, switchControl })
        ) : null,

        visitedTabs.current.has('look') ? h(TabPane, { key: 'pane-look', active: tab === 'look' },
          h(FeatureMasterRow, {
              key: 'look-master',
              t,
              settingRow,
              switchControl,
              featureKey: 'look',
              title: t('featuresLook'),
              hint: t('featuresLookHint'),
            }),
          h(LookPanel, { t, lookSnapshot, grainRef, colorRefs, transparencyRef, wallDraft, setWallDraft, applyWallDraft, weOpen, setWeOpen, weList, loadWe, weNotice, setWeNotice, weBusy, weDetect, wallFileRef, applyWe, fmtBytes }),
          h(FeaturePage, { t, featureKey: 'look', key: 'look-typer' }, h(TyperPanel, { t, typerSnapshot, setTyperSnapshot, typerSpeedRef, typerSettleTimer }))
        ) : null,

        visitedTabs.current.has('plugins') ? h(TabPane, { key: 'pane-plugins', active: tab === 'plugins' },
          data ? h(PluginsListCard, { t, filter, setFilter, query, setQuery, visible, rows, groups, active, busy, updatable, updateOne, openRollback, toggleRow, setUninstallTarget, extraOpen, setExtraOpen, uninstallRow, openLog, setOpenLog, rollbackName, rollbackLoading, rollbackError, rollbackData, installVersion, isIgnoredRow }) : null,
          data ? h(SourcesCard, { t, gitUrl, setGitUrl, addSource, addingSource, data, sourceBusy, installSource, loadGuide, removingSource, removeSource, guideRepo, guideLoading, guideData, restarting, restartNow }) : null,
          h(NpmInstallCard, { t, npmSpec, setNpmSpec, installingNpm, npmNotice, installNpm, restarting, restartNow }),
          data ? h(TokenCard, { t, tokenState, tokenInput, setTokenInput, saveToken, clearingToken, clearToken }) : null,
          h(AccessCard, { t, accessState, accessBusy, accessError, changeAccessMode, changeAccessRegistry, reprobeAccess }),
          h(FoldersCard, { t, openFolder })
        ) : null,

        // 总开关露在外面：包进 FeaturePage 的话，一关就把开关自己也藏了，再也打不开。
        visitedTabs.current.has('image') ? h(TabPane, { key: 'pane-image', active: tab === 'image' },
          h(ImagePanel, { t, settingRow, switchControl })
        ) : null,

        visitedTabs.current.has('perf') ? h(TabPane, { key: 'pane-perf', active: tab === 'perf' },
          h(FeatureMasterRow, {
              key: 'perf-master',
              t,
              settingRow,
              switchControl,
              featureKey: 'perf',
              title: t('featuresPerf'),
              hint: t('featuresPerfHint'),
            }),
          h(FeaturePage, { t, featureKey: 'perf', key: 'perf-page' },
              h(PerfTab, { perf, perfSnapshot, boostState, boostLoaded, boostBusy, boostTimeout, toggleBoost, t, settingRow, switchControl }))
        ) : null,

        // 外部插件注册的标签页：内容由插件自己往 host 里画。
        // 没注册任何标签时这一段什么都不渲染。
        extTabs.map((entry) => (
          visitedTabs.current.has(entry.key) ? h(TabPane, { key: 'pane-ext-' + entry.key, active: tab === entry.key },
            h(ExtTabPanel, { key: entry.key, spec: entry })
          ) : null
        )),

        h('footer', { className: 'uc-foot' },

          h('span', null, t('autoHint')),

          h('span', null, data ? relativeTime(data.checkedAt, t) : ''),

        ),

        // 卸载确认：不可逆操作，说清会丢什么，默认焦点在「取消」。

        // 之前是原地两步（点一下变「确认卸载？」），既没说明后果，也没有取消路径。

        uninstallTarget ? h(UninstallDialog, { t, uninstallTarget, setUninstallTarget, cancelRef, busy, uninstallRow }) : null,

      )

    }

    /* 维护中心的整体错误边界。
     *
     * 为什么需要：所有标签页的渲染都在 UpdateCenter 里，任何一处抛错
     * 整个维护中心就白屏，用户连标签栏都看不到，只能重启 DSH。
     *
     * 有了这层边界，崩了会显示一张错误卡片（带具体错误信息），
     * 用户能截图发给我们，而不是面对一片空白。
     *
     * 注意：这是「最后一道防线」。单个标签页的错误边界（TabBoundary）
     * 会更早接住错误，不会走到这里。 */
    function SafeUpdateCenter(props) {
      return h(TabBoundary, { tab: 'update-center', t: props.t }, h(UpdateCenter, props))
    }


    function renderRow(row, ctx) {

      const {

        t, active, busy, onUpdate, onRollback, onToggle,

        onAskUninstall, ignored, onIgnore, onUnignore,

        openLog, onToggleLog, extraOpen, onToggleExtra,

      } = ctx

      const updating = busy === row.name

      // 状态只在「需要你看一眼」的时候出现：

      //   可更新 / 加载失败 / 已禁用 / 已忽略 → 显示

      //   已是最新 / 本地                     → 不显示

      // 一屏十行全是「已是最新」的灰块，等于没有信息，还把整页压灰。

      const status = row.error

        ? { text: t('statusError'), cls: 'uc-tag uc-tag-bad' }

        : row.enabled === false

          ? { text: t('statusDisabled'), cls: 'uc-tag' }

          : row.updateAvailable

            ? ignored

              ? { text: t('statusIgnored'), cls: 'uc-tag' }

              : { text: t('statusUpdate'), cls: 'uc-tag uc-tag-hot' }

            : null

      const selfRow = row.name === 'dsh-concierge'

      const canToggle = !selfRow

      const canUninstall = !selfRow

      const hasExtra = Boolean(

        (row.updateAvailable && row.changelog) ||

        row.updateAvailable ||

        row.kind === 'registry' ||

        row.kind === 'git' ||

        canUninstall ||

        row.homepage,

      )

      const open = extraOpen === row.name

      return h('div', { key: row.name, className: 'uc-row' },

        h('div', { className: 'uc-row-main' },

          h('div', { className: 'uc-row-name' },

            h('span', null, localizedText(row.title, active) || row.name),

            status ? h('span', { className: status.cls }, status.text) : null,

          ),

          h('div', { className: 'uc-row-pkg' }, row.name),

          row.error ? h('div', { className: 'uc-row-err', role: 'alert' }, row.error) : null,

          row.notes && row.notes.length > 0

            ? h('div', { className: 'uc-row-note' }, row.notes.join(' · '))

            : null,

          row.changelog && openLog === row.name

            ? h('div', { className: 'uc-changelog' }, row.changelog)

            : null,

          // 次要操作默认收起，点 ⋯ 在行内展开。

          // 不做浮层是因为卡片 overflow:hidden 裁圆角，浮层会被裁掉。

          hasExtra && open

            ? h('div', { className: 'uc-row-extra' },

                row.updateAvailable && row.changelog

                  ? h('button', {

                      type: 'button',

                      className: 'uc-btn uc-btn-ghost',

                      onClick: () => onToggleLog(row.name),

                    }, openLog === row.name ? t('changelogHide') : t('changelog'))

                  : null,

                row.updateAvailable

                  ? ignored

                    ? h('button', { type: 'button', className: 'uc-btn uc-btn-ghost', onClick: onUnignore }, t('unignore'))

                    : h('button', { type: 'button', className: 'uc-btn uc-btn-ghost', onClick: onIgnore }, t('ignoreVersion'))

                  : null,

                row.kind === 'registry' || row.kind === 'git'

                  ? h('button', {

                      type: 'button',

                      className: 'uc-btn uc-btn-ghost',

                      disabled: busy !== null,

                      onClick: () => onRollback(row),

                    }, t('rollback'))

                  : null,

                row.homepage

                  ? h('a', {

                      className: 'uc-btn uc-btn-ghost',

                      href: row.homepage,

                      target: '_blank',

                      rel: 'noreferrer',

                    }, t('openHomepage'))

                  : null,

                canUninstall

                  ? h('button', {

                      type: 'button',

                      className: 'uc-btn uc-btn-ghost uc-btn-danger',

                      disabled: busy !== null,

                      onClick: () => onAskUninstall(row),

                    }, t('uninstall'))

                  : null,

              )

            : null,

        ),

        h('div', { className: 'uc-vers' },

          h('span', null, row.version),

          row.updateAvailable && row.latest

            ? h('span', { className: 'uc-vers-next' }, `→ ${row.latest}`)

            : null,

        ),

        h('div', { className: 'uc-row-act' },

          // 主操作：有更新才是「更新」，其余情况状态 pill 已经说清楚了，不再放占位文字

          row.updateAvailable && !ignored

            ? h('button', {

                type: 'button',

                className: 'uc-btn uc-btn-accent',

                disabled: busy !== null,

                onClick: () => onUpdate(row),

              }, updating ? t('updating') : t('update'))

            : null,

          // 启停用开关，和外观 / 性能页统一（之前这里是按钮，那边是开关）

          canToggle

            ? h('label', { className: 'uc-switch' },

                h('input', {

                  type: 'checkbox',

                  role: 'switch',

                  checked: row.enabled !== false,

                  disabled: busy !== null,

                  'aria-label': t('enableToggleLabel', { name: row.name }),

                  onChange: () => onToggle(row),

                }),

                h('span', { className: 'uc-switch-track', 'aria-hidden': 'true' }),

              )

            : null,

          hasExtra

            ? h('button', {

                type: 'button',

                className: 'uc-icon-btn',

                'aria-label': t('moreActions'),

                'aria-expanded': open ? 'true' : 'false',

                onClick: () => onToggleExtra(row.name),

              }, h('span', { 'aria-hidden': 'true' }, '⋯'))

            : null,

        ),

      )

    }

    function UpdateBanner(props) {

      const t = typeof props.t === 'function' ? props.t : (key) => key

      // DSH 的设置弹窗挂在 body 上（z-index 1000），而本插件注册的 shell.overlay 在
      // #root 内的宿主浮层里（z-index 20）。横幅留在那里会被设置弹窗整个盖住——
      // 维护中心里点「更新」看到的更新提示、插件更新结果和本体下载进度都会消失。
      // 直接挂到 body 上，z-index 9999 才能压过设置弹窗。
      const renderBanner = (node) => {
        if (!node || typeof document === 'undefined' || !document.body) return node
        if (!ReactDOM || typeof ReactDOM.createPortal !== 'function') return node
        try {
          return ReactDOM.createPortal(node, document.body)
        } catch {
          return node
        }
      }

      const [state, setState] = React.useState(() => bannerStore.get())

      const [actionError, setActionError] = React.useState(null)

      React.useEffect(() => bannerStore.subscribe(() => setState(bannerStore.get())), [])

      const runAction = async () => {

        if (!state || !state.action) return

        setActionError(null)

        try {

          const result = await state.action.run()

          if (result && result.ok === false) setActionError(result.error || t('restartRefused', { reason: 'unknown' }))

        } catch (error) {

          setActionError(error && error.message ? error.message : String(error))

        }

      }

      // Success banners go away on their own even when they carry an action, so

      // a finished update cannot keep covering the chat.

      React.useEffect(() => {

        if (!state || state.kind !== 'ok') return undefined

        const timer = setTimeout(() => bannerStore.set(null), 20000)

        return () => clearTimeout(timer)

      }, [state])

      // The download/install progress lives inside this same top popup.

      const [desktop, setDesktop] = React.useState(null)

      React.useEffect(() => {

        if (!DESKTOP_UPDATES) return undefined

        let alive = true

        const apply = (next) => {

          if (alive) setDesktop(next || null)

        }

        Promise.resolve()

          .then(() => DESKTOP_UPDATES.status())

          .then(apply)

          .catch(() => {})

        const unsubscribe = typeof DESKTOP_UPDATES.subscribe === 'function'

          ? DESKTOP_UPDATES.subscribe(apply)

          : undefined

        return () => {

          alive = false

          if (typeof unsubscribe === 'function') unsubscribe()

        }

      }, [])

      const phase = desktop && desktop.phase

      const busyPhase = phase === 'downloading' || phase === 'verifying' || phase === 'ready' || phase === 'installing' || phase === 'starting'

      if (busyPhase) {

        const percent = typeof desktop.percent === 'number'

          ? Math.max(0, Math.min(100, Math.round(desktop.percent)))

          : null

        const version = desktop.version || ''

        const title = phase === 'downloading'

          ? t('downloadingTitle')

          : phase === 'verifying'

            ? t('verifyingTitle')

            : phase === 'ready'

              ? t('readyTitle')

              : phase === 'installing'

                ? t('installingTitle')

                : t('startingTitle')

        return renderBanner(h('div', {

          className: 'uc-banner uc-banner-update uc-banner-progress',

          role: 'status',

          'aria-live': 'polite',

        },

          h('style', null, BANNER_CSS),

          h('div', { className: 'uc-banner-top' },

            h('span', { className: 'uc-banner-icon', 'aria-hidden': true },

              h('svg', {

                viewBox: '0 0 24 24', width: 15, height: 15, fill: 'none', stroke: 'currentColor',

                'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',

              },

                h('path', { d: 'M12 4v11' }),

                h('path', { d: 'M7 10l5 5 5-5' }),

                h('path', { d: 'M5 20h14' }),

              ),

            ),

            h('div', { className: 'uc-banner-copy' },

              h('div', { className: 'uc-banner-title' }, title),

              h('div', { className: 'uc-banner-detail' }, percent === null ? version : `${version} · ${percent}%`),

            ),

          ),

          h('div', { className: 'uc-banner-bar' },

            h('div', {

              className: percent === null ? 'uc-banner-bar-fill uc-banner-bar-indeterminate' : 'uc-banner-bar-fill',

              style: percent === null ? undefined : { width: `${percent}%` },

            }),

          ),

        ))

      }

      if (!state) return null

      const isUpdate = state.kind === 'update' || state.kind === 'restart' || state.kind === 'refresh'

      if (!isUpdate && (!Array.isArray(state.items) || state.items.length === 0)) return null

      const failed = isUpdate ? 0 : state.items.filter((item) => !item.ok).length

      // 失败时把原因带上，否则只看到「1 个失败」不知道错在哪
      const failedReason = isUpdate ? '' : state.items.filter((item) => !item.ok && item.error).map((item) => item.error).join('；')
      const detail = isUpdate

        ? (state.detail || '')

        : state.items.map((item) => `${item.name} ${item.from}${item.to ? ` → ${item.to}` : ''}`).join(' · ') + (failedReason ? ` — ${failedReason}` : '')

      const title = isUpdate

        ? state.title

        : state.kind === 'ok'

          ? `${t('bannerTitleOk')} · ${t('bannerCount', { n: state.items.length })}`

          : `${t('bannerTitleFail')} · ${t('bannerFailedCount', { n: failed })}`

      const className = state.kind === 'ok'

        ? 'uc-banner'

        : state.kind === 'error'

          ? 'uc-banner uc-banner-error'

          : 'uc-banner uc-banner-update'

      // 失败用 alert（立即打断播报）；成功和「有新版本」用 status（等当前播完再说）。

      // 之前两者都是 polite，加载失败要等用户手头的句子读完才会被念出来。

      const isError = state.kind === 'error'

      return renderBanner(h('div', {

        className,

        role: isError ? 'alert' : 'status',

        'aria-live': isError ? 'assertive' : 'polite',

      },

        h('style', null, BANNER_CSS),

        h('div', { className: 'uc-banner-top' },

          h('span', { className: 'uc-banner-icon', 'aria-hidden': true },

            h('svg', {

              viewBox: '0 0 24 24', width: 15, height: 15, fill: 'none', stroke: 'currentColor',

              'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',

            },

              state.kind === 'ok'

                ? h('path', { d: 'M20 6 9 17l-5-5' })

                : state.kind === 'error'

                  ? h('g', null,

                      h('path', { d: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z' }),

                      h('path', { d: 'M12 9v4' }),

                      h('path', { d: 'M12 17h.01' }),

                    )

                  : state.kind === 'restart' || state.kind === 'refresh'

                    ? h('g', null,

                        h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),

                        h('path', { d: 'M21 3v6h-6' }),

                      )

                    : h('g', null,

                        h('path', { d: 'M12 19V5' }),

                        h('path', { d: 'M5 12l7-7 7 7' }),

                      ),

            ),

          ),

          h('div', { className: 'uc-banner-copy' },

            h('div', { className: 'uc-banner-title' }, title),

            h('div', { className: 'uc-banner-detail', title: detail }, detail),

            actionError ? h('div', { className: 'uc-banner-error-text' }, actionError) : null,

          ),

        ),

        h('div', { className: 'uc-banner-actions' },

          // The hint names what actually has to happen: restart banners say so,

          // refresh banners say refresh, the background "updates found" one says nothing.

          state.kind === 'update'

            ? null

            : h('span', { className: 'uc-banner-hint' },

                state.kind === 'restart' || state.needsRestart ? t('bannerHint') : t('bannerHintRefresh')),

          state.action

            ? h('button', {

                type: 'button',

                className: 'uc-banner-action uc-banner-action-primary',

                onClick: runAction,

              }, state.action.label)

            : null,

          h('button', {

            type: 'button',

            className: 'uc-banner-action',

            onClick: () => bannerStore.set(null),

          }, t('bannerDismiss')),

        ),

      ))

    }

    const SIDE_CSS = `

.uc-help { position: relative; display: flex; }

/* 侧栏 footer 的按钮几何照抄官方 Settings 触发器：42px 高、radius-md、14/22。

   之前是 28px + 12px 字，比旁边那行矮一截、也小一截。 */

.uc-help-btn { appearance: none; border: none; background: transparent; color: var(--dsw-alias-label-secondary); height: var(--uc-h-md); padding: 0 calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 3px)); border-radius: var(--dsw-radius-md); display: inline-flex; align-items: center; gap: var(--dsh-sidebar-label-gap, 6px); cursor: pointer; font-size: 14px; line-height: 22px; white-space: nowrap; transition: background-color 120ms cubic-bezier(0.2, 0, 0, 1), color 120ms cubic-bezier(0.2, 0, 0, 1); }

.uc-help-btn:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); }

.uc-help-menu { position: fixed; padding: 6px; border: var(--uc-hairline) solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-layer-1)); box-shadow: var(--dsw-elevation-prominent, 0 16px 40px rgba(16,24,40,.18)); display: flex; flex-direction: column; gap: 2px; z-index: 1000; animation: uc-pop 160ms cubic-bezier(0, 0, 0, 1); }

@keyframes uc-pop { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }

.uc-help-item { appearance: none; border: none; background: transparent; color: var(--dsw-alias-label-primary); text-align: left; padding: 8px 10px; border-radius: var(--uc-r-chip); font-size: 12px; cursor: pointer; display: flex; align-items: flex-start; gap: 10px; }

.uc-help-item:hover:not(:disabled) { background: var(--uc-hover, var(--dsw-alias-bg-layer-2)); }

.uc-help-item:disabled { opacity: .5; cursor: default; }

.uc-help-icon { flex: none; width: 16px; height: 16px; margin-top: 1px; color: var(--dsw-alias-label-secondary); }

.uc-help-item:hover:not(:disabled) .uc-help-icon { color: var(--dsw-alias-label-primary); }

.uc-help-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }

.uc-help-title { font-size: 12px; line-height: 1.4; }

.uc-help-hint { font-size: 10.5px; line-height: 1.4; color: var(--dsw-alias-label-secondary); }


/* 侧栏帮助菜单（刷新界面 / 重启应用）：圆角菜单、图标徽章、清晰的标题与提示层级。 */
.uc-help { position: relative; display: flex; align-items: center; }
.uc-help-btn {
  height: 34px;
  padding: 0 10px;
  border-radius: 10px;
  gap: 8px;
  font-size: 13.5px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  transition: background-color 120ms cubic-bezier(0.2, 0, 0, 1), color 120ms cubic-bezier(0.2, 0, 0, 1);
}
.uc-help-btn svg { flex: none; opacity: .8; transition: opacity 120ms cubic-bezier(0.2, 0, 0, 1), color 120ms cubic-bezier(0.2, 0, 0, 1); }
.uc-help-btn:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent); color: var(--dsw-alias-label-primary); }
.uc-help-btn:hover svg { opacity: 1; }
.uc-help-btn[aria-expanded="true"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 10%, transparent); color: var(--dsw-alias-label-primary); }
.uc-help-btn[aria-expanded="true"] svg { opacity: 1; color: var(--dsw-alias-state-business-primary, #4f46e5); }

.uc-help-menu {
  padding: 8px;
  gap: 2px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-border-l2) 85%, transparent);
  border-radius: 16px;
  background: linear-gradient(160deg, color-mix(in srgb, var(--dsw-menu-surface-fill, var(--dsw-alias-bg-layer-1)) 94%, #ffffff 6%) 0%, var(--dsw-menu-surface-fill, var(--dsw-alias-bg-layer-1)) 100%);
  box-shadow: 0 24px 48px -20px rgba(15, 23, 42, .4), 0 4px 12px rgba(15, 23, 42, .08), inset 0 1px 0 rgba(255, 255, 255, .08);
  backdrop-filter: blur(20px) saturate(1.2);
  -webkit-backdrop-filter: blur(20px) saturate(1.2);
}
.uc-help-item {
  padding: 9px 10px;
  border-radius: 11px;
  gap: 10px;
  align-items: flex-start;
  transition: background-color 120ms cubic-bezier(0.2, 0, 0, 1);
}
.uc-help-item:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 7%, transparent); }
.uc-help-icon {
  flex: none;
  width: 30px;
  height: 30px;
  margin-top: 0;
  border-radius: 9px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-state-business-primary, #4f46e5);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 10%, transparent);
  box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 16%, transparent);
  transition: background-color 120ms cubic-bezier(0.2, 0, 0, 1), color 120ms cubic-bezier(0.2, 0, 0, 1);
}
.uc-help-icon svg { display: block; }
.uc-help-item:hover:not(:disabled) .uc-help-icon { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f46e5) 15%, transparent); color: var(--dsw-alias-state-business-primary, #4f46e5); }
.uc-help-text { gap: 2px; }
.uc-help-title { font-size: 13px; line-height: 18px; font-weight: 550; letter-spacing: -.01em; color: var(--dsw-alias-label-primary); }
.uc-help-hint { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
`

    function SidebarActions(props) {

      const t = typeof props.t === 'function' ? props.t : (key) => key

      const [open, setOpen] = React.useState(false)

      const [menuPos, setMenuPos] = React.useState(null)

      const [restarting, setRestarting] = React.useState(false)

      const [restartError, setRestartError] = React.useState('')

      const wrapRef = React.useRef(null)

      const btnRef = React.useRef(null)

      React.useEffect(() => {

        if (!open) return undefined

        const close = (event) => {

          if (wrapRef.current && !wrapRef.current.contains(event.target)) setOpen(false)

        }

        const dismiss = () => setOpen(false)

        document.addEventListener('mousedown', close)

        window.addEventListener('resize', dismiss)

        window.addEventListener('scroll', dismiss, true)

        return () => {

          document.removeEventListener('mousedown', close)

          window.removeEventListener('resize', dismiss)

          window.removeEventListener('scroll', dismiss, true)

        }

      }, [open])

      const toggle = () => {

        if (open) {

          setOpen(false)

          return

        }

        const rect = btnRef.current && typeof btnRef.current.getBoundingClientRect === 'function'

          ? btnRef.current.getBoundingClientRect()

          : null

        if (rect) {

          const width = 208

          const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))

          const bottom = Math.max(8, window.innerHeight - rect.top + 6)

          setMenuPos({ left, bottom, width })

        } else {

          setMenuPos(null)

        }

        setOpen(true)

      }

      const reload = () => {

        try {

          window.location.reload()

        } catch {

          /* ignore */

        }

      }

      const restart = async () => {

        if (restarting) return

        setRestarting(true)

        setRestartError('')

        try {

          const result = await requestRestart()

          if (!result || result.ok !== true) {

            setRestarting(false)

            setRestartError(t('restartRefused', { reason: (result && result.error) || 'unknown' }))

          }

        } catch (error) {

          setRestarting(false)

          setRestartError(t('restartRefused', { reason: (error && error.message) || String(error) }))

        }

      }

      return h('div', { className: 'uc-help', ref: wrapRef },

        h('style', null, SIDE_CSS),

        h('button', {

          type: 'button',

          className: 'uc-help-btn',

          ref: btnRef,

          title: t('help'),

          'aria-label': t('help'),

          'aria-expanded': open ? 'true' : 'false',

          onClick: toggle,

        },

          h('svg', {

            viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: 'currentColor',

            'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true,

          },

            h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }),

            h('path', { d: 'M20 4v7h-7' }),

          ),

          h('span', null, t('help')),

        ),

        open

          ? h('div', {

              className: 'uc-help-menu',

              role: 'menu',

              style: menuPos

                ? { left: `${menuPos.left}px`, bottom: `${menuPos.bottom}px`, width: `${menuPos.width}px` }

                : undefined,

            },

              h('button', {

                type: 'button',

                className: 'uc-help-item',

                role: 'menuitem',

                onClick: () => {

                  setOpen(false)

                  reload()

                },

              },

                h('span', { className: 'uc-help-icon' },

                  h('svg', {

                    viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',

                    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true,

                  },

                    h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }),

                    h('path', { d: 'M20 4v7h-7' }),

                  ),

                ),

                h('span', { className: 'uc-help-text' },

                  h('span', { className: 'uc-help-title' }, t('reloadUi')),

                  h('span', { className: 'uc-help-hint' }, t('reloadHint')),

                ),

              ),

              h('button', {

                type: 'button',

                className: 'uc-help-item',

                role: 'menuitem',

                disabled: restarting,

                onClick: () => {

                  restart()

                },

              },

                h('span', { className: 'uc-help-icon' },

                  h('svg', {

                    viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',

                    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true,

                  },

                    h('path', { d: 'M12 3v9' }),

                    h('path', { d: 'M6.5 6.5a7.5 7.5 0 1 0 11 0' }),

                  ),

                ),

                h('span', { className: 'uc-help-text' },

                  h('span', { className: 'uc-help-title' }, restarting ? t('restartingApp') : t('restartApp')),

                  h('span', { className: 'uc-help-hint' }, t('restartHint')),

                ),

              ),

              restartError

                ? h('div', { role: 'alert', className: 'uc-help-hint', style: { padding: '2px 16px 10px', color: 'var(--dsw-alias-state-error-primary, #b42318)' } }, restartError)

                : null,

            )

          : null,

      )

    }

    return {

      inject: ['slots', 'theme'],

      apply(ctx) {

        const slots = ctx.slots || (typeof ctx.get === 'function' ? ctx.get('slots') : null)
        // Access `locale` through get(): a service not named in `inject` throws on property access.

        const loc = typeof ctx.get === 'function' ? ctx.get('locale') : undefined

        readPerfPrefs()

        readIgnore()

        readLookPrefs()

        // 功能总开关先读宿主那份，再决定挂什么。读不到时按全关处理。
        // 开关一变（无论从哪个标签页改的），统一走 applyFeatureState 重新装 / 拆。
        featureListeners.add(() => applyFeatureState())

        void loadFeatures().then(() => applyFeatureState())

        installComposerCss()

        installOverlayRaiseCss()

        lookCtx = ctx

        applyLook()

        // 主题在别处被切换时（官方外观设置），玻璃壁纸跟着换深浅色。

        // 这里只同步属性，不能再调 overrideTokens——那会 publish 出新的

        // theme/change，自己把自己转成死循环。

        if (typeof ctx.on === 'function') ctx.on('theme/change', () => syncGlassScheme())

        applyNoAnim()



        // 性能监控（长任务、诊断、采样）归「性能」总开关管，由 applyFeatureState() 启停。




        readTyperPrefs()

        const typerRestores = []

        wrapAssistantTypewriter(ctx, typerRestores)

        if (ctx && typeof ctx.on === 'function') {

          const off = ctx.on('slots/changed', (key) => {

            if (key === 'conversation.chat.node') wrapAssistantTypewriter(ctx, typerRestores)

          })

          if (typeof ctx.effect === 'function') {

            ctx.effect(() => () => {

              if (typeof off === 'function') off()

              for (const restore of typerRestores.splice(0)) restore()

            }, 'dsh-concierge: restore typewriter rows')

          }

        }

        if (!slots || typeof slots.inject !== 'function') return

        let t = (key, vars) => {

          const dict = activeLocale(loc).toLowerCase().startsWith('en') ? en : zh

          let text = dict[key] !== undefined ? dict[key] : (zh[key] !== undefined ? zh[key] : key)

          if (vars) {

            text = text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match))

          }

          return text

        }

        try {

          if (loc && typeof loc.bind === 'function') {

            const bound = loc.bind(NS)

            if (typeof bound === 'function') {

              t = (key, vars) => {

                let text = bound(key)

                if (!text || text === key) {

                  const dict = activeLocale(loc).toLowerCase().startsWith('en') ? en : zh

                  text = dict[key] !== undefined ? dict[key] : key

                }

                if (vars) {

                  text = text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match))

                }

                return text

              }

            }

          }

        } catch {

          /* keep the local fallback */

        }

        startBackgroundCheck(t)

        if (loc && typeof loc.register === 'function') {

          for (const [id, dict] of [['zh', zh], ['zh-CN', zh], ['en', en]]) {

            try {

              const install = () => loc.register(NS, id, dict)

              if (typeof ctx.effect === 'function') {

                ctx.effect(install, `dsh-concierge: locale ${id}`)

              } else {

                install()

              }

            } catch {

              /* duplicate or unsupported id: keep going */

            }

          }

        }

        slots.inject('settings.section', () => slots.register({

          name: 'settings.section',

          id: 'dsh-concierge',

          order: 42,

          label: () => t('title'),

          locale: NS,

          inject: () => ({ t, locale: loc }),

        }, SafeUpdateCenter))

        slots.inject('sidebar.footer.action', () => slots.register({

          name: 'sidebar.footer.action',

          id: 'dsh-concierge-actions',

          order: 10,

          label: () => t('title'),

          locale: NS,

          inject: () => ({ t }),

        }, SidebarActions))

        slots.inject('shell.overlay', () => slots.register({

          name: 'shell.overlay',

          id: 'dsh-concierge-banner',

          order: 5,

          label: () => t('title'),

          locale: NS,

          inject: () => ({ t }),

        }, UpdateBanner))

      },

    }

  },

})
