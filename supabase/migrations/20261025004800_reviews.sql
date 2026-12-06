-- v3-A (docs/DESIGN_BOOKING_V3_PLAN.md): a customer reviews a finished booking.
--
--   reviews   one row per booking (the unique key keeps it one review per visit; the customer may edit it
--             for 7 days, which src/v2/reviews.js enforces). The server checks who the customer is (LINE's
--             ID token) and that the booking is theirs and completed; the table is for the server's own
--             connection only, like owner_notices. `hidden` lets the shop take a review off the public list.
-- Nothing here changes bookings, points or bills.
begin;

create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  booking_id uuid not null unique references public.bookings(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  rating smallint not null check (rating between 1 and 5),
  tags text[] not null default '{}' check (cardinality(tags) <= 5),
  comment text check (length(comment) <= 1000),
  anonymous boolean not null default false,
  hidden boolean not null default false,
  created_at timestamptz not null default now(),
  edited_at timestamptz
);
create index if not exists reviews_business_created_idx on public.reviews(business_id, created_at desc);

alter table public.reviews enable row level security;
revoke all on public.reviews from anon, authenticated;
grant all on public.reviews to service_role;

commit;
