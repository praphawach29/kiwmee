"use client";

import { useEffect, useState } from "react";
import { api } from "../../../api.mjs";

const baht = (n) => Number(n ?? 0).toLocaleString("th-TH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const thDate = (value) => new Date(value).toLocaleDateString("th-TH", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Bangkok" });

export default function ReceiptClient({ id }) {
  const [receipt, setReceipt] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api("GET", `/api/dashboard/receipts/${id}`).then(setReceipt, (e) => setError(e.message));
  }, [id]);

  if (error) return <main className="rc-page"><p className="rc-error" role="alert">{error}</p><a href="/dashboard/wallet">← กลับ</a></main>;
  if (!receipt) return <main className="rc-page"><p>กำลังโหลด…</p></main>;
  const { seller, buyer } = receipt;
  return (
    <main className="rc-page">
      <div className="rc-actions">
        <a href="/dashboard/wallet#receipts">← กลับ</a>
        <button type="button" onClick={() => window.print()}>พิมพ์ / บันทึกเป็น PDF</button>
      </div>
      <article className="rc-sheet" data-void={receipt.status === "void" || undefined}>
        {receipt.status === "void" && <div className="rc-void" aria-hidden="true">ยกเลิก</div>}
        <header className="rc-head">
          <div>
            <h1>ใบเสร็จรับเงิน</h1>
            <p className="rc-sub">RECEIPT</p>
          </div>
          <dl className="rc-meta">
            <dt>เลขที่</dt><dd>{receipt.no}</dd>
            <dt>วันที่</dt><dd>{thDate(receipt.issuedAt)}</dd>
          </dl>
        </header>

        <section className="rc-parties">
          <div>
            <h2>ผู้รับเงิน</h2>
            {seller ? (
              <>
                <b>{seller.name}</b>
                <p>{seller.address}</p>
                {seller.taxId && <p>เลขประจำตัวผู้เสียภาษี {seller.taxId}</p>}
              </>
            ) : <p className="rc-pending">ยังไม่ได้ตั้งชื่อผู้ออกใบเสร็จ (Kiwmee ตั้งค่าที่ /super) — เปิดใบนี้อีกครั้งเมื่อตั้งค่าแล้ว</p>}
          </div>
          <div>
            <h2>ผู้ชำระเงิน</h2>
            <b>{buyer.name || "-"}</b>
            {buyer.address && <p>{buyer.address}</p>}
            {buyer.taxId && <p>เลขประจำตัวผู้เสียภาษี {buyer.taxId}</p>}
          </div>
        </section>

        <table className="rc-table">
          <thead><tr><th>รายการ</th><th className="rc-num">จำนวนเงิน (บาท)</th></tr></thead>
          <tbody><tr><td>{receipt.description}</td><td className="rc-num">{baht(receipt.amount)}</td></tr></tbody>
          <tfoot><tr><td>รวมทั้งสิ้น</td><td className="rc-num">{baht(receipt.amount)}</td></tr></tfoot>
        </table>

        <p className="rc-foot">ชำระจากยอดเงินในกระเป๋า Kiwmee · เอกสารนี้เป็นใบเสร็จรับเงิน ไม่ใช่ใบกำกับภาษี</p>
      </article>
    </main>
  );
}
