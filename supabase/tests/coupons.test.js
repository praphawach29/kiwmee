// Coupons (migration …005000) against the test database: the owner makes codes, the customer sets one
// aside when booking, the desk takes it off the bill; the limits (in all, per customer, minimum spend,
// period) hold, a booking called off gives the code back, a coupon and a points reward never share a
// bill, and one shop's codes are invisible to another shop and to anon.
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const admin = require("../../src/v2/admin-catalog");
const bookings = require("../../src/v2/admin-bookings");
const bills = require("../../src/v2/admin-bills");
const loyalty = require("../../src/v2/loyalty");
const coupons = require("../../src/v2/coupons");
const manage = require("../../src/v2/manage-booking");
const { book } = require("../../src/v2/public-booking");

const url = process.env.SUPABASE_TEST_DB_URL;
const skip = !url && "set SUPABASE_TEST_DB_URL (scripts/db-test.sh)";
const SALON = "b1000000-0000-4000-8000-000000000001";
const BARBER = "b2000000-0000-4000-8000-000000000002";
const CUT = "c1000000-0000-4000-8000-000000000001"; // 450
const NAN = "a1000000-0000-4000-8000-000000000001";
const BEE = "a1000000-0000-4000-8000-000000000002";
const OWNER = { id: "ee330000-0000-4000-8000-000000000001" };
const DESK = { id: "ee330000-0000-4000-8000-000000000002" };
const RIVAL = { id: "ee330000-0000-4000-8000-000000000003" };
const MALI = `U${"1".repeat(32)}`;
const SOMCHAI = `U${"2".repeat(32)}`;

let db;
test.before(async () => { if (!skip) { db = new Client({ connectionString: url }); await db.connect(); } });
test.after(async () => db && db.end());

function bangkokTuesday(ahead) {
  const d = new Date(Date.now() + 7 * 3600 * 1000);
  d.setUTCDate(d.getUTCDate() + ahead);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const DAY = bangkokTuesday(3);
const dayFromToday = (n) => new Date(Date.now() + 7 * 3600 * 1000 + n * 86400000).toISOString().slice(0, 10);

async function refused(fn, check) {
  await db.query("savepoint expect_error");
  try {
    await assert.rejects(fn, check);
  } finally {
    await db.query("rollback to savepoint expect_error");
  }
}
const reason = (r) => (e) => e.details?.reason === r || e.message === r;

async function as(user, slug = "bloom-hair") {
  await db.query("reset role");
  await admin.actAs(db, user);
  return admin.memberShop(db, slug);
}
const lineFor = (sub) => ({ verifyLineToken: async () => ({ sub }), notifyLine: async () => ({ sent: true }) });
async function lineBook(sub, time, extra = {}, resourceId = NAN) {
  await db.query("reset role");
  return book(db, "bloom-hair", { selected: { offeringId: CUT, resourceId, date: DAY, time }, customer: { name: "ลูกค้า" }, lineIdToken: "t", ...extra }, lineFor(sub));
}
const SAVE10 = { code: "save10", title: "ลด 10%", kind: "percent", value: 10 };
async function make(over = {}) {
  const owner = await as(OWNER);
  await coupons.saveCoupon(db, owner, null, { ...SAVE10, ...over });
}

async function inTx(fn, { programme = false } = {}) {
  await db.query("begin");
  try {
    await db.query("insert into auth.users (id) values ($1), ($2), ($3)", [OWNER.id, DESK.id, RIVAL.id]);
    await db.query("insert into public.business_members (business_id, user_id, role) values ($1, $3, 'owner'), ($1, $4, 'staff'), ($2, $5, 'owner')", [SALON, BARBER, OWNER.id, DESK.id, RIVAL.id]);
    await db.query("insert into public.brand_members (brand_id, user_id) select brand_id, $2 from public.businesses where id = $1", [SALON, OWNER.id]);
    let reward = null;
    if (programme) {
      const shop = await as(OWNER);
      await loyalty.saveProgram(db, shop, { active: true, earnMode: "per_baht", earnPerBaht: 100, earnPoints: 10, expireMonths: 12 });
      reward = (await loyalty.saveReward(db, shop, null, { name: "ส่วนลด 50 บาท", pointsCost: 30, discountBaht: 50 })).rewards[0];
    }
    return await fn({ reward });
  } finally {
    await db.query("rollback");
  }
}

test("only the owner makes coupons; the code is upper-case and unique; other shops and anon see nothing", { skip }, async () => {
  await inTx(async () => {
    const owner = await as(OWNER);
    const made = await coupons.saveCoupon(db, owner, null, { ...SAVE10, minSpend: 300, maxDiscount: 50, endsOn: dayFromToday(30) });
    assert.deepEqual(made.coupons.map((c) => [c.code, c.kind, c.value, c.maxDiscount, c.minSpend, c.status, c.used]), [["SAVE10", "percent", 10, 50, 300, "active", 0]]);
    assert.equal(made.coupons[0].endsOn, dayFromToday(30), "the last day counts in full");

    await refused(() => coupons.saveCoupon(db, owner, null, SAVE10), (e) => /มีโค้ดนี้อยู่แล้ว/.test(e.message));
    await refused(() => coupons.saveCoupon(db, owner, null, { ...SAVE10, code: "x!" }), (e) => e.status === 422);
    await refused(() => coupons.saveCoupon(db, owner, null, { ...SAVE10, code: "BIG", value: 120 }), (e) => e.status === 422);
    await refused(() => coupons.saveCoupon(db, owner, null, { ...SAVE10, code: "BACK", startsOn: dayFromToday(5), endsOn: dayFromToday(2) }), (e) => e.status === 422);

    const desk = await as(DESK);
    await refused(() => coupons.saveCoupon(db, desk, null, { ...SAVE10, code: "STAFF" }), (e) => e.status === 403);
    assert.equal((await coupons.listCoupons(db, desk)).coupons.length, 1, "staff can read them");

    // switching off keeps the history; the code does not change
    const again = await as(OWNER);
    const off = await coupons.saveCoupon(db, again, made.coupons[0].id, { ...SAVE10, code: "OTHER", active: false });
    assert.deepEqual([off.coupons[0].code, off.coupons[0].status], ["SAVE10", "off"]);

    const rival = await as(RIVAL, "gentleman-barber");
    assert.equal((await coupons.listCoupons(db, rival)).coupons.length, 0, "another shop sees none");
    await refused(() => coupons.saveCoupon(db, rival, off.coupons[0].id, SAVE10), (e) => e.status === 404);

    await db.query("reset role");
    await db.query("set local role anon");
    await refused(() => db.query("select * from public.coupons"), (e) => e.code === "42501");
    await refused(() => db.query("select * from public.coupon_uses"), (e) => e.code === "42501");
    await db.query("reset role");
  });
});

test("checking a code says why it cannot be used", { skip }, async () => {
  await inTx(async () => {
    await make({ minSpend: 300 });
    await make({ code: "LATER", startsOn: dayFromToday(3) });
    await make({ code: "GONE", endsOn: dayFromToday(-1) });
    await make({ code: "PAUSED", active: false });
    await db.query("reset role");
    const check = (code, amount = 450) => coupons.checkCoupon(db, "bloom-hair", { code, amount }, lineFor(MALI));
    const ok = await check("save10");
    assert.deepEqual([ok.code, ok.discount], ["SAVE10", 45]);
    for (const [code, amount, why] of [["SAVE10", 200, "COUPON_MIN_SPEND"], ["LATER", 450, "COUPON_NOT_STARTED"], ["GONE", 450, "COUPON_EXPIRED"], ["PAUSED", 450, "COUPON_INACTIVE"], ["NOPE", 450, "COUPON_NOT_FOUND"]]) {
      await refused(() => check(code, amount), reason(why));
    }
    // another shop's code is not found here
    await refused(() => coupons.checkCoupon(db, "gentleman-barber", { code: "SAVE10", amount: 450 }, lineFor(MALI)), reason("COUPON_NOT_FOUND"));
  });
});

test("a coupon on a booking: set aside at once, the desk takes it off and the bill closes on the lower price", { skip }, async () => {
  await inTx(async () => {
    await make();
    const made = await lineBook(MALI, "10:00", { couponCode: " save10 " });
    assert.deepEqual(made.coupon, { code: "SAVE10", title: "ลด 10%", discountBaht: 45 });

    const desk = await as(DESK);
    const listed = (await bookings.listBookings(db, desk, { from: DAY })).find((b) => b.id === made.id);
    assert.deepEqual([listed.heldCoupon.code, listed.heldCoupon.discount], ["SAVE10", 45]);
    assert.equal((await coupons.listCoupons(db, desk)).coupons[0].used, 1);

    const bill = await bills.checkoutBooking(db, desk, made.id, { payments: [{ method: "cash", amount: 405 }] });
    assert.deepEqual([Number(bill.subtotal), Number(bill.discount), Number(bill.total)], [450, 45, 405]);
    const states = (await db.query("select status from public.coupon_uses where booking_id = $1 order by status", [made.id])).rows.map((r) => r.status);
    assert.deepEqual(states, ["released", "used"], "the one set aside gave way to the one on the bill, which is now used");
  });
});

test("the desk can change the amount (the discount follows), swap the code, or leave it off", { skip }, async () => {
  await inTx(async () => {
    await make({ maxDiscount: 50 });
    await make({ code: "BAHT100", kind: "baht", value: 100 });
    const a = await lineBook(MALI, "10:00", { couponCode: "SAVE10" });
    let desk = await as(DESK);
    // the customer added a service: 600, 10% is 60 but the cap is 50
    const billA = await bills.checkoutBooking(db, desk, a.id, { subtotal: 600, payments: [{ method: "cash", amount: 550 }] });
    assert.deepEqual([Number(billA.subtotal), Number(billA.discount), Number(billA.total)], [600, 50, 550]);

    const b = await lineBook(SOMCHAI, "11:00", { couponCode: "SAVE10" }, BEE);
    desk = await as(DESK);
    const billB = await bills.checkoutBooking(db, desk, b.id, { couponCode: "BAHT100", payments: [{ method: "cash", amount: 350 }] });
    assert.equal(Number(billB.discount), 100, "the desk's code replaced the customer's");
    const states = (await db.query("select c.code, u.status from public.coupon_uses u join public.coupons c on c.id = u.coupon_id where u.booking_id = $1 order by c.code", [b.id])).rows;
    assert.deepEqual(states.map((s) => [s.code, s.status]), [["BAHT100", "used"], ["SAVE10", "released"]]);

    const c = await lineBook(`U${"3".repeat(32)}`, "13:00", { couponCode: "SAVE10" });
    desk = await as(DESK);
    const billC = await bills.checkoutBooking(db, desk, c.id, { couponCode: null, payments: [{ method: "cash", amount: 450 }] });
    assert.equal(Number(billC.discount), 0, "taken off at the desk");
    assert.deepEqual((await db.query("select status from public.coupon_uses where booking_id = $1", [c.id])).rows.map((r) => r.status), ["released"]);
  });
});

test("limits: once per customer, so many in all; a booking called off gives the code back", { skip }, async () => {
  await inTx(async () => {
    await make({ maxUses: 2 });
    const first = await lineBook(MALI, "10:00", { couponCode: "SAVE10" });
    await refused(() => lineBook(MALI, "11:00", { couponCode: "SAVE10" }, BEE), reason("COUPON_ALREADY_USED"));
    assert.equal((await db.query("select count(*)::int as n from public.bookings where business_id = $1 and customer_id = (select id from public.customers where line_user_id = $2 and business_id = $1)", [SALON, MALI])).rows[0].n, 1, "no booking made without the code");
    await lineBook(SOMCHAI, "11:00", { couponCode: "SAVE10" }, BEE);
    await refused(() => lineBook(`U${"3".repeat(32)}`, "13:00", { couponCode: "SAVE10" }), reason("COUPON_USED_UP"));

    // Mali calls the booking off: the code is hers again and a place is free
    await db.query("reset role");
    await manage.cancelManaged(db, "bloom-hair", first.manageToken, {});
    assert.equal((await db.query("select status from public.coupon_uses where booking_id = $1", [first.id])).rows[0].status, "released");
    const again = await lineBook(`U${"3".repeat(32)}`, "13:00", { couponCode: "SAVE10" });
    assert.equal(again.coupon.discountBaht, 45);
  });
});

test("a coupon and a points reward do not share a booking or a bill", { skip }, async () => {
  await inTx(async ({ reward }) => {
    await make();
    await db.query("reset role");
    await refused(() => lineBook(MALI, "10:00", { couponCode: "SAVE10", rewardId: reward.id }), reason("COUPON_WITH_REWARD"));

    // at the desk: a reward on the bill, then a code (and the other way round)
    const made = await lineBook(MALI, "11:00", {});
    await as(DESK);
    const { rows: [opened] } = await db.query("select public.open_bill($1, $2) as id", [SALON, made.id]);
    await db.query("select public.bill_apply_coupon($1, 'SAVE10')", [opened.id]);
    await refused(() => db.query("select public.bill_use_reward($1, $2)", [opened.id, reward.id]), reason("COUPON_APPLIED"));
    await db.query("select public.bill_apply_coupon($1, null)", [opened.id]);
    assert.equal(Number((await db.query("select discount from public.bills where id = $1", [opened.id])).rows[0].discount), 0);
    // a reward first, then a code: the code is refused
    const owner = await as(OWNER);
    await loyalty.adjustPoints(db, owner, { lineUserId: MALI, points: 100, note: "ทดสอบ" });
    await as(DESK);
    await db.query("select public.bill_use_reward($1, $2)", [opened.id, reward.id]);
    await refused(() => db.query("select public.bill_apply_coupon($1, 'SAVE10')", [opened.id]), reason("COUPON_WITH_REWARD"));
  }, { programme: true });
});

test("a walk-in sale takes a code at the counter; a voided bill gives it back", { skip }, async () => {
  await inTx(async () => {
    await make({ code: "OFF50", kind: "baht", value: 50, minSpend: 500, perCustomer: 5 });
    const desk = await as(DESK);
    const sale = await bills.createSale(db, desk, { amount: 1000, couponCode: "off50", payments: [{ method: "cash", amount: 950 }] });
    assert.deepEqual([Number(sale.subtotal), Number(sale.discount), Number(sale.total)], [1000, 50, 950]);
    await refused(() => bills.createSale(db, desk, { amount: 300, couponCode: "OFF50", payments: [{ method: "cash", amount: 250 }] }), reason("COUPON_MIN_SPEND"));
    await refused(() => bills.createSale(db, desk, { amount: 1000, couponCode: "NOPE", payments: [] }), reason("COUPON_NOT_FOUND"));

    // an open bill with the code, then voided
    const { rows: [open] } = await db.query("select public.open_bill($1, null, 'ขายหน้าร้าน', 800, null) as id", [SALON]);
    await db.query("select public.bill_apply_coupon($1, 'OFF50')", [open.id]);
    assert.equal((await coupons.listCoupons(db, desk)).coupons[0].used, 2);
    await db.query("select public.void_bill($1, 'ผิดพลาด')", [open.id]);
    assert.equal((await coupons.listCoupons(db, desk)).coupons[0].used, 1, "given back");
  });
});

test("the customer's coupon page: codes they can use, and the ones they used", { skip }, async () => {
  await inTx(async () => {
    await make({ endsOn: dayFromToday(10) });
    await make({ code: "SECRET", listed: false });
    await make({ code: "OLDONE", startsOn: dayFromToday(-20), endsOn: dayFromToday(-3) });
    await lineBook(MALI, "10:00", { couponCode: "SAVE10" });
    await db.query("reset role");

    const guest = await coupons.myCoupons(db, "bloom-hair", {}, lineFor(MALI));
    assert.deepEqual([guest.available.map((c) => c.code), guest.used, guest.expired.map((c) => c.code), guest.signedIn], [["SAVE10"], [], ["OLDONE"], false]);
    assert.ok(guest.available[0].daysLeft >= 10 && guest.available[0].daysLeft <= 11);

    const mali = await coupons.myCoupons(db, "bloom-hair", { lineIdToken: "t" }, lineFor(MALI));
    assert.deepEqual(mali.available.map((c) => c.code), [], "she has used hers up");
    assert.deepEqual(mali.used.map((c) => [c.code, c.status, c.discount]), [["SAVE10", "reserved", 45]]);

    const other = await coupons.myCoupons(db, "bloom-hair", { lineIdToken: "t" }, lineFor(SOMCHAI));
    assert.deepEqual([other.available.map((c) => c.code), other.used.length], [["SAVE10"], 0]);
    assert.equal((await coupons.myCoupons(db, "gentleman-barber", {}, lineFor(MALI))).available.length, 0);
  });
});
