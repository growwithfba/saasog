-- Lock down public.profiles.
--
-- Before: anyone holding the public anon key could read every profile
-- (plan, Stripe ids, phone), look up a member's login email through
-- get_user_profile(), and any signed-in member could edit their own billing
-- columns (tier, subscription_status, stripe_subscription_id, ...).
--
-- After: members read only their own row and can change only non-billing
-- columns. Server routes that use the service role are unaffected.
--
-- The "Shared by" name on public market pages is read with the service role
-- in src/app/api/analyze/[id]/route.ts. Without that change the name is blank.

begin;

-- 1) Members read only their own profile; signed-out visitors read none.
drop policy if exists "profiles_select_all" on public.profiles;
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own"
  on public.profiles for select
  to authenticated
  using ((select auth.uid()) = id);

-- 2) Members can write only the columns the app writes from their session.
--    `id` is needed because upsert sets it; the existing insert/update
--    policies still pin it to the member's own id.
revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant insert (id, full_name, username, preferences, updated_at)
  on public.profiles to authenticated;
grant update (id, full_name, username, preferences, updated_at)
  on public.profiles to authenticated;

-- 3) Unused by the app; returned the login email for any user id.
revoke execute on function public.get_user_profile(uuid)
  from public, anon, authenticated;

commit;
