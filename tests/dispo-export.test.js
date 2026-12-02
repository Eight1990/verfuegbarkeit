"use strict";
// Aufruf: node tests/dispo-export.test.js
// Benoetigt Testdaten/Dispo_Aktuell_Neues_Format.xlsm (enthaelt echte Namen,
// liegt nie im Repository). Fehlt die Datei, wird uebersprungen. Es werden
// keine Namen aus der Vorlage ausgegeben.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const JSZip = require("../vendor/jszip-3.10.1.min.js");
const D = require("../dispo-export.js");

// Pentest 2026-12 (P2-2): nur harmlose Formeln aus der Vorlage in die Kundendatei
for (const f of ["SUM(C5:C9)", "C5+C6*2", "COUNTIF(B5:B30,\"x\")", "IF(A1>0,1,0)", "_xlfn.IFERROR(A1/B1,0)", "SUM(A1:A3)-1"])
  assert.strictEqual(D.formelHarmlos(f), true, "erlaubt: " + f);
for (const f of ["HYPERLINK(\"http://t.invalid\",\"x\")", "WEBSERVICE(\"http://t.invalid\")", "INDIRECT(\"A1\")",
  "cmd|' /C calc'!A0", "[1]Tabelle1!A1", "Tabelle2!A1", "SUM(A1)+HYPERLINK(\"x\")", "x".repeat(1001)])
  assert.strictEqual(D.formelHarmlos(f), false, "verboten: " + f);
console.log("dispo-export (Formel-Filter): alle Pruefungen bestanden");

const tage = ["2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23"];

/*
 * Teil 1: Datei fuer FedEx (fedexDatei) mit einer kuenstlichen Mini-Vorlage, die hier gebaut wird.
 * Aufbau wie die echte Vorlage, nur kleiner: je Tag 9 Zeilen (Wochentag, Datum, AM 1-2, PM 1-2,
 * Office, 2 Leerzeilen), Bloecke ab Zeile 3, 12, 21, 30, 39. Alle Namen sind erfunden.
 */
function miniVorlage() {
  const texte = ["FedEx", "ZiG AM 1", "ZiG AM 2", "ZiG PM 1", "ZiG PM 2", "ZiG Office", "Alt Rest"];
  const t = (ref, i, s) => '<c r="' + ref + '" s="' + (s || 1) + '" t="s"><v>' + i + "</v></c>";
  let zeilen = '<row r="1">' + t("A1", 0) + "</row>";
  let si = 0;
  for (let k = 0; k < 5; k++) {
    const r0 = 3 + k * 9;
    zeilen += '<row r="' + r0 + '"><c r="A' + r0 + '" s="1"><f>A' + (r0 + 1) + "</f><v>" + (46000 + k) + "</v></c></row>";
    zeilen += '<row r="' + (r0 + 1) + '"><c r="A' + (r0 + 1) + '" s="1">' +
      (k === 0 ? "" : "<f>A" + (r0 - 8) + "+1</f>") + "<v>" + (46000 + k) + "</v></c></row>";
    [1, 2, 3, 4, 5].forEach((nr, j) => {
      const z = r0 + 2 + j;
      const formelE = k === 0 && j < 2 ? "(D" + z + "-C" + z + ")*24" : "D" + z + "-C" + z;
      // erste Zeile jeder Gruppe traegt die geteilte Formel, die zweite verweist nur darauf
      let e;
      if (j === 0 || j === 2) { si++; e = '<f t="shared" ref="E' + z + ":E" + (z + 1) + '" si="' + si + '">' + formelE + "</f>"; }
      else if (j === 1 || j === 3) e = '<f t="shared" si="' + si + '"/>';
      else e = "<f>" + formelE + "</f>";
      zeilen += '<row r="' + z + '" ht="18" customHeight="1">' + t("A" + z, nr) +
        '<c r="B' + z + '" s="1" t="s"><v>6</v></c><c r="C' + z + '" s="2"><v>0.5</v></c><c r="D' + z + '" s="2"><v>0.75</v></c>' +
        '<c r="E' + z + '" s="2">' + e + "<v>9</v></c>" +
        '<c r="H' + z + '" s="2"><f>G' + z + "-F" + z + "</f><v>0</v></c>" +
        '<c r="I' + z + '" s="1"><f>E' + z + "*2</f><v>1</v></c>" +
        '<c r="J' + z + '" s="1" t="s"><v>6</v></c></row>';
    });
  }
  const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const zip = new JSZip();
  zip.file("xl/workbook.xml", '<workbook xmlns="' + NS + '"><sheets><sheet name="FedEx" sheetId="1"/></sheets><calcPr calcId="1"/></workbook>');
  zip.file("xl/sharedStrings.xml", '<sst xmlns="' + NS + '">' + texte.map((x) => "<si><t>" + x + "</t></si>").join("") + "</sst>");
  zip.file("xl/worksheets/sheet1.xml", '<worksheet xmlns="' + NS + '"><cols><col min="1" max="8" width="12" style="1"/></cols>' +
    "<sheetData>" + zeilen + '</sheetData><mergeCells count="1"><mergeCell ref="C60:D60"/></mergeCells></worksheet>');
  zip.file("xl/styles.xml", '<styleSheet xmlns="' + NS + '"><numFmts count="1"><numFmt numFmtId="165" formatCode="h:mm;@"/></numFmts>' +
    '<fonts count="1"><font><sz val="10"/><name val="Arial"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="1"/>' +
    '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="1" applyNumberFormat="1"/></cellXfs>' +
    '<cellStyles count="2"><cellStyle name="Standard" xfId="0" builtinId="0"/><cellStyle name="Ballast" xfId="1"/></cellStyles>' +
    '<dxfs count="1"><dxf><font><b/></font></dxf></dxfs></styleSheet>');
  zip.file("xl/vbaProject.bin", "makro");
  return zip.generateAsync({ type: "uint8array" });
}

async function fedexTest() {
  const plan = { tage, eintraege: [] };
  tage.forEach((d, i) => {
    [1, 2].forEach((n) => plan.eintraege.push({ datum: d, art: "AM", nr: n, name: "Test Frueh " + (i * 10 + n),
      beginn: i === 0 ? "04:00" : "05:30", ende: i === 0 ? "07:00" : "08:30", alternativen: ["Alt Eins"] }));
    plan.eintraege.push({ datum: d, art: "PM", nr: 1, name: i === 4 ? "=1+1" : "Test Spaet " + i,
      beginn: "18:30", ende: "22:30", alternativen: ["Alt Zwei"] });
  });
  plan.eintraege.push({ datum: tage[0], art: "AM", nr: 7, name: "Zu viel" });

  const r = await D.fedexDatei(JSZip, await miniVorlage(), plan, { kw: 43 });
  assert.strictEqual(r.bloecke, 5);
  assert.strictEqual(r.belegt, 15);
  assert.deepStrictEqual(r.nichtUntergebracht, ["2026-10-19 AM 7"]);

  const zip = await JSZip.loadAsync(r.bytes);
  const dateien = Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
  assert.deepStrictEqual(dateien, ["[Content_Types].xml", "_rels/.rels", "xl/_rels/workbook.xml.rels",
    "xl/styles.xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml"], "nur die Teile einer einfachen Mappe, kein Makro");
  const mappe = await zip.file("xl/workbook.xml").async("string");
  assert.ok(/<sheet name="KW43" /.test(mappe), "Blattname KW43");
  assert.strictEqual((mappe.match(/<sheet\b/g) || []).length, 1, "genau ein Blatt");
  assert.ok(/fullCalcOnLoad="1"/.test(mappe));

  const xml = await zip.file("xl/worksheets/sheet1.xml").async("string");
  const zelle = (ref) => {
    const m = new RegExp('<c r="' + ref + '"[^>]*?(?:/>|>([\\s\\S]*?)</c>)').exec(xml);
    if (!m) return null;
    const f = /<f>([\s\S]*?)<\/f>/.exec(m[1] || ""), v = /<v>([\s\S]*?)<\/v>/.exec(m[1] || ""), tx = /<t[^>]*>([\s\S]*?)<\/t>/.exec(m[1] || "");
    return { f: f ? f[1] : null, v: v ? v[1] : null, text: tx ? tx[1] : null, roh: m[0] };
  };
  const serie = D.serieAusIso(tage[0]);
  // links: Montag bis Mittwoch unveraendert an ihrem Platz
  assert.strictEqual(zelle("A4").v, String(serie), "Montag-Datum");
  assert.strictEqual(zelle("A13").f, "A4+1");
  assert.strictEqual(zelle("B5").text, "Test Frueh 1");
  assert.strictEqual(zelle("B14").text, "Test Frueh 11");
  // rechts: Donnerstag ab Zeile 3, Freitag darunter, Formeln mitverschoben
  assert.strictEqual(zelle("J3").f, "J4");
  assert.strictEqual(zelle("J4").f, "A22+1", "Donnerstag haengt am Mittwoch links");
  assert.strictEqual(zelle("J4").v, String(serie + 3));
  assert.strictEqual(zelle("J13").f, "J4+1", "Freitag haengt am verschobenen Donnerstag");
  assert.strictEqual(zelle("J13").v, String(serie + 4));
  assert.strictEqual(zelle("K5").text, "Test Frueh 31");
  assert.strictEqual(zelle("N5").f, "M5-L5");
  assert.strictEqual(zelle("N6").f, "M6-L6", "geteilte Formel ausgeschrieben und verschoben");
  assert.strictEqual(zelle("Q5").f, "P5-O5");
  assert.strictEqual(zelle("A30"), null, "Donnerstag steht nicht mehr links");
  // Montag-Korrektur: Bis-Von statt (Bis-Von)*24, im Zeitformat
  assert.strictEqual(zelle("E5").f, "D5-C5");
  assert.strictEqual(zelle("E6").f, "D6-C6");
  assert.ok(Math.abs(parseFloat(zelle("E5").v) - 0.125) < 1e-9, "3 Stunden als Tagesbruchteil");
  const stile = await zip.file("xl/styles.xml").async("string");
  const xfs = stile.slice(stile.indexOf("<cellXfs"), stile.indexOf("</cellXfs>")).match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g);
  const sE5 = +/ s="(\d+)"/.exec(zelle("E5").roh)[1];
  assert.ok(/numFmtId="165"/.test(xfs[sE5]), "Montag-Stunden im Zeitformat h:mm");
  assert.ok(/numFmtId="2"/.test(xfs[+/ s="(\d+)"/.exec(zelle("E7").roh)[1]]), "andere Zellen behalten ihren Stil");
  // Summenkasten: zwei Zeilen unter dem Freitag-Block (Freitag endet in Zeile 18)
  assert.strictEqual(zelle("L20").text, " Summe Geplant");
  assert.strictEqual(zelle("O20").text, "Summe Anwesend");
  assert.strictEqual(zelle("L21").text, "Mo");
  assert.strictEqual(zelle("M21").f, "SUM(E5:E9)");
  assert.strictEqual(zelle("M23").f, "SUM(E23:E27)");
  assert.strictEqual(zelle("M24").f, "SUM(N5:N9)");
  assert.strictEqual(zelle("M25").f, "SUM(N14:N18)");
  assert.strictEqual(zelle("P21").f, "SUM(H5:H9)");
  assert.strictEqual(zelle("L26").f, "SUM(M21:M25)");
  assert.strictEqual(zelle("O26").text, "ttl");
  // Mo: 2 x 3 h + 4 h; Summe als Tagesbruchteil
  assert.ok(Math.abs(parseFloat(zelle("M21").v) - 10 / 24) < 1e-9, "Montag-Summe 10 Stunden");
  assert.ok(Math.abs(parseFloat(zelle("L26").v) - 50 / 24) < 1e-9, "Wochensumme 50 Stunden");
  assert.ok(/<mergeCells count="3"><mergeCell ref="L20:N20"\/><mergeCell ref="O20:Q20"\/><mergeCell ref="L26:M26"\/>/.test(xml));
  // nichts Internes: keine Ersatzleute, keine Auswertungsspalte, Reste der alten Planung geleert
  assert.ok(!/Alt Eins|Alt Zwei|Alt Rest/.test(xml), "keine Ersatzleute und keine alten Namen");
  assert.ok(!/<c r="I\d+"/.test(xml), "Spalte I bleibt leer");
  assert.ok(!/t="s"/.test(xml), "keine geteilten Texte, alles inline");
  // Name, der wie eine Formel aussieht, bleibt reiner Text
  assert.ok(/t="inlineStr"><is><t xml:space="preserve">=1\+1<\/t>/.test(zelle("K16").roh), "Formel-Einschleusung verhindert");
  // Ballast der benannten Formatvorlagen ist weg, Zellstile zeigen auf den einen Standard
  assert.ok(/<cellStyles count="1">/.test(stile) && /<cellStyleXfs count="1">/.test(stile) && /<dxfs count="0"\/>/.test(stile));
  assert.ok(!/xfId="1"/.test(stile));
  assert.strictEqual(+/<cellXfs[^>]*count="(\d+)"/.exec(stile)[1], xfs.length, "Zaehler der Zellstile stimmt");
  // keine Zeilenhoehen aus der Vorlage
  assert.ok(!/<row [^>]*ht=/.test(xml));

  // 4 statt 5 Tagesbloecke: klare Fehlermeldung
  const kaputt = await JSZip.loadAsync(await miniVorlage());
  const b = await kaputt.file("xl/worksheets/sheet1.xml").async("string");
  kaputt.file("xl/worksheets/sheet1.xml", b.replace(/<row r="39">[\s\S]*?<\/sheetData>/, "</sheetData>"));
  await assert.rejects(D.fedexDatei(JSZip, await kaputt.generateAsync({ type: "uint8array" }), plan, { kw: 43 }),
    /genau 5/);

  // die Dispo-Datei (.xlsm) aus derselben Vorlage behaelt Makro und Ersatzleute
  const dispo = await JSZip.loadAsync((await D.fuelleVorlage(JSZip, await miniVorlage(), plan)).bytes);
  assert.ok(dispo.file("xl/vbaProject.bin"), "Makro bleibt in der Dispo-Datei");
  assert.ok(/Alt Eins/.test(await dispo.file("xl/worksheets/sheet1.xml").async("string")));
  console.log("dispo-export (FedEx-Datei): alle Pruefungen bestanden");
}

/*
 * Teil 1b: Farbige Namenszellen (Feld farbe) in der FedEx-Datei. Vergleich mit der Sicherung
 * dispo-export_backup_20261201.js (Stand vor der Farbe): ohne farbe muss alles gleich bleiben.
 */
// Die Sicherung gibt es nur lokal (nicht im Repo). Fest hinterlegt: SHA-256 der Ausgabe VOR der Farbe
// (berechnet am 2026-12-01 mit dispo-export_backup_20261201.js, farbPlan(false), kw 43).
const ALT = (() => { try { return require("../dispo-export_backup_20261201.js"); } catch (_) { return null; } })();
const ALT_SHA = {
  mini: { sheet: "8418425a2da1f95be63fa4850fcb66c5a3dd0491bc750a3dade0cf683e720a10", stile: "a4ef2bdeef746b96a6ca0ef6e88eb8cd3f546b9e640c0bc45bd928c77b985f2a" },
  farb: { sheet: "8418425a2da1f95be63fa4850fcb66c5a3dd0491bc750a3dade0cf683e720a10", stile: "7feed8a273354611130df7af947058d39bdb1ac984f044f5ec152d87447250e4" }
};
const sha = (s) => require("crypto").createHash("sha256").update(s, "utf8").digest("hex");
const ohneFarbe = (plan) => ({ tage: plan.tage, eintraege: plan.eintraege.map((e) => { const k = Object.assign({}, e); delete k.farbe; return k; }) });
const ARGB = { gruen: "FFC6EFCE", gelb: "FFFFEB9C", rot: "FFFFC7CE" };

function farbPlan(mitFarbe) {
  const plan = { tage, eintraege: [] };
  const f = (farbe) => (mitFarbe ? farbe : undefined);
  tage.forEach((d, i) => {
    plan.eintraege.push({ datum: d, art: "AM", nr: 1, name: i === 1 ? "" : "Erfunden Frueh " + i, beginn: "05:30", ende: "08:30",
      farbe: f(i === 0 || i === 3 ? "gruen" : i === 1 ? "rot" : null) }); // Di: farbe ohne Name -> nie faerben
    plan.eintraege.push({ datum: d, art: "AM", nr: 2, name: "Erfunden Zwei " + i, beginn: "05:30", ende: "08:30",
      farbe: f(i === 0 || i === 4 ? "gelb" : i === 2 ? "blau" : undefined) }); // "blau" ist ungueltig -> keine Farbe
    plan.eintraege.push({ datum: d, art: "PM", nr: 1, name: "Erfunden Spaet " + i, beginn: "18:30", ende: "22:30",
      farbe: f(i === 2 || i === 4 ? "rot" : null) });
  });
  return plan;
}

// Mini-Vorlage, deren Namensstil (s=1) eigene Schrift, eigenen Rahmen und eine Ausrichtung hat
async function farbVorlage() {
  const z = await JSZip.loadAsync(await miniVorlage());
  let st = await z.file("xl/styles.xml").async("string");
  st = st.replace('<fonts count="1"><font><sz val="10"/><name val="Arial"/></font></fonts>',
    '<fonts count="2"><font><sz val="10"/><name val="Arial"/></font><font><b/><sz val="11"/><name val="Arial"/></font></fonts>')
    .replace('<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>',
      '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border><left style="thin"><color indexed="64"/></left><right/><top/><bottom/><diagonal/></border></borders>')
    .replace('<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="1"/>',
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left"/></xf>');
  z.file("xl/styles.xml", st);
  return z.generateAsync({ type: "uint8array" });
}

async function teile(bytes) {
  const z = await JSZip.loadAsync(bytes);
  return { z, sheet: await z.file("xl/worksheets/sheet1.xml").async("string"), stile: await z.file("xl/styles.xml").async("string") };
}

async function farbTest() {
  for (const vorlageFn of [miniVorlage, farbVorlage]) {
    const v = await vorlageFn();
    // ohne farbe: identisch zur Sicherung (sheet1.xml und styles.xml)
    const ohne = await D.fedexDatei(JSZip, v, farbPlan(false), { kw: 43 });
    const neuOhne = await teile(ohne.bytes);
    const soll = ALT_SHA[vorlageFn === farbVorlage ? "farb" : "mini"];
    assert.strictEqual(sha(neuOhne.sheet), soll.sheet, "ohne farbe: sheet1.xml wie bisher (Pruefsumme)");
    assert.strictEqual(sha(neuOhne.stile), soll.stile, "ohne farbe: styles.xml wie bisher (Pruefsumme)");
    if (ALT) {   // lokal zusaetzlich direkt gegen die Sicherung
      const alt = await teile((await ALT.fedexDatei(JSZip, v, farbPlan(false), { kw: 43 })).bytes);
      assert.strictEqual(neuOhne.sheet, alt.sheet, "ohne farbe: sheet1.xml wie Sicherung");
      assert.strictEqual(neuOhne.stile, alt.stile, "ohne farbe: styles.xml wie Sicherung");
    }
    assert.deepStrictEqual(ohne.gefaerbt, { gruen: 0, gelb: 0, rot: 0 });
    // farbe nur null / ungueltig / ohne Name: ebenfalls identisch
    const nurLeer = farbPlan(false);
    nurLeer.eintraege.forEach((e) => { e.farbe = null; });
    nurLeer.eintraege[1].farbe = "blau";                       // ungueltig
    nurLeer.eintraege.push({ datum: tage[1], art: "PM", nr: 2, name: "", farbe: "gruen" }); // leerer Platz
    const altLeer = await teile((await D.fedexDatei(JSZip, v, ohneFarbe(nurLeer), { kw: 43 })).bytes);
    const neuLeer = await teile((await D.fedexDatei(JSZip, v, nurLeer, { kw: 43 })).bytes);
    assert.strictEqual(neuLeer.sheet, altLeer.sheet, "null/ungueltig/leer: sheet1.xml wie bisher");
    assert.strictEqual(neuLeer.stile, altLeer.stile, "null/ungueltig/leer: styles.xml wie bisher");

    // mit farbe
    const r = await D.fedexDatei(JSZip, v, farbPlan(true), { kw: 43 });
    assert.deepStrictEqual(r.gefaerbt, { gruen: 2, gelb: 2, rot: 2 }, "Zaehlung gefaerbt");
    assert.strictEqual(r.belegt, ohne.belegt);
    const t = await teile(r.bytes);
    const fillsAbschnitt = /<fills count="(\d+)">([\s\S]*?)<\/fills>/.exec(t.stile);
    const fills = fillsAbschnitt[2].match(/<fill>[\s\S]*?<\/fill>/g);
    assert.strictEqual(+fillsAbschnitt[1], fills.length, "fills-count stimmt");
    assert.strictEqual(fills.length, 5, "2 Pflicht-Fuellungen + 3 Farben");
    assert.strictEqual(fills[0], '<fill><patternFill patternType="none"/></fill>', "fill 0 unveraendert");
    assert.strictEqual(fills[1], '<fill><patternFill patternType="gray125"/></fill>', "fill 1 unveraendert");
    const xfs = t.stile.slice(t.stile.indexOf("<cellXfs"), t.stile.indexOf("</cellXfs>")).match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g);
    assert.strictEqual(+/<cellXfs[^>]*count="(\d+)"/.exec(t.stile)[1], xfs.length, "cellXfs-count stimmt");
    const xfsOhne = neuOhne.stile.slice(neuOhne.stile.indexOf("<cellXfs"), neuOhne.stile.indexOf("</cellXfs>"))
      .match(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g);
    assert.strictEqual(xfs.length, xfsOhne.length + 3, "je (Stil, Farbe) genau ein Klon");
    assert.deepStrictEqual(xfs.slice(0, xfsOhne.length), xfsOhne, "bestehende Zellstile unveraendert");

    const zelle = (ref) => new RegExp('<c r="' + ref + '"[^>]*?(?:/>|>[\\s\\S]*?</c>)').exec(t.sheet);
    const zelleOhne = (ref) => new RegExp('<c r="' + ref + '"[^>]*?(?:/>|>[\\s\\S]*?</c>)').exec(neuOhne.sheet);
    const stilNr = (m) => +/ s="(\d+)"/.exec(m[0])[1];
    const attrV = (x, n) => (new RegExp("\\b" + n + '="([^"]*)"').exec(x) || [])[1];
    const farbeVon = (ref) => {
      const x = xfs[stilNr(zelle(ref))];
      if (attrV(x, "applyFill") !== "1") return null;
      const fl = fills[+attrV(x, "fillId")];
      const m = /patternType="solid"><fgColor rgb="([0-9A-F]{8})"/.exec(fl);
      return m ? m[1] : null;
    };
    // links Mo-Mi (Spalte B), rechts Do-Fr (Spalte K)
    const erwartet = { B5: "gruen", B6: "gelb", B25: "rot", K5: "gruen", K15: "gelb", K16: "rot" };
    Object.keys(erwartet).forEach((ref) => {
      assert.strictEqual(farbeVon(ref), ARGB[erwartet[ref]], ref + " in " + erwartet[ref]);
      const orig = xfs[stilNr(zelleOhne(ref))], klon = xfs[stilNr(zelle(ref))];
      ["fontId", "borderId", "numFmtId"].forEach((a) => assert.strictEqual(attrV(klon, a), attrV(orig, a), ref + " behaelt " + a));
      assert.strictEqual(klon.replace(/ fillId="\d+"/, "").replace(/ applyFill="1"/, ""),
        orig.replace(/ fillId="\d+"/, "").replace(/ applyFill="1"/, ""), ref + ": nur die Fuellung geaendert");
      // Text bleibt gleich
      assert.strictEqual(zelle(ref)[0].replace(/ s="\d+"/, ""), zelleOhne(ref)[0].replace(/ s="\d+"/, ""), ref + " Text gleich");
    });
    if (vorlageFn === farbVorlage) {
      assert.strictEqual(attrV(xfs[stilNr(zelle("B5"))], "fontId"), "1", "eigene Schrift der Vorlage erhalten");
      assert.strictEqual(attrV(xfs[stilNr(zelle("B5"))], "borderId"), "1", "eigener Rahmen der Vorlage erhalten");
      assert.ok(/<alignment horizontal="left"\/>/.test(xfs[stilNr(zelle("B5"))]), "Ausrichtung erhalten");
    }
    // nicht gefaerbt: leerer Platz (Di AM 1 -> B14), ungueltige Farbe (Mi AM 2 -> B24), ohne farbe (Di AM 2 -> B15)
    // und alle uebrigen Zellen: gleicher Stil wie ohne farbe
    const refs = (x) => x.match(/<c r="[A-Z]+\d+"/g).map((s) => s.slice(6, -1));
    assert.deepStrictEqual(refs(t.sheet), refs(neuOhne.sheet), "gleiche Zellen");
    refs(t.sheet).forEach((ref) => {
      if (erwartet[ref]) return;
      assert.strictEqual(zelle(ref)[0], zelleOhne(ref)[0], ref + " unveraendert");
    });
    assert.ok(!/<t[^>]*>/.test(zelle("B14")[0]), "B14 ist leer");
    assert.strictEqual(farbeVon("B14"), null, "leerer Platz nie gefaerbt");
    assert.strictEqual(farbeVon("B24"), null, "ungueltige Farbe ignoriert");
    assert.strictEqual(farbeVon("B15"), null);

    // Dispo-Datei (.xlsm): farbe aendert nichts (lokal zusaetzlich gegen die Sicherung)
    const dNeu = await JSZip.loadAsync((await D.fuelleVorlage(JSZip, v, farbPlan(true))).bytes);
    const dAlt = await JSZip.loadAsync((await (ALT || D).fuelleVorlage(JSZip, v, farbPlan(false))).bytes);
    const namen = Object.keys(dAlt.files).filter((n) => !dAlt.files[n].dir).sort();
    assert.deepStrictEqual(Object.keys(dNeu.files).filter((n) => !dNeu.files[n].dir).sort(), namen);
    for (const n of namen) {
      const x = Buffer.from(await dAlt.file(n).async("uint8array")), y = Buffer.from(await dNeu.file(n).async("uint8array"));
      assert.ok(x.equals(y), ".xlsm: " + n + " durch farbe veraendert");
    }
  }
  console.log("dispo-export (Farben): alle Pruefungen bestanden");
}

const vorlagePfad = path.join(__dirname, "..", "Testdaten", "Dispo_Aktuell_Neues_Format.xlsm");
const vorlage = fs.existsSync(vorlagePfad) ? fs.readFileSync(vorlagePfad) : null;

const eintraege = [];
tage.forEach((d, i) => {
  for (let n = 1; n <= (i === 0 ? 9 : 6); n++) {
    eintraege.push({ datum: d, art: "AM", nr: n, name: "Test Person " + (i * 20 + n),
      beginn: i === 0 ? "04:00" : "05:30", ende: i === 0 ? "07:00" : "08:30",
      alternativen: ["Alt Eins", "Alt Zwei"] });
  }
  for (let n = 1; n <= 10; n++) {
    eintraege.push({ datum: d, art: "PM", nr: n, name: "Test Spaet " + (i * 20 + n),
      beginn: "18:30", ende: "22:30", alternativen: [] });
  }
});
eintraege.push({ datum: tage[0], art: "AM", nr: 15, name: "Zu viel" });

module.exports = { miniVorlage, farbVorlage, farbPlan };
if (require.main === module) (async () => {
  await fedexTest();
  await farbTest();
  if (!vorlage) {
    console.log("Echte Vorlage nicht vorhanden - Teil 2 (Dispo-Datei mit echter Vorlage) uebersprungen.");
    return;
  }
  const r = await D.fuelleVorlage(JSZip, vorlage, { tage, eintraege });
  assert.strictEqual(r.bloecke, 5, "5 Tagesbloecke erwartet");
  assert.strictEqual(r.belegt, 9 + 4 * 6 + 50, "belegte Plaetze");
  assert.deepStrictEqual(r.nichtUntergebracht, ["2026-10-19 AM 15"]);

  const a = await JSZip.loadAsync(vorlage), b = await JSZip.loadAsync(r.bytes);
  // Makro und alles ausser Blatt FedEx + workbook.xml bleibt bytegleich
  for (const name of Object.keys(a.files)) {
    if (a.files[name].dir) continue;
    if (name === "xl/worksheets/sheet1.xml" || name === "xl/workbook.xml") continue;
    const x = Buffer.from(await a.file(name).async("uint8array"));
    const y = Buffer.from(await b.file(name).async("uint8array"));
    assert.ok(x.equals(y), name + " wurde veraendert");
  }
  const mappe = await b.file("xl/workbook.xml").async("string");
  assert.ok(/fullCalcOnLoad="1"/.test(mappe), "Neuberechnung beim Oeffnen gesetzt");

  const xml = await b.file("xl/worksheets/sheet1.xml").async("string");
  assert.ok(/Test Person 1</.test(xml));
  assert.ok(/Alt Eins, Alt Zwei/.test(xml), "Alternativen in Spalte J");
  const serie = D.serieAusIso("2026-10-19");
  assert.ok(new RegExp("<v>" + serie + "</v>").test(xml), "Datum der Woche gesetzt");

  // Formel-Zellen bleiben Formeln
  const formelnVorher = (await a.file("xl/worksheets/sheet1.xml").async("string")).match(/<f\b/g).length;
  const formelnNachher = xml.match(/<f\b/g).length;
  assert.strictEqual(formelnNachher, formelnVorher, "Formeln unveraendert");

  console.log("dispo-export: alle Pruefungen bestanden");
})().catch((e) => { console.error("FAIL " + e.message); process.exit(1); });
