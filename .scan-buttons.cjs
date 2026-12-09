// 扫描按钮：找「点了会发请求但没做防重复」的。
//
// 判据：onClick 里直接调了 async 函数，但按钮本身没有 disabled 绑定。
// 这类按钮连点两次会发两次请求（比如连点两次「检查」会打两次 GitHub API）。
const fs = require("fs");
const path = require("path");
const lines = fs.readFileSync(path.join(__dirname, "client.js"), "utf8").split("\n");

// 已知的 async 函数名（声明为 const xxx = React.useCallback(async 或 async function xxx）
const asyncFns = new Set();
for (const l of lines) {
  let m = l.match(/const (\w+) = React\.useCallback\(async/);
  if (m) asyncFns.add(m[1]);
  m = l.match(/async function (\w+)/);
  if (m) asyncFns.add(m[1]);
}
console.log("async 函数 (" + asyncFns.size + "): " + [...asyncFns].slice(0, 20).join(", "));
console.log("");

const risky = [];
for (let i = 0; i < lines.length; i++) {
  if (!/h\('button'/.test(lines[i])) continue;
  // 往后找 14 行内的 onClick 和 disabled
  let onClickBody = "", hasDisabled = false, label = "";
  let j = i;
  for (; j < i + 16 && j < lines.length; j++) {
    const t = lines[j];
    if (/disabled:/.test(t)) hasDisabled = true;
    const lm = t.match(/\bt\('(\w+)'\)/);
    if (!label && lm) label = lm[1];
    const om = t.match(/onClick:\s*([^,}]+)/);
    if (om) onClickBody = om[1].trim();
  }
  if (!onClickBody) continue;
  // onClick 里直接引用了某个 async 函数名
  const called = [...asyncFns].filter((fn) => new RegExp("\\b" + fn + "\\b").test(onClickBody));
  if (called.length && !hasDisabled) {
    risky.push({ line: i + 1, label: label || "(无标签)", called: called.join(",") });
  }
}

console.log("=== 调 async 但没绑 disabled 的按钮 (" + risky.length + ") ===");
for (const r of risky) console.log("  L" + r.line + "  " + r.label.padEnd(22) + " -> " + r.called);
