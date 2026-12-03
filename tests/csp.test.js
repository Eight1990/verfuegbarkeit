// Prueft die Content-Security-Policy in index.html (Pentest 2026-12, B7-2).
// Schlaegt fehl, wenn die Pruefsummen nicht mehr zum Inhalt passen:
// dann `node tests/csp.js --schreiben` ausfuehren.
"use strict";
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const CSP = require("./csp.js");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
let n = 0;
function pruefe(name, fn) { fn(); n++; console.log("ok - " + name); }

const tag = CSP.aktuellerTag(html);
pruefe("CSP-Meta-Tag vorhanden", () => assert.ok(tag, "kein CSP-Meta-Tag in index.html"));
pruefe("CSP-Meta-Tag passt zum Inhalt (sonst: node tests/csp.js --schreiben)",
  () => assert.strictEqual(tag, CSP.metaTag(html)));
pruefe("CSP steht vor dem ersten <style> und <script>", () => {
  const i = html.indexOf(tag);
  assert.ok(i >= 0 && i < html.indexOf("<style") && i < html.indexOf("<script"));
});
const teile = CSP.inlineTeile(html);
pruefe("genau 1 Inline-Skript und 2 Style-Bloecke", () => {
  assert.strictEqual(teile.skripte.length, 1);
  assert.strictEqual(teile.stile.length, 2);
});
pruefe("kein unsafe-inline, kein unsafe-eval", () => assert.ok(!/unsafe-/.test(tag)));
pruefe("keine style-Attribute und keine on...-Handler im HTML", () => {
  const ohneSkript = html.replace(/<script[\s\S]*?<\/script>/g, "");
  assert.ok(!/\sstyle="/.test(ohneSkript), "style-Attribut gefunden");
  assert.ok(!/\son[a-z]+="/.test(ohneSkript), "on...-Handler gefunden");
});
pruefe("kein javascript:-Link", () => assert.ok(!/href="javascript:/i.test(html)));
console.log(n + " CSP-Pruefungen bestanden");
