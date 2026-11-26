-- =====================================================================
-- 0017: Push-Nachrichten (Web Push) fuer die App "ZiG Minijob"
--
-- Was:
--   push_abo                 Push-Abos je Geraet (mehrere Geraete je Person).
--                            Mitarbeitende: mit Personalnummer. Admin-Geraet
--                            (nur fuer "Test-Push an mein Geraet"): ohne.
--                            Jeder sieht nur die eigenen Abos.
--   push_erinnerung_log      Welche Erinnerung (Woche, Stunden vor Frist)
--                            schon verschickt ist -> nie doppelt.
--   Trigger an employees     Wird jemand deaktiviert, sind seine Abos weg.
--   einstellung_setzen       Admin speichert die Erinnerungszeiten
--                            (app_einstellungen.push_erinnerung_stunden, z. B. "24,3").
--   Cron "push-erinnerung"   alle 15 Min.: NUR wenn eine Erinnerung faellig ist,
--                            ruft die Datenbank (pg_net) die Edge Function
--                            push-senden auf. Geheimwert aus dem Supabase-Vault
--                            (Name: push_cron_geheimnis) - den Wert setzt Max.
--   Loeschfrist              Abos ohne Lebenszeichen seit 6 Monaten und
--                            Erinnerungs-Log aelter als 12 Monate werden geloescht.
--
-- Inhalt der Nachrichten (in der Edge Function): keine Namen, keine Personalnummern.
-- Versand an Google/Apple/Mozilla nur an deren bekannte Push-Adressen (Pruefung unten).
--
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> einfuegen -> Run.
-- Voraussetzung: 0016 ist eingespielt. Kann mehrfach ausgefuehrt werden.
-- Reihenfolge: ERST diese Migration + Selbsttest, DANN Function push-senden,
-- DANN JWT-Schalter AUS (Max), DANN die App (index.html, sw.js).
-- =====================================================================

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ---------------------------------------------------------------------
-- Tabellen
-- ---------------------------------------------------------------------
create table if not exists public.push_abo (
  id               bigserial primary key,
  user_id          uuid not null references auth.users(id) on delete cascade,
  personalnummer   text references public.employees(personalnummer) on delete cascade,
  endpoint         text not null unique
                   check (length(endpoint) <= 1000 and endpoint ~ (
                     '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com'
                     || '|[a-z0-9.-]+\.push\.apple\.com)/')),
  p256dh           text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}$'),
  auth             text not null check (auth ~ '^[A-Za-z0-9_-]{16,32}$'),
  sprache          text not null default 'de'
                   check (sprache in ('de','en','uk','tr','bs','hr','sr','hu','ro','es','el','pl')),
  erstellt_am      timestamptz not null default now(),
  zuletzt_gesehen  timestamptz not null default now(),   -- Geraet hat sich zuletzt gemeldet
  zuletzt_ok       timestamptz                            -- letzter erfolgreicher Versand
);
create index if not exists push_abo_pn_idx   on public.push_abo (personalnummer);
create index if not exists push_abo_user_idx on public.push_abo (user_id);

create table if not exists public.push_erinnerung_log (
  kw_start_datum  date not null,
  stunden         int  not null check (stunden between 1 and 168),
  gesendet_am     timestamptz not null default now(),
  empfaenger      int  not null default 0,
  primary key (kw_start_datum, stunden)
);

alter table public.push_abo            enable row level security;
alter table public.push_erinnerung_log enable row level security;

revoke all on public.push_abo            from anon, authenticated;
revoke all on public.push_erinnerung_log from anon, authenticated;
-- Lesen: nur eigene Abos. Schreiben nur ueber die Funktionen unten.
grant select on public.push_abo to authenticated;
grant select on public.push_erinnerung_log to authenticated;

drop policy if exists push_abo_eigene on public.push_abo;
create policy push_abo_eigene on public.push_abo
  for select to authenticated using (user_id = auth.uid());

drop policy if exists push_erinnerung_log_admin on public.push_erinnerung_log;
create policy push_erinnerung_log_admin on public.push_erinnerung_log
  for select to authenticated using (public.is_admin());

-- ---------------------------------------------------------------------
-- Abo speichern / loeschen (eigenes Geraet)
-- ---------------------------------------------------------------------
create or replace function public.push_abo_speichern(
  p_endpoint text, p_p256dh text, p_auth text, p_sprache text)
returns json
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_uid   uuid := auth.uid();
  v_pn    text;
  v_admin boolean := public.is_admin();
begin
  if v_uid is null then
    raise exception 'Nicht angemeldet.';
  end if;
  if not v_admin then
    v_pn := public.current_personalnummer();
    if v_pn is null then
      raise exception 'Zugang ist nicht aktiv.';
    end if;
    if public.muss_passwort_aendern() then
      raise exception 'Bitte zuerst das Passwort aendern.';
    end if;
  end if;

  insert into public.push_abo (user_id, personalnummer, endpoint, p256dh, auth, sprache)
  values (v_uid, v_pn, p_endpoint, p_p256dh, p_auth, coalesce(p_sprache, 'de'))
  on conflict (endpoint) do update
     set user_id = excluded.user_id,
         personalnummer = excluded.personalnummer,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         sprache = excluded.sprache,
         zuletzt_gesehen = now();

  -- hoechstens 5 Geraete je Anmeldung: aelteste fallen weg
  delete from public.push_abo
   where user_id = v_uid
     and id not in (select id from public.push_abo where user_id = v_uid
                     order by zuletzt_gesehen desc limit 5);

  return json_build_object('ok', true);
end;
$fn$;
revoke all on function public.push_abo_speichern(text, text, text, text) from public, anon;
grant execute on function public.push_abo_speichern(text, text, text, text) to authenticated;

create or replace function public.push_abo_loeschen(p_endpoint text)
returns json
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_weg int;
begin
  delete from public.push_abo where endpoint = p_endpoint and user_id = auth.uid();
  get diagnostics v_weg = row_count;
  return json_build_object('ok', true, 'geloescht', v_weg);
end;
$fn$;
revoke all on function public.push_abo_loeschen(text) from public, anon;
grant execute on function public.push_abo_loeschen(text) to authenticated;

-- ---------------------------------------------------------------------
-- push_status (nur Admin): wer hat Push aktiv (nur Nummer + Anzahl Geraete)
-- ---------------------------------------------------------------------
create or replace function public.push_status()
returns table (personalnummer text, geraete int, zuletzt timestamptz)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
begin
  if not public.is_admin() then
    raise exception 'Nur fuer Admins.';
  end if;
  return query
    select a.personalnummer, count(*)::int, max(a.zuletzt_gesehen)
      from public.push_abo a
      join public.employees e on e.personalnummer = a.personalnummer and e.aktiv
     group by a.personalnummer
     order by a.personalnummer;
end;
$fn$;
revoke all on function public.push_status() from public, anon;
grant execute on function public.push_status() to authenticated;

-- ---------------------------------------------------------------------
-- einstellung_setzen (nur Admin, nur erlaubte Schluessel)
-- ---------------------------------------------------------------------
create or replace function public.einstellung_setzen(p_schluessel text, p_wert text)
returns json
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_teil text;
begin
  if not public.is_admin() then
    raise exception 'Nur fuer Admins.';
  end if;
  if p_schluessel = 'push_erinnerung_stunden' then
    -- "" = keine Erinnerung; sonst 1 bis 3 Zahlen 1..168, z. B. "24,3"
    if coalesce(p_wert, '') <> '' then
      if p_wert !~ '^[0-9]{1,3}(,[0-9]{1,3}){0,2}$' then
        raise exception 'Erinnerungszeiten: 1 bis 3 Zahlen, mit Komma getrennt (z. B. 24,3).';
      end if;
      foreach v_teil in array string_to_array(p_wert, ',') loop
        if v_teil::int not between 1 and 168 then
          raise exception 'Erinnerungszeiten: jede Zahl zwischen 1 und 168 Stunden.';
        end if;
      end loop;
    end if;
  else
    raise exception 'Diese Einstellung kann hier nicht geaendert werden.';
  end if;

  insert into public.app_einstellungen (schluessel, wert) values (p_schluessel, coalesce(p_wert, ''))
  on conflict (schluessel) do update set wert = excluded.wert;
  return json_build_object('ok', true);
end;
$fn$;
revoke all on function public.einstellung_setzen(text, text) from public, anon;
grant execute on function public.einstellung_setzen(text, text) to authenticated;

-- ---------------------------------------------------------------------
-- Deaktivierte Mitarbeitende: Abos sofort loeschen
-- ---------------------------------------------------------------------
create or replace function public.push_abo_bei_deaktivierung()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  if new.aktiv = false and old.aktiv is distinct from false then
    delete from public.push_abo where personalnummer = new.personalnummer;
  end if;
  return new;
end;
$fn$;
revoke all on function public.push_abo_bei_deaktivierung() from public, anon, authenticated;

drop trigger if exists push_abo_deaktiviert on public.employees;
create trigger push_abo_deaktiviert
  after update of aktiv on public.employees
  for each row execute function public.push_abo_bei_deaktivierung();

-- ---------------------------------------------------------------------
-- Erinnerung: faellige Stufen (ohne Seiteneffekt) und Empfaenger
-- Eine Stufe "s" ist faellig, wenn jetzt >= Frist - s Stunden, die Frist
-- noch nicht vorbei ist und die Stufe fuer die Woche noch nicht im Log steht.
-- Sind mehrere Stufen auf einmal faellig (z. B. nach Ausfall), geht nur
-- EINE Nachricht raus; alle faelligen Stufen werden als erledigt vermerkt.
-- ---------------------------------------------------------------------
create or replace function public.push_erinnerung_stunden()
returns int[]
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select coalesce(
    (select array_agg(distinct t::int)
       from public.app_einstellungen e,
            unnest(string_to_array(nullif(e.wert, ''), ',')) as t
      where e.schluessel = 'push_erinnerung_stunden'
        and t ~ '^[0-9]{1,3}$' and t::int between 1 and 168),
    case when exists (select 1 from public.app_einstellungen where schluessel = 'push_erinnerung_stunden')
         then '{}'::int[] else array[24, 3] end);
$fn$;
revoke all on function public.push_erinnerung_stunden() from public, anon, authenticated;

create or replace function public.push_erinnerung_stufen(p_jetzt timestamptz default now())
returns table (kw_start_datum date, frist timestamptz, stunden int)
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select w.kw_start_datum, w.abgabefrist, s.h
    from public.weeks w,
         unnest(public.push_erinnerung_stunden()) as s(h)
   where w.abgabefrist > p_jetzt
     and p_jetzt >= w.abgabefrist - make_interval(hours => s.h)
     and not exists (select 1 from public.push_erinnerung_log l
                      where l.kw_start_datum = w.kw_start_datum and l.stunden = s.h);
$fn$;
revoke all on function public.push_erinnerung_stufen(timestamptz) from public, anon, authenticated;

-- Fuer den Cron: steht etwas an? (ohne Seiteneffekt)
create or replace function public.push_erinnerung_steht_an()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select exists (select 1 from public.push_erinnerung_stufen(now()));
$fn$;
revoke all on function public.push_erinnerung_steht_an() from public, anon, authenticated;

-- Nur fuer die Edge Function (service_role): vermerkt die faelligen Stufen
-- und liefert die Abos der Personen OHNE Abgabe fuer die Woche.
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
                          and s.kw_start_datum = w.kw_start_datum);

    insert into public.push_erinnerung_log (kw_start_datum, stunden, empfaenger)
    select w.kw_start_datum, st, v_anzahl from unnest(w.stufen) as st
    on conflict do nothing;

    return query
      select a.id, a.endpoint, a.p256dh, a.auth, a.sprache, w.kw_start_datum, w.frist
        from public.push_abo a
        join public.employees e on e.personalnummer = a.personalnummer and e.aktiv
       where not exists (select 1 from public.submissions s
                          where s.personalnummer = a.personalnummer
                            and s.kw_start_datum = w.kw_start_datum);
  end loop;
end;
$fn$;
revoke all on function public.push_erinnerung_faellig(timestamptz) from public, anon, authenticated;
grant execute on function public.push_erinnerung_faellig(timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- Nur fuer die Edge Function (service_role)
-- ---------------------------------------------------------------------
-- Boerse: Abos der Berechtigten eines OFFENEN Angebots (nie "an alle")
create or replace function public.push_boerse_empfaenger(p_angebot_id bigint)
returns table (abo_id bigint, endpoint text, p256dh text, auth text, sprache text,
               datum date, schicht_id text, beginn time, ende time, schluss timestamptz)
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select a.id, a.endpoint, a.p256dh, a.auth, a.sprache,
         o.datum, o.schicht_id, o.beginn, o.ende, public.boerse_schluss(o.datum, o.beginn)
    from public.boerse_angebot o
    join public.boerse_berechtigt b on b.angebot_id = o.id
    join public.employees e on e.personalnummer = b.personalnummer and e.aktiv
    join public.push_abo a on a.personalnummer = b.personalnummer
   where o.id = p_angebot_id
     and o.status = 'frei'
     and now() < public.boerse_schluss(o.datum, o.beginn)
     and not exists (select 1 from public.planung p
                      where p.personalnummer = b.personalnummer and p.datum = o.datum);
$fn$;
revoke all on function public.push_boerse_empfaenger(bigint) from public, anon, authenticated;
grant execute on function public.push_boerse_empfaenger(bigint) to service_role;

-- Test-Push: Abos einer Anmeldung (die Function prueft vorher, dass es ein Admin ist)
create or replace function public.push_abo_fuer_user(p_user uuid)
returns table (abo_id bigint, endpoint text, p256dh text, auth text, sprache text)
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select a.id, a.endpoint, a.p256dh, a.auth, a.sprache
    from public.push_abo a where a.user_id = p_user;
$fn$;
revoke all on function public.push_abo_fuer_user(uuid) from public, anon, authenticated;
grant execute on function public.push_abo_fuer_user(uuid) to service_role;

-- Ergebnis des Versands: erfolgreiche Abos merken, abgelaufene (404/410) loeschen
create or replace function public.push_versand_ergebnis(p_ok bigint[], p_weg bigint[])
returns json
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_weg int;
begin
  update public.push_abo set zuletzt_ok = now() where id = any(coalesce(p_ok, '{}'));
  delete from public.push_abo where id = any(coalesce(p_weg, '{}'));
  get diagnostics v_weg = row_count;
  return json_build_object('geloescht', v_weg);
end;
$fn$;
revoke all on function public.push_versand_ergebnis(bigint[], bigint[]) from public, anon, authenticated;
grant execute on function public.push_versand_ergebnis(bigint[], bigint[]) to service_role;

-- ---------------------------------------------------------------------
-- Loeschfrist: Stand 0016 plus Push (Abos ohne Lebenszeichen 6 Monate,
-- Erinnerungs-Log nach der allgemeinen Grenze)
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
    'fehler',             v_fehler
  );

  insert into public.loeschlauf (ergebnis) values (v_ergebnis::jsonb);

  return v_ergebnis;
end;
$fn$;
revoke all on function public.loeschfrist_anwenden(int) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Cron: alle 15 Minuten pruefen; nur wenn eine Erinnerung ansteht UND der
-- Geheimwert im Vault liegt, ruft die Datenbank die Edge Function auf.
-- ---------------------------------------------------------------------
do $$
begin
  if exists (select 1 from cron.job where jobname = 'push-erinnerung') then
    perform cron.unschedule('push-erinnerung');
  end if;
end;
$$;

select cron.schedule('push-erinnerung', '*/15 * * * *', $job$
  select net.http_post(
    url     := 'https://egrttdarpmqhczntsqzh.supabase.co/functions/v1/push-senden',
    headers := jsonb_build_object(
                 'Content-Type', 'application/json',
                 'x-cron-geheimnis', (select s.decrypted_secret from vault.decrypted_secrets s
                                       where s.name = 'push_cron_geheimnis' limit 1)),
    body    := '{"aktion":"erinnerung"}'::jsonb,
    timeout_milliseconds := 30000)
  where public.push_erinnerung_steht_an()
    and exists (select 1 from vault.decrypted_secrets s where s.name = 'push_cron_geheimnis');
$job$);

-- ---------------------------------------------------------------------
-- Kontrolle (nur lesend): anon = false in jeder Zeile; die internen
-- Funktionen (push_erinnerung_*, push_boerse_empfaenger, push_abo_fuer_user,
-- push_versand_ergebnis, push_abo_bei_deaktivierung, loeschfrist_anwenden):
-- angemeldet = false
-- ---------------------------------------------------------------------
select p.proname as funktion,
       has_function_privilege('anon', p.oid, 'execute')          as anon,
       has_function_privilege('authenticated', p.oid, 'execute') as angemeldet
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname in ('push_abo_speichern','push_abo_loeschen','push_status','einstellung_setzen',
                     'push_abo_bei_deaktivierung','push_erinnerung_stunden','push_erinnerung_stufen',
                     'push_erinnerung_steht_an','push_erinnerung_faellig','push_boerse_empfaenger',
                     'push_abo_fuer_user','push_versand_ergebnis','loeschfrist_anwenden')
 order by 1;
