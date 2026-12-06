const { shopRoute } = require("../../../../../../../src/v2/admin-routes");
const { updateReview } = require("../../../../../../../src/v2/admin-reviews");

// { reply } any member · { hidden } owners only (the database checks)
const PUT = shopRoute((client, shop, body, { id }) => updateReview(client, shop, id, body), { owner: false });

module.exports = { PUT };
