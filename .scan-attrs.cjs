// 扫描 data-dsh-* 属性：哪些被 JS 设置，哪些被 CSS 使用。
//
// 两个容易写错的地方：
//   ① CSS 选择器几乎都带值（html[data-dsh-glass="1"]），不能用「右括号紧跟」去匹配
//   ② dataset 的属性名是 dsh + 首字母大写（data-dsh-wall-video → dataset.dshWallVideo）
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.join(__dirname, "client.js"), "utf8");

const names = ["settle", "noanim", "offscreen", "resizing", "edge-settle", "glass", "wall", "skin", "perf", "palette", "glass-scheme", "edge", "wall-image", "wall-video"];

// data-dsh-wall-video → dshWallVideo
const toDataset = (s) => "dsh" + s.split("-").map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");

console.log("属性".padEnd(24) + "CSS 选择器   JS 设置");
console.log("-".repeat(52));
const dead = [];
for (const n of names) {
  const cssPattern = new RegExp("\\[data-dsh-" + n + "(?=[\\]=\"\\s])", "g");
  const jsPattern = new RegExp("dataset\\." + toDataset(n) + "\\b", "g");
  const css = (src.match(cssPattern) || []).length;
  const js = (src.match(jsPattern) || []).length;
  let flag = "";
  if (js > 0 && css === 0) { flag = "  ← 设置了但 CSS 没用"; dead.push(n); }
  else if (css > 0 && js === 0) { flag = "  ← CSS 用了但没人设置"; dead.push(n); }
  console.log(("data-dsh-" + n).padEnd(24) + String(css).padStart(8) + String(js).padStart(10) + flag);
}
console.log("");
console.log(dead.length ? "有问题: " + dead.join(", ") : "全部属性都有对应使用方");
