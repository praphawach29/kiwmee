const { getParams, json, route } = require("../../../../../../src/http");
const { boundedJson } = require("../../../../../../src/security/limits");
const { getBookingPool } = require("../../../../../../src/v2/db");
const { clientKey, rateLimit } = require("../../../../../../src/v2/public-booking");
const { checkCoupon } = require("../../../../../../src/v2/coupons");

// "ใช้โค้ด" on the booking page: what would this code take off? (guessing codes is slowed down)
async function POST(request, context) {
  return route(async () => {
    const { slug } = await getParams(context);
    const body = await boundedJson(request);
    const db = getBookingPool();
    await rateLimit(db, clientKey(request), "coupon-check", 20, 600);
    return json(await checkCoupon(db, slug, body));
  });
}

module.exports = { POST };
