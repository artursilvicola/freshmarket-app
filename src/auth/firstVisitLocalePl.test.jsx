import React from "react";
import { create, act } from "react-test-renderer";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// [fix/first-visit-en] Gość z POLSKĄ przeglądarką — bez zmian względem poprzedniej wersji:
// strona startuje po polsku, start niczego nie zapisuje, ręczny wybór EN zostaje,
// a po zalogowaniu wygrywa język profilu. Na PRAWDZIWYM i18next, przełączniku języka
// i AuthProviderze (podstawiona jest tylko baza Supabase i pamięć przeglądarki).
// Firma zagraniczna (angielski przy pierwszym kontakcie): src/auth/firstVisitLocale.test.jsx.

const h = vi.hoisted(() => ({ session: null, profile: null, updates: [], selects: 0 }));

vi.mock("../lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: h.session } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    from: (table) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => { h.selects += 1; return { data: h.profile, error: null }; } }) }),
      update: (patch) => ({
        eq: (col, id) => { h.updates.push({ table, patch, col, id }); return Promise.resolve({ error: null }); },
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
  // Nowy gość z Polski: pusta pamięć, przeglądarka po polsku. Dopiero teraz ładujemy aplikację.
  vi.stubGlobal("window", { localStorage: storage });
  vi.stubGlobal("navigator", { language: "pl-PL", languages: ["pl-PL", "pl", "en-US", "en"] });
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

beforeEach(async () => {
  store.clear();
  storage.getItem.mockClear(); storage.setItem.mockClear(); storage.removeItem.mockClear();
  h.session = null; h.profile = null; h.updates.length = 0; h.selects = 0;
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

describe("pierwsza wizyta z polską przeglądarką — jak dotąd po polsku", () => {
  it("pusta pamięć → strona startuje po polsku", () => {
    expect(startLanguage).toBe("pl");
    expect(i18n.t("login.sign_in_button", { ns: "auth" })).toBe("Zaloguj się");
  });

  it("samo uruchomienie niczego nie zapisuje w pamięci przeglądarki", () => {
    expect(startWrites).toBe(0);
    expect(startStore).toEqual({});
  });

  it("przełącznik pokazuje aktywny PL; klik w aktywny PL nic nie zapisuje", async () => {
    const sw = mountSwitcher();
    expect(sw.pressed("Polski")).toBe(true);
    expect(sw.pressed("English")).toBe(false);
    await sw.click("Polski");
    expect(i18n.language).toBe("pl");
    expect(dump()).toEqual({});
  });

  it("klik EN: strona po angielsku, wybór zapamiętany, po odświeżeniu nadal angielski mimo polskiej przeglądarki", async () => {
    const sw = mountSwitcher();
    await sw.click("English");
    expect(i18n.language).toBe("en");
    expect(i18n.t("login.sign_in_button", { ns: "auth" })).toBe("Sign in");
    expect(dump()).toEqual({ [KEY]: "en", [PENDING]: "1" });
    expect(locale.detectInitialLocale()).toBe("en");
    expect(h.updates).toEqual([]);
  });
});

describe("logowanie po pierwszej wizycie z polską przeglądarką — profil bez zmian", () => {
  it("profil angielski: po zalogowaniu strona po angielsku, zero zapisów do profilu", async () => {
    expect(i18n.language).toBe("pl");
    const auth = await login(supplier({ locale: "en" }));
    expect(i18n.language).toBe("en");
    expect(auth().profile.locale).toBe("en");
    expect(h.updates).toEqual([]);
    expect(dump()).toEqual({ [KEY]: "en" });
    expect(locale.readPendingLocaleSync()).toBeNull();
    // Kolejna wizyta po wylogowaniu: język z profilu, nie z przeglądarki.
    expect(locale.detectInitialLocale()).toBe("en");
  });

  it("profil polski: zostaje polski, zero zapisów do profilu", async () => {
    const auth = await login(supplier({ locale: "pl" }));
    expect(i18n.language).toBe("pl");
    expect(auth().profile.locale).toBe("pl");
    expect(h.updates).toEqual([]);
    expect(dump()).toEqual({ [KEY]: "pl" });
  });
});
