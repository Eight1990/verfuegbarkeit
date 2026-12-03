-- =====================================================================
-- 0026_planung_stand_sperren.sql
-- Pentest 2026-12, Fund P2-17: planung_stand nicht mehr direkt lesbar.
-- Die App liest den Stand nur noch ueber planung_stand_lesen (0025).
--
-- ERST AUSFUEHREN, WENN die App mit planung_stand_lesen live ist
-- (sonst zeigt eine alte App den Planungsstand nicht mehr an).
-- =====================================================================

revoke all on public.planung_stand from anon, authenticated;
drop policy if exists planung_stand_select on public.planung_stand;

-- ---------------------------------------------------------------------
-- Kontrolle (nur lesen): alle Zeilen muessen ok = true zeigen
-- ---------------------------------------------------------------------
select 'planung_stand fuer Angemeldete nicht direkt lesbar' as pruefung,
       not has_table_privilege('authenticated', 'public.planung_stand', 'select') as ok
union all
select 'planung_stand fuer anon nicht lesbar',
       not has_table_privilege('anon', 'public.planung_stand', 'select')
union all
select 'RLS auf planung_stand weiter an',
       (select relrowsecurity from pg_class where oid = 'public.planung_stand'::regclass)
union all
select 'planung_stand_lesen weiter aufrufbar',
       has_function_privilege('authenticated', 'public.planung_stand_lesen(date[])', 'execute');
