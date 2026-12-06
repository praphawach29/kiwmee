-- B4 gap (docs/BILLING_PLAN.md 5.6): staff over the plan's "people" limit are paused after a downgrade.
--
-- When a brand drops to a plan with fewer dashboard accounts (free 1, starter / loyalty 3), nobody was
-- ever locked out — the limit only refused adding people. Now plan_sync() also pauses the extra staff:
--
--   plan_pause_members(brand)   moves the latest-joined STAFF (never an owner) beyond the limit out of
--                               business_members into plan_paused_members. Owners are never paused, so a
--                               brand with more owners than seats just has no seats left for staff.
--   plan_resume_members(brand)  puts paused staff back, earliest first, while the plan has a free seat
--                               (an upgrade, or someone removed). Open invites count as seats, as in B3.
--
-- Moving the row (instead of a flag) means every access check — RLS, helper functions, the server's own
-- queries — refuses a paused person with no change at all. Their rows are kept whole (role, since,
-- last-seen) and restored as they were. Nothing else is touched: bookings, bills and the staff's name on
-- old records stay.
--
--   plan_paused_members      who is paused, for the brand's owners and the person themself to read
--   shop_team_paused(shop)   the paused people of a shop with their emails (owners only)
--   my_paused_brands()       the brands that have paused the caller (so /dashboard can say why)
--
-- plan_sync() is patched from its live definition (one text replacement, checked), as it was last
-- rewritten by …004300.
begin;

create table if not exists public.plan_paused_members (
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  brand_id uuid not null references public.brands(id) on delete cascade,
  role text not null check (role in ('owner', 'staff')),
  member_since timestamptz not null,
  activity_seen_at timestamptz,
  paused_at timestamptz not null default now(),
  primary key (business_id, user_id)
);
create index if not exists plan_paused_members_brand_idx on public.plan_paused_members(brand_id);
create index if not exists plan_paused_members_user_idx on public.plan_paused_members(user_id);

alter table public.plan_paused_members enable row level security;
drop policy if exists plan_paused_members_select on public.plan_paused_members;
create policy plan_paused_members_select on public.plan_paused_members for select to authenticated
  using (user_id = auth.uid() or public.is_brand_owner(brand_id));
revoke all on public.plan_paused_members from anon, authenticated;
grant select on public.plan_paused_members to authenticated;
grant all on public.plan_paused_members to service_role;

-- ---------- pause ----------

create or replace function public.plan_pause_members(p_brand_id uuid)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_limit int := public.plan_limit(public.brand_plan(p_brand_id), 'members');
  v_owners int;
  v_seats int;
  v_n int := 0;
  r record;
begin
  if v_limit is null then return 0; end if;
  select count(*) into v_owners from (
    select user_id from public.brand_members where brand_id = p_brand_id
    union
    select m.user_id from public.business_members m join public.businesses b on b.id = m.business_id
     where b.brand_id = p_brand_id and m.role = 'owner'
  ) o;
  v_seats := greatest(0, v_limit - v_owners);

  for r in
    select x.user_id from (
      select s.user_id, row_number() over (order by s.since, s.user_id) as n
        from (
          select m.user_id, min(m.created_at) as since
            from public.business_members m join public.businesses b on b.id = m.business_id
           where b.brand_id = p_brand_id
             and m.user_id not in (select user_id from public.brand_members where brand_id = p_brand_id)
           group by m.user_id
          having bool_and(m.role = 'staff')
        ) s
    ) x where x.n > v_seats
  loop
    with moved as (
      delete from public.business_members m using public.businesses b
       where b.id = m.business_id and b.brand_id = p_brand_id and m.user_id = r.user_id
      returning m.business_id, m.user_id, m.role, m.created_at, m.activity_seen_at
    )
    insert into public.plan_paused_members (business_id, user_id, brand_id, role, member_since, activity_seen_at)
    select business_id, user_id, p_brand_id, role, created_at, activity_seen_at from moved
    on conflict do nothing;
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

-- ---------- resume ----------

create or replace function public.plan_resume_members(p_brand_id uuid)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_limit int := public.plan_limit(public.brand_plan(p_brand_id), 'members');
  v_n int := 0;
  r record;
begin
  for r in
    select user_id from public.plan_paused_members where brand_id = p_brand_id
     group by user_id order by min(member_since), user_id
  loop
    if v_limit is not null and public.brand_people(p_brand_id) >= v_limit then exit; end if;
    with moved as (
      delete from public.plan_paused_members
       where brand_id = p_brand_id and user_id = r.user_id
      returning business_id, user_id, role, member_since, activity_seen_at
    )
    insert into public.business_members (business_id, user_id, role, created_at, activity_seen_at)
    select business_id, user_id, role, member_since, coalesce(activity_seen_at, now()) from moved
    on conflict do nothing;
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

-- ---------- reading ----------

create or replace function public.shop_team_paused(p_business_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, auth
as $$
begin
  perform public.team_assert_owner(p_business_id);
  return coalesce((
    select jsonb_agg(jsonb_build_object('user_id', p.user_id, 'email', u.email, 'role', p.role, 'since', p.member_since, 'paused_at', p.paused_at)
                     order by p.member_since)
      from public.plan_paused_members p left join auth.users u on u.id = p.user_id
     where p.business_id = p_business_id), '[]'::jsonb);
end;
$$;

create or replace function public.my_paused_brands()
returns table (brand_id uuid, brand_name text, paused_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select b.id, b.name, max(p.paused_at)
    from public.plan_paused_members p join public.brands b on b.id = p.brand_id
   where p.user_id = auth.uid()
     and not exists (select 1 from public.business_members m join public.businesses x on x.id = m.business_id
                      where x.brand_id = b.id and m.user_id = auth.uid())
   group by b.id, b.name
   order by b.name;
$$;

revoke execute on function public.plan_pause_members(uuid) from public, anon, authenticated;
revoke execute on function public.plan_resume_members(uuid) from public, anon, authenticated;
grant execute on function public.plan_pause_members(uuid) to service_role;
grant execute on function public.plan_resume_members(uuid) to service_role;
revoke execute on function public.shop_team_paused(uuid) from public, anon;
revoke execute on function public.my_paused_brands() from public, anon;
grant execute on function public.shop_team_paused(uuid) to authenticated, service_role;
grant execute on function public.my_paused_brands() to authenticated, service_role;

-- ---------- plan_sync calls them ----------

do $$
declare
  def text;
  patched text;
begin
  select pg_get_functiondef(p.oid) into def
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'plan_sync' and p.pronargs = 1;
  if def is null then raise exception 'plan_sync(uuid) not found'; end if;
  if position('plan_pause_members' in def) > 0 then return; end if;
  patched := replace(def,
    $old$  return jsonb_build_object('plan', v_plan, 'paused', v_paused, 'resumed', v_resumed);$old$,
    $new$  -- dashboard accounts over the plan's limit: staff are paused, and come back when seats free up
  v_n := public.plan_pause_members(p_brand_id);
  v_paused := v_paused + v_n;
  v_n := public.plan_resume_members(p_brand_id);
  v_resumed := v_resumed + v_n;

  return jsonb_build_object('plan', v_plan, 'paused', v_paused, 'resumed', v_resumed);$new$);
  if patched = def then raise exception 'plan_sync: return statement not found'; end if;
  execute patched;
end $$;

commit;
