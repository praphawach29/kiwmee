const { brandRoute } = require("../../../../../../../src/v2/admin-routes");
const { buy } = require("../../../../../../../src/v2/wallet");

// ซื้อแพ็กเกจ/แพ็กเสริมจากยอดในกระเป๋า: body = { sku, note? } — note = สิ่งที่อยากให้ตั้งค่าให้ (เฉพาะบริการตั้งค่าร้านให้)
const POST = brandRoute((client, body, params, user) => buy(params.id, user.id, body?.sku, { note: body?.note }));

module.exports = { POST };
