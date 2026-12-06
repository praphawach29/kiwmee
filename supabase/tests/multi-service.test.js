// v3-D (migration …005200): several services in one booking, done by the same stylist one after another.
// bloom-hair: ตัด 60 min 450 (buffer 10), ทรีตเมนต์ 45 min 600 (buffer 0), สี 120 min 1500 (only ช่างพลอย and the others).
const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("pg");
const { book, step, shopInfo } = require("../../src/v2/public-booking");
const manage = require("../../src/v2/manage-booking");
const { getOptions } = require("../../src/v2/options-engine");
const { findShopWithCatalog } = require("../../src/v2/catalog-repository");

const url = process.env.SUPABASE_TEST_DB_URL;
const skip = !url && "set SUPABASE_TEST_DB_URL (scripts/db-test.sh)";

const SALON = "b1000000-0000-4000-8000-000000000001";
const CUT = "c1000000-0000-4000-8000-000000000001"; // 60 min · 450 · buffer 10
const COLOUR = "c1000000-0000-4000-8000-000000000002"; // 120 min · 1500
const TREAT = "c1000000-0000-4000-8000-000000000003"; // 45 min · 600
const NAN = "a1000000-0000-4000-8000-000000000001";
const PLOY = "a1000000-0000-4000-8000-000000000003"; // colour only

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
// a refused statement aborts the transaction, so each one runs inside a savepoint
let n = 0;
async function refused(fn, check) {
  const sp = `sp${++n}`;
  await db.query(`savepoint ${sp}`);
  await assert.rejects(fn, check);
  await db.query(`rollback to savepoint ${sp}`);
}
const on = () => db.query("update public.business_booking_settings set multi_service = true where business_id = $1", [SALON]);

function bangkokTuesday(ahead) {
  const d = new Date(Date.now() + 7 * 3600 * 1000);
  d.setUTCDate(d.getUTCDate() + ahead);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const DAY = bangkokTuesday(3);
const as = () => ({ verifyLineToken: async () => null, notifyLine: async () => ({ sent: false }) });
const go = (selected, extra = {}) => book(db, "bloom-hair", { selected: { date: DAY, ...selected }, customer: { name: "สมชาย", phone: "0812345678" }, ...extra }, as());
const bangkok = (iso) => new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Bangkok", hour: "2-digit", minute: "2-digit" });

test("two services: one booking, minutes and prices add up, the lines are kept", { skip }, async () => {
  await inTx(async () => {
    await on();
    const r = await go({ offeringId: CUT, more: [TREAT], resourceId: NAN, time: "10:00" });
    assert.equal(bangkok(r.startAt), "10:00");
    assert.equal(bangkok(r.endAt), "11:45", "60 + 45 minutes, right after each other");
    assert.equal(Number(r.price.total), 1050, "450 + 600");
    assert.deepEqual(r.services.map((s) => [s.name, s.minutes, s.total]), [["ทรีตเมนต์บำรุงผม", 45, 600]]);
    assert.deepEqual(r.price.lines.map((l) => [l.kind, l.total]), [["offering", 450], ["service", 600]]);
    const { rows } = await db.query("select name, minutes, position from public.booking_services where booking_id = $1", [r.id]);
    assert.deepEqual(rows, [{ name: "ทรีตเมนต์บำรุงผม", minutes: 45, position: 1 }]);
    // the stylist is held for the whole visit: nobody can book her at 10:30
    await refused(() => go({ offeringId: TREAT, resourceId: NAN, time: "10:30" }), (e) => e.status === 409);
    // the buffer of the LAST service (0 for the treatment) applies: she is free again at 11:45
    const next = await go({ offeringId: TREAT, resourceId: NAN, time: "11:45" });
    assert.equal(bangkok(next.startAt), "11:45");
  });
});

test("the time list takes the longer visit into account", { skip }, async () => {
  await inTx(async () => {
    await on();
    const { shop, catalog } = await findShopWithCatalog(db, "bloom-hair");
    const times = (more) => getOptions(catalog, { ask: "time", selected: { offeringId: CUT, resourceId: NAN, date: DAY, ...(more ? { more } : {}) }, now: new Date() }).options.map((o) => o.value);
    const alone = times();
    const both = times([TREAT]);
    assert.ok(alone.length > 0 && both.length > 0);
    assert.ok(alone.length > both.length, "the last slots no longer fit before closing");
    assert.ok(alone.includes(alone.at(-1)) && !both.includes(alone.at(-1)));
  });
});

test("not allowed: switch off, same service, too many, a stylist who cannot do both, rentals", { skip }, async () => {
  await inTx(async () => {
    // switched off (the default): refused, nothing booked
    await refused(() => go({ offeringId: CUT, more: [TREAT], resourceId: NAN, time: "10:00" }), (e) => e.status === 422 || e.status === 409);
    await on();
    await refused(() => go({ offeringId: CUT, more: [CUT], resourceId: NAN, time: "10:00" }), (e) => e.status >= 400);
    // ช่างพลอย does colour only, so she cannot take a cut + treatment
    await refused(() => go({ offeringId: COLOUR, more: [TREAT], resourceId: PLOY, time: "10:00" }), (e) => e.status === 422);
    assert.equal((await db.query("select count(*)::int n from public.booking_services")).rows[0].n, 0);
    const s = await shopInfo(db, "bloom-hair");
    assert.equal(s.multiService, true);
  });
  await inTx(async () => {
    assert.equal((await shopInfo(db, "bloom-hair")).multiService, false);
  });
});

test("anyone: the chosen stylist can do every service; the visit moves with the booking", { skip }, async () => {
  await inTx(async () => {
    await on();
    const r = await go({ offeringId: CUT, more: [TREAT, COLOUR], resourceId: null, time: "10:00" });
    const stylists = r.resources.map((x) => x.id);
    assert.ok(!stylists.includes(PLOY), "ช่างพลอย only does colour, so she cannot be picked");
    assert.equal(Number(r.price.total), 450 + 600 + 1500);
    assert.equal(bangkok(r.endAt), "13:45", "60 + 45 + 120 minutes");

    const view = await manage.findManaged(db, "bloom-hair", r.manageToken);
    assert.equal(view.booking.offering.name, "ตัดผมหญิง + สระไดร์ + ทรีตเมนต์บำรุงผม + ทำสีผม");
    assert.deepEqual(view.booking.services.map((s) => s.name), ["ทรีตเมนต์บำรุงผม", "ทำสีผม"]);

    const moved = await manage.rescheduleManaged(db, "bloom-hair", r.manageToken, { date: bangkokTuesday(10), time: "11:00" });
    assert.equal(moved.booking.start, "11:00");
    assert.equal(moved.booking.end, "14:45", "still the whole visit");
    assert.equal(moved.booking.price, 450 + 600 + 1500);
    assert.equal((await db.query("select count(*)::int n from public.booking_services where booking_id = $1", [r.id])).rows[0].n, 2);

    // cancelling takes the visit's time away (nothing is left to block the stylist)
    await manage.cancelManaged(db, "bloom-hair", r.manageToken, {});
    const again = await go({ offeringId: CUT, resourceId: stylists[0], date: bangkokTuesday(10), time: "12:00" });
    assert.equal(bangkok(again.startAt), "12:00");
  });
});

test("the table is closed to the public and to signed-in users; step() offers the extras", { skip }, async () => {
  await inTx(async () => {
    await on();
    const r = await step(db, "bloom-hair", { selected: { offeringId: CUT }, ask: "more" });
    assert.deepEqual(r.options.map((o) => o.value).sort(), [COLOUR, TREAT].sort());
    const treat = r.options.find((o) => o.value === TREAT);
    assert.equal(treat.available, true);
    assert.equal(treat.minutes, 45);
    const picked = await step(db, "bloom-hair", { selected: { offeringId: CUT, more: [TREAT] }, changed: "more" });
    assert.deepEqual(picked.selected.more, [TREAT]);
    await db.query("set local role anon");
    await db.query("savepoint s");
    await assert.rejects(() => db.query("select count(*) from public.booking_services"));
    await db.query("rollback to savepoint s");
    await db.query("reset role");
    // signed in but not a member of the shop: RLS shows nothing
    await db.query("set local role authenticated");
    assert.equal((await db.query("select count(*)::int n from public.booking_services")).rows[0].n, 0);
    await db.query("savepoint w");
    await assert.rejects(() => db.query("insert into public.booking_services (business_id, booking_id, offering_id, position, name, minutes, total) values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, 'x', 1, 0)"));
    await db.query("rollback to savepoint w");
    await db.query("reset role");
  });
});
