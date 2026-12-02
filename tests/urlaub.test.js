"use strict";
// Aufruf: node tests/urlaub.test.js   (nur erfundene Personalnummern und Daten)
// Prueft sperrzeiten.js: Vertragsbeginn (Einsatz ab) und Urlaub.
const assert = require("assert");
const Z = require("../sperrzeiten.js");

let bestanden = 0, gescheitert = 0;
function test(name, fn) {
  try { fn(); bestanden++; console.log("ok   " + name); }
  catch (e) { gescheitert++; console.error("FAIL " + name + "\n     " + e.message); process.exitCode = 1; }
}

// Woche Mo 2026-12-07 bis Fr 2026-12-11 (erfunden)
const WOCHE = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
const s = {
  einsatzAb: { "90001": "2026-12-09", "90003": "2026-12-21" },
  urlaub: [
    { personalnummer: "90002", von: "2026-12-04", bis: "2026-12-08" },   // ueber die Wochengrenze (Fr bis Di)
    { personalnummer: "90002", von: "2026-12-10", bis: "2026-12-10" },   // einzelner Tag
    { personalnummer: "90003", von: "2026-12-07", bis: "2026-12-11" },   // Urlaub UND vor Einsatz
    { personalnummer: "90004", von: "2026-12-05", bis: "2026-12-13" }    // ganze Woche
  ]
};

test("gesperrt: vor Einsatzbeginn -> einsatz, am Einsatztag selbst frei", () => {
  assert.strictEqual(Z.gesperrt("90001", "2026-12-08", s), "einsatz");
  assert.strictEqual(Z.gesperrt("90001", "2026-12-09", s), null);
  assert.strictEqual(Z.gesperrt("90001", "2026-12-10", s), null);
});

test("gesperrt: Urlaub inklusive von und bis, Tag danach frei", () => {
  assert.strictEqual(Z.gesperrt("90002", "2026-12-04", s), "urlaub");
  assert.strictEqual(Z.gesperrt("90002", "2026-12-08", s), "urlaub");
  assert.strictEqual(Z.gesperrt("90002", "2026-12-09", s), null);
  assert.strictEqual(Z.gesperrt("90002", "2026-12-10", s), "urlaub");
  assert.strictEqual(Z.gesperrt("90002", "2026-12-03", s), null);
});

test("gesperrt: Vorrang einsatz vor urlaub", () => {
  assert.strictEqual(Z.gesperrt("90003", "2026-12-08", s), "einsatz");
});

test("gesperrt: Personalnummer als Zahl, unbekannte Person, null-Werte", () => {
  assert.strictEqual(Z.gesperrt(90001, "2026-12-08", s), "einsatz");
  assert.strictEqual(Z.gesperrt("99999", "2026-12-08", s), null);
  assert.strictEqual(Z.gesperrt("90001", "2026-12-08", null), null);
  assert.strictEqual(Z.gesperrt("90001", "2026-12-08", undefined), null);
  assert.strictEqual(Z.gesperrt("90001", "2026-12-08", {}), null);
  assert.strictEqual(Z.gesperrt("90001", "2026-12-08", { einsatzAb: null, urlaub: null }), null);
  assert.strictEqual(Z.gesperrt("90001", "2026-12-08", { einsatzAb: { "90001": null } }), null);
  assert.strictEqual(Z.gesperrt(null, "2026-12-08", s), null);
  assert.strictEqual(Z.gesperrt("90001", null, s), null);
  assert.strictEqual(Z.gesperrt("90002", "2026-12-08", { urlaub: [null, { personalnummer: "90002", von: null, bis: null }] }), null);
});

test("filtern: entfernt gesperrte Eintraege, zaehlt Zeilen je Grund, Eingabe unveraendert", () => {
  const verf = [
    { personalnummer: "90001", datum: "2026-12-07", schicht_id: "FRUEH" },
    { personalnummer: "90001", datum: "2026-12-07", schicht_id: "SPAET" },
    { personalnummer: "90001", datum: "2026-12-09", schicht_id: "FRUEH" },
    { personalnummer: "90002", datum: "2026-12-08", schicht_id: "SPAET" },
    { personalnummer: "90002", datum: "2026-12-09", schicht_id: "SPAET" },
    { personalnummer: "90003", datum: "2026-12-11", schicht_id: "LANG" },
    { personalnummer: "90005", datum: "2026-12-07", schicht_id: "FRUEH" }
  ];
  const kopie = JSON.stringify(verf);
  const r = Z.filtern(verf, s);
  assert.deepStrictEqual(r.verfuegbar.map((v) => v.personalnummer + " " + v.datum),
    ["90001 2026-12-09", "90002 2026-12-09", "90005 2026-12-07"]);
  assert.deepStrictEqual(r.betroffen, {
    "90001": { einsatz: 2, urlaub: 0, einsatzAb: "2026-12-09" },
    "90002": { einsatz: 0, urlaub: 1, einsatzAb: null },
    "90003": { einsatz: 1, urlaub: 0, einsatzAb: "2026-12-21" }
  });
  assert.strictEqual(JSON.stringify(verf), kopie);
});

test("filtern: leere und fehlende Eingaben", () => {
  assert.deepStrictEqual(Z.filtern(null, s), { verfuegbar: [], betroffen: {} });
  assert.deepStrictEqual(Z.filtern([], null), { verfuegbar: [], betroffen: {} });
  const v = [{ personalnummer: "90001", datum: "2026-12-07", schicht_id: "FRUEH" }];
  assert.deepStrictEqual(Z.filtern(v, undefined), { verfuegbar: v, betroffen: {} });
});

test("wocheGanzUrlaub: ganze Woche, teilweise, leere Tage, Objekte mit datum", () => {
  assert.strictEqual(Z.wocheGanzUrlaub("90004", WOCHE, s.urlaub), true);
  assert.strictEqual(Z.wocheGanzUrlaub("90002", WOCHE, s.urlaub), false);
  assert.strictEqual(Z.wocheGanzUrlaub("90004", [], s.urlaub), false);
  assert.strictEqual(Z.wocheGanzUrlaub("90004", null, s.urlaub), false);
  assert.strictEqual(Z.wocheGanzUrlaub("90004", WOCHE, null), false);
  assert.strictEqual(Z.wocheGanzUrlaub("90004", WOCHE.map((d) => ({ datum: d })), s.urlaub), true);
});

test("wocheGanzUrlaub: nur offene Tage zaehlen; zwei Urlaube decken die Woche zusammen ab", () => {
  // 90002: Urlaub Fr-Di und Do; offen sind nur Mo, Di, Do -> ganz Urlaub
  assert.strictEqual(Z.wocheGanzUrlaub("90002", ["2026-12-07", "2026-12-08", "2026-12-10"], s.urlaub), true);
  const u = [{ personalnummer: "90006", von: "2026-12-01", bis: "2026-12-09" },
             { personalnummer: "90006", von: "2026-12-10", bis: "2026-12-20" }];
  assert.strictEqual(Z.wocheGanzUrlaub("90006", WOCHE, u), true);
});

test("wocheVorEinsatz: Zuordnung oder einzelnes Datum, Grenzen", () => {
  assert.strictEqual(Z.wocheVorEinsatz("90003", WOCHE, s.einsatzAb), true);
  assert.strictEqual(Z.wocheVorEinsatz("90003", WOCHE, "2026-12-21"), true);
  assert.strictEqual(Z.wocheVorEinsatz("90001", WOCHE, s.einsatzAb), false);   // ab Mi frei
  assert.strictEqual(Z.wocheVorEinsatz("90001", ["2026-12-07", "2026-12-08"], s.einsatzAb), true);
  assert.strictEqual(Z.wocheVorEinsatz("90009", WOCHE, "2026-12-11"), false); // letzter Tag = Einsatztag
  assert.strictEqual(Z.wocheVorEinsatz("90009", WOCHE, "2026-12-12"), true);
});

test("wocheVorEinsatz: leere Tage, kein Einsatzbeginn, null", () => {
  assert.strictEqual(Z.wocheVorEinsatz("90003", [], s.einsatzAb), false);
  assert.strictEqual(Z.wocheVorEinsatz("90003", null, s.einsatzAb), false);
  assert.strictEqual(Z.wocheVorEinsatz("90005", WOCHE, s.einsatzAb), false);
  assert.strictEqual(Z.wocheVorEinsatz("90003", WOCHE, null), false);
  assert.strictEqual(Z.wocheVorEinsatz("90003", WOCHE, undefined), false);
  assert.strictEqual(Z.wocheVorEinsatz("90003", WOCHE.map((d) => ({ datum: d })), s.einsatzAb), true);
});

test("urlaubInZeitraum: Ueberschneidung inklusive Raender", () => {
  const r = Z.urlaubInZeitraum(s.urlaub, "2026-12-09", "2026-12-10");
  assert.deepStrictEqual(r.map((u) => u.personalnummer + " " + u.von),
    ["90002 2026-12-10", "90003 2026-12-07", "90004 2026-12-05"]);
  assert.strictEqual(Z.urlaubInZeitraum(s.urlaub, "2026-12-08", "2026-12-08").length, 3);  // bis-Rand von 90002
  assert.strictEqual(Z.urlaubInZeitraum(s.urlaub, "2026-12-14", "2026-12-31").length, 0);
  assert.strictEqual(Z.urlaubInZeitraum(s.urlaub, "2026-12-13", "2026-12-31").length, 1);  // bis-Rand von 90004
});

test("urlaubInZeitraum: leere Eingaben, offene Grenzen", () => {
  assert.deepStrictEqual(Z.urlaubInZeitraum(null, "2026-12-01", "2026-12-31"), []);
  assert.deepStrictEqual(Z.urlaubInZeitraum([], "2026-12-01", "2026-12-31"), []);
  assert.strictEqual(Z.urlaubInZeitraum(s.urlaub, null, null).length, 4);
  assert.strictEqual(Z.urlaubInZeitraum(s.urlaub, "2026-12-11", null).length, 2);
  assert.strictEqual(Z.urlaubInZeitraum(s.urlaub, null, "2026-12-04").length, 1);
  assert.strictEqual(Z.urlaubInZeitraum([null, { personalnummer: "1" }], "2026-12-01", "2026-12-31").length, 0);
});

test("zeitraumPruefen: in Ordnung, ein Tag, heute als bis", () => {
  assert.strictEqual(Z.zeitraumPruefen("2026-12-07", "2026-12-11", "2026-12-02"), null);
  assert.strictEqual(Z.zeitraumPruefen("2026-12-07", "2026-12-07", "2026-12-02"), null);
  assert.strictEqual(Z.zeitraumPruefen("2026-11-20", "2026-12-02", "2026-12-02"), null);  // laeuft bis heute
});

test("zeitraumPruefen: leer (fehlend, kein Datum, ungueltiges Datum)", () => {
  assert.strictEqual(Z.zeitraumPruefen("", "2026-12-11", "2026-12-02"), "leer");
  assert.strictEqual(Z.zeitraumPruefen("2026-12-07", null, "2026-12-02"), "leer");
  assert.strictEqual(Z.zeitraumPruefen(undefined, undefined, undefined), "leer");
  assert.strictEqual(Z.zeitraumPruefen("07.12.2026", "2026-12-11", "2026-12-02"), "leer");
  assert.strictEqual(Z.zeitraumPruefen("2027-02-30", "2027-03-02", "2026-12-02"), "leer");
});

test("zeitraumPruefen: reihenfolge", () => {
  assert.strictEqual(Z.zeitraumPruefen("2026-12-11", "2026-12-10", "2026-12-02"), "reihenfolge");
});

test("zeitraumPruefen: Laenge, Differenz 365 erlaubt, 366 zu lang (wie Server bis - von <= 365)", () => {
  assert.strictEqual(Z.zeitraumPruefen("2027-01-01", "2028-01-01", "2026-12-02"), null);       // 365
  assert.strictEqual(Z.zeitraumPruefen("2027-01-01", "2028-01-02", "2026-12-02"), "zu_lang");  // 366
  // Schaltjahr 2028: 01-01 bis 12-31 = Differenz 365 (366 Kalendertage), bis 2029-01-01 = 366
  assert.strictEqual(Z.zeitraumPruefen("2028-01-01", "2028-12-31", "2026-12-02"), null);
  assert.strictEqual(Z.zeitraumPruefen("2028-01-01", "2029-01-01", "2026-12-02"), "zu_lang");
});

test("zeitraumPruefen: vergangen; ohne heute keine Pruefung", () => {
  assert.strictEqual(Z.zeitraumPruefen("2026-11-20", "2026-12-01", "2026-12-02"), "vergangen");
  assert.strictEqual(Z.zeitraumPruefen("2026-11-20", "2026-12-01", null), null);
});

test("zeitraumPruefen: Vorrang bei mehreren Fehlern", () => {
  // rueckwaerts UND vergangen -> reihenfolge
  assert.strictEqual(Z.zeitraumPruefen("2026-11-10", "2026-11-01", "2026-12-02"), "reihenfolge");
  // zu lang UND vergangen -> zu_lang
  assert.strictEqual(Z.zeitraumPruefen("2024-01-01", "2025-06-01", "2026-12-02"), "zu_lang");
  // ein Feld leer UND rueckwaerts nicht pruefbar -> leer
  assert.strictEqual(Z.zeitraumPruefen("2026-12-11", "", "2026-12-02"), "leer");
});

test("Konstante MAX_TAGE_DIFFERENZ = 365", () => {
  assert.strictEqual(Z.MAX_TAGE_DIFFERENZ, 365);
});

if (gescheitert) console.error(gescheitert + " Tests fehlgeschlagen");
console.log(bestanden + " Tests bestanden");
