-- B6 (docs/BILLING_PLAN.md): plan add-ons — extra branches (+290 a month) and "we set your shop up" (990 once).
--
--   brand_plans.extra_branches   branches bought on top of what the plan allows. They run with the paid
--                                plan: renewed with it, and counted only while the plan is a paid one.
--   brand_branch_cap(brand)      what a brand may have now = the plan's limit + its extra branches.
--                                add_branch() and move_business_to_brand() use it instead of
--                                brand_branch_limit(brand_plan(...)). Nothing already there is removed or
--                                paused when the plan ends — the cap only refuses adding another branch.
--   wallet_orders.service_*      a "set up my shop" order: what the owner wants done (service_note), and
--                                pending → done once a platform admin has done it (written by the server only).
--
-- add_branch / move_business_to_brand are patched from their live definitions (one text replacement,
-- checked): they have been rewritten by several migrations, so copying one version would risk
-- dropping a later change.
begin;

alter table public.brand_plans
  add column if not exists extra_branches int not null default 0 check (extra_branches between 0 and 20);

alter table public.wallet_orders
  add column if not exists service_status text check (service_status in ('pending', 'done')),
  add column if not exists service_note text check (service_note is null or length(service_note) <= 500),
  add column if not exists service_done_at timestamptz,
  add column if not exists service_done_by uuid;
create index if not exists wallet_orders_service_idx on public.wallet_orders(created_at desc) where service_status = 'pending';

create or replace function public.brand_branch_cap(p_brand_id uuid)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select public.brand_branch_limit(public.brand_plan(p_brand_id))
       + case when public.brand_plan(p_brand_id) = 'free' then 0
              else coalesce((select p.extra_branches from public.brand_plans p where p.brand_id = p_brand_id), 0) end;
$$;

revoke execute on function public.brand_branch_cap(uuid) from public, anon;
grant execute on function public.brand_branch_cap(uuid) to authenticated, service_role;

do $$
declare
  f text;
  def text;
  patched text;
begin
  foreach f in array array['add_branch', 'move_business_to_brand'] loop
    for def in
      select pg_get_functiondef(p.oid)
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = f
    loop
      patched := replace(def, 'public.brand_branch_limit(public.brand_plan(p_brand_id))', 'public.brand_branch_cap(p_brand_id)');
      if patched = def then
        if position('brand_branch_cap' in def) = 0 then
          raise exception 'branch limit check not found in %', f;
        end if;
      else
        execute patched;
      end if;
    end loop;
  end loop;
end $$;

commit;
