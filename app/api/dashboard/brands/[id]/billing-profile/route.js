const { brandRoute } = require("../../../../../../src/v2/admin-routes");
const { saveProfile } = require("../../../../../../src/v2/receipts");

// ชื่อ/ที่อยู่/เลขผู้เสียภาษีที่จะพิมพ์ในใบเสร็จครั้งถัดไป: body = { name?, address?, taxId? }
const PUT = brandRoute((client, body, params, user) => saveProfile(params.id, user.id, body));

module.exports = { PUT };
