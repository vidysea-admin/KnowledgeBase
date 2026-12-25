// D-266 R1 / D-268: runs sb_join_register.FILL_CLICK_JS against a local HTML fixture in jsdom (no browser, no network).
// One page per process. stdin lines: first {html, url}; then {script, instructions, action} -> {result, posted, clicks}
// or {sleep: seconds} -> advances a virtual clock that drives the page's setTimeout/setInterval (so settle waits are instant).
import readline from "node:readline";
import { createRequire } from "node:module";
const requireWeb = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { JSDOM } = requireWeb("jsdom");
let now = 0, seq = 0, clicks = 0, window;
const timers = new Map();
const advance = ms => {
  const target = now + ms;
  for (;;) {
    let next; for (const [id, t] of timers) if (t.at <= target && (!next || t.at < next[1].at)) next = [id, t];
    if (!next) break;
    now = next[1].at; timers.delete(next[0]);
    try { next[1].fn(); } catch { /* a page script error is the page's own */ }
  }
  now = target;
};
function install(win) {
  win.setTimeout = (fn, ms = 0, ...a) => { const id = ++seq; timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn: () => fn(...a) }); return id; };
  win.setInterval = (fn, ms = 0, ...a) => {
    const id = ++seq, every = Math.max(1, Number(ms) || 0);
    const arm = () => timers.set(id, { at: now + every, fn: () => { arm(); fn(...a); } });
    arm(); return id;
  };
  win.clearTimeout = win.clearInterval = id => { timers.delete(id); };
  // jsdom has no layout: an element is laid out unless display:none/hidden (checked by the script itself); a fixture
  // gives an element a box with data-rect="x,y,w,h", every other element sits at 0,0 100x20 (inside the viewport).
  win.Element.prototype.getClientRects = function () { return [{ width: 1, height: 1 }]; };
  win.Element.prototype.getBoundingClientRect = function () {
    const [x, y, w, h] = (this.getAttribute("data-rect") ?? "0,0,100,20").split(",").map(Number);
    return { x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h };
  };
  // Like a browser's innerText: block elements and <br> break lines (adjacent blocks never glue), and hidden subtrees and
  // script/style are left out.
  const BLOCK = new Set(["P", "DIV", "LI", "TD", "TH", "TR", "TABLE", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "SECTION",
    "HEADER", "FOOTER", "MAIN", "ASIDE", "FORM", "FIELDSET", "LEGEND", "ARTICLE", "NAV"]);
  const walk = n => {
    if (n.nodeType === 3) return n.data;
    if (n.nodeType !== 1 || n.tagName === "SCRIPT" || n.tagName === "STYLE") return "";
    if (n.tagName === "BR") return "\n";
    const style = win.getComputedStyle(n);
    if (n.hidden || style.display === "none" || style.visibility === "hidden") return "";
    const inner = [...n.childNodes].map(walk).join("");
    return BLOCK.has(n.tagName) ? `\n${inner}\n` : inner;
  };
  Object.defineProperty(win.HTMLElement.prototype, "innerText", { get() { return walk(this); } });
  const click = win.HTMLElement.prototype.click;
  win.HTMLElement.prototype.click = function () { clicks++; return click.call(this); };
}
const reply = value => process.stdout.write(JSON.stringify(value) + "\n");
for await (const line of readline.createInterface({ input: process.stdin })) {
  const input = JSON.parse(line);
  if (!window) {
    window = new JSDOM(input.html, { url: input.url, runScripts: "dangerously", pretendToBeVisual: true, beforeParse: install }).window;
    reply({ ok: true });
  } else if (input.sleep !== undefined) { advance(input.sleep * 1000); reply({ ok: true }); }
  else {
    let result = null;
    try { result = JSON.parse(JSON.stringify(new window.Function(input.script).call(window, input.instructions, input.action) ?? null)); }
    catch (error) { result = { harnessError: String(error && error.message) }; }
    reply({ result, posted: window.__posted ?? null, clicks });
  }
}
