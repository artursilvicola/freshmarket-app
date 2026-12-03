-- [fix/preconnect-reservation-hold] KONTROLA PO MIGRACJI — tylko SELECT, jedno zapytanie, jeden wiersz JSON.
-- Uruchom w Supabase → SQL Editor na PRODUKCJI po wgraniu migracji 20261203120000.
-- Niczego nie zmienia i NIE woła expire_legacy_sends_14d() — skutek wygaszania liczy „na sucho” z danych.
-- Oczekiwane wartości są w 00-CZYTAJ.md (sekcja „Kontrola po migracji”).
with params as (
  select now() as teraz
),
hold as (
  select h.hold_until, h.days_after,
         h.hold_until + make_interval(days => h.days_after) as najwczesniejsze_wygasniecie
  from public.preconnect_reservation_hold() h
),
fn as (
  select p.proname,
         pg_get_function_identity_arguments(p.oid) as args,
         md5(replace(p.prosrc, E'\r', '')) as md5,
         p.prosecdef as security_definer,
         coalesce(p.proconfig::text, '') as config,
         p.proowner::regrole::text as owner,
         has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
         has_function_privilege('anon', p.oid, 'execute') as anon,
         has_function_privilege('service_role', p.oid, 'execute') as service_role
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname in ('expire_legacy_sends_14d', 'expire_legacy_sends_14d_at', 'preconnect_reservation_hold',
                      'refund_unread_expired_legacy_sends', 'charge_legacy_send_first_seen', 'mark_legacy_send_seen')
),
s as (
  select ls.legacy_id, ls.status,
         coalesce(
           public.safe_to_timestamptz(ls.data->>'mailingSentAt'),
           public.safe_to_timestamptz(ls.data->>'emailSentAt'),
           public.first_tuesday_on_or_after(coalesce(
             public.safe_to_timestamptz(ls.data->>'sendDate')::date,
             public.safe_to_timestamptz(ls.data->>'sentAt')::date,
             ls.updated_at::date))::timestamptz,
           public.safe_to_timestamptz(ls.data->>'sentAt'),
           ls.updated_at) + interval '14 days' as termin_14
  from public.legacy_sends ls
)
select jsonb_build_object(
  'odczyt_utc', (select teraz from params),
  'wstrzymanie', (select jsonb_build_object(
      'hold_until_utc', to_char(hold_until at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'hold_until_warszawa', to_char(hold_until at time zone 'Europe/Warsaw', 'YYYY-MM-DD HH24:MI:SS'),
      'days_after', days_after,
      'najwczesniejsze_wygasniecie_warszawa', to_char(najwczesniejsze_wygasniecie at time zone 'Europe/Warsaw', 'YYYY-MM-DD HH24:MI:SS'),
      'trwa', (select teraz from params) <= najwczesniejsze_wygasniecie) from hold),
  'funkcje', (select jsonb_agg(to_jsonb(fn) order by fn.proname) from fn),
  'statusy_wysylek', (select jsonb_object_agg(status, n) from (select status, count(*) as n from s group by status) x),
  'na_sucho', (select jsonb_build_object(
      'sent_razem', count(*) filter (where status = 'sent'),
      'stara_regula_wygasilaby_teraz', count(*) filter (where status = 'sent' and termin_14 < (select teraz from params)),
      'nowa_regula_wygasi_teraz', count(*) filter (where status = 'sent'
          and greatest(termin_14, (select najwczesniejsze_wygasniecie from hold)) < (select teraz from params)),
      'najblizszy_termin_wg_nowej_reguly', to_char(min(greatest(termin_14, (select najwczesniejsze_wygasniecie from hold)))
          filter (where status = 'sent') at time zone 'Europe/Warsaw', 'YYYY-MM-DD HH24:MI:SS')) from s)
) as kontrola;
