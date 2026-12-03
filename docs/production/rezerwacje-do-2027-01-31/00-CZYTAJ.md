# Rezerwacje PreConnect: ochrona do 14.02.2027 — runbook wdrożenia

Gałąź: `fix/preconnect-reservation-hold` (od `origin/main` = `91b6185`).

Decyzje Artura z 03.12.2026:

1. Do 31.01.2027 włącznie brak odczytu po 14 dniach **nie wygasza propozycji i nie zwalnia rezerwacji kredytu**.
   Wejście kupca nadal rozlicza kredyt raz, jak dotąd.
2. Po 31.01.2027 kupcy mają **jeszcze 14 dni**: rezerwacje są chronione do **14.02.2027 włącznie**
   (granica: 15.02.2027 00:00 czasu warszawskiego = 14.02.2027 23:00 UTC). Wysyłki późniejsze nadal mają
   zwykłe „mailing + 14 dni”, jeśli to wypada później.
3. Ważność pakietów pokrywających **19 wskazanych rezerwacji** zostaje przesunięta do 14.02.2027 włącznie.
   Bez nowych kredytów, bez zmiany `qty_used`, bez przywracania dawnych zwrotów.

Zmiana ma dwie niezależne części: **migrację** (funkcje, bez danych) i **krok „pakiety”** (8 wierszy danych).

## Dlaczego są terminy

- **Migracja: przed 15.12.2026 01:00 (Warszawa).** 19 nierozliczonych rezerwacji ma 14-dniowy termin
  15.12.2026 00:00 UTC. Wygaszanie uruchamia aplikacja przy każdym wejściu dowolnego zalogowanego użytkownika —
  pierwsze wejście po tej godzinie zwolniłoby wszystkie 19. Tego nie da się cofnąć bez osobnej decyzji.
- **Krok „pakiety”: najpóźniej 31.12.2026** (pakiety są ważne do 31.12 włącznie; od 01.01.2027 odczyt kupca nie
  pobrałby kredytu). Zalecane razem z migracją, a najlepiej **przed 17.12.2026** — od tego dnia pakiety ważne do 31.12
  wchodzą w okno przypomnienia „pakiet wygasa za 14 dni” (funkcja `send-expiry-reminders`, wywoływana ręcznie/POST).

## Warunki wejścia

1. GO Codexa i GO Claude'a dla **tego samego SHA** (wpisy we wspólnej notatce) — obejmuje migrację i skrypt pakietów.
2. Wyraźna zgoda Artura na wdrożenie, w tym na zapis 8 wierszy pakietów.

## Kolejność: najpierw baza, potem front

Blokada jest w bazie, bo stara, otwarta karta przeglądarki też woła wygaszanie. Sama migracja wystarcza,
żeby nic nie wygasło. Front zmienia tylko to, co widać (terminy i teksty). Odwrotna kolejność groziłaby
tym, że ekran obiecuje ochronę, a baza wygasza.

### Krok 0 — odczyt przed (tylko SELECT)

Supabase → SQL Editor → projekt produkcyjny. Uruchom `01-odczyt-stanu.sql`, `02-odczyt-funkcji.sql`
i `07-pakiety-odczyt.sql`. Wyniki zapisz w dowodach. Oczekiwane:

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

### Krok 2 — kontrola po migracji (tylko SELECT)

Uruchom `04-kontrola-po.sql`. Oczekiwane:

| Pole | Wartość |
|---|---|
| `wstrzymanie.hold_until_warszawa` | `2027-02-01 00:00:00` |
| `wstrzymanie.hold_until_utc` | `2027-01-31T23:00:00Z` |
| `wstrzymanie.days_after` | `14` |
| `wstrzymanie.trwa` | `true` |
| `expire_legacy_sends_14d` md5 | `eb0a9029-4cf8f0db-38a4a1c4-b36dd8eb`, SECURITY DEFINER, uprawnienia jak przed (anon/authenticated/service_role = true) |
| `expire_legacy_sends_14d_at` md5 | `78860f0d-acdd4b29-35d26119-9b77c8c2`, authenticated = false, anon = false, service_role = true |
| `preconnect_reservation_hold` md5 | `c1ff0379-1c506a1e-fbc931cc-8fddcfb6`, authenticated = false, anon = false, service_role = true |
| `refund…`, `charge…`, `mark…` md5 | bez zmian względem kroku 0 |
| `statusy_wysylek` | identyczne z krokiem 0 |
| `na_sucho.nowa_regula_wygasi_teraz` | `0` |
| `na_sucho.najblizszy_termin_wg_nowej_reguly` | `2027-02-15 00:00:00` |

`na_sucho.stara_regula_wygasilaby_teraz` pokazuje, ile propozycji wygasłoby bez tej zmiany (po 15.12 > 0).

Nie wołaj `expire_legacy_sends_14d()` ręcznie „na próbę”. Dowodem jest krok 5.

### Krok 3 — pakiety (ZAPIS DANYCH: 8 wierszy, tylko `expires_at`)

Osobna zgoda Artura i osobne porównanie sha256 pliku `08-pakiety-przedluzenie.sql` ze skrótem z REVIEW_REQUEST.

1. **Przed:** uruchom `07-pakiety-odczyt.sql` i porównaj z odczytem z 03.12.2026 (plik w dowodach). Dopuszczalna
   różnica: większe `qty_used` (kupiec w międzyczasie odczytał propozycję) i mniej rezerwacji. Inna liczba pakietów,
   inna firma, inne `qty_total`/`source`, inne daty ważności tych 8 pakietów albo **mniejsze `qty_used`** (np. zwrot —
   wtedy wolnych kredytów byłoby więcej niż uzgodnione 20) = **STOP**, nowy odczyt i nowe uzgodnienie z Arturem.
   Skrypt sprawdza to samo po zablokowaniu wierszy i sam odmawia; niczego nie „poprawia”.
2. **Zapis:** uruchom `08-pakiety-przedluzenie.sql` (sam otwiera i zatwierdza transakcję). Zmienia wyłącznie
   `expires_at` z `2026-12-31` na `2027-02-14` w 8 pakietach:

   | Pakiet (`packages.id`) | Źródło | Kredyty (razem/zużyte 03.12) | Rezerwacji do pokrycia |
   |---|---|---|---|
   | `44cd686a-9f34-46cc-b8de-7a294590694a` | legacy | 5 / 2 | 3 |
   | `63feda61-731d-4666-9261-38b73ff3723d` | legacy | 5 / 3 | 2 |
   | `762472f1-afa2-48f9-ab90-62965221e79c` | grant | 5 / 2 | 2 (zostaje 1 wolny ponad rezerwacje) |
   | `b1967baf-a7a6-4b83-ae29-2512f08b5aaa` | grant | 5 / 1 | 4 |
   | `b2827371-000c-48c1-98da-ee37e7599b8f` | grant | 1 / 0 | 1 |
   | `56f7c49a-051a-442b-ace7-bc67e06113a1` | legacy | 5 / 0 | 5 |
   | `ad1672b8-7398-47ff-893c-a15892672cbf` | grant | 1 / 0 | 1 |
   | `f1acbbd7-5ace-45e7-bb70-fcc43b1d76bc` | grant | 1 / 0 | 1 |

   Razem 19 rezerwacji i 20 wolnych kredytów. Nazwy firm są w dowodach (poza repozytorium).
3. **Po:** wynik skryptu ma `pakietow_z_data_2027_02_14 = 8`, `pakietow_razem = 8`, a `suma_qty_total` (28)
   i `suma_qty_used` takie same jak w odczycie „przed”. Uruchom ponownie `07-pakiety-odczyt.sql`: te 8 pakietów ma
   `wazny_14_02 = true`, pozostałe pakiety tych firm (2) — datę `2026-12-31` jak przed.
4. **Ponawialność:** drugi przebieg niczego nie zmienia — także po tym, jak kupiec odczytał propozycję i kredyt
   został pobrany. Każda niezgodność kończy się wyjątkiem i wycofaniem całości.

Czego krok nie obejmuje (świadomie): dwóch pozostałych pakietów tych firm — jednego wolnego kredytu-rekompensaty
(wygasa 31.12.2026 jak dotąd) i pakietu wykorzystanego w całości — oraz pakietów jakichkolwiek innych firm.

**Skutek uboczny do wiadomości Artura:** u firmy z pakietem `762472f1…` zostaje 1 wolny kredyt ponad jej 2 rezerwacje,
ważny do 14.02.2027 (pakietu nie da się przedłużyć „w części”). Jeśli kupiec odczyta jej propozycję jeszcze w grudniu,
kredyt zejdzie najpierw z nieprzedłużonego pakietu-rekompensaty (bliższa data ważności) — wtedy w przedłużonym
pakiecie zostaną 2 wolne kredyty. Wolnymi kredytami firma może wysłać nowe propozycje do 14.02.2027.
Pozostałe firmy mają pokrycie dokładne: wolnych kredytów tyle, ile rezerwacji.

Firmy zobaczą w swoim panelu ważność pakietu 14.02.2027; przypomnienie o wygaśnięciu przypadnie od 31.01.2027.

### Krok 4 — front

1. Znacznik powrotu: `prod-rollback-<data>-rezerwacje` na obecnym `main` (`91b6185`).
2. `main` przesunięty do zatwierdzonego SHA (fast-forward) i wypchnięty — Netlify buduje sam.
3. `https://b2b.freshmarket.eu/version.json` pokazuje nowy SHA.

### Krok 5 — kontrola na produkcji (bez kupców, bez wysyłek)

- Zaloguj się jako administrator (samo wejście uruchamia wygaszanie — to jest właściwa próba).
- Uruchom ponownie `04-kontrola-po.sql`: `statusy_wysylek` bez zmian, liczba `sent` ta sama.
- Admin → Pipeline → Dostawcy / tracking: kolumna „Termin odczytu / rozliczenia” pokazuje 15.02.2027
  dla propozycji z grudnia; legenda mówi o ochronie do 14.02.2027.
- Panel dostawcy tylko na firmie testowej (ZZZ TEST…): w aktywności „czeka na otwarcie do 14.02.2027 włącznie”.
- **Nie** otwieraj paneli prawdziwych kupców i nie używaj podglądu ich kont — wejście kupca pobiera kredyt.

## Rollback

Cztery różne rzeczy — nie mylić:

1. **Front (zalecany, bezpieczny):** Netlify → Deploys → poprzedni deploy → Publish (nie `push --force`).
   Baza zostaje, więc ochrona działa dalej; wracają tylko stare teksty i terminy na ekranie.
2. **Awaryjny rollback bazy z zachowaniem ochrony:** `05-awaryjne-uproszczenie.sql`. Gdyby budowa migracji
   (dwie funkcje pomocnicze) sprawiała kłopot. Zastępuje ją jedną samodzielną funkcją z datą wpisaną w treść
   (15.02.2027 00:00 Warszawa) i usuwa funkcje pomocnicze. **Żadna rezerwacja nie zostaje zwolniona przed 15.02.2027.**
   Sprawdzony w teście SQL (uprawnienia bez zmian, propozycja sprzed 20 dni zostaje „sent”).
3. **Powrót do zwykłych 14 dni:** `06-powrot-do-044-TYLKO-PO-DECYZJI.sql`. To **nie jest** rollback awaryjny.
   Zdejmuje ochronę: pierwsze wejście do aplikacji wygasi wszystko, co przekroczyło 14 dni — po 15.12.2026
   od razu rezerwacje, które obiecaliśmy utrzymać. Nieodwracalne. Tylko po osobnej, wyraźnej decyzji Artura
   o tym skutku; nie uruchamiać „z automatu” przy żadnym kłopocie.
4. **Powrót dat pakietów:** `09-pakiety-powrot-TYLKO-PO-DECYZJI.sql` — te same 8 wierszy, `expires_at` z powrotem
   na `2026-12-31`. Też **nie jest** neutralny: po 31.12.2026 pakiety od razu tracą ważność i odczyt kupca przestaje
   pobierać kredyt. Kredytów pobranych w międzyczasie nie cofa. Tylko po osobnej decyzji Artura.
   Rollback frontu ani bazy (punkty 1–3) **nie wymaga** cofania dat pakietów.

## Po 14.02.2027

Nic nie trzeba wdrażać: baza sama wraca do 14 dni, a ekran do zwykłych tekstów (wariant „_hold”
przestaje być używany). Teksty „_hold”, zdania o wyjątku w instrukcjach i funkcję stałych można
usunąć przy okazji późniejszej zmiany. Przedłużone pakiety wygasają same 14.02.2027.

## Testy (bez produkcji)

- `node scripts/reservation-hold-sql-test.mjs` — prawdziwy Postgres (baza testowa), jedna transakcja z ROLLBACK:
  dni 15 i 30, granice 31.01 / 01.02 oraz 14.02 23:59:59 / 15.02 00:00:00 / 00:00:01 czasu warszawskiego,
  warianty 0 i 14 dni, odczyt po >14 dniach = jeden kredyt, podwójny odczyt, brak odczytu nie rusza pakietów
  ani portfela, dawno wygasłe i zwrócone bez zmian, stara karta (zalogowany woła RPC), uprawnienia,
  rollback awaryjny (plik 05), powrót do 044 (plik 06), pakiet do 31.12.
- `node scripts/reservation-packages-sql-test.mjs` — krok „pakiety” (pliki 08 i 09) na odwzorowaniu stanu produkcji:
  dokładnie 8 wierszy i tylko `expires_at`, ponawialność, częściowe wykonanie, odmowa przy każdej niezgodności
  (inna data, brak pakietu, inne `qty_total`/`source`, mniejsze `qty_used`, pakiet przepięty na inną firmę),
  19 odczytów w styczniu = 19 pobrań, granica 14.02 / 15.02, brak odczytu niczego nie pobiera,
  kolejność pobrań u firmy z dwoma pakietami, powrót dat.
- `node scripts/reservation-hold-race-test.mjs --apply-and-rollback` — dwa połączenia: odczyt kupca kontra
  wygaszanie; kontrola pokazuje, że zapytanie z 044 w tej sytuacji nadpisywało odczyt. Na końcu przywraca bazę testową
  do stanu 044 plikiem 06 (baza testowa nie ma prawdziwych rezerwacji).
- `npx vitest run src/lib/preconnect-read-deadline.test.js src/legacy/SupplierSendsScope.test.jsx`.

## Poza zakresem tej zmiany (do decyzji Artura)

1. **Pakiety innych firm i nowe rezerwacje.** Krok „pakiety” obejmuje tylko 19 rezerwacji z odczytu 03.12.2026.
   Rozliczenie zawsze bierze pakiet ważny w dniu odczytu, więc każda inna rezerwacja (także złożona po 03.12),
   której pakiet wygaśnie przed odczytem, zostanie odczytana **bez pobrania kredytu** (`no_package_available`).
   Pakietów innych firm nie sprawdzano i nie zmieniano.
2. **Regulamin § 6 pkt 3** („Zasada 14 dni… kredyt automatycznie wraca”) nie opisuje wyjątku. Nie zmieniany.
3. **Dawne wygaśnięcia** (153 propozycje `unread_expired`) — nietknięte, nic nie jest przywracane.
4. **Uprawnienie `anon`** do `expire_legacy_sends_14d` / `refund_unread_expired_legacy_sends` na produkcji
   (funkcje i tak odmawiają bez logowania) — bez zmian; ewentualne zdjęcie to osobna decyzja.
5. Mail „oferta wygasła” (szablon G) nie jest dziś wysyłany przez aplikację. Na przyszłość zdanie „w terminie 14 dni”
   zmienione na „w terminie odczytu” (PL/EN). Wiadomości już wysłane — bez zmian.
6. Nieużywany komponent `TrackingBar` i pole `daysLeft` zapisywane w rekordach — bez zmian; ekran ich nie czyta.
