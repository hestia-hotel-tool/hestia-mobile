-- Back office Step 7.1 — settings backend.
--
-- What the back office Settings pages write. Mobile keeps working unchanged:
-- update_hotel_settings / update_hotel_service_rules stay, and the new lists
-- (clean/inspection checklists, reasons) are seeded with exactly the strings
-- mobile ships today, so mobile can switch to reading them (Step 7.3) with
-- no visible change.
--
--   hotels                     + logo_url, address (contact_email / contact_phone exist)
--   update_hotel_profile       name, time zone, service day start, logo, address, contact
--   update_housekeeping_settings  status rules, undo window, shift end policy, overnight reset
--   update_settings_people     who is told of every L&F item; who edits VIP standards
--   hk_checklist_items         clean / inspection checklists (mobile StatusChangeModal)
--   hk_reasons                 send back / override / refuse / return later reasons
--   hk_*_save / _remove, reorder_settings_items
--   vip_tiers_save             the five tiers' names, colours and code ranges at once
--   inspection_item_save / _remove   engineering checklist items
--   storage bucket hotel-assets      <hotel_id>/logo.<ext>
--   upsert_job_title           platform admins only
--
-- Everything is gated by settings.manage (full_access), except job titles
-- (platform). Writes go through these SECURITY DEFINER functions only: the
-- new tables have no write policies.

BEGIN;

-- ── hotels ──────────────────────────────────────────────────────────────────
ALTER TABLE public.hotels
  ADD COLUMN IF NOT EXISTS logo_url text,
  ADD COLUMN IF NOT EXISTS address  text;

-- Mobile migration 20261202110000 adds this too (and names this hotel's two
-- recipients). Adding it here, empty, lets the settings editor work whichever
-- lands first.
ALTER TABLE public.hotel_housekeeping_settings
  ADD COLUMN IF NOT EXISTS lost_and_found_notify_all_ids uuid[] NOT NULL DEFAULT '{}';

-- ── guard ───────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._settings_guard()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF auth.uid() IS NULL OR v_hotel IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only a manager can change hotel settings.' USING ERRCODE = '42501';
  END IF;
  RETURN v_hotel;
END;
$$;
REVOKE ALL ON FUNCTION public._settings_guard() FROM PUBLIC, anon, authenticated;

-- ── hotel profile ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.update_hotel_profile(
  p_name text,
  p_timezone text,
  p_service_day_starts time,
  p_logo_url text,
  p_address text,
  p_contact_email text,
  p_contact_phone text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel   uuid := public._settings_guard();
  v_name    text := btrim(coalesce(p_name, ''));
  v_logo    text := nullif(btrim(coalesce(p_logo_url, '')), '');
  v_address text := nullif(btrim(coalesce(p_address, '')), '');
  v_email   text := nullif(lower(btrim(coalesce(p_contact_email, ''))), '');
  v_phone   text := nullif(btrim(coalesce(p_contact_phone, '')), '');
BEGIN
  -- CHECK hotels_name_length (20261019090000) and UNIQUE hotels_name_key.
  IF char_length(v_name) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION 'The hotel name must be 1 to 40 characters.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.hotels WHERE name = v_name AND id <> v_hotel) THEN
    RAISE EXCEPTION 'Another hotel already uses that name.' USING ERRCODE = '23505';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_timezone) THEN
    RAISE EXCEPTION 'Unknown time zone: %', p_timezone USING ERRCODE = '22023';
  END IF;
  IF p_service_day_starts IS NULL THEN
    RAISE EXCEPTION 'Choose when the service day starts.' USING ERRCODE = '22023';
  END IF;
  IF v_logo IS NOT NULL AND (char_length(v_logo) > 500 OR v_logo !~ '^https://') THEN
    RAISE EXCEPTION 'The logo must be an uploaded image.' USING ERRCODE = '22023';
  END IF;
  IF char_length(coalesce(v_address, '')) > 300 THEN
    RAISE EXCEPTION 'The address can be up to 300 characters.' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NOT NULL AND (char_length(v_email) > 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') THEN
    RAISE EXCEPTION 'That email address does not look right.' USING ERRCODE = '22023';
  END IF;
  IF v_phone IS NOT NULL AND (char_length(v_phone) > 40 OR v_phone !~ '^[0-9+()./ -]+$') THEN
    RAISE EXCEPTION 'That phone number does not look right.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.hotels
     SET name = v_name,
         timezone = p_timezone,
         service_day_starts = p_service_day_starts,
         logo_url = v_logo,
         address = v_address,
         contact_email = v_email,
         contact_phone = v_phone,
         updated_at = now()
   WHERE id = v_hotel;
END;
$$;
REVOKE ALL ON FUNCTION public.update_hotel_profile(text, text, time, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_hotel_profile(text, text, time, text, text, text, text) TO authenticated;

-- ── housekeeping rules ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.update_housekeeping_settings(
  p_status_rules_enforced boolean,
  p_undo_start_seconds int,
  p_shift_end_policy text,
  p_overnight_reset boolean
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE v_hotel uuid := public._settings_guard();
BEGIN
  IF p_status_rules_enforced IS NULL OR p_overnight_reset IS NULL THEN
    RAISE EXCEPTION 'Every rule needs a value.' USING ERRCODE = '22023';
  END IF;
  IF p_undo_start_seconds IS NULL OR p_undo_start_seconds NOT BETWEEN 0 AND 900 THEN
    RAISE EXCEPTION 'The undo window is 0 to 900 seconds.' USING ERRCODE = '22023';
  END IF;
  IF p_shift_end_policy IS NULL OR p_shift_end_policy NOT IN ('carry_over', 'keep') THEN
    RAISE EXCEPTION 'Unknown shift end policy: %', p_shift_end_policy USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.hotel_housekeeping_settings AS s
         (hotel_id, status_rules_enforced, undo_start_seconds, shift_end_policy, overnight_reset)
  VALUES (v_hotel, p_status_rules_enforced, p_undo_start_seconds, p_shift_end_policy, p_overnight_reset)
  ON CONFLICT (hotel_id) DO UPDATE
     SET status_rules_enforced = excluded.status_rules_enforced,
         undo_start_seconds    = excluded.undo_start_seconds,
         shift_end_policy      = excluded.shift_end_policy,
         overnight_reset       = excluded.overnight_reset,
         updated_at            = now();
END;
$$;
REVOKE ALL ON FUNCTION public.update_housekeeping_settings(boolean, int, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_housekeeping_settings(boolean, int, text, boolean) TO authenticated;

-- ── named people ────────────────────────────────────────────────────────────
-- NULL leaves a list as it is. Every id must be an active user of the hotel.
CREATE OR REPLACE FUNCTION public.update_settings_people(
  p_lost_and_found_notify_all_ids uuid[],
  p_vip_standards_editor_ids uuid[]
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._settings_guard();
  v_lf  uuid[] := (SELECT array_agg(DISTINCT x) FROM unnest(p_lost_and_found_notify_all_ids) x);
  v_vip uuid[] := (SELECT array_agg(DISTINCT x) FROM unnest(p_vip_standards_editor_ids) x);
BEGIN
  IF EXISTS (
    SELECT 1 FROM unnest(coalesce(v_lf, '{}') || coalesce(v_vip, '{}')) AS x(id)
     WHERE NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = x.id AND u.hotel_id = v_hotel)
  ) THEN
    RAISE EXCEPTION 'Pick people from this hotel.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.hotel_housekeeping_settings (hotel_id) VALUES (v_hotel)
  ON CONFLICT (hotel_id) DO NOTHING;

  UPDATE public.hotel_housekeeping_settings
     SET lost_and_found_notify_all_ids = CASE WHEN p_lost_and_found_notify_all_ids IS NULL
                                              THEN lost_and_found_notify_all_ids
                                              ELSE coalesce(v_lf, '{}') END,
         vip_standards_editor_ids      = CASE WHEN p_vip_standards_editor_ids IS NULL
                                              THEN vip_standards_editor_ids
                                              ELSE coalesce(v_vip, '{}') END,
         updated_at = now()
   WHERE hotel_id = v_hotel;
END;
$$;
REVOKE ALL ON FUNCTION public.update_settings_people(uuid[], uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_settings_people(uuid[], uuid[]) TO authenticated;

-- ── checklists and reasons ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.hk_checklist_items (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id   uuid NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('clean', 'inspection')),
  label      text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
  icon       text NOT NULL DEFAULT 'checklist-dust' CHECK (icon ~ '^checklist-[a-z-]{1,40}$'),
  sort_order int  NOT NULL DEFAULT 0,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hk_checklist_items_hotel_kind ON public.hk_checklist_items (hotel_id, kind, sort_order);

CREATE TABLE IF NOT EXISTS public.hk_reasons (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id   uuid NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('send_back', 'override', 'refuse', 'return_later')),
  label      text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
  sort_order int  NOT NULL DEFAULT 0,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hk_reasons_hotel_kind ON public.hk_reasons (hotel_id, kind, sort_order);

ALTER TABLE public.hk_checklist_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hk_reasons ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Hotel users read checklist items" ON public.hk_checklist_items;
CREATE POLICY "Hotel users read checklist items" ON public.hk_checklist_items
  FOR SELECT TO authenticated USING (hotel_id = (SELECT public.auth_hotel_id()));
DROP POLICY IF EXISTS "Hotel users read reasons" ON public.hk_reasons;
CREATE POLICY "Hotel users read reasons" ON public.hk_reasons
  FOR SELECT TO authenticated USING (hotel_id = (SELECT public.auth_hotel_id()));

GRANT SELECT ON public.hk_checklist_items, public.hk_reasons TO authenticated;

-- Seeds: the strings mobile ships today (StatusChangeModal, roomStatusMachine,
-- RefuseServiceModal, ReturnLaterModal). Only for a hotel with none of a kind.
CREATE OR REPLACE FUNCTION public._hk_lists_seed(p_hotel uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  INSERT INTO public.hk_checklist_items (hotel_id, kind, label, icon, sort_order)
  SELECT p_hotel, s.kind, s.label, s.icon, s.ord
    FROM (VALUES
      ('clean',      'Curtains/blinds properly arranged',                 'checklist-curtains', 1),
      ('clean',      'Items in the mini bar checked and replaced',        'checklist-minibar',  2),
      ('inspection', 'No visible dust on surfaces, lamps, TV, or frames', 'checklist-dust',     1),
      ('inspection', 'Bed made to hotel standard',                        'checklist-bed',      2),
      ('inspection', 'Curtains/blinds properly arranged',                 'checklist-curtains', 3),
      ('inspection', 'Items in the mini bar checked and replaced',        'checklist-minibar',  4)
    ) AS s(kind, label, icon, ord)
   WHERE NOT EXISTS (SELECT 1 FROM public.hk_checklist_items c WHERE c.hotel_id = p_hotel AND c.kind = s.kind);

  INSERT INTO public.hk_reasons (hotel_id, kind, label, sort_order)
  SELECT p_hotel, s.kind, s.label, s.ord
    FROM (VALUES
      ('override',     'Device issue',                             1),
      ('override',     'Staff absent',                             2),
      ('override',     'Correction',                               3),
      ('send_back',    'Failed inspection',                        1),
      ('send_back',    'Guest complaint',                          2),
      ('send_back',    'Missed item',                              3),
      ('refuse',       'Guest Declined Service Today',             1),
      ('refuse',       'Guest Requested Privacy',                  2),
      ('refuse',       'Guest Already Cleaned/Organized the Room', 3),
      ('refuse',       'Guest Is Resting or Sleeping',             4),
      ('return_later', 'Guest Is Still in the Room',               1),
      ('return_later', 'Guest Has a Do Not Disturb Sign',          2),
      ('return_later', 'Guest Requested a Later Time',             3),
      ('return_later', 'Waiting for Linen or Supplies',            4)
    ) AS s(kind, label, ord)
   WHERE NOT EXISTS (SELECT 1 FROM public.hk_reasons r WHERE r.hotel_id = p_hotel AND r.kind = s.kind);
END;
$$;
REVOKE ALL ON FUNCTION public._hk_lists_seed(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._hotels_seed_hk_lists()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  PERFORM public._hk_lists_seed(NEW.id);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public._hotels_seed_hk_lists() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS hotels_seed_hk_lists ON public.hotels;
CREATE TRIGGER hotels_seed_hk_lists
  AFTER INSERT ON public.hotels
  FOR EACH ROW EXECUTE FUNCTION public._hotels_seed_hk_lists();

SELECT public._hk_lists_seed(id) FROM public.hotels;

-- Save: p_id NULL adds at the end of its kind. Labels are unique per kind
-- among active rows, case ignored.
CREATE OR REPLACE FUNCTION public.hk_checklist_item_save(p_id uuid, p_kind text, p_label text, p_icon text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._settings_guard();
  v_label text := btrim(coalesce(p_label, ''));
  v_icon  text := coalesce(nullif(btrim(p_icon), ''), 'checklist-dust');
  v_kind  text := p_kind;
  v_id    uuid;
BEGIN
  IF p_id IS NOT NULL THEN
    SELECT kind INTO v_kind FROM public.hk_checklist_items WHERE id = p_id AND hotel_id = v_hotel;
    IF v_kind IS NULL THEN
      RAISE EXCEPTION 'Checklist item not found.' USING ERRCODE = 'P0002';
    END IF;
  ELSIF v_kind IS NULL OR v_kind NOT IN ('clean', 'inspection') THEN
    RAISE EXCEPTION 'Unknown checklist: %', p_kind USING ERRCODE = '22023';
  END IF;
  IF char_length(v_label) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'An item needs a label of up to 80 characters.' USING ERRCODE = '22023';
  END IF;
  IF v_icon !~ '^checklist-[a-z-]{1,40}$' THEN
    RAISE EXCEPTION 'Unknown icon: %', v_icon USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.hk_checklist_items
              WHERE hotel_id = v_hotel AND kind = v_kind AND active
                AND lower(label) = lower(v_label) AND id IS DISTINCT FROM p_id) THEN
    RAISE EXCEPTION 'That item is already on the list.' USING ERRCODE = '23505';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO public.hk_checklist_items (hotel_id, kind, label, icon, sort_order)
    VALUES (v_hotel, v_kind, v_label, v_icon,
            coalesce((SELECT max(sort_order) FROM public.hk_checklist_items WHERE hotel_id = v_hotel AND kind = v_kind), 0) + 1)
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.hk_checklist_items
       SET label = v_label, icon = v_icon, active = true, updated_at = now()
     WHERE id = p_id
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.hk_checklist_item_save(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hk_checklist_item_save(uuid, text, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.hk_reason_save(p_id uuid, p_kind text, p_label text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._settings_guard();
  v_label text := btrim(coalesce(p_label, ''));
  v_kind  text := p_kind;
  v_id    uuid;
BEGIN
  IF p_id IS NOT NULL THEN
    SELECT kind INTO v_kind FROM public.hk_reasons WHERE id = p_id AND hotel_id = v_hotel;
    IF v_kind IS NULL THEN
      RAISE EXCEPTION 'Reason not found.' USING ERRCODE = 'P0002';
    END IF;
  ELSIF v_kind IS NULL OR v_kind NOT IN ('send_back', 'override', 'refuse', 'return_later') THEN
    RAISE EXCEPTION 'Unknown reason list: %', p_kind USING ERRCODE = '22023';
  END IF;
  IF char_length(v_label) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'A reason needs a label of up to 80 characters.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.hk_reasons
              WHERE hotel_id = v_hotel AND kind = v_kind AND active
                AND lower(label) = lower(v_label) AND id IS DISTINCT FROM p_id) THEN
    RAISE EXCEPTION 'That reason is already on the list.' USING ERRCODE = '23505';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO public.hk_reasons (hotel_id, kind, label, sort_order)
    VALUES (v_hotel, v_kind, v_label,
            coalesce((SELECT max(sort_order) FROM public.hk_reasons WHERE hotel_id = v_hotel AND kind = v_kind), 0) + 1)
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.hk_reasons SET label = v_label, active = true, updated_at = now()
     WHERE id = p_id
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.hk_reason_save(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hk_reason_save(uuid, text, text) TO authenticated;

-- Remove: deletes (reports keep the label text they were filed with). Every
-- list keeps at least one entry: mobile's "act for someone" picker has no
-- free text, and an empty list would make phones fall back to the built-in
-- copy anyway.
CREATE OR REPLACE FUNCTION public.hk_checklist_item_remove(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._settings_guard();
  v_kind  text;
BEGIN
  SELECT kind INTO v_kind FROM public.hk_checklist_items WHERE id = p_id AND hotel_id = v_hotel;
  IF v_kind IS NULL THEN
    RAISE EXCEPTION 'Checklist item not found.' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.hk_checklist_items
                  WHERE hotel_id = v_hotel AND kind = v_kind AND active AND id <> p_id) THEN
    RAISE EXCEPTION 'Keep at least one item on the checklist.' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.hk_checklist_items WHERE id = p_id;
END;
$$;
REVOKE ALL ON FUNCTION public.hk_checklist_item_remove(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hk_checklist_item_remove(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.hk_reason_remove(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._settings_guard();
  v_kind  text;
BEGIN
  SELECT kind INTO v_kind FROM public.hk_reasons WHERE id = p_id AND hotel_id = v_hotel;
  IF v_kind IS NULL THEN
    RAISE EXCEPTION 'Reason not found.' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.hk_reasons
                  WHERE hotel_id = v_hotel AND kind = v_kind AND active AND id <> p_id) THEN
    RAISE EXCEPTION 'Keep at least one reason on the list.' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.hk_reasons WHERE id = p_id;
END;
$$;
REVOKE ALL ON FUNCTION public.hk_reason_remove(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hk_reason_remove(uuid) TO authenticated;

-- ── engineering checklist items ─────────────────────────────────────────────
-- inspection_items rows are referenced by room_inspection_results, so a used
-- item is retired (active = false) rather than deleted.
CREATE OR REPLACE FUNCTION public.inspection_item_save(
  p_id uuid, p_department_id uuid, p_category text, p_name text, p_image_key text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._settings_guard();
  v_name  text := btrim(coalesce(p_name, ''));
  v_cat   text := lower(btrim(coalesce(p_category, '')));
  v_img   text := nullif(btrim(coalesce(p_image_key, '')), '');
  v_dept  uuid := p_department_id;
  v_id    uuid;
BEGIN
  IF p_id IS NOT NULL THEN
    SELECT department_id INTO v_dept FROM public.inspection_items WHERE id = p_id AND hotel_id = v_hotel;
    IF v_dept IS NULL THEN
      RAISE EXCEPTION 'Checklist item not found.' USING ERRCODE = 'P0002';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM public.departments WHERE id = v_dept) THEN
    RAISE EXCEPTION 'Unknown department.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'An item needs a name of up to 80 characters.' USING ERRCODE = '22023';
  END IF;
  IF v_cat !~ '^[a-z_]{1,30}$' THEN
    RAISE EXCEPTION 'Unknown category: %', p_category USING ERRCODE = '22023';
  END IF;
  IF v_img IS NOT NULL AND v_img !~ '^[a-z0-9_-]{1,60}$' THEN
    RAISE EXCEPTION 'Unknown picture: %', v_img USING ERRCODE = '22023';
  END IF;

  -- A retired item with the same name comes back rather than clashing with
  -- the (hotel, department, name) key.
  SELECT id INTO v_id FROM public.inspection_items
   WHERE hotel_id = v_hotel AND department_id = v_dept AND lower(name) = lower(v_name)
     AND id IS DISTINCT FROM p_id;
  IF v_id IS NOT NULL THEN
    IF (SELECT active FROM public.inspection_items WHERE id = v_id) THEN
      RAISE EXCEPTION 'That item is already on the checklist.' USING ERRCODE = '23505';
    END IF;
    IF p_id IS NOT NULL THEN
      RAISE EXCEPTION 'A retired item already has that name: add it again instead.' USING ERRCODE = '23505';
    END IF;
    UPDATE public.inspection_items SET category = v_cat, image_key = v_img, active = true WHERE id = v_id;
    RETURN v_id;
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO public.inspection_items (hotel_id, department_id, category, name, image_key, sort_order, active)
    VALUES (v_hotel, v_dept, v_cat, v_name, v_img,
            coalesce((SELECT max(sort_order) FROM public.inspection_items
                       WHERE hotel_id = v_hotel AND department_id = v_dept AND category = v_cat), 0) + 1,
            true)
    RETURNING id INTO v_id;
  ELSE
    UPDATE public.inspection_items SET name = v_name, category = v_cat, image_key = v_img, active = true
     WHERE id = p_id
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.inspection_item_save(uuid, uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inspection_item_save(uuid, uuid, text, text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.inspection_item_remove(p_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE v_hotel uuid := public._settings_guard();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.inspection_items WHERE id = p_id AND hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'Checklist item not found.' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM public.room_inspection_results WHERE item_id = p_id) THEN
    UPDATE public.inspection_items SET active = false WHERE id = p_id;
    RETURN 'retired';
  END IF;
  DELETE FROM public.inspection_items WHERE id = p_id;
  RETURN 'deleted';
END;
$$;
REVOKE ALL ON FUNCTION public.inspection_item_remove(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inspection_item_remove(uuid) TO authenticated;

-- ── reorder ─────────────────────────────────────────────────────────────────
-- p_ids in their new order; ids of other hotels are ignored.
CREATE OR REPLACE FUNCTION public.reorder_settings_items(p_table text, p_ids uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE v_hotel uuid := public._settings_guard();
BEGIN
  IF p_table NOT IN ('hk_checklist_items', 'hk_reasons', 'inspection_items') THEN
    RAISE EXCEPTION 'Unknown list: %', p_table USING ERRCODE = '22023';
  END IF;
  EXECUTE format(
    'UPDATE public.%I t SET sort_order = o.ord FROM unnest($1) WITH ORDINALITY AS o(id, ord)
      WHERE t.id = o.id AND t.hotel_id = $2', p_table)
  USING p_ids, v_hotel;
END;
$$;
REVOKE ALL ON FUNCTION public.reorder_settings_items(text, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reorder_settings_items(text, uuid[]) TO authenticated;

-- ── VIP tiers ───────────────────────────────────────────────────────────────
-- All five at once, so the code ranges can be checked together:
-- [{tier, name, color, min_code, max_code, active}, ...]. Active ranges must
-- not overlap. The tier numbers stay 1–5 (VIP room standards hang off them).
CREATE OR REPLACE FUNCTION public.vip_tiers_save(p_tiers jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE v_hotel uuid := public._settings_guard();
BEGIN
  IF jsonb_typeof(p_tiers) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Send the tiers as a list.' USING ERRCODE = '22023';
  END IF;

  DROP TABLE IF EXISTS pg_temp._tiers;
  CREATE TEMP TABLE _tiers ON COMMIT DROP AS
  SELECT (t->>'tier')::smallint      AS tier,
         btrim(coalesce(t->>'name', '')) AS name,
         t->>'color'                  AS color,
         (t->>'min_code')::smallint   AS min_code,
         (t->>'max_code')::smallint   AS max_code,
         coalesce((t->>'active')::boolean, true) AS active
    FROM jsonb_array_elements(p_tiers) t;

  IF EXISTS (SELECT 1 FROM _tiers WHERE tier IS NULL OR tier NOT BETWEEN 1 AND 5)
     OR (SELECT count(DISTINCT tier) FROM _tiers) <> (SELECT count(*) FROM _tiers) THEN
    RAISE EXCEPTION 'Tiers are numbered 1 to 5, once each.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM _tiers WHERE char_length(name) NOT BETWEEN 1 AND 40) THEN
    RAISE EXCEPTION 'Each tier needs a name of up to 40 characters.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM _tiers WHERE color IS NULL OR color !~ '^#[0-9A-Fa-f]{6}$') THEN
    RAISE EXCEPTION 'Each tier needs a colour like #2F6FD6.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM _tiers WHERE min_code IS NULL OR max_code IS NULL
                OR min_code NOT BETWEEN 1 AND 10 OR max_code NOT BETWEEN min_code AND 10) THEN
    RAISE EXCEPTION 'VIP codes run from 1 to 10, lowest first.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM _tiers a JOIN _tiers b ON a.tier < b.tier
              WHERE a.active AND b.active
                AND a.min_code <= b.max_code AND b.min_code <= a.max_code) THEN
    RAISE EXCEPTION 'Two tiers cover the same VIP code.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.vip_tiers AS v (hotel_id, tier, name, color, min_code, max_code, active)
  SELECT v_hotel, tier, name, upper(color), min_code, max_code, active FROM _tiers
  ON CONFLICT (hotel_id, tier) DO UPDATE
     SET name = excluded.name, color = excluded.color,
         min_code = excluded.min_code, max_code = excluded.max_code, active = excluded.active;
END;
$$;
REVOKE ALL ON FUNCTION public.vip_tiers_save(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vip_tiers_save(jsonb) TO authenticated;

-- ── logo storage ────────────────────────────────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('hotel-assets', 'hotel-assets', true, 2097152, ARRAY['image/png', 'image/jpeg', 'image/webp'])
ON CONFLICT (id) DO UPDATE
   SET public = true, file_size_limit = 2097152,
       allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'image/webp'];

DROP POLICY IF EXISTS "Hotel users read hotel assets" ON storage.objects;
CREATE POLICY "Hotel users read hotel assets" ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'hotel-assets' AND name LIKE (public.auth_hotel_id())::text || '/%');

DROP POLICY IF EXISTS "Managers upload hotel assets" ON storage.objects;
CREATE POLICY "Managers upload hotel assets" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'hotel-assets'
              AND name LIKE (public.auth_hotel_id())::text || '/%'
              AND public.auth_has_permission('settings.manage'));

DROP POLICY IF EXISTS "Managers replace hotel assets" ON storage.objects;
CREATE POLICY "Managers replace hotel assets" ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'hotel-assets'
         AND name LIKE (public.auth_hotel_id())::text || '/%'
         AND public.auth_has_permission('settings.manage'))
  WITH CHECK (bucket_id = 'hotel-assets'
              AND name LIKE (public.auth_hotel_id())::text || '/%'
              AND public.auth_has_permission('settings.manage'));

DROP POLICY IF EXISTS "Managers delete hotel assets" ON storage.objects;
CREATE POLICY "Managers delete hotel assets" ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'hotel-assets'
         AND name LIKE (public.auth_hotel_id())::text || '/%'
         AND public.auth_has_permission('settings.manage'));

-- ── job titles (platform) ───────────────────────────────────────────────────
-- Job titles are shared by every hotel, so only a platform admin edits them.
CREATE OR REPLACE FUNCTION public.upsert_job_title(
  p_id uuid,
  p_key text,
  p_name text,
  p_department_id uuid,
  p_role_id uuid,
  p_home_variant text,
  p_rooms_variant text,
  p_is_department_lead boolean
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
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
  IF NOT EXISTS (SELECT 1 FROM public.roles WHERE id = p_role_id) THEN
    RAISE EXCEPTION 'Unknown role.' USING ERRCODE = '22023';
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
$$;
REVOKE ALL ON FUNCTION public.upsert_job_title(uuid, text, text, uuid, uuid, text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_job_title(uuid, text, text, uuid, uuid, text, text, boolean) TO authenticated;

COMMIT;
