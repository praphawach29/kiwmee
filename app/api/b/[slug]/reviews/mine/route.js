const { getParams, json, route } = require("../../../../../../src/http");
const { boundedJson } = require("../../../../../../src/security/limits");
const { getBookingPool } = require("../../../../../../src/v2/db");
const { clientKey, rateLimit } = require("../../../../../../src/v2/public-booking");
const { myReview } = require("../../../../../../src/v2/reviews");

// The customer's own finished booking and their review of it, if any
async function POST(request, context) {
  return route(async () => {
    const { slug } = await getParams(context);
    const body = await boundedJson(request);
    const db = getBookingPool();
    await rateLimit(db, clientKey(request), "review-mine", 30, 600);
    return json(await myReview(db, slug, body));
  });
}

module.exports = { POST };
