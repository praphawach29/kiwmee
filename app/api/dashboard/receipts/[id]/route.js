const { brandRoute } = require("../../../../../src/v2/admin-routes");
const { getReceipt } = require("../../../../../src/v2/receipts");

// ใบเสร็จหนึ่งใบสำหรับพิมพ์ (เจ้าของแบรนด์นั้นเท่านั้น)
const GET = brandRoute((client, body, params, user) => getReceipt(params.id, user.id), { read: true });

module.exports = { GET };
