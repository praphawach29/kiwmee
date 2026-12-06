const { getParams, json, route } = require("../../../../../src/http");
const { boundedJson } = require("../../../../../src/security/limits");
const { getBookingPool } = require("../../../../../src/v2/db");
const { clientKey, rateLimit } = require("../../../../../src/v2/public-booking");
const { publicReviews, saveReview } = require("../../../../../src/v2/reviews");

// The shop's rating and latest reviews (public) · a customer's review of a finished booking (src/v2/reviews.js)
async function GET(request, context) {
  return route(async () => {
    const { slug } = await getParams(context);
    return json(await publicReviews(getBookingPool(), slug));
  });
}

async function POST(request, context) {
  return route(async () => {
    const { slug } = await getParams(context);
    const body = await boundedJson(request);
    const db = getBookingPool();
    await rateLimit(db, clientKey(request), "review", 20, 600);
    return json(await saveReview(db, slug, body));
  });
}

module.exports = { GET, POST };
