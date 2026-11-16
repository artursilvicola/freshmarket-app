/**
 * [B2B Round prod-rollout / i18n MVP — Krok 2]
 *
 * Centralna definicja obsługiwanych języków + helpery do walidacji i detekcji.
 *
 * ZASADA KLUCZOWA: lista języków obsługiwanych jest tutaj, w jednym miejscu,
 * NIE w bazie (brak CHECK constraintu na profiles.locale). To pozwala dodać
 * trzeci/czwarty język samym deployem kodu, bez migracji DB.
 *
 * Kolejność wyboru języka:
 *   1. profiles.locale (po zalogowaniu — najwyższy priorytet)
 *   2. localStorage 'fm_locale' (zapamiętany wybór: ręczny albo z profilu)
 *   3. navigator.language, jeśli to język obsługiwany (polska przeglądarka → pl,
 *      angielska → en)
 *   4. ANONYMOUS_START_LOCALE = 'en' (przeglądarka w każdym innym języku)
 *
 * [fix/first-visit-en] Jedyna zmiana względem poprzedniej wersji to krok 4:
 * gość z przeglądarką w języku nieobsługiwanym (niemiecki, ukraiński, rumuński…)
 * widział stronę po polsku, bo krok 3 kończył się na DEFAULT_LOCALE. Teraz
 * widzi ją po angielsku. Polska przeglądarka nadal daje polski, angielska angielski.
 * Język startowy to tylko to, co widać na ekranie — niczego nie zapisuje
 * (ani fm_locale, ani flagi pending sync), więc nie zmienia języka profilu.
 *
 * Po zalogowaniu profile.locale ZAWSZE wygrywa — synchronizujemy
 * localStorage z profilem, żeby kolejne wizyty bez zalogowania
 * trafiały na właściwy język.
 */

// Lista obsługiwanych języków.
// Dodanie nowego = jedna linia tutaj + plik pl/<kod>/*.json.
// Brak zmian w bazie.
export const SUPPORTED_LOCALES = ["pl", "en"];

// Język domyślny przy NORMALIZACJI zapisanych wartości (profiles.locale z bazy,
// wartość przekazana do persistLocale itd.), gdy wartość jest pusta albo
// nieobsługiwana. To NIE jest język startowy strony dla nowego gościa —
// ten określa ANONYMOUS_START_LOCALE niżej.
export const DEFAULT_LOCALE = "pl";

// [fix/first-visit-en] Język startowy strony dla gościa, u którego nie ma ani
// poprawnie zapamiętanego wyboru, ani obsługiwanego języka przeglądarki —
// czyli w praktyce dla firmy zagranicznej przy pierwszym kontakcie.
// Celowo osobna stała: zmiana DEFAULT_LOCALE przestawiłaby też normalizację
// profili i zapisów.
export const ANONYMOUS_START_LOCALE = "en";

// Klucz localStorage dla zapamiętania wyboru przed loginem
// (po loginie używamy profiles.locale i sync'ujemy localStorage do profilu).
export const LOCALE_STORAGE_KEY = "fm_locale";

// [Krok 3b] Flaga "pending sync" — ustawiana gdy niezalogowany user zmienia
// język. Po zalogowaniu AuthProvider sprawdza tę flagę i jeśli istnieje,
// nadpisuje profile.locale wartością z localStorage (zamiast czytać z DB).
// Bez tego scenariusz "wybieram EN przed loginem → loguję → DB ma pl → wracam na PL"
// łamałby intencję usera.
export const LOCALE_PENDING_SYNC_KEY = "fm_locale_pending_sync";

/**
 * Sprowadza dowolny input (z DB, localStorage, navigator.language)
 * do jednego z SUPPORTED_LOCALES albo DEFAULT_LOCALE.
 *
 * Obsługuje wariacje:
 *   "PL" → "pl"
 *   "en-US" → "en"
 *   "pl-PL" → "pl"
 *   null / undefined / "" → DEFAULT_LOCALE
 *   "de" (nie obsługiwany jeszcze) → DEFAULT_LOCALE
 *
 * @param {any} input — może być string, null, undefined
 * @returns {string} — gwarantowany element SUPPORTED_LOCALES
 */
export function normalizeLocale(input) {
  if (!input) return DEFAULT_LOCALE;
  const raw = String(input).trim().toLowerCase();
  if (!raw) return DEFAULT_LOCALE;
  // Wyciągnij sam kod języka z "en-US", "pl-PL", "en_GB" itp.
  const lang = raw.split(/[-_]/)[0];
  if (SUPPORTED_LOCALES.includes(lang)) return lang;
  return DEFAULT_LOCALE;
}

/**
 * [fix/first-visit-en] Ścisłe rozpoznanie obsługiwanego języka — BEZ domyślnej
 * wartości. W odróżnieniu od normalizeLocale() nie zamienia śmieci na 'pl':
 *   "pl" / "PL" / "pl-PL" → "pl"
 *   "en" / "en-US"        → "en"
 *   null / "" / "de" / "null" / cokolwiek innego → null
 *
 * @param {any} input
 * @returns {string|null} — element SUPPORTED_LOCALES albo null
 */
export function parseSupportedLocale(input) {
  if (typeof input !== "string") return null;
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  const lang = raw.split(/[-_]/)[0];
  return SUPPORTED_LOCALES.includes(lang) ? lang : null;
}

/**
 * Język startowy strony przed zalogowaniem:
 *   1. poprawny zapamiętany 'fm_locale' → ten język,
 *   2. język przeglądarki (navigator.language), jeśli obsługiwany:
 *      polska → 'pl', angielska → 'en',
 *   3. w każdym innym przypadku → ANONYMOUS_START_LOCALE ('en').
 *
 * Pusta albo uszkodzona wartość 'fm_locale' i niedostępna pamięć przeglądarki
 * są traktowane jak brak zapamiętanego wyboru — decyduje krok 2, potem 3.
 *
 * Funkcja tylko CZYTA — niczego nie zapisuje i nie ustawia pending sync.
 * Wywoływana raz przy inicjalizacji i18n (src/i18n/index.js).
 * Po zalogowaniu AuthProvider nadpisuje wynik językiem z profilu.
 *
 * @returns {string} — gwarantowany element SUPPORTED_LOCALES
 */
export function detectInitialLocale() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const remembered = parseSupportedLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
      if (remembered) return remembered;
    }
  } catch (e) {
    // pamięć przeglądarki wyłączona / niedostępna — start jak przy pierwszej wizycie
  }

  try {
    if (typeof navigator !== "undefined") {
      const fromBrowser = parseSupportedLocale(navigator.language);
      if (fromBrowser) return fromBrowser;
    }
  } catch (e) {
    // brak dostępu do języka przeglądarki — jak przy języku nieobsługiwanym
  }

  return ANONYMOUS_START_LOCALE;
}

/**
 * Zapisz wybór języka do localStorage. Wywoływane:
 *   - po zalogowaniu (sync z profile.locale, żeby po wylogowaniu nadal pamiętać)
 *   - po manualnej zmianie przez LanguageSwitcher (Krok 3)
 *
 * @param {string} locale — będzie znormalizowane do SUPPORTED_LOCALES
 */
export function persistLocale(locale) {
  const normalized = normalizeLocale(locale);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
    }
  } catch (e) {
    // ignore
  }
}

/**
 * [Krok 3b] Oznacza wybór języka jako "pending sync" — wywoływane gdy
 * NIEZALOGOWANY user zmienia język przez LanguageSwitcher. Po zalogowaniu
 * AuthProvider sprawdzi tę flagę i UPDATE'uje profile.locale wartością
 * z localStorage zamiast czytać z DB.
 *
 * Zapisuje zarówno locale (do fm_locale) jak i flagę (fm_locale_pending_sync=1).
 *
 * @param {string} locale
 */
export function markLocaleForSync(locale) {
  persistLocale(locale);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(LOCALE_PENDING_SYNC_KEY, "1");
    }
  } catch (e) {
    // ignore
  }
}

/**
 * [Krok 3c] Tylko ODCZYT pending sync — bez side-effect.
 *
 * Zmiana względem Kroku 3b: poprzednia wersja (consumePendingLocaleSync)
 * kasowała flagę od razu przy odczycie. Jeśli następujący po niej DB update
 * profile.locale padał (RLS, network, race), flaga znikała mimo że sync
 * nie został wykonany — przy kolejnym loginie DB wygrywała i cofała wybór.
 *
 * Teraz: AuthProvider tylko CZYTA wartość, a clearPendingLocaleSync() woła
 * dopiero gdy DB update zakończy się sukcesem (albo gdy pending już === DB).
 * Jeśli DB update padnie, flaga zostaje i sync zostanie ponowiony przy
 * kolejnym loginie.
 *
 * @returns {string|null} locale do synchronizacji albo null gdy brak pending
 */
export function readPendingLocaleSync() {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const pending = window.localStorage.getItem(LOCALE_PENDING_SYNC_KEY);
    if (!pending) return null;
    return normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch (e) {
    return null;
  }
}

/**
 * [Krok 3b] Czyści pending sync flag bez konsumowania wartości.
 *
 * Wywoływane:
 *   - przez AuthProvider PO udanym DB update profile.locale,
 *   - przez AuthProvider gdy pending locale już === db locale (nic do robienia),
 *   - przez LanguageSwitcher (defensywnie) gdy zalogowany user właśnie zsyncował
 *     język do DB.
 *
 * Jeśli DB update PADł — NIE wołamy clearPendingLocaleSync. Flaga zostaje
 * w localStorage i przy kolejnym loginie sync zostanie ponowiony.
 */
export function clearPendingLocaleSync() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(LOCALE_PENDING_SYNC_KEY);
    }
  } catch (e) {
    // ignore
  }
}
