-- [fix/preconnect-reservation-hold] ROLLBACK AWARYJNY BAZY — WSTRZYMANIE ZOSTAJE.
--
-- Kiedy: gdyby budowa migracji 20261203120000 (dwie funkcje pomocnicze) sprawiała kłopot, np. błąd przy
-- wejściu do aplikacji wskazujący na expire_legacy_sends_14d_at albo preconnect_reservation_hold.
-- Co robi: zastępuje expire_legacy_sends_14d() jedną samodzielną funkcją bez zależności od funkcji pomocniczych
-- i usuwa obie funkcje pomocnicze. Wstrzymanie do 31.01.2027 włącznie (Europe/Warsaw) jest wpisane w treść,
-- więc żadna rezerwacja nie zostanie zwolniona przed 01.02.2027. Po tej dacie działa zwykłe 14 dni (jak 044),
-- z zachowaną ochroną przed nadpisaniem równoległego odczytu (`and s.status = 'sent'`).
--
-- Odpowiada wariantowi days_after = 0. Jeśli Artur wybierze dodatkowe 14 dni, przed użyciem zmień datę
-- w wierszu „v_hold_until” na 2027-02-15 00:00:00.
-- Niczego w danych nie zmienia. CREATE OR REPLACE zachowuje uprawnienia i właściciela funkcji.
-- To NIE jest powrót do stanu sprzed zmiany — ten opisuje plik 06 (tylko po osobnej decyzji Artura).

begin;

create or replace function public.expire_legacy_sends_14d()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
  v_now timestamptz := now();
  v_hold_until timestamptz := (timestamp '2027-02-01 00:00:00' at time zone 'Europe/Warsaw');
begin
  if auth.uid() is null then
    raise exception 'expire_legacy_sends_14d: must be authenticated';
  end if;

  -- Wstrzymanie zwalniania rezerwacji: do 31.01.2027 włącznie nic nie wygasa.
  if v_now <= v_hold_until then
    return 0;
  end if;

  with stale as (
    select s.legacy_id
      from legacy_sends s
     where s.status = 'sent'
       and coalesce(
             public.safe_to_timestamptz(s.data->>'mailingSentAt'),
             public.safe_to_timestamptz(s.data->>'emailSentAt'),
             public.first_tuesday_on_or_after(coalesce(
               public.safe_to_timestamptz(s.data->>'sendDate')::date,
               public.safe_to_timestamptz(s.data->>'sentAt')::date,
               s.updated_at::date
             ))::timestamptz,
             public.safe_to_timestamptz(s.data->>'sentAt'),
             s.updated_at
           ) + interval '14 days' < v_now
  )
  update legacy_sends s
     set status = 'unread_expired',
         data = coalesce(s.data, '{}'::jsonb)
                || jsonb_build_object(
                     'status', 'unread_expired',
                     'expiredAt', to_char(v_now at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
                   ),
         updated_at = v_now
   where s.legacy_id in (select legacy_id from stale)
     and s.status = 'sent';

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

drop function if exists public.expire_legacy_sends_14d_at(timestamptz);
drop function if exists public.preconnect_reservation_hold();

commit;
