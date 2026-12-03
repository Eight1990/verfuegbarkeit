// =====================================================================
// Edge Function: push-senden
//
// Verschickt Push-Nachrichten (Web Push, RFC 8030/8291/8292) an die
// Geraete der App "ZiG Minijob". Keine Namen, keine Personalnummern im
// Inhalt. Empfaenger waehlt immer die Datenbank (Migration 0017), nie der
// Aufrufer - ein "Push an alle" gibt es nicht.
//
// - aktion "test"        (angemeldeter Admin)  -> an die eigenen Geraete
// - aktion "boerse"      (angemeldeter Admin)  {angebot_id}
//     -> nur an die Berechtigten eines OFFENEN Angebots (boerse_berechtigt)
// - aktion "plan"        (angemeldeter Admin)  {kw: "JJJJ-MM-TT", Montag}
//     -> "Plan ist da" an alle aktiven Mitarbeitenden mit Push, je Woche nur
//        beim ERSTEN Veroeffentlichen (push_plan_empfaenger, Migration 0020).
//        Kam nichts an (0 gesendet, keine Empfaenger, Ausnahme), nimmt
//        push_plan_log_zuruecknehmen den Vermerk zurueck -> naechstes
//        Veroeffentlichen sendet erneut. Text "naechste Woche" nur, wenn kw der
//        Montag der kommenden Woche ist (Berlin), sonst "Plan fuer KW nn".
// - aktion "erinnerung"  (nur Cron, Kopfzeile x-cron-geheimnis)
//     -> an Personen ohne Abgabe, wenn eine Erinnerungsstufe faellig ist;
//        nicht bei Urlaub ueber alle offenen Tage oder Einsatzbeginn nach der
//        Woche (sperrenFiltern, Migrationen 0022/0023; fehlen sie: wie bisher)
//
// Abgelaufene Abos (Antwort 404/410 vom Push-Dienst) werden geloescht.
// Wie die anderen Functions prueft diese die Anmeldung selbst; der Schalter
// "Verify JWT with legacy secret" muss AUS sein (stellt Max).
//
// Secrets (Werte setzt Max im Dashboard, nie im Code):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_CRON_GEHEIMNIS
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": Deno.env.get("ERLAUBTE_ORIGIN") ?? "https://eight1990.github.io",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function antwort(daten: unknown, status = 200) {
  return new Response(JSON.stringify(daten), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function intern(wo: string, e: any) {
  console.error(wo + ":", e?.message ?? e);
  return "Interner Fehler (" + wo + "). Bitte spaeter erneut versuchen.";
}

// ---------------------------------------------------------------------
// Texte (12 Sprachen). Platzhalter: {s} Schicht, {t} Tag, {v} von, {b} bis,
// {kw} Kalenderwoche, {f} Frist.
// ---------------------------------------------------------------------
const SPRACHEN = ["de", "en", "uk", "tr", "bs", "hr", "sr", "hu", "ro", "es", "el", "pl"];
const LOCALE: Record<string, string> = {
  de: "de-DE", en: "en-GB", uk: "uk-UA", tr: "tr-TR", bs: "bs-BA", hr: "hr-HR",
  sr: "sr-Latn-RS", hu: "hu-HU", ro: "ro-RO", es: "es-ES", el: "el-GR", pl: "pl-PL",
};
const TEXTE: Record<string, any> = {
  de: { boerse_titel: "Schicht frei", boerse_text: "{s} am {t}, {v}–{b} Uhr. Wer zuerst zusagt, bekommt die Schicht.",
        erinnerung_titel: "Verfügbarkeit abgeben", erinnerung_text: "Für KW {kw} fehlt noch Ihre Angabe. Abgabe bis {f}.",
        test_titel: "Test-Nachricht", test_text: "Push-Nachrichten funktionieren auf diesem Gerät.",
        plan_titel: "Plan ist da", plan_text: "Der Plan für nächste Woche ist da.",
        plan_text_kw: "Der Plan für KW {kw} ist da.",
        schicht: { FRUEH: "Frühschicht", SPAET: "Spätschicht", LANG: "Lange Schicht", BUERO: "Büro" } },
  en: { boerse_titel: "Shift available", boerse_text: "{s} on {t}, {v}–{b}. First to confirm gets the shift.",
        erinnerung_titel: "Submit your availability", erinnerung_text: "Your availability for week {kw} is missing. Deadline: {f}.",
        test_titel: "Test message", test_text: "Push notifications work on this device.",
        plan_titel: "Schedule is out", plan_text: "Next week's schedule is now available.",
        plan_text_kw: "The schedule for week {kw} is now available.",
        schicht: { FRUEH: "Early shift", SPAET: "Late shift", LANG: "Long shift", BUERO: "Office" } },
  uk: { boerse_titel: "Вільна зміна", boerse_text: "{s}, {t}, {v}–{b}. Зміну отримає той, хто першим підтвердить.",
        erinnerung_titel: "Подайте доступність", erinnerung_text: "Ще немає ваших даних на тиждень {kw}. Термін: {f}.",
        plan_titel: "План готовий", plan_text: "План на наступний тиждень готовий.",
        plan_text_kw: "План на тиждень {kw} готовий.",
        schicht: { FRUEH: "Рання зміна", SPAET: "Пізня зміна", LANG: "Довга зміна", BUERO: "Офіс" } },
  tr: { boerse_titel: "Boş vardiya", boerse_text: "{s}, {t}, {v}–{b}. İlk onaylayan vardiyayı alır.",
        erinnerung_titel: "Uygunluğunuzu bildirin", erinnerung_text: "{kw}. hafta için bilginiz eksik. Son tarih: {f}.",
        plan_titel: "Plan hazır", plan_text: "Gelecek haftanın planı hazır.",
        plan_text_kw: "{kw}. haftanın planı hazır.",
        schicht: { FRUEH: "Sabah vardiyası", SPAET: "Akşam vardiyası", LANG: "Uzun vardiya", BUERO: "Ofis" } },
  bs: { boerse_titel: "Slobodna smjena", boerse_text: "{s}, {t}, {v}–{b}. Smjenu dobija ko prvi potvrdi.",
        erinnerung_titel: "Unesite dostupnost", erinnerung_text: "Za sedmicu {kw} još nedostaje vaš unos. Rok: {f}.",
        plan_titel: "Plan je spreman", plan_text: "Plan za sljedeću sedmicu je spreman.",
        plan_text_kw: "Plan za sedmicu {kw} je spreman.",
        schicht: { FRUEH: "Jutarnja smjena", SPAET: "Večernja smjena", LANG: "Duga smjena", BUERO: "Kancelarija" } },
  hr: { boerse_titel: "Slobodna smjena", boerse_text: "{s}, {t}, {v}–{b}. Smjenu dobiva tko prvi potvrdi.",
        erinnerung_titel: "Unesite dostupnost", erinnerung_text: "Za tjedan {kw} još nedostaje vaš unos. Rok: {f}.",
        plan_titel: "Plan je spreman", plan_text: "Plan za sljedeći tjedan je spreman.",
        plan_text_kw: "Plan za tjedan {kw} je spreman.",
        schicht: { FRUEH: "Jutarnja smjena", SPAET: "Večernja smjena", LANG: "Duga smjena", BUERO: "Ured" } },
  sr: { boerse_titel: "Slobodna smena", boerse_text: "{s}, {t}, {v}–{b}. Smenu dobija ko prvi potvrdi.",
        erinnerung_titel: "Unesite dostupnost", erinnerung_text: "Za nedelju {kw} još nedostaje vaš unos. Rok: {f}.",
        plan_titel: "Plan je spreman", plan_text: "Plan za sledeću nedelju je spreman.",
        plan_text_kw: "Plan za nedelju {kw} je spreman.",
        schicht: { FRUEH: "Jutarnja smena", SPAET: "Večernja smena", LANG: "Duga smena", BUERO: "Kancelarija" } },
  hu: { boerse_titel: "Szabad műszak", boerse_text: "{s}, {t}, {v}–{b}. Aki először visszaigazolja, azé a műszak.",
        erinnerung_titel: "Adja meg a rendelkezésre állását", erinnerung_text: "A(z) {kw}. hétre még hiányzik az adata. Határidő: {f}.",
        plan_titel: "Elkészült a beosztás", plan_text: "Elkészült a jövő heti beosztás.",
        plan_text_kw: "Elkészült a(z) {kw}. heti beosztás.",
        schicht: { FRUEH: "Korai műszak", SPAET: "Késői műszak", LANG: "Hosszú műszak", BUERO: "Iroda" } },
  ro: { boerse_titel: "Tură liberă", boerse_text: "{s}, {t}, {v}–{b}. Tura o primește cine confirmă primul.",
        erinnerung_titel: "Trimiteți disponibilitatea", erinnerung_text: "Lipsește încă disponibilitatea pentru săptămâna {kw}. Termen: {f}.",
        plan_titel: "Planul este gata", plan_text: "Planul pentru săptămâna viitoare este gata.",
        plan_text_kw: "Planul pentru săptămâna {kw} este gata.",
        schicht: { FRUEH: "Tura de dimineață", SPAET: "Tura de seară", LANG: "Tura lungă", BUERO: "Birou" } },
  es: { boerse_titel: "Turno libre", boerse_text: "{s}, {t}, {v}–{b}. El turno es para quien confirme primero.",
        erinnerung_titel: "Indique su disponibilidad", erinnerung_text: "Falta su disponibilidad para la semana {kw}. Plazo: {f}.",
        plan_titel: "Ya está el plan", plan_text: "Ya está disponible el plan de la próxima semana.",
        plan_text_kw: "Ya está disponible el plan de la semana {kw}.",
        schicht: { FRUEH: "Turno de mañana", SPAET: "Turno de tarde", LANG: "Turno largo", BUERO: "Oficina" } },
  el: { boerse_titel: "Ελεύθερη βάρδια", boerse_text: "{s}, {t}, {v}–{b}. Τη βάρδια παίρνει όποιος επιβεβαιώσει πρώτος.",
        erinnerung_titel: "Δηλώστε διαθεσιμότητα", erinnerung_text: "Λείπει ακόμη η δήλωσή σας για την εβδομάδα {kw}. Προθεσμία: {f}.",
        plan_titel: "Το πρόγραμμα είναι έτοιμο", plan_text: "Το πρόγραμμα της επόμενης εβδομάδας είναι έτοιμο.",
        plan_text_kw: "Το πρόγραμμα της εβδομάδας {kw} είναι έτοιμο.",
        schicht: { FRUEH: "Πρωινή βάρδια", SPAET: "Απογευματινή βάρδια", LANG: "Μεγάλη βάρδια", BUERO: "Γραφείο" } },
  pl: { boerse_titel: "Wolna zmiana", boerse_text: "{s}, {t}, {v}–{b}. Zmianę dostaje ten, kto pierwszy potwierdzi.",
        erinnerung_titel: "Podaj swoją dostępność", erinnerung_text: "Brakuje jeszcze Twojej dostępności na tydzień {kw}. Termin: {f}.",
        plan_titel: "Plan jest gotowy", plan_text: "Plan na przyszły tydzień jest gotowy.",
        plan_text_kw: "Plan na tydzień {kw} jest gotowy.",
        schicht: { FRUEH: "Zmiana poranna", SPAET: "Zmiana wieczorna", LANG: "Zmiana długa", BUERO: "Biuro" } },
};

function text(sprache: string, schluessel: string): any {
  const t = TEXTE[SPRACHEN.includes(sprache) ? sprache : "de"];
  return t[schluessel] ?? TEXTE.de[schluessel];
}
function fuellen(vorlage: string, werte: Record<string, string>) {
  return vorlage.replace(/\{(\w+)\}/g, (_m: string, k: string) => werte[k] ?? "");
}
const hhmm = (zeit: string) => String(zeit).slice(0, 5);

// "Mittwoch, 03.12." in der Sprache (Datum als JJJJ-MM-TT)
function tagText(sprache: string, datum: string) {
  const d = new Date(datum + "T12:00:00Z");
  const loc = LOCALE[sprache] ?? "de-DE";
  const wt = new Intl.DateTimeFormat(loc, { weekday: "long", timeZone: "Europe/Berlin" }).format(d);
  return wt + ", " + datum.slice(8, 10) + "." + datum.slice(5, 7) + ".";
}
// Frist "Freitag, 12:00" (Ortszeit Muenchen)
function fristText(sprache: string, frist: string) {
  const d = new Date(frist);
  const loc = LOCALE[sprache] ?? "de-DE";
  const wt = new Intl.DateTimeFormat(loc, { weekday: "long", timeZone: "Europe/Berlin" }).format(d);
  const zeit = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Europe/Berlin" }).format(d);
  return wt + ", " + zeit;
}
// ISO-Kalenderwoche eines Montags (JJJJ-MM-TT)
function kwNummer(montag: string) {
  const d = new Date(montag + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 3);                      // Donnerstag derselben Woche
  const jahrStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - jahrStart.getTime()) / 86400000 + 1) / 7);
}

function nachrichtBoerse(z: any) {
  const sprache = z.sprache;
  return {
    t: text(sprache, "boerse_titel"),
    b: fuellen(text(sprache, "boerse_text"), {
      s: text(sprache, "schicht")[z.schicht_id] ?? z.schicht_id,
      t: tagText(sprache, String(z.datum)), v: hhmm(z.beginn), b: hhmm(z.ende),
    }),
    z: "boerse",
    tag: "boerse-" + z.datum + "-" + hhmm(z.beginn),
  };
}
function nachrichtErinnerung(z: any) {
  const sprache = z.sprache;
  return {
    t: text(sprache, "erinnerung_titel"),
    b: fuellen(text(sprache, "erinnerung_text"), {
      kw: String(kwNummer(String(z.kw_start_datum))), f: fristText(sprache, String(z.frist)),
    }),
    z: "verf",
    tag: "erinnerung-" + z.kw_start_datum,
  };
}
// Montag der KOMMENDEN Woche (JJJJ-MM-TT), gemessen am heutigen Kalendertag in
// Muenchen (Europe/Berlin). Heute Montag -> Montag in 7 Tagen; Sonntag -> morgen.
function naechsterMontagBerlin(jetztMs: number) {
  const heute = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(jetztMs));                          // "2026-11-27"
  const d = new Date(heute + "T00:00:00Z");
  const wt = d.getUTCDay();                              // 0 = Sonntag, 1 = Montag
  d.setUTCDate(d.getUTCDate() + (wt === 0 ? 1 : 8 - wt));
  return d.toISOString().slice(0, 10);
}
// "Der Plan fuer naechste Woche ist da." nur, wenn kw = Montag der kommenden Woche;
// sonst "Der Plan fuer KW {kw} ist da." (Titel gleich).
function nachrichtPlan(z: any, naechsterMontag?: string) {
  const kw = String(z.kw_start_datum);
  const b = naechsterMontag && kw === naechsterMontag
    ? text(z.sprache, "plan_text")
    : fuellen(text(z.sprache, "plan_text_kw"), { kw: String(kwNummer(kw)) });
  return { t: text(z.sprache, "plan_titel"), b, z: "planung", tag: "plan-" + kw };
}
// Montag als JJJJ-MM-TT (echtes Datum, Wochentag Montag)
function istMontag(kw: unknown) {
  if (typeof kw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(kw)) return false;
  const d = new Date(kw + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === kw && d.getUTCDay() === 1;
}
function nachrichtTest(z: any) {
  return { t: text(z.sprache, "test_titel"), b: text(z.sprache, "test_text"), z: "start", tag: "test" };
}

// ---------------------------------------------------------------------
// Web Push: VAPID (RFC 8292) + Verschluesselung aes128gcm (RFC 8291)
// ---------------------------------------------------------------------
function b64uZuBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesZuB64u(b: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function verbinden(...teile: Uint8Array[]): Uint8Array {
  const laenge = teile.reduce((n, t) => n + t.length, 0);
  const out = new Uint8Array(laenge);
  let pos = 0;
  for (const t of teile) { out.set(t, pos); pos += t.length; }
  return out;
}
const utf8 = (s: string) => new TextEncoder().encode(s);

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, laenge: number) {
  const schluessel = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, schluessel, laenge * 8);
  return new Uint8Array(bits);
}

async function vapidSchluessel(oeffentlichB64u: string, privatB64u: string) {
  const pub = b64uZuBytes(oeffentlichB64u);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("VAPID_PUBLIC_KEY hat kein gueltiges Format.");
  const d = b64uZuBytes(privatB64u);
  if (d.length !== 32) throw new Error("VAPID_PRIVATE_KEY hat kein gueltiges Format.");
  const jwk = { kty: "EC", crv: "P-256", d: bytesZuB64u(d),
                x: bytesZuB64u(pub.slice(1, 33)), y: bytesZuB64u(pub.slice(33, 65)), ext: true };
  const privat = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return { privat, oeffentlichB64u };
}

async function vapidKopf(endpoint: string, vapid: any, subject: string, jetztSek: number) {
  const aud = new URL(endpoint).origin;
  const kopf = bytesZuB64u(utf8(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const inhalt = bytesZuB64u(utf8(JSON.stringify({ aud, exp: jetztSek + 12 * 3600, sub: subject })));
  const unsigniert = kopf + "." + inhalt;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.privat, utf8(unsigniert)));
  return "vapid t=" + unsigniert + "." + bytesZuB64u(sig) + ", k=" + vapid.oeffentlichB64u;
}

// Verschluesselter Koerper (Header + Chiffrat) nach RFC 8291.
// testSalz/testSchluessel nur fuer den Abgleich mit dem RFC-Beispiel (tests/push.test.js).
async function verschluesseln(p256dhB64u: string, authB64u: string, klartext: Uint8Array,
                              testSalz?: Uint8Array, testSchluessel?: any) {
  const uaPublic = b64uZuBytes(p256dhB64u);
  const authSecret = b64uZuBytes(authB64u);
  const as = testSchluessel ?? await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));

  const ikm = await hkdf(authSecret, ecdh, verbinden(utf8("WebPush: info\0"), uaPublic, asPublic), 32);
  const salz = testSalz ?? crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salz, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salz, ikm, utf8("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const chiffrat = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce },
    aesKey, verbinden(klartext, new Uint8Array([2]))));   // 0x02 = letzter Datensatz, kein Polster

  const rs = new Uint8Array([0, 0, 0x10, 0]);              // Datensatzgroesse 4096
  return verbinden(salz, rs, new Uint8Array([asPublic.length]), asPublic, chiffrat);
}

// Nur bekannte Push-Dienste (gleiche Liste wie der CHECK in 0017_push.sql), Pentest 2026-12 P2-9.
const PUSH_DIENST = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.push\.apple\.com)\//;
function pushAdresseErlaubt(endpoint: unknown) {
  if (typeof endpoint !== "string" || endpoint.length > 1000 || !PUSH_DIENST.test(endpoint)) return false;
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.username && !u.password && !u.port;
  } catch (_) {
    return false;
  }
}

// Ein Abo beliefern. Rueckgabe: "ok" | "weg" (404/410) | "fehler"
async function senden(abo: any, nachricht: any, vapid: any, subject: string, ttl: number) {
  try {
    if (!pushAdresseErlaubt(abo.endpoint)) {
      console.error("Push: Adresse nicht erlaubt, uebersprungen");
      return "fehler";
    }
    const koerper = await verschluesseln(abo.p256dh, abo.auth, utf8(JSON.stringify(nachricht)));
    const res = await fetch(abo.endpoint, {
      method: "POST",
      redirect: "manual",                         // keinen Weiterleitungen folgen
      signal: AbortSignal.timeout(10000),         // haengender Dienst blockiert den Lauf nicht
      headers: {
        "Authorization": await vapidKopf(abo.endpoint, vapid, subject, Math.floor(Date.now() / 1000)),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": String(ttl),
        "Urgency": "high",
      },
      body: koerper,
    });
    if (res.status === 404 || res.status === 410) return "weg";
    if (res.status >= 200 && res.status < 300) return "ok";
    console.error("Push-Dienst antwortet", res.status, new URL(abo.endpoint).host);
    return "fehler";
  } catch (e) {
    console.error("Push senden:", (e as any)?.message ?? e);
    return "fehler";
  }
}

function ttlBis(zeitpunkt: string | null, max: number) {
  if (!zeitpunkt) return max;
  const sek = Math.floor((new Date(zeitpunkt).getTime() - Date.now()) / 1000);
  return Math.max(60, Math.min(max, sek));
}

async function alleSenden(db: any, empfaenger: any[], bauen: (z: any) => any, ttl: (z: any) => number) {
  const vapidPub = (Deno.env.get("VAPID_PUBLIC_KEY") ?? "").trim();
  const vapidPriv = (Deno.env.get("VAPID_PRIVATE_KEY") ?? "").trim();
  const subject = (Deno.env.get("VAPID_SUBJECT") ?? "").trim();
  if (!vapidPub || !vapidPriv || !subject) throw new Error("VAPID-Secrets fehlen");
  const vapid = await vapidSchluessel(vapidPub, vapidPriv);

  const ok: number[] = [], weg: number[] = [];
  let fehler = 0;
  for (let i = 0; i < empfaenger.length; i += 20) {          // hoechstens 20 gleichzeitig
    const teil = empfaenger.slice(i, i + 20);
    const ergebnisse = await Promise.all(teil.map((z) => senden(z, bauen(z), vapid, subject, ttl(z))));
    ergebnisse.forEach((e, j) => {
      if (e === "ok") ok.push(teil[j].abo_id);
      else if (e === "weg") weg.push(teil[j].abo_id);
      else fehler++;
    });
  }
  if (ok.length || weg.length) {
    const { error } = await db.rpc("push_versand_ergebnis", { p_ok: ok, p_weg: weg });
    if (error) console.error("push_versand_ergebnis:", error.message);
  }
  return { geraete: empfaenger.length, gesendet: ok.length, entfernt: weg.length, fehler };
}

// ---------------------------------------------------------------------
// Erinnerung: Sperrzeiten (Vertrag lokal-werkzeuge/sperrzeiten-api.md, "Push")
// Keine Erinnerung an Personen, deren Urlaub ALLE offenen Tage der Zielwoche
// abdeckt (offen = week_days.gesperrt = false), und nicht an Personen mit
// employees.einsatz_ab nach dem letzten offenen Tag der Woche.
// Fehlt Tabelle/Spalte (Migration 0022/0023 noch nicht ausgefuehrt) oder
// scheitert eine Abfrage: wie bisher senden. Logs ohne Personendaten.
// ---------------------------------------------------------------------
async function sperrenFiltern(db: any, liste: any[]): Promise<any[]> {
  if (!liste.length) return liste;
  try {
    const aboIds = [...new Set(liste.map((z) => z.abo_id))];
    const { data: abos, error: aboFehler } = await db.from("push_abo").select("id, personalnummer").in("id", aboIds);
    if (aboFehler) { console.error("Erinnerung Sperrzeiten: push_abo nicht lesbar, ohne Filter:", aboFehler.message); return liste; }
    const pnVonAbo = new Map<any, string>();
    for (const a of abos ?? []) pnVonAbo.set(a.id, String(a.personalnummer));

    const wochen = [...new Set(liste.map((z) => String(z.kw_start_datum)))];
    const { data: tage, error: tageFehler } = await db.from("week_days").select("datum, kw_start_datum, gesperrt").in("kw_start_datum", wochen);
    if (tageFehler) { console.error("Erinnerung Sperrzeiten: week_days nicht lesbar, ohne Filter:", tageFehler.message); return liste; }
    const offen = new Map<string, string[]>();
    for (const t of tage ?? []) {
      if (t.gesperrt === true) continue;
      const kw = String(t.kw_start_datum);
      if (!offen.has(kw)) offen.set(kw, []);
      offen.get(kw)!.push(String(t.datum).slice(0, 10));
    }

    const pns = [...new Set([...pnVonAbo.values()])];
    if (!pns.length) return liste;
    let urlaub: any[] = [];
    const u = await db.from("urlaub").select("personalnummer, von, bis").in("personalnummer", pns);
    if (u.error) console.error("Erinnerung Sperrzeiten: urlaub nicht lesbar, ohne Urlaubsfilter:", u.error.message);
    else urlaub = u.data ?? [];
    const einsatzAb = new Map<string, string>();
    const e = await db.from("employees").select("personalnummer, einsatz_ab").in("personalnummer", pns);
    if (e.error) console.error("Erinnerung Sperrzeiten: einsatz_ab nicht lesbar, ohne Einsatzfilter:", e.error.message);
    else for (const z of e.data ?? []) if (z.einsatz_ab) einsatzAb.set(String(z.personalnummer), String(z.einsatz_ab).slice(0, 10));

    let ausgelassen = 0;
    const ergebnis = liste.filter((z) => {
      const pn = pnVonAbo.get(z.abo_id);
      const offeneTage = offen.get(String(z.kw_start_datum)) ?? [];
      if (!pn || !offeneTage.length) return true;
      const ganzUrlaub = offeneTage.every((t) => urlaub.some((x) =>
        String(x.personalnummer) === pn && String(x.von).slice(0, 10) <= t && t <= String(x.bis).slice(0, 10)));
      const letzterTag = offeneTage.reduce((m, t) => (t > m ? t : m));
      const ab = einsatzAb.get(pn);
      const vorEinsatz = !!ab && ab > letzterTag;
      if (ganzUrlaub || vorEinsatz) { ausgelassen++; return false; }
      return true;
    });
    if (ausgelassen) console.log("Erinnerung Sperrzeiten: " + ausgelassen + " Geraet(e) ausgelassen (Urlaub/Einsatzbeginn).");
    return ergebnis;
  } catch (fehler) {
    console.error("Erinnerung Sperrzeiten: Fehler, ohne Filter:", (fehler as any)?.message ?? fehler);
    return liste;
  }
}

function gleich(a: string, b: string) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

// --- Zweiter Faktor (Migration 0027, Regel 16c) --------------------------
// Stufe aal1/aal2 aus dem Token. Das Token ist vorher mit auth.getUser geprueft.
// Ohne atob, damit der Code auch im Test (vm) laeuft.
function aalAusToken(token: string): string {
  try {
    const b64 = (token.split(".")[1] || "").replace(/-/g, "+").replace(/_/g, "/");
    const z = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bits = 0, wert = 0, text = "";
    for (const c of b64) {
      const i = z.indexOf(c);
      if (i < 0) continue;
      wert = ((wert << 6) | i) & 0xffffff;
      bits += 6;
      if (bits >= 8) { bits -= 8; text += String.fromCharCode((wert >> bits) & 255); }
    }
    // Nur der oberste Wert zaehlt: user_metadata kann jeder Nutzer selbst beschreiben
    const daten = JSON.parse(text);
    const aal = daten && typeof daten === "object" && !Array.isArray(daten) ? daten.aal : "";
    return aal === "aal1" || aal === "aal2" ? aal : "";
  } catch {
    return "";
  }
}
// Die Regel steht nur in der Datenbank (Stufe A: Code noetig, sobald ein Faktor
// eingerichtet ist; Stufe B 0028: immer). Fehler = nicht erfuellt.
async function mfaErfuellt(db: any, userId: string, token: string): Promise<boolean> {
  const { data, error } = await db.rpc("mfa_erfuellt_fuer", { p_uid: userId, p_aal: aalAusToken(token) });
  return !error && data === true;
}
const MFA_TEXT = "Bitte mit dem Code aus Google Authenticator anmelden (zweiter Faktor).";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return antwort({ fehler: "Nur POST erlaubt." }, 405);

  let body: any;
  try { body = await req.json(); } catch { return antwort({ fehler: "Ungueltige Anfrage." }, 400); }
  const aktion = body?.aktion;

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
                          { auth: { persistSession: false } });

  // --- Erinnerung: nur der Cron mit dem Geheimwert -----------------------
  if (aktion === "erinnerung") {
    const soll = (Deno.env.get("PUSH_CRON_GEHEIMNIS") ?? "").trim();
    const ist = (req.headers.get("x-cron-geheimnis") ?? "").trim();
    if (soll.length < 32 || !gleich(soll, ist)) return antwort({ fehler: "Nicht erlaubt." }, 401);
    try {
      // Schluessel ZUERST pruefen: push_erinnerung_faellig vermerkt die Stufe als erledigt.
      // Fehlt ein Secret, darf die Erinnerung nicht stillschweigend "verbraucht" werden.
      await vapidSchluessel((Deno.env.get("VAPID_PUBLIC_KEY") ?? "").trim(), (Deno.env.get("VAPID_PRIVATE_KEY") ?? "").trim());
      if (!(Deno.env.get("VAPID_SUBJECT") ?? "").trim()) throw new Error("VAPID_SUBJECT fehlt");
      const { data, error } = await db.rpc("push_erinnerung_faellig", {});
      if (error) return antwort({ fehler: intern("push_erinnerung_faellig", error) }, 500);
      const empfaenger = await sperrenFiltern(db, Array.isArray(data) ? data : []);
      const erg = await alleSenden(db, empfaenger, nachrichtErinnerung, (z) => ttlBis(z.frist, 86400));
      return antwort(erg);
    } catch (e) {
      return antwort({ fehler: intern("erinnerung", e) }, 500);
    }
  }

  // --- Alles andere: angemeldeter Admin -----------------------------------
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  if (!token) return antwort({ fehler: "Nicht angemeldet." }, 401);
  const { data: userDaten, error: userFehler } = await db.auth.getUser(token);
  if (userFehler || !userDaten?.user) return antwort({ fehler: "Nicht angemeldet." }, 401);
  // Haupt-Admin und aktive Vertretung (Migration 0018); gesperrte Vertretung = 403,
  // ebenso Vertretung mit offenem Pflicht-Passwortwechsel (muss_pw_aendern).
  const { data: adminZeile } = await db.from("admins").select("user_id, aktiv, muss_pw_aendern").eq("user_id", userDaten.user.id).maybeSingle();
  if (!adminZeile || adminZeile.aktiv !== true || adminZeile.muss_pw_aendern === true) return antwort({ fehler: "Nur fuer Admins." }, 403);
  if (!(await mfaErfuellt(db, userDaten.user.id, token))) return antwort({ fehler: MFA_TEXT }, 403);

  try {
    if (aktion === "test") {
      const { data, error } = await db.rpc("push_abo_fuer_user", { p_user: userDaten.user.id });
      if (error) return antwort({ fehler: intern("push_abo_fuer_user", error) }, 500);
      if (!data || !data.length) return antwort({ fehler: "Auf diesem Konto ist kein Geraet fuer Push angemeldet." }, 404);
      return antwort(await alleSenden(db, data, nachrichtTest, () => 600));
    }
    if (aktion === "boerse") {
      const id = Number(body?.angebot_id);
      if (!Number.isInteger(id) || id <= 0) return antwort({ fehler: "angebot_id fehlt." }, 400);
      // Je Angebot nur einmal senden (Migration 0024, Pentest 2026-12 P2-10): Merker atomar setzen.
      const { data: frei, error: merkFehler } = await db.from("boerse_angebot")
        .update({ push_gesendet_am: new Date().toISOString() })
        .eq("id", id).is("push_gesendet_am", null).select("id");
      if (merkFehler) return antwort({ fehler: intern("boerse_angebot", merkFehler) }, 500);
      if (!frei || !frei.length) return antwort({ geraete: 0, gesendet: 0, entfernt: 0, fehler: 0, schon: true });
      const { data, error } = await db.rpc("push_boerse_empfaenger", { p_angebot_id: id });
      if (error) return antwort({ fehler: intern("push_boerse_empfaenger", error) }, 500);
      return antwort(await alleSenden(db, data ?? [], nachrichtBoerse, (z) => ttlBis(z.schluss, 6 * 3600)));
    }
    if (aktion === "plan") {
      const kw = body?.kw;
      if (!istMontag(kw)) return antwort({ fehler: "kw muss ein Montag sein (JJJJ-MM-TT)." }, 400);
      // Schon fuer diese Woche gesendet? Dann nichts tun (die RPC wuerde ebenso nichts liefern).
      const { data: logZeile, error: logFehler } = await db.from("push_plan_log")
        .select("kw_start_datum").eq("kw_start_datum", kw).maybeSingle();
      if (logFehler) return antwort({ fehler: intern("push_plan_log", logFehler) }, 500);
      if (logZeile) return antwort({ geraete: 0, gesendet: 0, entfernt: 0, fehler: 0, schon: true });
      // Vergleichsdatum fuer den Text VOR dem Vermerk bestimmen (wirft es, ist nichts verbraucht).
      const naechster = naechsterMontagBerlin(Date.now());
      // Schluessel ZUERST pruefen: push_plan_empfaenger vermerkt die Woche als erledigt.
      await vapidSchluessel((Deno.env.get("VAPID_PUBLIC_KEY") ?? "").trim(), (Deno.env.get("VAPID_PRIVATE_KEY") ?? "").trim());
      if (!(Deno.env.get("VAPID_SUBJECT") ?? "").trim()) throw new Error("VAPID_SUBJECT fehlt");
      const { data, error } = await db.rpc("push_plan_empfaenger", { p_kw: kw });
      if (error) return antwort({ fehler: intern("push_plan_empfaenger", error) }, 500);
      const empfaenger = Array.isArray(data) ? data : [];
      // Kam nichts an, wird der Log-Vermerk zurueckgenommen, damit ein spaeteres
      // Veroeffentlichen erneut sendet. Bei leerer Liste nur die eigene Zeile ohne
      // Empfaenger (empfaenger = 0): leer kann auch heissen, dass ein gleichzeitiger
      // Aufruf die Woche gerade sendet - dessen Vermerk bleibt.
      // Rueckgabe true = Vermerk zurueckgenommen. Ein zweiter Versuch fängt kurze Datenbank-Fehler ab;
      // scheitert auch er, meldet die Antwort vermerk_offen, damit die App es anzeigt (nicht still).
      const zuruecknehmen = async (nurOhneEmpfaenger: boolean): Promise<boolean> => {
        for (let versuch = 0; versuch < 2; versuch++) {
          const { error: zFehler } = await db.rpc("push_plan_log_zuruecknehmen",
            { p_kw: kw, p_nur_ohne_empfaenger: nurOhneEmpfaenger });
          if (!zFehler) return true;
          console.error("push_plan_log_zuruecknehmen:", zFehler.message);
        }
        return false;
      };
      if (!empfaenger.length) {
        const ok = await zuruecknehmen(true);
        return antwort({ geraete: 0, gesendet: 0, entfernt: 0, fehler: 0, grund: "keine_empfaenger", ...(ok ? {} : { vermerk_offen: true }) });
      }
      let erg;
      try {
        erg = await alleSenden(db, empfaenger, (z) => nachrichtPlan(z, naechster), () => 3 * 86400);
      } catch (e) {
        const ok = await zuruecknehmen(false);
        return antwort({ fehler: intern("plan", e), ...(ok ? {} : { vermerk_offen: true }) }, 500);
      }
      if (erg.gesendet === 0) {
        const ok = await zuruecknehmen(false);
        return antwort({ ...erg, grund: "nicht_zugestellt", ...(ok ? {} : { vermerk_offen: true }) });
      }
      return antwort(erg);
    }
    return antwort({ fehler: "Unbekannte Aktion." }, 400);
  } catch (e) {
    return antwort({ fehler: intern(String(aktion), e) }, 500);
  }
});
