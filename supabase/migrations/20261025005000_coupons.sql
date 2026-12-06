-- Coupons (docs/DESIGN_BOOKING_V3_PLAN.md, v3-B): a shop's own discount codes.
--
-- The owner makes a code (percent or baht off, a minimum spend, a period, a limit in all and one per
-- customer). The customer types it when booking: it is set aside with the booking (a 'held' use, like
-- the points of …003200) and taken off at the desk when the bill is paid. The desk can also type a code
-- on any bill. A coupon and a points reward cannot share a bill.
--   coupons       the codes (members read, the owner writes)
--   coupon_uses   who used which code: held (booking) → applied (open bill) → used (bill closed),
--                 released when the booking is called off or the bill is voided
-- Errors use the booking RPC codes: BK404 NOT_FOUND, BK422 with a reason (COUPON_NOT_FOUND, COUPON_INACTIVE,
-- COUPON_NOT_STARTED, COUPON_EXPIRED, COUPON_MIN_SPEND, COUPON_USED_UP, COUPON_ALREADY_USED,
-- COUPON_WITH_REWARD, COUPON_APPLIED, ALREADY_HELD, NOT_CHANGEABLE).
-- IMPORTANT: run on Kiwmee BEFORE deploying the code. Safe to run again.

create table if not exists public.coupons (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  code text not null check (code ~ '^[A-Z0-9_-]{3,20}$'),
  title text not null check (length(trim(title)) between 1 and 80),
  kind text not null check (kind in ('percent', 'baht')),
  value numeric(10,2) not null check (value > 0 and (kind = 'baht' or value <= 100)),
  max_discount numeric(10,2) check (max_discount is null or max_discount > 0),   -- a cap on a percent coupon
  min_spend numeric(10,2) not null default 0 check (min_spend >= 0),
  starts_at timestamptz,
  ends_at timestamptz,
  max_uses int check (max_uses is null or max_uses > 0),                        -- in all; null = no limit
  per_customer int not null default 1 check (per_customer > 0),
  listed boolean not null default true,                                          -- shown on the customer's coupon page
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (business_id, code),
  unique (id, business_id),
  check (ends_at is null or starts_at is null or ends_at > starts_at)
);

create table if not exists public.coupon_uses (
  id uuid primary key default gen_random_uuid(),
  coupon_id uuid not null,
  business_id uuid not null,
  customer_id uuid,
  booking_id uuid references public.bookings(id) on delete set null,
  bill_id uuid references public.bills(id) on delete set null,
  status text not null check (status in ('held', 'applied', 'used', 'released')),
  discount numeric(12,2) not null check (discount >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (coupon_id, business_id) references public.coupons(id, business_id) on delete cascade
);
create index if not exists coupon_uses_coupon_idx on public.coupon_uses(coupon_id) where status <> 'released';
create unique index if not exists coupon_uses_one_per_booking on public.coupon_uses(booking_id) where booking_id is not null and status in ('held', 'applied', 'used');
create unique index if not exists coupon_uses_one_per_bill on public.coupon_uses(bill_id) where bill_id is not null and status in ('applied', 'used');

alter table public.coupons enable row level security;
alter table public.coupon_uses enable row level security;
drop policy if exists coupons_select on public.coupons;
create policy coupons_select on public.coupons for select to authenticated using (public.is_business_member(business_id));
drop policy if exists coupons_owner_insert on public.coupons;
create policy coupons_owner_insert on public.coupons for insert to authenticated with check (public.is_business_owner(business_id));
drop policy if exists coupons_owner_update on public.coupons;
create policy coupons_owner_update on public.coupons for update to authenticated
  using (public.is_business_owner(business_id)) with check (public.is_business_owner(business_id));
drop policy if exists coupon_uses_select on public.coupon_uses;
create policy coupon_uses_select on public.coupon_uses for select to authenticated using (public.is_business_member(business_id));
revoke all on public.coupons, public.coupon_uses from anon;
revoke all on public.coupons, public.coupon_uses from authenticated;
grant select, insert, update on public.coupons to authenticated;
grant select on public.coupon_uses to authenticated;
grant all on public.coupons, public.coupon_uses to service_role;

-- ---------- what a coupon takes off ----------
create or replace function public.coupon_value(p_kind text, p_value numeric, p_max numeric, p_subtotal numeric)
returns numeric
language sql
immutable
as $$
  select round(least(greatest(coalesce(p_subtotal, 0), 0),
                     case when p_kind = 'percent' then least(coalesce(p_subtotal, 0) * p_value / 100, coalesce(p_max, 1000000000000)) else p_value end), 2)
$$;

-- uses that count against a coupon's limits (a held use of a booking called off or run out does not);
-- p_booking / p_bill leave out the very use being checked again
create or replace function public.coupon_live_uses(p_coupon_id uuid, p_customer_id uuid default null, p_booking_id uuid default null, p_bill_id uuid default null)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select count(*)::int
    from public.coupon_uses u
    left join public.bookings bk on bk.id = u.booking_id
   where u.coupon_id = p_coupon_id and u.status in ('held', 'applied', 'used')
     and (p_customer_id is null or u.customer_id = p_customer_id)
     and not (p_booking_id is not null and u.booking_id = p_booking_id)
     and not (p_bill_id is not null and u.bill_id = p_bill_id)
     and (u.status <> 'held' or bk.id is null
          or (bk.status not in ('cancelled', 'no_show', 'expired') and not (bk.status = 'held' and bk.hold_expires_at < now())))
$$;

-- Can this code be used for this amount by this customer? Returns what it would take off, or says why not.
create or replace function public.coupon_check(
  p_business_id uuid,
  p_code text,
  p_subtotal numeric,
  p_customer_id uuid default null,
  p_booking_id uuid default null,
  p_bill_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_c public.coupons;
begin
  select * into v_c from public.coupons where business_id = p_business_id and code = upper(trim(coalesce(p_code, '')));
  if not found then raise exception using errcode = 'BK422', message = 'COUPON_NOT_FOUND'; end if;
  if not v_c.active then raise exception using errcode = 'BK422', message = 'COUPON_INACTIVE'; end if;
  if v_c.starts_at is not null and v_c.starts_at > now() then raise exception using errcode = 'BK422', message = 'COUPON_NOT_STARTED'; end if;
  if v_c.ends_at is not null and v_c.ends_at <= now() then raise exception using errcode = 'BK422', message = 'COUPON_EXPIRED'; end if;
  if coalesce(p_subtotal, 0) < v_c.min_spend then raise exception using errcode = 'BK422', message = 'COUPON_MIN_SPEND'; end if;
  if v_c.max_uses is not null and public.coupon_live_uses(v_c.id, null, p_booking_id, p_bill_id) >= v_c.max_uses then
    raise exception using errcode = 'BK422', message = 'COUPON_USED_UP';
  end if;
  if p_customer_id is not null and public.coupon_live_uses(v_c.id, p_customer_id, p_booking_id, p_bill_id) >= v_c.per_customer then
    raise exception using errcode = 'BK422', message = 'COUPON_ALREADY_USED';
  end if;
  return jsonb_build_object('coupon_id', v_c.id, 'code', v_c.code, 'title', v_c.title, 'kind', v_c.kind, 'value', v_c.value,
                            'max_discount', v_c.max_discount, 'min_spend', v_c.min_spend,
                            'discount', public.coupon_value(v_c.kind, v_c.value, v_c.max_discount, p_subtotal));
end;
$$;

-- Set a code aside for a booking made online (the server, inside the same statement as the booking)
create or replace function public.coupon_hold_for_booking(p_booking_id uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_booking record;
  v_res jsonb;
begin
  select b.id, b.business_id, b.customer_id, coalesce((b.price_snapshot->>'total')::numeric, 0) as total into v_booking
    from public.bookings b where b.id = p_booking_id;
  if not found then raise exception using errcode = 'BK404', message = 'NOT_FOUND'; end if;
  if exists (select 1 from public.coupon_uses where booking_id = p_booking_id and status in ('held', 'applied', 'used')) then
    raise exception using errcode = 'BK422', message = 'ALREADY_HELD';
  end if;
  if (select points from public.loyalty_booking_hold(p_booking_id)) > 0 then
    raise exception using errcode = 'BK422', message = 'COUPON_WITH_REWARD';
  end if;
  -- one at a time per code, so the limits hold when two customers use the last one together
  perform 1 from public.coupons where business_id = v_booking.business_id and code = upper(trim(coalesce(p_code, ''))) for update;
  v_res := public.coupon_check(v_booking.business_id, p_code, v_booking.total, v_booking.customer_id, p_booking_id, null);
  insert into public.coupon_uses (coupon_id, business_id, customer_id, booking_id, status, discount)
  values ((v_res->>'coupon_id')::uuid, v_booking.business_id, v_booking.customer_id, p_booking_id, 'held', (v_res->>'discount')::numeric);
  return v_res;
end;
$$;

-- At the desk: put a code on an open bill (null or blank takes it off). Replaces the one the customer
-- set aside when booking.
create or replace function public.bill_apply_coupon(p_bill_id uuid, p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bill public.bills;
  v_res jsonb;
begin
  select * into v_bill from public.bills where id = p_bill_id for update;
  if not found then raise exception using errcode = 'BK404', message = 'NOT_FOUND'; end if;
  perform public.booking_assert_access(v_bill.business_id);
  if v_bill.status <> 'open' then raise exception using errcode = 'BK422', message = 'NOT_CHANGEABLE'; end if;

  -- whatever was on the bill or set aside by the booking goes back first (rolled back if the new code fails)
  if exists (select 1 from public.coupon_uses where bill_id = p_bill_id and status = 'applied') and v_bill.reward_id is null then
    update public.bills set discount = 0 where id = p_bill_id;
  end if;
  update public.coupon_uses set status = 'released', updated_at = now()
   where status in ('held', 'applied') and (bill_id = p_bill_id or (v_bill.booking_id is not null and booking_id = v_bill.booking_id));

  if nullif(trim(coalesce(p_code, '')), '') is null then
    return public.bill_result(p_bill_id);
  end if;
  if v_bill.reward_id is not null then raise exception using errcode = 'BK422', message = 'COUPON_WITH_REWARD'; end if;
  perform 1 from public.coupons where business_id = v_bill.business_id and code = upper(trim(p_code)) for update;
  v_res := public.coupon_check(v_bill.business_id, p_code, v_bill.subtotal, v_bill.customer_id, v_bill.booking_id, p_bill_id);
  insert into public.coupon_uses (coupon_id, business_id, customer_id, booking_id, bill_id, status, discount)
  values ((v_res->>'coupon_id')::uuid, v_bill.business_id, v_bill.customer_id, v_bill.booking_id, p_bill_id, 'applied', (v_res->>'discount')::numeric);
  update public.bills set discount = (v_res->>'discount')::numeric where id = p_bill_id;
  return public.bill_result(p_bill_id);
end;
$$;

-- The amount changes on a bill with a coupon (the customer added a service): the discount follows
create or replace function public.coupon_on_bill_amount()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_use public.coupon_uses;
  v_c public.coupons;
begin
  if new.subtotal is not distinct from old.subtotal then return new; end if;
  select * into v_use from public.coupon_uses where bill_id = new.id and status = 'applied';
  if not found then return new; end if;
  select * into v_c from public.coupons where id = v_use.coupon_id;
  if new.subtotal < v_c.min_spend then raise exception using errcode = 'BK422', message = 'COUPON_MIN_SPEND'; end if;
  new.discount := public.coupon_value(v_c.kind, v_c.value, v_c.max_discount, new.subtotal);
  update public.coupon_uses set discount = new.discount, updated_at = now() where id = v_use.id;
  return new;
end;
$$;
drop trigger if exists bills_coupon_amount on public.bills;
create trigger bills_coupon_amount before update of subtotal on public.bills
  for each row execute function public.coupon_on_bill_amount();

-- A bill closed: the coupon is used (one only set aside by the booking, never put on the bill, is given back).
-- A bill voided: the coupon is given back.
create or replace function public.coupon_on_bill_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status is not distinct from old.status then return new; end if;
  if new.status = 'closed' then
    if new.booking_id is not null then
      update public.coupon_uses set status = 'released', updated_at = now() where booking_id = new.booking_id and status = 'held';
    end if;
    update public.coupon_uses set status = 'used', updated_at = now() where bill_id = new.id and status = 'applied';
  elsif new.status = 'void' then
    update public.coupon_uses set status = 'released', updated_at = now() where bill_id = new.id and status = 'applied';
  end if;
  return new;
end;
$$;
drop trigger if exists bills_coupon_status on public.bills;
create trigger bills_coupon_status after update of status on public.bills
  for each row execute function public.coupon_on_bill_status();

-- A booking called off, not shown, or whose deposit hold ran out: the code is given back
create or replace function public.coupon_on_booking_status()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status is distinct from old.status and new.status in ('cancelled', 'no_show', 'expired') then
    update public.coupon_uses set status = 'released', updated_at = now() where booking_id = new.id and status = 'held';
  end if;
  return new;
end;
$$;
drop trigger if exists bookings_coupon on public.bookings;
create trigger bookings_coupon after update of status on public.bookings
  for each row execute function public.coupon_on_booking_status();

-- ---------- a coupon and a reward do not share a bill ----------
-- bill_use_reward (…003400): refuse a reward on a bill that has a coupon (taking the reward off changes nothing)
do $patch$
declare
  v_def text;
  v_marker text := 'select brand_id into v_brand from public.businesses where id = v_bill.business_id;';
  v_guard text := $new$
  if exists (select 1 from public.coupon_uses where bill_id = p_bill_id and status = 'applied') then
    if p_reward_id is not null then raise exception using errcode = 'BK422', message = 'COUPON_APPLIED'; end if;
    return public.bill_result(p_bill_id);
  end if;$new$;
begin
  select pg_get_functiondef('public.bill_use_reward(uuid, uuid)'::regprocedure) into v_def;
  if v_def like '%COUPON_APPLIED%' then return; end if;
  if position(v_marker in v_def) = 0 then
    raise exception 'bill_use_reward changed: cannot add the coupon guard (marker not found)';
  end if;
  execute replace(v_def, v_marker, v_marker || v_guard);
end
$patch$;

revoke execute on function public.coupon_live_uses(uuid, uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.coupon_check(uuid, text, numeric, uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.coupon_hold_for_booking(uuid, text) from public, anon, authenticated;
revoke execute on function public.coupon_on_bill_amount() from public, anon, authenticated;
revoke execute on function public.coupon_on_bill_status() from public, anon, authenticated;
revoke execute on function public.coupon_on_booking_status() from public, anon, authenticated;
revoke execute on function public.bill_apply_coupon(uuid, text) from public, anon;
grant execute on function public.bill_apply_coupon(uuid, text) to authenticated, service_role;
revoke execute on function public.bill_use_reward(uuid, uuid) from public, anon;
