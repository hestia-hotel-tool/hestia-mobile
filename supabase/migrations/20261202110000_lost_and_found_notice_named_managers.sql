-- Lost & Found "Item registered", every department: Stella and Henry only
-- (client, 2026-12-02: "limit it to Stella and Henry only").
--
-- 20261202100000 sent every department's items to everyone with Full Access,
-- which also reached Spyros (Executive Housekeeper, the same role and title
-- as Stella) and Alex Morin (Supervisor). Neither role nor job title tells
-- Stella and Henry apart, so the hotel names them: a per-hotel list,
-- hotel_housekeeping_settings.lost_and_found_notify_all_ids, editable later
-- without a code change.
--
-- Superiors are now:
--   the registrant's own department management (as before — Mei's items still
--   reach Housekeeping's: Alex Morin, Spyros, Stella, Henry), plus
--   the people the hotel lists, for every department's items;
--   and, only if that is nobody, the hotel's lost & found managers.

BEGIN;

ALTER TABLE public.hotel_housekeeping_settings
  ADD COLUMN IF NOT EXISTS lost_and_found_notify_all_ids uuid[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN public.hotel_housekeeping_settings.lost_and_found_notify_all_ids IS
  'People told of every lost & found item registered by staff, in any department (Item registered notice).';

-- This hotel: Stella Kitou and Henry Tankeu (Executive Housekeepers).
UPDATE public.hotel_housekeeping_settings
   SET lost_and_found_notify_all_ids = ARRAY[
     '3715a1eb-20cf-4bf1-885f-a7793b4e64fb'::uuid,  -- Stella Kitou
     '45eadd28-41b9-4074-846e-56f74ef99903'::uuid   -- Henry Tankeu
   ]
 WHERE hotel_id = '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8';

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
    SELECT u.id, jt.role_id, jt.department_id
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
$$;
REVOKE ALL ON FUNCTION public._lost_and_found_superior_ids(uuid, uuid) FROM PUBLIC, anon, authenticated;

COMMIT;
