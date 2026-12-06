// Receipts (migration …005100, docs/BILLING_PLAN.md B5): one plain receipt ("ใบเสร็จรับเงิน", Kiwmee is
// not VAT registered) for every wallet order, issued by a database trigger in the same transaction as
// the purchase. This module reads them for the brand owner, keeps who they are made out to, and
// freezes Kiwmee's own details onto a receipt the first time it is opened.

const { AppError, badRequest, notFound } = require("../errors");
const { getSetting } = require("./platform-settings");
const { ownerTx, SKUS } = require("./wallet");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (v, max) => (typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, max) : null);

async function ownBrand(client, brandId, userId) {
  if (typeof brandId !== "string" || !UUID.test(brandId)) throw badRequest("แบรนด์ไม่ถูกต้อง");
  const { rows } = await client.query("select 1 from public.brand_members where brand_id = $1 and user_id = $2", [brandId, userId]);
  if (!rows[0]) throw new AppError("FORBIDDEN", "เฉพาะเจ้าของแบรนด์เท่านั้น", 403);
}

/** Kiwmee's details as set in /super, or null while any is missing */
async function sellerDetails(client) {
  const name = await getSetting(client, "billing.seller_name");
  const address = await getSetting(client, "billing.seller_address");
  const taxId = await getSetting(client, "billing.seller_tax_id");
  return name && address ? { name, address, taxId: taxId ? taxId.replace(/[\s-]/g, "") : null } : null;
}

function view(row) {
  return {
    id: row.id,
    no: row.receipt_no,
    status: row.status,
    amount: Number(row.amount),
    issuedAt: row.issued_at,
    voidedAt: row.voided_at,
    orderId: row.order_id,
    buyer: { name: row.buyer_name, address: row.buyer_address, taxId: row.buyer_tax_id },
    description: row.description ?? SKUS[row.sku]?.label ?? row.sku,
    seller: row.seller ?? null
  };
}

const SELECT = `select r.*, o.sku,
       (select e.note from public.wallet_entries e where e.ref_id = r.order_id and e.kind = 'purchase' order by e.created_at limit 1) as description
  from public.receipts r join public.wallet_orders o on o.id = r.order_id`;

/** The brand's receipts, newest first, and who they are made out to */
async function listReceipts(brandId, userId, { limit = 60 } = {}) {
  return ownerTx(async (client) => {
    await ownBrand(client, brandId, userId);
    const { rows } = await client.query(`${SELECT} where r.brand_id = $1 order by r.issued_at desc, r.seq desc limit $2`, [brandId, Math.min(Math.max(Number(limit) || 60, 1), 200)]);
    return { receipts: rows.map((r) => ({ ...view(r), seller: undefined })), profile: await profileOf(client, brandId) };
  });
}

async function profileOf(client, brandId) {
  const { rows: [p] } = await client.query("select name, address, tax_id from public.brand_billing_profiles where brand_id = $1", [brandId]);
  return { name: p?.name ?? "", address: p?.address ?? "", taxId: p?.tax_id ?? "" };
}

/** One receipt for printing. Kiwmee's details are frozen onto it the first time they are complete. */
async function getReceipt(receiptId, userId) {
  if (typeof receiptId !== "string" || !UUID.test(receiptId)) throw notFound("ไม่พบใบเสร็จนี้");
  return ownerTx(async (client) => {
    const { rows: [found] } = await client.query("select brand_id from public.receipts where id = $1", [receiptId]);
    if (!found) throw notFound("ไม่พบใบเสร็จนี้");
    await ownBrand(client, found.brand_id, userId).catch(() => {
      throw notFound("ไม่พบใบเสร็จนี้");
    });
    const { rows: [row] } = await client.query(`${SELECT} where r.id = $1 for update of r`, [receiptId]);
    if (!row.seller) {
      const seller = await sellerDetails(client);
      if (seller) {
        await client.query("update public.receipts set seller = $2 where id = $1", [receiptId, JSON.stringify(seller)]);
        row.seller = seller;
      }
    }
    return view(row);
  });
}

/** Who future receipts are made out to: { name, address, taxId } — all optional, blank clears */
async function saveProfile(brandId, userId, input = {}) {
  const name = clean(input.name, 160);
  const address = clean(input.address, 400);
  const taxId = typeof input.taxId === "string" && input.taxId.trim() ? input.taxId.replace(/[\s-]/g, "") : null;
  if (taxId && !/^[0-9]{13}$/.test(taxId)) throw new AppError("INVALID", "เลขประจำตัวผู้เสียภาษีต้องเป็นตัวเลข 13 หลัก", 422);
  return ownerTx(async (client) => {
    await ownBrand(client, brandId, userId);
    await client.query(
      `insert into public.brand_billing_profiles (brand_id, name, address, tax_id) values ($1, $2, $3, $4)
       on conflict (brand_id) do update set name = excluded.name, address = excluded.address, tax_id = excluded.tax_id, updated_at = now()`,
      [brandId, name, address, taxId]
    );
    return profileOf(client, brandId);
  });
}

module.exports = { listReceipts, getReceipt, saveProfile, sellerDetails };
