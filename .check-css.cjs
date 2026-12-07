// CSS 括号配平检查。
//
// 为什么需要：client.js 里的样式写在模板字符串里，node --check 只验 JS 语法，
// 少一个 } 也照样通过 —— 但整段后续样式会全被吞掉，界面直接不响应。
// 2026-12-07 就因为漏了一个闭括号，整张主样式表后半段失效。
const fs = require("fs");
const path = require("path");

const file = process.argv[2] || path.join(__dirname, "client.js");
const src = fs.readFileSync(file, "utf8");
const lines = src.split("\n");

// 找出所有 const XXX = ` 开始的模板字符串块
const blocks = [];
let cur = null;
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^\s*const\s+(\w+)\s*=\s*`/);
  if (m && /CSS|STYLE|Styles/.test(m[1])) {
    cur = { name: m[1], start: i + 1 };
    continue;
  }
  if (cur && /^\s*`\s*;?\s*$/.test(lines[i])) {
    cur.end = i + 1;
    blocks.push(cur);
    cur = null;
  }
}

let bad = 0;
for (const b of blocks) {
  const seg = lines.slice(b.start, b.end - 1).join("\n");
  // 去掉注释再数括号，注释里的 {} 不算
  const clean = seg.replace(/\/\*[\s\S]*?\*\//g, "");
  let depth = 0;
  let extra = 0;
  let firstOpen = 0;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === "{") { if (depth === 0) firstOpen = i; depth++; }
    else if (clean[i] === "}") { depth--; if (depth < 0) { extra++; depth = 0; } }
  }
  const ok = depth === 0 && extra === 0;
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "FAIL"} ${b.name} (行 ${b.start}-${b.end}): 未闭合 ${depth}, 多余闭括号 ${extra}`);
}
if (bad > 0) {
  console.log(`\n${bad} 个样式块括号不配平 —— 界面会异常，不要提交。`);
  process.exit(1);
}
console.log("\n所有样式块括号配平。");
