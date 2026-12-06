-- v3-A part 2: the shop answers reviews and can take one off the public list (dashboard "รีวิว" tab).
--   reviews gets reply / replied_at / replied_by.
--   shop_reviews(shop)            members read all reviews of their shop, hidden ones included
--   review_reply(review, text)    any member answers (empty text removes the answer)
--   review_set_hidden(review, b)  owners only; a hidden review leaves the public list and the average
-- The table itself stays closed; these functions check the signed-in member (auth.uid()).
begin;

alter table public.reviews add column if not exists reply text check (length(reply) <= 600);
alter table public.reviews add column if not exists replied_at timestamptz;
alter table public.reviews add column if not exists replied_by uuid references auth.users(id) on delete set null;

create or replace function public.shop_reviews(p_business_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_business_member(p_business_id) then
    raise exception using errcode = 'BK404', message = 'NOT_FOUND';
  end if;
  return jsonb_build_object(
    'average', coalesce((select round(avg(rating)::numeric, 1)::float8 from public.reviews where business_id = p_business_id and not hidden), 0),
    'count', (select count(*) from public.reviews where business_id = p_business_id and not hidden),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', r.id, 'rating', r.rating, 'tags', r.tags, 'comment', r.comment, 'anonymous', r.anonymous,
               'hidden', r.hidden, 'reply', r.reply, 'repliedAt', r.replied_at, 'createdAt', r.created_at,
               'customer', c.name, 'offering', o.name, 'bookingStart', b.start_at)
             order by r.created_at desc)
        from (select * from public.reviews where business_id = p_business_id order by created_at desc limit 200) r
        join public.customers c on c.id = r.customer_id
        join public.bookings b on b.id = r.booking_id
        join public.offerings o on o.id = b.offering_id), '[]'::jsonb));
end;
$$;

create or replace function public.review_reply(p_review_id uuid, p_reply text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business uuid;
  v_text text := nullif(trim(coalesce(p_reply, '')), '');
begin
  select business_id into v_business from public.reviews where id = p_review_id;
  if v_business is null or not public.is_business_member(v_business) then
    raise exception using errcode = 'BK404', message = 'NOT_FOUND';
  end if;
  if length(v_text) > 600 then
    raise exception using errcode = 'BK422', message = 'REPLY_TOO_LONG';
  end if;
  update public.reviews
     set reply = v_text,
         replied_at = case when v_text is null then null else now() end,
         replied_by = case when v_text is null then null else auth.uid() end
   where id = p_review_id;
end;
$$;

create or replace function public.review_set_hidden(p_review_id uuid, p_hidden boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.reviews where id = p_review_id;
  if v_business is null or not public.is_business_member(v_business) then
    raise exception using errcode = 'BK404', message = 'NOT_FOUND';
  end if;
  if not public.is_business_owner(v_business) then
    raise exception 'only the shop owner can hide reviews' using errcode = '42501';
  end if;
  update public.reviews set hidden = coalesce(p_hidden, false) where id = p_review_id;
end;
$$;

revoke execute on function public.shop_reviews(uuid) from public, anon;
revoke execute on function public.review_reply(uuid, text) from public, anon;
revoke execute on function public.review_set_hidden(uuid, boolean) from public, anon;
grant execute on function public.shop_reviews(uuid) to authenticated, service_role;
grant execute on function public.review_reply(uuid, text) to authenticated, service_role;
grant execute on function public.review_set_hidden(uuid, boolean) to authenticated, service_role;

commit;
