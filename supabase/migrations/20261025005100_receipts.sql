-- IMPORTANT: run this whole file on Kiwmee (SQL Editor) BEFORE merging the receipts code (B5).
--
-- Receipts for what a brand buys from its wallet (docs/BILLING_PLAN.md B5). Kiwmee is not VAT
-- registered, so this is a plain receipt ("ใบเสร็จรับเงิน"), not a tax invoice: no VAT line.
--
--   brand_billing_profiles  who the receipt is made out to (name / address / tax id, all optional)
--   receipt_counters        last number used per Buddhist year, so numbers run 1, 2, 3 … without gaps
--   receipts                one per paid wallet order, issued by a trigger in the same transaction as
--                           the order (so a purchase that fails to charge leaves no receipt and burns
--                           no number); a refunded order voids its receipt but keeps its number
--
-- Number: KW<พ.ศ.>-<6 digits>, e.g. KW2569-000123. The year is the Bangkok year of the order.
-- Orders that already exist get a receipt too, numbered in the order they were made.
--
-- RLS: members of the brand read their own receipts and profile; nobody signed in writes. The server
-- (database owner / service_role) writes the profile after checking the user owns the brand.
begin;

create table if not exists public.brand_billing_profiles (
  brand_id uuid primary key references public.brands(id) on delete cascade,
  name text check (name is null or length(name) between 1 and 160),
  address text check (address is null or length(address) between 1 and 400),
  tax_id text check (tax_id is null or tax_id ~ '^[0-9]{13}$'),
  updated_at timestamptz not null default now()
);

create table if not exists public.receipt_counters (
  year int primary key check (year between 2500 and 2700),
  last int not null default 0 check (last >= 0)
);

create table if not exists public.receipts (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references public.brands(id) on delete cascade,
  order_id uuid not null unique references public.wallet_orders(id) on delete cascade,
  year int not null,
  seq int not null check (seq > 0),
  receipt_no text not null unique,
  amount numeric(12,2) not null check (amount > 0),
  status text not null default 'issued' check (status in ('issued', 'void')),
  buyer_name text,
  buyer_address text,
  buyer_tax_id text,
  seller jsonb,                 -- Kiwmee's own details, frozen the first time the receipt is opened
  issued_at timestamptz not null,
  voided_at timestamptz,
  unique (year, seq)
);
create index if not exists receipts_brand_idx on public.receipts(brand_id, issued_at desc);

alter table public.brand_billing_profiles enable row level security;
alter table public.receipt_counters enable row level security;
alter table public.receipts enable row level security;

drop policy if exists brand_billing_profiles_select on public.brand_billing_profiles;
create policy brand_billing_profiles_select on public.brand_billing_profiles for select to authenticated using (public.is_brand_member(brand_id));
drop policy if exists receipts_select on public.receipts;
create policy receipts_select on public.receipts for select to authenticated using (public.is_brand_member(brand_id));

revoke all on public.brand_billing_profiles, public.receipt_counters, public.receipts from anon, authenticated;
grant select on public.brand_billing_profiles, public.receipts to authenticated;
grant all on public.brand_billing_profiles, public.receipt_counters, public.receipts to service_role;

-- One receipt for one order. The counter row is locked by the upsert, so two purchases at the same
-- moment take turns and never get the same number.
create or replace function public.receipt_issue(p_order public.wallet_orders)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_year int := extract(year from (p_order.created_at at time zone 'Asia/Bangkok'))::int + 543;
  v_seq int;
  v_profile public.brand_billing_profiles;
  v_brand_name text;
  v_id uuid;
begin
  select * into v_profile from public.brand_billing_profiles where brand_id = p_order.brand_id;
  select name into v_brand_name from public.brands where id = p_order.brand_id;

  insert into public.receipt_counters as c (year, last) values (v_year, 1)
  on conflict (year) do update set last = c.last + 1
  returning last into v_seq;

  insert into public.receipts (brand_id, order_id, year, seq, receipt_no, amount, status,
                               buyer_name, buyer_address, buyer_tax_id, issued_at, voided_at)
  values (p_order.brand_id, p_order.id, v_year, v_seq, 'KW' || v_year || '-' || lpad(v_seq::text, 6, '0'),
          p_order.amount, case when p_order.status = 'refunded' then 'void' else 'issued' end,
          coalesce(v_profile.name, v_brand_name), v_profile.address, v_profile.tax_id,
          p_order.created_at, case when p_order.status = 'refunded' then now() end)
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.wallet_orders_receipt()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    perform public.receipt_issue(new);
  elsif new.status = 'refunded' and old.status <> 'refunded' then
    update public.receipts set status = 'void', voided_at = now() where order_id = new.id and status <> 'void';
  end if;
  return new;
end;
$$;

drop trigger if exists wallet_orders_receipt_ins on public.wallet_orders;
create trigger wallet_orders_receipt_ins after insert on public.wallet_orders
  for each row execute function public.wallet_orders_receipt();
drop trigger if exists wallet_orders_receipt_upd on public.wallet_orders;
create trigger wallet_orders_receipt_upd after update of status on public.wallet_orders
  for each row execute function public.wallet_orders_receipt();

revoke all on function public.receipt_issue(public.wallet_orders) from public, anon, authenticated;
revoke all on function public.wallet_orders_receipt() from public, anon, authenticated;

-- Orders made before this file get a receipt, oldest first (safe to run again: the order is unique).
do $$
declare
  o public.wallet_orders;
begin
  for o in
    select w.* from public.wallet_orders w
     where not exists (select 1 from public.receipts r where r.order_id = w.id)
     order by w.created_at, w.id
  loop
    perform public.receipt_issue(o);
  end loop;
end $$;

commit;
