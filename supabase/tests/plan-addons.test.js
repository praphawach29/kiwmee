// B6 (migration …004600): extra branches and the "set up my shop" service, against the real SQL.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const admin = require("../../src/v2/admin-catalog");

const url = process.env.SUPABASE_TEST_DB_URL;
const skip = !url && "set SUPABASE_TEST_DB_URL (scripts/db-test.sh)";

const OWNER = { id: "e8300000-0000-4000-8000-000000000001", email: "addons-owner@test.local" };
const ADMIN = { id: "e8300000-0000-4000-8000-000000000002", email: "addons-admin@test.local" };

let db;
test.before(async () => {
  if (skip) return;
  db = new Client({ connectionString: url });
  await db.connect();
});
test.after(async () => db && db.end());

const planRow = async (brand) =>
  (await db.query("select plan, extra_branches, valid_until, public.brand_plan(brand_id) as effective, public.brand_branch_cap(brand_id) as cap from public.brand_plans where brand_id = $1", [brand])).rows[0];

async function newShop(user, slug) {
  await admin.actAs(db, user);
  await admin.createShop(db, { name: `ร้าน ${slug}`, slug, kind: "salon" });
  await db.query("reset role");
  return (await db.query("select id, brand_id from public.businesses where slug = $1", [slug])).rows[0];
}

const addBranch = (brand, slug) => db.query("select public.add_branch($1, $2, $3) as id", [brand, `สาขา ${slug}`, slug]);

test("the branch cap is the plan's limit plus the extra branches bought, and only while the plan is paid", { skip }, async () => {
  await db.query("insert into auth.users (id, email) values ($1, $2) on conflict do nothing", [OWNER.id, OWNER.email]);
  await db.query("begin");
  const shop = await newShop(OWNER, "addons-cap");
  await db.query("commit");
  try {
    const brand = shop.brand_id;
    await db.query("update public.brand_plans set plan = 'pro', complimentary = false, trial = false, valid_until = now() + interval '30 days', extra_branches = 0 where brand_id = $1", [brand]);
    assert.equal((await planRow(brand)).cap, 2, "Pro: two branches");

    await addBranch(brand, "addons-cap-2"); // 2 of 2
    await assert.rejects(() => addBranch(brand, "addons-cap-3"), (e) => e.code === "BK422" && e.message === "PLAN_LIMIT");

    await db.query("update public.brand_plans set extra_branches = 1 where brand_id = $1", [brand]);
    assert.equal((await planRow(brand)).cap, 3);
    await addBranch(brand, "addons-cap-3"); // 3 of 3
    await assert.rejects(() => addBranch(brand, "addons-cap-4"), (e) => e.message === "PLAN_LIMIT");

    // the plan ends: nothing is removed, but another branch cannot be added (free allows one)
    await db.query("update public.brand_plans set valid_until = now() - interval '1 hour' where brand_id = $1", [brand]);
    const ended = await planRow(brand);
    assert.deepEqual([ended.effective, ended.cap], ["free", 1], "extra branches count only while the plan is paid");
    assert.equal((await db.query("select count(*)::int as n from public.businesses where brand_id = $1", [brand])).rows[0].n, 3, "no branch is removed");
    await assert.rejects(() => addBranch(brand, "addons-cap-5"), (e) => e.message === "PLAN_LIMIT");

    // a brand cannot raise its own count
    await db.query("begin");
    await admin.actAs(db, OWNER);
    await assert.rejects(() => db.query("update public.brand_plans set extra_branches = 9 where brand_id = $1", [brand]), (e) => e.code === "42501");
    await db.query("rollback");
    assert.equal((await planRow(brand)).extra_branches, 1, "unchanged");
  } finally {
    await db.query("reset role");
    await db.query("delete from public.businesses where brand_id = $1", [shop.brand_id]);
    await db.query("delete from public.brands where id = $1", [shop.brand_id]);
    await db.query("delete from public.plan_trials where user_id = $1", [OWNER.id]);
    await db.query("delete from auth.users where id = $1", [OWNER.id]);
  }
});

test("buying an extra branch and the set-up service from the wallet; renewals charge the extra branch", { skip }, async () => {
  process.env.BOOKING_DB_URL = url;
  const wallet = require("../../src/v2/wallet");
  await db.query("insert into auth.users (id, email) values ($1, $2), ($3, $4) on conflict do nothing", [OWNER.id, OWNER.email, ADMIN.id, ADMIN.email]);
  await db.query("begin");
  const shop = await newShop(OWNER, "addons-buy");
  await db.query("commit");
  const brand = shop.brand_id;
  try {
    await db.query("insert into public.wallet_accounts (brand_id, balance) values ($1, 5000) on conflict (brand_id) do update set balance = 5000", [brand]);

    // free / trial / given plans cannot buy a branch
    await db.query("update public.brand_plans set plan = 'free', complimentary = false, trial = false, valid_until = null where brand_id = $1", [brand]);
    await assert.rejects(() => wallet.buy(brand, OWNER.id, "branch:1"), (e) => e.details?.reason === "NEEDS_PAID_PLAN");
    await db.query("update public.brand_plans set plan = 'pro', complimentary = true, valid_until = now() + interval '30 days' where brand_id = $1", [brand]);
    await assert.rejects(() => wallet.buy(brand, OWNER.id, "branch:1"), (e) => e.details?.reason === "NEEDS_PAID_PLAN");

    // a paid plan with 15 of 30 days left: half a branch's price, rounded up
    await db.query("update public.brand_plans set complimentary = false, cycle = 'month', auto_renew = true, valid_until = now() + interval '15 days' where brand_id = $1", [brand]);
    const bought = await wallet.buy(brand, OWNER.id, "branch:1");
    assert.ok(bought.paid >= 144 && bought.paid <= 146, `about 145, got ${bought.paid}`);
    assert.equal(bought.extraBranch, true);
    assert.equal((await planRow(brand)).extra_branches, 1);
    assert.equal((await planRow(brand)).cap, 3, "Pro (2) + 1");
    const info = await wallet.walletOf(brand, OWNER.id);
    assert.equal(info.counts.branchCap, 3);
    assert.equal(info.branchQuote.error, undefined);

    // the renewal charges plan + the extra branch (890 + 290), the plan runs on 30 days
    await db.query("update public.brand_plans set valid_until = now() + interval '2 days' where brand_id = $1", [brand]);
    await db.query("update public.wallet_accounts set balance = 1000 where brand_id = $1", [brand]);
    const { rows: [before] } = await db.query("select valid_until from public.brand_plans where brand_id = $1", [brand]);
    let run = await wallet.renewDuePlans();
    assert.ok(run.short >= 1, "1,000 does not cover 1,180");
    await db.query("update public.wallet_accounts set balance = 1180 where brand_id = $1", [brand]);
    run = await wallet.renewDuePlans();
    assert.ok(run.renewed >= 1);
    const { rows: [acct] } = await db.query("select balance::float8 as balance from public.wallet_accounts where brand_id = $1", [brand]);
    assert.equal(acct.balance, 0);
    const { rows: [after] } = await db.query("select valid_until, extra_branches from public.brand_plans where brand_id = $1", [brand]);
    assert.equal(Math.round((new Date(after.valid_until) - new Date(before.valid_until)) / 864e5), 30);
    assert.equal(after.extra_branches, 1);

    // the set-up service: needs a note, is charged 990, lands as pending, only a platform admin finishes it
    await db.query("update public.wallet_accounts set balance = 2000 where brand_id = $1", [brand]);
    await assert.rejects(() => wallet.buy(brand, OWNER.id, "setup:shop", { note: "  " }), (e) => e.status === 400 || e.code === "INVALID");
    const ordered = await wallet.buy(brand, OWNER.id, "setup:shop", { note: "ร้านนวด 3 ห้อง บริการ 5 อย่าง" });
    assert.deepEqual([ordered.paid, ordered.balance, ordered.service], [990, 1010, true]);
    const { rows: [order] } = await db.query("select id, service_status, service_note from public.wallet_orders where id = $1", [ordered.orderId]);
    assert.deepEqual([order.service_status, order.service_note], ["pending", "ร้านนวด 3 ห้อง บริการ 5 อย่าง"]);

    await assert.rejects(() => wallet.listServices(OWNER.id), (e) => e.status === 403 || e.code === "FORBIDDEN");
    await assert.rejects(() => wallet.completeService(OWNER.id, order.id), (e) => e.status === 403 || e.code === "FORBIDDEN");
    await db.query("insert into public.platform_admins (user_id) values ($1) on conflict do nothing", [ADMIN.id]);
    const list = await wallet.listServices(ADMIN.id);
    assert.ok(list.services.some((s) => s.id === order.id && s.service_status === "pending"));
    assert.ok(list.pending >= 1);
    assert.deepEqual((await wallet.completeService(ADMIN.id, order.id)).status, "done");
    assert.equal((await wallet.completeService(ADMIN.id, order.id)).already, true, "safe to repeat");
    const { rows: [done] } = await db.query("select service_status, service_done_by from public.wallet_orders where id = $1", [order.id]);
    assert.deepEqual([done.service_status, done.service_done_by], ["done", ADMIN.id]);
    await assert.rejects(() => wallet.completeService(ADMIN.id, "00000000-0000-4000-8000-000000000000"), (e) => e.status === 404);

    // other orders are not set-up jobs
    const plain = await db.query("select count(*)::int as n from public.wallet_orders where brand_id = $1 and service_status is not null", [brand]);
    assert.equal(plain.rows[0].n, 1);
  } finally {
    await db.query("delete from public.platform_admins where user_id = $1", [ADMIN.id]);
    await db.query("delete from public.businesses where brand_id = $1", [brand]);
    await db.query("delete from public.brands where id = $1", [brand]);
    await db.query("delete from public.plan_trials where user_id = $1", [OWNER.id]);
    await db.query("delete from auth.users where id in ($1, $2)", [OWNER.id, ADMIN.id]);
    await require("../../src/v2/db").getBookingPool().end().catch(() => {});
  }
});

test("wallet orders: members read their brand's set-up jobs, nobody signed in can write them", { skip }, async () => {
  const { rows } = await db.query(
    "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'wallet_orders' and column_name in ('service_status','service_note','service_done_at','service_done_by')"
  );
  assert.equal(rows.length, 4);
  const { rows: grants } = await db.query(
    "select privilege_type from information_schema.table_privileges where table_schema = 'public' and table_name = 'wallet_orders' and grantee = 'authenticated'"
  );
  assert.deepEqual(grants.map((g) => g.privilege_type), ["SELECT"], "authenticated can only read orders");
  const { rows: anon } = await db.query("select 1 from information_schema.table_privileges where table_schema = 'public' and table_name = 'wallet_orders' and grantee = 'anon'");
  assert.equal(anon.length, 0);
});
