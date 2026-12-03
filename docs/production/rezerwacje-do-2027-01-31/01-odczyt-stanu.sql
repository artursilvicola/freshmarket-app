-- [fix/preconnect-reservation-hold] ODCZYT STANU — tylko SELECT, jedno zapytanie, jeden wiersz JSON.
-- Uruchom w Supabase → SQL Editor na PRODUKCJI. Niczego nie zmienia i NIE woła expire_legacy_sends_14d().
-- Pytania, na które odpowiada:
--   1. która wersja funkcji wygaszającej jest na produkcji (skrót md5 treści, uprawnienia),
--   2. ile jest nierozliczonych rezerwacji (status sent bez znacznika pobrania) i kiedy mija ich 14 dni,
--   3. czy dostawcy z rezerwacjami mają pakiet z wolnym kredytem ważny dziś i 31.01.2027 (dokładna lista pakietów: 07-pakiety-odczyt.sql)
--      (rozliczenie wybiera pakiet ważny W DNIU ODCZYTU — po wygaśnięciu pakietu odczyt nie pobierze kredytu).
with params as (
  select now() as teraz,
         public.business_today(now()) as dzis,
         date '2027-01-31' as koniec_wstrzymania,
         (timestamp '2027-02-01 00:00:00' at time zone 'Europe/Warsaw') as granica
),
fn as (
  select p.proname,
         md5(replace(p.prosrc, E'\r', '')) as md5,
         p.prosecdef as security_definer,
         pg_get_function_identity_arguments(p.oid) as args,
         has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
         has_function_privilege('anon', p.oid, 'execute') as anon,
         has_function_privilege('service_role', p.oid, 'execute') as service_role,
         (p.prosrc like '%first_tuesday_on_or_after%') as kotwica_mailingu
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname in ('expire_legacy_sends_14d', 'refund_unread_expired_legacy_sends',
                      'charge_legacy_send_first_seen', 'mark_legacy_send_seen')
),
s as (
  select ls.id, ls.legacy_id, ls.status, ls.supplier_legacy_id, ls.retailer_id, ls.updated_at,
         coalesce(
           public.safe_to_timestamptz(ls.data->>'mailingSentAt'),
           public.safe_to_timestamptz(ls.data->>'emailSentAt'),
           public.first_tuesday_on_or_after(coalesce(
             public.safe_to_timestamptz(ls.data->>'sendDate')::date,
             public.safe_to_timestamptz(ls.data->>'sentAt')::date,
             ls.updated_at::date))::timestamptz,
           public.safe_to_timestamptz(ls.data->>'sentAt'),
           ls.updated_at) as kotwica,
         (ls.data->>'mailingSentAt' is not null or ls.data->>'emailSentAt' is not null) as realny_mailing,
         (coalesce(ls.data->>'chargeAt', ls.data->>'chargedAt', ls.data->>'chargeTxId') is not null
            or coalesce(ls.data->>'billingStatus' = 'charged', false)) as pobrany,
         ls.data->>'expiredAt' as expired_at
  from public.legacy_sends ls
),
rez as (  -- nierozliczone rezerwacje: w panelu kupca, bez odczytu, bez pobrania
  select s.*, s.kotwica + interval '14 days' as termin_14
  from s where s.status = 'sent' and not s.pobrany
),
firmy as (
  select c.id, c.name, c.legacy_supplier_id, c.account_status as status
  from public.companies c
  where c.legacy_supplier_id in (select supplier_legacy_id from rez)
),
pak as (
  select f.legacy_supplier_id,
         count(p.id) as pakietow,
         coalesce(sum(greatest(coalesce(p.qty_total, 0) - coalesce(p.qty_used, 0), 0))
           filter (where p.expires_at is null or p.expires_at >= (select dzis from params)), 0) as wolne_dzis,
         coalesce(sum(greatest(coalesce(p.qty_total, 0) - coalesce(p.qty_used, 0), 0))
           filter (where p.expires_at is null or p.expires_at >= (select koniec_wstrzymania from params)), 0) as wolne_31_01,
         min(p.expires_at) filter (where coalesce(p.qty_used, 0) < coalesce(p.qty_total, 0)
           and (p.expires_at is null or p.expires_at >= (select dzis from params))) as najblizsza_waznosc_z_wolnym,
         max(p.expires_at) as najdalsza_waznosc,
         bool_or(p.expires_at is null and coalesce(p.qty_used, 0) < coalesce(p.qty_total, 0)) as wolny_bezterminowy
  from firmy f left join public.packages p on p.company_id = f.id
  group by f.legacy_supplier_id
),
per_dostawca as (
  select r.supplier_legacy_id,
         max(f.name) as firma,
         max(f.status) as status_firmy,
         (max(f.name) ilike 'ZZZ TEST%') as testowa,
         count(*) as rezerwacji,
         count(*) filter (where r.realny_mailing) as z_realnym_mailingiem,
         count(distinct r.retailer_id) as sieci,
         min(r.kotwica)::date as kotwica_od,
         max(r.kotwica)::date as kotwica_do,
         min(r.termin_14)::date as termin_14_od,
         max(r.termin_14)::date as termin_14_do,
         count(*) filter (where r.termin_14 < (select teraz from params)) as juz_po_terminie,
         count(*) filter (where r.termin_14 >= (select teraz from params)
                            and r.termin_14 < (select granica from params)) as termin_przed_01_02,
         count(*) filter (where r.termin_14 >= (select granica from params)) as termin_od_01_02
  from rez r left join firmy f on f.legacy_supplier_id = r.supplier_legacy_id
  group by r.supplier_legacy_id
)
select jsonb_build_object(
  'odczyt', (select jsonb_build_object('teraz_utc', teraz, 'dzis_warszawa', dzis, 'granica_utc', granica) from params),
  'funkcje', (select jsonb_agg(to_jsonb(fn) order by fn.proname) from fn),
  'statusy_wysylek', (select jsonb_object_agg(status, n) from (select status, count(*) as n from s group by status) x),
  'rezerwacje_razem', (select jsonb_build_object(
      'wszystkich', count(*),
      'z_realnym_mailingiem', count(*) filter (where realny_mailing),
      'juz_po_terminie_14', count(*) filter (where termin_14 < (select teraz from params)),
      'termin_14_przed_01_02', count(*) filter (where termin_14 >= (select teraz from params) and termin_14 < (select granica from params)),
      'termin_14_od_01_02', count(*) filter (where termin_14 >= (select granica from params)),
      'najblizszy_termin_14', min(termin_14) filter (where termin_14 >= (select teraz from params)),
      'dostawcow', count(distinct supplier_legacy_id),
      'sieci', count(distinct retailer_id)) from rez),
  'rezerwacje_wg_terminu', (select jsonb_agg(jsonb_build_object('termin_14', d, 'n', n) order by d)
      from (select termin_14::date as d, count(*) as n from rez group by 1) x),
  'dostawcy', (select jsonb_agg(jsonb_build_object(
      'supplier', d.supplier_legacy_id, 'firma', d.firma, 'status_firmy', d.status_firmy, 'testowa', d.testowa,
      'rezerwacji', d.rezerwacji, 'z_realnym_mailingiem', d.z_realnym_mailingiem, 'sieci', d.sieci,
      'kotwica_od', d.kotwica_od, 'kotwica_do', d.kotwica_do,
      'termin_14_od', d.termin_14_od, 'termin_14_do', d.termin_14_do,
      'juz_po_terminie', d.juz_po_terminie, 'termin_przed_01_02', d.termin_przed_01_02, 'termin_od_01_02', d.termin_od_01_02,
      'pakietow', p.pakietow, 'wolne_dzis', p.wolne_dzis, 'wolne_31_01', p.wolne_31_01,
      'najblizsza_waznosc_z_wolnym', p.najblizsza_waznosc_z_wolnym, 'najdalsza_waznosc', p.najdalsza_waznosc,
      'wolny_bezterminowy', p.wolny_bezterminowy,
      'brakuje_dzis', greatest(d.rezerwacji - p.wolne_dzis, 0),
      'brakuje_31_01', greatest(d.rezerwacji - p.wolne_31_01, 0)
    ) order by d.rezerwacji desc, d.supplier_legacy_id)
    from per_dostawca d left join pak p on p.legacy_supplier_id = d.supplier_legacy_id),
  'wygasle_wg_miesiaca', (select jsonb_agg(jsonb_build_object('miesiac', m, 'n', n) order by m)
      from (select left(coalesce(expired_at, to_char(updated_at, 'YYYY-MM')), 7) as m, count(*) as n
              from s where status = 'unread_expired' group by 1) x)
) as stan;
