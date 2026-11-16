import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// [fix/first-visit-en] Język startowy strony przed zalogowaniem:
//   - brak poprawnie zapamiętanego wyboru → angielski, bez względu na język przeglądarki,
//   - poprawny zapamiętany wybór (fm_locale) → ten język,
//   - sam start niczego nie zapisuje (ani fm_locale, ani pending sync).
// Tu sprawdzamy funkcje z locale.js oraz to, że src/i18n/index.js uruchamia i18next
// dokładnie z tym językiem. Zachowanie na prawdziwym i18next, przełączniku i logowaniu:
// src/auth/firstVisitLocale.test.jsx.

const h = vi.hoisted(() => ({ init: [] }));

// i18next jest jednym obiektem na cały plik testowy, więc do sprawdzenia kolejnych
// "pierwszych uruchomień" strony podstawiamy atrapę, która tylko zapisuje opcje init().
vi.mock("i18next", () => {
  const inst = {
    use: () => inst,
    init: (opts) => { h.init.push(opts); inst.language = opts.lng; return Promise.resolve(); },
  };
  return { default: inst };
});
vi.mock("react-i18next", () => ({ initReactI18next: { type: "3rdParty", init() {} } }));

import {
  ANONYMOUS_START_LOCALE,
  DEFAULT_LOCALE,
  LOCALE_PENDING_SYNC_KEY,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  detectInitialLocale,
  markLocaleForSync,
  normalizeLocale,
  parseSupportedLocale,
  persistLocale,
  readPendingLocaleSync,
} from "./locale";

function makeStorage(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    getItem: vi.fn((k) => (m.has(k) ? m.get(k) : null)),
    setItem: vi.fn((k, v) => { m.set(k, String(v)); }),
    removeItem: vi.fn((k) => { m.delete(k); }),
    dump: () => Object.fromEntries(m),
  };
}

/** Podstawia pamięć przeglądarki i język przeglądarki. */
function browser({ stored, language = "pl-PL", languages } = {}) {
  const storage = makeStorage(stored === undefined ? {} : { [LOCALE_STORAGE_KEY]: stored });
  vi.stubGlobal("window", { localStorage: storage });
  vi.stubGlobal("navigator", { language, languages: languages || [language] });
  return storage;
}

beforeEach(() => { h.init.length = 0; });
afterEach(() => { vi.unstubAllGlobals(); });

describe("stałe — start strony a normalizacja zapisów", () => {
  it("język startowy gościa to angielski, a domyślny przy normalizacji zapisów zostaje polski", () => {
    expect(ANONYMOUS_START_LOCALE).toBe("en");
    expect(DEFAULT_LOCALE).toBe("pl");
    expect(SUPPORTED_LOCALES).toEqual(["pl", "en"]);
    expect(LOCALE_STORAGE_KEY).toBe("fm_locale");
    expect(LOCALE_PENDING_SYNC_KEY).toBe("fm_locale_pending_sync");
  });

  it("normalizeLocale bez zmian: pusta albo nieobsługiwana wartość profilu → pl", () => {
    expect(normalizeLocale(null)).toBe("pl");
    expect(normalizeLocale(undefined)).toBe("pl");
    expect(normalizeLocale("")).toBe("pl");
    expect(normalizeLocale("de")).toBe("pl");
    expect(normalizeLocale("PL")).toBe("pl");
    expect(normalizeLocale("pl-PL")).toBe("pl");
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("en")).toBe("en");
  });
});

describe("parseSupportedLocale — ścisłe rozpoznanie, bez wartości domyślnej", () => {
  it.each([
    ["pl", "pl"], ["en", "en"], ["PL", "pl"], ["EN", "en"],
    ["pl-PL", "pl"], ["en-US", "en"], ["en_GB", "en"], ["  en  ", "en"],
  ])("%j → %j", (input, expected) => { expect(parseSupportedLocale(input)).toBe(expected); });

  it.each([
    [null], [undefined], [""], ["   "], ["de"], ["de-DE"], ["uk"], ["null"], ["undefined"],
    ["[object Object]"], ["1"], ["polski"], ["english"], ["{\"lang\":\"pl\"}"], [0], [1], [true], [{}], [["pl"]],
  ])("%j → null", (input) => { expect(parseSupportedLocale(input)).toBeNull(); });
});

describe("detectInitialLocale — pierwsza wizyta zawsze po angielsku", () => {
  it.each([
    ["pl-PL"], ["pl"], ["en-US"], ["en-GB"], ["de-DE"], ["uk-UA"], ["fr"], [""], [undefined],
  ])("pusta pamięć, przeglądarka %j → en", (language) => {
    browser({ language });
    expect(detectInitialLocale()).toBe("en");
  });

  it("lista języków przeglądarki z polskim na pierwszym miejscu też nie ma znaczenia", () => {
    browser({ language: "pl-PL", languages: ["pl-PL", "pl", "en-US", "en"] });
    expect(detectInitialLocale()).toBe("en");
  });

  it("nie czyta języka przeglądarki w ogóle", () => {
    const storage = makeStorage();
    vi.stubGlobal("window", { localStorage: storage });
    const nav = {};
    const read = vi.fn(() => "pl-PL");
    Object.defineProperty(nav, "language", { get: read });
    Object.defineProperty(nav, "languages", { get: read });
    vi.stubGlobal("navigator", nav);
    expect(detectInitialLocale()).toBe("en");
    expect(read).not.toHaveBeenCalled();
  });
});

describe("detectInitialLocale — zapamiętany wybór ma pierwszeństwo", () => {
  it.each([
    ["pl", "en-US", "pl"],
    ["pl", "pl-PL", "pl"],
    ["en", "pl-PL", "en"],
    ["en", "en-US", "en"],
    ["PL", "en-US", "pl"],
    ["en-US", "pl-PL", "en"],
  ])("zapisane %j, przeglądarka %j → %j", (stored, language, expected) => {
    browser({ stored, language });
    expect(detectInitialLocale()).toBe(expected);
  });
});

describe("detectInitialLocale — uszkodzona albo niedostępna pamięć → angielski", () => {
  it.each([
    [""], ["   "], ["de"], ["de-DE"], ["null"], ["undefined"], ["[object Object]"], ["1"], ["polski"], ["{\"lang\":\"pl\"}"],
  ])("zapisane %j, przeglądarka polska → en", (stored) => {
    browser({ stored, language: "pl-PL" });
    expect(detectInitialLocale()).toBe("en");
  });

  it("odczyt z pamięci rzuca wyjątek → en", () => {
    const storage = makeStorage({ [LOCALE_STORAGE_KEY]: "pl" });
    storage.getItem = vi.fn(() => { throw new Error("SecurityError"); });
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("navigator", { language: "pl-PL" });
    expect(detectInitialLocale()).toBe("en");
  });

  it("sam dostęp do window.localStorage rzuca wyjątek (zablokowane dane witryn) → en", () => {
    const win = {};
    Object.defineProperty(win, "localStorage", { get() { throw new Error("SecurityError"); } });
    vi.stubGlobal("window", win);
    vi.stubGlobal("navigator", { language: "pl-PL" });
    expect(detectInitialLocale()).toBe("en");
  });

  it("brak localStorage → en", () => {
    vi.stubGlobal("window", { localStorage: null });
    vi.stubGlobal("navigator", { language: "pl-PL" });
    expect(detectInitialLocale()).toBe("en");
  });

  it("brak window (uruchomienie poza przeglądarką) → en", () => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("navigator", { language: "pl-PL" });
    expect(detectInitialLocale()).toBe("en");
  });
});

describe("start po angielsku to nie jest zapisany wybór", () => {
  it("detectInitialLocale niczego nie zapisuje i nie ustawia pending sync", () => {
    const storage = browser({ language: "pl-PL" });
    expect(detectInitialLocale()).toBe("en");
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.dump()).toEqual({});
    expect(readPendingLocaleSync()).toBeNull();
  });

  it("uszkodzonej wartości nie poprawia ani nie kasuje", () => {
    const storage = browser({ stored: "de", language: "pl-PL" });
    expect(detectInitialLocale()).toBe("en");
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.dump()).toEqual({ [LOCALE_STORAGE_KEY]: "de" });
  });

  it("ręczny wybór PL przed logowaniem: po odświeżeniu nadal PL i czeka na synchronizację z profilem", () => {
    const storage = browser({ language: "en-US" });
    expect(detectInitialLocale()).toBe("en");
    markLocaleForSync("pl");
    expect(storage.dump()).toEqual({ [LOCALE_STORAGE_KEY]: "pl", [LOCALE_PENDING_SYNC_KEY]: "1" });
    expect(detectInitialLocale()).toBe("pl");
    expect(readPendingLocaleSync()).toBe("pl");
  });

  it("ręczny wybór EN przed logowaniem: po odświeżeniu nadal EN", () => {
    const storage = browser({ stored: "pl", language: "pl-PL" });
    expect(detectInitialLocale()).toBe("pl");
    markLocaleForSync("en");
    expect(storage.dump()).toEqual({ [LOCALE_STORAGE_KEY]: "en", [LOCALE_PENDING_SYNC_KEY]: "1" });
    expect(detectInitialLocale()).toBe("en");
  });

  it("język zapisany z profilu po logowaniu (persistLocale) obowiązuje przy kolejnej wizycie, bez pending sync", () => {
    const storage = browser({ language: "en-US" });
    persistLocale("pl");
    expect(storage.dump()).toEqual({ [LOCALE_STORAGE_KEY]: "pl" });
    expect(detectInitialLocale()).toBe("pl");
    expect(readPendingLocaleSync()).toBeNull();
  });
});

describe("src/i18n/index.js uruchamia i18next z językiem startowym", () => {
  async function startApp() {
    vi.resetModules();
    h.init.length = 0;
    await import("./index");
    expect(h.init).toHaveLength(1);
    return h.init[0];
  }

  it("pierwsza wizyta, przeglądarka polska → lng en, nic nie zapisane", async () => {
    const storage = browser({ language: "pl-PL" });
    const opts = await startApp();
    expect(opts.lng).toBe("en");
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.dump()).toEqual({});
  });

  it("pierwsza wizyta, przeglądarka angielska → lng en", async () => {
    browser({ language: "en-US" });
    expect((await startApp()).lng).toBe("en");
  });

  it("pierwsza wizyta, przeglądarka w nieobsługiwanym języku → lng en", async () => {
    browser({ language: "de-DE" });
    expect((await startApp()).lng).toBe("en");
  });

  it("zapamiętany polski → lng pl, także przy angielskiej przeglądarce", async () => {
    const storage = browser({ stored: "pl", language: "en-US" });
    expect((await startApp()).lng).toBe("pl");
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("zapamiętany angielski → lng en, także przy polskiej przeglądarce", async () => {
    browser({ stored: "en", language: "pl-PL" });
    expect((await startApp()).lng).toBe("en");
  });

  it("uszkodzona wartość w pamięci → lng en", async () => {
    browser({ stored: "de", language: "pl-PL" });
    expect((await startApp()).lng).toBe("en");
  });

  it("pamięć przeglądarki niedostępna → lng en", async () => {
    const win = {};
    Object.defineProperty(win, "localStorage", { get() { throw new Error("SecurityError"); } });
    vi.stubGlobal("window", win);
    vi.stubGlobal("navigator", { language: "pl-PL" });
    expect((await startApp()).lng).toBe("en");
  });

  it("brakujące tłumaczenia nadal nie są maskowane drugim językiem (fallbackLng bez zmian)", async () => {
    browser({ language: "pl-PL" });
    const opts = await startApp();
    expect(opts.fallbackLng).toBe(false);
    expect(Object.keys(opts.resources).sort()).toEqual(["en", "pl"]);
  });
});
