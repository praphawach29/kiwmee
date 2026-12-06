// Navigation mirrors existing shop-route permissions; the backend remains the authority.
const DAILY = [
  { id: "overview", label: "ภาพรวม", icon: "▨" },
  { id: "bookings", label: "การจอง", icon: "▦" },
  { id: "scan", label: "สแกน QR", icon: "⌗" },
  { id: "bills", label: "บิลและรายรับ", icon: "▤" },
  { id: "members", label: "สมาชิกและคะแนน", icon: "★" },
];
// reviews sit outside the daily tabs: the phone bar keeps five, the rest open from "เพิ่มเติม"
const CUSTOMERS = [{ id: "reviews", label: "รีวิวลูกค้า", icon: "☆" }];
const SETTINGS = [
  { id: "flow", label: "ขั้นตอนจอง", icon: "⇄" },
  { id: "offerings", label: "บริการและราคา", icon: "◈" },
  { id: "coupons", label: "คูปองส่วนลด", icon: "%" },
  { id: "resources", label: "ช่าง / สนาม", icon: "♧" },
  { id: "hours", label: "ร้านและเวลาทำการ", icon: "◷" },
  { id: "team", label: "พนักงานและสิทธิ์", icon: "☺" },
];

// Brand money lives with the owner: packages, wallet, top-ups (docs/BILLING_PLAN.md)
const ACCOUNT = [
  { id: "billing", label: "แพ็กเกจและการชำระเงิน", icon: "฿" },
];

export function shopTabs(role) {
  return shopNavigation(role).flatMap((group) => group.items).filter((item) => !item.href);
}

// Unknown roles have no default operational tab. Never render a requested tab unchecked.
export function resolveShopTab(role, requested) {
  const tabs = shopTabs(role);
  return tabs.find((item) => item.id === requested)?.id ?? tabs[0]?.id ?? null;
}

// null means an auth callback hash: leave it untouched for the session handler.
export function homeTabFromHash(hash) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  if (["access_token", "refresh_token", "error", "error_description", "type"].some((key) => params.has(key))) return null;
  return hash === "#merchant-create" ? "create" : "shops";
}

export function shopNavigation(role) {
  return [
    { label: "ภาพรวม", items: [{ id: "shops", icon: "⌂", label: "ร้านทั้งหมด", href: "/dashboard" }] },
    ...(role === "owner" || role === "staff" ? [{ label: "จัดการประจำวัน", items: DAILY }] : []),
    ...(role === "owner" || role === "staff" ? [{ label: "ลูกค้า", items: CUSTOMERS }] : []),
    ...(role === "owner" ? [{ label: "ตั้งค่าร้าน", collapsible: true, items: SETTINGS }] : []),
    ...(role === "owner" ? [{ label: "บัญชี", items: ACCOUNT }] : []),
  ];
}
