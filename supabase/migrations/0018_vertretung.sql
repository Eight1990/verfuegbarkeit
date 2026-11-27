-- =====================================================================
-- 0018: Disponenten-Konto fuer Max' Vertretung (Rollen + Briefkasten)
--
-- Vertrag: lokal-werkzeuge/vertretung-api.md, Abschnitte "Rollen" und
-- "Briefkasten". Entscheidungen Max 2026-11-26 (CLAUDE.md Regel 11).
--
-- Was:
--   admins             bekommt rolle ('admin' | 'disponent'), aktiv,
--                      gesperrt_am und email (nur Anzeige, fuer Disponenten).
--                      Bestehende Zeilen (heute: Max) werden ueber die
--                      Standardwerte automatisch rolle='admin', aktiv=true.
--   Eine Vertretung    Hoechstens EINE aktive Vertretung (Unique-Index).
--   is_admin()         zaehlt nur noch AKTIVE Zeilen. Haupt-Admin und aktive
--                      Vertretung duerfen damit alles, was bisher "Admin"
--                      durfte. Signatur und Rechte bleiben gleich, alle
--                      bestehenden Policies bleiben unveraendert.
--                      Ausnahme: Vertretung mit offenem Passwortwechsel
--                      (muss_pw_aendern) ist KEIN Admin (Entscheidung Max
--                      2026-11-27: Pflicht-Passwortwechsel beim ersten Login).
--   muss_passwort_aendern()  liefert auch fuer die aktive Vertretung mit
--                      offenem Wechsel true (App erkennt so den Pflichtwechsel).
--   admins lesen       nur noch einzelne Spalten (start_fp verborgen).
--   is_hauptadmin()    neu: aktive Zeile mit rolle='admin'.
--   admins lesen       eigene Zeile wie bisher; ALLE Zeilen nur noch der
--                      Haupt-Admin (die Vertretung sieht nur sich selbst).
--   app_dateien        Die Zeile 'stammliste_tresor' darf nur noch der
--                      Haupt-Admin loeschen. Lesen/Schreiben weiter fuer Admins,
--                      aber ein Trigger erlaubt der Vertretung nur Updates, die
--                      v2, gen und zugaenge der Huelle unveraendert lassen
--                      (kein Anlegen, kein Zuruecksetzen auf v1, kein Muell).
--   app_dateien_historie  Vor jedem Update/Delete der Tresor-Zeile wird der
--                      alte Stand kopiert (letzte 20). Lesen nur Haupt-Admin,
--                      zurueckholen nur per SQL-Editor (Review W3).
--   tresor_zugang      "Briefkasten" der Vertretung: oeffentlicher Schluessel
--                      (JWK), privater Schluessel verschluesselt mit dem
--                      Tresor-Passwort der Vertretung (Server kann ihn nicht
--                      lesen), Pruefcode. Ob die Vertretung freigegeben ist,
--                      steht NICHT hier, sondern in der Tresor-Huelle.
--   Geschrieben wird admins nur von Edge Functions (Service-Role).
--
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> einfuegen -> Run.
-- Voraussetzung: 0017 ist eingespielt. Kann mehrfach ausgefuehrt werden.
-- Reihenfolge: ERST diese Migration + Selbsttest, DANN Edge Functions
-- (vertretung-verwalten neu; mitarbeiter-verwalten, import-stammliste mit
-- Pruefung auf aktiv), DANN die App (index.html, tresor.js).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. admins: neue Spalten (Standardwerte machen bestehende Admins zu
--    rolle='admin', aktiv=true; bewusst KEIN update, damit ein zweiter
--    Lauf keine Vertretung umschreibt)
-- ---------------------------------------------------------------------
alter table public.admins
  add column if not exists rolle text not null default 'admin'
    check (rolle in ('admin', 'disponent'));
alter table public.admins
  add column if not exists aktiv boolean not null default true;
alter table public.admins
  add column if not exists gesperrt_am timestamptz;
alter table public.admins
  add column if not exists email text
    check (email is null or length(email) <= 320);

-- Pflicht-Passwortwechsel der Vertretung (Entscheidung Max 2026-11-27):
--   muss_pw_aendern  true nach Anlegen/Reaktivieren, false erst nach echtem
--                    Wechsel ueber die Edge Function passwort-setzen.
--   start_fp         Fingerabdruck des Startpassworts (SHA-256 mit Server-
--                    Geheimnis), damit passwort-setzen "neues = Startpasswort"
--                    ablehnen kann. Fuer Angemeldete NICHT lesbar (Spaltenrechte
--                    unten).
--   Der Haupt-Admin ist nie betroffen (Pruefregel admins_pw_nur_vertretung).
alter table public.admins
  add column if not exists muss_pw_aendern boolean not null default false;
alter table public.admins
  add column if not exists start_fp text
    check (start_fp is null or start_fp ~ '^[0-9a-f]{64}$');

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'admins_pw_nur_vertretung'
                    and conrelid = 'public.admins'::regclass) then
    alter table public.admins add constraint admins_pw_nur_vertretung
      check (rolle = 'disponent' or (not muss_pw_aendern and start_fp is null));
  end if;
end
$$;

-- Lesen nur noch einzelner Spalten (wie employees): start_fp bleibt
-- verborgen. Edge Functions (Service-Role) sind nicht betroffen.
revoke select on public.admins from authenticated;
grant select (user_id, notiz, erstellt_am, rolle, aktiv, gesperrt_am, email, muss_pw_aendern)
  on public.admins to authenticated;

comment on table public.admins is
  'Administratoren: rolle admin = Haupt-Admin (Max), rolle disponent = Vertretung (hoechstens eine aktiv). Geschrieben nur ueber Edge Functions.';

-- Hoechstens eine aktive Vertretung
create unique index if not exists admins_eine_vertretung
  on public.admins (rolle)
  where rolle = 'disponent' and aktiv;

-- ---------------------------------------------------------------------
-- 2. Rollen-Funktionen
--    is_admin(): gleiche Signatur wie 0002, zusaetzlich "aktiv" und - nur
--    fuer die Vertretung - "Passwortwechsel erledigt". Mit dem Startpasswort
--    hat die Vertretung also KEINE Admin-Rechte (auch kein Briefkasten).
--    Fuer rolle='admin' zaehlt das Flag nie (Haupt-Admin kann sich so nicht
--    aussperren).
-- ---------------------------------------------------------------------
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
  );
$fn$;

-- muss_passwort_aendern() (aus 0005): zusaetzlich true fuer die AKTIVE
-- Vertretung mit offenem Wechsel. Alle bisherigen Aufrufer (0005 woche_
-- bearbeitbar, 0014/0015 *_select_eigene, 0016 Boerse, 0017 Push-Abo)
-- haengen zusaetzlich an current_personalnummer() bzw. is_admin(); die
-- Vertretung hat keine Personalnummer, fuer Mitarbeitende und den
-- Haupt-Admin aendert sich nichts. Die App fragt die Funktion beim Login.
create or replace function public.muss_passwort_aendern()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select coalesce(
    (select e.muss_pw_aendern
       from public.employees e
      where e.user_id = auth.uid()),
    (select a.muss_pw_aendern
       from public.admins a
      where a.user_id = auth.uid()
        and a.rolle = 'disponent'
        and a.aktiv),
    false
  );
$fn$;
revoke all on function public.muss_passwort_aendern() from public, anon;
grant execute on function public.muss_passwort_aendern() to authenticated;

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
  );
$fn$;

-- Rechte wie in 0014 (ohne Anmeldung nicht aufrufbar)
revoke all on function public.is_admin()      from public, anon;
revoke all on function public.is_hauptadmin() from public, anon;
grant execute on function public.is_admin()      to authenticated, service_role;
grant execute on function public.is_hauptadmin() to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 3. admins lesen: eigene Zeile (admins_select_eigene, unveraendert aus
--    0002); alle Zeilen nur der Haupt-Admin.
-- ---------------------------------------------------------------------
drop policy if exists admins_admin_select on public.admins;
create policy admins_admin_select on public.admins
  for select to authenticated
  using (public.is_hauptadmin());

-- ---------------------------------------------------------------------
-- 4. app_dateien: Tresor-Zeile loeschen nur Haupt-Admin
-- ---------------------------------------------------------------------
drop policy if exists app_dateien_admin_delete on public.app_dateien;
create policy app_dateien_admin_delete on public.app_dateien
  for delete to authenticated
  using (
    public.is_admin()
    and (schluessel <> 'stammliste_tresor' or public.is_hauptadmin())
  );

-- ---------------------------------------------------------------------
-- 4b. Schutz der Tresor-Zeile vor der Vertretung (Trigger)
--     Die Vertretung darf den Tresor-INHALT neu verschluesseln (gleicher
--     Datenschluessel, gleiche Zugaenge), aber nicht:
--       - die Zeile neu anlegen,
--       - die Huelle auf v1 zuruecksetzen oder Unlesbares speichern,
--       - Generation (gen) oder Zugangsliste (zugaenge) aendern,
--       - den Schluessel der Zeile umbenennen.
--     Haupt-Admin unbeschraenkt. auth.uid() leer = Service-Role / SQL-Editor
--     -> unbeschraenkt.
-- ---------------------------------------------------------------------
create or replace function public.app_dateien_tresor_schutz()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_alt jsonb;
  v_neu jsonb;
begin
  -- Betrifft die Aenderung die Tresor-Zeile?
  if tg_op = 'INSERT' then
    if new.schluessel is distinct from 'stammliste_tresor' then
      return new;
    end if;
  else
    if new.schluessel is distinct from 'stammliste_tresor'
       and old.schluessel is distinct from 'stammliste_tresor' then
      return new;
    end if;
  end if;

  if auth.uid() is null or public.is_hauptadmin() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    raise exception 'Tresor: nur der Haupt-Admin darf den Tresor anlegen.'
      using errcode = '42501';
  end if;

  if old.schluessel is distinct from new.schluessel then
    raise exception 'Tresor: der Schluessel der Tresor-Zeile darf nicht geaendert werden.'
      using errcode = '42501';
  end if;

  begin
    v_alt := convert_from(decode(old.inhalt_base64, 'base64'), 'UTF8')::jsonb;
    v_neu := convert_from(decode(new.inhalt_base64, 'base64'), 'UTF8')::jsonb;
  exception when others then
    v_alt := null;
    v_neu := null;
  end;

  if v_alt is null or v_neu is null
     or jsonb_typeof(v_alt) is distinct from 'object'
     or jsonb_typeof(v_neu) is distinct from 'object' then
    raise exception 'Tresor: Huelle nicht lesbar - Aenderung abgelehnt.'
      using errcode = '42501';
  end if;

  if (v_alt -> 'v') is distinct from '2'::jsonb
     or (v_neu -> 'v') is distinct from '2'::jsonb then
    raise exception 'Tresor: die Vertretung darf nur einen Tresor im Format v2 speichern.'
      using errcode = '42501';
  end if;

  if (v_neu -> 'gen') is null
     or (v_neu -> 'gen') is distinct from (v_alt -> 'gen')
     or jsonb_typeof(v_neu -> 'zugaenge') is distinct from 'array'
     or (v_neu -> 'zugaenge') is distinct from (v_alt -> 'zugaenge') then
    raise exception 'Tresor: Datenschluessel und Zugaenge darf nur der Haupt-Admin aendern.'
      using errcode = '42501';
  end if;

  return new;
end;
$fn$;
revoke all on function public.app_dateien_tresor_schutz() from public, anon, authenticated;

drop trigger if exists app_dateien_tresor_schutz on public.app_dateien;
create trigger app_dateien_tresor_schutz
  before insert or update on public.app_dateien
  for each row execute function public.app_dateien_tresor_schutz();

-- ---------------------------------------------------------------------
-- 4c. Historie der Tresor-Zeile (Review W3, 2026-11-27)
--     Die Vertretung darf ct/iv neu schreiben; der Schutz-Trigger kann nicht
--     pruefen, ob das Chiffrat brauchbar ist. Darum wird VOR jedem Update und
--     Delete der Tresor-Zeile der alte Stand kopiert (je Schluessel nur die
--     letzten 20 Staende). Zurueckholen nur durch Max im SQL-Editor.
--     Lesen: nur Haupt-Admin. Schreiben: niemand direkt (nur der Trigger).
--     Trigger-Reihenfolge: BEFORE-Trigger laufen in Namensreihenfolge:
--       app_dateien_tresor_schutz -> app_dateien_version -> app_dateien_zz_tresor_historie.
--     Lehnt der Schutz-Trigger ab, wird die ganze Anweisung (samt Kopie) verworfen.
-- ---------------------------------------------------------------------
create table if not exists public.app_dateien_historie (
  id               bigserial primary key,
  schluessel       text not null,
  dateiname        text,
  inhalt_base64    text not null,
  version          integer,
  aktualisiert_am  timestamptz,
  vorgang          text not null check (vorgang in ('UPDATE', 'DELETE')),
  gesichert_am     timestamptz not null default now(),
  gesichert_von    uuid              -- auth.uid() des Aendernden; leer = SQL-Editor/Service-Role
);
create index if not exists app_dateien_historie_schluessel_id
  on public.app_dateien_historie (schluessel, id desc);

comment on table public.app_dateien_historie is
  'Letzte 20 Staende der Tresor-Zeile (nur Chiffrat, keine Klarnamen). Lesen nur Haupt-Admin, geschrieben nur per Trigger.';

alter table public.app_dateien_historie enable row level security;
revoke all on public.app_dateien_historie from public, anon, authenticated;
grant select on public.app_dateien_historie to authenticated;
revoke all on sequence public.app_dateien_historie_id_seq from public, anon, authenticated;

drop policy if exists app_dateien_historie_haupt_select on public.app_dateien_historie;
create policy app_dateien_historie_haupt_select on public.app_dateien_historie
  for select to authenticated
  using (public.is_hauptadmin());

create or replace function public.app_dateien_tresor_historie()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  -- Gleiche Erkennung wie app_dateien_tresor_schutz: betrifft es die Tresor-Zeile?
  -- (NEW nur bei UPDATE anfassen; bei DELETE muss OLD zurueckgegeben werden, sonst
  -- faellt das Loeschen still aus.)
  if tg_op = 'DELETE' then
    if old.schluessel is distinct from 'stammliste_tresor' then
      return old;
    end if;
  else
    if old.schluessel is distinct from 'stammliste_tresor'
       and new.schluessel is distinct from 'stammliste_tresor' then
      return new;
    end if;
  end if;

  insert into public.app_dateien_historie
    (schluessel, dateiname, inhalt_base64, version, aktualisiert_am, vorgang, gesichert_von)
  values
    (old.schluessel, old.dateiname, old.inhalt_base64, old.version, old.aktualisiert_am, tg_op, auth.uid());

  -- Je Schluessel nur die letzten 20 Staende behalten
  delete from public.app_dateien_historie h
   where h.schluessel = old.schluessel
     and h.id not in (select h2.id from public.app_dateien_historie h2
                       where h2.schluessel = old.schluessel
                       order by h2.id desc
                       limit 20);

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$fn$;
revoke all on function public.app_dateien_tresor_historie() from public, anon, authenticated;

drop trigger if exists app_dateien_zz_tresor_historie on public.app_dateien;
create trigger app_dateien_zz_tresor_historie
  before update or delete on public.app_dateien
  for each row execute function public.app_dateien_tresor_historie();

-- ---------------------------------------------------------------------
-- 5. Briefkasten der Vertretung
-- ---------------------------------------------------------------------
create table if not exists public.tresor_zugang (
  user_id          uuid primary key references auth.users(id) on delete cascade,
  oeffentlich      jsonb not null
                   check (jsonb_typeof(oeffentlich) = 'object'
                          and oeffentlich ?& array['kty', 'crv', 'x', 'y']
                          and length(oeffentlich::text) <= 1000),
  privat_verpackt  jsonb not null
                   check (jsonb_typeof(privat_verpackt) = 'object'
                          and length(privat_verpackt::text) <= 4000),
  pruefcode        text not null
                   check (pruefcode ~ '^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$'),
  angelegt_am      timestamptz not null default now()
);

comment on table public.tresor_zugang is
  'Briefkasten der Vertretung: oeffentlicher ECDH-Schluessel, verschluesselter privater Schluessel, Pruefcode. Keine Klarnamen, keine Freigabe.';

alter table public.tresor_zugang enable row level security;

revoke all on public.tresor_zugang from public, anon, authenticated;
grant select, insert, update, delete on public.tresor_zugang to authenticated;

-- Eigene Zeile: nur die AKTIVE Vertretung (aktiver Admin, aber nicht Haupt-Admin)
drop policy if exists tresor_zugang_eigene on public.tresor_zugang;
create policy tresor_zugang_eigene on public.tresor_zugang
  for all to authenticated
  using (
    user_id = auth.uid()
    and public.is_admin()
    and not public.is_hauptadmin()
  )
  with check (
    user_id = auth.uid()
    and public.is_admin()
    and not public.is_hauptadmin()
  );

-- Haupt-Admin: alle Zeilen lesen (Pruefcode vergleichen, Freigabe) und loeschen
drop policy if exists tresor_zugang_haupt_select on public.tresor_zugang;
create policy tresor_zugang_haupt_select on public.tresor_zugang
  for select to authenticated
  using (public.is_hauptadmin());

drop policy if exists tresor_zugang_haupt_delete on public.tresor_zugang;
create policy tresor_zugang_haupt_delete on public.tresor_zugang
  for delete to authenticated
  using (public.is_hauptadmin());

-- ---------------------------------------------------------------------
-- Kontrolle (nur lesend, nur Zaehlungen):
--   haupt_admins_aktiv >= 1 (heute: 1), vertretungen_aktiv 0 oder 1,
--   anon_funktionen = 0, tresor_trigger = 1, anon_tabelle = false,
--   rls_tresor_zugang = true, haupt_admin_mit_pw_flag = 0,
--   start_fp_lesbar = false, pw_regel = 1,
--   historie_trigger = 1, anon_historie = false, rls_historie = true
-- ---------------------------------------------------------------------
select
  (select count(*) from public.admins where rolle = 'admin' and aktiv)      as haupt_admins_aktiv,
  (select count(*) from public.admins where rolle = 'disponent' and aktiv)  as vertretungen_aktiv,
  (select count(*) from public.admins where not aktiv)                      as gesperrt,
  (select count(*) from public.admins
    where rolle = 'disponent' and aktiv and muss_pw_aendern)               as vertretung_pw_offen,
  (select count(*) from public.admins
    where rolle = 'admin' and (muss_pw_aendern or start_fp is not null))   as haupt_admin_mit_pw_flag,
  has_column_privilege('authenticated', 'public.admins', 'start_fp', 'select') as start_fp_lesbar,
  (select count(*) from pg_constraint
    where conname = 'admins_pw_nur_vertretung'
      and conrelid = 'public.admins'::regclass)                             as pw_regel,
  (select count(*) from unnest(array['public.is_admin()', 'public.is_hauptadmin()',
                                     'public.muss_passwort_aendern()',
                                     'public.app_dateien_tresor_schutz()',
                                     'public.app_dateien_tresor_historie()']) f(n)
    where has_function_privilege('anon', f.n, 'execute'))                   as anon_funktionen,
  (select count(*) from pg_trigger t
    where t.tgrelid = 'public.app_dateien'::regclass
      and t.tgname = 'app_dateien_tresor_schutz' and not t.tgisinternal)   as tresor_trigger,
  (select count(*) from pg_trigger t
    where t.tgrelid = 'public.app_dateien'::regclass
      and t.tgname = 'app_dateien_zz_tresor_historie' and not t.tgisinternal) as historie_trigger,
  has_table_privilege('anon', 'public.app_dateien_historie', 'select')      as anon_historie,
  (select c.relrowsecurity from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'app_dateien_historie')      as rls_historie,
  has_table_privilege('anon', 'public.tresor_zugang', 'select')             as anon_tabelle,
  (select c.relrowsecurity from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'tresor_zugang')             as rls_tresor_zugang;
