-- When a member with an unpaid or canceled subscription loses access.
-- Written by the Stripe webhook; null means no recorded cutoff.
-- Must be applied BEFORE the code that selects this column is deployed.
-- Members can read it on their own row but not write it (column grants).
alter table public.profiles
  add column if not exists access_ends_at timestamptz;
