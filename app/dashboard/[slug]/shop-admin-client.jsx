"use client";

// /dashboard/<slug>: the owner sets up the shop without code (design step 5) — resources (stylists,
// courts, rooms), offerings with their prices, opening hours and days off, and the booking flow with
// a preview of what customers will see. Staff use daily booking and bill operations only.
// Every save goes to /api/dashboard/shops/<slug>/…, which writes as the signed-in user (RLS).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api.mjs";
import OwnerMediaEditor from "../media-editor.jsx";
import { isSafeMediaUrl, uploadMediaFile, MEDIA_ACCEPT } from "../media-upload.mjs";
import MerchantSidebar from "../merchant-sidebar.jsx";
import BillingPanel from "../billing-panel.jsx";
import { MobileShopHeader, MobileTabBar } from "../merchant-mobile.jsx";
import { shopNavigation, shopTabs, resolveShopTab } from "../merchant-navigation.mjs";
import { bookingFlowDraft, bookingFlowFromDraft, catalogWarnings, kindWord, previewPaths, resourceWord } from "./flow-preview.mjs";
import { BOOKING_TEMPLATES, previewBookingTemplate } from "../../../src/v2/booking-templates.js";
import { AMENITIES } from "../../../src/v2/amenities.js";
import { parseScan, bookingCode } from "../../../src/v2/scan-codes.js";
import { MemberCardFace } from "../../member-card.jsx";
import { MAX as LAYOUT_MAX, MAX_SPAN, overlap as layoutOverlap, gridSize } from "../../../src/v2/resource-layout.js";

// Defense in depth for owner-only settings controls; APIs/RLS enforce permissions.
const ReadOnly = createContext(false);
function Locked({ children }) {
  return <fieldset className="ad-fieldset" disabled={useContext(ReadOnly)}>{children}</fieldset>;
}

const DAYS = ["อาทิตย์", "จันทร์", "อังคาร", "พุธ", "พฤหัส", "ศุกร์", "เสาร์"];
const DAY_SHORT = ["อา", "จ", "อ", "พ", "พฤ", "ศ", "ส"];
const SHOP_KINDS = { salon: "ร้านเสริมสวย", barber: "ร้านตัดผมชาย", spa: "สปา / นวด", court: "สนามกีฬา", other: "อื่น ๆ" };
const RESOURCE_KINDS = { staff: "ช่าง / พนักงาน", court: "สนาม", room: "ห้อง", equipment: "อุปกรณ์" };
const DOCUMENT_KINDS = { id_card: "บัตรประชาชน", driving_license: "ใบขับขี่", passport: "พาสปอร์ต" };
const UNITS = { per_booking: "ต่อครั้ง", per_hour: "ต่อชั่วโมง", per_person: "ต่อคน", per_day: "ต่อวัน" };


const money = (n) => `${Number(n).toLocaleString("th-TH")} บาท`;
const minutes = (m) => (m % 60 ? (m > 60 ? `${Math.floor(m / 60)} ชม. ${m % 60} นาที` : `${m} นาที`) : `${m / 60} ชม.`);
const toInt = (v) => (v === "" || v === null || v === undefined ? null : Number(v));
const shopPath = (slug, rest = "") => `/api/dashboard/shops/${slug}${rest}`;

function today() {
  const d = new Date(Date.now() + 7 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

// "YYYY-MM-DDTHH:MM" now, in the shop's time (Bangkok), to tell a past start from a future one
function nowLocal() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 16);
}

/** busy/error/done around one save; `run` returns true when it worked */
// After the shop moves or cancels: say whether the customer heard it in LINE
function withLine(text, result) {
  if (!result?.line) return text;
  return result.line.sent ? `${text} · แจ้งลูกค้าทาง LINE แล้ว` : `${text} · ส่งการ์ด LINE ไม่สำเร็จ (ลูกค้าอาจยังไม่ได้เพิ่ม OA เป็นเพื่อน)`;
}

function useSave() {
  const [state, setState] = useState({ busy: false, error: "", done: "" });
  const run = useCallback(async (fn, done = "บันทึกแล้ว") => {
    setState({ busy: true, error: "", done: "" });
    try {
      const result = await fn();
      // done may depend on the answer, e.g. "… · แจ้งลูกค้าทาง LINE แล้ว"
      setState({ busy: false, error: "", done: typeof done === "function" ? done(result) : done });
      return true;
    } catch (e) {
      if (e.status === 401) window.location.href = "/dashboard";
      setState({ busy: false, error: e.message, done: "" });
      return false;
    }
  }, []);
  return { ...state, run };
}

export function MediaEditor(props) {
  const readOnly = useContext(ReadOnly);
  return readOnly ? null : <OwnerMediaEditor {...props} />;
}

// ---------- Thai date and time fields ----------
// The browser's own date/time inputs follow the device language (10:00 AM, 11/08/2026), so the
// dashboard uses its own: 24-hour time as hour + minute ("14:30 น.") and Thai dates in พ.ศ.
// ("ส. 8 พ.ย. 2569") with a Thai month calendar. Values stay "HH:MM" and "YYYY-MM-DD".
const TH_MONTHS = ["มกราคม", "กุมภาพันธ์", "มีนาคม", "เมษายน", "พฤษภาคม", "มิถุนายน", "กรกฎาคม", "สิงหาคม", "กันยายน", "ตุลาคม", "พฤศจิกายน", "ธันวาคม"];
const TH_MONTHS_SHORT = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
const pad2 = (n) => String(n).padStart(2, "0");

/** "2026-11-08" → "ส. 8 พ.ย. 2569" (weekday optional) */
function thaiDate(iso, { weekday = true } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso ?? "")) return "";
  const [y, m, d] = iso.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${weekday ? `${DAY_SHORT[dow]}. ` : ""}${d} ${TH_MONTHS_SHORT[m - 1]} ${y + 543}`;
}

function TimeInput({ value, onChange, required = false, step = 5, "aria-label": label = "เวลา" }) {
  const [h = "", m = ""] = (value ?? "").slice(0, 5).split(":");
  const hours = Array.from({ length: 24 }, (_, i) => pad2(i));
  const mins = Array.from({ length: Math.ceil(60 / step) }, (_, i) => pad2(i * step));
  if (m && !mins.includes(m)) mins.push(m), mins.sort();
  return (
    <span className="ad-time" role="group" aria-label={label}>
      <select value={h} required={required} aria-label={`${label} ชั่วโมง`} onChange={(e) => onChange(e.target.value ? `${e.target.value}:${m || "00"}` : "")}>
        {(!required || !h) && <option value="">--</option>}
        {hours.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
      <span aria-hidden="true">:</span>
      <select value={m} required={required} disabled={!h} aria-label={`${label} นาที`} onChange={(e) => onChange(`${h}:${e.target.value}`)}>
        {!m && <option value="">--</option>}
        {mins.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
      <span className="ad-time-unit">น.</span>
    </span>
  );
}

function DateInput({ value, onChange, min, max, required = false, "aria-label": label = "วันที่", className = "", buttonClassName = "", children }) {
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => (value || today()).slice(0, 7));
  const root = useRef(null);
  useEffect(() => { if (open) setMonth((value || today()).slice(0, 7)); }, [open, value]);
  useEffect(() => {
    if (!open) return;
    const away = (e) => { if (!root.current?.contains(e.target)) setOpen(false); };
    const key = (e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("mousedown", away);
    document.addEventListener("touchstart", away);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("touchstart", away);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);

  const [y, mo] = month.split("-").map(Number);
  const first = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay();
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const cells = [...Array(first).fill(null), ...Array.from({ length: days }, (_, i) => `${month}-${pad2(i + 1)}`)];
  const shift = (n) => {
    const d = new Date(Date.UTC(y, mo - 1 + n, 1));
    setMonth(`${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`);
  };
  const allowed = (iso) => (!min || iso >= min) && (!max || iso <= max);
  const pick = (iso) => { onChange(iso); setOpen(false); };
  const now = today();

  return (
    <span className={`ad-date ${className}`} ref={root}>
      <button type="button" className={`ad-date-btn ${buttonClassName}`} aria-haspopup="dialog" aria-expanded={open} aria-label={`${label}: ${thaiDate(value) || "ยังไม่เลือก"}`} onClick={() => setOpen((o) => !o)}>
        {children ?? <span>{thaiDate(value) || "เลือกวันที่"}</span>}
        <span className="ad-date-icon" aria-hidden="true">▾</span>
      </button>
      {required && <input className="ad-date-required" tabIndex={-1} aria-hidden="true" required value={value || ""} onChange={() => {}} />}
      {open && (
        <div className="ad-date-pop" role="dialog" aria-label={label}>
          <div className="ad-date-head">
            <button type="button" onClick={() => shift(-1)} aria-label="เดือนก่อน">‹</button>
            <strong>{TH_MONTHS[mo - 1]} {y + 543}</strong>
            <button type="button" onClick={() => shift(1)} aria-label="เดือนถัดไป">›</button>
          </div>
          <div className="ad-date-grid">
            {DAY_SHORT.map((d) => <span key={d} className="ad-date-dow">{d}</span>)}
            {cells.map((iso, i) => iso ? (
              <button key={iso} type="button" disabled={!allowed(iso)} data-on={iso === value} data-today={iso === now} onClick={() => pick(iso)} aria-label={thaiDate(iso)}>
                {Number(iso.slice(8))}
              </button>
            ) : <span key={`b${i}`} />)}
          </div>
          {allowed(now) && <button type="button" className="ad-link ad-date-today" onClick={() => pick(now)}>วันนี้ · {thaiDate(now)}</button>}
        </div>
      )}
    </span>
  );
}

// ---------- what the brand's plan allows (migration …004100) ----------

/** Online bookings this month against a plan that limits them: shown from 80% */
export function BookingQuotaBanner({ plan }) {
  const limit = plan?.limits?.bookingsPerMonth;
  if (!plan || limit === null || limit === undefined || limit === 0) return null;
  const used = plan.used?.bookings ?? 0;
  if (used < limit * 0.8) return null;
  const full = used >= limit;
  return (
    <p className="ad-plan-lock" data-tone={full ? "full" : "warn"} role="status">
      <span aria-hidden="true">{full ? "⛔" : "⚠️"}</span>
      <span>{full
        ? `จองออนไลน์เดือนนี้ครบ ${limit} ครั้งแล้ว · ลูกค้าจองออนไลน์ไม่ได้จนถึงต้นเดือนหน้า (ร้านยังเพิ่มการจองเองได้)`
        : `จองออนไลน์เดือนนี้ ${used}/${limit} ครั้ง · ครบแล้วลูกค้าจะจองออนไลน์ไม่ได้จนถึงต้นเดือนหน้า`}</span>
      <a className="ad-link" href="#billing">อัปเกรดเพื่อจองไม่จำกัด</a>
    </p>
  );
}
// The database refuses anything the plan lacks; these say so before the shop fills in a form.
const UPGRADE_FOR = { layout: "โปร", rentals: "โปร", loyalty: "โปร หรือ สมาชิก", addons: "เริ่มต้น หรือ โปร", reminders: "เริ่มต้น หรือ โปร" };

/** A note with a way to the billing tab. compact: one line under a button */
function PlanLock({ children, compact = false }) {
  return (
    <p className={compact ? "ad-plan-lock ad-plan-lock-compact" : "ad-plan-lock"}>
      <span aria-hidden="true">🔒</span>
      <span>{children}</span>
      <a className="ad-link" href="#billing">ดูแพ็กเกจ</a>
    </p>
  );
}

const planAllows = (catalog, feature) => catalog.plan?.features?.[feature] !== false;
/** Room left under a plan limit: { full, limit } (limit null = no limit) */
function planRoom(catalog, key, used) {
  const limit = catalog.plan?.limits?.[key];
  return { limit: limit ?? null, full: limit !== null && limit !== undefined && used >= limit };
}

function Status({ save }) {
  if (save.error) return <p className="ad-error" role="alert">{save.error}</p>;
  if (save.done) return <p className="ad-ok" role="status">{save.done}</p>;
  return null;
}

export default function ShopAdmin({ slug }) {
  const [catalog, setCatalog] = useState(null);
  const [error, setError] = useState("");
  const [requestedTab, setRequestedTab] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const [version, setVersion] = useState(0);
  const [bookingDay, setBookingDay] = useState(null); // a day picked from the activity panel
  const [focusBooking, setFocusBooking] = useState(null); // a booking opened from the scanner
  const [scanned, setScanned] = useState(null); // ?scan=… when a phone camera opened a check-in QR
  const [saleCode, setSaleCode] = useState(null); // a member scanned at the desk → a sale for them
  const [adding, setAdding] = useState(0); // the "+" on the overview: open the bookings tab with the form
  const activity = useActivity(slug, Boolean(catalog?.shop.role));

  const reload = useCallback(async () => {
    try {
      setCatalog(await api("GET", shopPath(slug)));
      setVersion((v) => v + 1);
    } catch (e) {
      if (e.status === 401) window.location.href = "/dashboard";
      setError(e.message);
    }
  }, [slug]);

  useEffect(() => {
    reload();
  }, [reload]);

  useEffect(() => {
    const syncHash = () => setRequestedTab(window.location.hash.slice(1));
    // a check-in or member QR read by the phone's own camera lands here with ?scan=…
    const scan = new URLSearchParams(window.location.search).get("scan");
    if (scan) {
      setScanned(scan);
      window.history.replaceState(null, "", `${window.location.pathname}#scan`);
    }
    syncHash();
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, []);

  const role = catalog?.shop.role;
  const tab = resolveShopTab(role, requestedTab);
  useEffect(() => {
    if (catalog && tab && requestedTab !== tab) {
      window.history.replaceState(null, "", `#${tab}`);
      setRequestedTab(tab);
    }
  }, [catalog, tab, requestedTab]);

  function show(key) {
    const allowed = resolveShopTab(role, key);
    if (!allowed) return;
    setRequestedTab(allowed);
    window.history.replaceState(null, "", `#${allowed}`);
  }

  function pickActivity(event) {
    setBookingDay(event.date);
    setFocusBooking(null);
    show("bookings");
  }

  function openBooking(booking) {
    setBookingDay(booking.date);
    setFocusBooking(booking.id);
    show("bookings");
  }

  function addBooking() {
    setBookingDay(null);
    setFocusBooking(null);
    setAdding((n) => n + 1);
    show("bookings");
  }

  function saleFor(code) {
    setSaleCode(code);
    show("bills");
  }

  async function signOut() {
    setSigningOut(true);
    setSignOutError("");
    try {
      await api("DELETE", "/api/dashboard/session");
      window.location.href = "/dashboard";
    } catch (e) {
      setSignOutError(`ออกจากระบบไม่สำเร็จ: ${e.message}`);
      setSigningOut(false);
    }
  }

  if (!catalog) {
    return (
      <main className="ad-shell">
        <p className={error ? "ad-error" : "ad-muted"}>{error || "กำลังโหลด…"}</p>
        {error && <a className="ad-link" href="/dashboard">← กลับไปหน้ารายชื่อร้าน</a>}
      </main>
    );
  }

  const readOnly = catalog.shop.role !== "owner";
  const tabs = shopTabs(role);
  const activeLabel = tabs.find((item) => item.id === tab)?.label || "ไม่มีสิทธิ์เข้าถึง";
  const roleLabel = role === "owner" ? "เจ้าของร้าน" : role === "staff" ? "พนักงาน" : "ไม่พบสิทธิ์จัดการร้าน";
  return (
    <div className="merchant-layout">
      <MerchantSidebar
        groups={shopNavigation(role)}
        active={tab} onSelect={show} name={catalog.shop.name} role={roleLabel}
        onSignOut={signOut} signingOut={signingOut}
        badges={{ bookings: activity.data?.unread ?? 0 }}
      />
      <div className="merchant-main">
        <header className="merchant-topbar">
          <div className="merchant-breadcrumb"><a href="/dashboard">ร้านทั้งหมด</a><span>/</span><b>{catalog.shop.name}</b><span>/</span>{activeLabel}</div>
          <div className="ad-row">
            <ActivityBell activity={activity} onPick={pickActivity} />
            <a className="merchant-booking-link" href={`/b/${slug}`} target="_blank" rel="noreferrer">เปิดหน้าจองลูกค้า ↗</a>
          </div>
        </header>
        <MobileShopHeader
          name={catalog.shop.name}
          subtitle={`${shortDay(today())} · ${activeLabel}`}
          bell={<ActivityBell activity={activity} onPick={pickActivity} />}
        />
        <main className="ad-shell merchant-content">
          <div className="merchant-page-heading"><div><p>{catalog.shop.name}</p><h1>{activeLabel}</h1></div><span className="ad-status" data-tone="info">{roleLabel}</span></div>
      {signOutError && <p className="ad-error" role="alert">{signOutError}</p>}
      {role === "staff" && <p className="ad-notice">พนักงานจัดการการจอง ขายหน้าร้าน และปิดบิลได้ · การตั้งค่าร้านและคืนเงินเฉพาะเจ้าของร้าน</p>}
      {!tab && <p className="ad-error" role="alert">คุณไม่มีสิทธิ์เข้าถึงเมนูจัดการร้านนี้ กรุณาติดต่อเจ้าของร้าน</p>}
      {role === "owner" && tab !== "billing" && <BookingQuotaBanner plan={catalog.plan} />}
      <ReadOnly.Provider value={readOnly}>
        {tab === "overview" && <OverviewTab slug={slug} catalog={catalog} onNavigate={show} onOpenBooking={openBooking} onAddBooking={addBooking} />}
        {tab === "bookings" && <BookingsTab key={`${bookingDay ?? "today"}:${focusBooking ?? ""}:${adding}`} slug={slug} catalog={catalog} initialDay={bookingDay} focusId={focusBooking} startAdding={adding > 0} />}
        {tab === "scan" && <ScanTab slug={slug} initial={scanned} onBooking={openBooking} onSale={saleFor} />}
        {tab === "bills" && <BillsTab key={saleCode ?? "bills"} slug={slug} catalog={catalog} saleCode={saleCode} onSaleDone={() => setSaleCode(null)} />}
        {tab === "members" && <LoyaltyTab slug={slug} catalog={catalog} />}
        {tab === "reviews" && <ReviewsTab slug={slug} />}
        {tab === "flow" && <FlowTab slug={slug} catalog={catalog} version={version} onSaved={reload} />}
        {tab === "offerings" && <OfferingsTab slug={slug} catalog={catalog} onSaved={reload} />}
        {tab === "coupons" && <CouponsTab slug={slug} />}
        {tab === "resources" && <ResourcesTab slug={slug} catalog={catalog} onSaved={reload} />}
        {tab === "hours" && <HoursTab slug={slug} catalog={catalog} onSaved={reload} />}
        {tab === "team" && <TeamTab slug={slug} catalog={catalog} />}
        {tab === "billing" && (catalog.shop.brandOwner
          ? <BillingPanel brandId={catalog.shop.brandId} />
          : <section className="ad-card"><h2>แพ็กเกจและการชำระเงิน</h2><p className="ad-muted">แพ็กเกจและกระเป๋าเงินเป็นของแบรนด์ · เฉพาะเจ้าของแบรนด์จัดการได้</p></section>)}
      </ReadOnly.Provider>
        </main>
        <MobileTabBar
          groups={shopNavigation(role)}
          active={tab} onSelect={show}
          badges={{ bookings: activity.data?.unread ?? 0 }}
          bookingHref={`/b/${slug}`}
          onSignOut={signOut} signingOut={signingOut}
        />
      </div>
    </div>
  );
}

// ---------- overview (dashboard summary) ----------

// The day at a glance (design "Kiwmee ปรับหน้าตา" · AdminMobile): three numbers, the next customers
// with the one thing to do for each, the day's takings, and "+" to take a booking
function OverviewTab({ slug, catalog, onNavigate, onOpenBooking, onAddBooking }) {
  const [day, setDay] = useState(today());
  const [bookings, setBookings] = useState(null);
  const [bills, setBills] = useState(null);
  const [error, setError] = useState("");
  // staff run the desk too: these actions are theirs as much as the owner's
  const save = useSave();

  const load = useCallback(async () => {
    setError("");
    try {
      const [bookingList, billData] = await Promise.all([
        api("GET", shopPath(slug, `/bookings?from=${day}`)),
        api("GET", shopPath(slug, `/bills?from=${day}`))
      ]);
      setBookings(Array.isArray(bookingList) ? bookingList : []);
      setBills(billData);
    } catch (e) {
      if (e.status === 401) window.location.href = "/dashboard";
      setError(e.message);
    }
  }, [slug, day]);

  useEffect(() => {
    setBookings(null);
    setBills(null);
    load();
    const timer = setInterval(() => document.visibilityState === "visible" && load(), 60000);
    return () => clearInterval(timer);
  }, [load]);

  async function act(booking, path, body, done) {
    if (await save.run(() => api("POST", shopPath(slug, `/bookings/${booking.id}/${path}`), body), done)) load();
  }
  function confirmDeposit(booking) {
    const answer = window.prompt(`ยืนยันว่าได้รับมัดจำของ ${booking.customer.name} แล้ว\nยอดที่ได้รับ (บาท) — ใส่ 0 ถ้ายืนยันคิวโดยไม่บันทึกเงิน`, String(booking.depositDue ?? 0));
    if (answer === null) return;
    const amount = Number(answer);
    if (!Number.isFinite(amount) || amount < 0) return window.alert("ยอดเงินไม่ถูกต้อง");
    act(booking, "deposit", { amount }, `ยืนยันมัดจำของ ${booking.customer.name} แล้ว`);
  }

  const active = (bookings ?? []).filter((b) => ACTIVE.includes(b.status));
  const waiting = active.filter((b) => ["held", "pending"].includes(b.status)).length;
  const sum = bills?.summary;
  // still to serve, soonest first
  const queue = active
    .filter((b) => b.status !== "completed")
    .sort((a, b) => `${a.date ?? day} ${a.start}`.localeCompare(`${b.date ?? day} ${b.start}`))
    .slice(0, 6);
  const isToday = day === today();

  return (
    <div className="ad-stack ad-overview">
      <div className="ad-overview-day">
        <button type="button" className="ad-icon-btn ad-secondary" onClick={() => setDay(addDays(day, -1))} aria-label="วันก่อนหน้า">‹</button>
        <DateInput className="ad-date-fill" buttonClassName="ad-overview-date" value={day} onChange={setDay} aria-label="เลือกวัน">
          <span>{isToday ? "วันนี้ · " : ""}{shortDay(day)}</span>
        </DateInput>
        <button type="button" className="ad-icon-btn ad-secondary" onClick={() => setDay(addDays(day, 1))} aria-label="วันถัดไป">›</button>
        {!isToday && <button type="button" className="ad-link" onClick={() => setDay(today())}>วันนี้</button>}
      </div>
      {error && <p className="ad-error" role="alert">{error}</p>}

      <section className="ad-kpis" aria-label="ตัวเลขของวัน">
        <button type="button" className="ad-kpi" onClick={() => onNavigate?.("bookings")}>
          <span>{isToday ? "นัดวันนี้" : "นัดวันนั้น"}</span>
          <strong>{bookings === null ? "…" : active.length}</strong>
        </button>
        <button type="button" className="ad-kpi" data-tone={waiting > 0 ? "accent" : undefined} onClick={() => onNavigate?.("bookings")}>
          <span>รอยืนยัน</span>
          <strong>{bookings === null ? "…" : waiting}</strong>
        </button>
        <button type="button" className="ad-kpi" onClick={() => onNavigate?.("bills")}>
          <span>{isToday ? "ยอดวันนี้" : "ยอดวันนั้น"}</span>
          <strong data-small>{sum ? Number(sum.net).toLocaleString("th-TH") : "…"}</strong>
        </button>
      </section>

      <section className="ad-queue-wrap" aria-labelledby="queue-title">
        <div className="ad-row ad-between">
          <h2 id="queue-title">คิวถัดไป</h2>
          <button type="button" className="ad-link" onClick={() => onNavigate?.("bookings")}>ดูทั้งวัน</button>
        </div>
        <Status save={save} />
        {!bookings && !error && <p className="ad-muted">กำลังโหลด…</p>}
        {bookings && queue.length === 0 && <p className="ad-empty">ไม่มีคิวที่รอให้บริการ</p>}
        <ul className="ad-queue">
          {queue.map((b) => {
            const waitingDeposit = ["held", "pending"].includes(b.status) && b.depositDue !== null && b.depositDue !== undefined;
            const [label, tone] = waitingDeposit
              ? (b.status === "pending" ? ["รอตรวจสลิป", "warn"] : ["รอโอนมัดจำ", "warn"])
              : STATUS[b.status] ?? [b.status, "off"];
            const action = waitingDeposit
                ? { label: "ยืนยันมัดจำ", primary: true, run: () => confirmDeposit(b) }
                : ["pending", "confirmed"].includes(b.status)
                  ? { label: "มาถึงแล้ว", run: () => act(b, "status", { status: "checked_in" }, `${b.customer.name} มาถึงแล้ว`) }
                  : b.status === "checked_in"
                    ? { label: "ปิดบิล", primary: true, run: () => onOpenBooking?.(b) }
                    : null;
            return (
              <li key={b.id} className="ad-queue-item" data-tone={tone} data-testid="queue-item">
                <div className="ad-queue-time">
                  <strong>{b.start}</strong>
                  <span>{lengthText(b.start, b.end)}</span>
                </div>
                <div className="ad-queue-main">
                  <strong>{b.customer.name}</strong>
                  <span className="ad-queue-what">{b.offering.name}{b.resources.length ? ` · ${b.resources.map((r) => r.name).join(", ")}` : ""}</span>
                  <span className="ad-status" data-tone={tone}>{label}</span>
                </div>
                {action && (
                  <button type="button" className={action.primary ? "ad-primary ad-queue-act" : "ad-secondary ad-queue-act"} disabled={save.busy} onClick={action.run}>{action.label}</button>
                )}
                <button type="button" className="ad-queue-more" aria-label={`ดูการจองของ ${b.customer.name}`} onClick={() => onOpenBooking?.(b)}>⋯</button>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="ad-card ad-takings" aria-labelledby="takings-title">
        <div className="ad-row ad-between">
          <h2 id="takings-title">รายรับ</h2>
          <button type="button" className="ad-link" onClick={() => onNavigate?.("bills")}>ดูบิล</button>
        </div>
        {sum ? (
          <div className="ad-takings-row">
            <strong>{money(sum.net)}</strong>
            <span className="ad-muted">
              {sum.closedBills} บิล
              {Object.entries(METHODS).map(([k, v]) => (sum.byMethod[k] ? ` · ${v} ${money(sum.byMethod[k])}` : "")).join("")}
              {sum.refunds > 0 ? ` · คืนเงิน ${money(sum.refunds)}` : ""}
            </span>
          </div>
        ) : !error && <p className="ad-muted">กำลังโหลด…</p>}
      </section>

      <button type="button" className="ad-fab" aria-label="เพิ่มการจอง" onClick={onAddBooking}>
        <span aria-hidden="true">+</span><span className="ad-fab-label">เพิ่มการจอง</span>
      </button>
    </div>
  );
}

// "60 นาที" · "2 ชม." · "1 ชม. 30 นาที" from two HH:MM times on the same day
function lengthText(start, end) {
  const toMin = (t) => (typeof t === "string" && /^\d{2}:\d{2}/.test(t) ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) : null);
  const a = toMin(start);
  const b = toMin(end);
  if (a === null || b === null || b <= a) return "";
  const m = b - a;
  if (m < 60) return `${m} นาที`;
  return m % 60 ? `${Math.floor(m / 60)} ชม. ${m % 60} นาที` : `${m / 60} ชม.`;
}

const shortDay = (date) =>
  new Intl.DateTimeFormat("th-TH", { timeZone: "UTC", weekday: "long", day: "numeric", month: "short" }).format(new Date(`${date}T00:00:00Z`));

const STATUS = {
  held: ["รอชำระ", "warn"],
  pending: ["รอยืนยัน", "warn"],
  confirmed: ["ยืนยันแล้ว", "info"],
  checked_in: ["มาถึงแล้ว", "ok"],
  completed: ["เสร็จแล้ว", "done"],
  cancelled: ["ยกเลิก", "off"],
  no_show: ["ไม่มา", "off"],
  expired: ["หมดเวลา", "off"]
};
const SOURCE = { web: "จองผ่านเว็บ", liff: "จองผ่าน LINE", line_chat: "แชท LINE", admin: "ร้านบันทึก" };
const ACTIVE = ["held", "pending", "confirmed", "checked_in", "completed"];

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const longDate = (date) =>
  new Intl.DateTimeFormat("th-TH", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(`${date}T00:00:00Z`));

function BookingsTab({ slug, catalog, initialDay, focusId = null, startAdding = false }) {
  const [day, setDay] = useState(() => initialDay ?? today());
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const [form, setForm] = useState(() => (startAdding ? {} : null)); // { booking? } while the form is open
  const [checkout, setCheckout] = useState(null); // the booking whose bill is being closed
  const [showOff, setShowOff] = useState(false);
  const [link, setLink] = useState(null); // { path, name, phone, date, time } while the link is on screen
  const [docs, setDocs] = useState(null); // the booking whose rental documents are open
  const save = useSave();

  const load = useCallback(async () => {
    try {
      setList(await api("GET", shopPath(slug, `/bookings?from=${day}`)));
      setError("");
    } catch (e) {
      if (e.status === 401) window.location.href = "/dashboard";
      setError(e.message);
    }
  }, [slug, day]);

  useEffect(() => {
    setList(null);
    load();
    // keep the desk's list fresh while it stays open
    const timer = setInterval(() => document.visibilityState === "visible" && load(), 60000);
    return () => clearInterval(timer);
  }, [load]);

  // a booking opened from the scanner: bring it into view once the day's list is in
  useEffect(() => {
    if (!focusId || !list) return;
    document.getElementById(`booking-${focusId}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focusId, list]);

  async function act(booking, path, body, done) {
    if (await save.run(() => api("POST", shopPath(slug, `/bookings/${booking.id}/${path}`), body), done)) load();
  }

  function cancel(booking) {
    const reason = window.prompt(`ยกเลิกการจองของ ${booking.customer.name} เวลา ${booking.start}?\nเหตุผล (ไม่บังคับ)`, "");
    if (reason === null) return;
    act(booking, "cancel", { reason }, (r) => withLine("ยกเลิกแล้ว", r));
  }

  async function sendLink(booking) {
    if (booking.hasLink && !window.confirm(`${booking.customer.name} มีลิงก์จัดการการจองอยู่แล้ว\nส่งลิงก์ใหม่จะทำให้ลิงก์เดิมใช้ไม่ได้ ทำต่อไหม?`)) return;
    let made = null;
    const ok = await save.run(async () => {
      made = await api("POST", shopPath(slug, `/bookings/${booking.id}/manage-link`));
    }, "สร้างลิงก์แล้ว");
    if (ok) {
      setLink({ path: made.managePath, name: booking.customer.name, phone: booking.customer.phone, date: booking.date, time: booking.start });
      load();
    }
  }

  async function confirmDeposit(booking) {
    const answer = window.prompt(`ยืนยันว่าได้รับมัดจำของ ${booking.customer.name} แล้ว\nยอดที่ได้รับ (บาท) — ใส่ 0 ถ้ายืนยันคิวโดยไม่บันทึกเงิน`, String(booking.depositDue ?? 0));
    if (answer === null) return;
    const amount = Number(answer);
    if (!Number.isFinite(amount) || amount < 0) return window.alert("ยอดเงินไม่ถูกต้อง");
    act(booking, "deposit", { amount }, `ยืนยันมัดจำของ ${booking.customer.name} แล้ว`);
  }

  function noShow(booking) {
    if (!window.confirm(`บันทึกว่า ${booking.customer.name} ไม่มา? ช่วงเวลานี้จะว่างให้คนอื่นจอง`)) return;
    act(booking, "status", { status: "no_show" }, "บันทึกว่าไม่มา");
  }

  const active = (list ?? []).filter((b) => ACTIVE.includes(b.status));
  const shown = showOff ? list ?? [] : active;
  const off = (list?.length ?? 0) - active.length;
  const count = (status) => active.filter((b) => b.status === status).length;

  return (
    <div className="ad-stack">
      {link && <ManageLinkCard shop={catalog.shop} link={link} onClose={() => setLink(null)} />}
      <RentalTimeline slug={slug} catalog={catalog} day={day} onDay={setDay} refresh={list} />
      {docs && <DocumentsPanel slug={slug} booking={docs} onClose={() => { setDocs(null); load(); }} />}
      <div className="ad-bookings-layout">
      <BookingCalendar slug={slug} day={day} onDay={setDay} refresh={list} />
      <section className="ad-card">
        <div className="ad-row ad-wrap ad-between">
          <div className="ad-row ad-wrap">
            <button type="button" className="ad-secondary ad-icon-btn" onClick={() => setDay(addDays(day, -1))} aria-label="วันก่อนหน้า">‹</button>
            <DateInput value={day} onChange={setDay} aria-label="วันที่" />
            <button type="button" className="ad-secondary ad-icon-btn" onClick={() => setDay(addDays(day, 1))} aria-label="วันถัดไป">›</button>
            {day !== today() && <button type="button" className="ad-link" onClick={() => setDay(today())}>วันนี้</button>}
          </div>
          <button type="button" className="ad-primary" onClick={() => setForm({})}>+ เพิ่มการจอง</button>
        </div>
        <div>
          <h2>{longDate(day)}{day === today() ? <span style={{ whiteSpace: "nowrap" }}> (วันนี้)</span> : ""}</h2>
          {list && (
            <p className="ad-muted">
              {active.length} การจอง
              {count("checked_in") ? ` · มาถึงแล้ว ${count("checked_in")}` : ""}
              {count("completed") ? ` · เสร็จแล้ว ${count("completed")}` : ""}
              {off > 0 && (
                <>
                  {" · "}
                  <button type="button" className="ad-link" onClick={() => setShowOff(!showOff)}>
                    {showOff ? "ซ่อน" : "แสดง"}ที่ยกเลิก/ไม่มา ({off})
                  </button>
                </>
              )}
            </p>
          )}
        </div>
        <Status save={save} />
        {error && <p className="ad-error">{error}</p>}
        {!list && !error && <p className="ad-muted">กำลังโหลด…</p>}
        {list && shown.length === 0 && <p className="ad-empty">ยังไม่มีการจองในวันนี้</p>}
        <ul className="ad-bookings">
          {shown.map((b) => {
            const waitingDeposit = ["held", "pending"].includes(b.status) && b.depositDue !== null && b.depositDue !== undefined;
            const [label, tone] = waitingDeposit
              ? (b.status === "pending" ? ["รอตรวจสลิป", "warn"] : ["รอโอนมัดจำ", "warn"])
              : STATUS[b.status] ?? [b.status, "off"];
            const open = ["held", "pending", "confirmed"].includes(b.status);
            const paid = b.bill?.status === "closed";
            const billable = !paid && ["pending", "confirmed", "checked_in", "completed"].includes(b.status);
            return (
              <li key={b.id} id={`booking-${b.id}`} className="ad-booking" data-tone={tone} data-focus={b.id === focusId || undefined}>
                <div className="ad-booking-time">
                  {b.endDate && b.endDate !== b.date ? (
                    // a rental over several days: what happens on the day shown
                    day === b.date ? <><strong>{b.start}</strong><span>รับ</span></>
                      : day === b.endDate ? <><strong>{b.end}</strong><span>คืน</span></>
                      : <><strong>ทั้งวัน</strong><span>กำลังเช่า</span></>
                  ) : (
                    <>
                      <strong>{b.start}</strong>
                      <span>{b.end}</span>
                    </>
                  )}
                </div>
                <div className="ad-booking-main">
                  <div className="ad-row ad-wrap">
                    <strong className="ad-booking-name">{b.customer.name}</strong>
                    <span className="ad-status" data-tone={tone}>{label}</span>
                    {paid && <span className="ad-status" data-tone="ok">ชำระแล้ว {money(b.bill.paid)}</span>}
                  </div>
                  <div className="ad-muted">
                    {[b.offering.name, ...(b.services ?? []).map((s) => s.name)].join(" + ")}
                    {b.resources.length ? ` · ${b.resources.map((r) => r.name).join(", ")}` : ""}
                    {b.partySize > 1 ? ` · ${b.partySize} คน` : ""}
                    {b.price ? ` · ${money(b.price)}` : ""}
                  </div>
                  {b.addons?.length > 0 && <div className="ad-muted">+ {b.addons.map((a) => `${a.name}${a.quantity > 1 ? ` ×${a.quantity}` : ""}`).join(", ")}</div>}
                  {b.heldReward && <div className="ad-deposit-line" data-tone="ok">⭐ ลูกค้าใช้คะแนน: {b.heldReward.name} ({b.heldReward.points} คะแนน) · หักให้ตอนปิดบิล</div>}
                  {b.documents && (
                    <div className="ad-deposit-line" data-tone={b.documents.received >= b.documents.asked ? "ok" : "warn"}>
                      เอกสาร {b.documents.received}/{b.documents.asked}
                      {b.documents.received > 0
                        ? <> · <button type="button" className="ad-link" onClick={() => setDocs(b)}>ดูเอกสาร</button></>
                        : " · ลูกค้ายังไม่ได้ส่ง (ส่งได้จากลิงก์การจองของลูกค้า)"}
                    </div>
                  )}
                  {waitingDeposit && b.slipCheck && <SlipCheckLine check={b.slipCheck} due={b.depositDue} />}
                  {waitingDeposit && (
                    <div className="ad-deposit-line">
                      มัดจำ {money(b.depositDue)}
                      {b.slips > 0
                        ? <> · <a className="ad-link" href={`/api/dashboard/shops/${encodeURIComponent(slug)}/bookings/${b.id}/slip`} target="_blank" rel="noreferrer">ดูสลิป{b.slips > 1 ? ` (ล่าสุดจาก ${b.slips})` : ""}</a></>
                        : " · ยังไม่ได้ส่งสลิป"}
                    </div>
                  )}
                  {b.note && <div className="ad-booking-note">📝 {b.note}</div>}
                  <div className="ad-muted">
                    {b.customer.phone && <a className="ad-link" href={`tel:${b.customer.phone}`}>{b.customer.phone}</a>}
                    {b.customer.phone ? " · " : ""}
                    {SOURCE[b.source] ?? b.source}
                    {b.statusReason === "บันทึกย้อนหลัง" ? " (ย้อนหลัง)" : ""}
                    {b.status === "held" && b.holdExpiresAt
                      ? ` · รอถึง ${new Intl.DateTimeFormat("th-TH", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(b.holdExpiresAt))}`
                      : ""}
                  </div>
                  {b.notes && <p className="ad-booking-notes">{b.notes}</p>}
                  {b.statusReason && ["cancelled", "no_show"].includes(b.status) && <p className="ad-booking-notes">{b.statusReason}</p>}
                </div>
                <BookingActions
                  busy={save.busy}
                  actions={[
                    waitingDeposit && { label: "ยืนยันมัดจำ", run: () => confirmDeposit(b), primary: true },
                    open && b.status !== "held" && { label: "มาถึงแล้ว", run: () => act(b, "status", { status: "checked_in" }, `${b.customer.name} มาถึงแล้ว`) },
                    billable && { label: "ปิดบิล", run: () => setCheckout(b), primary: ["checked_in", "completed"].includes(b.status) },
                    b.status === "checked_in" && { label: "เสร็จแล้ว", run: () => act(b, "status", { status: "completed" }, "บันทึกว่าเสร็จแล้ว") },
                    open && { label: "เลื่อน", run: () => setForm({ booking: b }) },
                    open && { label: b.hasLink ? "ส่งลิงก์ใหม่ให้ลูกค้า" : "ส่งลิงก์ให้ลูกค้า", run: () => sendLink(b) },
                    open && { label: "ยกเลิก", run: () => cancel(b), danger: true },
                    open && b.status !== "held" && { label: "ไม่มา", run: () => noShow(b) },
                    b.status === "checked_in" && { label: "ย้อนกลับ", run: () => act(b, "status", { status: "confirmed" }, "ย้อนกลับแล้ว") },
                    b.status === "completed" && !paid && { label: "ย้อนกลับ", run: () => act(b, "status", { status: "checked_in" }, "ย้อนกลับแล้ว") }
                  ]}
                />
              </li>
            );
          })}
        </ul>
      </section>
      </div>
      {checkout && (
        <CheckoutForm
          key={checkout.id}
          slug={slug}
          booking={checkout}
          onClose={() => setCheckout(null)}
          onSaved={() => {
            setCheckout(null);
            load();
          }}
        />
      )}
      {form && (
        <BookingForm
          key={form.booking?.id ?? "new"}
          slug={slug}
          catalog={catalog}
          booking={form.booking}
          defaultDate={day}
          onClose={() => setForm(null)}
          onSaved={(date, newLink) => {
            setForm(null);
            setLink(newLink);
            if (date !== day) setDay(date);
            else load();
          }}
        />
      )}
    </div>
  );
}

// The month at a glance (owner's ask): a dot on each day with bookings (orange when some still wait
// for the shop), today ringed, the chosen day filled; tap a day and its list shows under the calendar.
// Folds away to the day arrows, remembered on this device.
const WEEKDAYS = ["อา", "จ", "อ", "พ", "พฤ", "ศ", "ส"];
function BookingCalendar({ slug, day, onDay, refresh }) {
  const [month, setMonth] = useState(day.slice(0, 7));
  const [counts, setCounts] = useState({});
  const [open, setOpenState] = useState(true);
  useEffect(() => {
    try {
      // on a phone the day's list comes first; the calendar opens from "ปฏิทิน" unless they chose otherwise
      const saved = window.localStorage.getItem("kiwmee.dash.calendar");
      if (saved === "closed" || (saved === null && window.matchMedia("(max-width: 759px)").matches)) setOpenState(false);
    } catch { /* private mode */ }
  }, []);
  const setOpen = (on) => {
    setOpenState(on);
    try { window.localStorage.setItem("kiwmee.dash.calendar", on ? "open" : "closed"); } catch { /* private mode */ }
  };
  // the month follows the chosen day (the arrows below, a date picked elsewhere)
  useEffect(() => setMonth(day.slice(0, 7)), [day]);
  const first = `${month}-01`;
  const lead = new Date(`${first}T00:00:00Z`).getUTCDay();
  const start = addDays(first, -lead);
  // as many weeks as the month needs (five, sometimes four or six)
  const monthDays = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const length = Math.ceil((lead + monthDays) / 7) * 7;
  useEffect(() => {
    if (!open) return;
    let current = true;
    api("GET", shopPath(slug, `/bookings/days?from=${start}&days=${length}`))
      .then((rows) => current && setCounts(Object.fromEntries((rows ?? []).map((r) => [r.date, r]))))
      .catch(() => current && setCounts({}));
    return () => { current = false; };
  }, [slug, start, length, refresh, open]);
  const shift = (n) => {
    const d = new Date(`${first}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + n);
    setMonth(d.toISOString().slice(0, 7));
  };
  const title = new Intl.DateTimeFormat("th-TH", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(`${first}T00:00:00Z`));
  const now = today();
  const cells = Array.from({ length }, (_, i) => addDays(start, i));
  const total = cells.filter((d) => d.startsWith(month)).reduce((n, d) => n + (counts[d]?.count ?? 0), 0);
  return (
    <section className="ad-card ad-calendar" aria-label="ปฏิทินการจอง" data-testid="booking-calendar">
      <div className="ad-calendar-head">
        <button type="button" className="ad-secondary ad-icon-btn" onClick={() => shift(-1)} aria-label="เดือนก่อนหน้า" hidden={!open}>‹</button>
        <div className="ad-calendar-title">
          <strong>{title}</strong>
          {open && <span className="ad-muted">{total} การจองในเดือนนี้</span>}
        </div>
        <button type="button" className="ad-secondary ad-icon-btn" onClick={() => shift(1)} aria-label="เดือนถัดไป" hidden={!open}>›</button>
        <button type="button" className="ad-link" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? "ย่อปฏิทิน" : "ดูปฏิทิน"}</button>
      </div>
      {open && (
        <>
          <div className="ad-calendar-grid" role="grid">
            {WEEKDAYS.map((w) => <span key={w} className="ad-calendar-dow" role="columnheader">{w}</span>)}
            {cells.map((d) => {
              const c = counts[d];
              return (
                <button
                  key={d}
                  type="button"
                  role="gridcell"
                  className="ad-calendar-day"
                  data-outside={!d.startsWith(month) || undefined}
                  data-today={d === now || undefined}
                  aria-selected={d === day}
                  aria-label={`${longDate(d)}${c?.count ? ` · ${c.count} การจอง${c.waiting ? ` (รอยืนยัน ${c.waiting})` : ""}` : ""}`}
                  onClick={() => onDay(d)}
                >
                  <span>{Number(d.slice(8))}</span>
                  {c?.count > 0 && (
                    <i className="ad-calendar-dot" data-waiting={c.waiting > 0 || undefined} aria-hidden="true">{c.count > 1 ? c.count : ""}</i>
                  )}
                </button>
              );
            })}
          </div>
          <div className="ad-calendar-legend" aria-hidden="true">
            <span><i className="ad-calendar-dot" /> มีการจอง</span>
            <span><i className="ad-calendar-dot" data-waiting /> มีรอยืนยัน</span>
            {day !== now && <button type="button" className="ad-link" onClick={() => onDay(now)}>ไปวันนี้</button>}
          </div>
        </>
      )}
    </section>
  );
}

const SLIP_REASON = {
  AMOUNT_LOW: "ยอดน้อยกว่ามัดจำ",
  RECEIVER_MISMATCH: "บัญชีผู้รับไม่ตรงกับร้าน",
  RECEIVER_UNKNOWN: "ตรวจบัญชีผู้รับไม่ได้",
  TOO_EARLY: "โอนก่อนจองคิวนี้",
  DUPLICATE: "สลิปนี้เคยใช้แล้ว",
  UNREADABLE: "อ่านสลิปไม่ได้"
};

/** The latest slip's automatic check (migration …003300): what passed, what to look at */
function SlipCheckLine({ check, due }) {
  if (check.status === "error") return <div className="ad-deposit-line" data-tone="warn">ตรวจสลิปอัตโนมัติไม่สำเร็จ — ดูสลิปเอง</div>;
  const facts = [
    check.amount !== null ? `ยอด ${money(check.amount)}` : null,
    check.paidAt ? `โอน ${new Intl.DateTimeFormat("th-TH", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(check.paidAt))}` : null,
    check.receiver ? `ถึง ${check.receiver}` : null
  ].filter(Boolean).join(" · ");
  return (
    <div className="ad-deposit-line" data-tone={check.status === "passed" ? "ok" : "warn"}>
      {check.status === "passed" ? "✓ สลิปผ่านการตรวจ" : `⚠ ${check.reasons.map((r) => SLIP_REASON[r] ?? r).join(" · ")}`}
      {facts ? <span className="ad-muted"> · {facts}</span> : null}
      {check.status === "passed" && due ? <span className="ad-muted"> (มัดจำ {money(due)})</span> : null}
    </div>
  );
}

// The customer's own link (see, move or cancel), shown once for the shop to send by LINE, SMS or copy.
function ManageLinkCard({ shop, link, onClose }) {
  const [copied, setCopied] = useState(false);
  const card = useRef(null);
  useEffect(() => {
    card.current?.scrollIntoView?.({ block: "nearest" });
  }, [link.path]);
  const url = typeof window === "undefined" ? link.path : new URL(link.path, window.location.origin).toString();
  const message = `นัดของคุณที่ ${shop.name}\n${longDate(link.date)} เวลา ${link.time} น.\nดู เลื่อน หรือยกเลิกนัดได้ที่ ${url}`;
  async function copy() {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <section className="ad-card ad-link-card" aria-labelledby="manage-link-title" ref={card}>
      <div className="ad-row ad-between">
        <h2 id="manage-link-title">ส่งลิงก์ให้ {link.name}</h2>
        <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
      </div>
      <p className="ad-muted">ลูกค้าใช้ลิงก์นี้ดู เลื่อน หรือยกเลิกนัดเองได้ตามกติกาของร้าน · ลิงก์แสดงครั้งเดียว ถ้าทำหายให้ส่งลิงก์ใหม่</p>
      <textarea className="ad-link-message" readOnly rows={4} value={message} aria-label="ข้อความที่จะส่ง" onFocus={(e) => e.target.select()} />
      <div className="ad-row ad-wrap">
        <button type="button" className="ad-primary" onClick={copy}>{copied ? "คัดลอกแล้ว" : "คัดลอกข้อความ"}</button>
        <a className="ad-secondary" href={`https://line.me/R/share?text=${encodeURIComponent(message)}`} target="_blank" rel="noreferrer">ส่งทาง LINE</a>
        {link.phone && <a className="ad-secondary" href={`sms:${link.phone}?body=${encodeURIComponent(message)}`}>ส่ง SMS</a>}
      </div>
    </section>
  );
}

// One clear next step per booking; the rest wait behind "⋯" so a phone row stays one line.
// actions: in order of preference; falsy entries are skipped. `primary` forces the main button.
function BookingActions({ actions, busy }) {
  const list = actions.filter(Boolean);
  if (list.length === 0) return null;
  const main = list.find((a) => a.primary) ?? list[0];
  const more = list.filter((a) => a !== main);
  const run = (action, event) => {
    const menu = event.currentTarget.closest("details");
    if (menu) menu.open = false;
    action.run();
  };
  return (
    <div className="ad-booking-actions">
      <button type="button" className="ad-primary" disabled={busy} onClick={(e) => run(main, e)}>{main.label}</button>
      {more.length > 0 && (
        <details className="ad-more">
          <summary aria-label="ตัวเลือกเพิ่มเติม">⋯</summary>
          <div className="ad-more-menu">
            {more.map((a) => (
              <button key={a.label} type="button" data-danger={a.danger || undefined} disabled={busy} onClick={(e) => run(a, e)}>{a.label}</button>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

// ---------- bills (members, staff included; refunds owner-only) ----------

const METHODS = { cash: "เงินสด", transfer: "โอน", card: "บัตร", online: "ออนไลน์" };
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

// coupons (migration …005000): what a code takes off an amount — the same rule as public.coupon_value
const couponOff = (c, total) => {
  const t = Math.max(round2(total), 0);
  const raw = c.kind === "percent" ? Math.min((t * c.value) / 100, c.maxDiscount ?? Infinity) : c.value;
  return round2(Math.min(t, raw));
};
const couponText = (c) => (c.kind === "percent" ? `ลด ${c.value}%${c.maxDiscount ? ` (สูงสุด ${money(c.maxDiscount)})` : ""}` : `ลด ${money(c.value)}`);

/** How the customer paid: one or more lines that must add up to `due` */
function PaymentLines({ lines, setLines, due }) {
  const paid = round2(lines.reduce((t, l) => t + (Number(l.amount) || 0), 0));
  const left = round2(due - paid);
  const setLine = (i, patch) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <div className="ad-field">
      ชำระโดย
      {lines.map((l, i) => (
        <div key={i} className="ad-row ad-wrap">
          <select value={l.method} onChange={(e) => setLine(i, { method: e.target.value })} aria-label={`ช่องทางที่ ${i + 1}`}>
            {Object.entries(METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <input type="number" min={0} step="0.01" inputMode="decimal" className="ad-short" value={l.amount} onChange={(e) => setLine(i, { amount: e.target.value })} aria-label={`ยอดช่องทางที่ ${i + 1}`} />
          {lines.length > 1 && <button type="button" className="ad-link" onClick={() => setLines(lines.filter((_, j) => j !== i))}>ลบ</button>}
        </div>
      ))}
      <div className="ad-row ad-wrap">
        {lines.length < 4 && (
          <button type="button" className="ad-link" onClick={() => setLines([...lines, { method: "transfer", amount: left > 0 ? String(left) : "" }])}>+ แยกจ่ายหลายช่องทาง</button>
        )}
        <span className={left === 0 ? "ad-ok" : "ad-error"} role="status">
          {left === 0 ? "ยอดครบ" : left > 0 ? `ขาดอีก ${money(left)}` : `เกิน ${money(-left)}`}
        </span>
      </div>
    </div>
  );
}

const toPayments = (lines) => lines.map((l) => ({ method: l.method, amount: Number(l.amount) || 0 }));

/** Close a booking's bill after the visit: the amount (editable) and how it was paid */
// ---------- the points programme (migration …002800): rules, rewards, members ----------

// ---------- reviews: what customers said; answer them, owners can hide one ----------

function ReviewsTab({ slug }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState({}); // review id → reply being typed
  const save = useSave();
  const base = shopPath(slug, "/reviews");

  const load = useCallback(async () => {
    try {
      setData(await api("GET", base));
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }, [base]);
  useEffect(() => {
    load();
  }, [load]);

  if (error) return <section className="ad-card"><p className="ad-error">{error}</p></section>;
  if (!data) return <section className="ad-card"><p className="ad-muted">กำลังโหลด…</p></section>;

  const change = (id, body, done) => save.run(async () => setData(await api("PUT", `${base}/${id}`, body)), done);
  return (
    <div className="ad-stack">
      <section className="ad-card">
        <h2>รีวิวจากลูกค้า</h2>
        {data.count > 0 ? (
          <p><strong>{data.average.toFixed(1)}</strong> ★ จาก {data.count} รีวิว · ลูกค้ารีวิวได้หลังรับบริการเสร็จแล้ว (สถานะ "เสร็จแล้ว")</p>
        ) : (
          <p className="ad-muted">ยังไม่มีรีวิว · ลูกค้ารีวิวได้หลังรับบริการเสร็จแล้ว (สถานะ "เสร็จแล้ว") จากหน้า "การจองของฉัน" ใน LINE</p>
        )}
        {save.error && <p className="ad-error" role="alert">{save.error}</p>}
        {save.done && <p className="ad-muted" role="status">{save.done}</p>}
      </section>
      {data.items.map((r) => {
        const text = draft[r.id] ?? r.reply ?? "";
        return (
          <section className="ad-card" key={r.id} style={r.hidden ? { opacity: 0.7 } : undefined}>
            <div className="ad-row ad-between">
              <strong>{"★".repeat(r.rating)}<span aria-hidden="true" style={{ color: "#D8D5E6" }}>{"★".repeat(5 - r.rating)}</span> <span className="ad-muted">{r.rating}/5</span></strong>
              <span className="ad-muted">{r.date}</span>
            </div>
            <p className="ad-muted">{r.anonymous ? `${r.customer} (ลูกค้าเลือกไม่แสดงชื่อ)` : r.customer} · {r.offering}</p>
            {r.tags.length > 0 && <p className="ad-muted">{r.tags.join(" · ")}</p>}
            {r.comment && <p style={{ whiteSpace: "pre-wrap" }}>{r.comment}</p>}
            {r.hidden && <p className="ad-error">ซ่อนจากหน้าสาธารณะอยู่</p>}
            <label>
              คำตอบของร้าน
              <textarea rows={2} maxLength={600} value={text} onChange={(e) => setDraft((d) => ({ ...d, [r.id]: e.target.value }))} placeholder="ขอบคุณที่มาใช้บริการ…" />
            </label>
            <div className="ad-row">
              <button type="button" className="ad-primary" disabled={save.busy || text.trim() === (r.reply ?? "")} onClick={() => change(r.id, { reply: text }, text.trim() ? "ส่งคำตอบแล้ว" : "ลบคำตอบแล้ว").then(() => setDraft((d) => ({ ...d, [r.id]: undefined })))}>
                {r.reply ? "แก้คำตอบ" : "ตอบกลับ"}
              </button>
              {data.canHide && (
                <button type="button" className="ad-secondary" disabled={save.busy} onClick={() => change(r.id, { hidden: !r.hidden }, r.hidden ? "แสดงรีวิวแล้ว" : "ซ่อนรีวิวแล้ว")}>
                  {r.hidden ? "แสดงในหน้าสาธารณะ" : "ซ่อนรีวิว"}
                </button>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

// ---------- coupon codes (migration …005000) ----------
const COUPON_STATUS = { active: ["ใช้ได้", "ok"], off: ["ปิดอยู่", "off"], expired: ["หมดอายุ", "warn"], scheduled: ["ยังไม่เริ่ม", "info"], used_up: ["ใช้ครบแล้ว", "warn"] };
const NEW_COUPON = { id: null, code: "", title: "", kind: "percent", value: "", maxDiscount: "", minSpend: "", startsOn: "", endsOn: "", maxUses: "", perCustomer: "1", listed: true, active: true };
const dayText = (d) => new Intl.DateTimeFormat("th-TH", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).format(new Date(`${d}T00:00:00Z`));

function couponBody(c) {
  const num = (v) => (v === "" || v === null || v === undefined ? null : Number(v));
  return {
    code: c.code,
    title: c.title,
    kind: c.kind,
    value: Number(c.value),
    maxDiscount: c.kind === "percent" ? num(c.maxDiscount) : null,
    minSpend: num(c.minSpend) ?? 0,
    startsOn: c.startsOn || null,
    endsOn: c.endsOn || null,
    maxUses: num(c.maxUses),
    perCustomer: num(c.perCustomer) ?? 1,
    listed: c.listed,
    active: c.active
  };
}

function CouponsTab({ slug }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [form, setForm] = useState(null);
  const save = useSave();
  const base = shopPath(slug, "/coupons");

  const load = useCallback(async () => {
    try {
      setData(await api("GET", base));
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }, [base]);
  useEffect(() => {
    load();
  }, [load]);

  if (error) return <section className="ad-card"><p className="ad-error">{error}</p></section>;
  if (!data) return <section className="ad-card"><p className="ad-muted">กำลังโหลด…</p></section>;
  const set = (patch) => setForm((f) => ({ ...f, ...patch }));

  function edit(c) {
    setForm({ ...NEW_COUPON, ...c, maxDiscount: c.maxDiscount ?? "", minSpend: c.minSpend || "", startsOn: c.startsOn ?? "", endsOn: c.endsOn ?? "", maxUses: c.maxUses ?? "", perCustomer: String(c.perCustomer) });
  }

  async function submit(event) {
    event.preventDefault();
    const body = couponBody(form);
    const ok = await save.run(async () => setData(await api(form.id ? "PUT" : "POST", form.id ? `${base}/${form.id}` : base, body)), form.id ? "บันทึกคูปองแล้ว" : "เพิ่มคูปองแล้ว");
    if (ok) setForm(null);
  }

  async function toggle(c) {
    await save.run(async () => setData(await api("PUT", `${base}/${c.id}`, couponBody({ ...c, active: !c.active }))), c.active ? "ปิดคูปองแล้ว" : "เปิดคูปองแล้ว");
  }

  return (
    <div className="ad-stack">
      <section className="ad-card ad-loy-section">
        <div className="ad-row ad-between ad-wrap">
          <div>
            <h2>คูปองส่วนลด</h2>
            <p className="ad-muted">ลูกค้ากรอกโค้ดตอนจองคิว หรือร้านเลือกโค้ดตอนปิดบิล · ใช้คู่กับรางวัลจากคะแนนไม่ได้</p>
          </div>
          {!form && <button type="button" className="ad-primary" style={{ whiteSpace: "nowrap" }} onClick={() => setForm({ ...NEW_COUPON })}>+ เพิ่มคูปอง</button>}
        </div>
        <Status save={save} />
        {data.coupons.length === 0 && !form && <p className="ad-empty">ยังไม่มีคูปอง</p>}
        <ul className="ad-rewards">
          {data.coupons.map((c) => {
            const [label, tone] = COUPON_STATUS[c.status];
            return (
              <li key={c.id} className="ad-reward" data-off={c.status !== "active" || undefined}>
                <span className="ad-reward-icon" aria-hidden="true">🎟</span>
                <span className="ad-reward-body">
                  <strong>{c.title}</strong>
                  <span className="ad-muted"><b>{c.code}</b> · {couponText(c)}{c.minSpend > 0 ? ` · ขั้นต่ำ ${money(c.minSpend)}` : ""}</span>
                  <span className="ad-muted">
                    {c.startsOn || c.endsOn ? `${c.startsOn ? dayText(c.startsOn) : "ตั้งแต่ตอนนี้"} – ${c.endsOn ? dayText(c.endsOn) : "ไม่มีกำหนด"}` : "ไม่มีวันหมดอายุ"}
                    {` · ใช้แล้ว ${c.used}${c.maxUses ? `/${c.maxUses}` : ""} ครั้ง · คนละ ${c.perCustomer} ครั้ง${c.listed ? "" : " · ซ่อนจากหน้าลูกค้า"}`}
                  </span>
                  <span className="ad-status" data-tone={tone}>{label}</span>
                </span>
                <span className="ad-reward-cost">
                  <button type="button" className="ad-link" disabled={save.busy} onClick={() => edit(c)}>แก้ไข</button>
                  <button type="button" className="ad-link ad-reward-toggle" disabled={save.busy} onClick={() => toggle(c)}>{c.active ? "ปิด" : "เปิดใหม่"}</button>
                </span>
              </li>
            );
          })}
        </ul>
        {form && (
          <form className="ad-loy-new-reward" onSubmit={submit}>
            <h3>{form.id ? `แก้คูปอง ${form.code}` : "คูปองใหม่"}</h3>
            <div className="ad-grid">
              <label className="ad-field">
                โค้ด (A–Z ตัวเลข 3–20 ตัว) {form.id && "· แก้ไม่ได้"}
                <input required disabled={Boolean(form.id)} maxLength={20} pattern="[A-Za-z0-9_\-]{3,20}" placeholder="เช่น WELCOME100" value={form.code} onChange={(e) => set({ code: e.target.value.toUpperCase() })} />
              </label>
              <label className="ad-field">ชื่อคูปอง<input required maxLength={80} placeholder="เช่น ต้อนรับลูกค้าใหม่" value={form.title} onChange={(e) => set({ title: e.target.value })} /></label>
              <label className="ad-field">
                แบบส่วนลด
                <select value={form.kind} onChange={(e) => set({ kind: e.target.value, maxDiscount: "" })}>
                  <option value="percent">ลดเป็น %</option>
                  <option value="baht">ลดเป็นบาท</option>
                </select>
              </label>
              <label className="ad-field">{form.kind === "percent" ? "ลดกี่ %" : "ลดกี่บาท"}<input type="number" required min={form.kind === "percent" ? 1 : 0.01} max={form.kind === "percent" ? 100 : undefined} step="0.01" value={form.value} onChange={(e) => set({ value: e.target.value })} /></label>
              {form.kind === "percent" && <label className="ad-field">ลดสูงสุด (บาท, ไม่บังคับ)<input type="number" min={1} step="0.01" value={form.maxDiscount} onChange={(e) => set({ maxDiscount: e.target.value })} /></label>}
              <label className="ad-field">ยอดขั้นต่ำ (บาท, ไม่บังคับ)<input type="number" min={0} step="0.01" value={form.minSpend} onChange={(e) => set({ minSpend: e.target.value })} /></label>
              <label className="ad-field">ใช้ได้ตั้งแต่ (ไม่บังคับ)<input type="date" value={form.startsOn} onChange={(e) => set({ startsOn: e.target.value })} /></label>
              <label className="ad-field">ใช้ได้ถึงวันที่ (ไม่บังคับ)<input type="date" value={form.endsOn} min={form.startsOn || undefined} onChange={(e) => set({ endsOn: e.target.value })} /></label>
              <label className="ad-field">จำกัดจำนวนครั้งรวม (ไม่บังคับ)<input type="number" min={1} step={1} placeholder="ว่าง = ไม่จำกัด" value={form.maxUses} onChange={(e) => set({ maxUses: e.target.value })} /></label>
              <label className="ad-field">ใช้ได้คนละกี่ครั้ง<input type="number" required min={1} max={100} step={1} value={form.perCustomer} onChange={(e) => set({ perCustomer: e.target.value })} /></label>
            </div>
            <label className="ad-check">
              <input type="checkbox" checked={form.listed} onChange={(e) => set({ listed: e.target.checked })} />
              แสดงในหน้า "คูปอง" ของลูกค้า (ไม่ติ๊ก = โค้ดลับ ใช้เมื่อลูกค้ารู้โค้ดเท่านั้น)
            </label>
            <div className="ad-loy-actions">
              <button type="button" className="ad-link" onClick={() => setForm(null)}>ยกเลิก</button>
              <button className="ad-primary" disabled={save.busy}>{form.id ? "บันทึก" : "เพิ่มคูปอง"}</button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}

function LoyaltyTab({ slug, catalog }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [program, setProgram] = useState(null);
  const [reward, setReward] = useState({ name: "", kind: "discount", offeringId: "", pointsCost: "", discountBaht: "", minTierRank: 0 });
  const [addingReward, setAddingReward] = useState(false);
  const save = useSave();
  const base = shopPath(slug, "/loyalty");

  const load = useCallback(async () => {
    try {
      const d = await api("GET", base);
      setData(d);
      setProgram(d.program);
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }, [base]);
  useEffect(() => {
    load();
  }, [load]);

  if (error) return <section className="ad-card"><p className="ad-error">{error}</p></section>;
  if (!data || !program) return <section className="ad-card"><p className="ad-muted">กำลังโหลด…</p></section>;
  const edit = data.canEdit;
  const setP = (patch) => setProgram((p) => ({ ...p, ...patch }));

  async function saveProgram(event) {
    event.preventDefault();
    const body = { ...program, earnPerBaht: Number(program.earnPerBaht), earnPoints: Number(program.earnPoints), expireMonths: program.expireMonths === "" || program.expireMonths === null ? null : Number(program.expireMonths) };
    if (await save.run(async () => setData(await api("PUT", base, body)), "บันทึกกติกาแล้ว")) load();
  }

  async function addReward(event) {
    event.preventDefault();
    const free = reward.kind === "free_offering";
    const body = {
      name: reward.name,
      kind: reward.kind,
      offeringId: free ? reward.offeringId : null,
      pointsCost: Number(reward.pointsCost),
      discountBaht: free ? (reward.discountBaht === "" ? null : Number(reward.discountBaht)) : Number(reward.discountBaht),
      minTierRank: Number(reward.minTierRank) || 0
    };
    if (await save.run(async () => setData(await api("POST", `${base}/rewards`, body)), "เพิ่มรางวัลแล้ว")) {
      setReward({ name: "", kind: "discount", offeringId: "", pointsCost: "", discountBaht: "", minTierRank: 0 });
      setAddingReward(false);
    }
  }

  async function toggleReward(r) {
    await save.run(async () => setData(await api("PUT", `${base}/rewards/${r.id}`, { ...r, active: !r.active })), r.active ? "ปิดรางวัลแล้ว" : "เปิดรางวัลแล้ว");
  }

  async function adjust(m) {
    const answer = window.prompt(`ปรับคะแนนของ ${m.name} (ตอนนี้ ${m.balance})\nใส่ +50 เพื่อให้ หรือ -50 เพื่อหัก`, "");
    if (answer === null || !answer.trim()) return;
    const points = Number(answer.replace(/\s/g, ""));
    if (!Number.isInteger(points) || points === 0) return window.alert("ใส่จำนวนเต็ม เช่น 50 หรือ -50");
    const note = window.prompt("เหตุผล (ไม่บังคับ)", "") ?? "";
    await save.run(async () => setData(await api("POST", `${base}/adjust`, { lineUserId: m.lineUserId, points, note })), "ปรับคะแนนแล้ว");
  }

  const savedRule = data.program;
  const activeRewards = data.rewards.filter((r) => r.active).length;
  const tierName = (rank) => data.tiers.find((t) => t.rank === rank)?.name ?? `ระดับ ${rank + 1}`;
  return (
    <div className="ad-stack ad-loyalty">
      {!planAllows(catalog, "loyalty") && (
        <PlanLock>
          ระบบสมาชิกและคะแนนใช้ได้ในแพ็กเกจ{UPGRADE_FOR.loyalty} ·{" "}
          {data.program.active
            ? `โปรแกรมที่เปิดไว้แล้วยังทำงานต่อ แต่ถ้าปิดจะเปิดใหม่ในแพ็กเกจ${catalog.plan.name}ไม่ได้`
            : data.program.pausedByPlan
              ? `โปรแกรมพักไว้ตามแพ็กเกจ · สมาชิกและคะแนนอยู่ครบ อายุคะแนนหยุดนับระหว่างพัก · กลับมาทำงานเองเมื่ออัปเกรด`
              : `แพ็กเกจ${catalog.plan.name}ตั้งค่าไว้ก่อนได้ แต่เปิดใช้ไม่ได้`}
        </PlanLock>
      )}
      {/* the programme at a glance: the card members see, whether it is on, the rule, and the numbers */}
      <section className="ad-card ad-loy-hero" aria-label="ภาพรวมบัตรสมาชิก">
        <div className="ad-loy-card">
          <MemberCardFace programName={savedRule.name} balance={1250} logoUrl={data.brand?.logoUrl ?? null}
            tierName={data.tiers[0]?.name} theme={data.tiers[0]?.cardTheme} rule={earnRule(savedRule)} />
          <LogoButtons data={data} edit={edit} slug={slug} onSaved={setData} />
        </div>
        <div className="ad-loy-summary">
          <div className="ad-row ad-between ad-wrap">
            <div>
              <p className="ad-muted">{data.brand?.name ? `แบรนด์ ${data.brand.name}` : "โปรแกรมสมาชิก"}</p>
              <h2>{savedRule.name}</h2>
            </div>
            <span className="ad-status" data-tone={savedRule.active ? "ok" : "off"}>{savedRule.active ? "เปิดใช้อยู่" : "ปิดอยู่"}</span>
          </div>
          <p className="ad-loy-rule">{earnRule(savedRule)}{savedRule.expireMonths ? ` · หมดอายุใน ${savedRule.expireMonths} เดือน` : " · ไม่หมดอายุ"}</p>
          <dl className="ad-loy-stats">
            <div><dt>สมาชิกล่าสุด</dt><dd>{data.members.length.toLocaleString("th-TH")}</dd></div>
            <div><dt>รางวัลที่เปิด</dt><dd>{activeRewards}</dd></div>
            <div><dt>ระดับ</dt><dd>{data.tiers.length || "—"}</dd></div>
          </dl>
          <p className="ad-muted ad-loy-note">ลูกค้าที่จองผ่าน LINE หรือแสดงรหัสสมาชิกตอนจ่ายได้คะแนนเมื่อปิดบิล (จากยอดที่จ่ายจริง ปัดเศษทิ้ง) · ใช้ได้ทุกสาขาของแบรนด์ · คืนเงินแล้วหักคะแนนคืนตามสัดส่วน</p>
          {!edit && <p className="ad-notice">เฉพาะเจ้าของแบรนด์แก้กติกา รางวัล และโลโก้ได้</p>}
        </div>
      </section>

      <form className="ad-card ad-loy-section" onSubmit={saveProgram}>
        <h2>กติกาคะแนน</h2>
        <fieldset disabled={!edit || save.busy} className="ad-fieldset">
          <label className="ad-switch">
            <input type="checkbox" role="switch" checked={program.active} onChange={(e) => setP({ active: e.target.checked })} />
            <span aria-hidden="true" />
            เปิดระบบสะสมคะแนน
          </label>
          <div className="ad-loy-rule-form">
            <label className="ad-field">ชื่อโปรแกรม<input maxLength={60} value={program.name} onChange={(e) => setP({ name: e.target.value })} /></label>
            <label className="ad-field">
              ได้คะแนนจาก
              <select value={program.earnMode} onChange={(e) => setP({ earnMode: e.target.value })}>
                <option value="per_baht">ยอดใช้จ่าย</option>
                <option value="per_visit">จำนวนครั้งที่มา (บัตรสะสมแต้ม)</option>
              </select>
            </label>
          </div>
          <div className="ad-loy-sentence">
            {program.earnMode === "per_baht" ? (
              <>
                <span>ทุก</span>
                <input type="number" min={1} step="0.01" required aria-label="ทุกกี่บาท" value={program.earnPerBaht ?? ""} onChange={(e) => setP({ earnPerBaht: e.target.value })} />
                <span>บาท ได้</span>
              </>
            ) : <span>มา 1 ครั้ง ได้</span>}
            <input type="number" min={1} required aria-label={program.earnMode === "per_baht" ? "ได้กี่คะแนน" : "มา 1 ครั้งได้กี่คะแนน"} value={program.earnPoints ?? ""} onChange={(e) => setP({ earnPoints: e.target.value })} />
            <span>คะแนน · หมดอายุหลังได้</span>
            <input type="number" min={1} max={120} placeholder="—" aria-label="หมดอายุหลังได้ (เดือน)" value={program.expireMonths ?? ""} onChange={(e) => setP({ expireMonths: e.target.value })} />
            <span>เดือน</span>
          </div>
          <p className="ad-muted">เว้นช่องเดือนว่าง = คะแนนไม่หมดอายุ</p>
          <div className="ad-loy-actions">
            <Status save={save} />
            {edit && <button className="ad-primary">บันทึกกติกา</button>}
          </div>
        </fieldset>
      </form>

      <TiersCard key={JSON.stringify(data.tiers) + data.program.qualifyMonths} data={data} edit={edit} programName={program.name} rule={program}
        onSave={(body) => save.run(async () => setData(await api("PUT", `${base}/tiers`, body)), "บันทึกระดับสมาชิกแล้ว")} busy={save.busy} />

      <section className="ad-card ad-loy-section">
        <div className="ad-row ad-between ad-wrap">
          <div>
            <h2>รางวัลที่แลกได้</h2>
            <p className="ad-muted">พนักงานเลือกใช้ตอนปิดบิล · 1 บิลใช้ได้ 1 รางวัล · ลูกค้าเห็นรายการนี้ในหน้า LINE</p>
          </div>
          {edit && !addingReward && <button type="button" className="ad-secondary" onClick={() => setAddingReward(true)}>+ เพิ่มรางวัล</button>}
        </div>
        {data.rewards.length === 0 && !addingReward && <p className="ad-empty">ยังไม่มีรางวัล</p>}
        <ul className="ad-rewards">
          {data.rewards.map((r) => (
            <li key={r.id} className="ad-reward" data-off={!r.active || undefined}>
              <span className="ad-reward-icon" aria-hidden="true">{r.kind === "free_offering" ? "🎁" : "฿"}</span>
              <span className="ad-reward-body">
                <strong>{r.name}</strong>
                <span className="ad-muted">{r.kind === "free_offering" ? `ฟรี ${r.offeringName ?? "(บริการถูกลบ)"}${r.discountBaht ? ` · สูงสุด ${money(r.discountBaht)}` : ""}` : `ลด ${money(r.discountBaht)}`}</span>
                {r.minTierRank > 0 && <span className="ad-status" data-tone="info">เฉพาะ {tierName(r.minTierRank)} ขึ้นไป</span>}
              </span>
              <span className="ad-reward-cost">
                <b>{r.pointsCost.toLocaleString("th-TH")}</b><small>คะแนน</small>
                {edit && <button type="button" className="ad-link ad-reward-toggle" disabled={save.busy} onClick={() => toggleReward(r)}>{r.active ? "ปิด" : "เปิดใหม่"}</button>}
              </span>
            </li>
          ))}
        </ul>
        {edit && addingReward && (
          <form className="ad-loy-new-reward" onSubmit={addReward}>
            <div className="ad-grid">
              <label className="ad-field">
                แบบรางวัล
                <select value={reward.kind} onChange={(e) => setReward({ ...reward, kind: e.target.value, discountBaht: "" })}>
                  <option value="discount">ส่วนลดเป็นเงิน</option>
                  <option value="free_offering">รับบริการฟรี</option>
                </select>
              </label>
              {reward.kind === "free_offering" && (
                <label className="ad-field">
                  บริการที่ให้ฟรี
                  <select required value={reward.offeringId} onChange={(e) => {
                    const o = catalog.offerings.find((x) => x.id === e.target.value);
                    setReward({ ...reward, offeringId: e.target.value, name: reward.name || (o ? `${o.name} ฟรี 1 ครั้ง` : "") });
                  }}>
                    <option value="">เลือกบริการ</option>
                    {catalog.offerings.filter((o) => o.active !== false).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </label>
              )}
              <label className="ad-field">ชื่อรางวัล<input required maxLength={80} placeholder={reward.kind === "free_offering" ? "เช่น ตัดผมฟรี 1 ครั้ง" : "เช่น ส่วนลด 100 บาท"} value={reward.name} onChange={(e) => setReward({ ...reward, name: e.target.value })} /></label>
              <label className="ad-field">ใช้กี่คะแนน<input type="number" min={1} required value={reward.pointsCost} onChange={(e) => setReward({ ...reward, pointsCost: e.target.value })} /></label>
              {reward.kind === "discount"
                ? <label className="ad-field">ลดกี่บาท<input type="number" min={1} step="0.01" required value={reward.discountBaht} onChange={(e) => setReward({ ...reward, discountBaht: e.target.value })} /></label>
                : <label className="ad-field">มูลค่าสูงสุด (บาท, ไม่บังคับ)<input type="number" min={1} step="0.01" placeholder="ว่าง = เต็มราคาบริการ" value={reward.discountBaht} onChange={(e) => setReward({ ...reward, discountBaht: e.target.value })} /></label>}
              {data.tiers.length > 1 && (
                <label className="ad-field">
                  ใครแลกได้
                  <select value={reward.minTierRank} onChange={(e) => setReward({ ...reward, minTierRank: e.target.value })}>
                    <option value={0}>ทุกระดับ</option>
                    {data.tiers.filter((t) => t.rank > 0).map((t) => <option key={t.rank} value={t.rank}>เฉพาะ {t.name} ขึ้นไป</option>)}
                  </select>
                </label>
              )}
            </div>
            <div className="ad-loy-actions">
              <button type="button" className="ad-link" onClick={() => setAddingReward(false)}>ยกเลิก</button>
              <button className="ad-primary" disabled={save.busy}>เพิ่มรางวัล</button>
            </div>
          </form>
        )}
      </section>

      <section className="ad-card ad-loy-section">
        <h2>สมาชิกล่าสุด</h2>
        {data.members.length === 0 && <p className="ad-empty">ยังไม่มีสมาชิกที่ได้คะแนน</p>}
        <ul className="ad-loy-members">
          {data.members.map((m) => (
            <li key={m.lineUserId} className="ad-loy-member">
              <span className="ad-loy-member-avatar" aria-hidden="true">{(m.name || "?").replace(/^คุณ\s*/, "")[0] ?? "?"}</span>
              <span className="ad-loy-member-body">
                <strong>{m.name}</strong>
                <span className="ad-muted">{m.tier ? `${m.tier} · ` : ""}{m.expiring > 0 ? `${m.expiring.toLocaleString("th-TH")} คะแนนจะหมดอายุ` : "สมาชิก LINE"}</span>
              </span>
              <span className="ad-loy-member-points"><b>{m.balance.toLocaleString("th-TH")}</b><small>คะแนน</small></span>
              {edit && <button type="button" className="ad-link" disabled={save.busy} onClick={() => adjust(m)}>ปรับ</button>}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

// ---------- the brand's logo on its membership card (migration …003500) ----------

// The brand's logo on the card: small buttons under the preview (square, plain background looks best)
function LogoButtons({ data, edit, slug, onSaved }) {
  const [state, setState] = useState({ busy: false, error: "", done: "" });
  const logo = data.brand?.logoUrl ?? null;

  async function save(logoUrl, done) {
    const updated = await api("PUT", shopPath(slug, "/loyalty/logo"), { logoUrl });
    onSaved(updated);
    setState({ busy: false, error: "", done });
  }

  async function upload(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setState({ busy: true, error: "", done: "" });
    try {
      const uploaded = await uploadMediaFile(slug, file);
      await save(uploaded.url, "บันทึกโลโก้แล้ว");
    } catch (e) {
      setState({ busy: false, error: e.message, done: "" });
    }
  }

  async function remove() {
    setState({ busy: true, error: "", done: "" });
    try {
      await save(null, "เอาโลโก้ออกแล้ว");
    } catch (e) {
      setState({ busy: false, error: e.message, done: "" });
    }
  }

  if (!edit) return null;
  return (
    <div className="ad-loy-logo">
      <label className="ad-secondary ad-small-btn" aria-disabled={state.busy}>
        <input type="file" accept={MEDIA_ACCEPT} onChange={upload} disabled={state.busy} hidden />
        {state.busy ? "กำลังอัปโหลด…" : logo ? "เปลี่ยนโลโก้" : "+ ใส่โลโก้"}
      </label>
      {logo && <button type="button" className="ad-link" disabled={state.busy} onClick={remove}>เอาออก</button>}
      <span className="ad-muted">รูปสี่เหลี่ยมจัตุรัส พื้นเรียบ</span>
      {state.error && <p className="ad-error" role="alert">{state.error}</p>}
      {state.done && <p className="ad-ok" role="status">{state.done}</p>}
    </div>
  );
}

// ---------- membership tiers (migration …003000) ----------

const TIER_PRESETS = [
  { name: "Member", cardTheme: "classic", minSpend: 0, minVisits: 0, earnMultiplier: 1 },
  { name: "Silver", cardTheme: "silver", minSpend: 3000, minVisits: 0, earnMultiplier: 1.2 },
  { name: "Gold", cardTheme: "gold", minSpend: 10000, minVisits: 0, earnMultiplier: 1.5 },
  { name: "Platinum", cardTheme: "platinum", minSpend: 30000, minVisits: 0, earnMultiplier: 2 },
  { name: "Black", cardTheme: "black", minSpend: 60000, minVisits: 0, earnMultiplier: 2.5 }
];

/** Up to 5 tiers from the starting one up, each with its card look; a live preview of the card */
function TiersCard({ data, edit, programName, rule, onSave, busy }) {
  const [months, setMonths] = useState(String(data.program.qualifyMonths ?? 12));
  const [tiers, setTiers] = useState(() => data.tiers.map((t) => ({ ...t, benefits: t.benefits.join("\n") })));
  const [preview, setPreview] = useState(0);
  const set = (i, patch) => setTiers((list) => list.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const dirty = JSON.stringify(tiers.map((t) => ({ ...t, benefits: t.benefits }))) !== JSON.stringify(data.tiers.map((t) => ({ ...t, benefits: t.benefits.join("\n") }))) || String(data.program.qualifyMonths ?? 12) !== months;

  function add() {
    if (tiers.length >= 5) return;
    const preset = TIER_PRESETS[tiers.length];
    setTiers([...tiers, { ...preset, rank: tiers.length, benefits: "" }]);
    setPreview(tiers.length);
  }

  function remove(i) {
    setTiers(tiers.filter((_, j) => j !== i).map((t, rank) => ({ ...t, rank })));
    setPreview(0);
  }

  function submit(event) {
    event.preventDefault();
    onSave({
      qualifyMonths: Number(months),
      tiers: tiers.map((t) => ({
        name: t.name,
        cardTheme: t.cardTheme,
        minSpend: Number(t.minSpend) || 0,
        minVisits: Number(t.minVisits) || 0,
        earnMultiplier: Number(t.earnMultiplier) || 1,
        benefits: String(t.benefits).split("\n").map((b) => b.trim()).filter(Boolean)
      }))
    });
  }

  const shown = tiers[Math.min(preview, tiers.length - 1)];
  const nextOf = (i) => tiers[i + 1];
  const nextText = (t) => {
    const parts = [];
    if (Number(t.minSpend) > 0) parts.push(`${Number(t.minSpend).toLocaleString("th-TH")} บาท`);
    if (Number(t.minVisits) > 0) parts.push(`${t.minVisits} ครั้ง`);
    return `ตัวอย่าง: อีก ${parts.join(" หรือ ") || "…"} ถึง ${t.name}`;
  };
  return (
    <form className="ad-card" onSubmit={submit}>
      <div className="ad-row ad-between ad-wrap">
        <h2>ระดับสมาชิก</h2>
        <span className="ad-muted">{tiers.length ? `${tiers.length} ระดับ` : "ยังไม่มีระดับ (ทุกคนบัตรเดียวกัน)"}</span>
      </div>
      <p className="ad-muted">
        ระดับคิดจากยอดที่จ่ายจริง (หักคืนเงิน) หรือจำนวนครั้งที่มา ในช่วงเวลาที่ตั้ง — ถึงอย่างใดอย่างหนึ่งก็ขึ้นระดับ · ใช้คะแนนแลกของแล้วระดับไม่ลด ·
        ระดับสูงได้คะแนนคูณเพิ่ม · ขึ้นระดับแล้วลูกค้าได้การ์ดแจ้งใน LINE
      </p>
      {/* the period sits above both columns, so the first tier and the card preview start level */}
      <fieldset disabled={!edit || busy} className="ad-fieldset">
        <label className="ad-field ad-short">นับยอดย้อนหลัง (เดือน)<input type="number" min={1} max={36} required value={months} onChange={(e) => setMonths(e.target.value)} /></label>
      </fieldset>
      <div className="ad-tiers">
        <fieldset disabled={!edit || busy} className="ad-fieldset ad-tiers-list">
          {tiers.map((t, i) => (
            <div key={i} className="ad-tier-row" data-active={preview === i || undefined} onFocus={() => setPreview(i)} onClick={() => setPreview(i)}>
              <div className="ad-row ad-between">
                <strong>ระดับ {i + 1}{i === 0 ? " (เริ่มต้น)" : ""}</strong>
                {edit && i === tiers.length - 1 && i > 0 && <button type="button" className="ad-link" onClick={() => remove(i)}>ลบระดับนี้</button>}
                {edit && tiers.length === 1 && <button type="button" className="ad-link" onClick={() => remove(0)}>ไม่ใช้ระดับ</button>}
              </div>
              {/* every tier the same layout: what it is on one row, how to reach it on the next */}
              <div className="ad-tier-grid">
                <label className="ad-field">ชื่อระดับ<input required maxLength={30} value={t.name} onChange={(e) => set(i, { name: e.target.value })} /></label>
                <label className="ad-field">
                  หน้าตาบัตร
                  <select value={t.cardTheme} onChange={(e) => set(i, { cardTheme: e.target.value })}>
                    {data.themes.map((th) => <option key={th.id} value={th.id}>{th.label}</option>)}
                  </select>
                </label>
                <label className="ad-field">คะแนนคูณ<input type="number" min={1} max={5} step="0.1" value={t.earnMultiplier} onChange={(e) => set(i, { earnMultiplier: e.target.value })} /></label>
              </div>
              {i > 0 ? (
                <div className="ad-tier-grid ad-tier-reach">
                  <label className="ad-field">ยอดใช้จ่ายถึง (บาท)<input type="number" min={0} step="1" placeholder="0 = ไม่ใช้" value={t.minSpend} onChange={(e) => set(i, { minSpend: e.target.value })} /></label>
                  <label className="ad-field">หรือมาครบ (ครั้ง)<input type="number" min={0} step="1" placeholder="0 = ไม่ใช้" value={t.minVisits} onChange={(e) => set(i, { minVisits: e.target.value })} /></label>
                </div>
              ) : (
                <p className="ad-tier-reach ad-tier-start">สมาชิกใหม่ทุกคนเริ่มที่ระดับนี้ ไม่ต้องมีเงื่อนไข</p>
              )}
              <label className="ad-field">สิทธิพิเศษ (บรรทัดละข้อ ไม่เกิน 5 ข้อ)<textarea rows={2} value={t.benefits} onChange={(e) => set(i, { benefits: e.target.value })} placeholder="เช่น ส่วนลดวันเกิด 10%" /></label>
            </div>
          ))}
          {edit && (
            <div className="ad-row ad-wrap">
              {tiers.length < 5 && <button type="button" className="ad-secondary" onClick={add}>+ เพิ่มระดับ{tiers.length === 0 ? " (เริ่มจากระดับเริ่มต้น)" : ""}</button>}
              <button className="ad-primary" disabled={!dirty}>บันทึกระดับ</button>
            </div>
          )}
        </fieldset>
        {shown && (
          <div className="ad-tier-preview">
            <MemberCardFace programName={programName} tierName={shown.name} theme={shown.cardTheme} balance={1250} logoUrl={data.brand?.logoUrl}
              rule={earnRule(rule)} multiplier={Number(shown.earnMultiplier) || 1}
              next={nextOf(tiers.indexOf(shown)) ? { progress: 0.62, text: nextText(nextOf(tiers.indexOf(shown))) } : null} />
            <p className="ad-muted ad-tier-preview-note">พรีวิวบัตรระดับ {shown.name} ที่ลูกค้าเห็นใน LINE</p>
            {String(shown.benefits).trim() && (
              <ul className="ad-tier-perks">{String(shown.benefits).split("\n").filter((b) => b.trim()).map((b) => <li key={b}>{b}</li>)}</ul>
            )}
          </div>
        )}
      </div>
    </form>
  );
}

const earnRule = (p) => (p.earnMode === "per_visit" ? `มา 1 ครั้ง ได้ ${p.earnPoints} คะแนน` : `ทุก ${Number(p.earnPerBaht || 0).toLocaleString("th-TH")} บาท ได้ ${p.earnPoints} คะแนน`);

// ---------- points at the counter (migration …002800) ----------

/**
 * The member on this bill: from a booking made in LINE, or the 6-digit code a walk-in shows from their
 * LINE page. onChange({ memberCode, reward }) — the parent takes the reward's discount off the total.
 */
// ---------- check-in / member QR (src/v2/scan-codes.js) ----------

// The back camera, read a few times a second: the browser's own QR reader where there is one
// (Chrome on Android), otherwise jsQR on a small copy of the frame (iPhone). Nothing is uploaded.
function QrScanner({ onResult }) {
  const video = useRef(null);
  const handler = useRef(onResult);
  handler.current = onResult;
  const [error, setError] = useState("");

  useEffect(() => {
    let stream = null;
    let timer = null;
    let stopped = false;
    const canvas = document.createElement("canvas");
    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("อุปกรณ์หรือเบราว์เซอร์นี้เปิดกล้องไม่ได้ — พิมพ์รหัสแทนได้");
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
        if (stopped) return stream.getTracks().forEach((t) => t.stop());
        video.current.srcObject = stream;
        await video.current.play().catch(() => {});
        let detector = null;
        if ("BarcodeDetector" in window) {
          try { detector = new window.BarcodeDetector({ formats: ["qr_code"] }); } catch { detector = null; }
        }
        const jsQR = detector ? null : (await import("jsqr")).default;
        const tick = async () => {
          if (stopped) return;
          const v = video.current;
          let text = null;
          if (v && v.readyState >= 2 && v.videoWidth) {
            if (detector) {
              const codes = await detector.detect(v).catch(() => []);
              text = codes[0]?.rawValue ?? null;
            } else {
              const scale = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight));
              canvas.width = Math.round(v.videoWidth * scale);
              canvas.height = Math.round(v.videoHeight * scale);
              const ctx = canvas.getContext("2d", { willReadFrequently: true });
              ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
              const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
              text = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: "dontInvert" })?.data ?? null;
            }
          }
          if (text && !stopped) return handler.current(text);
          timer = setTimeout(tick, 180);
        };
        tick();
      } catch (e) {
        setError(e?.name === "NotAllowedError"
          ? "ไม่ได้รับอนุญาตให้ใช้กล้อง — อนุญาตกล้องให้เว็บนี้ในการตั้งค่าเบราว์เซอร์ หรือพิมพ์รหัสแทน"
          : e?.message || "เปิดกล้องไม่สำเร็จ — พิมพ์รหัสแทนได้");
      }
    })();
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div className="ad-scanner">
      {error ? <p className="ad-error" role="alert">{error}</p> : (
        <div className="ad-scanner-view">
          <video ref={video} muted playsInline aria-label="กล้องสแกน QR" />
          <span className="ad-scanner-frame" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}

function ScanTab({ slug, initial = null, onBooking, onSale }) {
  const [scanning, setScanning] = useState(!initial);
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState(null); // { booking } | { member, code }
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const save = useSave();

  const handle = useCallback(async (text) => {
    setScanning(false);
    setResult(null);
    setError("");
    const found = parseScan(text);
    if (!found) return setError("อ่านได้ แต่ไม่ใช่ QR การจองหรือ QR สมาชิกของ Kiwmee");
    setBusy(true);
    try {
      if (found.kind === "booking") {
        setResult({ booking: await api("GET", shopPath(slug, `/bookings/${found.ref}`)) });
      } else {
        const member = await api("GET", shopPath(slug, `/loyalty/member?code=${found.code}`));
        if (!member) throw new Error("ร้านยังไม่เปิดระบบสะสมคะแนน (ตั้งได้ที่แท็บสมาชิกและคะแนน)");
        setResult({ member, code: found.code });
      }
    } catch (e) {
      if (e.status === 401) window.location.href = "/dashboard";
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }, [slug]);

  useEffect(() => {
    if (initial) handle(initial);
  }, [initial, handle]);

  async function checkIn(b) {
    const ok = await save.run(() => api("POST", shopPath(slug, `/bookings/${b.id}/status`), { status: "checked_in" }), `${b.customer.name} มาถึงแล้ว`);
    if (ok) setResult({ booking: { ...b, status: "checked_in" } });
  }

  function again() {
    setResult(null);
    setError("");
    setTyped("");
    setScanning(true);
  }

  const b = result?.booking;
  const m = result?.member;
  const [label, tone] = b ? STATUS[b.status] ?? [b.status, "off"] : [];
  const checkable = b && ["pending", "confirmed"].includes(b.status);
  return (
    <div className="ad-stack">
      <section className="ad-card">
        <h2>สแกน QR ของลูกค้า</h2>
        <p className="ad-muted">QR เช็กอินอยู่ในหน้า "การจองของฉัน" และลิงก์การจองของลูกค้า · QR สมาชิกอยู่ที่บัตรคะแนน (ใช้ได้ 10 นาที) · หรือใช้กล้องมือถือสแกนก็เปิดหน้านี้ได้เลย</p>
        {scanning && <QrScanner onResult={handle} />}
        <form className="ad-row ad-wrap" onSubmit={(e) => { e.preventDefault(); if (typed.trim()) handle(typed); }}>
          <label className="ad-field ad-short">
            หรือพิมพ์รหัส
            <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="8 ตัว หรือ 6 หลัก" autoCapitalize="characters" />
          </label>
          <button className="ad-secondary" disabled={!typed.trim() || busy}>ค้นหา</button>
          {!scanning && <button type="button" className="ad-primary" onClick={again}>สแกนใหม่</button>}
        </form>
        {busy && <p className="ad-muted">กำลังค้นหา…</p>}
        {error && <p className="ad-error" role="alert">{error}</p>}
        <Status save={save} />
      </section>

      {b && (
        <section className="ad-card ad-scan-result" data-tone={tone}>
          <div className="ad-row ad-wrap ad-between">
            <h2>{b.customer.name}</h2>
            <span className="ad-status" data-tone={tone}>{label}</span>
          </div>
          <p className="ad-muted">รหัสการจอง {bookingCode(b.id)}</p>
          {b.date !== today() && <p className="ad-notice">การจองนี้เป็นของ{longDate(b.date)} ไม่ใช่วันนี้</p>}
          <dl className="ad-facts">
            <div><dt>วัน</dt><dd>{longDate(b.date)}</dd></div>
            <div><dt>เวลา</dt><dd>{b.endDate && b.endDate !== b.date ? `รับ ${b.start} · คืน ${longDate(b.endDate)} ${b.end}` : `${b.start}–${b.end}`}</dd></div>
            <div><dt>บริการ</dt><dd>{b.offering.name}{b.resources.length ? ` · ${b.resources.map((r) => r.name).join(", ")}` : ""}</dd></div>
            {b.price ? <div><dt>ราคา</dt><dd>{money(b.price)}{b.bill?.status === "closed" ? " · ชำระแล้ว" : ""}</dd></div> : null}
            {b.customer.phone && <div><dt>โทร</dt><dd><a className="ad-link" href={`tel:${b.customer.phone}`}>{b.customer.phone}</a></dd></div>}
            {b.note && <div><dt>ฝากถึงร้าน</dt><dd>{b.note}</dd></div>}
          </dl>
          {b.status === "held" && <p className="ad-notice">ยังรอมัดจำ — ยืนยันมัดจำในรายการจองก่อนเช็กอิน</p>}
          <div className="ad-row ad-wrap">
            {checkable && <button type="button" className="ad-primary" disabled={save.busy} onClick={() => checkIn(b)}>เช็กอิน (มาถึงแล้ว)</button>}
            <button type="button" className={checkable ? "ad-secondary" : "ad-primary"} onClick={() => onBooking(b)}>ดูในรายการจอง{b.status === "checked_in" ? " / ปิดบิล" : ""}</button>
          </div>
        </section>
      )}

      {m && (
        <section className="ad-card ad-scan-result" data-tone="ok">
          <div className="ad-row ad-wrap ad-between">
            <h2>⭐ {m.name}{m.tier ? ` · ${m.tier.name}` : ""}</h2>
            <span className="ad-status" data-tone="ok">{m.balance.toLocaleString("th-TH")} คะแนน</span>
          </div>
          {m.expiring > 0 && <p className="ad-muted">{m.expiring} คะแนนจะหมดอายุเร็วๆ นี้</p>}
          {m.rewards.length > 0 && (
            <ul className="ad-list">
              {m.rewards.map((r) => <li key={r.id}>{r.name} · ใช้ {r.pointsCost} คะแนน{r.usable ? "" : r.tierOk === false ? ` (เฉพาะ ${r.tierName} ขึ้นไป)` : " (ยังไม่พอ)"}</li>)}
            </ul>
          )}
          <p className="ad-muted">ลูกค้าที่จองไว้: ปิดบิลจากรายการจองได้เลย ระบบผูกสมาชิกให้อัตโนมัติ · ลูกค้า walk-in: ขายหน้าร้านพร้อมสะสมคะแนน</p>
          <div className="ad-row ad-wrap">
            <button type="button" className="ad-primary" onClick={() => onSale(result.code)}>ขายหน้าร้าน + สะสมคะแนน</button>
          </div>
        </section>
      )}
    </div>
  );
}

function MemberBox({ slug, bookingId = null, initialCode = null, onChange }) {
  const [member, setMember] = useState(null);
  const [code, setCode] = useState(initialCode ?? "");
  const [rewardId, setRewardId] = useState("");
  const [state, setState] = useState({ busy: false, error: "" });
  const [scanning, setScanning] = useState(false);

  useEffect(() => {
    if (!bookingId) return;
    api("GET", shopPath(slug, `/loyalty/member?bookingId=${bookingId}`)).then((m) => {
      setMember(m);
      // the reward the customer chose when booking: already chosen here (the desk can change it)
      const held = m?.held && m.rewards.find((r) => r.id === m.held.rewardId);
      if (held) {
        setRewardId(held.id);
        onChange({ memberCode: null, reward: held });
      }
    }, () => setMember(null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, bookingId]);

  // a member scanned on the scan tab: look them up straight away
  useEffect(() => {
    if (initialCode) lookUp(initialCode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialCode]);

  function scanned(text) {
    setScanning(false);
    const found = parseScan(text);
    if (found?.kind !== "member") return setState({ busy: false, error: "QR นี้ไม่ใช่ QR สมาชิก — ให้ลูกค้ากด \"แสดง QR สมาชิก\" ในหน้า LINE" });
    setCode(found.code);
    lookUp(found.code);
  }

  async function lookUp(value = code) {
    const typed = value.trim();
    setState({ busy: true, error: "" });
    try {
      const m = await api("GET", shopPath(slug, `/loyalty/member?code=${encodeURIComponent(typed)}`));
      if (!m) throw new Error("ร้านยังไม่เปิดระบบสะสมคะแนน");
      setMember(m);
      setRewardId("");
      onChange({ memberCode: typed, reward: null });
      setState({ busy: false, error: "" });
    } catch (e) {
      setState({ busy: false, error: e.message });
    }
  }

  function pick(id) {
    setRewardId(id);
    onChange({ memberCode: bookingId ? null : code.trim(), reward: member?.rewards.find((r) => r.id === id) ?? null });
  }

  if (bookingId && !member) return null;
  return (
    <div className="ad-member">
      {!bookingId && !member && (
        <div className="ad-row ad-wrap">
          <label className="ad-field ad-short">
            รหัสสมาชิก (ไม่บังคับ)
            <input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder="6 หลัก จากหน้า LINE ของลูกค้า" value={code} onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, ""))} />
          </label>
          <button type="button" className="ad-secondary" disabled={code.length !== 6 || state.busy} onClick={() => lookUp()}>ตรวจรหัส</button>
          <button type="button" className="ad-secondary" onClick={() => setScanning(!scanning)}>{scanning ? "ปิดกล้อง" : "สแกน QR"}</button>
        </div>
      )}
      {scanning && !member && <QrScanner onResult={scanned} />}
      {state.error && <p className="ad-error">{state.error}</p>}
      {member && (
        <>
          <p className="ad-member-line">
            ⭐ <strong>{member.name}</strong>{member.tier ? <> <span className="ad-status" data-tone="info">{member.tier.name}</span></> : null} · มี {member.balance.toLocaleString("th-TH")} คะแนน
            {member.expiring > 0 && <span className="ad-muted"> · {member.expiring} คะแนนจะหมดอายุเร็วๆ นี้</span>}
          </p>
          {member.held && <p className="ad-muted">ลูกค้าเลือก "{member.held.name}" ไว้ตอนจอง ({member.held.points} คะแนนกันไว้แล้ว) — เลือก "ไม่ใช้" คะแนนจะคืนให้ลูกค้า</p>}
          {member.rewards.length > 0 && (
            <label className="ad-field">
              ใช้รางวัล (ไม่บังคับ)
              <select value={rewardId} onChange={(e) => pick(e.target.value)}>
                <option value="">ไม่ใช้</option>
                {member.rewards.map((r) => (
                  <option key={r.id} value={r.id} disabled={!r.usable}>
                    {r.name} · ใช้ {r.pointsCost} คะแนน · ลด {money(r.discountBaht)}{r.usable ? "" : r.fits === false ? ` (ใช้กับ ${r.offeringName} เท่านั้น)` : r.tierOk === false ? ` (เฉพาะ ${r.tierName} ขึ้นไป)` : " (คะแนนไม่พอ)"}
                  </option>
                ))}
              </select>
            </label>
          )}
        </>
      )}
    </div>
  );
}

function CheckoutForm({ slug, booking, onClose, onSaved }) {
  // what is already on the booking's open bill (the deposit the shop confirmed): it counts toward the total
  const alreadyPaid = booking.bill?.status === "open" ? round2(booking.bill.paid) : 0;
  // a reward from points or a coupon code, never both
  const owing = (total, reward, coupon = null) => Math.max(round2(round2(total) - (reward ? Math.min(reward.discountBaht, round2(total)) : coupon ? couponOff(coupon, total) : 0) - alreadyPaid), 0);
  // the code the customer typed when booking comes ready (the desk can change it)
  const [coupon, setCoupon] = useState(booking.heldCoupon ?? null);
  const [subtotal, setSubtotal] = useState(String(booking.price ?? 0));
  const [lines, setLines] = useState([{ method: "cash", amount: String(owing(booking.price ?? 0, null, booking.heldCoupon ?? null)) }]);
  const [note, setNote] = useState("");
  const [points, setPoints] = useState({ reward: null });
  const save = useSave();
  // it opens under the day's list: bring it into view, or on a phone the tap seems to do nothing
  const formRef = useRef(null);
  useEffect(() => {
    formRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, []);
  const discount = points.reward ? Math.min(points.reward.discountBaht, round2(subtotal)) : 0;
  const couponDiscount = !points.reward && coupon ? couponOff(coupon, subtotal) : 0;
  const clash = Boolean(points.reward && coupon);
  const due = owing(subtotal, points.reward, coupon);

  function changeSubtotal(value) {
    setSubtotal(value);
    // one payment line follows the amount until the shop splits it
    if (lines.length === 1) setLines([{ ...lines[0], amount: String(owing(value, points.reward, coupon)) }]);
  }

  function changePoints(next) {
    setPoints(next);
    if (lines.length === 1) setLines([{ ...lines[0], amount: String(owing(subtotal, next.reward, coupon)) }]);
  }

  function changeCoupon(next) {
    setCoupon(next);
    if (lines.length === 1) setLines([{ ...lines[0], amount: String(owing(subtotal, points.reward, next)) }]);
  }

  async function submit(event) {
    event.preventDefault();
    const ok = await save.run(
      () => api("POST", shopPath(slug, `/bookings/${booking.id}/checkout`), { subtotal: round2(subtotal), rewardId: points.reward?.id ?? null, couponCode: coupon?.code ?? null, payments: toPayments(lines), note }),
      points.reward ? `ปิดบิลแล้ว · ใช้${points.reward.name}` : coupon ? `ปิดบิลแล้ว · ใช้โค้ด ${coupon.code}` : "ปิดบิลแล้ว"
    );
    if (ok) onSaved();
  }

  return (
    <form ref={formRef} className="ad-card" onSubmit={submit}>
      <div className="ad-row ad-between">
        <h2>ปิดบิล · {booking.customer.name}</h2>
        <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
      </div>
      <p className="ad-muted">{booking.offering.name} · {booking.start}–{booking.end}{booking.resources.length ? ` · ${booking.resources.map((r) => r.name).join(", ")}` : ""}</p>
      <div className="ad-grid">
        <label className="ad-field">
          ยอดรวม (บาท) — แก้ได้ถ้าลูกค้าเพิ่มหรือเปลี่ยนบริการ
          <input type="number" min={0} step="0.01" inputMode="decimal" required value={subtotal} onChange={(e) => changeSubtotal(e.target.value)} />
        </label>
        <label className="ad-field">โน้ต (ไม่บังคับ)<input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} /></label>
      </div>
      {booking.customer.fromLine && <MemberBox slug={slug} bookingId={booking.id} onChange={changePoints} />}
      <CouponBox slug={slug} coupon={coupon} onChange={changeCoupon} />
      {clash && <p className="ad-error">เลือกโค้ดส่วนลดหรือรางวัลจากคะแนนอย่างใดอย่างหนึ่ง</p>}
      {coupon && round2(subtotal) < coupon.minSpend && <p className="ad-error">ยอดยังไม่ถึงขั้นต่ำของโค้ด {coupon.code} ({money(coupon.minSpend)})</p>}
      {discount > 0 && <p className="ad-muted">ส่วนลดจากคะแนน −{money(discount)}</p>}
      {couponDiscount > 0 && <p className="ad-muted">ส่วนลดจากโค้ด {coupon.code} −{money(couponDiscount)}</p>}
      {alreadyPaid > 0 && <p className="ad-muted" data-testid="checkout-deposit">หักมัดจำที่รับแล้ว −{money(alreadyPaid)}</p>}
      <PaymentLines lines={lines} setLines={setLines} due={due} />
      <Status save={save} />
      <div className="ad-row">
        <button className="ad-primary" disabled={save.busy || clash}>รับเงิน {money(due)} และปิดบิล</button>
        <button type="button" className="ad-secondary" onClick={onClose}>ยกเลิก</button>
      </div>
    </form>
  );
}

/** A coupon on the bill (migration …005000): one of the shop's working codes; the customer's own comes ready */
function CouponBox({ slug, coupon, onChange }) {
  const [list, setList] = useState(null);
  useEffect(() => {
    api("GET", shopPath(slug, "/coupons")).then((d) => setList(d.coupons), () => setList([]));
  }, [slug]);
  if (list === null) return null;
  const usable = list.filter((c) => c.status === "active");
  if (!coupon && usable.length === 0) return null;
  const options = coupon && !usable.some((c) => c.code === coupon.code) ? [...usable, coupon] : usable;
  return (
    <div className="ad-member">
      <label className="ad-field">
        โค้ดส่วนลด (ไม่บังคับ)
        <select value={coupon?.code ?? ""} onChange={(e) => onChange(options.find((c) => c.code === e.target.value) ?? null)}>
          <option value="">ไม่ใช้โค้ด</option>
          {options.map((c) => <option key={c.code} value={c.code}>{c.code} · {c.title} · {couponText(c)}</option>)}
        </select>
      </label>
      <p className="ad-muted">ใช้คู่กับรางวัลจากคะแนนไม่ได้ · ระบบตรวจสิทธิ์ (หมดอายุ ใช้ครบ) อีกครั้งตอนปิดบิล</p>
    </div>
  );
}

/** A sale with no booking: a walk-in, or a shop that takes no bookings */
function SaleForm({ slug, memberCode = null, onClose, onSaved }) {
  const [f, setF] = useState({ title: "", customerName: "", amount: "", note: "" });
  const [lines, setLines] = useState([{ method: "cash", amount: "" }]);
  const [points, setPoints] = useState({ memberCode: null, reward: null });
  const [coupon, setCoupon] = useState(null);
  const save = useSave();
  // a reward from points or a coupon code, never both
  const off = (amount, reward, code = null) => (reward ? Math.min(reward.discountBaht, round2(amount)) : code ? couponOff(code, amount) : 0);
  const clash = Boolean(points.reward && coupon);
  const due = round2(round2(f.amount) - off(f.amount, points.reward, coupon));

  function changeAmount(value) {
    setF({ ...f, amount: value });
    if (lines.length === 1) setLines([{ ...lines[0], amount: String(round2(round2(value) - off(value, points.reward, coupon))) }]);
  }

  function changePoints(next) {
    setPoints(next);
    if (lines.length === 1) setLines([{ ...lines[0], amount: String(round2(round2(f.amount) - off(f.amount, next.reward, coupon))) }]);
  }

  function changeCoupon(next) {
    setCoupon(next);
    if (lines.length === 1) setLines([{ ...lines[0], amount: String(round2(round2(f.amount) - off(f.amount, points.reward, next))) }]);
  }

  async function submit(event) {
    event.preventDefault();
    const ok = await save.run(
      () => api("POST", shopPath(slug, "/bills"), { ...f, amount: round2(f.amount), memberCode: points.memberCode || null, rewardId: points.reward?.id ?? null, couponCode: coupon?.code ?? null, payments: toPayments(lines) }),
      points.memberCode ? "บันทึกการขายแล้ว · ลูกค้าได้คะแนน" : "บันทึกการขายแล้ว"
    );
    if (ok) onSaved();
  }

  return (
    <form className="ad-card" onSubmit={submit}>
      <div className="ad-row ad-between">
        <h2>ขายหน้าร้าน</h2>
        <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
      </div>
      <div className="ad-grid">
        <label className="ad-field">รายการ<input value={f.title} placeholder="ขายหน้าร้าน" maxLength={100} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
        <label className="ad-field">ยอด (บาท)<input type="number" min={0} step="0.01" inputMode="decimal" required value={f.amount} onChange={(e) => changeAmount(e.target.value)} /></label>
        <label className="ad-field">ชื่อลูกค้า (ไม่บังคับ)<input value={f.customerName} maxLength={100} onChange={(e) => setF({ ...f, customerName: e.target.value })} autoComplete="off" /></label>
        <label className="ad-field">โน้ต (ไม่บังคับ)<input value={f.note} maxLength={300} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      </div>
      <MemberBox slug={slug} initialCode={memberCode} onChange={changePoints} />
      <CouponBox slug={slug} coupon={coupon} onChange={changeCoupon} />
      {clash && <p className="ad-error">เลือกโค้ดส่วนลดหรือรางวัลจากคะแนนอย่างใดอย่างหนึ่ง</p>}
      {coupon && round2(f.amount) < coupon.minSpend && <p className="ad-error">ยอดยังไม่ถึงขั้นต่ำของโค้ด {coupon.code} ({money(coupon.minSpend)})</p>}
      {points.reward && <p className="ad-muted">ส่วนลดจากคะแนน −{money(off(f.amount, points.reward))}</p>}
      {!points.reward && coupon && <p className="ad-muted">ส่วนลดจากโค้ด {coupon.code} −{money(off(f.amount, null, coupon))}</p>}
      <PaymentLines lines={lines} setLines={setLines} due={due} />
      <Status save={save} />
      <div className="ad-row">
        <button className="ad-primary" disabled={save.busy || clash}>บันทึกการขาย {money(due)}</button>
        <button type="button" className="ad-secondary" onClick={onClose}>ยกเลิก</button>
      </div>
    </form>
  );
}

/** Refund part or all of a closed bill (owners only) */
function RefundForm({ slug, bill, onClose, onSaved }) {
  const left = round2(bill.paid - bill.refunded);
  const [f, setF] = useState({ amount: String(left), method: "cash", reason: "" });
  const save = useSave();

  async function submit(event) {
    event.preventDefault();
    const ok = await save.run(() => api("POST", shopPath(slug, `/bills/${bill.id}/refund`), { ...f, amount: round2(f.amount) }), "คืนเงินแล้ว");
    if (ok) onSaved();
  }

  return (
    <form className="ad-card" onSubmit={submit}>
      <div className="ad-row ad-between">
        <h2>คืนเงิน · {bill.title}</h2>
        <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
      </div>
      <p className="ad-muted">คืนได้ไม่เกิน {money(left)}</p>
      <div className="ad-grid">
        <label className="ad-field">ยอดที่คืน (บาท)<input type="number" min={0.01} max={left} step="0.01" inputMode="decimal" required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
        <label className="ad-field">
          คืนทาง
          <select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>
            {Object.entries(METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="ad-field">เหตุผล (ไม่บังคับ)<input value={f.reason} maxLength={200} onChange={(e) => setF({ ...f, reason: e.target.value })} /></label>
      </div>
      <Status save={save} />
      <div className="ad-row">
        <button className="ad-danger" disabled={save.busy}>คืนเงิน {money(round2(f.amount))}</button>
        <button type="button" className="ad-secondary" onClick={onClose}>ยกเลิก</button>
      </div>
    </form>
  );
}

const paymentText = (payments) =>
  payments
    .filter((p) => p.kind !== "refund")
    .map((p) => `${METHODS[p.method] ?? p.method} ${money(p.amount)}`)
    .join(" + ");

function BillsTab({ slug, catalog, saleCode = null, onSaleDone = () => {} }) {
  const [day, setDay] = useState(today);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [form, setForm] = useState(saleCode ? { sale: true } : null); // { sale: true } or { refund: bill }
  const owner = catalog.shop.role === "owner";

  const load = useCallback(async () => {
    try {
      setData(await api("GET", shopPath(slug, `/bills?from=${day}`)));
      setError("");
    } catch (e) {
      if (e.status === 401) window.location.href = "/dashboard";
      setError(e.message);
    }
  }, [slug, day]);

  useEffect(() => {
    setData(null);
    load();
  }, [load]);

  function saved() {
    setForm(null);
    if (day !== today()) setDay(today());
    else load();
  }

  const sum = data?.summary;
  return (
    <div className="ad-stack">
      <section className="ad-card">
        <div className="ad-row ad-wrap ad-between">
          <div className="ad-row ad-wrap">
            <button type="button" className="ad-secondary ad-icon-btn" onClick={() => setDay(addDays(day, -1))} aria-label="วันก่อนหน้า">‹</button>
            <DateInput value={day} onChange={setDay} aria-label="วันที่" />
            <button type="button" className="ad-secondary ad-icon-btn" onClick={() => setDay(addDays(day, 1))} aria-label="วันถัดไป">›</button>
            {day !== today() && <button type="button" className="ad-link" onClick={() => setDay(today())}>วันนี้</button>}
          </div>
          <button type="button" className="ad-primary" onClick={() => setForm({ sale: true })}>+ ขายหน้าร้าน</button>
        </div>
        <h2>รายรับ {longDate(day)}{day === today() ? <span style={{ whiteSpace: "nowrap" }}> (วันนี้)</span> : ""}</h2>
        {sum && (
          <dl className="ad-totals">
            <div data-main="true"><dt>รับสุทธิ</dt><dd>{money(sum.net)}</dd></div>
            {Object.entries(METHODS).map(([k, v]) => (sum.byMethod[k] ? <div key={k}><dt>{v}</dt><dd>{money(sum.byMethod[k])}</dd></div> : null))}
            {sum.refunds > 0 && <div><dt>คืนเงิน</dt><dd>−{money(sum.refunds)}</dd></div>}
            <div><dt>จำนวนบิล</dt><dd>{sum.closedBills}</dd></div>
          </dl>
        )}
        {error && <p className="ad-error">{error}</p>}
        {!data && !error && <p className="ad-muted">กำลังโหลด…</p>}
        {data && data.bills.length === 0 && <p className="ad-empty">ยังไม่มีบิลในวันนี้ · ปิดบิลจากแท็บ "การจอง" หรือกด "ขายหน้าร้าน"</p>}
        <ul className="ad-bookings">
          {(data?.bills ?? []).map((b) => (
            <li key={b.id} className="ad-booking">
              <div className="ad-booking-time"><strong>{b.time}</strong></div>
              <div className="ad-booking-main">
                <div className="ad-row ad-wrap">
                  <strong className="ad-booking-name">{b.title}</strong>
                  {b.status !== "closed" && <span className="ad-status" data-tone="warn">ยังไม่ปิด</span>}
                  {!b.bookingId && <span className="ad-status" data-tone="info">ขายหน้าร้าน</span>}
                </div>
                <div className="ad-muted">
                  {b.customerName ? `${b.customerName} · ` : ""}
                  {money(b.total)}
                  {paymentText(b.payments) ? ` · ${paymentText(b.payments)}` : ""}
                </div>
                {b.refunded > 0 && (
                  <p className="ad-booking-notes">
                    คืนเงิน {money(b.refunded)}
                    {b.payments.filter((p) => p.kind === "refund" && p.note).map((p) => ` · ${p.note}`).join("")}
                  </p>
                )}
                {b.note && <p className="ad-booking-notes">{b.note}</p>}
              </div>
              <div className="ad-booking-actions">
                {owner && b.status === "closed" && b.paid - b.refunded > 0 && (
                  <button type="button" className="ad-link" onClick={() => setForm({ refund: b })}>คืนเงิน</button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
      {form?.sale && <SaleForm slug={slug} memberCode={saleCode} onClose={() => { setForm(null); onSaleDone(); }} onSaved={(r) => { onSaleDone(); saved(r); }} />}
      {form?.refund && <RefundForm key={form.refund.id} slug={slug} bill={form.refund} onClose={() => setForm(null)} onSaved={() => { setForm(null); load(); }} />}
    </div>
  );
}

// ---------- rental documents (design 11.7 E3): look, mark checked, delete early ----------

function DocumentsPanel({ slug, booking, onClose }) {
  const [list, setList] = useState(null);
  const save = useSave();
  const base = shopPath(slug, `/bookings/${booking.id}/documents`);
  const load = useCallback(() => api("GET", base).then(setList, () => setList([])), [base]);
  const box = useRef(null);
  useEffect(() => {
    load();
    box.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [load]);

  return (
    <section ref={box} className="ad-card ad-docs" aria-label={`เอกสารของ ${booking.customer.name}`}>
      <div className="ad-row ad-between">
        <h2>เอกสารของ {booking.customer.name}</h2>
        <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
      </div>
      <p className="ad-muted">ข้อมูลส่วนบุคคล: ดูเพื่อยืนยันตัวตนตอนส่งมอบของเท่านั้น ห้ามบันทึกหรือส่งต่อ · ระบบลบเองตามวันที่แสดง</p>
      <Status save={save} />
      {list === null && <p className="ad-muted">กำลังโหลด…</p>}
      {list && list.length === 0 && <p className="ad-empty">ไม่มีเอกสาร (อาจถูกลบตามกำหนดแล้ว)</p>}
      <div className="ad-docs-grid">
        {(list ?? []).map((d) => (
          <figure key={d.id} className="ad-doc">
            <img src={`${base}/${d.id}`} alt={`${d.label} ของ ${booking.customer.name}`} referrerPolicy="no-referrer" />
            <figcaption>
              <strong>{d.label}</strong>
              <span className="ad-muted">ยินยอมเมื่อ {new Date(d.consentAt).toLocaleString("th-TH")} · ลบอัตโนมัติ {new Date(d.deleteAfter).toLocaleDateString("th-TH")}</span>
              <span className="ad-row ad-wrap">
                {d.reviewedAt ? (
                  <span className="ad-status" data-tone="ok">ตรวจแล้ว</span>
                ) : (
                  <button type="button" className="ad-secondary" disabled={save.busy} onClick={async () => (await save.run(() => api("POST", `${base}/${d.id}/review`), "ตรวจแล้ว")) && load()}>ตรวจแล้ว</button>
                )}
                <button
                  type="button"
                  className="ad-link"
                  disabled={save.busy}
                  onClick={async () => window.confirm(`ลบ${d.label}ของ ${booking.customer.name} ตอนนี้เลย?`) && (await save.run(() => api("DELETE", `${base}/${d.id}`), "ลบแล้ว")) && load()}
                >
                  ลบตอนนี้
                </button>
              </span>
            </figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}

// ---------- rentals over several days: who has which item when (design 11.7, E2) ----------

const TIMELINE_DAYS = 14;
const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);

/**
 * A strip per item a rental by the day uses (each car, each camera) over two weeks from the day shown:
 * a bar for every booking that holds it. Shown only to shops that rent by the day. Tap a day to see it.
 */
function RentalTimeline({ slug, catalog, day, onDay, refresh }) {
  const rentals = catalog.offerings.filter((o) => o.durationMode === "days" && o.active);
  const items = catalog.resources.filter((r) => r.active && rentals.some((o) => o.resourceIds.includes(r.id)));
  const [list, setList] = useState(null);
  const from = day;

  useEffect(() => {
    if (!items.length) return undefined;
    let live = true;
    api("GET", shopPath(slug, `/bookings?from=${from}&days=${TIMELINE_DAYS}`)).then(
      (r) => live && setList(r),
      () => live && setList([])
    );
    return () => {
      live = false;
    };
    // refresh: the day list was reloaded (a booking moved or was added)
  }, [slug, from, items.length, refresh]);

  if (!items.length) return null;
  const span = TIMELINE_DAYS * 1440;
  const days = Array.from({ length: TIMELINE_DAYS }, (_, i) => addDays(from, i));
  const at = (date, time) => daysBetween(from, date) * 1440 + minutesOf(time);
  const bars = (resourceId) =>
    (list ?? [])
      .filter((b) => ACTIVE.includes(b.status) && b.resources.some((r) => r.id === resourceId))
      .map((b) => {
        const start = Math.max(at(b.date, b.start), 0);
        const end = Math.min(at(b.endDate ?? b.date, b.end), span);
        return { b, left: (start / span) * 100, width: Math.max(((end - start) / span) * 100, 1.2) };
      })
      .filter((x) => x.left < 100 && x.width > 0);

  return (
    <section className="ad-card ad-timeline" aria-label="ตารางของให้เช่า 14 วัน">
      <div className="ad-row ad-between ad-wrap">
        <h2>ของให้เช่า 14 วัน</h2>
        <span className="ad-muted">แถบ = ถูกจอง (รับ → คืน) · กดวันที่เพื่อดูรายการวันนั้น</span>
      </div>
      <div className="ad-timeline-scroll">
        <div className="ad-timeline-grid" style={{ "--days": TIMELINE_DAYS }}>
          <div className="ad-timeline-corner" />
          <div className="ad-timeline-days">
            {days.map((d) => (
              <button key={d} type="button" className="ad-timeline-day" data-today={d === today() || undefined} data-picked={d === day || undefined} onClick={() => onDay(d)}>
                <small>{["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."][new Date(`${d}T00:00:00Z`).getUTCDay()]}</small>
                {Number(d.slice(8, 10))}
              </button>
            ))}
          </div>
          {items.map((r) => (
            <div key={r.id} className="ad-timeline-row">
              <div className="ad-timeline-name" title={r.name}>{r.name}</div>
              <div className="ad-timeline-track">
                {list === null && <span className="ad-muted ad-timeline-loading">…</span>}
                {bars(r.id).map(({ b, left, width }) => (
                  <button
                    key={b.id}
                    type="button"
                    className="ad-timeline-bar"
                    data-status={b.status}
                    style={{ left: `${left}%`, width: `${width}%` }}
                    title={`${b.customer.name} · รับ ${shortDate(b.date)} ${b.start} → คืน ${shortDate(b.endDate ?? b.date)} ${b.end}`}
                    onClick={() => onDay(b.date)}
                  >
                    {b.customer.name}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

const PAST_STATUS = [
  ["completed", "ใช้บริการแล้ว"],
  ["checked_in", "กำลังใช้บริการ"],
  ["no_show", "ไม่มา"]
];

function durationsOf(offering) {
  // a rental by the day: whole days (24-hour periods)
  if (offering?.durationMode === "days") {
    const out = [];
    for (let d = offering.minDays; d <= offering.maxDays; d++) out.push(d * 1440);
    return out;
  }
  if (offering?.durationMode !== "customer_choice") return [];
  const out = [];
  for (let m = offering.minMinutes; m <= offering.maxMinutes; m += offering.stepMinutes) out.push(m);
  return out;
}

/** A new booking (phone call, walk-in) or moving one: free times are suggested, any time can be typed */
function BookingForm({ slug, catalog, booking, defaultDate, onClose, onSaved }) {
  const offerings = catalog.offerings.filter((o) => o.active || o.id === booking?.offering.id);
  const [f, setF] = useState(() => {
    const offeringId = booking?.offering.id ?? offerings[0]?.id ?? "";
    const chosen = catalog.offerings.find((o) => o.id === offeringId);
    const durations = durationsOf(chosen);
    // moving a rental keeps its days unless the shop picks others
    const kept = booking && chosen?.durationMode === "days" && booking.startAt && booking.endAt
      ? Math.round((new Date(booking.endAt) - new Date(booking.startAt)) / 86400000) * 1440
      : null;
    return {
      offeringId,
      resourceId: "",
      date: booking?.date ?? defaultDate,
      time: booking?.start ?? "",
      durationMinutes: kept ?? (booking ? "" : durations[0] ?? ""),
      partySize: booking?.partySize ?? 1,
      name: "",
      phone: "",
      notes: "",
      addons: {},
      status: "completed"
    };
  });
  const [free, setFree] = useState(null);
  const save = useSave();
  const set = (patch) => setF((x) => ({ ...x, ...patch }));
  const setAddon = (id, value) => {
    const n = Math.max(0, Math.min(999, Math.trunc(Number(value) || 0)));
    setF((x) => ({ ...x, addons: { ...x.addons, [id]: n } }));
  };
  const offering = catalog.offerings.find((o) => o.id === f.offeringId);
  const resources = catalog.resources.filter((r) => r.active && offering?.resourceIds.includes(r.id));
  const durations = durationsOf(offering);
  const rental = offering?.durationMode === "days";
  // add-on groups the chosen offering belongs to; the RPC checks the quantities again
  const addonGroups = (catalog.addonGroups ?? []).filter((g) => g.active && g.offeringIds.includes(f.offeringId) && g.addons.some((a) => a.active));
  // a new booking whose start has passed records a visit afterwards
  const past = !booking && Boolean(f.date && f.time) && `${f.date}T${f.time}` < nowLocal();

  function chooseOffering(id) {
    set({ offeringId: id, resourceId: "", time: "", addons: {}, durationMinutes: durationsOf(catalog.offerings.find((o) => o.id === id))[0] ?? "" });
  }

  useEffect(() => {
    if (!f.offeringId || !f.date) return undefined;
    const q = new URLSearchParams({ offeringId: f.offeringId, date: f.date });
    if (f.resourceId) q.set("resourceId", f.resourceId);
    if (f.durationMinutes) q.set("durationMinutes", f.durationMinutes);
    if (Number(f.partySize) > 1) q.set("partySize", f.partySize);
    if (booking) q.set("excludeBookingId", booking.id);
    let live = true;
    setFree(null);
    api("GET", shopPath(slug, `/free-times?${q}`)).then(
      (r) => live && setFree(r),
      () => live && setFree({ times: [] })
    );
    return () => {
      live = false;
    };
  }, [slug, booking, f.offeringId, f.date, f.resourceId, f.durationMinutes, f.partySize]);

  async function submit(event) {
    event.preventDefault();
    const common = {
      date: f.date,
      time: f.time,
      resourceId: f.resourceId || null,
      durationMinutes: f.durationMinutes ? Number(f.durationMinutes) : null
    };
    let result = null;
    const picked = Object.fromEntries(
      Object.entries(f.addons ?? {})
        .filter(([, q]) => Number(q) > 0)
        .map(([id, q]) => [id, Number(q)])
    );
    const ok = await save.run(async () => {
      result = await (booking
        ? api("PUT", shopPath(slug, `/bookings/${booking.id}`), common)
        : api("POST", shopPath(slug, "/bookings"), {
            ...common,
            offeringId: f.offeringId,
            partySize: Number(f.partySize) || 1,
            customer: { name: f.name, phone: f.phone },
            notes: f.notes,
            ...(Object.keys(picked).length ? { addons: picked } : {}),
            ...(past ? { status: f.status } : {})
          }));
    }, () => withLine(booking ? "เลื่อนนัดแล้ว" : "บันทึกแล้ว", result));
    // a new upcoming booking comes with the customer's link, for the shop to send right away
    if (ok) onSaved(f.date, result?.managePath ? { path: result.managePath, name: f.name, phone: f.phone, date: f.date, time: f.time } : null);
  }

  return (
    <form className="ad-card" onSubmit={submit}>
      <div className="ad-row ad-between">
        <h2>{booking ? `เลื่อนนัด ${booking.customer.name}` : "เพิ่มการจอง"}</h2>
        <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
      </div>
      {booking ? (
        <p className="ad-muted">{booking.offering.name} · เดิม {longDate(booking.date)} {booking.start}–{booking.end}</p>
      ) : (
        <div className="ad-grid">
          <label className="ad-field">
            บริการ
            <select required value={f.offeringId} onChange={(e) => chooseOffering(e.target.value)}>
              {offerings.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </label>
          {offering?.maxPartySize > 1 && (
            <label className="ad-field">
              จำนวนคน
              <input type="number" min={1} max={offering.maxPartySize} value={f.partySize} onChange={(e) => set({ partySize: e.target.value })} />
            </label>
          )}
        </div>
      )}
      <div className="ad-grid">
        <label className="ad-field">
          {resources[0] ? RESOURCE_KINDS[resources[0].kind] ?? resources[0].kind : "ช่าง / สนาม"}
          <select value={f.resourceId} onChange={(e) => set({ resourceId: e.target.value })}>
            <option value="">{booking ? "คนเดิม / ระบบเลือกให้" : "ใครก็ได้ (ระบบเลือกตัวที่ว่าง)"}</option>
            {resources.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </label>
        {durations.length > 0 && (
          <label className="ad-field">
            {rental ? "เช่ากี่วัน" : "ระยะเวลา"}
            <select value={f.durationMinutes} onChange={(e) => set({ durationMinutes: e.target.value })}>
              {booking && !f.durationMinutes && <option value="">เท่าเดิม</option>}
              {durations.map((m) => (
                <option key={m} value={m}>
                  {rental ? `${m / 1440} วัน${f.date ? ` · คืน ${shortDate(addDays(f.date, m / 1440))}` : ""}` : minutes(m)}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="ad-field">{rental ? "วันรับ" : "วันที่"}<DateInput required value={f.date} onChange={(date) => set({ date })} aria-label={rental ? "วันรับ" : "วันที่"} /></div>
        <div className="ad-field">{rental ? "เวลารับ (คืนเวลาเดียวกัน)" : "เวลาเริ่ม"}<TimeInput required value={f.time} onChange={(time) => set({ time })} aria-label={rental ? "เวลารับ" : "เวลาเริ่ม"} /></div>
      </div>
      <div className="ad-field">
        เวลาที่ยังว่าง (กดเลือก หรือเลือกเวลาเองในช่องเวลาเริ่ม)
        {free === null ? (
          <span className="ad-muted">กำลังดู…</span>
        ) : free.times.length === 0 ? (
          <span className="ad-muted">{!booking && f.date < today() ? "วันที่ผ่านมาแล้ว — พิมพ์เวลาเริ่มเองเพื่อบันทึกย้อนหลัง" : "ไม่มีช่วงที่ว่างในวันนั้น"}</span>
        ) : (
          <div className="ad-chips">
            {free.times.map((t) => (
              <button key={t} type="button" className="ad-chip" data-on={f.time === t} onClick={() => set({ time: t })}>{t}</button>
            ))}
          </div>
        )}
      </div>
      {past && (
        <div className="ad-field">
          เวลานี้ผ่านไปแล้ว — บันทึกย้อนหลังเป็น
          <div className="ad-chips">
            {PAST_STATUS.map(([value, label]) => (
              <button key={value} type="button" className="ad-chip" data-on={f.status === value} onClick={() => set({ status: value })}>{label}</button>
            ))}
          </div>
        </div>
      )}
      {!booking && !past && addonGroups.length > 0 && (
        <div className="ad-field">
          ตัวเลือกเสริม
          <div className="ad-addons">
            {addonGroups.map((g) => {
              const chosen = g.addons.filter((a) => Number(f.addons[a.id]) > 0).length;
              const notEnough = g.minSelect > 0 && chosen < g.minSelect;
              return (
                <div key={g.id} className="ad-addon-group">
                  <div className="ad-muted">
                    {g.name}
                    {g.minSelect > 0 ? ` · ต้องเลือกอย่างน้อย ${g.minSelect}` : ""}
                    {g.maxSelect ? ` · ไม่เกิน ${g.maxSelect}` : ""}
                    {notEnough ? " · ยังเลือกไม่ครบ" : ""}
                  </div>
                  {g.addons.filter((a) => a.active).map((a) => (
                    <label key={a.id} className="ad-row ad-between ad-addon">
                      <span>
                        {a.name} · {a.priceUnit === "per_unit" ? `${money(a.amount)} / ชิ้น` : money(a.amount)}
                        {a.addsMinutes ? ` · +${minutes(a.addsMinutes)}` : ""}
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={a.maxQuantity ?? 99}
                        step={1}
                        value={f.addons[a.id] ?? 0}
                        onChange={(e) => setAddon(a.id, e.target.value)}
                        aria-label={`จำนวน ${a.name}`}
                      />
                    </label>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {!booking && (
        <div className="ad-grid">
          <label className="ad-field">ชื่อลูกค้า<input required value={f.name} onChange={(e) => set({ name: e.target.value })} autoComplete="off" /></label>
          <label className="ad-field">เบอร์โทร (ไม่บังคับ)<input type="tel" inputMode="tel" value={f.phone} onChange={(e) => set({ phone: e.target.value })} autoComplete="off" /></label>
          <label className="ad-field">โน้ต (ไม่บังคับ)<input value={f.notes} onChange={(e) => set({ notes: e.target.value })} /></label>
        </div>
      )}
      <Status save={save} />
      <div className="ad-row">
        <button className="ad-primary" disabled={save.busy}>{booking ? "เลื่อนนัด" : past ? "บันทึกย้อนหลัง" : "บันทึกการจอง"}</button>
        <button type="button" className="ad-secondary" onClick={onClose}>ปิด</button>
      </div>
    </form>
  );
}

// ---------- booking flow ----------

function FlowTab({ slug, catalog, version, onSaved }) {
  const initial = useMemo(() => bookingFlowDraft(catalog.flow), [catalog]);
  const [draft, setDraft] = useState(initial);
  const [templateId, setTemplateId] = useState("");
  useEffect(() => { setDraft(initial); setTemplateId(""); }, [initial]);
  const save = useSave();
  const flow = bookingFlowFromDraft(draft);
  const templatePreview = templateId ? previewBookingTemplate(templateId, catalog, flow) : null;
  const word = resourceWord(catalog);
  const paths = previewPaths(flow, catalog);
  const warnings = catalogWarnings(flow, catalog);
  const changed = JSON.stringify(flow) !== JSON.stringify(catalog.flow);

  const toggleEntry = (step) =>
    setDraft((d) => ({ ...d, entry: d.entry.includes(step) ? d.entry.filter((s) => s !== step) : [...d.entry, step] }));
  const setMode = (step, mode) => setDraft((d) => ({ ...d, modes: { ...d.modes, [step]: mode } }));
  const entryChoices = [
    ["date", "เลือกวันก่อน"],
    ["offering", "เลือกบริการก่อน"],
    ["resource", `เลือก${word}ก่อน`]
  ];
  const chosen = [...flow.require, ...flow.optional];
  if (catalog.shop.role !== "owner") return null;

  return (
    <div className="ad-split ad-flow-layout">
      <section className="ad-card">
        <h2>ขั้นตอนจองของลูกค้า</h2>
        <Locked>
        <div className="ad-field">
          <label htmlFor="booking-template">ดูแบบขั้นตอนจอง</label>
          <select id="booking-template" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
            <option value="">ขั้นตอนปัจจุบัน / กำหนดเอง (ไม่เปลี่ยน)</option>
            {BOOKING_TEMPLATES.map((template) => {
              const available = previewBookingTemplate(template.id, catalog, flow).applicable;
              return <option key={template.id} value={template.id}>{template.label} — {available ? "ใช้กับข้อมูลร้านนี้ได้" : template.status === "planned" ? "อยู่ในแผน · ยังใช้ไม่ได้" : "ข้อมูลร้านยังไม่รองรับ"}</option>;
            })}
          </select>
          <p className="ad-muted">การดูแบบไม่เปลี่ยนขั้นตอนปัจจุบัน เลือกใช้กับแบบร่างแล้วกด “บันทึกขั้นตอนจอง” เองเท่านั้น · ไม่แก้บริการ ทรัพยากร ราคา หรือการตั้งค่าร้าน</p>
        </div>
        {templatePreview && (
          <div className="ad-notice" aria-live="polite">
            <h3>{templatePreview.template.label}</h3>
            <p>{templatePreview.template.description}</p>
            {templatePreview.template.limitation && <p>{templatePreview.template.limitation}</p>}
            {templatePreview.errors.length > 0 && <ul>{templatePreview.errors.map((error) => <li key={error.code + error.message}>{error.message}</li>)}</ul>}
            {templatePreview.flow && previewPaths(templatePreview.flow, catalog).map((path) => (
              <p key={path.entry}>ตัวอย่างแบบ: {path.steps.map((step) => step.label).join(" → ")}</p>
            ))}
            <button type="button" className="ad-secondary" disabled={!templatePreview.applicable || save.busy} onClick={() => {
              const preview = previewBookingTemplate(templateId, catalog, flow);
              if (preview.applicable) setDraft(bookingFlowDraft(preview.flow));
            }}>ใช้แบบนี้กับแบบร่าง (ยังไม่บันทึก)</button>
          </div>
        )}

        <div className="ad-field">
          ลูกค้าเริ่มจากอะไรได้บ้าง (เลือกหลายทาง = ลูกค้าเลือกเองที่หน้าแรก)
          <div className="ad-checks">
            {entryChoices.map(([step, label]) => (
              <label key={step} className={chosen.includes(step) ? "" : "ad-disabled"}>
                <input type="checkbox" checked={draft.entry.includes(step) && chosen.includes(step)} disabled={!chosen.includes(step)} onChange={() => toggleEntry(step)} />
                {label}
              </label>
            ))}
          </div>
        </div>

        <div className="ad-field">
          ขั้นที่ลูกค้าเลือก
          <table className="ad-table">
            <tbody>
              <tr><td>บริการ · วัน · เวลาเริ่ม</td><td className="ad-muted">ต้องเลือกเสมอ</td></tr>
              {[
                ["resource", `เลือก${word}`, ["off", "optional", "require"]],
                ["duration", "เลือกระยะเวลา (บริการที่ให้ลูกค้าเลือก)", ["off", "require"]],
                ["party", "เลือกจำนวนคน (บริการที่จองได้หลายคน)", ["off", "require"]]
              ].map(([step, label, allowed]) => (
                <tr key={step}>
                  <td>{label}</td>
                  <td>
                    <select value={draft.modes[step]} onChange={(e) => setMode(step, e.target.value)} aria-label={label}>
                      {allowed.includes("off") && <option value="off">ไม่ใช้</option>}
                      {allowed.includes("optional") && <option value="optional">เลือกหรือไม่ก็ได้</option>}
                      <option value="require">ต้องเลือก</option>
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {draft.modes.resource === "optional" && (
          <label className="ad-check">
            <input type="checkbox" checked={draft.showAnyStaff} onChange={(e) => setDraft({ ...draft, showAnyStaff: e.target.checked })} />
            มีปุ่ม “ใครก็ได้” ให้ระบบเลือก{word}ที่ว่างให้
          </label>
        )}
        <label className="ad-field ad-short">
          ปฏิทินแสดงล่วงหน้า (วัน) — เว้นว่าง = ตามที่ร้านเปิดให้จอง ({catalog.settings.maxAdvanceDays} วัน)
          <input type="number" min={1} max={365} value={draft.dateRangeDays} onChange={(e) => setDraft({ ...draft, dateRangeDays: e.target.value })} />
        </label>

        {flow.entry.length === 0 && <p className="ad-error">เลือกทางเริ่มอย่างน้อย 1 ทาง</p>}
        <Status save={save} />
        <div className="ad-row">
          <button
            className="ad-primary"
            disabled={save.busy || !changed || flow.entry.length === 0}
            onClick={async () => {
              if (await save.run(() => api("PUT", shopPath(slug, "/flow"), flow))) onSaved();
            }}
          >
            บันทึกขั้นตอนจอง
          </button>
          {changed && <button type="button" className="ad-secondary" onClick={() => setDraft(initial)}>ยกเลิกที่แก้</button>}
        </div>
        </Locked>
      </section>

      <section className="ad-card ad-flow-preview">
        <h2>ตัวอย่างที่ลูกค้าจะเห็น {changed && <small className="ad-badge">ยังไม่บันทึก</small>}</h2>
        {flow.entry.length > 1 && <p className="ad-muted">หน้าแรกมีปุ่มให้ลูกค้าเลือก: {flow.entry.map((e) => paths.find((p) => p.entry === e).steps[0].label).join(" หรือ ")}</p>}
        {paths.map((path) => (
          <ol key={path.entry} className="ad-steps" aria-label={`เริ่มจาก ${path.steps[0].label}`}>
            {path.steps.map((s) => (
              <li key={s.step} data-skip={Boolean(s.note?.startsWith("ข้ามเสมอ"))}>
                <strong>{s.label}</strong>
                {s.optional && <span className="ad-muted"> (ไม่บังคับ)</span>}
                {s.note && <small className="ad-muted"> — {s.note}</small>}
              </li>
            ))}
          </ol>
        ))}
        {warnings.length > 0 && (
          <ul className="ad-warnings">
            {warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
        )}
        <div className="ad-phone">
          <iframe key={version} title="หน้าจองจริง" src={`/b/${slug}`} />
        </div>
        <p className="ad-muted">หน้าจองจริง (แสดงขั้นตอนที่บันทึกแล้ว) · <a className="ad-link" href={`/b/${slug}`} target="_blank" rel="noreferrer">เปิดในแท็บใหม่</a></p>
      </section>
    </div>
  );
}

// ---------- offerings and prices ----------

// A new offering needs what the shop already has (its courts, or its stylists), all of them
function emptyOffering(catalog) {
  const resources = catalog.resources.filter((r) => r.active);
  const kind = resources[0]?.kind ?? (catalog.shop.kind === "court" ? "court" : "staff");
  return {
    id: null,
    name: "",
    category: "",
    description: "",
    media: [],
    durationMode: "fixed",
    durationMinutes: 60,
    minMinutes: 60,
    maxMinutes: 180,
    stepMinutes: 60,
    bufferAfterMinutes: 0,
    maxPartySize: 1,
    sortOrder: 0,
    active: true,
    premium: false,
    requirements: [{ kind, customerPicks: true, unitsPerBooking: "one" }],
    resourceIds: resources.filter((r) => r.kind === kind).map((r) => r.id),
    prices: [{ unit: "per_booking", amount: "", daysOfWeek: null, start: null, end: null, priority: null }]
  };
}

function priceSummary(o) {
  if (!o.prices.length) return "ยังไม่มีราคา";
  const base = o.prices.reduce((a, b) => (b.amount < a.amount ? b : a));
  return `${o.prices.length > 1 ? "เริ่ม " : ""}${money(base.amount)} ${UNITS[base.unit]}`;
}

// The add / edit form slides over the list from the right (full screen on phones), so the list
// underneath never moves (rendered in place: no ancestor of the shell is transformed, so fixed works). "กลับไปรายการ" or Esc closes it; the page behind doesn't scroll meanwhile.
function EditorSheet({ title, onClose, children }) {
  const panel = useRef(null);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.current?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);
  return (
    <div className="ad-sheet-layer">
      <div className="ad-sheet-backdrop" aria-hidden="true" />
      <div className="ad-sheet" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={panel}>
        <div className="ad-sheet-head">
          <button type="button" className="ad-sheet-back" onClick={onClose}>← กลับไปรายการ</button>
          <strong>{title}</strong>
          <button type="button" className="ad-sheet-x" onClick={onClose} aria-label="ปิด">✕</button>
        </div>
        <div className="ad-sheet-body">{children}</div>
      </div>
    </div>
  );
}

function OfferingsTab({ slug, catalog, onSaved }) {
  const [editing, setEditing] = useState(null);
  const [group, setGroup] = useState(null); // the add-on group being edited
  const readOnly = useContext(ReadOnly);
  const open = (o) => {
    setGroup(null);
    setEditing(o ? structuredClone(o) : emptyOffering(catalog));
  };
  const openGroup = (g) => {
    setEditing(null);
    setGroup(g ? structuredClone(g) : emptyAddonGroup());
  };
  // after a save, keep showing the saved offering or group (a new one closes)
  useEffect(() => {
    setEditing((e) => (e?.id ? structuredClone(catalog.offerings.find((o) => o.id === e.id) ?? null) : null));
    setGroup((g) => (g?.id ? structuredClone((catalog.addonGroups ?? []).find((x) => x.id === g.id) ?? null) : null));
  }, [catalog]);
  const groups = catalog.addonGroups ?? [];
  const closeEditor = useCallback(() => setEditing(null), []);
  const closeGroup = useCallback(() => setGroup(null), []);

  return (
    <div className="ad-split" data-solo="true">
      <div className="ad-stack">
        <section className="ad-card">
          <div className="ad-row ad-between">
            <h2>บริการ <small className="ad-count">{catalog.offerings.length}</small></h2>
            {!readOnly && <button className="ad-secondary" onClick={() => open(null)}>+ เพิ่มบริการ</button>}
          </div>
          {catalog.offerings.length === 0 && <p className="ad-empty">ยังไม่มีบริการ · กด “+ เพิ่มบริการ” เพื่อเริ่ม</p>}
          <ul className="ad-list ad-tiles">
            {catalog.offerings.map((o) => (
              <li key={o.id}>
                <button className="ad-list-item ad-tile" data-active={editing?.id === o.id} data-off={!o.active} onClick={() => open(o)}>
                  <ResourceListThumbnail key={o.media?.[0]?.url || "empty"} resource={o} letter />
                  <span className="ad-tile-body">
                    <strong>{o.name}</strong>
                    <span className="ad-muted">
                      {o.category ? `${o.category} · ` : ""}{o.durationMode === "days" ? `เช่า ${o.minDays}–${o.maxDays} วัน` : o.durationMode === "fixed" ? minutes(o.durationMinutes) : `${minutes(o.minMinutes)}–${minutes(o.maxMinutes)}`}
                    </span>
                    <span className="ad-tile-tags">
                      <span className="ad-tag">{priceSummary(o)}</span>
                      {o.premium && <span className="ad-tag" data-tone="premium">พรีเมียม</span>}
                      {!o.active && <span className="ad-tag" data-tone="off">{o.pausedByPlan ? "🔒 พักตามแพ็กเกจ" : "ปิดอยู่"}</span>}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section className="ad-card">
          <div className="ad-row ad-between">
            <h2>ตัวเลือกเสริม</h2>
            {!readOnly && planAllows(catalog, "addons") && <button className="ad-secondary" onClick={() => openGroup(null)}>+ เพิ่มกลุ่ม</button>}
          </div>
          <p className="ad-muted">ของที่ลูกค้าเลือกเพิ่มได้ เช่น เช่าไม้ ห้องอาบน้ำ ทรีตเมนต์เพิ่ม · จัดเป็นกลุ่ม แล้วเลือกว่าใช้กับบริการไหน</p>
          {!planAllows(catalog, "addons") && <PlanLock>ตัวเลือกเสริมใช้ได้ในแพ็กเกจ{UPGRADE_FOR.addons}</PlanLock>}
          {groups.length === 0 && <p className="ad-empty">ยังไม่มีตัวเลือกเสริม</p>}
          <ul className="ad-list ad-tiles">
            {groups.map((g) => (
              <li key={g.id}>
                <button className="ad-list-item" data-active={group?.id === g.id} data-off={!g.active} onClick={() => openGroup(g)}>
                  <strong>{g.name}{!g.active && (g.pausedByPlan ? " (🔒 พักตามแพ็กเกจ)" : " (ปิดอยู่)")}</strong>
                  <span className="ad-muted">
                    {g.addons.filter((a) => a.active).map((a) => a.name).join(", ") || "ไม่มีตัวเลือกที่เปิดอยู่"} · {pickRule(g)} · ใช้กับ {g.offeringIds.length} บริการ
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>
      {editing && (
        <EditorSheet title={editing.id ? `แก้บริการ · ${editing.name}` : "เพิ่มบริการใหม่"} onClose={closeEditor}>
          <OfferingEditor key={editing.id ?? "new"} slug={slug} catalog={catalog} initial={editing} onSaved={onSaved} onClose={closeEditor} />
        </EditorSheet>
      )}
      {group && (
        <EditorSheet title={group.id ? `แก้กลุ่ม · ${group.name}` : "เพิ่มกลุ่มตัวเลือกเสริม"} onClose={closeGroup}>
          <AddonGroupEditor key={group.id ?? "new-group"} slug={slug} catalog={catalog} initial={group} onSaved={onSaved} onClose={closeGroup} />
        </EditorSheet>
      )}
    </div>
  );
}

// ---------- add-ons (design §11) ----------

const ADDON_UNITS = { per_booking: "ต่อการจอง", per_unit: "ต่อชิ้น", per_hour: "ต่อชั่วโมง", per_day: "ต่อวัน", per_person: "ต่อคน" };
// how many a customer may pick: a few common choices, then any numbers
const PICK_RULES = [
  { key: "any", label: "เลือกได้หลายอย่าง (ไม่บังคับ)", min: 0, max: null },
  { key: "one", label: "เลือกได้ 1 อย่าง (ไม่บังคับ)", min: 0, max: 1 },
  { key: "must", label: "ต้องเลือก 1 อย่าง", min: 1, max: 1 }
];

function pickRule(g) {
  const rule = PICK_RULES.find((r) => r.min === g.minSelect && r.max === g.maxSelect);
  if (rule) return rule.label;
  return `เลือก ${g.minSelect}–${g.maxSelect ?? "ไม่จำกัด"} อย่าง`;
}

function emptyAddon() {
  return { name: "", amount: "", priceUnit: "per_booking", maxQuantity: 1, addsMinutes: 0, usesKind: null, active: true };
}

function emptyAddonGroup() {
  return { name: "", minSelect: 0, maxSelect: null, sortOrder: 0, active: true, offeringIds: [], addons: [emptyAddon()] };
}

function AddonGroupEditor({ slug, catalog, initial, onSaved, onClose }) {
  const [g, setG] = useState(initial);
  const save = useSave();
  const set = (patch) => setG((x) => ({ ...x, ...patch }));
  const setAddon = (i, patch) => set({ addons: g.addons.map((a, j) => (j === i ? { ...a, ...patch } : a)) });
  const rule = PICK_RULES.find((r) => r.min === toInt(g.minSelect) && r.max === toInt(g.maxSelect))?.key ?? "custom";
  const kinds = [...new Set([...catalog.resources.map((r) => r.kind), ...catalog.offerings.flatMap((o) => o.requirements.map((q) => q.kind))])];

  async function submit(event) {
    event.preventDefault();
    const body = {
      ...g,
      minSelect: toInt(g.minSelect) ?? 0,
      maxSelect: toInt(g.maxSelect),
      addons: g.addons.map((a, i) => ({
        ...a,
        amount: a.amount === "" ? 0 : Number(a.amount),
        maxQuantity: toInt(a.maxQuantity) ?? 1,
        addsMinutes: toInt(a.addsMinutes) ?? 0,
        usesKind: a.usesKind || null,
        sortOrder: i
      }))
    };
    const ok = await save.run(() => (g.id ? api("PUT", shopPath(slug, `/addon-groups/${g.id}`), body) : api("POST", shopPath(slug, "/addon-groups"), body)));
    if (ok) onSaved();
  }

  async function remove() {
    if (!window.confirm(`ลบกลุ่ม “${g.name}”? ถ้ามีการจองเลือกตัวเลือกในกลุ่มนี้แล้วจะปิดไว้แทนการลบ`)) return;
    const ok = await save.run(async () => {
      const result = await api("DELETE", shopPath(slug, `/addon-groups/${g.id}`));
      if (result.archived) window.alert("มีการจองเลือกตัวเลือกในกลุ่มนี้แล้ว จึงปิดไว้แทนการลบ");
    });
    if (ok) {
      onClose();
      onSaved();
    }
  }

  return (
    <form className="ad-card" onSubmit={submit}>
      <div className="ad-row ad-between">
        <h2>{g.id ? "แก้กลุ่มตัวเลือกเสริม" : "กลุ่มตัวเลือกเสริมใหม่"}</h2>
        <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
      </div>
      <p className="ad-muted">ลูกค้าเห็นตัวเลือกเหล่านี้หลังเลือกเวลา · ตัวเลือกที่ใช้ของ/คน ระบบเช็กให้ว่ายังว่างพอ</p>
      <Locked>
      <div className="ad-grid">
        <label className="ad-field">ชื่อกลุ่ม<input required maxLength={80} placeholder="เช่น อุปกรณ์, ประกันภัย" value={g.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label className="ad-field">
          ลูกค้าเลือกได้
          <select value={rule} onChange={(e) => {
            const r = PICK_RULES.find((x) => x.key === e.target.value);
            set(r ? { minSelect: r.min, maxSelect: r.max } : { minSelect: toInt(g.minSelect) ?? 0, maxSelect: toInt(g.maxSelect) ?? 2 });
          }}>
            {PICK_RULES.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            <option value="custom">กำหนดจำนวนเอง</option>
          </select>
        </label>
      </div>
      {rule === "custom" && (
        <div className="ad-grid">
          <label className="ad-field">ต้องเลือกอย่างน้อย<input type="number" min={0} max={50} value={g.minSelect ?? 0} onChange={(e) => set({ minSelect: e.target.value })} /></label>
          <label className="ad-field">เลือกได้สูงสุด (ว่าง = ไม่จำกัด)<input type="number" min={1} max={50} value={g.maxSelect ?? ""} onChange={(e) => set({ maxSelect: e.target.value === "" ? null : e.target.value })} /></label>
        </div>
      )}

      <div className="ad-field">
        ใช้กับบริการ
        {catalog.offerings.length === 0 && <span className="ad-muted">ยังไม่มีบริการ</span>}
        <div className="ad-checks">
          {catalog.offerings.map((o) => (
            <label key={o.id}>
              <input
                type="checkbox"
                checked={g.offeringIds.includes(o.id)}
                onChange={(e) => set({ offeringIds: e.target.checked ? [...g.offeringIds, o.id] : g.offeringIds.filter((x) => x !== o.id) })}
              />
              {o.name}{!o.active && " (ปิดอยู่)"}
            </label>
          ))}
        </div>
      </div>

      <div className="ad-field">
        ตัวเลือกในกลุ่มนี้
        {g.addons.map((a, i) => (
          <fieldset key={a.id ?? `new-${i}`} className="ad-addon" data-off={!a.active}>
            <legend className="ad-sr-only">ตัวเลือกที่ {i + 1}</legend>
            <div className="ad-addon-main">
              <input required maxLength={80} placeholder="ชื่อ เช่น เช่าไม้แบด" value={a.name} onChange={(e) => setAddon(i, { name: e.target.value })} aria-label={`ชื่อตัวเลือกที่ ${i + 1}`} />
              <input type="number" min={0} step="0.01" placeholder="ราคา" value={a.amount} onChange={(e) => setAddon(i, { amount: e.target.value })} aria-label={`ราคาตัวเลือกที่ ${i + 1}`} />
              <select value={a.priceUnit} onChange={(e) => setAddon(i, { priceUnit: e.target.value })} aria-label={`หน่วยราคาตัวเลือกที่ ${i + 1}`}>
                {Object.entries(ADDON_UNITS).map(([k, v]) => <option key={k} value={k}>บาท {v}</option>)}
              </select>
            </div>
            <div className="ad-addon-more">
              <label>เลือกได้สูงสุด<input type="number" min={1} max={1000} value={a.maxQuantity} onChange={(e) => setAddon(i, { maxQuantity: e.target.value })} /> ชิ้น</label>
              <label>เพิ่มเวลา<input type="number" min={0} max={720} step={5} value={a.addsMinutes} onChange={(e) => setAddon(i, { addsMinutes: e.target.value })} /> นาที</label>
              <label>
                ใช้ของ/คนที่ต้องว่าง
                <select value={a.usesKind ?? ""} onChange={(e) => setAddon(i, { usesKind: e.target.value || null })}>
                  <option value="">ไม่ใช้</option>
                  {kinds.map((k) => <option key={k} value={k}>{kindWord(k)}</option>)}
                </select>
              </label>
              <label className="ad-check"><input type="checkbox" checked={a.active} onChange={(e) => setAddon(i, { active: e.target.checked })} />เปิดให้เลือก</label>
              {g.addons.length > 1 && <button type="button" className="ad-link" onClick={() => set({ addons: g.addons.filter((_, j) => j !== i) })}>ลบ</button>}
            </div>
            {a.usesKind && !catalog.resources.some((r) => r.kind === a.usesKind && r.active) && (
              <p className="ad-muted">ยังไม่มี{kindWord(a.usesKind)}ที่เปิดอยู่ — เพิ่มที่แท็บ “ช่าง / สนาม” (เช่น ไม้แบด ความจุ 10)</p>
            )}
          </fieldset>
        ))}
        <button type="button" className="ad-link" onClick={() => set({ addons: [...g.addons, emptyAddon()] })}>+ เพิ่มตัวเลือก</button>
      </div>

      <label className="ad-check"><input type="checkbox" checked={g.active} onChange={(e) => set({ active: e.target.checked })} />เปิดใช้กลุ่มนี้</label>
      <Status save={save} />
      <div className="ad-row">
        <button className="ad-primary" disabled={save.busy}>บันทึก</button>
        {g.id && <button type="button" className="ad-danger" onClick={remove} disabled={save.busy}>ลบกลุ่ม</button>}
      </div>
      </Locked>
    </form>
  );
}

function OfferingEditor({ slug, catalog, initial, onSaved, onClose }) {
  const [o, setO] = useState(initial);
  const save = useSave();
  const set = (patch) => setO((x) => ({ ...x, ...patch }));
  const kinds = o.requirements.map((r) => r.kind);
  const usable = catalog.resources.filter((r) => kinds.includes(r.kind));

  const setReq = (i, patch) => set({ requirements: o.requirements.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const setPrice = (i, patch) => set({ prices: o.prices.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  const toggleDay = (i, day) => {
    const p = o.prices[i];
    const days = p.daysOfWeek ?? [0, 1, 2, 3, 4, 5, 6];
    const next = days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort();
    setPrice(i, { daysOfWeek: next.length === 7 ? null : next });
  };

  async function submit(event) {
    event.preventDefault();
    const body = {
      ...o,
      durationMinutes: toInt(o.durationMinutes),
      minMinutes: toInt(o.minMinutes),
      maxMinutes: toInt(o.maxMinutes),
      stepMinutes: toInt(o.stepMinutes),
      minDays: toInt(o.minDays),
      maxDays: toInt(o.maxDays),
      bufferAfterMinutes: toInt(o.bufferAfterMinutes) ?? 0,
      maxPartySize: toInt(o.maxPartySize) ?? 1,
      sortOrder: toInt(o.sortOrder) ?? 0,
      premium: o.premium === true,
      requirements: o.requirements.map((r) => ({ ...r, unitsPerBooking: toInt(o.maxPartySize) > 1 ? r.unitsPerBooking : "one" })),
      resourceIds: o.resourceIds.filter((id) => usable.some((r) => r.id === id)),
      prices: o.prices.map((p) => ({ ...p, amount: p.amount === "" ? null : Number(p.amount), start: p.start || null, end: p.end || null }))
    };
    const ok = await save.run(() => (o.id ? api("PUT", shopPath(slug, `/offerings/${o.id}`), body) : api("POST", shopPath(slug, "/offerings"), body)));
    if (ok) onSaved();
  }

  async function remove() {
    if (!window.confirm(`ลบ “${o.name}”? ถ้ามีการจองแล้วจะปิดไว้แทนการลบ`)) return;
    const ok = await save.run(async () => {
      const result = await api("DELETE", shopPath(slug, `/offerings/${o.id}`));
      if (result.archived) window.alert("บริการนี้มีการจองแล้ว จึงปิดไว้แทนการลบ");
    });
    if (ok) onSaved();
  }

  return (
    <form className="ad-card" onSubmit={submit}>
      <div className="ad-row ad-between">
        <h2>{o.id ? "แก้บริการ" : "บริการใหม่"}</h2>
        <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
      </div>
      <Locked>
      <div className="ad-grid">
        <label className="ad-field">ชื่อบริการ<input required value={o.name} onChange={(e) => set({ name: e.target.value })} /></label>
        <label className="ad-field">หมวด (ไม่บังคับ)<input value={o.category ?? ""} onChange={(e) => set({ category: e.target.value })} /></label>
      </div>
      <label className="ad-field">รายละเอียด (ไม่บังคับ)<textarea rows={2} value={o.description ?? ""} onChange={(e) => set({ description: e.target.value })} /></label>
      <MediaEditor slug={slug} disabled={save.busy} label="ภาพบริการ" value={o.media ?? []} onChange={(media) => set({ media })} />

      <div className="ad-field">
        ระยะเวลา
        <div className="ad-checks">
          <label><input type="radio" checked={o.durationMode === "fixed"} onChange={() => set({ durationMode: "fixed" })} />ตายตัว</label>
          <label><input type="radio" checked={o.durationMode === "customer_choice"} onChange={() => set({ durationMode: "customer_choice", prices: o.prices.map((p) => (p.unit === "per_booking" && p.amount === "" ? { ...p, unit: "per_hour" } : p)) })} />ลูกค้าเลือกเอง (เช่น เช่าสนามรายชั่วโมง)</label>
          <label className={!planAllows(catalog, "rentals") && o.durationMode !== "days" ? "ad-disabled" : ""}><input type="radio" disabled={!planAllows(catalog, "rentals") && o.durationMode !== "days"} checked={o.durationMode === "days"} onChange={() => set({ durationMode: "days", minDays: o.minDays ?? 1, maxDays: o.maxDays ?? 7, prices: o.prices.map((p) => (p.amount === "" ? { ...p, unit: "per_day" } : p)) })} />หลายวัน (เช่ารายวัน เช่น รถ กล้อง){!planAllows(catalog, "rentals") && " 🔒 แพ็กเกจโปร"}</label>
        </div>
      </div>
      {o.durationMode === "days" ? (
        <div className="ad-grid">
          <label className="ad-field">เช่าอย่างน้อย (วัน)<input type="number" min={1} max={90} required value={o.minDays ?? ""} onChange={(e) => set({ minDays: e.target.value })} /></label>
          <label className="ad-field">เช่าได้นานสุด (วัน)<input type="number" min={1} max={90} required value={o.maxDays ?? ""} onChange={(e) => set({ maxDays: e.target.value })} /></label>
          <p className="ad-muted">เช่าเป็นรอบ 24 ชม. ลูกค้าเลือกวันรับ จำนวนวัน และเวลารับ แล้วคืนเวลาเดียวกัน · ร้านต้องเปิดตอนรับและตอนคืน</p>
        </div>
      ) : o.durationMode === "fixed" ? (
        <label className="ad-field ad-short">นาน (นาที)<input type="number" min={5} max={1440} required value={o.durationMinutes ?? ""} onChange={(e) => set({ durationMinutes: e.target.value })} /></label>
      ) : (
        <div className="ad-grid">
          <label className="ad-field">ต่ำสุด (นาที)<input type="number" min={5} required value={o.minMinutes ?? ""} onChange={(e) => set({ minMinutes: e.target.value })} /></label>
          <label className="ad-field">สูงสุด (นาที)<input type="number" min={5} required value={o.maxMinutes ?? ""} onChange={(e) => set({ maxMinutes: e.target.value })} /></label>
          <label className="ad-field">เพิ่มทีละ (นาที)<input type="number" min={5} required value={o.stepMinutes ?? ""} onChange={(e) => set({ stepMinutes: e.target.value })} /></label>
        </div>
      )}
      <div className="ad-grid">
        <label className="ad-field">พักหลังจบ (นาที)<input type="number" min={0} value={o.bufferAfterMinutes} onChange={(e) => set({ bufferAfterMinutes: e.target.value })} /></label>
        <label className="ad-field">จองได้สูงสุดกี่คนต่อครั้ง<input type="number" min={1} value={o.maxPartySize} onChange={(e) => set({ maxPartySize: e.target.value })} /></label>
        <label className="ad-field">ลำดับที่แสดง<input type="number" value={o.sortOrder} onChange={(e) => set({ sortOrder: e.target.value })} /></label>
      </div>
      <label className="ad-check">
        <input type="checkbox" checked={o.premium === true} onChange={(e) => set({ premium: e.target.checked })} />
        แสดงป้าย "พรีเมียม ✨" บนหน้าจอง
      </label>

      <div className="ad-field">
        ต้องใช้อะไร
        {o.requirements.map((r, i) => (
          <div key={i} className="ad-row ad-wrap">
            <KindPicker value={r.kind} onChange={(kind) => setReq(i, { kind })} catalog={catalog} />
            <label className="ad-check"><input type="checkbox" checked={r.customerPicks} onChange={(e) => setReq(i, { customerPicks: e.target.checked })} />ลูกค้าเลือกเอง</label>
            {toInt(o.maxPartySize) > 1 && (
              <select value={r.unitsPerBooking} onChange={(e) => setReq(i, { unitsPerBooking: e.target.value })} aria-label="ใช้กี่ที่">
                <option value="one">ใช้ 1 ที่ต่อการจอง</option>
                <option value="party_size">ใช้ตามจำนวนคน</option>
              </select>
            )}
            <button type="button" className="ad-link" onClick={() => set({ requirements: o.requirements.filter((_, j) => j !== i) })}>ลบ</button>
          </div>
        ))}
        {o.requirements.length < 4 && (
          <button
            type="button"
            className="ad-link"
            onClick={() => set({ requirements: [...o.requirements, { kind: Object.keys(RESOURCE_KINDS).find((k) => !kinds.includes(k)), customerPicks: false, unitsPerBooking: "one" }] })}
          >
            + เพิ่ม
          </button>
        )}
      </div>

      <div className="ad-field">
        ขอเอกสารจากลูกค้า (เช่น เช่ารถ เช่ากล้อง · ลูกค้าส่งรูปพร้อมให้ความยินยอม เก็บแบบเข้ารหัส และลบอัตโนมัติ)
        <div className="ad-checks">
          {Object.entries(DOCUMENT_KINDS).map(([kind, label]) => (
            <label key={kind}>
              <input
                type="checkbox"
                checked={(o.requiredDocuments ?? []).includes(kind)}
                onChange={(e) => set({ requiredDocuments: e.target.checked ? [...(o.requiredDocuments ?? []), kind] : (o.requiredDocuments ?? []).filter((k) => k !== kind) })}
              />
              {label}
            </label>
          ))}
        </div>
      </div>

      {kinds.length > 0 && (
        <div className="ad-field">
          ใครหรืออะไรทำบริการนี้ได้
          {usable.length === 0 && <span className="ad-muted">ยังไม่มี{kinds.map(kindWord).join("/")} — เพิ่มที่แท็บ “ช่าง / สนาม”</span>}
          <div className="ad-checks">
            {usable.map((r) => (
              <label key={r.id}>
                <input
                  type="checkbox"
                  checked={o.resourceIds.includes(r.id)}
                  onChange={(e) => set({ resourceIds: e.target.checked ? [...o.resourceIds, r.id] : o.resourceIds.filter((x) => x !== r.id) })}
                />
                {r.name}{!r.active && " (ปิดอยู่)"}
              </label>
            ))}
          </div>
        </div>
      )}

      <div className="ad-field">
        ราคา — ถ้าหลายแถวตรงกัน แถวที่ระบุวันหรือเวลาชนะ (คิดรายชั่วโมงข้ามช่วงได้ เช่น 16:00–18:00 = ชม.แรกราคากลางวัน + ชม.ที่สองราคาเย็น)
        {o.prices.map((p, i) => (
          <div key={i} className="ad-price">
            <input type="number" min={0} step="0.01" required placeholder="ราคา" value={p.amount} onChange={(e) => setPrice(i, { amount: e.target.value })} aria-label="ราคา" />
            <select value={p.unit} onChange={(e) => setPrice(i, { unit: e.target.value })} aria-label="หน่วย">
              {Object.entries(UNITS).map(([k, v]) => <option key={k} value={k}>บาท {v}</option>)}
            </select>
            <span className="ad-days" role="group" aria-label="วัน">
              {DAY_SHORT.map((d, day) => (
                <button key={day} type="button" data-on={!p.daysOfWeek || p.daysOfWeek.includes(day)} onClick={() => toggleDay(i, day)}>{d}</button>
              ))}
            </span>
            <span className="ad-inline">
              <TimeInput value={p.start ?? ""} onChange={(start) => setPrice(i, { start })} aria-label="ตั้งแต่" />–
              <TimeInput value={p.end ?? ""} onChange={(end) => setPrice(i, { end })} aria-label="ถึง" />
            </span>
            <button type="button" className="ad-link" onClick={() => set({ prices: o.prices.filter((_, j) => j !== i) })}>ลบ</button>
          </div>
        ))}
        {o.durationMode === "customer_choice" && o.prices.some((p) => p.unit === "per_booking") && (
          <p className="ad-notice" role="status">
            ลูกค้าเลือกระยะเวลาเอง แต่ราคาเป็น “ต่อครั้ง” — จอง 1 หรือ 3 ชม. ก็ราคาเท่ากัน ถ้าคิดตามชั่วโมงให้เลือก “ต่อชั่วโมง”{" "}
            <button type="button" className="ad-link" onClick={() => set({ prices: o.prices.map((p) => (p.unit === "per_booking" ? { ...p, unit: "per_hour" } : p)) })}>
              เปลี่ยนเป็นต่อชั่วโมง
            </button>
          </p>
        )}
        {o.durationMode === "days" && o.prices.some((p) => p.unit !== "per_day") && (
          <p className="ad-notice" role="status">
            เช่าหลายวัน แต่ราคาไม่ได้เป็น “ต่อวัน” — เช่า 1 หรือ 3 วันจะคิดเท่ากัน{" "}
            <button type="button" className="ad-link" onClick={() => set({ prices: o.prices.map((p) => ({ ...p, unit: "per_day" })) })}>
              เปลี่ยนเป็นต่อวัน
            </button>
          </p>
        )}
        <button type="button" className="ad-link" onClick={() => set({ prices: [...o.prices, { unit: o.prices[0]?.unit ?? "per_booking", amount: "", daysOfWeek: null, start: null, end: null, priority: null }] })}>
          + เพิ่มราคา (เช่น ช่วงเย็น / เสาร์อาทิตย์)
        </button>
      </div>

      <label className="ad-check"><input type="checkbox" checked={o.active} onChange={(e) => set({ active: e.target.checked })} />เปิดให้จอง</label>
      <Status save={save} />
      <div className="ad-row">
        <button className="ad-primary" disabled={save.busy}>บันทึก</button>
        {o.id && <button type="button" className="ad-danger" onClick={remove} disabled={save.busy}>ลบบริการ</button>}
      </div>
      </Locked>
    </form>
  );
}

// ---------- resources ----------

const NEW_KIND = "__new__";

/** The four built-in kinds, the shop's own ones, and "+ ตั้งชื่อชนิดใหม่…" to type another */
function KindPicker({ value, onChange, catalog }) {
  const [typing, setTyping] = useState(false);
  const known = [...new Set([...Object.keys(RESOURCE_KINDS), ...catalog.resources.map((r) => r.kind)])];
  if (typing) {
    return (
      <span className="ad-kind-new">
        <input autoFocus required maxLength={40} placeholder="เช่น เก้าอี้นวด" value={value} onChange={(e) => onChange(e.target.value)} aria-label="ชื่อชนิดใหม่" />
        <button type="button" className="ad-link" onClick={() => { setTyping(false); onChange(known[0]); }}>ยกเลิก</button>
      </span>
    );
  }
  const options = !value || known.includes(value) ? known : [...known, value];
  return (
    <select
      value={value}
      aria-label="ชนิด"
      onChange={(e) => {
        if (e.target.value !== NEW_KIND) return onChange(e.target.value);
        setTyping(true);
        onChange("");
      }}
    >
      {options.map((k) => <option key={k} value={k}>{RESOURCE_KINDS[k] ?? k}</option>)}
      <option value={NEW_KIND}>+ ตั้งชื่อชนิดใหม่…</option>
    </select>
  );
}

function emptyResource(catalog) {
  return {
    id: null,
    kind: catalog.shop.kind === "court" ? "court" : "staff",
    name: "",
    media: [],
    capacity: 1,
    sortOrder: catalog.resources.length + 1,
    active: true,
    schedule: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, isWorking: true, start: null, end: null, custom: false })),
    offeringIds: catalog.offerings.filter((o) => o.active).map((o) => o.id)
  };
}

function ResourceListThumbnail({ resource, letter = false }) {
  const item = (Array.isArray(resource.media) ? resource.media : []).find((image) => isSafeMediaUrl(image?.url));
  const [failed, setFailed] = useState(false);
  const demo = item?.url.startsWith("/demo-media/");
  return <span className="ad-resource-thumbnail">{item && !failed ? <img src={item.url} alt={`${demo ? "ILLUSTRATION · ภาพประกอบ ไม่ใช่ภาพสถานที่จริง · " : ""}${item.alt || resource.name}`} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : letter && !failed ? <b className="ad-thumb-letter" role="img" aria-label="ยังไม่มีภาพ">{(resource.name || "").match(/[ก-ฮA-Za-z0-9]/)?.[0]?.toUpperCase() ?? "?"}</b> : <span className="ad-muted">{failed ? "โหลดภาพไม่สำเร็จ" : "ยังไม่มีภาพ"}</span>}</span>;
}

function ResourcesTab({ slug, catalog, onSaved }) {
  const [editing, setEditing] = useState(null);
  const readOnly = useContext(ReadOnly);
  useEffect(() => setEditing((e) => (e?.id ? structuredClone(catalog.resources.find((r) => r.id === e.id) ?? null) : null)), [catalog]);
  const closeEditor = useCallback(() => setEditing(null), []);
  const resourceRoom = planRoom(catalog, "resources", catalog.plan?.used?.resources ?? 0);

  return (
    <div className="ad-split" data-solo="true">
      <div className="ad-stack">
      <section className="ad-card">
        <div className="ad-row ad-between">
          <h2>ช่าง / สนาม / ห้อง <small className="ad-count">{catalog.resources.length}</small></h2>
          {!readOnly && <button className="ad-secondary" disabled={resourceRoom.full} onClick={() => setEditing(emptyResource(catalog))}>+ เพิ่ม</button>}
        </div>
        <p className="ad-muted">สิ่งที่ถูกจองแล้วคนอื่นใช้ช่วงเวลาเดียวกันไม่ได้ ความจุมากกว่า 1 = รับหลายคนพร้อมกัน (เช่น คลาสโยคะ 12 ที่)</p>
        {resourceRoom.full && <PlanLock compact>แพ็กเกจ{catalog.plan.name}เปิดช่าง/สนาม/ห้องได้ {resourceRoom.limit} รายการ (ทุกสาขารวมกัน) · ปิดรายการที่ไม่ใช้ หรืออัปเกรด</PlanLock>}
        {catalog.resources.length === 0 && <p className="ad-empty">ยังไม่มี · กด “+ เพิ่ม” เพื่อเริ่ม</p>}
        <ul className="ad-list ad-tiles">
          {catalog.resources.map((r) => (
            <li key={r.id}>
              <button className="ad-list-item ad-tile" data-active={editing?.id === r.id} data-off={!r.active} onClick={() => setEditing(structuredClone(r))}>
                <ResourceListThumbnail key={r.media?.[0]?.url || "empty"} resource={r} letter />
                <span className="ad-tile-body">
                  <strong>{r.name}</strong>
                  <span className="ad-muted">{RESOURCE_KINDS[r.kind] ?? r.kind}{r.capacity > 1 ? ` · ${r.capacity} ที่` : ""}</span>
                  <span className="ad-tile-tags">
                    <span className="ad-tag">ทำ {r.offeringIds.length} บริการ</span>
                    {!r.active && <span className="ad-tag" data-tone="off">{r.pausedByPlan ? "🔒 พักตามแพ็กเกจ" : "ปิดอยู่"}</span>}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </section>
      {catalog.resources.some((r) => r.active) && (planAllows(catalog, "layout")
        ? <LayoutEditor slug={slug} catalog={catalog} onSaved={onSaved} />
        : <section className="ad-card"><h2>แผนผังที่ลูกค้าเห็น</h2><PlanLock>แผนผังสนามให้ลูกค้าแตะเลือกที่ว่างจากผัง ใช้ได้ในแพ็กเกจ{UPGRADE_FOR.layout}</PlanLock></section>)}
      </div>
      {editing && (
        <EditorSheet title={editing.id ? `แก้ · ${editing.name}` : `เพิ่ม${resourceWord(catalog)}ใหม่`} onClose={closeEditor}>
          <ResourceEditor key={editing.id ?? "new"} slug={slug} catalog={catalog} initial={editing} onSaved={onSaved} onClose={closeEditor} />
        </EditorSheet>
      )}
    </div>
  );
}

// แผนผังสนาม (migration …002900): the owner places courts / tables / rooms on a grid; the customer
// then picks from the map. Pick one from the list, tap a free cell to put it there, make it wider or
// taller, or take it off. Nothing is placed = the customer sees the usual list.
function LayoutEditor({ slug, catalog, onSaved }) {
  const readOnly = useContext(ReadOnly);
  const active = useMemo(() => catalog.resources.filter((r) => r.active), [catalog]);
  const initial = useMemo(() => Object.fromEntries(active.map((r) => [r.id, r.layout ?? null])), [active]);
  const [spots, setSpots] = useState(initial);
  const [picked, setPicked] = useState(null);
  const [error, setError] = useState("");
  const used = gridSize(active.map((r) => ({ layout: spots[r.id] })));
  const [size, setSize] = useState(() => ({ rows: Math.max(used.rows, 2), cols: Math.max(used.cols, 4) }));
  const save = useSave();
  useEffect(() => setSpots(initial), [initial]);

  const dirty = active.some((r) => JSON.stringify(spots[r.id]) !== JSON.stringify(initial[r.id]));
  const items = (next) => active.map((r) => ({ id: r.id, name: r.name, layout: next[r.id] }));
  const nameOf = (id) => active.find((r) => r.id === id)?.name ?? "";

  function put(id, layout) {
    const next = { ...spots, [id]: layout };
    if (layout && (layout.row + layout.h - 1 > size.rows || layout.col + layout.w - 1 > size.cols)) return setError("เกินขอบผัง — เพิ่มแถว/คอลัมน์ก่อน");
    const clash = layoutOverlap(items(next));
    if (clash) return setError(`${clash[0].name} กับ ${clash[1].name} ทับกัน`);
    setError("");
    setSpots(next);
  }

  function tapCell(row, col) {
    if (readOnly) return;
    if (!picked) return setError("เลือกชื่อด้านบนก่อน แล้วแตะช่องว่างเพื่อวาง");
    const now = spots[picked];
    put(picked, { row, col, w: now?.w ?? 1, h: now?.h ?? 1 });
  }

  function resize(dw, dh) {
    const now = spots[picked];
    if (!now) return;
    const w = Math.min(Math.max(now.w + dw, 1), MAX_SPAN);
    const h = Math.min(Math.max(now.h + dh, 1), MAX_SPAN);
    put(picked, { ...now, w, h });
  }

  function grow(dr, dc) {
    const rows = Math.min(Math.max(size.rows + dr, Math.max(used.rows, 1)), LAYOUT_MAX);
    const cols = Math.min(Math.max(size.cols + dc, Math.max(used.cols, 1)), LAYOUT_MAX);
    setSize({ rows, cols });
  }

  async function submit() {
    const ok = await save.run(() => api("PUT", shopPath(slug, "/resources/layout"), { items: active.map((r) => ({ id: r.id, layout: spots[r.id] })) }), "บันทึกผังแล้ว");
    if (ok) onSaved();
  }

  const covered = new Set();
  for (const r of active) {
    const s = spots[r.id];
    if (s) for (let y = s.row; y < s.row + s.h; y++) for (let x = s.col; x < s.col + s.w; x++) covered.add(`${y}:${x}`);
  }
  const cells = [];
  for (let y = 1; y <= size.rows; y++) for (let x = 1; x <= size.cols; x++) if (!covered.has(`${y}:${x}`)) cells.push([y, x]);
  const current = picked ? spots[picked] : null;

  return (
    <section className="ad-card ad-layout">
      <div className="ad-row ad-wrap ad-between">
        <h2>แผนผังที่ลูกค้าเห็น (ไม่บังคับ)</h2>
        <span className="ad-muted">{active.filter((r) => spots[r.id]).length}/{active.length} อยู่บนผัง</span>
      </div>
      <p className="ad-muted">เหมาะกับสนาม โต๊ะ ห้อง — ลูกค้าเห็นตำแหน่งจริงและแตะเลือกที่ว่างจากผัง (ต้องวางอย่างน้อย 2 รายการ) · ไม่วางเลย = ลูกค้าเห็นเป็นรายการเหมือนเดิม</p>
      {!readOnly && (
        <div className="ad-layout-chips" role="group" aria-label="เลือกรายการที่จะวาง">
          {active.map((r) => (
            <button key={r.id} type="button" className="ad-chip" aria-pressed={picked === r.id} data-placed={Boolean(spots[r.id]) || undefined} onClick={() => { setPicked(picked === r.id ? null : r.id); setError(""); }}>
              {spots[r.id] ? "✓ " : ""}{r.name}
            </button>
          ))}
        </div>
      )}
      <div className="ad-layout-grid" style={{ gridTemplateColumns: `repeat(${size.cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${size.rows}, 56px)` }}>
        {cells.map(([y, x]) => (
          <button key={`${y}:${x}`} type="button" className="ad-layout-cell" style={{ gridRow: y, gridColumn: x }} disabled={readOnly}
            aria-label={`ช่อง แถว ${y} คอลัมน์ ${x}${picked ? ` — วาง ${nameOf(picked)} ที่นี่` : ""}`} onClick={() => tapCell(y, x)}>
            {picked && !readOnly ? "+" : ""}
          </button>
        ))}
        {active.filter((r) => spots[r.id]).map((r) => {
          const s = spots[r.id];
          return (
            <button key={r.id} type="button" className="ad-layout-spot" data-picked={picked === r.id || undefined} disabled={readOnly}
              style={{ gridRow: `${s.row} / span ${s.h}`, gridColumn: `${s.col} / span ${s.w}` }} onClick={() => { setPicked(r.id); setError(""); }}>
              {r.name}
            </button>
          );
        })}
      </div>
      {!readOnly && (
        <div className="ad-row ad-wrap">
          <span className="ad-muted">ขนาดผัง {size.rows} × {size.cols}</span>
          <button type="button" className="ad-secondary" onClick={() => grow(1, 0)} disabled={size.rows >= LAYOUT_MAX}>+ แถว</button>
          <button type="button" className="ad-secondary" onClick={() => grow(-1, 0)}>− แถว</button>
          <button type="button" className="ad-secondary" onClick={() => grow(0, 1)} disabled={size.cols >= LAYOUT_MAX}>+ คอลัมน์</button>
          <button type="button" className="ad-secondary" onClick={() => grow(0, -1)}>− คอลัมน์</button>
        </div>
      )}
      {current && !readOnly && (
        <div className="ad-row ad-wrap ad-layout-picked">
          <strong>{nameOf(picked)}</strong>
          <span className="ad-muted">กว้าง {current.w}</span>
          <button type="button" className="ad-secondary ad-icon-btn" aria-label="แคบลง" onClick={() => resize(-1, 0)}>−</button>
          <button type="button" className="ad-secondary ad-icon-btn" aria-label="กว้างขึ้น" onClick={() => resize(1, 0)}>+</button>
          <span className="ad-muted">สูง {current.h}</span>
          <button type="button" className="ad-secondary ad-icon-btn" aria-label="เตี้ยลง" onClick={() => resize(0, -1)}>−</button>
          <button type="button" className="ad-secondary ad-icon-btn" aria-label="สูงขึ้น" onClick={() => resize(0, 1)}>+</button>
          <button type="button" className="ad-link" onClick={() => put(picked, null)}>เอาออกจากผัง</button>
        </div>
      )}
      {error && <p className="ad-error" role="alert">{error}</p>}
      <Status save={save} />
      {!readOnly && (
        <div className="ad-row">
          <button type="button" className="ad-primary" disabled={!dirty || save.busy} onClick={submit}>บันทึกผัง</button>
          {dirty && <button type="button" className="ad-link" onClick={() => { setSpots(initial); setError(""); }}>ยกเลิกการแก้</button>}
        </div>
      )}
    </section>
  );
}

function ResourceEditor({ slug, catalog, initial, onSaved, onClose }) {
  const [r, setR] = useState(initial);
  const save = useSave();
  const set = (patch) => setR((x) => ({ ...x, ...patch }));
  const setDay = (d, patch) => set({ schedule: r.schedule.map((s) => (s.dayOfWeek === d ? { ...s, ...patch } : s)) });
  const shopHours = catalog.hours;

  function dayMode(s) {
    return !s.custom ? "shop" : s.isWorking ? "custom" : "off";
  }
  function changeDayMode(d, mode) {
    const h = shopHours[d];
    if (mode === "shop") setDay(d, { custom: false, isWorking: true });
    if (mode === "off") setDay(d, { custom: true, isWorking: false });
    if (mode === "custom") setDay(d, { custom: true, isWorking: true, start: h.open, end: h.close });
  }

  async function submit(event) {
    event.preventDefault();
    const body = { ...r, capacity: toInt(r.capacity) ?? 1, sortOrder: toInt(r.sortOrder) ?? 0 };
    const ok = await save.run(() => (r.id ? api("PUT", shopPath(slug, `/resources/${r.id}`), body) : api("POST", shopPath(slug, "/resources"), body)));
    if (ok) onSaved();
  }

  async function remove() {
    if (!window.confirm(`ลบ “${r.name}”? ถ้ามีการจองแล้วจะปิดไว้แทนการลบ`)) return;
    const ok = await save.run(async () => {
      const result = await api("DELETE", shopPath(slug, `/resources/${r.id}`));
      if (result.archived) window.alert("มีการจองแล้ว จึงปิดไว้แทนการลบ");
    });
    if (ok) onSaved();
  }

  return (
    <div className="ad-stack">
      <form className="ad-card" onSubmit={submit}>
        <div className="ad-row ad-between">
          <h2>{r.id ? `แก้ ${initial.name}` : "เพิ่มใหม่"}</h2>
          <button type="button" className="ad-link" onClick={onClose}>ปิด</button>
        </div>
        <Locked>
        <div className="ad-grid">
          <label className="ad-field">ชื่อ<input required value={r.name} onChange={(e) => set({ name: e.target.value })} placeholder="ช่างแนน / สนาม 1" /></label>
          <label className="ad-field">
            ชนิด
            <KindPicker value={r.kind} onChange={(kind) => set({ kind })} catalog={catalog} />
          </label>
          <label className="ad-field">ความจุ (คนพร้อมกัน)<input type="number" min={1} value={r.capacity} onChange={(e) => set({ capacity: e.target.value })} /></label>
          <label className="ad-field">ลำดับที่แสดง<input type="number" value={r.sortOrder} onChange={(e) => set({ sortOrder: e.target.value })} /></label>
        </div>
        <MediaEditor slug={slug} disabled={save.busy} label="ภาพช่าง / สนาม / ห้อง" value={r.media ?? []} onChange={(media) => set({ media })} />

        <div className="ad-field">
          วันและเวลาทำงาน
          <table className="ad-table">
            <tbody>
              {r.schedule.map((s) => (
                <tr key={s.dayOfWeek}>
                  <td>{DAYS[s.dayOfWeek]}</td>
                  <td>
                    <select value={dayMode(s)} onChange={(e) => changeDayMode(s.dayOfWeek, e.target.value)} aria-label={`วัน${DAYS[s.dayOfWeek]}`}>
                      <option value="shop">ตามเวลาร้าน{shopHours[s.dayOfWeek].isOpen ? ` (${shopHours[s.dayOfWeek].open}–${shopHours[s.dayOfWeek].close})` : " (ร้านปิด)"}</option>
                      <option value="custom">กำหนดเวลาเอง</option>
                      <option value="off">หยุด</option>
                    </select>
                  </td>
                  <td>
                    {dayMode(s) === "custom" && (
                      <span className="ad-inline">
                        <TimeInput required value={s.start ?? ""} onChange={(start) => setDay(s.dayOfWeek, { start })} aria-label="เริ่มงาน" />–
                        <TimeInput required value={s.end ?? ""} onChange={(end) => setDay(s.dayOfWeek, { end })} aria-label="เลิกงาน" />
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="ad-field">
          ทำบริการไหนได้บ้าง
          {catalog.offerings.length === 0 && <span className="ad-muted">ยังไม่มีบริการ</span>}
          <div className="ad-checks">
            {catalog.offerings.map((o) => (
              <label key={o.id}>
                <input
                  type="checkbox"
                  checked={r.offeringIds.includes(o.id)}
                  onChange={(e) => set({ offeringIds: e.target.checked ? [...r.offeringIds, o.id] : r.offeringIds.filter((x) => x !== o.id) })}
                />
                {o.name}{!o.active && " (ปิดอยู่)"}
              </label>
            ))}
          </div>
        </div>
        <label className="ad-check"><input type="checkbox" checked={r.active} onChange={(e) => set({ active: e.target.checked })} />เปิดรับจอง</label>
        <Status save={save} />
        <div className="ad-row">
          <button className="ad-primary" disabled={save.busy}>บันทึก</button>
          {r.id && <button type="button" className="ad-danger" onClick={remove} disabled={save.busy}>ลบ</button>}
        </div>
        </Locked>
      </form>
      {r.id && (
        <DaysOff
          title={`วันลา / หยุด ของ ${initial.name}`}
          items={catalog.timeOff.filter((t) => t.resourceId === r.id)}
          add={(body) => api("POST", shopPath(slug, "/time-off"), { ...body, resourceId: r.id })}
          remove={(id) => api("DELETE", shopPath(slug, `/time-off/${id}`))}
          onSaved={onSaved}
        />
      )}
    </div>
  );
}

// ---------- shop, hours and closures ----------

function DaysOff({ title, items, add, remove, onSaved }) {
  const [form, setForm] = useState({ date: today(), isFullDay: true, start: "12:00", end: "13:00", reason: "" });
  const save = useSave();
  return (
    <section className="ad-card">
      <h2>{title}</h2>
      <Locked>
      {items.length === 0 && <p className="ad-muted">ไม่มี</p>}
      <ul className="ad-list">
        {items.map((t) => (
          <li key={t.id} className="ad-row ad-between">
            <span>
              {new Intl.DateTimeFormat("th-TH", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${t.date}T00:00:00Z`))}
              {" · "}{t.isFullDay ? "ทั้งวัน" : `${t.start}–${t.end}`}{t.reason ? ` · ${t.reason}` : ""}
            </span>
            <button type="button" className="ad-link" onClick={async () => (await save.run(() => remove(t.id), "ลบแล้ว")) && onSaved()}>ลบ</button>
          </li>
        ))}
      </ul>
      <form
        className="ad-row ad-wrap"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await save.run(() => add(form), "เพิ่มแล้ว")) onSaved();
        }}
      >
        <DateInput required min={today()} value={form.date} onChange={(date) => setForm({ ...form, date })} aria-label="วันที่" />
        <select value={form.isFullDay ? "full" : "part"} onChange={(e) => setForm({ ...form, isFullDay: e.target.value === "full" })} aria-label="ช่วง">
          <option value="full">ทั้งวัน</option>
          <option value="part">บางช่วง</option>
        </select>
        {!form.isFullDay && (
          <span className="ad-inline">
            <TimeInput required value={form.start} onChange={(start) => setForm({ ...form, start })} aria-label="ตั้งแต่" />–
            <TimeInput required value={form.end} onChange={(end) => setForm({ ...form, end })} aria-label="ถึง" />
          </span>
        )}
        <input placeholder="เหตุผล (ไม่บังคับ)" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} aria-label="เหตุผล" />
        <button className="ad-secondary" disabled={save.busy}>เพิ่ม</button>
      </form>
      <Status save={save} />
      </Locked>
    </section>
  );
}

function HoursTab({ slug, catalog, onSaved }) {
  const initial = useMemo(() => ({ name: catalog.shop.name, kind: catalog.shop.kind, media: catalog.shop.media ?? [], amenities: catalog.shop.amenities ?? [], about: catalog.shop.about ?? "", address: catalog.shop.address ?? "", mapUrl: catalog.shop.mapUrl ?? "", settings: catalog.settings, hours: catalog.hours }), [catalog]);
  const [form, setForm] = useState(initial);
  useEffect(() => setForm(initial), [initial]);
  const save = useSave();
  const setSetting = (key, value) => setForm((f) => ({ ...f, settings: { ...f.settings, [key]: value } }));
  const setDay = (d, patch) => setForm((f) => ({ ...f, hours: f.hours.map((h) => (h.dayOfWeek === d ? { ...h, ...patch } : h)) }));
  // one day's times on every day; days marked closed stay closed
  const copyHours = (from) => setForm((f) => ({ ...f, hours: f.hours.map((h) => ({ ...h, open: from.open, close: from.close })) }));

  async function submit(event) {
    event.preventDefault();
    // numbers typed into the form go back as numbers; the deposit's mode and bank details stay text
    const numeric = ["minLeadMinutes", "slotIntervalMinutes", "maxAdvanceDays", "holdMinutes", "customerChangeCutoffHours", "depositValue", "documentRetentionDays"];
    const settings = Object.fromEntries(Object.entries(form.settings).map(([k, v]) => [k, numeric.includes(k) ? toInt(v) : v]));
    if (await save.run(() => api("PUT", shopPath(slug), { ...form, settings }))) onSaved();
  }

  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const sections = [
    ["set-shop", "ข้อมูลร้าน"],
    ["set-place", "ที่ตั้ง"],
    ["set-hours", "เวลาทำการ"],
    ["set-rules", "กติกาการจอง"],
    ["set-deposit", "มัดจำ"],
    ["set-more", "แจ้งเตือน · เอกสาร"],
    ["set-closures", "วันหยุดร้าน"]
  ];
  // the tabs live in the URL hash, so the section menu scrolls instead of linking
  const jump = (id) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <div className="ad-settings">
      <nav className="ad-settings-nav" aria-label="หมวดการตั้งค่า">
        {sections.map(([id, label]) => <button key={id} type="button" onClick={() => jump(id)}>{label}</button>)}
      </nav>
      <div className="ad-stack">
        <form className="ad-stack" onSubmit={submit}>
          <Locked>
          <section className="ad-card" id="set-shop">
            <div className="ad-card-head"><h2>ข้อมูลร้าน</h2><p className="ad-muted">ชื่อ รูป และคำแนะนำร้านที่ลูกค้าเห็นในหน้าจอง</p></div>
            <div className="ad-grid">
              <label className="ad-field">ชื่อร้าน<input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
              <label className="ad-field">
                ประเภท
                <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                  {Object.entries(SHOP_KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </label>
            </div>
            <MediaEditor slug={slug} disabled={save.busy} label="ภาพร้าน" value={form.media} onChange={(media) => setForm((f) => ({ ...f, media }))} />
            <label className="ad-field">
              เกี่ยวกับร้าน (ไม่บังคับ · ลูกค้าเห็นในหน้าจอง)
              <textarea rows={3} maxLength={1000} value={form.about} placeholder="เช่น สนามหญ้าเทียมมาตรฐาน 7 คน เปิดถึงเที่ยงคืน ใกล้ BTS" onChange={(e) => setForm({ ...form, about: e.target.value })} />
            </label>
          </section>
          <section className="ad-card" id="set-place">
            <div className="ad-card-head"><h2>ที่ตั้งและสิ่งอำนวยความสะดวก</h2></div>
            <label className="ad-field">
              ที่อยู่ร้าน (ลูกค้าเห็นในหน้าจอง และใช้กับปุ่ม “นำทางไปร้าน”)
              <textarea rows={2} maxLength={300} value={form.address} placeholder="เช่น 99/9 ซ.สุขุมวิท 77 แขวงอ่อนนุช เขตสวนหลวง กรุงเทพฯ" onChange={(e) => setForm({ ...form, address: e.target.value })} />
            </label>
            <label className="ad-field">
              ลิงก์แผนที่ (ไม่บังคับ · แม่นกว่าที่อยู่)
              <input type="url" inputMode="url" maxLength={500} value={form.mapUrl} placeholder="https://maps.app.goo.gl/…" onChange={(e) => setForm({ ...form, mapUrl: e.target.value })} />
              <span className="ad-muted">เปิด Google Maps → ค้นหาร้าน → แชร์ → คัดลอกลิงก์ แล้ววางที่นี่ · ไม่ใส่ ปุ่มนำทางจะค้นหาจากที่อยู่</span>
            </label>
            <div className="ad-field">
              สิ่งอำนวยความสะดวก (ลูกค้าเห็นเป็นไอคอนในหน้าจอง)
              <div className="ad-checks ad-amenities">
                {AMENITIES.map((a) => (
                  <label key={a.code}>
                    <input
                      type="checkbox"
                      checked={form.amenities.includes(a.code)}
                      onChange={(e) => setForm((f) => ({ ...f, amenities: e.target.checked ? [...f.amenities, a.code] : f.amenities.filter((c) => c !== a.code) }))}
                    />
                    <span aria-hidden="true">{a.icon}</span> {a.label}
                  </label>
                ))}
              </div>
            </div>
          </section>
          <section className="ad-card" id="set-hours">
            <div className="ad-card-head"><h2>เวลาทำการ</h2><p className="ad-muted">ติ๊ก “เปิด” วันที่ร้านเปิด · “ใช้กับทุกวัน” คัดลอกเวลาไปวันอื่น</p></div>
            <table className="ad-table">
              <tbody>
                {form.hours.map((h) => (
                  <tr key={h.dayOfWeek}>
                    <td>{DAYS[h.dayOfWeek]}</td>
                    <td><label className="ad-check"><input type="checkbox" checked={h.isOpen} onChange={(e) => setDay(h.dayOfWeek, { isOpen: e.target.checked })} />เปิด</label></td>
                    <td>
                      {h.isOpen && (
                        <span className="ad-inline">
                          <TimeInput required value={h.open} onChange={(open) => setDay(h.dayOfWeek, { open })} aria-label={`เปิดวัน${DAYS[h.dayOfWeek]}`} />–
                          <TimeInput required value={h.close} onChange={(close) => setDay(h.dayOfWeek, { close })} aria-label={`ปิดวัน${DAYS[h.dayOfWeek]}`} />
                        </span>
                      )}
                    </td>
                    <td>
                      {h.isOpen && (
                        <button type="button" className="ad-link ad-nowrap" onClick={() => copyHours(h)} title={`ใช้เวลา ${h.open}–${h.close} กับทุกวัน`}>
                          ใช้กับทุกวัน
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="ad-card" id="set-rules">
            <div className="ad-card-head"><h2>กติกาการจอง</h2></div>
            <div className="ad-grid">
              <label className="ad-field">จองล่วงหน้าอย่างน้อย (นาที)<input type="number" min={0} required value={form.settings.minLeadMinutes} onChange={(e) => setSetting("minLeadMinutes", e.target.value)} /></label>
              <label className="ad-field">เวลาเริ่มทุก ๆ (นาที)<input type="number" min={5} required value={form.settings.slotIntervalMinutes} onChange={(e) => setSetting("slotIntervalMinutes", e.target.value)} /></label>
              <label className="ad-field">เปิดให้จองล่วงหน้า (วัน)<input type="number" min={1} max={365} required value={form.settings.maxAdvanceDays} onChange={(e) => setSetting("maxAdvanceDays", e.target.value)} /></label>
            </div>
            <h3>ลูกค้าเปลี่ยนการจองเอง</h3>
            <p className="ad-muted">หลังจอง ลูกค้าได้ลิงก์ของการจองนั้น ใช้ดู เลื่อน หรือยกเลิกเองได้ตามที่ร้านอนุญาต</p>
            <div className="ad-grid">
              <label className="ad-check"><input type="checkbox" checked={form.settings.customerCanReschedule} onChange={(e) => setSetting("customerCanReschedule", e.target.checked)} />ให้ลูกค้าเลื่อนนัดเอง</label>
              <label className="ad-check"><input type="checkbox" checked={form.settings.customerCanCancel} onChange={(e) => setSetting("customerCanCancel", e.target.checked)} />ให้ลูกค้ายกเลิกเอง</label>
              <label className="ad-check"><input type="checkbox" checked={form.settings.multiService === true} onChange={(e) => setSetting("multiService", e.target.checked)} />ให้ลูกค้าจองหลายบริการในคราวเดียว (ช่างคนเดียวทำต่อกัน · เฉพาะบริการที่ช่างคนนั้นทำได้ทั้งหมด)</label>
              <label className="ad-field">
                ทำได้ถึงก่อนนัด (ชั่วโมง)
                <input type="number" min={0} max={720} required value={form.settings.customerChangeCutoffHours} onChange={(e) => setSetting("customerChangeCutoffHours", e.target.value)} />
              </label>
            </div>
          </section>
          <section className="ad-card" id="set-deposit">
            <DepositSettings settings={form.settings} setSetting={setSetting} />
          </section>
          <section className="ad-card" id="set-more">
            <div className="ad-card-head"><h2>แจ้งเตือนลูกค้าทาง LINE</h2></div>
            <p className="ad-muted">ลูกค้าที่จองผ่าน LINE ได้การ์ดยืนยันทันที และการ์ดเตือนนัด 1 วันก่อน กับ 2 ชั่วโมงก่อนถึงเวลา (ต้องเป็นเพื่อนกับ LINE OA ของ Kiwmee)</p>
            <label className="ad-check"><input type="checkbox" checked={form.settings.lineReminders !== false} onChange={(e) => setSetting("lineReminders", e.target.checked)} />ส่งการ์ดเตือนนัด</label>
            <h3>เอกสารประกอบการเช่า</h3>
            <p className="ad-muted">รูปบัตรประชาชน/ใบขับขี่ที่ลูกค้าส่งมา (เฉพาะบริการที่ติ๊ก “ขอเอกสาร”) เก็บแบบเข้ารหัส เห็นได้เฉพาะคนในร้าน และลบเองอัตโนมัติตามนี้ · ยกเลิกการจอง = ลบทันที</p>
            <label className="ad-field ad-short">
              เก็บไว้กี่วันหลังคืนของ
              <input type="number" min={1} max={365} value={form.settings.documentRetentionDays ?? 30} onChange={(e) => setSetting("documentRetentionDays", e.target.value)} />
            </label>
          </section>
          <div className="ad-savebar" data-dirty={dirty}>
            <span className="ad-savebar-note">{dirty ? "มีการแก้ไขที่ยังไม่บันทึก" : "บันทึกล่าสุดแล้ว"}</span>
            <Status save={save} />
            {dirty && <button type="button" className="ad-secondary" disabled={save.busy} onClick={() => setForm(initial)}>ยกเลิก</button>}
            <button className="ad-primary" disabled={save.busy || !dirty}>บันทึกการตั้งค่า</button>
          </div>
          </Locked>
        </form>
        <div id="set-closures">
  <DaysOff
        title="วันหยุดร้าน"
        items={catalog.closures}
        add={(body) => api("POST", shopPath(slug, "/closures"), body)}
        remove={(id) => api("DELETE", shopPath(slug, `/closures/${id}`))}
        onSaved={onSaved}
      />
        </div>
      </div>
    </div>
  );
}

// Deposit by bank transfer (migration …002200): the booking is held until the shop confirms the slip
const DEPOSIT_MODES = { none: "ไม่เก็บมัดจำ", fixed: "จำนวนเงินคงที่", percent: "เปอร์เซ็นต์ของราคา", full: "เต็มจำนวน" };

function DepositSettings({ settings, setSetting }) {
  const mode = settings.depositMode ?? "none";
  const info = settings.paymentInfo ?? {};
  const setInfo = (key, value) => setSetting("paymentInfo", { ...info, [key]: value });
  return (
    <>
      <div className="ad-card-head"><h2>มัดจำ (โอนเงิน)</h2></div>
      <p className="ad-muted">เปิดแล้ว การจองออนไลน์จะถูกกันคิวไว้ระหว่างรอลูกค้าโอนและแนบสลิป ร้านตรวจสลิปแล้วกด “ยืนยันมัดจำ” ในหน้าการจอง ยอดมัดจำจะไปอยู่ในบิล</p>
      <div className="ad-grid">
        <label className="ad-field">
          เก็บมัดจำ
          <select value={mode} onChange={(e) => setSetting("depositMode", e.target.value)}>
            {Object.entries(DEPOSIT_MODES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        {(mode === "fixed" || mode === "percent") && (
          <label className="ad-field">
            {mode === "fixed" ? "ยอดมัดจำ (บาท)" : "มัดจำกี่เปอร์เซ็นต์"}
            <input type="number" required min={1} max={mode === "percent" ? 100 : undefined} step={mode === "fixed" ? "0.01" : 1} value={settings.depositValue || ""} onChange={(e) => setSetting("depositValue", e.target.value)} />
          </label>
        )}
        {mode !== "none" && (
          <label className="ad-field">
            ลูกค้าต้องโอนภายใน (นาที)
            <input type="number" required min={5} max={1440} value={settings.holdMinutes} onChange={(e) => setSetting("holdMinutes", e.target.value)} />
          </label>
        )}
      </div>
      {mode !== "none" && (
        <div className="ad-grid">
          <label className="ad-field">ธนาคาร<input maxLength={60} placeholder="เช่น กสิกรไทย" value={info.bank ?? ""} onChange={(e) => setInfo("bank", e.target.value)} /></label>
          <label className="ad-field">เลขบัญชี<input maxLength={30} inputMode="numeric" value={info.accountNumber ?? ""} onChange={(e) => setInfo("accountNumber", e.target.value)} /></label>
          <label className="ad-field">ชื่อบัญชี<input maxLength={80} value={info.accountName ?? ""} onChange={(e) => setInfo("accountName", e.target.value)} /></label>
          <label className="ad-field">พร้อมเพย์ (ไม่บังคับ)<input maxLength={20} inputMode="numeric" placeholder="เบอร์มือถือหรือเลขบัตร" value={info.promptPay ?? ""} onChange={(e) => setInfo("promptPay", e.target.value)} /></label>
          <label className="ad-field">ข้อความถึงลูกค้า (ไม่บังคับ)<input maxLength={200} placeholder="เช่น โอนแล้วแนบสลิปในหน้านี้" value={info.note ?? ""} onChange={(e) => setInfo("note", e.target.value)} /></label>
        </div>
      )}
      {(mode === "fixed" || mode === "percent") && (
        <label className="ad-check">
          <input type="checkbox" checked={settings.depositAllowFull !== false} onChange={(e) => setSetting("depositAllowFull", e.target.checked)} />
          ให้ลูกค้าเลือกจ่ายเต็มจำนวนตอนจองได้ (แทนมัดจำ · จ่ายครบแล้วไม่ต้องจ่ายเพิ่มที่ร้าน)
        </label>
      )}
      {mode !== "none" && (
        <label className="ad-check">
          <input type="checkbox" checked={settings.slipAutoConfirm === true} onChange={(e) => setSetting("slipAutoConfirm", e.target.checked)} />
          ยืนยันมัดจำอัตโนมัติเมื่อสลิปผ่านการตรวจทุกข้อ (ยอดครบ · โอนเข้าบัญชี/พร้อมเพย์ของร้าน · โอนหลังจอง · ไม่เคยใช้สลิปนี้)
        </label>
      )}
      {mode !== "none" && <p className="ad-muted">ระบบตรวจสลิปให้อัตโนมัติเมื่อแพลตฟอร์มเปิดใช้ (ผลตรวจแสดงในหน้าการจอง) · ไม่ติ๊ก = ร้านกดยืนยันเองเหมือนเดิม · ระบบอ่านสลิปเป็นตัวช่วย ไม่ใช่ข้อมูลจากธนาคารโดยตรง</p>}
    </>
  );
}

// ---------- team (owners only) ----------

const TEAM_ROLES = { owner: "เจ้าของร้าน", staff: "พนักงาน" };

/** Who works at the shop: invite by email, change role, remove (the shop keeps one owner) */
function TeamTab({ slug, catalog = null }) {
  const [team, setTeam] = useState(null);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ email: "", role: "staff" });
  const [result, setResult] = useState(null); // the last invite: { status: "added" | "invited", email }
  const [copied, setCopied] = useState(false);
  const save = useSave(); // the invite form
  const edit = useSave(); // role changes and removals in the list

  const load = useCallback(async () => {
    try {
      setTeam(await api("GET", shopPath(slug, "/team")));
      setError("");
    } catch (e) {
      if (e.status === 401) window.location.href = "/dashboard";
      setError(e.message);
    }
  }, [slug]);

  useEffect(() => {
    load();
  }, [load]);

  async function invite(event) {
    event.preventDefault();
    let answer;
    const ok = await save.run(async () => {
      answer = await api("POST", shopPath(slug, "/team"), form);
    }, "");
    if (!ok) return;
    setResult(answer);
    setCopied(false);
    setForm({ email: "", role: form.role });
    load();
  }

  async function changeRole(member, role) {
    if (role === member.role) return;
    const text = role === "owner" ? `ให้ ${member.email} เป็นเจ้าของร้าน? จะแก้ตั้งค่าร้าน คืนเงิน และจัดการพนักงานได้` : `เปลี่ยน ${member.email} เป็นพนักงาน?`;
    if (!window.confirm(text)) return;
    setResult(null);
    if (await edit.run(() => api("PUT", shopPath(slug, `/team/members/${member.userId}`), { role }), "เปลี่ยนสิทธิ์แล้ว")) load();
  }

  async function remove(member) {
    const text = member.you ? "ออกจากร้านนี้? คุณจะไม่เห็นร้านนี้อีก" : `เอา ${member.email} ออกจากร้าน?`;
    if (!window.confirm(text)) return;
    setResult(null);
    const ok = await edit.run(() => api("DELETE", shopPath(slug, `/team/members/${member.userId}`)), "เอาออกแล้ว");
    if (ok && member.you) window.location.href = "/dashboard";
    else if (ok) load();
  }

  async function cancel(invite) {
    setResult(null);
    if (await edit.run(() => api("DELETE", shopPath(slug, `/team/invites/${invite.id}`)), "ยกเลิกคำเชิญแล้ว")) load();
  }

  const invited = result?.status === "invited" ? result.email : null;
  const message = invited
    ? `คุณได้รับเชิญให้ดูแลร้านบน Kiwmee · เข้าสู่ระบบหรือสมัครที่ ${typeof window === "undefined" ? "" : window.location.origin}/dashboard ด้วยอีเมล ${invited}`
    : "";

  async function copy() {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="ad-stack">
      <form className="ad-card" onSubmit={invite}>
        <h2>เชิญเข้าร้าน</h2>
        <p className="ad-muted">
          พนักงาน: ดูภาพรวม จัดการการจอง ขายหน้าร้าน และปิดบิล · เจ้าของร้าน: ทำได้ทุกอย่าง รวมถึงตั้งค่าร้าน คืนเงิน และจัดการพนักงาน
        </p>
        <div className="ad-grid">
          <label className="ad-field">
            อีเมล
            <input type="email" required autoComplete="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </label>
          <label className="ad-field">
            สิทธิ์
            <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              {Object.entries(TEAM_ROLES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
        </div>
        <Status save={save} />
        {catalog && planRoom(catalog, "members", catalog.plan?.used?.people ?? 0).full && (
          <PlanLock compact>แพ็กเกจ{catalog.plan.name}มีบัญชีได้ {catalog.plan.limits.members} คน (รวมคำเชิญที่ยังไม่ตอบ) · อัปเกรดเพื่อเพิ่มคน</PlanLock>
        )}
        <div className="ad-row">
          <button className="ad-primary" disabled={save.busy}>เชิญ</button>
        </div>
        {result?.status === "added" && <p className="ad-ok" role="status">เพิ่ม {result.email} เข้าร้านแล้ว · เขาเห็นร้านนี้ตอนเปิด /dashboard ครั้งถัดไป</p>}
        {invited && (
          <div className="ad-notice" role="status">
            <p>
              ยังไม่มีบัญชีของ {invited} · ระบบยังไม่ส่งอีเมลให้ ส่งข้อความนี้ให้เขาทาง LINE หรือแชท พอเขาสมัครหรือเข้าสู่ระบบด้วยอีเมลนี้ (และยืนยันอีเมลแล้ว) จะเห็นร้านนี้ทันที
            </p>
            <p className="ad-muted">{message}</p>
            <button type="button" className="ad-secondary" onClick={copy}>{copied ? "คัดลอกแล้ว" : "คัดลอกข้อความ"}</button>
          </div>
        )}
      </form>

      <section className="ad-card">
        <h2>คนในร้าน</h2>
        <Status save={edit} />
        {error && <p className="ad-error">{error}</p>}
        {!team && !error && <p className="ad-muted">กำลังโหลด…</p>}
        <ul className="ad-list">
          {(team?.members ?? []).map((m) => (
            <li key={m.userId} className="ad-list-item ad-row ad-wrap ad-between">
              <div>
                <strong>{m.email ?? "(ไม่มีอีเมล)"}</strong>
                {m.you && <span className="ad-muted"> (คุณ)</span>}
                {m.brandOwner && <span className="ad-status" data-tone="info">เจ้าของแบรนด์</span>}
              </div>
              <div className="ad-row ad-wrap">
                <select value={m.role} disabled={edit.busy} onChange={(e) => changeRole(m, e.target.value)} aria-label={`สิทธิ์ของ ${m.email ?? "สมาชิก"}`}>
                  {Object.entries(TEAM_ROLES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
                <button type="button" className="ad-link" disabled={edit.busy} onClick={() => remove(m)}>{m.you ? "ออกจากร้าน" : "เอาออก"}</button>
              </div>
            </li>
          ))}
        </ul>
        {team?.paused?.length > 0 && (
        <section className="ad-card">
          <h2>พักตามแพ็กเกจ</h2>
          <p className="ad-muted">แพ็กเกจ{catalog?.plan?.name ?? ""}มีบัญชีได้ไม่ครบทุกคน — คนเหล่านี้เข้าแดชบอร์ดไม่ได้ชั่วคราว ข้อมูลยังอยู่ครบและจะกลับมาเองเมื่ออัปเกรดแพ็กเกจหรือมีที่ว่าง</p>
          {team.paused.map((m) => (
            <div key={m.userId} className="ad-row ad-wrap">
              <strong>{m.email ?? m.userId}</strong>
              <span className="ad-status" data-tone="warn">🔒 พักตามแพ็กเกจ</span>
            </div>
          ))}
        </section>
      )}

      {team?.invites.length > 0 && (
          <>
            <h3>รอเข้าร่วม</h3>
            <ul className="ad-list">
              {team.invites.map((i) => (
                <li key={i.id} className="ad-list-item ad-row ad-wrap ad-between">
                  <div>
                    <strong>{i.email}</strong>
                    <span className="ad-muted"> · {TEAM_ROLES[i.role]} · เชิญเมื่อ {longDate(i.createdAt.slice(0, 10))}</span>
                  </div>
                  <button type="button" className="ad-link" disabled={edit.busy} onClick={() => cancel(i)}>ยกเลิกคำเชิญ</button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </div>
  );
}

// ---------- activity (members): what customers did, unread until opened ----------

const ACTIVITY_KIND = {
  created: "จองใหม่",
  rescheduled: "เลื่อนนัด",
  cancelled: "ยกเลิก",
  status: "เปลี่ยนสถานะ"
};
const ACTIVITY_ACTOR = { customer: "ลูกค้า", shop: "ร้าน", system: "ระบบ" };
const shortDate = (date) =>
  new Intl.DateTimeFormat("th-TH", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T00:00:00Z`));

/** The shop's recent booking activity, checked every 30 seconds while the page is open */
function useActivity(slug, enabled) {
  const [data, setData] = useState(null);
  const load = useCallback(async () => {
    try {
      setData(await api("GET", shopPath(slug, "/activity?limit=20")));
    } catch (e) {
      if (e.status === 401) window.location.href = "/dashboard";
    }
  }, [slug]);
  useEffect(() => {
    if (!enabled) return undefined;
    load();
    const timer = setInterval(() => document.visibilityState === "visible" && load(), 30000);
    return () => clearInterval(timer);
  }, [enabled, load]);
  // "(2) ร้าน…" in the browser tab, so the front desk notices from another tab
  useEffect(() => {
    if (!enabled) return undefined;
    const base = document.title.replace(/^\(\d+\) /, "");
    document.title = data?.unread ? `(${data.unread}) ${base}` : base;
    return () => {
      document.title = document.title.replace(/^\(\d+\) /, "");
    };
  }, [enabled, data?.unread]);
  const markSeen = useCallback(async () => {
    try {
      await api("POST", shopPath(slug, "/activity/seen"));
      await load();
    } catch {
      // the badge stays; the next check tries again
    }
  }, [slug, load]);
  return { data, load, markSeen };
}

function activityText(e) {
  if (e.kind === "rescheduled") return `${e.from ? `${shortDate(e.from.date)} ${e.from.time}` : ""} → ${shortDate(e.date)} ${e.time}`;
  if (e.kind === "status") {
    if (e.status === "expired") return "หมดเวลารอชำระเงิน";
    if (e.status === "pending") return "ส่งสลิปมัดจำแล้ว รอร้านตรวจ";
    if (e.status === "confirmed") return "ยืนยันมัดจำแล้ว";
    return STATUS[e.status]?.[0] ?? e.status;
  }
  return `${shortDate(e.date)} ${e.time}`;
}

/** The bell: unread count, and a panel of recent changes; opening it marks them seen */
function ActivityBell({ activity, onPick }) {
  const [open, setOpen] = useState(false);
  const [fresh, setFresh] = useState(() => new Set()); // what was unread when the panel opened stays highlighted
  const unread = activity.data?.unread ?? 0;
  const events = activity.data?.events ?? [];

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next) setFresh(new Set(events.filter((e) => e.unread).map((e) => e.id)));
    if (next && unread > 0) activity.markSeen();
  }

  return (
    <div className="ad-activity">
      <button type="button" className="ad-activity-button" aria-expanded={open} onClick={toggle} aria-label={unread ? `ความเคลื่อนไหว ${unread} รายการใหม่` : "ความเคลื่อนไหว"}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        <span>ความเคลื่อนไหว</span>
        {unread > 0 && <span className="ad-activity-count">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div className="ad-activity-panel" role="dialog" aria-label="ความเคลื่อนไหวล่าสุด">
          <div className="ad-row ad-between">
            <strong>ความเคลื่อนไหวล่าสุด</strong>
            <button type="button" className="ad-link" onClick={() => setOpen(false)}>ปิด</button>
          </div>
          {!activity.data && <p className="ad-muted">กำลังโหลด…</p>}
          {activity.data && events.length === 0 && <p className="ad-muted">ยังไม่มีความเคลื่อนไหว</p>}
          <ul className="ad-activity-list">
            {events.map((e) => (
              <li key={e.id} data-unread={e.unread || fresh.has(e.id)} data-kind={e.kind}>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onPick(e);
                  }}
                >
                  <span className="ad-activity-line">
                    <b>{ACTIVITY_KIND[e.kind]}</b> · {e.customerName}
                    <span className="ad-muted"> โดย{ACTIVITY_ACTOR[e.actor]}</span>
                  </span>
                  <span className="ad-muted">{e.offering} · {activityText(e)}</span>
                  {e.reason && e.kind === "cancelled" && <span className="ad-muted">{e.reason}</span>}
                  <span className="ad-activity-at">{shortDate(e.at.date)} {e.at.time}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
