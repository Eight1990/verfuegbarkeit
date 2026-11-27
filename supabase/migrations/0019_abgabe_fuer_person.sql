-- =====================================================================
-- 0019: Abgabe fuer eine Person (Admin traegt ein)
--
-- Wofuer: Eine Person ruft an und kann die App nicht selbst bedienen.
-- Der Admin traegt die Verfuegbarkeit stellvertretend ein. Die Abgabe
-- gilt danach genau so, als haette die Person selbst gespeichert
-- (Kopfdaten in submissions, Schichten in availability).
--
-- Regeln:
--   - Nur Admins (is_admin(); zaehlt ab 0018 auch die Vertretung).
--   - Immer die aktive Woche (legt der Server fest, nicht der Browser).
--     Fehlt die Woche noch, wird sie wie in 0011 angelegt.
--   - Die Personalnummer muss existieren und aktiv sein.
--   - KEINE Fristpruefung: der Admin darf auch nach der Abgabefrist.
--   - Jeder Eintrag muss eine aktive Schicht dieser Woche an einem nicht
--     gesperrten Tag sein (gleiche Pruefung wie availability_insert_eigene
--     aus 0002). Doppelte Eintraege werden zusammengefasst.
--   - Alles oder nichts: ein ungueltiger Eintrag bricht die ganze Abgabe ab.
--
-- p_eintraege: [{"datum": "2026-12-07", "schicht_id": "FRUEH"}, ...]
--
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> einfuegen -> Run.
-- Kann gefahrlos mehrfach ausgefuehrt werden.
-- Reihenfolge beim Veroeffentlichen: ERST diese Migration, DANN die App
-- (index.html). Die alte App laeuft mit der Migration unveraendert weiter.
-- =====================================================================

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
-- Kontrolle (nur lesend): anon = false, angemeldet = true
-- ---------------------------------------------------------------------
select p.proname as funktion,
       has_function_privilege('anon', p.oid, 'execute')          as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as angemeldet
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname = 'abgabe_fuer_person'
 order by 1;
