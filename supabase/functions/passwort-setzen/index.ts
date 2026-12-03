// =====================================================================
// Edge Function: passwort-setzen
//
// Der angemeldete Mitarbeiter legt sein eigenes Passwort fest. Pflicht
// nach dem ersten Login mit dem Startpasswort.
//
// Seit Migration 0018 (Entscheidung Max 2026-11-27) auch fuer die AKTIVE
// Vertretung (admins: rolle 'disponent', aktiv): Passwort setzen und
// admins.muss_pw_aendern loeschen. Erst danach liefert is_admin() fuer sie
// true. Das neue Passwort darf nicht dem Startpasswort entsprechen
// (Fingerabdruck admins.start_fp, gesetzt von vertretung-verwalten).
// Der Haupt-Admin bekommt hier weiter 403.
//
// Die Personalnummer kommt aus dem Anmelde-Token, nicht aus der Anfrage:
// jeder kann nur sein eigenes Passwort aendern. Die Regeln werden hier
// geprueft, nicht nur im Browser. Passwort und Flag werden zusammen
// gesetzt, damit das Flag nicht ohne echte Aenderung fallen kann.
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const EIGEN_PASSWORT_MIN_LAENGE = 8;
const VERTRETUNG_PASSWORT_MIN_LAENGE = 12;  // gleiche Zahl in index.html (CONFIG.PASSWORT_MIN_VERTRETUNG)
const PASSWORT_MAX_LAENGE = 72;

const cors = {
  // Ohne gesetztes Secret gilt die feste App-Adresse, nie "alle".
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

async function fingerabdruck(personalnummer: string, passwort: string, pepper: string) {
  const roh = new TextEncoder().encode(`${personalnummer}:${passwort}:${pepper}`);
  const hash = await crypto.subtle.digest("SHA-256", roh);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Fingerabdruck-Geheimnis: eigenes Secret FP_GEHEIMNIS, falls gesetzt, sonst wie
// bisher der Service-Role-Key. So haengen die Fingerabdruecke nicht mehr am
// Generalschluessel (ein Schluesselwechsel setzt dann keine Passwoerter zurueck).
function fpGeheimnisse(serviceKey: string): string[] {
  const eigen = (Deno.env.get("FP_GEHEIMNIS") ?? "").trim();
  return eigen && eigen !== serviceKey ? [eigen, serviceKey] : [serviceKey];
}

// Alle Sitzungen einer Person beenden (Funktion aus Migration 0014).
// Scheitert das, laeuft der Vorgang trotzdem weiter; der Fehler steht im Log.
async function sitzungenBeenden(admin: any, userId: string, ausser: string | null = null) {
  try {
    const { error } = await admin.rpc("sitzungen_beenden", { p_user_id: userId, p_ausser: ausser });
    if (error) { console.error("sitzungen_beenden:", error.message); return false; }
    return true;
  } catch (e) {
    console.error("sitzungen_beenden:", e);
    return false;
  }
}

// Interne Fehlertexte nicht nach aussen geben: Einzelheiten nur ins Log.
function intern(wo: string, e: any) {
  console.error(wo + ":", e?.message ?? e);
  return "Interner Fehler (" + wo + "). Bitte spaeter erneut versuchen.";
}

// Kennung der aktuellen Sitzung aus dem (bereits geprueften) Anmelde-Token.
function sitzungAusToken(token: string): string | null {
  try {
    const teil = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const daten = JSON.parse(atob(teil + "=".repeat((4 - (teil.length % 4)) % 4)));
    const id = String(daten?.session_id ?? "");
    return /^[0-9a-f-]{36}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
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

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

  // --- Aufrufer pruefen ---------------------------------------------
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  if (!token) return antwort({ fehler: "Nicht angemeldet." }, 401);

  const { data: userDaten, error: userFehler } = await admin.auth.getUser(token);
  if (userFehler || !userDaten?.user) return antwort({ fehler: "Nicht angemeldet." }, 401);

  const { data: mitarbeiter, error: ladeFehler } = await admin
    .from("employees")
    .select("personalnummer, aktiv, passwort_fp")
    .eq("user_id", userDaten.user.id)
    .maybeSingle();

  if (ladeFehler) return antwort({ fehler: intern("Laden", ladeFehler) }, 500);

  // Kein Mitarbeiter: ist es die AKTIVE Vertretung? (Haupt-Admin: nein)
  let vertretung: any = null;
  if (!mitarbeiter) {
    const { data: az, error: azFehler } = await admin
      .from("admins")
      .select("user_id, rolle, aktiv, start_fp")
      .eq("user_id", userDaten.user.id)
      .maybeSingle();
    if (azFehler) return antwort({ fehler: intern("Laden", azFehler) }, 500);
    if (az && az.rolle === "disponent" && az.aktiv === true) vertretung = az;
  }
  if (!vertretung && (!mitarbeiter || !mitarbeiter.aktiv)) {
    return antwort({ fehler: "Kein Mitarbeiter-Zugang." }, 403);
  }
  // Vertretung mit eingerichtetem zweitem Faktor: Passwort nur mit Code aendern.
  // Beim ersten Wechsel (noch kein Faktor) geht es ohne Code.
  if (vertretung && aalAusToken(token) !== "aal2") {
    const { data: hatFaktor, error: faktorFehler } = await admin.rpc("mfa_hat_faktor", { p_uid: userDaten.user.id });
    if (faktorFehler) return antwort({ fehler: intern("Zweiter Faktor", faktorFehler) }, 500);
    if (hatFaktor === true) return antwort({ fehler: MFA_TEXT }, 403);
  }

  // --- Eingabe pruefen ----------------------------------------------
  let body: any;
  try {
    body = await req.json();
  } catch {
    return antwort({ fehler: "Ungueltige Daten." }, 400);
  }

  // Bewusst ohne trim: Leerzeichen am Rand gehoeren zum Passwort.
  const pw = String(body?.passwort ?? "");

  // Vertretung (Entscheidung Max 2026-11-27): mindestens 12 Zeichen; Mitarbeitende 8.
  const minLaenge = vertretung ? VERTRETUNG_PASSWORT_MIN_LAENGE : EIGEN_PASSWORT_MIN_LAENGE;
  if (pw.length < minLaenge) {
    return antwort({ fehler: `Passwort muss mindestens ${minLaenge} Zeichen haben.` }, 400);
  }
  if (pw.length > PASSWORT_MAX_LAENGE) {
    return antwort({ fehler: `Passwort darf hoechstens ${PASSWORT_MAX_LAENGE} Zeichen haben.` }, 400);
  }
  if (!/[0-9]/.test(pw)) {
    return antwort({ fehler: "Passwort muss mindestens eine Ziffer enthalten." }, 400);
  }
  if (!/[^\p{L}\p{N}]/u.test(pw)) {
    return antwort({ fehler: "Passwort muss mindestens ein Sonderzeichen enthalten." }, 400);
  }

  // Fingerabdruck-Kennung: Personalnummer bzw. "vertretung:<user_id>"
  // (gleiche Bildung wie in vertretung-verwalten).
  const kennung = vertretung ? "vertretung:" + userDaten.user.id : (mitarbeiter.personalnummer as string);
  const startFp = vertretung ? (vertretung.start_fp ?? "") : mitarbeiter.passwort_fp;
  let wieStart = false;
  for (const geheimnis of fpGeheimnisse(serviceKey)) {
    if (startFp && (await fingerabdruck(kennung, pw, geheimnis)) === startFp) wieStart = true;
  }
  if (wieStart) {
    return antwort({ fehler: "Das neue Passwort darf nicht dem Startpasswort entsprechen." }, 400);
  }

  // --- Passwort setzen, dann Flag loeschen ----------------------------
  const { error: setzFehler } = await admin.auth.admin.updateUserById(userDaten.user.id, {
    password: pw,
  });
  if (setzFehler) return antwort({ fehler: intern("Passwort setzen", setzFehler) }, 500);

  if (vertretung) {
    // Flag nur bei weiterhin aktiver Vertretung loeschen (bedingtes Update).
    const { error: vFehler } = await admin
      .from("admins")
      .update({ muss_pw_aendern: false, start_fp: null })
      .eq("user_id", userDaten.user.id)
      .eq("rolle", "disponent")
      .eq("aktiv", true);
    if (vFehler) return antwort({ fehler: intern("Speichern", vFehler) }, 500);
    const eigeneV = sitzungAusToken(token);
    if (eigeneV) await sitzungenBeenden(admin, userDaten.user.id, eigeneV);
    return antwort({ ok: true });
  }

  const pn = mitarbeiter.personalnummer as string;
  // passwort_fp bleibt unveraendert: der Stammlisten-Import erkennt so
  // "Liste unveraendert" und laesst das eigene Passwort in Ruhe.
  const { error: updFehler } = await admin
    .from("employees")
    .update({ muss_pw_aendern: false })
    .eq("personalnummer", pn);
  if (updFehler) return antwort({ fehler: intern("Speichern", updFehler) }, 500);

  // Alle ANDEREN Sitzungen beenden (z. B. jemand, der mit dem Startpasswort
  // noch angemeldet ist). Die aktuelle Sitzung bleibt bestehen.
  const eigene = sitzungAusToken(token);
  if (eigene) await sitzungenBeenden(admin, userDaten.user.id, eigene);

  return antwort({ ok: true });
});
