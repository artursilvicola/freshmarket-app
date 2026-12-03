-- [fix/preconnect-reservation-hold] ODCZYT PAKIETÓW I REZERWACJI — tylko SELECT, jedno zapytanie, jeden wiersz JSON.
-- Uruchom w Supabase → SQL Editor na PRODUKCJI. Niczego nie zmienia.
-- Cel: dokładna lista wierszy do kroku „pakiety” — 19 nierozliczonych rezerwacji (status sent bez pobrania)
-- i wszystkie pakiety firm, do których należą, z policzeniem, który pakiet pokryłby którą rezerwację
-- (ta sama kolejność, co w charge_legacy_send_first_seen: najpierw przyznane, potem najbliższa ważność).
with params as (
  select public.business_today(now()) as dzis,
         date '2027-02-14' as pokrycie_do
),
rez as (  -- nierozliczone rezerwacje: w panelu kupca, bez odczytu, bez pobrania
  select ls.id, ls.legacy_id, ls.supplier_legacy_id, ls.retailer_id,
         coalesce(public.safe_to_timestamptz(ls.data->>'mailingSentAt'), public.safe_to_timestamptz(ls.data->>'emailSentAt'))::date as mailing,
         ls.data->>'sendDate' as send_date
  from public.legacy_sends ls
  where ls.status = 'sent'
    and coalesce(ls.data->>'chargeAt', ls.data->>'chargedAt', ls.data->>'chargeTxId') is null
    and not coalesce(ls.data->>'billingStatus' = 'charged', false)
),
firmy as (
  select c.id, c.name, c.legacy_supplier_id, c.account_status
  from public.companies c
  where c.legacy_supplier_id in (select supplier_legacy_id from rez)
     or c.id::text in (select supplier_legacy_id from rez)
),
inne as (  -- inne wysyłki tych firm, które też trzymają kredyt, a nie są w „19” (moderacja, kolejka, otwarte bez pobrania)
  select f.id as company_id, ls.status, count(*) as n
  from public.legacy_sends ls
  join firmy f on f.legacy_supplier_id = ls.supplier_legacy_id or f.id::text = ls.supplier_legacy_id
  where ls.status not in ('sent', 'rejected', 'refunded', 'unread_expired')
    and coalesce(ls.data->>'chargeAt', ls.data->>'chargedAt', ls.data->>'chargeTxId') is null
    and not coalesce(ls.data->>'billingStatus' = 'charged', false)
  group by f.id, ls.status
),
pak as (
  select p.id, p.company_id, p.plan, p.source, p.qty_total, coalesce(p.qty_used, 0) as qty_used,
         greatest(p.qty_total - coalesce(p.qty_used, 0), 0) as wolne,
         p.expires_at, p.purchased_at, p.expiry_reminder_sent_at, p.grant_reason,
         (p.expires_at is null or p.expires_at >= (select dzis from params)) as wazny_dzis,
         (p.expires_at is null or p.expires_at >= (select pokrycie_do from params)) as wazny_14_02,
         -- pozycja w kolejce pobrań wśród pakietów ważnych dziś z wolnym kredytem (jak w funkcji rozliczającej)
         row_number() over (partition by p.company_id
            order by (case when p.source = 'grant' then 0 else 1 end), p.expires_at asc nulls last, p.purchased_at asc nulls last, p.id) as kolejnosc
  from public.packages p
  where p.company_id in (select id from firmy)
),
kolejka as (  -- narastająco: ile wolnych kredytów jest PRZED danym pakietem w kolejce pobrań (tylko ważne dziś, z wolnym)
  select k.*,
         coalesce(sum(k.wolne) over (partition by k.company_id order by k.kolejnosc rows between unbounded preceding and 1 preceding), 0) as wolne_przed
  from pak k
  where k.wazny_dzis and k.wolne > 0
),
rez_firma as (
  select f.id as company_id, count(*) as rezerwacji
  from rez r join firmy f on f.legacy_supplier_id = r.supplier_legacy_id or f.id::text = r.supplier_legacy_id
  group by f.id
)
select jsonb_build_object(
  'dzis_warszawa', (select dzis from params),
  'rezerwacje', (select jsonb_agg(jsonb_build_object(
      'id', r.id, 'legacy_id', r.legacy_id, 'firma', f.name, 'company_id', f.id,
      'retailer_id', r.retailer_id, 'mailing', r.mailing, 'send_date', r.send_date) order by f.name, r.legacy_id)
    from rez r left join firmy f on f.legacy_supplier_id = r.supplier_legacy_id or f.id::text = r.supplier_legacy_id),
  'firmy', (select jsonb_agg(jsonb_build_object(
      'company_id', f.id, 'firma', f.name, 'status', f.account_status,
      'rezerwacji', coalesce(rf.rezerwacji, 0),
      'inne_trzymajace_kredyt', (select coalesce(jsonb_object_agg(i.status, i.n), '{}'::jsonb) from inne i where i.company_id = f.id),
      'wolne_wazne_dzis', (select coalesce(sum(wolne), 0) from pak p where p.company_id = f.id and p.wazny_dzis),
      'wolne_wazne_14_02', (select coalesce(sum(wolne), 0) from pak p where p.company_id = f.id and p.wazny_14_02)
    ) order by f.name)
    from firmy f left join rez_firma rf on rf.company_id = f.id),
  'pakiety', (select jsonb_agg(jsonb_build_object(
      'id', p.id, 'firma', f.name, 'company_id', p.company_id, 'plan', p.plan, 'source', p.source,
      'qty_total', p.qty_total, 'qty_used', p.qty_used, 'wolne', p.wolne,
      'expires_at', p.expires_at, 'purchased_at', p.purchased_at::date,
      'przypomnienie_wyslane', p.expiry_reminder_sent_at is not null, 'grant_reason', p.grant_reason,
      'wazny_dzis', p.wazny_dzis, 'wazny_14_02', p.wazny_14_02,
      -- ile z rezerwacji firmy pobrałoby kredyt z TEGO pakietu, gdyby wszystkie odczytano dziś
      'pokrywa_rezerwacji', coalesce((select least(k.wolne, greatest(coalesce(rf.rezerwacji, 0) - k.wolne_przed, 0))
                                        from kolejka k where k.id = p.id), 0)
    ) order by f.name, p.kolejnosc)
    from pak p join firmy f on f.id = p.company_id left join rez_firma rf on rf.company_id = p.company_id)
) as pakiety;
