-- =====================================================================
-- 0027_zweiter_faktor.sql  (Stufe A)
-- Zweiter Faktor (TOTP) fuer Admin und Vertretung – Regel 16c, Pentest 2026-12.
--
-- Stufe A: Wer als Admin/Vertretung einen BESTAETIGTEN Faktor hat, ist nur
-- mit einer Sitzung auf Stufe aal2 (Code eingegeben) Admin. Konten ohne
-- Faktor bleiben wie bisher – so sperrt sich niemand aus, solange er den
-- Faktor noch nicht eingerichtet hat. Stufe B (0028) verlangt aal2 immer.
--
--   mfa_erfuellt_fuer(uid, aal)  – fuer Edge Functions (nur service_role)
--   mfa_erfuellt()               – fuer die eigene Sitzung (aus dem JWT)
--   is_admin(), is_hauptadmin()  – Stand 0018 plus mfa_erfuellt()
--
-- Notfall (Handy weg): Max loescht seinen Faktor im Supabase-Dashboard
-- (Authentication > Users > Konto > Multi-Factor). Den Faktor der Vertretung
-- loescht vertretung-verwalten beim Zuruecksetzen ihres Passworts.
-- =====================================================================

create or replace function public.mfa_erfuellt_fuer(p_uid uuid, p_aal text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select p_uid is not null
     and (coalesce(p_aal, '') = 'aal2'
          or not exists (select 1 from auth.mfa_factors f
                          where f.user_id = p_uid and f.status = 'verified'));
$fn$;
revoke all on function public.mfa_erfuellt_fuer(uuid, text) from public, anon, authenticated;
grant execute on function public.mfa_erfuellt_fuer(uuid, text) to service_role;

-- Hat das Konto einen bestaetigten Faktor? (passwort-setzen: Passwortwechsel
-- der Vertretung nach dem Einrichten nur mit Code)
create or replace function public.mfa_hat_faktor(p_uid uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select exists (select 1 from auth.mfa_factors f where f.user_id = p_uid and f.status = 'verified');
$fn$;
revoke all on function public.mfa_hat_faktor(uuid) from public, anon, authenticated;
grant execute on function public.mfa_hat_faktor(uuid) to service_role;

-- Alle Faktoren eines Kontos loeschen (vertretung-verwalten beim Reaktivieren
-- der Vertretung = Notfallweg bei verlorenem Handy). Nur service_role.
create or replace function public.mfa_faktoren_loeschen(p_uid uuid)
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare v_n integer;
begin
  delete from auth.mfa_factors where user_id = p_uid;
  get diagnostics v_n = row_count;
  return v_n;
end;
$fn$;
revoke all on function public.mfa_faktoren_loeschen(uuid) from public, anon, authenticated;
grant execute on function public.mfa_faktoren_loeschen(uuid) to service_role;

create or replace function public.mfa_erfuellt()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select public.mfa_erfuellt_fuer(auth.uid(), auth.jwt() ->> 'aal');
$fn$;
revoke all on function public.mfa_erfuellt() from public, anon;
grant execute on function public.mfa_erfuellt() to authenticated, service_role;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select exists (
    select 1 from public.admins a
     where a.user_id = auth.uid()
       and a.aktiv
       and (a.rolle = 'admin' or not a.muss_pw_aendern)
  ) and public.mfa_erfuellt();
$fn$;

create or replace function public.is_hauptadmin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select exists (
    select 1 from public.admins a
     where a.user_id = auth.uid()
       and a.aktiv
       and a.rolle = 'admin'
  ) and public.mfa_erfuellt();
$fn$;

revoke all on function public.is_admin()      from public, anon;
revoke all on function public.is_hauptadmin() from public, anon;
grant execute on function public.is_admin()      to authenticated, service_role;
grant execute on function public.is_hauptadmin() to authenticated, service_role;

-- ---------------------------------------------------------------------
-- Kontrolle (nur lesen): alle Zeilen muessen ok = true zeigen
-- ---------------------------------------------------------------------
select 'is_admin mit zweitem Faktor' as pruefung,
       pg_get_functiondef('public.is_admin()'::regprocedure) like '%mfa_erfuellt()%' as ok
union all
select 'is_hauptadmin mit zweitem Faktor',
       pg_get_functiondef('public.is_hauptadmin()'::regprocedure) like '%mfa_erfuellt()%'
union all
select 'mfa_erfuellt_fuer nur service_role',
       has_function_privilege('service_role', 'public.mfa_erfuellt_fuer(uuid, text)', 'execute')
       and not has_function_privilege('authenticated', 'public.mfa_erfuellt_fuer(uuid, text)', 'execute')
       and not has_function_privilege('anon', 'public.mfa_erfuellt_fuer(uuid, text)', 'execute')
union all
select 'mfa_hat_faktor / mfa_faktoren_loeschen nur service_role',
       not has_function_privilege('authenticated', 'public.mfa_hat_faktor(uuid)', 'execute')
       and not has_function_privilege('authenticated', 'public.mfa_faktoren_loeschen(uuid)', 'execute')
       and has_function_privilege('service_role', 'public.mfa_faktoren_loeschen(uuid)', 'execute')
union all
select 'Konto ohne Faktor unveraendert (Stufe A)',
       public.mfa_erfuellt_fuer('00000000-0000-0000-0000-000000000000'::uuid, 'aal1');
