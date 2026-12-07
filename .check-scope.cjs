// 跨组件作用域引用检查。
//
// 为什么需要：client.js 是单文件 bundle，所有组件都写在同一个文件里，
// 但各自是独立函数作用域。在 A 组件里定义的局部函数，B 组件里引用不会报
// 语法错，跑起来才 ReferenceError，整页白屏。
// 2026-12-07 就在外观页引用了提示词面板内部的 noticeNode，外观页直接崩。
//
// 做法：找出几个已知的「局部辅助函数」定义在哪个组件里，
// 再看它们有没有出现在别的组件范围内。
const fs = require("fs");
const path = require("path");

const file = process.argv[2] || path.join(__dirname, "client.js");
const lines = fs.readFileSync(file, "utf8").split("\n");

// 组件边界：顶层 function XXX( 或 const XXX = (...) => 且缩进为 4
const components = [];
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^    function (\w+)\(/);
  if (m) components.push({ name: m[1], start: i + 1 });
}
for (let i = 0; i < components.length; i++) {
  components[i].end = i + 1 < components.length ? components[i].start : lines.length;
}

function ownerOf(lineNo) {
  let cur = null;
  for (const c of components) if (lineNo >= c.start) cur = c;
  return cur ? cur.name : "(顶层)";
}

// 找所有 `const xxx = ...` 形式的局部辅助函数
const locals = [];
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(/^      const (\w+) = (?:\(|\w+ =>)/);
  if (m && /noticeNode|promptsApi|promptsErrorText|promptsPreview|promptsBytes|renderKindCard|pcard/.test(m[1])) {
    locals.push({ name: m[1], line: i + 1, owner: ownerOf(i + 1) });
  }
}

let bad = 0;
for (const loc of locals) {
  for (let i = 0; i < lines.length; i++) {
    if (i + 1 === loc.line) continue;
    if (!new RegExp("\\b" + loc.name + "\\s*\\(").test(lines[i])) continue;
    const owner = ownerOf(i + 1);
    if (owner !== loc.owner && owner !== "(顶层)") {
      console.log(`FAIL ${loc.name} 定义在 ${loc.owner}（行 ${loc.line}），却被 ${owner}（行 ${i + 1}）引用`);
      bad++;
    }
  }
}

if (bad > 0) {
  console.log(`\n${bad} 处跨组件引用 —— 运行时会 ReferenceError。`);
  process.exit(1);
}
console.log(`作用域检查通过（${locals.length} 个局部辅助函数，无跨组件引用）。`);
