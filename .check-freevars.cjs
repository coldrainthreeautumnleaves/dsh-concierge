// 检查所有抽出来的组件的自由变量：有没有用了但既没在 props 里、也没在
// 组件内部声明、也不是模块级/内置的标识符。
//
// 这个脚本是修完 updatable 那次白屏后写的 —— 之前的扫描把模板字符串整个
// 抹掉了，连 ${updatable} 这样的真实表达式一起丢掉，所以漏了。
// 这次保留 ${...} 里的表达式。
//
// 用法：node .check-freevars.cjs
const fs = require("fs");
const path = require("path");
const p = path.join(__dirname, "client.js");
const src = fs.readFileSync(p, "utf8");
const lines = src.split("\n");

const components = [
  "NpmInstallCard", "FoldersCard", "TokenCard", "SourcesCard", "PluginsListCard",
  "SafeModeCard", "UpdateSettingsCard", "MaintenanceCard", "PendingUpdatesCard", "PaletteCard", "WallpaperEnginePanel", "TyperPanel", "LookPanel", "UpdateHero", "UninstallDialog", "ResetDialog",
];

// 模块级 / 全局内置的名字：这些不是 props 也不需要声明
const globals = new Set([
  "h", "React", "window", "document", "localStorage", "sessionStorage", "navigator",
  "console", "JSON", "Math", "Date", "Array", "Object", "String", "Number", "Boolean",
  "undefined", "null", "true", "false", "NaN", "Infinity", "Promise", "Set", "Map",
  "Error", "TypeError", "isFinite", "isNaN", "parseInt", "parseFloat", "encodeURIComponent",
  "decodeURIComponent", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
  "requestAnimationFrame", "cancelAnimationFrame", "fetch", "URL", "URLSearchParams",
  "Blob", "FileReader", "FormData", "Image", "WebSocket", "EventSource", "structuredClone",
  "AbortController", "performance", "queueMicrotask", "TextEncoder", "TextDecoder",
  "CSS", "getComputedStyle", "matchMedia", "Intl", "RegExp", "Symbol", "Proxy", "Reflect",
  // 模块级函数（client.js 顶层定义的）
  "settingRow", "switchControl", "renderRow", "ignoreMap", "setIgnore",
  "relativeTime", "messageOf", "error", "showToast", "locale", "activeLocale", "useLocaleRevision", "localizedText", "applyPalette", "scheduleLookSave", "applyLook", "lookUpdate", "dynamicWallpapersAllowed", "typer", "saveTyperPrefs", "typerUpdate", "FeaturePage", "look", "saveLookPrefs", "applyGrain", "scheduleFullLookApply", "PaletteCard", "LOOK_FONT_STEPS", "isGlassSkin", "applyTransparencyOnly", "applyWindowCorners", "applyWallpaper", "WallpaperEnginePanel", "transparency", "edgeGlass", "squareWindow", "brand", "palette", "wall", "wallDynamic", "phaseLabel", "autoLastSummary", "DESKTOP_UPDATES",
  "features", "featureOn", "featureUpdate", "featureListeners", "loadFeatures",
  "EXT_TABS", "BASE_TABS", "API", "NS", "CSS", "STYLE",
  // 常见属性名
  "className", "type", "value", "placeholder", "onChange", "onKeyDown", "onClick",
  "onMouseDown", "onBlur", "onFocus", "onSubmit", "onInput", "disabled", "checked",
  "key", "role", "aria-label", "aria-selected", "aria-hidden", "aria-busy", "aria-live",
  "href", "rel", "target", "_blank", "noreferrer", "id", "title", "style", "htmlFor",
  "tabIndex", "viewBox", "width", "height", "fill", "stroke", "d", "xmlns", "children",
  "section", "div", "span", "input", "button", "svg", "path", "label", "select", "option",
  "textarea", "form", "ul", "li", "p", "a", "img", "video", "canvas", "br", "hr",
  "onKeyUp", "onKeyPress", "autoFocus", "readOnly", "maxLength", "min", "max", "step",
  "pattern", "rows", "cols", "name", "for", "src", "alt", "poster", "loop", "muted",
  "autoPlay", "playsInline", "controls", "preload", "crossOrigin", "loading", "decoding",
  "data", "on", "off",
]);

const jsKeywords = new Set([
  "function", "const", "let", "var", "return", "if", "else", "for", "while", "of", "in",
  "new", "typeof", "instanceof", "delete", "void", "yield", "await", "async", "throw",
  "try", "catch", "finally", "switch", "case", "break", "continue", "default", "do",
  "this", "class", "extends", "super", "import", "export", "true", "false", "null",
  "undefined", "arguments", "debugger", "with",
]);

// 数组/字符串方法、属性名
const methods = new Set([
  "length", "map", "filter", "forEach", "some", "every", "find", "findIndex", "reduce",
  "includes", "indexOf", "lastIndexOf", "slice", "splice", "concat", "join", "split",
  "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "toFixed", "toString",
  "startsWith", "endsWith", "padStart", "padEnd", "replace", "replaceAll", "match", "test",
  "exec", "push", "pop", "shift", "unshift", "sort", "reverse", "keys", "values", "entries",
  "has", "get", "set", "add", "delete", "clear", "size", "assign", "freeze", "from",
  "isArray", "isFinite", "isNaN", "round", "floor", "ceil", "abs", "max", "min", "pow",
  "sqrt", "random", "now", "parse", "stringify", "hasOwnProperty", "call", "apply", "bind",
  "toLocaleString", "getTime", "getFullYear", "toISOString", "catch", "then", "finally",
]);

function stripStrings(s) {
  // 先去掉注释（// 行注释、/* */ 块注释），否则注释里的词会被当成标识符
  s = s.replace(/\/\*[\s\S]*?\*\//g, '');
  s = s.replace(/^\s*\/\/.*$/gm, '');
  // 去掉正则字面量（/.../flags）—— 里面的 $ 会被误认成标识符
  s = s.replace(/(?<![\w)\]}])\/(?:\\.|[^\/\\\n])+\/[gimsuy]*/g, ' ');
  // 普通字符串 → ''
  s = s.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');
  // 模板字符串 → 只保留 ${...} 里的表达式
  s = s.replace(/`(?:[^`\\]|\\.)*`/g, (m) => {
    const exprs = [];
    const re = /\$\{([^}]+)\}/g;
    let mm;
    while ((mm = re.exec(m)) !== null) exprs.push(mm[1]);
    return " " + exprs.join(" ") + " ";
  });
  return s;
}

let totalProblems = 0;

for (const name of components) {
  let n = -1, e = -1, depth = 0, started = false;
  for (let i = 0; i < lines.length; i++) {
    if (new RegExp("^function " + name + "\\b").test(lines[i].trim())) { n = i; break; }
  }
  if (n < 0) { console.log("  (找不到 " + name + "，跳过)"); continue; }
  for (let i = n; i < n + 1500; i++) {
    for (const c of lines[i]) { if (c === "{") { depth++; started = true; } else if (c === "}") depth--; }
    if (started && depth <= 0) { e = i; break; }
  }
  if (e < 0) { console.log("  (找不到 " + name + " 的结尾)"); continue; }

  const body = lines.slice(n, e + 1).join("\n");
  const pm = body.match(/const \{([\s\S]*?)\} = props/);
  const props = pm ? pm[1].split(",").map(s => s.trim().split(":")[0].trim()).filter(Boolean) : [];

  let s2 = stripStrings(body);
  // 对象字面量的 key 不是变量引用：`{ padding: ... }` 里的 padding
  s2 = s2.replace(/([{,])\s*([A-Za-z_$][\w$]*)\s*:/g, "$1 ");
  const ids = new Set();
  for (const mm of s2.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)/g)) { if (mm[1] !== String.fromCharCode(36)) ids.add(mm[1]); }

  const declared = new Set(["props", name, ...props]);
  for (const mm of s2.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) declared.add(mm[1]);
  // (a, b) => 形式
  for (const mm of s2.matchAll(/\(([^()]*)\)\s*=>/g)) {
    for (const part of mm[1].split(",")) {
      const x = part.trim().replace(/=.*/, "").trim();
      if (/^[A-Za-z_$][\w$]*$/.test(x)) declared.add(x);
    }
  }
  // 单参数 x => 形式（但不能把 `x ? a : b` 误判）
  for (const mm of s2.matchAll(/([A-Za-z_$][\w$]*)\s*=>/g)) declared.add(mm[1]);
  // for (const x of y) / .map(x => ...) 已经覆盖

  const unknown = [...ids].filter(x =>
    !declared.has(x) && !globals.has(x) && !jsKeywords.has(x) && !methods.has(x)
  );

  console.log(name.padEnd(18) + "props=" + String(props.length).padEnd(3) +
    (unknown.length ? "未声明: " + unknown.join(", ") : "✓"));
  if (unknown.length) totalProblems += unknown.length;
}

console.log("");
console.log(totalProblems ? "有问题，共 " + totalProblems + " 个未声明标识符" : "全部通过");
process.exit(totalProblems ? 1 : 0);
