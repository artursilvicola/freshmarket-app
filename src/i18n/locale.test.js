import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// [fix/first-visit-en] Język startowy strony przed zalogowaniem:
//   - poprawny zapamiętany wybór (fm_locale) → ten język,
//   - bez zapamiętanego wyboru decyduje przeglądarka: polska → polski, angielska → angielski
//     (jak dotąd), a KAŻDA INNA → angielski (poprzednio polski — to jest ta poprawka),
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
function browser({ stored, language = "de-DE", languages } = {}) {
  const storage = makeStorage(stored === undefined ? {} : { [LOCALE_STORAGE_KEY]: stored });
  vi.stubGlobal("window", { localStorage: storage });
  vi.stubGlobal("navigator", { language, languages: languages || (language ? [language] : []) });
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

describe("detectInitialLocale — pierwsza wizyta wg przeglądarki: polska → pl, każda inna → en", () => {
  it.each([
    ["pl-PL", "pl"], ["pl", "pl"], ["PL", "pl"], ["pl_PL", "pl"],
    ["en-US", "en"], ["en-GB", "en"], ["en", "en"],
    ["de-DE", "en"], ["de", "en"], ["uk-UA", "en"], ["ro-RO", "en"], ["hu-HU", "en"], ["ru-RU", "en"],
    ["fr", "en"], ["es-ES", "en"], ["it-IT", "en"], ["nl-NL", "en"], ["tr-TR", "en"], ["zh-CN", "en"],
    ["", "en"], [undefined, "en"], [null, "en"], ["plk", "en"], ["polski", "en"],
  ])("pusta pamięć, przeglądarka %j → %j", (language, expected) => {
    browser({ language });
    expect(detectInitialLocale()).toBe(expected);
  });

  it("firma zagraniczna z przeglądarką w języku nieobsługiwanym NIE dostaje już polskiego (poprzednio DEFAULT_LOCALE)", () => {
    browser({ language: "de-DE" });
    expect(detectInitialLocale()).toBe("en");
    expect(normalizeLocale("de-DE")).toBe("pl"); // normalizacja zapisów bez zmian — to nie ona wybiera start
  });

  it("decyduje główny język przeglądarki (navigator.language), jak dotąd — nie dalsze pozycje listy", () => {
    browser({ language: "de-DE", languages: ["de-DE", "de", "pl-PL", "pl"] });
    expect(detectInitialLocale()).toBe("en");
    browser({ language: "pl-PL", languages: ["pl-PL", "pl", "en-US", "en"] });
    expect(detectInitialLocale()).toBe("pl");
  });

  it("brak obiektu navigator → en", () => {
    vi.stubGlobal("window", { localStorage: makeStorage() });
    vi.stubGlobal("navigator", undefined);
    expect(detectInitialLocale()).toBe("en");
  });

  it("odczyt języka przeglądarki rzuca wyjątek → en", () => {
    vi.stubGlobal("window", { localStorage: makeStorage() });
    const nav = {};
    Object.defineProperty(nav, "language", { get() { throw new Error("blocked"); } });
    vi.stubGlobal("navigator", nav);
    expect(detectInitialLocale()).toBe("en");
  });
});

describe("detectInitialLocale — zapamiętany wybór ma pierwszeństwo przed przeglądarką", () => {
  it.each([
    ["pl", "en-US", "pl"],
    ["pl", "de-DE", "pl"],
    ["pl", "pl-PL", "pl"],
    ["en", "pl-PL", "en"],
    ["en", "en-US", "en"],
    ["en", "de-DE", "en"],
    ["PL", "en-US", "pl"],
    ["en-US", "pl-PL", "en"],
  ])("zapisane %j, przeglądarka %j → %j", (stored, language, expected) => {
    browser({ stored, language });
    expect(detectInitialLocale()).toBe(expected);
  });

  it("przy poprawnym zapamiętanym wyborze język przeglądarki nie jest w ogóle czytany", () => {
    vi.stubGlobal("window", { localStorage: makeStorage({ [LOCALE_STORAGE_KEY]: "en" }) });
    const nav = {};
    const read = vi.fn(() => "pl-PL");
    Object.defineProperty(nav, "language", { get: read });
    vi.stubGlobal("navigator", nav);
    expect(detectInitialLocale()).toBe("en");
    expect(read).not.toHaveBeenCalled();
  });
});

describe("detectInitialLocale — uszkodzona albo niedostępna pamięć: decyduje przeglądarka", () => {
  const BAD = [[""], ["   "], ["de"], ["de-DE"], ["null"], ["undefined"], ["[object Object]"], ["1"], ["polski"], ["{\"lang\":\"pl\"}"]];

  it.each(BAD)("zapisane %j, przeglądarka polska → pl", (stored) => {
    browser({ stored, language: "pl-PL" });
    expect(detectInitialLocale()).toBe("pl");
  });

  it.each(BAD)("zapisane %j, przeglądarka niemiecka → en (poprzednio pl)", (stored) => {
    browser({ stored, language: "de-DE" });
    expect(detectInitialLocale()).toBe("en");
  });

  it.each(BAD)("zapisane %j, przeglądarka angielska → en", (stored) => {
    browser({ stored, language: "en-US" });
    expect(detectInitialLocale()).toBe("en");
  });

  it.each([["pl-PL", "pl"], ["de-DE", "en"], ["en-US", "en"]])("odczyt z pamięci rzuca wyjątek, przeglądarka %j → %j", (language, expected) => {
    const storage = makeStorage({ [LOCALE_STORAGE_KEY]: language === "pl-PL" ? "en" : "pl" });
    storage.getItem = vi.fn(() => { throw new Error("SecurityError"); });
    vi.stubGlobal("window", { localStorage: storage });
    vi.stubGlobal("navigator", { language });
    expect(detectInitialLocale()).toBe(expected);
  });

  it.each([["pl-PL", "pl"], ["de-DE", "en"]])("sam dostęp do window.localStorage rzuca wyjątek (zablokowane dane witryn), przeglądarka %j → %j", (language, expected) => {
    const win = {};
    Object.defineProperty(win, "localStorage", { get() { throw new Error("SecurityError"); } });
    vi.stubGlobal("window", win);
    vi.stubGlobal("navigator", { language });
    expect(detectInitialLocale()).toBe(expected);
  });

  it.each([["pl-PL", "pl"], ["de-DE", "en"]])("brak localStorage, przeglądarka %j → %j", (language, expected) => {
    vi.stubGlobal("window", { localStorage: null });
    vi.stubGlobal("navigator", { language });
    expect(detectInitialLocale()).toBe(expected);
  });

  it.each([["pl-PL", "pl"], ["de-DE", "en"]])("brak window, przeglądarka %j → %j", (language, expected) => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("navigator", { language });
    expect(detectInitialLocale()).toBe(expected);
  });

  it("brak window i brak navigator (uruchomienie poza przeglądarką) → en", () => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("navigator", undefined);
    expect(detectInitialLocale()).toBe("en");
  });
});

describe("język startowy to nie jest zapisany wybór", () => {
  it.each([["pl-PL", "pl"], ["de-DE", "en"], ["en-US", "en"]])("przeglądarka %j: start %j, nic nie zapisane, brak pending sync", (language, expected) => {
    const storage = browser({ language });
    expect(detectInitialLocale()).toBe(expected);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.dump()).toEqual({});
    expect(readPendingLocaleSync()).toBeNull();
  });

  it("uszkodzonej wartości nie poprawia ani nie kasuje", () => {
    const storage = browser({ stored: "de", language: "de-DE" });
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
    const storage = browser({ language: "pl-PL" });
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

  it("pierwsza wizyta, przeglądarka polska → lng pl (jak dotąd), nic nie zapisane", async () => {
    const storage = browser({ language: "pl-PL" });
    const opts = await startApp();
    expect(opts.lng).toBe("pl");
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.dump()).toEqual({});
  });

  it("pierwsza wizyta, przeglądarka angielska → lng en (jak dotąd)", async () => {
    browser({ language: "en-US" });
    expect((await startApp()).lng).toBe("en");
  });

  it.each([["de-DE"], ["uk-UA"], ["ro-RO"], ["hu-HU"], ["fr-FR"]])("pierwsza wizyta, przeglądarka %j → lng en (poprzednio pl), nic nie zapisane", async (language) => {
    const storage = browser({ language });
    expect((await startApp()).lng).toBe("en");
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.dump()).toEqual({});
  });

  it("zapamiętany polski → lng pl, także przy niemieckiej przeglądarce", async () => {
    const storage = browser({ stored: "pl", language: "de-DE" });
    expect((await startApp()).lng).toBe("pl");
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("zapamiętany angielski → lng en, także przy polskiej przeglądarce", async () => {
    browser({ stored: "en", language: "pl-PL" });
    expect((await startApp()).lng).toBe("en");
  });

  it("uszkodzona wartość w pamięci: polska przeglądarka → lng pl, niemiecka → lng en", async () => {
    browser({ stored: "de", language: "pl-PL" });
    expect((await startApp()).lng).toBe("pl");
    browser({ stored: "de", language: "de-DE" });
    expect((await startApp()).lng).toBe("en");
  });

  it("pamięć przeglądarki niedostępna: polska przeglądarka → lng pl, niemiecka → lng en", async () => {
    for (const [language, expected] of [["pl-PL", "pl"], ["de-DE", "en"]]) {
      const win = {};
      Object.defineProperty(win, "localStorage", { get() { throw new Error("SecurityError"); } });
      vi.stubGlobal("window", win);
      vi.stubGlobal("navigator", { language });
      expect((await startApp()).lng).toBe(expected);
    }
  });

  it("brakujące tłumaczenia nadal nie są maskowane drugim językiem (fallbackLng bez zmian)", async () => {
    browser({ language: "pl-PL" });
    const opts = await startApp();
    expect(opts.fallbackLng).toBe(false);
    expect(Object.keys(opts.resources).sort()).toEqual(["en", "pl"]);
  });
});
