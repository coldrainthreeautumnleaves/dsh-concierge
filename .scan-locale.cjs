// 比对中英文 locale 的键是否一致。
//
// 为什么需要：某个键只在一边有，另一边就会显示原始 key（生图页的 imgReady
// 就是这么漏的）。用户看到 imgReady 而不是「已配置」，完全不知道什么意思。
const fs = require("fs");
const path = require("path");
const lines = fs.readFileSync(path.join(__dirname, "client.js"), "utf8").split("\n");

function block(startLine) {
  const out = [];
  let depth = 0, started = false;
  for (let i = startLine; i < lines.length; i++) {
    const l = lines[i];
    for (const c of l) {
      if (c === "{") { depth++; started = true; }
      else if (c === "}") depth--;
    }
    out.push(l);
    if (started && depth <= 0) break;
  }
  return out;
}

let zhStart = -1, enStart = -1;
for (let i = 0; i < lines.length; i++) {
  if (/^\s+const zh = \{/.test(lines[i])) zhStart = i;
  if (/^\s+const en = \{/.test(lines[i])) enStart = i;
}
if (zhStart < 0 || enStart < 0) { console.log("找不到 locale 对象"); process.exit(1); }

function keysOf(blockLines) {
  const keys = new Set();
  for (const l of blockLines) {
    const m = l.match(/^\s+([a-zA-Z][\w]*):\s*['"`]/);
    if (m) keys.add(m[1]);
  }
  return keys;
}

const zhKeys = keysOf(block(zhStart));
const enKeys = keysOf(block(enStart));

const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k)).sort();
const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k)).sort();

console.log("中文键: " + zhKeys.size);
console.log("英文键: " + enKeys.size);
console.log("");
if (onlyZh.length) {
  console.log("只在中文里有 (" + onlyZh.length + "):");
  for (const k of onlyZh) console.log("  " + k);
}
if (onlyEn.length) {
  console.log("只在英文里有 (" + onlyEn.length + "):");
  for (const k of onlyEn) console.log("  " + k);
}
if (!onlyZh.length && !onlyEn.length) console.log("中英文键完全一致。");
