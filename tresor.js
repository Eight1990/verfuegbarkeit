/*
 * tresor.js – Verschlüsselung des Stammlisten-Tresors (Klarnamen und Profile).
 *
 * Reine Kryptografie mit WebCrypto: kein DOM, kein Netzwerk. Läuft im Browser
 * (window.Tresor, nur im Admin-Bereich nachgeladen) und unter Node ≥ 20
 * (require) für die Tests.
 *
 * So funktioniert es:
 *   - Aus dem Tresor-Passwort wird mit PBKDF2-HMAC-SHA-256 (600 000 Runden,
 *     16 Byte Salz) ein AES-GCM-256-Schlüssel abgeleitet. Der Schlüssel ist
 *     nicht exportierbar und verlässt den Browser nie.
 *   - Der Klartext (Profile + gemerkte Dispo-Schreibweisen) wird mit AES-GCM
 *     verschlüsselt. Die Kopfdaten der Hülle (Version, KDF, Salz, IV,
 *     Zeitstempel, Autor) sind als Zusatzdaten (AAD) an das Chiffrat gebunden:
 *     wer sie in der Datenbank ändert, bekommt einen Prüffehler.
 *   - Der Server (Supabase) sieht nur die Hülle: Chiffrat plus Kopfdaten.
 *   - Passwörter aus der Excel können strukturell nicht in den Tresor gelangen:
 *     nur die aufgelisteten Profilfelder werden übernommen, und jedes Feld,
 *     dessen Name "pass" enthält, stoppt den Vorgang.
 *
 * Hülle (liegt base64-kodiert in app_dateien.inhalt_base64):
 *   { v: 1, kdf: { name: "PBKDF2", hash: "SHA-256", iter: 600000 },
 *     salt: <base64, 16 Byte>, iv: <base64, 12 Byte>, ct: <base64>,
 *     updated_at: <ISO-Zeit>, by: <Admin-Kennung oder ""> }
 * Klartext (nur entschlüsselt im Browser):
 *   { v: 1, profile: [ {personalnummer, name, kategorie, fahrgemeinschaft,
 *                       einsatz_von, einsatz_bis} ],
 *     zuordnung: { <Dispo-Schreibweise>: <personalnummer> },
 *     quelle: { dateiname, zeilen, eingelesen_am },
 *     minijob: null | { stand: "JJJJ-MM-TT", dateiname,
 *       personen: { <personalnummer>: { eintritt, austritt, abgerechnetBis,
 *                                      svBrutto, stunden, minijobMerkmal } } },
 *     zuep: null | { stand: "JJJJ-MM-TT", dateiname,
 *       personen: { <personalnummer>: { zuep_bis, schulung_bis, schulung_bestanden } } } }
 *   minijob (seit 11.11.2026, optional) ist der Minijob-Stand aus der monatlichen
 *   Lohnabrechnung (seit Teil 5 aus den Lohndaten-Spalten der Stammliste): keine
 *   Namen, nur diese Felder. Inhalte ohne minijob laden weiter (minijob = null).
 *   einsatz_von/einsatz_bis (seit Teil 5): Einsatzzeitraum laut Stammliste,
 *   "JJJJ-MM-TT" oder null; ältere Profile ohne die Felder laden mit null.
 *   zuep (seit 01.12.2026, optional): Stand Zuverlaessigkeitsueberpruefung und Schulung
 *   11.2.3.9 je Personalnummer aus der Excel des Disponenten; keine Namen, nur diese
 *   Felder, nur fuer Personen mit Profil. Inhalte ohne zuep laden weiter (zuep = null);
 *   aeltere App-Versionen verwerfen den Abschnitt beim Lesen.
 *   VERSION bleibt 1.
 */
(function (wurzel, fabrik) {
  if (typeof module === "object" && module.exports) module.exports = fabrik(globalThis.crypto);
  else wurzel.Tresor = fabrik(wurzel.crypto);
})(typeof self !== "undefined" ? self : this, function (webcrypto) {
  "use strict";

  var VERSION = 1;
  var KENNUNG = "zig-tresor";
  var KDF = { name: "PBKDF2", hash: "SHA-256", iter: 600000 };
  var ITER_MIN = 100000;
  var ITER_MAX = 5000000;
  var SALZ_BYTES = 16;
  var IV_BYTES = 12;
  // Gilt nur beim Festlegen eines NEUEN Tresor-Passworts; ein bestehender Tresor oeffnet weiter.
  var PASSWORT_MIN = 16;
  var PASSWORT_LEICHT = ["passwort", "password", "kennwort", "tresor", "fedex", "qwertz", "qwerty", "123456", "abcdef"];
  var HUELLE_FELDER = ["v", "kdf", "salt", "iv", "ct", "updated_at", "by"];
  // Seit 11.11.2026 nur noch diese Felder. Aeltere Inhalte (mit nur_schicht, gesperrte_tage,
  // max_schichten_woche, schnitt_h, notiz) laden weiter; die alten Felder fallen dabei weg.
  // Teil 5: Einsatzzeitraum laut Stammliste (ISO-Tag oder null); fehlt er in alten Inhalten, gilt null.
  var PROFIL_FELDER = ["personalnummer", "name", "kategorie", "fahrgemeinschaft", "einsatz_von", "einsatz_bis"];
  // Minijob-Stand je Personalnummer (Whitelist; alles andere aus der CSV faellt weg)
  var MINIJOB_FELDER = ["eintritt", "austritt", "abgerechnetBis", "svBrutto", "stunden", "minijobMerkmal"];
  var MINIJOB_MERKMALE = ["ja", "nein", "?"];
  // ZUEP-/Schulungsstand je Personalnummer (Whitelist; alles andere aus der Excel faellt weg)
  var ZUEP_FELDER = ["zuep_bis", "schulung_bis", "schulung_bestanden"];
  var PN_MUSTER = /^[A-Za-z0-9._-]{1,20}$/; // wie in supabase/functions/import-stammliste
  var FEHLER_PASSWORT = "Tresor-Passwort falsch oder Tresor beschädigt.";

  function subtle() {
    if (!webcrypto || !webcrypto.subtle) {
      throw new Error("Verschlüsselung ist in diesem Browser nicht verfügbar (WebCrypto fehlt, z. B. ohne HTTPS).");
    }
    return webcrypto.subtle;
  }

  // ---------- Bytes, Text, Base64 ----------
  function textZuBytes(text) { return new TextEncoder().encode(String(text)); }
  function bytesZuText(bytes) { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  function b64(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function vonB64(text) {
    if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) {
      throw new Error("Tresor beschädigt: ungültige Base64-Daten.");
    }
    var s = atob(text);
    var b = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return b;
  }

  // ---------- Passwort ----------
  function passwortNormalisieren(pw) {
    return String(pw == null ? "" : pw).normalize("NFC").trim();
  }
  // Rueckgabe: null = in Ordnung, sonst die Meldung fuer den Bildschirm.
  function passwortPruefen(pw) {
    var p = passwortNormalisieren(pw);
    if (p.length < PASSWORT_MIN) {
      return "Das Tresor-Passwort braucht mindestens " + PASSWORT_MIN + " Zeichen – am besten ein Satz aus vier Wörtern.";
    }
    var zeichen = {};
    for (var i = 0; i < p.length; i++) zeichen[p[i]] = true;
    // Zu wenige verschiedene Zeichen oder ein kurzer Block, der sich nur wiederholt ("abcabcabc…")
    if (Object.keys(zeichen).length < 8 || /^(.{1,8})\1+$/.test(p)) {
      return "Das Tresor-Passwort ist zu einförmig – bitte einen Satz aus mehreren Wörtern wählen.";
    }
    if (/^[0-9\s.,\-\/]+$/.test(p)) {
      return "Das Tresor-Passwort darf nicht nur aus Ziffern bestehen – bitte einen Satz aus mehreren Wörtern wählen.";
    }
    // Naheliegende Bausteine machen ein kurzes Passwort leicht erratbar.
    var klein = p.toLowerCase();
    for (var k = 0; k < PASSWORT_LEICHT.length; k++) {
      if (p.length < 24 && klein.indexOf(PASSWORT_LEICHT[k]) >= 0) {
        return "Das Tresor-Passwort ist zu leicht zu erraten (enthält „" + PASSWORT_LEICHT[k] + "“) – bitte einen eigenen Satz aus mehreren Wörtern wählen.";
      }
    }
    return null;
  }

  function salzNeu() {
    if (!webcrypto || !webcrypto.getRandomValues) throw new Error("Zufallszahlen sind in diesem Browser nicht verfügbar.");
    return webcrypto.getRandomValues(new Uint8Array(SALZ_BYTES));
  }

  function iterPruefen(iter) {
    if (!Number.isInteger(iter) || iter < ITER_MIN || iter > ITER_MAX) {
      throw new Error("Tresor beschädigt: ungültige Schlüsselparameter (" + iter + " Runden).");
    }
    return iter;
  }

  // Nicht exportierbarer AES-GCM-256-Schluessel aus Passwort + Salz.
  async function schluesselAbleiten(passwort, salz, iter) {
    var s = subtle();
    if (!(salz instanceof Uint8Array) || salz.length !== SALZ_BYTES) {
      throw new Error("Tresor beschädigt: Salz hat die falsche Länge.");
    }
    iterPruefen(iter);
    var basis = await s.importKey("raw", textZuBytes(passwortNormalisieren(passwort)), "PBKDF2", false, ["deriveKey"]);
    return s.deriveKey(
      { name: "PBKDF2", salt: salz, iterations: iter, hash: KDF.hash },
      basis, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }

  // ---------- Huelle ----------
  function aadBauen(h) {
    return textZuBytes([KENNUNG, String(h.v), h.kdf.name, h.kdf.hash, String(h.kdf.iter),
      h.salt, h.iv, h.updated_at, h.by || ""].join("\n"));
  }

  // Prueft eine Huelle (Objekt oder JSON-Text) streng und gibt eine saubere Kopie zurueck.
  function huelleLesen(eingabe) {
    var h = eingabe;
    if (typeof h === "string") {
      try { h = JSON.parse(h); } catch (_) { throw new Error("Tresor beschädigt: kein gültiges JSON."); }
    }
    if (!h || typeof h !== "object" || Array.isArray(h)) throw new Error("Tresor beschädigt: keine Hülle.");
    var fremd = Object.keys(h).filter(function (k) { return HUELLE_FELDER.indexOf(k) < 0; });
    if (fremd.length) throw new Error("Tresor beschädigt: unerwartete Felder (" + fremd.join(", ") + ").");
    if (h.v !== VERSION) {
      throw new Error("Tresor-Format v" + h.v + " wird von dieser App-Version nicht gelesen – bitte die Seite neu laden (Strg+F5).");
    }
    if (!h.kdf || typeof h.kdf !== "object" || h.kdf.name !== KDF.name || h.kdf.hash !== KDF.hash) {
      throw new Error("Tresor beschädigt: unbekanntes Schlüsselverfahren.");
    }
    iterPruefen(h.kdf.iter);
    if (vonB64(h.salt).length !== SALZ_BYTES) throw new Error("Tresor beschädigt: Salz hat die falsche Länge.");
    if (vonB64(h.iv).length !== IV_BYTES) throw new Error("Tresor beschädigt: IV hat die falsche Länge.");
    if (typeof h.ct !== "string" || vonB64(h.ct).length < 16) throw new Error("Tresor beschädigt: Chiffrat fehlt.");
    if (typeof h.updated_at !== "string" || isNaN(Date.parse(h.updated_at))) throw new Error("Tresor beschädigt: Zeitstempel fehlt.");
    if (h.by !== undefined && typeof h.by !== "string") throw new Error("Tresor beschädigt: Autor-Feld ungültig.");
    return {
      v: VERSION,
      kdf: { name: KDF.name, hash: KDF.hash, iter: h.kdf.iter },
      salt: h.salt, iv: h.iv, ct: h.ct,
      updated_at: h.updated_at,
      by: h.by || ""
    };
  }

  async function verschluesseln(schluessel, salzB64, iter, klartext, meta) {
    var inhalt = inhaltPruefen(klartext);
    if (vonB64(salzB64).length !== SALZ_BYTES) throw new Error("Tresor: Salz hat die falsche Länge.");
    var iv = webcrypto.getRandomValues(new Uint8Array(IV_BYTES));
    var h = {
      v: VERSION,
      kdf: { name: KDF.name, hash: KDF.hash, iter: iterPruefen(iter) },
      salt: salzB64,
      iv: b64(iv),
      ct: "",
      updated_at: (meta && meta.updated_at) || new Date().toISOString(),
      by: (meta && meta.by) || ""
    };
    var ct = await subtle().encrypt(
      { name: "AES-GCM", iv: iv, additionalData: aadBauen(h), tagLength: 128 },
      schluessel, textZuBytes(JSON.stringify(inhalt)));
    h.ct = b64(new Uint8Array(ct));
    return huelleLesen(h);
  }

  async function entschluesseln(schluessel, huelle) {
    var h = huelleLesen(huelle);
    var klar;
    try {
      klar = await subtle().decrypt(
        { name: "AES-GCM", iv: vonB64(h.iv), additionalData: aadBauen(h), tagLength: 128 },
        schluessel, vonB64(h.ct));
    } catch (_) {
      throw new Error(FEHLER_PASSWORT);
    }
    var obj;
    try { obj = JSON.parse(bytesZuText(new Uint8Array(klar))); }
    catch (_) { throw new Error("Tresor beschädigt: Inhalt ist kein gültiges JSON."); }
    return inhaltPruefen(obj);
  }

  // Huelle <-> Text fuer die Spalte inhalt_base64
  function huelleKodieren(huelle) { return b64(textZuBytes(JSON.stringify(huelleLesen(huelle)))); }
  function huelleDekodieren(base64Text) { return huelleLesen(bytesZuText(vonB64(base64Text))); }

  // ---------- Klartext (Whitelist) ----------
  // Enthaelt der Wert eines der verbotenen Woerter (Excel-Passwoerter, ab 6 Zeichen) als Teilstring?
  function verbotenHat(liste, wert) {
    if (!liste) return false;
    var treffer = function (pw) { return typeof pw === "string" && pw.length >= 6 && wert.indexOf(pw) >= 0; };
    if (Array.isArray(liste)) return liste.some(treffer);
    if (typeof liste.forEach === "function") {
      var hit = false;
      liste.forEach(function (pw) { if (treffer(pw)) hit = true; });
      return hit;
    }
    return false;
  }

  function profilBauen(p, index, verboten) {
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("Tresor: Profil Nr. " + (index + 1) + " ist kein Objekt.");
    Object.keys(p).forEach(function (k) {
      if (/pass/i.test(k)) throw new Error("Sicherheitsstopp: Das Feld \"" + k + "\" darf nicht in den Tresor.");
    });
    var pn = String(p.personalnummer == null ? "" : p.personalnummer).trim();
    var name = String(p.name == null ? "" : p.name).trim();
    if (!pn) throw new Error("Tresor: Profil Nr. " + (index + 1) + " hat keine Personalnummer.");
    if (!PN_MUSTER.test(pn) || pn === "__proto__") throw new Error("Tresor: Profil Nr. " + (index + 1) + " hat eine ungültige Personalnummer."); // Pentest P2-21
    if (!name) throw new Error("Tresor: Profil " + pn + " hat keinen Namen.");
    // Zusaetzliche Sperre: kein Freitextfeld darf ein Passwort aus der Excel enthalten
    // (Personalnummer ausgenommen: ein Startpasswort gleich der Nummer ist kein Leck)
    [p.name, p.fahrgemeinschaft].forEach(function (w) {
      if (w !== null && w !== undefined && String(w) !== "" && verbotenHat(verboten, String(w))) {
        throw new Error("Sicherheitsstopp: Im Profil " + pn + " steht ein Passwort.");
      }
    });
    var kategorie = p.kategorie === "teilzeit" ? "teilzeit" : "minijob";
    // Einsatzzeitraum: leer = null, sonst ein gueltiger ISO-Tag (nichts Kaputtes in den Tresor)
    var einsatz = function (feld, text) {
      var w = p[feld];
      if (w === null || w === undefined || w === "") return null;
      if (!isoTagGueltig(w)) throw new Error("Tresor: Profil " + pn + ": " + text + " ist kein gültiges Datum (JJJJ-MM-TT).");
      return w;
    };
    return {
      personalnummer: pn,
      name: name,
      kategorie: kategorie,
      fahrgemeinschaft: p.fahrgemeinschaft == null || String(p.fahrgemeinschaft).trim() === "" ? null : String(p.fahrgemeinschaft).trim(),
      einsatz_von: einsatz("einsatz_von", "Einsatz von"),
      einsatz_bis: einsatz("einsatz_bis", "Einsatz bis")
    };
  }

  // ---------- Minijob-Stand (Whitelist, streng geprueft) ----------
  function isoTagGueltig(t) {
    if (typeof t !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(t)) return false;
    var d = new Date(t + "T00:00:00Z");
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t;
  }
  function monatGueltig(t) { return typeof t === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(t); }
  function zahlGueltig(z) { return typeof z === "number" && isFinite(z) && z >= 0; }

  // Prueft einen Minijob-Stand und gibt eine saubere Kopie zurueck (Personen nach
  // Personalnummer sortiert, damit die Gegenprobe nach dem Speichern stabil ist).
  // null/undefined = kein Stand. Ungueltige Werte brechen ab: nichts Kaputtes in den Tresor.
  function minijobPruefen(m) {
    if (m === null || m === undefined) return null;
    if (typeof m !== "object" || Array.isArray(m)) throw new Error("Tresor: Der Minijob-Stand ist kein Objekt.");
    if (!isoTagGueltig(m.stand)) throw new Error("Tresor: Der Minijob-Stand hat kein gültiges Datum (JJJJ-MM-TT).");
    var roh = m.personen;
    if (!roh || typeof roh !== "object" || Array.isArray(roh)) throw new Error("Tresor: Im Minijob-Stand fehlen die Personen.");
    var personen = {};
    Object.keys(roh).sort().forEach(function (pn) {
      var e = roh[pn];
      var wo = "Tresor: Minijob-Stand, Personalnummer " + JSON.stringify(String(pn).slice(0, 30)) + ": ";
      if (!PN_MUSTER.test(pn) || pn === "__proto__") throw new Error(wo + "ungültige Personalnummer.");
      if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error(wo + "kein Objekt.");
      Object.keys(e).forEach(function (k) {
        if (/pass/i.test(k)) throw new Error("Sicherheitsstopp: Das Feld \"" + k + "\" darf nicht in den Tresor.");
      });
      var leer = function (w) { return w === null || w === undefined || w === ""; };
      var eintritt = leer(e.eintritt) ? null : e.eintritt;
      var austritt = leer(e.austritt) ? null : e.austritt;
      var bis = leer(e.abgerechnetBis) ? null : e.abgerechnetBis;
      if (eintritt !== null && !isoTagGueltig(eintritt)) throw new Error(wo + "Eintritt ist kein gültiges Datum.");
      if (austritt !== null && !isoTagGueltig(austritt)) throw new Error(wo + "Austritt ist kein gültiges Datum.");
      if (bis !== null && !monatGueltig(bis)) throw new Error(wo + "\"abgerechnet bis\" ist kein gültiger Monat (JJJJ-MM).");
      // Ohne Abrechnung duerfen Betrag und Stunden fehlen (= 0); mit Abrechnung muessen sie stimmen.
      var zahl = function (w, name) {
        if (leer(w) && bis === null) return 0;
        if (!zahlGueltig(w)) throw new Error(wo + name + " ist keine gültige Zahl (mindestens 0).");
        return w;
      };
      var merkmal = leer(e.minijobMerkmal) ? "?" : e.minijobMerkmal;
      if (MINIJOB_MERKMALE.indexOf(merkmal) < 0) throw new Error(wo + "Minijob-Merkmal muss ja, nein oder ? sein.");
      personen[pn] = {
        eintritt: eintritt,
        austritt: austritt,
        abgerechnetBis: bis,
        svBrutto: zahl(e.svBrutto, "SV-Brutto"),
        stunden: zahl(e.stunden, "Stunden"),
        minijobMerkmal: merkmal
      };
    });
    return {
      stand: m.stand,
      dateiname: m.dateiname == null ? "" : String(m.dateiname).slice(0, 200),
      personen: personen
    };
  }

  // Prueft einen ZUEP-/Schulungsstand (Abschnitt zuep) wie minijobPruefen und gibt eine saubere
  // Kopie zurueck (Personen nach Personalnummer sortiert). null/undefined = kein Stand.
  function zuepPruefen(z) {
    if (z === null || z === undefined) return null;
    if (typeof z !== "object" || Array.isArray(z)) throw new Error("Tresor: Der ZÜP-Stand ist kein Objekt.");
    if (!isoTagGueltig(z.stand)) throw new Error("Tresor: Der ZÜP-Stand hat kein gültiges Datum (JJJJ-MM-TT).");
    var roh = z.personen;
    if (!roh || typeof roh !== "object" || Array.isArray(roh)) throw new Error("Tresor: Im ZÜP-Stand fehlen die Personen.");
    var personen = {};
    Object.keys(roh).sort().forEach(function (pn) {
      var e = roh[pn];
      var wo = "Tresor: ZÜP-Stand, Personalnummer " + JSON.stringify(String(pn).slice(0, 30)) + ": ";
      if (!PN_MUSTER.test(pn) || pn === "__proto__") throw new Error(wo + "ungültige Personalnummer.");
      if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error(wo + "kein Objekt.");
      Object.keys(e).forEach(function (k) {
        if (/pass/i.test(k)) throw new Error("Sicherheitsstopp: Das Feld \"" + k + "\" darf nicht in den Tresor.");
      });
      var tag = function (w, text) {
        if (w === null || w === undefined || w === "") return null;
        if (!isoTagGueltig(w)) throw new Error(wo + text + " ist kein gültiges Datum (JJJJ-MM-TT).");
        return w;
      };
      var bestanden = e.schulung_bestanden;
      if (bestanden === null || bestanden === undefined) bestanden = false;
      if (typeof bestanden !== "boolean") throw new Error(wo + "\"Schulung bestanden\" muss ja/nein (true/false) sein.");
      personen[pn] = {
        zuep_bis: tag(e.zuep_bis, "ZÜP bis"),
        schulung_bis: tag(e.schulung_bis, "Schulung bis"),
        schulung_bestanden: bestanden
      };
    });
    return {
      stand: z.stand,
      dateiname: z.dateiname == null ? "" : String(z.dateiname).slice(0, 200),
      personen: personen
    };
  }

  // Baut den Klartext aus Profilen (z. B. aus stammProfileLesen), gemerkten
  // Dispo-Schreibweisen und einer Quellenangabe. Nur Whitelist-Felder.
  // verboten (optional): Liste/Set der Excel-Passwoerter; gleicht ein Profilwert
  // einem davon, bricht der Aufbau ab (nichts davon darf in den Tresor).
  // minijob (optional): Minijob-Stand; wer den Tresor neu speichert, MUSS den
  // vorhandenen Stand hier durchreichen, sonst ist er danach weg.
  // zuep (optional): ZUEP-/Schulungsstand; wer den Tresor neu speichert, MUSS den
  // vorhandenen Stand hier genauso wie minijob durchreichen, sonst ist er danach weg.
  // Personen ohne Profil fallen dabei weg (Datenminimierung wie bei zuordnung).
  function inhaltBauen(profile, zuordnung, quelle, verboten, minijob, zuep) {
    if (!Array.isArray(profile)) throw new Error("Tresor: Profile fehlen.");
    var gesehen = {};
    var liste = profile.map(function (p, i) {
      var q = profilBauen(p, i, verboten);
      if (gesehen[q.personalnummer]) throw new Error("Tresor: Die Personalnummer " + q.personalnummer + " kommt mehrfach vor.");
      gesehen[q.personalnummer] = true;
      return q;
    });
    var zu = {};
    if (zuordnung && typeof zuordnung === "object" && !Array.isArray(zuordnung)) {
      Object.keys(zuordnung).forEach(function (k) {
        var pn = zuordnung[k];
        // Nur Zuordnungen auf Personen, die es noch gibt (Datenminimierung).
        if (typeof k === "string" && k.trim() && typeof pn === "string" && gesehen[pn]) zu[k] = pn;
      });
    }
    var q = quelle && typeof quelle === "object" ? quelle : {};
    var zp = zuepPruefen(zuep);
    if (zp) {
      var nurMitProfil = {};
      Object.keys(zp.personen).forEach(function (pn) { if (gesehen[pn] === true) nurMitProfil[pn] = zp.personen[pn]; });
      zp.personen = nurMitProfil;
    }
    return {
      v: VERSION,
      profile: liste,
      zuordnung: zu,
      quelle: {
        dateiname: q.dateiname == null ? "" : String(q.dateiname).slice(0, 200),
        zeilen: Number.isInteger(q.zeilen) ? q.zeilen : liste.length,
        eingelesen_am: typeof q.eingelesen_am === "string" ? q.eingelesen_am : ""
      },
      minijob: minijobPruefen(minijob),
      zuep: zp
    };
  }

  // Prueft einen (entschluesselten) Klartext und gibt ihn normalisiert zurueck.
  function inhaltPruefen(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("Tresor beschädigt: Inhalt fehlt.");
    if (obj.v !== VERSION) {
      throw new Error("Tresor-Inhalt v" + obj.v + " wird von dieser App-Version nicht gelesen – bitte die Seite neu laden (Strg+F5).");
    }
    // minijob und zuep werden durchgereicht: Laden, Passwortwechsel und Gegenprobe behalten beide Staende
    return inhaltBauen(obj.profile, obj.zuordnung, obj.quelle, undefined, obj.minijob, obj.zuep);
  }

  // ======================= Tresor v2 (seit 26.11.2026, Vertretung) =======================
  // Additiv: v1 (oben) bleibt unveraendert lesbar und schreibbar. v2 entsteht nur durch den
  // ausdruecklichen Schritt umstellenV1 (Knopf des Haupt-Admins), nie automatisch.
  //
  // Huelle v2:
  //   { v: 2, gen: <b64 16 Byte>, zugaenge: [Zugang…], iv, ct, updated_at, by }
  //   Zugang "pw" (Haupt-Admin, genau einer, an = "admin"):
  //     { an: "admin", typ: "pw", kdf: {name,hash,iter}, salt, iv, ct }
  //     ct = Datenschluessel, AES-GCM mit dem Passwort-Schluessel (schluesselAbleiten) – derselbe
  //     Schluesseltyp wie in v1, darum passen auf Geraeten gemerkte Schluessel weiter.
  //   Zugang "pk" (Vertretung, an = Auth-user_id):
  //     { an: <uuid>, typ: "pk", epk: {kty,crv,x,y}, salt, iv, ct }
  //     ct = Datenschluessel, AES-GCM mit HKDF(ECDH(ephemer, oeffentlicher Schluessel der Vertretung)).
  //   Der Inhalt ist mit dem Datenschluessel (AES-GCM-256) verschluesselt. AAD des Inhalts bindet
  //   v, gen, die sortierte Liste der Zugaenge, iv, updated_at, by; AAD jedes Zugangs bindet gen, an, typ
  //   und seine Parameter. Wer in der Datenbank einen Zugang entfernt, vertauscht oder alte Kopien
  //   einsetzt, bekommt einen Pruef-Fehler.
  // Zugang zum Oeffnen ("zugang"):
  //   - Haupt-Admin: der Passwort-Schluessel (CryptoKey aus schluesselAbleiten, wie in v1)
  //   - Vertretung:  { an: <uuid>, privat: <CryptoKey ECDH privat aus privatOeffnen> }
  var VERSION2 = 2;
  var GEN_BYTES = 16;
  var DEK_BYTES = 32;
  var ADMIN_ID = "admin";
  var ZUGAENGE_MAX = 5;
  var HUELLE2_FELDER = ["v", "gen", "zugaenge", "iv", "ct", "updated_at", "by"];
  var ZUGANG_PW_FELDER = ["an", "typ", "kdf", "salt", "iv", "ct"];
  var ZUGANG_PK_FELDER = ["an", "typ", "epk", "fp", "salt", "iv", "ct"];
  var FP_MUSTER = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
  var AN_MUSTER = /^(admin|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
  var B64URL_32 = /^[A-Za-z0-9_-]{43}$/;
  var B32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // ohne I, O, 0, 1 (am Telefon verwechselbar)
  var FEHLER_KEIN_ZUGANG = "Für dieses Konto ist der Tresor noch nicht freigegeben. Bitte Max um die Freigabe.";
  var FEHLER_ZUGANG_UNGUELTIG = "Die Tresor-Freigabe dieses Kontos ist nicht mehr gültig. Bitte Max um eine neue Freigabe.";
  var FEHLER_NUR_HAUPTADMIN = "Nur der Haupt-Admin (Tresor-Passwort) darf das.";

  function zufall(n) {
    if (!webcrypto || !webcrypto.getRandomValues) throw new Error("Zufallszahlen sind in diesem Browser nicht verfügbar.");
    return webcrypto.getRandomValues(new Uint8Array(n));
  }
  function felderGenau(o, erlaubt, wo) {
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("Tresor beschädigt: " + wo + " fehlt.");
    var fremd = Object.keys(o).filter(function (k) { return erlaubt.indexOf(k) < 0; });
    if (fremd.length) throw new Error("Tresor beschädigt: unerwartete Felder in " + wo + " (" + fremd.join(", ") + ").");
  }
  function b64Laenge(text, n, wo) {
    if (vonB64(text).length !== n) throw new Error("Tresor beschädigt: " + wo + " hat die falsche Länge.");
    return text;
  }
  function jwkSauber(jwk) {
    if (!jwk || typeof jwk !== "object" || jwk.kty !== "EC" || jwk.crv !== "P-256" ||
        !B64URL_32.test(String(jwk.x)) || !B64URL_32.test(String(jwk.y))) {
      throw new Error("Tresor: ungültiger öffentlicher Schlüssel.");
    }
    return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
  }
  function zugangIstAdmin(zugang) { return !!zugang && zugang.type === "secret"; }
  function zugangIstPk(zugang) {
    return !!zugang && typeof zugang.an === "string" && AN_MUSTER.test(zugang.an) && zugang.an !== ADMIN_ID &&
      !!zugang.privat && zugang.privat.type === "private";
  }

  function huelle2Lesen(eingabe) {
    var h = eingabe;
    if (typeof h === "string") {
      try { h = JSON.parse(h); } catch (_) { throw new Error("Tresor beschädigt: kein gültiges JSON."); }
    }
    felderGenau(h, HUELLE2_FELDER, "Hülle");
    if (h.v !== VERSION2) throw new Error("Tresor-Format v" + h.v + " ist kein v2.");
    b64Laenge(h.gen, GEN_BYTES, "Generation");
    if (!Array.isArray(h.zugaenge) || h.zugaenge.length < 1 || h.zugaenge.length > ZUGAENGE_MAX) {
      throw new Error("Tresor beschädigt: Zugangsliste ungültig.");
    }
    var gesehen = {};
    var zugaenge = h.zugaenge.map(function (z) {
      if (!z || typeof z !== "object" || !AN_MUSTER.test(String(z.an))) throw new Error("Tresor beschädigt: Zugang ohne gültige Kennung.");
      if (gesehen[z.an]) throw new Error("Tresor beschädigt: Zugang doppelt.");
      gesehen[z.an] = true;
      if (z.an === ADMIN_ID) {
        felderGenau(z, ZUGANG_PW_FELDER, "Zugang admin");
        if (z.typ !== "pw") throw new Error("Tresor beschädigt: Zugang admin hat den falschen Typ.");
        if (!z.kdf || z.kdf.name !== KDF.name || z.kdf.hash !== KDF.hash) throw new Error("Tresor beschädigt: unbekanntes Schlüsselverfahren.");
        iterPruefen(z.kdf.iter);
        return { an: ADMIN_ID, typ: "pw", kdf: { name: KDF.name, hash: KDF.hash, iter: z.kdf.iter },
          salt: b64Laenge(z.salt, SALZ_BYTES, "Salz"), iv: b64Laenge(z.iv, IV_BYTES, "IV"),
          ct: b64Laenge(z.ct, DEK_BYTES + 16, "Schlüssel-Kopie") };
      }
      felderGenau(z, ZUGANG_PK_FELDER, "Zugang");
      if (z.typ !== "pk") throw new Error("Tresor beschädigt: Zugang hat den falschen Typ.");
      if (!FP_MUSTER.test(String(z.fp))) throw new Error("Tresor beschädigt: Fingerabdruck des Zugangs fehlt.");
      return { an: z.an, typ: "pk", epk: jwkSauber(z.epk), fp: z.fp,
        salt: b64Laenge(z.salt, SALZ_BYTES, "Salz"), iv: b64Laenge(z.iv, IV_BYTES, "IV"),
        ct: b64Laenge(z.ct, DEK_BYTES + 16, "Schlüssel-Kopie") };
    });
    if (!gesehen[ADMIN_ID]) throw new Error("Tresor beschädigt: Zugang des Haupt-Admins fehlt.");
    b64Laenge(h.iv, IV_BYTES, "IV");
    if (typeof h.ct !== "string" || vonB64(h.ct).length < 16) throw new Error("Tresor beschädigt: Chiffrat fehlt.");
    if (typeof h.updated_at !== "string" || isNaN(Date.parse(h.updated_at))) throw new Error("Tresor beschädigt: Zeitstempel fehlt.");
    if (h.by !== undefined && typeof h.by !== "string") throw new Error("Tresor beschädigt: Autor-Feld ungültig.");
    zugaenge.sort(function (a, b) { return a.an < b.an ? -1 : a.an > b.an ? 1 : 0; });
    return { v: VERSION2, gen: h.gen, zugaenge: zugaenge, iv: h.iv, ct: h.ct, updated_at: h.updated_at, by: h.by || "" };
  }

  function aad2Inhalt(h) {
    return textZuBytes([KENNUNG, "inhalt", String(VERSION2), h.gen,
      h.zugaenge.map(function (z) { return z.an + ":" + z.typ; }).join(","), h.iv, h.updated_at, h.by || ""].join("\n"));
  }
  function aad2Zugang(gen, z) {
    var teile = [KENNUNG, "zugang", gen, z.an, z.typ, z.salt, z.iv];
    if (z.typ === "pw") teile.push(z.kdf.name, z.kdf.hash, String(z.kdf.iter));
    else teile.push(z.epk.x, z.epk.y, z.fp);
    return textZuBytes(teile.join("\n"));
  }
  async function aesGcm(art, key, iv, aad, daten) {
    var r = await subtle()[art]({ name: "AES-GCM", iv: iv, additionalData: aad, tagLength: 128 }, key, daten);
    return new Uint8Array(r);
  }
  async function dekImport(roh) {
    return subtle().importKey("raw", roh, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }
  async function pkSchluessel(eigenPrivat, fremdOeffentlich, salz, gen, an) {
    var s = subtle();
    var bits = await s.deriveBits({ name: "ECDH", public: fremdOeffentlich }, eigenPrivat, 256);
    var basis = await s.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    return s.deriveKey({ name: "HKDF", hash: "SHA-256", salt: salz, info: textZuBytes([KENNUNG, "zugang", gen, an].join("\n")) },
      basis, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  async function oeffentlichImport(jwk) {
    return subtle().importKey("jwk", jwkSauber(jwk), { name: "ECDH", namedCurve: "P-256" }, true, []);
  }

  async function zugangPwBauen(kek, salzB64, iter, gen, dekRoh) {
    b64Laenge(salzB64, SALZ_BYTES, "Salz");
    var z = { an: ADMIN_ID, typ: "pw", kdf: { name: KDF.name, hash: KDF.hash, iter: iterPruefen(iter) },
      salt: salzB64, iv: b64(zufall(IV_BYTES)), ct: "" };
    z.ct = b64(await aesGcm("encrypt", kek, vonB64(z.iv), aad2Zugang(gen, z), dekRoh));
    return z;
  }
  async function zugangPkBauen(an, oeffentlichJwk, gen, dekRoh) {
    if (!AN_MUSTER.test(String(an)) || an === ADMIN_ID) throw new Error("Tresor: ungültige Konto-Kennung für die Freigabe.");
    var empfaenger = await oeffentlichImport(oeffentlichJwk);
    var eph = await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    var epk = jwkSauber(await subtle().exportKey("jwk", eph.publicKey));
    var salz = zufall(SALZ_BYTES);
    // fp = Pruefcode des Empfaenger-Schluessels (per Telefon verglichen), in der AAD gebunden
    var z = { an: an, typ: "pk", epk: epk, fp: await pruefcode(oeffentlichJwk), salt: b64(salz), iv: b64(zufall(IV_BYTES)), ct: "" };
    var wk = await pkSchluessel(eph.privateKey, empfaenger, salz, gen, an);
    z.ct = b64(await aesGcm("encrypt", wk, vonB64(z.iv), aad2Zugang(gen, z), dekRoh));
    return z;
  }

  // Datenschluessel (Rohbytes) aus der Huelle holen. Aufrufer setzt die Bytes danach auf 0.
  async function dekOeffnen(zugang, h) {
    var z, wk;
    if (zugangIstAdmin(zugang)) {
      z = h.zugaenge.filter(function (x) { return x.an === ADMIN_ID; })[0];
      wk = zugang;
    } else if (zugangIstPk(zugang)) {
      z = h.zugaenge.filter(function (x) { return x.an === zugang.an; })[0];
      if (!z) throw new Error(FEHLER_KEIN_ZUGANG);
      wk = await pkSchluessel(zugang.privat, await oeffentlichImport(z.epk), vonB64(z.salt), h.gen, z.an);
    } else {
      throw new Error("Tresor: unbekannter Zugang.");
    }
    try {
      return await aesGcm("decrypt", wk, vonB64(z.iv), aad2Zugang(h.gen, z), vonB64(z.ct));
    } catch (_) {
      throw new Error(zugangIstAdmin(zugang) ? FEHLER_PASSWORT : FEHLER_ZUGANG_UNGUELTIG);
    }
  }
  async function inhalt2Schreiben(dekRoh, h, klartext, meta) {
    var inhalt = inhaltPruefen(klartext);
    h.iv = b64(zufall(IV_BYTES));
    h.updated_at = (meta && meta.updated_at) || new Date().toISOString();
    h.by = (meta && meta.by) || "";
    h.zugaenge.sort(function (a, b) { return a.an < b.an ? -1 : a.an > b.an ? 1 : 0; });
    h.ct = b64(await aesGcm("encrypt", await dekImport(dekRoh), vonB64(h.iv), aad2Inhalt(h), textZuBytes(JSON.stringify(inhalt))));
    return huelle2Lesen(h);
  }
  async function inhalt2Lesen(dekRoh, h) {
    var klar;
    try { klar = await aesGcm("decrypt", await dekImport(dekRoh), vonB64(h.iv), aad2Inhalt(h), vonB64(h.ct)); }
    catch (_) { throw new Error("Tresor beschädigt oder verändert: Inhalt lässt sich nicht prüfen."); }
    var obj;
    try { obj = JSON.parse(bytesZuText(klar)); }
    catch (_) { throw new Error("Tresor beschädigt: Inhalt ist kein gültiges JSON."); }
    return inhaltPruefen(obj);
  }

  // Neuer v2-Tresor: frischer Datenschluessel, nur der Zugang des Haupt-Admins.
  async function huelle2Neu(kek, salzB64, iter, klartext, meta) {
    if (!zugangIstAdmin(kek)) throw new Error(FEHLER_NUR_HAUPTADMIN);
    var gen = b64(zufall(GEN_BYTES));
    var dek = zufall(DEK_BYTES);
    try {
      var h = { v: VERSION2, gen: gen, zugaenge: [await zugangPwBauen(kek, salzB64, iter, gen, dek)], iv: "", ct: "", updated_at: "", by: "" };
      return await inhalt2Schreiben(dek, h, klartext, meta);
    } finally { dek.fill(0); }
  }

  // Ausdruecklicher Schritt v1 -> v2. Gibt die alte Huelle zur Sicherung mit zurueck.
  // Derselbe Passwort-Schluessel (Salz, Runden) schuetzt danach die Admin-Kopie: gemerkte Geraete-Schluessel passen weiter.
  async function umstellenV1(kek, huelleV1, meta) {
    var alt = huelleLesen(huelleV1);
    var inhalt = await entschluesseln(kek, alt);
    var neu = await huelle2Neu(kek, alt.salt, alt.kdf.iter, inhalt, meta);
    return { huelle: neu, alt: alt };
  }

  async function entschluesseln2(zugang, huelle) {
    var h = huelle2Lesen(huelle);
    var dek = await dekOeffnen(zugang, h);
    try { return await inhalt2Lesen(dek, h); } finally { dek.fill(0); }
  }

  // Inhalt neu speichern (Haupt-Admin ODER Vertretung). Zugaenge und Generation bleiben.
  async function verschluesseln2(zugang, huelle, klartext, meta) {
    var h = huelle2Lesen(huelle);
    var dek = await dekOeffnen(zugang, h);
    try { return await inhalt2Schreiben(dek, h, klartext, meta); } finally { dek.fill(0); }
  }

  // Schluesselwechsel (Rotation, nur Haupt-Admin): neuer Datenschluessel, neue Generation, Admin-Kopie mit
  // kekNeu (bei Passwortwechsel das neue Passwort, sonst derselbe Schluessel). So kann auch ein frueher
  // kopierter Datenschluessel neue Staende nicht lesen.
  // behalten: [{ an, oeffentlich }] – Vertretungen, die ihren Zugang behalten. Ihr oeffentlicher Schluessel muss
  // zum Fingerabdruck (fp) ihrer bisherigen Kopie passen, den Max per Telefon bestaetigt hat; sonst Abbruch.
  async function rotieren(kekAlt, huelle, kekNeu, salzNeuB64, iter, behalten, meta) {
    if (!zugangIstAdmin(kekAlt) || !zugangIstAdmin(kekNeu)) throw new Error(FEHLER_NUR_HAUPTADMIN);
    var h = huelle2Lesen(huelle);
    var dekAlt = await dekOeffnen(kekAlt, h);
    var inhalt;
    try { inhalt = await inhalt2Lesen(dekAlt, h); } finally { dekAlt.fill(0); }
    var liste = Array.isArray(behalten) ? behalten : [];
    for (var i = 0; i < liste.length; i++) {
      var alt = h.zugaenge.filter(function (z) { return z.an === liste[i].an && z.typ === "pk"; })[0];
      if (!alt) throw new Error("Tresor: Für " + liste[i].an + " gibt es keine bisherige Freigabe.");
      if (alt.fp !== await pruefcode(liste[i].oeffentlich)) {
        throw new Error("Der Schlüssel der Vertretung hat sich geändert. Sie muss neu freigegeben werden (Prüfcode am Telefon).");
      }
    }
    var gen = b64(zufall(GEN_BYTES));
    var dek = zufall(DEK_BYTES);
    try {
      var zugaenge = [await zugangPwBauen(kekNeu, salzNeuB64, iter, gen, dek)];
      for (var k = 0; k < liste.length; k++) zugaenge.push(await zugangPkBauen(liste[k].an, liste[k].oeffentlich, gen, dek));
      var neu = { v: VERSION2, gen: gen, zugaenge: zugaenge, iv: "", ct: "", updated_at: "", by: "" };
      return await inhalt2Schreiben(dek, neu, inhalt, meta);
    } finally { dek.fill(0); }
  }

  // Passwort des Haupt-Admins wechseln = Rotation mit neuem Passwort-Schluessel.
  async function passwortWechseln2(kekAlt, huelle, kekNeu, salzNeuB64, iter, behalten, meta) {
    return rotieren(kekAlt, huelle, kekNeu, salzNeuB64, iter, behalten, meta);
  }

  // Freigabe: Kopie des Datenschluessels fuer die Vertretung ablegen (nur Haupt-Admin).
  // Andere Vertretungs-Kopien duerfen dabei nicht mehr existieren (vorher entziehen = rotieren).
  async function zugangHinzufuegen(kek, huelle, an, oeffentlichJwk, meta) {
    if (!zugangIstAdmin(kek)) throw new Error(FEHLER_NUR_HAUPTADMIN);
    if (!AN_MUSTER.test(String(an)) || an === ADMIN_ID) throw new Error("Tresor: ungültige Konto-Kennung für die Freigabe.");
    var h = huelle2Lesen(huelle);
    if (h.zugaenge.some(function (x) { return x.typ === "pk" && x.an !== an; })) {
      throw new Error("Tresor: Es gibt noch den Schlüssel einer früheren Vertretung. Bitte zuerst den Tresor-Schlüssel wechseln.");
    }
    var dek = await dekOeffnen(kek, h);
    try {
      var inhalt = await inhalt2Lesen(dek, h);
      var z = await zugangPkBauen(an, oeffentlichJwk, h.gen, dek);
      h.zugaenge = h.zugaenge.filter(function (x) { return x.an !== an; }).concat([z]);
      if (h.zugaenge.length > ZUGAENGE_MAX) throw new Error("Tresor: zu viele Zugänge.");
      return await inhalt2Schreiben(dek, h, inhalt, meta);
    } finally { dek.fill(0); }
  }

  // Entziehen = Rotation ohne Vertretung.
  async function zugangEntziehen(kek, huelle, meta) {
    var admin = huelle2Lesen(huelle).zugaenge.filter(function (z) { return z.an === ADMIN_ID; })[0];
    return rotieren(kek, huelle, kek, admin.salt, admin.kdf.iter, [], meta);
  }

  // Fingerabdruck (Pruefcode) der Kopie fuer eine Kennung, oder null
  function zugangFingerabdruck(huelle, an) {
    var z = huelle2Lesen(huelle).zugaenge.filter(function (x) { return x.an === an && x.typ === "pk"; })[0];
    return z ? z.fp : null;
  }

  function zugaengeListe(huelle) {
    return huelle2Lesen(huelle).zugaenge.map(function (z) { return { an: z.an, typ: z.typ }; });
  }

  // ---------- Schluesselpaar der Vertretung ----------
  async function pruefcode(oeffentlichJwk) {
    var j = jwkSauber(oeffentlichJwk);
    var d = new Uint8Array(await subtle().digest("SHA-256", textZuBytes([KENNUNG, "pruefcode", j.crv, j.x, j.y].join("\n"))));
    // 60 Bit = 12 Zeichen zu je 5 Bit
    var bits = "";
    for (var i = 0; i < 8; i++) bits += ("00000000" + d[i].toString(2)).slice(-8);
    var code = "";
    for (var k = 0; k < 12; k++) code += B32[parseInt(bits.slice(k * 5, k * 5 + 5), 2)];
    return code.slice(0, 4) + "-" + code.slice(4, 8) + "-" + code.slice(8, 12);
  }
  function aadPrivat(oeff, v) {
    return textZuBytes([KENNUNG, "privat", String(v.kdf.iter), v.salt, v.iv, oeff.x, oeff.y].join("\n"));
  }
  function verpacktLesen(v) {
    felderGenau(v, ["v", "kdf", "salt", "iv", "ct"], "privater Schlüssel");
    if (v.v !== 1 || !v.kdf || v.kdf.name !== KDF.name || v.kdf.hash !== KDF.hash) throw new Error("Tresor: privater Schlüssel hat ein unbekanntes Format.");
    iterPruefen(v.kdf.iter);
    b64Laenge(v.salt, SALZ_BYTES, "Salz");
    b64Laenge(v.iv, IV_BYTES, "IV");
    if (typeof v.ct !== "string" || vonB64(v.ct).length < 32) throw new Error("Tresor: privater Schlüssel fehlt.");
    return { v: 1, kdf: { name: KDF.name, hash: KDF.hash, iter: v.kdf.iter }, salt: v.salt, iv: v.iv, ct: v.ct };
  }

  // Erstes Anmelden der Vertretung: Schluesselpaar im Browser erzeugen; der private Teil wird mit
  // ihrem eigenen Tresor-Passwort verschluesselt (Server und Haupt-Admin koennen ihn nicht lesen).
  async function schluesselpaarNeu(passwort, iter) {
    var meldung = passwortPruefen(passwort);
    if (meldung) throw new Error(meldung);
    var s = subtle();
    var paar = await s.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    var oeff = jwkSauber(await s.exportKey("jwk", paar.publicKey));
    var pkcs8 = new Uint8Array(await s.exportKey("pkcs8", paar.privateKey));
    try {
      var salz = salzNeu();
      var it = iterPruefen(iter || KDF.iter);
      var kek = await schluesselAbleiten(passwort, salz, it);
      var v = { v: 1, kdf: { name: KDF.name, hash: KDF.hash, iter: it }, salt: b64(salz), iv: b64(zufall(IV_BYTES)), ct: "" };
      v.ct = b64(await aesGcm("encrypt", kek, vonB64(v.iv), aadPrivat(oeff, v), pkcs8));
      var privat = await s.importKey("pkcs8", pkcs8, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
      return { oeffentlich: oeff, privat_verpackt: v, pruefcode: await pruefcode(oeff), privat: privat };
    } finally { pkcs8.fill(0); }
  }

  async function privatOeffnen(passwort, oeffentlichJwk, verpackt) {
    var oeff = jwkSauber(oeffentlichJwk);
    var v = verpacktLesen(verpackt);
    var kek = await schluesselAbleiten(passwort, vonB64(v.salt), v.kdf.iter);
    var pkcs8;
    try { pkcs8 = await aesGcm("decrypt", kek, vonB64(v.iv), aadPrivat(oeff, v), vonB64(v.ct)); }
    catch (_) { throw new Error("Tresor-Passwort falsch."); }
    try { return await subtle().importKey("pkcs8", pkcs8, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]); }
    finally { pkcs8.fill(0); }
  }

  // Liest v1 und v2 (fuer die kuenftige App-Version). huelleDekodieren bleibt bewusst nur v1.
  function huelleDekodierenAlle(base64Text) {
    var roh;
    try { roh = JSON.parse(bytesZuText(vonB64(base64Text))); }
    catch (_) { throw new Error("Tresor beschädigt: kein gültiges JSON."); }
    return roh && roh.v === VERSION2 ? huelle2Lesen(roh) : huelleLesen(roh);
  }
  function huelle2Kodieren(huelle) { return b64(textZuBytes(JSON.stringify(huelle2Lesen(huelle)))); }

  return {
    VERSION2: VERSION2,
    ADMIN_ID: ADMIN_ID,
    FEHLER_KEIN_ZUGANG: FEHLER_KEIN_ZUGANG,
    FEHLER_ZUGANG_UNGUELTIG: FEHLER_ZUGANG_UNGUELTIG,
    huelle2Lesen: huelle2Lesen,
    huelle2Neu: huelle2Neu,
    umstellenV1: umstellenV1,
    entschluesseln2: entschluesseln2,
    verschluesseln2: verschluesseln2,
    passwortWechseln2: passwortWechseln2,
    zugangHinzufuegen: zugangHinzufuegen,
    zugangEntziehen: zugangEntziehen,
    rotieren: rotieren,
    zugangFingerabdruck: zugangFingerabdruck,
    zugaengeListe: zugaengeListe,
    pruefcode: pruefcode,
    schluesselpaarNeu: schluesselpaarNeu,
    privatOeffnen: privatOeffnen,
    huelleDekodierenAlle: huelleDekodierenAlle,
    huelle2Kodieren: huelle2Kodieren,
    VERSION: VERSION,
    KDF: KDF,
    PASSWORT_MIN: PASSWORT_MIN,
    SALZ_BYTES: SALZ_BYTES,
    PROFIL_FELDER: PROFIL_FELDER.slice(),
    MINIJOB_FELDER: MINIJOB_FELDER.slice(),
    ZUEP_FELDER: ZUEP_FELDER.slice(),
    FEHLER_PASSWORT: FEHLER_PASSWORT,
    b64: b64,
    vonB64: vonB64,
    salzNeu: salzNeu,
    passwortNormalisieren: passwortNormalisieren,
    passwortPruefen: passwortPruefen,
    schluesselAbleiten: schluesselAbleiten,
    verschluesseln: verschluesseln,
    entschluesseln: entschluesseln,
    huelleLesen: huelleLesen,
    huelleKodieren: huelleKodieren,
    huelleDekodieren: huelleDekodieren,
    inhaltBauen: inhaltBauen,
    inhaltPruefen: inhaltPruefen,
    minijobPruefen: minijobPruefen,
    zuepPruefen: zuepPruefen
  };
});
