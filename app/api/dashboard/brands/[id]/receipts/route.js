const { brandRoute } = require("../../../../../../src/v2/admin-routes");
const { listReceipts } = require("../../../../../../src/v2/receipts");

// ใบเสร็จของแบรนด์ (เจ้าของเท่านั้น) + ข้อมูลผู้ซื้อที่ตั้งไว้
const GET = brandRoute((client, body, params, user) => listReceipts(params.id, user.id), { read: true });

module.exports = { GET };
