// รีวิวหลังรับบริการ (migration …004800): the customer who finished a booking rates it once, from LINE.
//
//   publicReviews   the shop's average and latest reviews (what the booking page shows)
//   myReview        the customer's own finished booking: what is there to review, and their review if any
//   saveReview      create it, or edit it within 7 days
//
// LINE's ID token says who the customer is; the booking must be theirs, at this shop, and completed.
// Hidden reviews count for nothing and show to no one but the customer who wrote them.

const { AppError, notFound } = require("../errors");
const { findShop } = require("./catalog-repository");
const { verifyLineIdToken } = require("./public-booking");
const { msToLocal } = require("./options-engine");

const EDIT_DAYS = 7;
const REVIEW_WINDOW_DAYS = 60; // a finished booking can be reviewed for this long
const DAY = 86400000;
const LIST_LIMIT = 20;

function clean(body) {
  const rating = Number(body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new AppError("VALIDATION", "กรุณาให้คะแนน 1–5 ดาว", 400);
  const tags = Array.isArray(body.tags) ? body.tags : [];
  if (tags.length > 5 || tags.some((t) => typeof t !== "string" || !t.trim() || t.length > 40)) {
    throw new AppError("VALIDATION", "เลือกหัวข้อที่ประทับใจได้ไม่เกิน 5 ข้อ", 400);
  }
  const comment = typeof body.comment === "string" ? body.comment.trim() : "";
  if (comment.length > 1000) throw new AppError("VALIDATION", "ความเห็นยาวเกิน 1,000 ตัวอักษร", 400);
  return { rating, tags: [...new Set(tags.map((t) => t.trim()))], comment: comment || null, anonymous: body.anonymous === true };
}

async function lineSub(db, body, verifyLineToken) {
  if (typeof body.lineIdToken !== "string" || !body.lineIdToken) throw new AppError("FORBIDDEN", "กรุณาเปิดจาก LINE เพื่อรีวิว", 403);
  const line = await verifyLineToken(body.lineIdToken);
  if (!line?.sub) throw new AppError("FORBIDDEN", "ยืนยันตัวตน LINE ไม่สำเร็จ กรุณาเปิดจาก LINE อีกครั้ง", 403);
  return line.sub;
}

// the customer's finished booking at this shop (any other id, or someone else's, is "not found")
async function ownBooking(db, shop, sub, bookingId) {
  if (typeof bookingId !== "string" || !/^[0-9a-f-]{36}$/i.test(bookingId)) throw notFound("ไม่พบการจองนี้");
  const { rows: [b] } = await db.query(
    `select b.id, b.status, b.start_at, b.end_at, b.customer_id, o.name as offering
       from public.bookings b
       join public.customers c on c.id = b.customer_id
       join public.offerings o on o.id = b.offering_id
      where b.id = $1 and b.business_id = $2 and c.business_id = $2 and c.line_user_id = $3`,
    [bookingId, shop.id, sub]
  );
  if (!b) throw notFound("ไม่พบการจองนี้");
  return b;
}

const view = (r, now, shop) => ({
  rating: r.rating,
  tags: r.tags,
  comment: r.comment,
  anonymous: r.anonymous,
  reply: r.reply ?? null,
  createdAt: r.created_at,
  editableUntil: new Date(new Date(r.created_at).getTime() + EDIT_DAYS * DAY).toISOString(),
  editable: now.getTime() < new Date(r.created_at).getTime() + EDIT_DAYS * DAY
});

/** { average, count, items: [{ rating, tags, comment, name, date }] } — public, no sign-in */
async function publicReviews(db, slug) {
  const shop = await findShop(db, slug);
  if (!shop) throw notFound("ไม่พบร้าน");
  const { rows: [sum] } = await db.query(
    "select count(*)::int as n, coalesce(round(avg(rating)::numeric, 1), 0)::float8 as avg from public.reviews where business_id = $1 and not hidden",
    [shop.id]
  );
  const { rows } = await db.query(
    `select r.rating, r.tags, r.comment, r.reply, r.anonymous, r.created_at, c.name
       from public.reviews r join public.customers c on c.id = r.customer_id
      where r.business_id = $1 and not r.hidden
      order by r.created_at desc limit ${LIST_LIMIT}`,
    [shop.id]
  );
  return {
    average: sum.avg,
    count: sum.n,
    items: rows.map((r) => ({
      rating: r.rating,
      tags: r.tags,
      comment: r.comment,
      reply: r.reply,
      // first word of the name only; "ลูกค้า" when they asked not to be named
      name: r.anonymous ? "ลูกค้า" : String(r.name).trim().split(/\s+/)[0],
      date: msToLocal(new Date(r.created_at).getTime(), shop.timezone).date
    }))
  };
}

/** body = { lineIdToken, bookingId } → { shop, booking, review|null, canReview } */
async function myReview(db, slug, body = {}, { now = new Date(), verifyLineToken = (t) => verifyLineIdToken(t, db) } = {}) {
  const shop = await findShop(db, slug);
  if (!shop) throw notFound("ไม่พบร้าน");
  const sub = await lineSub(db, body, verifyLineToken);
  const b = await ownBooking(db, shop, sub, body.bookingId);
  const { rows: [r] } = await db.query("select * from public.reviews where booking_id = $1", [b.id]);
  const start = msToLocal(new Date(b.start_at).getTime(), shop.timezone);
  const inWindow = now.getTime() < new Date(b.end_at).getTime() + REVIEW_WINDOW_DAYS * DAY;
  const review = r ? view(r, now, shop) : null;
  return {
    shop: { slug: shop.slug, name: shop.name },
    booking: { offering: b.offering, date: start.date, start: start.time },
    review,
    canReview: b.status === "completed" && (review ? review.editable : inWindow)
  };
}

/** body = { lineIdToken, bookingId, rating, tags, comment, anonymous } */
async function saveReview(db, slug, body = {}, { now = new Date(), verifyLineToken = (t) => verifyLineIdToken(t, db) } = {}) {
  const shop = await findShop(db, slug);
  if (!shop) throw notFound("ไม่พบร้าน");
  const sub = await lineSub(db, body, verifyLineToken);
  const b = await ownBooking(db, shop, sub, body.bookingId);
  const v = clean(body);
  if (b.status !== "completed") throw new AppError("CONFLICT", "รีวิวได้หลังรับบริการเสร็จแล้วเท่านั้น", 409);

  const { rows: [old] } = await db.query("select id, created_at from public.reviews where booking_id = $1", [b.id]);
  if (old) {
    if (now.getTime() >= new Date(old.created_at).getTime() + EDIT_DAYS * DAY) {
      throw new AppError("CONFLICT", `แก้ไขรีวิวได้ภายใน ${EDIT_DAYS} วันหลังส่งเท่านั้น`, 409);
    }
    const { rows: [r] } = await db.query(
      `update public.reviews set rating = $2, tags = $3, comment = $4, anonymous = $5, edited_at = $6 where id = $1 returning *`,
      [old.id, v.rating, v.tags, v.comment, v.anonymous, now]
    );
    return { review: view(r, now, shop), created: false };
  }
  if (now.getTime() >= new Date(b.end_at).getTime() + REVIEW_WINDOW_DAYS * DAY) {
    throw new AppError("CONFLICT", `รีวิวได้ภายใน ${REVIEW_WINDOW_DAYS} วันหลังรับบริการ`, 409);
  }
  const { rows: [r] } = await db.query(
    `insert into public.reviews (business_id, booking_id, customer_id, rating, tags, comment, anonymous, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (booking_id) do nothing returning *`,
    [shop.id, b.id, b.customer_id, v.rating, v.tags, v.comment, v.anonymous, now]
  );
  if (!r) throw new AppError("CONFLICT", "การจองนี้มีรีวิวแล้ว", 409); // two taps at once
  return { review: view(r, now, shop), created: true };
}

module.exports = { publicReviews, myReview, saveReview, EDIT_DAYS, REVIEW_WINDOW_DAYS };
