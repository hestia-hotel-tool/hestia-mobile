-- A lost & found item registered by staff → their superiors are told, with
-- the full details (client, 2026-12-02: "when a room attendant, technician
-- etc registers a lost and found, their superior should get notified with
-- full detailed info of what was registered, location stored, who stored it
-- etc — e.g. Mei → Alex (Supervisor)").
--
-- Superiors: the active people in the registrant's own department who are
-- Lost & Found management (lost_and_found.register_others — 20261128120000):
-- Mei (Housekeeping) → the Executive Housekeepers and Supervisors; a Shift
-- Engineer → the Director of Engineering; a Front Office agent → the Front
-- Office Manager / Supervisor. A department with nobody in management falls
-- back to the hotel's lost & found managers (lost_and_found.manage).
-- Management registering an item themselves sends nothing: they are the
-- superiors.
--
-- One `lost_found_registered` notice per superior:
--   title  Item registered
--   body   Mei Lin registered Laptop (FH10149).
--          Found: Room 103 · 29 Nov 21:43 · by Mei Lin
--          Stored: HSK Office · by Mei Lin
--          Status: Stored
--          Notes: Black Dell, charger in the bag
--   data   lostAndFoundId, roomId, photoUrls — the app opens the item.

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
  ), managers AS (
    SELECT u.id
      FROM public.users u
      JOIN public.job_titles jt ON jt.id = u.job_title_id
      JOIN dept ON dept.id = jt.department_id
     WHERE u.hotel_id = p_hotel_id AND u.active AND u.id <> p_user_id
       AND EXISTS (
         SELECT 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
          WHERE rp.role_id = jt.role_id AND p.name = 'lost_and_found.register_others'
       )
  )
  SELECT id FROM managers
  UNION ALL
  SELECT u.id
    FROM public.users u JOIN public.job_titles jt ON jt.id = u.job_title_id
   WHERE NOT EXISTS (SELECT 1 FROM managers)
     AND u.hotel_id = p_hotel_id AND u.active AND u.id <> p_user_id
     AND EXISTS (
       SELECT 1 FROM public.role_permissions rp JOIN public.permissions p ON p.id = rp.permission_id
        WHERE rp.role_id = jt.role_id AND p.name = 'lost_and_found.manage'
     );
$$;
REVOKE ALL ON FUNCTION public._lost_and_found_superior_ids(uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._lost_and_found_notify_registered()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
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
      JOIN public.job_titles jt ON jt.id = u.job_title_id
      JOIN public.role_permissions rp ON rp.role_id = jt.role_id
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
$$;
REVOKE ALL ON FUNCTION public._lost_and_found_notify_registered() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS lost_and_found_notify_registered ON public.lost_and_found_items;
CREATE TRIGGER lost_and_found_notify_registered
  AFTER INSERT ON public.lost_and_found_items
  FOR EACH ROW EXECUTE FUNCTION public._lost_and_found_notify_registered();

COMMIT;
