const { shopRoute } = require("../../../../../../src/v2/admin-routes");
const { listCoupons, saveCoupon } = require("../../../../../../src/v2/coupons");

// The shop's coupon codes (migration …005000) · POST makes one (owners only: row level security)
const GET = shopRoute((client, shop) => listCoupons(client, shop), { owner: false, read: true });
const POST = shopRoute((client, shop, body) => saveCoupon(client, shop, null, body), { owner: false });

module.exports = { GET, POST };
