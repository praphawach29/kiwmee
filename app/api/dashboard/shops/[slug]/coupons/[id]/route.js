const { shopRoute } = require("../../../../../../../src/v2/admin-routes");
const { saveCoupon } = require("../../../../../../../src/v2/coupons");

// Change a coupon or switch it off · owners only
const PUT = shopRoute((client, shop, body, { id }) => saveCoupon(client, shop, id, body), { owner: false });

module.exports = { PUT };
