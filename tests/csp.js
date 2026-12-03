// Content-Security-Policy (CSP) der App als Meta-Tag (Pentest 2026-12, B7-2).
// GitHub Pages kann keine Header setzen, deshalb steht die Regel im <head>.
// Inline-Skript und Inline-Styles sind per SHA-256 freigegeben. Nach JEDER
// Aenderung an index.html die Pruefsummen neu eintragen:
//     node tests/csp.js --schreiben
// tests/csp.test.js schlaegt fehl, wenn sie nicht mehr passen (dann laedt die App nicht!).
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SUPABASE = "egrttdarpmqhczntsqzh.supabase.co";
const TURNSTILE = "https://challenges.cloudflare.com";
const META_RE = /<meta http-equiv="Content-Security-Policy" content="[^"]*">/;

function sha(text) {
  return "'sha256-" + crypto.createHash("sha256").update(text, "utf8").digest("base64") + "'";
}

// Inhalte aller Inline-<script> (ohne src) und <style>-Bloecke, LF-normalisiert
function inlineTeile(html) {
  const h = html.replace(/\r\n/g, "\n");
  const skripte = [], stile = [];
  for (const m of h.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
    if (m[1] && /\ssrc=/.test(m[1])) continue;
    skripte.push(m[2]);
  }
  for (const m of h.matchAll(/<style(\s[^>]*)?>([\s\S]*?)<\/style>/g)) stile.push(m[2]);
  return { skripte, stile };
}

function cspText(html) {
  const t = inlineTeile(html);
  return [
    "default-src 'none'",
    "script-src 'self' " + t.skripte.map(sha).join(" ") + " " + TURNSTILE,
    "style-src 'self' " + t.stile.map(sha).join(" "),
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' https://" + SUPABASE + " wss://" + SUPABASE,
    "frame-src " + TURNSTILE,
    "worker-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'"
  ].join("; ");
}

function metaTag(html) {
  return '<meta http-equiv="Content-Security-Policy" content="' + cspText(html) + '">';
}

// Setzt bzw. erneuert den Meta-Tag (direkt nach <meta charset>)
function eintragen(html) {
  const ohne = html.replace(META_RE, "@@CSP@@");
  const basis = ohne.includes("@@CSP@@") ? ohne : ohne.replace(/(<meta charset="utf-8">\r?\n)/, "$1@@CSP@@\n");
  if (!basis.includes("@@CSP@@")) throw new Error("<meta charset> nicht gefunden");
  return basis.replace("@@CSP@@", metaTag(basis.replace("@@CSP@@", "")));
}

function aktuellerTag(html) {
  const m = html.match(META_RE);
  return m ? m[0] : null;
}

module.exports = { cspText, metaTag, eintragen, aktuellerTag, inlineTeile };

if (require.main === module && process.argv.includes("--schreiben")) {
  const datei = path.join(__dirname, "..", "index.html");
  const alt = fs.readFileSync(datei, "utf8");
  const neu = eintragen(alt);
  if (neu !== alt) { fs.writeFileSync(datei, neu, "utf8"); console.log("CSP in index.html aktualisiert."); }
  else console.log("CSP war schon aktuell.");
}
