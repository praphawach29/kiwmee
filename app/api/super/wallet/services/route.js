const { superRoute } = require("../../../../../src/v2/admin-routes");
const { listServices, completeService } = require("../../../../../src/v2/wallet");

// งาน "ตั้งค่าร้านให้" ที่ร้านซื้อจากกระเป๋า: GET = รายการ (ค้างก่อน) · POST { id } = ทำเสร็จแล้ว
const GET = superRoute((_c, _i, user) => listServices(user.id), { read: true });
const POST = superRoute((client, body, user) => completeService(user.id, body?.id));

module.exports = { GET, POST };
