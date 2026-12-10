-- Back office Phase 10.1: custom roles and per-person access roles.
--
-- Until now a person's rights came only from their job title's role, and the
-- 13 roles (from the signed-off matrix, docs/spec/hestia-roles-2026-01-03.pdf)
-- were the only ones. This adds:
--   * custom roles: a hotel's own (hotel_id set) or Hestia-wide (hotel_id null,
--     platform team only). Each starts from a standard role (base_role_id),
--     whose key keeps routing notifications (engineering lead, housekeeping
--     supervisor) for the people who hold the copy.
--   * users.access_role_id: gives one person a role other than their job
--     title's. Null = follow the job title. (users.role_id stays deprecated.)
--   * one rule for "which role does this person have": coalesce(access_role_id,
--     job title's role), used by every function that resolved roles.
--   * guards: nobody grants rights they don't hold, changes their own access
--     role, or changes someone who can do more than they can; a hotel keeps at
--     least one active person who can manage staff, settings and the back office.
-- The 13 standard roles stay as the matrix defines them (is_system): they are
-- changed through the matrix and a migration, never from the app.
-- Permissions stay a fixed catalogue: the apps check those keys, so a new key
-- would do nothing until code uses it.

BEGIN;

-- 1. Roles: scope and origin ------------------------------------------------

ALTER TABLE public.roles
  ADD COLUMN IF NOT EXISTS hotel_id uuid REFERENCES public.hotels(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS is_system boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS base_role_id uuid REFERENCES public.roles(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS created_by_id uuid REFERENCES public.users(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.roles.hotel_id IS 'Null: every hotel sees the role. Set: a role of that hotel only.';
COMMENT ON COLUMN public.roles.is_system IS 'True for the roles of the signed-off matrix (seeded by migrations; default true so later seeds need no change). Custom roles are false.';
COMMENT ON COLUMN public.roles.base_role_id IS 'The standard role a custom role started from; its key routes notifications for the people who hold the custom role.';

ALTER TABLE public.roles
  ADD CONSTRAINT roles_custom_has_base CHECK (is_system OR base_role_id IS NOT NULL),
  ADD CONSTRAINT roles_system_is_global CHECK (NOT is_system OR (hotel_id IS NULL AND base_role_id IS NULL));

-- Names are unique per scope (two hotels may both have "Night Supervisor").
-- Seeds upsert roles on key, never on name.
ALTER TABLE public.roles DROP CONSTRAINT IF EXISTS roles_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS roles_scope_name_key
  ON public.roles (coalesce(hotel_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));
CREATE INDEX IF NOT EXISTS roles_hotel_id_idx ON public.roles (hotel_id) WHERE hotel_id IS NOT NULL;

-- 2. A person's own access role -----------------------------------------------

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS access_role_id uuid REFERENCES public.roles(id) ON DELETE RESTRICT;
COMMENT ON COLUMN public.users.access_role_id IS 'A role given to this person instead of their job title''s. Null: the job title''s role. Set only through set_staff_access_role.';
CREATE INDEX IF NOT EXISTS users_access_role_id_idx ON public.users (access_role_id) WHERE access_role_id IS NOT NULL;

-- 3. Helpers (internal: not callable by app users) ----------------------------

-- The key that decides notification routing: a custom role's base role's key.
CREATE OR REPLACE FUNCTION public._role_base_key(p_role_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(b.key, r.key) FROM public.roles r LEFT JOIN public.roles b ON b.id = r.base_role_id WHERE r.id = p_role_id;
$$;

CREATE OR REPLACE FUNCTION public._role_permission_names(p_role_id uuid)
RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(array_agg(p.name ORDER BY p.name), '{}')
    FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
   WHERE rp.role_id = p_role_id;
$$;

CREATE OR REPLACE FUNCTION public._effective_role_id(p_user_id uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(u.access_role_id, jt.role_id) FROM public.users u LEFT JOIN public.job_titles jt ON jt.id = u.job_title_id WHERE u.id = p_user_id;
$$;

-- Does this hotel still have an active person who can run it from the back office?
CREATE OR REPLACE FUNCTION public._hotel_has_access_admin(p_hotel_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u LEFT JOIN public.job_titles jt ON jt.id = u.job_title_id
     WHERE u.hotel_id = p_hotel_id AND u.active
       AND public._role_permission_names(coalesce(u.access_role_id, jt.role_id)) @> ARRAY['backoffice.access', 'settings.manage', 'staff.manage']
  );
$$;

REVOKE ALL ON FUNCTION public._role_base_key(uuid), public._role_permission_names(uuid),
  public._effective_role_id(uuid), public._hotel_has_access_admin(uuid) FROM PUBLIC, anon, authenticated;

-- 4. Who sees which role --------------------------------------------------------

DROP POLICY IF EXISTS "Authenticated users can read roles" ON public.roles;
CREATE POLICY "Roles of every hotel, this hotel's own" ON public.roles FOR SELECT TO authenticated
  USING (hotel_id IS NULL OR hotel_id = public.auth_hotel_id() OR public.is_platform_admin());

DROP POLICY IF EXISTS "Authenticated users can read role_permissions" ON public.role_permissions;
CREATE POLICY "Grants of the roles one can see" ON public.role_permissions FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.roles r WHERE r.id = role_id));
-- Writes go only through the functions below (no write policies).

-- 5. Guard on people's access ---------------------------------------------------

CREATE OR REPLACE FUNCTION public._users_guard_access()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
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
  IF auth.uid() IS NULL OR current_setting('hestia.auth_sync', true) = 'on' OR public.is_platform_admin() THEN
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
$$;

DROP TRIGGER IF EXISTS users_guard_access ON public.users;
CREATE TRIGGER users_guard_access BEFORE UPDATE OF access_role_id, job_title_id ON public.users
  FOR EACH ROW EXECUTE FUNCTION public._users_guard_access();

-- Lock-out: the last active person who can run the hotel can't lose it (the
-- platform team can, and can always put it right).
CREATE OR REPLACE FUNCTION public._users_guard_lockout()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NULL OR public.is_platform_admin() OR NEW.hotel_id IS NULL THEN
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
$$;

DROP TRIGGER IF EXISTS users_guard_lockout ON public.users;
CREATE TRIGGER users_guard_lockout AFTER UPDATE OF access_role_id, job_title_id, active ON public.users
  FOR EACH ROW EXECUTE FUNCTION public._users_guard_lockout();

REVOKE ALL ON FUNCTION public._users_guard_access(), public._users_guard_lockout() FROM PUBLIC, anon, authenticated;

-- 6. Self-edit guard: access_role_id is managed, like the job title -------------
CREATE OR REPLACE FUNCTION public._users_guard_self_edit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- Server-side writes (no user), the auth sync trigger and staff managers may change anything.
  IF auth.uid() IS NULL
     OR current_setting('hestia.auth_sync', true) = 'on'
     OR public.auth_has_permission('staff.manage') THEN
    RETURN NEW;
  END IF;
  IF current_setting('hestia.platform_switch', true) = 'on'
     AND public.is_platform_admin()
     AND NEW.id = auth.uid()
     AND NEW.job_title_id IS NOT DISTINCT FROM OLD.job_title_id
     AND NEW.role_id IS NOT DISTINCT FROM OLD.role_id
     AND NEW.access_role_id IS NOT DISTINCT FROM OLD.access_role_id
     AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
     AND NEW.shift_id IS NOT DISTINCT FROM OLD.shift_id
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND NEW.email IS NOT DISTINCT FROM OLD.email
     AND NEW.active IS NOT DISTINCT FROM OLD.active
     AND NEW.invited_at IS NOT DISTINCT FROM OLD.invited_at
     AND NEW.last_sign_in_at IS NOT DISTINCT FROM OLD.last_sign_in_at THEN
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.job_title_id IS DISTINCT FROM OLD.job_title_id
     OR NEW.role_id IS DISTINCT FROM OLD.role_id
     OR NEW.access_role_id IS DISTINCT FROM OLD.access_role_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.shift_id IS DISTINCT FROM OLD.shift_id
     OR NEW.hotel_id IS DISTINCT FROM OLD.hotel_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.email IS DISTINCT FROM OLD.email
     OR NEW.active IS DISTINCT FROM OLD.active
     OR NEW.invited_at IS DISTINCT FROM OLD.invited_at
     OR NEW.last_sign_in_at IS DISTINCT FROM OLD.last_sign_in_at THEN
    RAISE EXCEPTION 'Your job title, department and shift are managed by your manager.'
      USING ERRCODE = '42501', HINT = 'You can change your name, photo and phone number.';
  END IF;
  RETURN NEW;
END;
$function$;

-- 7. Every function that resolved a person's role now uses coalesce(access_role_id, job title's role);
--    the ones routing by role key use the base role's key (_role_base_key).

CREATE OR REPLACE FUNCTION public.auth_has_permission(p_key text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT public.is_platform_admin()
      OR EXISTS (
           SELECT 1
             FROM public.users u
             LEFT JOIN public.job_titles jt  ON jt.id = u.job_title_id
             JOIN public.role_permissions rp ON rp.role_id = coalesce(u.access_role_id, jt.role_id)
             JOIN public.permissions p       ON p.id = rp.permission_id
            WHERE u.id = auth.uid() AND p.name = p_key
         );
$function$;

CREATE OR REPLACE FUNCTION public.get_my_permissions()
 RETURNS text[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT CASE
    WHEN public.is_platform_admin() THEN
      (SELECT coalesce(array_agg(p.name ORDER BY p.name), '{}') FROM public.permissions p)
    ELSE
      (SELECT coalesce(array_agg(DISTINCT p.name), '{}')
         FROM public.users u
         LEFT JOIN public.job_titles jt  ON jt.id = u.job_title_id
         JOIN public.role_permissions rp ON rp.role_id = coalesce(u.access_role_id, jt.role_id)
         JOIN public.permissions p       ON p.id = rp.permission_id
        WHERE u.id = auth.uid())
  END;
$function$;

CREATE OR REPLACE FUNCTION public._department_ticket_lead_ids(p_hotel_id uuid, p_department_id uuid)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH members AS (
    SELECT u.id, r.id AS role_id, public._role_base_key(r.id) AS role_key
      FROM public.users u
      JOIN public.job_titles jt ON jt.id = u.job_title_id
      LEFT JOIN public.roles r ON r.id = coalesce(u.access_role_id, jt.role_id)
     WHERE u.hotel_id = p_hotel_id AND jt.department_id = p_department_id
  ), leads AS (
    SELECT m.id FROM members m
     WHERE m.role_key = 'engineering_lead'
        OR EXISTS (
          SELECT 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
           WHERE rp.role_id = m.role_id AND p.name = 'tickets.manage'
        )
  )
  SELECT id FROM leads
  UNION ALL
  SELECT id FROM members WHERE NOT EXISTS (SELECT 1 FROM leads);
$function$;

CREATE OR REPLACE FUNCTION public._engineering_lead_ids(p_hotel_id uuid)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT u.id
    FROM public.users u
    JOIN public.job_titles jt ON jt.id = u.job_title_id
    JOIN public.roles r ON r.id = coalesce(u.access_role_id, jt.role_id)
   WHERE u.hotel_id = p_hotel_id AND public._role_base_key(r.id) = 'engineering_lead';
$function$;

CREATE OR REPLACE FUNCTION public._lost_and_found_notify_registered()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_registrant uuid := coalesce(NEW.registered_by_id, auth.uid());
  v_tz text;
  v_reg text;
  v_found_by text;
  v_stored_by text;
  v_stored text;
  v_when text;
  v_body text;
BEGIN
  IF v_registrant IS NULL THEN
    RETURN NULL;
  END IF;
  -- Management registering it themselves: nobody above them to tell.
  IF EXISTS (
    SELECT 1 FROM public.users u
      LEFT JOIN public.job_titles jt ON jt.id = u.job_title_id
      JOIN public.role_permissions rp ON rp.role_id = coalesce(u.access_role_id, jt.role_id)
      JOIN public.permissions p ON p.id = rp.permission_id
     WHERE u.id = v_registrant AND p.name = 'lost_and_found.register_others'
  ) THEN
    RETURN NULL;
  END IF;

  SELECT coalesce(timezone, 'UTC') INTO v_tz FROM public.hotels WHERE id = NEW.hotel_id;
  SELECT full_name INTO v_reg FROM public.users WHERE id = v_registrant;
  SELECT full_name INTO v_found_by FROM public.users WHERE id = NEW.found_by_id;
  SELECT full_name INTO v_stored_by FROM public.users WHERE id = coalesce(NEW.stored_by_id, v_registrant);
  SELECT label INTO v_stored FROM public.lost_and_found_storage_locations
   WHERE hotel_id = NEW.hotel_id AND key = NEW.storage_location LIMIT 1;
  v_when := to_char(coalesce(NEW.found_at, NEW.created_at, now()) AT TIME ZONE coalesce(v_tz, 'UTC'), 'DD Mon HH24:MI');

  v_body := format('%s registered %s%s.', coalesce(v_reg, 'Someone'), NEW.item_name,
              CASE WHEN NEW.tracking_number IS NOT NULL THEN format(' (%s)', NEW.tracking_number) ELSE '' END)
    || E'\n' || format('Found: %s · %s%s', coalesce(nullif(btrim(NEW.found_location), ''), 'Unknown place'), v_when,
              CASE WHEN v_found_by IS NOT NULL THEN ' · by ' || v_found_by ELSE '' END)
    || E'\n' || format('Stored: %s%s',
              coalesce(v_stored, nullif(btrim(NEW.storage_location), ''), 'Not stored yet'),
              CASE WHEN v_stored_by IS NOT NULL THEN ' · by ' || v_stored_by ELSE '' END)
    || E'\n' || format('Status: %s', initcap(coalesce(NEW.status, 'stored')))
    || CASE WHEN nullif(btrim(coalesce(NEW.description, NEW.notes, '')), '') IS NOT NULL
         THEN E'\n' || 'Notes: ' || left(btrim(coalesce(NEW.description, NEW.notes)), 300) ELSE '' END;

  PERFORM public._notify_user(
    s.id, NEW.hotel_id, 'lost_found_registered', 'Item registered', v_body,
    jsonb_strip_nulls(jsonb_build_object(
      'lostAndFoundId', NEW.id,
      'roomId', NEW.room_id,
      'photoUrls', CASE WHEN coalesce(array_length(NEW.photo_urls, 1), 0) > 0 THEN to_jsonb(NEW.photo_urls) END)))
    FROM public._lost_and_found_superior_ids(NEW.hotel_id, v_registrant) AS s(id);
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public._lost_and_found_superior_ids(p_hotel_id uuid, p_user_id uuid)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH dept AS (
    SELECT jt.department_id AS id
      FROM public.users u JOIN public.job_titles jt ON jt.id = u.job_title_id
     WHERE u.id = p_user_id
  ), staff AS (
    SELECT u.id, coalesce(u.access_role_id, jt.role_id) AS role_id, jt.department_id
      FROM public.users u
      JOIN public.job_titles jt ON jt.id = u.job_title_id
     WHERE u.hotel_id = p_hotel_id AND u.active AND u.id <> p_user_id
  ), superiors AS (
    -- Their own department's management.
    SELECT s.id FROM staff s JOIN dept ON dept.id = s.department_id
     WHERE EXISTS (
       SELECT 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = s.role_id AND p.name = 'lost_and_found.register_others'
     )
    UNION
    -- The people this hotel names for every department's items.
    SELECT s.id FROM staff s
     WHERE s.id = ANY (coalesce(
       (SELECT h.lost_and_found_notify_all_ids FROM public.hotel_housekeeping_settings h WHERE h.hotel_id = p_hotel_id),
       '{}'))
  )
  SELECT id FROM superiors
  UNION
  SELECT s.id FROM staff s
   WHERE NOT EXISTS (SELECT 1 FROM superiors)
     AND EXISTS (
       SELECT 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = s.role_id AND p.name = 'lost_and_found.manage'
     );
$function$;

CREATE OR REPLACE FUNCTION public._room_supervisor_ids(p_room_id uuid)
 RETURNS SETOF uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  ra room_assignments := public._current_room_assignment(p_room_id);
  v_hotel uuid := (SELECT hotel_id FROM rooms WHERE id = p_room_id);
BEGIN
  RETURN QUERY
  SELECT DISTINCT x.id FROM (
    SELECT ra.assigned_by_id AS id WHERE ra.assigned_by_id IS NOT NULL
    UNION ALL
    SELECT u.id
      FROM users u
      JOIN job_titles jt ON jt.id = u.job_title_id
      JOIN roles r ON r.id = coalesce(u.access_role_id, jt.role_id)
      JOIN departments d ON d.id = jt.department_id
     WHERE u.hotel_id = v_hotel
       AND u.active
       AND public._role_base_key(r.id) = 'full_access'
       AND d.key = 'housekeeping'
  ) x;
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
  IF p_user_id = auth.uid() AND NOT public.is_platform_admin() AND NOT EXISTS (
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
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only the platform team can change job titles.' USING ERRCODE = '42501';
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

-- 8. Managing roles ---------------------------------------------------------------

-- Create (p_id null) or change a custom role, with its full permission list.
-- Hotel managers (settings.manage) make roles of their hotel within their own
-- rights; the platform team may also make Hestia-wide roles (p_hestia_wide).
CREATE OR REPLACE FUNCTION public.upsert_role(
  p_id uuid, p_name text, p_description text, p_base_role_id uuid, p_permissions text[], p_hestia_wide boolean DEFAULT false
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_admin boolean := public.is_platform_admin();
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
$$;

-- Delete a custom role nobody holds.
CREATE OR REPLACE FUNCTION public.delete_role(p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_admin boolean := public.is_platform_admin();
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
$$;

-- Give one person of this hotel a role other than their job title's (null: back to the job title's).
-- The users triggers check hierarchy, escalation, self-change and lock-out.
CREATE OR REPLACE FUNCTION public.set_staff_access_role(p_user_id uuid, p_role_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT public.auth_has_permission('staff.manage') THEN
    RAISE EXCEPTION 'Only a manager can change someone''s access.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id AND hotel_id = public.auth_hotel_id()) THEN
    RAISE EXCEPTION 'That person is not in this hotel.' USING ERRCODE = 'P0002';
  END IF;
  IF p_role_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.roles WHERE id = p_role_id AND (hotel_id IS NULL OR hotel_id = public.auth_hotel_id())) THEN
    RAISE EXCEPTION 'That role no longer exists.' USING ERRCODE = 'P0002';
  END IF;
  PERFORM set_config('hestia.access_role_write', 'on', true);
  UPDATE public.users SET access_role_id = p_role_id, updated_at = now() WHERE id = p_user_id;
  PERFORM set_config('hestia.access_role_write', 'off', true);
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_role(uuid, text, text, uuid, text[], boolean), public.delete_role(uuid),
  public.set_staff_access_role(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_role(uuid, text, text, uuid, text[], boolean), public.delete_role(uuid),
  public.set_staff_access_role(uuid, uuid) TO authenticated;

COMMIT;
