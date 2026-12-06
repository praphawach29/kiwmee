// More services in one visit (v3-D) in the options engine: a shop open 10:00–13:00, one stylist who does a
// 60-minute cut and a 45-minute treatment, a second stylist who only cuts, and a massage (another kind).
const test = require("node:test");
const assert = require("node:assert/strict");

const { getOptions, reconcile, REASONS } = require("../src/v2/options-engine");

const now = "2026-10-26T08:00:00+07:00";
const TUE = "2026-10-27";
const A = "a0000000-0000-4000-8000-00000000000a";
const B = "a0000000-0000-4000-8000-00000000000b";
const ROOM = "a0000000-0000-4000-8000-00000000000c";
const CUT = "c0000000-0000-4000-8000-00000000000a";
const TREAT = "c0000000-0000-4000-8000-00000000000b";
const MASSAGE = "c0000000-0000-4000-8000-00000000000c";

function shop(multi = true) {
  const o = (id, name, minutes, extra = {}) => ({ id, name, duration_mode: "fixed", duration_minutes: minutes, buffer_after_minutes: 0, max_party_size: 1, active: true, ...extra });
  return {
    business: { id: "b0000000-0000-4000-8000-00000000000b", timezone: "Asia/Bangkok" },
    settings: { min_lead_minutes: 0, slot_interval_minutes: 15, max_advance_days: 30, multi_service: multi },
    flow: { entry: ["offering"], require: ["offering", "date", "time"], optional: ["resource"], then: ["customer"], options: {} },
    hours: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ day_of_week: d, is_open: true, open_time: "10:00", close_time: "13:00" })),
    closures: [], schedules: [], timeOff: [],
    resources: [
      { id: A, kind: "staff", name: "A", capacity: 1, sort_order: 1, active: true },
      { id: B, kind: "staff", name: "B", capacity: 1, sort_order: 2, active: true },
      { id: ROOM, kind: "room", name: "ห้อง", capacity: 1, sort_order: 3, active: true }
    ],
    offerings: [o(CUT, "ตัด", 60, { buffer_after_minutes: 15 }), o(TREAT, "ทรีตเมนต์", 45), o(MASSAGE, "นวด", 30)],
    requirements: [
      { offering_id: CUT, kind: "staff", customer_picks: true, units_per_booking: "one" },
      { offering_id: TREAT, kind: "staff", customer_picks: true, units_per_booking: "one" },
      { offering_id: MASSAGE, kind: "room", customer_picks: false, units_per_booking: "one" }
    ],
    offeringResources: [
      { offering_id: CUT, resource_id: A }, { offering_id: CUT, resource_id: B },
      { offering_id: TREAT, resource_id: A },
      { offering_id: MASSAGE, resource_id: ROOM }
    ],
    busy: []
  };
}
const times = (c, sel) => getOptions(c, { ask: "time", selected: { offeringId: CUT, date: TUE, ...sel }, now }).options.map((o) => o.value);

test("the extra minutes shorten the list; the visit must end by closing time", () => {
  const c = shop();
  assert.equal(times(c, {}).at(-1), "12:00", "a 60-minute cut must end by 13:00 (the buffer may run past closing)");
  // cut 60 + treatment 45 (no buffer after): must start by 11:15
  assert.equal(times(c, { more: [TREAT] }).at(-1), "11:15");
});

test("only the stylist who does every service is offered; B cannot take the treatment", () => {
  const c = shop();
  const pick = getOptions(c, { ask: "resource", selected: { offeringId: CUT, date: TUE, more: [TREAT] }, now }).options.filter((o) => o.value);
  assert.deepEqual(pick.map((o) => [o.value, o.available]), [[A, true], [B, false]]);
});

test("a service that uses another kind of resource cannot join; the switch off blocks everything", () => {
  const c = shop();
  const opts = getOptions(c, { ask: "more", selected: { offeringId: CUT }, now }).options;
  assert.deepEqual(opts.map((o) => [o.value, o.available, o.reason]), [[TREAT, true, null], [MASSAGE, false, REASONS.NOT_OFFERED]]);
  const off = getOptions(shop(false), { ask: "more", selected: { offeringId: CUT }, now }).options;
  assert.ok(off.every((o) => !o.available));
});

test("reconcile keeps the extras that fit and drops the rest with a reason", () => {
  const c = shop();
  const kept = reconcile(c, { selected: { offeringId: CUT, more: [TREAT, MASSAGE], date: TUE }, changed: "more", now });
  assert.deepEqual(kept.selected.more, [TREAT]);
  assert.deepEqual(kept.cleared.map((x) => [x.step, x.value]), [["more", MASSAGE]]);
  // a time that no longer fits after adding a service is cleared
  const late = reconcile(c, { selected: { offeringId: CUT, date: TUE, time: "11:45", more: [TREAT] }, changed: "more", now });
  assert.equal(late.selected.time, undefined);
});
