-- [fix/preconnect-reservation-hold] ODCZYT TREŚCI FUNKCJI — tylko SELECT.
-- Zwraca aktualną treść funkcji wygaszającej i zwrotnej z PRODUKCJI (podstawa nowej migracji i pliku wycofania)
-- oraz zadania pg_cron, które mogłyby je wołać. Niczego nie zmienia i niczego nie uruchamia.
select jsonb_build_object(
  'funkcje', (select jsonb_agg(jsonb_build_object('proname', p.proname, 'prosrc', replace(p.prosrc, E'\r', ''),
                     'acl', p.proacl::text, 'owner', pg_get_userbyid(p.proowner),
                     'config', coalesce(array_to_string(p.proconfig, ','), '')) order by p.proname)
              from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public'
                and p.proname in ('expire_legacy_sends_14d', 'refund_unread_expired_legacy_sends')),
  'cron', (select jsonb_agg(jsonb_build_object('jobname', j.jobname, 'schedule', j.schedule, 'active', j.active,
                    'wola_expire', j.command ilike '%expire_legacy_sends%', 'wola_refund', j.command ilike '%refund_unread_expired%'))
           from cron.job j)
) as tresc;
