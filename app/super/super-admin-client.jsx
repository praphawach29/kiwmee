"use client";

// /super: platform admins. Sidebar navigation + section switching (client-side).
// Sign-in is the same session as /dashboard. Secrets are write-only.

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../dashboard/api.mjs";
import CatalogSection from "./catalog-section";

const SOURCE = { database: "ตั้งไว้ที่นี่", environment: "ใช้ค่าจากเซิร์ฟเวอร์ (env)", none: "ยังไม่ได้ตั้ง" };
const configured = (setting) => ["database", "environment"].includes(setting?.source);
const TONE = { database: "ok", environment: "info", none: "warn" };

// why a top-up was not credited automatically (src/v2/wallet.js: judgeTopup)
const TOPUP_REASON = {
  AMOUNT_LOW: "ยอดโอนน้อยกว่าที่ขอ",
  AMOUNT_HIGH: "ยอดโอนเกิน 20,000 บาท",
  RECEIVER_MISMATCH: "บัญชีผู้รับไม่ใช่ของ Kiwmee",
  RECEIVER_UNKNOWN: "ตรวจบัญชีผู้รับไม่ได้",
  DUPLICATE: "สลิปซ้ำ",
  TOO_OLD: "สลิปเก่ากว่า 7 วัน",
  IN_FUTURE: "เวลาบนสลิปอยู่ในอนาคต",
  UNREADABLE: "อ่านสลิปไม่ได้"
};

const NAV = [
  { group: "ภาพรวม", items: [{ id: "dash", icon: "▦", label: "แดชบอร์ด" }] },
  { group: "ลูกค้า", items: [
    { id: "brands", icon: "◈", label: "แบรนด์และแพ็กเกจ" },
    { id: "shops", icon: "⌂", label: "ร้านและสาขา" },
  ]},
  { group: "การเงิน", items: [
    { id: "topups", icon: "฿", label: "สลิปรอเติมเงิน" },
    { id: "services", icon: "🛠", label: "งานตั้งค่าร้านให้" },
    { id: "revenue", icon: "฿", label: "รายงานรายได้" },
  ]},
  { group: "ระบบ", items: [
    { id: "settings", icon: "⚙", label: "การตั้งค่า", children: [
      { id: "line", label: "การเชื่อมต่อ LINE" },
      { id: "billing", label: "บัญชีรับเงิน" },
      { id: "security", label: "ความปลอดภัยและกุญแจ" },
    ]},
    { id: "admins", icon: "☺", label: "ผู้ดูแลแพลตฟอร์ม" },
  ]},
];

export default function SuperAdmin() {
  const [user, setUser] = useState(undefined);
  const [data, setData] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [stats, setStats] = useState(null);
  const [brandFilter, setBrandFilter] = useState("");
  const [error, setError] = useState("");
  const [page, setPage] = useState("dash");
  const [openGroup, setOpenGroup] = useState("settings");
  const [drawer, setDrawer] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const menuButton = useRef(null);
  const sidebar = useRef(null);
  const content = useRef(null);

  const load = useCallback(async () => {
    try {
      setData(await api("GET", "/api/super/settings"));
      setError("");
      return true;
    } catch (e) {
      setDrawer(false);
      setData(null);
      setError(e.status === 403 ? "บัญชีนี้ไม่ใช่ผู้ดูแลแพลตฟอร์ม" : e.message);
      return false;
    }
  }, []);

  const loadCatalog = useCallback(async () => {
    setCatalog(null);
    try { setCatalog(await api("GET", "/api/super/catalog")); }
    catch (e) {
      setCatalog({ error: e.message });
      if (e.status === 403 || e.status === 401) {
        setData(null);
        setError(e.status === 403 ? "บัญชีนี้ไม่ใช่ผู้ดูแลแพลตฟอร์ม" : "กรุณาเข้าสู่ระบบอีกครั้ง");
      }
    }
  }, []);

  const loadStats = useCallback(async () => {
    try { setStats(await api("GET", "/api/super/stats")); }
    catch { /* non-critical — dashboard still works without it */ }
  }, []);

  useEffect(() => {
    (async () => {
      const session = await api("GET", "/api/dashboard/session").catch(() => ({ user: null }));
      setUser(session.user ?? null);
      if (session.user && await load()) {
        await Promise.all([loadCatalog(), loadStats()]);
      }
    })();
  }, [load, loadCatalog, loadStats]);

  useEffect(() => {
    if (!drawer) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    sidebar.current?.querySelector("button")?.focus();
    const close = () => { setDrawer(false); menuButton.current?.focus(); };
    function keydown(event) {
      if (event.key === "Escape") { event.preventDefault(); close(); }
      if (event.key !== "Tab") return;
      const items = Array.from(sidebar.current?.querySelectorAll('a[href], button:not(:disabled)') || []);
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
    const media = window.matchMedia("(max-width: 900px)");
    const resize = () => { if (!media.matches) { setDrawer(false); content.current?.focus(); } };
    document.addEventListener("keydown", keydown);
    media.addEventListener("change", resize);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", keydown);
      media.removeEventListener("change", resize);
    };
  }, [drawer]);

  function parentOf(id) {
    return NAV.flatMap((g) => g.items).find((item) => item.children?.some((child) => child.id === id))?.id;
  }
  function go(id) {
    setPage(id);
    if (parentOf(id)) setOpenGroup(parentOf(id));
    setDrawer(false);
    content.current?.scrollTo(0, 0);
    content.current?.focus();
  }
  function closeDrawer() { setDrawer(false); menuButton.current?.focus(); }
  async function signOut() {
    setSigningOut(true); setLogoutError("");
    try {
      await api("DELETE", "/api/dashboard/session");
      setUser(null); setData(null); setCatalog(null); setDrawer(false);
    } catch (e) { setLogoutError(e.message); }
    finally { setSigningOut(false); }
  }

  if (user === undefined) return <main className="ad-shell ad-narrow"><p role="status" className="ad-muted">กำลังโหลด…</p></main>;
  if (user === null) return (
    <main className="ad-shell ad-narrow"><section className="ad-card">
      <p>กรุณาเข้าสู่ระบบก่อน</p>
      <p className="ad-muted"><a className="ad-link" href="/dashboard">เข้าสู่ระบบที่หน้าจัดการร้าน</a> แล้วกลับมาที่หน้านี้</p>
    </section></main>
  );
  if (!data || error) return (
    <main className="ad-shell ad-narrow"><section className="ad-card">
      {error ? <><p role="alert" className="ad-error">{error}</p><button className="super-btn" onClick={async () => { if (await load()) await loadCatalog(); }}>ลองใหม่</button></> : <p role="status">กำลังตรวจสอบสิทธิ์…</p>}
      <p><a className="ad-link" href="/dashboard">กลับหน้าจัดการร้าน</a></p>
      <button className="super-link" disabled={signingOut} onClick={signOut}>ออกจากระบบ</button>
      {logoutError && <p role="alert" className="ad-error">{logoutError}</p>}
    </section></main>
  );

  const missing = data.settings.filter((setting) => !configured(setting)).length;
  const sectionGroup = NAV.find((group) => group.items.some((item) => item.id === page || item.children?.some((child) => child.id === page)))?.group;
  return (
    <div className="super-layout">
      <a className="super-skip" href="#super-content">ข้ามไปเนื้อหา</a>
      {drawer && <button className="super-backdrop" aria-label="ปิดเมนู" tabIndex={-1} onClick={closeDrawer} />}
      <aside id="super-navigation" ref={sidebar} className={"super-side" + (drawer ? " is-open" : "")} role={drawer ? "dialog" : undefined} aria-modal={drawer ? true : undefined} aria-label="เมนูผู้ดูแลแพลตฟอร์ม">
        <button className="super-drawer-close" onClick={closeDrawer} aria-label="ปิดเมนู">✕</button>
        <a href="/" className="super-brand" aria-label="Kiwmee หน้าแรก"><img src="/brand/kiwmee-logo.svg" alt="kiwmee" width="128" height="40" /><span className="super-tag">SUPER</span></a>
        <div className="super-sub">ระบบจัดการ</div>
        <nav aria-label="เมนูหลัก">
          {NAV.map((group) => <div key={group.group}>
            <div className="super-grp">{group.group}</div>
            {group.items.map((item) => {
              if (item.children) {
                const open = openGroup === item.id;
                return <div key={item.id}>
                  <button className={"super-nav super-parent" + (parentOf(page) === item.id ? " has-on" : "") + (open ? " open" : "")} aria-expanded={open} aria-controls="super-settings-nav" onClick={() => setOpenGroup(open ? null : item.id)}>
                    <span className="super-ic" aria-hidden="true">{item.icon}</span><span className="super-lbl">{item.label}</span>
                    {missing > 0 && <span className="super-badge" aria-label={`ยังไม่ได้ตั้ง ${missing} ค่า`}>{missing}</span>}<span className="super-chev" aria-hidden="true">▾</span>
                  </button>
                  {open && <div id="super-settings-nav" className="super-subnav">{item.children.map((child) => <button key={child.id} className={"super-nav super-subitem" + (page === child.id ? " on" : "")} aria-current={page === child.id ? "page" : undefined} onClick={() => go(child.id)}>
                    <span className="super-lbl">{child.label}</span>{child.id === "line" && missing > 0 && <span className="super-badge">{missing}</span>}
                  </button>)}</div>}
                </div>;
              }
              return <button key={item.id} className={"super-nav" + (page === item.id ? " on" : "")} aria-current={page === item.id ? "page" : undefined} onClick={() => go(item.id)}><span className="super-ic" aria-hidden="true">{item.icon}</span><span className="super-lbl">{item.label}</span></button>;
            })}
          </div>)}
        </nav>
        <div className="super-foot">
          <div className="super-me"><span className="super-avatar" aria-hidden="true">{user.email?.[0]?.toUpperCase() || "A"}</span><div className="super-me-text"><b>{user.email}</b><span>ผู้ดูแลแพลตฟอร์ม</span></div></div>
          <button className="super-logout" disabled={signingOut} onClick={signOut}>{signingOut ? "กำลังออกจากระบบ…" : "↪ ออกจากระบบ"}</button>
          {logoutError && <p className="ad-error" role="alert">{logoutError}</p>}
        </div>
      </aside>
      <main id="super-content" ref={content} tabIndex={-1} className="super-main" inert={drawer ? true : undefined}>
        <header className="super-top">
          <button ref={menuButton} className="super-menu-toggle" aria-label="เปิดเมนู" aria-expanded={drawer} aria-controls="super-navigation" onClick={() => setDrawer(true)}>☰</button>
          <div className="super-crumb">{sectionGroup} / <b>{pageTitle(page)}</b></div><span className="super-sp" />
          <div className="super-top-status">
            <button className={"super-pill2 super-status-button " + (missing ? "warn" : "info")} onClick={() => go("line")}>{missing ? `LINE ยังขาด ${missing} ค่า` : "LINE ตั้งค่าครบ · ยังไม่ยืนยันการเชื่อมต่อ"}</button>
            <button className={"super-pill2 super-status-button " + (data.encryptionReady ? "info" : "warn")} onClick={() => go("security")}>{data.encryptionReady ? "กุญแจเข้ารหัสพร้อม" : "ยังไม่ตั้งกุญแจเข้ารหัส"}</button>
          </div>
        </header>
        <nav className="super-mobile-tabs" aria-label="เมนูลัด">
          {["dash", "brands", "shops", "line"].map((id) => <button key={id} className={page === id ? "on" : ""} aria-current={page === id ? "page" : undefined} onClick={() => go(id)}>{pageTitle(id)}</button>)}
        </nav>
        <div className="super-content">
          <h1 className="super-page-title">{pageTitle(page)}</h1>
          {page === "dash" && <Dashboard data={data} catalog={catalog} stats={stats} go={go} />}
          {page === "line" && <LineSection data={data} error={error} load={load} />}
          {page === "billing" && <BillingSection data={data} error={error} load={load} />}
          {page === "topups" && <TopupsSection />}
          {page === "services" && <ServicesSection />}
          {page === "revenue" && <RevenueSection />}
          {page === "security" && <SecuritySection data={data} signOut={signOut} signingOut={signingOut} />}
          {page === "admins" && <AdminsSection user={user} />}
          {["brands", "shops"].includes(page) && <CatalogSection mode={page} catalog={catalog} reload={loadCatalog} brandFilter={brandFilter} setBrandFilter={setBrandFilter} viewBranches={(id) => { setBrandFilter(id); go("shops"); }} />}
        </div>
      </main>
    </div>
  );
}

function pageTitle(p) {
  const map = { dash: "แดชบอร์ด", brands: "แบรนด์และแพ็กเกจ", shops: "ร้านและสาขา", topups: "สลิปรอเติมเงิน", revenue: "รายงานรายได้", line: "การเชื่อมต่อ LINE", billing: "บัญชีรับเงิน", security: "ความปลอดภัยและกุญแจ", admins: "ผู้ดูแลแพลตฟอร์ม" };
  return map[p] || p;
}

const KIND_ICON = { created: "✚", rescheduled: "⟳", cancelled: "✕", status: "●" };
const KIND_COLOR = { created: "ok", rescheduled: "info", cancelled: "warn", status: "info" };

function timeAgo(iso) {
  const diff = Math.floor((Date.now() - new Date(iso)) / 1000);
  if (diff < 60) return "เมื่อกี้";
  if (diff < 3600) return `${Math.floor(diff / 60)} นาทีที่แล้ว`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} ชั่วโมงที่แล้ว`;
  return new Date(iso).toLocaleDateString("th-TH");
}

function Dashboard({ data, catalog, stats, go }) {
  const missing = data?.settings?.filter((setting) => !configured(setting)) || [];
  const secret = data?.settings?.find((setting) => setting.key === "line.messaging_channel_secret");
  const token = data?.settings?.find((setting) => setting.key === "line.messaging_access_token");
  const count = (key) => catalog && !catalog.error && Array.isArray(catalog[key]) ? catalog[key].length : "—";
  const stat = (key) => stats ? (stats[key] ?? 0).toLocaleString("th-TH") : "…";
  return <>
    {missing.length > 0 && <div className="super-todo"><span>⚠ ยังไม่ได้ตั้งค่า LINE: {missing.map((setting) => setting.label).join(", ")}</span><button className="super-btn" onClick={() => go("line")}>ไปตั้งค่า</button></div>}
    {catalog?.error && <p className="ad-error" role="alert">โหลดข้อมูลแบรนด์และร้านไม่ได้: {catalog.error}</p>}
    <div className="super-kpis">
      <div className="super-kpi"><small>แบรนด์</small><strong>{count("brands")}</strong><em>{catalog ? "จากรายการแบรนด์" : "กำลังโหลด…"}</em></div>
      <div className="super-kpi"><small>ร้านและสาขา</small><strong>{count("shops")}</strong><em>{catalog ? "จากรายการร้าน" : "กำลังโหลด…"}</em></div>
      <button className="super-kpi super-kpi-btn" onClick={() => go("topups")}>
        <small>การจองวันนี้</small>
        <strong>{stat("bookingsToday")}</strong>
        <em>นัดหมายที่ยืนยันแล้ว</em>
      </button>
      <div className="super-kpi">
        <small>ลูกค้าที่ผูก LINE</small>
        <strong>{stat("lineCustomers")}</strong>
        <em>ทั้งระบบ</em>
      </div>
    </div>
    <div className="super-two">
      <section className="super-card">
        <h3>สถานะการตั้งค่า</h3>
        <p className="super-sub">การตั้งค่าไม่ใช่ผลตรวจสุขภาพหรือการเชื่อมต่อ</p>
        <div className="super-li"><span className="super-ico info" aria-hidden="true">?</span><div className="super-t">ฐานข้อมูล Kiwmee<small>สถานะจริงดูที่ /api/health</small></div></div>
        <div className="super-li"><span className="super-ico info" aria-hidden="true">i</span><div className="super-t">Channel access token<small>{token ? SOURCE[token.source] : "ไม่ทราบสถานะ"} · ยังไม่ยืนยันกับ LINE</small></div></div>
        <div className="super-li"><span className={"super-ico " + (configured(secret) ? "info" : "warn")} aria-hidden="true">i</span><div className="super-t">Channel secret<small>{secret ? SOURCE[secret.source] : "ไม่ทราบสถานะ"}</small></div></div>
        <div className="super-li"><span className={"super-ico " + (data?.encryptionReady ? "ok" : "warn")} aria-hidden="true">i</span><div className="super-t">กุญแจเข้ารหัส<small>{data?.encryptionReady ? "ตั้งไว้ที่เซิร์ฟเวอร์แล้ว" : "ยังไม่ได้ตั้ง"}</small></div></div>
        {stats?.pendingTopups > 0 && (
          <div className="super-li">
            <span className="super-ico warn" aria-hidden="true">฿</span>
            <div className="super-t">สลิปรอตรวจ
              <small>{stats.pendingTopups} ใบ · <button className="super-link-inline" onClick={() => go("topups")}>ดูและอนุมัติ</button></small>
            </div>
          </div>
        )}
      </section>
      <section className="super-card">
        <h3>กิจกรรมล่าสุด</h3>
        {!stats ? (
          <p className="super-muted">กำลังโหลด…</p>
        ) : stats.activity?.length === 0 ? (
          <p className="super-muted">ยังไม่มีกิจกรรม</p>
        ) : (
          <div className="super-activity">
            {stats.activity.map((e) => (
              <div key={e.id} className="super-act-row">
                <span className={"super-ico " + KIND_COLOR[e.kind]} aria-hidden="true">{KIND_ICON[e.kind] ?? "●"}</span>
                <div className="super-t">
                  <span className="super-act-shop">{e.businessName}</span>
                  <small>{e.kindLabel} · {e.actorLabel}</small>
                </div>
                <time className="super-act-time" dateTime={e.createdAt}>{timeAgo(e.createdAt)}</time>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  </>;
}

function LineSection({ data, error, load }) {
  if (error) return <p className="ad-error">{error}</p>;
  if (!data) return <p className="ad-muted">กำลังโหลด…</p>;
  // the billing account has its own page (BillingSection) — keep it out of the LINE checklist
  const settings = data.settings.filter((s) => !s.key.startsWith("billing."));
  return (
    <>
      <div className="super-steps">
        {settings.map((s, i) => (
          <div key={s.key} className={"super-step" + (s.source === "none" ? " todo" : "")}>
            <span className="super-n">{s.source === "none" ? i + 1 : "✓"}</span>
            <div>{s.label}<small>{s.source === "none" ? "ยังไม่ได้ตั้ง" : (s.source === "environment" ? SOURCE.environment : (s.secret ? s.hint : s.value))}</small></div>
          </div>
        ))}
      </div>
      {!data.encryptionReady && (
        <p className="ad-notice">ยังไม่ได้ตั้ง <code>SETTINGS_ENCRYPTION_KEY</code> (อย่างน้อย 32 ตัวอักษร) บน Railway จึงบันทึกค่าที่เป็นความลับไม่ได้</p>
      )}
      {settings.map((setting) => (
        <SettingCard key={setting.key} setting={setting} canSaveSecret={data.encryptionReady} onChanged={load} />
      ))}
      <TestToken />
    </>
  );
}

// ที่ร้านโอนเงินเข้าตอนเติมกระเป๋า (migration …003700). สลิปจะถูกเทียบกับบัญชีนี้ก่อนเติมอัตโนมัติ
function BillingSection({ data, error, load }) {
  if (error) return <p className="ad-error">{error}</p>;
  if (!data) return <p className="ad-muted">กำลังโหลด…</p>;
  const billing = data.settings.filter((s) => s.key.startsWith("billing."));
  const slip = data.settings.find((s) => s.key === "slip.easyslip_api_key");
  const slipOn = Boolean(slip && slip.source !== "none");
  return (
    <>
      <section className="super-card">
        <h3>บัญชีที่ร้านโอนเงินเข้า</h3>
        <p className="super-sub">
          ใช้ตรวจสลิปเติมเงินของร้าน — ระบบเทียบชื่อ/เลขบัญชีผู้รับบนสลิปกับข้อมูลนี้ ถ้าไม่ตรง หรือยังไม่ได้ตั้ง
          สลิปจะถูกเก็บไว้ให้ผู้ดูแลตรวจแทนการเติมอัตโนมัติ
        </p>
        <div className="super-kv">
          <span>การตรวจสลิปอัตโนมัติ</span>
          <span className={"super-status " + (slipOn ? "ok" : "warn")}>{slipOn ? "เปิด (มีคีย์ EasySlip)" : "ปิด — ยังไม่มีคีย์ EasySlip"}</span>
        </div>
      </section>
      {billing.map((setting) => (
        <SettingCard key={setting.key} setting={setting} canSaveSecret={data.encryptionReady} onChanged={load} />
      ))}
    </>
  );
}

// รายได้ของ Kiwmee: MRR + เงินที่ร้านเติม (cash in) + ยอดที่ใช้จากกระเป๋า + ยอดคงเหลือ (หนี้สิน)
const SKU_LABEL = {
  "plan:starter": "แพ็กเกจเริ่มต้น",
  "plan:pro": "แพ็กเกจโปร",
  "plan:loyalty": "แพ็กเกจสมาชิก",
  "msg:500": "ข้อความ LINE +500",
  "msg:1500": "ข้อความ LINE +1,500",
  "msg:5000": "ข้อความ LINE +5,000",
  "slip:100": "ตรวจสลิป +100"
};

function RevenueSection() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    api("GET", "/api/super/revenue").then(setData).catch((e) => setError(e.message));
  }, []);

  if (error) return <p className="ad-error">{error}</p>;
  if (!data) return <p className="ad-muted">กำลังโหลด…</p>;

  const baht = (n) => `${Number(n ?? 0).toLocaleString("th-TH", { maximumFractionDigits: 0 })} บาท`;

  return (
    <>
      <div className="super-rev-kpis">
        <div className="super-rev-kpi">
          <small>MRR · แพ็กเกจที่ยังไม่หมดอายุ</small>
          <span className="sp-num">{baht(data.mrr)}</span>
          <em>{data.payingBrands} แบรนด์จ่ายเงิน จาก {data.brands} แบรนด์</em>
        </div>
        <div className="super-rev-kpi">
          <small>เงินที่ร้านเติมเดือนนี้</small>
          <span className="sp-num">{baht(data.cashIn)}</span>
          <em>ยังไม่ใช่รายได้ จนกว่าจะใช้จากกระเป๋า</em>
        </div>
        <div className="super-rev-kpi">
          <small>ใช้จากกระเป๋าเดือนนี้</small>
          <span className="sp-num">{baht(data.spend)}</span>
          <em>ซื้อแพ็กเกจ/แพ็กเสริม</em>
        </div>
        <div className="super-rev-kpi">
          <small>ยอดคงเหลือในกระเป๋าทั้งระบบ</small>
          <span className="sp-num">{baht(data.liability)}</span>
          <em>หนี้สินที่ยังไม่ได้ให้บริการ · สลิปรอตรวจ {data.pendingTopups} ใบ</em>
        </div>
      </div>

      <div className="super-row" style={{ marginBottom: 8 }}>
        <a className="super-btn" href="/api/super/revenue/export" style={{ textDecoration: "none", display: "inline-flex", alignItems: "center" }}>↓ ดาวน์โหลด CSV</a>
        <span className="super-muted">เปิดใน Excel ได้ · ตัวเลขเดียวกับหน้านี้</span>
      </div>

      <section className="super-card">
        <h3>ขายอะไรได้บ้าง · {data.month}</h3>
        {data.bySku.length === 0 ? (
          <p className="ad-muted">ยังไม่มีการซื้อจากกระเป๋าในเดือนนี้</p>
        ) : (
          <table className="ui-table ui-table-stack">
            <thead><tr><th>สินค้า</th><th>จำนวน</th><th>ยอดเงิน</th></tr></thead>
            <tbody>
              {data.bySku.map((s) => (
                <tr key={s.sku}>
                  <td data-label="สินค้า">{SKU_LABEL[s.sku] ?? s.sku}</td>
                  <td data-label="จำนวน">{s.count}</td>
                  <td data-label="ยอดเงิน">{baht(s.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="super-card">
        <h3>รายแบรนด์</h3>
        <table className="ui-table ui-table-stack">
          <thead><tr><th>แบรนด์</th><th>แพ็กเกจ</th><th>หมดอายุ</th><th>เติมเดือนนี้</th><th>ใช้เดือนนี้</th><th>คงเหลือ</th></tr></thead>
          <tbody>
            {data.perBrand.map((b) => (
              <tr key={b.id}>
                <td data-label="แบรนด์">{b.name}</td>
                <td data-label="แพ็กเกจ">{b.planName}{b.active ? "" : " (หมดอายุ)"}</td>
                <td data-label="หมดอายุ">{b.validUntil ? new Date(b.validUntil).toLocaleDateString("th-TH") : "—"}</td>
                <td data-label="เติมเดือนนี้">{b.topup ? baht(b.topup) : "—"}</td>
                <td data-label="ใช้เดือนนี้">{b.spend ? baht(b.spend) : "—"}</td>
                <td data-label="คงเหลือ">{baht(b.balance)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

// งาน "ตั้งค่าร้านให้" (990 บาท ครั้งเดียว) ที่ร้านซื้อจากกระเป๋า — ทีมงานทำแล้วกดเสร็จ (migration …004600)
function ServicesSection() {
  const [rows, setRows] = useState(null);
  const [pending, setPending] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const data = await api("GET", "/api/super/wallet/services");
      setRows(data.services);
      setPending(data.pending);
      setError("");
    } catch (e) {
      setError(e.message);
      setRows([]);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function done(id) {
    setBusy(id);
    try {
      await api("POST", "/api/super/wallet/services", { id });
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  if (!rows) return <p className="ad-muted">กำลังโหลด…</p>;
  return (
    <>
      <section className="super-card">
        <h3>งานตั้งค่าร้านให้ <span className={"super-status " + (pending ? "warn" : "ok")}>{pending ? `${pending} งานค้าง` : "ไม่มีงานค้าง"}</span></h3>
        <p className="super-sub">ร้านจ่ายแล้วจากกระเป๋าและบอกสิ่งที่อยากให้ตั้งค่า — ติดต่อร้านและตั้งค่าให้ แล้วกด "ทำเสร็จแล้ว" (ร้านเห็นสถานะในหน้าแพ็กเกจ)</p>
        {error && <p className="ad-error" role="alert">{error}</p>}
      </section>
      {rows.length === 0 ? (
        <p className="super-muted">ยังไม่มีรายการ</p>
      ) : (
        rows.map((r) => (
          <section key={r.id} className="super-card">
            <h3>{r.brand_name} <span className={"super-status " + (r.service_status === "done" ? "ok" : "warn")}>{r.service_status === "done" ? "เสร็จแล้ว" : "รอทำ"}</span></h3>
            <p className="super-sub">{new Date(r.created_at).toLocaleString("th-TH")} · {Number(r.amount).toLocaleString("th-TH")} บาท</p>
            <p style={{ whiteSpace: "pre-wrap" }}>{r.service_note}</p>
            {r.service_status !== "done" && (
              <button className="super-btn" disabled={Boolean(busy)} onClick={() => done(r.id)}>{busy === r.id ? "กำลังบันทึก…" : "ทำเสร็จแล้ว"}</button>
            )}
          </section>
        ))
      )}
    </>
  );
}

// สลิปเติมเงินที่ EasySlip ไม่ผ่าน (หรือยังไม่ได้ตั้งคีย์) — ผู้ดูแลกดอนุมัติ/ปฏิเสธ (migration …003700)
function TopupsSection() {
  const [rows, setRows] = useState(null);
  const [pending, setPending] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const data = await api("GET", "/api/super/wallet/topups");
      setRows(data.topups);
      setPending(data.pending);
      setError("");
    } catch (e) {
      setError(e.message);
      setRows([]);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function act(id, action) {
    setBusy(id + action);
    try {
      await api("POST", "/api/super/wallet/topups", { id, action });
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  if (error) return <p className="ad-error">{error}</p>;
  if (!rows) return <p className="ad-muted">กำลังโหลด…</p>;

  return (
    <>
      <section className="super-card">
        <h3>สลิปรอเติมเงิน <span className={"super-status " + (pending ? "warn" : "ok")}>{pending ? `${pending} ใบรอตรวจ` : "ไม่มีใบค้าง"}</span></h3>
        <p className="super-sub">
          สลิปที่ EasySlip ตรวจแล้วไม่ผ่าน (ยอดไม่ตรง/ผู้รับไม่ตรง/สลิปซ้ำ/เก่าเกิน) หรือยังไม่ได้ตั้งคีย์ EasySlip
          — ตรวจกับธนาคารแล้วกดอนุมัติเพื่อเติมเข้ากระเป๋าของร้าน หรือปฏิเสธเพื่อปิดรายการ
        </p>
      </section>

      {rows.length === 0 ? (
        <p className="super-muted">ยังไม่มีรายการ</p>
      ) : (
        <section className="super-card" style={{ padding: 0, overflow: "hidden" }}>
          <table className="sp-topup-table">
            <thead>
              <tr><th>เวลา</th><th>แบรนด์</th><th>ยอดที่ขอ</th><th>เหตุผล</th><th>สถานะ</th><th></th></tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.id}>
                  <td data-label="เวลา"><small>{new Date(t.created_at).toLocaleString("th-TH")}</small></td>
                  <td data-label="แบรนด์"><span className="sp-brand">{t.brand_name}</span></td>
                  <td data-label="ยอดที่ขอ"><span className="sp-amt">{Number(t.amount).toLocaleString("th-TH")} บาท</span></td>
                  <td data-label="เหตุผล">{(t.check_reasons ?? []).map((r) => TOPUP_REASON[r] ?? r).join(" · ") || (t.check_status === "passed" ? "ตรวจผ่าน" : "—")}</td>
                  <td data-label="สถานะ">
                    {t.status === "pending"
                      ? <span className="super-status warn">รอตรวจ</span>
                      : t.status === "credited"
                      ? <span className="super-status ok">เติมแล้ว {Number(t.credit_amount ?? t.amount).toLocaleString("th-TH")} บาท</span>
                      : <span className="super-status" style={{ background: "#fdf0f0", color: "#b91c1c" }}>ปฏิเสธ</span>
                    }
                  </td>
                  <td>
                    {t.status === "pending" && (
                      <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                        <button className="super-btn" style={{ padding: "7px 14px", fontSize: 13 }} disabled={Boolean(busy)} onClick={() => act(t.id, "approve")}>
                          {busy === t.id + "approve" ? "กำลังเติม…" : "อนุมัติ"}
                        </button>
                        <button className="super-btn2" style={{ padding: "7px 14px", fontSize: 13 }} disabled={Boolean(busy)} onClick={() => act(t.id, "reject")}>
                          {busy === t.id + "reject" ? "…" : "ปฏิเสธ"}
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}

function SettingCard({ setting, canSaveSecret, onChanged }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const blocked = setting.secret && !canSaveSecret;

  async function save(event) {
    event.preventDefault();
    setBusy(true); setError(""); setDone("");
    try {
      await api("PUT", "/api/super/settings", { key: setting.key, value });
      setValue(""); setDone("บันทึกแล้ว");
      await onChanged();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function clear() {
    if (!window.confirm(`ลบค่า ${setting.label} ที่ตั้งไว้ที่นี่?`)) return;
    setBusy(true); setError(""); setDone("");
    try {
      await api("DELETE", "/api/super/settings", { key: setting.key });
      await onChanged();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  return (
    <form className="super-card" onSubmit={save} autoComplete="off">
      <div className="super-row">
        <strong>{setting.label}</strong>
        <span className={"super-status " + TONE[setting.source]}>{SOURCE[setting.source]}</span>
      </div>
      <p className="super-muted">{setting.help}</p>
      {setting.source === "database" && (
        <p className="super-muted">ค่าปัจจุบัน: <code>{setting.secret ? setting.hint : setting.value}</code></p>
      )}
      <label className="super-field">
        <span>{setting.source === "database" ? "เปลี่ยนเป็น" : "ค่าใหม่"}</span>
        <input type={setting.secret ? "password" : "text"} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="new-password" spellCheck={false} disabled={busy || blocked} placeholder={setting.secret ? "วางค่าลับที่นี่ (บันทึกแล้วจะไม่แสดงอีก)" : ""} />
      </label>
      {error && <p role="alert" className="ad-error">{error}</p>}
      {done && <p role="status" className="super-muted">{done}</p>}
      <div className="super-row">
        <button className="super-btn" disabled={busy || blocked || !value.trim()}>{busy ? "กำลังบันทึก…" : "บันทึก"}</button>
        {setting.source === "database" && (
          <button type="button" className="super-link" onClick={clear} disabled={busy}>ลบค่าที่ตั้งไว้</button>
        )}
      </div>
    </form>
  );
}

function TestToken() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  async function test() {
    setBusy(true); setResult(""); setError("");
    try {
      const info = await api("POST", "/api/super/settings/test", {});
      setResult(`เชื่อมต่อได้: ${info.name ?? "(ไม่มีชื่อ)"}${info.basicId ? ` · ${info.basicId}` : ""}`);
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  return (
    <section className="super-card">
      <strong>ทดสอบการเชื่อมต่อ</strong>
      <p className="super-muted">ถาม LINE ว่า Channel access token ที่ใช้อยู่ใช้งานได้ไหม (ไม่ได้ส่งข้อความหาใคร)</p>
      {error && <p role="alert" className="ad-error">{error}</p>}
      {result && <p role="status" className="super-notice">{result}</p>}
      <button type="button" className="super-btn2" onClick={test} disabled={busy}>{busy ? "กำลังทดสอบ…" : "ทดสอบ token"}</button>
    </section>
  );
}

function SecuritySection({ data, signOut, signingOut }) {
  return (
    <div className="super-two">
      <section className="super-card">
        <h3>กุญแจเข้ารหัส <span className={"super-status " + (data?.encryptionReady ? "ok" : "warn")}>{data?.encryptionReady ? "พร้อมใช้" : "ยังไม่ได้ตั้ง"}</span></h3>
        <p className="super-sub"><code>SETTINGS_ENCRYPTION_KEY</code> ตั้งไว้ที่ Railway</p>
        <div className="super-kv"><span>ความยาว</span><span>{data?.encryptionReady ? "อย่างน้อย 32 ตัวอักษร" : "—"}</span></div>
        <div className="super-kv"><span>ค่าลับที่เก็บอยู่</span><span>{data?.settings?.filter((s) => s.source === "database" && s.secret).length ?? 0} ค่า</span></div>
        <div className="super-warnbox">ถ้ากุญแจหาย ค่าลับที่เก็บไว้จะถอดไม่ได้ ต้องกรอกใหม่ · เก็บสำรองไว้ในที่ปลอดภัย</div>
      </section>
      <section className="super-card">
        <h3>เซสชันของฉัน</h3>
        <p className="super-sub">ล็อกอินร่วมกับหน้าจัดการร้าน</p>
        <div className="super-kv"><span>สิทธิ์</span><span>ผู้ดูแลแพลตฟอร์ม</span></div>
        <div style={{ marginTop: 12 }}><button className="super-btn2" style={{ width: "100%" }} onClick={signOut} disabled={signingOut}>{signingOut ? "กำลังออกจากระบบ…" : "ออกจากระบบ"}</button></div>
      </section>
    </div>
  );
}

function AdminsSection({ user }) {
  return <section className="super-card">
    <h3>บัญชีที่กำลังใช้งาน</h3>
    <p className="super-sub">{user.email}</p>
    <p className="super-muted">บัญชีนี้ผ่านการตรวจสอบสิทธิ์ผู้ดูแลแพลตฟอร์มแล้ว · หน้านี้ยังไม่แสดงรายชื่อผู้ดูแลทั้งหมด และยังเพิ่มหรือลบผู้ดูแลไม่ได้</p>
  </section>;
}
