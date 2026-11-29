/**
 * 端到端自检：用假宿主跑 apply()，真的去扫本机 WE 库、真的走列表/缩略图路由。
 *
 *   node scripts/we-integration-test.mjs [最多等几秒]
 *
 * 干的事：
 *   1. 把 DSH_HOME / USERPROFILE 指到一个临时目录（不碰真实 profile）
 *   2. 用最小 ctx 桩注册路由
 *   3. 打 /wallpaper-engine/list 第一次：scene+动图封面 的项应该还是 animated
 *   4. 等后台队列把静态主图解出来
 *   5. 再打一次 list：这些项应该变成 static，preview/still 指向缓存图
 *   6. 打 /wallpaper-engine/thumb?id=：应该直接吐解出来的 PNG
 */
import { mkdtemp, readdir } from 'node:fs/promises'
import { Writable } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const waitBudgetMs = Number(process.argv[2] || 120) * 1000

const tempHome = await mkdtemp(path.join(os.tmpdir(), 'concierge-we-'))
process.env.DSH_HOME = tempHome
process.env.USERPROFILE = tempHome
process.env.HOME = tempHome

const { apply } = await import('../index.js')

const routes = new Map()
const ctx = {
  effect(fn) {
    return fn()
  },
  webServer: {
    register(def) {
      routes.set(def.path, def.handler)
    },
  },
  get() {
    return null
  },
  on() {},
  logger: { info() {}, warn() {}, error() {}, debug() {} },
}

apply(ctx)
console.log('注册路由 ' + routes.size + ' 条；临时 HOME = ' + tempHome)

function makeResponse() {
  const chunks = []
  const response = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  response.statusCode = 200
  response.headerMap = {}
  response.setHeader = (name, value) => {
    response.headerMap[String(name).toLowerCase()] = value
  }
  response.body = () => Buffer.concat(chunks)
  return response
}

function request(url) {
  return { url, method: 'GET', headers: { host: '127.0.0.1:60210' } }
}

async function call(url) {
  const pathname = url.split('?')[0]
  const handler = routes.get(pathname)
  if (!handler) throw new Error('没有注册这条路由: ' + pathname)
  const response = makeResponse()
  await new Promise((resolve, reject) => {
    response.on('finish', resolve)
    response.on('error', reject)
    Promise.resolve(handler(request(url), response)).catch(reject)
  })
  return response
}

const listUrl = '/dsh-concierge/wallpaper-engine/list'
const first = JSON.parse((await call(listUrl)).body().toString('utf8'))
if (!first.ok) {
  console.error('✗ 列表返回失败: ' + JSON.stringify(first).slice(0, 300))
  process.exit(1)
}
console.log('库 = ' + first.library + '  壁纸 ' + first.items.length + ' 张')
const sceneAnimated = first.items.filter((item) => item.type === 'scene' && item.capability === 'animated')
console.log('scene + 动图封面（现在只能显示封面缩略图的）= ' + sceneAnimated.length + ' 张')
for (const item of sceneAnimated.slice(0, 10)) console.log('  ' + item.id + '  ' + item.title)

const stillDir = path.join(tempHome, 'profiles', 'desktop', 'data', 'dsh-concierge', 'we-thumbs')
console.log('\n缓存目录: ' + stillDir)
console.log('等后台解码（最多 ' + waitBudgetMs / 1000 + ' 秒）…')

const deadline = Date.now() + waitBudgetMs
let last = null
let decoded = []
let stableRounds = 0
let previousFiles = -1
while (Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 2000))
  last = JSON.parse((await call(listUrl)).body().toString('utf8'))
  decoded = last.items.filter((item) => item.still)
  const files = await readdir(stillDir).catch(() => [])
  if (files.length === previousFiles) stableRounds++
  else {
    stableRounds = 0
    previousFiles = files.length
  }
  // 队列排空 = 缓存文件数连续几轮不再增长，或全部解完
  if (decoded.length >= sceneAnimated.length || stableRounds >= 3) break
}

console.log('\n第二次列表:')
for (const item of last.items) {
  if (item.type !== 'scene') continue
  console.log('  ' + item.id + '  capability=' + item.capability + (item.still ? '  still=' + path.basename(item.still) : ''))
}

let failures = 0
function check(ok, label, detail) {
  console.log((ok ? '✓ ' : '✗ ') + label + (detail ? '  ' + detail : ''))
  if (!ok) failures++
}

if (sceneAnimated.length === 0) {
  console.log('（本机库里没有 scene+动图封面 的壁纸，跳过缓存断言）')
} else {
  check(decoded.length > 0, '后台解出了静态主图', decoded.length + ' / ' + sceneAnimated.length + ' 张')
  for (const item of decoded) {
    check(item.capability === 'static', item.id + ' capability 变成 static')
    check(String(item.preview) === String(item.still), item.id + ' preview 指向解出来的图', item.preview)
  }
  const files = await readdir(stillDir).catch(() => [])
  console.log('  缓存文件: ' + files.join(' '))
  check(files.length > 0, '缓存已落盘')

  // 缩略图路由：应该直接吐解出来的图，而不是那张 192×192 的封面
  if (decoded.length > 0) {
    const target = decoded[0]
    const thumb = await call('/dsh-concierge/wallpaper-engine/thumb?id=' + encodeURIComponent(target.id))
    const body = thumb.body()
    const isPng = body.length > 8 && body[0] === 0x89 && body[1] === 0x50
    check(thumb.statusCode === 200, 'thumb 路由 200', 'content-type=' + thumb.headerMap['content-type'])
    check(isPng, 'thumb 返回的是解出来的 PNG', body.length + ' 字节')
  }
}

console.log('\n' + (failures === 0 ? '全部通过' : failures + ' 条失败'))
process.exit(failures === 0 ? 0 : 1)
