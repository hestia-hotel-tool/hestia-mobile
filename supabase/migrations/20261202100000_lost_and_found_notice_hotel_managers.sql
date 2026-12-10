-- Lost & Found "Item registered": Housekeeping leadership hears about every
-- item, from every department (client, 2026-12-02: "Stella Kitou / Henry is
-- HSK and manages everyone in the app, especially room attendants").
--
-- 20261202090000 told only the registrant's own department management, so a
-- technician's or a Front Office agent's item never reached Stella or Henry.
-- Now the superiors are:
--   the registrant's department management (lost_and_found.register_others),
--   plus everyone with the Full Access role — Housekeeping leadership and the
--   hotel's executives (roles.full_access: "Every right") — whatever the
--   registrant's department;
--   and, only if that is nobody, the hotel's lost & found managers.
-- One notice each (no one is told twice), never the registrant.

BEGIN;

CREATE OR REPLACE FUNCTION public._lost_and_found_superior_ids(p_hotel_id uuid, p_user_id uuid)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH dept AS (
    SELECT jt.department_id AS id
      FROM public.users u JOIN public.job_titles jt ON jt.id = u.job_title_id
     WHERE u.id = p_user_id
  ), staff AS (
    SELECT u.id, jt.role_id, jt.department_id, r.key AS role_key
      FROM public.users u
      JOIN public.job_titles jt ON jt.id = u.job_title_id
      LEFT JOIN public.roles r ON r.id = jt.role_id
     WHERE u.hotel_id = p_hotel_id AND u.active AND u.id <> p_user_id
  ), superiors AS (
    -- Their own department's management.
    SELECT s.id FROM staff s JOIN dept ON dept.id = s.department_id
     WHERE EXISTS (
       SELECT 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = s.role_id AND p.name = 'lost_and_found.register_others'
     )
    UNION
    -- Full Access: Housekeeping leadership and executives, for every department.
    SELECT s.id FROM staff s WHERE s.role_key = 'full_access'
  )
  SELECT id FROM superiors
  UNION
  SELECT s.id FROM staff s
   WHERE NOT EXISTS (SELECT 1 FROM superiors)
     AND EXISTS (
       SELECT 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = s.role_id AND p.name = 'lost_and_found.manage'
     );
$$;
REVOKE ALL ON FUNCTION public._lost_and_found_superior_ids(uuid, uuid) FROM PUBLIC, anon, authenticated;

COMMIT;
