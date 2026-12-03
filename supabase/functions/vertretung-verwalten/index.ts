// =====================================================================
// Edge Function: vertretung-verwalten
//
// Disponenten-Konto fuer Max' Vertretung (Vertrag: lokal-werkzeuge/
// vertretung-api.md; Entscheidungen Max 2026-11-26). Immer nur EINE aktive
// Vertretung. Nur der Haupt-Admin (admins: aktiv und rolle = 'admin') darf
// diese Function nutzen.
//
// - aktion "status"
//     { ok: true, vertretung: null | { user_id, email, aktiv, angelegt_am,
//       pw_wechsel_offen, briefkasten, pruefcode },
//       frueher: [ { email, gesperrt_am } ] }
// - aktion "wechseln" { email }
//     Bisherige aktive Vertretung sperren, neues Konto mit zufaelligem
//     Startpasswort anlegen, admins-Zeile (rolle 'disponent') einfuegen.
//     Antwort { ok, reaktiviert, user_id, email, startpasswort } – das
//     Startpasswort steht NUR in dieser Antwort und wird nie geloggt.
//     Pflicht-Passwortwechsel (Entscheidung Max 2026-11-27): admins.
//     muss_pw_aendern = true und start_fp; erst passwort-setzen gibt die
//     Rechte frei (is_admin()).
//     Gehoert die E-Mail einer FRUEHEREN (gesperrten) Vertretung, wird
//     dieses Konto reaktiviert (reaktiviert: true): neues Startpasswort,
//     Bann weg, Briefkasten geloescht, aktiv=true, Passwortwechsel Pflicht.
//     Abgelehnt (409): Mitarbeiter, Haupt-Admin, Konto ohne admins-Zeile,
//     schon aktive Vertretung, Schluessel-Kopie noch im Tresor
//     (grund "kopie_im_tresor").
// - aktion "sperren"
//     Aktive Vertretung: aktiv=false, gesperrt_am, Konto bannen, Sitzungen
//     beenden, Briefkasten (tresor_zugang) loeschen. Bei allen frueher
//     gesperrten Vertretungen werden Bann, Sitzungsende und Briefkasten-
//     Loeschen idempotent nachgeholt. Antwort { ok, aktion, gesperrt: Anzahl,
//     email, nachgearbeitet, probleme[, hinweis] }. Schluessel-Kopie im
//     Tresor entfernt danach der Browser des Haupt-Admins (tresor.js).
//
// Der Service-Role-Key steckt ausschliesslich hier auf dem Server.
// =====================================================================

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const EMAIL_DOMAIN_MITARBEITER = "ma.zig.invalid";
const EMAIL_MAX_LAENGE = 254;
const BAN_DAUER = "876000h"; // ca. 100 Jahre = dauerhaft gesperrt
const STARTPASSWORT_LAENGE = 20;
// Ohne leicht verwechselbare Zeichen (0/O, 1/l/I), damit es sich abtippen laesst.
const ZEICHEN_KLEIN = "abcdefghijkmnopqrstuvwxyz";
const ZEICHEN_GROSS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const ZEICHEN_ZIFFER = "23456789";
const ZEICHEN_SONDER = "-_.!?#+*";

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
    // Antworten koennen ein Startpasswort enthalten: nie zwischenspeichern (Pentest 2026-12).
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// Interne Fehlertexte nicht nach aussen geben: Einzelheiten nur ins Log.
function intern(wo: string, e: any) {
  console.error(wo + ":", e?.message ?? e);
  return "Interner Fehler (" + wo + "). Bitte spaeter erneut versuchen.";
}

// Fingerabdruck des Startpassworts (gleiche Bildung wie passwort-setzen:
// SHA-256 ueber "<kennung>:<passwort>:<geheimnis>", Kennung hier
// "vertretung:<user_id>"). Damit lehnt passwort-setzen "neues = Startpasswort" ab.
async function fingerabdruck(kennung: string, passwort: string, pepper: string) {
  const roh = new TextEncoder().encode(`${kennung}:${passwort}:${pepper}`);
  const hash = await crypto.subtle.digest("SHA-256", roh);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
// Wie passwort-setzen: eigenes Secret FP_GEHEIMNIS, sonst Service-Role-Key.
function fpGeheimnis(serviceKey: string): string {
  const eigen = (Deno.env.get("FP_GEHEIMNIS") ?? "").trim();
  return eigen || serviceKey;
}

// Steht im Tresor (Huelle v2) noch eine Schluessel-Kopie fuer diese user_id?
// Dann darf das Konto NICHT reaktiviert werden: sie gaelte sonst sofort als
// freigegeben. Max muss vorher den Schluessel wechseln (Rotation in der App).
// Rueckgabe true/false; nicht lesbare Huelle -> Fehler (fail closed).
async function kopieImTresor(admin: any, userId: string): Promise<boolean> {
  const { data, error } = await admin
    .from("app_dateien")
    .select("inhalt_base64")
    .eq("schluessel", "stammliste_tresor")
    .maybeSingle();
  if (error) throw error;
  if (!data || !data.inhalt_base64) return false;
  const bytes = Uint8Array.from(atob(String(data.inhalt_base64)), (c) => c.charCodeAt(0));
  const huelle = JSON.parse(new TextDecoder().decode(bytes));
  if (!huelle || typeof huelle !== "object") throw new Error("Huelle nicht lesbar");
  if (huelle.v !== 2) return false;   // v1 kennt keine Vertretungs-Kopien
  if (!Array.isArray(huelle.zugaenge)) throw new Error("Huelle v2 ohne zugaenge");
  return huelle.zugaenge.some((z: any) => z && z.an === userId);
}

// Alle Sitzungen einer Person beenden (Funktion aus Migration 0014).
async function sitzungenBeenden(admin: any, userId: string) {
  try {
    const { error } = await admin.rpc("sitzungen_beenden", { p_user_id: userId, p_ausser: null });
    if (error) { console.error("sitzungen_beenden:", error.message); return false; }
    return true;
  } catch (e) {
    console.error("sitzungen_beenden:", e);
    return false;
  }
}

// Anmeldekonto zu einer E-Mail suchen (seitenweise, wie mitarbeiter-verwalten)
async function kontoNachEmail(admin: any, email: string) {
  for (let seite = 1; seite <= 20; seite++) {
    const { data, error } = await admin.auth.admin.listUsers({ page: seite, perPage: 1000 });
    if (error) throw error;
    const treffer = data.users.find((u: any) => (u.email ?? "").toLowerCase() === email);
    if (treffer) return treffer;
    if (data.users.length < 1000) return null;
  }
  return null;
}

// E-Mail streng pruefen; liefert Fehlertext oder null
function emailFehler(email: string): string | null {
  if (!email) return "E-Mail fehlt.";
  if (email.length > EMAIL_MAX_LAENGE) return "E-Mail ist zu lang.";
  const m = /^([a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9])?)@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})$/.exec(email);
  if (!m || m[1].includes("..")) return "E-Mail ist ungueltig.";
  if (m[2] === EMAIL_DOMAIN_MITARBEITER || m[2].endsWith("." + EMAIL_DOMAIN_MITARBEITER)) {
    return "Diese E-Mail-Art ist fuer Mitarbeiter-Zugaenge reserviert.";
  }
  return null;
}

// Gleichverteilte Zufallszahl 0..n-1 (ohne Modulo-Schiefe)
function zufallsIndex(n: number): number {
  const grenze = 256 - (256 % n);
  const puffer = new Uint8Array(1);
  for (;;) {
    crypto.getRandomValues(puffer);
    if (puffer[0] < grenze) return puffer[0] % n;
  }
}

// Kryptografisch zufaelliges Startpasswort mit Klein-, Grossbuchstaben,
// Ziffer und Sonderzeichen. Wird nie geloggt.
function startpasswortErzeugen(): string {
  const alle = ZEICHEN_KLEIN + ZEICHEN_GROSS + ZEICHEN_ZIFFER + ZEICHEN_SONDER;
  for (;;) {
    let pw = "";
    for (let i = 0; i < STARTPASSWORT_LAENGE; i++) pw += alle[zufallsIndex(alle.length)];
    const hat = (zeichen: string) => [...pw].some((c) => zeichen.includes(c));
    if (hat(ZEICHEN_KLEIN) && hat(ZEICHEN_GROSS) && hat(ZEICHEN_ZIFFER) && hat(ZEICHEN_SONDER)) return pw;
  }
}

// Vertretung sperren und Nacharbeit nachholen.
// 1. Jede AKTIVE Vertretung: zuerst die Rechte entziehen (aktiv=false wirkt
//    sofort auf RLS und Functions).
// 2. Fuer ALLE gesperrten Vertretungen (auch fruehere, deren Sperren frueher
//    nur teilweise geklappt hat) idempotent: Konto bannen, Sitzungen beenden,
//    Briefkasten loeschen. So holt jeder weitere Aufruf Fehlendes nach.
// Teilfehler kommen je Konto als Hinweis zurueck, nichts wird verschluckt.
type SperrErgebnis = {
  gesperrt: { user_id: string; email: string | null }[];
  nachgearbeitet: number;
  probleme: string[];
  problemeNeu: string[];
};
async function sperrenUndNachholen(admin: any): Promise<{ fehler: string } | SperrErgebnis> {
  const { data: zeilen, error: ladeFehler } = await admin
    .from("admins")
    .select("user_id, email, aktiv")
    .eq("rolle", "disponent");
  if (ladeFehler) return { fehler: intern("Laden", ladeFehler) };

  const gesperrt: { user_id: string; email: string | null }[] = [];
  for (const z of (zeilen ?? []).filter((x: any) => x.aktiv === true)) {
    const { error: updFehler } = await admin
      .from("admins")
      .update({ aktiv: false, gesperrt_am: new Date().toISOString() })
      .eq("user_id", z.user_id)
      .eq("rolle", "disponent");
    if (updFehler) return { fehler: intern("Sperren", updFehler) };
    gesperrt.push({ user_id: z.user_id, email: z.email ?? null });
  }

  const probleme: string[] = [];
  const problemeNeu: string[] = [];
  const neuIds = new Set(gesperrt.map((g) => g.user_id));
  for (const z of zeilen ?? []) {
    const wer = (z.email ?? "Vertretung") + ": ";
    const eigene: string[] = [];
    try {
      const { error } = await admin.auth.admin.updateUserById(z.user_id, { ban_duration: BAN_DAUER });
      if (error) throw error;
    } catch (e: any) {
      console.error("Bannen:", e?.message ?? e);
      eigene.push(wer + "Anmeldekonto konnte nicht gebannt werden (Rechte sind trotzdem entzogen).");
    }
    if (!(await sitzungenBeenden(admin, z.user_id))) {
      eigene.push(wer + "Laufende Sitzungen konnten nicht beendet werden.");
    }
    try {
      const { error } = await admin.from("tresor_zugang").delete().eq("user_id", z.user_id);
      if (error) throw error;
    } catch (e: any) {
      console.error("Briefkasten loeschen:", e?.message ?? e);
      eigene.push(wer + "Briefkasten (tresor_zugang) konnte nicht geloescht werden.");
    }
    probleme.push(...eigene);
    if (neuIds.has(z.user_id)) problemeNeu.push(...eigene);
  }
  return { gesperrt, nachgearbeitet: (zeilen ?? []).length, probleme, problemeNeu };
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

  // --- 1. Aufrufer pruefen: nur der Haupt-Admin ------------------------
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  if (!token) return antwort({ fehler: "Nicht angemeldet." }, 401);

  const { data: userDaten, error: userFehler } = await admin.auth.getUser(token);
  if (userFehler || !userDaten?.user) return antwort({ fehler: "Nicht angemeldet." }, 401);

  const { data: adminZeile } = await admin
    .from("admins")
    .select("user_id, aktiv, rolle")
    .eq("user_id", userDaten.user.id)
    .maybeSingle();
  if (!adminZeile || adminZeile.aktiv !== true || adminZeile.rolle !== "admin") {
    return antwort({ fehler: "Nur der Haupt-Admin darf die Vertretung verwalten." }, 403);
  }
  if (!(await mfaErfuellt(admin, userDaten.user.id, token))) return antwort({ fehler: MFA_TEXT }, 403);

  // --- 2. Eingabe lesen ----------------------------------------------
  let body: any;
  try {
    body = await req.json();
  } catch {
    return antwort({ fehler: "Ungueltige Daten." }, 400);
  }
  const aktion = String(body?.aktion ?? "");

  // --- 3a. Status ------------------------------------------------------
  if (aktion === "status") {
    const { data: zeilen, error } = await admin
      .from("admins")
      .select("user_id, email, aktiv, erstellt_am, gesperrt_am, muss_pw_aendern")
      .eq("rolle", "disponent");
    if (error) return antwort({ fehler: intern("Laden", error) }, 500);

    const aktiv = (zeilen ?? []).find((z: any) => z.aktiv === true) ?? null;
    let vertretung = null;
    if (aktiv) {
      const { data: kasten, error: kFehler } = await admin
        .from("tresor_zugang")
        .select("user_id, pruefcode")
        .eq("user_id", aktiv.user_id)
        .maybeSingle();
      if (kFehler) return antwort({ fehler: intern("Laden", kFehler) }, 500);
      vertretung = {
        user_id: aktiv.user_id,
        email: aktiv.email ?? null,
        aktiv: true,
        angelegt_am: aktiv.erstellt_am ?? null,
        pw_wechsel_offen: aktiv.muss_pw_aendern === true,
        briefkasten: !!kasten,
        pruefcode: kasten?.pruefcode ?? null,
      };
    }
    const frueher = (zeilen ?? [])
      .filter((z: any) => z.aktiv !== true)
      .map((z: any) => ({ email: z.email ?? null, gesperrt_am: z.gesperrt_am ?? null }))
      .sort((a: any, b: any) => String(b.gesperrt_am ?? "").localeCompare(String(a.gesperrt_am ?? "")));
    return antwort({ ok: true, vertretung, frueher });
  }

  // --- 3b. Sperren -----------------------------------------------------
  if (aktion === "sperren") {
    // Antwort immer 200 (ausser Ladefehler): gesperrt = Anzahl jetzt gesperrter
    // aktiver Vertretungen (0 oder 1), nachgearbeitet = Anzahl geprueft gesperrter
    // Konten, probleme = Teilfehler je Konto (ein weiterer Aufruf holt sie nach).
    const erg = await sperrenUndNachholen(admin);
    if ("fehler" in erg) return antwort({ fehler: erg.fehler }, 500);
    const antwortDaten: any = {
      ok: erg.probleme.length === 0,
      aktion,
      gesperrt: erg.gesperrt.length,
      email: erg.gesperrt.length ? erg.gesperrt[erg.gesperrt.length - 1].email : null,
      nachgearbeitet: erg.nachgearbeitet,
      probleme: erg.probleme,
    };
    if (!erg.gesperrt.length) antwortDaten.hinweis = "Es gab keine aktive Vertretung.";
    return antwort(antwortDaten);
  }

  // --- 3c. Wechseln ----------------------------------------------------
  if (aktion === "wechseln") {
    const email = String(body?.email ?? "").trim().toLowerCase();
    const ef = emailFehler(email);
    if (ef) return antwort({ fehler: ef }, 400);

    // Alles pruefen, BEVOR die bisherige Vertretung gesperrt wird.
    // Bestehendes Konto: nur eine FRUEHERE (gesperrte) Vertretung wird
    // reaktiviert (Entscheidung Max 2026-11-27). Mitarbeiter, Haupt-Admin,
    // Konto ohne admins-Zeile und die gerade aktive Vertretung: 409.
    let reaktivierenId: string | null = null;
    try {
      const konto = await kontoNachEmail(admin, email);
      if (konto) {
        const { data: az, error: azFehler } = await admin
          .from("admins")
          .select("user_id, rolle, aktiv")
          .eq("user_id", konto.id)
          .maybeSingle();
        if (azFehler) throw azFehler;
        const { data: ma, error: maFehler } = await admin
          .from("employees")
          .select("personalnummer")
          .eq("user_id", konto.id)
          .maybeSingle();
        if (maFehler) throw maFehler;
        if (az && az.rolle === "disponent" && az.aktiv === true) {
          return antwort({ fehler: "Diese E-Mail gehoert bereits zur aktiven Vertretung." }, 409);
        }
        if (!az || az.rolle !== "disponent" || az.aktiv !== false || ma) {
          return antwort({
            fehler: "Zu dieser E-Mail gibt es schon ein Anmeldekonto (Mitarbeiter oder Admin). Bitte eine andere E-Mail verwenden.",
          }, 409);
        }
        if (await kopieImTresor(admin, konto.id)) {
          return antwort({
            fehler: "Im Tresor liegt noch eine Schluessel-Kopie dieser frueheren Vertretung. Bitte zuerst in der App den Schluessel wechseln, dann erneut versuchen.",
            grund: "kopie_im_tresor",
          }, 409);
        }
        reaktivierenId = konto.id;
      }
    } catch (e: any) {
      return antwort({ fehler: intern("Konto suchen", e) }, 500);
    }

    // Bisherige Vertretung sperren
    // Bisherige Vertretung sperren und bei frueheren Fehlendes nachholen.
    const erg = await sperrenUndNachholen(admin);
    if ("fehler" in erg) return antwort({ fehler: erg.fehler }, 500);
    const alteGesperrt = erg.gesperrt.length > 0;
    const nachSperren = alteGesperrt
      ? "Die bisherige Vertretung ist bereits gesperrt; zurzeit gibt es KEINE aktive Vertretung. "
      : "";
    // Abbruch nur, wenn das Sperren der gerade abgeloesten Vertretung unvollstaendig ist.
    // Reste bei frueheren Konten blockieren den Wechsel nicht, stehen aber in "probleme".
    if (erg.problemeNeu.length) {
      return antwort({
        ok: false,
        alte_gesperrt: alteGesperrt,
        fehler: nachSperren + "Beim Sperren gab es Probleme, die neue Vertretung wurde deshalb nicht angelegt. Bitte \"Sperren\" erneut ausfuehren.",
        probleme: erg.probleme,
      }, 500);
    }

    const startpasswort = startpasswortErzeugen();

    // --- Reaktivieren einer frueheren Vertretung ----------------------
    // Reihenfolge: Konto bleibt bis zum Schluss ohne Rechte (aktiv=false).
    // 1. neues Startpasswort, 2. Sitzungen beenden, 3. Briefkasten loeschen,
    // 4. Bann aufheben (ohne aktiv=true harmlos: is_admin() false,
    //    passwort-setzen 403), 5. EIN Update: aktiv=true + Flag + start_fp.
    // Scheitert 5, wird das Konto wieder gebannt.
    if (reaktivierenId) {
      const rid = reaktivierenId;
      const fehlerAntwort = (wo: string, e: any) => antwort({
        ok: false,
        alte_gesperrt: alteGesperrt,
        fehler: nachSperren + intern(wo, e) + " Die fruehere Vertretung bleibt gesperrt.",
        probleme: erg.probleme,
      }, 500);
      try {
        const { error } = await admin.auth.admin.updateUserById(rid, { password: startpasswort });
        if (error) throw error;
      } catch (e: any) {
        return fehlerAntwort("Konto vorbereiten", e);
      }
      if (!(await sitzungenBeenden(admin, rid))) {
        return fehlerAntwort("Sitzungen beenden", "fehlgeschlagen");
      }
      // Notfallweg Handy verloren (Migration 0027): alter zweiter Faktor weg,
      // die Vertretung richtet nach dem Passwortwechsel einen neuen ein.
      {
        const { error } = await admin.rpc("mfa_faktoren_loeschen", { p_uid: rid });
        if (error) return fehlerAntwort("Zweiten Faktor loeschen", error);
      }
      {
        const { error } = await admin.from("tresor_zugang").delete().eq("user_id", rid);
        if (error) return fehlerAntwort("Briefkasten loeschen", error);
      }
      try {
        const { error } = await admin.auth.admin.updateUserById(rid, { ban_duration: "none" });
        if (error) throw error;
      } catch (e: any) {
        return fehlerAntwort("Entsperren", e);
      }
      const fp = await fingerabdruck("vertretung:" + rid, startpasswort, fpGeheimnis(serviceKey));
      const { data: updZeilen, error: updDbFehler } = await admin
        .from("admins")
        .update({ aktiv: true, gesperrt_am: null, muss_pw_aendern: true, start_fp: fp })
        .eq("user_id", rid)
        .eq("rolle", "disponent")
        .eq("aktiv", false)
        .select("user_id");
      // Kein Treffer (z. B. gleichzeitig geaendert) gilt ebenfalls als Fehler.
      const updFehler = updDbFehler ??
        (!Array.isArray(updZeilen) || updZeilen.length !== 1 ? { message: "kein passender Eintrag" } : null);
      if (updFehler) {
        let wiederGebannt = false;
        try {
          const { error } = await admin.auth.admin.updateUserById(rid, { ban_duration: BAN_DAUER });
          if (error) throw error;
          wiederGebannt = true;
        } catch (e: any) {
          console.error("Wieder bannen:", e?.message ?? e);
        }
        return antwort({
          ok: false,
          alte_gesperrt: alteGesperrt,
          fehler: nachSperren + intern("Rolle speichern", updFehler) +
            (wiederGebannt ? " Die fruehere Vertretung bleibt gesperrt." : " Die fruehere Vertretung hat keine Rechte; bitte \"Sperren\" ausfuehren."),
          probleme: erg.probleme,
        }, 500);
      }
      return antwort({
        ok: true, aktion, reaktiviert: true, user_id: rid, email, startpasswort,
        alte_gesperrt: alteGesperrt, probleme: erg.probleme,
      });
    }

    // --- Neues Konto anlegen ------------------------------------------
    let neueId: string;
    try {
      const { data, error } = await admin.auth.admin.createUser({
        email,
        password: startpasswort,
        email_confirm: true,
      });
      if (error) throw error;
      neueId = data.user.id;
    } catch (e: any) {
      return antwort({
        ok: false,
        alte_gesperrt: alteGesperrt,
        fehler: nachSperren + intern("Konto anlegen", e),
      }, 500);
    }

    // admins-Zeile einfuegen (mit Pflicht-Passwortwechsel); scheitert das,
    // das frische Konto wieder entfernen.
    const fpNeu = await fingerabdruck("vertretung:" + neueId, startpasswort, fpGeheimnis(serviceKey));
    const { error: insFehler } = await admin
      .from("admins")
      .insert({ user_id: neueId, rolle: "disponent", aktiv: true, email, muss_pw_aendern: true, start_fp: fpNeu });
    if (insFehler) {
      let aufgeraeumt = false;
      try {
        const { error } = await admin.auth.admin.deleteUser(neueId);
        if (error) throw error;
        aufgeraeumt = true;
      } catch (e: any) {
        console.error("Aufraeumen:", e?.message ?? e);
      }
      return antwort({
        ok: false,
        alte_gesperrt: alteGesperrt,
        fehler: nachSperren + intern("Rolle speichern", insFehler) +
          (aufgeraeumt ? " Das neue Konto wurde wieder entfernt." : " Das neue Konto konnte nicht entfernt werden (ohne Rechte); bitte im Dashboard loeschen."),
      }, 500);
    }

    return antwort({ ok: true, aktion, reaktiviert: false, user_id: neueId, email, startpasswort, alte_gesperrt: alteGesperrt, probleme: erg.probleme });
  }

  return antwort({ fehler: "Unbekannte Aktion." }, 400);
});
