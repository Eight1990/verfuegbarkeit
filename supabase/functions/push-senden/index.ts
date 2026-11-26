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
// - aktion "erinnerung"  (nur Cron, Kopfzeile x-cron-geheimnis)
//     -> an Personen ohne Abgabe, wenn eine Erinnerungsstufe faellig ist
//
// Abgelaufene Abos (Antwort 404/410 vom Push-Dienst) werden geloescht.
// Wie die anderen Functions prueft diese die Anmeldung selbst; der Schalter
// "Verify JWT with legacy secret" muss AUS sein (stellt Max).
//
// Secrets (Werte setzt Max im Dashboard, nie im Code):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_CRON_GEHEIMNIS
// =====================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": Deno.env.get("ERLAUBTE_ORIGIN") ?? "https://eight1990.github.io",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function antwort(daten: unknown, status = 200) {
  return new Response(JSON.stringify(daten), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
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
        schicht: { FRUEH: "Frühschicht", SPAET: "Spätschicht", LANG: "Lange Schicht", BUERO: "Büro" } },
  en: { boerse_titel: "Shift available", boerse_text: "{s} on {t}, {v}–{b}. First to confirm gets the shift.",
        erinnerung_titel: "Submit your availability", erinnerung_text: "Your availability for week {kw} is missing. Deadline: {f}.",
        test_titel: "Test message", test_text: "Push notifications work on this device.",
        schicht: { FRUEH: "Early shift", SPAET: "Late shift", LANG: "Long shift", BUERO: "Office" } },
  uk: { boerse_titel: "Вільна зміна", boerse_text: "{s}, {t}, {v}–{b}. Зміну отримає той, хто першим підтвердить.",
        erinnerung_titel: "Подайте доступність", erinnerung_text: "Ще немає ваших даних на тиждень {kw}. Термін: {f}.",
        schicht: { FRUEH: "Рання зміна", SPAET: "Пізня зміна", LANG: "Довга зміна", BUERO: "Офіс" } },
  tr: { boerse_titel: "Boş vardiya", boerse_text: "{s}, {t}, {v}–{b}. İlk onaylayan vardiyayı alır.",
        erinnerung_titel: "Uygunluğunuzu bildirin", erinnerung_text: "{kw}. hafta için bilginiz eksik. Son tarih: {f}.",
        schicht: { FRUEH: "Sabah vardiyası", SPAET: "Akşam vardiyası", LANG: "Uzun vardiya", BUERO: "Ofis" } },
  bs: { boerse_titel: "Slobodna smjena", boerse_text: "{s}, {t}, {v}–{b}. Smjenu dobija ko prvi potvrdi.",
        erinnerung_titel: "Unesite dostupnost", erinnerung_text: "Za sedmicu {kw} još nedostaje vaš unos. Rok: {f}.",
        schicht: { FRUEH: "Jutarnja smjena", SPAET: "Večernja smjena", LANG: "Duga smjena", BUERO: "Kancelarija" } },
  hr: { boerse_titel: "Slobodna smjena", boerse_text: "{s}, {t}, {v}–{b}. Smjenu dobiva tko prvi potvrdi.",
        erinnerung_titel: "Unesite dostupnost", erinnerung_text: "Za tjedan {kw} još nedostaje vaš unos. Rok: {f}.",
        schicht: { FRUEH: "Jutarnja smjena", SPAET: "Večernja smjena", LANG: "Duga smjena", BUERO: "Ured" } },
  sr: { boerse_titel: "Slobodna smena", boerse_text: "{s}, {t}, {v}–{b}. Smenu dobija ko prvi potvrdi.",
        erinnerung_titel: "Unesite dostupnost", erinnerung_text: "Za nedelju {kw} još nedostaje vaš unos. Rok: {f}.",
        schicht: { FRUEH: "Jutarnja smena", SPAET: "Večernja smena", LANG: "Duga smena", BUERO: "Kancelarija" } },
  hu: { boerse_titel: "Szabad műszak", boerse_text: "{s}, {t}, {v}–{b}. Aki először visszaigazolja, azé a műszak.",
        erinnerung_titel: "Adja meg a rendelkezésre állását", erinnerung_text: "A(z) {kw}. hétre még hiányzik az adata. Határidő: {f}.",
        schicht: { FRUEH: "Korai műszak", SPAET: "Késői műszak", LANG: "Hosszú műszak", BUERO: "Iroda" } },
  ro: { boerse_titel: "Tură liberă", boerse_text: "{s}, {t}, {v}–{b}. Tura o primește cine confirmă primul.",
        erinnerung_titel: "Trimiteți disponibilitatea", erinnerung_text: "Lipsește încă disponibilitatea pentru săptămâna {kw}. Termen: {f}.",
        schicht: { FRUEH: "Tura de dimineață", SPAET: "Tura de seară", LANG: "Tura lungă", BUERO: "Birou" } },
  es: { boerse_titel: "Turno libre", boerse_text: "{s}, {t}, {v}–{b}. El turno es para quien confirme primero.",
        erinnerung_titel: "Indique su disponibilidad", erinnerung_text: "Falta su disponibilidad para la semana {kw}. Plazo: {f}.",
        schicht: { FRUEH: "Turno de mañana", SPAET: "Turno de tarde", LANG: "Turno largo", BUERO: "Oficina" } },
  el: { boerse_titel: "Ελεύθερη βάρδια", boerse_text: "{s}, {t}, {v}–{b}. Τη βάρδια παίρνει όποιος επιβεβαιώσει πρώτος.",
        erinnerung_titel: "Δηλώστε διαθεσιμότητα", erinnerung_text: "Λείπει ακόμη η δήλωσή σας για την εβδομάδα {kw}. Προθεσμία: {f}.",
        schicht: { FRUEH: "Πρωινή βάρδια", SPAET: "Απογευματινή βάρδια", LANG: "Μεγάλη βάρδια", BUERO: "Γραφείο" } },
  pl: { boerse_titel: "Wolna zmiana", boerse_text: "{s}, {t}, {v}–{b}. Zmianę dostaje ten, kto pierwszy potwierdzi.",
        erinnerung_titel: "Podaj swoją dostępność", erinnerung_text: "Brakuje jeszcze Twojej dostępności na tydzień {kw}. Termin: {f}.",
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

// Ein Abo beliefern. Rueckgabe: "ok" | "weg" (404/410) | "fehler"
async function senden(abo: any, nachricht: any, vapid: any, subject: string, ttl: number) {
  try {
    const koerper = await verschluesseln(abo.p256dh, abo.auth, utf8(JSON.stringify(nachricht)));
    const res = await fetch(abo.endpoint, {
      method: "POST",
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

function gleich(a: string, b: string) {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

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
      const erg = await alleSenden(db, data ?? [], nachrichtErinnerung, (z) => ttlBis(z.frist, 86400));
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
  const { data: adminZeile } = await db.from("admins").select("user_id").eq("user_id", userDaten.user.id).maybeSingle();
  if (!adminZeile) return antwort({ fehler: "Nur fuer Admins." }, 403);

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
      const { data, error } = await db.rpc("push_boerse_empfaenger", { p_angebot_id: id });
      if (error) return antwort({ fehler: intern("push_boerse_empfaenger", error) }, 500);
      return antwort(await alleSenden(db, data ?? [], nachrichtBoerse, (z) => ttlBis(z.schluss, 6 * 3600)));
    }
    return antwort({ fehler: "Unbekannte Aktion." }, 400);
  } catch (e) {
    return antwort({ fehler: intern(String(aktion), e) }, 500);
  }
});
