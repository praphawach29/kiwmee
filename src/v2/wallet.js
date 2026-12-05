// Wallet (migration …003700): shops pay Kiwmee by transfer, the money lands in a balance attached to
// the brand, and packages / add-ons are bought from it. There is no card gateway yet, so a top-up is
// credited automatically once its slip passes every check (money really arrived, into Kiwmee's
// account, not a reused slip, recent); anything else waits for the platform admin.
//
// Every write goes through this module on the server's own connection (the app connects as the
// database owner). Each call starts by proving the signed-in user owns the brand, so a signed-in
// shop can never reach another brand's wallet, and PostgREST cannot credit anything: the wallet
// tables have no write grants and the RPCs are granted to service_role only.

const { AppError, badRequest, forbidden, notFound } = require("../errors");
const { getBookingPool } = require("./db");
const { getSetting, requirePlatformAdmin, requirePlatformAdminId } = require("./platform-settings");
const { readSlip, receiverMatch } = require("./slip-check");
const { promptPayQr } = require("./promptpay");
const { buildSkus, planCatalog, planById, quotePlan, quoteExtraBranch, extraBranchPrice, renewalDecision, PERIOD_DAYS, RENEW_WITHIN_DAYS, PLAN_PRICES, PLAN_MESSAGES } = require("./plans");

const DAY = 24 * 3600 * 1000;
const MIN_TOPUP = 100;
const MAX_TOPUP = 20000;
const SLIP_MAX_BYTES = 1_500_000;
const TOPUP_WINDOW_DAYS = 7;

// What can be bought from the balance, by SKU (`apply` says what the purchase changes). Built from
// the one plan table in ./plans.js so prices live in one place.
const SKUS = buildSkus();

const imageError = (message) => new AppError("INVALID", message, 422);

// PLAN_MESSAGES (LINE messages a month) and PLAN_PRICES (baht a month) come from ./plans.js. The
// counter table keeps what was actually granted; PLAN_MESSAGES is the fallback for older brands.

/**
 * What a brand may send this month and how close it is: { used, total, remaining, percent, level }.
 * level = ok | warn (≥ 80%) | full (≥ 100%). Nothing is blocked here — the shop only sees it.
 */
function quotaOf(plan, usage = {}) {
  const included = Math.max(Number(usage.messagesIncluded) || 0, PLAN_MESSAGES[plan] ?? 0);
  const total = included + (Number(usage.messagesPurchased) || 0);
  const used = Number(usage.messagesUsed) || 0;
  const percent = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
  return {
    used,
    total,
    remaining: Math.max(0, total - used),
    percent,
    level: percent >= 100 ? "full" : percent >= 80 ? "warn" : "ok"
  };
}

/** One transaction on the server's own connection (no RLS): every caller proves brand ownership first. */
async function ownerTx(fn) {
  const client = await getBookingPool().connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function assertOwner(client, brandId, userId) {
  if (typeof brandId !== "string" || !/^[0-9a-f-]{36}$/i.test(brandId)) throw badRequest("แบรนด์ไม่ถูกต้อง");
  const { rows } = await client.query("select 1 from public.brand_members where brand_id = $1 and user_id = $2", [brandId, userId]);
  if (!rows[0]) throw forbidden("เฉพาะเจ้าของแบรนด์เท่านั้น");
  return true;
}

/** The slip against a top-up: enough money for what was asked, to Kiwmee, not reused, recent. */
function judgeTopup(read, { amount, billing, now = new Date() }) {
  if (!read || !read.ok) return { status: "error", reasons: [] };
  const reasons = [];
  if (!read.transRef || read.amount === null) reasons.push("UNREADABLE");
  if (read.amount !== null && Math.round(read.amount * 100) < Math.round(amount * 100)) reasons.push("AMOUNT_LOW");
  if (read.amount !== null && read.amount > MAX_TOPUP) reasons.push("AMOUNT_HIGH");
  const receiver = receiverMatch(billing, read.receiver);
  if (receiver === "mismatch") reasons.push("RECEIVER_MISMATCH");
  if (receiver === "unknown") reasons.push("RECEIVER_UNKNOWN");
  if (read.paidAt) {
    const paid = new Date(read.paidAt).getTime();
    if (paid < now.getTime() - TOPUP_WINDOW_DAYS * DAY) reasons.push("TOO_OLD");
    if (paid > now.getTime() + 10 * 60 * 1000) reasons.push("IN_FUTURE");
  }
  if (read.duplicate) reasons.push("DUPLICATE");
  return { status: reasons.length ? "failed" : "passed", reasons };
}

async function billingInfo(client) {
  const promptPay = await getSetting(client, "billing.promptpay");
  const accountName = await getSetting(client, "billing.account_name");
  const bank = await getSetting(client, "billing.bank");
  return {
    paymentInfo: { promptPay: promptPay ?? undefined, accountNumber: bank?.replace(/[^0-9]/g, "") || undefined, accountName: accountName ?? undefined },
    shown: { promptPay, accountName, bank }
  };
}

async function planOf(client, brandId) {
  const { rows: [row] } = await client.query(
    `select p.plan, p.valid_until, (p.valid_until is not null and p.valid_until < now()) as expired,
            public.brand_plan(p.brand_id) as effective, coalesce(p.complimentary, false) as complimentary,
            p.cycle, p.auto_renew, p.next_plan, p.next_cycle, p.trial, p.grace_until, p.extra_branches
       from public.brand_plans p where p.brand_id = $1`,
    [brandId]
  );
  return row ?? { plan: "free", valid_until: null, expired: false, effective: "free", complimentary: false };
}

async function usageOf(client, brandId) {
  const { rows: [row] } = await client.query(
    `select period::text as period, messages_used, messages_included, messages_purchased, slips_used
       from public.usage_counters
      where brand_id = $1 and period = date_trunc('month', (now() at time zone 'Asia/Bangkok'))::date`,
    [brandId]
  );
  const { rows: [slips] } = await client.query(
    `select coalesce(sum(100), 0)::int as purchased
       from public.wallet_orders
      where brand_id = $1 and sku = 'slip:100' and status = 'paid'
        and created_at >= date_trunc('month', (now() at time zone 'Asia/Bangkok'))`,
    [brandId]
  );
  return {
    period: row?.period ?? null,
    messagesUsed: row?.messages_used ?? 0,
    messagesIncluded: row?.messages_included ?? 0,
    messagesPurchased: row?.messages_purchased ?? 0,
    slipsUsed: row?.slips_used ?? 0,
    slipsPurchased: slips?.purchased ?? 0
  };
}

/**
 * What a brand uses of its plan's limits right now: online bookings made this Bangkok month (the
 * shop's own entries don't count), active resources, people with dashboard access, branches.
 */
async function brandCounts(client, brandId) {
  const { rows: [counts] } = await client.query(
    `select (select count(*)::int from public.bookings k join public.businesses b on b.id = k.business_id
              where b.brand_id = $1 and k.source <> 'admin'
                and k.created_at >= date_trunc('month', (now() at time zone 'Asia/Bangkok')) at time zone 'Asia/Bangkok') as bookings,
            (select count(*)::int from public.resources r join public.businesses b on b.id = r.business_id
              where b.brand_id = $1 and r.active) as resources,
            (select count(distinct m.user_id)::int from public.business_members m join public.businesses b on b.id = m.business_id
              where b.brand_id = $1) as members,
            (select count(*)::int from public.businesses b where b.brand_id = $1) as branches`,
    [brandId]
  );
  return counts ?? { bookings: 0, resources: 0, members: 0, branches: 0 };
}

/** Everything the wallet page shows for one brand. */
async function walletOf(brandId, userId) {
  return ownerTx(async (client) => {
    await assertOwner(client, brandId, userId);
    const [{ rows: [account] }, plan, usage, { rows: entries }, { rows: topups }, { rows: orders }, billing] = await Promise.all([
      client.query("select balance::float8 as balance, updated_at from public.wallet_accounts where brand_id = $1", [brandId]),
      planOf(client, brandId),
      usageOf(client, brandId),
      client.query(
        `select id, kind, amount::float8 as amount, balance_after::float8 as balance_after, note, created_at
           from public.wallet_entries where brand_id = $1 order by created_at desc limit 20`,
        [brandId]
      ),
      client.query(
        `select id, amount::float8 as amount, status, check_status, check_reasons, credit_amount::float8 as credit_amount, created_at, credited_at
           from public.wallet_topups where brand_id = $1 order by created_at desc limit 10`,
        [brandId]
      ),
      client.query(
        `select id, sku, amount::float8 as amount, status, service_status, service_note, created_at from public.wallet_orders
          where brand_id = $1 order by created_at desc limit 10`,
        [brandId]
      ),
      billingInfo(client)
    ]);
    const counts = await brandCounts(client, brandId);
    const { rows: [cap] } = await client.query("select public.brand_branch_cap($1) as cap", [brandId]);
    counts.branchCap = cap?.cap ?? null;
    const planDaysLeft = plan.valid_until ? Math.ceil((new Date(plan.valid_until) - new Date()) / DAY) : null;
    return {
      balance: account?.balance ?? 0,
      plan,
      planWarn: planDaysLeft == null ? null : planDaysLeft <= 0 ? "หมดอายุแล้ว" : planDaysLeft <= 14 ? `เหลือ ${planDaysLeft} วัน` : null,
      usage,
      quota: quotaOf(plan.effective, usage),
      entries,
      topups,
      orders,
      packs: Object.entries(SKUS).map(([sku, s]) => ({ sku, ...s })),
      catalog: planCatalog(),
      planName: planById(plan.effective).name,
      planDaysLeft,
      counts,
      branchQuote: quoteExtraBranch(plan),
      payTo: billing.shown,
      limits: { min: MIN_TOPUP, max: MAX_TOPUP }
    };
  });
}

function cleanAmount(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_TOPUP || n > MAX_TOPUP) {
    throw invalidAmount();
  }
  return n;
}

const invalidAmount = () => new AppError("INVALID", `ยอดเติมเงินต้องเป็นจำนวนเต็ม ${MIN_TOPUP}–${MAX_TOPUP} บาท`, 422);

/**
 * The shop sends money, then uploads the slip. If EasySlip reads it and every check passes, the
 * wallet is credited in the same request. Otherwise the slip is kept as "pending" with the reasons,
 * for the platform admin to approve or reject.
 */
async function submitTopup(brandId, userId, { amount, image, mime } = {}) {
  const value = cleanAmount(amount);
  if (!Buffer.isBuffer(image) || !image.length) throw imageError("แนบรูปสลิป");
  if (image.length > SLIP_MAX_BYTES) throw imageError("รูปสลิปใหญ่เกิน 1.5 MB");

  let jpeg;
  let webp;
  try {
    const sharp = require("sharp");
    const input = sharp(image, { failOn: "error" }).rotate();
    jpeg = await input.clone().jpeg({ quality: 80 }).toBuffer();
    webp = await input.clone().webp({ quality: 80 }).toBuffer();
  } catch {
    throw imageError("รูปสลิปอ่านไม่ได้ — ใช้รูป JPEG/PNG/WebP");
  }
  if (!jpeg?.length || jpeg.length > SLIP_MAX_BYTES) throw imageError("รูปสลิปใหญ่เกิน 1.5 MB");

  return ownerTx(async (client) => {
    await assertOwner(client, brandId, userId);
    const billing = await billingInfo(client);
    const read = await readSlip(client, jpeg); // null when no EasySlip key is set
    const verdict = read ? judgeTopup(read, { amount: value, billing: billing.paymentInfo }) : { status: null, reasons: [] };
    const receiverText = read?.ok
      ? [read.receiver?.name, read.receiver?.proxy ?? read.receiver?.account].filter(Boolean).join(" · ") || null
      : null;

    let topup;
    try {
      const { rows: [row] } = await client.query(
        `insert into public.wallet_topups (brand_id, amount, slip, check_status, check_reasons, trans_ref, receiver_text, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         returning id, status, amount::float8 as amount`,
        [brandId, value, webp, verdict.status, verdict.reasons, read?.ok ? read.transRef : null, receiverText, userId]
      );
      topup = row;
    } catch (error) {
      if (error.code === "23505") throw new AppError("CONFLICT", "สลิปนี้ถูกใช้เติมเงินไปแล้ว", 409, { reason: "DUPLICATE" });
      throw error;
    }

    if (verdict.status !== "passed") {
      return { status: "pending", topupId: topup.id, reasons: verdict.reasons, checked: Boolean(read), balance: null };
    }

    const { rows: [credited] } = await client.query("select public.wallet_apply_topup($1, $2, $3, $4) as result", [
      topup.id,
      read.amount,
      read.transRef,
      receiverText
    ]);
    return {
      status: "credited",
      topupId: topup.id,
      credited: read.amount,
      balance: Number(credited.result.balance),
      reasons: []
    };
  });
}

/**
 * A PromptPay QR for Kiwmee's account with the top-up amount already in it, so the shop scans it in
 * a bank app instead of typing the number and the amount. null when no PromptPay is set in /super.
 */
async function topupQr(brandId, userId, amount) {
  const value = cleanAmount(amount);
  return ownerTx(async (client) => {
    await assertOwner(client, brandId, userId);
    const billing = await billingInfo(client);
    const qr = await promptPayQr(billing.shown.promptPay, value).catch(() => null);
    return { amount: value, qr, payTo: billing.shown };
  });
}

/**
 * Renew every paid plan that is due, from the brand's wallet (src/v2/plans.js renewalDecision):
 * within 3 days of its end, or in its 7 grace days. A wallet that cannot pay when the end passes
 * starts the grace days; then the plan is free (and plan_sync pauses what it no longer includes).
 * Runs every hour (src/v2/line-reminders.js) — safe to call often.
 */
async function renewDuePlans(now = new Date()) {
  return ownerTx(async (client) => {
    const { rows } = await client.query(
      `select p.brand_id, p.plan, p.cycle, p.valid_until as "validUntil", p.grace_until as "graceUntil",
              p.auto_renew as "autoRenew", p.next_plan as "nextPlan", p.next_cycle as "nextCycle", p.extra_branches as "extraBranches",
              coalesce(p.complimentary, false) as complimentary, coalesce(a.balance, 0)::float8 as balance
         from public.brand_plans p
         left join public.wallet_accounts a on a.brand_id = p.brand_id
        where p.plan <> 'free' and p.valid_until is not null and not coalesce(p.complimentary, false)
          and p.valid_until <= now() + interval '${RENEW_WITHIN_DAYS} days'
          and (p.grace_until is null or p.grace_until > now())`
    );
    const counts = { checked: rows.length, renewed: 0, short: 0, grace: 0, ended: 0 };
    for (const row of rows) {
      const decision = renewalDecision(row, now);
      if (decision.action === "short") {
        counts.short += 1;
        continue;
      }
      if (decision.action === "grace") {
        counts.grace += 1;
        await client.query("update public.brand_plans set grace_until = $2 where brand_id = $1 and grace_until is null", [row.brand_id, decision.graceUntil]);
        console.warn(`[wallet] brand ${row.brand_id}: plan ended, wallet ${row.balance} < ${decision.amount} — 7 grace days`);
        continue;
      }
      if (decision.action === "end") {
        counts.ended += 1;
        continue;
      }
      if (decision.action !== "renew") continue;
      const sku = decision.cycle === "year" ? `plan:${decision.plan}:year` : `plan:${decision.plan}`;
      const { rows: [order] } = await client.query(
        "insert into public.wallet_orders (brand_id, sku, amount) values ($1, $2, $3) returning id",
        [row.brand_id, sku, decision.amount]
      );
      await client.query("select public.wallet_charge($1, $2, 'purchase', $3, $4)", [
        row.brand_id,
        decision.amount,
        order.id,
        `ต่ออายุแพ็กเกจ${planById(decision.plan).name} ${decision.cycle === "year" ? "1 ปี" : "1 เดือน"} อัตโนมัติ${row.extraBranches > 0 ? ` (รวมสาขาเพิ่ม ${row.extraBranches})` : ""}`
      ]);
      // the next period runs on from the end (grace days already used are part of it)
      await client.query(
        `update public.brand_plans
            set plan = $2, cycle = $3, valid_until = valid_until + make_interval(days => $4),
                next_plan = null, next_cycle = null, grace_until = null, trial = false
          where brand_id = $1`,
        [row.brand_id, decision.plan, decision.cycle, PERIOD_DAYS[decision.cycle]]
      );
      await client.query("select public.usage_add($1, 0, 0, $2, 0)", [row.brand_id, PLAN_MESSAGES[decision.plan] ?? 0]);
      counts.renewed += 1;
    }
    // what each brand has switched on follows its plan (pause / resume), every hour
    const { rows: [synced] } = await client.query("select public.plan_sync_all() as changed");
    counts.synced = synced?.changed ?? 0;
    return counts;
  });
}

/**
 * The plan part of a purchase, from the brand's current plan (src/v2/plans.js quotePlan): what it
 * costs today and until when. A cheaper plan or a shorter cycle is not bought: it is scheduled
 * with setPlanOptions() for the next renewal, so a shop never loses days it paid for.
 */
async function planQuote(client, brandId, item, now = new Date()) {
  const current = await planOf(client, brandId);
  const quote = quotePlan(current, item.plan, item.cycle ?? "month", now);
  if (quote.mode === "schedule") {
    throw new AppError("INVALID", "แพ็กเกจที่ถูกกว่าหรือรอบที่สั้นกว่าเริ่มได้รอบถัดไป — ตั้งเปลี่ยนรอบหน้าแทน", 422, { reason: "SCHEDULE_INSTEAD" });
  }
  return { current, quote };
}

const PLAN_MODE_TEXT = { new: "", after_free: " (ต่อจากช่วงใช้ฟรี)", renew: " (ต่ออายุ)", upgrade: " (อัปเกรด จ่ายส่วนต่าง)", switch: " (เปลี่ยนเป็นรายปี หักส่วนที่เหลือ)" };

const BRANCH_REFUSAL = {
  NEEDS_PAID_PLAN: "สาขาเพิ่มต่อพร้อมแพ็กเกจแบบเสียเงิน — ซื้อแพ็กเกจเริ่มต้น/โปร/สมาชิกก่อน (แพ็กเกจฟรี ช่วงทดลอง และแพ็กเกจที่ Kiwmee ให้ฟรีใช้ไม่ได้)",
  MAX_EXTRA_BRANCHES: "ซื้อสาขาเพิ่มได้สูงสุด 10 สาขา — ติดต่อ Kiwmee หากต้องการมากกว่านี้"
};

/**
 * Buy a plan period, an add-on pack, an extra branch or the set-up service from the balance.
 * `input.note` = what the owner wants done, for the set-up service.
 */
async function buy(brandId, userId, sku, input = {}) {
  const item = SKUS[sku];
  if (!item) throw badRequest("ไม่พบสินค้านี้");
  const serviceNote = item.apply === "service" ? String(input?.note ?? "").trim() : null;
  if (item.apply === "service" && (serviceNote.length < 5 || serviceNote.length > 500)) {
    throw badRequest("บอกเราสั้น ๆ (5–500 ตัวอักษร) ว่าอยากให้ตั้งค่าอะไรให้");
  }

  return ownerTx(async (client) => {
    await assertOwner(client, brandId, userId);
    let amount = item.amount;
    let label = item.label;
    let plan = null;
    if (item.apply === "plan") {
      plan = await planQuote(client, brandId, item);
      amount = plan.quote.amount;
      label = `${item.label}${PLAN_MODE_TEXT[plan.quote.mode] ?? ""}`;
    }
    let branch = null;
    if (item.apply === "branch") {
      await client.query("select 1 from public.brand_plans where brand_id = $1 for update", [brandId]);
      branch = quoteExtraBranch(await planOf(client, brandId));
      if (branch.error) throw new AppError("INVALID", BRANCH_REFUSAL[branch.error], 422, { reason: branch.error });
      amount = branch.amount;
      label = `${item.label} (คิดตามวันที่เหลือของรอบ)`;
    }
    const { rows: [order] } = await client.query(
      `insert into public.wallet_orders (brand_id, sku, amount, created_by, service_status, service_note)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [brandId, sku, amount, userId, serviceNote ? "pending" : null, serviceNote]
    );
    let charged;
    try {
      const { rows: [row] } = await client.query("select public.wallet_charge($1, $2, 'purchase', $3, $4) as result", [
        brandId,
        amount,
        order.id,
        label
      ]);
      charged = Number(row.result.balance);
    } catch (error) {
      if (error.message === "INSUFFICIENT_BALANCE") {
        throw new AppError("INVALID", "ยอดเงินในกระเป๋าไม่พอ — เติมเงินก่อน", 422, { reason: "INSUFFICIENT_BALANCE" });
      }
      throw error;
    }

    if (item.apply === "plan") {
      await client.query(
        `update public.brand_plans
            set plan = $2, cycle = $3, valid_until = $4, complimentary = false, trial = false,
                grace_until = null, next_plan = null, next_cycle = null, auto_renew = true
          where brand_id = $1`,
        [brandId, item.plan, plan.quote.cycle, plan.quote.validUntil]
      );
      // the month's message allowance follows the plan (the counter keeps what was granted)
      await client.query("select public.usage_add($1, 0, 0, $2, 0)", [brandId, PLAN_MESSAGES[item.plan] ?? 0]);
      await client.query("select public.plan_sync($1)", [brandId]);
    }
    if (item.apply === "messages") {
      await client.query("select public.usage_add($1, 0, 0, 0, $2)", [brandId, item.count]);
    }
    if (item.apply === "branch") {
      await client.query("update public.brand_plans set extra_branches = extra_branches + 1 where brand_id = $1", [brandId]);
    }
    const { rows: [usage] } = await client.query(
      `select messages_used, messages_included, messages_purchased, slips_used from public.usage_counters
        where brand_id = $1 and period = date_trunc('month', (now() at time zone 'Asia/Bangkok'))::date`,
      [brandId]
    );
    return {
      sku, label, paid: amount, balance: charged, orderId: order.id, usage: usage ?? null,
      plan: plan ? { mode: plan.quote.mode, validUntil: plan.quote.validUntil, cycle: plan.quote.cycle } : null,
      service: item.apply === "service",
      extraBranch: item.apply === "branch"
    };
  });
}

/**
 * The owner's choices for what happens at the end of the period: { autoRenew, nextPlan, nextCycle }.
 * nextPlan = a plan to switch to at the next renewal (cheaper, or a different cycle), null = keep the
 * current one, "free" = do not renew. Nothing is charged here.
 */
async function setPlanOptions(brandId, userId, input = {}) {
  return ownerTx(async (client) => {
    await assertOwner(client, brandId, userId);
    const current = await planOf(client, brandId);
    if (current.effective === "free" || current.complimentary) {
      throw new AppError("INVALID", "ตั้งค่าการต่ออายุได้เมื่อมีแพ็กเกจที่จ่ายเงินอยู่", 422, { reason: "NO_PAID_PLAN" });
    }
    const ids = ["free", "starter", "pro", "loyalty"];
    const nextPlan = input.nextPlan === undefined ? current.next_plan ?? null : input.nextPlan;
    const nextCycle = input.nextCycle === undefined ? current.next_cycle ?? null : input.nextCycle;
    if (nextPlan !== null && !ids.includes(nextPlan)) throw badRequest("แพ็กเกจไม่ถูกต้อง");
    if (nextCycle !== null && !["month", "year"].includes(nextCycle)) throw badRequest("รอบไม่ถูกต้อง");
    const autoRenew = input.autoRenew === undefined ? current.auto_renew !== false : input.autoRenew === true;
    await client.query(
      "update public.brand_plans set auto_renew = $2, next_plan = $3, next_cycle = $4 where brand_id = $1",
      [brandId, autoRenew && nextPlan !== "free", nextPlan === current.plan && (nextCycle ?? current.cycle) === current.cycle ? null : nextPlan, nextCycle]
    );
    return planOf(client, brandId);
  });
}

/** Count messages the server sent for a brand (called after a successful push; never throws). */
async function recordMessages(brandId, count = 1) {
  try {
    await getBookingPool().query("select public.usage_add($1, $2)", [brandId, Math.max(1, count)]);
  } catch (error) {
    console.error("[wallet] usage not counted:", error.message);
  }
}

/** Count one automatic slip check for a brand (used by booking deposits as well as top-ups). */
async function recordSlipCheck(brandId) {
  try {
    await getBookingPool().query("select public.usage_add($1, 0, 1)", [brandId]);
  } catch (error) {
    console.error("[wallet] slip usage not counted:", error.message);
  }
}

/** A brand at 100% of its month's messages may not send more cards; bookings and bills still work. */
function messageAllowed(quota) {
  return !quota || quota.level !== "full";
}

/**
 * What a shop's brand may still send this month: { brandId, quota, allowed }. A shop that has run out
 * keeps taking bookings — only the LINE cards stop (the customer still has the page and the link).
 */
async function allowanceForBusiness(db, businessId) {
  try {
    const { rows: [row] } = await db.query(
      `select b.brand_id, public.brand_plan(b.brand_id) as plan,
              coalesce(u.messages_used, 0) as used,
              coalesce(u.messages_included, 0) as included,
              coalesce(u.messages_purchased, 0) as purchased
         from public.businesses b
         left join public.usage_counters u
                on u.brand_id = b.brand_id
               and u.period = date_trunc('month', (now() at time zone 'Asia/Bangkok'))::date
        where b.id = $1`,
      [businessId]
    );
    if (!row?.brand_id) return null;
    const quota = quotaOf(row.plan, { messagesUsed: row.used, messagesIncluded: row.included, messagesPurchased: row.purchased });
    return { brandId: row.brand_id, quota, allowed: messageAllowed(quota) };
  } catch (error) {
    // never stop a card because the counter could not be read
    console.error("[wallet] quota not read:", error.message);
    return null;
  }
}

/** One LINE push went out for a shop: count it on the brand's month. Never throws. */
async function meterMessage(db, businessId, count = 1) {
  try {
    const { rows } = await db.query("select brand_id from public.businesses where id = $1", [businessId]);
    const brand = rows[0]?.brand_id;
    if (brand) await db.query("select public.usage_add($1, $2)", [brand, Math.max(1, count)]);
  } catch (error) {
    console.error("[wallet] message not counted:", error.message);
  }
}

/**
 * The slips waiting for a human (plus the last few that were decided), for /super.
 * Reads across brands, so it runs on the server's own connection after proving the caller is a
 * platform admin — the wallet tables' RLS only shows a brand's own rows.
 */
async function listTopups(userId, { limit = 40 } = {}) {
  return ownerTx(async (client) => {
    await requirePlatformAdminId(client, userId);
    const { rows } = await client.query(
      `select t.id, t.amount::float8 as amount, t.status, t.check_status, t.check_reasons,
              t.credit_amount::float8 as credit_amount, t.trans_ref, t.receiver_text,
              t.created_at, t.credited_at, t.reviewed_by, b.id as brand_id, b.name as brand_name,
              (select count(*)::int from public.wallet_topups p where p.status = 'pending') as pending_count
         from public.wallet_topups t join public.brands b on b.id = t.brand_id
        order by (t.status = 'pending') desc, t.created_at desc
        limit $1`,
      [Math.min(Math.max(Number(limit) || 40, 1), 200)]
    );
    return { topups: rows, pending: rows[0]?.pending_count ?? 0 };
  });
}

/** Approve (credit the wallet) or reject one slip. Only a platform admin can do this. */
async function reviewTopup(adminUserId, topupId, action) {
  if (action !== "approve" && action !== "reject") throw badRequest("คำสั่งไม่ถูกต้อง");
  return ownerTx(async (client) => {
    await requirePlatformAdminId(client, adminUserId);
    const { rows: [topup] } = await client.query("select * from public.wallet_topups where id = $1 for update", [topupId]);
    if (!topup) throw notFound("ไม่พบรายการเติมเงินนี้");

    if (action === "reject") {
      if (topup.status === "credited") throw badRequest("รายการนี้เติมเงินไปแล้ว ย้อนกลับไม่ได้");
      const { rows: [row] } = await client.query(
        "update public.wallet_topups set status = 'rejected', reviewed_by = $2 where id = $1 returning status",
        [topupId, adminUserId]
      );
      return { id: topupId, status: row.status };
    }

    if (topup.status === "credited") {
      const { rows: [account] } = await client.query("select balance::float8 as balance from public.wallet_accounts where brand_id = $1", [topup.brand_id]);
      return { id: topupId, status: "credited", balance: account?.balance ?? 0, already: true };
    }
    if (topup.status !== "pending") throw badRequest("รายการนี้ปิดแล้ว");

    const { rows: [credited] } = await client.query("select public.wallet_apply_topup($1, $2, $3, $4) as result", [
      topupId,
      topup.amount,
      topup.trans_ref,
      topup.receiver_text
    ]);
    await client.query("update public.wallet_topups set reviewed_by = $2 where id = $1", [topupId, adminUserId]);
    return { id: topupId, status: "credited", credited: Number(topup.amount), balance: Number(credited.result.balance) };
  });
}

/** Orders for the "set up my shop" service, pending first — for the platform admin. */
async function listServices(userId, { limit = 100 } = {}) {
  return ownerTx(async (client) => {
    await requirePlatformAdminId(client, userId);
    const { rows } = await client.query(
      `select o.id, o.amount::float8 as amount, o.service_status, o.service_note, o.created_at, o.service_done_at,
              b.id as brand_id, b.name as brand_name,
              (select count(*)::int from public.wallet_orders p where p.service_status = 'pending') as pending_count
         from public.wallet_orders o join public.brands b on b.id = o.brand_id
        where o.service_status is not null
        order by (o.service_status = 'pending') desc, o.created_at desc
        limit $1`,
      [Math.min(Math.max(Number(limit) || 100, 1), 300)]
    );
    return { services: rows, pending: rows[0]?.pending_count ?? 0 };
  });
}

/** Mark a set-up order done (safe to repeat). Only a platform admin can do this. */
async function completeService(adminUserId, orderId) {
  return ownerTx(async (client) => {
    await requirePlatformAdminId(client, adminUserId);
    const { rows: [order] } = await client.query(
      "select id, service_status from public.wallet_orders where id = $1 and service_status is not null for update",
      [orderId]
    );
    if (!order) throw notFound("ไม่พบงานตั้งค่าร้านนี้");
    if (order.service_status !== "done") {
      await client.query(
        "update public.wallet_orders set service_status = 'done', service_done_at = now(), service_done_by = $2 where id = $1",
        [orderId, adminUserId]
      );
    }
    return { id: orderId, status: "done", already: order.service_status === "done" };
  });
}

module.exports = { listServices, completeService, ownerTx, topupQr, brandCounts, setPlanOptions, SKUS, PLAN_MESSAGES, PLAN_PRICES, renewalDecision, renewDuePlans, quotaOf, messageAllowed, allowanceForBusiness, walletOf, submitTopup, buy, judgeTopup, recordMessages, recordSlipCheck, meterMessage, listTopups, reviewTopup, MIN_TOPUP, MAX_TOPUP };
