// 前后端路径一致性检查。
//
// 为什么需要：前端所有提示词/生图请求都走 promptsApi()，而它会自动在路径前
// 拼 /dsh-concierge/prompts。后端注册路由时如果漏了那一段 /prompts，
// 请求就打到不存在的路径，服务器回 405，前端 data 解析失败再退化成一句
// 「HTTP 405」—— 完全看不出真正的原因。
//
// 这个坑踩过两次（一次是 prompt 相关，一次是生图），所以做成脚本。
//
// 注意：只核对「静态、精确」的路径。带查询串、动态段（/versions?name=）
// 或者走 hand-coded 分发（rest === '/versions'）的不在此列 ——
// 那些由运行时自己匹配，硬套正则只会制造假阳性。
const fs = require("fs");
const path = require("path");

const dir = __dirname;
const backend = fs.readFileSync(path.join(dir, "index.js"), "utf8");
const client = fs.readFileSync(path.join(dir, "client.js"), "utf8");

// 后端精确注册的路由
const backendPaths = new Set(
  [...backend.matchAll(/path: `\$\{ROUTE\}([^`]*)`/g)].map((m) => m[1]),
);
// 走 ctx.webServer.register 但 path 直接写 ROUTE 的根路由
if (/path: ROUTE[,)]/.test(backend)) backendPaths.add("");

// 后端还有一套手写的 rest 分发（handle 函数里 if rest === '/xxx'）
const restPaths = new Set(
  [...backend.matchAll(/rest === '([^']*)'/g)].map((m) => m[1]),
);

function known(p) {
  if (backendPaths.has(p)) return true;
  if (restPaths.has(p)) return true;
  // 动态段：/versions?name=x 这类，取问号前
  const base = p.split("?")[0]
  if (backendPaths.has(base) || restPaths.has(base)) return true
  // 路径里带模板拼接的（/versions/${name}），只要前缀匹配到某条动态路由就算
  return false
}

// 前端通过 promptsApi 调用的路径
const clientPaths = [...new Set(
  [...client.matchAll(/promptsApi\('([^'?]*)/g)].map((m) => "/prompts" + m[1]),
)];

// 前端直接 fetch 的路径。
// 排除 /prompts —— 那是 promptsApi 内部的前缀片段（`${API}/prompts${path}`），
// 不是一次真实调用；真实路径已经在上面按 promptsApi(...) 的参数核对过了。
const directPaths = [...new Set(
  [...client.matchAll(/fetch\(`\$\{API\}([^`$]*)/g)].map((m) => m[1] || ""),
)].filter((p) => p !== "/prompts");

let bad = 0;
console.log("=== promptsApi 调用 ===");
for (const p of clientPaths) {
  const ok = known(p);
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "FAIL"} ${p}`);
}

console.log("\n=== 直接 fetch 调用 ===");
for (const p of directPaths) {
  const ok = known(p);
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "FAIL"} ${p || "(根)"}`);
}

console.log(`\n后端精确路由 ${backendPaths.size} 条 + 手写分发 ${restPaths.size} 条。`);
if (bad > 0) {
  console.log(`${bad} 条路径对不上 —— 请求会 405，先修这个再谈功能。`);
  process.exit(1);
}
console.log("前后端路径全部匹配。");
