-- =====================================================================
-- 0022: Einsatz ab (erster Arbeitstag) - Sperre vor dem Vertragsbeginn
--
-- Wofuer (Entscheidung Max 2026-12-02): Vor dem Vertragsbeginn darf
-- niemand Verfuegbarkeit abgeben, Schichten aus der Boerse nehmen oder
-- eingeplant werden. Vertrag: lokal-werkzeuge/sperrzeiten-api.md.
--
-- Inhalt:
--   - employees.einsatz_ab date null (nur ein Datum, keine Namen).
--     null = keine Sperre (wird weiter geplant; Max bekommt in der App eine
--     Liste zum Nachtragen).
--     Lesen: Mitarbeitende ihren eigenen Wert (Spalten-Grant + bestehende
--     Policy employees_select_eigene), Admin alle (employees_admin_select).
--   - tag_gesperrt(pn, datum) -> null | 'einsatz' (0023 ergaenzt 'urlaub').
--     security definer, damit sie auch in einer RLS-Policy nutzbar ist.
--     Antwortet Nicht-Admins nur fuer die eigene Personalnummer (sonst
--     null), damit niemand fremde Daten abfragen kann. Admin und
--     service_role (auth.uid() ist null) bekommen jede Antwort.
--   - einsatz_ab_setzen(p_eintraege jsonb) -> int (nur Admin):
--     [{"personalnummer":"12345","einsatz_ab":"2026-12-15" | null}, ...]
--     hoechstens 1000 Eintraege; unbekannte Personalnummern werden
--     uebersprungen; doppelte Personalnummer: der letzte Eintrag gilt.
--     Rueckgabe = Zahl der wirklich geaenderten Zeilen (unveraenderte
--     Werte werden nicht angefasst).
--   - Sperre (Tage mit datum < einsatz_ab):
--       abgabe_speichern, abgabe_fuer_person, boerse_uebernehmen:
--         Fehler "Einsatz beginnt erst am JJJJ-MM-TT"
--         (die App erkennt das Praefix "Einsatz beginnt erst am ").
--         Alles oder nichts: ein gesperrter Tag bricht die ganze Abgabe ab.
--       Direktes Einfuegen in availability (Policy
--         availability_insert_eigene): gleiche Sperre, aber nur mit der
--         allgemeinen RLS-Fehlermeldung (eine Policy kann keinen eigenen
--         Text liefern).
--
-- Randfaelle:
--   - einsatz_ab null oder Tag >= einsatz_ab: keine Sperre.
--   - Bereits gespeicherte Verfuegbarkeiten vor dem Einsatzbeginn werden
--     hier NICHT geloescht (die App filtert sie beim Planen heraus).
--   - planung_ersetzen (Admin veroeffentlicht die Planung) prueft
--     einsatz_ab NICHT; das macht die App (sperrzeiten.js).
--   - boerse_meine_angebote zeigt Angebote weiter an; erst beim
--     Uebernehmen greift die Sperre (die Admin-App laesst gesperrte
--     Personen schon bei den Berechtigten weg).
--   - Achtung: Jede Aenderung an employees setzt per Trigger
--     aktualisiert_am neu. Bei deaktivierten Zugaengen verschiebt das die
--     Loeschfrist (loeschfrist_anwenden). einsatz_ab_setzen aendert darum
--     nur AKTIVE Zeilen und nur, wenn sich der Wert wirklich aendert.
--     Die App gleicht nach "Wieder aktivieren" / "Zugang anlegen" ab.
--
-- Bausteine (nur die Sperre ergaenzt, sonst unveraendert):
--   abgabe_speichern   = Stand 0014 (security invoker, verlaesst sich auf RLS)
--   abgabe_fuer_person = Stand 0019
--   boerse_uebernehmen = Stand 0016
--   availability_insert_eigene = Stand 0002
--
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> einfuegen -> Run.
-- Kann gefahrlos mehrfach ausgefuehrt werden.
-- ACHTUNG: Ist 0023 schon eingespielt, ersetzt ein erneuter Lauf von 0022
-- die Funktionen durch die Fassung OHNE Urlaub. Danach 0023 noch einmal
-- ausfuehren.
-- Reihenfolge beim Veroeffentlichen: ERST diese Migration, DANN die App
-- (index.html). Die alte App laeuft mit der Migration unveraendert weiter
-- (solange kein einsatz_ab gesetzt ist, aendert sich nichts).
-- =====================================================================

-- ---------------------------------------------------------------------
-- Spalte und Lese-Freigabe
-- ---------------------------------------------------------------------
alter table public.employees
  add column if not exists einsatz_ab date;

comment on column public.employees.einsatz_ab is
  'Erster Arbeitstag (Vertragsbeginn). null = keine Sperre. Vorher keine Abgabe, keine Boerse, keine Planung (0022).';

-- Stand 0002 plus einsatz_ab. passwort_fp und muss_pw_aendern bleiben
-- bewusst draussen.
grant select (personalnummer, user_id, aktiv, erstellt_am, aktualisiert_am, einsatz_ab)
  on public.employees to authenticated;

-- ---------------------------------------------------------------------
-- tag_gesperrt: Ist dieser Tag fuer diese Person gesperrt?
-- null = frei, 'einsatz' = vor dem Einsatzbeginn.
-- (0023 ergaenzt 'urlaub'; 'einsatz' hat Vorrang.)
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
    else null
  end;
$fn$;
revoke all on function public.tag_gesperrt(text, date) from public, anon;
grant execute on function public.tag_gesperrt(text, date) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- einsatz_ab_setzen (nur Admin)
-- ---------------------------------------------------------------------
create or replace function public.einsatz_ab_setzen(p_eintraege jsonb)
returns int
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_anzahl int := 0;
begin
  if not public.is_admin() then
    raise exception 'Nur fuer Admins.';
  end if;

  if p_eintraege is null then
    return 0;
  end if;
  if jsonb_typeof(p_eintraege) <> 'array' then
    raise exception 'Eintraege muessen eine Liste sein.';
  end if;
  if jsonb_array_length(p_eintraege) > 1000 then
    raise exception 'Zu viele Eintraege (hoechstens 1000).';
  end if;

  with neu as (
    -- doppelte Personalnummer: der letzte Eintrag gilt
    select distinct on (x.e->>'personalnummer')
           x.e->>'personalnummer'          as pn,
           nullif(x.e->>'einsatz_ab', '')::date as ab
      from jsonb_array_elements(p_eintraege) with ordinality as x(e, nr)
     where jsonb_typeof(x.e) = 'object'
       and nullif(btrim(coalesce(x.e->>'personalnummer', '')), '') is not null
     order by x.e->>'personalnummer', x.nr desc
  )
  update public.employees e
     set einsatz_ab = neu.ab
    from neu
   where e.personalnummer = neu.pn
     and e.aktiv = true   -- entfernte Zugaenge nie anfassen (sonst verschiebt sich ihre Loeschfrist)
     and e.einsatz_ab is distinct from neu.ab;
  get diagnostics v_anzahl = row_count;

  return v_anzahl;
end;
$fn$;
revoke all on function public.einsatz_ab_setzen(jsonb) from public, anon;
grant execute on function public.einsatz_ab_setzen(jsonb) to authenticated;

-- ---------------------------------------------------------------------
-- Policy availability_insert_eigene: Stand 0002 plus Sperre
-- ---------------------------------------------------------------------
drop policy if exists availability_insert_eigene on public.availability;
create policy availability_insert_eigene on public.availability
  for insert to authenticated
  with check (
    personalnummer = public.current_personalnummer()
    and public.woche_bearbeitbar(public.montag_von(datum))
    -- die Schicht muss es an diesem Tag wirklich geben und aktiv sein
    and exists (
      select 1 from public.week_shifts ws
      where ws.datum = availability.datum
        and ws.schicht_id = availability.schicht_id
        and ws.aktiv = true
    )
    -- der Tag darf nicht gesperrt sein (z. B. Feiertag)
    and exists (
      select 1 from public.week_days wd
      where wd.datum = availability.datum
        and wd.gesperrt = false
    )
    -- (0022) nicht vor dem Einsatzbeginn (0023: auch nicht im Urlaub)
    and public.tag_gesperrt(personalnummer, datum) is null
  );

-- ---------------------------------------------------------------------
-- abgabe_speichern: Stand 0014 plus Einsatz-Sperre (security invoker)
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

  insert into public.availability (personalnummer, datum, schicht_id)
  select v_pn, (x->>'datum')::date, x->>'schicht_id'
  from jsonb_array_elements(coalesce(p_eintraege, '[]'::jsonb)) x;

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
-- abgabe_fuer_person: Stand 0019 plus Einsatz-Sperre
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

  insert into public.availability (personalnummer, datum, schicht_id)
  select distinct p_personalnummer, (x->>'datum')::date, x->>'schicht_id'
  from jsonb_array_elements(coalesce(p_eintraege, '[]'::jsonb)) x;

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
-- boerse_uebernehmen: Stand 0016 plus Einsatz-Sperre
-- (Fehler statt {"ok":false}, damit die App den Text zeigen kann)
-- ---------------------------------------------------------------------
create or replace function public.boerse_uebernehmen(p_id bigint)
returns json
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_pn text := public.current_personalnummer();
  a    public.boerse_angebot%rowtype;
  v_ab date;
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

  -- (0022) nicht vor dem Einsatzbeginn
  if public.tag_gesperrt(v_pn, a.datum) = 'einsatz' then
    select e.einsatz_ab into v_ab from public.employees e where e.personalnummer = v_pn;
    raise exception 'Einsatz beginnt erst am %', to_char(v_ab, 'YYYY-MM-DD');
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
-- Kontrolle (nur lesend):
--   Funktionen: anon = false, angemeldet = true
--   Spalte employees.einsatz_ab: angemeldet = true (anon = false)
-- ---------------------------------------------------------------------
select p.proname as pruefpunkt,
       has_function_privilege('anon', p.oid, 'execute')          as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as angemeldet
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('tag_gesperrt', 'einsatz_ab_setzen', 'abgabe_speichern',
                     'abgabe_fuer_person', 'boerse_uebernehmen')
union all
select 'spalte employees.einsatz_ab',
       has_column_privilege('anon', 'public.employees', 'einsatz_ab', 'select'),
       has_column_privilege('authenticated', 'public.employees', 'einsatz_ab', 'select')
union all
select 'policy availability_insert_eigene vorhanden',
       false,
       exists (select 1 from pg_policies
                where schemaname = 'public'
                  and tablename = 'availability'
                  and policyname = 'availability_insert_eigene')
 order by 1;
