"use strict";
// Aufruf: node tests/pwa.test.js
// Prueft die installierbare App (PWA): Manifest, Icons, Service Worker (nur eigene Dateien,
// nie Supabase), Installations-Karte (Android-Knopf, iPhone-Anleitung) und die Texte in 12 Sprachen.
// Nur erfundene Daten, keine Verbindung nach aussen.
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.join(__dirname, "..");
let ok = 0, fehler = 0;
function pruefe(name, bedingung, info) {
  if (bedingung) { ok++; console.log("ok   " + name); }
  else { fehler++; console.error("FAIL " + name + (info !== undefined ? "  -> " + JSON.stringify(info) : "")); }
}

// ---------- 1. Manifest ----------
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.webmanifest"), "utf8"));
pruefe("Manifest: start_url und scope relativ (./ = /verfuegbarkeit/)", manifest.start_url === "./" && manifest.scope === "./");
pruefe("Manifest: display standalone", manifest.display === "standalone");
pruefe("Manifest: Name unter dem Icon = ZiG Minijob", manifest.short_name === "ZiG Minijob");
pruefe("Manifest: Farben gesetzt", /^#[0-9a-f]{6}$/i.test(manifest.theme_color) && /^#[0-9a-f]{6}$/i.test(manifest.background_color));

function pngGroesse(datei) {
  const b = fs.readFileSync(datei);
  if (b.readUInt32BE(0) !== 0x89504e47) return null;
  return b.readUInt32BE(16) + "x" + b.readUInt32BE(20);
}
const zwecke = new Set();
for (const icon of manifest.icons) {
  const datei = path.join(root, icon.src);
  pruefe("Icon vorhanden: " + icon.src, fs.existsSync(datei));
  if (fs.existsSync(datei)) pruefe("Icon-Groesse stimmt: " + icon.src, pngGroesse(datei) === icon.sizes, pngGroesse(datei));
  zwecke.add(icon.purpose + ":" + icon.sizes);
}
pruefe("Icons 192 und 512 (any) + 512 maskable", zwecke.has("any:192x192") && zwecke.has("any:512x512") && zwecke.has("maskable:512x512"));
pruefe("apple-touch-icon 180x180", pngGroesse(path.join(root, "icons", "apple-touch-icon.png")) === "180x180");

// ---------- 2. index.html <head> ----------
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const kopf = html.slice(0, html.indexOf("</head>"));
pruefe("index.html verlinkt das Manifest", kopf.includes('<link rel="manifest" href="manifest.webmanifest">'));
pruefe("index.html verlinkt apple-touch-icon", kopf.includes('<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">'));
pruefe("index.html hat theme-color", /<meta name="theme-color" content="#[0-9a-f]{6}">/i.test(kopf));
pruefe("index.html meldet sw.js mit Scope ./ an", html.includes('navigator.serviceWorker.register("sw.js", { scope: "./" })'));

// ---------- 3. Service Worker ----------
const sw = require(path.join(root, "sw.js"));
const URSPRUNG = "https://eight1990.github.io", SCOPE = "/verfuegbarkeit/";
const S = (m, u) => sw.strategie(m, u, URSPRUNG, SCOPE);
pruefe("SW: index.html network-first", S("GET", URSPRUNG + "/verfuegbarkeit/index.html") === "netz-zuerst");
pruefe("SW: Startseite mit ?ziel network-first", S("GET", URSPRUNG + "/verfuegbarkeit/?ziel=verf") === "netz-zuerst");
pruefe("SW: tresor.js network-first", S("GET", URSPRUNG + "/verfuegbarkeit/tresor.js") === "netz-zuerst");
pruefe("SW: Supabase REST nie angefasst", S("GET", "https://egrttdarpmqhczntsqzh.supabase.co/rest/v1/weeks?select=*") === "vorbei");
pruefe("SW: Supabase Auth nie angefasst", S("POST", "https://egrttdarpmqhczntsqzh.supabase.co/auth/v1/token") === "vorbei");
pruefe("SW: Edge Function nie angefasst", S("POST", "https://egrttdarpmqhczntsqzh.supabase.co/functions/v1/mitarbeiter-verwalten") === "vorbei");
pruefe("SW: POST an eigene Adresse vorbei", S("POST", URSPRUNG + "/verfuegbarkeit/index.html") === "vorbei");
pruefe("SW: andere Seite auf github.io vorbei", S("GET", URSPRUNG + "/anderes-projekt/index.html") === "vorbei");
pruefe("SW: kaputte Adresse vorbei", S("GET", "::kein-url::") === "vorbei");
pruefe("SW: Cache-Schluessel ohne ?ziel", sw.cacheSchluessel(URSPRUNG + "/verfuegbarkeit/?ziel=boerse#x") === URSPRUNG + "/verfuegbarkeit/");
const swText = fs.readFileSync(path.join(root, "sw.js"), "utf8");
pruefe("SW: kein Vorab-Cache (addAll) von Dateien", !/addAll\s*\(/.test(swText));
pruefe("SW: kennt kein Supabase", !/supabase/i.test(swText.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")));

// Worker echt im nachgebauten Browser laufen lassen: fetch-Ereignisse fuer Supabase duerfen nicht beantwortet werden.
const swSpur = { gezeigt: null, geoeffnet: null, nachricht: null, fenster: [] };
function workerLaden() {
  const handler = {};
  const kontext = {
    self: { location: { origin: URSPRUNG, href: URSPRUNG + "/verfuegbarkeit/sw.js" },
            registration: { scope: URSPRUNG + "/verfuegbarkeit/",
                            showNotification: (t, o) => { swSpur.gezeigt = [t, o]; return Promise.resolve(); } },
            addEventListener: (n, f) => { handler[n] = f; }, skipWaiting: () => {},
            clients: { claim: () => Promise.resolve(), matchAll: () => Promise.resolve(swSpur.fenster),
                       openWindow: (u) => { swSpur.geoeffnet = u; return Promise.resolve(); } } },
    caches: { keys: () => Promise.resolve([]), open: () => Promise.resolve({ put: () => Promise.resolve(), match: () => Promise.resolve(undefined) }) },
    fetch: () => Promise.resolve({ ok: true, type: "basic", clone() { return this; } }),
    Request: function (u) { this.url = typeof u === "string" ? u : u.url; },
    URL, Promise, console
  };
  vm.runInNewContext(swText, kontext, { filename: "sw.js" });
  return handler;
}
const h = workerLaden();
function beantwortet(methode, url, mode) {
  let antwort = false;
  h.fetch({ request: { method: methode, url, mode: mode || "cors" }, respondWith: () => { antwort = true; } });
  return antwort;
}
pruefe("SW echt: Supabase-Anfrage bleibt unberuehrt", !beantwortet("GET", "https://egrttdarpmqhczntsqzh.supabase.co/rest/v1/availability"));
pruefe("SW echt: index.html wird bedient", beantwortet("GET", URSPRUNG + "/verfuegbarkeit/index.html", "navigate"));
pruefe("SW echt: install/activate/fetch angemeldet", typeof h.install === "function" && typeof h.activate === "function");

// ---------- 3b. Push im Service Worker (Stufe 2) ----------
const SC = URSPRUNG + "/verfuegbarkeit/";
pruefe("SW Push: Ziel verf -> ?ziel=verf", sw.zielAdresse("verf", SC) === SC + "?ziel=verf");
pruefe("SW Push: Ziel boerse -> ?ziel=boerse", sw.zielAdresse("boerse", SC) === SC + "?ziel=boerse");
pruefe("SW Push: fremdes Ziel -> Startseite", sw.zielAdresse("https://boese.example/x", SC) === SC && sw.zielAdresse("start", SC) === SC);
const anz = sw.anzeigeAus({ t: "Schicht frei", b: "Spätschicht am Mittwoch", z: "boerse", tag: "boerse-1" });
pruefe("SW Push: Anzeige mit Icon, Badge und Ziel", anz.titel === "Schicht frei" && anz.optionen.icon === "icons/icon-192.png" &&
  anz.optionen.badge === "icons/badge-96.png" && anz.optionen.data.ziel === "boerse" && anz.optionen.tag === "boerse-1");
pruefe("SW Push: kaputte Nachricht -> Standardtitel, Ziel Start", sw.anzeigeAus(null).titel === "ZiG Minijob" && sw.anzeigeAus({ z: "x" }).optionen.data.ziel === "start");
pruefe("SW Push: Badge-Symbol vorhanden (96x96)", pngGroesse(path.join(root, "icons", "badge-96.png")) === "96x96");
pruefe("SW echt: push/notificationclick angemeldet", typeof h.push === "function" && typeof h.notificationclick === "function");
h.push({ data: { json: () => ({ t: "Verfügbarkeit abgeben", b: "Für KW 49 …", z: "verf", tag: "erinnerung-x" }) }, waitUntil: () => {} });
pruefe("SW echt: Push zeigt Nachricht", swSpur.gezeigt && swSpur.gezeigt[0] === "Verfügbarkeit abgeben" && swSpur.gezeigt[1].data.ziel === "verf");
h.push({ data: { json: () => { throw new Error("kein JSON"); } }, waitUntil: () => {} });
pruefe("SW echt: unlesbare Nachricht -> Standardtitel", swSpur.gezeigt[0] === "ZiG Minijob");
const klickWarten = [];
h.notificationclick({ notification: { data: { ziel: "verf" }, close: () => {} }, waitUntil: (p) => klickWarten.push(p) });
const offenesFenster = { url: SC + "index.html", postMessage: (m) => { swSpur.nachricht = m; }, focus: () => Promise.resolve() };

// ---------- 4. Texte in 12 Sprachen ----------
const tStart = html.indexOf("const TEXTE_DE = {");
const tEnde = html.indexOf("const SPRACHEN");
const tKtx = {};
vm.runInNewContext(html.slice(tStart, tEnde) + "\nthis.DE = TEXTE_DE; this.UE = UEBERSETZUNGEN;", tKtx);
const SCHL = ["inst_titel", "inst_text", "inst_btn", "inst_spaeter", "inst_ios_text", "inst_ios_schritte", "inst_ios_andere_schritt1", "inst_ios_safari_tipp"];
const sprachen = ["de"].concat(Object.keys(tKtx.UE));
pruefe("12 Sprachen vorhanden", sprachen.length === 12, sprachen);
for (const code of sprachen) {
  const t = code === "de" ? tKtx.DE : tKtx.UE[code];
  const fehlt = SCHL.filter((k) => t[k] === undefined || (Array.isArray(t[k]) ? t[k].length !== 3 || t[k].some((s) => !s) : !t[k]));
  pruefe("Installations-Texte vollstaendig: " + code, fehlt.length === 0, fehlt);
  if (code !== "de") pruefe("Installations-Texte uebersetzt: " + code, SCHL.every((k) => JSON.stringify(t[k]) !== JSON.stringify(tKtx.DE[k])));
}

// ---------- 5. Installations-Karte (Logik aus index.html im Nachbau) ----------
const fStart = html.indexOf("/* =====================================================================\n   APP INSTALLIEREN");
const fStartCr = fStart >= 0 ? fStart : html.indexOf("/* =====================================================================\r\n   APP INSTALLIEREN");
const fEnde = html.indexOf("(async function start() {");
pruefe("Installations-Block gefunden", fStartCr > 0 && fEnde > fStartCr);
const funkText = html.slice(fStartCr, fEnde);

function knoten(id) {
  return { id, kinder: [], klassen: new Set(["verborgen"]), textContent: "", value: "",
    set className(c) { this.klassen = new Set(c.split(/\s+/).filter(Boolean)); },
    get classList() { const k = this.klassen; return { add: (c) => k.add(c), remove: (c) => k.delete(c), contains: (c) => k.has(c), toggle: (c, an) => (an ? k.add(c) : k.delete(c)) }; },
    appendChild(x) { this.kinder.push(x); return x; } };
}
function nachbau({ ua, standalone, maxTouch, platform }) {
  const dom = { "inst-login": knoten("inst-login"), "inst-ma": knoten("inst-ma") };
  const fensterHandler = {};
  const speicher = {};
  const ktx = {
    TEXTE: tKtx.DE,
    $: (id) => dom[id],
    zeige: (k) => k.classList.remove("verborgen"),
    verbirg: (k) => k.classList.add("verborgen"),
    document: { createElement: (t) => knoten(t), addEventListener: () => {}, visibilityState: "visible" },
    navigator: { userAgent: ua, standalone: standalone && /iPhone/.test(ua) ? true : undefined, platform: platform || "", maxTouchPoints: maxTouch || 0 },
    window: { navigator: null, matchMedia: () => ({ matches: !!standalone }), addEventListener: (n, f) => { fensterHandler[n] = f; }, isSecureContext: false },
    localStorage: { getItem: (k) => (k in speicher ? speicher[k] : null), setItem: (k, v) => { speicher[k] = String(v); } },
    Date, Number, String, location: { reload: () => {} }, ma: { ansicht: "start" }
  };
  ktx.window.navigator = ktx.navigator;
  vm.runInNewContext(funkText + "\nthis.api = { installArt, installKartenZeichnen, appInstallVorbereiten, appInstalliert };", ktx);
  ktx.api.appInstallVorbereiten();
  return { api: ktx.api, dom, fensterHandler, speicher };
}
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const PC = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

let n = nachbau({ ua: IPHONE });
n.api.installKartenZeichnen();
pruefe("iPhone im Browser: Anleitung sichtbar", n.api.installArt() === "ios" && !n.dom["inst-ma"].classList.contains("verborgen"));
const ol = n.dom["inst-ma"].kinder.find((k) => k.id === "ol");
pruefe("iPhone: drei Schritte als Liste", ol && ol.kinder.length === 3);
pruefe("iPhone: kein Installieren-Knopf (gibt es dort nicht)", !JSON.stringify(n.dom["inst-ma"].kinder.map((k) => k.kinder.map((x) => x.className || ""))).includes("inst-ja"));

const CHROME_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";
n = nachbau({ ua: CHROME_IPHONE });
n.api.installKartenZeichnen();
pruefe("Chrome auf iPhone: eigene Anleitung", n.api.installArt() === "ios-andere" && !n.dom["inst-ma"].classList.contains("verborgen"));
const olC = n.dom["inst-ma"].kinder.find((k) => k.id === "ol");
pruefe("Chrome auf iPhone: Schritt 1 = Teilen-Symbol oben rechts, nicht 'unten in Safari'",
  olC && olC.kinder.length === 3 && olC.kinder[0].textContent === tKtx.DE.inst_ios_andere_schritt1 && !/Unten in Safari/.test(olC.kinder[0].textContent));
pruefe("Chrome auf iPhone: Hinweis 'in Safari öffnen'", n.dom["inst-ma"].kinder.some((k) => k.textContent === tKtx.DE.inst_ios_safari_tipp));
n = nachbau({ ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15" });
pruefe("Firefox auf iPhone: eigene Anleitung", n.api.installArt() === "ios-andere");
n = nachbau({ ua: IPHONE });
n.api.installKartenZeichnen();
pruefe("Safari auf iPhone: kein Safari-Hinweis", !n.dom["inst-ma"].kinder.some((k) => k.textContent === tKtx.DE.inst_ios_safari_tipp));
n = nachbau({ ua: CHROME_IPHONE, standalone: true });
pruefe("Chrome auf iPhone installiert: keine Karte", n.api.installArt() === null);

n = nachbau({ ua: IPHONE, standalone: true });
n.api.installKartenZeichnen();
pruefe("iPhone installiert: keine Karte", n.api.installArt() === null && n.dom["inst-ma"].classList.contains("verborgen"));

n = nachbau({ ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15", platform: "MacIntel", maxTouch: 5 });
pruefe("iPad (meldet sich als Mac): Anleitung", n.api.installArt() === "ios");

n = nachbau({ ua: ANDROID });
pruefe("Android ohne Browser-Angebot: keine Karte", n.api.installArt() === null);
let prompt = 0, verhindert = 0;
n.fensterHandler.beforeinstallprompt({ preventDefault: () => { verhindert++; }, prompt: () => { prompt++; }, userChoice: Promise.resolve({ outcome: "accepted" }) });
pruefe("Android mit Angebot: Knopf-Karte", n.api.installArt() === "android" && verhindert === 1 && !n.dom["inst-login"].classList.contains("verborgen"));
const reihe = n.dom["inst-login"].kinder.find((k) => k.klassen.has("inst-knoepfe"));
const jaKnopf = reihe.kinder.find((k) => k.klassen.has("inst-ja"));
pruefe("Android: Knopf heisst 'App installieren'", jaKnopf && jaKnopf.textContent === "App installieren");
jaKnopf.onclick().then(() => Promise.all(klickWarten)).then(async () => {
  pruefe("SW echt: Antippen bei geschlossener App oeffnet ?ziel=verf", swSpur.geoeffnet === SC + "?ziel=verf", swSpur.geoeffnet);
  swSpur.fenster = [offenesFenster];
  swSpur.geoeffnet = null;
  const w2 = [];
  h.notificationclick({ notification: { data: { ziel: "boerse" }, close: () => {} }, waitUntil: (p) => w2.push(p) });
  await Promise.all(w2);
  pruefe("SW echt: Antippen bei offener App meldet Ziel, oeffnet kein neues Fenster",
    swSpur.nachricht && swSpur.nachricht.art === "ziel" && swSpur.nachricht.ziel === "boerse" && swSpur.geoeffnet === null, swSpur);

  pruefe("Android: Tippen oeffnet den Browser-Dialog genau einmal", prompt === 1);
  pruefe("Android: danach keine Karte mehr", n.api.installArt() === null);

  const m = nachbau({ ua: IPHONE });
  m.api.installKartenZeichnen();
  const spaeter = m.dom["inst-ma"].kinder.find((k) => k.klassen.has("inst-knoepfe")).kinder.find((k) => k.klassen.has("inst-spaeter"));
  spaeter.onclick();
  pruefe("'Später' blendet die Karte aus und merkt es sich", m.dom["inst-ma"].classList.contains("verborgen") && m.api.installArt() === null);

  const p = nachbau({ ua: PC });
  pruefe("PC ohne Angebot: keine Karte", p.api.installArt() === null);

  console.log((fehler ? "FEHLER: " + fehler : "Alle " + ok + " PWA-Pruefungen bestanden"));
  if (fehler) process.exitCode = 1;
});
