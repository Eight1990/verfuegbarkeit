// Test der Edge Function supabase/functions/push-senden/index.ts (Push-Nachrichten).
// Nachgebauter Supabase-Server und nachgebaute Push-Dienste, nur erfundene Daten.
// Prueft: Anmeldung/Admin/Cron-Geheimwert, Empfaenger kommen nur aus der Datenbank
// (kein "Push an alle"), 404/410 loescht Abos, Verschluesselung (RFC 8291, auch gegen das
// Beispiel im RFC), VAPID-Unterschrift (RFC 8292), Texte in 12 Sprachen ohne Namen/Nummern.
// Aufruf: node tests/push.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { stripTypeScriptTypes } = require("node:module");
const { subtle } = globalThis.crypto;

const QUELLE = path.join(__dirname, "..", "supabase", "functions", "push-senden", "index.ts");
const code = stripTypeScriptTypes(fs.readFileSync(QUELLE, "utf8")).replace(/^\s*import\s.+$/gm, "");

let ok = 0, fehler = 0;
function pruefe(name, bedingung, info) {
  if (bedingung) { ok++; console.log("ok   " + name); }
  else { fehler++; console.log("FAIL " + name + (info !== undefined ? " – " + JSON.stringify(info) : "")); }
}

// ---------- Hilfen ----------
const b64u = (b) => Buffer.from(b).toString("base64url");
const vonB64u = (s) => new Uint8Array(Buffer.from(s, "base64url"));
async function hkdf(salt, ikm, info, n) {
  const k = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, n * 8));
}
const cat = (...t) => { const o = new Uint8Array(t.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of t) { o.set(x, p); p += x.length; } return o; };
const utf8 = (s) => new TextEncoder().encode(s);

// Geraet (Empfaenger) mit eigenem Schluesselpaar
async function neuesGeraet(endpoint, sprache, aboId) {
  const paar = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = new Uint8Array(await subtle.exportKey("raw", paar.publicKey));
  const auth = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return { abo_id: aboId, endpoint, p256dh: b64u(pub), auth: b64u(auth), sprache, _privat: paar.privateKey, _pub: pub, _auth: auth };
}
// Unabhaengige Entschluesselung nach RFC 8291 (Empfaengerseite)
async function entschluesseln(geraet, koerper) {
  const salz = koerper.slice(0, 16);
  const idlen = koerper[20];
  const asPub = koerper.slice(21, 21 + idlen);
  const chiffrat = koerper.slice(21 + idlen);
  const asKey = await subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: asKey }, geraet._privat, 256));
  const ikm = await hkdf(geraet._auth, ecdh, cat(utf8("WebPush: info\0"), geraet._pub, asPub), 32);
  const cek = await hkdf(salz, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salz, ikm, utf8("Content-Encoding: nonce\0"), 12);
  const k = await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  let klar = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce }, k, chiffrat));
  let ende = klar.length - 1;
  while (ende >= 0 && klar[ende] === 0) ende--;
  if (klar[ende] !== 2) throw new Error("Trennbyte fehlt");
  return JSON.parse(new TextDecoder().decode(klar.slice(0, ende)));
}

// ---------- nachgebauter Server ----------
function neuerServer(daten) {
  const s = Object.assign({ rpc: [], admins: [{ user_id: "admin-1" }] }, daten);
  const client = {
    from(name) {
      const f = [];
      const b = { select() { return b; }, eq(k, v) { f.push([k, v]); return b; },
        maybeSingle() { return Promise.resolve({ data: (s[name] || []).find((z) => f.every(([k, v]) => z[k] === v)) || null, error: null }); } };
      return b;
    },
    rpc(n, a) {
      s.rpc.push([n, a]);
      const h = s.rpcAntwort && s.rpcAntwort[n];
      return Promise.resolve(h ? h(a) : { data: null, error: null });
    },
    auth: { getUser(t) {
      if (t === "admin-token") return Promise.resolve({ data: { user: { id: "admin-1" } }, error: null });
      if (t === "ma-token") return Promise.resolve({ data: { user: { id: "u-ma" } }, error: null });
      return Promise.resolve({ data: { user: null }, error: { message: "invalid" } });
    } }
  };
  return { s, client };
}

let VAPID = null;
async function vapidErzeugen() {
  const paar = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = new Uint8Array(await subtle.exportKey("raw", paar.publicKey));
  const jwk = await subtle.exportKey("jwk", paar.privateKey);
  return { pub: b64u(pub), priv: jwk.d, publicKey: paar.publicKey };
}

function laden(server, env, pushDienst) {
  let handler = null;
  const gesendet = [];
  const kontext = {
    Deno: { env: { get: (k) => env[k] }, serve: (h) => { handler = h; } },
    createClient: () => server.client,
    fetch: async (url, opt) => {
      gesendet.push({ url, opt });
      const st = pushDienst ? pushDienst(url) : 201;
      return new Response(null, { status: st });
    },
    Response, Request, URL, TextEncoder, TextDecoder, Intl, Date, Math, Number, String, JSON, Promise,
    atob, btoa, Uint8Array, crypto: globalThis.crypto, console: { error() {}, log() {} }
  };
  vm.runInNewContext(code, kontext, { filename: QUELLE });
  return { handler, gesendet, kontext };
}
function envMit(extra) {
  return Object.assign({ SUPABASE_URL: "https://test.invalid", SUPABASE_SERVICE_ROLE_KEY: "service-test",
    VAPID_PUBLIC_KEY: VAPID.pub, VAPID_PRIVATE_KEY: VAPID.priv, VAPID_SUBJECT: "https://www.zeit-ist-geld.com",
    PUSH_CRON_GEHEIMNIS: "x".repeat(40) }, extra || {});
}
async function rufe(handler, koerper, kopf) {
  const res = await handler(new Request("https://test.invalid/functions/v1/push-senden", {
    method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, kopf || {}), body: JSON.stringify(koerper) }));
  return { status: res.status, daten: await res.json() };
}
// ---------- Abo-Logik der App (Teil von index.html) im nachgebauten Browser ----------
const HTML = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
function appBlock() {
  const a = HTML.search(/\/\* =+\r?\n   APP INSTALLIEREN/);
  const e = HTML.indexOf("(async function start() {");
  if (a < 0 || e < a) throw new Error("App-Block nicht gefunden");
  return HTML.slice(a, e);
}
function texteDe() {
  const k = {};
  vm.runInNewContext(HTML.slice(HTML.indexOf("const TEXTE_DE = {"), HTML.indexOf("const SPRACHEN")) + "\nthis.DE = TEXTE_DE; this.UE = UEBERSETZUNGEN;", k);
  return k;
}
function knoten(tag) {
  return { tag, kinder: [], klassen: new Set(["verborgen"]), textContent: "", disabled: false,
    set className(c) { this.klassen = new Set(String(c).split(/\s+/).filter(Boolean)); },
    get classList() { const k = this.klassen; return { add: (c) => k.add(c), remove: (c) => k.delete(c), contains: (c) => k.has(c) }; },
    appendChild(x) { this.kinder.push(x); return x; },
    insertBefore(x, vor) { const i = this.kinder.indexOf(vor); this.kinder.splice(i < 0 ? this.kinder.length : i, 0, x); return x; },
    querySelector(sel) { const c = sel.replace(".", ""); return this.kinder.find((k) => k.klassen.has(c)) || null; },
    alleTexte() { return [this.textContent].concat(this.kinder.map((k) => k.alleTexte ? k.alleTexte() : "")).join(" | "); },
    knoepfe() { return this.kinder.flatMap((k) => (k.tag === "button" ? [k] : (k.knoepfe ? k.knoepfe() : []))); } };
}
async function appNachbau(o) {
  const t = texteDe();
  const dom = { "push-ma": knoten("div"), "inst-ma": knoten("div"), "inst-login": knoten("div"), "screen-ma": knoten("section"), "btn-start-planung": knoten("button") };
  dom["screen-ma"].klassen.delete("verborgen");
  const spur = { rpc: [], ansicht: [], fragen: 0, abo: o.abo || null, subscribeOpts: null, replace: null };
  const reg = { pushManager: {
    getSubscription: () => Promise.resolve(spur.abo),
    subscribe: (opts) => { spur.subscribeOpts = opts; spur.abo = fakeAbo("https://fcm.googleapis.com/fcm/send/neu", opts.applicationServerKey); return Promise.resolve(spur.abo); } } };
  const Notification = { permission: o.erlaubnis || "default",
    requestPermission: () => { spur.fragen++; Notification.permission = o.antwort || "granted"; return Promise.resolve(Notification.permission); } };
  const fenster = { isSecureContext: true, PushManager: function () {}, Notification, navigator: null,
    matchMedia: () => ({ matches: !!o.installiert }), addEventListener: () => {} };
  const nav = { userAgent: o.ua || "Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile", platform: "", maxTouchPoints: 0,
    standalone: o.installiert && /iPhone/.test(o.ua || "") ? true : undefined,
    serviceWorker: { ready: Promise.resolve(reg), addEventListener: () => {}, controller: null } };
  fenster.navigator = nav;
  const ktx = {
    TEXTE: Object.assign({}, t.DE, o.sprache && o.sprache !== "de" ? t.UE[o.sprache] : {}),
    sprache: { code: o.sprache || "de" },
    $: (id) => dom[id], el: (tag, kl, text) => { const k = knoten(tag); if (kl) k.className = kl; if (text != null) k.textContent = text; return k; },
    zeige: (k) => k.classList.remove("verborgen"), verbirg: (k) => k.classList.add("verborgen"),
    document: { createElement: (x) => knoten(x), addEventListener: () => {}, visibilityState: "visible" },
    navigator: nav, window: fenster, Notification,
    localStorage: { _s: {}, getItem(k) { return this._s[k] || null; }, setItem(k, v) { this._s[k] = String(v); } },
    sb: { rpc: (n, a) => { spur.rpc.push([n, a]); return Promise.resolve({ data: { ok: true }, error: null }); } },
    maAnsicht: (n) => spur.ansicht.push(n), ma: { ansicht: "start" }, boerseMaLaden: () => Promise.resolve(),
    location: { href: o.adresse || "https://eight1990.github.io/verfuegbarkeit/", reload() {} },
    history: { replaceState: (_a, _b, u) => { spur.replace = u; } },
    admin: {}, funktionRufen: () => Promise.resolve({}),
    URL, Date, Number, String, Promise, setTimeout, atob, Uint8Array, JSON, Math
  };
  const code = appBlock().replace(/const PUSH_VAPID_OEFFENTLICH = "[^"]*";/, 'const PUSH_VAPID_OEFFENTLICH = "' + (o.schluessel === undefined ? VAPID.pub : o.schluessel) + '";');
  vm.runInNewContext(code + "\nthis.api = { pushKarteZeichnen, pushZielAusAdresse, pushMoeglich };", ktx);
  return { api: ktx.api, dom, spur, ktx };
}
function fakeAbo(endpoint, schluessel) {
  return { endpoint, options: { applicationServerKey: schluessel ? schluessel.buffer : null },
    toJSON: () => ({ endpoint, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } }), unsubscribe: () => Promise.resolve(true) };
}
const warte = () => new Promise((r) => setTimeout(r, 5));

async function appTests() {
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1";
  // Schluessel in index.html: leer (Push aus) oder gueltig (65 Byte, beginnt mit 0x04)
  const m = /const PUSH_VAPID_OEFFENTLICH = "([^"]*)";/.exec(HTML);
  pruefe("index.html: oeffentlicher VAPID-Schluessel leer oder gueltig", !!m && (m[1] === "" || (vonB64u(m[1]).length === 65 && vonB64u(m[1])[0] === 4)));
  pruefe("index.html: kein privater Schluessel im Code", !/VAPID_PRIVATE|PUSH_CRON_GEHEIMNIS/.test(HTML));

  let n = await appNachbau({ schluessel: "" });
  await n.api.pushKarteZeichnen();
  pruefe("App: ohne Schluessel keine Push-Karte", n.dom["push-ma"].classList.contains("verborgen"));

  n = await appNachbau({ erlaubnis: "default" });
  await n.api.pushKarteZeichnen();
  pruefe("App Android: Karte mit Knopf, Erlaubnis noch NICHT gefragt",
    !n.dom["push-ma"].classList.contains("verborgen") && n.dom["push-ma"].alleTexte().includes("Benachrichtigungen aktivieren") && n.spur.fragen === 0);
  const ja = n.dom["push-ma"].knoepfe().find((k) => k.klassen.has("inst-ja"));
  await ja.onclick(); await warte();
  const sp = n.spur.rpc.find(([r]) => r === "push_abo_speichern");
  pruefe("App: Tippen fragt Erlaubnis genau einmal", n.spur.fragen === 1);
  pruefe("App: Abo mit unserem oeffentlichen Schluessel", n.spur.subscribeOpts && n.spur.subscribeOpts.userVisibleOnly === true &&
    b64u(n.spur.subscribeOpts.applicationServerKey) === VAPID.pub);
  pruefe("App: Abo an die Datenbank gemeldet (Adresse, Schluessel, Sprache)", sp && sp[1].p_endpoint.endsWith("/neu") && sp[1].p_p256dh.length === 87 && sp[1].p_sprache === "de", sp);
  pruefe("App: danach 'Benachrichtigungen sind an'", n.dom["push-ma"].alleTexte().includes("Benachrichtigungen sind auf diesem Handy an"));

  n = await appNachbau({ erlaubnis: "default", antwort: "denied" });
  await n.api.pushKarteZeichnen();
  await n.dom["push-ma"].knoepfe().find((k) => k.klassen.has("inst-ja")).onclick(); await warte();
  pruefe("App: Erlaubnis abgelehnt -> Hinweis 'blockiert', kein Abo", n.dom["push-ma"].alleTexte().includes("blockiert") && !n.spur.rpc.some(([r]) => r === "push_abo_speichern"));

  n = await appNachbau({ erlaubnis: "granted", abo: fakeAbo("https://fcm.googleapis.com/fcm/send/alt", vonB64u(VAPID.pub)), sprache: "uk" });
  await n.api.pushKarteZeichnen(); await warte();
  const m2 = n.spur.rpc.find(([r]) => r === "push_abo_speichern");
  pruefe("App: bestehendes Abo meldet Sprache des Geraets (uk)", m2 && m2[1].p_sprache === "uk" && n.spur.fragen === 0, m2);
  pruefe("App: Karte in der Sprache (uk)", n.dom["push-ma"].alleTexte().includes("Сповіщення"));
  const aus = n.dom["push-ma"].knoepfe()[0];
  await aus.onclick(); await warte();
  pruefe("App: Ausschalten loescht das Abo in der Datenbank", n.spur.rpc.some(([r, a]) => r === "push_abo_loeschen" && a.p_endpoint.endsWith("/alt")));

  n = await appNachbau({ ua: IPHONE, installiert: false });
  await n.api.pushKarteZeichnen();
  pruefe("App iPhone im Browser: Hinweis 'nur installierte App', kein Aktivieren-Knopf",
    n.dom["push-ma"].alleTexte().includes("nur in der installierten App") && !n.dom["push-ma"].knoepfe().some((k) => k.klassen.has("inst-ja")));
  n = await appNachbau({ ua: IPHONE, installiert: true, erlaubnis: "default" });
  await n.api.pushKarteZeichnen();
  pruefe("App iPhone installiert: Aktivieren-Knopf", n.dom["push-ma"].knoepfe().some((k) => k.klassen.has("inst-ja")));

  n = await appNachbau({ adresse: "https://eight1990.github.io/verfuegbarkeit/?ziel=verf" });
  n.api.pushZielAusAdresse();
  pruefe("App: ?ziel=verf oeffnet Verfuegbarkeit und entfernt ?ziel", n.spur.ansicht.join() === "verf" && n.spur.replace === "/verfuegbarkeit/", n.spur);
  n = await appNachbau({ adresse: "https://eight1990.github.io/verfuegbarkeit/?ziel=javascript:alert(1)" });
  n.api.pushZielAusAdresse();
  pruefe("App: unbekanntes Ziel wird ignoriert", n.spur.ansicht.length === 0);
}

const ADMIN = { Authorization: "Bearer admin-token" };
const CRON = { "x-cron-geheimnis": "x".repeat(40) };

(async () => {
  VAPID = await vapidErzeugen();

  // ---------- 1. Verschluesselung gegen das Beispiel in RFC 8291, Anhang A ----------
  {
    const { kontext } = laden(neuerServer({}), envMit());
    const asPrivD = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
    const asPub = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
    const uaPub = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const auth = "BTBZMqHH6r4Tts7J_aSIgg";
    const salz = vonB64u("DGv6ra1nlYgDCS1FRnbzlw");
    const erwartet = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
    const p = vonB64u(asPub);
    const jwk = { kty: "EC", crv: "P-256", d: asPrivD, x: b64u(p.slice(1, 33)), y: b64u(p.slice(33)), ext: true };
    const asPaar = {
      privateKey: await subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]),
      publicKey: await subtle.importKey("raw", p, { name: "ECDH", namedCurve: "P-256" }, true, [])
    };
    const koerper = await kontext.verschluesseln(uaPub, auth, utf8("When I grow up, I want to be a watermelon"), salz, asPaar);
    pruefe("Verschluesselung = Beispiel aus RFC 8291 (Anhang A)", b64u(koerper) === erwartet, b64u(koerper));
  }

  // ---------- 2. Zugang ----------
  {
    const { handler } = laden(neuerServer({}), envMit());
    let r = await handler(new Request("https://test.invalid/x", { method: "OPTIONS" }));
    pruefe("OPTIONS beantwortet (CORS)", r.status === 200);
    r = await handler(new Request("https://test.invalid/x", { method: "GET" }));
    pruefe("GET abgelehnt (405)", r.status === 405);
    let a = await rufe(handler, { aktion: "test" });
    pruefe("Test-Push ohne Anmeldung: 401", a.status === 401);
    a = await rufe(handler, { aktion: "boerse", angebot_id: 1 }, { Authorization: "Bearer ma-token" });
    pruefe("Boerse-Push als Mitarbeiter: 403", a.status === 403);
    a = await rufe(handler, { aktion: "erinnerung" });
    pruefe("Erinnerung ohne Geheimwert: 401", a.status === 401);
    a = await rufe(handler, { aktion: "erinnerung" }, { "x-cron-geheimnis": "y".repeat(40) });
    pruefe("Erinnerung mit falschem Geheimwert: 401", a.status === 401);
    a = await rufe(handler, { aktion: "erinnerung" }, ADMIN);
    pruefe("Erinnerung als Admin ohne Geheimwert: 401", a.status === 401);
    a = await rufe(handler, { aktion: "unsinn" }, ADMIN);
    pruefe("Unbekannte Aktion: 400", a.status === 400);
    a = await rufe(handler, { aktion: "boerse" }, ADMIN);
    pruefe("Boerse ohne angebot_id: 400", a.status === 400);
  }
  {
    const { handler } = laden(neuerServer({}), envMit({ PUSH_CRON_GEHEIMNIS: "kurz" }));
    const a = await rufe(handler, { aktion: "erinnerung" }, { "x-cron-geheimnis": "kurz" });
    pruefe("Zu kurzer Geheimwert im Secret: abgelehnt", a.status === 401);
  }

  // ---------- 3. Boerse: nur Empfaenger aus der Datenbank ----------
  {
    const g1 = await neuesGeraet("https://fcm.googleapis.com/fcm/send/geraet-1", "de", 11);
    const g2 = await neuesGeraet("https://web.push.apple.com/geraet-2", "uk", 12);
    const g3 = await neuesGeraet("https://fcm.googleapis.com/fcm/send/weg-3", "en", 13);
    const morgen = new Date(Date.now() + 26 * 3600 * 1000).toISOString();
    const zeile = (g) => Object.assign({ datum: "2026-12-02", schicht_id: "SPAET", beginn: "17:00:00", ende: "21:30:00", schluss: morgen },
      { abo_id: g.abo_id, endpoint: g.endpoint, p256dh: g.p256dh, auth: g.auth, sprache: g.sprache });
    const server = neuerServer({ rpcAntwort: {
      push_boerse_empfaenger: (a) => ({ data: a.p_angebot_id === 7 ? [zeile(g1), zeile(g2), zeile(g3)] : [], error: null }),
      push_versand_ergebnis: () => ({ data: { geloescht: 1 }, error: null })
    } });
    const { handler, gesendet } = laden(server, envMit(), (url) => (url.includes("/weg-") ? 410 : 201));
    const a = await rufe(handler, { aktion: "boerse", angebot_id: 7, personalnummern: ["8888", "8889"], an_alle: true }, ADMIN);
    pruefe("Boerse: 3 Geraete, 2 gesendet, 1 entfernt", a.status === 200 && a.daten.geraete === 3 && a.daten.gesendet === 2 && a.daten.entfernt === 1, a);
    pruefe("Boerse: Empfaenger nur aus push_boerse_empfaenger (Liste im Aufruf ignoriert)",
      gesendet.length === 3 && gesendet.every((x) => [g1, g2, g3].some((g) => g.endpoint === x.url)));
    const ergebnis = server.s.rpc.find(([n]) => n === "push_versand_ergebnis");
    pruefe("Boerse: 404/410 -> Abo loeschen, Erfolg merken", ergebnis && JSON.stringify(ergebnis[1].p_weg) === "[13]" && ergebnis[1].p_ok.sort().join() === "11,12", ergebnis);
    const h = gesendet[0].opt.headers;
    pruefe("Kopfzeilen: aes128gcm, Urgency high", h["Content-Encoding"] === "aes128gcm" && h["Urgency"] === "high");
    pruefe("TTL Boerse: kurz (hoechstens 6 Std.)", Number(h["TTL"]) > 0 && Number(h["TTL"]) <= 21600, h["TTL"]);
    const n1 = await entschluesseln(g1, new Uint8Array(gesendet.find((x) => x.url === g1.endpoint).opt.body));
    pruefe("Boerse Deutsch: Titel und Text", n1.t === "Schicht frei" && n1.b.startsWith("Spätschicht am Mittwoch, 02.12., 17:00–21:30 Uhr"), n1);
    pruefe("Boerse: Tippen oeffnet die Boerse", n1.z === "boerse");
    const n2 = await entschluesseln(g2, new Uint8Array(gesendet.find((x) => x.url === g2.endpoint).opt.body));
    pruefe("Boerse Ukrainisch: in der Sprache des Abos", n2.t === "Вільна зміна" && n2.b.includes("Пізня зміна") && n2.b.includes("середа"), n2);

    // VAPID-Unterschrift pruefen
    const auth = h["Authorization"];
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(auth);
    pruefe("VAPID-Kopf im richtigen Format", !!m && m[4] === VAPID.pub);
    if (m) {
      const okSig = await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, VAPID.publicKey, vonB64u(m[3]), utf8(m[1] + "." + m[2]));
      const inhalt = JSON.parse(Buffer.from(m[2], "base64url").toString());
      const jetzt = Date.now() / 1000;
      pruefe("VAPID-Unterschrift gueltig", okSig);
      pruefe("VAPID aud = Push-Dienst, sub = Website, exp < 24 h",
        inhalt.aud === new URL(gesendet[0].url).origin && inhalt.sub === "https://www.zeit-ist-geld.com" && inhalt.exp > jetzt && inhalt.exp < jetzt + 86400, inhalt);
    }
    const leer = await rufe(handler, { aktion: "boerse", angebot_id: 8 }, ADMIN);
    pruefe("Boerse ohne Berechtigte mit Push: nichts gesendet", leer.status === 200 && leer.daten.geraete === 0 && gesendet.length === 3);
  }

  // ---------- 4. Erinnerung ----------
  {
    const g = await neuesGeraet("https://updates.push.services.mozilla.com/wpush/v2/geraet-e", "de", 21);
    const gTr = await neuesGeraet("https://fcm.googleapis.com/fcm/send/geraet-tr", "tr", 22);
    const frist = "2026-11-27T11:00:00Z";                      // Freitag 12:00 Muenchen
    const z = (x) => ({ abo_id: x.abo_id, endpoint: x.endpoint, p256dh: x.p256dh, auth: x.auth, sprache: x.sprache, kw_start_datum: "2026-11-30", frist });
    const server = neuerServer({ rpcAntwort: { push_erinnerung_faellig: () => ({ data: [z(g), z(gTr)], error: null }) } });
    const { handler, gesendet } = laden(server, envMit());
    const a = await rufe(handler, { aktion: "erinnerung" }, CRON);
    pruefe("Erinnerung mit Geheimwert: 2 gesendet", a.status === 200 && a.daten.gesendet === 2, a);
    const n = await entschluesseln(g, new Uint8Array(gesendet.find((x) => x.url === g.endpoint).opt.body));
    pruefe("Erinnerung Deutsch: KW 49, Frist Freitag 12:00", n.t === "Verfügbarkeit abgeben" && n.b === "Für KW 49 fehlt noch Ihre Angabe. Abgabe bis Freitag, 12:00.", n);
    pruefe("Erinnerung: Tippen oeffnet Verfuegbarkeit", n.z === "verf");
    const nTr = await entschluesseln(gTr, new Uint8Array(gesendet.find((x) => x.url === gTr.endpoint).opt.body));
    pruefe("Erinnerung Tuerkisch", nTr.b.startsWith("49. hafta") && nTr.b.includes("Cuma"), nTr);
    pruefe("Erinnerung: Datenbank bestimmt Empfaenger (push_erinnerung_faellig)", server.s.rpc.some(([n2]) => n2 === "push_erinnerung_faellig"));
  }

  // ---------- 5. Test-Push ----------
  {
    const g = await neuesGeraet("https://fcm.googleapis.com/fcm/send/admin-handy", "de", 31);
    const server = neuerServer({ rpcAntwort: { push_abo_fuer_user: (a) => ({ data: a.p_user === "admin-1" ? [g] : [], error: null }) } });
    const { handler, gesendet } = laden(server, envMit());
    const a = await rufe(handler, { aktion: "test" }, ADMIN);
    pruefe("Test-Push an eigenes Geraet", a.status === 200 && a.daten.gesendet === 1 && gesendet.length === 1 && gesendet[0].url === g.endpoint, a);
    const n = await entschluesseln(g, new Uint8Array(gesendet[0].opt.body));
    pruefe("Test-Push: Text", n.t === "Test-Nachricht");
    const leer = laden(neuerServer({ rpcAntwort: { push_abo_fuer_user: () => ({ data: [], error: null }) } }), envMit());
    const b = await rufe(leer.handler, { aktion: "test" }, ADMIN);
    pruefe("Test-Push ohne angemeldetes Geraet: klare Meldung (404)", b.status === 404 && /kein Geraet/.test(b.daten.fehler), b);
    const ohneVapid = laden(server, envMit({ VAPID_PRIVATE_KEY: "" }));
    const c = await rufe(ohneVapid.handler, { aktion: "test" }, ADMIN);
    pruefe("Ohne VAPID-Secret: Fehler 500, kein Versand", c.status === 500 && ohneVapid.gesendet.length === 0, c);
  }

  // ---------- 6. Texte: 12 Sprachen, keine Namen/Nummern, keine offenen Platzhalter ----------
  {
    const sprachen = ["de", "en", "uk", "tr", "bs", "hr", "sr", "hu", "ro", "es", "el", "pl"];
    const { kontext } = laden(neuerServer({}), envMit());
    let alleGut = true, info = null;
    for (const sp of sprachen) {
      for (const sid of ["FRUEH", "SPAET", "LANG", "BUERO"]) {
        const nb = kontext.nachrichtBoerse({ sprache: sp, datum: "2026-12-02", schicht_id: sid, beginn: "04:00:00", ende: "08:00:00", personalnummer: "9001", name: "Testperson" });
        if (!nb.t || !nb.b || /[{}]/.test(nb.b) || nb.b.includes(sid) || /9001|Testperson/.test(JSON.stringify(nb))) { alleGut = false; info = [sp, sid, nb]; }
      }
      const ne = kontext.nachrichtErinnerung({ sprache: sp, kw_start_datum: "2026-11-30", frist: "2026-11-27T11:00:00Z", personalnummer: "9001" });
      if (!ne.t || !ne.b.includes("49") || /[{}]/.test(ne.b) || /9001/.test(JSON.stringify(ne))) { alleGut = false; info = [sp, ne]; }
    }
    pruefe("12 Sprachen: Boerse- und Erinnerungstexte vollstaendig, ohne Namen/Nummern", alleGut, info);
    const de = kontext.nachrichtBoerse({ sprache: "de", datum: "2026-12-02", schicht_id: "FRUEH", beginn: "04:00", ende: "08:00" }).t;
    const fremd = sprachen.filter((sp) => sp !== "de" && kontext.nachrichtBoerse({ sprache: sp, datum: "2026-12-02", schicht_id: "FRUEH", beginn: "04:00", ende: "08:00" }).t === de);
    pruefe("Fremdsprachen nicht deutsch", fremd.length === 0, fremd);
    const unbekannt = kontext.nachrichtErinnerung({ sprache: "xx", kw_start_datum: "2026-11-30", frist: "2026-11-27T11:00:00Z" });
    pruefe("Unbekannte Sprache: Deutsch", unbekannt.t === "Verfügbarkeit abgeben");
    pruefe("KW-Nummer: 2026-11-30 = 49, 2026-12-28 = 53, 2027-01-04 = 1",
      kontext.kwNummer("2026-11-30") === 49 && kontext.kwNummer("2026-12-28") === 53 && kontext.kwNummer("2027-01-04") === 1,
      [kontext.kwNummer("2026-11-30"), kontext.kwNummer("2026-12-28"), kontext.kwNummer("2027-01-04")]);
  }

  // ---------- 7. Abo-Logik in der App (index.html, nachgebauter Browser) ----------
  await appTests();

  console.log(fehler ? "FEHLER: " + fehler + " von " + (ok + fehler) : ok + " Push-Tests bestanden");
  if (fehler) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
