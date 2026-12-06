const { getParams, json, route } = require("../../../../../src/http");
const { boundedJson } = require("../../../../../src/security/limits");
const { getBookingPool } = require("../../../../../src/v2/db");
const { clientKey, rateLimit } = require("../../../../../src/v2/public-booking");
const { myCoupons } = require("../../../../../src/v2/coupons");

// The customer's coupon page: the shop's listed codes, and (with LINE) the ones they used (src/v2/coupons.js)
async function POST(request, context) {
  return route(async () => {
    const { slug } = await getParams(context);
    const body = await boundedJson(request);
    const db = getBookingPool();
    await rateLimit(db, clientKey(request), "coupons", 30, 600);
    return json(await myCoupons(db, slug, body));
  });
}

module.exports = { POST };
