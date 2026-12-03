// Builds app/dark-auto.css: the dark-theme version of every light colour written directly in the app's
// stylesheets (colours that come from the theme variables are switched in app/dark.css instead).
// Run after changing colours in a stylesheet:  node scripts/build-dark-css.cjs
const fs = require("fs");
const path = require("path");

const APP = path.join(__dirname, "..", "app");
const SOURCES = ["globals.css", "workspace.css", "chat-bubbles.css", "refinements.css"];
const SCOPE = 'html[data-theme="dark"]';

// ---- colours -------------------------------------------------------------------------------------
const hexToRgb = (hex) => {
  let h = hex.slice(1);
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (h.length === 8) h = h.slice(0, 6);
  if (h.length !== 6) return null;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
};
const rgbToHsl = ([r, g, b]) => {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min, s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
};
const hsl = (h, s, l) => `hsl(${Math.round(h)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`;
const parse = (token) => {
  if (token.startsWith("#")) { const rgb = hexToRgb(token); return rgb && { hsl: rgbToHsl(rgb), a: 1, chroma: Math.max(...rgb) - Math.min(...rgb) }; }
  const m = token.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/);
  if (!m) return null;
  const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  const rgb = [m[1], m[2], m[3]].map((v) => v / 255);
  return { hsl: rgbToHsl(rgb), a, chroma: Math.max(...rgb) - Math.min(...rgb) };
};

// role: "bg" (surfaces), "border", "text"
function darkColor(token, role) {
  const c = parse(token);
  if (!c) return null;
  const [h, s, l] = c.hsl;
  if (role === "text") {
    if (l >= 0.6) return null;                       // already light text (e.g. white on a coloured button)
    if (c.chroma < 0.12) return "var(--ink-2)";
    return hsl(h, Math.min(s, 0.85), Math.min(0.8, Math.max(0.68, 1 - l)));
  }
  // Translucent colours already read well on dark surfaces.
  if (c.a < 1) return null;
  const neutral = c.chroma < 0.08;
  if (role === "border") {
    if (l < 0.55) return null;
    return neutral ? "var(--line)" : hsl(h, Math.min(s, 0.4), 0.3);
  }
  // Backgrounds: light ones become dark surfaces; strong colours (buttons, badges) stay.
  if (l < 0.8) return null;
  if (neutral) return l > 0.985 ? "var(--card)" : "var(--card-2)";
  return hsl(h, Math.min(s, 0.42), 0.17);
}

const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g;
const roleOf = (prop) => {
  if (/^(background|background-color|background-image)$/.test(prop)) return "bg";
  if (/^(border|border-(top|right|bottom|left)|border-color|border-(top|right|bottom|left)-color|outline|outline-color)$/.test(prop)) return "border";
  if (/^(color|fill|stroke|caret-color|text-decoration-color|-webkit-text-fill-color)$/.test(prop)) return "text";
  return null;
};
function convertDeclaration(decl) {
  const i = decl.indexOf(":");
  if (i < 0) return null;
  const prop = decl.slice(0, i).trim().toLowerCase(), value = decl.slice(i + 1).trim();
  const role = roleOf(prop);
  if (!role || /var\(--/.test(value) && !COLOR_RE.test(value)) return null;
  COLOR_RE.lastIndex = 0;
  let changed = false;
  const next = value.replace(COLOR_RE, (token) => {
    const dark = darkColor(token, role);
    if (!dark) return token;
    changed = true;
    return dark;
  });
  return changed ? `${prop}:${next}` : null;
}

// ---- a small CSS reader: rules, @media / @supports blocks; @keyframes and @font-face are skipped ---
function stripComments(css) { return css.replace(/\/\*[\s\S]*?\*\//g, ""); }
function blocks(css) {
  const out = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open < 0) break;
    const head = css.slice(i, open).trim();
    let depth = 1, j = open + 1;
    while (j < css.length && depth) { if (css[j] === "{") depth++; else if (css[j] === "}") depth--; j++; }
    out.push({ head, body: css.slice(open + 1, j - 1) });
    i = j;
  }
  return out;
}
const splitTop = (text, sep) => {
  const parts = []; let depth = 0, cur = "", quote = "";
  for (const ch of text) {
    if (quote) { cur += ch; if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === sep && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
};
const scopeSelector = (sel) => {
  if (/^:root\b/.test(sel)) return null;
  if (/^html\b/.test(sel)) return sel.replace(/^html/, SCOPE);
  return `${SCOPE} ${sel}`;
};
function convert(css) {
  const out = [];
  for (const { head, body } of blocks(css)) {
    if (/^@(keyframes|-webkit-keyframes|font-face|page|import|charset)/.test(head)) continue;
    if (/^@(media|supports|container)/.test(head)) {
      const inner = convert(body);
      if (inner.trim()) out.push(`${head}{\n${inner}}`);
      continue;
    }
    const decls = splitTop(body, ";").map(convertDeclaration).filter(Boolean);
    if (!decls.length) continue;
    const selectors = splitTop(head, ",").map(scopeSelector).filter(Boolean);
    if (!selectors.length) continue;
    out.push(`${selectors.join(",")}{${decls.join(";")}}`);
  }
  return out.join("\n") + "\n";
}

let result = "/* Generated by scripts/build-dark-css.cjs: do not edit by hand. */\n";
for (const file of SOURCES) result += `/* ${file} */\n` + convert(stripComments(fs.readFileSync(path.join(APP, file), "utf8")));
fs.writeFileSync(path.join(APP, "dark-auto.css"), result);
console.log(`app/dark-auto.css: ${result.split("\n").length} lines`);
