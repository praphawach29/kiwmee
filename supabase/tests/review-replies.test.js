// v3-A part 2 (migration …004900, src/v2/admin-reviews.js): members read and answer reviews, owners hide
// them; another shop's members touch nothing; customers see the answer; hidden ones leave the numbers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const admin = require("../../src/v2/admin-catalog");
const { book } = require("../../src/v2/public-booking");
const { saveReview, publicReviews, myReview } = require("../../src/v2/reviews");
const { listReviews, updateReview } = require("../../src/v2/admin-reviews");

const url = process.env.SUPABASE_TEST_DB_URL;
const skip = !url && "set SUPABASE_TEST_DB_URL (scripts/db-test.sh)";

const SALON = "b1000000-0000-4000-8000-000000000001";
const BARBER = "b2000000-0000-4000-8000-000000000002";
const CUT = "c1000000-0000-4000-8000-000000000001";
const NAN = "a1000000-0000-4000-8000-000000000001";
const OWNER = { id: "ee400000-0000-4000-8000-000000000001" };
const DESK = { id: "ee400000-0000-4000-8000-000000000002" };
const RIVAL = { id: "ee400000-0000-4000-8000-000000000003" };
const ME = `U${"c".repeat(32)}`;

let db;
test.before(async () => {
  if (skip) return;
  process.env.SETTINGS_ENCRYPTION_KEY = "m".repeat(40);
  db = new Client({ connectionString: url });
  await db.connect();
});
test.after(async () => db && db.end());

function bangkokTuesday(ahead) {
  const d = new Date(Date.now() + 7 * 3600 * 1000);
  d.setUTCDate(d.getUTCDate() + ahead);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const as = (sub) => ({ verifyLineToken: async () => ({ sub, name: "ลูกค้า" }), notifyLine: async () => ({ sent: true }) });
async function asMember(user, slug = "bloom-hair") {
  await db.query("reset role");
  await admin.actAs(db, user);
  return admin.memberShop(db, slug);
}
async function refused(fn, status) {
  await db.query("savepoint expect_error");
  try {
    await assert.rejects(fn, (e) => e.status === status, `status ${status}`);
  } finally {
    await db.query("rollback to savepoint expect_error");
  }
}

async function setup() {
  await db.query("insert into auth.users (id) values ($1), ($2), ($3)", [OWNER.id, DESK.id, RIVAL.id]);
  await db.query("insert into public.business_members (business_id, user_id, role) values ($1, $3, 'owner'), ($1, $4, 'staff'), ($2, $5, 'owner')", [SALON, BARBER, OWNER.id, DESK.id, RIVAL.id]);
  const res = await book(db, "bloom-hair", { selected: { offeringId: CUT, resourceId: NAN, date: bangkokTuesday(3), time: "10:00" }, customer: { name: "มาลี ใจดี" }, lineIdToken: "t" }, as(ME));
  const { rows: [b] } = await db.query("update public.bookings set status = 'completed' where id = $1 returning id", [res.booking?.id ?? res.bookingId ?? res.id]);
  const { review } = await saveReview(db, "bloom-hair", { lineIdToken: "t", bookingId: b.id, rating: 4, tags: [], comment: "ดี" }, as(ME));
  const { rows: [r] } = await db.query("select id from public.reviews where booking_id = $1", [b.id]);
  return { id: r.id, bookingId: b.id, review };
}

test("members read and answer; owners hide; the customer sees the answer; hidden leaves the numbers", { skip }, async () => {
  await db.query("begin");
  try {
    const { id, bookingId } = await setup();

    let shop = await asMember(DESK); // staff
    let list = await listReviews(db, shop);
    assert.equal(list.count, 1);
    assert.equal(list.canHide, false);
    assert.equal(list.items[0].customer, "มาลี ใจดี");
    list = await updateReview(db, shop, id, { reply: "ขอบคุณค่ะ" });
    assert.equal(list.items[0].reply, "ขอบคุณค่ะ");
    await refused(() => updateReview(db, shop, id, { hidden: true }), 403);
    await refused(() => updateReview(db, shop, id, { reply: "x".repeat(601) }), 422);

    await db.query("reset role");
    assert.equal((await publicReviews(db, "bloom-hair")).items[0].reply, "ขอบคุณค่ะ");
    assert.equal((await myReview(db, "bloom-hair", { lineIdToken: "t", bookingId }, as(ME))).review.reply, "ขอบคุณค่ะ");

    shop = await asMember(OWNER);
    list = await updateReview(db, shop, id, { hidden: true });
    assert.equal(list.items[0].hidden, true);
    assert.deepEqual([list.count, list.average], [0, 0]);
    list = await updateReview(db, shop, id, { reply: "" });
    assert.equal(list.items[0].reply, null);
    await db.query("reset role");
    assert.equal((await publicReviews(db, "bloom-hair")).count, 0);
  } finally {
    await db.query("rollback");
  }
});

test("another shop's members and signed-out callers get nothing", { skip }, async () => {
  await db.query("begin");
  try {
    const { id } = await setup();
    const slug = (await db.query("select slug from public.businesses where id = $1", [BARBER])).rows[0].slug;
    const rival = await asMember(RIVAL, slug);
    assert.equal((await listReviews(db, rival)).count, 0);
    await refused(() => updateReview(db, rival, id, { reply: "hi" }), 404);
    await refused(() => updateReview(db, rival, id, { hidden: true }), 404);
    // calling the functions directly for a shop that is not theirs
    for (const sql of ["select public.shop_reviews($1)", "select public.review_reply($2, 'x')", "select public.review_set_hidden($2, true)"]) {
      await db.query("savepoint s");
      await assert.rejects(() => db.query(sql, [SALON, id]));
      await db.query("rollback to savepoint s");
    }
    await db.query("reset role");
    await db.query("set local role anon");
    await db.query("savepoint a");
    await assert.rejects(() => db.query("select public.shop_reviews($1)", [SALON]));
    await db.query("rollback to savepoint a");
  } finally {
    await db.query("reset role");
    await db.query("rollback");
  }
});
