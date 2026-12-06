import ReceiptClient from "./receipt-client.jsx";
import "./receipt.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "ใบเสร็จรับเงิน", robots: { index: false, follow: false } };

// /dashboard/billing/receipt/<id> — ใบเสร็จรับเงินหนึ่งใบ พิมพ์หรือบันทึกเป็น PDF จากเบราว์เซอร์ (เจ้าของแบรนด์เท่านั้น)
export default async function ReceiptPage({ params }) {
  const { id } = await params;
  return <ReceiptClient id={id} />;
}
