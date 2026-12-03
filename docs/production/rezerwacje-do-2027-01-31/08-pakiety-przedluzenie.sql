-- [fix/preconnect-reservation-hold] KROK „PAKIETY”: ważność 8 pakietów pokrywających 19 rezerwacji → 14.02.2027 włącznie.
-- ZAPIS NA PRODUKCJI. Uruchamiać dopiero po GO Codexa i Claude'a dla tej samej wersji pliku ORAZ po wyraźnej zgodzie Artura.
--
-- Co robi: w 8 wskazanych wierszach tabeli packages zmienia WYŁĄCZNIE kolumnę expires_at z 2026-12-31 na 2027-02-14.
-- Czego nie robi: nie zmienia qty_total ani qty_used, nie dodaje kredytów, nie tworzy i nie dzieli pakietów,
-- nie rusza wysyłek, portfela (wallet_tx) ani znacznika przypomnienia (expiry_reminder_sent_at).
-- Lista pochodzi z odczytu 07-pakiety-odczyt.sql z 03.12.2026: to pakiety, z których według kolejności pobrań
-- (charge_legacy_send_first_seen) zostałyby rozliczone nierozliczone rezerwacje sześciu firm.
-- Ponawialny: drugi przebieg niczego nie zmienia. Każda niezgodność = wyjątek i wycofanie całości.
begin;

do $$
declare
  v_cel constant date := date '2027-02-14';
  v_stara constant date := date '2026-12-31';
  v_zle text;
  v_n integer;
begin
  drop table if exists pg_temp._fm_pakiety_cel, pg_temp._fm_pakiety_przed;
  create temporary table _fm_pakiety_cel (id uuid primary key, source text not null, qty_total integer not null) on commit drop;
  insert into _fm_pakiety_cel (id, source, qty_total) values
    ('44cd686a-9f34-46cc-b8de-7a294590694a', 'legacy', 5),
    ('63feda61-731d-4666-9261-38b73ff3723d', 'legacy', 5),
    ('762472f1-afa2-48f9-ab90-62965221e79c', 'grant',  5),
    ('b1967baf-a7a6-4b83-ae29-2512f08b5aaa', 'grant',  5),
    ('b2827371-000c-48c1-98da-ee37e7599b8f', 'grant',  1),
    ('56f7c49a-051a-442b-ace7-bc67e06113a1', 'legacy', 5),
    ('ad1672b8-7398-47ff-893c-a15892672cbf', 'grant',  1),
    ('f1acbbd7-5ace-45e7-bb70-fcc43b1d76bc', 'grant',  1);

  -- Blokada wierszy na czas zmiany (równoległy odczyt kupca poczeka i rozliczy się już po niej).
  perform 1 from public.packages p where p.id in (select id from _fm_pakiety_cel) order by p.id for update;

  select count(*) into v_n from public.packages p join _fm_pakiety_cel c on c.id = p.id;
  if v_n <> 8 then
    raise exception 'pakiety-przedluzenie: oczekiwano 8 pakietów, znaleziono % — STOP, nic nie zmieniono', v_n;
  end if;

  select string_agg(p.id::text, ', ' order by p.id) into v_zle
    from public.packages p join _fm_pakiety_cel c on c.id = p.id
   where p.source is distinct from c.source
      or p.qty_total is distinct from c.qty_total
      or coalesce(p.qty_used, 0) > p.qty_total
      or p.expires_at is null
      or p.expires_at not in (v_stara, v_cel);
  if v_zle is not null then
    raise exception 'pakiety-przedluzenie: pakiety w innym stanie niż w odczycie z 03.12.2026 (%) — STOP, nic nie zmieniono', v_zle;
  end if;

  create temporary table _fm_pakiety_przed on commit drop as
    select p.id, p.expires_at, p.qty_total, coalesce(p.qty_used, 0) as qty_used,
           md5((to_jsonb(p) - 'expires_at')::text) as reszta
      from public.packages p where p.id in (select id from _fm_pakiety_cel);

  update public.packages p
     set expires_at = v_cel
   where p.id in (select id from _fm_pakiety_cel)
     and p.expires_at = v_stara;

  -- Kontrola po: wszystkie 8 mają nową datę, a poza expires_at nic się nie zmieniło.
  select count(*) into v_n from public.packages p where p.id in (select id from _fm_pakiety_cel) and p.expires_at = v_cel;
  if v_n <> 8 then
    raise exception 'pakiety-przedluzenie: po zmianie % z 8 pakietów ma datę 2027-02-14 — wycofano', v_n;
  end if;
  select string_agg(p.id::text, ', ' order by p.id) into v_zle
    from public.packages p join _fm_pakiety_przed b on b.id = p.id
   where md5((to_jsonb(p) - 'expires_at')::text) is distinct from b.reszta;
  if v_zle is not null then
    raise exception 'pakiety-przedluzenie: zmieniło się coś poza expires_at (%) — wycofano', v_zle;
  end if;
end;
$$;

commit;

-- Odczyt po zatwierdzeniu (tylko SELECT) — to zobaczysz w edytorze.
select jsonb_build_object(
  'pakietow_z_data_2027_02_14', count(*) filter (where p.expires_at = date '2027-02-14'),
  'pakietow_razem', count(*),
  'suma_qty_total', sum(p.qty_total),
  'suma_qty_used', sum(coalesce(p.qty_used, 0)),
  'pakiety', jsonb_agg(jsonb_build_object('id', p.id, 'expires_at', p.expires_at, 'qty_total', p.qty_total,
                                          'qty_used', coalesce(p.qty_used, 0)) order by p.id)
) as po_zmianie
from public.packages p
where p.id in (
  '44cd686a-9f34-46cc-b8de-7a294590694a', '63feda61-731d-4666-9261-38b73ff3723d',
  '762472f1-afa2-48f9-ab90-62965221e79c', 'b1967baf-a7a6-4b83-ae29-2512f08b5aaa',
  'b2827371-000c-48c1-98da-ee37e7599b8f', '56f7c49a-051a-442b-ace7-bc67e06113a1',
  'ad1672b8-7398-47ff-893c-a15892672cbf', 'f1acbbd7-5ace-45e7-bb70-fcc43b1d76bc'
);
