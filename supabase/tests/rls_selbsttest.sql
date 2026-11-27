-- =====================================================================
-- Selbsttest der Sicherheitsregeln (Row Level Security)
--
-- WOZU: beweist in der echten Datenbank, dass
--   1. ein Mitarbeiter keine fremden Daten lesen kann,
--   2. ein Mitarbeiter keine fremden Daten schreiben kann,
--   3. nach der Abgabefrist nichts mehr geaendert werden kann,
--   4. eine deaktivierte Personalnummer nichts mehr speichern kann,
--   5. der Passwort-Fingerabdruck fuer niemanden lesbar ist,
--   6. bei offenem Passwortwechsel (Migration 0005) nichts gespeichert wird,
--   7. geplante Schichten (Migration 0006) nur der Betroffene sieht und nur
--      Admins aendern koennen,
--   8. die Loeschfrist (Migration 0012) als Cron-Job eingerichtet und die
--      Loeschfunktion von aussen nicht aufrufbar ist.
--   9. der Stammlisten-Tresor (Migration 0013) nur fuer Admins lesbar und
--      aenderbar ist, der Versionszaehler hochzaehlt und in der Datenbank nur
--      die verschluesselte Huelle liegt (keine Klarnamen).
--  10. Push-Abos (Migration 0017) nur eigene sichtbar, nur ueber Funktionen
--      schreibbar, nur an Google/Apple/Mozilla-Adressen, Erinnerung nur an
--      Personen ohne Abgabe und nie doppelt, Deaktivierte ohne Abos.
--  11. die Abgabe fuer eine Person (Migration 0019) nur Admins erlaubt ist.
--
-- VORHER: es muessen mindestens ZWEI aktive Personalnummern angelegt sein.
--         Am einfachsten: im Admin-Bereich die Datei
--         beispiel_stammliste.xlsx hochladen und uebernehmen.
--
-- SO AUSFUEHREN (Supabase-Dashboard -> SQL Editor):
--   1. Diese Datei einmal komplett einfuegen und ausfuehren (legt den Test an)
--   2. Danach jederzeit:   select * from public.rls_selbsttest();
--
-- Der Test aendert nichts dauerhaft: alles, was er anfasst, setzt er
-- wieder zurueck. Er laeuft in einer einzigen Transaktion.
-- =====================================================================

create or replace function public.rls_selbsttest()
returns table (
  nr        int,
  pruefung  text,
  erwartet  text,
  ergebnis  text,
  bestanden boolean
)
language plpgsql
as $fn$
declare
  v_a_pn      text;
  v_a_user    uuid;
  v_b_pn      text;
  v_b_user    uuid;
  v_kw        date;
  v_datum     date;
  v_schicht   text;
  v_zahl      int;
  v_eigene    int;
  v_text      text;
  v_frist_alt timestamptz;
  v_a_flag    boolean;
  v_b_flag    boolean;
  v_ang1      bigint;
  v_ang2      bigint;
  v_ang3      bigint;
  v_json      json;
  v_zahl2     int;
  v_frist_push timestamptz;
  v_nr        int := 0;
begin
  -- ------------------------------------------------------------------
  -- Vorbereitung
  -- ------------------------------------------------------------------
  select e.personalnummer, e.user_id into v_a_pn, v_a_user
  from public.employees e
  where e.aktiv and e.user_id is not null
  order by e.personalnummer
  limit 1;

  if v_a_pn is null then
    raise exception 'Kein aktiver Zugang gefunden. Bitte zuerst die Stammliste hochladen.';
  end if;

  select e.personalnummer, e.user_id into v_b_pn, v_b_user
  from public.employees e
  where e.aktiv and e.user_id is not null and e.personalnummer <> v_a_pn
  order by e.personalnummer
  limit 1;

  if v_b_pn is null then
    raise exception 'Es werden zwei aktive Personalnummern gebraucht. Bitte Stammliste mit mindestens zwei Zeilen hochladen.';
  end if;

  v_kw := public.aktive_woche();
  perform public.get_or_create_week(v_kw);

  -- Alles Folgende laeuft in einer Unter-Transaktion und wird am Ende zurueckgerollt,
  -- damit der Test keine echten Daten veraendert (auch nicht die der Testkonten).
  begin
  delete from public.availability where personalnummer in (v_a_pn, v_b_pn) and kw_start_datum = v_kw;

  -- eine freie Schicht suchen, die noch keiner von beiden gewaehlt hat
  select ws.datum, ws.schicht_id into v_datum, v_schicht
  from public.week_shifts ws
  join public.week_days wd on wd.datum = ws.datum
  where ws.kw_start_datum = v_kw
    and ws.aktiv
    and not wd.gesperrt
    and not exists (
      select 1 from public.availability a
      where a.datum = ws.datum and a.schicht_id = ws.schicht_id
        and a.personalnummer in (v_a_pn, v_b_pn)
    )
  order by ws.datum, ws.sortierung
  limit 1;

  if v_datum is null then
    raise exception 'Keine freie Schicht zum Testen gefunden. Bitte im Admin-Bereich pruefen, ob in der Bearbeitungswoche Schichten aktiv sind.';
  end if;

  -- eigene Eintraege von A zaehlen (Vergleichswert fuer Test 5)
  select count(*) into v_eigene
  from public.availability a where a.personalnummer = v_a_pn;

  -- Passwortwechsel-Flag von A merken und fuer die Tests abschalten.
  -- Ein offener Passwortwechsel sperrt das Speichern (siehe Test 11b);
  -- am Ende wird der urspruengliche Wert wiederhergestellt.
  select e.muss_pw_aendern into v_a_flag
  from public.employees e where e.personalnummer = v_a_pn;
  update public.employees set muss_pw_aendern = false where personalnummer = v_a_pn;

  -- ------------------------------------------------------------------
  -- Ab hier arbeiten wir als Mitarbeiter A
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_a_user, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  -- 1) Nur die eigene Zeile in employees sichtbar
  select count(*) into v_zahl from public.employees;
  v_nr := v_nr + 1;
  return query select v_nr,
    ('Mitarbeiter ' || v_a_pn || ' sieht Zeilen in employees')::text,
    'genau 1'::text, v_zahl::text, (v_zahl = 1);

  -- 2) Eigene Personalnummer wird erkannt
  v_text := public.current_personalnummer();
  v_nr := v_nr + 1;
  return query select v_nr,
    'Eigene Personalnummer wird erkannt'::text,
    v_a_pn, coalesce(v_text, '(leer)'), (v_text = v_a_pn);

  -- 3) Kein Admin
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter ist kein Admin'::text,
    'false'::text, public.is_admin()::text, (public.is_admin() = false);

  -- 4) Fremde Verfuegbarkeiten sind nicht lesbar
  select count(*) into v_zahl
  from public.availability a where a.personalnummer = v_b_pn;
  v_nr := v_nr + 1;
  return query select v_nr,
    ('Fremde Verfuegbarkeiten von ' || v_b_pn || ' lesbar')::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  -- 5) Insgesamt nur eigene Verfuegbarkeiten sichtbar
  select count(*) into v_zahl from public.availability;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Sichtbare Verfuegbarkeiten insgesamt'::text,
    ('nur eigene: ' || v_eigene)::text, v_zahl::text, (v_zahl = v_eigene);

  -- 6) Fremde Abgaben sind nicht lesbar
  select count(*) into v_zahl
  from public.submissions s where s.personalnummer = v_b_pn;
  v_nr := v_nr + 1;
  return query select v_nr,
    ('Fremde Abgabe von ' || v_b_pn || ' lesbar')::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  -- 7) Schreiben auf eine fremde Personalnummer muss scheitern
  begin
    insert into public.availability (personalnummer, datum, schicht_id)
    values (v_b_pn, v_datum, v_schicht);
    v_nr := v_nr + 1;
    return query select v_nr,
      ('Verfuegbarkeit fuer fremde Nummer ' || v_b_pn || ' einfuegen')::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      ('Verfuegbarkeit fuer fremde Nummer ' || v_b_pn || ' einfuegen')::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- 8) Fremde Abgabe anlegen muss scheitern
  begin
    insert into public.submissions (personalnummer, kw_start_datum, max_schichten)
    values (v_b_pn, v_kw, 3);
    v_nr := v_nr + 1;
    return query select v_nr,
      ('Abgabe fuer fremde Nummer ' || v_b_pn || ' anlegen')::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      ('Abgabe fuer fremde Nummer ' || v_b_pn || ' anlegen')::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- 9) Fremde Personalnummer deaktivieren muss scheitern
  begin
    update public.employees set aktiv = false where personalnummer = v_b_pn;
    v_nr := v_nr + 1;
    return query select v_nr,
      ('Fremde Nummer ' || v_b_pn || ' deaktivieren')::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      ('Fremde Nummer ' || v_b_pn || ' deaktivieren')::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- 10) Passwort-Fingerabdruck ist nicht lesbar
  begin
    execute 'select passwort_fp from public.employees limit 1' into v_text;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Passwort-Fingerabdruck lesen'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Passwort-Fingerabdruck lesen'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- 11) Eigene Abgabe speichern muss funktionieren (wird zurueckgenommen)
  begin
    perform public.abgabe_speichern(
      v_kw, null, 'Selbsttest',
      json_build_array(json_build_object('datum', v_datum, 'schicht_id', v_schicht))::jsonb
    );
    v_nr := v_nr + 1;
    return query select v_nr,
      'Eigene Abgabe vor der Frist speichern'::text,
      'gespeichert'::text, 'gespeichert'::text, true;
    delete from public.availability
     where personalnummer = v_a_pn and datum = v_datum and schicht_id = v_schicht;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Eigene Abgabe vor der Frist speichern'::text,
      'gespeichert'::text, ('FEHLER: ' || left(sqlerrm, 70))::text, false;
  end;

  -- 11b) Solange der Passwortwechsel offen ist, darf nicht gespeichert werden
  execute 'reset role';
  update public.employees set muss_pw_aendern = true where personalnummer = v_a_pn;
  execute 'set local role authenticated';

  v_nr := v_nr + 1;
  return query select v_nr,
    'Passwortwechsel offen wird erkannt'::text,
    'true'::text, public.muss_passwort_aendern()::text,
    (public.muss_passwort_aendern() = true);

  begin
    perform public.abgabe_speichern(
      v_kw, null, 'Selbsttest Passwortwechsel offen',
      json_build_array(json_build_object('datum', v_datum, 'schicht_id', v_schicht))::jsonb
    );
    v_nr := v_nr + 1;
    return query select v_nr,
      'Speichern bei offenem Passwortwechsel'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Speichern bei offenem Passwortwechsel'::text,
      'abgelehnt'::text, 'abgelehnt'::text, true;
  end;

  -- Flag fuer die restlichen Tests wieder abschalten
  execute 'reset role';
  update public.employees set muss_pw_aendern = false where personalnummer = v_a_pn;

  -- ------------------------------------------------------------------
  -- 12) und 13) Nach Ablauf der Frist darf nichts mehr gespeichert werden
  -- ------------------------------------------------------------------
  execute 'reset role';

  select w.abgabefrist into v_frist_alt from public.weeks w where w.kw_start_datum = v_kw;
  update public.weeks set abgabefrist = now() - interval '1 hour' where kw_start_datum = v_kw;

  execute 'set local role authenticated';

  begin
    perform public.abgabe_speichern(
      v_kw, null, 'Selbsttest nach Frist',
      json_build_array(json_build_object('datum', v_datum, 'schicht_id', v_schicht))::jsonb
    );
    v_nr := v_nr + 1;
    return query select v_nr,
      'Speichern NACH der Abgabefrist'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Speichern NACH der Abgabefrist'::text,
      'abgelehnt'::text, 'abgelehnt'::text, true;
  end;

  begin
    insert into public.availability (personalnummer, datum, schicht_id)
    values (v_a_pn, v_datum, v_schicht);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Direktes Einfuegen NACH der Frist'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Direktes Einfuegen NACH der Frist'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- ------------------------------------------------------------------
  -- 13a) Nachfrist (Migration 0015): laufende Nachfrist erlaubt Speichern
  --      trotz abgelaufener Wochenfrist, abgelaufene Nachfrist nicht
  -- ------------------------------------------------------------------
  execute 'reset role';
  insert into public.nachfrist (personalnummer, kw_start_datum, bis)
  values (v_a_pn, v_kw, now() + interval '10 minutes')
  on conflict (personalnummer, kw_start_datum) do update set bis = excluded.bis;
  execute 'set local role authenticated';

  begin
    perform public.abgabe_speichern(
      v_kw, null, 'Selbsttest Nachfrist offen',
      json_build_array(json_build_object('datum', v_datum, 'schicht_id', v_schicht))::jsonb
    );
    v_nr := v_nr + 1;
    return query select v_nr,
      'Speichern mit laufender Nachfrist'::text,
      'gespeichert'::text, 'gespeichert'::text, true;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Speichern mit laufender Nachfrist'::text,
      'gespeichert'::text, ('FEHLER: ' || left(sqlerrm, 70))::text, false;
  end;

  begin
    perform public.nachfrist_oeffnen(v_a_pn, 10);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter oeffnet sich selbst eine Nachfrist'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter oeffnet sich selbst eine Nachfrist'::text,
      'abgelehnt'::text, 'abgelehnt'::text, true;
  end;

  execute 'reset role';
  update public.nachfrist set bis = now() - interval '1 minute'
   where personalnummer = v_a_pn and kw_start_datum = v_kw;
  execute 'set local role authenticated';

  begin
    perform public.abgabe_speichern(
      v_kw, null, 'Selbsttest Nachfrist abgelaufen',
      json_build_array(json_build_object('datum', v_datum, 'schicht_id', v_schicht))::jsonb
    );
    v_nr := v_nr + 1;
    return query select v_nr,
      'Speichern mit abgelaufener Nachfrist'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Speichern mit abgelaufener Nachfrist'::text,
      'abgelehnt'::text, 'abgelehnt'::text, true;
  end;

  execute 'reset role';
  delete from public.nachfrist where personalnummer = v_a_pn and kw_start_datum = v_kw;

  -- ------------------------------------------------------------------
  -- 13a2) Abgabe fuer eine Person (Migration 0019): Mitarbeiter darf nicht,
  --       Admin darf (auch nach der Frist, die hier noch abgelaufen ist)
  -- ------------------------------------------------------------------
  execute 'set local role authenticated';

  begin
    perform public.abgabe_fuer_person(
      v_b_pn, null,
      json_build_array(json_build_object('datum', v_datum, 'schicht_id', v_schicht))::jsonb
    );
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter speichert Abgabe fuer andere Person (0019)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter speichert Abgabe fuer andere Person (0019)'::text,
      'abgelehnt'::text, 'abgelehnt'::text, true;
  end;

  -- A fuer diesen Test kurz zum Admin machen (wird am Ende zurueckgerollt)
  execute 'reset role';
  insert into public.admins (user_id) values (v_a_user) on conflict do nothing;
  execute 'set local role authenticated';

  begin
    -- doppelter Eintrag mit Absicht: muss zu 1 Schicht zusammengefasst werden
    perform public.abgabe_fuer_person(
      v_b_pn, null,
      json_build_array(
        json_build_object('datum', v_datum, 'schicht_id', v_schicht),
        json_build_object('datum', v_datum, 'schicht_id', v_schicht)
      )::jsonb
    );
    execute 'reset role';
    select count(*) into v_zahl from public.availability
     where personalnummer = v_b_pn and kw_start_datum = v_kw;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Admin speichert Abgabe fuer Person nach Frist (0019)'::text,
      'gespeichert, 1 Schicht'::text, ('gespeichert, ' || v_zahl)::text, (v_zahl = 1);
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Admin speichert Abgabe fuer Person nach Frist (0019)'::text,
      'gespeichert, 1 Schicht'::text, ('FEHLER: ' || left(sqlerrm, 70))::text, false;
  end;

  execute 'reset role';
  delete from public.admins where user_id = v_a_user;
  delete from public.availability where personalnummer = v_b_pn and kw_start_datum = v_kw;

  -- Frist wieder herstellen
  execute 'reset role';
  update public.weeks set abgabefrist = v_frist_alt where kw_start_datum = v_kw;

  -- ------------------------------------------------------------------
  -- 13b) Geplante Schichten (Migration 0006): nur eigene sichtbar, kein Schreiben
  -- ------------------------------------------------------------------
  insert into public.planung (personalnummer, datum, schicht_id, beginn, ende, kw_start_datum)
  values (v_a_pn, v_kw, 'FRUEH', '04:00', '07:00', v_kw),
         (v_b_pn, v_kw, 'FRUEH', '04:00', '07:00', v_kw);
  -- Testzeilen in einer weit entfernten Woche (beruehrt keine echten Daten)
  insert into public.planung_stand (kw_start_datum, anzahl) values ('2000-01-03', 1);
  insert into public.planung_historie (kw_start_datum, daten) values ('2000-01-03', '[]'::jsonb);

  execute 'set local role authenticated';

  select count(*) into v_zahl from public.planung_stand where kw_start_datum = '2000-01-03';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter liest planung_stand'::text,
    '1 Zeile'::text, v_zahl::text, (v_zahl = 1);

  select count(*) into v_zahl from public.planung_historie;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter sieht planung_historie'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  begin
    insert into public.planung_stand (kw_start_datum, anzahl) values ('2000-01-10', 1);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter schreibt planung_stand'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter schreibt planung_stand'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  select count(*) into v_zahl from public.planung where personalnummer <> v_a_pn;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter sieht fremde Zeilen in planung'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  begin
    insert into public.planung (personalnummer, datum, schicht_id, beginn, ende, kw_start_datum)
    values (v_a_pn, v_kw, 'SPAET', '18:30', '22:30', v_kw);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter schreibt in planung'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter schreibt in planung'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  begin
    perform public.planung_ersetzen(v_kw, '[]'::jsonb);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter ruft planung_ersetzen auf'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter ruft planung_ersetzen auf'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  execute 'reset role';
  delete from public.planung where kw_start_datum = v_kw and personalnummer in (v_a_pn, v_b_pn);
  delete from public.planung_stand    where kw_start_datum = '2000-01-03';
  delete from public.planung_historie where kw_start_datum = '2000-01-03';

  -- ------------------------------------------------------------------
  -- 13b2) Schichtboerse (Migration 0016)
  --   Testangebote in weit entfernten Wochen (2099 offen, 2000 abgelaufen)
  -- ------------------------------------------------------------------
  select e.muss_pw_aendern into v_b_flag
  from public.employees e where e.personalnummer = v_b_pn;
  update public.employees set muss_pw_aendern = false where personalnummer = v_b_pn;

  insert into public.boerse_angebot (kw_start_datum, datum, schicht_id, beginn, ende)
  values ('2099-01-05', '2099-01-06', 'FRUEH', '04:00', '07:00') returning id into v_ang1;
  insert into public.boerse_angebot (kw_start_datum, datum, schicht_id, beginn, ende)
  values ('2099-01-05', '2099-01-07', 'FRUEH', '04:00', '07:00') returning id into v_ang2;
  insert into public.boerse_angebot (kw_start_datum, datum, schicht_id, beginn, ende)
  values ('2000-01-03', '2000-01-04', 'FRUEH', '04:00', '07:00') returning id into v_ang3;
  insert into public.boerse_berechtigt (angebot_id, personalnummer)
  values (v_ang1, v_a_pn), (v_ang1, v_b_pn), (v_ang2, v_b_pn), (v_ang3, v_a_pn);

  execute 'set local role authenticated';

  select (select count(*) from public.boerse_angebot)
       + (select count(*) from public.boerse_berechtigt)
       + (select count(*) from public.planung_aenderungen) into v_zahl;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter liest Boersen-Tabellen direkt (0016)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  -- nur die Testangebote zaehlen (echte offene Angebote von A duerfen den Test nicht stoeren)
  select count(*) into v_zahl from public.boerse_meine_angebote() m
   where m.id in (v_ang1, v_ang2, v_ang3);
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter A sieht eigene offene Angebote (0016)'::text,
    '1 (nicht fremdes, nicht abgelaufenes)'::text, v_zahl::text, (v_zahl = 1);

  v_json := public.boerse_uebernehmen(v_ang3);
  v_nr := v_nr + 1;
  return query select v_nr,
    'Uebernahme nach Boersenschluss (0016)'::text,
    'zu_spaet'::text, coalesce(v_json->>'grund', v_json::text), (v_json->>'grund' = 'zu_spaet');

  v_json := public.boerse_uebernehmen(v_ang2);
  v_nr := v_nr + 1;
  return query select v_nr,
    'Uebernahme ohne Berechtigung (0016)'::text,
    'nicht_berechtigt'::text, coalesce(v_json->>'grund', v_json::text), (v_json->>'grund' = 'nicht_berechtigt');

  v_json := public.boerse_uebernehmen(v_ang1);
  select count(*) into v_zahl from public.planung
   where personalnummer = v_a_pn and datum = '2099-01-06';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter A uebernimmt Angebot (0016)'::text,
    'ok, 1 Schicht in planung'::text, (coalesce(v_json->>'ok', '?') || ', ' || v_zahl)::text,
    (v_json->>'ok' = 'true' and v_zahl = 1);

  -- Jetzt als Mitarbeiter B: dasselbe Angebot ist schon vergeben
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_b_user, 'role', 'authenticated')::text, true);
  v_json := public.boerse_uebernehmen(v_ang1);
  v_nr := v_nr + 1;
  return query select v_nr,
    'Zweiter uebernimmt vergebenes Angebot (0016)'::text,
    'vergeben'::text, coalesce(v_json->>'grund', v_json::text), (v_json->>'grund' = 'vergeben');
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_a_user, 'role', 'authenticated')::text, true);

  begin
    perform public.boerse_freigeben('2099-01-05', '2099-01-06', 'FRUEH', '04:00', '07:00', null, array[v_a_pn]);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter gibt Schicht frei (0016)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter gibt Schicht frei (0016)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  begin
    perform public.boerse_zuruecknehmen(v_ang2);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter nimmt Angebot zurueck (0016)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter nimmt Angebot zurueck (0016)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  begin
    perform public.fedex_datei_vermerken('2099-01-05');
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter vermerkt FedEx-Datei (0016)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter vermerkt FedEx-Datei (0016)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  execute 'reset role';
  delete from public.planung where datum = '2099-01-06' and personalnummer = v_a_pn;
  delete from public.planung_aenderungen where angebot_id in (v_ang1, v_ang2, v_ang3);
  delete from public.boerse_angebot where id in (v_ang1, v_ang2, v_ang3);
  update public.employees set muss_pw_aendern = v_b_flag where personalnummer = v_b_pn;

  -- ------------------------------------------------------------------
  -- 13c) Dispo-Vorlage (Migration 0009): nur fuer Admins
  -- ------------------------------------------------------------------
  insert into public.app_dateien (schluessel, dateiname, inhalt_base64)
  values ('selbsttest', 'x.xlsm', 'AAAA');

  execute 'set local role authenticated';

  select count(*) into v_zahl from public.app_dateien;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter sieht app_dateien (Vorlage)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  begin
    insert into public.app_dateien (schluessel, dateiname, inhalt_base64)
    values ('selbsttest2', 'y.xlsm', 'BBBB');
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter schreibt app_dateien'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter schreibt app_dateien'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  execute 'reset role';
  delete from public.app_dateien where schluessel in ('selbsttest', 'selbsttest2');

  -- ------------------------------------------------------------------
  -- 13d) Stammlisten-Tresor (Migration 0013): Versionszaehler, nur Admins,
  --      und in der Datenbank liegen keine Klarnamen (nur die Huelle)
  -- ------------------------------------------------------------------
  insert into public.app_dateien (schluessel, dateiname, inhalt_base64)
  values ('selbsttest_tresor', 'tresor.json', 'AAAA');
  update public.app_dateien set inhalt_base64 = 'BBBB' where schluessel = 'selbsttest_tresor';
  select version into v_zahl from public.app_dateien where schluessel = 'selbsttest_tresor';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Tresor: Versionszaehler zaehlt bei Update hoch (0013)'::text,
    '2'::text, coalesce(v_zahl::text, 'NULL'), (v_zahl = 2);

  execute 'set local role authenticated';

  select count(*) into v_zahl from public.app_dateien where schluessel = 'selbsttest_tresor';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter sieht den Tresor'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  update public.app_dateien set inhalt_base64 = 'CCCC' where schluessel = 'selbsttest_tresor';
  get diagnostics v_zahl = row_count;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter aendert den Tresor'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  delete from public.app_dateien where schluessel = 'selbsttest_tresor';
  get diagnostics v_zahl = row_count;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter loescht den Tresor'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  execute 'reset role';
  delete from public.app_dateien where schluessel = 'selbsttest_tresor';

  -- Echter Tresor (falls schon angelegt): die Zeile darf nur die Huelle
  -- enthalten (v, kdf, salt, iv, ct, updated_at, by), keine Namen.
  select count(*) into v_zahl from public.app_dateien where schluessel = 'stammliste_tresor';
  if v_zahl = 1 then
    begin
      select case when bool_and(k in ('v','kdf','salt','iv','ct','updated_at','by'))
                  then 'nur Huelle' else 'FREMDE FELDER' end
        into v_text
      from public.app_dateien d,
           jsonb_object_keys(convert_from(decode(d.inhalt_base64, 'base64'), 'UTF8')::jsonb) as k
      where d.schluessel = 'stammliste_tresor';
    exception when others then
      v_text := 'nicht lesbar (' || sqlstate || ')';
    end;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Tresor in der Datenbank enthaelt nur die verschluesselte Huelle'::text,
      'nur Huelle'::text, v_text, (v_text = 'nur Huelle');
  end if;

  -- ------------------------------------------------------------------
  -- 13e) Push-Nachrichten (Migration 0017)
  --      Nur Test-Adressen "selbsttest-a/-b"; alles wird zurueckgerollt.
  -- ------------------------------------------------------------------
  execute 'reset role';
  update public.employees set aktiv = true, muss_pw_aendern = false
   where personalnummer in (v_a_pn, v_b_pn);
  delete from public.push_abo where personalnummer in (v_a_pn, v_b_pn);
  insert into public.push_abo (user_id, personalnummer, endpoint, p256dh, auth, sprache)
  values (v_b_user, v_b_pn, 'https://fcm.googleapis.com/fcm/send/selbsttest-b', repeat('B', 87), repeat('b', 22), 'en');
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_a_user, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  v_json := public.push_abo_speichern('https://fcm.googleapis.com/fcm/send/selbsttest-a', repeat('A', 87), repeat('a', 22), 'de');
  select count(*) into v_zahl from public.push_abo;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter A speichert Push-Abo und sieht nur das eigene (0017)'::text,
    'ok, 1 Zeile'::text, (coalesce(v_json->>'ok', '?') || ', ' || v_zahl)::text,
    (v_json->>'ok' = 'true' and v_zahl = 1);

  select count(*) into v_zahl from public.push_abo where personalnummer = v_b_pn;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter A sieht fremde Push-Abos (0017)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  begin
    insert into public.push_abo (user_id, personalnummer, endpoint, p256dh, auth, sprache)
    values (v_a_user, v_b_pn, 'https://fcm.googleapis.com/fcm/send/selbsttest-x', repeat('A', 87), repeat('a', 22), 'de');
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter schreibt direkt in push_abo (0017)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter schreibt direkt in push_abo (0017)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  begin
    perform public.push_abo_speichern('https://boese.example.com/push/1', repeat('A', 87), repeat('a', 22), 'de');
    v_nr := v_nr + 1;
    return query select v_nr,
      'Push-Abo mit fremder Adresse (nicht Google/Apple/Mozilla) (0017)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Push-Abo mit fremder Adresse (nicht Google/Apple/Mozilla) (0017)'::text,
      'abgelehnt (23514)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '23514');
  end;

  v_json := public.push_abo_loeschen('https://fcm.googleapis.com/fcm/send/selbsttest-b');
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter A loescht fremdes Push-Abo (0017)'::text,
    '0 geloescht'::text, (coalesce(v_json->>'geloescht', '?') || ' geloescht')::text,
    (v_json->>'geloescht' = '0');

  begin
    perform public.push_status();
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter liest Push-Status aller (0017)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter liest Push-Status aller (0017)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  begin
    perform public.einstellung_setzen('push_erinnerung_stunden', '1');
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter aendert Erinnerungszeiten (0017)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter aendert Erinnerungszeiten (0017)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  execute 'reset role';

  -- Interne Push-Funktionen fuer Angemeldete gesperrt (nur Edge Function / service_role)
  select count(*) into v_zahl
  from unnest(array[
    'public.push_erinnerung_faellig(timestamptz)', 'public.push_erinnerung_stufen(timestamptz)',
    'public.push_erinnerung_steht_an()', 'public.push_erinnerung_stunden()',
    'public.push_boerse_empfaenger(bigint)', 'public.push_abo_fuer_user(uuid)',
    'public.push_versand_ergebnis(bigint[], bigint[])', 'public.push_abo_bei_deaktivierung()'
  ]) as f(name)
  where has_function_privilege('authenticated', f.name, 'execute')
     or has_function_privilege('anon', f.name, 'execute');
  v_nr := v_nr + 1;
  return query select v_nr,
    'Interne Push-Funktionen von aussen aufrufbar (0017)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  select count(*) into v_zahl from cron.job j where j.jobname = 'push-erinnerung';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Cron-Job push-erinnerung vorhanden (0017)'::text,
    '1'::text, v_zahl::text, (v_zahl = 1);

  -- Erinnerung 2 Stunden vor der Frist: B (ohne Abgabe) ja, A (mit Abgabe) nein
  select w.abgabefrist into v_frist_push from public.weeks w where w.kw_start_datum = v_kw;
  insert into public.app_einstellungen (schluessel, wert) values ('push_erinnerung_stunden', '24,3')
  on conflict (schluessel) do update set wert = excluded.wert;
  delete from public.push_erinnerung_log where kw_start_datum = v_kw;
  delete from public.availability where personalnummer = v_b_pn and kw_start_datum = v_kw;
  delete from public.submissions  where personalnummer = v_b_pn and kw_start_datum = v_kw;
  insert into public.submissions (personalnummer, kw_start_datum, max_schichten)
  values (v_a_pn, v_kw, null)
  on conflict (personalnummer, kw_start_datum) do nothing;

  select count(*) filter (where f.endpoint like '%/selbsttest-b'),
         count(*) filter (where f.endpoint like '%/selbsttest-a')
    into v_zahl, v_zahl2
    from public.push_erinnerung_faellig(v_frist_push - interval '2 hours') f;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Erinnerung vor Frist: nur an Personen ohne Abgabe (0017)'::text,
    'ohne Abgabe 1, mit Abgabe 0'::text, ('ohne Abgabe ' || v_zahl || ', mit Abgabe ' || v_zahl2)::text,
    (v_zahl = 1 and v_zahl2 = 0);

  select count(*) into v_zahl
    from public.push_erinnerung_faellig(v_frist_push - interval '1 hour') f
   where f.endpoint like '%/selbsttest-%';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Erinnerung wird nicht doppelt verschickt (0017)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  select count(*) into v_zahl
    from public.push_erinnerung_faellig(v_frist_push + interval '1 minute') f
   where f.endpoint like '%/selbsttest-%';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Keine Erinnerung nach Ablauf der Frist (0017)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  -- Deaktivieren loescht die Abos sofort (Trigger)
  update public.employees set aktiv = false where personalnummer = v_b_pn;
  select count(*) into v_zahl from public.push_abo where personalnummer = v_b_pn;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Deaktivierte Person hat keine Push-Abos mehr (0017)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);
  update public.employees set aktiv = true where personalnummer = v_b_pn;

  -- ------------------------------------------------------------------
  -- 14) Deaktivierte Personalnummer kann nichts mehr speichern
  -- ------------------------------------------------------------------
  update public.employees set aktiv = false where personalnummer = v_a_pn;

  execute 'set local role authenticated';

  v_text := public.current_personalnummer();
  v_nr := v_nr + 1;
  return query select v_nr,
    'Deaktivierte Nummer wird nicht mehr erkannt'::text,
    '(leer)'::text, coalesce(v_text, '(leer)'), (v_text is null);

  begin
    insert into public.availability (personalnummer, datum, schicht_id)
    values (v_a_pn, v_datum, v_schicht);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Deaktivierte Nummer speichert Verfuegbarkeit'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Deaktivierte Nummer speichert Verfuegbarkeit'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- Aufraeumen
  execute 'reset role';

  -- ------------------------------------------------------------------
  -- Automatische Wochen (Migration 0011), als Datenbank-Admin geprueft
  -- ------------------------------------------------------------------
  v_text := case
    when has_function_privilege('authenticated', 'public.woche_anlegen_intern(date)', 'execute')
      or has_function_privilege('anon', 'public.woche_anlegen_intern(date)', 'execute')
    then 'aufrufbar' else 'gesperrt' end;
  v_nr := v_nr + 1;
  return query select v_nr,
    'woche_anlegen_intern von aussen aufrufbar'::text,
    'gesperrt'::text, v_text, (v_text = 'gesperrt');

  v_text := case
    when has_function_privilege('anon', 'public.wochen_vorausanlegen()', 'execute')
    then 'aufrufbar' else 'gesperrt' end;
  v_nr := v_nr + 1;
  return query select v_nr,
    'wochen_vorausanlegen ohne Login aufrufbar'::text,
    'gesperrt'::text, v_text, (v_text = 'gesperrt');

  perform public.wochen_vorausanlegen();
  select count(*) into v_zahl
  from public.weeks w
  where w.kw_start_datum in (v_kw, v_kw + 7, v_kw + 14, v_kw + 21);
  v_nr := v_nr + 1;
  return query select v_nr,
    'Bearbeitungswoche + 3 Folgewochen angelegt'::text,
    '4'::text, v_zahl::text, (v_zahl = 4);

  select count(*) into v_zahl
  from cron.job j where j.jobname = 'wochen-vorausanlegen';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Taeglicher Cron-Job wochen-vorausanlegen vorhanden'::text,
    '1'::text, v_zahl::text, (v_zahl = 1);

  -- ------------------------------------------------------------------
  -- Loeschfrist (Migration 0012), als Datenbank-Admin geprueft
  -- ------------------------------------------------------------------
  select count(*) into v_zahl
  from cron.job j where j.jobname = 'loeschfrist';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Monatlicher Cron-Job loeschfrist vorhanden'::text,
    '1'::text, v_zahl::text, (v_zahl = 1);

  v_text := case
    when has_function_privilege('authenticated', 'public.loeschfrist_anwenden(int)', 'execute')
      or has_function_privilege('anon', 'public.loeschfrist_anwenden(int)', 'execute')
    then 'aufrufbar' else 'gesperrt' end;
  v_nr := v_nr + 1;
  return query select v_nr,
    'loeschfrist_anwenden von aussen aufrufbar'::text,
    'gesperrt'::text, v_text, (v_text = 'gesperrt');

  -- ------------------------------------------------------------------
  -- Haertung (Migration 0014)
  -- ------------------------------------------------------------------
  -- Hilfsfunktionen ohne Anmeldung gesperrt
  select count(*) into v_zahl
  from unnest(array[
    'public.is_admin()', 'public.current_personalnummer()', 'public.woche_bearbeitbar(date)',
    'public.aktive_woche()', 'public.montag_von(date)', 'public.heute_berlin()',
    'public.standard_frist(date)', 'public.dauer_stunden(time, time)',
    'public.sitzungen_beenden(uuid, uuid)', 'public.nachfrist_oeffnen(text, int)',
    'public.boerse_schluss(date, time)', 'public.planung_stand_nachzaehlen(date)',
    'public.boerse_freigeben(date, date, text, time, time, text, text[])',
    'public.boerse_zuruecknehmen(bigint)', 'public.boerse_meine_angebote()',
    'public.boerse_uebernehmen(bigint)', 'public.fedex_datei_vermerken(date)',
    'public.push_abo_speichern(text, text, text, text)', 'public.push_abo_loeschen(text)',
    'public.push_status()', 'public.einstellung_setzen(text, text)'
  ]) as f(name)
  where has_function_privilege('anon', f.name, 'execute');
  v_nr := v_nr + 1;
  return query select v_nr,
    'Hilfsfunktionen ohne Login aufrufbar (0014)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  v_text := case
    when has_function_privilege('authenticated', 'public.sitzungen_beenden(uuid, uuid)', 'execute')
    then 'aufrufbar' else 'gesperrt' end;
  v_nr := v_nr + 1;
  return query select v_nr,
    'sitzungen_beenden fuer Angemeldete aufrufbar (0014)'::text,
    'gesperrt'::text, v_text, (v_text = 'gesperrt');

  -- Kein Recht von anon auf irgendeine Tabelle, RLS ueberall an
  select count(*) into v_zahl
  from information_schema.role_table_grants g
  where g.table_schema = 'public' and g.grantee in ('anon', 'PUBLIC');
  v_nr := v_nr + 1;
  return query select v_nr,
    'Tabellenrechte ohne Login'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  select count(*) into v_zahl
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Tabellen ohne Zugriffsregeln (RLS aus)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  -- Stillgelegtes Freitextfeld: kein Inhalt, direktes Schreiben abgelehnt
  select count(*) into v_zahl from public.submissions where hinweis is not null;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Abgaben mit Freitext im stillgelegten Feld (0014)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  -- Als Datenbank-Admin geprueft: die Sperre sitzt an der Tabelle selbst
  -- (23514) und gilt damit fuer jeden Weg, auch an der App vorbei.
  begin
    insert into public.submissions (personalnummer, kw_start_datum, max_schichten, hinweis)
    values (v_a_pn, v_kw, null, '=1+1')
    on conflict (personalnummer, kw_start_datum) do update set hinweis = excluded.hinweis;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Freitext direkt in die Abgabe schreiben (0014)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Freitext direkt in die Abgabe schreiben (0014)'::text,
      'abgelehnt (23514)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '23514');
  end;

  update public.employees set aktiv = true, muss_pw_aendern = false where personalnummer = v_a_pn;
  execute 'set local role authenticated';

  -- Mitarbeiter kann sich nicht zum Admin machen und die Frist nicht aendern
  begin
    insert into public.admins (user_id) values (v_a_user);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter traegt sich als Admin ein'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter traegt sich als Admin ein'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  begin
    update public.weeks set abgabefrist = abgabefrist + interval '7 days' where kw_start_datum = v_kw;
    get diagnostics v_zahl = row_count;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter verlaengert die Abgabefrist'::text,
      '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter verlaengert die Abgabefrist'::text,
      '0 Zeilen'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- Offener Passwortwechsel: eigene geplante Schichten nicht lesbar
  execute 'reset role';
  insert into public.planung (personalnummer, datum, schicht_id, beginn, ende, kw_start_datum)
  values (v_a_pn, v_kw, 'FRUEH', '04:00', '07:00', v_kw);
  execute 'set local role authenticated';

  select count(*) into v_zahl from public.planung
   where personalnummer = v_a_pn and datum = v_kw and schicht_id = 'FRUEH';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Eigene Planung nach dem Passwortwechsel lesbar'::text,
    '1 Zeile'::text, v_zahl::text, (v_zahl = 1);

  execute 'reset role';
  update public.employees set muss_pw_aendern = true where personalnummer = v_a_pn;
  execute 'set local role authenticated';

  select count(*) into v_zahl from public.planung;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Planung lesbar bei offenem Passwortwechsel (0014)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  select (select count(*) from public.submissions) + (select count(*) from public.availability)
    into v_zahl;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Abgaben lesbar bei offenem Passwortwechsel (0014)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  execute 'reset role';

  update public.employees
     set aktiv = true, muss_pw_aendern = v_a_flag
   where personalnummer = v_a_pn;
  perform set_config('request.jwt.claims', '', true);
  raise exception using errcode = 'ZZ001', message = 'Testende (alles zurueckgerollt)';
  exception when sqlstate 'ZZ001' then
    null;
  end;

  return;
end;
$fn$;

-- Diese Funktion wechselt intern die Datenbankrolle und darf deshalb
-- NUR aus dem SQL-Editor heraus laufen, niemals aus der App.
revoke all on function public.rls_selbsttest() from public, anon, authenticated;

-- Jetzt ausfuehren:
select * from public.rls_selbsttest();
