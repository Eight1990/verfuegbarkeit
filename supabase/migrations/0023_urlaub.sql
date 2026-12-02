-- =====================================================================
-- 0023: Urlaub (Urlaub beim Hauptarbeitgeber) - Sperre fuer Zeitraeume
--
-- Wofuer (Entscheidung Max 2026-12-02): Kachel "Urlaub" in der App.
-- Mitarbeitende tragen einen Zeitraum von-bis ein. KEIN Grund, KEINE
-- Freigabe durch Max. Bedeutet nur: in dieser Zeit nicht verfuegbar.
-- Gilt sofort. Vertrag: lokal-werkzeuge/sperrzeiten-api.md.
--
-- Voraussetzung: 0022 ist eingespielt (employees.einsatz_ab, tag_gesperrt).
--
-- Inhalt:
--   - Tabelle urlaub (nur Personalnummer und Daten, keine Namen).
--     Lesen: eigene Zeilen (nicht waehrend Pflicht-Passwortwechsel),
--     Admin alle. Kein direktes insert/update/delete.
--   - urlaub_speichern(p_von, p_bis) -> {"id":..,"eingeplant":n}
--     Regeln: von und bis angegeben; bis >= von; bis - von <= 365
--     (hoechstens ein Jahr, gleiche Regel wie in der App);
--     bis >= heute (Europe/Berlin); hoechstens 20 Eintraege je Person,
--     deren bis >= heute; nicht waehrend Pflicht-Passwortwechsel.
--     Wirkung: Zeile anlegen; eigene Verfuegbarkeiten in [von, bis] in
--     Wochen, die noch bearbeitbar sind (woche_bearbeitbar), loeschen.
--     "eingeplant" = Zahl geplanter Schichten (planung) der Person in
--     [max(von, heute), bis]. Die App sagt dann: "Du bist in dieser Zeit
--     schon eingeplant - bitte melde dich bei Max."
--   - urlaub_loeschen(p_id): nur die eigene Zeile. Geloeschte
--     Verfuegbarkeiten kommen nicht zurueck (neu abgeben).
--   - tag_gesperrt(pn, datum) liefert jetzt auch 'urlaub'
--     ('einsatz' hat Vorrang). Damit sperrt die Policy
--     availability_insert_eigene (aus 0022) Urlaubstage automatisch.
--   - abgabe_speichern / abgabe_fuer_person: Eintraege an Urlaubstagen
--     werden still verworfen (nicht eingefuegt, kein Fehler). Die
--     Einsatz-Sperre aus 0022 bleibt (Fehler, alles oder nichts).
--   - boerse_uebernehmen: an einem Urlaubstag Fehler
--     "Du hast an diesem Tag Urlaub eingetragen."
--   - loeschfrist_anwenden: Stand 0021 plus Urlaub, dessen
--     bis + 7 < Grenze; im Ergebnis neu "urlaub_geloescht".
--   - push_erinnerung_faellig: Stand 0017; keine Erinnerung an Personen,
--     die an allen offenen Tagen der Woche Urlaub haben oder deren
--     einsatz_ab nach dem letzten offenen Tag der Woche liegt.
--
-- Randfaelle:
--   - Admins (auch Vertretung) stehen nicht in employees:
--     current_personalnummer() ist fuer sie null -> urlaub_speichern und
--     urlaub_loeschen enden mit "Nicht angemeldet oder Personalnummer
--     deaktiviert." (wie abgabe_speichern).
--   - Deaktivierte Personen: current_personalnummer() ist null -> gleicher
--     Fehler.
--   - Ueberlappende Urlaube sind erlaubt (zaehlen einzeln bei der 20er-Grenze).
--   - Verfuegbarkeiten in Wochen nach Fristende (nicht mehr bearbeitbar)
--     bleiben stehen; die App filtert Urlaubstage beim Planen heraus.
--   - Eine geplante Schicht wird NICHT automatisch entfernt; nur
--     "eingeplant" meldet sie.
--   - Direktes Einfuegen in availability an einem Urlaubstag scheitert mit
--     der allgemeinen RLS-Meldung (still verworfen wird nur in den RPCs).
--
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> einfuegen -> Run.
-- Kann gefahrlos mehrfach ausgefuehrt werden.
-- Reihenfolge beim Veroeffentlichen: ERST 0022, DANN diese Migration,
-- DANN die App (index.html). Die alte App laeuft mit der Migration
-- unveraendert weiter (ohne Urlaubseintraege aendert sich nichts).
-- =====================================================================

-- ---------------------------------------------------------------------
-- Tabelle urlaub
-- ---------------------------------------------------------------------
create table if not exists public.urlaub (
  id              bigint generated always as identity primary key,
  personalnummer  text not null references public.employees(personalnummer) on delete cascade,
  von             date not null,
  bis             date not null,
  erstellt_am     timestamptz default now(),
  constraint urlaub_bis_nach_von check (bis >= von)
);
create index if not exists urlaub_pn_bis_idx on public.urlaub (personalnummer, bis);

comment on table public.urlaub is
  'Urlaub beim Hauptarbeitgeber: in diesem Zeitraum nicht verfuegbar. Nur Personalnummer und Daten. Schreiben nur ueber urlaub_speichern/urlaub_loeschen (0023).';

alter table public.urlaub enable row level security;
revoke all on public.urlaub from anon, authenticated;
grant select on public.urlaub to authenticated;

drop policy if exists urlaub_select_eigene on public.urlaub;
create policy urlaub_select_eigene on public.urlaub
  for select to authenticated
  using (personalnummer = public.current_personalnummer()
         and not public.muss_passwort_aendern());

drop policy if exists urlaub_admin_select on public.urlaub;
create policy urlaub_admin_select on public.urlaub
  for select to authenticated
  using (public.is_admin());

-- ---------------------------------------------------------------------
-- tag_gesperrt: Stand 0022 plus 'urlaub' ('einsatz' hat Vorrang)
-- ---------------------------------------------------------------------
create or replace function public.tag_gesperrt(p_pn text, p_datum date)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select case
    when p_pn is null or p_datum is null then null
    -- Nicht-Admins bekommen nur Antworten zur eigenen Personalnummer
    when not (auth.uid() is null
              or public.is_admin()
              or p_pn = public.current_personalnummer()) then null
    when exists (select 1 from public.employees e
                  where e.personalnummer = p_pn
                    and e.einsatz_ab is not null
                    and p_datum < e.einsatz_ab) then 'einsatz'
    when exists (select 1 from public.urlaub u
                  where u.personalnummer = p_pn
                    and p_datum between u.von and u.bis) then 'urlaub'
    else null
  end;
$fn$;
revoke all on function public.tag_gesperrt(text, date) from public, anon;
grant execute on function public.tag_gesperrt(text, date) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- urlaub_speichern (eigene Person)
-- ---------------------------------------------------------------------
create or replace function public.urlaub_speichern(p_von date, p_bis date)
returns json
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_pn        text := public.current_personalnummer();
  v_heute     date := public.heute_berlin();
  v_id        bigint;
  v_offen     int;
  v_eingeplant int;
begin
  if v_pn is null then
    raise exception 'Nicht angemeldet oder Personalnummer deaktiviert.';
  end if;
  if public.muss_passwort_aendern() then
    raise exception 'Bitte zuerst das Passwort aendern.';
  end if;

  if p_von is null or p_bis is null then
    raise exception 'Bitte Von und Bis angeben.';
  end if;
  if p_bis < p_von then
    raise exception 'Bis darf nicht vor Von liegen.';
  end if;
  if p_bis - p_von > 365 then
    raise exception 'Urlaub darf hoechstens ein Jahr lang sein.';
  end if;
  if p_bis < v_heute then
    raise exception 'Der Urlaub liegt in der Vergangenheit.';
  end if;

  -- Gleichzeitige Aufrufe derselben Person nacheinander abarbeiten
  perform 1 from public.employees e where e.personalnummer = v_pn for update;

  select count(*) into v_offen
    from public.urlaub u
   where u.personalnummer = v_pn
     and u.bis >= v_heute;
  if v_offen >= 20 then
    raise exception 'Hoechstens 20 laufende oder kommende Urlaube. Bitte erst einen alten loeschen.';
  end if;

  insert into public.urlaub (personalnummer, von, bis)
  values (v_pn, p_von, p_bis)
  returning id into v_id;

  -- Eigene Verfuegbarkeiten in diesem Zeitraum loeschen, soweit die Woche
  -- noch bearbeitbar ist (auth.uid() bleibt der Aufrufer)
  delete from public.availability av
   where av.personalnummer = v_pn
     and av.datum between p_von and p_bis
     and public.woche_bearbeitbar(av.kw_start_datum);

  select count(*) into v_eingeplant
    from public.planung p
   where p.personalnummer = v_pn
     and p.datum between greatest(p_von, v_heute) and p_bis;

  return json_build_object('id', v_id, 'eingeplant', v_eingeplant);
end;
$fn$;
revoke all on function public.urlaub_speichern(date, date) from public, anon;
grant execute on function public.urlaub_speichern(date, date) to authenticated;

-- ---------------------------------------------------------------------
-- urlaub_loeschen (nur eigene Zeile)
-- ---------------------------------------------------------------------
create or replace function public.urlaub_loeschen(p_id bigint)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_pn text := public.current_personalnummer();
begin
  if v_pn is null then
    raise exception 'Nicht angemeldet oder Personalnummer deaktiviert.';
  end if;
  if public.muss_passwort_aendern() then
    raise exception 'Bitte zuerst das Passwort aendern.';
  end if;

  delete from public.urlaub u
   where u.id = p_id
     and u.personalnummer = v_pn;
  if not found then
    raise exception 'Urlaub nicht gefunden.';
  end if;
end;
$fn$;
revoke all on function public.urlaub_loeschen(bigint) from public, anon;
grant execute on function public.urlaub_loeschen(bigint) to authenticated;

-- ---------------------------------------------------------------------
-- abgabe_speichern: Stand 0022 plus "Urlaubstage still verwerfen"
-- (security invoker; Einsatz-Sperre bleibt ein Fehler)
-- ---------------------------------------------------------------------
create or replace function public.abgabe_speichern(
  p_kw_start      date,
  p_max_schichten int,
  p_hinweis       text,
  p_eintraege     jsonb
)
returns timestamptz
language plpgsql
set search_path = public, pg_temp
as $fn$
declare
  v_pn   text := public.current_personalnummer();
  v_zeit timestamptz;
  v_ab   date;
begin
  if v_pn is null then
    raise exception 'Nicht angemeldet oder Personalnummer deaktiviert.';
  end if;

  if not public.woche_bearbeitbar(p_kw_start) then
    raise exception 'Die Abgabefrist fuer diese Woche ist vorbei.';
  end if;

  -- (0022) Kein Eintrag vor dem Einsatzbeginn (eigene Zeile, per RLS lesbar)
  select e.einsatz_ab into v_ab
    from public.employees e
   where e.personalnummer = v_pn;

  if v_ab is not null and exists (
       select 1
         from jsonb_array_elements(coalesce(p_eintraege, '[]'::jsonb)) x
        where (x->>'datum')::date < v_ab) then
    raise exception 'Einsatz beginnt erst am %', to_char(v_ab, 'YYYY-MM-DD');
  end if;

  insert into public.submissions (personalnummer, kw_start_datum, max_schichten, hinweis)
  values (v_pn, p_kw_start, p_max_schichten, null)
  on conflict (personalnummer, kw_start_datum) do update
    set max_schichten = excluded.max_schichten,
        hinweis       = null;

  delete from public.availability
   where personalnummer = v_pn
     and kw_start_datum = p_kw_start;

  -- (0023) Urlaubstage still verwerfen
  insert into public.availability (personalnummer, datum, schicht_id)
  select v_pn, (x->>'datum')::date, x->>'schicht_id'
  from jsonb_array_elements(coalesce(p_eintraege, '[]'::jsonb)) x
  where public.tag_gesperrt(v_pn, (x->>'datum')::date) is distinct from 'urlaub';

  select s.abgegeben_am into v_zeit
  from public.submissions s
  where s.personalnummer = v_pn
    and s.kw_start_datum = p_kw_start;

  return v_zeit;
end;
$fn$;

revoke all on function public.abgabe_speichern(date, int, text, jsonb) from public, anon;
grant execute on function public.abgabe_speichern(date, int, text, jsonb) to authenticated;

-- ---------------------------------------------------------------------
-- abgabe_fuer_person: Stand 0022 plus "Urlaubstage still verwerfen"
-- ---------------------------------------------------------------------
create or replace function public.abgabe_fuer_person(
  p_personalnummer text,
  p_max_schichten  int,
  p_eintraege      jsonb
)
returns timestamptz
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_kw      date := public.aktive_woche();
  v_falsch  text;
  v_zeit    timestamptz;
  v_ab      date;
begin
  if not public.is_admin() then
    raise exception 'Nur fuer Admins.';
  end if;

  if p_personalnummer is null
     or not exists (select 1 from public.employees e
                     where e.personalnummer = p_personalnummer and e.aktiv) then
    raise exception 'Personalnummer unbekannt oder inaktiv.';
  end if;

  if p_eintraege is not null and jsonb_typeof(p_eintraege) <> 'array' then
    raise exception 'Eintraege muessen eine Liste sein.';
  end if;

  -- Woche sicherstellen (legt nichts doppelt an, aendert nichts Bestehendes)
  perform public.woche_anlegen_intern(v_kw);

  -- Jeder Eintrag: aktive Schicht dieser Woche an einem nicht gesperrten Tag
  select coalesce(x->>'datum', '?') || ' ' || coalesce(x->>'schicht_id', '?')
    into v_falsch
    from jsonb_array_elements(coalesce(p_eintraege, '[]'::jsonb)) x
   where not exists (
           select 1
             from public.week_shifts ws
             join public.week_days wd on wd.datum = ws.datum
            where ws.kw_start_datum = v_kw
              and ws.datum = (x->>'datum')::date
              and ws.schicht_id = x->>'schicht_id'
              and ws.aktiv = true
              and wd.gesperrt = false
         )
   limit 1;

  if v_falsch is not null then
    raise exception 'Ungueltige Schicht: %', v_falsch;
  end if;

  -- (0022) Kein Eintrag vor dem Einsatzbeginn der Person
  select e.einsatz_ab into v_ab
    from public.employees e
   where e.personalnummer = p_personalnummer;

  if v_ab is not null and exists (
       select 1
         from jsonb_array_elements(coalesce(p_eintraege, '[]'::jsonb)) x
        where (x->>'datum')::date < v_ab) then
    raise exception 'Einsatz beginnt erst am %', to_char(v_ab, 'YYYY-MM-DD');
  end if;

  insert into public.submissions (personalnummer, kw_start_datum, max_schichten, hinweis)
  values (p_personalnummer, v_kw, p_max_schichten, null)
  on conflict (personalnummer, kw_start_datum) do update
    set max_schichten = excluded.max_schichten,
        hinweis       = null;

  delete from public.availability
   where personalnummer = p_personalnummer
     and kw_start_datum = v_kw;

  -- (0023) Urlaubstage der Person still verwerfen
  insert into public.availability (personalnummer, datum, schicht_id)
  select distinct p_personalnummer, (x->>'datum')::date, x->>'schicht_id'
  from jsonb_array_elements(coalesce(p_eintraege, '[]'::jsonb)) x
  where public.tag_gesperrt(p_personalnummer, (x->>'datum')::date) is distinct from 'urlaub';

  select s.abgegeben_am into v_zeit
  from public.submissions s
  where s.personalnummer = p_personalnummer
    and s.kw_start_datum = v_kw;

  return v_zeit;
end;
$fn$;

revoke all on function public.abgabe_fuer_person(text, int, jsonb) from public, anon;
grant execute on function public.abgabe_fuer_person(text, int, jsonb) to authenticated;

-- ---------------------------------------------------------------------
-- boerse_uebernehmen: Stand 0022 plus Urlaub-Sperre
-- ---------------------------------------------------------------------
create or replace function public.boerse_uebernehmen(p_id bigint)
returns json
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_pn     text := public.current_personalnummer();
  a        public.boerse_angebot%rowtype;
  v_ab     date;
  v_sperre text;
begin
  if v_pn is null then
    raise exception 'Nicht angemeldet.';
  end if;
  if public.muss_passwort_aendern() then
    raise exception 'Bitte zuerst das Passwort aendern.';
  end if;
  if not exists (select 1 from public.employees e where e.personalnummer = v_pn and e.aktiv) then
    raise exception 'Zugang ist nicht aktiv.';
  end if;

  select * into a from public.boerse_angebot where id = p_id for update;
  if not found then
    return json_build_object('ok', false, 'grund', 'vergeben');
  end if;
  if not exists (select 1 from public.boerse_berechtigt b
                  where b.angebot_id = a.id and b.personalnummer = v_pn) then
    return json_build_object('ok', false, 'grund', 'nicht_berechtigt');
  end if;
  if a.status <> 'frei' then
    return json_build_object('ok', false, 'grund', 'vergeben');
  end if;
  if now() >= public.boerse_schluss(a.datum, a.beginn) then
    return json_build_object('ok', false, 'grund', 'zu_spaet');
  end if;
  if exists (select 1 from public.planung p where p.personalnummer = v_pn and p.datum = a.datum) then
    return json_build_object('ok', false, 'grund', 'schon_eingeplant');
  end if;

  -- (0022) nicht vor dem Einsatzbeginn; (0023) nicht im Urlaub
  v_sperre := public.tag_gesperrt(v_pn, a.datum);
  if v_sperre = 'einsatz' then
    select e.einsatz_ab into v_ab from public.employees e where e.personalnummer = v_pn;
    raise exception 'Einsatz beginnt erst am %', to_char(v_ab, 'YYYY-MM-DD');
  elsif v_sperre = 'urlaub' then
    raise exception 'Du hast an diesem Tag Urlaub eingetragen.';
  end if;

  insert into public.planung (personalnummer, datum, schicht_id, beginn, ende, kw_start_datum)
  values (v_pn, a.datum, a.schicht_id, a.beginn, a.ende, a.kw_start_datum);

  update public.boerse_angebot
     set status = 'uebernommen', uebernommen_von = v_pn, erledigt_am = now()
   where id = a.id;

  insert into public.planung_aenderungen
    (kw_start_datum, datum, schicht_id, beginn, ende, aktion, personalnummer, ausgeloest_von, angebot_id)
  values (a.kw_start_datum, a.datum, a.schicht_id, a.beginn, a.ende, 'uebernommen', v_pn, 'boerse', a.id);

  perform public.planung_stand_nachzaehlen(a.kw_start_datum);

  return json_build_object('ok', true, 'datum', a.datum, 'beginn', a.beginn, 'ende', a.ende);
end;
$fn$;
revoke all on function public.boerse_uebernehmen(bigint) from public, anon;
grant execute on function public.boerse_uebernehmen(bigint) to authenticated;

-- ---------------------------------------------------------------------
-- push_erinnerung_faellig: Stand 0017 plus
--   keine Erinnerung, wenn die Person an ALLEN offenen (nicht gesperrten)
--   Tagen der Woche Urlaub hat oder ihr einsatz_ab nach dem letzten
--   offenen Tag der Woche liegt.
-- ---------------------------------------------------------------------
create or replace function public.push_erinnerung_faellig(p_jetzt timestamptz default now())
returns table (abo_id bigint, endpoint text, p256dh text, auth text, sprache text,
               kw_start_datum date, frist timestamptz)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  w record;
  v_anzahl int;
begin
  for w in
    select f.kw_start_datum, min(f.frist) as frist, array_agg(f.stunden) as stufen
      from public.push_erinnerung_stufen(p_jetzt) f
     group by f.kw_start_datum
  loop
    select count(*) into v_anzahl
      from public.push_abo a
      join public.employees e on e.personalnummer = a.personalnummer and e.aktiv
     where not exists (select 1 from public.submissions s
                        where s.personalnummer = a.personalnummer
                          and s.kw_start_datum = w.kw_start_datum)
       -- (0023) nicht, wenn jeder offene Tag der Woche im Urlaub liegt
       and not (
         exists (select 1 from public.week_days wd
                  where wd.kw_start_datum = w.kw_start_datum and not wd.gesperrt)
         and not exists (select 1 from public.week_days wd
                          where wd.kw_start_datum = w.kw_start_datum and not wd.gesperrt
                            and not exists (select 1 from public.urlaub u
                                             where u.personalnummer = a.personalnummer
                                               and wd.datum between u.von and u.bis)))
       -- (0023) nicht, wenn der Einsatz erst nach dem letzten offenen Tag beginnt
       and not (e.einsatz_ab is not null
                and e.einsatz_ab > coalesce((select max(wd.datum) from public.week_days wd
                                              where wd.kw_start_datum = w.kw_start_datum and not wd.gesperrt),
                                            'infinity'::date));

    insert into public.push_erinnerung_log (kw_start_datum, stunden, empfaenger)
    select w.kw_start_datum, st, v_anzahl from unnest(w.stufen) as st
    on conflict do nothing;

    return query
      select a.id, a.endpoint, a.p256dh, a.auth, a.sprache, w.kw_start_datum, w.frist
        from public.push_abo a
        join public.employees e on e.personalnummer = a.personalnummer and e.aktiv
       where not exists (select 1 from public.submissions s
                          where s.personalnummer = a.personalnummer
                            and s.kw_start_datum = w.kw_start_datum)
         -- (0023) nicht, wenn jeder offene Tag der Woche im Urlaub liegt
         and not (
           exists (select 1 from public.week_days wd
                    where wd.kw_start_datum = w.kw_start_datum and not wd.gesperrt)
           and not exists (select 1 from public.week_days wd
                            where wd.kw_start_datum = w.kw_start_datum and not wd.gesperrt
                              and not exists (select 1 from public.urlaub u
                                               where u.personalnummer = a.personalnummer
                                                 and wd.datum between u.von and u.bis)))
         -- (0023) nicht, wenn der Einsatz erst nach dem letzten offenen Tag beginnt
         and not (e.einsatz_ab is not null
                  and e.einsatz_ab > coalesce((select max(wd.datum) from public.week_days wd
                                                where wd.kw_start_datum = w.kw_start_datum and not wd.gesperrt),
                                              'infinity'::date));
  end loop;
end;
$fn$;
revoke all on function public.push_erinnerung_faellig(timestamptz) from public, anon, authenticated;
grant execute on function public.push_erinnerung_faellig(timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- loeschfrist_anwenden: Stand 0021 plus Urlaub (Schritt 1e)
-- ---------------------------------------------------------------------
create or replace function public.loeschfrist_anwenden(p_monate int default 12)
returns json
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_grenze    date := (current_date - make_interval(months => p_monate))::date;
  v_wochen    int;
  v_planung   int;
  v_ma        int;
  v_users     uuid[];
  v_konten    int := 0;
  v_verwaist  int := 0;
  v_push      int := 0;
  v_tresor    int := 0;
  v_urlaub    int := 0;
  v_fehler    text := null;
  v_ergebnis  json;
begin
  -- 1. Geplante Schichten samt Historie und Stand (kein Fremdschluessel auf weeks)
  delete from public.planung          where kw_start_datum + 7 < v_grenze;
  get diagnostics v_planung = row_count;
  delete from public.planung_historie where kw_start_datum + 7 < v_grenze;
  delete from public.planung_stand    where kw_start_datum + 7 < v_grenze;
  -- 1b. (0016) Aenderungsliste und Boerse (Berechtigte kaskadieren mit)
  delete from public.planung_aenderungen where kw_start_datum + 7 < v_grenze;
  delete from public.boerse_angebot      where kw_start_datum + 7 < v_grenze;
  -- 1c. (0017) Push: Erinnerungs-Log und Abos ohne Lebenszeichen seit 6 Monaten
  delete from public.push_erinnerung_log where kw_start_datum + 7 < v_grenze;
  delete from public.push_abo
   where zuletzt_gesehen < now() - interval '6 months'
     and coalesce(zuletzt_ok, zuletzt_gesehen) < now() - interval '6 months';
  get diagnostics v_push = row_count;
  -- 1d. (0021) Tresor-Sicherungen: gleiche Frist wie die Planungs-Historie
  delete from public.app_dateien_historie
   where gesichert_am < (now() - make_interval(months => p_monate));
  get diagnostics v_tresor = row_count;
  -- 1e. (0023) Urlaub, der lange vorbei ist
  delete from public.urlaub where bis + 7 < v_grenze;
  get diagnostics v_urlaub = row_count;

  -- 2. Alte Wochen (kaskadiert auf Tage, Schichten, Abgaben, Verfuegbarkeiten)
  delete from public.weeks where kw_start_datum + 7 < v_grenze;
  get diagnostics v_wochen = row_count;

  -- 3. Lange deaktivierte Zugaenge (kaskadiert auf deren Abgaben, Verfuegbarkeiten, Planung, Push-Abos)
  with weg as (
    delete from public.employees
     where aktiv = false
       and aktualisiert_am < (now() - make_interval(months => p_monate))
    returning user_id
  )
  select coalesce(array_agg(user_id) filter (where user_id is not null), '{}'), count(*)
    into v_users, v_ma
    from weg;

  -- 4. Zugehoerige Anmeldekonten. Abgesichert: ein Fehler hier darf die
  --    uebrigen Loeschungen nicht rueckgaengig machen.
  if coalesce(array_length(v_users, 1), 0) > 0 then
    begin
      delete from auth.users where id = any(v_users);
      get diagnostics v_konten = row_count;
    exception when others then
      v_fehler := 'Anmeldekonten nicht geloescht: ' || sqlerrm;
    end;
  end if;

  -- 4b. Verwaiste Mitarbeiter-Konten nachholen
  begin
    delete from auth.users u
     where u.email like '%@ma.zig.invalid'
       and u.created_at < now() - interval '7 days'
       and not exists (select 1 from public.employees e where e.user_id = u.id);
    get diagnostics v_verwaist = row_count;
  exception when others then
    v_fehler := coalesce(v_fehler || ' | ', '') || 'Verwaiste Konten nicht geloescht: ' || sqlerrm;
  end;

  -- 5. Protokoll selbst nicht ewig aufheben (2 Jahre)
  delete from public.loeschlauf where gelaufen_am < now() - interval '24 months';

  v_ergebnis := json_build_object(
    'grenze',             v_grenze,
    'wochen_geloescht',   v_wochen,
    'planung_geloescht',  v_planung,
    'zugaenge_geloescht', v_ma,
    'konten_geloescht',   v_konten,
    'verwaiste_konten_geloescht', v_verwaist,
    'push_abos_geloescht', v_push,
    'tresor_staende_geloescht', v_tresor,
    'urlaub_geloescht',   v_urlaub,
    'fehler',             v_fehler
  );

  insert into public.loeschlauf (ergebnis) values (v_ergebnis::jsonb);

  return v_ergebnis;
end;
$fn$;
revoke all on function public.loeschfrist_anwenden(int) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Kontrolle (nur lesend):
--   tag_gesperrt, urlaub_speichern, urlaub_loeschen, abgabe_speichern,
--   abgabe_fuer_person, boerse_uebernehmen: anon = false, angemeldet = true
--   loeschfrist_anwenden, push_erinnerung_faellig: beide false
--   Tabelle urlaub: anon = false, angemeldet (lesen) = true, RLS an
-- ---------------------------------------------------------------------
select p.proname as pruefpunkt,
       has_function_privilege('anon', p.oid, 'execute')          as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as angemeldet
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('tag_gesperrt', 'urlaub_speichern', 'urlaub_loeschen',
                     'abgabe_speichern', 'abgabe_fuer_person', 'boerse_uebernehmen',
                     'loeschfrist_anwenden', 'push_erinnerung_faellig')
union all
select 'tabelle urlaub (lesen)',
       has_table_privilege('anon', 'public.urlaub', 'select'),
       has_table_privilege('authenticated', 'public.urlaub', 'select')
union all
select 'tabelle urlaub (einfuegen, soll false sein)',
       has_table_privilege('anon', 'public.urlaub', 'insert'),
       has_table_privilege('authenticated', 'public.urlaub', 'insert')
union all
select 'tabelle urlaub RLS an',
       false,
       (select c.relrowsecurity from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = 'urlaub')
 order by 1;
