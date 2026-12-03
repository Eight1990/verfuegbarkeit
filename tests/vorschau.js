"use strict";
// Lokale Vorschau der App mit Fake-Backend und erfundenen Daten.
//   node tests/vorschau.js [Port]            -> http://localhost:8765/index.html
//   http://localhost:8765/index.html?neu     setzt den gespeicherten Fake-Zustand zurueck
// Keine Verbindung zur echten Datenbank, nichts wird veroeffentlicht.
// Alle Daten kommen aus tests/synthetisch.js (erfunden). Die Vorschau meldet
// dich automatisch als Admin an. Tresor (WebCrypto, IndexedDB) laeuft echt im
// Browser, weil localhost als sicherer Kontext gilt.
// Vorschau-Zugaenge (erfunden, nur hier; Admin-Anmeldemaske mit E-Mail):
//   Haupt-Admin:  admin@example.test       / Vorschau-Admin-2026
//   Vertretung:   vertretung@example.test  / Vorschau-Vertretung-2026 (Startpasswort: beim ersten
//                 Login Pflicht-Passwortwechsel, neues Passwort mind. 12 Zeichen mit Ziffer und Sonderzeichen)
// Sperrzeiten (erfunden): 10003 hat in der Planungswoche Urlaub, 10005 beginnt erst 2 Wochen danach (einsatz_ab).
//   Als Mitarbeiter ansehen: in der Browser-Konsole localStorage.setItem("__fake_als","10003"), neu laden;
//   zurueck zum Admin: localStorage.removeItem("__fake_als").
// Ohne Anmeldung (frisch oder nach ?neu) ist man wie bisher automatisch Haupt-Admin.
// Nach "Abmelden" erscheint die Anmeldemaske.
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const S = require("./synthetisch.js");

const root = path.join(__dirname, "..");
const ziel = path.join(os.tmpdir(), "fedex-vorschau");
const PORT = Number(process.env.VORSCHAU_PORT || process.argv[2]) || 8765; // z. B. node tests/vorschau.js 8766

fs.rmSync(ziel, { recursive: true, force: true });
fs.mkdirSync(path.join(ziel, "vendor"), { recursive: true });
["planung-solver.js", "dispo-export.js", "tresor.js", "minijob.js", "schichtboerse.js", "zuep.js", "sperrzeiten.js"].forEach((f) => fs.copyFileSync(path.join(root, f), path.join(ziel, f)));
fs.readdirSync(path.join(root, "vendor")).forEach((f) =>
  fs.copyFileSync(path.join(root, "vendor", f), path.join(ziel, "vendor", f)));

// Planungswoche = naechster Montag, damit die Vorschau wie der echte Betrieb aussieht.
function naechsterMontag() {
  const d = new Date();
  const heute = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const wt = heute.getUTCDay() || 7;
  heute.setUTCDate(heute.getUTCDate() + (8 - wt));
  return heute.toISOString().slice(0, 10);
}
const START = naechsterMontag();
const json = S.exportJson(START);
const daten = S.datenbank(json);
// Sperrzeiten (0022/0023, erfunden): 10003 hat die ganze Planungswoche Urlaub (Sa davor bis So danach)
// und spaeter noch 2 Tage; 10005 beginnt erst 2 Wochen nach der Planungswoche (Montag, ca. 3 Wochen ab heute).
// Abgaben, die das widerspraechen, werden entfernt (so wie der Server es haelt).
const PN_URLAUB = "10003", PN_EINSATZ = "10005";
const EINSATZ_AB = S.plusTage(START, 14);
daten.employees.forEach((e) => { e.einsatz_ab = e.personalnummer === PN_EINSATZ ? EINSATZ_AB : null; });
daten.urlaub = [
  { id: 501, personalnummer: PN_URLAUB, von: S.plusTage(START, -2), bis: S.plusTage(START, 6), erstellt_am: S.plusTage(START, -9) + "T09:00:00Z" },
  { id: 502, personalnummer: PN_URLAUB, von: S.plusTage(START, 17), bis: S.plusTage(START, 18), erstellt_am: S.plusTage(START, -9) + "T09:05:00Z" }
];
daten.availability = daten.availability.filter((v) =>
  !(v.personalnummer === PN_EINSATZ && v.datum < EINSATZ_AB) &&
  !daten.urlaub.some((u) => u.personalnummer === v.personalnummer && u.von <= v.datum && v.datum <= u.bis));
daten.submissions = daten.submissions.filter((s) => !(s.personalnummer === PN_EINSATZ && s.kw_start_datum < EINSATZ_AB));
const DATEN_STAND = "v3-" + START;

// erfundene Stammliste zum Ausprobieren (Passwoerter sind Platzhalter)
try {
  const XLSX = require(path.join(root, "vendor", "xlsx-0.20.3.full.min.js"));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(S.stammliste(json)), "Stamm");
  fs.writeFileSync(path.join(ziel, "stamm_synthetisch.xlsx"), XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
} catch (e) {
  console.log("Hinweis: erfundene Stammliste nicht erzeugt:", e.message.slice(0, 80));
}

// ---------------------------------------------------------------------
// Fake-Backend: kleiner Abfrage-Interpreter mit Filtern, Sortierung,
// insert/update/upsert/delete, single/maybeSingle; RPCs und Edge Functions
// als Stubs mit den wichtigsten Serverregeln.
// ---------------------------------------------------------------------
const fake = `<script>
window.__DATA=${JSON.stringify(daten)};
window.__STAND=${JSON.stringify(DATEN_STAND)};
window.__LOG=[];
(function(){
 if(location.search.indexOf("neu")>=0){
   try{localStorage.removeItem("__fake_store");localStorage.removeItem("zig_namenzuordnung_v1");localStorage.removeItem("__fake_sitzung");}catch(e){}
   try{indexedDB.deleteDatabase("zig_tresor");}catch(e){}
   history.replaceState(null,"",location.pathname);
 }
 function kopieTief(x){return JSON.parse(JSON.stringify(x));}
 let gespeichert=null;
 try{gespeichert=JSON.parse(localStorage.getItem("__fake_store"));}catch(e){}
 window.__store=(gespeichert&&gespeichert.__stand===__STAND)?gespeichert:Object.assign(kopieTief(__DATA),{__stand:__STAND});
 window.__save=function(){try{localStorage.setItem("__fake_store",JSON.stringify(__store));}catch(e){}};
 const SCHLUESSEL={employees:["personalnummer"],weeks:["kw_start_datum"],week_days:["datum"],week_shifts:["datum","schicht_id"],
   submissions:["kw_start_datum","personalnummer"],availability:["kw_start_datum","personalnummer","datum","schicht_id"],
   planung:["id"],planung_stand:["kw_start_datum"],planung_historie:["id"],app_dateien:["schluessel"],app_einstellungen:["schluessel"],
   shift_types:["schicht_id"],shift_templates:["schicht_id","wochentag"],nachfrist:["personalnummer","kw_start_datum"],
   boerse_angebot:["id"],boerse_berechtigt:["angebot_id","personalnummer"],planung_aenderungen:["id"],push_abo:["endpoint"],admins:["user_id"],tresor_zugang:["user_id"],
   admin_einstellungen:["schluessel"],push_plan_log:["kw_start_datum"],urlaub:["id"]};
 // Push (0017): zwei erfundene Abos, damit Glocke und "Wer fehlt" mit/ohne Push sichtbar sind
 if(!__store.push_abo){__store.push_abo=(__store.employees||[]).filter(e=>e.aktiv).slice(0,2).map((e,i)=>({endpoint:"https://fcm.googleapis.com/fcm/send/vorschau-"+i,personalnummer:e.personalnummer,sprache:"de"}));}
 // Vertretung (0018): Haupt-Admin und eine bereits angelegte Vertretung (erfunden)
 const ADMIN_ID="vorschau-admin-0001";
 if(!__store.admins){__store.admins=[
   {user_id:ADMIN_ID,rolle:"admin",aktiv:true,gesperrt_am:null,email:"admin@example.test",erstellt_am:"2026-01-05T08:00:00Z"},
   {user_id:"vorschau-vertretung-0001",rolle:"disponent",aktiv:true,gesperrt_am:null,email:"vertretung@example.test",erstellt_am:"2026-11-20T08:00:00Z",muss_pw_aendern:true}];}
 // Anmeldekonten fuer die Admin-Anmeldemaske (Passwoerter erfunden, nur Vorschau)
 if(!__store.__konten){__store.__konten=[
   {id:ADMIN_ID,email:"admin@example.test",__pw:"Vorschau-Admin-2026",gebannt:false},
   {id:"vorschau-vertretung-0001",email:"vertretung@example.test",__pw:"Vorschau-Vertretung-2026",gebannt:false}];}
 if(!__store.tresor_zugang)__store.tresor_zugang=[];
 // Sitzung: localStorage "__fake_sitzung" = user_id; fehlt sie = Haupt-Admin (wie bisher); "" = abgemeldet
 function aktUid(){let s=null;try{s=localStorage.getItem("__fake_sitzung");}catch(e){}return s===null?ADMIN_ID:(s||null);}
 function adminZeileVon(uid){return (__store.admins||[]).find(z=>z.user_id===uid)||null;}
 // wie is_admin() ab 0018: aktiv UND (Haupt-Admin ODER Passwortwechsel erledigt)
 function istAdminAktiv(uid){const z=adminZeileVon(uid);return !!z&&z.aktiv===true&&(z.rolle==="admin"||z.muss_pw_aendern!==true);}
 function istHauptadmin(uid){const z=adminZeileVon(uid);return !!z&&z.aktiv===true&&z.rolle==="admin";}
 function istVertretungAktiv(uid){const z=adminZeileVon(uid);return !!z&&z.aktiv===true&&z.rolle==="disponent"&&z.muss_pw_aendern!==true;}
 // wie muss_passwort_aendern() ab 0018 fuer die AKTIVE Vertretung mit offenem Wechsel
 function vertretungMussPw(uid){const z=adminZeileVon(uid);return !!z&&z.aktiv===true&&z.rolle==="disponent"&&z.muss_pw_aendern===true;}
 // Antwort wie supabase-js bei einem Fehlerstatus der Edge Function (funktionRufen liest error.context.json())
 function fnFehler(status,fehler,extra){return{data:null,error:{message:"Edge Function returned a non-2xx status code",context:new Response(JSON.stringify(Object.assign({fehler:fehler},extra||{})),{status:status,headers:{"Content-Type":"application/json"}})}};}
 const RLS_FEHLER={data:null,error:{code:"42501",message:"new row violates row-level security policy"}};
 // Nachgebaute RLS (nur die Tabellen der Vertretung und die Loeschregel fuer stammliste_tresor).
 // Rueckgabe: Fehlerantwort oder null; Lese-/Aenderungsfilter werden an q angehaengt.
 function rlsAnwenden(t,q){
   if(ALS&&(t==="admins"||t==="tresor_zugang"))return q.modus==="select"?(q.f.push(()=>false),null):RLS_FEHLER;
   const uid=aktUid();
   // 0023: Mitarbeitende lesen nur eigene Urlaubszeilen, Admin alle; geschrieben wird nur per RPC
   if(t==="urlaub"){
     if(q.modus!=="select")return RLS_FEHLER;
     if(ALS)q.f.push(r=>String(r.personalnummer)===ALS);
     else if(!istAdminAktiv(uid))q.f.push(()=>false);
     return null;
   }
   // 0020: nur Admins lesen; geschrieben wird nur per RPC/Edge Function
   if(t==="admin_einstellungen"||t==="push_plan_log"){
     if(q.modus!=="select")return RLS_FEHLER;
     if(ALS||!istAdminAktiv(uid))q.f.push(()=>false);
     return null;
   }
   if(t==="admins"){
     if(q.modus!=="select")return RLS_FEHLER;           // geschrieben wird nur von Edge Functions
     if(!istHauptadmin(uid))q.f.push(r=>r.user_id===uid); // eigene Zeile; alle nur der Haupt-Admin
     return null;
   }
   if(t==="tresor_zugang"){
     const eigen=istVertretungAktiv(uid);
     if(q.modus==="select"||q.modus==="delete"){
       if(istHauptadmin(uid))return null;
       q.f.push(r=>eigen&&r.user_id===uid);return null;
     }
     if(q.modus==="update"){q.f.push(r=>eigen&&r.user_id===uid);return null;}
     const rows=[].concat(q.daten||[]);
     if(!eigen||rows.some(r=>r.user_id!==uid))return RLS_FEHLER;
     return null;
   }
   if(t==="app_dateien"&&q.modus==="delete"&&!istHauptadmin(uid)){
     q.f.push(r=>r.schluessel!=="stammliste_tresor");     // Zeile still nicht geloescht, wie bei RLS
   }
   return null;
 }
 // Fortlaufende Nummern: nach dem Neuladen hinter der groessten vorhandenen weiterzaehlen
 let folge=Object.keys(__store).reduce((m,t)=>Array.isArray(__store[t])?__store[t].reduce((n,r)=>typeof r.id==="number"&&r.id>n?r.id:n,m):m,1000);
 function gleich(a,b){return String(a)===String(b);}
 function schluesselGleich(t,a,b){return (SCHLUESSEL[t]||[]).every(k=>gleich(a[k],b[k]));}
 function standard(t){
   if(t==="app_dateien")return{version:1,aktualisiert_am:new Date().toISOString()};
   if(t==="planung"||t==="planung_historie")return{id:++folge};
   if(t==="tresor_zugang")return{angelegt_am:new Date().toISOString()};
   return{};
 }
 function nachUpdate(t,r){
   if(t==="app_dateien"){r.version=(r.version||1)+1;r.aktualisiert_am=new Date().toISOString();}
 }
 function kopie(r){const o=Object.assign({},r);delete o.__pw;return o;}
 function ausfuehren(t,q){
   const rlsFehler=rlsAnwenden(t,q);if(rlsFehler)return rlsFehler;
   const alle=__store[t]=__store[t]||[];
   const passt=r=>q.f.every(f=>f(r));
   let erg;
   if(q.modus==="select"){
     let rows=alle.filter(passt);
     if(q.ord.length){rows=rows.slice().sort((a,b)=>{for(const [k,auf] of q.ord){if(a[k]<b[k])return auf?-1:1;if(a[k]>b[k])return auf?1:-1;}return 0;});}
     if(q.rng)rows=rows.slice(q.rng[0],q.rng[1]+1);
     if(q.lim!=null)rows=rows.slice(0,q.lim);
     erg=rows.map(kopie);
   }else if(q.modus==="insert"){
     const rows=[].concat(q.daten).map(r=>Object.assign(standard(t),r));
     for(const r of rows){if(alle.some(x=>schluesselGleich(t,x,r)))return{data:null,error:{code:"23505",message:"duplicate key value violates unique constraint"}};alle.push(r);}
     erg=rows.map(kopie);
   }else if(q.modus==="upsert"){
     const rows=[].concat(q.daten);erg=[];
     for(const r of rows){const i=alle.findIndex(x=>schluesselGleich(t,x,r));
       if(i>=0){Object.assign(alle[i],r);nachUpdate(t,alle[i]);erg.push(kopie(alle[i]));}
       else{const n=Object.assign(standard(t),r);alle.push(n);erg.push(kopie(n));}}
   }else if(q.modus==="update"){
     const treffer=alle.filter(passt);treffer.forEach(r=>{Object.assign(r,q.daten);nachUpdate(t,r);});erg=treffer.map(kopie);
   }else if(q.modus==="delete"){
     const treffer=alle.filter(passt);__store[t]=alle.filter(r=>!passt(r));erg=treffer.map(kopie);
   }
   __save();
   if(q.einzel==="single"){if(erg.length!==1)return{data:null,error:{code:"PGRST116",message:"JSON object requested, multiple (or no) rows returned"}};return{data:erg[0],error:null};}
   if(q.einzel==="maybe"){if(erg.length>1)return{data:null,error:{code:"PGRST116",message:"multiple rows returned"}};return{data:erg[0]||null,error:null};}
   return{data:erg,error:null};
 }
 function builder(t){
   const q={f:[],ord:[],lim:null,rng:null,modus:"select",daten:null,einzel:null};
   const b={};
   const filt=fn=>{q.f.push(fn);return b;};
   b.select=()=>b;
   b.eq=(k,v)=>filt(r=>gleich(r[k],v));
   b.neq=(k,v)=>filt(r=>!gleich(r[k],v));
   b.in=(k,arr)=>filt(r=>(arr||[]).some(v=>gleich(r[k],v)));
   b.gte=(k,v)=>filt(r=>r[k]>=v);b.lte=(k,v)=>filt(r=>r[k]<=v);b.gt=(k,v)=>filt(r=>r[k]>v);b.lt=(k,v)=>filt(r=>r[k]<v);
   b.order=(k,o)=>{q.ord.push([k,!(o&&o.ascending===false)]);return b;};
   b.limit=n=>{q.lim=n;return b;};
   b.range=(a,z)=>{q.rng=[a,z];return b;};
   b.single=()=>{q.einzel="single";return b;};
   b.maybeSingle=()=>{q.einzel="maybe";return b;};
   b.insert=rows=>{q.modus="insert";q.daten=rows;return b;};
   b.update=obj=>{q.modus="update";q.daten=obj;return b;};
   b.upsert=rows=>{q.modus="upsert";q.daten=rows;return b;};
   b.delete=()=>{q.modus="delete";return b;};
   b.then=(res,rej)=>Promise.resolve().then(()=>ausfuehren(t,q)).then(res,rej);
   return b;
 }
 function plusTage(iso,n){const d=new Date(iso+"T00:00:00Z");d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);}
 function wocheAnlegen(kw){
   if(!__store.weeks.some(w=>w.kw_start_datum===kw)){
     __store.weeks.push({kw_start_datum:kw,abgabefrist:plusTage(kw,-3)+"T11:00:00+00:00"});
     for(let i=0;i<5;i++)__store.week_days.push({kw_start_datum:kw,datum:plusTage(kw,i),wochentag:i+1,gesperrt:false,grund:null});
     schichtenAusStandard(kw);
   }
 }
 function schichtenAusStandard(kw){
   __store.week_shifts=__store.week_shifts.filter(s=>s.kw_start_datum!==kw);
   __store.shift_templates.forEach(v=>{const typ=__store.shift_types.find(x=>x.schicht_id===v.schicht_id)||{};
     const [b1,b2]=v.beginn.split(":").map(Number),[e1,e2]=v.ende.split(":").map(Number);
     __store.week_shifts.push({kw_start_datum:kw,datum:plusTage(kw,v.wochentag-1),wochentag:v.wochentag,schicht_id:v.schicht_id,
       name:typ.name||v.schicht_id,beginn:v.beginn,ende:v.ende,dauer_h:((e1*60+e2)-(b1*60+b2))/60,aktiv:!!(v.aktiv&&typ.aktiv!==false),sortierung:typ.sortierung||9});});
 }
 const START=${JSON.stringify(START)};
 const PN_MUSTER=/^[A-Za-z0-9._-]{1,20}$/;
 // Vorschau als Mitarbeiter: localStorage "__fake_als" = Personalnummer (leer = Admin)
 const ALS=(function(){try{return localStorage.getItem("__fake_als")||null;}catch(e){return null;}})();
 function u5(t){return String(t||"").slice(0,5);}
 function schlussMs(datum,beginn){return new Date(datum+"T"+u5(beginn)+":00").getTime()-3600000;}
 function nachzaehlen(kw){const st=(__store.planung_stand||[]).find(s=>s.kw_start_datum===kw);if(st)st.anzahl=__store.planung.filter(p=>p.kw_start_datum===kw).length;}
 function aenderung(a,aktion,pn,von){__store.planung_aenderungen=__store.planung_aenderungen||[];__store.planung_aenderungen.push({id:++folge,kw_start_datum:a.kw_start_datum,datum:a.datum,schicht_id:a.schicht_id,beginn:a.beginn,ende:a.ende,aktion:aktion,personalnummer:pn,ausgeloest_von:von,angebot_id:a.id,am:new Date().toISOString()});}
 // Sperrzeiten (0022/0023): Einsatzbeginn und Urlaub, gleiche Regeln wie sperrzeiten.js
 function heuteIso(){const d=new Date();return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0");}
 const ISO_MUSTER=/^\\d{4}-\\d{2}-\\d{2}$/;
 function einsatzAbVon(pn){const e=(__store.employees||[]).find(x=>x.personalnummer===pn);return e&&e.einsatz_ab?e.einsatz_ab:null;}
 function urlaubAm(pn,datum){return (__store.urlaub||[]).some(u=>u.personalnummer===pn&&u.von<=datum&&datum<=u.bis);}
 // erster Tag vor dem Einsatzbeginn -> Fehlerantwort, sonst null
 function einsatzFehler(pn,liste){const ab=einsatzAbVon(pn);if(ab&&liste.some(e=>e.datum<ab))return{data:null,error:{message:"Einsatz beginnt erst am "+ab}};return null;}
 function rpc(n,a){
   a=a||{};
   if(n==="is_admin")return{data:!ALS&&istAdminAktiv(aktUid()),error:null};
   if(n==="is_hauptadmin")return{data:!ALS&&istHauptadmin(aktUid()),error:null};
   if(n==="current_personalnummer")return{data:ALS,error:null};
   if(n==="boerse_freigeben"){
     if(ALS)return{data:null,error:{message:"Nur fuer Admins."}};
     if(Date.now()>=schlussMs(a.p_datum,a.p_beginn))return{data:null,error:{message:"Zu spaet: Die Schicht beginnt in weniger als 1 Stunde. Bitte telefonisch regeln."}};
     if(a.p_von){const i=__store.planung.findIndex(p=>p.personalnummer===a.p_von&&p.datum===a.p_datum&&u5(p.beginn)===u5(a.p_beginn));
       if(i<0)return{data:null,error:{message:"Diese Schicht ist in der veroeffentlichten Planung nicht (mehr) vorhanden. Bitte neu laden."}};__store.planung.splice(i,1);}
     const ang={id:++folge,kw_start_datum:a.p_kw,datum:a.p_datum,schicht_id:a.p_schicht_id,beginn:u5(a.p_beginn)+":00",ende:u5(a.p_ende)+":00",status:"frei",frei_von:a.p_von||null,uebernommen_von:null,erstellt_am:new Date().toISOString(),erledigt_am:null};
     __store.boerse_angebot=__store.boerse_angebot||[];__store.boerse_angebot.push(ang);
     const aktiv=new Set(__store.employees.filter(e=>e.aktiv).map(e=>e.personalnummer));
     const ber=Array.from(new Set(a.p_berechtigt||[])).filter(pn=>aktiv.has(pn)&&pn!==a.p_von&&!__store.planung.some(p=>p.personalnummer===pn&&p.datum===a.p_datum));
     __store.boerse_berechtigt=(__store.boerse_berechtigt||[]).concat(ber.map(pn=>({angebot_id:ang.id,personalnummer:pn})));
     aenderung(ang,a.p_von?"freigegeben":"zusatz",a.p_von||null,"admin");nachzaehlen(a.p_kw);__save();__LOG.push("freigeben "+ang.id+" "+ber.length);
     return{data:{id:ang.id,berechtigt:ber.length},error:null};}
   if(n==="boerse_zuruecknehmen"){
     if(ALS)return{data:null,error:{message:"Nur fuer Admins."}};
     const ang=(__store.boerse_angebot||[]).find(x=>x.id===a.p_id);if(!ang)return{data:null,error:{message:"Angebot nicht gefunden."}};
     if(ang.status!=="frei")return{data:{ok:false,status:ang.status},error:null};
     ang.status="zurueckgenommen";ang.erledigt_am=new Date().toISOString();aenderung(ang,"zurueckgenommen",null,"admin");__save();return{data:{ok:true,status:ang.status},error:null};}
   if(n==="boerse_meine_angebote"){
     if(!ALS)return{data:[],error:null};
     const ids=new Set((__store.boerse_berechtigt||[]).filter(b=>b.personalnummer===ALS).map(b=>b.angebot_id));
     const l=(__store.boerse_angebot||[]).filter(x=>ids.has(x.id)&&x.status==="frei"&&Date.now()<schlussMs(x.datum,x.beginn)&&!__store.planung.some(p=>p.personalnummer===ALS&&p.datum===x.datum))
       .map(x=>({id:x.id,datum:x.datum,schicht_id:x.schicht_id,beginn:x.beginn,ende:x.ende}));
     return{data:l,error:null};}
   if(n==="boerse_uebernehmen"){
     if(!ALS)return{data:null,error:{message:"Nicht angemeldet."}};
     const ang=(__store.boerse_angebot||[]).find(x=>x.id===a.p_id);
     if(!ang)return{data:{ok:false,grund:"vergeben"},error:null};
     if(!(__store.boerse_berechtigt||[]).some(b=>b.angebot_id===ang.id&&b.personalnummer===ALS))return{data:{ok:false,grund:"vergeben"},error:null};/* 0024: einheitlich wie vergeben */
     if(ang.status!=="frei")return{data:{ok:false,grund:"vergeben"},error:null};
     if(Date.now()>=schlussMs(ang.datum,ang.beginn))return{data:{ok:false,grund:"zu_spaet"},error:null};
     if(__store.planung.some(p=>p.personalnummer===ALS&&p.datum===ang.datum))return{data:{ok:false,grund:"schon_eingeplant"},error:null};
     {const ef=einsatzFehler(ALS,[ang]);if(ef)return ef;}
     if(urlaubAm(ALS,ang.datum))return{data:null,error:{message:"Du hast an diesem Tag Urlaub eingetragen."}};
     __store.planung.push({id:++folge,personalnummer:ALS,datum:ang.datum,schicht_id:ang.schicht_id,beginn:ang.beginn,ende:ang.ende,kw_start_datum:ang.kw_start_datum});
     ang.status="uebernommen";ang.uebernommen_von=ALS;ang.erledigt_am=new Date().toISOString();aenderung(ang,"uebernommen",ALS,"boerse");nachzaehlen(ang.kw_start_datum);__save();
     return{data:{ok:true,datum:ang.datum,beginn:ang.beginn,ende:ang.ende},error:null};}
   if(n==="fedex_datei_vermerken"){
     if(ALS)return{data:null,error:{message:"Nur fuer Admins."}};
     const am=new Date().toISOString();const st=(__store.planung_stand||[]).find(s=>s.kw_start_datum===a.p_kw);if(st)st.fedex_datei_am=am;__save();return{data:am,error:null};}
   if(n==="push_abo_speichern"){__store.push_abo=(__store.push_abo||[]).filter(x=>x.endpoint!==a.p_endpoint);__store.push_abo.push({endpoint:a.p_endpoint,personalnummer:ALS,sprache:a.p_sprache});__save();__LOG.push("push_abo "+(ALS||"admin")+" "+a.p_sprache);return{data:{ok:true},error:null};}
   if(n==="push_abo_loeschen"){const vor=(__store.push_abo||[]).length;__store.push_abo=(__store.push_abo||[]).filter(x=>x.endpoint!==a.p_endpoint);__save();return{data:{ok:true,geloescht:vor-__store.push_abo.length},error:null};}
   if(n==="push_status"){if(ALS)return{data:null,error:{message:"Nur fuer Admins."}};const m={};(__store.push_abo||[]).filter(x=>x.personalnummer&&__store.employees.some(e=>e.aktiv&&e.personalnummer===x.personalnummer)).forEach(x=>{m[x.personalnummer]=(m[x.personalnummer]||0)+1;});return{data:Object.keys(m).map(pn=>({personalnummer:pn,geraete:m[pn],zuletzt:new Date().toISOString()})),error:null};}
   if(n==="einstellung_setzen"){if(ALS)return{data:null,error:{message:"Nur fuer Admins."}};if(a.p_schluessel!=="push_erinnerung_stunden")return{data:null,error:{message:"Diese Einstellung kann hier nicht geaendert werden."}};const w=String(a.p_wert||"");if(w&&!/^[0-9]{1,3}(,[0-9]{1,3}){0,2}$/.test(w))return{data:null,error:{message:"Erinnerungszeiten: 1 bis 3 Zahlen, mit Komma getrennt (z. B. 24,3)."}};__store.app_einstellungen=(__store.app_einstellungen||[]).filter(x=>x.schluessel!==a.p_schluessel);__store.app_einstellungen.push({schluessel:a.p_schluessel,wert:w});__save();return{data:{ok:true},error:null};}
   if(n==="muss_passwort_aendern")return{data:!ALS&&vertretungMussPw(aktUid()),error:null};
   if(n==="aktive_woche"||n==="get_or_create_week")return{data:START,error:null};
   if(n==="planung_stand_lesen"){const adm=!ALS&&istAdminAktiv(aktUid());const kws=a.p_kws||[];return{data:(__store.planung_stand||[]).filter(s=>kws.includes(s.kw_start_datum)).map(s=>({kw_start_datum:s.kw_start_datum,aktualisiert_am:s.aktualisiert_am,anzahl:adm?s.anzahl:null,fedex_datei_am:adm?(s.fedex_datei_am||null):null})),error:null};}
   if(n==="wochen_vorausanlegen"){for(let i=0;i<4;i++)wocheAnlegen(plusTage(START,7*i));__save();return{data:4,error:null};}
   if(n==="woche_aus_standard_neu_laden"){schichtenAusStandard(a.p_kw_start);__save();__LOG.push("neu_laden "+a.p_kw_start);return{data:15,error:null};}
   if(n==="tag_sperren"){const t=__store.week_days.find(x=>x.datum===a.p_datum);if(!t)return{data:null,error:{message:"Tag nicht gefunden"}};
     t.gesperrt=!!a.p_gesperrt;t.grund=a.p_gesperrt?(a.p_grund||null):null;
     if(a.p_gesperrt)__store.availability=__store.availability.filter(v=>v.datum!==a.p_datum);__save();return{data:null,error:null};}
   if(n==="nachfrist_oeffnen"){
     const min=a.p_minuten==null?10:a.p_minuten;
     if(min<0||min>60)return{data:null,error:{message:"Minuten muessen zwischen 0 und 60 liegen."}};
     if(!__store.employees.some(e=>e.aktiv&&e.personalnummer===a.p_personalnummer))return{data:null,error:{message:"Personalnummer ist nicht aktiv."}};
     const bis=new Date(Date.now()+min*60000).toISOString();
     __store.nachfrist=__store.nachfrist||[];
     const v=__store.nachfrist.find(x=>x.personalnummer===a.p_personalnummer&&x.kw_start_datum===START);
     if(v){v.bis=bis;v.geoeffnet_am=new Date().toISOString();}else __store.nachfrist.push({personalnummer:a.p_personalnummer,kw_start_datum:START,bis:bis,geoeffnet_am:new Date().toISOString()});
     __save();__LOG.push("nachfrist "+a.p_personalnummer+" "+min);return{data:{kw_start_datum:START,bis:bis},error:null};}
   if(n==="abgabe_fuer_person"){
     // Admin gibt fuer eine Person ab (ohne Fristpruefung), Woche = aktive_woche
     // wie is_admin() ab 0018: Haupt-Admin ODER aktive Vertretung
     if(ALS||!istAdminAktiv(aktUid()))return{data:null,error:{message:"Nur fuer Admins."}};
     const pn=a.p_personalnummer,kw=START;let liste=a.p_eintraege||[];
     if(!__store.employees.some(e=>e.aktiv&&e.personalnummer===pn))return{data:null,error:{message:"Personalnummer ist nicht aktiv."}};
     const gesperrt=new Set((__store.week_days||[]).filter(t=>t.kw_start_datum===kw&&t.gesperrt).map(t=>t.datum));
     for(const e of liste){
       const ok=(__store.week_shifts||[]).some(s=>s.kw_start_datum===kw&&s.aktiv&&s.datum===e.datum&&s.schicht_id===e.schicht_id)&&!gesperrt.has(e.datum);
       if(!ok)return{data:null,error:{message:"Ungueltige Schicht"}};}
     {const ef=einsatzFehler(pn,liste);if(ef)return ef;}
     liste=liste.filter(e=>!urlaubAm(pn,e.datum));   // Urlaubstage still verwerfen (0023)
     const am=new Date().toISOString();
     __store.submissions=__store.submissions||[];
     const sub=__store.submissions.find(s=>s.kw_start_datum===kw&&s.personalnummer===pn);
     if(sub){sub.max_schichten=a.p_max_schichten;sub.abgegeben_am=am;sub.hinweis=null;}
     else __store.submissions.push({kw_start_datum:kw,personalnummer:pn,max_schichten:a.p_max_schichten,hinweis:null,abgegeben_am:am});
     __store.availability=(__store.availability||[]).filter(v=>!(v.kw_start_datum===kw&&v.personalnummer===pn))
       .concat(liste.map(e=>({kw_start_datum:kw,personalnummer:pn,datum:e.datum,schicht_id:e.schicht_id})));
     __save();__LOG.push("abgabe_fuer_person "+pn+" "+liste.length);return{data:am,error:null};}
   if(n==="abgabe_speichern"){
     // Mitarbeiter gibt selbst ab (Vorschau: __fake_als). Frist (oder offene Nachfrist), gueltige Schichten,
     // Einsatzbeginn (0022: Fehler, nichts gespeichert), Urlaubstage still verworfen (0023).
     if(!ALS)return{data:null,error:{message:"Nicht angemeldet."}};
     const pn=ALS,kw=a.p_kw_start;let liste=a.p_eintraege||[];
     if(!__store.employees.some(e=>e.aktiv&&e.personalnummer===pn))return{data:null,error:{message:"Personalnummer ist nicht aktiv."}};
     const w=(__store.weeks||[]).find(x=>x.kw_start_datum===kw);
     if(!w)return{data:null,error:{message:"Woche nicht gefunden"}};
     const nf=(__store.nachfrist||[]).some(x=>x.personalnummer===pn&&x.kw_start_datum===kw&&new Date(x.bis).getTime()>Date.now());
     if(new Date(w.abgabefrist).getTime()<=Date.now()&&!nf)return{data:null,error:{message:"Die Abgabefrist ist abgelaufen."}};
     const gesperrt=new Set((__store.week_days||[]).filter(t=>t.kw_start_datum===kw&&t.gesperrt).map(t=>t.datum));
     for(const e of liste){
       const ok=(__store.week_shifts||[]).some(s=>s.kw_start_datum===kw&&s.aktiv&&s.datum===e.datum&&s.schicht_id===e.schicht_id)&&!gesperrt.has(e.datum);
       if(!ok)return{data:null,error:{message:"Ungueltige Schicht"}};}
     {const ef=einsatzFehler(pn,liste);if(ef)return ef;}
     const vorher=liste.length;liste=liste.filter(e=>!urlaubAm(pn,e.datum));
     const am=new Date().toISOString();
     __store.submissions=__store.submissions||[];
     const sub=__store.submissions.find(s=>s.kw_start_datum===kw&&s.personalnummer===pn);
     if(sub){sub.max_schichten=a.p_max_schichten;sub.abgegeben_am=am;sub.hinweis=a.p_hinweis||null;}
     else __store.submissions.push({kw_start_datum:kw,personalnummer:pn,max_schichten:a.p_max_schichten,hinweis:a.p_hinweis||null,abgegeben_am:am});
     __store.availability=(__store.availability||[]).filter(v=>!(v.kw_start_datum===kw&&v.personalnummer===pn))
       .concat(liste.map(e=>({kw_start_datum:kw,personalnummer:pn,datum:e.datum,schicht_id:e.schicht_id})));
     __save();__LOG.push("abgabe_speichern "+pn+" "+liste.length+" (Urlaub verworfen: "+(vorher-liste.length)+")");return{data:am,error:null};}
   if(n==="urlaub_speichern"){
     // gleiche Regeln wie 0023 (eigene Person, bis>=von, bis-von<=365, bis>=heute, hoechstens 20 laufende Eintraege)
     if(!ALS)return{data:null,error:{message:"Nur fuer Mitarbeitende."}};
     const von=String(a.p_von||""),bis=String(a.p_bis||""),heute=heuteIso();
     if(!ISO_MUSTER.test(von)||!ISO_MUSTER.test(bis))return{data:null,error:{message:"Bitte Zeitraum angeben."}};
     if(bis<von)return{data:null,error:{message:"Das Ende liegt vor dem Beginn."}};
     if((Date.parse(bis+"T00:00:00Z")-Date.parse(von+"T00:00:00Z"))/86400000>365)return{data:null,error:{message:"Hoechstens 366 Tage am Stueck."}};
     if(bis<heute)return{data:null,error:{message:"Der Zeitraum liegt in der Vergangenheit."}};
     __store.urlaub=__store.urlaub||[];
     if(__store.urlaub.filter(u=>u.personalnummer===ALS&&u.bis>=heute).length>=20)return{data:null,error:{message:"Hoechstens 20 Urlaubseintraege."}};
     const z={id:++folge,personalnummer:ALS,von:von,bis:bis,erstellt_am:new Date().toISOString()};
     __store.urlaub.push(z);
     // Verfuegbarkeiten in noch bearbeitbaren Wochen (Frist nicht vorbei) loeschen
     const offen=new Set((__store.weeks||[]).filter(x=>new Date(x.abgabefrist).getTime()>Date.now()).map(x=>x.kw_start_datum));
     const vorher=(__store.availability||[]).length;
     __store.availability=(__store.availability||[]).filter(v=>!(v.personalnummer===ALS&&offen.has(v.kw_start_datum)&&von<=v.datum&&v.datum<=bis));
     const ab=von>heute?von:heute;
     const eingeplant=(__store.planung||[]).filter(p=>p.personalnummer===ALS&&p.datum>=ab&&p.datum<=bis).length;
     __save();__LOG.push("urlaub_speichern "+ALS+" "+von+" "+bis+" geloescht:"+(vorher-__store.availability.length)+" eingeplant:"+eingeplant);
     return{data:{id:z.id,eingeplant:eingeplant},error:null};}
   if(n==="urlaub_loeschen"){
     if(!ALS)return{data:null,error:{message:"Nur fuer Mitarbeitende."}};
     const i=(__store.urlaub||[]).findIndex(u=>u.id===Number(a.p_id)&&u.personalnummer===ALS);
     if(i<0)return{data:null,error:{message:"Eintrag nicht gefunden."}};
     __store.urlaub.splice(i,1);__save();__LOG.push("urlaub_loeschen "+a.p_id);return{data:null,error:null};}
   if(n==="einsatz_ab_setzen"){
     // gleiche Regeln wie 0022: nur Admin, hoechstens 1000 Eintraege, unbekannte Personalnummern uebersprungen
     if(ALS||!istAdminAktiv(aktUid()))return{data:null,error:{message:"Nur fuer Admins."}};
     const liste=Array.isArray(a.p_eintraege)?a.p_eintraege:[];
     if(liste.length>1000)return{data:null,error:{message:"Hoechstens 1000 Eintraege."}};
     for(const e of liste){const d=e&&e.einsatz_ab;if(d!=null&&!ISO_MUSTER.test(String(d)))return{data:null,error:{message:"Ungueltiges Datum: "+String(d).slice(0,20)}};}
     let anzahl=0;
     liste.forEach(e=>{const m=e&&(__store.employees||[]).find(x=>x.personalnummer===String(e.personalnummer));if(!m||!m.aktiv)return;const neu=e.einsatz_ab||null;if((m.einsatz_ab||null)===neu)return;m.einsatz_ab=neu;anzahl++;});
     __save();__LOG.push("einsatz_ab_setzen "+anzahl);return{data:anzahl,error:null};}
   if(n==="planung_ersetzen"){
     const kw=a.kw,liste=a.eintraege||[];
     if(!kw||new Date(kw+"T00:00:00Z").getUTCDay()!==1)return{data:null,error:{message:"kw muss ein Montag sein"}};
     const aktiv=new Set(__store.employees.filter(e=>e.aktiv).map(e=>e.personalnummer));
     for(const e of liste){if(!aktiv.has(e.personalnummer))return{data:null,error:{message:"Personalnummer "+e.personalnummer+" ist nicht aktiv"}};}
     __store.planung.filter(p=>p.kw_start_datum===kw).forEach(p=>__store.planung_historie.push(Object.assign({},p,{id:++folge,gesichert_am:new Date().toISOString()})));
     __store.planung=__store.planung.filter(p=>p.kw_start_datum!==kw).concat(liste.map(e=>Object.assign({id:++folge,kw_start_datum:kw},e)));
     const st=__store.planung_stand.find(s=>s.kw_start_datum===kw);const stand={kw_start_datum:kw,aktualisiert_am:new Date().toISOString(),anzahl:liste.length};
     if(st)Object.assign(st,stand);else __store.planung_stand.push(stand);
     (__store.boerse_angebot||[]).filter(x=>x.kw_start_datum===kw&&x.status==="frei").forEach(x=>{aenderung(x,"geschlossen",null,"admin");x.status="geschlossen";x.erledigt_am=new Date().toISOString();});
     __save();return{data:{erwartet:liste.length,eingefuegt:liste.length},error:null};}
   if(n==="admin_einstellung_setzen"){
     // gleiche Regeln wie supabase/migrations/0020 (Admin, nur fedex_mail_an, 0 bis 10 Adressen)
     if(ALS||!istAdminAktiv(aktUid()))return{data:null,error:{message:"Nur fuer Admins."}};
     if(a.p_schluessel!=="fedex_mail_an")return{data:null,error:{message:"Diese Einstellung kann hier nicht geaendert werden."}};
     let wert=String(a.p_wert==null?"":a.p_wert).trim();
     if(wert.length>1000)return{data:null,error:{message:"Zu lang (hoechstens 1000 Zeichen)."}};
     const liste=[];
     for(const teil of wert.split(/[;,]/).map(x=>x.trim()).filter(x=>x)){
       if(!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}$/.test(teil)||teil.length>254)return{data:null,error:{message:"Keine gueltige E-Mail-Adresse: "+teil.slice(0,80)}};
       if(!liste.some(x=>x.toLowerCase()===teil.toLowerCase()))liste.push(teil);
     }
     if(liste.length>10)return{data:null,error:{message:"Hoechstens 10 E-Mail-Adressen."}};
     wert=liste.join("; ");
     __store.admin_einstellungen=(__store.admin_einstellungen||[]).filter(z=>z.schluessel!==a.p_schluessel);
     __store.admin_einstellungen.push({schluessel:a.p_schluessel,wert:wert,geaendert_am:new Date().toISOString()});
     __save();__LOG.push("admin_einstellung_setzen "+a.p_schluessel+" "+liste.length);return{data:{ok:true,wert:wert},error:null};}
   return{data:null,error:{message:"RPC "+n+" ist in der Vorschau nicht vorhanden"}};
 }
 function funktion(name,opts){
   const body=(opts&&opts.body)||{};
   // wie die echten Functions: ohne Sitzung 401, gesperrte Vertretung/kein Admin 403
   if(!ALS&&["import-stammliste","mitarbeiter-verwalten","reset-passwort","push-senden","vertretung-verwalten"].indexOf(name)>=0){
     if(!aktUid())return fnFehler(401,"Nicht angemeldet.");
     if(!istAdminAktiv(aktUid()))return fnFehler(403,"Keine Admin-Berechtigung.");
   }
   if(name==="vertretung-verwalten")return vertretungVerwalten(body);
   if(name==="import-stammliste"){
     const liste=body.eintraege||[];const fehler=[];const gesehen=new Set();
     if(!liste.length)fehler.push("Die Liste ist leer.");
     liste.forEach((e,i)=>{const pn=String(e.personalnummer||"");const pw=String(e.passwort||"");
       if(!PN_MUSTER.test(pn))fehler.push("Zeile "+(i+2)+": Personalnummer \\""+pn+"\\" ist ungültig.");
       else if(gesehen.has(pn.toLowerCase()))fehler.push("Zeile "+(i+2)+": Personalnummer "+pn+" doppelt.");
       gesehen.add(pn.toLowerCase());
       if(pw.length<6||pw.length>72)fehler.push("Zeile "+(i+2)+": Passwort für "+pn+" muss 6 bis 72 Zeichen haben.");});
     if(fehler.length)return{data:{ok:false,fehler:fehler.slice(0,25)},error:null};
     const vorhanden=new Map(__store.employees.map(e=>[e.personalnummer,e]));
     const neu=[],geaendert=[],reaktiviert=[],unveraendert=[];
     liste.forEach(e=>{const v=vorhanden.get(e.personalnummer);
       if(!v)neu.push(e.personalnummer);else if(!v.aktiv)reaktiviert.push(e.personalnummer);
       else if(v.__pw!==e.passwort)geaendert.push(e.personalnummer);else unveraendert.push(e.personalnummer);});
     const inListe=new Set(liste.map(e=>e.personalnummer));
     const deaktiviert=__store.employees.filter(e=>e.aktiv&&!inListe.has(e.personalnummer)).map(e=>e.personalnummer);
     if(body.modus==="anwenden"){
       liste.forEach(e=>{const v=vorhanden.get(e.personalnummer);if(v){v.aktiv=true;v.__pw=e.passwort;}else __store.employees.push({personalnummer:e.personalnummer,aktiv:true,__pw:e.passwort});});
       deaktiviert.forEach(pn=>{vorhanden.get(pn).aktiv=false;});
       __save();
     }
     return{data:{ok:true,modus:body.modus,zusammenfassung:{neu:neu.length,geaendert:geaendert.length,deaktiviert:deaktiviert.length,reaktiviert:reaktiviert.length,unveraendert:unveraendert.length},neu,geaendert,deaktiviert,reaktiviert},error:null};
   }
   if(name==="reset-passwort"){
     const v=__store.employees.find(e=>e.personalnummer===body.personalnummer);
     if(!v)return{data:{ok:false,fehler:["Personalnummer unbekannt."]},error:null};
     if(!v.aktiv)return{data:{ok:false,fehler:["Zugang ist deaktiviert."]},error:null};
     if(String(body.passwort||"").length<6)return{data:{ok:false,fehler:["Passwort zu kurz."]},error:null};
     v.__pw=body.passwort;__save();return{data:{ok:true,personalnummer:v.personalnummer},error:null};
   }
   if(name==="mitarbeiter-verwalten"){
     // gleiche Regeln wie supabase/functions/mitarbeiter-verwalten
     const a=body.aktion;
     if(a==="anlegen"||a==="reaktivieren"){
       const pn=String(body.personalnummer||"").trim(),pw=String(body.passwort||"").trim();
       if(!PN_MUSTER.test(pn))return{data:{ok:false,fehler:["Personalnummer \\""+pn+"\\" enthaelt unerlaubte Zeichen."]},error:null};
       if(pw.length<10||pw.length>72)return{data:{ok:false,fehler:["Startpasswort muss mindestens 10 Zeichen haben."]},error:null};
       const v=__store.employees.find(e=>e.personalnummer===pn);
       if(v&&v.aktiv)return{data:{ok:false,fehler:["Personalnummer "+pn+" hat bereits einen aktiven Zugang."]},error:null};
       if(a==="reaktivieren"&&!v)return{data:{ok:false,fehler:["Personalnummer "+pn+" ist nicht angelegt."]},error:null};
       if(__store.employees.some(e=>e.personalnummer!==pn&&e.personalnummer.toLowerCase()===pn.toLowerCase()))return{data:{ok:false,fehler:["Nur Gross/Klein verschieden."]},error:null};
       if(v){v.aktiv=true;v.__pw=pw;}else __store.employees.push({personalnummer:pn,aktiv:true,__pw:pw});
       __save();__LOG.push("mv "+a+" "+pn);return{data:{ok:true,aktion:a,personalnummer:pn,reaktiviert:!!v},error:null};
     }
     if(a==="deaktivieren"){
       const pns=Array.from(new Set((body.personalnummern||[]).map(x=>String(x||"").trim()).filter(x=>x)));
       if(!pns.length)return{data:{ok:false,fehler:["Keine Personalnummer angegeben."]},error:null};
       const unbekannt=pns.filter(pn=>!__store.employees.some(e=>e.personalnummer===pn));
       if(unbekannt.length)return{data:{ok:false,fehler:["Nicht angelegt: "+unbekannt.join(", ")]},error:null};
       const ziel=pns.filter(pn=>__store.employees.find(e=>e.personalnummer===pn).aktiv);
       const aktivVorher=__store.employees.filter(e=>e.aktiv).length;
       if(ziel.length>=3&&ziel.length>aktivVorher/2&&Number(body.bestaetigt)!==ziel.length)return{data:{ok:false,fehler:["Das wuerde "+ziel.length+" von "+aktivVorher+" aktiven Zugaengen deaktivieren. Bitte ausdruecklich bestaetigen."]},error:null};
       ziel.forEach(pn=>{__store.employees.find(e=>e.personalnummer===pn).aktiv=false;});
       __save();__LOG.push("mv deaktivieren "+ziel.join(","));return{data:{ok:true,aktion:a,deaktiviert:ziel.length,schon_inaktiv:pns.length-ziel.length,probleme:[]},error:null};
     }
     return{data:{ok:false,fehler:["Unbekannte Aktion."]},error:null};
   }
   if(name==="passwort-setzen"){
     if(ALS)return{data:{ok:true},error:null};   // Mitarbeiter-Vorschau wie bisher
     // Vertretung: Regeln wie supabase/functions/passwort-setzen (mind. 12 Zeichen, max. 72, Ziffer, Sonderzeichen)
     const uid=aktUid(),z=adminZeileVon(uid),k=(__store.__konten||[]).find(x=>x.id===uid);
     if(!uid)return fnFehler(401,"Nicht angemeldet.");
     if(!z||z.rolle!=="disponent"||z.aktiv!==true||!k)return fnFehler(403,"Kein Mitarbeiter-Zugang.");
     const pw=String(body.passwort||"");
     if(pw.length<12)return fnFehler(400,"Passwort muss mindestens 12 Zeichen haben.");
     if(pw.length>72)return fnFehler(400,"Passwort darf hoechstens 72 Zeichen haben.");
     if(!/[0-9]/.test(pw))return fnFehler(400,"Passwort muss mindestens eine Ziffer enthalten.");
     if(!/[^A-Za-z0-9]/.test(pw))return fnFehler(400,"Passwort muss mindestens ein Sonderzeichen enthalten.");
     if(z.muss_pw_aendern===true&&k.__pw===pw)return fnFehler(400,"Das neue Passwort darf nicht dem Startpasswort entsprechen.");
     k.__pw=pw;z.muss_pw_aendern=false;__save();__LOG.push("passwort-setzen vertretung "+uid);
     return{data:{ok:true},error:null};
   }
   if(name==="push-senden"){
     // Nachbau: zaehlt nur, sendet nichts (die echte Function waehlt die Empfaenger in der Datenbank)
     if(ALS)return{data:{ok:false,fehler:"Nur fuer Admins."},error:null};
     if(body.aktion==="test")return{data:{geraete:1,gesendet:1,entfernt:0,fehler:0},error:null};
     if(body.aktion==="boerse"){const abos=__store.push_abo||[];const n=(__store.boerse_berechtigt||[]).filter(b=>b.angebot_id===body.angebot_id).reduce((s,b)=>s+abos.filter(x=>x.personalnummer===b.personalnummer).length,0);__LOG.push("push boerse "+body.angebot_id+" "+n);return{data:{geraete:n,gesendet:n,entfernt:0,fehler:0},error:null};}
     if(body.aktion==="plan"){
       // je Woche hoechstens einmal (wie push_plan_log): erst 3 Geraete, danach schon:true
       const kw=String(body.kw||"");
       if(!/^\\d{4}-\\d{2}-\\d{2}$/.test(kw)||new Date(kw+"T00:00:00Z").getUTCDay()!==1)return fnFehler(400,"kw muss ein Montag sein (JJJJ-MM-TT).");
       __store.push_plan_log=__store.push_plan_log||[];
       if(__store.push_plan_log.some(z=>z.kw_start_datum===kw)){__LOG.push("push plan "+kw+" schon");return{data:{geraete:0,gesendet:0,entfernt:0,fehler:0,schon:true},error:null};}
       __store.push_plan_log.push({kw_start_datum:kw,gesendet_am:new Date().toISOString(),empfaenger:3});__save();
       __LOG.push("push plan "+kw+" 3");return{data:{geraete:3,gesendet:3,entfernt:0,fehler:0},error:null};
     }
     return{data:{ok:false,fehler:"Unbekannte Aktion."},error:null};
   }
   return{data:{ok:false,fehler:["Funktion "+name+" ist in der Vorschau nicht vorhanden."]},error:null};
 }
 // Nachbau von supabase/functions/vertretung-verwalten (gleiche Regeln, erfundenes Startpasswort)
 function vertretungVerwalten(body){
   if(ALS||!istHauptadmin(aktUid()))return fnFehler(403,"Nur der Haupt-Admin darf die Vertretung verwalten.");
   const aktion=String(body.aktion||"");
   const vertretungen=()=>__store.admins.filter(z=>z.rolle==="disponent");
   function sperren(){
     const aktive=vertretungen().filter(z=>z.aktiv);
     aktive.forEach(z=>{z.aktiv=false;z.gesperrt_am=new Date().toISOString();__LOG.push("vertretung gesperrt "+z.user_id);});
     // wie die echte Function: bei ALLEN gesperrten Vertretungen Bann und Briefkasten-Loeschen idempotent nachholen
     const alle=vertretungen();
     alle.forEach(z=>{const k=__store.__konten.find(x=>x.id===z.user_id);if(k)k.gebannt=true;
       __store.tresor_zugang=__store.tresor_zugang.filter(x=>x.user_id!==z.user_id);});
     __save();return{gesperrt:aktive,nachgearbeitet:alle.length};
   }
   if(aktion==="status"){
     const a=vertretungen().find(z=>z.aktiv)||null;let v=null;
     if(a){const k=__store.tresor_zugang.find(x=>x.user_id===a.user_id)||null;
       v={user_id:a.user_id,email:a.email||null,aktiv:true,angelegt_am:a.erstellt_am||null,pw_wechsel_offen:a.muss_pw_aendern===true,briefkasten:!!k,pruefcode:k?k.pruefcode:null};}
     const frueher=vertretungen().filter(z=>!z.aktiv).map(z=>({email:z.email||null,gesperrt_am:z.gesperrt_am||null}))
       .sort((x,y)=>String(y.gesperrt_am||"").localeCompare(String(x.gesperrt_am||"")));
     return{data:{ok:true,vertretung:v,frueher:frueher},error:null};
   }
   if(aktion==="sperren"){
     const g=sperren(),n=g.gesperrt.length;
     const d={ok:true,aktion:aktion,gesperrt:n,email:n?g.gesperrt[n-1].email:null,nachgearbeitet:g.nachgearbeitet,probleme:[]};
     if(!n)d.hinweis="Es gab keine aktive Vertretung.";
     return{data:d,error:null};
   }
   if(aktion==="wechseln"){
     const email=String(body.email||"").trim().toLowerCase();
     if(!email)return fnFehler(400,"E-Mail fehlt.");
     if(email.length>254)return fnFehler(400,"E-Mail ist zu lang.");
     const m=/^([a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9])?)@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,24})$/.exec(email);
     if(!m||m[1].indexOf("..")>=0)return fnFehler(400,"E-Mail ist ungueltig.");
     if(m[2]==="ma.zig.invalid"||/[.]ma[.]zig[.]invalid$/.test(m[2]))return fnFehler(400,"Diese E-Mail-Art ist fuer Mitarbeiter-Zugaenge reserviert.");
     const konto=__store.__konten.find(k=>k.email===email)||null;
     let reaktivieren=null;
     if(konto){
       const az=adminZeileVon(konto.id);
       if(az&&az.rolle==="disponent"&&az.aktiv===true)return fnFehler(409,"Diese E-Mail gehoert bereits zur aktiven Vertretung.");
       if(!az||az.rolle!=="disponent"||az.aktiv!==false)return fnFehler(409,"Zu dieser E-Mail gibt es schon ein Anmeldekonto (Mitarbeiter oder Admin). Bitte eine andere E-Mail verwenden.");
       // fruehere Vertretung: Schluessel-Kopie noch in der Tresor-Huelle (v2)? Dann 409 kopie_im_tresor
       const zeile=(__store.app_dateien||[]).find(x=>x.schluessel==="stammliste_tresor");
       if(zeile&&zeile.inhalt_base64){
         let h=null;
         try{h=JSON.parse(atob(zeile.inhalt_base64));}catch(e){return fnFehler(500,"Interner Fehler (Tresor-Huelle unlesbar).");}
         if(h&&h.v===2&&Array.isArray(h.zugaenge)&&h.zugaenge.some(x=>x&&x.an===konto.id)){
           return fnFehler(409,"Im Tresor liegt noch eine Schluessel-Kopie dieser frueheren Vertretung. Bitte zuerst in der App den Schluessel wechseln, dann erneut versuchen.",{grund:"kopie_im_tresor"});
         }
       }
       reaktivieren=az;
     }
     const alt=sperren();
     // Startpasswort: zufaellig, 20 Zeichen (nur Vorschau, wird nirgends geloggt)
     const zeichen="abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789-_.!?#+*";
     const zz=new Uint8Array(20);crypto.getRandomValues(zz);
     let pw="";for(let i=0;i<20;i++)pw+=zeichen[zz[i]%zeichen.length];
     pw=pw.slice(0,16)+"aZ7#";
     if(reaktivieren){
       // wie die echte Function: Bann weg, neues Startpasswort, Briefkasten geloescht, Passwortwechsel Pflicht
       konto.__pw=pw;konto.gebannt=false;
       __store.tresor_zugang=__store.tresor_zugang.filter(x=>x.user_id!==konto.id);
       Object.assign(reaktivieren,{aktiv:true,gesperrt_am:null,muss_pw_aendern:true});
       __save();__LOG.push("vertretung reaktiviert "+konto.id);
       return{data:{ok:true,aktion:aktion,reaktiviert:true,user_id:konto.id,email:email,startpasswort:pw,alte_gesperrt:alt.gesperrt.some(z=>z.user_id!==konto.id),probleme:[]},error:null};
     }
     const id="vorschau-vertretung-"+(++folge);
     __store.__konten.push({id:id,email:email,__pw:pw,gebannt:false});
     __store.admins.push({user_id:id,rolle:"disponent",aktiv:true,gesperrt_am:null,email:email,erstellt_am:new Date().toISOString(),muss_pw_aendern:true});
     __save();__LOG.push("vertretung angelegt "+id);
     return{data:{ok:true,aktion:aktion,reaktiviert:false,user_id:id,email:email,startpasswort:pw,alte_gesperrt:alt.gesperrt.length>0,probleme:[]},error:null};
   }
   return fnFehler(400,"Unbekannte Aktion.");
 }
 function sitzungSetzen(uid){try{localStorage.setItem("__fake_sitzung",uid);}catch(e){}}
 function sitzungVon(uid){if(!uid)return null;const k=(__store.__konten||[]).find(x=>x.id===uid);return{user:k?{id:uid,email:k.email}:{id:uid}};}
 const client={
  auth:{
    // Mitarbeiter-Vorschau (__fake_als): wie bisher immer angemeldet
    getSession:()=>Promise.resolve({data:{session:ALS?sitzungVon(ADMIN_ID):sitzungVon(aktUid())},error:null}),
    getUser:()=>{const uid=ALS?ADMIN_ID:aktUid();return Promise.resolve(uid?{data:{user:{id:uid}},error:null}:{data:{user:null},error:{message:"Auth session missing!"}});},
    signInWithPassword:(o)=>{
      const email=String((o&&o.email)||"").trim().toLowerCase(),pw=String((o&&o.password)||"");
      if(ALS||/@ma[.]zig[.]invalid$/.test(email))return Promise.resolve({data:{},error:null}); // Mitarbeiter-Maske wie bisher
      const k=(__store.__konten||[]).find(x=>x.email===email);
      if(!k||k.__pw!==pw||k.gebannt)return Promise.resolve({data:{user:null,session:null},error:{message:"Invalid login credentials"}});
      sitzungSetzen(k.id);try{localStorage.removeItem("__fake_aal");}catch(e){}return Promise.resolve({data:{user:{id:k.id},session:sitzungVon(k.id)},error:null});
    },
    updateUser:(o)=>{const k=(__store.__konten||[]).find(x=>x.id===aktUid());if(k&&o&&o.password){k.__pw=o.password;__save();}return Promise.resolve({data:{user:k?{id:k.id}:null},error:k?null:{message:"Auth session missing!"}});},
    signOut:()=>{if(!ALS)sitzungSetzen("");try{localStorage.removeItem("__fake_aal");}catch(e){}return Promise.resolve({error:null});},
    // Zweiter Faktor (Vorschau): Code ist immer 123456. Automatisch angemeldeter Admin (ohne Login) gilt als aal2,
    // nach einer echten Anmeldung ueber die Maske ist die Sitzung aal1 -> Einrichten- bzw. Code-Maske.
    mfa:{
      getAuthenticatorAssuranceLevel:()=>{const uid=ALS?ADMIN_ID:aktUid();let aal="aal1";try{if(localStorage.getItem("__fake_sitzung")===null||localStorage.getItem("__fake_aal")===uid)aal="aal2";}catch(e){}
        const f=((__store.__mfa||{})[uid]||[]).some(x=>x.status==="verified");return Promise.resolve({data:{currentLevel:aal,nextLevel:f?"aal2":"aal1"},error:null});},
      listFactors:()=>{const uid=aktUid();const l=((__store.__mfa||{})[uid]||[]).map(x=>({id:x.id,status:x.status,factor_type:"totp"}));return Promise.resolve({data:{all:l,totp:l.filter(x=>x.status==="verified")},error:null});},
      enroll:()=>{const uid=aktUid();__store.__mfa=__store.__mfa||{};const id="faktor-"+Math.random().toString(36).slice(2,8);(__store.__mfa[uid]=__store.__mfa[uid]||[]).push({id,status:"unverified"});__save();
        return Promise.resolve({data:{id,type:"totp",totp:{qr_code:"data:image/svg+xml;utf-8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'><rect width='10' height='10' fill='%23ddd'/><rect x='2' y='2' width='6' height='6'/></svg>",secret:"VORSCHAUGEHEIMNIS",uri:""}},error:null});},
      unenroll:(o)=>{const uid=aktUid();const l=(__store.__mfa||{})[uid]||[];const f=l.find(x=>x.id===o.factorId);if(f&&f.status==="verified"&&localStorage.getItem("__fake_aal")!==uid)return Promise.resolve({data:null,error:{message:"AAL2 required"}});
        __store.__mfa[uid]=l.filter(x=>x.id!==o.factorId);__save();return Promise.resolve({data:{id:o.factorId},error:null});},
      challengeAndVerify:(o)=>{const uid=aktUid();const f=((__store.__mfa||{})[uid]||[]).find(x=>x.id===o.factorId);if(!f||o.code!=="123456")return Promise.resolve({data:null,error:{message:"Invalid TOTP code entered"}});
        f.status="verified";__save();try{localStorage.setItem("__fake_aal",uid);}catch(e){}__LOG.push("mfa_ok "+uid);return Promise.resolve({data:{},error:null});}
    }
  },
  from:builder,
  rpc:(n,a)=>Promise.resolve(rpc(n,a)),
  functions:{invoke:(n,o)=>Promise.resolve(funktion(n,o))}
 };
 window.supabase={createClient:()=>client};
})();
</script>`;
// index.html und die Modul-Dateien werden bei jedem Aufruf frisch aus dem Projekt gelesen,
// damit Aenderungen ohne Neustart sichtbar sind (Strg+F5 im Browser genuegt).
// Wegwerf-Schluesselpaar fuer die Vorschau; der private Teil wird nirgends gespeichert.
const VORSCHAU_VAPID = (function () {
  const { publicKey } = require("crypto").generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const j = publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), Buffer.from(j.x, "base64url"), Buffer.from(j.y, "base64url")]).toString("base64url");
})();
function indexBauen() {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8")
    .replace('<script src="vendor/supabase-js-2.45.4.js"></script>', fake)
    // Push sichtbar machen: Wegwerf-Schluessel nur fuer die Vorschau (ist der echte schon eingetragen, bleibt er)
    .replace('const PUSH_VAPID_OEFFENTLICH = "";', 'const PUSH_VAPID_OEFFENTLICH = "' + VORSCHAU_VAPID + '";');
  if (html.indexOf("window.__DATA") < 0) throw new Error("Supabase-Skriptzeile in index.html nicht gefunden");
  // CSP wie live, nur mit den Pruefsummen der Vorschau-Fassung (Fake-Skript statt supabase-js)
  return require("./csp.js").eintragen(html);
}
indexBauen();
const LIVE = { "/index.html": indexBauen };
["tresor.js", "planung-solver.js", "dispo-export.js", "minijob.js", "schichtboerse.js", "sperrzeiten.js", "sw.js", "manifest.webmanifest"].forEach((f) => { LIVE["/" + f] = () => fs.readFileSync(path.join(root, f), "utf8"); });
// App-Symbole (PWA) frisch aus dem Projekt
fs.readdirSync(path.join(root, "icons")).forEach((f) => { LIVE["/icons/" + f] = () => fs.readFileSync(path.join(root, "icons", f)); });

const typen = { ".html": "text/html;charset=utf-8", ".js": "text/javascript", ".xlsx": "application/octet-stream",
  ".webmanifest": "application/manifest+json", ".png": "image/png" };
http.createServer((q, r) => {
  const rel = q.url.split("?")[0].replace(/^\/$/, "/index.html");
  const f = path.join(ziel, path.normalize(rel).replace(/^(\.\.[\\/])+/, ""));
  if (!f.startsWith(ziel)) { r.writeHead(403); r.end(); return; }
  if (LIVE[rel]) {
    try { r.writeHead(200, { "content-type": typen[path.extname(rel)] }); r.end(LIVE[rel]()); }
    catch (e) { r.writeHead(500); r.end(String(e.message)); }
    return;
  }
  fs.readFile(f, (e, d) => {
    if (e) { r.writeHead(404); r.end(); return; }
    r.writeHead(200, { "content-type": typen[path.extname(f)] || "application/octet-stream" });
    r.end(d);
  });
}).listen(PORT, "127.0.0.1", () => {
  console.log("Vorschau laeuft: http://localhost:" + PORT + "/index.html   (Zuruecksetzen: ...index.html?neu)");
  console.log("Planungswoche: " + START + "  |  Erfundene Stammliste: " + path.join(ziel, "stamm_synthetisch.xlsx"));
  console.log("Beenden mit Strg+C. Nichts wird an die echte Datenbank gesendet.");
});
