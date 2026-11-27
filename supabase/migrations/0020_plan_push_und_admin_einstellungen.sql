-- =====================================================================
-- 0020: Push "Plan ist da" und Admin-Einstellungen (nur fuer Admins lesbar)
--
-- Was:
--   push_plan_log            Fuer welche Woche die Nachricht "Plan ist da"
--                            schon verschickt ist -> je Woche hoechstens einmal.
--   push_plan_empfaenger     Nur fuer die Edge Function push-senden (service_role):
--                            Ist die Planung der Woche veroeffentlicht (Zeile in
--                            planung_stand UND mindestens eine Schicht in planung)
--                            und steht die Woche noch nicht im Log, wird sie
--                            vermerkt und die Abos ALLER aktiven Mitarbeitenden
--                            mit Push werden geliefert. Sonst: leere Menge.
--                            Zwei gleichzeitige Aufrufe: nur einer liefert Abos.
--   push_plan_log_zuruecknehmen  Nur service_role: nimmt den Vermerk zurueck,
--                            wenn beim Versand nichts ankam (sonst waere die
--                            Woche fuer immer "schon gesendet").
--   admin_einstellungen      Einstellungen, die NUR Admins lesen duerfen (anders als
--                            app_einstellungen, die alle Angemeldeten lesen).
--                            Erster Schluessel: fedex_mail_an (Empfaenger der
--                            FedEx-Datei; die Mail schickt Max selbst).
--   admin_einstellung_setzen Admin speichert eine erlaubte Einstellung.
--
-- Inhalt der Nachricht (in der Edge Function): keine Namen, keine Personalnummern.
--
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> einfuegen -> Run.
-- Voraussetzung: 0017 und 0018 sind eingespielt (is_admin() aus 0018).
-- Kann mehrfach ausgefuehrt werden.
-- Reihenfolge: ERST diese Migration, DANN Function push-senden (Aktion "plan"),
-- DANN die App (index.html).
-- Offen: push_plan_log wird noch nicht von loeschfrist_anwenden aufgeraeumt
-- (eine Zeile je Woche, ohne Personenbezug).
-- =====================================================================

-- ---------------------------------------------------------------------
-- Tabellen
-- ---------------------------------------------------------------------
create table if not exists public.push_plan_log (
  kw_start_datum  date primary key,
  gesendet_am     timestamptz not null default now(),
  empfaenger      int not null
);

create table if not exists public.admin_einstellungen (
  schluessel    text primary key,
  wert          text not null,
  geaendert_am  timestamptz default now()
);

alter table public.push_plan_log       enable row level security;
alter table public.admin_einstellungen enable row level security;

revoke all on public.push_plan_log       from public, anon, authenticated;
revoke all on public.admin_einstellungen from public, anon, authenticated;
-- Lesen: nur Admins. Schreiben nur ueber die Funktionen unten.
grant select on public.push_plan_log       to authenticated;
grant select on public.admin_einstellungen to authenticated;

drop policy if exists push_plan_log_admin on public.push_plan_log;
create policy push_plan_log_admin on public.push_plan_log
  for select to authenticated using (public.is_admin());

drop policy if exists admin_einstellungen_admin on public.admin_einstellungen;
create policy admin_einstellungen_admin on public.admin_einstellungen
  for select to authenticated using (public.is_admin());

-- ---------------------------------------------------------------------
-- push_plan_empfaenger (nur service_role / Edge Function)
-- ---------------------------------------------------------------------
create or replace function public.push_plan_empfaenger(p_kw date)
returns table (abo_id bigint, endpoint text, p256dh text, auth text, sprache text,
               kw_start_datum date)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_anzahl int;
  v_neu    int;
begin
  -- Nur Montag einer Woche, die noch nicht vorbei ist
  if p_kw is null or extract(isodow from p_kw) <> 1 or p_kw + 7 <= current_date then
    return;
  end if;
  -- Veroeffentlicht = Stand-Zeile UND mindestens eine geplante Schicht
  if not exists (select 1 from public.planung_stand ps where ps.kw_start_datum = p_kw)
     or not exists (select 1 from public.planung pl where pl.kw_start_datum = p_kw) then
    return;
  end if;

  select count(*) into v_anzahl
    from public.push_abo a
    join public.employees e on e.personalnummer = a.personalnummer and e.aktiv;

  -- Wettlauf-sicher: nur wer die Zeile wirklich einfuegt, liefert Empfaenger
  insert into public.push_plan_log as l (kw_start_datum, empfaenger)
  values (p_kw, v_anzahl)
  on conflict do nothing;
  get diagnostics v_neu = row_count;
  if v_neu = 0 then
    return;
  end if;

  return query
    select a.id, a.endpoint, a.p256dh, a.auth, a.sprache, p_kw
      from public.push_abo a
      join public.employees e on e.personalnummer = a.personalnummer and e.aktiv;
end;
$fn$;
revoke all on function public.push_plan_empfaenger(date) from public, anon, authenticated;
grant execute on function public.push_plan_empfaenger(date) to service_role;

-- ---------------------------------------------------------------------
-- push_plan_log_zuruecknehmen (nur service_role / Edge Function)
-- Kam beim Versand nichts an (0 gesendet, Ausnahme, keine Empfaenger),
-- loescht push-senden den Vermerk wieder, damit ein spaeteres
-- Veroeffentlichen erneut sendet (Review W1, 2026-11-27).
--   p_nur_ohne_empfaenger = true: nur loeschen, wenn die Zeile empfaenger = 0
--   hat. So nimmt ein Aufruf mit leerer Empfaengerliste nie den Vermerk
--   eines gleichzeitigen Aufrufs weg, der die Woche gerade sendet.
-- Rueckgabe: Anzahl geloeschter Zeilen (0 oder 1).
-- ---------------------------------------------------------------------
create or replace function public.push_plan_log_zuruecknehmen(p_kw date,
                                                             p_nur_ohne_empfaenger boolean default false)
returns int
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_n int;
begin
  if p_kw is null then
    return 0;
  end if;
  delete from public.push_plan_log l
   where l.kw_start_datum = p_kw
     and (not coalesce(p_nur_ohne_empfaenger, false) or l.empfaenger = 0);
  get diagnostics v_n = row_count;
  return v_n;
end;
$fn$;
revoke all on function public.push_plan_log_zuruecknehmen(date, boolean) from public, anon, authenticated;
grant execute on function public.push_plan_log_zuruecknehmen(date, boolean) to service_role;

-- ---------------------------------------------------------------------
-- admin_einstellung_setzen (nur Admin, nur erlaubte Schluessel)
-- fedex_mail_an: leer = keine Vorgabe; sonst 1 bis 10 E-Mail-Adressen,
-- getrennt durch ";" oder ",". Gespeichert als "a@x.de; b@y.de".
-- ---------------------------------------------------------------------
create or replace function public.admin_einstellung_setzen(p_schluessel text, p_wert text)
returns json
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_wert    text := btrim(coalesce(p_wert, ''));
  v_teile   text[];
  v_teil    text;
  v_liste   text[] := '{}';
begin
  if not public.is_admin() then
    raise exception 'Nur fuer Admins.';
  end if;
  if p_schluessel is distinct from 'fedex_mail_an' then
    raise exception 'Diese Einstellung kann hier nicht geaendert werden.';
  end if;
  if length(v_wert) > 1000 then
    raise exception 'Zu lang (hoechstens 1000 Zeichen).';
  end if;

  if v_wert <> '' then
    v_teile := regexp_split_to_array(v_wert, '\s*[;,]\s*');
    foreach v_teil in array v_teile loop
      v_teil := btrim(v_teil);
      continue when v_teil = '';
      if v_teil !~ '^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$'
         or length(v_teil) > 254 then
        raise exception 'Keine gueltige E-Mail-Adresse: %', left(v_teil, 80);
      end if;
      if not (lower(v_teil) = any (select lower(x) from unnest(v_liste) x)) then
        v_liste := v_liste || v_teil;
      end if;
    end loop;
    if coalesce(array_length(v_liste, 1), 0) = 0 then
      v_wert := '';
    elsif array_length(v_liste, 1) > 10 then
      raise exception 'Hoechstens 10 E-Mail-Adressen.';
    else
      v_wert := array_to_string(v_liste, '; ');
    end if;
  end if;

  insert into public.admin_einstellungen (schluessel, wert, geaendert_am)
  values (p_schluessel, v_wert, now())
  on conflict (schluessel) do update
     set wert = excluded.wert, geaendert_am = excluded.geaendert_am;
  return json_build_object('ok', true, 'wert', v_wert);
end;
$fn$;
revoke all on function public.admin_einstellung_setzen(text, text) from public, anon;
grant execute on function public.admin_einstellung_setzen(text, text) to authenticated;

-- ---------------------------------------------------------------------
-- Kontrolle (nur lesend), EINE Ergebnistabelle:
--   Funktionen: anon = false ueberall; push_plan_empfaenger und
--               push_plan_log_zuruecknehmen: angemeldet = false,
--               admin_einstellung_setzen: angemeldet = true
--   Tabellen:   rls_an = true, anon = false (kein Lesen fuer anon)
-- ---------------------------------------------------------------------
select 'funktion' as art,
       p.proname::text as name,
       has_function_privilege('anon', p.oid, 'execute')          as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as angemeldet,
       null::boolean as rls_an
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('push_plan_empfaenger', 'push_plan_log_zuruecknehmen', 'admin_einstellung_setzen')
union all
select 'tabelle',
       c.relname::text,
       has_table_privilege('anon', c.oid, 'select'),
       has_table_privilege('authenticated', c.oid, 'select'),
       c.relrowsecurity
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relname in ('push_plan_log', 'admin_einstellungen')
 order by 1, 2;
