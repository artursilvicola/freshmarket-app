#!/usr/bin/env node
// [fix/preconnect-reservation-hold] Migracja 20261203120000 na PRAWDZIWYM Postgresie (baza testowa z .env.test).
// Całość w JEDNEJ transakcji zakończonej ROLLBACK: migracja, dane i wyniki nie zostają w bazie.
// Każdy test działa na własnym punkcie zapisu i jest po nim wycofywany — testy nie widzą swoich skutków.
//
//   node scripts/reservation-hold-sql-test.mjs
//
// Kody: 0 OK · 1 niezaliczone · 2 brak .env.test · 3 odmowa (nie projekt testowy).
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
const check = validateTestEnv(fileEnv);
const ref = dbUrlRef(fileEnv.TEST_DATABASE_URL);
if (!check.ok || !ref || ref === PROD_REF) { console.error("ODMOWA: .env.test nie wskazuje projektu testowego."); process.exit(3); }

const require = createRequire(import.meta.url);
const { Client } = require("pg");
const db = new Client({ connectionString: fileEnv.TEST_DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.connect();

const MIGRATION_FILE = "20261203120000_preconnect_reservation_hold.sql";
const migrationRaw = readFileSync(path.join(root, "supabase", "migrations", MIGRATION_FILE), "utf8").replace(/\r\n/g, "\n");
// Plik migracji sam otwiera i zatwierdza transakcję — tu ma działać w transakcji testu, więc zdejmujemy tę parę.
const begins = (migrationRaw.match(/^begin;\s*$/gm) || []).length;
const commits = (migrationRaw.match(/^commit;\s*$/gm) || []).length;
const migration = migrationRaw.replace(/^begin;\s*$/m, "").replace(/^commit;\s*$/m, "");
const rollbackSql = readFileSync(path.join(root, "docs", "production", "rezerwacje-do-2027-01-31", "06-powrot-do-044-TYLKO-PO-DECYZJI.sql"), "utf8")
  .replace(/\r\n/g, "\n").replace(/^begin;\s*$/m, "").replace(/^commit;\s*$/m, "");
const emergencySql = readFileSync(path.join(root, "docs", "production", "rezerwacje-do-2027-01-31", "05-awaryjne-uproszczenie.sql"), "utf8")
  .replace(/\r\n/g, "\n").replace(/^begin;\s*$/m, "").replace(/^commit;\s*$/m, "");
const frontSrc = readFileSync(path.join(root, "src", "lib", "preconnect-read-deadline.js"), "utf8");

const COMPANY = "c0000000-0000-4000-8000-00000000f101";   // pakiet ważny długo
const COMPANY_DEC = "c0000000-0000-4000-8000-00000000f102"; // pakiet ważny tylko do 31.12.2026 (jak 6 firm na produkcji)
const SUP = "sup-hold-1";
const SUP_DEC = "sup-hold-2";
const RID = 9931;
const UID = "a0000000-0000-4000-8000-00000000f1aa";
const IDS = [882001, 882002, 882003, 882004, 882005, 882006, 882007, 882008, 882009, 882010];

// Chwile testowe (czas warszawski zapisany jawnie z przesunięciem +01:00).
const DAY15 = "2026-12-16T00:00:01Z";             // 15. dzień od mailingu 01.12 (po starym terminie)
const DAY30 = "2026-12-31T12:00:00Z";
const BEFORE = "2027-01-31T23:59:59+01:00";        // ostatnia sekunda 31.01 w Warszawie
const EXACT = "2027-02-01T00:00:00+01:00";         // dokładnie koniec wstrzymania
const AFTER = "2027-02-01T00:00:01+01:00";         // pierwsza sekunda po
const AFTER14_EXACT = "2027-02-15T00:00:00+01:00";
const AFTER14 = "2027-02-15T00:00:01+01:00";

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
const send = async (legacyId) => one(`select id, status, data, updated_at from legacy_sends where legacy_id = $1`, [legacyId]);
const statuses = async () => Object.fromEntries((await db.query(`select legacy_id, status from legacy_sends where legacy_id = any($1::bigint[]) order by legacy_id`, [IDS])).rows.map((r) => [Number(r.legacy_id), r.status]));
const used = async (company = COMPANY) => Number((await one(`select coalesce(sum(qty_used),0)::int n from packages where company_id = $1`, [company])).n);
const txCount = async () => Number((await one(`select count(*)::int n from wallet_tx where company_id = any($1::uuid[])`, [[COMPANY, COMPANY_DEC]])).n);
const snapshot = async () => (await one(
  `select md5(coalesce(string_agg(legacy_id::text || '|' || status || '|' || data::text || '|' || updated_at::text, E'\n' order by legacy_id), '')) h
     from legacy_sends where legacy_id = any($1::bigint[])`, [IDS])).h;
const expireAt = async (ts) => Number((await one(`select public.expire_legacy_sends_14d_at($1::timestamptz) n`, [ts])).n);
const seen = async (id, company, channel, ts) => (await one(`select public.mark_legacy_send_seen($1,$2,$3,$4::timestamptz) r`, [id, company, channel, ts])).r;
const setDaysAfter = (n) => db.query(
  `create or replace function public.preconnect_reservation_hold() returns table (hold_until timestamptz, days_after integer)
   language sql stable set search_path = public as $f$ select (timestamp '2027-02-01 00:00:00' at time zone 'Europe/Warsaw'), ${Number(n)}::integer $f$`);
const fnMeta = async (sig) => one(
  `select coalesce(p.proacl::text, '') acl, p.proowner::regrole::text own, p.prosecdef secdef, coalesce(p.proconfig::text, '') cfg,
          pg_get_function_result(p.oid) res, md5(replace(p.prosrc, E'\r', '')) md5
     from pg_proc p where p.oid = $1::regprocedure`, [sig]);
async function asRole(role, uid, fn) {
  await db.query("savepoint role_sp");
  try {
    await db.query("select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)",
      [uid ? JSON.stringify({ sub: uid, role }) : "", uid || ""]);
    await db.query(`set local role ${role}`);
    const r = await fn();
    await db.query("reset role");
    await db.query("release savepoint role_sp");
    return r;
  } catch (e) { await db.query("rollback to savepoint role_sp"); throw e; }
}
async function newSend(legacyId, supplier, status, extra = {}) {
  const data = { id: legacyId, supplierId: supplier, retailerId: RID, status, sentAt: "2026-11-25", sendDate: "2026-11-25", daysLeft: 14, price: 40, confirmHistory: [], ...extra };
  await db.query(`insert into legacy_sends (legacy_id, supplier_legacy_id, retailer_id, status, data) values ($1,$2,$3,$4,$5::jsonb)`, [legacyId, supplier, RID, status, JSON.stringify(data)]);
  return (await send(legacyId)).id;
}

const UNTOUCHED = ["public.refund_unread_expired_legacy_sends()", "public.mark_legacy_send_seen(uuid, uuid, text, timestamptz)",
  "public.charge_legacy_send_first_seen(uuid, uuid, timestamptz)", "public.confirm_legacy_send_manual(uuid, uuid, text, text, timestamptz)",
  "public.undo_legacy_send_manual_confirm(uuid, timestamptz)", "public.first_tuesday_on_or_after(date)", "public.safe_to_timestamptz(text)"];

console.log(`Test SQL wstrzymania rezerwacji — projekt testowy ${ref} (transakcja wycofywana)`);
await db.query("begin");
try {
  // --- dane PRZED migracją (żeby sprawdzić, że migracja niczego w danych nie zmienia)
  await db.query(`insert into retailers (id, name, country, active) values ($1,'ZZZ HOLD TEST sieć','PL',true)`, [RID]);
  await db.query(`insert into companies (id, name, legacy_supplier_id, account_status, preconnect_enabled) values
    ($1,'ZZZ HOLD TEST dostawca',$3,'active',true), ($2,'ZZZ HOLD TEST pakiet do 31.12',$4,'active',true)`, [COMPANY, COMPANY_DEC, SUP, SUP_DEC]);
  await db.query(`insert into packages (company_id, plan, qty_total, qty_used, source, purchased_at, expires_at) values ($1,'std_20',20,0,'purchase',now(), date '2027-12-31')`, [COMPANY]);
  await db.query(`insert into packages (company_id, plan, qty_total, qty_used, source, purchased_at, expires_at) values ($1,'std_20',20,0,'purchase',now(), date '2026-12-31')`, [COMPANY_DEC]);
  const old20 = (await one(`select to_char((now() - interval '20 days') at time zone 'utc', 'YYYY-MM-DD') d`)).d;
  const S1 = await newSend(882001, SUP, "sent", { mailingSentAt: "2026-12-01" });                       // realny stempel mailingu 01.12
  const S2 = await newSend(882002, SUP, "sent", { mailingSentAt: "2026-12-01" });                       // do odczytu po 30 dniach
  const S3 = await newSend(882003, SUP, "sent", { sentAt: "2026-11-20", sendDate: "2026-11-20" });      // tylko plan: pierwszy wtorek = 01.12
  const S4 = await newSend(882004, SUP, "sent", { mailingSentAt: "2027-01-25" });                       // wysłana pod koniec wstrzymania
  const S5 = await newSend(882005, SUP, "unread_expired", { mailingSentAt: "2026-10-06", expiredAt: "2026-10-20T08:00:00Z" });
  const S6 = await newSend(882006, SUP, "unread_expired", { mailingSentAt: "2026-10-06", expiredAt: "2026-10-20T08:00:00Z", chargeAt: "2026-10-10T08:00:00Z", billingStatus: "refunded", refundAt: "2026-10-20T08:00:05Z" });
  const S7 = await newSend(882007, SUP, "read", { mailingSentAt: "2026-12-01", readAt: "2026-12-02T09:00:00Z", chargeAt: "2026-12-02T09:00:00Z", billingStatus: "charged" });
  const S8 = await newSend(882008, SUP, "sent", { mailingSentAt: old20, sentAt: old20, sendDate: old20 }); // 20 dni przed PRAWDZIWYM „teraz”
  const S9 = await newSend(882009, SUP, "sent", { mailingSentAt: "2026-12-01" });                       // ręczne potwierdzenie / cofnięcie
  const S10 = await newSend(882010, SUP_DEC, "sent", { mailingSentAt: "2026-12-01" });                  // firma z pakietem do 31.12.2026
  void S1; void S3; void S4; void S5; void S6; void S7; void S8;

  const snapBefore = await snapshot();
  const usedBefore = [await used(COMPANY), await used(COMPANY_DEC)];
  const txBefore = await txCount();
  const expireBefore = await fnMeta("public.expire_legacy_sends_14d()");
  const untouchedBefore = {};
  for (const sig of UNTOUCHED) untouchedBefore[sig] = (await fnMeta(sig)).md5;

  await db.query(migration);

  await test("plik migracji: jedna para begin/commit, zero poleceń zmieniających dane", async () => {
    assert.equal(begins, 1); assert.equal(commits, 1);
    const code = migrationRaw.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    const top = code.replace(/\$\$[\s\S]*?\$\$/g, "$$BODY$$"); // poza treścią funkcji
    for (const word of ["insert", "delete", "truncate", "alter table", "drop "]) assert.equal(new RegExp(`\\b${word}`, "i").test(top), false, `polecenie „${word}” poza funkcją`);
    assert.equal(/\bupdate\b/i.test(top), false, "UPDATE poza treścią funkcji");
  });

  await test("migracja nie zmienia danych: wysyłki, zużycie pakietów i portfel identyczne", async () => {
    assert.equal(await snapshot(), snapBefore);
    assert.deepEqual([await used(COMPANY), await used(COMPANY_DEC)], usedBefore);
    assert.equal(await txCount(), txBefore);
  });

  await test("expire_legacy_sends_14d(): uprawnienia, właściciel, SECURITY DEFINER, search_path i typ zwrotu bez zmian", async () => {
    const after = await fnMeta("public.expire_legacy_sends_14d()");
    assert.equal(after.acl, expireBefore.acl, "ACL");
    assert.equal(after.own, expireBefore.own); assert.equal(after.secdef, true); assert.equal(expireBefore.secdef, true);
    assert.equal(after.cfg, expireBefore.cfg); assert.equal(after.res, "integer");
    assert.notEqual(after.md5, expireBefore.md5, "treść funkcji powinna się zmienić");
  });

  await test("funkcje odczytu, rozliczenia, zwrotu i ręcznego potwierdzenia nietknięte (skrót treści)", async () => {
    for (const sig of UNTOUCHED) assert.equal((await fnMeta(sig)).md5, untouchedBefore[sig], sig);
  });

  await test("nowe funkcje: tylko service_role (anon i zalogowany bez dostępu)", async () => {
    for (const sig of ["public.expire_legacy_sends_14d_at(timestamptz)", "public.preconnect_reservation_hold()"]) {
      const r = await one(`select has_function_privilege('authenticated', $1, 'execute') a, has_function_privilege('anon', $1, 'execute') n,
        has_function_privilege('service_role', $1, 'execute') s, has_function_privilege('public', $1, 'execute') p`, [sig]);
      assert.deepEqual([r.a, r.n, r.s, r.p], [false, false, true, false], sig);
    }
    await assert.rejects(asRole("authenticated", UID, () => db.query(`select public.expire_legacy_sends_14d_at(now())`)), /permission denied/);
    await assert.rejects(asRole("anon", null, () => db.query(`select public.expire_legacy_sends_14d_at(now())`)), /permission denied/);
  });

  await test("stałe: koniec wstrzymania = 01.02.2027 00:00 Warszawa = 31.01.2027 23:00 UTC; zgodne z frontem", async () => {
    const r = await one(`select hold_until = timestamptz '2027-01-31T23:00:00Z' utc_ok,
      to_char(hold_until at time zone 'Europe/Warsaw', 'YYYY-MM-DD HH24:MI:SS') waw,
      to_char(hold_until at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') utc, days_after from public.preconnect_reservation_hold()`);
    assert.equal(r.utc_ok, true); assert.equal(r.waw, "2027-02-01 00:00:00");
    assert.equal(r.days_after, 14, "decyzja Artura z 03.12.2026: dodatkowe 14 dni");
    const floor = await one(`select to_char((hold_until + make_interval(days => days_after)) at time zone 'Europe/Warsaw', 'YYYY-MM-DD HH24:MI:SS') waw, to_char((hold_until + make_interval(days => days_after)) at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') utc from public.preconnect_reservation_hold()`);
    assert.equal(floor.waw, "2027-02-15 00:00:00"); assert.equal(floor.utc, "2027-02-14T23:00:00Z");
    assert.equal(/RESERVATION_HOLD_END_UTC = "([^"]+)"/.exec(frontSrc)?.[1], r.utc, "front: RESERVATION_HOLD_END_UTC");
    assert.equal(/RESERVATION_HOLD_END_DAY = "([^"]+)"/.exec(frontSrc)?.[1], r.waw.slice(0, 10), "front: RESERVATION_HOLD_END_DAY");
    assert.equal(Number(/RESERVATION_HOLD_DAYS_AFTER = (\d+);/.exec(frontSrc)?.[1]), r.days_after, "front: RESERVATION_HOLD_DAYS_AFTER");
  });

  for (const [label, ts] of [["15. dzień", DAY15], ["30. dzień", DAY30], ["31.01.2027 23:59:59 Warszawa", BEFORE], ["01.02.2027 00:00:00 Warszawa (dokładnie)", EXACT]]) {
    await test(`wstrzymanie — ${label}: nic nie wygasa, wiersze, pakiety i portfel nietknięte`, async () => {
      assert.equal(await expireAt(ts), 0);
      assert.equal(await snapshot(), snapBefore);
      assert.deepEqual([await used(COMPANY), await used(COMPANY_DEC)], usedBefore);
      assert.equal(await txCount(), txBefore);
    });
  }

  await test("funkcja Z PLIKU MIGRACJI (bez podmian): sekundę po końcu wstrzymania (+ days_after) zaległe wygasają, sekundę wcześniej nie", async () => {
    const d = Number((await one(`select days_after from public.preconnect_reservation_hold()`)).days_after);
    const at = async (base) => (await one(`select to_char(($1::timestamptz + make_interval(days => $2)) at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') t`, [base, d])).t;
    assert.equal(await expireAt(await at(BEFORE)), 0);
    assert.equal(await expireAt(await at(EXACT)), 0);
    assert.equal(await snapshot(), snapBefore);
    assert.ok(await expireAt(await at(AFTER)) >= 6);
    const st = await statuses();
    assert.equal(st[882001], "unread_expired"); assert.equal(st[882003], "unread_expired"); assert.equal(st[882007], "read");
  });

  await test("wariant 1 (days_after = 0): 01.02.2027 00:00:01 Warszawa — zaległe wygasają, reszta bez zmian", async () => {
    await setDaysAfter(0);
    assert.ok(await expireAt(AFTER) >= 6);
    const st = await statuses();
    assert.deepEqual(st, { 882001: "unread_expired", 882002: "unread_expired", 882003: "unread_expired", 882004: "sent",
      882005: "unread_expired", 882006: "unread_expired", 882007: "read", 882008: "unread_expired", 882009: "unread_expired", 882010: "unread_expired" });
    const s = await send(882001);
    assert.equal(s.data.status, "unread_expired"); assert.equal(s.data.expiredAt, "2027-01-31T23:00:01Z");
    assert.equal((await send(882005)).data.expiredAt, "2026-10-20T08:00:00Z", "dawno wygasła: data wygaśnięcia nietknięta");
    assert.equal((await send(882006)).data.refundAt, "2026-10-20T08:00:05Z", "dawny zwrot nietknięty");
    assert.deepEqual([await used(COMPANY), await used(COMPANY_DEC)], usedBefore, "wygaszenie nie rusza pakietów");
    assert.equal(await txCount(), txBefore, "wygaszenie nie tworzy wpisów w portfelu");
    assert.equal(await expireAt(AFTER), 0, "drugie wywołanie nic nie zmienia");
  });

  await test("wariant 2 (days_after = 14): 01.02 i 15.02 00:00:00 nic nie wygasa; 15.02 00:00:01 — zaległe wygasają", async () => {
    await setDaysAfter(14);
    assert.equal(await expireAt(AFTER), 0);
    assert.equal(await expireAt("2027-02-08T12:00:00+01:00"), 0);
    assert.equal(await expireAt(AFTER14_EXACT), 0);
    assert.equal(await snapshot(), snapBefore);
    assert.ok(await expireAt(AFTER14) >= 7);
    const st = await statuses();
    assert.equal(st[882001], "unread_expired"); assert.equal(st[882004], "unread_expired", "25.01 + 14 dni = 08.02 < 15.02");
    assert.equal(st[882007], "read");
  });

  await test("propozycja z mailingiem 25.01.2027: po końcu wstrzymania zwykłe 14 dni (wygasa dopiero po 08.02 00:00 UTC)", async () => {
    await setDaysAfter(0);
    await expireAt(AFTER);
    assert.equal((await statuses())[882004], "sent");
    await expireAt("2027-02-08T00:00:00Z");
    assert.equal((await statuses())[882004], "sent", "dokładnie na granicy jeszcze nie");
    await expireAt("2027-02-08T00:00:01Z");
    assert.equal((await statuses())[882004], "unread_expired");
  });

  await test("odczyt po ponad 14 dniach (30. dzień): kredyt pobrany dokładnie raz; drugi odczyt bez pobrania", async () => {
    assert.equal(await expireAt(DAY30), 0);
    const r1 = await seen(S2, COMPANY, "app_list", DAY30);
    assert.equal(r1.skipped, false); assert.equal(r1.status, "read"); assert.equal(r1.billing.charged, true);
    assert.equal(await used(), usedBefore[0] + 1);
    const r2 = await seen(S2, COMPANY, "app_detail", "2026-12-31T12:05:00Z");
    assert.equal(r2.billing.charged, false); assert.equal(r2.billing.already_charged, true);
    const r3 = await seen(S2, COMPANY, "email", "2027-01-02T08:00:00Z");
    assert.equal(r3.billing.already_charged, true);
    assert.equal(await used(), usedBefore[0] + 1, "jeden kredyt łącznie");
    assert.equal(Number((await one(`select count(*)::int n from wallet_tx where reference_id = $1 and type = 'send_charge'`, [S2])).n), 1);
    await setDaysAfter(0);
    await expireAt(AFTER);
    assert.equal((await statuses())[882002], "read", "odczytana nie wygasa po końcu wstrzymania");
    assert.equal(await used(), usedBefore[0] + 1);
  });

  await test("otwarcie maila w 20. dniu rozlicza raz, a propozycja nie wygasa po końcu wstrzymania", async () => {
    const r = await seen(S1, COMPANY, "email", "2026-12-21T10:00:00Z");
    assert.equal(r.status, "opened"); assert.equal(r.billing.charged, true);
    await setDaysAfter(0);
    await expireAt(AFTER);
    assert.equal((await statuses())[882001], "opened");
    assert.equal(await used(), usedBefore[0] + 1);
  });

  await test("po wygaśnięciu (po 01.02) odczyt jest pomijany: bez pobrania, status zostaje „wygasła”", async () => {
    await setDaysAfter(0);
    await expireAt(AFTER);
    const r = await seen(S9, COMPANY, "app_list", "2027-02-02T10:00:00Z");
    assert.equal(r.skipped, true); assert.equal(r.reason, "status_unread_expired");
    assert.equal(await used(), usedBefore[0]);
  });

  await test("STARA KARTA: zalogowany woła expire_legacy_sends_14d() dziś — propozycja sprzed 20 dni zostaje „sent”", async () => {
    const before = await send(882008);
    const n = await asRole("authenticated", UID, async () => Number((await one(`select public.expire_legacy_sends_14d() n`)).n));
    assert.equal(n, 0);
    const after = await send(882008);
    assert.equal(after.status, "sent"); assert.deepEqual(after.data, before.data); assert.equal(String(after.updated_at), String(before.updated_at));
    assert.equal(await snapshot(), snapBefore);
  });

  await test("kontrola: STARA treść funkcji (044, plik rollbacku) tę samą propozycję wygasza — test odróżnia obie wersje", async () => {
    await db.query(rollbackSql);
    assert.equal((await fnMeta("public.expire_legacy_sends_14d()")).md5, expireBefore.md5, "rollback przywraca treść sprzed migracji");
    assert.equal((await fnMeta("public.expire_legacy_sends_14d()")).acl, expireBefore.acl, "rollback nie zmienia uprawnień");
    assert.equal(Number((await one(`select count(*)::int n from pg_proc where proname in ('expire_legacy_sends_14d_at','preconnect_reservation_hold')`)).n), 0);
    const n = await asRole("authenticated", UID, async () => Number((await one(`select public.expire_legacy_sends_14d() n`)).n));
    assert.ok(n >= 1);
    assert.equal((await send(882008)).status, "unread_expired");
  });

  await test("ROLLBACK AWARYJNY (plik 05): funkcje pomocnicze znikają, a wstrzymanie ZOSTAJE — propozycja sprzed 20 dni nadal „sent”", async () => {
    await db.query(emergencySql);
    assert.equal(Number((await one(`select count(*)::int n from pg_proc where proname in ('expire_legacy_sends_14d_at','preconnect_reservation_hold')`)).n), 0);
    const meta = await fnMeta("public.expire_legacy_sends_14d()");
    assert.equal(meta.acl, expireBefore.acl, "uprawnienia bez zmian"); assert.equal(meta.own, expireBefore.own);
    assert.equal(meta.secdef, true); assert.equal(meta.cfg, expireBefore.cfg);
    assert.notEqual(meta.md5, expireBefore.md5, "to nie jest treść z 044");
    const src = (await one(`select prosrc from pg_proc where oid = 'public.expire_legacy_sends_14d()'::regprocedure`)).prosrc;
    assert.match(src, /timestamp '2027-02-15 00:00:00' at time zone 'Europe\/Warsaw'/);
    assert.match(src, /and s\.status = 'sent';/);
    const n = await asRole("authenticated", UID, async () => Number((await one(`select public.expire_legacy_sends_14d() n`)).n));
    assert.equal(n, 0);
    assert.equal(await snapshot(), snapBefore, "żaden wiersz nie zmieniony");
    await assert.rejects(asRole("anon", null, () => db.query(`select public.expire_legacy_sends_14d()`)), /must be authenticated|permission denied/);
  });

  await test("bez logowania expire_legacy_sends_14d() nadal odmawia", async () => {
    await assert.rejects(asRole("anon", null, () => db.query(`select public.expire_legacy_sends_14d()`)), /must be authenticated|permission denied/);
    assert.equal(await snapshot(), snapBefore);
  });

  await test("ręczne potwierdzenie i jego cofnięcie w trakcie wstrzymania działają jak dotąd (zwrot nie jest blokowany)", async () => {
    const c = (await one(`select public.confirm_legacy_send_manual($1,$2,'manual_phone','test',$3::timestamptz) r`, [S9, COMPANY, DAY30])).r;
    assert.equal(c.skipped, false); assert.equal(c.billing.charged, true); assert.equal(await used(), usedBefore[0] + 1);
    const u = (await one(`select public.undo_legacy_send_manual_confirm($1,$2::timestamptz) r`, [S9, DAY30])).r;
    assert.equal(u.refunded, true); assert.equal(u.status, "sent"); assert.equal(await used(), usedBefore[0]);
    assert.equal(await expireAt(DAY30), 0);
    assert.equal((await statuses())[882009], "sent", "po cofnięciu wraca do wstrzymanej rezerwacji");
  });

  await test("PAKIET (pytanie P2): pakiet do 31.12.2026 — odczyt 20.12 pobiera kredyt, odczyt 10.01.2027 NIE pobiera (brak ważnego pakietu)", async () => {
    await db.query("savepoint dec");
    const ok = await seen(S10, COMPANY_DEC, "app_list", "2026-12-20T10:00:00Z");
    assert.equal(ok.billing.charged, true); assert.equal(await used(COMPANY_DEC), usedBefore[1] + 1);
    await db.query("rollback to savepoint dec");
    const late = await seen(S10, COMPANY_DEC, "app_list", "2027-01-10T10:00:00Z");
    assert.equal(late.skipped, false); assert.equal(late.status, "read");
    assert.equal(late.billing.charged, false); assert.equal(late.billing.billing_status, "no_package_available");
    assert.equal(await used(COMPANY_DEC), usedBefore[1], "kredyt nie został pobrany");
    assert.equal(Number((await one(`select count(*)::int n from wallet_tx where reference_id = $1`, [S10])).n), 0);
  });
} finally {
  await db.query("rollback");
  const left = await one(`select (select count(*) from legacy_sends where legacy_id = any($1::bigint[]))::int s,
    (select count(*) from pg_proc where proname in ('expire_legacy_sends_14d_at','preconnect_reservation_hold'))::int f`, [IDS]);
  console.log(`po wycofaniu: wysyłki testowe ${left.s}, nowe funkcje w bazie ${left.f}`);
  await db.end();
}
const bad = wyniki.filter(([ok]) => !ok);
console.log(`\nWynik: ${wyniki.length - bad.length}/${wyniki.length}${bad.length ? " — NIEZALICZONE" : ""}`);
process.exit(bad.length || !wyniki.length ? 1 : 0);
