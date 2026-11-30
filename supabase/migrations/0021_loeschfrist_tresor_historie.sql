-- =====================================================================
-- 0021: Loeschfrist auch fuer app_dateien_historie (Tresor-Sicherungen)
--
-- Entscheidung Max 2026-11-27: Alte Tresor-Staende (Migration 0018,
-- letzte 20 Staende je Datei) fallen nach derselben Frist weg wie die
-- Planungs-Historie (p_monate, Standard 12 Monate). Massstab ist der
-- Zeitpunkt der Sicherung (gesichert_am).
-- Sonst unveraendert: Stand 0017.
--
-- Ausfuehren: einmal im Supabase SQL-Editor (nur mit Max' OK).
-- =====================================================================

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
    'fehler',             v_fehler
  );

  insert into public.loeschlauf (ergebnis) values (v_ergebnis::jsonb);

  return v_ergebnis;
end;
$fn$;
revoke all on function public.loeschfrist_anwenden(int) from public, anon, authenticated;

comment on table public.app_dateien_historie is
  'Letzte 20 Staende der Tresor-Zeile (verschluesselt). Lesen nur Haupt-Admin, geschrieben nur per Trigger. Loeschfrist wie planung_historie (0021).';

-- ---------------------------------------------------------------------
-- Kontrolle (nur lesend): anon = false, angemeldet = false
-- ---------------------------------------------------------------------
select p.proname as funktion,
       has_function_privilege('anon', p.oid, 'execute')          as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as angemeldet
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname = 'loeschfrist_anwenden';
