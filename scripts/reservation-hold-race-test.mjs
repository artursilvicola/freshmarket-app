#!/usr/bin/env node
// [fix/preconnect-reservation-hold] WYŚCIG: odczyt kupca kontra wygaszanie — dwa PRAWDZIWE połączenia do Postgresa
// (baza testowa z .env.test). Sprawdza warunek `and s.status = 'sent'` dodany do UPDATE w migracji 20261203120000:
// odczyt zatwierdzony w chwili, gdy wygaszanie czeka na blokadę wiersza, nie może zostać nadpisany statusem „wygasła”.
//
//   node scripts/reservation-hold-race-test.mjs --apply-and-rollback
//
// Dwa połączenia nie widzą niezatwierdzonych funkcji, więc migracja musi być w bazie testowej NAPRAWDĘ:
//   --apply-and-rollback  wgrywa migrację, wykonuje testy i na końcu przywraca stan sprzed (plik 06-powrot-do-044);
//   bez flagi             wymaga migracji już wgranej (inaczej kod 3).
// Wygaszanie wołane jest z datą po końcu wstrzymania i ZAWSZE w transakcji wycofywanej, więc nie zmienia cudzych
// danych w bazie testowej. Własne dane „ZZZ HOLD RACE” są usuwane na końcu.
// Kody: 0 OK · 1 niezaliczone · 2 brak .env.test · 3 odmowa / brak migracji.
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";
import { parseDotenv, validateTestEnv, dbUrlRef, PROD_REF } from "./lib/test-env.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envFile = path.join(root, ".env.test");
if (!existsSync(envFile)) { console.error("Brak .env.test — testu NIE wykonano."); process.exit(2); }
const fileEnv = parseDotenv(readFileSync(envFile, "utf8"));
const ref = dbUrlRef(fileEnv.TEST_DATABASE_URL);
if (!validateTestEnv(fileEnv).ok || !ref || ref === PROD_REF) { console.error("ODMOWA: .env.test nie wskazuje projektu testowego."); process.exit(3); }
const APPLY = process.argv.includes("--apply-and-rollback");

const require = createRequire(import.meta.url);
const { Client } = require("pg");
const open = async () => { const c = new Client({ connectionString: fileEnv.TEST_DATABASE_URL, ssl: { rejectUnauthorized: false } }); await c.connect(); return c; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readSql = (rel) => readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");

const RID = 9941;
const COMPANY = "c0000000-0000-4000-8000-00000000f201";
const SUP = "sup-hold-race-1";
const IDS = [883001, 883002, 883003];
const P = "2027-03-01T10:00:00Z"; // po końcu wstrzymania w obu wariantach (0 i 14 dni)
const main = await open();
const a = await open(); // odczyt kupca
const b = await open(); // wygaszanie

async function cleanup() {
  await main.query(`delete from wallet_tx where company_id = $1`, [COMPANY]);
  await main.query(`delete from legacy_sends where legacy_id = any($1::bigint[])`, [IDS]);
  await main.query(`delete from packages where company_id = $1`, [COMPANY]);
  await main.query(`delete from companies where id = $1`, [COMPANY]);
  await main.query(`delete from retailers where id = $1`, [RID]);
}
const used = async () => Number((await main.query(`select coalesce(sum(qty_used),0)::int n from packages where company_id = $1`, [COMPANY])).rows[0].n);
const row = async (conn, legacyId) => (await conn.query(`select id, status, data from legacy_sends where legacy_id = $1`, [legacyId])).rows[0];
const charges = async (id) => Number((await main.query(`select count(*)::int n from wallet_tx where reference_id = $1 and type = 'send_charge'`, [id])).rows[0].n);
async function prepare(legacyId) {
  const data = { id: legacyId, supplierId: SUP, retailerId: RID, status: "sent", sentAt: "2026-11-25", sendDate: "2026-11-25", mailingSentAt: "2026-12-01", confirmHistory: [] };
  await main.query(`insert into legacy_sends (legacy_id, supplier_legacy_id, retailer_id, status, data) values ($1,$2,$3,'sent',$4::jsonb)`, [legacyId, SUP, RID, JSON.stringify(data)]);
  return (await row(main, legacyId)).id;
}
const SEEN = `select public.mark_legacy_send_seen($1,$2,'app_list',$3::timestamptz) r`;
const EXPIRE = `select public.expire_legacy_sends_14d_at($1::timestamptz) r`;
// Zapytanie z migracji 044 (bez ponownego sprawdzenia statusu), zawężone do jednego wiersza testowego.
const OLD_UPDATE = `
  with stale as (
    select s.legacy_id from legacy_sends s
     where s.status = 'sent' and s.legacy_id = $1
       and public.safe_to_timestamptz(s.data->>'mailingSentAt') < $2::timestamptz - interval '14 days'
  )
  update legacy_sends s
     set status = 'unread_expired', data = coalesce(s.data, '{}'::jsonb) || jsonb_build_object('status', 'unread_expired'), updated_at = now()
   where s.legacy_id in (select legacy_id from stale)`;

const wyniki = [];
async function test(nazwa, fn) {
  try { await fn(); wyniki.push([true, nazwa]); console.log("  OK   " + nazwa); }
  catch (e) { wyniki.push([false, nazwa]); console.log("  ŹLE  " + nazwa + " — " + (e?.message || e)); }
  finally { try { await a.query("rollback"); } catch {} try { await b.query("rollback"); } catch {} }
}
// Pierwsze połączenie bierze blokadę wiersza i nie kończy transakcji; drugie startuje i musi czekać.
async function blockedBehind(first, startSecond) {
  let done = false;
  const p2 = startSecond().then((r) => { done = true; return r; });
  await sleep(900);
  const blocked = !done;
  await first();
  return { blocked, r2: await p2 };
}

console.log(`Wyścig odczyt kupca / wygaszanie — projekt testowy ${ref}, dwa połączenia${APPLY ? " (migracja wgrywana i wycofywana)" : ""}`);
let applied = false;
try {
  await cleanup();
  const present = async () => Number((await main.query(`select count(*)::int n from pg_proc where proname in ('expire_legacy_sends_14d_at','preconnect_reservation_hold')`)).rows[0].n) === 2;
  if (!(await present())) {
    if (!APPLY) { console.error("Baza testowa nie ma migracji 20261203120000 — uruchom z --apply-and-rollback."); process.exitCode = 3; throw new Error("brak migracji"); }
    await main.query(readSql("supabase/migrations/20261203120000_preconnect_reservation_hold.sql"));
    applied = true;
    assert.equal(await present(), true, "migracja wgrana");
  }
  await main.query(`insert into retailers (id, name, country, active) values ($1,'ZZZ HOLD RACE sieć','PL',true)`, [RID]);
  await main.query(`insert into companies (id, name, legacy_supplier_id, account_status, preconnect_enabled) values ($1,'ZZZ HOLD RACE dostawca',$2,'active',true)`, [COMPANY, SUP]);
  await main.query(`insert into packages (company_id, plan, qty_total, qty_used, source, purchased_at, expires_at) values ($1,'std_20',20,0,'purchase',now(), date '2027-12-31')`, [COMPANY]);

  await test("odczyt trzyma blokadę, wygaszanie czeka → po zatwierdzeniu odczytu wygaszanie POMIJA wiersz; 1 kredyt", async () => {
    const id = await prepare(883001);
    const before = await used();
    await a.query("begin");
    const r1 = (await a.query(SEEN, [id, COMPANY, P])).rows[0].r;
    assert.equal(r1.billing.charged, true);
    await b.query("begin");
    const { blocked } = await blockedBehind(() => a.query("commit"), () => b.query(EXPIRE, [P]));
    assert.equal(blocked, true, "wygaszanie powinno czekać na blokadę wiersza");
    const seenByExpire = await row(b, 883001);
    assert.equal(seenByExpire.status, "read", "wygaszanie nie nadpisało odczytu");
    assert.equal(seenByExpire.data.expiredAt, undefined);
    await b.query("rollback");
    const s = await row(main, 883001);
    assert.equal(s.status, "read"); assert.equal(s.data.billingStatus, "charged");
    assert.equal(await used(), before + 1); assert.equal(await charges(id), 1);
  });

  await test("kontrola: STARE zapytanie (044, bez ponownego sprawdzenia statusu) w tej samej sytuacji NADPISUJE odczyt", async () => {
    const id = await prepare(883002);
    await a.query("begin");
    await a.query(SEEN, [id, COMPANY, P]);
    await b.query("begin");
    const { blocked, r2 } = await blockedBehind(() => a.query("commit"), () => b.query(OLD_UPDATE, [883002, P]));
    assert.equal(blocked, true);
    const overwritten = await row(b, 883002);
    await b.query("rollback"); // skutek starego zapytania wycofany — w bazie zostaje poprawny odczyt
    assert.equal(r2.rowCount, 1, "stare zapytanie zaktualizowało wiersz mimo odczytu");
    assert.equal(overwritten.status, "unread_expired", "stare zapytanie nadpisuje status odczytanej propozycji");
    assert.equal((await row(main, 883002)).status, "read");
  });

  await test("wygaszanie trzyma blokadę (i zostaje wycofane), odczyt czeka → potem rozlicza dokładnie raz", async () => {
    const id = await prepare(883003);
    const before = await used();
    await b.query("begin");
    const n = Number((await b.query(EXPIRE, [P])).rows[0].r);
    assert.ok(n >= 1);
    assert.equal((await row(b, 883003)).status, "unread_expired", "w transakcji wygaszania wiersz jest wygaszony");
    const { blocked, r2 } = await blockedBehind(() => b.query("rollback"), () => a.query(SEEN, [id, COMPANY, P]));
    assert.equal(blocked, true, "odczyt powinien czekać na blokadę wiersza");
    assert.equal(r2.rows[0].r.status, "read"); assert.equal(r2.rows[0].r.billing.charged, true);
    assert.equal(await used(), before + 1); assert.equal(await charges(id), 1);
  });
} catch (e) {
  if (e?.message !== "brak migracji") { console.error("BŁĄD TESTU:", e?.message || e); wyniki.push([false, "przebieg"]); }
} finally {
  try { await a.query("rollback"); } catch {} try { await b.query("rollback"); } catch {}
  try { await cleanup(); } catch (e) { console.error("sprzątanie:", e?.message || e); }
  if (applied) {
    try {
      await main.query(readSql("docs/production/rezerwacje-do-2027-01-31/06-powrot-do-044-TYLKO-PO-DECYZJI.sql"));
      const left = Number((await main.query(`select count(*)::int n from pg_proc where proname in ('expire_legacy_sends_14d_at','preconnect_reservation_hold')`)).rows[0].n);
      const md5 = (await main.query(`select md5(replace(prosrc, E'\r', '')) m from pg_proc where oid = 'public.expire_legacy_sends_14d()'::regprocedure`)).rows[0].m;
      console.log(`migracja wycofana z bazy testowej: nowe funkcje ${left}, md5 expire_legacy_sends_14d = ${md5}`);
      if (left !== 0) wyniki.push([false, "wycofanie migracji"]);
    } catch (e) { console.error("WYCOFANIE MIGRACJI NIEUDANE:", e?.message || e); wyniki.push([false, "wycofanie migracji"]); }
  }
  const rest = Number((await main.query(`select count(*)::int n from legacy_sends where legacy_id = any($1::bigint[])`, [IDS])).rows[0].n);
  console.log(`po sprzątaniu: wysyłki testowe ${rest}`);
  await Promise.all([main.end(), a.end(), b.end()]);
}
const bad = wyniki.filter(([ok]) => !ok);
console.log(`\nWynik: ${wyniki.length - bad.length}/${wyniki.length}${bad.length ? " — NIEZALICZONE" : ""}`);
process.exit(process.exitCode || (bad.length || !wyniki.length ? 1 : 0));
