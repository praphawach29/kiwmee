"use client";

import { useEffect, useState } from "react";
import CustomerFrame from "../customer-frame.jsx";
import { useLiff } from "../use-liff.jsx";

export const IMPRESSION_CHIPS = [
  "✨ ผลงานตรงใจ",
  "⏰ ตรงต่อเวลา",
  "☕ บรรยากาศดี",
  "🧼 สะอาด",
  "💬 ให้คำปรึกษาดี",
  "👍 คุ้มค่า",
  "🙏 พนักงานสุภาพ",
  "💅 ละเอียดประณีต"
];

const RATING_TEXT = { 1: "ไม่พึงพอใจ", 2: "ควรปรับปรุง", 3: "พอใช้", 4: "ดี", 5: "ดีมาก ประทับใจ" };
const card = { background: "#fff", borderRadius: 18, border: "1px solid var(--line-soft)", padding: 16, display: "grid", gap: 10 };

export function Stars({ value, onChange, size = 40 }) {
  return (
    <div role={onChange ? "radiogroup" : "img"} aria-label={`${value} ดาวจาก 5`} style={{ display: "flex", gap: 4 }}>
      {[1, 2, 3, 4, 5].map((n) =>
        onChange ? (
          <button
            key={n}
            type="button"
            role="radio"
            aria-checked={value === n}
            aria-label={`${n} ดาว`}
            onClick={() => onChange(n)}
            style={{ minWidth: 44, minHeight: 44, border: 0, background: "none", fontSize: size, lineHeight: 1, cursor: "pointer", color: n <= value ? "#F5A524" : "#D8D5E6" }}
          >
            ★
          </button>
        ) : (
          <span key={n} style={{ fontSize: size, lineHeight: 1, color: n <= value ? "#F5A524" : "#D8D5E6" }}>★</span>
        )
      )}
    </div>
  );
}

async function post(path, body) {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || data?.message || "ทำรายการไม่สำเร็จ");
  return data;
}

export default function ReviewClient({ shop, bookingId, liffId }) {
  const liff = useLiff(liffId);
  const [info, setInfo] = useState(null); // { booking, review, canReview }
  const [error, setError] = useState("");
  const [rating, setRating] = useState(0);
  const [tags, setTags] = useState([]);
  const [comment, setComment] = useState("");
  const [anonymous, setAnonymous] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null); // "created" | "edited"

  useEffect(() => {
    if (!liff.ready || !liff.idToken) return;
    let cancelled = false;
    post(`/api/b/${shop.slug}/reviews/mine`, { lineIdToken: liff.idToken, bookingId })
      .then((data) => {
        if (cancelled) return;
        setInfo(data);
        if (data.review) {
          setRating(data.review.rating);
          setTags(data.review.tags);
          setComment(data.review.comment ?? "");
          setAnonymous(data.review.anonymous);
        }
      })
      .catch((e) => !cancelled && setError(e.message));
    return () => { cancelled = true; };
  }, [liff.ready, liff.idToken, shop.slug, bookingId]);

  const toggle = (chip) => setTags((t) => (t.includes(chip) ? t.filter((c) => c !== chip) : t.length < 5 ? [...t, chip] : t));

  async function submit(e) {
    e.preventDefault();
    if (!rating) return setError("กรุณาให้คะแนนก่อนส่ง");
    setBusy(true);
    setError("");
    try {
      const data = await post(`/api/b/${shop.slug}/reviews`, { lineIdToken: liff.idToken, bookingId, rating, tags, comment, anonymous });
      setDone(data.created ? "created" : "edited");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  let body;
  if (!liff.ready) body = <p style={{ textAlign: "center", color: "var(--muted)" }}>กำลังโหลด…</p>;
  else if (!liff.idToken)
    body = (
      <div style={card}>
        <strong>เข้าสู่ระบบด้วย LINE เพื่อรีวิว</strong>
        <span style={{ color: "var(--muted)", fontSize: ".9rem" }}>เราใช้ LINE ตรวจว่าการจองนี้เป็นของคุณ</span>
        {liff.login && <button type="button" className="bk-primary" onClick={liff.login}>เข้าสู่ระบบด้วย LINE</button>}
      </div>
    );
  else if (!info && !error) body = <p style={{ textAlign: "center", color: "var(--muted)" }}>กำลังโหลด…</p>;
  else if (!info) body = <p role="alert" style={{ color: "#B42318", textAlign: "center" }}>{error}</p>;
  else if (done)
    body = (
      <div style={{ ...card, textAlign: "center", padding: "28px 20px" }}>
        <div style={{ fontSize: 44 }}>🎉</div>
        <h2 style={{ margin: 0 }}>{done === "created" ? "ส่งรีวิวแล้ว ขอบคุณค่ะ" : "แก้ไขรีวิวแล้ว"}</h2>
        <p style={{ margin: 0, color: "var(--muted)" }}>ความเห็นของคุณช่วยให้ {shop.name} พัฒนาบริการให้ดียิ่งขึ้น</p>
        <a className="bk-primary" href={`/b/${shop.slug}/me`} style={{ textDecoration: "none" }}>กลับหน้าการจองของฉัน</a>
      </div>
    );
  else if (!info.canReview && !info.review)
    body = <div style={card}><strong>ยังรีวิวไม่ได้</strong><span style={{ color: "var(--muted)" }}>รีวิวได้หลังรับบริการเสร็จแล้ว และภายใน 60 วัน</span></div>;
  else {
    const locked = info.review && !info.review.editable;
    body = (
      <form onSubmit={submit} style={{ display: "grid", gap: 14 }}>
        <div style={card}>
          <strong>{shop.name}</strong>
          <span style={{ color: "var(--muted)", fontSize: ".9rem" }}>{info.booking.offering} · {info.booking.date}</span>
        </div>
        <div style={{ ...card, justifyItems: "center" }}>
          <strong>ให้คะแนนบริการ</strong>
          <Stars value={rating} onChange={locked ? undefined : setRating} />
          <span style={{ color: "var(--muted)", fontSize: ".9rem", minHeight: 20 }}>{rating ? RATING_TEXT[rating] : "แตะดาวเพื่อให้คะแนน"}</span>
        </div>
        {info.review?.reply && (<div style={card}><strong>คำตอบจากร้าน</strong><span style={{ whiteSpace: "pre-wrap" }}>{info.review.reply}</span></div>)}
        <div style={card}>
          <strong>ประทับใจเรื่องอะไร <small style={{ color: "var(--muted)", fontWeight: 400 }}>(เลือกได้ไม่เกิน 5)</small></strong>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {IMPRESSION_CHIPS.map((chip) => (
              <button
                key={chip}
                type="button"
                disabled={locked}
                aria-pressed={tags.includes(chip)}
                onClick={() => toggle(chip)}
                style={{ minHeight: 44, padding: "0 14px", borderRadius: 22, border: `1.5px solid ${tags.includes(chip) ? "var(--grape)" : "var(--line-soft)"}`, background: tags.includes(chip) ? "var(--selected)" : "#fff", color: "var(--ink)", fontSize: ".9rem" }}
              >
                {chip}
              </button>
            ))}
          </div>
        </div>
        <div style={card}>
          <label htmlFor="review-comment"><strong>ความเห็นเพิ่มเติม</strong> <small style={{ color: "var(--muted)" }}>(ไม่บังคับ)</small></label>
          <textarea id="review-comment" rows={4} maxLength={1000} disabled={locked} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="เล่าประสบการณ์ของคุณ…" style={{ width: "100%", font: "inherit", padding: 10, borderRadius: 12, border: "1px solid var(--line-soft)" }} />
          <label style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 44 }}>
            <input type="checkbox" checked={anonymous} disabled={locked} onChange={(e) => setAnonymous(e.target.checked)} />
            ไม่แสดงชื่อของฉันในรีวิว
          </label>
        </div>
        {error && <p role="alert" style={{ margin: 0, color: "#B42318" }}>{error}</p>}
        {locked ? (
          <p style={{ margin: 0, color: "var(--muted)", textAlign: "center" }}>แก้ไขรีวิวได้ภายใน 7 วันหลังส่ง</p>
        ) : (
          <button type="submit" className="bk-primary" disabled={busy}>{busy ? "กำลังส่ง…" : info.review ? "บันทึกการแก้ไข" : "ส่งรีวิว"}</button>
        )}
      </form>
    );
  }

  return (
    <CustomerFrame>
      <main className="bk-shell" style={{ paddingBottom: 110, maxWidth: 480, margin: "0 auto" }}>
        <header className="bk-topbar" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <a href={`/b/${shop.slug}/me`} className="bk-icon-btn" aria-label="ปิด">✕</a>
          <h1 style={{ margin: 0, fontSize: "1.05rem", fontWeight: 700, color: "var(--ink)" }}>รีวิวและให้คะแนน</h1>
          <div style={{ width: 36 }} />
        </header>
        {body}
      </main>
    </CustomerFrame>
  );
}
