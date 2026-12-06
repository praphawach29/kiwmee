// v3-A (migration …004800, src/v2/reviews.js): one review per finished booking, only by the customer
// it belongs to (LINE, stubbed), editable for 7 days, hidden ones off the public list, the table closed.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { book } = require("../../src/v2/public-booking");
const { publicReviews, myReview, saveReview } = require("../../src/v2/reviews");
const { myBookings } = require("../../src/v2/my-bookings");
const { shopInfo } = require("../../src/v2/public-booking");

const url = process.env.SUPABASE_TEST_DB_URL;
const skip = !url && "set SUPABASE_TEST_DB_URL (scripts/db-test.sh)";

const CUT = "c1000000-0000-4000-8000-000000000001";
const NAN = "a1000000-0000-4000-8000-000000000001";
const ME = `U${"a".repeat(32)}`;
const SOMEONE = `U${"b".repeat(32)}`;
const DAY = 86400000;

let db;
test.before(async () => {
  if (skip) return;
  process.env.SETTINGS_ENCRYPTION_KEY = "m".repeat(40);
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

function bangkokTuesday(ahead) {
  const d = new Date(Date.now() + 7 * 3600 * 1000);
  d.setUTCDate(d.getUTCDate() + ahead);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const as = (sub, now) => ({ verifyLineToken: async () => ({ sub, name: "ลูกค้า" }), notifyLine: async () => ({ sent: true }), ...(now ? { now } : {}) });

async function finished(sub, time = "10:00", status = "completed") {
  const res = await book(db, "bloom-hair", { selected: { offeringId: CUT, resourceId: NAN, date: bangkokTuesday(3), time }, customer: { name: "สมชาย ใจดี" }, lineIdToken: "t" }, as(sub));
  const { rows: [b] } = await db.query("update public.bookings set status = $2 where id = $1 returning id, end_at", [res.booking?.id ?? res.bookingId ?? res.id, status]);
  return b;
}
const ok = { rating: 5, tags: ["✨ ผลงานตรงใจ"], comment: "ดีมาก" };
const send = (sub, bookingId, extra = {}, now) => saveReview(db, "bloom-hair", { lineIdToken: "t", bookingId, ...ok, ...extra }, as(sub, now));

test("a finished booking is reviewed once by its customer; the summary and list show it", { skip }, async () => {
  await inTx(async () => {
    const b = await finished(ME);
    const r = await send(ME, b.id);
    assert.equal(r.created, true);
    const again = await send(ME, b.id, { rating: 4, comment: "แก้ไข" });
    assert.equal(again.created, false);
    assert.equal(again.review.rating, 4);
    assert.equal((await db.query("select count(*)::int n from public.reviews where booking_id = $1", [b.id])).rows[0].n, 1);

    assert.deepEqual((await shopInfo(db, "bloom-hair")).rating, { average: 4, count: 1 }, "the booking page header");
    const pub = await publicReviews(db, "bloom-hair");
    assert.equal(pub.count, 1);
    assert.equal(pub.average, 4);
    assert.equal(pub.items[0].name, "สมชาย"); // first word only
    const anon = await send(ME, b.id, { anonymous: true });
    assert.equal(anon.review.anonymous, true);
    assert.equal((await publicReviews(db, "bloom-hair")).items[0].name, "ลูกค้า");
  });
});

test("not yours, not finished, not valid: refused", { skip }, async () => {
  await inTx(async () => {
    const b = await finished(ME);
    await assert.rejects(() => send(SOMEONE, b.id), (e) => e.status === 404, "someone else's booking");
    await assert.rejects(() => send(ME, "00000000-0000-4000-8000-000000000000"), (e) => e.status === 404);
    await assert.rejects(() => send(ME, "nope"), (e) => e.status === 404);
    const pending = await finished(ME, "12:00", "confirmed");
    await assert.rejects(() => send(ME, pending.id), (e) => e.status === 409, "not completed yet");
    for (const bad of [{ rating: 0 }, { rating: 6 }, { rating: 2.5 }, { tags: ["a", "b", "c", "d", "e", "f"] }, { comment: "x".repeat(1001) }]) {
      await assert.rejects(() => send(ME, b.id, bad), (e) => e.status === 400);
    }
    await assert.rejects(() => saveReview(db, "bloom-hair", { bookingId: b.id, ...ok }, as(ME)), (e) => e.status === 403, "no LINE token");
    assert.equal((await db.query("select count(*)::int n from public.reviews")).rows[0].n, 0);
  });
});

test("edits close after 7 days, reviews after 60; a hidden review leaves the public numbers", { skip }, async () => {
  await inTx(async () => {
    const b = await finished(ME);
    const t0 = new Date();
    await send(ME, b.id, {}, t0);
    await assert.rejects(() => send(ME, b.id, { rating: 1 }, new Date(t0.getTime() + 8 * DAY)), (e) => e.status === 409);
    const mine = await myReview(db, "bloom-hair", { lineIdToken: "t", bookingId: b.id }, as(ME, new Date(t0.getTime() + 8 * DAY)));
    assert.equal(mine.review.rating, 5);
    assert.equal(mine.canReview, false);

    const late = await finished(ME, "14:00");
    await assert.rejects(() => send(ME, late.id, {}, new Date(new Date(late.end_at).getTime() + 61 * DAY)), (e) => e.status === 409);

    await db.query("update public.reviews set hidden = true where booking_id = $1", [b.id]);
    const pub = await publicReviews(db, "bloom-hair");
    assert.deepEqual([pub.count, pub.average, pub.items.length], [0, 0, 0]);
    assert.equal((await shopInfo(db, "bloom-hair")).rating, null);
  });
});

test("my bookings carry the booking id and whether it is reviewed", { skip }, async () => {
  await inTx(async () => {
    const b = await finished(ME);
    await db.query("update public.bookings set start_at = start_at - interval '30 days', end_at = end_at - interval '30 days' where id = $1", [b.id]);
    const before = await myBookings(db, "bloom-hair", { lineIdToken: "t" }, as(ME));
    assert.deepEqual(before.past.map((x) => [x.id, x.reviewed]), [[b.id, false]]);
    await send(ME, b.id, {}, new Date());
    const after = await myBookings(db, "bloom-hair", { lineIdToken: "t" }, as(ME));
    assert.equal(after.past[0].reviewed, true);
  });
});

test("the table is closed to the public and to signed-in users", { skip }, async () => {
  await inTx(async () => {
    for (const role of ["anon", "authenticated"]) {
      await db.query(`set local role ${role}`);
      await db.query("savepoint s");
      await assert.rejects(() => db.query("select count(*) from public.reviews"));
      await db.query("rollback to savepoint s");
      await db.query("reset role");
    }
  });
});
