-- Back office: two-step verification compulsory for platform admins.
--
-- 20261015110000 made it optional: an admin without a verified authenticator
-- kept every platform power on a password alone. A platform admin can switch
-- into any hotel and read all of it, so every platform power now needs a
-- session that used the second factor (AAL2), as 20261015100000 first had it.
--
-- An admin without an authenticator is still a member (platform_admin_member)
-- and the back office sends them to /mfa to set one up; until then they have
-- only their job title's permissions in their current hotel.
--
-- Mobile impact: none in code. A platform admin signed in on the app (AAL1)
-- gets their job title's access, without the platform extras in
-- 20261026090000 and 20261109090000.

CREATE OR REPLACE FUNCTION public.is_platform_admin()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid())
     AND coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2';
$$;
COMMENT ON FUNCTION public.is_platform_admin() IS
  'A platform admin, in a session that used their second factor (AAL2). Every platform power checks this.';
