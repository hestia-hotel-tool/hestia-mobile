-- Back office: the Hestia team managed from the back office (Step 10.10).
--
-- Until now platform admins were added and removed only with SQL
-- (platform_grant_admin / platform_revoke_admin, service role). This lets
-- members who *manage the team* do it from Platform → Hestia team:
--
-- 1. platform_admins gains can_manage_team (who may add, change and remove
--    members), added_by and note. Existing members keep everything they had
--    and manage the team, so nothing changes for them.
-- 2. platform_team(): the members with name, email, home hotel, whether they
--    have an authenticator, last sign-in and who added them (platform admins).
-- 3. platform_team_add / platform_team_set_manager / platform_team_remove:
--    team managers only, in a session verified with a second factor (AAL2,
--    through is_platform_admin()). Nobody changes their own access, and the
--    team always keeps at least one manager. Every change is audited.
-- 4. platform_team_history(): the team's changes, newest first.
--
-- Everyone on the team still holds every permission (unchanged). Limiting
-- what a member may do inside hotels is the next step (10.11).
-- platform_grant_admin / platform_revoke_admin stay for the service role.
--
-- Mobile impact: none.

-- ===========================================================================
-- 1. Who manages the team
-- ===========================================================================

ALTER TABLE public.platform_admins
  ADD COLUMN IF NOT EXISTS can_manage_team boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS added_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS note text CHECK (note IS NULL OR char_length(note) <= 200);

-- Today's members were added by engineering and run the platform: they keep it.
UPDATE public.platform_admins SET can_manage_team = true WHERE NOT can_manage_team;

COMMENT ON COLUMN public.platform_admins.can_manage_team IS
  'May add, change and remove members of the Hestia team from the back office.';

ALTER TABLE public.platform_audit_log DROP CONSTRAINT IF EXISTS platform_audit_log_action_check;
ALTER TABLE public.platform_audit_log ADD CONSTRAINT platform_audit_log_action_check
  CHECK (action = ANY (ARRAY['grant_platform_admin', 'revoke_platform_admin', 'change_platform_admin', 'switch_hotel', 'create_hotel']));

CREATE OR REPLACE FUNCTION public.is_platform_team_manager()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.is_platform_admin()
     AND EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid() AND can_manage_team);
$$;
COMMENT ON FUNCTION public.is_platform_team_manager() IS
  'A platform admin (AAL2) who may manage the Hestia team.';
REVOKE ALL ON FUNCTION public.is_platform_team_manager() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.is_platform_team_manager() TO authenticated;

-- ===========================================================================
-- 2. The team
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.platform_team()
RETURNS TABLE (
  user_id          uuid,
  full_name        text,
  email            text,
  avatar_url       text,
  hotel_name       text,
  can_manage_team  boolean,
  has_mfa          boolean,
  last_sign_in_at  timestamptz,
  added_at         timestamptz,
  added_by_name    text,
  note             text
)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only the Hestia team can see the Hestia team.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT p.user_id,
           coalesce(u.full_name, a.email)::text,
           a.email::text,
           u.avatar_url,
           h.name,
           p.can_manage_team,
           EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = p.user_id AND f.status = 'verified'),
           a.last_sign_in_at,
           p.created_at,
           coalesce(b.full_name, ba.email)::text,
           p.note
      FROM public.platform_admins p
      JOIN auth.users a ON a.id = p.user_id
      LEFT JOIN public.users u ON u.id = p.user_id
      LEFT JOIN public.hotels h ON h.id = u.hotel_id
      LEFT JOIN public.users b ON b.id = p.added_by
      LEFT JOIN auth.users ba ON ba.id = p.added_by
     ORDER BY lower(coalesce(u.full_name, a.email));
END;
$$;
REVOKE ALL ON FUNCTION public.platform_team() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_team() TO authenticated;

-- ===========================================================================
-- 3. Adding, changing, removing
-- ===========================================================================

CREATE OR REPLACE FUNCTION public._platform_team_guard()
RETURNS void
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_platform_team_manager() THEN
    RAISE EXCEPTION 'Only Hestia team members who manage the team can change it, after verifying with their authenticator.' USING ERRCODE = '42501';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._platform_team_guard() FROM public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.platform_team_add(p_email text, p_can_manage_team boolean DEFAULT false, p_note text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
BEGIN
  LOCK TABLE public.platform_admins IN SHARE ROW EXCLUSIVE MODE;
  PERFORM public._platform_team_guard();
  IF v_note IS NOT NULL AND char_length(v_note) > 200 THEN
    RAISE EXCEPTION 'Keep the reason under 200 characters.' USING ERRCODE = '22023';
  END IF;
  SELECT id INTO v_user FROM auth.users WHERE lower(email) = lower(btrim(coalesce(p_email, '')));
  -- A staff profile is needed to work inside hotels (platform_switch_hotel moves it).
  IF v_user IS NULL OR NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_user) THEN
    RAISE EXCEPTION 'No Hestia account uses that email. Invite them to a hotel first, then add them here.' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = v_user) THEN
    RAISE EXCEPTION 'They are already on the Hestia team.' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.platform_admins (user_id, can_manage_team, added_by, note)
  VALUES (v_user, coalesce(p_can_manage_team, false), auth.uid(), v_note);
  INSERT INTO public.platform_audit_log (actor_id, action, target_user_id, details)
  VALUES (auth.uid(), 'grant_platform_admin', v_user,
          jsonb_build_object('note', v_note, 'can_manage_team', coalesce(p_can_manage_team, false), 'via', 'back office'));
  RETURN v_user;
END;
$$;
REVOKE ALL ON FUNCTION public.platform_team_add(text, boolean, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_team_add(text, boolean, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.platform_team_set_manager(p_user_id uuid, p_can_manage_team boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Serialise team changes, then check: a manager demoted a moment ago can't act.
  LOCK TABLE public.platform_admins IN SHARE ROW EXCLUSIVE MODE;
  PERFORM public._platform_team_guard();
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You can''t change your own access. Ask another team manager.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_user_id) THEN
    RAISE EXCEPTION 'They are no longer on the Hestia team.' USING ERRCODE = 'P0002';
  END IF;
  IF NOT p_can_manage_team AND NOT EXISTS (
    SELECT 1 FROM public.platform_admins WHERE can_manage_team AND user_id <> p_user_id
  ) THEN
    RAISE EXCEPTION 'The Hestia team needs at least one person who manages it.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.platform_admins SET can_manage_team = p_can_manage_team
   WHERE user_id = p_user_id AND can_manage_team IS DISTINCT FROM p_can_manage_team;
  IF FOUND THEN
    INSERT INTO public.platform_audit_log (actor_id, action, target_user_id, details)
    VALUES (auth.uid(), 'change_platform_admin', p_user_id, jsonb_build_object('can_manage_team', p_can_manage_team));
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.platform_team_set_manager(uuid, boolean) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_team_set_manager(uuid, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.platform_team_remove(p_user_id uuid, p_note text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
BEGIN
  LOCK TABLE public.platform_admins IN SHARE ROW EXCLUSIVE MODE;
  PERFORM public._platform_team_guard();
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You can''t remove yourself. Ask another team manager.' USING ERRCODE = '42501';
  END IF;
  IF v_note IS NOT NULL AND char_length(v_note) > 200 THEN
    RAISE EXCEPTION 'Keep the reason under 200 characters.' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_admins WHERE can_manage_team AND user_id <> p_user_id) THEN
    RAISE EXCEPTION 'The Hestia team needs at least one person who manages it.' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.platform_admins WHERE user_id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'They are no longer on the Hestia team.' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.platform_audit_log (actor_id, action, target_user_id, details)
  VALUES (auth.uid(), 'revoke_platform_admin', p_user_id, jsonb_build_object('note', v_note, 'via', 'back office'));
END;
$$;
REVOKE ALL ON FUNCTION public.platform_team_remove(uuid, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_team_remove(uuid, text) TO authenticated;

-- ===========================================================================
-- 4. History
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.platform_team_history(p_limit integer DEFAULT 50)
RETURNS TABLE (
  id           bigint,
  created_at   timestamptz,
  action       text,
  actor_name   text,
  target_name  text,
  details      jsonb
)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only the Hestia team can see the Hestia team.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT l.id, l.created_at, l.action,
           -- No actor: engineering, with SQL.
           CASE WHEN l.actor_id IS NULL THEN NULL ELSE coalesce(au.full_name, aa.email)::text END,
           coalesce(tu.full_name, ta.email)::text,
           l.details
      FROM public.platform_audit_log l
      LEFT JOIN public.users au ON au.id = l.actor_id
      LEFT JOIN auth.users aa ON aa.id = l.actor_id
      LEFT JOIN public.users tu ON tu.id = l.target_user_id
      LEFT JOIN auth.users ta ON ta.id = l.target_user_id
     WHERE l.action IN ('grant_platform_admin', 'revoke_platform_admin', 'change_platform_admin')
     ORDER BY l.created_at DESC, l.id DESC
     LIMIT least(greatest(coalesce(p_limit, 50), 1), 200);
END;
$$;
REVOKE ALL ON FUNCTION public.platform_team_history(integer) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_team_history(integer) TO authenticated;
