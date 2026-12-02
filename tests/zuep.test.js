"use strict";
// Aufruf: node tests/zuep.test.js
// Prüft zuep.js (ZÜP-/Schulungsfarben für die FedEx-Datei).
// Nur erfundene Namen, Daten und Personalnummern (9000x). Keine echte Datei.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const Z = require("../zuep.js");

let bestanden = 0;
const faelle = [];
function test(name, fn) { faelle.push({ name, fn }); }

// Excel-Seriennummer von Hand: 2027-12-31 = 46752 (Tage seit 1899-12-30)
const SERIE_2027_12_31 = 46752;

// Kopf wie im Blatt „Zeit ist Geld“ (Zeile 4), davor Titelzeilen
const KOPF = ["Aktiv bei FedEx?", "Name", "Eingesetzt seit", "Geplant bis", "Schicht",
  "ZÜP gültig bis / Status", "Schulung 11.2.3.9 gültig bis / Status", "Geburtsdatum", "E-Mail",
  "Telefonnummer", "AWiAS Benutzername", "AWiAS Passwort", "Bemerkung intern"];
function zeile(aktiv, name, zuep, schulung) {
  return [aktiv, name, 45000, null, "Früh", zuep, schulung, 30000, "erfunden@example.invalid",
    "0170 0000000", "benutzer.erfunden", "GEHEIM-ERFUNDEN", "intern"];
}
function tabelle(daten) {
  return [["ZÜP-Liste FedEx", null], [null], ["Stand: erfunden"], KOPF].concat(daten);
}

// ---------------------------------------------------------------------
// Schnittstelle
// ---------------------------------------------------------------------
test("Schnittstelle: genau die fünf Funktionen", () => {
  assert.deepStrictEqual(Object.keys(Z).sort(), ["datenfehler", "farbe", "schluessel", "tabelleLesen", "zuordnen"]);
});

test("Deterministisch: kein Zufall, keine aktuelle Uhrzeit im Modul", () => {
  const code = fs.readFileSync(path.join(__dirname, "..", "zuep.js"), "utf8");
  assert.ok(!/Math\.random|Date\.now|new Date\(\s*\)/.test(code), "Zufall oder „jetzt“ im Modul");
});

// ---------------------------------------------------------------------
// tabelleLesen
// ---------------------------------------------------------------------
test("tabelleLesen: Kopf in Zeile 4, alle Datumsformen", () => {
  const r = Z.tabelleLesen(tabelle([
    zeile("ja", "Anna Beispiel", SERIE_2027_12_31, "31.12.2027"),
    zeile("ja", "Beispiel, Bert", new Date(2027, 5, 30), "2027-06-30"),
    zeile("ja", "Carla Muster", 46752.75, "bis 1.2.2027"),          // Uhrzeitanteil wird abgeschnitten
    zeile("ja", "Dora Probe", "Gültig bis 2028-01-15 laut Bescheid", "Bestanden")
  ]));
  assert.strictEqual(r.zeilen, 4);
  assert.deepStrictEqual(r.eintraege, [
    { name: "Anna Beispiel", zuep_bis: "2027-12-31", schulung_bis: "2027-12-31", schulung_bestanden: false },
    { name: "Beispiel, Bert", zuep_bis: "2027-06-30", schulung_bis: "2027-06-30", schulung_bestanden: false },
    { name: "Carla Muster", zuep_bis: "2027-12-31", schulung_bis: "2027-02-01", schulung_bestanden: false },
    { name: "Dora Probe", zuep_bis: "2028-01-15", schulung_bis: null, schulung_bestanden: false }
  ]);
  // Regel 15a: „Bestanden“ ohne Datum ist unklar → rot + Hinweis mit Excel-Zeile (Kopf in Zeile 4 → Dora in Zeile 8)
  assert.deepStrictEqual(r.unklar, [{ zeile: 8, name: "Dora Probe", zuep: false, schulung: true }]);
});

test("tabelleLesen: unklarer Text mit Datum → null + Hinweis (Regel 15a)", () => {
  const r = Z.tabelleLesen(tabelle([
    zeile("ja", "Anna Beispiel", "beantragt 01.01.2030", "nicht bestanden am 2030-01-01"),
    zeile("ja", "Bert Beispiel", "bis 31.12.2027", "Bestanden 01.03.2027"),
    zeile("ja", "Carla Beispiel", "Termin 2030-02-01", "abgelaufen 01.01.2025"),
    zeile("ja", "Dora Beispiel", "Erneuerung 2030-02-01", "Nicht bestanden")
  ]));
  assert.deepStrictEqual(r.eintraege.map((e) => [e.zuep_bis, e.schulung_bis]), [
    [null, null], ["2027-12-31", "2027-03-01"], [null, null], [null, null]]);
  assert.deepStrictEqual(r.unklar.map((u) => [u.name, u.zuep, u.schulung]), [
    ["Anna Beispiel", true, true], ["Carla Beispiel", true, true], ["Dora Beispiel", true, false]]);
  r.eintraege.forEach((e) => assert.strictEqual(e.schulung_bestanden, false));
});

test("tabelleLesen: Date-Objekt kurz vor Mitternacht (Zeitzonen-Kante) bleibt am Tag", () => {
  // SheetJS liefert Excel-Mitternacht teils als 23:59:xx des Vortags
  const r = Z.tabelleLesen(tabelle([zeile("ja", "Anna Beispiel", new Date(2027, 11, 30, 23, 59, 50), null)]));
  assert.strictEqual(r.eintraege[0].zuep_bis, "2027-12-31");
});

test("tabelleLesen: Statustexte ohne Datum → null, „Bestanden“ nur bei Schulung", () => {
  const texte = ["Beantragt", "Daten fehlen", "Angefragt", "Antrag erstellt", "Ausstehend"];
  const r = Z.tabelleLesen(tabelle(texte.map((t, i) => zeile("ja", "Person Nummer" + "abcde"[i], t, t))
    .concat([zeile("ja", "Eva Probe", "Bestanden", "Nicht bestanden")])));
  r.eintraege.slice(0, 5).forEach((e) => {
    assert.strictEqual(e.zuep_bis, null);
    assert.strictEqual(e.schulung_bis, null);
    assert.strictEqual(e.schulung_bestanden, false);
  });
  const eva = r.eintraege[5];
  assert.strictEqual(eva.zuep_bis, null, "„Bestanden“ in der ZÜP-Spalte ist kein Datum");
  assert.strictEqual(eva.schulung_bestanden, false, "„Nicht bestanden“ zählt nicht");
});

test("tabelleLesen: „Bestanden“ mit Datum → Datum zählt, bestanden = false", () => {
  const r = Z.tabelleLesen(tabelle([zeile("ja", "Anna Beispiel", null, "Bestanden 01.03.2027")]));
  assert.deepStrictEqual(r.eintraege[0], { name: "Anna Beispiel", zuep_bis: null, schulung_bis: "2027-03-01", schulung_bestanden: false });
});

test("tabelleLesen: ungültige Daten → null", () => {
  const r = Z.tabelleLesen(tabelle([
    zeile("ja", "Anna Beispiel", "31.02.2027", new Date(NaN)),
    zeile("ja", "Bert Beispiel", -5, 0),
    zeile("ja", "Carla Beispiel", "2027-13-01", 99999999)
  ]));
  r.eintraege.forEach((e) => { assert.strictEqual(e.zuep_bis, null); assert.strictEqual(e.schulung_bis, null); });
});

test("tabelleLesen: leere Zeilen und Zeilen ohne Namen werden übersprungen", () => {
  const r = Z.tabelleLesen(tabelle([
    [], null, [null, null, null],
    zeile("ja", "   ", "31.12.2027", null),
    zeile("ja", null, "31.12.2027", null),
    zeile("nein", "  Anna Beispiel  ", null, null)
  ]));
  assert.strictEqual(r.zeilen, 1);
  assert.strictEqual(r.eintraege[0].name, "Anna Beispiel");
});

test("tabelleLesen: liest nur Name/ZÜP/Schulung – Passwort, Telefon usw. tauchen nirgends auf", () => {
  const r = Z.tabelleLesen(tabelle([zeile("ja", "Anna Beispiel", SERIE_2027_12_31, "Bestanden")]));
  assert.deepStrictEqual(Object.keys(r).sort(), ["eintraege", "unklar", "zeilen"]);
  r.unklar.forEach((u) => assert.deepStrictEqual(Object.keys(u).sort(), ["name", "schulung", "zeile", "zuep"]));
  r.eintraege.forEach((e) => assert.deepStrictEqual(Object.keys(e).sort(),
    ["name", "schulung_bestanden", "schulung_bis", "zuep_bis"]));
  const json = JSON.stringify(r);
  ["GEHEIM", "0170", "example.invalid", "benutzer", "intern", "Früh"].forEach((s) =>
    assert.ok(json.indexOf(s) < 0, "unerlaubte Spalte gelesen: " + s));
});

test("tabelleLesen: Kopf-Varianten (ZUEP/ZUP, Groß/klein, andere Reihenfolge)", () => {
  const r1 = Z.tabelleLesen([["SCHULUNG", " name ", "ZUEP Status"], ["31.12.2027", "Anna Beispiel", "30.06.2027"]]);
  assert.deepStrictEqual(r1.eintraege[0], { name: "Anna Beispiel", zuep_bis: "2027-06-30", schulung_bis: "2027-12-31", schulung_bestanden: false });
  const r2 = Z.tabelleLesen([["Name", "zup bis", "Schulung 11.2.3.9"], ["Anna Beispiel", "2027-06-30", null]]);
  assert.strictEqual(r2.eintraege[0].zuep_bis, "2027-06-30");
});

test("tabelleLesen: fehlende Kopfzeile → verständlicher Fehler", () => {
  const msg = /In der ZÜP-Liste fehlt die Kopfzeile mit „Name“, „ZÜP …“ und „Schulung …“ \(Blatt „Zeit ist Geld“\)\./;
  assert.throws(() => Z.tabelleLesen([["Name", "Schicht"], ["Anna Beispiel", "Früh"]]), msg);
  assert.throws(() => Z.tabelleLesen([]), msg);
  assert.throws(() => Z.tabelleLesen(null), msg);
  // „Vorname“ ist nicht „Name“
  assert.throws(() => Z.tabelleLesen([["Vorname", "ZÜP", "Schulung"]]), msg);
  // Kopf erst in Zeile 16 → zu spät
  const spaet = []; for (let i = 0; i < 15; i++) spaet.push(["Titel"]);
  spaet.push(KOPF);
  assert.throws(() => Z.tabelleLesen(spaet), msg);
});

// ---------------------------------------------------------------------
// schluessel
// ---------------------------------------------------------------------
test("schluessel: Reihenfolge, Komma, Groß/klein", () => {
  assert.strictEqual(Z.schluessel("Beispiel, Anna"), "anna beispiel");
  assert.strictEqual(Z.schluessel("  ANNA   beispiel "), "anna beispiel");
  assert.strictEqual(Z.schluessel("Beispiel, Anna"), Z.schluessel("Anna Beispiel"));
});

test("schluessel: Umlaute, ß, Akzente, Bindestrich", () => {
  assert.strictEqual(Z.schluessel("Müller-Lüdenscheidt, Jörg"), "jorg ludenscheidt muller");
  assert.strictEqual(Z.schluessel("Jörg Müller-Lüdenscheidt"), Z.schluessel("Jorg Muller Ludenscheidt"));
  assert.strictEqual(Z.schluessel("Straß Renée"), "renee strass");
  assert.strictEqual(Z.schluessel("Łukasz Øster"), "lukasz oster");
  assert.strictEqual(Z.schluessel("Anna-Lena O'Beispiel"), "anna beispiel lena o");
});

test("schluessel: „Zaelinor“ bleibt „zaelinor“ (ae wird nicht ersetzt), Grenze Mueller ≠ Müller", () => {
  assert.strictEqual(Z.schluessel("Zaelinor Beispiel"), "beispiel zaelinor");
  assert.notStrictEqual(Z.schluessel("Mueller Anna"), Z.schluessel("Müller Anna"));
});

test("schluessel: leer/null → leerer Text", () => {
  assert.strictEqual(Z.schluessel(null), "");
  assert.strictEqual(Z.schluessel(" - , "), "");
});

// ---------------------------------------------------------------------
// zuordnen
// ---------------------------------------------------------------------
const E = (name, zuep, schul, best) => ({ name, zuep_bis: zuep || null, schulung_bis: schul || null, schulung_bestanden: !!best });

test("zuordnen: exakter Treffer trotz anderer Schreibweise", () => {
  const r = Z.zuordnen(
    [E("Beispiel, Anna", "2027-12-31", "2027-06-30"), E("Müller-Lüdenscheidt, Jörg", "2027-01-01", null, true)],
    [{ personalnummer: 90001, name: "Anna Beispiel" }, { personalnummer: "90002", name: "Jörg Müller Lüdenscheidt" }]);
  assert.deepStrictEqual(r, {
    personen: {
      90001: { zuep_bis: "2027-12-31", schulung_bis: "2027-06-30", schulung_bestanden: false },
      90002: { zuep_bis: "2027-01-01", schulung_bis: null, schulung_bestanden: true }
    },
    gefunden: 2, nichtGefunden: 0, mehrdeutig: 0
  });
});

test("zuordnen: Teilmenge (Zweitname in der Datei oder im Profil)", () => {
  const r = Z.zuordnen(
    [E("Beispiel, Anna Maria", "2027-12-31"), E("Bert Beispiel", "2027-11-30")],
    [{ personalnummer: "90001", name: "Anna Beispiel" }, { personalnummer: "90002", name: "Bert Otto Beispiel" },
     { personalnummer: "90003", name: "Carla Beispiel" }]);
  assert.deepStrictEqual(Object.keys(r.personen).sort(), ["90001", "90002"]);
  assert.strictEqual(r.personen["90001"].zuep_bis, "2027-12-31");
  assert.strictEqual(r.personen["90002"].zuep_bis, "2027-11-30");
  assert.strictEqual(r.gefunden, 2);
});

test("zuordnen: Teilmenge mit nur einem Wort zählt nicht", () => {
  const r = Z.zuordnen([E("Beispiel", "2027-12-31")], [{ personalnummer: "90001", name: "Anna Beispiel" }]);
  assert.deepStrictEqual(r, { personen: {}, gefunden: 0, nichtGefunden: 1, mehrdeutig: 0 });
});

test("zuordnen: exakter Treffer hat Vorrang vor Teilmenge", () => {
  const r = Z.zuordnen([E("Anna Beispiel", "2027-12-31")],
    [{ personalnummer: "90001", name: "Anna Beispiel" }, { personalnummer: "90002", name: "Anna Maria Beispiel" }]);
  assert.deepStrictEqual(Object.keys(r.personen), ["90001"]);
  assert.strictEqual(r.mehrdeutig, 0);
});

test("zuordnen: mehrdeutig – zwei Profile mit gleichem Schlüssel", () => {
  const r = Z.zuordnen([E("Anna Beispiel", "2027-12-31")],
    [{ personalnummer: "90001", name: "Anna Beispiel" }, { personalnummer: "90002", name: "Beispiel, Anna" }]);
  assert.deepStrictEqual(r, { personen: {}, gefunden: 0, nichtGefunden: 0, mehrdeutig: 1 });
});

test("zuordnen: mehrdeutig – Teilmenge passt auf zwei Profile", () => {
  const r = Z.zuordnen([E("Anna Beispiel", "2027-12-31")],
    [{ personalnummer: "90001", name: "Anna Maria Beispiel" }, { personalnummer: "90002", name: "Anna Lena Beispiel" }]);
  assert.deepStrictEqual(r, { personen: {}, gefunden: 0, nichtGefunden: 0, mehrdeutig: 1 });
});

test("zuordnen: mehrdeutig – zwei Datei-Zeilen auf dasselbe Profil", () => {
  const r = Z.zuordnen([E("Anna Beispiel", "2027-12-31"), E("Beispiel, Anna", "2026-01-01"), E("Bert Beispiel", "2027-01-01")],
    [{ personalnummer: "90001", name: "Anna Beispiel" }, { personalnummer: "90002", name: "Bert Beispiel" }]);
  assert.deepStrictEqual(Object.keys(r.personen), ["90002"]);
  assert.deepStrictEqual([r.gefunden, r.nichtGefunden, r.mehrdeutig], [1, 0, 2]);
});

test("zuordnen: nicht gefunden, leere Eingaben, kaputte Profile", () => {
  const r = Z.zuordnen([E("Zora Unbekannt", "2027-12-31"), E("", "2027-12-31")],
    [{ personalnummer: "90001", name: "Anna Beispiel" }, { personalnummer: null, name: "Zora Unbekannt" }, null,
     { personalnummer: "90003", name: "" }]);
  assert.deepStrictEqual(r, { personen: {}, gefunden: 0, nichtGefunden: 2, mehrdeutig: 0 });
  assert.deepStrictEqual(Z.zuordnen([], []), { personen: {}, gefunden: 0, nichtGefunden: 0, mehrdeutig: 0 });
});

test("zuordnen: Ergebnis enthält keine Namen", () => {
  const r = Z.zuordnen([E("Anna Beispiel", "2027-12-31"), E("Zora Unbekannt")],
    [{ personalnummer: "90001", name: "Anna Beispiel" }]);
  const json = JSON.stringify(r).toLowerCase();
  assert.ok(json.indexOf("anna") < 0 && json.indexOf("beispiel") < 0 && json.indexOf("zora") < 0);
  assert.deepStrictEqual(Object.keys(r.personen["90001"]).sort(), ["schulung_bestanden", "schulung_bis", "zuep_bis"]);
});

// ---------------------------------------------------------------------
// farbe und datenfehler
// ---------------------------------------------------------------------
const ST = "2026-12-06";   // letzter Tag der Planwoche (erfunden)
const P = (zuep, schul, best) => ({ zuep_bis: zuep, schulung_bis: schul, schulung_bestanden: !!best });

test("farbe: grün/gelb/rot", () => {
  assert.strictEqual(Z.farbe(P("2027-12-31", "2027-12-31"), ST), "gruen");
  assert.strictEqual(Z.farbe(P("2027-12-31", null, true), ST), "gelb");   // alter Tresor-Stand „bestanden“ zählt nicht (Regel 15a)
  assert.strictEqual(Z.farbe(P("2027-12-31", null), ST), "gelb");
  assert.strictEqual(Z.farbe(P("2027-12-31", "2026-01-01"), ST), "gelb");
  assert.strictEqual(Z.farbe(P(null, null), ST), "rot");
  assert.strictEqual(Z.farbe(P(null, "2027-12-31"), ST), "rot");
});

test("farbe: Stichtag-Grenze – gleicher Tag gültig, Vortag ungültig", () => {
  assert.strictEqual(Z.farbe(P("2026-12-06", "2026-12-06"), ST), "gruen");
  assert.strictEqual(Z.farbe(P("2026-12-06", "2026-12-05"), ST), "gelb");
  assert.strictEqual(Z.farbe(P("2026-12-05", "2026-12-06"), ST), "rot");
});

test("farbe: ohne Person → null; kaputter Stichtag → Fehler", () => {
  assert.strictEqual(Z.farbe(null, ST), null);
  assert.strictEqual(Z.farbe(undefined, ST), null);
  assert.throws(() => Z.farbe(P("2027-12-31", null), "06.12.2026"), /Stichtag/);
  assert.throws(() => Z.farbe(P("2027-12-31", null), "2026-02-30"), /Stichtag/);
});

test("datenfehler: Schulung gültig, ZÜP nicht", () => {
  assert.strictEqual(Z.datenfehler(P(null, "2027-12-31"), ST), true);
  assert.strictEqual(Z.datenfehler(P("2026-12-05", "2027-12-31"), ST), true);   // ZÜP am Vortag abgelaufen
  assert.strictEqual(Z.datenfehler(P(null, null, true), ST), false);   // „bestanden“ ohne Datum zählt nicht (Regel 15a)
  assert.strictEqual(Z.datenfehler(P("2026-12-06", "2027-12-31"), ST), false);
  assert.strictEqual(Z.datenfehler(P(null, null), ST), false);
  assert.strictEqual(Z.datenfehler(P(null, "2026-12-05"), ST), false);        // Schulung abgelaufen → nur rot
  assert.strictEqual(Z.datenfehler(null, ST), false);
});

test("Ablauf: Tabelle → zuordnen → farbe", () => {
  const t = Z.tabelleLesen(tabelle([
    zeile("ja", "Beispiel, Anna", SERIE_2027_12_31, "Bestanden"),
    zeile("ja", "Bert Beispiel", "31.12.2027", "Ausstehend"),
    zeile("ja", "Carla Beispiel", "Beantragt", "31.12.2027")
  ]));
  const z = Z.zuordnen(t.eintraege, [
    { personalnummer: "90001", name: "Anna Beispiel" }, { personalnummer: "90002", name: "Bert Beispiel" },
    { personalnummer: "90003", name: "Carla Beispiel" }, { personalnummer: "90004", name: "Dora Fehlt" }]);
  assert.deepStrictEqual(["90001", "90002", "90003", "90004"].map((pn) => Z.farbe(z.personen[pn], ST)),
    ["gelb", "gelb", "rot", null]);   // Regel 15a: „Bestanden“ ohne Datum zählt nicht → nur ZÜP = gelb
  assert.deepStrictEqual(t.unklar.map((u) => u.name), ["Beispiel, Anna"]);
  assert.strictEqual(Z.datenfehler(z.personen["90003"], ST), true);
});

for (const f of faelle) {
  try { f.fn(); bestanden++; console.log("ok   " + f.name); }
  catch (e) { console.error("FAIL " + f.name + "\n     " + e.message); process.exitCode = 1; }
}
console.log(bestanden + " von " + faelle.length + " Tests bestanden");
