-- IMPORTANT: run this whole file on Kiwmee (SQL Editor) BEFORE merging the multi-service code (v3-D).
--
-- Booking several services in one visit (docs/DESIGN_BOOKING_V3_PLAN.md v3-D). The customer picks a
-- main service and up to 3 more; the same stylist does them one after another, right after each other.
-- It stays ONE booking: one length, one price, one link, one bill. Only for shops that switch it on.
--
--   business_booking_settings.multi_service   the shop's switch (default off: nothing changes for anyone)
--   booking_services       what the booking has besides its main service, with name / minutes / price
--                          copied at booking time (like booking_addons)
--   offering_kinds         the kinds of resource (stylist, room …) an offering uses
--   resource_does_all      can this resource do every one of these offerings?
--   booking_plan           takes p_more (the ids of the extra services): they add their minutes, must use
--                          no kind of resource the main service does not, and the resource picked must
--                          do all of them; each is priced at its own start time
--   create_booking         takes p_more (a 12th argument; the old 11-argument form is replaced)
--   reschedule_booking     moves the extra services along with the booking
--   booking_result         lists them
--
-- Extra services must be fixed-length and not by-the-day. Safe to run again.
begin;

alter table public.business_booking_settings add column if not exists multi_service boolean not null default false;

create table if not exists public.booking_services (
  business_id uuid not null,
  booking_id uuid not null,
  offering_id uuid not null,
  position int not null check (position >= 1),
  name text not null,
  minutes int not null check (minutes > 0),
  total numeric(12,2) not null check (total >= 0),
  primary key (booking_id, offering_id),
  foreign key (booking_id, business_id) references public.bookings(id, business_id) on delete cascade
);
create index if not exists booking_services_offering_idx on public.booking_services(offering_id);

alter table public.booking_services enable row level security;
drop policy if exists booking_services_select on public.booking_services;
create policy booking_services_select on public.booking_services for select to authenticated using (public.is_business_member(business_id));
revoke all on public.booking_services from anon, authenticated;
grant select on public.booking_services to authenticated;
grant all on public.booking_services to service_role;

-- the kinds of resource an offering needs (its requirements, else the kinds of the resources linked to it)
create or replace function public.offering_kinds(p_offering_id uuid)
returns text[]
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select array_agg(distinct q.kind) from public.offering_requirements q where q.offering_id = p_offering_id),
    (select array_agg(distinct r.kind) from public.offering_resources l join public.resources r on r.id = l.resource_id where l.offering_id = p_offering_id),
    '{}')
$$;

-- can this resource do all of these offerings? (an offering that uses another kind of resource does not matter)
create or replace function public.resource_does_all(p_resource_id uuid, p_offering_ids uuid[])
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not exists (
    select 1 from unnest(coalesce(p_offering_ids, '{}')) m
     where exists (select 1 from public.offering_resources l2 join public.resources r2 on r2.id = l2.resource_id
                    where l2.offering_id = m and r2.kind = (select kind from public.resources where id = p_resource_id))
       and not exists (select 1 from public.offering_resources lm where lm.offering_id = m and lm.resource_id = p_resource_id))
$$;

create or replace function public.booking_save_services(p_business_id uuid, p_booking_id uuid, p_plan jsonb)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.booking_services where booking_id = p_booking_id;
  insert into public.booking_services (business_id, booking_id, offering_id, position, name, minutes, total)
  select p_business_id, p_booking_id, (e->>'offering_id')::uuid, (e->>'position')::int, e->>'name', (e->>'minutes')::int, (e->>'total')::numeric
    from jsonb_array_elements(coalesce(p_plan->'services', '[]'::jsonb)) e;
$$;

drop function if exists public.booking_plan(uuid, uuid, timestamptz, uuid, int, int, uuid, boolean, boolean, jsonb, text);
drop function if exists public.create_booking(uuid, uuid, timestamptz, jsonb, uuid, int, int, boolean, text, text, jsonb);

CREATE OR REPLACE FUNCTION public.booking_plan(p_business_id uuid, p_offering_id uuid, p_start_at timestamp with time zone, p_resource_id uuid, p_duration_minutes integer, p_party_size integer, p_exclude_booking_id uuid, p_override boolean, p_allow_past boolean DEFAULT false, p_addons jsonb DEFAULT NULL::jsonb, p_addon_mode text DEFAULT 'customer'::text, p_more jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public
AS $$
declare
  v_tz text;
  v_lead int := 15; v_step int := 15; v_advance int := 30;
  v_off public.offerings;
  v_dur int;
  v_end timestamptz;
  v_range_end timestamptz;
  v_local timestamp; v_local_end timestamp;
  v_date date; v_dow int; v_start_t time; v_end_t time;
  v_open time; v_close time; v_is_open boolean;
  v_pin_kind text;
  v_req record;
  v_res record;
  v_sched public.resource_schedules;
  v_units int;
  v_peak int;
  v_found uuid;
  v_saw_busy boolean;
  v_kinds int := 0;
  v_picked jsonb := '[]'::jsonb;
  v_items jsonb;
  v_item jsonb;
  v_extra int := 0;
  v_need int;
  v_take int;
  v_base_end timestamptz;
  v_price jsonb;
  v_lines jsonb;
  v_addon_total numeric := 0;
  v_minutes int;
  v_line_total numeric;
  v_out_addons jsonb := '[]'::jsonb;
  v_more_ids uuid[] := '{}';
  v_more_off public.offerings;
  v_more_id uuid;
  v_more_min int := 0;
  v_more_start timestamptz;
  v_more_price jsonb;
  v_more_total numeric := 0;
  v_out_services jsonb := '[]'::jsonb;
  v_buffer int;
  v_pos int := 0;
begin
  select timezone into v_tz from public.businesses where id = p_business_id;
  if v_tz is null then
    raise exception using errcode = 'BK404', message = 'NOT_FOUND';
  end if;
  select min_lead_minutes, slot_interval_minutes, max_advance_days into v_lead, v_step, v_advance
    from public.business_booking_settings where business_id = p_business_id;
  v_lead := coalesce(v_lead, 15); v_step := coalesce(v_step, 15); v_advance := coalesce(v_advance, 30);

  select * into v_off from public.offerings where id = p_offering_id and business_id = p_business_id and active;
  if not found then
    raise exception using errcode = 'BK422', message = 'NOT_OFFERED';
  end if;
  if p_party_size is null or p_party_size < 1 or p_party_size > v_off.max_party_size then
    raise exception using errcode = 'BK422', message = 'INVALID_PARTY_SIZE';
  end if;
  if v_off.duration_mode = 'fixed' then
    if p_duration_minutes is not null and p_duration_minutes <> v_off.duration_minutes then
      raise exception using errcode = 'BK422', message = 'INVALID_DURATION';
    end if;
    v_dur := v_off.duration_minutes;
  elsif v_off.duration_mode = 'days' then
    -- lent out for whole days (24-hour periods): back at the same time of day
    v_dur := p_duration_minutes;
    if v_dur is null or v_dur % 1440 <> 0 or v_dur / 1440 < v_off.min_days or v_dur / 1440 > v_off.max_days then
      raise exception using errcode = 'BK422', message = 'INVALID_DURATION';
    end if;
  else
    v_dur := p_duration_minutes;
    if v_dur is null or v_dur < v_off.min_minutes or v_dur > v_off.max_minutes
       or (v_dur - v_off.min_minutes) % v_off.step_minutes <> 0 then
      raise exception using errcode = 'BK422', message = 'INVALID_DURATION';
    end if;
  end if;

  -- more services (v3-D): the same stylist does them one after another, right after the first.
  -- Only when the shop switched it on (a booking that already has them keeps them when it moves).
  if p_more is not null and jsonb_typeof(p_more) = 'array' and jsonb_array_length(p_more) > 0 then
    if jsonb_array_length(p_more) > 3 or v_off.duration_mode = 'days'
       or (p_addon_mode <> 'keep' and not coalesce((select multi_service from public.business_booking_settings where business_id = p_business_id), false)) then
      raise exception using errcode = 'BK422', message = 'NOT_OFFERED';
    end if;
    for v_more_id in select (e #>> '{}')::uuid from jsonb_array_elements(p_more) e loop
      select * into v_more_off from public.offerings where id = v_more_id and business_id = p_business_id and active;
      if not found or v_more_id = p_offering_id or v_more_id = any(v_more_ids)
         or v_more_off.duration_mode <> 'fixed' or p_party_size > v_more_off.max_party_size
         or not (public.offering_kinds(v_more_id) <@ public.offering_kinds(p_offering_id)) then
        raise exception using errcode = 'BK422', message = 'NOT_OFFERED';
      end if;
      v_more_ids := v_more_ids || v_more_id;
      v_more_min := v_more_min + v_more_off.duration_minutes;
      v_buffer := v_more_off.buffer_after_minutes;
    end loop;
  end if;
  v_buffer := coalesce(v_buffer, v_off.buffer_after_minutes);

  -- add-ons: checked against the shop's settings; their extra minutes lengthen the booking
  v_items := public.booking_addon_items(p_business_id, p_offering_id, p_addons, p_addon_mode);
  select coalesce(sum((e->>'adds_minutes')::int * (e->>'quantity')::int), 0) into v_extra from jsonb_array_elements(v_items) e;
  v_base_end := p_start_at + make_interval(mins => v_dur);
  v_end := v_base_end + make_interval(mins => v_more_min + v_extra);
  v_range_end := v_end + make_interval(mins => v_buffer);
  v_local := p_start_at at time zone v_tz;
  v_local_end := v_end at time zone v_tz;
  v_date := v_local::date;
  v_dow := extract(dow from v_local)::int;
  v_start_t := v_local::time;
  v_end_t := v_local_end::time;

  -- booking window (a booking the shop records afterwards may start up to a year ago)
  if p_allow_past then
    if p_start_at < now() - interval '366 days' then
      raise exception using errcode = 'BK422', message = 'OUTSIDE_BOOKING_WINDOW';
    end if;
  elsif p_start_at <= now() or v_date > (now() at time zone v_tz)::date + v_advance then
    raise exception using errcode = 'BK422', message = 'OUTSIDE_BOOKING_WINDOW';
  end if;
  if not p_override and p_start_at <= now() + make_interval(mins => v_lead) then
    raise exception using errcode = 'BK422', message = 'PAST_WORKING_HOURS';
  end if;

  if v_off.duration_mode = 'days' then
    -- days: the shop must be open when the customer picks up and when they bring it back; the days in
    -- between (nights, a closed Monday) do not matter
    if not public.booking_shop_open_at(p_business_id, v_date, v_start_t) then
      raise exception using errcode = 'BK422', message = 'BUSINESS_CLOSED';
    end if;
    if not public.booking_shop_open_at(p_business_id, v_local_end::date, v_end_t) then
      raise exception using errcode = 'BK422', message = 'RETURN_CLOSED';
    end if;
    if exists (select 1 from public.business_hours where business_id = p_business_id) then
      select open_time into v_open from public.business_hours where business_id = p_business_id and day_of_week = v_dow;
    else
      v_open := '10:00';
    end if;
  else
  -- shop hours (a shop with no hours set yet is open 10–19, as the options engine assumes)
  if exists (select 1 from public.business_hours where business_id = p_business_id) then
    select is_open, open_time, close_time into v_is_open, v_open, v_close
      from public.business_hours where business_id = p_business_id and day_of_week = v_dow;
    v_is_open := coalesce(v_is_open, false);
  else
    v_is_open := true; v_open := '10:00'; v_close := '19:00';
  end if;
  if not v_is_open or exists (
    select 1 from public.business_closures c
     where c.business_id = p_business_id and c.date = v_date
       and (c.is_full_day or (v_start_t < c.end_time and v_end_t > c.start_time))
  ) then
    raise exception using errcode = 'BK422', message = 'BUSINESS_CLOSED';
  end if;
  if v_local_end::date <> v_date or v_start_t < v_open or v_end_t > v_close then
    raise exception using errcode = 'BK422', message = 'NO_WORKING_WINDOW';
  end if;
  end if;
  if not p_override and (extract(epoch from (v_start_t - v_open)) / 60)::int % v_step <> 0 then
    raise exception using errcode = 'BK422', message = 'INVALID_TIME';
  end if;

  if p_resource_id is not null then
    select kind into v_pin_kind from public.resources
     where id = p_resource_id and business_id = p_business_id and active;
    if v_pin_kind is null then
      raise exception using errcode = 'BK422', message = 'NOT_OFFERED';
    end if;
  end if;

  -- each kind of resource the offering needs (an offering with no requirement rows needs one of
  -- each kind linked to it, as the options engine assumes)
  for v_req in
    select q.kind, q.units_per_booking from public.offering_requirements q where q.offering_id = p_offering_id
    union all
    select distinct r.kind, 'one'::text from public.offering_resources l join public.resources r on r.id = l.resource_id
     where l.offering_id = p_offering_id
       and not exists (select 1 from public.offering_requirements q where q.offering_id = p_offering_id)
  loop
    v_kinds := v_kinds + 1;
    v_units := case when v_req.units_per_booking = 'party_size' then p_party_size else 1 end;
    v_found := null;
    v_saw_busy := false;
    for v_res in
      select r.id, r.capacity from public.resources r
        join public.offering_resources l on l.resource_id = r.id and l.offering_id = p_offering_id
       where r.business_id = p_business_id and r.active and r.kind = v_req.kind
         and (v_pin_kind is distinct from v_req.kind or r.id = p_resource_id)
         and public.resource_does_all(r.id, v_more_ids)
       order by r.sort_order, r.name, r.id
    loop
      if v_off.duration_mode = 'days' then
        -- lent out for days: not if it is marked off on any day of the rental
        if exists (select 1 from public.resource_time_off t
                    where t.resource_id = v_res.id and t.date between v_date and v_local_end::date) then
          continue;
        end if;
      else
        select * into v_sched from public.resource_schedules where resource_id = v_res.id and day_of_week = v_dow;
        if found and (not v_sched.is_working or v_start_t < v_sched.start_time or v_end_t > v_sched.end_time) then
          continue;
        end if;
        if exists (
          select 1 from public.resource_time_off t
           where t.resource_id = v_res.id and t.date = v_date
             and (t.is_full_day or (v_start_t < t.end_time and v_end_t > t.start_time))
        ) then
          continue;
        end if;
      end if;

      perform pg_advisory_xact_lock(hashtextextended('booking_resource:' || v_res.id::text, 0));
      -- head count at the busiest moment of [start, end + buffer)
      select coalesce(max(load), 0) into v_peak
      from (
        select (select coalesce(sum(b.units), 0) from public.booking_resources b
                 where b.resource_id = v_res.id and b.active
                   and b.booking_id is distinct from p_exclude_booking_id
                   and b.range @> p.at) as load
        from (
          select p_start_at as at
          union
          select lower(b.range) from public.booking_resources b
           where b.resource_id = v_res.id and b.active
             and b.booking_id is distinct from p_exclude_booking_id
             and b.range && tstzrange(p_start_at, v_range_end)
             and lower(b.range) > p_start_at
        ) p
      ) x;
      if v_peak + v_units > v_res.capacity then
        v_saw_busy := true;
        continue;
      end if;
      v_found := v_res.id;
      exit;
    end loop;

    if v_found is null then
      if v_saw_busy then
        raise exception using errcode = 'BK409', message = 'FULLY_BOOKED';
      elsif not exists (
        select 1 from public.offering_resources l join public.resources r on r.id = l.resource_id
         where l.offering_id = p_offering_id and r.active and r.kind = v_req.kind
           and (v_pin_kind is distinct from v_req.kind or r.id = p_resource_id)
           and public.resource_does_all(r.id, v_more_ids)
      ) then
        raise exception using errcode = 'BK422', message = 'NOT_OFFERED';
      elsif v_pin_kind = v_req.kind then
        raise exception using errcode = 'BK422', message = 'STAFF_OFF';
      else
        raise exception using errcode = 'BK422', message = 'NO_WORKING_WINDOW';
      end if;
    end if;
    v_picked := v_picked || jsonb_build_object('resource_id', v_found, 'kind', v_req.kind, 'units', v_units);
  end loop;

  if v_kinds = 0 then
    raise exception using errcode = 'BK422', message = 'NOT_OFFERED';
  end if;
  -- a pinned resource must be one the offering actually uses
  if v_pin_kind is not null and not exists (select 1 from jsonb_array_elements(v_picked) e where (e->>'resource_id')::uuid = p_resource_id) then
    raise exception using errcode = 'BK422', message = 'NOT_OFFERED';
  end if;

  -- add-ons that hold a resource (a racket, a driver): any active resource of that kind with room
  -- for the whole booking; a quantity may be spread over several resources of the kind
  for v_item in select e from jsonb_array_elements(v_items) e where e->>'uses_kind' is not null loop
    v_need := (v_item->>'quantity')::int;
    for v_res in
      select r.id, r.capacity from public.resources r
       where r.business_id = p_business_id and r.active and r.kind = v_item->>'uses_kind'
         and not exists (select 1 from jsonb_array_elements(v_picked) e where (e->>'resource_id')::uuid = r.id)
       order by r.sort_order, r.name, r.id
    loop
      exit when v_need <= 0;
      if v_off.duration_mode = 'days' then
        -- lent out for days: not if it is marked off on any day of the rental
        if exists (select 1 from public.resource_time_off t
                    where t.resource_id = v_res.id and t.date between v_date and v_local_end::date) then
          continue;
        end if;
      else
        select * into v_sched from public.resource_schedules where resource_id = v_res.id and day_of_week = v_dow;
        if found and (not v_sched.is_working or v_start_t < v_sched.start_time or v_end_t > v_sched.end_time) then
          continue;
        end if;
        if exists (
          select 1 from public.resource_time_off t
           where t.resource_id = v_res.id and t.date = v_date
             and (t.is_full_day or (v_start_t < t.end_time and v_end_t > t.start_time))
        ) then
          continue;
        end if;
      end if;
      perform pg_advisory_xact_lock(hashtextextended('booking_resource:' || v_res.id::text, 0));
      select coalesce(max(load), 0) into v_peak
      from (
        select (select coalesce(sum(b.units), 0) from public.booking_resources b
                 where b.resource_id = v_res.id and b.active
                   and b.booking_id is distinct from p_exclude_booking_id
                   and b.range @> p.at) as load
        from (
          select p_start_at as at
          union
          select lower(b.range) from public.booking_resources b
           where b.resource_id = v_res.id and b.active
             and b.booking_id is distinct from p_exclude_booking_id
             and b.range && tstzrange(p_start_at, v_range_end)
             and lower(b.range) > p_start_at
        ) p
      ) x;
      v_take := least(v_need, v_res.capacity - v_peak);
      continue when v_take <= 0;
      v_picked := v_picked || jsonb_build_object('resource_id', v_res.id, 'kind', v_item->>'uses_kind', 'units', v_take,
                                                 'addon_id', v_item->>'addon_id');
      v_need := v_need - v_take;
    end loop;
    if v_need > 0 then
      raise exception using errcode = 'BK409', message = 'ADDON_UNAVAILABLE';
    end if;
  end loop;

  -- price: the offering for its own minutes, then each add-on (snapshot lines when there are any)
  v_price := public.booking_price(p_offering_id, p_start_at, v_base_end, p_party_size, v_tz);
  if jsonb_array_length(v_items) > 0 or coalesce(array_length(v_more_ids, 1), 0) > 0 then
    v_minutes := v_dur + v_more_min + v_extra;
    v_lines := jsonb_build_array(jsonb_build_object('kind', 'offering', 'name', v_off.name, 'total', v_price->'total'));
    v_more_start := v_base_end;
    foreach v_more_id in array v_more_ids loop
      select * into v_more_off from public.offerings where id = v_more_id;
      v_pos := v_pos + 1;
      v_more_price := public.booking_price(v_more_id, v_more_start, v_more_start + make_interval(mins => v_more_off.duration_minutes), p_party_size, v_tz);
      v_more_total := v_more_total + (v_more_price->>'total')::numeric;
      v_lines := v_lines || jsonb_build_object('kind', 'service', 'offering_id', v_more_id, 'name', v_more_off.name, 'total', v_more_price->'total');
      v_out_services := v_out_services || jsonb_build_object('offering_id', v_more_id, 'name', v_more_off.name,
                                                            'minutes', v_more_off.duration_minutes, 'total', (v_more_price->>'total')::numeric, 'position', v_pos);
      v_more_start := v_more_start + make_interval(mins => v_more_off.duration_minutes);
    end loop;
    for v_item in select e from jsonb_array_elements(v_items) e loop
      v_line_total := round((v_item->>'amount')::numeric * case v_item->>'price_unit'
        when 'per_hour' then v_minutes / 60.0 * (v_item->>'quantity')::int
        when 'per_day' then ceil(v_minutes / 1440.0) * (v_item->>'quantity')::int
        when 'per_person' then p_party_size
        else (v_item->>'quantity')::int end, 2);
      v_addon_total := v_addon_total + v_line_total;
      v_lines := v_lines || jsonb_build_object('kind', 'addon', 'addon_id', v_item->>'addon_id', 'name', v_item->>'name',
                                               'quantity', (v_item->>'quantity')::int, 'unit', v_item->>'price_unit',
                                               'amount', (v_item->>'amount')::numeric, 'total', v_line_total);
      v_out_addons := v_out_addons || jsonb_build_object('addon_id', v_item->>'addon_id', 'name', v_item->>'name',
                                                         'quantity', (v_item->>'quantity')::int, 'total', v_line_total);
    end loop;
    v_price := v_price || jsonb_build_object('total', round((v_price->>'total')::numeric + v_more_total + v_addon_total, 2), 'lines', v_lines);
  end if;

  return jsonb_build_object(
    'start_at', p_start_at,
    'end_at', v_end,
    'range_end', v_range_end,
    'resources', v_picked,
    'addons', v_out_addons,
    'services', v_out_services,
    'price', v_price
  );
end;
$$;

CREATE OR REPLACE FUNCTION public.reschedule_booking(p_booking_id uuid, p_start_at timestamp with time zone, p_resource_id uuid DEFAULT NULL::uuid, p_duration_minutes integer DEFAULT NULL::integer, p_source text DEFAULT 'web'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $$
declare
  v_booking public.bookings;
  v_resource uuid;
  v_plan jsonb;
  v_addons jsonb;
  v_more jsonb;
begin
  select * into v_booking from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception using errcode = 'BK404', message = 'NOT_FOUND';
  end if;
  perform public.booking_assert_access(v_booking.business_id);
  perform public.expire_holds(v_booking.business_id);
  select * into v_booking from public.bookings where id = p_booking_id;
  if v_booking.status not in ('held','pending','confirmed') then
    raise exception using errcode = 'BK422', message = case when v_booking.status = 'expired' then 'HOLD_EXPIRED' else 'NOT_CHANGEABLE' end;
  end if;

  -- Unless told otherwise, keep the stylist (or court) the customer chose; resources the shop
  -- assigns itself (customer_picks false) may change.
  v_resource := p_resource_id;
  if v_resource is null then
    select br.resource_id into v_resource
      from public.booking_resources br
      join public.resources r on r.id = br.resource_id
      join public.offering_requirements q on q.offering_id = v_booking.offering_id and q.kind = r.kind and q.customer_picks
     where br.booking_id = p_booking_id
     limit 1;
  end if;
  -- the add-ons go along, priced again for the new time (and re-picked if they hold a resource)
  select jsonb_object_agg(addon_id::text, quantity) into v_addons from public.booking_addons where booking_id = p_booking_id;
  select jsonb_agg(offering_id order by position) into v_more from public.booking_services where booking_id = p_booking_id;
  v_plan := public.booking_plan(v_booking.business_id, v_booking.offering_id, p_start_at, v_resource,
                                coalesce(p_duration_minutes,
                                         case when (select duration_mode from public.offerings where id = v_booking.offering_id) in ('customer_choice', 'days')
                                              then (extract(epoch from v_booking.end_at - v_booking.start_at) / 60)::int
                                                   -- the length the customer chose, without the add-ons' extra minutes
                                                   - coalesce((select sum(a.adds_minutes * ba.quantity)::int from public.booking_addons ba
                                                                 join public.addons a on a.id = ba.addon_id
                                                                where ba.booking_id = p_booking_id), 0)
                                                   - coalesce((select sum(s.minutes)::int from public.booking_services s where s.booking_id = p_booking_id), 0) end),
                                v_booking.party_size, p_booking_id, p_source = 'admin', false, v_addons, 'keep', v_more);
  delete from public.booking_resources where booking_id = p_booking_id;
  perform public.booking_insert_resources(v_booking.business_id, p_booking_id, v_plan);
  perform public.booking_save_addons(v_booking.business_id, p_booking_id, v_plan);
  perform public.booking_save_services(v_booking.business_id, p_booking_id, v_plan);
  update public.bookings
     set start_at = p_start_at, end_at = (v_plan->>'end_at')::timestamptz, price_snapshot = v_plan->'price'
   where id = p_booking_id;
  return public.booking_result(p_booking_id);
end;
$$;

create or replace function public.create_booking(
  p_business_id uuid,
  p_offering_id uuid,
  p_start_at timestamptz,
  p_customer jsonb,
  p_resource_id uuid default null,
  p_duration_minutes int default null,
  p_party_size int default 1,
  p_hold boolean default false,
  p_source text default 'web',
  p_notes text default null,
  p_addons jsonb default null,
  p_more jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan jsonb;
  v_customer uuid;
  v_name text := nullif(trim(p_customer->>'name'), '');
  v_phone text := nullif(trim(p_customer->>'phone'), '');
  v_line text := nullif(trim(p_customer->>'line_user_id'), '');
  v_hold_minutes int;
  v_id uuid;
begin
  perform public.booking_assert_access(p_business_id);
  if v_name is null then
    raise exception using errcode = 'BK422', message = 'CUSTOMER_NAME_REQUIRED';
  end if;
  perform public.expire_holds(p_business_id);
  v_plan := public.booking_plan(p_business_id, p_offering_id, p_start_at, p_resource_id, p_duration_minutes,
                                coalesce(p_party_size, 1), null, p_source = 'admin', false,
                                p_addons, case when p_source = 'admin' then 'shop' else 'customer' end, p_more);

  if v_line is not null then
    select id into v_customer from public.customers where business_id = p_business_id and line_user_id = v_line;
  end if;
  if v_customer is null and v_phone is not null then
    select id into v_customer from public.customers where business_id = p_business_id and phone = v_phone
     order by created_at limit 1;
  end if;
  if v_customer is null then
    insert into public.customers (business_id, name, phone, email, line_user_id)
    values (p_business_id, v_name, v_phone, nullif(trim(p_customer->>'email'), ''), v_line)
    returning id into v_customer;
  end if;

  select hold_minutes into v_hold_minutes from public.business_booking_settings where business_id = p_business_id;
  insert into public.bookings (business_id, customer_id, customer_name, offering_id, start_at, end_at, party_size, status,
                               hold_expires_at, price_snapshot, source, notes)
  values (p_business_id, v_customer, v_name, p_offering_id, p_start_at, (v_plan->>'end_at')::timestamptz,
          coalesce(p_party_size, 1), case when p_hold then 'held' else 'confirmed' end,
          case when p_hold then now() + make_interval(mins => coalesce(v_hold_minutes, 10)) end,
          v_plan->'price', p_source, p_notes)
  returning id into v_id;
  -- a held booking waits for its deposit; the amount is fixed now, whatever the shop changes later
  if p_hold then
    update public.bookings set deposit_due = public.booking_deposit_due(p_business_id, (v_plan->'price'->>'total')::numeric)
     where id = v_id;
  end if;
  perform public.booking_insert_resources(p_business_id, v_id, v_plan);
  perform public.booking_save_addons(p_business_id, v_id, v_plan);
  perform public.booking_save_services(p_business_id, v_id, v_plan);
  return public.booking_result(v_id);
end;
$$;

create or replace function public.booking_result(p_booking_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'id', b.id, 'business_id', b.business_id, 'customer_id', b.customer_id, 'offering_id', b.offering_id,
    'status', b.status, 'start_at', b.start_at, 'end_at', b.end_at, 'party_size', b.party_size,
    'hold_expires_at', b.hold_expires_at, 'price', b.price_snapshot, 'deposit_due', b.deposit_due,
    'resources', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('resource_id', r.resource_id, 'units', r.units, 'addon_id', r.addon_id))
                                            order by r.addon_id nulls first, r.resource_id)
                             from public.booking_resources r where r.booking_id = b.id and r.active), '[]'::jsonb),
    'addons', coalesce((select jsonb_agg(jsonb_build_object('addon_id', a.addon_id, 'name', a.name, 'quantity', a.quantity, 'total', a.total)
                                         order by a.name)
                          from public.booking_addons a where a.booking_id = b.id), '[]'::jsonb),
    'services', coalesce((select jsonb_agg(jsonb_build_object('offering_id', s.offering_id, 'name', s.name, 'minutes', s.minutes, 'total', s.total)
                                           order by s.position)
                            from public.booking_services s where s.booking_id = b.id), '[]'::jsonb)
  )
  from public.bookings b where b.id = p_booking_id;
$$;

revoke execute on function public.offering_kinds(uuid) from public, anon, authenticated;
grant execute on function public.offering_kinds(uuid) to service_role;
revoke execute on function public.resource_does_all(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.resource_does_all(uuid, uuid[]) to service_role;
revoke execute on function public.booking_save_services(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.booking_save_services(uuid, uuid, jsonb) to service_role;
revoke execute on function public.booking_plan(uuid, uuid, timestamptz, uuid, int, int, uuid, boolean, boolean, jsonb, text, jsonb) from public, anon, authenticated;
grant execute on function public.booking_plan(uuid, uuid, timestamptz, uuid, int, int, uuid, boolean, boolean, jsonb, text, jsonb) to service_role;
revoke execute on function public.create_booking(uuid, uuid, timestamptz, jsonb, uuid, int, int, boolean, text, text, jsonb, jsonb) from public, anon;
grant execute on function public.create_booking(uuid, uuid, timestamptz, jsonb, uuid, int, int, boolean, text, text, jsonb, jsonb) to authenticated, service_role;

commit;
