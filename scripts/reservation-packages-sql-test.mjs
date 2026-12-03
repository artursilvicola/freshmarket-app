#!/usr/bin/env node
// [fix/preconnect-reservation-hold] Krok „pakiety” (08-pakiety-przedluzenie.sql i 09-pakiety-powrot…) na PRAWDZIWYM
// Postgresie (baza testowa z .env.test). Całość w JEDNEJ transakcji zakończonej ROLLBACK.
// Skrypty mają wpisane identyfikatory pakietów z produkcji, więc test zakłada w bazie testowej pakiety o tych samych
// identyfikatorach (dla firm testowych „ZZZ PKG TEST”) i odwzorowuje ich stan z odczytu produkcji z 03.12.2026.
//
//   node scripts/reservation-packages-sql-test.mjs
//
// Kody: 0 OK · 1 niezaliczone · 2 brak .env.test · 3 odmowa (nie projekt testowy / kolizja identyfikatorów).
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";
import { parseDotenv, validateTestEnv, dbUrlRef, PROD_REF } from "./lib/test-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env.test");
if (!existsSync(envFile)) { console.error("Brak .env.test — testu SQL NIE wykonano."); process.exit(2); }
const fileEnv = parseDotenv(readFileSync(envFile, "utf8"));
const ref = dbUrlRef(fileEnv.TEST_DATABASE_URL);
if (!validateTestEnv(fileEnv).ok || !ref || ref === PROD_REF) { console.error("ODMOWA: .env.test nie wskazuje projektu testowego."); process.exit(3); }

const require = createRequire(import.meta.url);
const { Client } = require("pg");
const db = new Client({ connectionString: fileEnv.TEST_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

const DOCS = path.join(root, "docs", "production", "rezerwacje-do-2027-01-31");
const rawFile = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const inTx = (sql) => sql.replace(/^begin;\s*$/m, "").replace(/^commit;\s*$/m, "");
const extendRaw = rawFile(path.join(DOCS, "08-pakiety-przedluzenie.sql"));
const returnRaw = rawFile(path.join(DOCS, "09-pakiety-powrot-TYLKO-PO-DECYZJI.sql"));
const EXTEND = inTx(extendRaw);
const RETURN = inTx(returnRaw);
const MIGRATION = inTx(rawFile(path.join(root, "supabase", "migrations", "20261203120000_preconnect_reservation_hold.sql")));

// Stan pakietów z odczytu produkcji 03.12.2026 (bez nazw firm): [id, firma testowa, plan, source, qty_total, qty_used, kupiony, powód]
// Skrypty sprawdzają też firmę pakietu, więc firmy testowe dostają identyfikatory firm z produkcji (same UUID, bez nazw).
const COMPANY_IDS = ["14397cb3-3a48-4ea7-9a2f-94aab8640faa", "b156f773-09e3-40c2-8b2c-b1eb3f6f3e27", "d0d4c4ee-7467-4444-abee-bd5f095ddc8b",
  "fcb1d3ad-9415-4feb-b51f-2862e171116a", "6a621568-872f-4ec5-bb98-5bd76a714632", "765ea57d-a368-4909-b5fb-9f12bc5d1a5a"];
const F = (n) => COMPANY_IDS[n - 1];
const FOREIGN = "c0000000-0000-4000-8000-00000000f399"; // firma spoza szóstki
const TARGET = [
  ["44cd686a-9f34-46cc-b8de-7a294590694a", 1, "std_5", "legacy", 5, 2, "2026-07-16", null],
  ["63feda61-731d-4666-9261-38b73ff3723d", 2, "std_5", "legacy", 5, 3, "2026-09-07", null],
  ["762472f1-afa2-48f9-ab90-62965221e79c", 3, "std_5", "grant", 5, 2, "2026-08-20", "registration"],
  ["b1967baf-a7a6-4b83-ae29-2512f08b5aaa", 4, "std_5", "grant", 5, 1, "2026-08-10", "registration"],
  ["b2827371-000c-48c1-98da-ee37e7599b8f", 4, "std_1", "grant", 1, 0, "2026-09-23", "compensation"],
  ["56f7c49a-051a-442b-ace7-bc67e06113a1", 5, "std_5", "legacy", 5, 0, "2026-09-17", null],
  ["ad1672b8-7398-47ff-893c-a15892672cbf", 6, "std_1", "grant", 1, 0, "2026-09-23", "compensation"],
  ["f1acbbd7-5ace-45e7-bb70-fcc43b1d76bc", 6, "std_1", "grant", 1, 0, "2026-09-23", "compensation"],
];
// Pakiety tych samych firm, których krok NIE obejmuje (na produkcji: wolny kredyt-rekompensata i pakiet wykorzystany w całości).
const OTHER = [
  ["c0000000-0000-4000-8000-00000000f3a1", 3, "std_1", "grant", 1, 0, "2026-09-23", "compensation"],
  ["c0000000-0000-4000-8000-00000000f3a2", 6, "std_5", "grant", 5, 5, "2026-09-14", "registration"],
];
const TARGET_IDS = TARGET.map((r) => r[0]);
const RESERVATIONS = { 1: 3, 2: 2, 3: 2, 4: 5, 5: 5, 6: 2 }; // 19 rezerwacji, jak na produkcji
const RID = 9951;
const BATCH = "c0000000-0000-4000-8000-00000000f3b0";

const wyniki = [];
let nr = 0;
async function test(nazwa, fn) {
  nr += 1;
  await db.query(`savepoint t${nr}`);
  try { await fn(); wyniki.push([true, nazwa]); console.log("  OK   " + nazwa); }
  catch (e) { wyniki.push([false, nazwa]); console.log("  ŹLE  " + nazwa + " — " + (e?.message || e)); }
  finally { await db.query(`rollback to savepoint t${nr}`); }
}
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
async function expectFail(sql, re) {
  await db.query("savepoint ef");
  let msg = null;
  try { await db.query(sql); } catch (e) { msg = e?.message || String(e); }
  await db.query("rollback to savepoint ef");
  assert.ok(msg, "skrypt powinien zakończyć się wyjątkiem");
  assert.match(msg, re);
}
const pkgRows = async () => (await db.query(`select id, expires_at::text e, qty_total, qty_used from packages where id = any($1::uuid[]) order by id`, [TARGET_IDS])).rows;
const dates = async () => [...new Set((await pkgRows()).map((r) => r.e))].sort();
// Skrót wszystkiego POZA ośmioma pakietami / poza kolumną expires_at w ośmiu — żeby wykazać, że nic innego się nie zmienia.
const snapOthers = async () => (await one(`select md5(coalesce(string_agg(to_jsonb(p)::text, E'\n' order by p.id), '')) h, count(*)::int n from packages p where p.id <> all($1::uuid[])`, [TARGET_IDS]));
const snapRest = async () => (await one(`select md5(coalesce(string_agg((to_jsonb(p) - 'expires_at')::text, E'\n' order by p.id), '')) h from packages p where p.id = any($1::uuid[])`, [TARGET_IDS])).h;
const snapAllPkg = async () => (await one(`select md5(coalesce(string_agg(to_jsonb(p)::text, E'\n' order by p.id), '')) h from packages p`)).h;
const snapSends = async () => (await one(`select md5(coalesce(string_agg(s.legacy_id::text || '|' || s.status || '|' || s.data::text, E'\n' order by s.legacy_id), '')) h from legacy_sends s where s.retailer_id = $1`, [RID])).h;
const txCount = async () => Number((await one(`select count(*)::int n from wallet_tx`)).n);
const free = async (n, day) => Number((await one(
  `select coalesce(sum(qty_total - qty_used), 0)::int n from packages where company_id = $1 and expires_at >= $2::date`, [F(n), day])).n);
const pkg = async (id) => one(`select expires_at::text e, qty_total, qty_used from packages where id = $1`, [id]);
const seen = async (id, n, ts) => (await one(`select public.mark_legacy_send_seen($1,$2,'app_list',$3::timestamptz) r`, [id, F(n), ts])).r;
const sendIds = {};

console.log(`Test SQL kroku „pakiety” — projekt testowy ${ref} (transakcja wycofywana)`);
const clash = Number((await one(`select count(*)::int n from packages where id = any($1::uuid[])`, [[...TARGET_IDS, ...OTHER.map((r) => r[0])]])).n);
const clashCo = Number((await one(`select count(*)::int n from companies where id = any($1::uuid[])`, [[...COMPANY_IDS, FOREIGN]])).n);
if (clash || clashCo) { console.error("ODMOWA: w bazie testowej istnieją już pakiety albo firmy o tych identyfikatorach."); await db.end(); process.exit(3); }

await db.query("begin");
try {
  await db.query(`insert into retailers (id, name, country, active) values ($1,'ZZZ PKG TEST sieć','PL',true)`, [RID]);
  for (let n = 1; n <= 6; n += 1) {
    await db.query(`insert into companies (id, name, legacy_supplier_id, account_status, preconnect_enabled) values ($1,$2,$3,'active',true)`,
      [F(n), `ZZZ PKG TEST dostawca ${n}`, `sup-pkg-${n}`]);
  }
  await db.query(`insert into companies (id, name, legacy_supplier_id, account_status, preconnect_enabled) values ($1,'ZZZ PKG TEST obca firma','sup-pkg-obca','active',true)`, [FOREIGN]);
  for (const [id, n, plan, source, total, usedQty, bought, reason] of [...TARGET, ...OTHER]) {
    await db.query(
      `insert into packages (id, company_id, plan, qty_total, qty_used, source, purchased_at, expires_at,
                             grant_reason, grant_batch_id, granted_at, grant_historical)
       values ($1,$2,$3,$4,$5,$6,$7::date, date '2026-12-31', $8, $9, $10, $11)`,
      [id, F(n), plan, total, usedQty, source, bought, reason, reason ? BATCH : null, reason ? bought : null, Boolean(reason)]);
  }
  let legacy = 884000;
  for (const [n, count] of Object.entries(RESERVATIONS)) {
    sendIds[n] = [];
    for (let i = 0; i < count; i += 1) {
      legacy += 1;
      const data = { id: legacy, supplierId: `sup-pkg-${n}`, retailerId: RID, status: "sent", sentAt: "2026-11-25", sendDate: "2026-11-25", mailingSentAt: "2026-12-01", confirmHistory: [] };
      await db.query(`insert into legacy_sends (legacy_id, supplier_legacy_id, retailer_id, status, data) values ($1,$2,$3,'sent',$4::jsonb)`, [legacy, `sup-pkg-${n}`, RID, JSON.stringify(data)]);
      sendIds[n].push((await one(`select id from legacy_sends where legacy_id = $1`, [legacy])).id);
    }
  }
  await db.query(MIGRATION); // wstrzymanie wygaszania — krok pakietów ma sens razem z nim

  const JAN = "2027-01-10T10:00:00Z";
  const DEC = "2026-12-20T10:00:00Z";
  const LAST = "2027-02-14T22:30:00Z";   // 14.02.2027 23:30 w Warszawie — ostatni dzień ważności
  const PAST = "2027-02-14T23:30:00Z";   // 15.02.2027 00:30 w Warszawie — po ważności

  await test("pliki: jedna para begin/commit; jedyny zapis do trwałej tabeli to UPDATE packages SET expires_at", async () => {
    for (const [name, sql] of [["08", extendRaw], ["09", returnRaw]]) {
      assert.equal((sql.match(/^begin;\s*$/gm) || []).length, 1, name + ": begin");
      assert.equal((sql.match(/^commit;\s*$/gm) || []).length, 1, name + ": commit");
      const code = sql.replace(/--.*$/gm, "");
      const updates = code.match(/\bupdate\s+[\w.]+\s+\w*\s*set\s+[^;]+;/gi) || [];
      assert.equal(updates.length, 1, name + ": dokładnie jeden UPDATE");
      assert.match(updates[0], /^update\s+public\.packages\s+p\s+set\s+expires_at\s*=\s*v_cel\s+where\s+p\.id\s+in\s+\(select id from _fm_pakiety_cel\)\s+and\s+p\.expires_at\s*=\s*v_stara;$/i, name + ": treść UPDATE");
      assert.equal((code.match(/\bdelete\s+from\b|\btruncate\b|\balter\s+table\b|\bcreate\s+(or\s+replace\s+)?function\b|\bgrant\b\s+\w+\s+on|\brevoke\b/gi) || []).length, 0, name + ": brak innych zmian");
      const inserts = code.match(/\binsert\s+into\s+([\w.]+)/gi) || [];
      assert.deepEqual(inserts.map((s) => s.toLowerCase()), ["insert into _fm_pakiety_cel"], name + ": INSERT tylko do tabeli tymczasowej");
      assert.doesNotMatch(code, /qty_used\s*=|qty_total\s*=(?!\s)/i, name + ": nie ustawia ilości");
      // lista docelowa: 8 wierszy (pakiet, firma, źródło, qty_total, qty_used z odczytu) — zgodna z odczytem produkcji
      const rows = [...code.matchAll(/\('([0-9a-f-]{36})', '([0-9a-f-]{36})', '(\w+)',\s+(\d+), (\d+)\)/g)].map((m) => [m[1], m[2], m[3], Number(m[4]), Number(m[5])]);
      assert.deepEqual(rows, TARGET.map((r) => [r[0], F(r[1]), r[3], r[4], r[5]]), name + ": lista docelowa = odczyt produkcji");
      const all = [...new Set(code.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g))].sort();
      assert.deepEqual(all, [...TARGET_IDS, ...COMPANY_IDS].sort(), name + ": żadnych innych identyfikatorów");
    }
  });

  await test("stan wyjściowy (jak dziś na produkcji): odczyt 10.01.2027 NIE pobiera kredytu — pakiet do 31.12.2026", async () => {
    const r = await seen(sendIds[1][0], 1, JAN);
    assert.equal(r.status, "read"); assert.equal(r.billing.charged, false); assert.equal(r.billing.billing_status, "no_package_available");
  });

  await test("08: zmienia expires_at dokładnie 8 pakietów na 2027-02-14; reszta kolumn, inne pakiety, wysyłki i portfel bez zmian", async () => {
    const [others, rest, sends, tx] = [await snapOthers(), await snapRest(), await snapSends(), await txCount()];
    assert.deepEqual(await dates(), ["2026-12-31"]);
    await db.query(EXTEND);
    assert.deepEqual(await dates(), ["2027-02-14"]);
    assert.equal((await pkgRows()).length, 8);
    assert.equal(await snapRest(), rest, "w 8 pakietach zmieniła się tylko data");
    assert.deepEqual(await snapOthers(), others, "żaden inny pakiet w bazie nie został zmieniony");
    assert.equal(await snapSends(), sends); assert.equal(await txCount(), tx);
    for (const [id] of OTHER) assert.equal((await pkg(id)).e, "2026-12-31", "pakiet spoza listy zostaje do 31.12");
    assert.equal(Number((await one(`select count(*)::int n from packages where id = any($1::uuid[]) and expiry_reminder_sent_at is not null`, [TARGET_IDS])).n), 0);
  });

  await test("08: ponowny przebieg niczego nie zmienia; przebieg po częściowym wykonaniu domyka resztę", async () => {
    await db.query(EXTEND);
    const after1 = await snapAllPkg();
    await db.query(EXTEND);
    assert.equal(await snapAllPkg(), after1, "drugi przebieg = zero zmian");
    await db.query(`update packages set expires_at = date '2026-12-31' where id = any($1::uuid[])`, [TARGET_IDS.slice(0, 5)]);
    await db.query(EXTEND);
    assert.equal(await snapAllPkg(), after1, "po częściowym stanie wynik ten sam");
  });

  await test("08: pokrycie — 19 rezerwacji, w 8 pakietach 20 wolnych kredytów ważnych 14.02.2027 (1 ponad rezerwacje, firma 3)", async () => {
    await db.query(EXTEND);
    const perFirm = {};
    for (let n = 1; n <= 6; n += 1) perFirm[n] = await free(n, "2027-02-14");
    assert.deepEqual(perFirm, { 1: 3, 2: 2, 3: 3, 4: 5, 5: 5, 6: 2 });
    assert.equal(Object.values(perFirm).reduce((a, b) => a + b, 0), 20);
    assert.equal(Object.values(RESERVATIONS).reduce((a, b) => a + b, 0), 19);
    assert.equal(await free(3, "2026-12-31"), 4, "do 31.12 firma 3 ma jeszcze 1 kredyt w pakiecie spoza listy");
  });

  await test("po 08: odczyt 10.01.2027 pobiera kredyt dokładnie raz (drugi odczyt bez pobrania)", async () => {
    await db.query(EXTEND);
    const tx = await txCount();
    const r = await seen(sendIds[1][0], 1, JAN);
    assert.equal(r.billing.charged, true);
    assert.equal((await pkg(TARGET_IDS[0])).qty_used, 3);
    const again = await seen(sendIds[1][0], 1, "2027-01-11T10:00:00Z");
    assert.notEqual(again.billing?.charged, true, "drugi odczyt nie pobiera");
    assert.equal((await pkg(TARGET_IDS[0])).qty_used, 3); assert.equal(await txCount(), tx + 1);
  });

  await test("po 08: wszystkie 19 rezerwacji odczytane w styczniu = 19 pobrań, żadnego braku pakietu", async () => {
    await db.query(EXTEND);
    const tx = await txCount();
    for (const [n, ids] of Object.entries(sendIds)) for (const id of ids) {
      const r = await seen(id, Number(n), JAN);
      assert.equal(r.billing.charged, true, `firma ${n}`);
    }
    assert.equal(await txCount(), tx + 19);
    const rows = await pkgRows();
    const usedAtStart = TARGET.reduce((a, r) => a + r[5], 0); // 8 kredytów zużytych wcześniej
    assert.equal(rows.reduce((a, r) => a + r.qty_used, 0), usedAtStart + 19);
    assert.equal(rows.reduce((a, r) => a + (r.qty_total - r.qty_used), 0), 1, "zostaje 1 wolny kredyt (firma 3)");
    assert.ok(rows.every((r) => r.qty_used <= r.qty_total));
  });

  await test("po 08: granica ważności — 14.02.2027 (23:30 Warszawa) pobiera, 15.02.2027 (00:30 Warszawa) już nie", async () => {
    await db.query(EXTEND);
    const ok = await seen(sendIds[2][0], 2, LAST);
    assert.equal(ok.billing.charged, true);
    const late = await seen(sendIds[2][1], 2, PAST);
    assert.equal(late.billing.charged, false); assert.equal(late.billing.billing_status, "no_package_available");
  });

  await test("po 08: brak odczytu niczego nie pobiera — qty_used i portfel bez zmian, wygaszanie do 14.02 zwraca 0", async () => {
    await db.query(EXTEND);
    const [all, tx] = [await snapAllPkg(), await txCount()];
    const n = Number((await one(`select public.expire_legacy_sends_14d_at($1::timestamptz) n`, [LAST])).n);
    assert.equal(n, 0);
    assert.equal(await snapAllPkg(), all); assert.equal(await txCount(), tx);
  });

  await test("firma 3 (dwa pakiety, jeden spoza listy): w grudniu pierwszy odczyt bierze kredyt z pakietu do 31.12, drugi z przedłużonego", async () => {
    await db.query(EXTEND);
    const a = await seen(sendIds[3][0], 3, DEC);
    assert.equal(a.billing.charged, true);
    assert.equal((await pkg(OTHER[0][0])).qty_used, 1, "najpierw pakiet z bliższą datą (spoza listy)");
    assert.equal((await pkg(TARGET[2][0])).qty_used, 2);
    const b = await seen(sendIds[3][1], 3, DEC);
    assert.equal(b.billing.charged, true);
    assert.equal((await pkg(TARGET[2][0])).qty_used, 3);
    assert.equal(await free(3, "2027-02-14"), 2, "wtedy firmie 3 zostają 2 wolne kredyty ważne do 14.02.2027");
  });

  await test("firma 3: oba odczyty w styczniu — z przedłużonego pakietu; zostaje 1 wolny kredyt do 14.02.2027", async () => {
    await db.query(EXTEND);
    for (const id of sendIds[3]) assert.equal((await seen(id, 3, JAN)).billing.charged, true);
    assert.equal((await pkg(TARGET[2][0])).qty_used, 4);
    assert.equal((await pkg(OTHER[0][0])).qty_used, 0);
    assert.equal(await free(3, "2027-02-14"), 1);
  });

  await test("08: inna data w jednym pakiecie → wyjątek i zero zmian", async () => {
    await db.query(`update packages set expires_at = date '2027-06-30' where id = $1`, [TARGET_IDS[3]]);
    const all = await snapAllPkg();
    await expectFail(EXTEND, /innym stanie/);
    assert.equal(await snapAllPkg(), all);
  });

  await test("08: brak jednego pakietu → wyjątek „oczekiwano 8” i zero zmian", async () => {
    await db.query(`delete from packages where id = $1`, [TARGET_IDS[7]]);
    const all = await snapAllPkg();
    await expectFail(EXTEND, /oczekiwano 8/);
    assert.equal(await snapAllPkg(), all);
  });

  await test("08: inne qty_total albo source niż w odczycie → wyjątek i zero zmian", async () => {
    await db.query("savepoint q");
    await db.query(`update packages set qty_total = 6 where id = $1`, [TARGET_IDS[0]]);
    let all = await snapAllPkg();
    await expectFail(EXTEND, /innym stanie/);
    assert.equal(await snapAllPkg(), all);
    await db.query("rollback to savepoint q");
    await db.query(`update packages set source = 'purchase' where id = $1`, [TARGET_IDS[1]]);
    all = await snapAllPkg();
    await expectFail(EXTEND, /innym stanie/);
    assert.equal(await snapAllPkg(), all);
  });

  await test("08 [review Codexa P2]: qty_used MNIEJSZE niż w odczycie (np. zwrot) → STOP „zakres się zmienił”, zero zmian, qty_used nietknięte", async () => {
    await db.query(`update packages set qty_used = 1 where id = $1`, [TARGET_IDS[0]]); // było 2 w odczycie → 21 wolnych zamiast 20
    const all = await snapAllPkg();
    await expectFail(EXTEND, /qty_used mniejsze niż w odczycie/);
    assert.equal(await snapAllPkg(), all);
    assert.equal((await pkg(TARGET_IDS[0])).qty_used, 1); assert.deepEqual(await dates(), ["2026-12-31"]);
  });

  await test("08 [review Codexa P2]: pakiet przepięty na inną firmę → STOP, zero zmian (także dla firmy spoza szóstki)", async () => {
    await db.query("savepoint own");
    await db.query(`update packages set company_id = $2 where id = $1`, [TARGET_IDS[5], FOREIGN]);
    let all = await snapAllPkg();
    await expectFail(EXTEND, /innym stanie/);
    assert.equal(await snapAllPkg(), all);
    await db.query("rollback to savepoint own");
    await db.query(`update packages set company_id = $2 where id = $1`, [TARGET_IDS[6], F(1)]); // inna firma z szóstki
    all = await snapAllPkg();
    await expectFail(EXTEND, /innym stanie/);
    assert.equal(await snapAllPkg(), all);
  });

  await test("08 [review Codexa P2]: po poprawnym odczycie kupca (qty_used większe) ponowienie nadal przechodzi i niczego nie zmienia", async () => {
    await db.query(EXTEND);
    assert.equal((await seen(sendIds[4][0], 4, JAN)).billing.charged, true);
    const all = await snapAllPkg();
    await db.query(EXTEND);
    assert.equal(await snapAllPkg(), all);
  });

  await test("09 [review Codexa P2]: pakiet przepięty na inną firmę → STOP, zero zmian; większe qty_used nie blokuje powrotu", async () => {
    await db.query(EXTEND);
    assert.equal((await seen(sendIds[5][0], 5, JAN)).billing.charged, true);
    await db.query("savepoint own9");
    await db.query(`update packages set company_id = $2 where id = $1`, [TARGET_IDS[2], FOREIGN]);
    const all = await snapAllPkg();
    await expectFail(RETURN, /pakiety-powrot: pakiety w innym stanie/);
    assert.equal(await snapAllPkg(), all);
    await db.query("rollback to savepoint own9");
    await db.query(RETURN);
    assert.deepEqual(await dates(), ["2026-12-31"]);
    assert.equal((await pkg(TARGET[5][0])).qty_used, 1, "pobranie zostaje");
  });

  await test("08: pobranie kredytu między odczytem a wykonaniem (qty_used większe) nie blokuje i nie jest zmieniane", async () => {
    assert.equal((await seen(sendIds[5][0], 5, DEC)).billing.charged, true);
    assert.equal((await pkg(TARGET[5][0])).qty_used, 1);
    await db.query(EXTEND);
    const p = await pkg(TARGET[5][0]);
    assert.equal(p.qty_used, 1); assert.equal(p.e, "2027-02-14");
  });

  await test("09: wraca 8 pakietów na 2026-12-31, zmienia tylko datę, zachowuje pobrania; ponawialny", async () => {
    await db.query(EXTEND);
    assert.equal((await seen(sendIds[1][0], 1, DEC)).billing.charged, true);
    const [others, rest] = [await snapOthers(), await snapRest()];
    await db.query(RETURN);
    assert.deepEqual(await dates(), ["2026-12-31"]);
    assert.equal(await snapRest(), rest); assert.deepEqual(await snapOthers(), others);
    assert.equal((await pkg(TARGET_IDS[0])).qty_used, 3, "pobranie zostaje");
    const all = await snapAllPkg();
    await db.query(RETURN);
    assert.equal(await snapAllPkg(), all);
    const late = await seen(sendIds[1][1], 1, JAN);
    assert.equal(late.billing.billing_status, "no_package_available", "po powrocie odczyt w styczniu znów nie pobiera");
  });

  await test("09 bez wcześniejszego 08: zero zmian; 09 przy obcej dacie → wyjątek", async () => {
    const all = await snapAllPkg();
    await db.query(RETURN);
    assert.equal(await snapAllPkg(), all);
    await db.query(`update packages set expires_at = date '2027-06-30' where id = $1`, [TARGET_IDS[2]]);
    await expectFail(RETURN, /pakiety-powrot: pakiety w innym stanie/);
  });
} catch (e) {
  console.error("BŁĄD TESTU:", e?.message || e); wyniki.push([false, "przebieg"]);
} finally {
  await db.query("rollback");
  const left = await one(`select (select count(*) from packages where id = any($1::uuid[]))::int p,
    (select count(*) from legacy_sends where retailer_id = $2)::int s,
    (select count(*) from pg_proc where proname in ('expire_legacy_sends_14d_at','preconnect_reservation_hold'))::int f`, [TARGET_IDS, RID]);
  console.log(`po wycofaniu: pakiety testowe ${left.p}, wysyłki testowe ${left.s}, nowe funkcje w bazie ${left.f}`);
  await db.end();
}
const bad = wyniki.filter(([ok]) => !ok);
console.log(`\nWynik: ${wyniki.length - bad.length}/${wyniki.length}${bad.length ? " — NIEZALICZONE" : ""}`);
process.exit(bad.length || !wyniki.length ? 1 : 0);
