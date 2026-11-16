import React from "react";
import { create, act } from "react-test-renderer";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// [fix/first-visit-en] Pierwszy kontakt firmy ZAGRANICZNEJ (przeglądarka w języku
// nieobsługiwanym, tu: niemiecka) — na PRAWDZIWYM i18next, przełączniku języka
// i AuthProviderze (podstawiona jest tylko baza Supabase i pamięć przeglądarki):
//   - nowy gość widzi angielski (poprzednio polski), a start niczego nie zapisuje,
//   - ręczny wybór PL/EN zostaje po odświeżeniu,
//   - po zalogowaniu wygrywa język zapisany w profilu, a sam start po angielsku
//     NIE nadpisuje profilu (brak zapisu do profiles, brak pending sync),
//   - ręczny wybór przed logowaniem nadal synchronizuje się z profilem jak dotąd.
// Gość z polską przeglądarką (polski jak dotąd): src/auth/firstVisitLocalePl.test.jsx.

const h = vi.hoisted(() => ({ session: null, profile: null, updates: [], updateError: null, selects: 0 }));

vi.mock("../lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: h.session } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    from: (table) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => { h.selects += 1; return { data: h.profile, error: null }; } }) }),
      update: (patch) => ({
        eq: (col, id) => { h.updates.push({ table, patch, col, id }); return Promise.resolve({ error: h.updateError }); },
      }),
    }),
  },
}));

const KEY = "fm_locale";
const PENDING = "fm_locale_pending_sync";

const store = new Map();
const storage = {
  getItem: vi.fn((k) => (store.has(k) ? store.get(k) : null)),
  setItem: vi.fn((k, v) => { store.set(k, String(v)); }),
  removeItem: vi.fn((k) => { store.delete(k); }),
};
const dump = () => Object.fromEntries(store);

let i18n, locale, LanguageSwitcher, AuthProvider, useAuth;
let startLanguage, startWrites, startStore;
let tree = null;

const flush = async () => { for (let i = 0; i < 8; i += 1) { await act(async () => { await Promise.resolve(); }); } };

beforeAll(async () => {
  // Nowy gość z zagranicy: pusta pamięć, przeglądarka i system po niemiecku. Dopiero teraz ładujemy aplikację.
  vi.stubGlobal("window", { localStorage: storage });
  vi.stubGlobal("navigator", { language: "de-DE", languages: ["de-DE", "de"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
  i18n = (await import("../i18n")).default;
  locale = await import("../i18n/locale");
  LanguageSwitcher = (await import("../components/LanguageSwitcher")).default;
  ({ AuthProvider, useAuth } = await import("./AuthProvider"));
  startLanguage = i18n.language;
  startWrites = storage.setItem.mock.calls.length + storage.removeItem.mock.calls.length;
  startStore = dump();
});

afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Stan "pierwsza wizyta": pusta pamięć, strona po angielsku, nikt nie jest zalogowany. */
beforeEach(async () => {
  store.clear();
  storage.getItem.mockClear(); storage.setItem.mockClear(); storage.removeItem.mockClear();
  h.session = null; h.profile = null; h.updates.length = 0; h.updateError = null; h.selects = 0;
  await i18n.changeLanguage(locale.detectInitialLocale());
});

afterEach(() => { if (tree) act(() => { tree.unmount(); }); tree = null; });

function mountSwitcher(variant = "auth-light") {
  act(() => { tree = create(<LanguageSwitcher variant={variant} />); });
  const button = (label) => tree.root.find((n) => n.type === "button" && n.props["aria-label"] === label);
  return {
    click: async (label) => { await act(async () => { await button(label).props.onClick(); }); await flush(); },
    pressed: (label) => button(label).props["aria-pressed"],
  };
}

function Probe({ onAuth }) { onAuth(useAuth()); return null; }

async function login(profile) {
  h.session = { user: { id: profile.id } };
  h.profile = profile;
  let auth = null;
  act(() => { tree = create(<AuthProvider><Probe onAuth={(a) => { auth = a; }} /></AuthProvider>); });
  await flush();
  expect(h.selects).toBeGreaterThan(0);
  expect(auth.loading).toBe(false);
  return () => auth;
}

const supplier = (over = {}) => ({
  id: "u-1", role: "supplier", company_id: "c-1", locale: "pl",
  company: { id: "c-1", name: "Firma Testowa", country: "PL", legacy_fm_id: null, legacy_supplier_id: "sup-1", pkg_plan: null, logo_url: null },
  retailer: null,
  ...over,
});
const localeUpdates = () => h.updates.filter((u) => u.table === "profiles" && "locale" in u.patch);

describe("pierwsza wizyta firmy zagranicznej — prawdziwe uruchomienie i18n", () => {
  it("niemiecka przeglądarka, pusta pamięć → strona startuje po angielsku (poprzednio po polsku)", () => {
    expect(startLanguage).toBe("en");
  });

  it("samo uruchomienie niczego nie zapisuje w pamięci przeglądarki", () => {
    expect(startWrites).toBe(0);
    expect(startStore).toEqual({});
  });

  it("teksty strony logowania są po angielsku", () => {
    expect(i18n.language).toBe("en");
    expect(i18n.t("login.sign_in_button", { ns: "auth" })).toBe("Sign in");
  });
});

describe("przełącznik języka u niezalogowanego gościa", () => {
  it("klik PL: strona po polsku, wybór zapamiętany, po odświeżeniu nadal polski", async () => {
    const sw = mountSwitcher();
    expect(sw.pressed("English")).toBe(true);
    expect(sw.pressed("Polski")).toBe(false);

    await sw.click("Polski");

    expect(i18n.language).toBe("pl");
    expect(i18n.t("login.sign_in_button", { ns: "auth" })).toBe("Zaloguj się");
    expect(sw.pressed("Polski")).toBe(true);
    expect(dump()).toEqual({ [KEY]: "pl", [PENDING]: "1" });
    // "Odświeżenie": aplikacja przy starcie pyta detectInitialLocale().
    expect(locale.detectInitialLocale()).toBe("pl");
    expect(h.updates).toEqual([]);
  });

  it("klik PL, potem EN: wybór EN też zostaje po odświeżeniu", async () => {
    const sw = mountSwitcher();
    await sw.click("Polski");
    await sw.click("English");
    expect(i18n.language).toBe("en");
    expect(dump()).toEqual({ [KEY]: "en", [PENDING]: "1" });
    expect(locale.detectInitialLocale()).toBe("en");
  });

  it("klik w już aktywny EN przy pierwszej wizycie nic nie zapisuje", async () => {
    const sw = mountSwitcher();
    await sw.click("English");
    expect(i18n.language).toBe("en");
    expect(dump()).toEqual({});
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it("wariant przełącznika z pozostałych stron (rejestracja, reset hasła) działa tak samo", async () => {
    act(() => { tree = create(<LanguageSwitcher variant="auth" />); });
    const pl = tree.root.find((n) => n.type === "button" && n.props.children === "Polski");
    await act(async () => { await pl.props.onClick(); });
    await flush();
    expect(i18n.language).toBe("pl");
    expect(dump()).toEqual({ [KEY]: "pl", [PENDING]: "1" });
  });
});

describe("logowanie po pierwszej wizycie — profil bez zmian", () => {
  it("profil polski: po zalogowaniu strona po polsku, zero zapisów do profilu", async () => {
    expect(i18n.language).toBe("en");
    const auth = await login(supplier({ locale: "pl" }));

    expect(i18n.language).toBe("pl");
    expect(auth().profile.locale).toBe("pl");
    expect(localeUpdates()).toEqual([]);
    expect(h.updates).toEqual([]);
    expect(dump()).toEqual({ [KEY]: "pl" });
    expect(locale.readPendingLocaleSync()).toBeNull();
    // Kolejna wizyta po wylogowaniu: język z profilu, nie angielski.
    expect(locale.detectInitialLocale()).toBe("pl");
  });

  it("profil angielski: zostaje angielski, zero zapisów do profilu", async () => {
    const auth = await login(supplier({ locale: "en" }));
    expect(i18n.language).toBe("en");
    expect(auth().profile.locale).toBe("en");
    expect(h.updates).toEqual([]);
    expect(dump()).toEqual({ [KEY]: "en" });
  });

  it("profil bez zapisanego języka: domyślnie polski jak dotąd (DEFAULT_LOCALE), bez zapisu do profilu", async () => {
    const auth = await login(supplier({ locale: null }));
    expect(i18n.language).toBe("pl");
    expect(auth().profile.locale).toBeNull();
    expect(h.updates).toEqual([]);
    expect(dump()).toEqual({ [KEY]: "pl" });
  });

  it("kupiec z profilem polskim wchodzący pierwszy raz na nowym urządzeniu: polski, profil nietknięty", async () => {
    const buyer = { id: "u-2", role: "buyer", company_id: null, retailer_id: 7, locale: "pl", company: null, retailer: { id: 7, name: "Sieć Testowa", country: "PL", logo_url: null } };
    const auth = await login(buyer);
    expect(i18n.language).toBe("pl");
    expect(auth().role).toBe("buyer");
    expect(h.updates).toEqual([]);
    expect(locale.readPendingLocaleSync()).toBeNull();
  });
});

describe("ręczny wybór przed logowaniem nadal synchronizuje się z profilem", () => {
  it("gość klika PL, profil ma EN → profil dostaje PL, flaga synchronizacji znika", async () => {
    const sw = mountSwitcher();
    await sw.click("Polski");
    act(() => { tree.unmount(); }); tree = null;

    const auth = await login(supplier({ locale: "en" }));

    expect(i18n.language).toBe("pl");
    expect(localeUpdates()).toEqual([{ table: "profiles", patch: { locale: "pl" }, col: "id", id: "u-1" }]);
    expect(auth().profile.locale).toBe("pl");
    expect(dump()).toEqual({ [KEY]: "pl" });
  });

  it("gość klika PL, potem EN, profil ma PL → profil dostaje EN (świadomy wybór, nie start strony)", async () => {
    const sw = mountSwitcher();
    await sw.click("Polski");
    await sw.click("English");
    act(() => { tree.unmount(); }); tree = null;

    await login(supplier({ locale: "pl" }));

    expect(i18n.language).toBe("en");
    expect(localeUpdates()).toEqual([{ table: "profiles", patch: { locale: "en" }, col: "id", id: "u-1" }]);
    expect(dump()).toEqual({ [KEY]: "en" });
  });

  it("gość klika PL, profil ma już PL → bez zapisu do profilu, flaga znika", async () => {
    const sw = mountSwitcher();
    await sw.click("Polski");
    act(() => { tree.unmount(); }); tree = null;

    await login(supplier({ locale: "pl" }));

    expect(i18n.language).toBe("pl");
    expect(h.updates).toEqual([]);
    expect(dump()).toEqual({ [KEY]: "pl" });
  });

  it("zapis do profilu się nie udał → wybór zostaje na ekranie i czeka na ponowienie", async () => {
    const sw = mountSwitcher();
    await sw.click("Polski");
    act(() => { tree.unmount(); }); tree = null;
    h.updateError = { message: "RLS" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await login(supplier({ locale: "en" }));

    expect(i18n.language).toBe("pl");
    expect(localeUpdates()).toHaveLength(1);
    expect(dump()).toEqual({ [KEY]: "pl", [PENDING]: "1" });
    warn.mockRestore();
  });
});

describe("zalogowany użytkownik zmienia język przełącznikiem — bez zmian", () => {
  it("zapis do profilu i pamięci, bez flagi synchronizacji", async () => {
    await login(supplier({ locale: "pl" }));
    act(() => { tree.unmount(); }); tree = null;
    h.updates.length = 0;

    const sw = mountSwitcher("panel");
    await sw.click("English");

    expect(i18n.language).toBe("en");
    expect(localeUpdates()).toEqual([{ table: "profiles", patch: { locale: "en" }, col: "id", id: "u-1" }]);
    expect(dump()).toEqual({ [KEY]: "en" });
  });
});
