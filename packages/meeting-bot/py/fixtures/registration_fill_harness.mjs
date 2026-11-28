// D-266 R1: runs sb_join_register.FILL_CLICK_JS against a local HTML fixture in jsdom (no browser, no network).
// stdin: {script, instructions, actions, html}; stdout: {results, posted, clicks}. Each call replays every action from a fresh page.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(new URL("../../../../apps/web/package.json", import.meta.url));
const { JSDOM } = require("jsdom");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const dom = new JSDOM(input.html, { url: input.instructions.url, runScripts: "dangerously", pretendToBeVisual: true });
const { window } = dom;
// jsdom has no layout: an element is laid out unless display:none/hidden (checked by the script itself).
window.Element.prototype.getClientRects = function () { return [{ width: 1, height: 1 }]; };
Object.defineProperty(window.HTMLElement.prototype, "innerText", { get() {
  const copy = this.cloneNode(true); copy.querySelectorAll("script,style").forEach(n => n.remove()); return copy.textContent;
} });
let clicks = 0; const click = window.HTMLElement.prototype.click;
window.HTMLElement.prototype.click = function () { clicks++; return click.call(this); };
const fn = new window.Function(input.script);
const results = input.actions.map(action => JSON.parse(JSON.stringify(fn.call(window, input.instructions, action) ?? null)));
process.stdout.write(JSON.stringify({ results, posted: window.__posted ?? null, clicks }));
