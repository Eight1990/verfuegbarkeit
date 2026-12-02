/*
 * zuep.js – ZÜP- und Schulungsstatus (11.2.3.9) für die Farben in der FedEx-Datei.
 *
 * Liest die ZÜP-Liste des Disponenten (Excel, Blatt „Zeit ist Geld“, als Zeilen
 * wie SheetJS sheet_to_json(ws, { header: 1, raw: true, defval: null })), ordnet
 * die Zeilen über den Namen den App-Profilen zu und berechnet je Person eine Farbe:
 *   gruen = ZÜP gültig UND Schulung gültig
 *   gelb  = nur ZÜP gültig
 *   rot   = keine gültige ZÜP
 * Fachregel: Schulung gibt es nur mit ZÜP. „Schulung gültig, ZÜP nicht“ ist ein
 * Datenfehler → rot und datenfehler() = true.
 *
 * Datenminimierung: Die Datei enthält Passwörter, Telefonnummern usw. Gelesen
 * werden NUR die Spalten „Name“, „ZÜP …“ und „Schulung …“. Die Zuordnung gibt
 * keine Namen zurück, nur Personalnummern und Zählungen.
 *
 * Reine Logik: kein DOM, kein Netzwerk, keine Uhr (kein „heute“). Läuft im
 * Browser (window.Zuep) und unter Node (require) für die Tests.
 */
(function (wurzel, fabrik) {
  if (typeof module === "object" && module.exports) module.exports = fabrik();
  else wurzel.Zuep = fabrik();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var TAG_MS = 86400000;
  var EXCEL_BASIS_MS = Date.UTC(1899, 11, 30);   // Excel-Seriennummer 0 (1900er-System)
  var SERIE_MAX = 2958465;                        // 9999-12-31
  var KOPF_SUCHZEILEN = 15;
  var ISO_MUSTER = /^\d{4}-\d{2}-\d{2}$/;
  var FEHLER_KOPF = "In der ZÜP-Liste fehlt die Kopfzeile mit „Name“, „ZÜP …“ und „Schulung …“ (Blatt „Zeit ist Geld“).";

  function zwei(n) { return (n < 10 ? "0" : "") + n; }

  // Jahr/Monat/Tag → ISO, nur wenn das Datum wirklich existiert (kein 31.02.).
  function isoAusTeilen(j, m, t) {
    if (!(j >= 1900 && j <= 9999 && m >= 1 && m <= 12 && t >= 1 && t <= 31)) return null;
    var d = new Date(Date.UTC(j, m - 1, t));
    if (d.getUTCFullYear() !== j || d.getUTCMonth() !== m - 1 || d.getUTCDate() !== t) return null;
    return j + "-" + zwei(m) + "-" + zwei(t);
  }

  // Zellwert → ISO-Datum oder null. Seriennummer, Date-Objekt oder Text mit
  // „TT.MM.JJJJ“ bzw. „JJJJ-MM-TT“ (auch innerhalb eines Textes, z. B. „bis 31.12.2027“).
  function datumAusZelle(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === "number") {
      if (!isFinite(v) || v < 1 || v > SERIE_MAX) return null;
      var d = new Date(EXCEL_BASIS_MS + Math.floor(v) * TAG_MS);
      return isoAusTeilen(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
    if (Object.prototype.toString.call(v) === "[object Date]") {
      var zeit = v.getTime();
      if (isNaN(zeit)) return null;
      // +12 Stunden: Excel-Mitternacht, die durch die Zeitzone auf den Vortag rutscht, bleibt am richtigen Tag
      var dz = new Date(zeit + 12 * 3600000);
      return isoAusTeilen(dz.getFullYear(), dz.getMonth() + 1, dz.getDate());
    }
    if (typeof v === "string") {
      var t = v.trim(), m;
      m = /(^|[^\d])(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(t);
      if (m) return isoAusTeilen(+m[2], +m[3], +m[4]);
      m = /(^|[^\d])(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)/.exec(t);
      if (m) return isoAusTeilen(+m[4], +m[3], +m[2]);
    }
    return null;
  }

  // Text, der ein Datum enthält, aber nicht sicher „gültig bis“ meint (Regel 15a, Pentest 2026-12 P2-6).
  // Klar sind: nur ein Datum, oder ein Datum mit „bis“, „gültig bis“, „bestanden“.
  var UNKLAR_WORTE = /(nicht|kein|beantrag|abgelaufen|ablauf|fehlt|offen|termin|geplant|angemeldet|ausstehend|warte|abgelehnt|storn|\?)/i;
  function zelleUnklar(v) {
    if (typeof v !== "string") return false;
    var t = v.trim();
    if (!t || datumAusZelle(t) === null) return false;   // ohne Datum ohnehin nicht gültig (rot)
    if (UNKLAR_WORTE.test(t)) return true;
    var rest = t.replace(/\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\.\d{1,2}\.\d{4}/g, " ")
      .replace(/g(ü|ue)ltig|bis|bestanden|am|seit|laut|lt|bescheid/gi, " ").replace(/[\s.,:;()\-–]+/g, "");
    return rest !== "";
  }

  function zellText(v) {
    return (v === null || v === undefined) ? "" : String(v).trim();
  }

  // Kopfzelle für den Spaltenvergleich: Großbuchstaben, Umlaute ohne Punkte.
  function kopfText(v) {
    return zellText(v).toUpperCase().replace(/Ä/g, "A").replace(/Ö/g, "O").replace(/Ü/g, "U");
  }

  function spaltenFinden(zeile) {
    if (!zeile || typeof zeile.length !== "number") return null;
    var name = -1, zuep = -1, schul = -1;
    for (var i = 0; i < zeile.length; i++) {
      var k = kopfText(zeile[i]);
      if (!k) continue;
      if (name < 0 && k === "NAME") name = i;
      else if (zuep < 0 && /^(ZUEP|ZUP)/.test(k)) zuep = i;
      else if (schul < 0 && k.indexOf("SCHULUNG") >= 0) schul = i;
    }
    return (name >= 0 && zuep >= 0 && schul >= 0) ? { name: name, zuep: zuep, schul: schul } : null;
  }

  /**
   * Liest die ZÜP-Liste. zeilen = Array von Arrays (erste Zeile = Excel-Zeile 1).
   * Ergebnis: { eintraege: [{ name, zuep_bis, schulung_bis, schulung_bestanden }], zeilen,
   *             unklar: [{ zeile, name, zuep, schulung }] }  (Excel-Zeilennummer; Regel 15a)
   */
  function tabelleLesen(zeilen) {
    if (!zeilen || typeof zeilen.length !== "number") throw new Error(FEHLER_KOPF);
    var kopf = -1, sp = null;
    for (var z = 0; z < zeilen.length && z < KOPF_SUCHZEILEN; z++) {
      sp = spaltenFinden(zeilen[z]);
      if (sp) { kopf = z; break; }
    }
    if (kopf < 0) throw new Error(FEHLER_KOPF);

    var eintraege = [], unklar = [];
    for (var r = kopf + 1; r < zeilen.length; r++) {
      var zeile = zeilen[r];
      if (!zeile || typeof zeile.length !== "number") continue;
      var name = zellText(zeile[sp.name]);
      if (!name) continue;
      var zuepZelle = zeile[sp.zuep], schulZelle = zeile[sp.schul];
      // Entscheidung Max 2026-12-02 (Regel 15a): Unklarer Text zählt nicht als gültig
      // (Farbe rot), die Zeile wird als Hinweis gemeldet. „bestanden“ ohne Datum ist unklar.
      var zuepUnklar = zelleUnklar(zuepZelle), schulUnklar = zelleUnklar(schulZelle);
      var schulBis = schulUnklar ? null : datumAusZelle(schulZelle);
      if (schulBis === null && typeof schulZelle === "string" &&
          /bestanden/i.test(schulZelle) && !/nicht\s*bestanden/i.test(schulZelle)) schulUnklar = true;
      var eintrag = {
        name: name,
        zuep_bis: zuepUnklar ? null : datumAusZelle(zuepZelle),
        schulung_bis: schulBis,
        schulung_bestanden: false
      };
      eintraege.push(eintrag);
      if (zuepUnklar || schulUnklar) {
        unklar.push({ zeile: r + 1, name: name, zuep: zuepUnklar, schulung: schulUnklar });
      }
    }
    return { eintraege: eintraege, zeilen: eintraege.length, unklar: unklar };
  }

  // Buchstaben, die NFD nicht in Grundbuchstabe + Akzent zerlegt.
  var SONDER = { "ß": "ss", "ẞ": "ss", "æ": "ae", "œ": "oe", "ø": "o", "ł": "l", "đ": "d", "ı": "i", "þ": "th" };

  /**
   * Namensschlüssel: Wörter ohne Akzente, klein, sortiert.
   * „Beispiel, Anna“ = „Anna Beispiel“; „Jörg“ = „Jorg“.
   * Grenze: „ae/oe/ue“ im Text wird NICHT zu a/o/u (sonst ginge „Zaelinor“ kaputt),
   * daher ist „Mueller“ ≠ „Müller“. Nur lateinische Buchstaben a–z bleiben erhalten.
   */
  function schluessel(name) {
    var s = zellText(name).toLowerCase();
    s = s.replace(/[ßẞæœøłđıþ]/g, function (c) { return SONDER[c]; });
    if (typeof s.normalize === "function") s = s.normalize("NFD");
    s = s.replace(/[̀-ͯ]/g, "");          // Akzente (ä → a, é → e, …)
    s = s.replace(/[^a-z]+/g, " ").trim();
    if (!s) return "";
    return s.split(" ").sort().join(" ");
  }

  function woerter(k) {
    var w = {}, liste = k ? k.split(" ") : [], n = 0;
    for (var i = 0; i < liste.length; i++) if (!w[liste[i]]) { w[liste[i]] = true; n++; }
    return { menge: w, anzahl: n };
  }

  function teilmenge(a, b) {   // a ⊆ b
    for (var x in a.menge) if (Object.prototype.hasOwnProperty.call(a.menge, x) && !b.menge[x]) return false;
    return true;
  }

  /**
   * Ordnet die Datei-Einträge den App-Profilen ({ personalnummer, name }) zu.
   * Erst exakter Schlüssel; sonst eindeutiger Teilmengen-Treffer (kleinere
   * Wortmenge ≥ 2 Wörter, genau ein Profil). Mehrdeutiges wird nie zugeordnet.
   * Ergebnis: { personen: { <PN>: { zuep_bis, schulung_bis, schulung_bestanden } },
   *             gefunden, nichtGefunden, mehrdeutig } – ohne Namen.
   */
  function zuordnen(eintraege, profile) {
    var prof = [], proSchl = {};
    (profile || []).forEach(function (p) {
      if (!p || p.personalnummer === null || p.personalnummer === undefined || p.personalnummer === "") return;
      var k = schluessel(p.name);
      if (!k) return;
      var e = { pn: String(p.personalnummer), k: k, w: woerter(k) };
      prof.push(e);
      (proSchl[k] = proSchl[k] || []).push(e);
    });

    var ergebnis = { personen: {}, gefunden: 0, nichtGefunden: 0, mehrdeutig: 0 };
    var treffer = [];          // je Eintrag: Personalnummer oder null
    var jeProfil = {};         // Personalnummer → Anzahl Datei-Zeilen

    (eintraege || []).forEach(function (e) {
      var k = schluessel(e && e.name);
      var kand;
      if (k && proSchl[k]) {
        kand = proSchl[k];
      } else if (k) {
        var w = woerter(k);
        kand = prof.filter(function (p) {
          var klein = Math.min(w.anzahl, p.w.anzahl);
          return klein >= 2 && (w.anzahl <= p.w.anzahl ? teilmenge(w, p.w) : teilmenge(p.w, w));
        });
      } else {
        kand = [];
      }
      // Zwei Profile mit derselben Personalnummer zählen als ein Profil.
      var pns = {}, liste = [];
      kand.forEach(function (p) { if (!pns[p.pn]) { pns[p.pn] = true; liste.push(p.pn); } });
      if (liste.length === 0) { ergebnis.nichtGefunden++; treffer.push(null); return; }
      if (liste.length > 1) { ergebnis.mehrdeutig++; treffer.push(null); return; }
      treffer.push({ pn: liste[0], e: e });
      jeProfil[liste[0]] = (jeProfil[liste[0]] || 0) + 1;
    });

    treffer.forEach(function (t) {
      if (!t) return;
      if (jeProfil[t.pn] > 1) { ergebnis.mehrdeutig++; return; }   // zwei Zeilen → ein Profil
      ergebnis.personen[t.pn] = {
        zuep_bis: t.e.zuep_bis || null,
        schulung_bis: t.e.schulung_bis || null,
        schulung_bestanden: t.e.schulung_bestanden === true
      };
      ergebnis.gefunden++;
    });
    return ergebnis;
  }

  function stichtagPruefen(stichtag) {
    if (typeof stichtag !== "string" || !ISO_MUSTER.test(stichtag) ||
        isoAusTeilen(+stichtag.slice(0, 4), +stichtag.slice(5, 7), +stichtag.slice(8, 10)) !== stichtag) {
      throw new Error("ZÜP-Farbe: Stichtag „" + stichtag + "“ ist kein Datum im Format JJJJ-MM-TT.");
    }
  }

  function gueltig(datum, stichtag) {
    return typeof datum === "string" && ISO_MUSTER.test(datum) && datum >= stichtag;
  }

  function stand(person, stichtag) {
    stichtagPruefen(stichtag);
    return {
      zuep: gueltig(person.zuep_bis, stichtag),
      // Regel 15a (2026-12-02): „bestanden“ ohne Datum zählt nicht mehr – auch nicht in alten Tresor-Ständen.
      schul: gueltig(person.schulung_bis, stichtag)
    };
  }

  /** Farbe am Stichtag (letzter Tag der Planwoche): "gruen" | "gelb" | "rot" | null (keine Daten). */
  function farbe(person, stichtag) {
    if (!person) return null;
    var s = stand(person, stichtag);
    if (s.zuep && s.schul) return "gruen";
    if (s.zuep) return "gelb";
    return "rot";
  }

  /** true, wenn die Schulung gültig ist, die ZÜP aber nicht (Schulung gibt es nur mit ZÜP). */
  function datenfehler(person, stichtag) {
    if (!person) return false;
    var s = stand(person, stichtag);
    return s.schul && !s.zuep;
  }

  return {
    tabelleLesen: tabelleLesen,
    schluessel: schluessel,
    zuordnen: zuordnen,
    farbe: farbe,
    datenfehler: datenfehler
  };
});
