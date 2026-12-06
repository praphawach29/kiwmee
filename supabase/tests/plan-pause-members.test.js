// …004700: staff over the plan's people limit are paused (moved to plan_paused_members) by plan_sync,
// owners never, and they come back earliest-first when seats free up.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const admin = require("../../src/v2/admin-catalog");

const url = process.env.SUPABASE_TEST_DB_URL;
const skip = !url && "set SUPABASE_TEST_DB_URL (scripts/db-test.sh)";

const U = (n) => ({ id: `e9100000-0000-4000-8000-00000000000${n}`, email: `pause-${n}@test.local` });
const OWNER = U(1), S1 = U(2), S2 = U(3), S3 = U(4), OUTSIDER = U(5);

let db;
test.before(async () => {
  if (skip) return;
  db = new Client({ connectionString: url });
  await db.connect();
});
test.after(async () => db && db.end());

async function inTx(fn) {
  await db.query("begin");
  try {
    return await fn();
  } finally {
    await db.query("rollback");
  }
}

// a Pro shop owned by OWNER with three staff joined at known times
async function shopWithStaff() {
  for (const u of [OWNER, S1, S2, S3, OUTSIDER]) await db.query("insert into auth.users (id, email) values ($1, $2)", [u.id, u.email]);
  await admin.actAs(db, OWNER);
  await admin.createShop(db, { name: "ร้านพักทีม", slug: "pause-team-shop", kind: "salon" });
  await db.query("reset role");
  const { rows: [shop] } = await db.query("select id, brand_id from public.businesses where slug = 'pause-team-shop'");
  await db.query("update public.brand_plans set plan = 'pro', valid_until = null, complimentary = true, trial = false where brand_id = $1", [shop.brand_id]);
  const at = (d) => `2026-01-0${d}T00:00:00Z`;
  await db.query("insert into public.business_members (business_id, user_id, role, created_at) values ($1,$2,'staff',$5),($1,$3,'staff',$6),($1,$4,'staff',$7)",
    [shop.id, S1.id, S2.id, S3.id, at(1), at(2), at(3)]);
  return shop;
}
const downgrade = (brand, plan) => db.query("update public.brand_plans set plan = $2, complimentary = false where brand_id = $1", [brand, plan]);
const memberIds = async (shop) => (await db.query("select user_id from public.business_members where business_id = $1 order by created_at", [shop.id])).rows.map((r) => r.user_id);

test("downgrade to starter (3 people): owner + 2 earliest staff stay, the latest staff is paused", { skip }, async () => {
  await inTx(async () => {
    const shop = await shopWithStaff();
    await downgrade(shop.brand_id, "starter");
    const r = (await db.query("select public.plan_sync($1) as r", [shop.brand_id])).rows[0].r;
    assert.ok(r.paused >= 1);
    const ids = await memberIds(shop);
    assert.ok(ids.includes(OWNER.id) && ids.includes(S1.id) && ids.includes(S2.id));
    assert.ok(!ids.includes(S3.id));
    const { rows } = await db.query("select user_id, role from public.plan_paused_members where brand_id = $1", [shop.brand_id]);
    assert.deepEqual(rows.map((x) => x.user_id), [S3.id]);
    // running again changes nothing
    await db.query("select public.plan_sync($1)", [shop.brand_id]);
    assert.equal((await db.query("select count(*)::int n from public.plan_paused_members where brand_id = $1", [shop.brand_id])).rows[0].n, 1);
  });
});

test("free plan (1 person): every staff is paused, the owner never", { skip }, async () => {
  await inTx(async () => {
    const shop = await shopWithStaff();
    await downgrade(shop.brand_id, "free");
    await db.query("select public.plan_sync($1)", [shop.brand_id]);
    assert.deepEqual(await memberIds(shop), [OWNER.id]);
    assert.equal((await db.query("select count(*)::int n from public.plan_paused_members where brand_id = $1", [shop.brand_id])).rows[0].n, 3);
  });
});

test("upgrade restores paused staff earliest-first with their role and joined date", { skip }, async () => {
  await inTx(async () => {
    const shop = await shopWithStaff();
    await downgrade(shop.brand_id, "free");
    await db.query("select public.plan_sync($1)", [shop.brand_id]);
    await downgrade(shop.brand_id, "starter"); // 3 seats: owner + 2
    await db.query("select public.plan_sync($1)", [shop.brand_id]);
    const ids = await memberIds(shop);
    assert.ok(ids.includes(S1.id) && ids.includes(S2.id) && !ids.includes(S3.id));
    const { rows: [m] } = await db.query("select role, created_at from public.business_members where business_id = $1 and user_id = $2", [shop.id, S1.id]);
    assert.equal(m.role, "staff");
    assert.equal(new Date(m.created_at).toISOString(), "2026-01-01T00:00:00.000Z");
    await db.query("update public.brand_plans set plan = 'pro' where brand_id = $1", [shop.brand_id]);
    await db.query("select public.plan_sync($1)", [shop.brand_id]);
    assert.ok((await memberIds(shop)).includes(S3.id));
    assert.equal((await db.query("select count(*)::int n from public.plan_paused_members where brand_id = $1", [shop.brand_id])).rows[0].n, 0);
  });
});

test("a paused person loses access; the owner sees them and the person sees why; others see nothing", { skip }, async () => {
  await inTx(async () => {
    const shop = await shopWithStaff();
    await downgrade(shop.brand_id, "free");
    await db.query("select public.plan_sync($1)", [shop.brand_id]);

    await admin.actAs(db, S1);
    assert.equal((await db.query("select count(*)::int n from public.businesses where id = $1", [shop.id])).rows[0].n, 0, "no access to the shop");
    const mine = (await db.query("select * from public.my_paused_brands()")).rows;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].brand_id, shop.brand_id);
    assert.equal((await db.query("select count(*)::int n from public.plan_paused_members")).rows[0].n, 1, "sees only their own row");
    await db.query("savepoint a");
    await assert.rejects(() => db.query("select public.shop_team_paused($1)", [shop.id]));
    await db.query("rollback to savepoint a");
    await db.query("reset role");

    await admin.actAs(db, OWNER);
    const paused = (await db.query("select public.shop_team_paused($1) as r", [shop.id])).rows[0].r;
    assert.equal(paused.length, 3);
    assert.ok(paused.some((p) => p.email === S1.email));
    assert.equal((await db.query("select count(*)::int n from public.plan_paused_members")).rows[0].n, 3);
    await db.query("reset role");

    await admin.actAs(db, OUTSIDER);
    assert.equal((await db.query("select count(*)::int n from public.plan_paused_members")).rows[0].n, 0);
    assert.equal((await db.query("select count(*)::int n from public.my_paused_brands()")).rows[0].n, 0);
    await db.query("reset role");

    await db.query("set local role anon");
    await db.query("savepoint b");
    await assert.rejects(() => db.query("select count(*) from public.plan_paused_members"));
    await db.query("rollback to savepoint b");
    await db.query("reset role");
  });
});

test("authenticated users cannot call the pause/resume functions", { skip }, async () => {
  await inTx(async () => {
    const shop = await shopWithStaff();
    await admin.actAs(db, OWNER);
    for (const sql of ["select public.plan_pause_members($1)", "select public.plan_resume_members($1)"]) {
      await db.query("savepoint c");
      await assert.rejects(() => db.query(sql, [shop.brand_id]));
      await db.query("rollback to savepoint c");
    }
  });
});
