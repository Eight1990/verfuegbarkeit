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
--  11. Vertretung (Migration 0018): neue Spalten in admins, hoechstens eine
--      aktive Vertretung, is_admin() beachtet "aktiv", is_hauptadmin(),
--      Tresor-Zeile loescht nur der Haupt-Admin, Briefkasten tresor_zugang
--      nur fuer die aktive Vertretung selbst und den Haupt-Admin; die
--      Vertretung darf die Tresor-Huelle nicht anlegen, nicht auf v1
--      zuruecksetzen und gen/zugaenge nicht aendern (Schutz-Trigger);
--      jedes Update/Delete der Tresor-Zeile sichert den alten Stand in
--      app_dateien_historie (max. 20, lesbar nur fuer den Haupt-Admin).
--  12. die Abgabe fuer eine Person (Migration 0019) nur Admins erlaubt ist
--      (Haupt-Admin oder aktive Vertretung, is_admin() aus 0018).
--  14. vor dem Vertragsbeginn (0022) und im Urlaub (0023) nichts eingetragen,
--      eingeplant oder per Boerse vergeben werden kann (auch nicht durch
--      den Admin, 0024), Mitarbeitende keine Wochen anlegen und im
--      Planungsstand keine Admin-Felder sehen (0025/0026) und keine
--      Trigger-Funktion von aussen ausfuehrbar ist (0025).
--  15. Admin-Sitzungen ohne zweiten Faktor (aal1) keine Admin-Rechte haben,
--      sobald ein Faktor eingerichtet ist (0027). Alle anderen Tests laufen
--      mit 'aal' = 'aal2' in den Claims.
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
  v_haupt     uuid;
  v_bool      boolean;
  v_h         jsonb;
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
    json_build_object('sub', v_a_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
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
  -- (rolle/aktiv ab 0018 ausdruecklich: Haupt-Admin, aktiv)
  insert into public.admins (user_id, rolle, aktiv) values (v_a_user, 'admin', true) on conflict do nothing;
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

  -- Seit 0026 nur ueber planung_stand_lesen (ohne Admin-Felder)
  select count(*) into v_zahl from public.planung_stand_lesen(array['2000-01-03'::date])
   where anzahl is null and fedex_datei_am is null;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter liest planung_stand (ueber planung_stand_lesen, 0026)'::text,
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
    -- seit 0024 (P2-14) einheitlich „vergeben“: verraet nicht, ob es das Angebot gibt
    'vergeben'::text, coalesce(v_json->>'grund', v_json::text), (v_json->>'grund' = 'vergeben');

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
    json_build_object('sub', v_b_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  v_json := public.boerse_uebernehmen(v_ang1);
  v_nr := v_nr + 1;
  return query select v_nr,
    'Zweiter uebernimmt vergebenes Angebot (0016)'::text,
    'vergeben'::text, coalesce(v_json->>'grund', v_json::text), (v_json->>'grund' = 'vergeben');
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_a_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);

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
  -- enthalten, keine Namen. v1: v, kdf, salt, iv, ct, updated_at, by;
  -- v2 (seit 0018, Vertretung): v, gen, zugaenge, iv, ct, updated_at, by.
  select count(*) into v_zahl from public.app_dateien where schluessel = 'stammliste_tresor';
  if v_zahl = 1 then
    begin
      select case when bool_and(k in ('v','kdf','salt','gen','zugaenge','iv','ct','updated_at','by'))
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
    json_build_object('sub', v_a_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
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
  -- 13f) Vertretung (Migration 0018)
  --      Mitarbeiter B wird nur innerhalb des Tests (zurueckgerollt) als
  --      Vertretung eingetragen. Eine echte aktive Vertretung wird dafuer
  --      im Test kurz gesperrt (sonst greift der Unique-Index).
  -- ------------------------------------------------------------------
  execute 'reset role';

  select count(*) into v_zahl from information_schema.columns
   where table_schema = 'public' and table_name = 'admins'
     and column_name in ('rolle', 'aktiv', 'gesperrt_am', 'email');
  v_nr := v_nr + 1;
  return query select v_nr,
    'admins hat rolle, aktiv, gesperrt_am, email (0018)'::text,
    '4'::text, v_zahl::text, (v_zahl = 4);

  select count(*) into v_zahl from pg_indexes
   where schemaname = 'public' and tablename = 'admins' and indexname = 'admins_eine_vertretung';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Unique-Index: hoechstens eine aktive Vertretung (0018)'::text,
    '1'::text, v_zahl::text, (v_zahl = 1);

  select count(*) into v_zahl from public.admins where rolle = 'admin' and aktiv;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Aktive Haupt-Admins (0018)'::text,
    'mindestens 1'::text, v_zahl::text, (v_zahl >= 1);

  select c.relrowsecurity into v_bool from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname = 'tresor_zugang';
  v_nr := v_nr + 1;
  return query select v_nr,
    'RLS auf tresor_zugang aktiv (0018)'::text,
    'true'::text, coalesce(v_bool::text, 'Tabelle fehlt'), coalesce(v_bool, false);

  select count(*) into v_zahl
  from unnest(array['select', 'insert', 'update', 'delete']) as r(recht)
  where has_table_privilege('anon', 'public.tresor_zugang', r.recht);
  v_nr := v_nr + 1;
  return query select v_nr,
    'Rechte ohne Login auf tresor_zugang (0018)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  v_text := case
    when has_function_privilege('anon', 'public.is_hauptadmin()', 'execute')
    then 'aufrufbar' else 'gesperrt' end;
  v_nr := v_nr + 1;
  return query select v_nr,
    'is_hauptadmin ohne Login aufrufbar (0018)'::text,
    'gesperrt'::text, v_text, (v_text = 'gesperrt');

  -- genau EINE Loesch-Regel auf app_dateien, und die verlangt fuer den Tresor den Haupt-Admin
  select count(*), count(*) filter (where p.qual like '%is_hauptadmin%')
    into v_zahl, v_zahl2
    from pg_policies p
   where p.schemaname = 'public' and p.tablename = 'app_dateien' and p.cmd = 'DELETE';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Loesch-Regel app_dateien: Tresor nur Haupt-Admin (0018)'::text,
    '1 Regel, mit is_hauptadmin'::text, (v_zahl || ' Regel(n), ' || v_zahl2 || ' mit is_hauptadmin')::text,
    (v_zahl = 1 and v_zahl2 = 1);

  -- Testaufbau: B als aktive Vertretung, Tresor-Zeile sicher vorhanden
  select a.user_id into v_haupt from public.admins a
   where a.rolle = 'admin' and a.aktiv
   order by a.erstellt_am limit 1;
  update public.admins set aktiv = false, gesperrt_am = now()
   where rolle = 'disponent' and aktiv;
  insert into public.admins (user_id, rolle, aktiv, email)
  values (v_b_user, 'disponent', true, 'selbsttest@example.invalid')
  on conflict (user_id) do update set rolle = 'disponent', aktiv = true, gesperrt_am = null;
  -- Tresor-Zeile mit einer erfundenen v2-Huelle (keine echten Daten; zurueckgerollt).
  -- Claims leeren = wie SQL-Editor, damit der Schutz-Trigger nicht greift.
  perform set_config('request.jwt.claims', '', true);
  v_h := jsonb_build_object(
    'v', 2, 'gen', 'R0VOLUVJTlMtVEVTVA==',
    'zugaenge', jsonb_build_array(
      jsonb_build_object('an', 'admin', 'typ', 'pw', 'salt', 'AA', 'iv', 'AA', 'ct', 'AA')),
    'iv', 'AA', 'ct', 'AA', 'updated_at', '2000-01-01T00:00:00Z', 'by', 'selbsttest');
  insert into public.app_dateien (schluessel, dateiname, inhalt_base64)
  values ('stammliste_tresor', 'tresor.json', encode(convert_to(v_h::text, 'UTF8'), 'base64'))
  on conflict (schluessel) do update set inhalt_base64 = excluded.inhalt_base64;
  delete from public.tresor_zugang where user_id in (v_a_user, v_b_user);

  select count(*) into v_zahl from pg_trigger t
   where t.tgrelid = 'public.app_dateien'::regclass
     and t.tgname = 'app_dateien_tresor_schutz' and not t.tgisinternal;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Schutz-Trigger auf der Tresor-Zeile vorhanden (0018)'::text,
    '1'::text, v_zahl::text, (v_zahl = 1);

  v_text := case
    when has_function_privilege('authenticated', 'public.app_dateien_tresor_schutz()', 'execute')
      or has_function_privilege('anon', 'public.app_dateien_tresor_schutz()', 'execute')
    then 'aufrufbar' else 'gesperrt' end;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Trigger-Funktion von aussen aufrufbar (0018)'::text,
    'gesperrt'::text, v_text, (v_text = 'gesperrt');

  -- Zweite aktive Vertretung muss scheitern
  begin
    insert into public.admins (user_id, rolle, aktiv)
    values (v_a_user, 'disponent', true);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Zweite aktive Vertretung eintragen (0018)'::text,
      'abgelehnt (23505)'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Zweite aktive Vertretung eintragen (0018)'::text,
      'abgelehnt (23505)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '23505');
  end;

  -- Ab hier als Vertretung B
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_b_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';

  v_nr := v_nr + 1;
  return query select v_nr,
    'Aktive Vertretung ist Admin (0018)'::text,
    'true'::text, public.is_admin()::text, (public.is_admin() = true);

  v_nr := v_nr + 1;
  return query select v_nr,
    'Aktive Vertretung ist kein Haupt-Admin (0018)'::text,
    'false'::text, public.is_hauptadmin()::text, (public.is_hauptadmin() = false);

  select count(*) into v_zahl from public.admins;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Vertretung sieht Zeilen in admins (0018)'::text,
    'nur eigene: 1'::text, v_zahl::text, (v_zahl = 1);

  select count(*) into v_zahl from public.app_dateien where schluessel = 'stammliste_tresor';
  v_nr := v_nr + 1;
  return query select v_nr,
    'Vertretung liest die Tresor-Zeile (0018)'::text,
    '1'::text, v_zahl::text, (v_zahl = 1);

  -- Schutz-Trigger: verbotene Aenderungen der Vertretung (je erwartet 42501)
  begin
    update public.app_dateien
       set inhalt_base64 = encode(convert_to(jsonb_set(v_h, '{gen}', '"QU5ERVJF"')::text, 'UTF8'), 'base64')
     where schluessel = 'stammliste_tresor';
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung aendert gen der Tresor-Huelle (0018)'::text,
      'abgelehnt (42501)'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung aendert gen der Tresor-Huelle (0018)'::text,
      'abgelehnt (42501)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '42501');
  end;

  begin
    update public.app_dateien
       set inhalt_base64 = encode(convert_to(
             jsonb_build_object('v', 1, 'kdf', '{}'::jsonb, 'salt', 'AA', 'iv', 'AA', 'ct', 'AA',
                                'updated_at', '', 'by', '')::text, 'UTF8'), 'base64')
     where schluessel = 'stammliste_tresor';
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung setzt Tresor auf v1 zurueck (0018)'::text,
      'abgelehnt (42501)'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung setzt Tresor auf v1 zurueck (0018)'::text,
      'abgelehnt (42501)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '42501');
  end;

  begin
    update public.app_dateien
       set inhalt_base64 = encode(convert_to(jsonb_set(v_h, '{zugaenge}',
             (v_h -> 'zugaenge') || jsonb_build_array(jsonb_build_object('an', 'fremd', 'typ', 'pk')))::text,
             'UTF8'), 'base64')
     where schluessel = 'stammliste_tresor';
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung aendert die Zugaenge der Tresor-Huelle (0018)'::text,
      'abgelehnt (42501)'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung aendert die Zugaenge der Tresor-Huelle (0018)'::text,
      'abgelehnt (42501)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '42501');
  end;

  begin
    update public.app_dateien set inhalt_base64 = 'AAAA' where schluessel = 'stammliste_tresor';
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung speichert unlesbare Tresor-Huelle (0018)'::text,
      'abgelehnt (42501)'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung speichert unlesbare Tresor-Huelle (0018)'::text,
      'abgelehnt (42501)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '42501');
  end;

  begin
    update public.app_dateien set schluessel = 'selbsttest_umbenannt' where schluessel = 'stammliste_tresor';
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung benennt die Tresor-Zeile um (0018)'::text,
      'abgelehnt (42501)'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung benennt die Tresor-Zeile um (0018)'::text,
      'abgelehnt (42501)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '42501');
  end;

  begin
    insert into public.app_dateien (schluessel, dateiname, inhalt_base64)
    values ('stammliste_tresor', 'tresor.json', encode(convert_to(v_h::text, 'UTF8'), 'base64'))
    on conflict (schluessel) do nothing;
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung legt die Tresor-Zeile an (0018)'::text,
      'abgelehnt (42501)'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung legt die Tresor-Zeile an (0018)'::text,
      'abgelehnt (42501)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '42501');
  end;

  -- Erlaubt: gleicher Datenschluessel (gen) und gleiche Zugaenge, neuer Inhalt (ct)
  begin
    update public.app_dateien
       set inhalt_base64 = encode(convert_to(
             jsonb_set(jsonb_set(v_h, '{ct}', '"TkVVRVJJTkhBTFQ="'), '{by}', '"vertretung"')::text,
             'UTF8'), 'base64')
     where schluessel = 'stammliste_tresor';
    get diagnostics v_zahl = row_count;
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung speichert neuen Inhalt, gleiche gen/zugaenge (0018)'::text,
      '1 Zeile'::text, v_zahl::text, (v_zahl = 1);
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr, 'Vertretung speichert neuen Inhalt, gleiche gen/zugaenge (0018)'::text,
      '1 Zeile'::text, ('FEHLER: ' || left(sqlerrm, 70))::text, false;
  end;

  -- Historie (0018, Review W3): die Vertretung sieht keine alten Staende
  select count(*) into v_zahl from public.app_dateien_historie;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Vertretung liest Tresor-Historie (0018)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  delete from public.app_dateien where schluessel = 'stammliste_tresor';
  get diagnostics v_zahl = row_count;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Vertretung loescht die Tresor-Zeile (0018)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  begin
    insert into public.tresor_zugang (user_id, oeffentlich, privat_verpackt, pruefcode)
    values (v_b_user, '{"kty":"EC","crv":"P-256","x":"AAAA","y":"BBBB"}'::jsonb,
            '{"iv":"AAAA","ct":"BBBB"}'::jsonb, 'ABCD-EFGH-JKLM');
    v_nr := v_nr + 1;
    return query select v_nr,
      'Vertretung legt eigenen Briefkasten an (0018)'::text,
      'gespeichert'::text, 'gespeichert'::text, true;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Vertretung legt eigenen Briefkasten an (0018)'::text,
      'gespeichert'::text, ('FEHLER: ' || left(sqlerrm, 70))::text, false;
  end;

  begin
    insert into public.tresor_zugang (user_id, oeffentlich, privat_verpackt, pruefcode)
    values (v_a_user, '{"kty":"EC","crv":"P-256","x":"AAAA","y":"BBBB"}'::jsonb,
            '{"iv":"AAAA","ct":"BBBB"}'::jsonb, 'ABCD-EFGH-JKLM');
    v_nr := v_nr + 1;
    return query select v_nr,
      'Vertretung legt fremden Briefkasten an (0018)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Vertretung legt fremden Briefkasten an (0018)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- Als Mitarbeiter A (kein Admin): Briefkasten weder lesbar noch anlegbar
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_a_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);

  select count(*) into v_zahl from public.tresor_zugang;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter sieht tresor_zugang (0018)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  select count(*) into v_zahl from public.app_dateien_historie;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter liest Tresor-Historie (0018)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  begin
    insert into public.tresor_zugang (user_id, oeffentlich, privat_verpackt, pruefcode)
    values (v_a_user, '{"kty":"EC","crv":"P-256","x":"AAAA","y":"BBBB"}'::jsonb,
            '{"iv":"AAAA","ct":"BBBB"}'::jsonb, 'ABCD-EFGH-JKLM');
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter legt Briefkasten an (0018)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Mitarbeiter legt Briefkasten an (0018)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- Als Haupt-Admin: sieht den Briefkasten der Vertretung und alle admins-Zeilen,
  -- darf die Tresor-Zeile loeschen (zurueckgerollt)
  if v_haupt is null then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin fuer den Test gefunden (0018)'::text,
      'ja'::text, 'kein aktiver Haupt-Admin'::text, false;
  else
    perform set_config('request.jwt.claims',
      json_build_object('sub', v_haupt, 'role', 'authenticated', 'aal', 'aal2')::text, true);

    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin ist Haupt-Admin (0018)'::text,
      'true'::text, public.is_hauptadmin()::text, (public.is_hauptadmin() = true);

    select count(*) into v_zahl from public.tresor_zugang where user_id = v_b_user;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin sieht Briefkasten der Vertretung (0018)'::text,
      '1'::text, v_zahl::text, (v_zahl = 1);

    select count(*) into v_zahl from public.admins where user_id in (v_haupt, v_b_user);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin sieht alle admins-Zeilen (0018)'::text,
      '2'::text, v_zahl::text, (v_zahl = 2);

    -- Historie (0018, Review W3): Haupt-Admin liest, schreibt aber nicht direkt
    select count(*) into v_zahl from public.app_dateien_historie
     where schluessel = 'stammliste_tresor' and gesichert_von = v_b_user;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin liest Tresor-Historie (Stand der Vertretung) (0018)'::text,
      'mind. 1'::text, v_zahl::text, (v_zahl >= 1);

    begin
      insert into public.app_dateien_historie (schluessel, inhalt_base64, vorgang)
      values ('stammliste_tresor', 'AAAA', 'UPDATE');
      v_nr := v_nr + 1;
      return query select v_nr, 'Haupt-Admin schreibt direkt in die Tresor-Historie (0018)'::text,
        'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
    exception when others then
      v_nr := v_nr + 1;
      return query select v_nr, 'Haupt-Admin schreibt direkt in die Tresor-Historie (0018)'::text,
        'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
    end;

    begin
      update public.app_dateien
         set inhalt_base64 = encode(convert_to(jsonb_set(v_h, '{gen}', '"QU5ERVJF"')::text, 'UTF8'), 'base64')
       where schluessel = 'stammliste_tresor';
      get diagnostics v_zahl = row_count;
      v_nr := v_nr + 1;
      return query select v_nr, 'Haupt-Admin aendert gen der Tresor-Huelle (0018)'::text,
        '1 Zeile'::text, v_zahl::text, (v_zahl = 1);
    exception when others then
      v_nr := v_nr + 1;
      return query select v_nr, 'Haupt-Admin aendert gen der Tresor-Huelle (0018)'::text,
        '1 Zeile'::text, ('FEHLER: ' || left(sqlerrm, 70))::text, false;
    end;

    begin
      update public.app_dateien
         set inhalt_base64 = encode(convert_to(
               jsonb_build_object('v', 1, 'kdf', '{}'::jsonb, 'salt', 'AA', 'iv', 'AA', 'ct', 'AA',
                                  'updated_at', '', 'by', '')::text, 'UTF8'), 'base64')
       where schluessel = 'stammliste_tresor';
      get diagnostics v_zahl = row_count;
      v_nr := v_nr + 1;
      return query select v_nr, 'Haupt-Admin speichert Tresor im Format v1 (0018)'::text,
        '1 Zeile'::text, v_zahl::text, (v_zahl = 1);
    exception when others then
      v_nr := v_nr + 1;
      return query select v_nr, 'Haupt-Admin speichert Tresor im Format v1 (0018)'::text,
        '1 Zeile'::text, ('FEHLER: ' || left(sqlerrm, 70))::text, false;
    end;

    delete from public.app_dateien where schluessel = 'stammliste_tresor';
    get diagnostics v_zahl = row_count;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin loescht die Tresor-Zeile (0018, zurueckgerollt)'::text,
      '1 Zeile'::text, v_zahl::text, (v_zahl = 1);

    begin
      insert into public.app_dateien (schluessel, dateiname, inhalt_base64)
      values ('stammliste_tresor', 'tresor.json', encode(convert_to(v_h::text, 'UTF8'), 'base64'));
      get diagnostics v_zahl = row_count;
      v_nr := v_nr + 1;
      return query select v_nr, 'Haupt-Admin legt die Tresor-Zeile an (0018)'::text,
        '1 Zeile'::text, v_zahl::text, (v_zahl = 1);
    exception when others then
      v_nr := v_nr + 1;
      return query select v_nr, 'Haupt-Admin legt die Tresor-Zeile an (0018)'::text,
        '1 Zeile'::text, ('FEHLER: ' || left(sqlerrm, 70))::text, false;
    end;
  end if;

  -- ------------------------------------------------------------------
  -- 13f2) Pflicht-Passwortwechsel der Vertretung (0018, muss_pw_aendern)
  --       B wird fuer diesen Teil von seiner Personalnummer geloest (sonst
  --       gaelte sein Mitarbeiter-Flag in muss_passwort_aendern()).
  --       Alles wird zurueckgerollt; die Verknuepfung wird am Ende wieder gesetzt.
  -- ------------------------------------------------------------------
  execute 'reset role';

  -- ------------------------------------------------------------------
  -- 13f1) Historie der Tresor-Zeile (0018, Review W3). Ohne Rollenwechsel
  --       gezaehlt, damit es auch ohne aktiven Haupt-Admin geprueft wird.
  -- ------------------------------------------------------------------
  select count(*) into v_zahl from pg_trigger t
   where t.tgrelid = 'public.app_dateien'::regclass
     and t.tgname = 'app_dateien_zz_tresor_historie' and not t.tgisinternal;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Historie-Trigger auf app_dateien vorhanden (0018)'::text,
    '1'::text, v_zahl::text, (v_zahl = 1);

  -- Das erlaubte Update der Vertretung hat den ALTEN Inhalt (Setup-Huelle) gesichert
  select count(*) into v_zahl from public.app_dateien_historie h
   where h.schluessel = 'stammliste_tresor' and h.gesichert_von = v_b_user and h.vorgang = 'UPDATE'
     and h.inhalt_base64 = encode(convert_to(v_h::text, 'UTF8'), 'base64');
  v_nr := v_nr + 1;
  return query select v_nr,
    'Update der Vertretung erzeugt Historie mit altem Inhalt (0018)'::text,
    '1'::text, v_zahl::text, (v_zahl = 1);

  -- Je Schluessel hoechstens 20 Staende (22 Updates wie im SQL-Editor, zurueckgerollt)
  perform set_config('request.jwt.claims', '', true);
  for v_zahl2 in 1..22 loop
    update public.app_dateien
       set inhalt_base64 = encode(convert_to(jsonb_set(v_h, '{ct}', to_jsonb('U1RBTkQ' || v_zahl2))::text, 'UTF8'), 'base64')
     where schluessel = 'stammliste_tresor';
  end loop;
  -- Seit 0024 (P2-3): die neuesten 20 plus der erste Stand je Tag (60 Tage).
  -- Geprueft: mindestens 20 Staende und keiner ausserhalb dieser Regel.
  select count(*) into v_zahl2 from public.app_dateien_historie where schluessel = 'stammliste_tresor';
  select count(*) into v_zahl from public.app_dateien_historie h
   where h.schluessel = 'stammliste_tresor'
     and h.id not in (select h2.id from public.app_dateien_historie h2
                       where h2.schluessel = 'stammliste_tresor' order by h2.id desc limit 20)
     and not (h.gesichert_am >= now() - interval '60 days'
              and h.id = (select min(h3.id) from public.app_dateien_historie h3
                           where h3.schluessel = h.schluessel
                             and (h3.gesichert_am at time zone 'Europe/Berlin')::date
                               = (h.gesichert_am at time zone 'Europe/Berlin')::date));
  v_nr := v_nr + 1;
  return query select v_nr,
    'Tresor-Historie: neueste 20 + erster Stand je Tag (0018/0024)'::text,
    'mind. 20, 0 ausserhalb'::text, (v_zahl2 || ' Staende, ' || v_zahl || ' ausserhalb')::text,
    (v_zahl2 >= 20 and v_zahl = 0);

  select count(*) into v_zahl from information_schema.columns
   where table_schema = 'public' and table_name = 'admins'
     and column_name in ('muss_pw_aendern', 'start_fp');
  v_nr := v_nr + 1;
  return query select v_nr,
    'admins hat muss_pw_aendern, start_fp (0018)'::text,
    '2'::text, v_zahl::text, (v_zahl = 2);

  update public.employees set user_id = null where personalnummer = v_b_pn;
  update public.admins set muss_pw_aendern = true where user_id = v_b_user;
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_b_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';

  v_bool := public.is_admin();
  v_nr := v_nr + 1;
  return query select v_nr,
    'Vertretung mit offenem Passwortwechsel ist Admin (0018)'::text,
    'false'::text, v_bool::text, (v_bool = false);

  v_bool := public.muss_passwort_aendern();
  v_nr := v_nr + 1;
  return query select v_nr,
    'muss_passwort_aendern: Vertretung mit Flag (0018)'::text,
    'true'::text, v_bool::text, (v_bool = true);

  begin
    perform public.abgabe_fuer_person(
      v_a_pn, null,
      json_build_array(json_build_object('datum', v_datum, 'schicht_id', v_schicht))::jsonb
    );
    v_nr := v_nr + 1;
    return query select v_nr,
      'Vertretung mit Flag speichert Abgabe fuer Person (0018/0019)'::text,
      'Nur fuer Admins.'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Vertretung mit Flag speichert Abgabe fuer Person (0018/0019)'::text,
      'Nur fuer Admins.'::text, left(sqlerrm, 70)::text, (sqlerrm = 'Nur fuer Admins.');
  end;

  begin
    select a.start_fp into v_text from public.admins a where a.user_id = v_b_user;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Angemeldet liest admins.start_fp (0018)'::text,
      'abgelehnt (42501)'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Angemeldet liest admins.start_fp (0018)'::text,
      'abgelehnt (42501)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '42501');
  end;

  -- Passwortwechsel erledigt (wie passwort-setzen): Flag false -> wieder Admin
  execute 'reset role';
  update public.admins set muss_pw_aendern = false where user_id = v_b_user;
  execute 'set local role authenticated';

  v_bool := public.is_admin();
  v_nr := v_nr + 1;
  return query select v_nr,
    'Vertretung nach Passwortwechsel ist Admin (0018)'::text,
    'true'::text, v_bool::text, (v_bool = true);

  v_bool := public.muss_passwort_aendern();
  v_nr := v_nr + 1;
  return query select v_nr,
    'muss_passwort_aendern: Vertretung ohne Flag (0018)'::text,
    'false'::text, v_bool::text, (v_bool = false);

  -- Gesperrte Vertretung mit Flag: kein Pflichtwechsel (nur die AKTIVE Vertretung)
  execute 'reset role';
  update public.admins set aktiv = false, gesperrt_am = now(), muss_pw_aendern = true where user_id = v_b_user;
  execute 'set local role authenticated';

  v_bool := public.muss_passwort_aendern();
  v_nr := v_nr + 1;
  return query select v_nr,
    'muss_passwort_aendern: gesperrte Vertretung mit Flag (0018)'::text,
    'false'::text, v_bool::text, (v_bool = false);

  execute 'reset role';
  update public.admins set aktiv = true, gesperrt_am = null, muss_pw_aendern = false where user_id = v_b_user;

  -- Haupt-Admin: muss_passwort_aendern() false; Flag/start_fp fuer rolle 'admin' verboten (23514)
  if v_haupt is not null then
    perform set_config('request.jwt.claims',
      json_build_object('sub', v_haupt, 'role', 'authenticated', 'aal', 'aal2')::text, true);
    execute 'set local role authenticated';
    v_bool := public.muss_passwort_aendern();
    v_nr := v_nr + 1;
    return query select v_nr,
      'muss_passwort_aendern: Haupt-Admin (0018)'::text,
      'false'::text, v_bool::text, (v_bool = false);
    execute 'reset role';
  end if;

  begin
    update public.admins set muss_pw_aendern = true where user_id = v_haupt and rolle = 'admin';
    get diagnostics v_zahl = row_count;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin bekommt Passwort-Flag (0018)'::text,
      'abgelehnt (23514)'::text, ('FEHLER: war moeglich (' || v_zahl || ' Zeilen)')::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin bekommt Passwort-Flag (0018)'::text,
      'abgelehnt (23514)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '23514');
  end;

  begin
    update public.admins set start_fp = repeat('a', 64) where user_id = v_haupt and rolle = 'admin';
    get diagnostics v_zahl = row_count;
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin bekommt start_fp (0018)'::text,
      'abgelehnt (23514)'::text, ('FEHLER: war moeglich (' || v_zahl || ' Zeilen)')::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin bekommt start_fp (0018)'::text,
      'abgelehnt (23514)'::text, ('abgelehnt (' || sqlstate || ')')::text, (sqlstate = '23514');
  end;

  -- B wieder mit seiner Personalnummer verknuepfen
  update public.employees set user_id = v_b_user where personalnummer = v_b_pn;

  -- Gesperrte Vertretung: kein Admin mehr, eigener Briefkasten nicht mehr sichtbar
  execute 'reset role';
  update public.admins set aktiv = false, gesperrt_am = now() where user_id = v_b_user;
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_b_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';

  v_nr := v_nr + 1;
  return query select v_nr,
    'Gesperrte Vertretung ist Admin (0018)'::text,
    'false'::text, public.is_admin()::text, (public.is_admin() = false);

  select count(*) into v_zahl from public.tresor_zugang;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Gesperrte Vertretung sieht ihren Briefkasten (0018)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  -- Aufraeumen und wieder als Mitarbeiter A weiter
  execute 'reset role';
  delete from public.tresor_zugang where user_id in (v_a_user, v_b_user);
  delete from public.admins where user_id = v_b_user;
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_a_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);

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
    'public.push_status()', 'public.einstellung_setzen(text, text)',
    'public.is_hauptadmin()'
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

  -- ------------------------------------------------------------------
  -- 14. Sperre vor Vertragsbeginn und Urlaub (0022/0023/0024) und
  --     Rechte-Reste aus dem Pentest 2026-12 (0025/0026)
  -- ------------------------------------------------------------------
  update public.employees set muss_pw_aendern = false, einsatz_ab = v_datum + 1
   where personalnummer = v_a_pn;
  update public.employees set einsatz_ab = v_datum + 1
   where personalnummer = v_b_pn;
  perform set_config('request.jwt.claims',
    json_build_object('sub', v_a_user, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';

  v_text := coalesce(public.tag_gesperrt(v_a_pn, v_datum), '(keine)');
  v_nr := v_nr + 1;
  return query select v_nr,
    'Eigener Tag vor Vertragsbeginn gesperrt (0022)'::text,
    'einsatz'::text, v_text, (v_text = 'einsatz');

  v_text := coalesce(public.tag_gesperrt(v_b_pn, v_datum), '(keine)');
  v_nr := v_nr + 1;
  return query select v_nr,
    'Fremde Sperre abfragbar (0022)'::text,
    '(keine)'::text, v_text, (v_text = '(keine)');

  begin
    insert into public.availability (personalnummer, datum, schicht_id)
    values (v_a_pn, v_datum, v_schicht);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Verfuegbarkeit vor Vertragsbeginn direkt eintragen (0022)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Verfuegbarkeit vor Vertragsbeginn direkt eintragen (0022)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- Urlaub: Zeile als Datenbank-Admin anlegen, dann als Mitarbeiter pruefen
  execute 'reset role';
  update public.employees set einsatz_ab = null where personalnummer in (v_a_pn, v_b_pn);
  insert into public.urlaub (personalnummer, von, bis) values (v_a_pn, v_datum, v_datum);
  execute 'set local role authenticated';

  v_text := coalesce(public.tag_gesperrt(v_a_pn, v_datum), '(keine)');
  v_nr := v_nr + 1;
  return query select v_nr,
    'Eigener Urlaubstag gesperrt (0023)'::text,
    'urlaub'::text, v_text, (v_text = 'urlaub');

  begin
    insert into public.availability (personalnummer, datum, schicht_id)
    values (v_a_pn, v_datum, v_schicht);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Verfuegbarkeit im Urlaub direkt eintragen (0023)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Verfuegbarkeit im Urlaub direkt eintragen (0023)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  begin
    insert into public.urlaub (personalnummer, von, bis) values (v_a_pn, v_datum, v_datum);
    v_nr := v_nr + 1;
    return query select v_nr,
      'Urlaub direkt in die Tabelle schreiben (0023)'::text,
      'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
  exception when others then
    v_nr := v_nr + 1;
    return query select v_nr,
      'Urlaub direkt in die Tabelle schreiben (0023)'::text,
      'abgelehnt'::text, ('abgelehnt (' || sqlstate || ')')::text, true;
  end;

  -- Mitarbeiter: Wochenanlage ohne Wirkung, Planungsstand ohne Admin-Felder (0025/0026)
  v_zahl := public.wochen_vorausanlegen();
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter loest Wochenanlage aus (0025)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  select count(*) into v_zahl
    from public.planung_stand_lesen(array[v_kw, v_kw + 7, v_kw - 7])
   where anzahl is not null or fedex_datei_am is not null;
  v_nr := v_nr + 1;
  return query select v_nr,
    'Mitarbeiter sieht Anzahl/FedEx-Zeitpunkt im Planungsstand (0025)'::text,
    '0 Zeilen'::text, v_zahl::text, (v_zahl = 0);

  execute 'reset role';
  v_text := case
    when has_table_privilege('authenticated', 'public.planung_stand', 'select')
    then 'lesbar' else 'gesperrt' end;
  v_nr := v_nr + 1;
  return query select v_nr,
    'planung_stand direkt lesbar fuer Angemeldete (0026)'::text,
    'gesperrt'::text, v_text, (v_text = 'gesperrt');

  select count(*) into v_zahl
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.prorettype = 'trigger'::regtype
     and (has_function_privilege('anon', p.oid, 'execute')
          or has_function_privilege('authenticated', p.oid, 'execute'));
  v_nr := v_nr + 1;
  return query select v_nr,
    'Trigger-Funktionen von aussen ausfuehrbar (0025)'::text,
    '0'::text, v_zahl::text, (v_zahl = 0);

  -- Admin plant A am Urlaubstag ein bzw. gibt ihm eine Boersen-Schicht (0024)
  if v_haupt is not null then
    perform set_config('request.jwt.claims',
      json_build_object('sub', v_haupt, 'role', 'authenticated', 'aal', 'aal2')::text, true);
    execute 'set local role authenticated';
    begin
      perform public.planung_ersetzen(v_kw, jsonb_build_array(jsonb_build_object(
        'personalnummer', v_a_pn, 'datum', v_datum, 'schicht_id', 'FRUEH',
        'beginn', '04:00', 'ende', '07:00')));
      v_nr := v_nr + 1;
      return query select v_nr,
        'Admin plant Person im Urlaub ein (0024)'::text,
        'abgelehnt'::text, 'FEHLER: war moeglich'::text, false;
    exception when others then
      v_nr := v_nr + 1;
      return query select v_nr,
        'Admin plant Person im Urlaub ein (0024)'::text,
        'abgelehnt: Nicht einplanbar'::text, left(sqlerrm, 60)::text, (sqlerrm like 'Nicht einplanbar%');
    end;

    begin
      v_json := public.boerse_freigeben(v_kw, v_datum, 'FRUEH', '04:00', '07:00', null, array[v_a_pn]);
      v_nr := v_nr + 1;
      return query select v_nr,
        'Boersen-Schicht fuer Person im Urlaub freigegeben (0024)'::text,
        '0 Berechtigte'::text, ((v_json->>'berechtigt') || ' Berechtigte')::text,
        ((v_json->>'berechtigt') = '0');
    exception when others then
      v_nr := v_nr + 1;
      return query select v_nr,
        'Boersen-Schicht fuer Person im Urlaub freigegeben (0024)'::text,
        '0 Berechtigte'::text, ('Fehler: ' || left(sqlerrm, 60))::text, false;
    end;
    execute 'reset role';
  end if;

  -- 15. Zweiter Faktor (0027): Haupt-Admin ohne Code (Sitzung aal1).
  --     Mit eingerichtetem Faktor kein Admin, ohne Faktor (Stufe A) weiter Admin.
  if v_haupt is not null then
    select exists (select 1 from auth.mfa_factors f
                    where f.user_id = v_haupt and f.status = 'verified') into v_bool;
    perform set_config('request.jwt.claims',
      json_build_object('sub', v_haupt, 'role', 'authenticated', 'aal', 'aal1')::text, true);
    execute 'set local role authenticated';
    v_text := public.is_admin()::text;
    execute 'reset role';
    v_nr := v_nr + 1;
    return query select v_nr,
      'Haupt-Admin ohne Code (aal1) ist Admin (0027)'::text,
      (case when v_bool then 'false (Faktor eingerichtet)' else 'true (noch kein Faktor)' end)::text,
      v_text, (v_text = case when v_bool then 'false' else 'true' end);
  end if;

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
