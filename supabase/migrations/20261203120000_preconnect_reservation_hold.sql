-- ===================================================================
-- 20261203120000 — REZERWACJE PRECONNECT: WSTRZYMANIE DO 31.01.2027 + 14 DNI (OCHRONA DO 14.02.2027 WŁĄCZNIE)
-- [fix/preconnect-reservation-hold]
--
-- Decyzje Artura z 03.12.2026: do 31.01.2027 włącznie (czas Europe/Warsaw) brak odczytu po 14 dniach
-- NIE wygasza propozycji i NIE zwalnia rezerwacji kredytu, a po tej dacie kupcy dostają jeszcze 14 dni.
-- Łącznie: nic nie wygasa do 14.02.2027 włącznie; najwcześniejsze wygaśnięcie = 15.02.2027 00:00 Warszawa.
-- Wejście kupca nadal rozlicza kredyt raz, tak jak dotąd (funkcje odczytu i rozliczenia są NIETKNIĘTE).
--
-- Co zmienia ta migracja:
--   1) nowa funkcja ze stałymi wstrzymania: public.preconnect_reservation_hold(),
--   2) nowa funkcja wewnętrzna public.expire_legacy_sends_14d_at(p_now) — cała logika wygaszania
--      z jawnym „teraz” (do testów granic); dostępna WYŁĄCZNIE dla service_role,
--   3) public.expire_legacy_sends_14d() podmieniona przez CREATE OR REPLACE (uprawnienia,
--      właściciel, SECURITY DEFINER i search_path zostają bez zmian) — sprawdza logowanie
--      jak dotąd i woła funkcję z pkt 2.
--
-- Reguła: termin wygaśnięcia = późniejsza z dat (kotwica mailingu + 14 dni) oraz
-- (koniec wstrzymania + days_after). Propozycja wygasa dopiero, gdy ten termin minął.
--   • koniec wstrzymania = 2027-02-01 00:00:00 czasu Europe/Warsaw (= 2027-01-31 23:00:00 UTC),
--   • days_after = 14 → po końcu wstrzymania zaległe propozycje dostają jeszcze 14 dni:
--     granica = 15.02.2027 00:00:00 Europe/Warsaw (= 2027-02-14 23:00:00 UTC). Decyzja Artura z 03.12.2026 (P1).
--     Propozycje z późniejszym zwykłym terminem (mailing + 14 dni po tej granicy) nie są skracane.
--
-- Czego NIE robi:
--   • nie zmienia żadnych danych (zero UPDATE/INSERT/DELETE w migracji),
--   • nie przywraca propozycji już wygasłych, nie cofa zwrotów, nie pobiera kredytów,
--   • nie zmienia ważności pakietów ani funkcji: refund_unread_expired_legacy_sends,
--     mark_legacy_send_seen, charge_legacy_send_first_seen, confirm/undo ręcznego potwierdzenia,
--   • nie rozszerza uprawnień (expire_legacy_sends_14d zachowuje dotychczasowe ACL).
--
-- Dodatkowo (wyścig istniejący od 044): UPDATE dostaje warunek `s.status = 'sent'`, więc
-- odczyt kupca zatwierdzony w trakcie wygaszania nie zostanie nadpisany statusem wygaśnięcia.
--
-- Zależności: safe_to_timestamptz (014), first_tuesday_on_or_after (044).
-- Idempotentna. Aplikować ręcznie (Supabase → SQL Editor). Pliki w docs/production/rezerwacje-do-2027-01-31/:
--   • 05-awaryjne-uproszczenie.sql — wycofuje budowę tej migracji, ale ZACHOWUJE wstrzymanie (rollback awaryjny),
--   • 06-powrot-do-044-TYLKO-PO-DECYZJI.sql — zdejmuje wstrzymanie; wyłącznie po osobnej decyzji Artura.
-- ===================================================================

begin;

-- ============================================================
-- 1) Stałe wstrzymania — JEDNO miejsce w bazie. Lustro we froncie:
--    src/lib/preconnect-read-deadline.js (zgodność pilnuje test).
-- ============================================================
create or replace function public.preconnect_reservation_hold()
returns table (hold_until timestamptz, days_after integer)
language sql
stable
set search_path = public
as $$
  select (timestamp '2027-02-01 00:00:00' at time zone 'Europe/Warsaw') as hold_until,
         14 as days_after;
$$;

comment on function public.preconnect_reservation_hold() is
  '[fix/preconnect-reservation-hold] Stałe wstrzymania zwalniania rezerwacji PreConnect: '
  'hold_until = 01.02.2027 00:00 Europe/Warsaw (koniec wstrzymania), days_after = dodatkowe dni dla kupców. '
  'Nic nie wygasa przed hold_until + days_after (15.02.2027 00:00 Warszawa, czyli do 14.02.2027 włącznie).';

revoke all on function public.preconnect_reservation_hold() from public, anon, authenticated;
grant execute on function public.preconnect_reservation_hold() to service_role;

-- ============================================================
-- 2) Logika wygaszania z jawnym „teraz”. BEZ kontroli logowania — dlatego tylko service_role.
--    Zalogowany użytkownik korzysta wyłącznie z expire_legacy_sends_14d() (pkt 3).
-- ============================================================
create or replace function public.expire_legacy_sends_14d_at(p_now timestamptz)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
  v_now timestamptz := coalesce(p_now, now());
  v_hold_until timestamptz;
  v_days_after integer;
  v_floor timestamptz;
begin
  select h.hold_until, h.days_after
    into v_hold_until, v_days_after
    from public.preconnect_reservation_hold() h;
  if v_hold_until is null or v_days_after is null or v_days_after < 0 then
    raise exception 'expire_legacy_sends_14d_at: brak stałych wstrzymania';
  end if;

  -- Najwcześniejsza chwila, w której cokolwiek może wygasnąć.
  v_floor := v_hold_until + make_interval(days => v_days_after);

  -- Wstrzymanie trwa: termin każdej propozycji = greatest(kotwica + 14 dni, v_floor) >= v_floor >= teraz,
  -- czyli nic nie wygasa. Wychodzimy bez dotykania (i bez blokowania) jakiegokolwiek wiersza.
  if v_now <= v_floor then
    return 0;
  end if;

  -- Po wstrzymaniu: jak w migracji 044, kotwica dnia 0 = data mailingu:
  --   (1) mailingSentAt  (2) emailSentAt  (3) planowany pierwszy wtorek z sendDate/sentAt/updated_at
  --   (4) sentAt  (5) updated_at. safe_to_timestamptz nigdy nie rzuca.
  with stale as (
    select s.legacy_id
      from legacy_sends s
     where s.status = 'sent'
       and greatest(
             coalesce(
               public.safe_to_timestamptz(s.data->>'mailingSentAt'),
               public.safe_to_timestamptz(s.data->>'emailSentAt'),
               public.first_tuesday_on_or_after(coalesce(
                 public.safe_to_timestamptz(s.data->>'sendDate')::date,
                 public.safe_to_timestamptz(s.data->>'sentAt')::date,
                 s.updated_at::date
               ))::timestamptz,
               public.safe_to_timestamptz(s.data->>'sentAt'),
               s.updated_at
             ) + interval '14 days',
             v_floor
           ) < v_now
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
     and s.status = 'sent';  -- ponowne sprawdzenie po blokadzie: równoległy odczyt wygrywa

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

comment on function public.expire_legacy_sends_14d_at(timestamptz) is
  '[fix/preconnect-reservation-hold] Wygaszanie nieodczytanych propozycji z jawnym „teraz”. '
  'Bez kontroli logowania — wyłącznie service_role (testy granic, zadania serwera).';

revoke all on function public.expire_legacy_sends_14d_at(timestamptz) from public, anon, authenticated;
grant execute on function public.expire_legacy_sends_14d_at(timestamptz) to service_role;

-- ============================================================
-- 3) Funkcja wołana przez aplikację (także przez STARĄ, otwartą kartę przeglądarki).
--    CREATE OR REPLACE: ta sama sygnatura i typ zwrotu → uprawnienia i właściciel zostają.
-- ============================================================
create or replace function public.expire_legacy_sends_14d()
returns integer
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'expire_legacy_sends_14d: must be authenticated';
  end if;
  return public.expire_legacy_sends_14d_at(now());
end;
$$;

commit;
