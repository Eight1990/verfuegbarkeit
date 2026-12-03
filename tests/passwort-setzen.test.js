// Test der Edge Function supabase/functions/passwort-setzen/index.ts gegen einen
// nachgebauten Supabase-Server (nur erfundene Daten). Prueft den Mitarbeiter-Weg
// (unveraendert) und den Pflicht-Passwortwechsel der Vertretung (Migration 0018,
// Entscheidung Max 2026-11-27). Kreuztest: das Startpasswort aus
// vertretung-verwalten ("wechseln") wird hier als neues Passwort abgelehnt.
// Muster wie tests/reset-passwort.test.js. Aufruf: node tests/passwort-setzen.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const nodeCrypto = require("crypto");
const { stripTypeScriptTypes } = require("node:module");

const QUELLE = path.join(__dirname, "..", "supabase", "functions", "passwort-setzen", "index.ts");
const QUELLE_VV = path.join(__dirname, "..", "supabase", "functions", "vertretung-verwalten", "index.ts");
const SERVICE = "service-test";
const fp = (kennung, pw) => nodeCrypto.createHash("sha256").update(kennung + ":" + pw + ":" + SERVICE, "utf8").digest("hex");
const START_MA = "Start-9001x";
const START_V = "Start-Vertretung-1!";

// JWT-aehnliches Token mit session_id (nur fuer sitzungAusToken; geprueft wird ueber getUser)
function tok(userId, aal, meta) {
  const teil = Buffer.from(JSON.stringify({ sub: userId, session_id: "11111111-2222-3333-4444-" + userId.replace(/[^0-9a-f]/g, "a").padEnd(12, "a").slice(0, 12), aal: aal || "aal1", user_metadata: meta || {} })).toString("base64url");
  return "kopf." + teil + ".sig";
}

function neuerServer() {
  const s = {
    users: [
      { id: "admin-1", email: "haupt@example.test", password: "Haupt-Pw-1!", ban: "none" },
      { id: "u-ma", email: "9001@ma.zig.invalid", password: START_MA, ban: "none" },
      { id: "u-ma-alt", email: "9002@ma.zig.invalid", password: "x", ban: "none" },
      { id: "u-v", email: "vertretung@example.test", password: START_V, ban: "none" },
      { id: "u-v-alt", email: "frueher@example.test", password: "x", ban: "876000h" }
    ],
    employees: [
      { personalnummer: "9001", user_id: "u-ma", aktiv: true, passwort_fp: fp("9001", START_MA), muss_pw_aendern: true },
      { personalnummer: "9002", user_id: "u-ma-alt", aktiv: false, passwort_fp: "", muss_pw_aendern: true }
    ],
    admins: [
      { user_id: "admin-1", aktiv: true, rolle: "admin", email: null, muss_pw_aendern: false, start_fp: null },
      { user_id: "u-v", aktiv: true, rolle: "disponent", email: "vertretung@example.test", muss_pw_aendern: true, start_fp: fp("vertretung:u-v", START_V) },
      { user_id: "u-v-alt", aktiv: false, rolle: "disponent", email: "frueher@example.test", muss_pw_aendern: true, start_fp: null }
    ],
    tresor_zugang: [],
    app_dateien: [],
    rpcAufrufe: [],
    stoerung: {},
    folge: 0
  };
  const passt = (zeile, filter) => filter.every(([k, v]) => zeile[k] === v);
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
          if (modus === "insert") { zeilen.push(Object.assign({ erstellt_am: "2026-11-27T10:00:00Z", gesperrt_am: null }, daten)); return { data: null, error: null }; }
          if (modus === "update") {
            if (name === "admins" && s.stoerung.updateAdmins) return { data: null, error: { message: "Stoerung" } };
            const ziel = zeilen.filter((z) => passt(z, filter));
            ziel.forEach((z) => Object.assign(z, daten));
            return { data: ziel.map((z) => ({ user_id: z.user_id })), error: null };
          }
          if (modus === "delete") { s[name] = zeilen.filter((z) => !passt(z, filter)); return { data: null, error: null }; }
          const treffer = zeilen.filter((z) => passt(z, filter)).map((z) => Object.assign({}, z));
          return { data: einzel ? treffer[0] || null : treffer, error: null };
        }).then(ok, fehl);
      }
    };
    return b;
  }
  const tokens = {};
  const tokenFuer = (id, aal, meta) => { const t = tok(id, aal, meta); tokens[t] = id; return t; };
  const client = {
    from: tabelle,
    rpc(n, a) { s.rpcAufrufe.push([n, a]); if (n === "mfa_erfuellt_fuer") return Promise.resolve({ data: s.mfaOk !== false, error: null }); if (n === "mfa_hat_faktor") return Promise.resolve({ data: !!s.hatFaktor, error: null }); return Promise.resolve({ data: null, error: null }); },
    auth: {
      getUser(token) {
        const id = tokens[token];
        if (id) return Promise.resolve({ data: { user: { id } }, error: null });
        return Promise.resolve({ data: { user: null }, error: { message: "invalid" } });
      },
      admin: {
        listUsers({ page }) { return Promise.resolve({ data: { users: page === 1 ? s.users.slice() : [] }, error: null }); },
        createUser({ email, password }) {
          const u = { id: "u-neu" + (++s.folge), email, password, ban: "none" };
          s.users.push(u);
          return Promise.resolve({ data: { user: u }, error: null });
        },
        updateUserById(id, aenderung) {
          const u = s.users.find((x) => x.id === id);
          if (!u) return Promise.resolve({ error: { message: "kein Konto" } });
          if (aenderung.password) u.password = aenderung.password;
          if (aenderung.ban_duration) u.ban = aenderung.ban_duration;
          return Promise.resolve({ error: null });
        },
        deleteUser(id) { s.users = s.users.filter((u) => u.id !== id); return Promise.resolve({ data: null, error: null }); }
      }
    }
  };
  return { s, client, tokenFuer };
}

function handlerAus(quelle, server) {
  const code = stripTypeScriptTypes(fs.readFileSync(quelle, "utf8")).replace(/^\s*import\s.+$/gm, "");
  let handler = null;
  const kontext = {
    Deno: {
      env: { get: (k) => ({ SUPABASE_URL: "https://test.invalid", SUPABASE_SERVICE_ROLE_KEY: SERVICE })[k] },
      serve: (h) => { handler = h; }
    },
    createClient: () => server.client,
    Response, Request, TextEncoder, TextDecoder, Uint8Array, atob, crypto: globalThis.crypto,
    console: { error() {}, log() {}, warn() {} }
  };
  vm.runInNewContext(code, kontext, { filename: quelle });
  return handler;
}

async function rufe(handler, koerper, token) {
  const req = new Request("https://test.invalid/functions/v1/x", {
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json" }, token ? { Authorization: "Bearer " + token } : {}),
    body: JSON.stringify(koerper)
  });
  const res = await handler(req);
  return { status: res.status, daten: await res.json() };
}

let ok = 0, fehler = 0;
function pruefe(name, bedingung, info) {
  if (bedingung) { ok++; console.log("ok   " + name); }
  else { fehler++; console.log("FAIL " + name + (info ? " – " + JSON.stringify(info) : "")); }
}

(async () => {
  const NEU = "Mein-Neues-1";
  // Zugang
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerAus(QUELLE, srv);
    let r = await rufe(h, { passwort: NEU }, null);
    pruefe("ohne Anmeldung: 401", r.status === 401, r);
    r = await rufe(h, { passwort: NEU }, "falsch");
    pruefe("ungueltiges Token: 401", r.status === 401, r);
    r = await rufe(h, { passwort: NEU }, srv.tokenFuer("admin-1"));
    pruefe("Haupt-Admin: 403, nichts geaendert", r.status === 403 && s.users[0].password === "Haupt-Pw-1!" &&
      s.admins[0].muss_pw_aendern === false, r);
    r = await rufe(h, { passwort: NEU }, srv.tokenFuer("u-v-alt"));
    pruefe("gesperrte Vertretung: 403, Passwort unveraendert", r.status === 403 && s.users[4].password === "x", r);
    r = await rufe(h, { passwort: NEU }, srv.tokenFuer("u-ma-alt"));
    pruefe("inaktiver Mitarbeiter: 403", r.status === 403 && s.users[2].password === "x", r);
    s.users.push({ id: "u-niemand", email: "x@example.test", password: "x" });
    r = await rufe(h, { passwort: NEU }, srv.tokenFuer("u-niemand"));
    pruefe("Konto ohne Rolle: 403", r.status === 403, r);
  }
  // Mitarbeiter-Weg (Regression)
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerAus(QUELLE, srv);
    const t = srv.tokenFuer("u-ma");
    let r = await rufe(h, { passwort: "kurz1!" }, t);
    pruefe("Mitarbeiter: zu kurz 400", r.status === 400 && /mindestens 8/.test(r.daten.fehler), r);
    r = await rufe(h, { passwort: "OhneZiffer!" }, t);
    pruefe("Mitarbeiter: ohne Ziffer 400", r.status === 400, r);
    r = await rufe(h, { passwort: "OhneSonder1" }, t);
    pruefe("Mitarbeiter: ohne Sonderzeichen 400", r.status === 400, r);
    {
      const srv8 = neuerServer(); const h8 = handlerAus(QUELLE, srv8);
      const r8 = await rufe(h8, { passwort: "Acht-Ze1" }, srv8.tokenFuer("u-ma"));
      pruefe("Mitarbeiter: 8 Zeichen reichen weiter", r8.status === 200 && r8.daten.ok === true, r8);
    }
    r = await rufe(h, { passwort: START_MA }, t);
    pruefe("Mitarbeiter: Startpasswort abgelehnt", r.status === 400 && /Startpasswort/.test(r.daten.fehler) && s.employees[0].muss_pw_aendern === true, r);
    r = await rufe(h, { passwort: NEU }, t);
    pruefe("Mitarbeiter: ok, Passwort gesetzt, Flag geloescht, passwort_fp bleibt", r.status === 200 && r.daten.ok === true &&
      s.users[1].password === NEU && s.employees[0].muss_pw_aendern === false && s.employees[0].passwort_fp === fp("9001", START_MA), r);
    pruefe("Mitarbeiter: andere Sitzungen beendet, eigene bleibt", s.rpcAufrufe.some(([n, a]) => n === "sitzungen_beenden" &&
      a.p_user_id === "u-ma" && typeof a.p_ausser === "string"));
    pruefe("Mitarbeiter-Weg aendert admins nicht", s.admins[1].muss_pw_aendern === true);
  }
  // Vertretung
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerAus(QUELLE, srv);
    const t = srv.tokenFuer("u-v");
    let r = await rufe(h, { passwort: "kurz1!" }, t);
    pruefe("Vertretung: zu kurz 400, Flag bleibt", r.status === 400 && s.admins[1].muss_pw_aendern === true, r);
    r = await rufe(h, { passwort: "Elf-Zeich-1" }, t);   // 11 Zeichen, Ziffer + Sonderzeichen
    pruefe("Vertretung: 11 Zeichen abgelehnt (mind. 12), Flag bleibt", r.status === 400 && /mindestens 12/.test(r.daten.fehler) &&
      s.admins[1].muss_pw_aendern === true && s.users[3].password === START_V, r);
    r = await rufe(h, { passwort: START_V }, t);
    pruefe("Vertretung: Startpasswort abgelehnt, Flag bleibt", r.status === 400 && /Startpasswort/.test(r.daten.fehler) &&
      s.admins[1].muss_pw_aendern === true && s.users[3].password === START_V, r);
    s.stoerung.updateAdmins = true;
    r = await rufe(h, { passwort: NEU }, t);
    pruefe("Vertretung: Speichern scheitert -> 500, Flag bleibt", r.status === 500 && s.admins[1].muss_pw_aendern === true, r);
    s.stoerung.updateAdmins = false;
    r = await rufe(h, { passwort: NEU + "x" }, t);
    pruefe("Vertretung: ok, Passwort gesetzt, Flag + start_fp geloescht", r.status === 200 && r.daten.ok === true &&
      s.users[3].password === NEU + "x" && s.admins[1].muss_pw_aendern === false && s.admins[1].start_fp === null, r);
    pruefe("Vertretung: bleibt aktiv disponent, Haupt-Admin unberuehrt", s.admins[1].aktiv === true && s.admins[1].rolle === "disponent" &&
      s.admins[0].muss_pw_aendern === false && s.users[0].password === "Haupt-Pw-1!");
    pruefe("Vertretung: andere Sitzungen beendet", s.rpcAufrufe.some(([n, a]) => n === "sitzungen_beenden" && a.p_user_id === "u-v" && typeof a.p_ausser === "string"));
    pruefe("Vertretung: employees unberuehrt", s.employees[0].muss_pw_aendern === true && s.employees.length === 2);
    r = await rufe(h, { passwort: "Spaeter-Neu-2" }, t);
    pruefe("Vertretung: spaeterer Wechsel ok (Flag bleibt false)", r.status === 200 && s.admins[1].muss_pw_aendern === false, r);
  }
  // Zweiter Faktor (0027): Vertretung mit eingerichtetem Faktor wechselt das Passwort nur mit Code
  {
    const srv = neuerServer(); const { s } = srv; const h = handlerAus(QUELLE, srv);
    s.admins[1].muss_pw_aendern = false; s.hatFaktor = true;
    let r = await rufe(h, { passwort: "Mit-Faktor-Neu-1" }, srv.tokenFuer("u-v", "aal1", { aal: "aal2", x: { aal: "aal2" } }));
    pruefe("Faelschung: aal2 nur in user_metadata, oben aal1 -> 403", r.status === 403 && s.users[3].password === START_V, r);
    r = await rufe(h, { passwort: "Mit-Faktor-Neu-1" }, srv.tokenFuer("u-v"));
    pruefe("Vertretung mit Faktor ohne Code: 403, Passwort unveraendert", r.status === 403 && /zweiter Faktor/.test(r.daten.fehler) &&
      s.users[3].password === START_V, r);
    r = await rufe(h, { passwort: "Mit-Faktor-Neu-1" }, srv.tokenFuer("u-v", "aal2"));
    pruefe("Vertretung mit Faktor und Code (aal2): ok", r.status === 200 && s.users[3].password === "Mit-Faktor-Neu-1", r);
    s.hatFaktor = false;
    r = await rufe(h, { passwort: "Ohne-Faktor-Neu-2" }, srv.tokenFuer("u-v"));
    pruefe("Vertretung ohne Faktor (erster Wechsel): ok ohne Code", r.status === 200, r);
  }
  // Kreuztest mit vertretung-verwalten: Anlegen und Reaktivieren
  {
    const srv = neuerServer(); const { s } = srv;
    const hV = handlerAus(QUELLE_VV, srv); const hP = handlerAus(QUELLE, srv);
    const tAdmin = srv.tokenFuer("admin-1");
    let r = await rufe(hV, { aktion: "wechseln", email: "kreuz@example.test" }, tAdmin);
    const neu = s.users.find((u) => u.email === "kreuz@example.test");
    pruefe("Kreuz: Anlegen ok", r.status === 200 && r.daten.ok === true && !!neu, r.daten);
    const start = r.daten.startpasswort;
    const tN = srv.tokenFuer(neu.id);
    r = await rufe(hP, { passwort: start }, tN);
    pruefe("Kreuz: Startpasswort aus 'wechseln' wird abgelehnt", r.status === 400 && /Startpasswort/.test(r.daten.fehler), r);
    r = await rufe(hP, { passwort: NEU }, tN);
    const zN = s.admins.find((z) => z.user_id === neu.id);
    pruefe("Kreuz: eigenes Passwort ok (genau 12 Zeichen), Flag geloescht", NEU.length === 12 && r.status === 200 && zN.muss_pw_aendern === false && zN.aktiv === true, r);
    // fruehere Vertretung u-v-alt reaktivieren
    r = await rufe(hV, { aktion: "wechseln", email: "frueher@example.test" }, tAdmin);
    const zAlt = s.admins.find((z) => z.user_id === "u-v-alt");
    pruefe("Kreuz: Reaktivieren ok, Flag wieder Pflicht", r.status === 200 && r.daten.reaktiviert === true && zAlt.aktiv === true &&
      zAlt.muss_pw_aendern === true && zN.aktiv === false, r.daten);
    const tAlt = srv.tokenFuer("u-v-alt");
    r = await rufe(hP, { passwort: r.daten.startpasswort }, tAlt);
    pruefe("Kreuz: Startpasswort der Reaktivierung abgelehnt", r.status === 400 && zAlt.muss_pw_aendern === true, r);
    r = await rufe(hP, { passwort: NEU }, tAlt);
    pruefe("Kreuz: Reaktivierte setzt eigenes Passwort", r.status === 200 && zAlt.muss_pw_aendern === false, r);
    r = await rufe(hP, { passwort: "Noch-Eins-3" }, tN);
    pruefe("Kreuz: abgeloeste Vertretung kann kein Passwort mehr setzen (403)", r.status === 403, r);
  }
  console.log(fehler ? fehler + " Test(s) fehlgeschlagen" : ok + " Tests bestanden");
  process.exit(fehler ? 1 : 0);
})().catch((e) => { console.log("FAIL Abbruch: " + (e && e.stack || e)); process.exit(1); });
