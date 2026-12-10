-- Back office: limited access for the Hestia team (Step 10.11).
--
-- Until now every platform admin (in a session verified with a second
-- factor) held every permission in every hotel. Now each member has either
-- *full access* (as before) or a Hestia-wide role, and may be allowed to
-- create hotels:
--
-- 1. platform_admins.role_id (null = full access; else a Hestia-wide role)
--    and can_create_hotels. Members who manage the team must have full
--    access, so nobody can hand out more than they hold. Existing members
--    keep full access.
-- 2. is_platform_full(): a platform admin with full access.
--    platform_can_create_hotels(): full access, or the switch.
-- 3. Permissions: a limited member holds exactly their role's permissions
--    (get_my_permissions, auth_has_permission), not their job title's.
-- 4. Every check that let the platform team bypass a rule now needs full
--    access: hotel-wide tickets, the staff guards (access, lock-out, own
--    staff.manage), job titles, Hestia-wide and other hotels' roles, adding a
--    hotel. What stays for every member: switching hotels, the hotels list,
--    app errors, seeing the team and its history, the audit log.
-- 5. The team RPCs take the access: platform_team_add gains p_role_id and
--    p_can_create_hotels; platform_team_set_access is new; platform_team
--    returns role and switch. A role a member has can't be deleted.
--
-- Mobile impact: none (platform members on mobile are AAL1: job title access).

-- ===========================================================================
-- 1. Access per member
-- ===========================================================================

ALTER TABLE public.platform_admins
  ADD COLUMN IF NOT EXISTS role_id uuid REFERENCES public.roles (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS can_create_hotels boolean NOT NULL DEFAULT false;
UPDATE public.platform_admins SET can_create_hotels = true WHERE role_id IS NULL AND NOT can_create_hotels;

ALTER TABLE public.platform_admins DROP CONSTRAINT IF EXISTS platform_admins_manager_full;
ALTER TABLE public.platform_admins ADD CONSTRAINT platform_admins_manager_full
  CHECK (NOT can_manage_team OR role_id IS NULL);

COMMENT ON COLUMN public.platform_admins.role_id IS
  'Null: full access (every permission, every hotel). Otherwise a Hestia-wide role: the member holds exactly its permissions in any hotel.';
COMMENT ON COLUMN public.platform_admins.can_create_hotels IS
  'May create hotels (always, with full access).';

-- Only a Hestia-wide role, whoever writes the row.
CREATE OR REPLACE FUNCTION public._platform_admins_role_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.role_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.roles WHERE id = NEW.role_id AND hotel_id IS NULL) THEN
    RAISE EXCEPTION 'Choose a role every hotel has.' USING ERRCODE = '22023';
  END IF;
  IF NEW.role_id IS NULL THEN
    NEW.can_create_hotels := true;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS platform_admins_role_guard ON public.platform_admins;
CREATE TRIGGER platform_admins_role_guard BEFORE INSERT OR UPDATE ON public.platform_admins
  FOR EACH ROW EXECUTE FUNCTION public._platform_admins_role_guard();

-- ===========================================================================
-- 2. Full access, creating hotels, a member's role
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.is_platform_full()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.is_platform_admin()
     AND EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid() AND role_id IS NULL);
$$;
COMMENT ON FUNCTION public.is_platform_full() IS
  'A platform admin (AAL2) with full access: every permission, and the platform team''s bypasses.';
REVOKE ALL ON FUNCTION public.is_platform_full() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.is_platform_full() TO authenticated;

CREATE OR REPLACE FUNCTION public.platform_can_create_hotels()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.is_platform_admin()
     AND EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = auth.uid() AND (role_id IS NULL OR can_create_hotels));
$$;
REVOKE ALL ON FUNCTION public.platform_can_create_hotels() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_can_create_hotels() TO authenticated;

-- The caller's platform role (null: not a platform admin in this session, or full access).
CREATE OR REPLACE FUNCTION public._platform_role_id()
RETURNS uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT pa.role_id FROM public.platform_admins pa WHERE pa.user_id = auth.uid() AND public.is_platform_admin();
$$;
REVOKE ALL ON FUNCTION public._platform_role_id() FROM public, anon, authenticated;

-- What this session may do on the platform, for the back office's session.
CREATE OR REPLACE FUNCTION public.platform_my_access()
RETURNS TABLE (full_access boolean, can_create_hotels boolean, can_manage_team boolean, role_name text)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT pa.role_id IS NULL, pa.role_id IS NULL OR pa.can_create_hotels, pa.can_manage_team, r.name
    FROM public.platform_admins pa
    LEFT JOIN public.roles r ON r.id = pa.role_id
   WHERE pa.user_id = auth.uid() AND public.is_platform_admin();
$$;
REVOKE ALL ON FUNCTION public.platform_my_access() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_my_access() TO authenticated;

-- ===========================================================================
-- 3. Permissions
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.get_my_permissions()
RETURNS text[]
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT CASE
    WHEN public.is_platform_full() THEN
      (SELECT coalesce(array_agg(p.name ORDER BY p.name), '{}') FROM public.permissions p)
    WHEN public.is_platform_admin() THEN
      -- A limited member: exactly their platform role's permissions.
      (SELECT coalesce(array_agg(p.name ORDER BY p.name), '{}')
         FROM public.role_permissions rp
         JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = public._platform_role_id())
    ELSE
      (SELECT coalesce(array_agg(DISTINCT p.name), '{}')
         FROM public.users u
         LEFT JOIN public.job_titles jt  ON jt.id = u.job_title_id
         JOIN public.role_permissions rp ON rp.role_id = coalesce(u.access_role_id, jt.role_id)
         JOIN public.permissions p       ON p.id = rp.permission_id
        WHERE u.id = auth.uid())
  END;
$$;

CREATE OR REPLACE FUNCTION public.auth_has_permission(p_key text)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT CASE
    WHEN public.is_platform_full() THEN true
    WHEN public.is_platform_admin() THEN EXISTS (
      SELECT 1
        FROM public.role_permissions rp
        JOIN public.permissions p ON p.id = rp.permission_id
       WHERE rp.role_id = public._platform_role_id() AND p.name = p_key)
    ELSE EXISTS (
      SELECT 1
        FROM public.users u
        LEFT JOIN public.job_titles jt  ON jt.id = u.job_title_id
        JOIN public.role_permissions rp ON rp.role_id = coalesce(u.access_role_id, jt.role_id)
        JOIN public.permissions p       ON p.id = rp.permission_id
       WHERE u.id = auth.uid() AND p.name = p_key)
  END;
$$;

-- ===========================================================================
-- 4. Bypasses need full access (the live functions, with that one change)
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.auth_tickets_hotel_wide()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT public.is_platform_full();
$function$;

CREATE OR REPLACE FUNCTION public._users_guard_access()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_mine text[];
  v_new_role uuid;
BEGIN
  IF NEW.access_role_id IS NOT DISTINCT FROM OLD.access_role_id
     AND NEW.job_title_id IS NOT DISTINCT FROM OLD.job_title_id THEN
    RETURN NEW;
  END IF;
  -- A role of another hotel never applies, whoever writes it.
  IF NEW.access_role_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.roles WHERE id = NEW.access_role_id AND (hotel_id IS NULL OR hotel_id = NEW.hotel_id)) THEN
    RAISE EXCEPTION 'That role belongs to another hotel.' USING ERRCODE = '22023';
  END IF;
  IF auth.uid() IS NULL OR current_setting('hestia.auth_sync', true) = 'on' OR public.is_platform_full() THEN
    RETURN NEW;
  END IF;

  IF NEW.access_role_id IS DISTINCT FROM OLD.access_role_id THEN
    IF current_setting('hestia.access_role_write', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'Access roles are changed from the staff page.' USING ERRCODE = '42501';
    END IF;
    IF NEW.id = auth.uid() THEN
      RAISE EXCEPTION 'You can''t change your own access. Ask another manager.' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_mine := public.get_my_permissions();
  -- Hierarchy: only someone with at least a person's rights may change them.
  IF NEW.id <> auth.uid() AND NOT (public._role_permission_names(public._effective_role_id(OLD.id)) <@ v_mine) THEN
    RAISE EXCEPTION '% can do things you can''t, so you can''t change their job title or access.', OLD.full_name
      USING ERRCODE = '42501', HINT = 'Ask someone with at least their access.';
  END IF;
  -- No escalation: the new rights must be ones the caller holds.
  v_new_role := coalesce(NEW.access_role_id, (SELECT role_id FROM public.job_titles WHERE id = NEW.job_title_id));
  IF NOT (public._role_permission_names(v_new_role) <@ v_mine) THEN
    RAISE EXCEPTION 'That gives rights you don''t have yourself.' USING ERRCODE = '42501',
      HINT = 'Choose a role or job title within your own access.';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public._users_guard_lockout()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF auth.uid() IS NULL OR public.is_platform_full() OR NEW.hotel_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF OLD.active
     AND public._role_permission_names(coalesce(OLD.access_role_id, (SELECT role_id FROM public.job_titles WHERE id = OLD.job_title_id)))
         @> ARRAY['backoffice.access', 'settings.manage', 'staff.manage']
     AND NOT public._hotel_has_access_admin(NEW.hotel_id) THEN
    RAISE EXCEPTION 'That would leave nobody who can manage staff, settings and the back office in this hotel.'
      USING ERRCODE = 'P0001', HINT = 'Give someone else that access first.';
  END IF;
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_update_staff(p_user_id uuid, p_full_name text, p_phone text, p_department_id uuid, p_job_title_id uuid, p_shift_id uuid, p_avatar_url text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_title_department uuid;
  v_title_role uuid;
  v_name text := btrim(coalesce(p_full_name, ''));
  v_phone text := nullif(btrim(coalesce(p_phone, '')), '');
BEGIN
  IF NOT public.auth_has_permission('staff.manage') THEN
    RAISE EXCEPTION 'Only a manager can edit staff.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'That person is not in this hotel.' USING ERRCODE = 'P0002';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'Enter a name of up to 120 characters.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_phone) > 30 THEN
    RAISE EXCEPTION 'Enter a phone number of up to 30 characters.' USING ERRCODE = '22023';
  END IF;

  IF p_job_title_id IS NOT NULL THEN
    SELECT department_id, role_id INTO v_title_department, v_title_role FROM public.job_titles WHERE id = p_job_title_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'That job title no longer exists.' USING ERRCODE = 'P0002';
    END IF;
    IF p_department_id IS DISTINCT FROM v_title_department THEN
      RAISE EXCEPTION 'That job title belongs to another department.' USING ERRCODE = '22023';
    END IF;
  ELSIF p_department_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.departments WHERE id = p_department_id) THEN
    RAISE EXCEPTION 'That department no longer exists.' USING ERRCODE = 'P0002';
  END IF;

  IF p_shift_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.shifts WHERE id = p_shift_id AND hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'That shift is not one of this hotel''s.' USING ERRCODE = 'P0002';
  END IF;

  -- Lock-out guard: a manager can't take away their own staff.manage.
  IF p_user_id = auth.uid() AND NOT public.is_platform_full() AND NOT EXISTS (
       SELECT 1
         FROM public.role_permissions rp
         JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = coalesce((SELECT access_role_id FROM public.users WHERE id = p_user_id), v_title_role)
           AND p.name = 'staff.manage'
     ) THEN
    RAISE EXCEPTION 'You can''t give yourself a job title that can''t manage staff. Ask another manager.' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.users
     SET full_name = v_name,
         phone = v_phone,
         department_id = p_department_id,
         job_title_id = p_job_title_id,
         shift_id = p_shift_id,
         avatar_url = CASE WHEN p_avatar_url IS NULL THEN avatar_url ELSE nullif(p_avatar_url, '') END,
         updated_at = now()
   WHERE id = p_user_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.upsert_job_title(p_id uuid, p_key text, p_name text, p_department_id uuid, p_role_id uuid, p_home_variant text, p_rooms_variant text, p_is_department_lead boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_key  text := lower(btrim(coalesce(p_key, '')));
  v_name text := btrim(coalesce(p_name, ''));
  v_id   uuid;
BEGIN
  IF NOT public.is_platform_full() THEN
    RAISE EXCEPTION 'Only Hestia team members with full access can change job titles.' USING ERRCODE = '42501';
  END IF;
  IF v_key !~ '^[a-z][a-z0-9_]{1,59}$' THEN
    RAISE EXCEPTION 'A key is lower case letters, digits and underscores.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'A job title needs a name of up to 60 characters.' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.departments WHERE id = p_department_id) THEN
    RAISE EXCEPTION 'Unknown department.' USING ERRCODE = '22023';
  END IF;
  -- A job title is shared by every hotel, so its role must be Hestia-wide.
  IF NOT EXISTS (SELECT 1 FROM public.roles WHERE id = p_role_id AND hotel_id IS NULL) THEN
    RAISE EXCEPTION 'Unknown role, or a role of one hotel only.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.job_titles WHERE key = v_key AND id IS DISTINCT FROM p_id) THEN
    RAISE EXCEPTION 'Another job title has the key %.', v_key USING ERRCODE = '23505';
  END IF;
  -- home_variant / rooms_variant are checked by the table's constraints.

  IF p_id IS NULL THEN
    INSERT INTO public.job_titles (key, name, department_id, role_id, home_variant, rooms_variant, is_department_lead)
    VALUES (v_key, v_name, p_department_id, p_role_id,
            coalesce(p_home_variant, 'default'), coalesce(p_rooms_variant, 'default'),
            coalesce(p_is_department_lead, false))
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.job_titles
       SET key = v_key, name = v_name, department_id = p_department_id, role_id = p_role_id,
           home_variant = coalesce(p_home_variant, home_variant),
           rooms_variant = coalesce(p_rooms_variant, rooms_variant),
           is_department_lead = coalesce(p_is_department_lead, is_department_lead),
           updated_at = now()
     WHERE id = p_id
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'Job title not found.' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.upsert_role(p_id uuid, p_name text, p_description text, p_base_role_id uuid, p_permissions text[], p_hestia_wide boolean DEFAULT false)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin boolean := public.is_platform_full();
  v_hotel uuid := public.auth_hotel_id();
  v_mine text[] := public.get_my_permissions();
  v_name text := btrim(coalesce(p_name, ''));
  v_description text := nullif(btrim(coalesce(p_description, '')), '');
  v_wanted text[];
  v_unknown text;
  v_scope uuid;
  v_role public.roles%ROWTYPE;
  v_before text[] := '{}';
  v_had_admin boolean;
  v_id uuid;
  v_added text[];
  v_removed text[];
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only a manager who can change settings can manage roles.' USING ERRCODE = '42501';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'A role needs a name of up to 60 characters.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_description) > 200 THEN
    RAISE EXCEPTION 'Keep the description to 200 characters.' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(array_agg(DISTINCT x ORDER BY x), '{}') INTO v_wanted FROM unnest(coalesce(p_permissions, '{}')) x;
  SELECT x INTO v_unknown FROM unnest(v_wanted) x WHERE NOT EXISTS (SELECT 1 FROM public.permissions WHERE name = x) LIMIT 1;
  IF v_unknown IS NOT NULL THEN
    RAISE EXCEPTION 'Unknown permission: %.', v_unknown USING ERRCODE = '22023';
  END IF;
  IF NOT v_admin AND NOT (v_wanted <@ v_mine) THEN
    RAISE EXCEPTION 'You can only include rights you have yourself.' USING ERRCODE = '42501',
      HINT = (SELECT string_agg(x, ', ') FROM unnest(v_wanted) x WHERE NOT x = ANY (v_mine));
  END IF;

  IF p_base_role_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.roles WHERE id = p_base_role_id AND is_system) THEN
    RAISE EXCEPTION 'Choose the standard role this one is based on.' USING ERRCODE = '22023';
  END IF;

  IF p_id IS NULL THEN
    IF coalesce(p_hestia_wide, false) AND NOT v_admin THEN
      RAISE EXCEPTION 'Only the Hestia team can make a role for every hotel.' USING ERRCODE = '42501';
    END IF;
    v_scope := CASE WHEN coalesce(p_hestia_wide, false) THEN NULL ELSE v_hotel END;
    IF NOT coalesce(p_hestia_wide, false) AND v_scope IS NULL THEN
      RAISE EXCEPTION 'Open a hotel first.' USING ERRCODE = '22023';
    END IF;
  ELSE
    SELECT * INTO v_role FROM public.roles WHERE id = p_id FOR UPDATE;
    IF NOT FOUND OR (v_role.hotel_id IS NOT NULL AND v_role.hotel_id IS DISTINCT FROM v_hotel AND NOT v_admin) THEN
      RAISE EXCEPTION 'That role no longer exists.' USING ERRCODE = 'P0002';
    END IF;
    IF v_role.is_system THEN
      RAISE EXCEPTION 'Standard roles come from Hestia''s role matrix and can''t be changed here.' USING ERRCODE = '42501',
        HINT = 'Duplicate it to make your own version.';
    END IF;
    IF v_role.hotel_id IS NULL AND NOT v_admin THEN
      RAISE EXCEPTION 'Only the Hestia team can change a role used by every hotel.' USING ERRCODE = '42501';
    END IF;
    v_before := public._role_permission_names(p_id);
    IF NOT v_admin AND NOT (v_before <@ v_mine) THEN
      RAISE EXCEPTION 'This role can do things you can''t, so you can''t change it.' USING ERRCODE = '42501';
    END IF;
    v_scope := v_role.hotel_id;
  END IF;

  -- One name per scope, and a hotel role can't share a name with a role every hotel has.
  IF EXISTS (
    SELECT 1 FROM public.roles r
     WHERE lower(r.name) = lower(v_name) AND r.id IS DISTINCT FROM p_id
       AND (r.hotel_id IS NULL OR v_scope IS NULL OR r.hotel_id = v_scope)
  ) THEN
    RAISE EXCEPTION 'There is already a role called %.', v_name USING ERRCODE = '23505';
  END IF;

  v_had_admin := v_scope IS NOT NULL AND public._hotel_has_access_admin(v_scope);

  IF p_id IS NULL THEN
    INSERT INTO public.roles (name, description, hotel_id, is_system, base_role_id, created_by_id)
    VALUES (v_name, v_description, v_scope, false, p_base_role_id,
            (SELECT id FROM public.users WHERE id = auth.uid()))
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.roles SET name = v_name, description = v_description, base_role_id = p_base_role_id, updated_at = now()
     WHERE id = p_id RETURNING id INTO v_id;
  END IF;

  DELETE FROM public.role_permissions rp USING public.permissions p
   WHERE rp.role_id = v_id AND p.id = rp.permission_id AND NOT p.name = ANY (v_wanted);
  INSERT INTO public.role_permissions (role_id, permission_id)
  SELECT v_id, p.id FROM public.permissions p WHERE p.name = ANY (v_wanted)
  ON CONFLICT (role_id, permission_id) DO NOTHING;

  IF NOT v_admin AND v_had_admin AND NOT public._hotel_has_access_admin(v_scope) THEN
    RAISE EXCEPTION 'That would leave nobody who can manage staff, settings and the back office in this hotel.'
      USING ERRCODE = 'P0001', HINT = 'Give someone else that access first.';
  END IF;

  -- Activity log (the hotel's, or the caller's hotel for a Hestia-wide role).
  SELECT coalesce(array_agg(x), '{}') INTO v_added FROM unnest(v_wanted) x WHERE NOT x = ANY (v_before);
  SELECT coalesce(array_agg(x), '{}') INTO v_removed FROM unnest(v_before) x WHERE NOT x = ANY (v_wanted);
  IF coalesce(v_scope, v_hotel) IS NOT NULL THEN
    INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action, record_id, old_data, new_data, changed_fields)
    VALUES (coalesce(v_scope, v_hotel), auth.uid(), 'roles', CASE WHEN p_id IS NULL THEN 'INSERT' ELSE 'UPDATE' END,
            CASE WHEN p_id IS NULL THEN 'Created the role ' || v_name
                 ELSE 'Changed the role ' || v_name
                   || CASE WHEN cardinality(v_added) > 0 THEN ' · added ' || cardinality(v_added) ELSE '' END
                   || CASE WHEN cardinality(v_removed) > 0 THEN ' · removed ' || cardinality(v_removed) ELSE '' END END,
            v_id,
            CASE WHEN p_id IS NULL THEN NULL ELSE jsonb_build_object('name', v_role.name, 'permissions', to_jsonb(v_before)) END,
            jsonb_build_object('name', v_name, 'permissions', to_jsonb(v_wanted), 'added', to_jsonb(v_added), 'removed', to_jsonb(v_removed)),
            CASE WHEN p_id IS NULL THEN NULL ELSE ARRAY['permissions'] END);
  END IF;
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.delete_role(p_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin boolean := public.is_platform_full();
  v_role public.roles%ROWTYPE;
  v_people integer;
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only a manager who can change settings can manage roles.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_role FROM public.roles WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR (v_role.hotel_id IS NOT NULL AND v_role.hotel_id IS DISTINCT FROM public.auth_hotel_id() AND NOT v_admin) THEN
    RAISE EXCEPTION 'That role no longer exists.' USING ERRCODE = 'P0002';
  END IF;
  IF v_role.is_system THEN
    RAISE EXCEPTION 'Standard roles can''t be deleted.' USING ERRCODE = '42501';
  END IF;
  IF v_role.hotel_id IS NULL AND NOT v_admin THEN
    RAISE EXCEPTION 'Only the Hestia team can delete a role used by every hotel.' USING ERRCODE = '42501';
  END IF;
  IF NOT v_admin AND NOT (public._role_permission_names(p_id) <@ public.get_my_permissions()) THEN
    RAISE EXCEPTION 'This role can do things you can''t, so you can''t delete it.' USING ERRCODE = '42501';
  END IF;
  SELECT count(*) INTO v_people FROM public.users WHERE access_role_id = p_id;
  IF v_people > 0 THEN
    RAISE EXCEPTION '% % this role. Give them another role first.', v_people, CASE WHEN v_people = 1 THEN 'person has' ELSE 'people have' END
      USING ERRCODE = '23503';
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_admins WHERE role_id = p_id) THEN
    RAISE EXCEPTION 'Someone on the Hestia team has this role. Change their access first.' USING ERRCODE = '23503';
  END IF;
  IF EXISTS (SELECT 1 FROM public.job_titles WHERE role_id = p_id) THEN
    RAISE EXCEPTION 'A job title uses this role. Change the job title first.' USING ERRCODE = '23503';
  END IF;

  DELETE FROM public.roles WHERE id = p_id;
  IF coalesce(v_role.hotel_id, public.auth_hotel_id()) IS NOT NULL THEN
    INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action, record_id, old_data)
    VALUES (coalesce(v_role.hotel_id, public.auth_hotel_id()), auth.uid(), 'roles', 'DELETE', 'Deleted the role ' || v_role.name, p_id,
            jsonb_build_object('name', v_role.name));
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_hotel(p_name text, p_timezone text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_name    text := btrim(coalesce(p_name, ''));
  v_hotel   uuid;
  v_default uuid;
BEGIN
  IF NOT public.platform_can_create_hotels() THEN
    RAISE EXCEPTION 'Only Hestia team members who can create hotels can add one.' USING ERRCODE = '42501';
  END IF;
  -- CHECK hotels_name_length (20261019090000) and UNIQUE hotels_name_key.
  IF char_length(v_name) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION 'The hotel name must be 1 to 40 characters.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.hotels WHERE lower(name) = lower(v_name)) THEN
    RAISE EXCEPTION 'Another hotel already uses that name.' USING ERRCODE = '23505';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_timezone) THEN
    RAISE EXCEPTION 'Unknown time zone: %', p_timezone USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.hotels (name, timezone) VALUES (v_name, p_timezone) RETURNING id INTO v_hotel;

  -- The shifts every hotel starts with (edited in step 2 of the wizard, or on Shifts).
  INSERT INTO public.shifts (hotel_id, name, start_time, end_time)
  VALUES (v_hotel, 'AM', '06:00', '14:00'),
         (v_hotel, 'PM', '14:00', '22:00'),
         (v_hotel, 'Night', '22:00', '06:00');

  INSERT INTO public.public_areas (hotel_id, name, sort_order)
  VALUES (v_hotel, 'Reception', 1), (v_hotel, 'Lobby', 2);

  -- The engineering round's checklist: the default hotel's, as it stands.
  SELECT id INTO v_default FROM public.hotels WHERE is_default AND id <> v_hotel ORDER BY created_at LIMIT 1;
  IF v_default IS NOT NULL THEN
    INSERT INTO public.inspection_items (hotel_id, department_id, category, name, image_key, sort_order, active)
    SELECT v_hotel, department_id, category, name, image_key, sort_order, true
      FROM public.inspection_items
     WHERE hotel_id = v_default AND active;
  END IF;

  INSERT INTO public.platform_audit_log (actor_id, action, hotel_id, details)
  VALUES (auth.uid(), 'create_hotel', v_hotel, jsonb_build_object('name', v_name, 'timezone', p_timezone));

  RETURN v_hotel;
END;
$function$;

-- ===========================================================================
-- 5. The team, with access
-- ===========================================================================

ALTER TABLE public.platform_audit_log DROP CONSTRAINT IF EXISTS platform_audit_log_action_check;
ALTER TABLE public.platform_audit_log ADD CONSTRAINT platform_audit_log_action_check
  CHECK (action = ANY (ARRAY['grant_platform_admin', 'revoke_platform_admin', 'change_platform_admin', 'switch_hotel', 'create_hotel']));

DROP FUNCTION IF EXISTS public.platform_team();
CREATE FUNCTION public.platform_team()
RETURNS TABLE (
  user_id           uuid,
  full_name         text,
  email             text,
  avatar_url        text,
  hotel_name        text,
  role_id           uuid,
  role_name         text,
  can_create_hotels boolean,
  can_manage_team   boolean,
  has_mfa           boolean,
  last_sign_in_at   timestamptz,
  added_at          timestamptz,
  added_by_name     text,
  note              text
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
           p.role_id,
           r.name,
           p.role_id IS NULL OR p.can_create_hotels,
           p.can_manage_team,
           EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = p.user_id AND f.status = 'verified'),
           a.last_sign_in_at,
           p.created_at,
           coalesce(b.full_name, ba.email)::text,
           p.note
      FROM public.platform_admins p
      JOIN auth.users a ON a.id = p.user_id
      LEFT JOIN public.roles r ON r.id = p.role_id
      LEFT JOIN public.users u ON u.id = p.user_id
      LEFT JOIN public.hotels h ON h.id = u.hotel_id
      LEFT JOIN public.users b ON b.id = p.added_by
      LEFT JOIN auth.users ba ON ba.id = p.added_by
     ORDER BY lower(coalesce(u.full_name, a.email));
END;
$$;
REVOKE ALL ON FUNCTION public.platform_team() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_team() TO authenticated;

-- A role for a member: Hestia-wide, or null for full access.
CREATE OR REPLACE FUNCTION public._platform_team_check_role(p_role_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_name text;
BEGIN
  IF p_role_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT name INTO v_name FROM public.roles WHERE id = p_role_id AND hotel_id IS NULL;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Choose a role every hotel has.' USING ERRCODE = '22023';
  END IF;
  RETURN v_name;
END;
$$;
REVOKE ALL ON FUNCTION public._platform_team_check_role(uuid) FROM public, anon, authenticated;

DROP FUNCTION IF EXISTS public.platform_team_add(text, boolean, text);
CREATE FUNCTION public.platform_team_add(
  p_email text,
  p_role_id uuid DEFAULT NULL,
  p_can_create_hotels boolean DEFAULT false,
  p_can_manage_team boolean DEFAULT false,
  p_note text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_role_name text;
  v_create boolean := p_role_id IS NULL OR coalesce(p_can_create_hotels, false);
BEGIN
  LOCK TABLE public.platform_admins IN SHARE ROW EXCLUSIVE MODE;
  PERFORM public._platform_team_guard();
  IF v_note IS NOT NULL AND char_length(v_note) > 200 THEN
    RAISE EXCEPTION 'Keep the reason under 200 characters.' USING ERRCODE = '22023';
  END IF;
  v_role_name := public._platform_team_check_role(p_role_id);
  IF coalesce(p_can_manage_team, false) AND p_role_id IS NOT NULL THEN
    RAISE EXCEPTION 'Team managers need full access.' USING ERRCODE = '22023';
  END IF;
  SELECT id INTO v_user FROM auth.users WHERE lower(email) = lower(btrim(coalesce(p_email, '')));
  IF v_user IS NULL OR NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_user) THEN
    RAISE EXCEPTION 'No Hestia account uses that email. Invite them to a hotel first, then add them here.' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = v_user) THEN
    RAISE EXCEPTION 'They are already on the Hestia team.' USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.platform_admins (user_id, role_id, can_create_hotels, can_manage_team, added_by, note)
  VALUES (v_user, p_role_id, v_create, coalesce(p_can_manage_team, false), auth.uid(), v_note);
  INSERT INTO public.platform_audit_log (actor_id, action, target_user_id, details)
  VALUES (auth.uid(), 'grant_platform_admin', v_user,
          jsonb_build_object('note', v_note, 'can_manage_team', coalesce(p_can_manage_team, false), 'access', coalesce(v_role_name, 'full'),
                             'can_create_hotels', v_create, 'via', 'back office'));
  RETURN v_user;
END;
$$;
REVOKE ALL ON FUNCTION public.platform_team_add(text, uuid, boolean, boolean, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_team_add(text, uuid, boolean, boolean, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.platform_team_set_access(p_user_id uuid, p_role_id uuid, p_can_create_hotels boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.platform_admins%ROWTYPE;
  v_role_name text;
  v_create boolean := p_role_id IS NULL OR coalesce(p_can_create_hotels, false);
BEGIN
  LOCK TABLE public.platform_admins IN SHARE ROW EXCLUSIVE MODE;
  PERFORM public._platform_team_guard();
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You can''t change your own access. Ask another team manager.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.platform_admins WHERE user_id = p_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'They are no longer on the Hestia team.' USING ERRCODE = 'P0002';
  END IF;
  v_role_name := public._platform_team_check_role(p_role_id);
  IF v_row.can_manage_team AND p_role_id IS NOT NULL THEN
    RAISE EXCEPTION 'Team managers need full access. Stop them managing the team first.' USING ERRCODE = '22023';
  END IF;
  IF v_row.role_id IS NOT DISTINCT FROM p_role_id AND v_row.can_create_hotels = v_create THEN
    RETURN;
  END IF;

  UPDATE public.platform_admins SET role_id = p_role_id, can_create_hotels = v_create WHERE user_id = p_user_id;
  INSERT INTO public.platform_audit_log (actor_id, action, target_user_id, details)
  VALUES (auth.uid(), 'change_platform_admin', p_user_id,
          jsonb_build_object('access', coalesce(v_role_name, 'full'), 'can_create_hotels', v_create));
END;
$$;
REVOKE ALL ON FUNCTION public.platform_team_set_access(uuid, uuid, boolean) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.platform_team_set_access(uuid, uuid, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION public.platform_team_set_manager(p_user_id uuid, p_can_manage_team boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  LOCK TABLE public.platform_admins IN SHARE ROW EXCLUSIVE MODE;
  PERFORM public._platform_team_guard();
  IF p_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You can''t change your own access. Ask another team manager.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_user_id) THEN
    RAISE EXCEPTION 'They are no longer on the Hestia team.' USING ERRCODE = 'P0002';
  END IF;
  IF p_can_manage_team AND EXISTS (SELECT 1 FROM public.platform_admins WHERE user_id = p_user_id AND role_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Team managers need full access. Give them full access first.' USING ERRCODE = '22023';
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
