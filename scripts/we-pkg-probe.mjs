/**
 * scene.pkg 自检脚本：解开包 → 列条目 → 挑主纹理 → 解出一张图存盘。
 *
 *   node scripts/we-pkg-probe.mjs "<scene.pkg 路径>" [输出目录]
 *
 * 只读，不碰插件运行时。用来在接进 index.js 之前确认「解出来的确实是壁纸画面」。
 */
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

import {
  weParsePkg,
  weReadPkgEntry,
  weParseTexHeader,
  weDecodeTex,
  weEncodePng,
  weExtractMainStill,
} from '../index.js'

const pkgPath = process.argv[2]
if (!pkgPath) {
  console.error('用法: node scripts/we-pkg-probe.mjs "<scene.pkg>" [outDir] [--tex <包内纹理路径>]')
  process.exit(2)
}
const texFlag = process.argv.indexOf('--tex')
const wantedTex = texFlag > 0 ? process.argv[texFlag + 1] : ''
const outDir = process.argv[3] && !process.argv[3].startsWith('--')
  ? process.argv[3]
  : path.join(process.cwd(), '.we-probe-out')

function fmtBytes(n) {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB'
  if (n >= 1024) return (n / 1024).toFixed(1) + 'KB'
  return n + 'B'
}

const started = Date.now()
const data = await readFile(pkgPath)
console.log('包: ' + pkgPath + '  ' + fmtBytes(data.length))

const entries = weParsePkg(data)
const magicLength = data.readInt32LE(0)
const magic = data.subarray(4, 4 + magicLength).toString('utf8')
console.log('magic=' + magic + '  条目数=' + entries.length)

const byExt = new Map()
for (const entry of entries) {
  const ext = path.extname(entry.path).toLowerCase() || '(无扩展名)'
  byExt.set(ext, (byExt.get(ext) || 0) + 1)
}
console.log('条目类型: ' + [...byExt.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => k + '×' + v).join('  '))
console.log('压缩条目: ' + entries.filter((e) => e.compressed).length + ' / ' + entries.length)
console.log('前 12 条:')
for (const entry of entries.slice(0, 12)) {
  console.log('  ' + entry.path + '  ' + fmtBytes(entry.compressedSize) + (entry.compressed ? ' → ' + fmtBytes(entry.size) : ''))
}

const texEntries = entries.filter((entry) => entry.path.toLowerCase().endsWith('.tex'))
console.log('\nTEX 纹理 ' + texEntries.length + ' 张，头部（只解条目头，不解载荷）:')
let shown = 0
for (const entry of texEntries) {
  if (shown >= 20) break
  try {
    const info = weParseTexHeader(weReadPkgEntry(data, entry))
    console.log(
      '  ' + info.width + 'x' + info.height + '  ' +
      (info.format === 0 ? 'RGBA8888' : info.format === 1 ? 'RGB888' : info.format === 2 ? 'RGB565' :
        info.format === 4 ? 'DXT5' : info.format === 6 ? 'DXT3' : info.format === 7 ? 'DXT1' :
        info.format === 8 ? 'RG88' : info.format === 9 ? 'R8' : info.format === 12 ? 'BC7' : 'fmt' + info.format) +
      (info.embedded ? ' 内嵌' + info.embedded.toUpperCase() : '') +
      (info.isVideoMp4 ? ' [视频]' : '') +
      '  ' + entry.path,
    )
    shown++
  } catch (error) {
    console.log('  ???  ' + entry.path + '  (' + error.message + ')')
    shown++
  }
}

// --tex 模式：点名解某一张纹理，用来单独验证 DXT1/3/5 解码是否正确。
if (wantedTex) {
  const entry = entries.find((item) => item.path.toLowerCase() === wantedTex.toLowerCase())
  if (!entry) {
    console.error('包里没有这条: ' + wantedTex)
    process.exit(1)
  }
  const decoded = weDecodeTex(weReadPkgEntry(data, entry))
  let bytes = decoded.bytes
  let ext = '.jpg'
  if (decoded.kind === 'rgba') {
    bytes = weEncodePng(decoded.width, decoded.height, decoded.rgba)
    ext = '.png'
  } else {
    ext = decoded.kind === 'jpeg' ? '.jpg' : '.png'
  }
  await mkdir(outDir, { recursive: true })
  const target = path.join(outDir, 'tex-' + path.basename(entry.path, path.extname(entry.path)) + ext)
  await writeFile(target, bytes)
  console.log('\n✅ 纹理 ' + decoded.kind + ' ' + decoded.width + 'x' + decoded.height + '  ' + fmtBytes(bytes.length))
  console.log('   写入 ' + target + '   (' + (Date.now() - started) + 'ms)')
  process.exit(0)
}

console.log('\n主纹理选择:')
const still = weExtractMainStill(data, (line) => console.log('  ' + line))

await mkdir(outDir, { recursive: true })
const ext = still.mime === 'image/jpeg' ? '.jpg' : '.png'
const base = path.basename(path.dirname(pkgPath)) || 'scene'
const target = path.join(outDir, base + ext)
await writeFile(target, still.bytes)
console.log(
  '\n✅ 解出 ' + still.width + 'x' + still.height + '  ' + still.mime +
  '  ' + fmtBytes(still.bytes.length) + '  纹理=' + still.texturePath,
)
console.log('   写入 ' + target + '   (' + (Date.now() - started) + 'ms)')
