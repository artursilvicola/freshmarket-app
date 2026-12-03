-- [fix/preconnect-reservation-hold] POWRÓT DO ZWYKŁYCH 14 DNI (treść funkcji z migracji 044) — TO NIE JEST ROLLBACK AWARYJNY.
--
-- ⚠️ TEN PLIK ZDEJMUJE WSTRZYMANIE. Po jego uruchomieniu pierwsze wejście dowolnego zalogowanego użytkownika
--    do aplikacji wygasi WSZYSTKIE propozycje nieodczytane dłużej niż 14 dni od mailingu i zwolni ich rezerwacje.
--    Po 15.12.2026 01:00 dotyczy to od razu rezerwacji, które obiecaliśmy utrzymać do 14.02.2027.
--    Tego nie da się cofnąć skryptem.
--
-- Uruchamiać WYŁĄCZNIE po osobnej, wyraźnej decyzji Artura o skutku (np. gdyby wstrzymanie zostało odwołane).
-- Gdy trzeba awaryjnie wycofać samą budowę migracji, a wstrzymanie ma ZOSTAĆ — użyj 05-awaryjne-uproszczenie.sql.
-- Gdy kłopot dotyczy ekranu — wycofaj tylko front (Netlify → Deploys → poprzedni deploy → Publish); baza zostaje.
--
-- Treść funkcji poniżej jest wycięta bajt w bajt z supabase/migrations/044_expire_on_mailing_date.sql
-- (md5 treści: b878498f2a95f0d04312b6ae2550bf01 — ten sam skrót, który produkcja miała 03.12.2026 przed zmianą).
-- CREATE OR REPLACE zachowuje uprawnienia i właściciela funkcji. Niczego w danych nie zmienia samo z siebie.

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
  v_cutoff timestamptz := v_now - interval '14 days';
begin
  if auth.uid() is null then
    raise exception 'expire_legacy_sends_14d: must be authenticated';
  end if;

  -- Kotwica dnia 0 = data mailingu:
  --   (1) mailingSentAt  — realny stempel z Fazy 1 (ręczne „Wyślij e-mail")
  --   (2) emailSentAt     — realna wysyłka e-maila (mailing-basket, też pre-Faza 1)
  --   (3) planowany pierwszy wtorek z sendDate (a jak brak — z sentAt/updated_at)
  --   (4) sentAt          — ostateczny fallback (gdy nie da się policzyć planu)
  --   (5) updated_at      — nigdy-null guard
  -- safe_to_timestamptz NIGDY nie rzuca → jeden zły rekord nie wywala sweep'a.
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
           ) < v_cutoff
  )
  update legacy_sends s
     set status = 'unread_expired',
         data = coalesce(s.data, '{}'::jsonb)
                || jsonb_build_object(
                     'status', 'unread_expired',
                     'expiredAt', to_char(v_now at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
                   ),
         updated_at = v_now
   where s.legacy_id in (select legacy_id from stale);

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

drop function if exists public.expire_legacy_sends_14d_at(timestamptz);
drop function if exists public.preconnect_reservation_hold();

commit;
