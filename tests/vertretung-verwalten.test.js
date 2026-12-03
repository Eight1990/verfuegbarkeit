// Test der Edge Function supabase/functions/vertretung-verwalten/index.ts gegen einen
// nachgebauten Supabase-Server (nur erfundene Daten). Laeuft ohne Deno: Node 24 entfernt
// die TypeScript-Typen, der Code laeuft dann in einer vm mit Ersatz fuer Deno und createClient.
// Aufruf: node tests/vertretung-verwalten.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { stripTypeScriptTypes } = require("node:module");

const QUELLE = path.join(__dirname, "..", "supabase", "functions", "vertretung-verwalten", "index.ts");

// ---------- nachgebauter Server ----------
function neuerServer() {
  const s = {
    users: [
      { id: "admin-1", email: "haupt@example.test", ban: "none" },
      { id: "u-ma", email: "4711@ma.zig.invalid", ban: "none" }
    ],
    admins: [{ user_id: "admin-1", aktiv: true, rolle: "admin", email: null, erstellt_am: "2026-01-01T00:00:00Z", gesperrt_am: null }],
    employees: [{ personalnummer: "4711", user_id: "u-ma", aktiv: true }],
    tresor_zugang: [],
    app_dateien: [],
    rpcAufrufe: [],
    stoerung: {},   // z. B. { createUser: true, insertAdmins: true, ban: true }
    folge: 0
  };
  const passt = (zeile, filter) => filter.every(([k, v]) => zeile[k] === v);
  // partieller Unique-Index: hoechstens eine aktive Vertretung
  const indexVerletzt = () => s.admins.filter((z) => z.rolle === "disponent" && z.aktiv).length > 1;
  function tabelle(name) {
    const filter = [];
    let modus = "select", daten = null, einzel = false;
    const b = {
      select() { return b; },
      eq(k, v) { filter.push([k, v]); return b; },
      maybeSingle() { einzel = true; return b; },
      update(obj) { modus = "update"; daten = obj; return b; },
      insert(obj) { modus = "insert"; daten = obj; return b; },
      delete() { modus = "delete"; return b; },
      then(ok, fehl) {
        return Promise.resolve().then(() => {
          const zeilen = s[name];
          if (modus === "insert") {
            if (name === "admins" && s.stoerung.insertAdmins) return { data: null, error: { message: "Stoerung insert" } };
            const neu = Object.assign({ erstellt_am: "2026-11-26T10:00:00Z", gesperrt_am: null }, daten);
            if (zeilen.some((z) => z.user_id === neu.user_id)) return { data: null, error: { message: "doppelt" } };
            zeilen.push(neu);
            if (name === "admins" && indexVerletzt()) { zeilen.pop(); return { data: null, error: { message: "unique violation" } }; }
            return { data: null, error: null };
          }
          if (modus === "update") {
            if (name === "admins" && s.stoerung.updateAdmins) return { data: null, error: { message: "Stoerung update" } };
            if (name === "admins" && s.stoerung.updateKeineZeile) return { data: [], error: null };
            const ziel = zeilen.filter((z) => passt(z, filter));
            const alt = ziel.map((z) => Object.assign({}, z));
            ziel.forEach((z) => Object.assign(z, daten));
            if (name === "admins" && indexVerletzt()) { ziel.forEach((z, i) => Object.assign(z, alt[i])); return { data: null, error: { message: "unique violation" } }; }
            return { data: ziel.map((z) => ({ user_id: z.user_id })), error: null };
          }
          if (modus === "delete") {
            if (name === "tresor_zugang" && s.stoerung.tresorDelete) return { data: null, error: { message: "Stoerung delete" } };
            s[name] = zeilen.filter((z) => !passt(z, filter));
            return { data: null, error: null };
          }
          const treffer = zeilen.filter((z) => passt(z, filter)).map((z) => Object.assign({}, z));
          if (einzel) return { data: treffer[0] || null, error: null };
          return { data: treffer, error: null };
        }).then(ok, fehl);
      }
    };
    return b;
  }
  const tokens = { "admin-token": "admin-1", "ma-token": "u-ma" };
  const client = {
    from: tabelle,
    rpc(n, a) {
      s.rpcAufrufe.push([n, a]);
      if (n === "mfa_erfuellt_fuer") return Promise.resolve({ data: s.mfaOk !== false, error: null }); if (n === "mfa_hat_faktor") return Promise.resolve({ data: !!s.hatFaktor, error: null }); 
      if (s.stoerung.rpc) return Promise.resolve({ data: null, error: { message: "Stoerung rpc" } });
      return Promise.resolve({ data: null, error: null });
    },
    auth: {
      getUser(token) {
        const id = tokens[token];
        if (id) return Promise.resolve({ data: { user: { id } }, error: null });
        return Promise.resolve({ data: { user: null }, error: { message: "invalid" } });
      },
      admin: {
        listUsers({ page }) { return Promise.resolve({ data: { users: page === 1 ? s.users.slice() : [] }, error: null }); },
        createUser({ email, password }) {
          if (s.stoerung.createUser) return Promise.resolve({ data: null, error: { message: "Stoerung create" } });
          if (s.users.some((u) => u.email === email)) return Promise.resolve({ data: null, error: { message: "exists" } });
          const u = { id: "u-v" + (++s.folge), email, password, ban: "none" };
          s.users.push(u);
          return Promise.resolve({ data: { user: u }, error: null });
        },
        updateUserById(id, aenderung) {
          if (aenderung.ban_duration && (s.stoerung.ban || s.stoerung.banFuer === id)) return Promise.resolve({ error: { message: "Stoerung ban" } });
          const u = s.users.find((x) => x.id === id);
          if (!u) return Promise.resolve({ error: { message: "kein Konto" } });
          if (aenderung.password && s.stoerung.pw) return Promise.resolve({ error: { message: "Stoerung pw" } });
          if (aenderung.password) u.password = aenderung.password;
          if (aenderung.ban_duration) u.ban = aenderung.ban_duration;
          return Promise.resolve({ error: null });
        },
        deleteUser(id) {
          s.users = s.users.filter((u) => u.id !== id);
          return Promise.resolve({ data: null, error: null });
        }
      }
    }
  };
  // Token fuer eine Vertretung (nach dem Anlegen) bzw. fuer erfundene Zeilen
  function tokenFuer(userId) { const t = "tok-" + userId; tokens[t] = userId; return t; }
  return { s, client, tokenFuer };
}

// ---------- Function laden ----------
const code = stripTypeScriptTypes(fs.readFileSync(QUELLE, "utf8")).replace(/^\s*import\s.+$/gm, "");
const logZeilen = [];
function handlerFuer(server) {
  let handler = null;
  const merke = (...a) => logZeilen.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  const kontext = {
    Deno: {
      env: { get: (k) => ({ SUPABASE_URL: "https://test.invalid", SUPABASE_SERVICE_ROLE_KEY: "service-test" })[k] },
      serve: (h) => { handler = h; }
    },
    createClient: () => server.client,
    Response, Request, TextEncoder, TextDecoder, Uint8Array, atob, crypto: globalThis.crypto,
    console: { error: merke, log: merke, warn: merke, info: merke }
  };
  vm.runInNewContext(code, kontext, { filename: QUELLE });
  return handler;
}

async function rufe(handler, koerper, token) {
  const req = new Request("https://test.invalid/functions/v1/vertretung-verwalten", {
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, token ? { Authorization: "Bearer " + token } : {}),
    body: JSON.stringify(koerper)
  });
  const res = await handler(req);
  const text = await res.text();
  return { status: res.status, text, daten: JSON.parse(text) };
}

// ---------- Tests ----------
let ok = 0, fehler = 0;
function pruefe(name, bedingung, info) {
  if (bedingung) { ok++; console.log("ok   " + name); }
  else { fehler++; console.log("FAIL " + name + (info ? " – " + JSON.stringify(info) : "")); }
}
const aktiveVertretungen = (s) => s.admins.filter((z) => z.rolle === "disponent" && z.aktiv);
// Fingerabdruck wie in vertretung-verwalten/passwort-setzen (Testgeheimnis = Service-Key)
const fpErwartet = (userId, pw) => require("crypto").createHash("sha256")
  .update("vertretung:" + userId + ":" + pw + ":service-test", "utf8").digest("hex");

(async () => {
  const passwoerter = [];
  // Anmeldung und Rechte
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerFuer(srv);
    let r = await rufe(h, { aktion: "status" }, null);
    pruefe("ohne Token: 401", r.status === 401 && r.daten.fehler === "Nicht angemeldet.", r);
    r = await rufe(h, { aktion: "status" }, "falsch-token");
    pruefe("ungueltiges Token: 401", r.status === 401, r);
    r = await rufe(h, { aktion: "status" }, "ma-token");
    pruefe("Mitarbeiter: 403", r.status === 403, r);
    r = await rufe(h, { aktion: "status" }, "admin-token");
    pruefe("Haupt-Admin: status 200, keine Vertretung", r.status === 200 && r.daten.vertretung === null &&
      Array.isArray(r.daten.frueher) && r.daten.frueher.length === 0, r);
    pruefe("status: Antwort mit ok: true (App prueft res.ok)", r.daten.ok === true && !("fehler" in r.daten), r);
    s.mfaOk = false;
    r = await rufe(h, { aktion: "status" }, "admin-token");
    pruefe("Zweiter Faktor fehlt (0027): 403", r.status === 403 && /zweiter Faktor/.test(r.daten.fehler), r);
    s.mfaOk = true;
    // Disponent (aktiv) darf hier nicht
    s.users.push({ id: "u-d", email: "dispo@example.test", ban: "none" });
    s.admins.push({ user_id: "u-d", aktiv: true, rolle: "disponent", email: "dispo@example.test", erstellt_am: "2026-11-01T00:00:00Z", gesperrt_am: null });
    const dTok = srv.tokenFuer("u-d");
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, dTok);
    pruefe("aktiver Disponent: 403, nichts geaendert", r.status === 403 && aktiveVertretungen(s).length === 1 &&
      !s.users.some((u) => u.email === "neu@example.test"), r);
    r = await rufe(h, { aktion: "sperren" }, dTok);
    pruefe("Disponent darf sich nicht sperren: 403", r.status === 403 && aktiveVertretungen(s).length === 1, r);
    // gesperrter Haupt-Admin
    s.admins[0].aktiv = false;
    r = await rufe(h, { aktion: "status" }, "admin-token");
    pruefe("gesperrter Admin: 403", r.status === 403, r);
    s.admins[0].aktiv = true;
    r = await rufe(h, { aktion: "irgendwas" }, "admin-token");
    pruefe("unbekannte Aktion: 400", r.status === 400, r);
  }
  // E-Mail-Pruefung
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerFuer(srv);
    const schlecht = ["", "keine-mail", "a@b", "a..b@example.test", "a b@example.test", "<x>@example.test",
      "x@example.test\nBcc: y@example.test", ".a@example.test", "a@-example.test", "9001@ma.zig.invalid", "x".repeat(250) + "@example.test"];
    let alleAbgelehnt = true;
    for (const e of schlecht) {
      const r = await rufe(h, { aktion: "wechseln", email: e }, "admin-token");
      if (r.status !== 400) { alleAbgelehnt = false; console.log("  angenommen: " + JSON.stringify(e)); }
    }
    pruefe("ungueltige E-Mails: alle 400, kein Konto angelegt", alleAbgelehnt && s.users.length === 2);
    let r = await rufe(h, { aktion: "wechseln", email: "HAUPT@example.test" }, "admin-token");
    pruefe("E-Mail des Admin-Kontos: 409", r.status === 409 && /andere E-Mail/.test(r.daten.fehler), r);
    r = await rufe(h, { aktion: "wechseln", email: "4711@MA.zig.invalid" }, "admin-token");
    pruefe("E-Mail eines Mitarbeiter-Kontos: 400", r.status === 400, r);
    s.users.push({ id: "u-x", email: "frei-aber-belegt@example.test", ban: "none" });
    r = await rufe(h, { aktion: "wechseln", email: "frei-aber-belegt@example.test" }, "admin-token");
    pruefe("bestehendes Konto mit gleicher E-Mail: 409", r.status === 409, r);
  }
  // Wechseln, Status, Sperren
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerFuer(srv);
    let r = await rufe(h, { aktion: "wechseln", email: " Vertretung@Example.test " }, "admin-token");
    const v1 = s.users.find((u) => u.email === "vertretung@example.test");
    pruefe("wechseln (erste): 200, Konto angelegt", r.status === 200 && r.daten.ok === true && !!v1 &&
      r.daten.user_id === v1.id && r.daten.email === "vertretung@example.test" && r.daten.alte_gesperrt === false, r);
    const pw1 = r.daten.startpasswort;
    passwoerter.push(pw1);
    pruefe("Startpasswort: >= 16 Zeichen, gemischt, am Konto gesetzt", typeof pw1 === "string" && pw1.length >= 16 &&
      /[a-z]/.test(pw1) && /[A-Z]/.test(pw1) && /[0-9]/.test(pw1) && /[^A-Za-z0-9]/.test(pw1) && v1.password === pw1);
    const z1 = s.admins.find((z) => z.user_id === v1.id);
    pruefe("admins-Zeile: disponent, aktiv, email", !!z1 && z1.rolle === "disponent" && z1.aktiv === true && z1.email === "vertretung@example.test", z1);
    pruefe("neues Konto: Pflicht-Passwortwechsel gesetzt, start_fp passt, reaktiviert=false", z1.muss_pw_aendern === true &&
      z1.start_fp === fpErwartet(v1.id, pw1) && r.daten.reaktiviert === false, z1);
    pruefe("Haupt-Admin ohne Passwort-Flag", !s.admins[0].muss_pw_aendern && !s.admins[0].start_fp);

    // Briefkasten der Vertretung (erfunden)
    s.tresor_zugang.push({ user_id: v1.id, oeffentlich: { kty: "EC" }, privat_verpackt: { ct: "x" }, pruefcode: "ABCD-EFGH-JKLM" });
    r = await rufe(h, { aktion: "status" }, "admin-token");
    pruefe("status: aktive Vertretung mit Briefkasten und Pruefcode", r.status === 200 && r.daten.vertretung &&
      r.daten.vertretung.user_id === v1.id && r.daten.vertretung.email === "vertretung@example.test" &&
      r.daten.vertretung.aktiv === true && r.daten.vertretung.angelegt_am === "2026-11-26T10:00:00Z" &&
      r.daten.vertretung.briefkasten === true && r.daten.vertretung.pruefcode === "ABCD-EFGH-JKLM" &&
      r.daten.vertretung.pw_wechsel_offen === true && r.daten.ok === true, r.daten);
    pruefe("status: start_fp nicht in der Antwort", !r.text.includes(z1.start_fp) && !/start_fp/.test(r.text), r.text);
    pruefe("status: kein Passwort in der Antwort", !/passw/i.test(r.text) && !r.text.includes(pw1) &&
      !/privat_verpackt|oeffentlich/.test(r.text), r.text);

    // Zweiter Wechsel: alte sperren, neue anlegen
    r = await rufe(h, { aktion: "wechseln", email: "vertretung2@example.test" }, "admin-token");
    const v2 = s.users.find((u) => u.email === "vertretung2@example.test");
    passwoerter.push(r.daten.startpasswort);
    pruefe("wechseln (zweite): 200, alte_gesperrt", r.status === 200 && r.daten.ok && r.daten.alte_gesperrt === true && !!v2, r);
    pruefe("Passwoerter verschieden", r.daten.startpasswort !== pw1);
    pruefe("alte Vertretung: aktiv=false, gesperrt_am, gebannt, Sitzungen beendet, Briefkasten weg",
      z1.aktiv === false && !!z1.gesperrt_am && v1.ban === "876000h" &&
      s.rpcAufrufe.some(([n, a]) => n === "sitzungen_beenden" && a.p_user_id === v1.id) &&
      !s.tresor_zugang.some((z) => z.user_id === v1.id), { z1, v1 });
    pruefe("nur eine aktive Vertretung (die neue)", aktiveVertretungen(s).length === 1 && aktiveVertretungen(s)[0].user_id === v2.id);
    pruefe("Haupt-Admin unberuehrt", s.admins[0].aktiv === true && s.admins[0].rolle === "admin" &&
      s.users.find((u) => u.id === "admin-1").ban === "none");
    // gesperrte Vertretung kann diese Function nicht nutzen
    r = await rufe(h, { aktion: "status" }, srv.tokenFuer(v1.id));
    pruefe("gesperrte Vertretung: 403", r.status === 403, r);
    // aktive Vertretung erneut "wechseln" auf die eigene E-Mail: 409
    r = await rufe(h, { aktion: "wechseln", email: "vertretung2@example.test" }, "admin-token");
    pruefe("E-Mail der aktiven Vertretung: 409, nichts geaendert", r.status === 409 && /aktiven Vertretung/.test(r.daten.fehler) &&
      aktiveVertretungen(s).length === 1 && aktiveVertretungen(s)[0].user_id === v2.id && v2.ban === "none", r);

    r = await rufe(h, { aktion: "status" }, "admin-token");
    pruefe("status: neue aktiv ohne Briefkasten, fruehere gelistet", r.daten.vertretung.user_id === v2.id &&
      r.daten.vertretung.briefkasten === false && r.daten.vertretung.pruefcode === null &&
      r.daten.frueher.length === 1 && r.daten.frueher[0].email === "vertretung@example.test" && !!r.daten.frueher[0].gesperrt_am, r.daten);
    pruefe("status: kein Passwort in der Antwort (2)", !/passw/i.test(r.text) && passwoerter.every((p) => !r.text.includes(p)));

    // Sperren
    s.tresor_zugang.push({ user_id: v2.id, oeffentlich: {}, privat_verpackt: {}, pruefcode: "WXYZ-WXYZ-WXYZ" });
    const rpcVorher = s.rpcAufrufe.length;
    r = await rufe(h, { aktion: "sperren" }, "admin-token");
    const z2 = s.admins.find((z) => z.user_id === v2.id);
    pruefe("sperren: ok, gebannt, Sitzungen beendet, tresor_zugang geloescht", r.status === 200 && r.daten.ok === true &&
      r.daten.gesperrt === 1 && Array.isArray(r.daten.probleme) && r.daten.probleme.length === 0 && z2.aktiv === false && !!z2.gesperrt_am && v2.ban === "876000h" &&
      s.rpcAufrufe.slice(rpcVorher).some(([n, a]) => n === "sitzungen_beenden" && a.p_user_id === v2.id) &&
      s.tresor_zugang.length === 0, r);
    pruefe("nach sperren: keine aktive Vertretung", aktiveVertretungen(s).length === 0);
    r = await rufe(h, { aktion: "sperren" }, "admin-token");
    pruefe("sperren ohne aktive Vertretung: ok, gesperrt=0, nachgearbeitet=2", r.status === 200 && r.daten.ok === true && r.daten.gesperrt === 0 &&
      r.daten.nachgearbeitet === 2 && r.daten.probleme.length === 0 && !!r.daten.hinweis, r);
    r = await rufe(h, { aktion: "status" }, "admin-token");
    pruefe("status: keine aktive, zwei fruehere", r.daten.vertretung === null && r.daten.frueher.length === 2, r.daten);
  }
  // Fehler nach dem Sperren: klare Meldung, kein halber Zustand ohne Hinweis
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerFuer(srv);
    let r = await rufe(h, { aktion: "wechseln", email: "alt@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    s.stoerung.createUser = true;
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Anlegen scheitert: 500 mit Hinweis 'bereits gesperrt' und alte_gesperrt", r.status === 500 && r.daten.ok === false &&
      r.daten.alte_gesperrt === true && /bereits gesperrt/.test(r.daten.fehler) && /KEINE aktive Vertretung/.test(r.daten.fehler) &&
      !("startpasswort" in r.daten), r);
    pruefe("Anlegen scheitert: keine aktive Vertretung, kein neues Konto", aktiveVertretungen(s).length === 0 &&
      !s.users.some((u) => u.email === "neu@example.test"));
    s.stoerung.createUser = false;
    s.stoerung.insertAdmins = true;
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Rolle speichern scheitert: 500, Konto wieder entfernt", r.status === 500 && r.daten.ok === false &&
      r.daten.alte_gesperrt === false && /wieder entfernt/.test(r.daten.fehler) &&
      !s.users.some((u) => u.email === "neu@example.test") && !("startpasswort" in r.daten), r);
    s.stoerung.insertAdmins = false;
    // Bannen scheitert beim Wechsel: Rechte trotzdem entzogen, keine neue Vertretung
    r = await rufe(h, { aktion: "wechseln", email: "zwischen@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    s.stoerung.ban = true;
    r = await rufe(h, { aktion: "wechseln", email: "danach@example.test" }, "admin-token");
    pruefe("Bannen scheitert: 500 mit Problemliste, alte ohne Rechte, keine neue", r.status === 500 &&
      r.daten.alte_gesperrt === true && Array.isArray(r.daten.probleme) && r.daten.probleme.some((p) => p.indexOf("zwischen@example.test:") === 0) &&
      aktiveVertretungen(s).length === 0 && !s.users.some((u) => u.email === "danach@example.test"), r);
    s.stoerung.ban = false;
  }
  // Teilfehler beim Sperren: ein weiterer Aufruf holt Bann und Briefkasten-Loeschen nach
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerFuer(srv);
    let r = await rufe(h, { aktion: "wechseln", email: "teil@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    const vt = s.users.find((u) => u.email === "teil@example.test");
    s.tresor_zugang.push({ user_id: vt.id, oeffentlich: {}, privat_verpackt: {}, pruefcode: "TTTT-TTTT-TTTT" });
    s.stoerung.ban = true; s.stoerung.tresorDelete = true;
    r = await rufe(h, { aktion: "sperren" }, "admin-token");
    pruefe("Teilfehler: 200, ok=false, gesperrt=1, 2 Probleme, Rechte entzogen", r.status === 200 && r.daten.ok === false &&
      r.daten.gesperrt === 1 && r.daten.probleme.length === 2 && r.daten.probleme.every((p) => p.indexOf("teil@example.test:") === 0) &&
      aktiveVertretungen(s).length === 0 && vt.ban === "none" && s.tresor_zugang.length === 1, r);
    s.stoerung.ban = false; s.stoerung.tresorDelete = false;
    const gesperrtAm = s.admins.find((z) => z.user_id === vt.id).gesperrt_am;
    r = await rufe(h, { aktion: "sperren" }, "admin-token");
    pruefe("zweites sperren holt nach: ok, gesperrt=0, gebannt, Briefkasten weg", r.status === 200 && r.daten.ok === true &&
      r.daten.gesperrt === 0 && r.daten.nachgearbeitet === 1 && r.daten.probleme.length === 0 &&
      vt.ban === "876000h" && s.tresor_zugang.length === 0, r);
    pruefe("Nachholen aendert gesperrt_am nicht", s.admins.find((z) => z.user_id === vt.id).gesperrt_am === gesperrtAm);
    // wechseln holt ebenfalls nach; Reste bei frueheren Konten blockieren den Wechsel nicht
    r = await rufe(h, { aktion: "wechseln", email: "teil2@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    const vt2 = s.users.find((u) => u.email === "teil2@example.test");
    vt.ban = "none"; s.tresor_zugang.push({ user_id: vt.id, oeffentlich: {}, privat_verpackt: {}, pruefcode: "TTTT-TTTT-TTTT" });
    s.stoerung.banFuer = vt.id;
    r = await rufe(h, { aktion: "wechseln", email: "teil3@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    pruefe("wechseln: Rest bei frueherem Konto blockiert nicht, steht in probleme", r.status === 200 && r.daten.ok === true &&
      r.daten.alte_gesperrt === true && r.daten.probleme.length === 1 && r.daten.probleme[0].indexOf("teil@example.test:") === 0 &&
      vt2.ban === "876000h" && !s.tresor_zugang.some((z) => z.user_id === vt.id), r);
    s.stoerung.banFuer = null;
    // Ban scheitert fuer die gerade abgeloeste Vertretung: Wechsel bricht ab
    s.stoerung.banFuer = s.users.find((u) => u.email === "teil3@example.test").id;
    r = await rufe(h, { aktion: "wechseln", email: "teil4@example.test" }, "admin-token");
    pruefe("wechseln: Problem bei abgeloester Vertretung bricht ab", r.status === 500 && r.daten.alte_gesperrt === true &&
      aktiveVertretungen(s).length === 0 && !s.users.some((u) => u.email === "teil4@example.test"), r);
    s.stoerung.banFuer = null;
    r = await rufe(h, { aktion: "sperren" }, "admin-token");
    pruefe("danach sperren: alles nachgeholt", r.daten.ok === true && r.daten.gesperrt === 0 &&
      s.users.find((u) => u.email === "teil3@example.test").ban === "876000h", r);
  }
  // Reaktivieren einer frueheren Vertretung (Entscheidung Max 2026-11-27)
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerFuer(srv);
    let r = await rufe(h, { aktion: "wechseln", email: "alt@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    const va = s.users.find((u) => u.email === "alt@example.test");
    const za = s.admins.find((z) => z.user_id === va.id);
    za.muss_pw_aendern = false; za.start_fp = null;          // hatte ihr Passwort damals geaendert
    s.tresor_zugang.push({ user_id: va.id, oeffentlich: {}, privat_verpackt: {}, pruefcode: "AAAA-AAAA-AAAA" });
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    const vn = s.users.find((u) => u.email === "neu@example.test");
    pruefe("Vorbereitung: alt gesperrt, neu aktiv", za.aktiv === false && va.ban === "876000h" && aktiveVertretungen(s)[0].user_id === vn.id);
    // Briefkasten wieder anlegen (als waere er beim Sperren uebrig geblieben)
    s.tresor_zugang.push({ user_id: va.id, oeffentlich: {}, privat_verpackt: {}, pruefcode: "AAAA-AAAA-AAAA" });
    const rpcVorher = s.rpcAufrufe.length;
    const altesPw = va.password;
    r = await rufe(h, { aktion: "wechseln", email: "ALT@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    pruefe("Reaktivieren: 200, reaktiviert, gleiche user_id, neues Startpasswort", r.status === 200 && r.daten.ok === true &&
      r.daten.reaktiviert === true && r.daten.user_id === va.id && r.daten.email === "alt@example.test" &&
      typeof r.daten.startpasswort === "string" && r.daten.startpasswort.length >= 16 &&
      r.daten.startpasswort !== altesPw && va.password === r.daten.startpasswort && r.daten.alte_gesperrt === true, r.daten);
    pruefe("Reaktivieren: alter zweiter Faktor geloescht (0027)", s.rpcAufrufe.slice(rpcVorher).some(([n, x]) => n === "mfa_faktoren_loeschen" && x.p_uid === va.id));
    pruefe("Reaktivieren: aktiv, gesperrt_am leer, Flag + start_fp, Bann weg", za.aktiv === true && za.gesperrt_am === null &&
      za.muss_pw_aendern === true && za.start_fp === fpErwartet(va.id, r.daten.startpasswort) && va.ban === "none", za);
    pruefe("Reaktivieren: Briefkasten geloescht, Sitzungen beendet, kein neues Konto", !s.tresor_zugang.some((z) => z.user_id === va.id) &&
      s.rpcAufrufe.slice(rpcVorher).some(([n, a]) => n === "sitzungen_beenden" && a.p_user_id === va.id) &&
      s.users.filter((u) => u.email === "alt@example.test").length === 1);
    pruefe("Reaktivieren: bisherige Vertretung gesperrt, genau eine aktiv", aktiveVertretungen(s).length === 1 &&
      aktiveVertretungen(s)[0].user_id === va.id && vn.ban === "876000h" &&
      s.admins.find((z) => z.user_id === vn.id).aktiv === false);
    r = await rufe(h, { aktion: "status" }, "admin-token");
    pruefe("status nach Reaktivieren: wartet (Flag offen, kein Briefkasten), andere frueher", r.daten.vertretung.user_id === va.id &&
      r.daten.vertretung.pw_wechsel_offen === true && r.daten.vertretung.briefkasten === false &&
      r.daten.frueher.length === 1 && r.daten.frueher[0].email === "neu@example.test", r.daten);

    // Mitarbeiter-Konto, Haupt-Admin: weiterhin 409
    s.users.push({ id: "u-ma2", email: "ma2@example.test", ban: "none" });
    s.employees.push({ personalnummer: "4712", user_id: "u-ma2", aktiv: true });
    s.admins.push({ user_id: "u-ma2", aktiv: false, rolle: "disponent", email: "ma2@example.test", gesperrt_am: "2026-11-01T00:00:00Z" });
    r = await rufe(h, { aktion: "wechseln", email: "ma2@example.test" }, "admin-token");
    pruefe("E-Mail eines Mitarbeiters (auch mit alter Dispo-Zeile): 409", r.status === 409 && aktiveVertretungen(s)[0].user_id === va.id &&
      s.admins.find((z) => z.user_id === "u-ma2").aktiv === false, r);
    s.admins = s.admins.filter((z) => z.user_id !== "u-ma2");
    r = await rufe(h, { aktion: "wechseln", email: "haupt@example.test" }, "admin-token");
    pruefe("E-Mail des Haupt-Admins: 409", r.status === 409 && s.admins[0].rolle === "admin" && !s.admins[0].muss_pw_aendern, r);

    // Schluessel-Kopie noch im Tresor: 409, nichts geaendert
    const huelle = (zugaenge) => Buffer.from(JSON.stringify({ v: 2, gen: "g", zugaenge, iv: "i", ct: "c" }), "utf8").toString("base64");
    s.app_dateien.push({ schluessel: "stammliste_tresor", inhalt_base64: huelle([{ an: "admin", typ: "pw" }, { an: vn.id, typ: "pk" }]) });
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Kopie im Tresor: 409 kopie_im_tresor, aktive bleibt, kein Passwort", r.status === 409 && r.daten.grund === "kopie_im_tresor" &&
      aktiveVertretungen(s)[0].user_id === va.id && vn.ban === "876000h" && !("startpasswort" in r.daten), r);
    s.app_dateien[0].inhalt_base64 = "%%%kaputt";
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Tresor-Huelle unlesbar: 500, nichts geaendert", r.status === 500 && aktiveVertretungen(s)[0].user_id === va.id && vn.ban === "876000h", r);
    s.app_dateien[0].inhalt_base64 = huelle([{ an: "admin", typ: "pw" }]);

    // Stoerungen beim Reaktivieren: Konto bleibt gesperrt und ohne Rechte
    const zn = s.admins.find((z) => z.user_id === vn.id);
    s.stoerung.pw = true;
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Stoerung Passwort: 500, bleibt gesperrt", r.status === 500 && r.daten.ok === false && zn.aktiv === false &&
      vn.ban === "876000h" && !("startpasswort" in r.daten) && aktiveVertretungen(s).length === 0 && r.daten.alte_gesperrt === true, r);
    s.stoerung.pw = false;
    s.stoerung.rpc = true;
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Stoerung Sitzungen: 500, bleibt gesperrt", r.status === 500 && zn.aktiv === false && vn.ban === "876000h" && !("startpasswort" in r.daten), r);
    s.stoerung.rpc = false;
    s.tresor_zugang.push({ user_id: vn.id, oeffentlich: {}, privat_verpackt: {}, pruefcode: "NNNN-NNNN-NNNN" });
    s.stoerung.banFuer = vn.id;   // Bannen (Nacharbeit) und Entsperren scheitern
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Stoerung Entsperren: 500, bleibt gesperrt, ohne Rechte", r.status === 500 && zn.aktiv === false && vn.ban === "876000h" &&
      !("startpasswort" in r.daten), r);
    s.stoerung.banFuer = null;
    s.stoerung.updateAdmins = true;
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Stoerung Rolle speichern: 500, wieder gebannt, aktiv=false", r.status === 500 && zn.aktiv === false &&
      vn.ban === "876000h" && !("startpasswort" in r.daten) && /bleibt gesperrt/.test(r.daten.fehler), r);
    s.stoerung.updateAdmins = false;
    pruefe("Briefkasten der Reaktivierten geloescht (auch bei Stoerung danach)", !s.tresor_zugang.some((z) => z.user_id === vn.id));
    // Update trifft keine Zeile (z. B. gleichzeitig geaendert): kein ok, wieder gebannt
    s.stoerung.updateKeineZeile = true;
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    pruefe("Update ohne Treffer: 500, wieder gebannt, kein Startpasswort", r.status === 500 && r.daten.ok === false &&
      zn.aktiv === false && vn.ban === "876000h" && !("startpasswort" in r.daten), r);
    s.stoerung.updateKeineZeile = false;
    r = await rufe(h, { aktion: "wechseln", email: "neu@example.test" }, "admin-token");
    passwoerter.push(r.daten.startpasswort);
    pruefe("danach klappt Reaktivieren", r.status === 200 && r.daten.reaktiviert === true && zn.aktiv === true && zn.muss_pw_aendern === true &&
      vn.ban === "none" && aktiveVertretungen(s).length === 1, r.daten);
    pruefe("Invariante: keine aktive Vertretung ohne erledigten Wechsel ausser mit Flag",
      aktiveVertretungen(s).every((z) => z.muss_pw_aendern === true));
  }
  // Startpasswort: Zufall und nie im Log
  {
    const srv = neuerServer(); const h = handlerFuer(srv);
    for (let i = 0; i < 8; i++) {
      const r = await rufe(h, { aktion: "wechseln", email: "v" + i + "@example.test" }, "admin-token");
      passwoerter.push(r.daten.startpasswort);
    }
    const alle = passwoerter.filter(Boolean);
    pruefe("Startpasswoerter alle verschieden und >= 16", new Set(alle).size === alle.length && alle.every((p) => p.length >= 16), alle.length);
    const log = logZeilen.join("\n");
    pruefe("kein Startpasswort im Log", alle.every((p) => !log.includes(p)) && !/passwor/i.test(log));
  }

  // ---------- App (index.html): Status-Auswertung und Admin-Anmeldung der Vertretung ----------
  {
    const HTML = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    const fnText = (name) => {
      const a = HTML.indexOf("async function " + name + "(");
      if (a < 0) throw new Error(name + " nicht in index.html");
      const e = HTML.indexOf("\n}\n", a);
      return HTML.slice(a, e + 2);
    };
    // Review K2: status ohne "ok" (alter Stand) gilt als Erfolg, ok:false oder fehler als Fehler
    const statusKontext = (antwortDaten) => {
      const k = { funktionRufen: async () => antwortDaten, Error };
      vm.runInNewContext(fnText("vertretungStatusLaden"), k);
      return k;
    };
    let wurf = null;
    try { await statusKontext({ ok: true, vertretung: null, frueher: [] }).vertretungStatusLaden(); } catch (e) { wurf = e; }
    pruefe("App: status mit ok:true wird angenommen", wurf === null, wurf && wurf.message);
    wurf = null;
    try { await statusKontext({ vertretung: null, frueher: [] }).vertretungStatusLaden(); } catch (e) { wurf = e; }
    pruefe("App: status ohne ok (alter Stand) wird angenommen", wurf === null, wurf && wurf.message);
    wurf = null;
    try { await statusKontext({ ok: false, fehler: ["Nur der Haupt-Admin"] }).vertretungStatusLaden(); } catch (e) { wurf = e; }
    pruefe("App: status ok:false -> Fehler mit Meldung", !!wurf && /Haupt-Admin/.test(wurf.message), wurf && wurf.message);
    wurf = null;
    try { await statusKontext({ fehler: "kaputt" }).vertretungStatusLaden(); } catch (e) { wurf = e; }
    pruefe("App: status mit fehler -> Fehler", !!wurf && /kaputt/.test(wurf.message), wurf && wurf.message);

    // Review K1 / Zweiter Faktor (0027): anmeldenAdmin erkennt Admin und Vertretung an der eigenen
    // admins-Zeile (is_admin() ist vor dem Code und vor dem Pflicht-Passwortwechsel false).
    const anmelden = async (zeile) => {
      const spur = { abgemeldet: 0, weiter: 0, fehler: [], rpc: [] };
      const felder = { "mail-eingabe": { value: "vertretung@example.test" }, "apw-eingabe": { value: "Start-Passwort-1!" },
                       "btn-anmelden-admin": { disabled: false } };
      const abfrage = { maybeSingle: async () => ({ data: zeile, error: null }) };
      abfrage.select = () => abfrage; abfrage.eq = () => abfrage;
      const k = {
        $: (id) => felder[id],
        sb: {
          auth: { signInWithPassword: async () => ({ error: null }), signOut: async () => { spur.abgemeldet++; return { error: null }; },
                  getSession: async () => ({ data: { session: { user: { id: "u-1" } } } }) },
          from: (tab) => { spur.rpc.push("from:" + tab); return abfrage; },
          rpc: async (n) => { spur.rpc.push(n); return { data: null, error: null }; }
        },
        loginFehler: (m) => { if (m) spur.fehler.push(m); },
        TEXTE: { fehler_login_admin: "login", fehler_kein_admin: "kein_admin" },
        aktivitaetMerken: () => {},
        weiterNachAnmeldung: async () => { spur.weiter++; }
      };
      k.CONFIG = { TURNSTILE_SITEKEY: "" };   // Captcha aus: anmeldenMitCaptcha ruft direkt signInWithPassword
      vm.runInNewContext(fnText("captchaToken") + "\n" + fnText("anmeldenMitCaptcha") + "\n" + fnText("eigeneAdminZeile") + "\n" + fnText("anmeldenAdmin"), k);
      await k.anmeldenAdmin();
      spur.pwLeer = felder["apw-eingabe"].value === "";
      spur.knopfFrei = felder["btn-anmelden-admin"].disabled === false;
      return spur;
    };
    let sp = await anmelden({ rolle: "disponent", aktiv: true, muss_pw_aendern: true });
    pruefe("App-Login: Vertretung mit Startpasswort -> nicht abgemeldet, weiter zur Passwort-Maske",
      sp.abgemeldet === 0 && sp.weiter === 1 && sp.fehler.length === 0 && sp.pwLeer && sp.knopfFrei, sp);
    sp = await anmelden(null);
    pruefe("App-Login: Mitarbeiter ueber Admin-Maske (keine admins-Zeile) -> abgemeldet, kein_admin",
      sp.abgemeldet === 1 && sp.weiter === 0 && sp.fehler[0] === "kein_admin", sp);
    sp = await anmelden({ rolle: "disponent", aktiv: false, muss_pw_aendern: false });
    pruefe("App-Login: gesperrte Vertretung -> abgemeldet, kein_admin",
      sp.abgemeldet === 1 && sp.weiter === 0 && sp.fehler[0] === "kein_admin", sp);
    sp = await anmelden({ rolle: "admin", aktiv: true, muss_pw_aendern: false });
    pruefe("App-Login: Admin -> weiter (Code-Maske folgt dort), nicht abgemeldet, keine RPC",
      sp.abgemeldet === 0 && sp.weiter === 1 && !sp.rpc.some((n) => !/^from:/.test(n)), sp);
  }
  console.log(fehler ? fehler + " Test(s) fehlgeschlagen" : ok + " Tests bestanden");
  process.exit(fehler ? 1 : 0);
})().catch((e) => { console.log("FAIL Abbruch: " + (e && e.stack || e)); process.exit(1); });
