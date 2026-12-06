// The shop's bookings page (app/dashboard/[slug], "การจอง"): see the day's bookings, take a phone
// or walk-in booking, record one afterwards, move, cancel, and mark arrivals, finished visits and
// no-shows.
//
// Like admin-catalog.js, every function takes a client already running as the signed-in user, so
// RLS limits reads to the user's shops and the booking RPCs check membership again. Staff members
// may use all of this (front desk work); only the catalog is owner-only.

const { AppError, badRequest, notFound } = require("../errors");
const { loadCatalog } = require("./catalog-repository");
const { getOptions, localToMs, msToLocal } = require("./options-engine");
const { issueToken } = require("./manage-booking");

const DAY_MS = 24 * 3600 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const THAI_PHONE = /^0\d{8,9}$/;
const STATUSES = ["checked_in", "completed", "no_show", "confirmed"];
const PAST_STATUSES = ["completed", "checked_in", "no_show"];

// What the booking RPCs answer (BK409 / BK422 / BK404 with a reason code), for the shop to read
const REASON_TEXT = {
  FULLY_BOOKED: "ช่วงเวลานี้มีการจองแล้ว",
  HOLD_EXPIRED: "การจองนี้หมดเวลารอชำระเงินแล้ว",
  BUSINESS_CLOSED: "ร้านปิดในวันหรือช่วงเวลานั้น",
  STAFF_OFF: "ช่าง/สนามที่เลือกไม่อยู่ช่วงเวลานั้น",
  NOT_OFFERED: "ช่าง/สนามที่เลือกไม่ได้ทำบริการนี้",
  NO_WORKING_WINDOW: "เวลานี้อยู่นอกเวลาทำการ หรือนอกเวลาทำงานของช่าง/สนาม",
  PAST_WORKING_HOURS: "เลยเวลาที่รับจองแล้ว",
  OUTSIDE_BOOKING_WINDOW: "เวลานี้ผ่านไปแล้ว หรือไกลกว่าที่ร้านเปิดให้จองล่วงหน้า",
  INVALID_TIME: "เวลาเริ่มไม่ตรงกับช่วงเวลาของร้าน",
  INVALID_DURATION: "ระยะเวลาไม่ถูกต้องสำหรับบริการนี้",
  INVALID_PARTY_SIZE: "จำนวนคนเกินที่บริการนี้รับได้",
  CUSTOMER_NAME_REQUIRED: "กรุณากรอกชื่อลูกค้า",
  NOT_IN_PAST: "เวลานี้ยังไม่ถึง บันทึกเป็นการจองปกติแทน",
  BILL_CLOSED: "การจองนี้ปิดบิลแล้ว ย้อนสถานะไม่ได้ (ใช้คืนเงินแทน)",
  NOT_CHANGEABLE: "การจองนี้เปลี่ยนสถานะแบบนี้ไม่ได้แล้ว",
  NOT_FOUND: "ไม่พบการจองนี้",
  ADDON_UNAVAILABLE: "ของ/คนที่ตัวเลือกเสริมต้องใช้ไม่ว่างในเวลานั้น",
  ADDON_INVALID: "ตัวเลือกเสริมนี้ใช้กับบริการนี้ไม่ได้ หรือเลือกเกินจำนวน",
  ADDON_GROUP_RULE: "จำนวนตัวเลือกเสริมที่เลือกเกินที่กลุ่มกำหนด",
  INVALID_AMOUNT: "ยอดมัดจำมากกว่าราคาการจอง หรือวิธีชำระไม่ถูกต้อง"
};

function rpcError(error) {
  const status = { BK409: 409, BK422: 422, BK404: 404 }[error?.code];
  if (!status) return error;
  return new AppError(error.code === "BK409" ? "CONFLICT" : "UNAVAILABLE", REASON_TEXT[error.message] ?? error.message, status, { reason: error.message });
}

async function rpc(client, sql, params) {
  try {
    return (await client.query(sql, params)).rows[0];
  } catch (error) {
    throw rpcError(error);
  }
}

const invalid = (message) => new AppError("INVALID", message, 422);

function date(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid("วันที่ต้องเป็น YYYY-MM-DD");
  return value;
}

function time(value) {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw invalid("เวลาต้องเป็น HH:MM");
  return value;
}

function optionalId(value, label) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !UUID.test(value)) throw badRequest(`${label}ไม่ถูกต้อง`);
  return value;
}

function optionalInt(value, label, max = 1440) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw invalid(`${label}ไม่ถูกต้อง`);
  return n;
}

const startAt = (shop, d, t) => new Date(localToMs(date(d), time(t), shop.timezone)).toISOString();

/**
 * Add-ons for a booking the shop takes itself: { "<addon id>": quantity }, as the public page sends.
 * Prices, the group's min/max and whether the equipment is free are all checked again by the RPC.
 */
function cleanAddons(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw badRequest("ตัวเลือกเสริมไม่ถูกต้อง");
  const out = {};
  for (const [id, quantity] of Object.entries(value)) {
    if (!UUID.test(id)) throw badRequest("ตัวเลือกเสริมไม่ถูกต้อง");
    const n = Number(quantity);
    if (!Number.isInteger(n) || n < 0 || n > 1000) throw badRequest("จำนวนตัวเลือกเสริมไม่ถูกต้อง");
    if (n > 0) out[id] = n;
  }
  return Object.keys(out).length ? out : null;
}

async function ownBooking(client, shop, id) {
  if (typeof id !== "string" || !UUID.test(id)) throw notFound("ไม่พบการจองนี้");
  const { rows } = await client.query("select id from public.bookings where id = $1 and business_id = $2", [id, shop.id]);
  if (!rows[0]) throw notFound("ไม่พบการจองนี้");
}

/** Bookings that start on `from` (shop's local date) and the `days - 1` days after it. */
async function listBookings(client, shop, { from, days = 1 } = {}) {
  const fromMs = localToMs(date(from), "00:00", shop.timezone);
  const n = Math.min(Math.max(Number(days) || 1, 1), 31);
  // every booking that touches the days: a rental over several days shows on each of them
  return queryBookings(client, shop, "b.start_at < $3 and b.end_at > $2", [new Date(fromMs).toISOString(), new Date(fromMs + n * DAY_MS).toISOString()]);
}

/**
 * The month view on the bookings page: for each day from `from` (up to 42 days), how many bookings
 * touch it and how many of those still wait for the shop (held/pending). Counts only — the day's
 * list comes from listBookings. Runs as the member (RLS: their own shop only).
 */
async function bookingDays(client, shop, { from, days = 42 } = {}) {
  const n = Math.min(Math.max(Number(days) || 1, 1), 42);
  const { rows } = await client.query(
    `select d::date::text as date,
            count(b.id)::int as count,
            count(b.id) filter (where b.status in ('held', 'pending'))::int as waiting
       from generate_series($2::date, $2::date + ($3::int - 1), interval '1 day') d
       left join public.bookings b
         on b.business_id = $1
        and b.status in ('held', 'pending', 'confirmed', 'checked_in', 'completed')
        and b.start_at < ((d + interval '1 day')::timestamp at time zone $4)
        and b.end_at > (d::timestamp at time zone $4)
      group by d order by d`,
    [shop.id, date(from), n, shop.timezone]
  );
  return rows;
}

const BOOKING_REF = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8})$/;

/**
 * One booking of this shop from what the check-in QR carries (the booking's id) or the 8-character
 * booking code printed under it, for the scanner at the desk. null when there is none.
 */
async function findBooking(client, shop, ref) {
  const value = String(ref ?? "").trim().toLowerCase();
  if (!BOOKING_REF.test(value)) throw new AppError("INVALID", "รหัสการจองไม่ถูกต้อง", 422);
  const rows = value.length === 8
    ? await queryBookings(client, shop, "b.id::text like $2", [`${value}-%`])
    : await queryBookings(client, shop, "b.id = $2::uuid", [value]);
  return rows.length === 1 ? rows[0] : null;
}

async function queryBookings(client, shop, where, params) {
  const { rows } = await client.query(
    `select b.id, b.status, b.start_at, b.end_at, b.party_size, b.source, b.notes, b.hold_expires_at,
            b.manage_token_hash is not null as has_link,
            b.deposit_due::float8 as deposit_due,
            (select count(*)::int from public.payment_slips ps where ps.booking_id = b.id) as slips,
            (select json_build_object('status', ps.check_status, 'reasons', ps.check_reasons, 'amount', ps.paid_amount, 'paidAt', ps.paid_at, 'receiver', ps.receiver)
               from public.payment_slips ps where ps.booking_id = b.id order by ps.created_at desc limit 1) as slip_check,
            (b.price_snapshot->>'total')::float8 as price, b.offering_id, o.name as offering_name,
            coalesce(b.customer_name, c.name) as customer_name, c.phone as customer_phone, c.line_user_id is not null as from_line,
            b.customer_note,
            (select h.reason from public.booking_status_history h where h.booking_id = b.id
              order by h.created_at desc, (h.to_status = b.status) desc limit 1) as status_reason,
            (select json_build_object('id', bl.id, 'status', bl.status, 'total', bl.total,
                                      'paid', coalesce((select sum(p.amount) from public.bill_payments p where p.bill_id = bl.id and p.kind <> 'refund'), 0))
               from public.bills bl where bl.booking_id = b.id and bl.status <> 'void') as bill,
            coalesce((select json_agg(json_build_object('id', r.id, 'name', r.name, 'kind', r.kind) order by r.sort_order, r.name)
                        from public.booking_resources br join public.resources r on r.id = br.resource_id
                       where br.booking_id = b.id and br.addon_id is null), '[]'::json) as resources,
            coalesce((select json_agg(json_build_object('name', ba.name, 'quantity', ba.quantity, 'total', ba.total) order by ba.name)
                        from public.booking_addons ba where ba.booking_id = b.id), '[]'::json) as addons,
            coalesce((select json_agg(json_build_object('name', bs.name, 'minutes', bs.minutes, 'total', bs.total) order by bs.position)
                        from public.booking_services bs where bs.booking_id = b.id), '[]'::json) as services,
            o.required_documents,
            (select count(*)::int from public.booking_documents d where d.booking_id = b.id) as documents,
            (select json_build_object('name', r.name, 'points', -sum(l.points)::int)
               from public.loyalty_ledger l left join public.loyalty_rewards r on r.id = l.reward_id
              where l.booking_id = b.id and l.bill_id is null and l.kind in ('hold', 'release')
              group by r.name having sum(l.points) < 0 limit 1) as held,
            (select json_build_object('code', cu.code, 'title', cu.title, 'kind', cu.kind, 'value', cu.value::float8, 'maxDiscount', cu.max_discount::float8,
                                      'minSpend', cu.min_spend::float8, 'discount', u.discount::float8)
               from public.coupon_uses u join public.coupons cu on cu.id = u.coupon_id
              where u.booking_id = b.id and u.status = 'held' limit 1) as held_coupon
       from public.bookings b
       join public.offerings o on o.id = b.offering_id
       join public.customers c on c.id = b.customer_id
      where b.business_id = $1 and ${where}
      order by b.start_at, coalesce(b.customer_name, c.name)`,
    [shop.id, ...params]
  );
  return rows.map((b) => {
    const start = msToLocal(new Date(b.start_at).getTime(), shop.timezone);
    const end = msToLocal(new Date(b.end_at).getTime(), shop.timezone);
    return {
      id: b.id,
      status: b.status,
      date: start.date,
      start: start.time,
      end: end.time,
      endDate: end.date,
      startAt: b.start_at,
      endAt: b.end_at,
      partySize: b.party_size,
      source: b.source,
      notes: b.notes,
      statusReason: b.status_reason,
      bill: b.bill ? { id: b.bill.id, status: b.bill.status, total: Number(b.bill.total), paid: Number(b.bill.paid) } : null,
      holdExpiresAt: b.hold_expires_at,
      price: b.price,
      offering: { id: b.offering_id, name: b.offering_name },
      customer: { name: b.customer_name, phone: b.customer_phone, fromLine: b.from_line },
      // "ฝากถึงร้าน" from the booking page (migration …003900)
      note: b.customer_note ?? null,
      resources: b.resources,
      addons: b.addons.map((a) => ({ name: a.name, quantity: a.quantity, total: Number(a.total) })),
      services: b.services.map((s) => ({ name: s.name, minutes: s.minutes, total: Number(s.total) })),
      // the customer already has a link (from booking online, or one the shop sent)
      hasLink: b.has_link,
      depositDue: b.deposit_due,
      slips: b.slips,
      // the latest slip's automatic check (migration …003300): null when slips are not checked
      slipCheck: b.slip_check?.status ? { status: b.slip_check.status, reasons: b.slip_check.reasons ?? [], amount: b.slip_check.amount === null ? null : Number(b.slip_check.amount), paidAt: b.slip_check.paidAt, receiver: b.slip_check.receiver } : null,
      // a rental's ID / licence (design 11.7 E3): how many asked for, how many in
      documents: b.required_documents?.length ? { asked: b.required_documents.length, received: b.documents } : null,
      // the customer chose a reward with their points when booking (migration …003200)
      heldReward: b.held ?? null,
      // the customer typed a coupon code when booking (migration …005000)
      heldCoupon: b.held_coupon ?? null
    };
  });
}

/** Start times that are free for this offering on this day (a helper for the shop's forms). */
async function freeTimes(client, shop, query = {}, now = new Date()) {
  const offeringId = optionalId(query.offeringId, "บริการ");
  if (!offeringId) throw invalid("เลือกบริการก่อน");
  const catalog = await loadCatalog(client, shop);
  const selected = { offeringId, date: date(query.date) };
  const resourceId = optionalId(query.resourceId, "ช่าง/สนาม");
  if (resourceId) selected.resourceId = resourceId;
  const duration = optionalInt(query.durationMinutes, "ระยะเวลา", 90 * 1440);
  if (duration) selected.durationMinutes = duration;
  const party = optionalInt(query.partySize, "จำนวนคน", 1000);
  if (party) selected.partySize = party;
  const result = getOptions(catalog, { ask: "time", selected, now, excludeBookingId: optionalId(query.excludeBookingId, "การจอง") ?? undefined });
  return { times: result.options.map((o) => o.value), reason: result.reason };
}

/**
 * A booking the shop takes itself (phone call, walk-in): no lead time, any start minute.
 * A start time that has already passed records the visit afterwards, as `status` (completed by
 * default, or checked_in / no_show), up to a year back.
 */
async function createBooking(client, shop, input = {}, now = new Date()) {
  const name = typeof input.customer?.name === "string" ? input.customer.name.trim().slice(0, 100) : "";
  const phone = typeof input.customer?.phone === "string" ? input.customer.phone.replace(/[\s-]/g, "") : "";
  if (!name) throw invalid("กรุณากรอกชื่อลูกค้า");
  if (phone && !THAI_PHONE.test(phone)) throw invalid("เบอร์โทรต้องเป็นตัวเลข 9–10 หลัก ขึ้นต้นด้วย 0");
  const offeringId = optionalId(input.offeringId, "บริการ");
  if (!offeringId) throw invalid("เลือกบริการ");
  const notes = typeof input.notes === "string" && input.notes.trim() ? input.notes.trim().slice(0, 500) : null;
  const addons = cleanAddons(input.addons);
  const start = startAt(shop, input.date, input.time);
  if (new Date(start) < now) {
    const status = input.status ?? "completed";
    if (!PAST_STATUSES.includes(status)) throw badRequest("สถานะไม่ถูกต้อง");
    // record_past_booking stores a finished visit; there is no add-on row to hold equipment for it
    if (addons) throw invalid("บันทึกย้อนหลังยังไม่รองรับตัวเลือกเสริม — เพิ่มตอนปิดบิลแทน");
    const past = await rpc(client, "select public.record_past_booking($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9) as booking", [
      shop.id,
      offeringId,
      start,
      JSON.stringify({ name, phone: phone || null }),
      status,
      optionalId(input.resourceId, "ช่าง/สนาม"),
      optionalInt(input.durationMinutes, "ระยะเวลา", 90 * 1440),
      optionalInt(input.partySize, "จำนวนคน", 1000) ?? 1,
      notes
    ]);
    return { id: past.booking.id, status };
  }
  const row = await rpc(
    client,
    "select public.create_booking($1, $2, $3, $4::jsonb, $5, $6, $7, false, 'admin', $8, $9::jsonb) as booking",
    [
      shop.id,
      offeringId,
      start,
      JSON.stringify({ name, phone: phone || null }),
      optionalId(input.resourceId, "ช่าง/สนาม"),
      optionalInt(input.durationMinutes, "ระยะเวลา", 90 * 1440),
      optionalInt(input.partySize, "จำนวนคน", 1000) ?? 1,
      notes,
      addons ? JSON.stringify(addons) : null
    ]
  );
  // the customer's own link, for the shop to send them right away
  const link = await attachLink(client, row.booking.id);
  return { id: row.booking.id, status: row.booking.status, manageToken: link.token, managePath: `/b/${shop.slug}/manage/${link.token}` };
}

async function attachLink(client, id) {
  const link = issueToken();
  await rpc(client, "select public.issue_manage_link($1, $2)", [id, link.hash]);
  return link;
}

/**
 * A new link for the customer to see, move or cancel this booking themselves. Only the hash is
 * kept, so the link is shown once; issuing another one makes the earlier link stop working.
 */
async function issueManageLink(client, shop, id) {
  await ownBooking(client, shop, id);
  const link = await attachLink(client, id);
  return { id, manageToken: link.token, managePath: `/b/${shop.slug}/manage/${link.token}` };
}

async function rescheduleBooking(client, shop, id, input = {}) {
  await ownBooking(client, shop, id);
  // where it was, for the customer's LINE card ("จากเดิม …")
  const { rows: [before] } = await client.query("select start_at, end_at from public.bookings where id = $1 and business_id = $2", [id, shop.id]);
  await rpc(client, "select public.reschedule_booking($1, $2, $3, $4, 'admin') as booking", [
    id,
    startAt(shop, input.date, input.time),
    optionalId(input.resourceId, "ช่าง/สนาม"),
    optionalInt(input.durationMinutes, "ระยะเวลา", 90 * 1440)
  ]);
  const { rows: [after] } = await client.query("select start_at from public.bookings where id = $1", [id]);
  const moved = before && after && new Date(before.start_at).getTime() !== new Date(after.start_at).getTime();
  return { id, previous: moved ? { startAt: before.start_at, endAt: before.end_at } : null };
}

async function cancelBooking(client, shop, id, input = {}) {
  await ownBooking(client, shop, id);
  const given = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 200) : null;
  await rpc(client, "select public.cancel_booking($1, $2) as booking", [id, given ?? "ยกเลิกโดยร้าน"]);
  return { id, reason: given };
}

async function setStatus(client, shop, id, input = {}) {
  await ownBooking(client, shop, id);
  if (!STATUSES.includes(input.status)) throw badRequest("สถานะไม่ถูกต้อง");
  await rpc(client, "select public.set_booking_status($1, $2) as booking", [id, input.status]);
  return { id, status: input.status };
}

/**
 * The deposit is in (the shop checked the slip, or took it another way): the booking is confirmed and
 * the amount goes on its bill as a deposit. input = { amount?, method? } (default: deposit_due, transfer)
 */
async function confirmDeposit(client, shop, id, input = {}) {
  await ownBooking(client, shop, id);
  let amount = null;
  if (input.amount !== undefined && input.amount !== null && input.amount !== "") {
    amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount < 0) throw invalid("ยอดมัดจำต้องเป็นตัวเลขไม่ติดลบ");
  }
  const method = input.method ?? "transfer";
  if (!["cash", "transfer", "card", "online"].includes(method)) throw badRequest("วิธีชำระไม่ถูกต้อง");
  await rpc(client, "select public.confirm_deposit($1, $2, $3) as booking", [id, amount, method]);
  return { id, status: "confirmed" };
}

/**
 * The LINE card for a booking whose customer booked inside LINE: { to, card } or null (no LINE id).
 * Read as the signed-in member; sending is the caller's job (it needs the platform's token).
 */
async function lineCard(client, shop, id, kind, { previous = null, reason = null, link = null } = {}) {
  const { rows } = await client.query(
    `select b.start_at, b.end_at, (b.price_snapshot->>'total')::float8 as total, o.name as offering, c.line_user_id,
            (select address from public.businesses where id = b.business_id) as address,
            (select map_url from public.businesses where id = b.business_id) as map_url,
            coalesce((select array_agg(r.name order by r.sort_order, r.name) from public.booking_resources br
                        join public.resources r on r.id = br.resource_id
                       where br.booking_id = b.id and br.addon_id is null), '{}') as resources,
            (select r.kind from public.booking_resources br join public.resources r on r.id = br.resource_id
              where br.booking_id = b.id and br.addon_id is null order by r.sort_order, r.name limit 1) as resource_kind,
            coalesce((select json_agg(json_build_object('name', ba.name, 'quantity', ba.quantity) order by ba.name)
                        from public.booking_addons ba where ba.booking_id = b.id), '[]'::json) as addons
       from public.bookings b
       join public.offerings o on o.id = b.offering_id
       join public.customers c on c.id = b.customer_id
      where b.id = $1 and b.business_id = $2`,
    [id, shop.id]
  );
  const b = rows[0];
  if (!b?.line_user_id) return null;
  const { bookingCard } = require("./line-notify");
  return {
    to: b.line_user_id,
    card: bookingCard({
      kind,
      shop: { name: shop.name, timezone: shop.timezone },
      booking: { offering: b.offering, startAt: b.start_at, endAt: b.end_at, resources: b.resources, resourceKind: b.resource_kind, addons: b.addons, total: b.total ?? 0, deposit: null, previous, reason },
      link,
      directions: require("./directions").directionsLink({ address: b.address, mapUrl: b.map_url })
    })
  };
}

/**
 * The shop moved (kind "moved") or cancelled ("cancelled") a booking from the dashboard: a customer who
 * booked inside LINE gets a card there. The moved card's button is their own booking link (kept
 * encrypted since migration …002300), the cancelled card's is the shop's page to book again.
 * db = the server's pool (reads the platform's LINE settings). Never throws: the change is already made,
 * so a card that cannot go out only says why ({ sent: false, reason }); null = not a LINE customer.
 */
async function notifyChange(client, shop, id, kind, { previous = null, reason = null, db, env = process.env, push = null } = {}) {
  try {
    const { rows: [b] } = await client.query(
      `select b.line_manage_token, c.line_user_id from public.bookings b join public.customers c on c.id = b.customer_id
        where b.id = $1 and b.business_id = $2`,
      [id, shop.id]
    );
    if (!b?.line_user_id) return null;
    const { manageLink, shopLink, openLink, pushLine } = require("./line-notify");
    let link = null;
    if (kind === "moved") {
      const token = openLink(id, b.line_manage_token, env);
      link = token ? await manageLink(db, { slug: shop.slug, token }, { env }) : null;
    } else {
      link = await shopLink(db, { slug: shop.slug }, { env });
    }
    const moved = previous && kind === "moved" ? previous : null;
    const message = await lineCard(client, shop, id, kind, { previous: moved, reason, link });
    const send = push ?? ((to, messages) => pushLine(db, to, messages, { env, businessId: shop.id }));
    return await send(message.to, [message.card]);
  } catch (error) {
    console.error("[line-notify] shop change card not sent:", error.message);
    return { sent: false, reason: "ERROR" };
  }
}

/** A slip the customer sent (newest first: n = 0), as stored: WebP bytes, or null */
async function getSlip(client, shop, id, n = 0) {
  await ownBooking(client, shop, id);
  const index = Math.min(Math.max(Number(n) || 0, 0), 4);
  const { rows } = await client.query(
    "select image, created_at, (select count(*)::int from public.payment_slips where booking_id = $1) as total from public.payment_slips where booking_id = $1 and business_id = $2 order by created_at desc offset $3 limit 1",
    [id, shop.id, index]
  );
  return rows[0] ? { image: rows[0].image, createdAt: rows[0].created_at, total: rows[0].total } : null;
}

module.exports = { listBookings, bookingDays, findBooking, freeTimes, createBooking, rescheduleBooking, cancelBooking, setStatus, issueManageLink, confirmDeposit, getSlip, lineCard, notifyChange, REASON_TEXT };
