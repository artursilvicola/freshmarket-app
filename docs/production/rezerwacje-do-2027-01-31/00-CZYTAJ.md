# Rezerwacje PreConnect do 31.01.2027 — runbook wdrożenia

Gałąź: `fix/preconnect-reservation-hold` (od `origin/main` = `91b6185`).
Decyzja Artura z 03.12.2026: do 31.01.2027 włącznie brak odczytu po 14 dniach **nie wygasza propozycji
i nie zwalnia rezerwacji kredytu**. Wejście kupca nadal rozlicza kredyt raz, jak dotąd.

## Dlaczego jest termin

Na produkcji (odczyt 03.12.2026) jest 19 nierozliczonych rezerwacji u 6 dostawców. Wszystkie mają
14-dniowy termin **15.12.2026 00:00 UTC (01:00 w Warszawie)**. Wygaszanie uruchamia aplikacja przy
każdym wejściu dowolnego zalogowanego użytkownika — pierwsze wejście po tej godzinie zwolni wszystkie 19.
Tego nie da się potem cofnąć bez osobnej decyzji. **Migracja bazy musi być na produkcji przed 15.12.2026 01:00.**

## Warunki wejścia

1. GO Codexa i GO Claude'a dla **tego samego SHA** (wpisy we wspólnej notatce).
2. Wyraźna zgoda Artura na wdrożenie.
3. Pytanie P1 (co 1 lutego z zaległymi): w kodzie jest `days_after = 0` — zaległe wygasają 1 lutego.
   Do 31.01.2027 obie odpowiedzi działają identycznie, więc wdrożenie przed 15.12 **nie zależy** od P1.
   Jeśli Artur wybierze dodatkowe 14 dni — osobna, jednolinijkowa zmiana (patrz „Zmiana po decyzji P1”).
4. Pytanie P2 (pakiety 6 firm ważne tylko do 31.12.2026) — poza tą zmianą; patrz „Poza zakresem”.

## Kolejność: najpierw baza, potem front

Blokada jest w bazie, bo stara, otwarta karta przeglądarki też woła wygaszanie. Sama migracja wystarcza,
żeby nic nie wygasło. Front zmienia tylko to, co widać (terminy i teksty). Odwrotna kolejność groziłaby
tym, że ekran obiecuje wstrzymanie, a baza wygasza.

### Krok 0 — odczyt przed (tylko SELECT)

Supabase → SQL Editor → projekt produkcyjny. Uruchom `01-odczyt-stanu.sql` i `02-odczyt-funkcji.sql`.
Oczekiwane:

- `expire_legacy_sends_14d`: md5 treści `b878498f-2a95f0d0-4312b6ae-2550bf01` (= migracja 044),
- `refund_unread_expired_legacy_sends`: `f5da2639-ff3d4916-11409b9d-fdb0c119`,
- `charge_legacy_send_first_seen`: `08132208-8ea94479-5ebf7423-0bcf2408`,
- `mark_legacy_send_seen`: `9e9186e2-3c61e216-7401366a-aaf496ee`,
- `juz_po_terminie_14` = 0. Jeśli jest większe od zera i ktoś już wszedł po 15.12 01:00, część rezerwacji
  mogła wygasnąć — zapisz liczby, niczego nie przywracaj, zgłoś Arturowi.

Jeśli skrót `expire_legacy_sends_14d` jest inny niż wyżej — **STOP**, ktoś zmienił funkcję poza repo.

### Krok 1 — migracja

Plik: `supabase/migrations/20261203120000_preconnect_reservation_hold.sql` w wersji z zatwierdzonego SHA
(`git show <SHA>:supabase/migrations/20261203120000_preconnect_reservation_hold.sql`).
Przed uruchomieniem porównaj sha256 treści wklejonej do edytora (końce linii LF) ze skrótem z wpisu
REVIEW_REQUEST we wspólnej notatce. Uruchom całość (plik sam otwiera i zatwierdza transakcję).
Migracja nie zmienia żadnych danych — tworzy 2 funkcje i podmienia treść trzeciej.

### Krok 2 — kontrola po (tylko SELECT)

Uruchom `04-kontrola-po.sql`. Oczekiwane:

| Pole | Wartość |
|---|---|
| `wstrzymanie.hold_until_warszawa` | `2027-02-01 00:00:00` |
| `wstrzymanie.hold_until_utc` | `2027-01-31T23:00:00Z` |
| `wstrzymanie.days_after` | `0` (albo `14` po decyzji P1) |
| `wstrzymanie.trwa` | `true` |
| `expire_legacy_sends_14d` md5 | `eb0a9029-4cf8f0db-38a4a1c4-b36dd8eb`, SECURITY DEFINER, uprawnienia jak przed (anon/authenticated/service_role = true) |
| `expire_legacy_sends_14d_at` md5 | `78860f0d-acdd4b29-35d26119-9b77c8c2`, authenticated = false, anon = false, service_role = true |
| `preconnect_reservation_hold` md5 | `e5a55bcd-ef804b77-fc3ef0b4-517e8704`, authenticated = false, anon = false, service_role = true |
| `refund…`, `charge…`, `mark…` md5 | bez zmian względem kroku 0 |
| `statusy_wysylek` | identyczne z krokiem 0 |
| `na_sucho.nowa_regula_wygasi_teraz` | `0` |
| `na_sucho.najblizszy_termin_wg_nowej_reguly` | `2027-02-01 00:00:00` |

`na_sucho.stara_regula_wygasilaby_teraz` pokazuje, ile propozycji wygasłoby bez tej zmiany (po 15.12 > 0).
Skróty md5 dotyczą wersji z `days_after = 0`; po zmianie P1 skrót `preconnect_reservation_hold` będzie inny.

Nie wołaj `expire_legacy_sends_14d()` ręcznie „na próbę”. Dowodem jest krok 4.

### Krok 3 — front

1. Znacznik powrotu: `prod-rollback-<data>-rezerwacje` na obecnym `main` (`91b6185`).
2. `main` przesunięty do zatwierdzonego SHA (fast-forward) i wypchnięty — Netlify buduje sam.
3. `https://b2b.freshmarket.eu/version.json` pokazuje nowy SHA.

### Krok 4 — kontrola na produkcji (bez kupców, bez wysyłek)

- Zaloguj się jako administrator (samo wejście uruchamia wygaszanie — to jest właściwa próba).
- Uruchom ponownie `04-kontrola-po.sql`: `statusy_wysylek` bez zmian, liczba `sent` ta sama.
- Admin → Pipeline → Dostawcy / tracking: kolumna „Termin odczytu / rozliczenia” pokazuje 01.02.2027
  dla propozycji z grudnia; legenda mówi o wstrzymaniu do 31.01.2027.
- Panel dostawcy tylko na firmie testowej (ZZZ TEST…): w aktywności „czeka na otwarcie do 31.01.2027 włącznie”.
- **Nie** otwieraj paneli prawdziwych kupców i nie używaj podglądu ich kont — wejście kupca pobiera kredyt.

## Rollback

Trzy różne rzeczy — nie mylić:

1. **Front (zalecany, bezpieczny):** Netlify → Deploys → poprzedni deploy → Publish (nie `push --force`).
   Baza zostaje, więc wstrzymanie działa dalej; wracają tylko stare teksty i terminy na ekranie.
2. **Awaryjny rollback bazy z zachowaniem wstrzymania:** `05-awaryjne-uproszczenie.sql`. Gdyby budowa migracji
   (dwie funkcje pomocnicze) sprawiała kłopot. Zastępuje ją jedną samodzielną funkcją z datą wpisaną w treść
   i usuwa funkcje pomocnicze. **Żadna rezerwacja nie zostaje zwolniona przed 01.02.2027.**
   Sprawdzony w teście SQL (uprawnienia bez zmian, propozycja sprzed 20 dni zostaje „sent”).
3. **Powrót do zwykłych 14 dni:** `06-powrot-do-044-TYLKO-PO-DECYZJI.sql`. To **nie jest** rollback awaryjny.
   Zdejmuje wstrzymanie: pierwsze wejście do aplikacji wygasi wszystko, co przekroczyło 14 dni — po 15.12.2026
   od razu rezerwacje, które obiecaliśmy utrzymać. Nieodwracalne. Tylko po osobnej, wyraźnej decyzji Artura
   o tym skutku; nie uruchamiać „z automatu” przy żadnym kłopocie.

## Zmiana po decyzji P1 (dodatkowe 14 dni po 1 lutego)

Nowa migracja z jedną funkcją `preconnect_reservation_hold()` zwracającą `14 as days_after` oraz
`RESERVATION_HOLD_DAYS_AFTER = 14` w `src/lib/preconnect-read-deadline.js`. Test
`src/lib/preconnect-read-deadline.test.js` wywraca się, gdy liczby po obu stronach się różnią
(porównuje z plikiem `20261203120000…` — przy nowej migracji wskazać w teście nowy plik).
Nowy SHA = nowe review. Można to zrobić w dowolnym dniu przed 31.01.2027.

## Po 31.01.2027

Nic nie trzeba wdrażać: baza sama wraca do 14 dni, a ekran do zwykłych tekstów (wariant „_hold”
przestaje być używany). Teksty „_hold”, zdania o wyjątku w instrukcjach i funkcję stałych można
usunąć przy okazji późniejszej zmiany.

## Testy (bez produkcji)

- `node scripts/reservation-hold-sql-test.mjs` — prawdziwy Postgres (baza testowa), jedna transakcja z ROLLBACK:
  dni 15 i 30, granice 31.01 23:59:59 / 01.02 00:00:00 / 00:00:01 czasu warszawskiego, oba warianty P1,
  odczyt po >14 dniach = jeden kredyt, podwójny odczyt, brak odczytu nie rusza pakietów ani portfela,
  dawno wygasłe i zwrócone bez zmian, stara karta (zalogowany woła RPC), uprawnienia, rollback awaryjny (plik 05),
  powrót do 044 (plik 06), pakiet do 31.12.
- `node scripts/reservation-hold-race-test.mjs --apply-and-rollback` — dwa połączenia: odczyt kupca kontra
  wygaszanie; kontrola pokazuje, że zapytanie z 044 w tej sytuacji nadpisywało odczyt. Na końcu przywraca bazę testową
  do stanu 044 plikiem 06 (baza testowa nie ma prawdziwych rezerwacji).
- `npx vitest run src/lib/preconnect-read-deadline.test.js src/legacy/SupplierSendsScope.test.jsx`.

## Poza zakresem tej zmiany (do decyzji Artura)

1. **Pakiety (P2).** Ta zmiana gwarantuje tylko, że **rezerwacja nie zostanie zwolniona** do 31.01.2027.
   **Nie gwarantuje rozliczenia** odczytu: kredyt jest pobierany z pakietu ważnego w dniu odczytu.
   Sprawdzone 03.12.2026 dla 6 firm z rezerwacjami — wszystkie mają wolne kredyty tylko w pakietach ważnych
   do 31.12.2026, więc od 01.01.2027 odczyt kupca **nie pobierze kredytu** (`no_package_available`):
   propozycja będzie odczytana, ale bez rozliczenia. To samo dotyczy każdej innej firmy (także nowych
   rezerwacji złożonych po 03.12), której pakiet wygaśnie przed dniem odczytu — ich pakietów nie sprawdzano.
   Ta zmiana nie przedłuża żadnego pakietu; decyzja należy do Artura.
2. **Regulamin § 6 pkt 3** („Zasada 14 dni… kredyt automatycznie wraca”) nie opisuje wstrzymania. Nie zmieniany.
3. **Dawne wygaśnięcia** (153 propozycje `unread_expired`) — nietknięte, nic nie jest przywracane.
4. **Uprawnienie `anon`** do `expire_legacy_sends_14d` / `refund_unread_expired_legacy_sends` na produkcji
   (funkcje i tak odmawiają bez logowania) — bez zmian; ewentualne zdjęcie to osobna decyzja.
5. Mail „oferta wygasła” (szablon G) nie jest dziś wysyłany przez aplikację. Na przyszłość zdanie „w terminie 14 dni”
   zmienione na „w terminie odczytu” (PL/EN). Wiadomości już wysłane — bez zmian.
6. Nieużywany komponent `TrackingBar` i pole `daysLeft` zapisywane w rekordach — bez zmian; ekran ich nie czyta.
