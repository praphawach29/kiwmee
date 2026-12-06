// Coupons (migration …005000, docs/DESIGN_BOOKING_V3_PLAN.md v3-B): a shop's own discount codes.
// The owner makes them in the dashboard (signed-in client, row level security); the customer types one
// when booking (the server's connection, after LINE or the phone number says who they are) and the
// desk takes it off the bill. The database does the checking (coupon_check) and the counting.

const { AppError, notFound } = require("../errors");
const { findShop } = require("./catalog-repository");
const { localToMs, msToLocal } = require("./options-engine");

const invalid = (message) => new AppError("INVALID", message, 422);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Z0-9_-]{3,20}$/;
const DAY_MS = 24 * 3600 * 1000;

const COUPON_TEXT = {
  COUPON_NOT_FOUND: "ไม่พบโค้ดนี้ ตรวจตัวสะกดอีกครั้ง",
  COUPON_INACTIVE: "โค้ดนี้ปิดใช้งานแล้ว",
  COUPON_NOT_STARTED: "โค้ดนี้ยังไม่ถึงวันเริ่มใช้",
  COUPON_EXPIRED: "โค้ดนี้หมดอายุแล้ว",
  COUPON_MIN_SPEND: "ยอดยังไม่ถึงขั้นต่ำของโค้ดนี้",
  COUPON_USED_UP: "โค้ดนี้ถูกใช้ครบสิทธิ์แล้ว",
  COUPON_ALREADY_USED: "คุณใช้โค้ดนี้ครบสิทธิ์แล้ว",
  COUPON_WITH_REWARD: "ใช้โค้ดคู่กับรางวัลจากคะแนนไม่ได้ เลือกอย่างใดอย่างหนึ่ง",
  COUPON_APPLIED: "บิลนี้ใช้คูปองอยู่แล้ว ใช้คู่กับรางวัลจากคะแนนไม่ได้ (เอาคูปองออกก่อน)"
};

function couponError(error) {
  if (["BK422", "BK404"].includes(error?.code) && COUPON_TEXT[error.message]) {
    return new AppError(error.message, COUPON_TEXT[error.message], 422, { reason: error.message });
  }
  return error;
}

/** What a coupon takes off an amount (the same rule as public.coupon_value) */
function couponValue({ kind, value, maxDiscount = null }, subtotal) {
  const s = Math.max(Number(subtotal) || 0, 0);
  const raw = kind === "percent" ? Math.min((s * Number(value)) / 100, maxDiscount ?? Infinity) : Number(value);
  return Math.round(Math.min(s, raw) * 100) / 100;
}

const cleanCode = (value) => (typeof value === "string" ? value.trim().toUpperCase() : "");

// ---------- the shop's side ----------

function localDay(ms, timezone) {
  return ms === null || ms === undefined ? null : msToLocal(ms, timezone).date;
}

function couponView(row, shop, now = new Date()) {
  const startMs = row.starts_at ? new Date(row.starts_at).getTime() : null;
  const endMs = row.ends_at ? new Date(row.ends_at).getTime() : null;
  const used = row.used ?? 0;
  let status = "active";
  if (!row.active) status = "off";
  else if (endMs !== null && endMs <= now.getTime()) status = "expired";
  else if (startMs !== null && startMs > now.getTime()) status = "scheduled";
  else if (row.max_uses !== null && row.max_uses !== undefined && used >= row.max_uses) status = "used_up";
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    kind: row.kind,
    value: Number(row.value),
    maxDiscount: row.max_discount === null || row.max_discount === undefined ? null : Number(row.max_discount),
    minSpend: Number(row.min_spend),
    startsOn: localDay(startMs, shop.timezone),
    // the last day it works (ends_at is the start of the day after)
    endsOn: endMs === null ? null : localDay(endMs - 1, shop.timezone),
    maxUses: row.max_uses ?? null,
    perCustomer: row.per_customer,
    listed: row.listed,
    active: row.active,
    used,
    status
  };
}

async function listCoupons(client, shop) {
  const { rows } = await client.query(
    `select c.*, (select count(*)::int from public.coupon_uses u where u.coupon_id = c.id and u.status in ('held', 'applied', 'used')) as used
       from public.coupons c where c.business_id = $1 order by c.active desc, c.created_at desc`,
    [shop.id]
  );
  return { coupons: rows.map((r) => couponView(r, shop)) };
}

function optionalDay(value, label) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid(`${label}ต้องเป็นวันที่`);
  return value;
}

function optionalInt(value, label, min, max) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw invalid(`${label}ต้องเป็นจำนวนเต็ม ${min}–${max}`);
  return n;
}

/**
 * Create (id null) or change a coupon. The code itself never changes (customers may have it);
 * a coupon is switched off, never deleted (the history keeps it). Owners only (row level security).
 */
async function saveCoupon(client, shop, id, input = {}) {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title || title.length > 80) throw invalid("ใส่ชื่อคูปอง (ไม่เกิน 80 ตัวอักษร)");
  const kind = input.kind === "baht" ? "baht" : input.kind === "percent" ? "percent" : null;
  if (!kind) throw invalid("เลือกว่าลดเป็น % หรือเป็นบาท");
  const value = Number(input.value);
  if (!(value > 0) || (kind === "percent" ? value > 100 : value > 1_000_000)) throw invalid(kind === "percent" ? "ลดได้ 1–100%" : "ส่วนลดต้องมากกว่า 0 บาท");
  const maxDiscount = kind === "percent" && input.maxDiscount !== undefined && input.maxDiscount !== null && input.maxDiscount !== "" ? Number(input.maxDiscount) : null;
  if (maxDiscount !== null && !(maxDiscount > 0 && maxDiscount <= 1_000_000)) throw invalid("ลดสูงสุดต้องมากกว่า 0 บาท");
  const minSpend = input.minSpend === undefined || input.minSpend === null || input.minSpend === "" ? 0 : Number(input.minSpend);
  if (!(minSpend >= 0 && minSpend <= 10_000_000)) throw invalid("ยอดขั้นต่ำไม่ถูกต้อง");
  const from = optionalDay(input.startsOn, "วันเริ่ม");
  const to = optionalDay(input.endsOn, "วันสุดท้าย");
  const startsAt = from ? new Date(localToMs(from, "00:00", shop.timezone)).toISOString() : null;
  // the last day counts in full: it ends where the next day starts
  const endsAt = to ? new Date(localToMs(to, "00:00", shop.timezone) + DAY_MS).toISOString() : null;
  if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) throw invalid("วันสุดท้ายต้องไม่ก่อนวันเริ่ม");
  const maxUses = optionalInt(input.maxUses, "จำนวนสิทธิ์รวม", 1, 1_000_000);
  const perCustomer = optionalInt(input.perCustomer, "สิทธิ์ต่อคน", 1, 100) ?? 1;
  const money = (n) => Math.round(n * 100) / 100;
  const values = [title, kind, money(value), maxDiscount === null ? null : money(maxDiscount), money(minSpend), startsAt, endsAt, maxUses, perCustomer, input.listed !== false, input.active !== false];
  try {
    if (id) {
      if (typeof id !== "string" || !UUID.test(id)) throw notFound("ไม่พบคูปองนี้");
      const { rowCount } = await client.query(
        `update public.coupons set title = $3, kind = $4, value = $5, max_discount = $6, min_spend = $7, starts_at = $8, ends_at = $9,
                                   max_uses = $10, per_customer = $11, listed = $12, active = $13
          where id = $1 and business_id = $2`,
        [id, shop.id, ...values]
      );
      if (!rowCount) throw notFound("ไม่พบคูปองนี้");
    } else {
      const code = cleanCode(input.code);
      if (!CODE.test(code)) throw invalid("โค้ดใช้ได้เฉพาะ A–Z ตัวเลข - และ _ ยาว 3–20 ตัว");
      await client.query(
        `insert into public.coupons (business_id, code, title, kind, value, max_discount, min_spend, starts_at, ends_at, max_uses, per_customer, listed, active)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [shop.id, code, ...values]
      );
    }
  } catch (error) {
    if (error.code === "42501") throw new AppError("FORBIDDEN", "เฉพาะเจ้าของร้านจัดการคูปองได้", 403);
    if (error.code === "23505") throw invalid("มีโค้ดนี้อยู่แล้ว ใช้โค้ดอื่น");
    throw error;
  }
  return listCoupons(client, shop);
}

// ---------- the customer's side ----------

async function lineOf(body, verifyLineToken) {
  if (typeof body.lineIdToken !== "string" || !body.lineIdToken) return null;
  const line = await verifyLineToken(body.lineIdToken);
  if (!line?.sub) throw new AppError("FORBIDDEN", "ยืนยันตัวตน LINE ไม่สำเร็จ กรุณาเปิดจาก LINE อีกครั้ง", 403);
  return line;
}

// who this is at the shop (for "once per customer"): the LINE account, else the phone number
async function customerOf(db, shop, { line, phone }) {
  if (line?.sub) {
    const { rows: [c] } = await db.query("select id from public.customers where business_id = $1 and line_user_id = $2", [shop.id, line.sub]);
    if (c) return c.id;
  }
  const digits = typeof phone === "string" ? phone.replace(/[\s-]/g, "") : "";
  if (/^0\d{8,9}$/.test(digits)) {
    const { rows: [c] } = await db.query("select id from public.customers where business_id = $1 and phone = $2 order by created_at limit 1", [shop.id, digits]);
    if (c) return c.id;
  }
  return null;
}

const publicView = (row, shop) => ({
  code: row.code,
  title: row.title,
  kind: row.kind,
  value: Number(row.value),
  maxDiscount: row.max_discount === null ? null : Number(row.max_discount),
  minSpend: Number(row.min_spend),
  endsOn: row.ends_at ? localDay(new Date(row.ends_at).getTime() - 1, shop.timezone) : null,
  daysLeft: row.ends_at ? Math.max(Math.ceil((new Date(row.ends_at).getTime() - Date.now()) / DAY_MS), 0) : null
});

/**
 * The customer's coupon page: { available, used, expired }. `available` are the shop's listed codes still
 * working (and not used up by this customer); `used` is what this customer used or has set aside (needs LINE).
 */
async function myCoupons(db, slug, body = {}, { verifyLineToken } = {}) {
  const shop = await findShop(db, slug);
  if (!shop) throw notFound("ไม่พบร้าน");
  const check = verifyLineToken ?? ((token) => require("./public-booking").verifyLineIdToken(token, db));
  const line = await lineOf(body, check);
  const customerId = line ? await customerOf(db, shop, { line }) : null;

  const { rows } = await db.query(
    `select c.*, public.coupon_live_uses(c.id) as live,
            case when $2::uuid is null then 0 else public.coupon_live_uses(c.id, $2::uuid) end as mine
       from public.coupons c
      where c.business_id = $1 and c.listed and c.active
        and (c.starts_at is null or c.starts_at <= now())
        and (c.ends_at is null or c.ends_at > now() - interval '60 days')
      order by c.ends_at nulls last, c.created_at desc`,
    [shop.id, customerId]
  );
  const now = Date.now();
  const available = [];
  const expired = [];
  for (const r of rows) {
    if (r.ends_at && new Date(r.ends_at).getTime() <= now) expired.push(publicView(r, shop));
    else if ((r.max_uses === null || r.live < r.max_uses) && r.mine < r.per_customer) available.push(publicView(r, shop));
  }
  let used = [];
  if (customerId) {
    const { rows: u } = await db.query(
      `select u.status, u.discount, u.updated_at, c.code, c.title, c.kind, c.value, c.max_discount, c.min_spend, c.ends_at
         from public.coupon_uses u join public.coupons c on c.id = u.coupon_id
        where u.business_id = $1 and u.customer_id = $2 and u.status in ('held', 'applied', 'used')
        order by u.created_at desc limit 30`,
      [shop.id, customerId]
    );
    used = u.map((r) => ({ ...publicView(r, shop), status: r.status === "used" ? "used" : "reserved", discount: Number(r.discount), on: localDay(new Date(r.updated_at).getTime(), shop.timezone) }));
  }
  return { available, used, expired: expired.slice(0, 10), signedIn: Boolean(line) };
}

/**
 * The booking page: what would this code take off this amount? body = { code, amount, lineIdToken?, phone? }.
 * Says why not when it cannot be used (the booking itself checks again).
 */
async function checkCoupon(db, slug, body = {}, { verifyLineToken } = {}) {
  const shop = await findShop(db, slug);
  if (!shop) throw notFound("ไม่พบร้าน");
  const code = cleanCode(body.code);
  if (!CODE.test(code)) throw new AppError("COUPON_NOT_FOUND", COUPON_TEXT.COUPON_NOT_FOUND, 422, { reason: "COUPON_NOT_FOUND" });
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount < 0 || amount > 10_000_000) throw invalid("ยอดไม่ถูกต้อง");
  const check = verifyLineToken ?? ((token) => require("./public-booking").verifyLineIdToken(token, db));
  const line = await lineOf(body, check);
  const customerId = await customerOf(db, shop, { line, phone: body.phone });
  try {
    const { rows: [r] } = await db.query("select public.coupon_check($1, $2, $3, $4) as r", [shop.id, code, amount, customerId]);
    const c = r.r;
    return { code: c.code, title: c.title, kind: c.kind, value: Number(c.value), maxDiscount: c.max_discount === null ? null : Number(c.max_discount), minSpend: Number(c.min_spend), discount: Number(c.discount) };
  } catch (error) {
    throw couponError(error);
  }
}

module.exports = { COUPON_TEXT, couponError, couponValue, couponView, listCoupons, saveCoupon, myCoupons, checkCoupon, cleanCode, CODE };
