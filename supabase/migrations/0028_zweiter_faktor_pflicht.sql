-- =====================================================================
-- 0028_zweiter_faktor_pflicht.sql  (Stufe B)
-- ERST AUSFUEHREN, WENN Max UND die Vertretung den zweiten Faktor
-- eingerichtet und sich je einmal mit Code angemeldet haben.
-- Danach ist jedes Admin-/Vertretungskonto nur mit Code (aal2) Admin –
-- auch ein Konto ohne Faktor. Die App fuehrt ein solches Konto direkt
-- zum Einrichten (das geht ohne Admin-Rechte).
-- =====================================================================

create or replace function public.mfa_erfuellt_fuer(p_uid uuid, p_aal text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select p_uid is not null and coalesce(p_aal, '') = 'aal2';
$fn$;
revoke all on function public.mfa_erfuellt_fuer(uuid, text) from public, anon, authenticated;
grant execute on function public.mfa_erfuellt_fuer(uuid, text) to service_role;

-- Kontrolle (nur lesen)
select 'Stufe B: ohne Code nie Admin' as pruefung,
       not public.mfa_erfuellt_fuer('00000000-0000-0000-0000-000000000000'::uuid, 'aal1') as ok
union all
select 'Stufe B: mit Code ok',
       public.mfa_erfuellt_fuer('00000000-0000-0000-0000-000000000000'::uuid, 'aal2');
