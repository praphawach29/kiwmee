// รีวิวในแดชบอร์ด (migration …004900): members read their shop's reviews and answer them; owners can take
// one off the public list. The reviews table is closed, so everything goes through functions that check
// the signed-in member.

const { AppError, notFound } = require("../errors");
const { msToLocal } = require("./options-engine");

function mapError(error) {
  if (error?.code === "BK404") return notFound("ไม่พบรีวิวนี้");
  if (error?.code === "BK422") return new AppError("UNAVAILABLE", "คำตอบยาวเกิน 600 ตัวอักษร", 422);
  if (error?.code === "42501") return new AppError("FORBIDDEN", "เฉพาะเจ้าของร้านซ่อนรีวิวได้", 403);
  return error;
}

/** { average, count, items: [...] } — hidden ones included, flagged */
async function listReviews(client, shop) {
  const { rows: [r] } = await client.query("select public.shop_reviews($1) as r", [shop.id]).catch((e) => { throw mapError(e); });
  return {
    average: r.r.average,
    count: r.r.count,
    canHide: shop.role === "owner",
    items: r.r.items.map((i) => ({ ...i, date: msToLocal(new Date(i.bookingStart).getTime(), shop.timezone).date }))
  };
}

/** body = { reply?: string|null, hidden?: boolean } — each given part is applied */
async function updateReview(client, shop, id, body = {}) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw notFound("ไม่พบรีวิวนี้");
  if (!("reply" in body) && !("hidden" in body)) throw new AppError("VALIDATION", "ไม่มีอะไรให้แก้", 400);
  if ("reply" in body && body.reply != null && typeof body.reply !== "string") throw new AppError("VALIDATION", "คำตอบไม่ถูกต้อง", 400);
  if ("hidden" in body && typeof body.hidden !== "boolean") throw new AppError("VALIDATION", "ค่าไม่ถูกต้อง", 400);
  // the review must belong to this shop (the functions check membership of the review's own shop)
  const { rows: [own] } = await client.query("select (public.shop_reviews($1)->'items') @> jsonb_build_array(jsonb_build_object('id', $2::text)) as ok", [shop.id, id]);
  if (!own.ok) throw notFound("ไม่พบรีวิวนี้");
  try {
    if ("reply" in body) await client.query("select public.review_reply($1, $2)", [id, body.reply ?? null]);
    if ("hidden" in body) await client.query("select public.review_set_hidden($1, $2)", [id, body.hidden]);
  } catch (e) {
    throw mapError(e);
  }
  return listReviews(client, shop);
}

module.exports = { listReviews, updateReview };
