// [fix/preconnect-reservation-hold] Termin odczytu: reguła wstrzymania, zgodność z migracją i komplet tekstów.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  READ_WINDOW_DAYS, RESERVATION_HOLD_END_DAY, RESERVATION_HOLD_END_UTC, RESERVATION_HOLD_DAYS_AFTER,
  reservationHoldBoundaryDay, reservationHoldEndsAt, isReservationHoldActive,
  plainReadDeadline, readDeadline, readLastDay, readDaysLeft, readWindowProgressPct,
  isDeadlineExtendedByHold, holdTextKey,
} from "./preconnect-read-deadline.js";

const root = process.cwd();
const read = (rel) => readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");
const day = (y, m, d) => new Date(y, m - 1, d, 0, 0, 0, 0);
const ymd = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
const addDays = (dt, n) => { const x = new Date(dt); x.setDate(x.getDate() + n); return x; };

describe("stałe wstrzymania — zgodność z migracją 20261203120000", () => {
  const sql = read("supabase/migrations/20261203120000_preconnect_reservation_hold.sql");
  const body = /create or replace function public\.preconnect_reservation_hold\(\)[\s\S]*?\$\$([\s\S]*?)\$\$/.exec(sql)?.[1] || "";

  it("data i strefa w bazie = RESERVATION_HOLD_END_DAY", () => {
    const m = /timestamp '(\d{4}-\d{2}-\d{2}) 00:00:00' at time zone 'Europe\/Warsaw'/.exec(body);
    expect(m?.[1]).toBe(RESERVATION_HOLD_END_DAY);
  });
  it("dodatkowe dni w bazie = RESERVATION_HOLD_DAYS_AFTER (jedna liczba po obu stronach)", () => {
    const m = /(\d+) as days_after/.exec(body);
    expect(m).not.toBeNull();
    expect(Number(m[1])).toBe(RESERVATION_HOLD_DAYS_AFTER);
  });
  it("zatwierdzona konfiguracja (decyzja Artura 03.12.2026): dokładnie 14 dodatkowych dni, ochrona do 14.02.2027 włącznie", () => {
    expect(RESERVATION_HOLD_DAYS_AFTER).toBe(14);
    expect(Number(/(\d+) as days_after/.exec(body)?.[1])).toBe(14);
    expect(ymd(reservationHoldBoundaryDay())).toBe("2027-02-15");
    expect(ymd(readLastDay(day(2026, 12, 1)))).toBe("2027-02-14");
    expect(new Date(reservationHoldEndsAt()).toISOString()).toBe("2027-02-14T23:00:00.000Z");
  });
  it("RESERVATION_HOLD_END_UTC to północ w Warszawie tego samego dnia", () => {
    const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Warsaw", dateStyle: "short", timeStyle: "medium" }).format(new Date(RESERVATION_HOLD_END_UTC));
    expect(parts).toBe(`${RESERVATION_HOLD_END_DAY} 00:00:00`);
  });
  it("okno odczytu to 14 dni — tak jak interval w bazie", () => {
    expect(READ_WINDOW_DAYS).toBe(14);
    expect(sql).toContain("+ interval '14 days'");
  });
});

describe("termin odczytu", () => {
  const boundary = reservationHoldBoundaryDay();

  it("dzień graniczny = koniec wstrzymania + dodatkowe dni", () => {
    expect(ymd(boundary)).toBe(ymd(addDays(day(2027, 2, 1), RESERVATION_HOLD_DAYS_AFTER)));
  });
  it("mailing 01.12.2026: zwykły termin 15.12, obowiązujący — dzień graniczny wstrzymania", () => {
    const mailing = day(2026, 12, 1);
    expect(ymd(plainReadDeadline(mailing))).toBe("2026-12-15");
    expect(ymd(readDeadline(mailing))).toBe(ymd(boundary));
    expect(ymd(readLastDay(mailing))).toBe(ymd(addDays(boundary, -1)));
    expect(isDeadlineExtendedByHold(mailing)).toBe(true);
  });
  it("mailing po wstrzymaniu (02.03.2027): znowu zwykłe 14 dni", () => {
    const mailing = day(2027, 3, 2);
    expect(ymd(readDeadline(mailing))).toBe("2027-03-16");
    expect(ymd(readLastDay(mailing))).toBe("2027-03-15");
    expect(isDeadlineExtendedByHold(mailing)).toBe(false);
  });
  it("mailing tuż przed końcem: wygrywa późniejsza z dat", () => {
    const mailing = addDays(boundary, -3);
    expect(ymd(readDeadline(mailing))).toBe(ymd(addDays(mailing, 14)));
    const early = addDays(boundary, -14);
    expect(ymd(readDeadline(early))).toBe(ymd(boundary));
  });
  it("mailing zapisany z godziną liczy się od północy tego dnia", () => {
    expect(ymd(readDeadline(new Date(2027, 2, 2, 17, 45)))).toBe("2027-03-16");
  });
  it("dni do terminu liczone z dat, nigdy poniżej zera", () => {
    const mailing = day(2027, 3, 2);
    expect(readDaysLeft(mailing, day(2027, 3, 2))).toBe(14);
    expect(readDaysLeft(mailing, new Date(2027, 2, 10, 23, 59))).toBe(6);
    expect(readDaysLeft(mailing, day(2027, 3, 16))).toBe(0);
    expect(readDaysLeft(mailing, day(2027, 4, 1))).toBe(0);
    const held = day(2026, 12, 1);
    expect(readDaysLeft(held, day(2026, 12, 16))).toBe(Math.round((boundary - day(2026, 12, 16)) / 86400000));
    expect(readDaysLeft(held, day(2026, 12, 16))).toBeGreaterThan(40);
  });
  it("pasek postępu: 0–100, liczony do obowiązującego terminu", () => {
    const mailing = day(2027, 3, 2);
    expect(readWindowProgressPct(mailing, day(2027, 3, 2))).toBe(0);
    expect(readWindowProgressPct(mailing, day(2027, 3, 9))).toBe(50);
    expect(readWindowProgressPct(mailing, day(2027, 5, 1))).toBe(100);
    expect(readWindowProgressPct(mailing, day(2027, 1, 1))).toBe(0);
    expect(readWindowProgressPct(day(2026, 12, 1), day(2026, 12, 15))).toBeLessThan(30);
  });
});

describe("wariant tekstów na czas wstrzymania", () => {
  const end = reservationHoldEndsAt().getTime();
  it("do końca wstrzymania klucz „_hold”, potem zwykły", () => {
    expect(isReservationHoldActive(new Date("2026-12-03T12:00:00Z"))).toBe(true);
    expect(isReservationHoldActive(new Date(end))).toBe(true);
    expect(isReservationHoldActive(new Date(end + 1000))).toBe(false);
    expect(holdTextKey("a.b", new Date(end))).toBe("a.b_hold");
    expect(holdTextKey("a.b", new Date(end + 1000))).toBe("a.b");
  });
  it("koniec wstrzymania w UTC = stała + dodatkowe dni", () => {
    expect(end).toBe(Date.parse(RESERVATION_HOLD_END_UTC) + RESERVATION_HOLD_DAYS_AFTER * 86400000);
  });
});

describe("teksty PL/EN: każdy klucz użyty z holdTextKey ma wariant „_hold” w obu językach", () => {
  const jsx = read("src/legacy/PreconnectFM.jsx");
  const pl = JSON.parse(read("src/i18n/pl/legacy.json"));
  const en = JSON.parse(read("src/i18n/en/legacy.json"));
  const get = (obj, key) => key.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
  const keys = new Set([...jsx.matchAll(/holdTextKey\("([^"]+)"\)/g)].map((m) => m[1]));
  // klucze składane w kodzie: oś aktywności dostawcy
  keys.delete("supplier.dashboard.activity.sent.");
  for (const k of ["sub_deadline_format", "sub_planned_format", "sub_awaiting_confirmation_format"]) keys.add("supplier.dashboard.activity.sent." + k);
  const PLURAL = new Set(["admin.pipeline.track_alert_pending_html"]);
  const holdTexts = (dict, key) => PLURAL.has(key)
    ? ["one", "few", "many", "other"].map((s) => get(dict, `${key}_hold_${s}`))
    : [get(dict, `${key}_hold`)];
  const placeholders = (s) => [...String(s).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort().join(",");

  it("lista kluczy z kodu jest kompletna (15 tekstów reguły)", () => {
    expect(jsx).toContain('holdTextKey("supplier.dashboard.activity.sent." + subKey)');
    expect(keys.size).toBe(15);
  });
  for (const key of keys) {
    it(`${key}: wariant „_hold” istnieje po polsku i po angielsku, z tymi samymi polami`, () => {
      const p = holdTexts(pl, key), e = holdTexts(en, key);
      for (const txt of [...p, ...e]) { expect(typeof txt).toBe("string"); expect(txt.length).toBeGreaterThan(10); }
      p.forEach((txt, i) => expect(placeholders(txt)).toBe(placeholders(e[i])));
      // tekst przejściowy podaje konkretną datę, a nie „14 dni”
      // (wyjątek: dalszy ciąg zdania, którego początek już tę datę podał)
      if (key !== "supplier.dashboard.help_strip.preconnect_li_3_rest") {
        for (const txt of [...p, ...e]) expect(/\{\{(holdUntil|lastDay)\}\}/.test(txt)).toBe(true);
      }
    });
  }
  it("teksty przejściowe nie obiecują zwrotu ani wygaśnięcia po 14 dniach w trakcie wstrzymania", () => {
    const bad = [/w ciągu 14 dni/i, /w 14 dni/i, /\(14 dni\)/i, /14 dni od/i, /Gwarancja 14 dni/i, /within 14 days/i, /\(14 days\)/i, /14 days from/i, /14-day guarantee/i, /zwrócono/i];
    for (const key of keys) {
      const all = [...holdTexts(pl, key), ...holdTexts(en, key)];
      // legenda administratora świadomie tłumaczy oba człony reguły („14 dni od wysłania e-maila; do … nie są zwalniane”)
      if (key === "admin.pipeline_split.date_legend") continue;
      for (const txt of all) for (const re of bad) expect(re.test(txt), `${key}: „${txt}”`).toBe(false);
    }
  });
  it("opisy JUŻ wygasłych propozycji i zwrotów nie podają „14 dni” (po ochronie termin bywa dłuższy) — PL i EN", () => {
    const done = ["common.status_tips.unread_expired", "supplier.dashboard.kpi_row.expired_meta", "supplier.dashboard.next_step_variants.refunds.desc"];
    for (const key of done) for (const src of [pl, en]) {
      const txt = get(src, key);
      expect(typeof txt, key).toBe("string");
      expect(/14/.test(txt), `${key}: „${txt}”`).toBe(false);
      expect(/terminie odczytu|read deadline/.test(txt), `${key}: „${txt}”`).toBe(true);
    }
    expect(jsx).not.toMatch(/unread_expired: "[^"]*14 dni/);
  });
  it("teksty zwykłe (po wstrzymaniu) zostały bez zmian — nadal mówią o 14 dniach", () => {
    expect(get(pl, "common.status_tips.sent")).toContain("14 dni");
    expect(get(pl, "supplier.wysylki.confirm_modal.rule_html")).toContain("14 dni");
    expect(get(en, "supplier.finance.pakiety.guarantee")).toContain("14-day");
  });
  it("ekran nie liczy już terminu ręcznie i nie czyta zapisanego licznika dni", () => {
    expect(jsx).not.toMatch(/d\.setDate\(d\.getDate\(\) \+ 14\)/);
    expect(jsx).not.toMatch(/count: s\.daysLeft/);
    expect(jsx).not.toMatch(/14-s\.daysLeft/);
    expect(jsx).toContain("return readDeadline(sendMailingDate(send));");
  });
});
