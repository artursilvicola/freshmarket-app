-- [fix/preconnect-reservation-hold] POWRÓT DAT PAKIETÓW: 8 pakietów z 14.02.2027 z powrotem na 31.12.2026.
-- ZAPIS NA PRODUKCJI. TYLKO PO OSOBNEJ, WYRAŹNEJ DECYZJI ARTURA — to nie jest neutralny rollback.
--
-- Skutek: po 31.12.2026 te pakiety od razu przestają być ważne, więc odczyt rezerwacji przez kupca nie pobierze kredytu
-- (billing_status = no_package_available). Kredyty pobrane w międzyczasie zostają pobrane — skrypt nie zmienia qty_used.
-- Zmienia WYŁĄCZNIE expires_at w tych samych 8 wierszach, co 08-pakiety-przedluzenie.sql. Ponawialny.
-- Zabezpieczenia: dokładnie 8 pakietów, każdy tej samej firmy, z tym samym źródłem i qty_total co w odczycie z 03.12.2026;
-- data 2027-02-14 albo już 2026-12-31. Zużycie (qty_used) nie jest tu warunkiem — kredyty mogły zostać pobrane.
-- Kolumna used_min jest na liście tylko po to, żeby lista była identyczna z plikiem 08.
begin;

do $$
declare
  v_cel constant date := date '2026-12-31';
  v_stara constant date := date '2027-02-14';
  v_zle text;
  v_n integer;
begin
  drop table if exists pg_temp._fm_pakiety_cel, pg_temp._fm_pakiety_przed;
  create temporary table _fm_pakiety_cel (id uuid primary key, company_id uuid not null, source text not null,
                                          qty_total integer not null, used_min integer not null) on commit drop;
  -- id pakietu, firma, źródło, qty_total i qty_used z odczytu produkcji 03.12.2026 (07-pakiety-odczyt.sql)
  insert into _fm_pakiety_cel (id, company_id, source, qty_total, used_min) values
    ('44cd686a-9f34-46cc-b8de-7a294590694a', '14397cb3-3a48-4ea7-9a2f-94aab8640faa', 'legacy', 5, 2),
    ('63feda61-731d-4666-9261-38b73ff3723d', 'b156f773-09e3-40c2-8b2c-b1eb3f6f3e27', 'legacy', 5, 3),
    ('762472f1-afa2-48f9-ab90-62965221e79c', 'd0d4c4ee-7467-4444-abee-bd5f095ddc8b', 'grant',  5, 2),
    ('b1967baf-a7a6-4b83-ae29-2512f08b5aaa', 'fcb1d3ad-9415-4feb-b51f-2862e171116a', 'grant',  5, 1),
    ('b2827371-000c-48c1-98da-ee37e7599b8f', 'fcb1d3ad-9415-4feb-b51f-2862e171116a', 'grant',  1, 0),
    ('56f7c49a-051a-442b-ace7-bc67e06113a1', '6a621568-872f-4ec5-bb98-5bd76a714632', 'legacy', 5, 0),
    ('ad1672b8-7398-47ff-893c-a15892672cbf', '765ea57d-a368-4909-b5fb-9f12bc5d1a5a', 'grant',  1, 0),
    ('f1acbbd7-5ace-45e7-bb70-fcc43b1d76bc', '765ea57d-a368-4909-b5fb-9f12bc5d1a5a', 'grant',  1, 0);

  -- Blokada wierszy na czas zmiany (równoległy odczyt kupca poczeka i rozliczy się już po niej).
  perform 1 from public.packages p where p.id in (select id from _fm_pakiety_cel) order by p.id for update;

  select count(*) into v_n from public.packages p join _fm_pakiety_cel c on c.id = p.id;
  if v_n <> 8 then
    raise exception 'pakiety-powrot: oczekiwano 8 pakietów, znaleziono % — STOP, nic nie zmieniono', v_n;
  end if;

  select string_agg(p.id::text, ', ' order by p.id) into v_zle
    from public.packages p join _fm_pakiety_cel c on c.id = p.id
   where p.company_id is distinct from c.company_id
      or p.source is distinct from c.source
      or p.qty_total is distinct from c.qty_total
      or coalesce(p.qty_used, 0) > p.qty_total
      or p.expires_at is null
      or p.expires_at not in (v_stara, v_cel);
  if v_zle is not null then
    raise exception 'pakiety-powrot: pakiety w innym stanie (firma, źródło, qty_total) albo z datą inną niż 2027-02-14 lub 2026-12-31 (%) — STOP, nic nie zmieniono', v_zle;
  end if;

  create temporary table _fm_pakiety_przed on commit drop as
    select p.id, p.expires_at, p.qty_total, coalesce(p.qty_used, 0) as qty_used,
           md5((to_jsonb(p) - 'expires_at')::text) as reszta
      from public.packages p where p.id in (select id from _fm_pakiety_cel);

  update public.packages p
     set expires_at = v_cel
   where p.id in (select id from _fm_pakiety_cel)
     and p.expires_at = v_stara;

  -- Kontrola po: wszystkie 8 mają dawną datę, a poza expires_at nic się nie zmieniło.
  select count(*) into v_n from public.packages p where p.id in (select id from _fm_pakiety_cel) and p.expires_at = v_cel;
  if v_n <> 8 then
    raise exception 'pakiety-powrot: po zmianie % z 8 pakietów ma datę 2026-12-31 — wycofano', v_n;
  end if;
  select string_agg(p.id::text, ', ' order by p.id) into v_zle
    from public.packages p join _fm_pakiety_przed b on b.id = p.id
   where md5((to_jsonb(p) - 'expires_at')::text) is distinct from b.reszta;
  if v_zle is not null then
    raise exception 'pakiety-powrot: zmieniło się coś poza expires_at (%) — wycofano', v_zle;
  end if;
end;
$$;

commit;

-- Odczyt po zatwierdzeniu (tylko SELECT) — to zobaczysz w edytorze.
select jsonb_build_object(
  'pakietow_z_data_2026_12_31', count(*) filter (where p.expires_at = date '2026-12-31'),
  'pakietow_razem', count(*),
  'suma_qty_total', sum(p.qty_total),
  'suma_qty_used', sum(coalesce(p.qty_used, 0)),
  'pakiety', jsonb_agg(jsonb_build_object('id', p.id, 'expires_at', p.expires_at, 'qty_total', p.qty_total,
                                          'qty_used', coalesce(p.qty_used, 0)) order by p.id)
) as po_powrocie
from public.packages p
where p.id in (
  '44cd686a-9f34-46cc-b8de-7a294590694a', '63feda61-731d-4666-9261-38b73ff3723d',
  '762472f1-afa2-48f9-ab90-62965221e79c', 'b1967baf-a7a6-4b83-ae29-2512f08b5aaa',
  'b2827371-000c-48c1-98da-ee37e7599b8f', '56f7c49a-051a-442b-ace7-bc67e06113a1',
  'ad1672b8-7398-47ff-893c-a15892672cbf', 'f1acbbd7-5ace-45e7-bb70-fcc43b1d76bc'
);
