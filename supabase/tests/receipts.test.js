// Receipts (migration …005100): a plain receipt for every wallet order, numbered KW<พ.ศ.>-NNNNNN
// without gaps, voided with a refund, readable only by the brand's own members.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");

const url = process.env.SUPABASE_TEST_DB_URL;
const skip = !url && "set SUPABASE_TEST_DB_URL (scripts/db-test.sh)";

const SALON = "b1000000-0000-4000-8000-000000000001"; // bloom-hair
const BARBER = "b2000000-0000-4000-8000-000000000002"; // gentleman-barber
const OWNER = { id: "e8000000-0000-4000-8000-00000000000a", email: "receipt-owner@test.local" };
const STRANGER = { id: "e8000000-0000-4000-8000-00000000000b", email: "receipt-stranger@test.local" };

let db;
test.before(async () => {
  if (skip) return;
  db = new Client({ connectionString: url });
  await db.connect();
});
test.after(async () => db && db.end());

const brandOf = async (shopId) => (await db.query("select brand_id from public.businesses where id = $1", [shopId])).rows[0].brand_id;

async function inTx(fn) {
  await db.query("begin");
  try {
    return await fn();
  } finally {
    await db.query("rollback");
  }
}

const order = async (brand, amount = 590, createdAt = null) =>
  (await db.query("insert into public.wallet_orders (brand_id, sku, amount, created_at) values ($1, 'plan:starter', $2, coalesce($3::timestamptz, now())) returning id", [brand, amount, createdAt])).rows[0].id;

const receiptOf = async (orderId) => (await db.query("select * from public.receipts where order_id = $1", [orderId])).rows[0];
const no = (r) => Number(r.receipt_no.split("-")[1]);

test("every order gets one receipt, numbered one after another in its Bangkok Buddhist year", { skip }, async () => {
  await inTx(async () => {
    const brand = await brandOf(SALON);
    const a = await receiptOf(await order(brand, 590, "2030-01-15T10:00:00+07"));
    const b = await receiptOf(await order(brand, 290, "2030-06-01T10:00:00+07"));
    const c = await receiptOf(await order(await brandOf(BARBER), 990, "2030-12-31T23:30:00+07"));
    assert.deepEqual([a.receipt_no, b.receipt_no, c.receipt_no], ["KW2573-000001", "KW2573-000002", "KW2573-000003"], "numbers run on across brands within a year");
    assert.equal(Number(a.amount), 590);
    assert.equal(a.status, "issued");

    // 17:30 UTC on 31 Dec is already 1 Jan in Bangkok: it belongs to the next year
    const d = await receiptOf(await order(brand, 100, "2030-12-31T18:00:00Z"));
    assert.equal(d.receipt_no, "KW2574-000001");
  });
});

test("a purchase that rolls back leaves no receipt and burns no number", { skip }, async () => {
  await inTx(async () => {
    const brand = await brandOf(SALON);
    await order(brand, 100, "2031-03-01T10:00:00+07");
    await db.query("savepoint charge");
    const failed = await order(brand, 100, "2031-03-02T10:00:00+07");
    assert.ok(await receiptOf(failed));
    await db.query("rollback to savepoint charge");
    const next = await receiptOf(await order(brand, 100, "2031-03-03T10:00:00+07"));
    assert.equal(next.receipt_no, "KW2574-000002", "the number the failed purchase used is given out again");
  });
});

test("the receipt keeps who it was made out to at the time, and falls back to the brand name", { skip }, async () => {
  await inTx(async () => {
    const brand = await brandOf(SALON);
    const plain = await receiptOf(await order(brand));
    const { rows: [b] } = await db.query("select name from public.brands where id = $1", [brand]);
    assert.equal(plain.buyer_name, b.name);
    assert.equal(plain.buyer_tax_id, null);

    await db.query("insert into public.brand_billing_profiles (brand_id, name, address, tax_id) values ($1, 'บริษัท ตัวอย่าง จำกัด', '1 ถนนสุขุมวิท', '0105500000001')", [brand]);
    const named = await receiptOf(await order(brand));
    assert.deepEqual([named.buyer_name, named.buyer_address, named.buyer_tax_id], ["บริษัท ตัวอย่าง จำกัด", "1 ถนนสุขุมวิท", "0105500000001"]);

    await db.query("update public.brand_billing_profiles set name = 'ชื่อใหม่' where brand_id = $1", [brand]);
    assert.equal((await receiptOf(named.order_id)).buyer_name, "บริษัท ตัวอย่าง จำกัด", "an issued receipt does not change");

    await db.query("savepoint s");
    await assert.rejects(() => db.query("update public.brand_billing_profiles set tax_id = '123' where brand_id = $1", [brand]), "a tax id is 13 digits");
    await db.query("rollback to savepoint s");
  });
});

test("a refunded order voids its receipt and keeps the number", { skip }, async () => {
  await inTx(async () => {
    const brand = await brandOf(SALON);
    const id = await order(brand);
    const before = await receiptOf(id);
    await db.query("update public.wallet_orders set status = 'refunded' where id = $1", [id]);
    const after = await receiptOf(id);
    assert.deepEqual([after.status, after.receipt_no], ["void", before.receipt_no]);
    assert.ok(after.voided_at);
  });
});

test("members read their brand's receipts only; nobody signed in writes", { skip }, async () => {
  await inTx(async () => {
    const mine = await brandOf(SALON);
    const theirs = await brandOf(BARBER);
    await db.query("insert into auth.users (id, email) values ($1, $2), ($3, $4)", [OWNER.id, OWNER.email, STRANGER.id, STRANGER.email]);
    await db.query("insert into public.brand_members (brand_id, user_id, role) values ($1, $2, 'owner')", [mine, OWNER.id]);
    const own = await order(mine);
    const other = await order(theirs);

    const as = async (user, fn) => {
      await db.query("set local role authenticated");
      await db.query("select set_config('request.jwt.claim.sub', $1, true)", [user?.id ?? ""]);
      try {
        return await fn();
      } finally {
        await db.query("reset role");
      }
    };

    const seen = await as(OWNER, async () => (await db.query("select order_id from public.receipts")).rows.map((r) => r.order_id));
    assert.ok(seen.includes(own), "the owner sees their own receipt");
    assert.ok(!seen.includes(other), "and not another brand's");
    assert.deepEqual(await as(STRANGER, async () => (await db.query("select 1 from public.receipts")).rows), [], "a user with no brand sees nothing");

    for (const sql of [
      "insert into public.receipts (brand_id, order_id, year, seq, receipt_no, amount, issued_at) values ($1, gen_random_uuid(), 2569, 99, 'X', 1, now())",
      "update public.receipts set amount = 1 where brand_id = $1",
      "delete from public.receipts where brand_id = $1",
      "update public.brand_billing_profiles set name = 'x' where brand_id = $1",
      "select public.receipt_issue(null::public.wallet_orders) where $1::uuid is not null"
    ]) {
      await as(OWNER, async () => {
        await db.query("savepoint s");
        await assert.rejects(() => db.query(sql, [mine]), undefined, sql);
        await db.query("rollback to savepoint s");
      });
    }

    await db.query("set local role anon");
    await db.query("savepoint s");
    await assert.rejects(() => db.query("select count(*) from public.receipts"));
    await db.query("rollback to savepoint s");
    await db.query("reset role");
  });
});
