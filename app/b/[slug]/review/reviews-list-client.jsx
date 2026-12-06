"use client";

import { useEffect, useState } from "react";
import CustomerFrame from "../customer-frame.jsx";
import { Stars } from "./review-client.jsx";

// What customers say about the shop (public): the average and the latest reviews
export default function ReviewsListClient({ shop }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    fetch(`/api/b/${shop.slug}/reviews`).then((r) => (r.ok ? r.json() : Promise.reject())).then(setData).catch(() => setError(true));
  }, [shop.slug]);
  return (
    <CustomerFrame>
      <main className="bk-shell" style={{ paddingBottom: 110, maxWidth: 480, margin: "0 auto", display: "grid", gap: 12 }}>
        <header className="bk-topbar" style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <a href={`/b/${shop.slug}`} className="bk-icon-btn" aria-label="กลับ">←</a>
          <h1 style={{ margin: 0, fontSize: "1.05rem" }}>รีวิวจากลูกค้า · {shop.name}</h1>
        </header>
        {error && <p role="alert" style={{ color: "#B42318" }}>โหลดรีวิวไม่สำเร็จ</p>}
        {!data && !error && <p style={{ textAlign: "center", color: "var(--muted)" }}>กำลังโหลด…</p>}
        {data && data.count === 0 && <p style={{ textAlign: "center", color: "var(--muted)" }}>ยังไม่มีรีวิว</p>}
        {data && data.count > 0 && (
          <>
            <div style={{ background: "#fff", borderRadius: 18, border: "1px solid var(--line-soft)", padding: 16, display: "flex", alignItems: "center", gap: 14 }}>
              <strong style={{ fontSize: "2rem" }}>{data.average.toFixed(1)}</strong>
              <div><Stars value={Math.round(data.average)} size={22} /><small style={{ color: "var(--muted)" }}>จาก {data.count} รีวิว</small></div>
            </div>
            {data.items.map((r, i) => (
              <article key={i} style={{ background: "#fff", borderRadius: 18, border: "1px solid var(--line-soft)", padding: 16, display: "grid", gap: 6 }}>
                <div style={{ display: "flex", justifyContent: "space-between" }}><strong>{r.name}</strong><small style={{ color: "var(--muted)" }}>{r.date}</small></div>
                <Stars value={r.rating} size={18} />
                {r.tags.length > 0 && <small style={{ color: "var(--muted)" }}>{r.tags.join(" · ")}</small>}
                {r.comment && <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{r.comment}</p>}
                {r.reply && <p style={{ margin: 0, padding: 10, borderRadius: 12, background: "var(--selected)", whiteSpace: "pre-wrap" }}><strong>ร้านตอบ:</strong> {r.reply}</p>}
              </article>
            ))}
          </>
        )}
      </main>
    </CustomerFrame>
  );
}
