// Test der Edge Function supabase/functions/reset-passwort/index.ts (Zugangspruefung inkl.
// gesperrter Vertretung) gegen einen nachgebauten Supabase-Server (nur erfundene Daten).
// Muster wie tests/mitarbeiter-verwalten.test.js. Aufruf: node tests/reset-passwort.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { stripTypeScriptTypes } = require("node:module");

const QUELLE = path.join(__dirname, "..", "supabase", "functions", "reset-passwort", "index.ts");

function neuerServer() {
  const s = {
    employees: [{ personalnummer: "9001", user_id: "u-ma", aktiv: true, passwort_fp: "", muss_pw_aendern: false }],
    users: [{ id: "u-ma", email: "9001@ma.zig.invalid", password: "alt" }],
    admins: [
      { user_id: "admin-1", aktiv: true, rolle: "admin" },
      { user_id: "u-dispo", aktiv: true, rolle: "disponent" },
      { user_id: "u-dispo-alt", aktiv: false, rolle: "disponent" },
      { user_id: "u-dispo-pw", aktiv: true, rolle: "disponent", muss_pw_aendern: true }
    ],
    rpcAufrufe: []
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
      then(ok, fehl) {
        return Promise.resolve().then(() => {
          const zeilen = s[name];
          if (modus === "update") {
            zeilen.filter((z) => passt(z, filter)).forEach((z) => Object.assign(z, daten));
            return { data: null, error: null };
          }
          const treffer = zeilen.filter((z) => passt(z, filter)).map((z) => Object.assign({}, z));
          return { data: einzel ? treffer[0] || null : treffer, error: null };
        }).then(ok, fehl);
      }
    };
    return b;
  }
  const tokens = { "admin-token": "admin-1", "ma-token": "u-ma", "dispo-token": "u-dispo", "dispo-alt-token": "u-dispo-alt", "dispo-pw-token": "u-dispo-pw" };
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
        updateUserById(id, aenderung) {
          const u = s.users.find((x) => x.id === id);
          if (!u) return Promise.resolve({ error: { message: "kein Konto" } });
          if (aenderung.password) u.password = aenderung.password;
          return Promise.resolve({ error: null });
        }
      }
    }
  };
  return { s, client };
}

const code = stripTypeScriptTypes(fs.readFileSync(QUELLE, "utf8")).replace(/^\s*import\s.+$/gm, "");
function handlerFuer(server) {
  let handler = null;
  const kontext = {
    Deno: {
      env: { get: (k) => ({ SUPABASE_URL: "https://test.invalid", SUPABASE_SERVICE_ROLE_KEY: "service-test" })[k] },
      serve: (h) => { handler = h; }
    },
    createClient: () => server.client,
    Response, Request, TextEncoder, crypto: globalThis.crypto, console: { error() {}, log() {} }
  };
  vm.runInNewContext(code, kontext, { filename: QUELLE });
  return handler;
}

async function rufe(handler, koerper, token) {
  const req = new Request("https://test.invalid/functions/v1/reset-passwort", {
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
  const PW = "Neu1-Start-Pass";
  const k = { personalnummer: "9001", passwort: PW };
  {
    const srv = neuerServer(); const h = handlerFuer(srv); const { s } = srv;
    let r = await rufe(h, k, null);
    pruefe("ohne Anmeldung: 401", r.status === 401, r);
    r = await rufe(h, k, "ma-token");
    pruefe("Mitarbeiter: 403", r.status === 403, r);
    r = await rufe(h, k, "dispo-alt-token");
    pruefe("gesperrte Vertretung: 403, Passwort unveraendert", r.status === 403 && s.users[0].password === "alt", r);
    r = await rufe(h, k, "dispo-pw-token");
    pruefe("Vertretung mit offenem Passwortwechsel: 403, Passwort unveraendert", r.status === 403 && s.users[0].password === "alt", r);
    r = await rufe(h, k, "dispo-token");
    pruefe("aktive Vertretung: ok, Passwort gesetzt, muss_pw_aendern", r.status === 200 && r.daten.ok === true &&
      s.users[0].password === PW && s.employees[0].muss_pw_aendern === true, r);
    s.mfaOk = false;
    r = await rufe(h, { personalnummer: "9001", passwort: "Anders-1-Pass" }, "dispo-token");
    pruefe("Zweiter Faktor fehlt (0027): 403, Passwort unveraendert", r.status === 403 && /zweiter Faktor/.test(r.daten.fehler) &&
      s.users[0].password === PW, r);
    s.mfaOk = true;
    s.admins[0].aktiv = false;
    r = await rufe(h, k, "admin-token");
    pruefe("Admin-Zeile mit aktiv=false: 403", r.status === 403, r);
    s.admins[0].aktiv = true;
    r = await rufe(h, k, "admin-token");
    pruefe("Haupt-Admin: ok", r.status === 200 && r.daten.ok === true, r);
  }
  console.log(fehler ? fehler + " Test(s) fehlgeschlagen" : ok + " Tests bestanden");
  process.exit(fehler ? 1 : 0);
})().catch((e) => { console.log("FAIL Abbruch: " + (e && e.stack || e)); process.exit(1); });
