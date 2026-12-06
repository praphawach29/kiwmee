// The public booking API (design step 4), used by app/api/b/[slug]/*. Plain functions that take a
// database client and `now`, so they are tested against the test database without a server.
//
//   shopInfo  — what the booking page shows before any choice: name, how to start, offerings, stylists
//   step      — after each choice: keep what still works, say what is next, list its options
//   book      — create the booking through the create_booking RPC (which checks everything again)

const crypto = require("node:crypto");
const { REASON_TEXT } = require("./reason-text");
const { AppError, badRequest, notFound } = require("../errors");
const { findShopWithCatalog } = require("./catalog-repository");
const { getOptions, nextStep, reconcile, localToMs, msToLocal } = require("./options-engine");
const { issueToken } = require("./manage-booking");
const { getSetting } = require("./platform-settings");
const { bookingCard, manageLink, pushLine, sealLink } = require("./line-notify");
const { amenityList } = require("./amenities");
const { promptPayQr } = require("./promptpay");
const { directionsLink } = require("./directions");
const { COUPON_TEXT, CODE, cleanCode } = require("./coupons");

const ASKABLE = ["offering", "resource", "date", "time", "duration", "party", "addons", "more"];
const SELECTED_KEYS = ["offeringId", "resourceId", "date", "time", "durationMinutes", "partySize"];

// the shop and its catalog in one round trip to the database (each booking step needs both)
async function requireShopWithCatalog(db, slug) {
  const found = await findShopWithCatalog(db, slug);
  if (!found) throw notFound("shop not found");
  return found;
}

// Only the known keys, with the types the engine expects. null resourceId = "anyone".
function cleanSelected(input) {
  if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
    throw badRequest("selected must be an object");
  }
  const out = {};
  for (const key of SELECTED_KEYS) {
    const value = input?.[key];
    if (value === undefined || value === "") continue;
    if (value === null) {
      if (key === "resourceId") out.resourceId = null;
      continue;
    }
    if (key === "durationMinutes" || key === "partySize") {
      if (!Number.isInteger(value)) throw badRequest(`${key} must be a whole number`);
    } else if (typeof value !== "string" || value.length > 64) {
      throw badRequest(`${key} must be text`);
    }
    out[key] = value;
  }
  // add-ons: { "<addon id>": quantity }
  const addons = input?.addons;
  if (addons !== undefined && addons !== null) {
    if (typeof addons !== "object" || Array.isArray(addons) || Object.keys(addons).length > 50) throw badRequest("addons must be an object");
    out.addons = {};
    for (const [id, quantity] of Object.entries(addons)) {
      if (!/^[0-9a-f-]{36}$/i.test(id) || !Number.isInteger(quantity) || quantity < 0 || quantity > 1000) throw badRequest("addons must map ids to whole numbers");
      if (quantity > 0) out.addons[id] = quantity;
    }
  }
  // more services in the same visit: a short list of offering ids (the shop must have switched it on)
  const more = input?.more;
  if (more !== undefined && more !== null) {
    if (!Array.isArray(more) || more.length > 3) throw badRequest("more must be a short list");
    for (const id of more) if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw badRequest("more must list offering ids");
    if (more.length > 0) out.more = [...new Set(more)];
  }
  return out;
}

function priceFrom(prices, offeringId) {
  const own = prices.filter((p) => p.offering_id === offeringId);
  if (own.length === 0) return null;
  const cheapest = own.reduce((a, b) => (b.amount < a.amount ? b : a));
  return { amount: cheapest.amount, unit: cheapest.unit, varies: new Set(own.map((p) => p.amount)).size > 1 };
}

// The services booked most at this shop in the last 30 days: the top 2 (the top 1 when the shop has
// only 1–3 services), each with at least POPULAR_MIN bookings that went ahead. None for a new shop.
const POPULAR_MIN = 3;
async function popularOfferings(db, businessId, offeringCount, now = Date.now()) {
  if (offeringCount < 2) return new Set();
  const { rows } = await db.query(
    `select b.offering_id, count(*)::int as n
       from public.bookings b join public.offerings o on o.id = b.offering_id and o.active
      where b.business_id = $1 and b.status in ('confirmed', 'checked_in', 'completed')
        and b.created_at >= $2::timestamptz - interval '30 days'
      group by b.offering_id having count(*) >= $3
      order by count(*) desc, b.offering_id
      limit $4`,
    [businessId, new Date(now).toISOString(), POPULAR_MIN, offeringCount <= 3 ? 1 : 2]
  );
  return new Set(rows.map((r) => r.offering_id));
}

// Today's opening hours in the shop's own time, for the page header: { open, close } or null (closed today)
function todayHours(catalog, timezone, now = Date.now()) {
  const date = msToLocal(now, timezone).date;
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  if ((catalog.closures ?? []).some((c) => c.date === date && c.is_full_day)) return null;
  const hours = catalog.hours ?? [];
  // a shop with no hours saved yet is open 10–19 every day (as the options engine assumes)
  const h = hours.length ? hours.find((x) => x.day_of_week === day) : { is_open: true, open_time: "10:00", close_time: "19:00" };
  if (!h?.is_open) return null;
  const open = String(h.open_time).slice(0, 5);
  const close = String(h.close_time).slice(0, 5);
  const time = msToLocal(now, timezone).time;
  // before opening · open now · closed for the day
  return { open, close, state: time < open ? "later" : time < close ? "open" : "closed" };
}

async function shopInfo(db, slug, { now = Date.now() } = {}) {
  const { shop, catalog } = await requireShopWithCatalog(db, slug);
  // Keep gallery reads out of the availability snapshot: media never affects booking rules.
  const { rows: [gallery] } = await db.query(
    `select b.media, b.amenities, b.about, b.address, b.map_url,
            (select coalesce(jsonb_object_agg(o.id, o.media), '{}'::jsonb)
               from public.offerings o where o.business_id = b.id and o.active) as offering_media,
            (select coalesce(jsonb_object_agg(r.id, r.media), '{}'::jsonb)
               from public.resources r where r.business_id = b.id and r.active) as resource_media,
            (select coalesce(jsonb_object_agg(r.id, jsonb_build_object('row', r.layout_row, 'col', r.layout_col, 'w', r.layout_w, 'h', r.layout_h)), '{}'::jsonb)
               from public.resources r where r.business_id = b.id and r.active and r.layout_row is not null
                and public.plan_has(public.brand_plan(b.brand_id), 'layout')) as resource_layout,
            public.business_online_open(b.id) as online_open
       from public.businesses b where b.id = $1`, [shop.id]
  );
  const pickable = new Set(
    catalog.requirements
      .filter((r) => r.customer_picks)
      .flatMap((r) =>
        catalog.offeringResources
          .filter((l) => l.offering_id === r.offering_id)
          .map((l) => catalog.resources.find((res) => res.id === l.resource_id && res.kind === r.kind)?.id)
      )
      .filter(Boolean)
  );
  const bySort = (a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name);
  const popular = await popularOfferings(db, shop.id, catalog.offerings.length, now);
  // the shop's rating from customers' reviews (migration …004800); none yet, or the table not there yet: null
  const { rows: [rated] } = await db.query(`select count(*)::int as n, round(avg(rating)::numeric, 1)::float8 as avg from public.reviews where business_id = $1 and not hidden`, [shop.id]).catch((e) => (e.code === "42P01" ? { rows: [] } : Promise.reject(e)));
  return {
    slug: shop.slug,
    name: shop.name,
    kind: shop.kind,
    timezone: shop.timezone,
    // the customer may add more services to the same visit (migration …005200)
    multiService: catalog.settings?.multi_service === true,
    rating: rated?.n > 0 ? { average: rated.avg, count: rated.n } : null,
    // false: the plan has no online booking, or this month's online bookings are used up (…004100)
    onlineOpen: gallery.online_open !== false,
    media: gallery.media,
    amenities: amenityList(gallery.amenities).map((a) => a.code),
    about: gallery.about ?? "",
    address: gallery.address ?? "",
    directions: directionsLink({ address: gallery.address, mapUrl: gallery.map_url }),
    documentRetentionDays: catalog.settings?.document_retention_days ?? 30,
    // "เปิดวันนี้ 10:00–19:00" under the shop's name; null = closed today
    today: todayHours(catalog, shop.timezone, now),
    flow: {
      entry: catalog.flow.entry,
      then: catalog.flow.then,
      showAnyStaff: Boolean(catalog.flow.options?.show_any_staff)
    },
    // what the customer may do later from the link they get after booking
    // asked before booking; the transfer details come with the held booking
    deposit: (catalog.settings?.deposit_mode ?? "none") === "none"
      ? null
      : {
          mode: catalog.settings.deposit_mode,
          value: catalog.settings.deposit_value,
          holdMinutes: catalog.settings.hold_minutes,
          // the customer may pick "pay in full" instead of the deposit (migration …003800)
          allowFull: ["fixed", "percent"].includes(catalog.settings.deposit_mode) && catalog.settings.deposit_allow_full !== false
        },
    selfService: {
      cancel: catalog.settings?.customer_can_cancel ?? true,
      reschedule: catalog.settings?.customer_can_reschedule ?? true,
      cutoffHours: catalog.settings?.customer_change_cutoff_hours ?? 2
    },
    offerings: [...catalog.offerings].sort(bySort).map((o) => ({
      id: o.id,
      name: o.name,
      category: o.category,
      description: o.description,
      media: gallery.offering_media[o.id] ?? [],
      durationMinutes: o.duration_mode === "fixed" ? o.duration_minutes : null,
      minMinutes: o.duration_mode === "customer_choice" ? o.min_minutes : null,
      maxMinutes: o.duration_mode === "customer_choice" ? o.max_minutes : null,
      // rented by the day (design 11.7)
      requiredDocuments: o.required_documents ?? [],
      minDays: o.duration_mode === "days" ? o.min_days : null,
      maxDays: o.duration_mode === "days" ? o.max_days : null,
      maxPartySize: o.max_party_size,
      price: priceFrom(catalog.prices, o.id),
      // "ยอดนิยม": among the most booked here in the last 30 days (real bookings, not a guess)
      popular: popular.has(o.id),
      // "พรีเมียม ✨": ticked by the shop (migration …004000)
      premium: o.premium === true
    })),
    resources: catalog.resources
      .filter((r) => pickable.has(r.id))
      .sort(bySort)
      // layout: where it sits on the shop's map (migration …002900), or null
      .map((r) => ({ id: r.id, name: r.name, kind: r.kind, media: gallery.resource_media[r.id] ?? [], layout: gallery.resource_layout[r.id] ?? null })),
    // optional extras (design §11) for the page to show and price; which ones can be taken at the
    // chosen time comes from step() (ask "addons")
    addonGroups: [...catalog.addonGroups]
      .sort(bySort)
      .map((g) => ({
        id: g.id,
        name: g.name,
        minSelect: g.min_select,
        maxSelect: g.max_select,
        sortOrder: g.sort_order,
        offeringIds: catalog.addonLinks.filter((l) => l.group_id === g.id).map((l) => l.offering_id),
        addons: catalog.addons
          .filter((a) => a.group_id === g.id)
          .sort(bySort)
          .map((a) => ({
            id: a.id,
            name: a.name,
            description: a.description,
            media: a.media,
            priceUnit: a.price_unit,
            amount: a.amount,
            maxQuantity: a.max_quantity,
            addsMinutes: a.adds_minutes
          }))
      }))
      .filter((g) => g.addons.length > 0 && g.offeringIds.length > 0)
  };
}

/**
 * body = { selected, changed?, ask? }
 *   changed: the step the customer just chose or changed (earlier choices are re-checked)
 *   ask:     a step to show instead of the next one (the customer tapped a step to change it)
 */
async function step(db, slug, body = {}, now = new Date()) {
  const { shop, catalog } = await requireShopWithCatalog(db, slug);
  let selected = cleanSelected(body.selected);
  let cleared = [];
  if (body.changed !== undefined) {
    if (!ASKABLE.includes(body.changed)) throw badRequest("unknown step");
    ({ selected, cleared } = reconcile(catalog, { selected, changed: body.changed, now }));
  }
  const next = nextStep(catalog, { selected, now });
  let ask = null;
  if (body.ask !== undefined) {
    if (!ASKABLE.includes(body.ask)) throw badRequest("unknown step");
    ask = body.ask;
  } else if (ASKABLE.includes(next.step)) {
    ask = next.step;
  }
  // Changing the offering or the day should not be limited by the stylist chosen for the old one:
  // every offering/day stays on the list, and a stylist who no longer fits is cleared (with the
  // reason) once the customer picks.
  const narrowBy = body.ask !== undefined && (ask === "offering" || ask === "date") ? { ...selected, resourceId: undefined } : selected;
  const result = ask ? getOptions(catalog, { ask, selected: narrowBy, now }) : { options: null, reason: null };
  return { selected, cleared, next, ask, options: result.options, reason: result.reason, ...(result.groups ? { groups: result.groups } : {}) };
}

const THAI_PHONE = /^0\d{8,9}$/;

/**
 * body = { selected, customer: { name, phone }, lineIdToken?, rewardId? }
 * rewardId: a LINE member uses points for a reward (migration …003200): set aside with the booking,
 * in the same statement, so a booking never goes through with points that were not there.
 * verifyLineToken(idToken) → { sub, name } | null, injected so tests need no network.
 */
async function book(
  db,
  slug,
  body = {},
  { now = new Date(), verifyLineToken = (token) => verifyLineIdToken(token, db), notifyLine = (to, messages, businessId) => pushLine(db, to, messages, { businessId }), origin = null } = {}
) {
  const { shop, catalog } = await requireShopWithCatalog(db, slug);
  const selected = cleanSelected(body.selected);
  const next = nextStep(catalog, { selected, now });
  if (ASKABLE.includes(next.step) || next.step === "start") {
    throw new AppError("INCOMPLETE", "กรุณาเลือกให้ครบก่อนยืนยัน", 422, { step: next.step });
  }

  const name = typeof body.customer?.name === "string" ? body.customer.name.trim().slice(0, 100) : "";
  const phone = typeof body.customer?.phone === "string" ? body.customer.phone.replace(/[\s-]/g, "") : "";
  let line = null;
  if (body.lineIdToken) {
    line = await verifyLineToken(String(body.lineIdToken));
    if (!line) throw new AppError("FORBIDDEN", "ยืนยันตัวตน LINE ไม่สำเร็จ กรุณาเปิดจาก LINE อีกครั้ง", 403);
  }
  if (!name) throw new AppError("INVALID_CUSTOMER", "กรุณากรอกชื่อ", 422);
  // "ฝากถึงร้าน": a short note kept with the booking for the shop (migration …003900)
  const note = typeof body.customer?.note === "string" ? body.customer.note.replace(/\s+/g, " ").trim().slice(0, 300) : "";
  if (phone ? !THAI_PHONE.test(phone) : !line) {
    throw new AppError("INVALID_CUSTOMER", "กรุณากรอกเบอร์โทร 10 หลัก", 422);
  }

  const rewardId = body.rewardId === undefined || body.rewardId === null || body.rewardId === "" ? null : String(body.rewardId);
  if (rewardId && (!line || !UUID_RE.test(rewardId))) throw new AppError("FORBIDDEN", "ใช้คะแนนได้เมื่อจองผ่าน LINE", 403);
  // a coupon code (migration …005000): set aside with the booking like the points; the two do not mix
  const couponCode = typeof body.couponCode === "string" && body.couponCode.trim() ? cleanCode(body.couponCode) : null;
  if (couponCode && !CODE.test(couponCode)) throw new AppError("COUPON_NOT_FOUND", COUPON_TEXT.COUPON_NOT_FOUND, 422, { reason: "COUPON_NOT_FOUND" });
  if (couponCode && rewardId) throw new AppError("COUPON_WITH_REWARD", COUPON_TEXT.COUPON_WITH_REWARD, 422, { reason: "COUPON_WITH_REWARD" });
  const startAt = new Date(localToMs(selected.date, selected.time, shop.timezone)).toISOString();
  // a deposit to transfer (or a flow that ends in payment): the booking is held until the shop has it
  const hold = (catalog.flow.then || []).includes("payment") || (catalog.settings?.deposit_mode ?? "none") !== "none";
  // the customer chose to transfer the whole price instead of the deposit
  const payFull = body.payFull === true && ["fixed", "percent"].includes(catalog.settings?.deposit_mode) && catalog.settings?.deposit_allow_full !== false;
  // the customer's link to see, cancel or move this booking (/b/<slug>/manage/<token>)
  const link = issueToken();
  let result;
  try {
    const { rows } = await db.query(
      // one statement: the booking, the points or coupon set aside, then (paying in full) the due raised to the price
      `select x.booking, p.points, cp.coupon,
              case when $13 then public.booking_pay_full((x.booking->>'id')::uuid, coalesce((p.points->>'discount')::numeric, (cp.coupon->>'discount')::numeric, 0)) end as full_due
         from (select public.booking_attach_manage_token(public.create_booking($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, null, $11::jsonb, $15::jsonb), $10) as booking) x
         cross join lateral (select case when $12::uuid is null then null else public.loyalty_hold_for_booking((x.booking->>'id')::uuid, $12::uuid) end as points offset 0) p
         cross join lateral (select case when $14::text is null then null else public.coupon_hold_for_booking((x.booking->>'id')::uuid, $14::text) end as coupon offset 0) cp`,
      [
        shop.id,
        selected.offeringId,
        startAt,
        JSON.stringify({ name, phone: phone || null, line_user_id: line?.sub ?? null }),
        selected.resourceId ?? null,
        selected.durationMinutes ?? null,
        selected.partySize ?? 1,
        hold,
        line ? "liff" : "web",
        link.hash,
        JSON.stringify(selected.addons ?? {}),
        rewardId,
        payFull,
        couponCode,
        JSON.stringify(selected.more ?? [])
      ]
    );
    const b = rows[0].booking;
    if (note) await db.query("update public.bookings set customer_note = $2 where id = $1", [b.id, note]);
    const ids = b.resources.filter((r) => !r.addon_id).map((r) => r.resource_id); // a rented racket is not "the stylist"
    const names = (await db.query("select id, name from public.resources where business_id = $1 and id = any($2::uuid[])", [shop.id, ids])).rows;
    result = {
      id: b.id,
      status: b.status,
      startAt: b.start_at,
      endAt: b.end_at,
      holdExpiresAt: b.hold_expires_at,
      deposit: b.deposit_due !== null && b.deposit_due !== undefined
        ? {
            due: Number(rows[0].full_due ?? b.deposit_due),
            paymentInfo: catalog.settings?.payment_info ?? {},
            ...(rows[0].full_due !== null && rows[0].full_due !== undefined ? { payFull: true } : {})
          }
        : null,
      price: b.price,
      manageToken: link.token,
      addons: (b.addons ?? []).map((a) => ({ id: a.addon_id, name: a.name, quantity: a.quantity, total: Number(a.total) })),
      // the other services of the visit, after the main one
      services: (b.services ?? []).map((s) => ({ id: s.offering_id, name: s.name, minutes: s.minutes, total: Number(s.total) })),
      resources: ids.map((id) => ({ id, name: names.find((n) => n.id === id)?.name ?? null, kind: catalog.resources.find((r) => r.id === id)?.kind ?? null })),
      // points set aside for a reward: taken off at the desk when the bill is paid
      points: rows[0].points ? { rewardId: rows[0].points.reward_id, name: rows[0].points.name, points: rows[0].points.points, discountBaht: Number(rows[0].points.discount) } : null,
      // a coupon set aside: taken off at the desk too
      coupon: rows[0].coupon ? { code: rows[0].coupon.code, title: rows[0].coupon.title, discountBaht: Number(rows[0].coupon.discount) } : null
    };
  } catch (error) {
    throw bookingError(error);
  }
  // a PromptPay QR with the deposit already filled in, when the shop takes PromptPay
  if (result.deposit && result.status === "held") {
    const qr = await promptPayQr(result.deposit.paymentInfo?.promptPay, result.deposit.due).catch(() => null);
    if (qr) result.deposit.qr = qr;
  }

  // Booked inside LINE: the card goes to the customer's chat with Kiwmee's OA (never fails the booking)
  if (line) {
    try {
      // kept (encrypted) so the reminders can carry the same link
      const sealed = sealLink(result.id, result.manageToken);
      if (sealed) await db.query("update public.bookings set line_manage_token = $2 where id = $1", [result.id, sealed]);
    } catch (error) {
      console.error("[line-notify] link not kept:", error.message);
    }
    try {
      const card = bookingCard({
        kind: result.status === "held" ? "held" : "booked",
        shop: { name: shop.name, timezone: shop.timezone },
        booking: {
          offering: [catalog.offerings.find((o) => o.id === selected.offeringId)?.name ?? "นัดหมาย", ...result.services.map((s) => s.name)].join(" + "),
          startAt: result.startAt,
          endAt: result.endAt,
          resources: result.resources.map((r) => r.name).filter(Boolean),
          resourceKind: catalog.resources.find((r) => r.id === result.resources[0]?.id)?.kind ?? null,
          addons: result.addons,
          total: Number(result.price?.total ?? 0),
          points: result.points,
          deposit: result.deposit ? { due: result.deposit.due, holdExpiresAt: result.holdExpiresAt } : null
        },
        link: await manageLink(db, { slug: shop.slug, token: result.manageToken, origin }),
        directions: directionsLink({ address: shop.address, mapUrl: shop.map_url })
      });
      result.line = await notifyLine(line.sub, [card], shop.id);
    } catch (error) {
      console.error("[line-notify] card not sent:", error.message);
      result.line = { sent: false, reason: "ERROR" };
    }
  }
  return result;
}

// create_booking reports why in the message, with BK409 / BK422 / BK404 as the code
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POINTS_TEXT = {
  NOT_ENOUGH_POINTS: "คะแนนไม่พอสำหรับรางวัลนี้",
  REWARD_UNAVAILABLE: "รางวัลนี้ใช้ไม่ได้แล้ว",
  TIER_TOO_LOW: "รางวัลนี้สำหรับสมาชิกระดับสูงกว่านี้",
  NOT_A_MEMBER: "ใช้คะแนนได้เมื่อจองผ่าน LINE",
  REWARD_NOT_FOR_THIS: "รางวัลนี้ใช้กับบริการอื่น"
};

function bookingError(error) {
  const kind = { BK409: ["CONFLICT", 409], BK422: ["UNAVAILABLE", 422], BK404: ["NOT_FOUND", 404] }[error?.code];
  if (!kind) return error;
  // the points part (loyalty_hold_for_booking): the booking did not go through either
  if (POINTS_TEXT[error.message]) return new AppError(error.message, `${POINTS_TEXT[error.message]} — ยังไม่ได้จอง ลองเลือกใหม่หรือจองโดยไม่ใช้คะแนน`, 422, { reason: error.message });
  // the coupon part (coupon_hold_for_booking): the booking did not go through either
  if (COUPON_TEXT[error.message]) return new AppError(error.message, `${COUPON_TEXT[error.message]} — ยังไม่ได้จอง ลองใหม่หรือจองโดยไม่ใช้โค้ด`, 422, { reason: error.message });
  return new AppError(kind[0], REASON_TEXT[error.message] ?? error.message, kind[1], { reason: error.message });
}

// LIFF: the page sends the LINE ID token; LINE confirms it and tells us who it is
async function verifyLineIdToken(idToken, db) {
  const clientId = await getSetting(db, "line.login_channel_id"); // saved from /super, else LINE_LOGIN_CHANNEL_ID
  if (!clientId) return null;
  const response = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: idToken, client_id: clientId }),
    signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) return null;
  const claims = await response.json();
  return claims?.sub ? { sub: claims.sub, name: claims.name ?? null } : null;
}

// The client's address as the hosting platform reports it (Vercel sets x-forwarded-for)
function clientKey(request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0].trim() || request.headers.get("x-real-ip") || "unknown";
}

// Per-client limits kept in the database (serverless instances share no memory)
async function rateLimit(db, clientKey, bucket, max, windowSeconds) {
  const keyHash = crypto.createHash("sha256").update(`${bucket}:${clientKey}`).digest("hex");
  const { rows } = await db.query("select public.hit_rate_limit($1, $2, $3) as ok", [keyHash, max, windowSeconds]);
  if (!rows[0].ok) throw new AppError("RATE_LIMITED", "ส่งคำขอถี่เกินไป กรุณารอสักครู่", 429);
}

module.exports = { shopInfo, step, book, rateLimit, clientKey, cleanSelected, verifyLineIdToken, bookingError };
