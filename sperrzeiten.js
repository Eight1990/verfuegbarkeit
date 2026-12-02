/*
 * sperrzeiten.js – Rechenregeln fuer Vertragsbeginn (Einsatz ab) und Urlaub
 * (Vertrag: lokal-werkzeuge/sperrzeiten-api.md, Migrationen 0022 und 0023).
 *
 * Reine Logik: kein DOM, kein Netzwerk. Laeuft im Browser
 * (window.Sperrzeiten) und unter Node (require) fuer die Tests.
 * Keine Namen: nur Personalnummern und Datum als Text JJJJ-MM-TT.
 * Datumsvergleiche laufen als Textvergleich (JJJJ-MM-TT sortiert richtig).
 *
 * Regeln (Entscheidungen Max 2026-12-02):
 *   - Vor dem Einsatzbeginn (datum < einsatzAb) ist die Person gesperrt:
 *     keine Abgabe, keine Boerse, keine Planung. Am Tag einsatzAb selbst
 *     ist sie frei. Kein einsatzAb = keine Sperre.
 *   - Urlaub (beim Hauptarbeitgeber): von und bis zaehlen beide mit.
 *     Kein Grund, keine Freigabe; gilt sofort.
 *   - Treffen beide zu, gilt "einsatz" (Vorrang).
 *
 * Sperr-Objekt s = { einsatzAb: { "<pn>": "JJJJ-MM-TT" }, urlaub: [ { personalnummer, von, bis } ] }
 * (beides optional; null/undefined werden wie "keine Sperre" behandelt).
 */
(function (wurzel, fabrik) {
  if (typeof module === "object" && module.exports) module.exports = fabrik();
  else wurzel.Sperrzeiten = fabrik();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAX_TAGE_DIFFERENZ = 365;   // wie Server: bis - von <= 365 (also hoechstens 366 Kalendertage)
  const ISO = /^\d{4}-\d{2}-\d{2}$/;

  function text(x) { return x === null || x === undefined ? "" : String(x); }
  function istIso(x) {
    if (!ISO.test(text(x))) return false;
    const d = x.split("-").map(Number);
    const t = new Date(Date.UTC(d[0], d[1] - 1, d[2]));
    return t.toISOString().slice(0, 10) === x;   // z. B. 2026-02-30 ist ungueltig
  }
  function tagNr(iso) {
    const d = iso.split("-").map(Number);
    return Date.UTC(d[0], d[1] - 1, d[2]) / 86400000;
  }
  // Tag als Text: akzeptiert "JJJJ-MM-TT" oder { datum: "JJJJ-MM-TT" }
  function tagText(t) { return t && typeof t === "object" ? text(t.datum) : text(t); }

  function einsatzAbVon(pn, einsatzAb) {
    if (!einsatzAb) return null;
    if (typeof einsatzAb === "string") return einsatzAb || null;
    const w = einsatzAb[text(pn)];
    return w ? String(w) : null;
  }

  function imUrlaub(pn, datum, urlaub) {
    const p = text(pn);
    return (urlaub || []).some((u) => u && text(u.personalnummer) === p &&
      text(u.von) !== "" && text(u.bis) !== "" && text(u.von) <= datum && datum <= text(u.bis));
  }

  // Ist die Person an dem Tag gesperrt? Rueckgabe: null | "einsatz" | "urlaub" (einsatz hat Vorrang).
  function gesperrt(pn, datum, s) {
    const d = text(datum);
    if (!d || pn === null || pn === undefined) return null;
    const sp = s || {};
    const ab = einsatzAbVon(pn, sp.einsatzAb || null);
    if (ab && d < ab) return "einsatz";
    if (imUrlaub(pn, d, sp.urlaub)) return "urlaub";
    return null;
  }

  // Verfuegbarkeiten ohne gesperrte Tage. Die Eingabe bleibt unveraendert.
  //   verfuegbar  [{personalnummer, datum, ...}]
  // Rueckgabe: { verfuegbar: [...], betroffen: { pn: { einsatz: n, urlaub: n, einsatzAb } } }
  // n = Zahl der entfernten Eintraege (Zeilen, also je Tag UND Schicht), nicht Zahl der Tage.
  // betroffen enthaelt nur Personen, bei denen mindestens ein Eintrag entfernt wurde.
  function filtern(verfuegbar, s) {
    const sp = s || {};
    const rein = [];
    const betroffen = {};
    (verfuegbar || []).forEach((v) => {
      if (!v) return;
      const grund = gesperrt(v.personalnummer, v.datum, sp);
      if (!grund) { rein.push(v); return; }
      const pn = text(v.personalnummer);
      const b = betroffen[pn] = betroffen[pn] ||
        { einsatz: 0, urlaub: 0, einsatzAb: einsatzAbVon(pn, sp.einsatzAb || null) };
      b[grund]++;
    });
    return { verfuegbar: rein, betroffen: betroffen };
  }

  // true, wenn jeder Tag aus tage (offene Tage der Woche) in einem Urlaub der Person liegt.
  // tage: ["JJJJ-MM-TT"] oder [{datum}]; leere tage -> false.
  function wocheGanzUrlaub(pn, tage, urlaub) {
    const l = (tage || []).map(tagText).filter((t) => t);
    if (!l.length) return false;
    return l.every((t) => imUrlaub(pn, t, urlaub));
  }

  // true, wenn alle tage vor dem Einsatzbeginn liegen.
  // einsatzAb: Datum der Person ("JJJJ-MM-TT") ODER die Zuordnung { pn: "JJJJ-MM-TT" }.
  // Leere tage oder kein Einsatzbeginn -> false.
  function wocheVorEinsatz(pn, tage, einsatzAb) {
    const ab = einsatzAbVon(pn, einsatzAb);
    const l = (tage || []).map(tagText).filter((t) => t);
    if (!ab || !l.length) return false;
    return l.every((t) => t < ab);
  }

  // Urlaubseintraege, die [von, bis] ueberschneiden (Raender zaehlen mit).
  // Fehlt von oder bis, ist der Zeitraum auf dieser Seite offen.
  function urlaubInZeitraum(urlaub, von, bis) {
    const a = text(von), z = text(bis);
    return (urlaub || []).filter((u) => u && text(u.von) !== "" && text(u.bis) !== "" &&
      (!z || text(u.von) <= z) && (!a || text(u.bis) >= a));
  }

  // Prueft einen Urlaubszeitraum wie der Server (urlaub_speichern, 0023).
  // Rueckgabe: null (in Ordnung) oder "leer" | "reihenfolge" | "zu_lang" | "vergangen".
  // Reihenfolge der Pruefung = Vorrang: leer, reihenfolge, zu_lang, vergangen.
  // Zaehlweise Laenge: Differenz in Tagen bis - von; erlaubt ist bis - von <= 365
  // (genau wie die Server-Regel). Inklusive gezaehlt sind das hoechstens 366 Kalendertage.
  // heute ("JJJJ-MM-TT", Ortszeit Berlin) fehlt -> "vergangen" wird nicht geprueft.
  function zeitraumPruefen(von, bis, heute) {
    if (!istIso(von) || !istIso(bis)) return "leer";
    if (bis < von) return "reihenfolge";
    if (tagNr(bis) - tagNr(von) > MAX_TAGE_DIFFERENZ) return "zu_lang";
    if (istIso(heute) && bis < heute) return "vergangen";
    return null;
  }

  return {
    gesperrt: gesperrt,
    filtern: filtern,
    wocheGanzUrlaub: wocheGanzUrlaub,
    wocheVorEinsatz: wocheVorEinsatz,
    urlaubInZeitraum: urlaubInZeitraum,
    zeitraumPruefen: zeitraumPruefen,
    MAX_TAGE_DIFFERENZ: MAX_TAGE_DIFFERENZ
  };
});
