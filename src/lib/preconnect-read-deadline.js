// [fix/preconnect-reservation-hold] Termin odczytu propozycji PreConnect — JEDNO źródło dla ekranu.
//
// Lustro bazy: supabase/migrations/20261203120000_preconnect_reservation_hold.sql
// (funkcje preconnect_reservation_hold i expire_legacy_sends_14d_at). Zgodność stałych z plikiem
// migracji pilnuje test src/lib/preconnect-read-deadline.test.js — zmiana po jednej stronie go wywraca.
//
// Reguła (decyzje Artura 03.12.2026): do 31.01.2027 włącznie brak odczytu po 14 dniach nie wygasza
// propozycji i nie zwalnia rezerwacji kredytu, a potem kupcy mają jeszcze 14 dni — razem do 14.02.2027
// włącznie. Termin = późniejsza z dat:
//   • dzień mailingu + 14 dni,
//   • koniec wstrzymania (01.02.2027) + RESERVATION_HOLD_DAYS_AFTER.
// Daty poniżej to „dzień graniczny”: propozycja wygasa z początkiem tego dnia, więc ostatni pełny
// dzień na odczyt to dzień wcześniejszy (readLastDay).

export const READ_WINDOW_DAYS = 14;

/** Pierwszy dzień PO wstrzymaniu (czas Europe/Warsaw). Rezerwacje trzymane do dnia poprzedniego włącznie. */
export const RESERVATION_HOLD_END_DAY = "2027-02-01";
/** Ta sama chwila w UTC: 01.02.2027 00:00 w Warszawie (czas zimowy, UTC+1). */
export const RESERVATION_HOLD_END_UTC = "2027-01-31T23:00:00Z";
/**
 * Dodatkowe dni po końcu wstrzymania dla propozycji zaległych (starszych niż 14 dni).
 * 14 = wygasają dopiero 15 lutego (decyzja Artura z 03.12.2026). Musi być równe `days_after` w migracji.
 */
export const RESERVATION_HOLD_DAYS_AFTER = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

function localMidnight(value) {
  const d = new Date(value);
  d.setHours(0, 0, 0, 0);
  return d;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

/** Dzień graniczny wstrzymania jako lokalna północ (dzień kalendarzowy, niezależnie od strefy komputera). */
export function reservationHoldBoundaryDay() {
  const [y, m, d] = RESERVATION_HOLD_END_DAY.split("-").map(Number);
  return addDays(new Date(y, m - 1, d, 0, 0, 0, 0), RESERVATION_HOLD_DAYS_AFTER);
}

/** Chwila, do której baza niczego nie wygasza (koniec wstrzymania + dodatkowe dni). */
export function reservationHoldEndsAt() {
  return new Date(Date.parse(RESERVATION_HOLD_END_UTC) + RESERVATION_HOLD_DAYS_AFTER * DAY_MS);
}

/** Czy wstrzymanie zwalniania rezerwacji jeszcze obowiązuje (ekran pokazuje wtedy regułę przejściową). */
export function isReservationHoldActive(now = new Date()) {
  return new Date(now).getTime() <= reservationHoldEndsAt().getTime();
}

/** Termin „po staremu”: dzień mailingu + 14 dni (lokalna północ). */
export function plainReadDeadline(mailingDate) {
  return addDays(localMidnight(mailingDate), READ_WINDOW_DAYS);
}

/** Termin obowiązujący: późniejsza z dat (mailing + 14 dni) i (koniec wstrzymania + dodatkowe dni). */
export function readDeadline(mailingDate) {
  const plain = plainReadDeadline(mailingDate);
  const hold = reservationHoldBoundaryDay();
  return plain.getTime() >= hold.getTime() ? plain : hold;
}

/** Czy o terminie tej propozycji decyduje wstrzymanie (a nie zwykłe 14 dni). */
export function isDeadlineExtendedByHold(mailingDate) {
  return plainReadDeadline(mailingDate).getTime() < reservationHoldBoundaryDay().getTime();
}

/** Ostatni pełny dzień na odczyt (dzień przed dniem granicznym). */
export function readLastDay(mailingDate) {
  return addDays(readDeadline(mailingDate), -1);
}

/** Ile dni zostało do terminu (0, gdy termin minął). Liczone po dniach kalendarzowych. */
export function readDaysLeft(mailingDate, now = new Date()) {
  const diff = readDeadline(mailingDate).getTime() - localMidnight(now).getTime();
  return Math.max(0, Math.round(diff / DAY_MS));
}

/** Jaka część okna od mailingu do terminu już minęła (0–100) — do paska postępu. */
export function readWindowProgressPct(mailingDate, now = new Date()) {
  const start = localMidnight(mailingDate).getTime();
  const end = readDeadline(mailingDate).getTime();
  if (end <= start) return 100;
  const pct = ((localMidnight(now).getTime() - start) / (end - start)) * 100;
  return Math.max(0, Math.min(100, pct));
}

/** Klucz tłumaczenia: w trakcie wstrzymania wariant „_hold”, potem zwykły tekst o 14 dniach. */
export function holdTextKey(key, now = new Date()) {
  return isReservationHoldActive(now) ? `${key}_hold` : key;
}
