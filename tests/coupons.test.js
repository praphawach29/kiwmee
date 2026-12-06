const test = require("node:test");
const assert = require("node:assert/strict");
const { couponValue, couponView, saveCoupon, checkCoupon, couponError, COUPON_TEXT, CODE } = require("../src/v2/coupons");

test("what a coupon takes off: percent (with a cap), baht, never more than the amount", () => {
  assert.equal(couponValue({ kind: "percent", value: 10 }, 450), 45);
  assert.equal(couponValue({ kind: "percent", value: 10, maxDiscount: 30 }, 450), 30);
  assert.equal(couponValue({ kind: "percent", value: 33.33 }, 100), 33.33);
  assert.equal(couponValue({ kind: "baht", value: 150 }, 450), 150);
  assert.equal(couponValue({ kind: "baht", value: 150 }, 100), 100);
  assert.equal(couponValue({ kind: "baht", value: 150 }, 0), 0);
  assert.equal(couponValue({ kind: "percent", value: 100 }, -5), 0);
});

test("a coupon's status follows its switch, its days and its limit", () => {
  const shop = { timezone: "Asia/Bangkok" };
  const now = new Date("2026-12-10T05:00:00Z");
  const row = { id: "x", code: "A", title: "t", kind: "baht", value: "50", max_discount: null, min_spend: "0", per_customer: 1, listed: true, active: true, used: 0, max_uses: null, starts_at: null, ends_at: null };
  const status = (over) => couponView({ ...row, ...over }, shop, now).status;
  assert.equal(status({}), "active");
  assert.equal(status({ active: false }), "off");
  assert.equal(status({ ends_at: "2026-12-09T17:00:00Z" }), "expired");
  assert.equal(status({ starts_at: "2026-12-11T17:00:00Z" }), "scheduled");
  assert.equal(status({ max_uses: 3, used: 3 }), "used_up");
  assert.equal(couponView({ ...row, ends_at: "2026-12-14T17:00:00Z" }, shop, now).endsOn, "2026-12-14", "the last day counts in full");
});

test("codes are checked before the database is asked", async () => {
  assert.ok(CODE.test("WELCOME100") && CODE.test("A-B_9") && !CODE.test("ab") && !CODE.test("has space") && !CODE.test("A".repeat(21)));
  const never = { query: async () => { throw new Error("should not be asked"); } };
  await assert.rejects(() => saveCoupon(never, { id: "s", timezone: "Asia/Bangkok" }, null, { code: "OK1", title: "", kind: "baht", value: 5 }), /ชื่อคูปอง/);
  await assert.rejects(() => saveCoupon(never, { id: "s", timezone: "Asia/Bangkok" }, null, { code: "OK1", title: "t", kind: "percent", value: 101 }), /1–100/);
  await assert.rejects(() => saveCoupon(never, { id: "s", timezone: "Asia/Bangkok" }, null, { code: "OK1", title: "t", kind: "x", value: 5 }), /% หรือเป็นบาท/);
  await assert.rejects(() => saveCoupon(never, { id: "s", timezone: "Asia/Bangkok" }, null, { code: "!", title: "t", kind: "baht", value: 5 }), /โค้ดใช้ได้เฉพาะ/);
});

test("database reasons become Thai text; other errors pass through", () => {
  for (const reason of Object.keys(COUPON_TEXT)) {
    const e = couponError({ code: "BK422", message: reason });
    assert.equal(e.status, 422);
    assert.equal(e.details.reason, reason);
  }
  const other = { code: "XX000", message: "boom" };
  assert.equal(couponError(other), other);
});
