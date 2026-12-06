const { shopRoute } = require("../../../../../../src/v2/admin-routes");
const { listReviews } = require("../../../../../../src/v2/admin-reviews");

// The shop's reviews (members), hidden ones included
const GET = shopRoute((client, shop) => listReviews(client, shop), { owner: false, read: true });

module.exports = { GET };
