// Dunkelmodus-Waechter (2026-12-18): Farben stehen nur als Tokens im :root von index.html.
// Prueft: keine festen Farben (#hex) in den <style>-Bloecken ausserhalb der Token-Definitionen,
// jedes benutzte Farb-Token ist hell definiert, jedes nicht feste Token hat einen Dunkel-Wert,
// kein JS setzt feste Farben per el.style, Meta-Tags fuer hell/dunkel vorhanden.
// Leitfaden: lokal-werkzeuge/DUNKELMODUS.md
"use strict";
const fs = require("fs");
const path = require("path");
const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8").replace(/\r\n/g, "\n");

let fehler = 0, ok = 0;
function pruefe(name, bedingung, info) {
  if (bedingung) { ok++; return; }
  fehler++; console.log("FEHLER: " + name + (info ? "\n  " + info : ""));
}

const FEST = new Set(["gruen", "gruen-dunkel", "gruen-hover", "gruen-fokus", "gruen-schatten", "grau", "grau-tief", "weiss", "rot-knopf", "warn", "radius"]);

const stile = [...html.matchAll(/<style(\s[^>]*)?>([\s\S]*?)<\/style>/g)].map((m) => m[2]);
pruefe("zwei Style-Bloecke", stile.length === 2, "gefunden: " + stile.length);
const alles = stile.join("\n");

// Token-Definitionen hell (erstes :root{...}) und dunkel (:root:not([data-thema="hell"]){...} in der Media-Query)
const hellM = alles.match(/:root\{([^}]*)\}/);
const dunkelM = alles.match(/@media \(prefers-color-scheme: dark\)\{\s*:root:not\(\[data-thema="hell"\]\)\{([^}]*)\}/);
pruefe("helle Tokens vorhanden", !!hellM);
pruefe("dunkle Tokens vorhanden", !!dunkelM);
const namen = (t) => new Set([...(t || "").matchAll(/--([a-z0-9-]+)\s*:/g)].map((m) => m[1]));
const hell = namen(hellM && hellM[1]), dunkel = namen(dunkelM && dunkelM[1]);

for (const n of hell) {
  if (FEST.has(n)) { pruefe("festes Token --" + n + " nicht dunkel ueberschrieben", !dunkel.has(n)); continue; }
  pruefe("Token --" + n + " hat Dunkel-Wert", dunkel.has(n));
}
for (const n of dunkel) pruefe("Dunkel-Token --" + n + " auch hell definiert", hell.has(n));

// Feste Farben ausserhalb der Token-Bloecke
let rest = alles.replace(hellM ? hellM[0] : "", "").replace(dunkelM ? dunkelM[0] : "", "");
rest = rest.replace(/\/\*[\s\S]*?\*\//g, "")          // Kommentare
           .replace(/\[[^\]]*\]/g, "")                // Attribut-Selektoren wie [fill="#4D4D4D"]
           .replace(/url\("[^"]*"\)/g, "");           // eingebettete Bilder
const hex = rest.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
pruefe("keine festen #Farben ausserhalb der Tokens", hex.length === 0, hex.slice(0, 10).join(" "));
const benannt = rest.match(/(?:color|background(?:-color)?|border(?:-[a-z]+)?|fill|stroke)\s*:[^;{}]*\b(white|black)\b/gi) || [];
pruefe("keine Farbnamen white/black", benannt.length === 0, benannt.slice(0, 5).join(" | "));

// Benutzte Tokens muessen hell definiert sein
const benutzt = new Set([...alles.matchAll(/var\(--([a-z0-9-]+)\)/g)].map((m) => m[1]));
for (const n of benutzt) pruefe("benutztes Token --" + n + " ist definiert", hell.has(n));

// JS: keine festen Farben per el.style
const skript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
const jsFarbe = skript.match(/\.style\.(?:color|background(?:Color)?|border(?:Color)?|fill|stroke)\s*=\s*["'`](?:#|rgb|white|black)/g) || [];
pruefe("JS setzt keine festen Farben per el.style", jsFarbe.length === 0, jsFarbe.join(" | "));

// Kopf
pruefe("color-scheme light dark", /<meta name="color-scheme" content="light dark">/.test(html));
pruefe("theme-color fuer dunkel", /<meta name="theme-color" media="\(prefers-color-scheme: dark\)" content="#[0-9a-f]{6}">/i.test(html));
// Logo im Dunkeln: helles Logo aus, Wortmarke (gruenes Z + helle Schrift) an; Z-Bild vorhanden (Entscheidung Max 2026-12-18)
pruefe("Dunkel: helles Logo ausgeblendet", /:root:not\(\[data-thema="hell"\]\) \.marke img\.logo-hell\{display:none/.test(alles));
pruefe("Dunkel: Wortmarke eingeblendet", /:root:not\(\[data-thema="hell"\]\) \.marke \.logo-dunkel\{display:block/.test(alles));
pruefe("Hell: Wortmarke versteckt", /\.logo-dunkel\{display:none/.test(alles));
pruefe("Z-Bild fuer Wortmarke vorhanden", /const LOGO_Z_DATEN = "data:image\/png;base64,/.test(html));
pruefe("markeAufbauen baut Wortmarke", /el\("span", "logo-dunkel"\)/.test(html) && /bild\.className = "logo-hell"/.test(html));

if (fehler) { console.log(fehler + " Fehler, " + ok + " bestanden"); process.exit(1); }
console.log(ok + " Farb-Pruefungen bestanden");
