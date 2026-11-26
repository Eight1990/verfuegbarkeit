/* Service Worker der App "ZiG Minijob" (Verfuegbarkeit FedEx-Schichten).
   Aufgabe: die App installierbar machen und ohne Netz wenigstens die Startseite zeigen.
   Regeln (Max 2026-11-26):
   - NUR Dateien der eigenen Adresse (GitHub Pages). Anfragen an Supabase oder andere Adressen
     laufen am Worker vorbei: keine Daten, keine Tresor-Inhalte, keine Antworten der Datenbank im Cache.
   - Alles erst aus dem Netz (network-first, am HTTP-Cache vorbei neu geprueft). Der Cache ist nur
     der Notnagel ohne Netz. So bekommt nach einem Push niemand eine veraltete index.html oder .js
     (index.html und tresor.js haengen voneinander ab).
   - VERSION bei jedem Push von index.html oder einer .js-Datei hochzaehlen: Dann laedt eine offene
     App beim naechsten Oeffnen neu (siehe "controllerchange" in index.html). */
"use strict";

const VERSION = "zig-app-2026-11-26-1";
const CACHE = "zig-app-dateien-" + VERSION;

// Entscheidet, ob der Worker eine Anfrage anfasst. Reine Funktion (wird in tests/pwa.test.js geprueft).
// Rueckgabe: "vorbei" (Browser macht es selbst, nichts wird gecacht) oder "netz-zuerst".
function strategie(methode, url, eigenerUrsprung, scopePfad) {
  if (methode !== "GET") return "vorbei";
  let u;
  try { u = new URL(url); } catch (e) { return "vorbei"; }
  if (u.origin !== eigenerUrsprung) return "vorbei";          // Supabase, CDN, alles Fremde
  if (!u.pathname.startsWith(scopePfad)) return "vorbei";     // andere Seiten auf github.io
  return "netz-zuerst";
}

// Cache-Schluessel ohne Abfrageteil (?ziel=..., ?neu): eine Seite = ein Eintrag.
function cacheSchluessel(url) {
  const u = new URL(url);
  u.search = "";
  u.hash = "";
  return u.href;
}

function scopePfad() {
  return new URL(self.registration ? self.registration.scope : "./", self.location.href).pathname;
}

if (typeof self !== "undefined" && self.addEventListener) {   // nur im Browser (im Test ohne Wirkung)
  self.addEventListener("install", () => {
    self.skipWaiting();
  });

  self.addEventListener("activate", (e) => {
    e.waitUntil(
      caches.keys()
        .then((namen) => Promise.all(namen.filter((n) => n !== CACHE).map((n) => caches.delete(n))))
        .then(() => self.clients.claim())
    );
  });

  self.addEventListener("fetch", (e) => {
    const req = e.request;
    if (strategie(req.method, req.url, self.location.origin, scopePfad()) !== "netz-zuerst") return;
    e.respondWith(netzZuerst(req));
  });
}

async function netzZuerst(req) {
  const schluessel = cacheSchluessel(req.url);
  try {
    // "no-cache": Browser fragt den Server immer neu (ETag), statt bis zu 10 Min. alte Kopien zu nehmen.
    const antwort = await fetch(req.mode === "navigate" ? new Request(req.url, { cache: "no-cache", credentials: "same-origin" })
                                                        : new Request(req, { cache: "no-cache" }));
    if (antwort && antwort.ok && antwort.type === "basic") {
      const kopie = antwort.clone();
      caches.open(CACHE).then((c) => c.put(schluessel, kopie)).catch(() => {});
    }
    return antwort;
  } catch (fehler) {
    const c = await caches.open(CACHE);
    const treffer = await c.match(schluessel);
    if (treffer) return treffer;
    if (req.mode === "navigate") {
      const start = (await c.match(new URL("index.html", self.registration.scope).href)) ||
                    (await c.match(self.registration.scope));
      if (start) return start;
    }
    throw fehler;
  }
}

// Fuer tests/pwa.test.js (im Browser ohne Wirkung)
if (typeof module !== "undefined" && module.exports) module.exports = { strategie, cacheSchluessel, VERSION };
