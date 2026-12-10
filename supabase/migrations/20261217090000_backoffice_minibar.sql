-- Back office Step 10.15: minibar and laundry (docs B17 in the back office repo).
--
-- Phones already record what a room used (Room Checklist, 20261014000200):
-- the catalogue is `consumables`, each use a `consumptions` row written by
-- submit_room_checklist(). Nothing could change the catalogue, and nothing
-- said whether a charge reached the guest's bill. This adds:
--
--  1. A price is what makes an item charged to the guest: billable follows
--     unit_price > 0 (the seeded minibar items had billable = true at 0.00,
--     which phones already showed as free).
--  2. consumptions.status is one of:
--       pending   to charge: a priced item used during a stay
--       recorded  nothing to charge (free item, or no guest in the room)
--       charged   posted to the guest's bill
--       waived    not charged, on purpose
--     with who settled it and when.
--  3. The catalogue RPCs (settings.manage): save_consumable,
--     set_consumable_active, delete_consumable (never used only),
--     reorder_consumables.
--  4. settle_consumptions(ids, status) for the front desk
--     (reservations.manage): to charge → charged or waived, and back.
--  5. consumption_summary(from, to) for the page's totals.
--  6. submit_room_checklist() marks a line pending only when it costs
--     something; otherwise unchanged.
--
-- No mobile change: phones read the same catalogue through room_checklist().

BEGIN;

-- 1. Catalogue -------------------------------------------------------------------
UPDATE public.consumables SET billable = coalesce(unit_price, 0) > 0
 WHERE billable IS DISTINCT FROM (coalesce(unit_price, 0) > 0);
UPDATE public.consumables SET unit_price = 0 WHERE unit_price IS NULL;

-- Pictures the phone app bundles (src/features/rooms/constants/checklistImages.ts).
CREATE OR REPLACE FUNCTION public._consumable_image_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ARRAY['sparkling-water', 'still-water', 'coca-cola-zero', 'rivella',
               'large-towels', 'medium-towels', 'face-towels'];
$$;

-- 2. Consumptions ----------------------------------------------------------------
UPDATE public.consumptions SET status = 'recorded'
 WHERE status IS NULL OR status NOT IN ('pending', 'recorded', 'charged', 'waived');
-- A pending line that costs nothing has nothing to charge.
UPDATE public.consumptions SET status = 'recorded'
 WHERE status = 'pending' AND coalesce(total_amount, 0) = 0;

ALTER TABLE public.consumptions ALTER COLUMN status SET DEFAULT 'recorded';
ALTER TABLE public.consumptions ALTER COLUMN status SET NOT NULL;
ALTER TABLE public.consumptions DROP CONSTRAINT IF EXISTS consumptions_status_check;
ALTER TABLE public.consumptions
  ADD CONSTRAINT consumptions_status_check CHECK (status IN ('pending', 'recorded', 'charged', 'waived'));
ALTER TABLE public.consumptions
  ADD COLUMN IF NOT EXISTS settled_by_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS settled_at timestamptz;

CREATE INDEX IF NOT EXISTS consumptions_hotel_consumed_idx
  ON public.consumptions (hotel_id, consumed_at DESC);
CREATE INDEX IF NOT EXISTS consumptions_reservation_idx
  ON public.consumptions (reservation_id) WHERE reservation_id IS NOT NULL;

-- 3. Catalogue RPCs ----------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._require_settings_manage()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF auth.uid() IS NULL OR v_hotel IS NULL OR NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only a manager who can change settings can change the minibar and laundry list.' USING ERRCODE = '42501';
  END IF;
  RETURN v_hotel;
END;
$$;
REVOKE ALL ON FUNCTION public._require_settings_manage() FROM PUBLIC, anon, authenticated;

-- Add (p_id null) or change an item. Returns its id.
CREATE OR REPLACE FUNCTION public.save_consumable(
  p_id uuid,
  p_name text,
  p_category text,
  p_description text,
  p_image_key text,
  p_unit_price numeric,
  p_par_level integer
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public._require_settings_manage();
  v_name text := btrim(coalesce(p_name, ''));
  v_description text := nullif(btrim(coalesce(p_description, '')), '');
  v_image text := nullif(btrim(coalesce(p_image_key, '')), '');
  v_price numeric := round(coalesce(p_unit_price, 0), 2);
  v_id uuid;
  v_old_category text;
BEGIN
  IF v_name = '' OR char_length(v_name) > 60 THEN
    RAISE EXCEPTION 'A name of 1 to 60 characters is needed.' USING ERRCODE = '22023';
  END IF;
  IF p_category IS NULL OR p_category NOT IN ('mini_bar', 'laundry') THEN
    RAISE EXCEPTION 'Choose Minibar or Laundry.' USING ERRCODE = '22023';
  END IF;
  IF v_description IS NOT NULL AND char_length(v_description) > 200 THEN
    RAISE EXCEPTION 'The question can be at most 200 characters.' USING ERRCODE = '22023';
  END IF;
  IF v_image IS NOT NULL AND NOT (v_image = ANY (public._consumable_image_keys())) THEN
    RAISE EXCEPTION 'Unknown picture.' USING ERRCODE = '22023';
  END IF;
  IF v_price < 0 OR v_price > 9999.99 THEN
    RAISE EXCEPTION 'The price must be between 0 and 9999.99.' USING ERRCODE = '22023';
  END IF;
  IF p_par_level IS NOT NULL AND (p_par_level < 1 OR p_par_level > 999) THEN
    RAISE EXCEPTION 'The number stocked must be between 1 and 999.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.consumables
              WHERE hotel_id = v_hotel AND lower(name) = lower(v_name)
                AND id IS DISTINCT FROM p_id) THEN
    RAISE EXCEPTION 'There is already an item called %.', v_name USING ERRCODE = '23505';
  END IF;

  IF p_id IS NULL THEN
    INSERT INTO public.consumables (hotel_id, name, category, description, image_key, unit_price, billable, par_level, sort_order, active)
    VALUES (v_hotel, v_name, p_category, v_description, v_image, v_price, v_price > 0, p_par_level,
            coalesce((SELECT max(sort_order) FROM public.consumables WHERE hotel_id = v_hotel AND category = p_category), 0) + 1,
            true)
    RETURNING id INTO v_id;
    RETURN v_id;
  END IF;

  SELECT category INTO v_old_category FROM public.consumables WHERE id = p_id AND hotel_id = v_hotel FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That item is no longer there.' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.consumables
     SET name = v_name, category = p_category, description = v_description, image_key = v_image,
         unit_price = v_price, billable = v_price > 0, par_level = p_par_level,
         sort_order = CASE WHEN v_old_category IS DISTINCT FROM p_category
                           THEN coalesce((SELECT max(sort_order) FROM public.consumables WHERE hotel_id = v_hotel AND category = p_category), 0) + 1
                           ELSE sort_order END
   WHERE id = p_id
     AND (name, category, description, image_key, unit_price, billable, par_level)
         IS DISTINCT FROM (v_name, p_category, v_description, v_image, v_price, v_price > 0, p_par_level);
  RETURN p_id;
END;
$$;

-- Show an item on phones, or hide it (kept for its history).
CREATE OR REPLACE FUNCTION public.set_consumable_active(p_id uuid, p_active boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public._require_settings_manage();
BEGIN
  IF p_active IS NULL THEN
    RAISE EXCEPTION 'Say whether the item is shown.' USING ERRCODE = '22023';
  END IF;
  UPDATE public.consumables SET active = p_active
   WHERE id = p_id AND hotel_id = v_hotel AND active IS DISTINCT FROM p_active;
  IF NOT FOUND AND NOT EXISTS (SELECT 1 FROM public.consumables WHERE id = p_id AND hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'That item is no longer there.' USING ERRCODE = 'P0002';
  END IF;
END;
$$;

-- Only an item no room has used can be deleted; a used one is hidden instead.
CREATE OR REPLACE FUNCTION public.delete_consumable(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public._require_settings_manage();
BEGIN
  IF EXISTS (SELECT 1 FROM public.consumptions WHERE consumable_id = p_id) THEN
    RAISE EXCEPTION 'Rooms have used this item, so it can only be hidden.' USING ERRCODE = '23503';
  END IF;
  DELETE FROM public.consumables WHERE id = p_id AND hotel_id = v_hotel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That item is no longer there.' USING ERRCODE = 'P0002';
  END IF;
END;
$$;

-- The order phones list one category in: every item of the category, once.
CREATE OR REPLACE FUNCTION public.reorder_consumables(p_ids uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public._require_settings_manage();
  v_categories integer;
  v_category text;
BEGIN
  IF p_ids IS NULL OR cardinality(p_ids) = 0 OR cardinality(p_ids) <> (SELECT count(DISTINCT x) FROM unnest(p_ids) x) THEN
    RAISE EXCEPTION 'Give each item once.' USING ERRCODE = '22023';
  END IF;
  SELECT count(DISTINCT category), min(category) INTO v_categories, v_category
    FROM public.consumables WHERE id = ANY (p_ids) AND hotel_id = v_hotel;
  IF v_categories <> 1
     OR (SELECT count(*) FROM public.consumables WHERE id = ANY (p_ids) AND hotel_id = v_hotel) <> cardinality(p_ids)
     OR (SELECT count(*) FROM public.consumables WHERE hotel_id = v_hotel AND category = v_category) <> cardinality(p_ids) THEN
    RAISE EXCEPTION 'The list changed meanwhile. Reload and try again.' USING ERRCODE = '40001';
  END IF;
  UPDATE public.consumables c SET sort_order = o.n
    FROM unnest(p_ids) WITH ORDINALITY AS o(id, n)
   WHERE c.id = o.id AND c.sort_order IS DISTINCT FROM o.n::integer;
END;
$$;

-- 4. Settling charges --------------------------------------------------------------
-- p_status: charged | waived (from to charge), or pending (undo). Returns how
-- many lines changed; lines already there, or with nothing to charge, are left.
CREATE OR REPLACE FUNCTION public.settle_consumptions(p_ids uuid[], p_status text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_count integer;
BEGIN
  IF auth.uid() IS NULL OR v_hotel IS NULL OR NOT public.auth_has_permission('reservations.manage') THEN
    RAISE EXCEPTION 'Only the front desk can settle minibar and laundry charges.' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('charged', 'waived', 'pending') THEN
    RAISE EXCEPTION 'Choose charged, waived or to charge.' USING ERRCODE = '22023';
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) = 0 OR cardinality(p_ids) > 500 THEN
    RAISE EXCEPTION 'Choose 1 to 500 lines.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.consumptions
     SET status = p_status,
         settled_by_id = CASE WHEN p_status = 'pending' THEN NULL ELSE auth.uid() END,
         settled_at = CASE WHEN p_status = 'pending' THEN NULL ELSE now() END
   WHERE id = ANY (p_ids)
     AND hotel_id = v_hotel
     AND status <> p_status
     AND CASE WHEN p_status = 'pending' THEN status IN ('charged', 'waived') ELSE status = 'pending' END;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- 5. Totals for the Minibar and laundry page ---------------------------------------
-- [p_from, p_to) by consumed_at; optional room and category, as the page filters.
CREATE OR REPLACE FUNCTION public.consumption_summary(
  p_from timestamptz,
  p_to timestamptz,
  p_room_id uuid DEFAULT NULL,
  p_category text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF auth.uid() IS NULL OR v_hotel IS NULL OR NOT public.auth_has_permission('reservations.manage') THEN
    RAISE EXCEPTION 'You do not have access to minibar and laundry charges.' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '93 days' THEN
    RAISE EXCEPTION 'Choose a range of up to 92 days.' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH x AS (
      SELECT x.status, x.quantity, coalesce(x.total_amount, 0) AS amount, c.id AS item_id, c.name, c.category
        FROM public.consumptions x
        JOIN public.consumables c ON c.id = x.consumable_id
       WHERE x.hotel_id = v_hotel
         AND x.consumed_at >= p_from AND x.consumed_at < p_to
         AND (p_room_id IS NULL OR x.room_id = p_room_id)
         AND (p_category IS NULL OR c.category = p_category)
    )
    SELECT jsonb_build_object(
      'statuses', coalesce((
        SELECT jsonb_object_agg(status, jsonb_build_object('lines', lines, 'amount', amount))
          FROM (SELECT status, count(*) AS lines, sum(amount) AS amount FROM x GROUP BY status) s), '{}'::jsonb),
      'items', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', item_id, 'name', name, 'category', category, 'quantity', quantity, 'amount', amount)
                         ORDER BY quantity DESC, name)
          FROM (SELECT item_id, name, category, sum(quantity) AS quantity, sum(amount) AS amount
                  FROM x GROUP BY item_id, name, category) i), '[]'::jsonb)
    )
  );
END;
$$;

-- 6. Submit: pending only when there is something to charge -------------------------
CREATE OR REPLACE FUNCTION public.submit_room_checklist(
  p_room_id uuid,
  p_items jsonb,
  p_submission_id uuid,
  p_remarks text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  r public.rooms%ROWTYPE;
  v_stay uuid;
  v_remarks text := nullif(btrim(coalesce(p_remarks, '')), '');
  v_count integer;
  v_total numeric;
  v_summary text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;
  IF NOT public.auth_has_permission('rooms.checklist.complete') THEN
    RAISE EXCEPTION 'You do not have permission to submit the room checklist.' USING ERRCODE = '42501';
  END IF;
  IF p_submission_id IS NULL THEN
    RAISE EXCEPTION 'Missing submission id.' USING ERRCODE = '22023';
  END IF;
  IF v_remarks IS NOT NULL AND char_length(v_remarks) > 500 THEN
    RAISE EXCEPTION 'Remarks can be at most 500 characters.' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO r FROM public.rooms WHERE id = p_room_id AND hotel_id = public.auth_hotel_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Room not found.' USING ERRCODE = 'P0002';
  END IF;

  -- Already recorded (a retried or double-tapped submit): report it, add nothing.
  IF EXISTS (SELECT 1 FROM public.consumptions WHERE submission_id = p_submission_id) THEN
    SELECT count(*), sum(total_amount) INTO v_count, v_total
      FROM public.consumptions WHERE submission_id = p_submission_id;
    RETURN jsonb_build_object('submission_id', p_submission_id, 'count', v_count, 'total', v_total, 'duplicate', true);
  END IF;

  v_stay := public._room_current_stay(r.id);

  WITH wanted AS (
    SELECT (e->>'consumable_id')::uuid AS consumable_id, sum((e->>'quantity')::int) AS quantity
      FROM jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) e
     WHERE coalesce((e->>'quantity')::int, 0) > 0
     GROUP BY 1
  ), ins AS (
    INSERT INTO public.consumptions
      (hotel_id, room_id, reservation_id, consumable_id, quantity, unit_price, total_amount,
       status, reported_by_id, consumed_at, remarks, submission_id)
    SELECT r.hotel_id, r.id, v_stay, c.id, w.quantity, c.unit_price,
           CASE WHEN c.billable AND c.unit_price IS NOT NULL THEN round(c.unit_price * w.quantity, 2) END,
           CASE WHEN c.billable AND coalesce(c.unit_price, 0) > 0 AND v_stay IS NOT NULL THEN 'pending' ELSE 'recorded' END,
           v_uid, now(), v_remarks, p_submission_id
      FROM wanted w
      JOIN public.consumables c ON c.id = w.consumable_id AND c.hotel_id = r.hotel_id AND c.active
    RETURNING consumable_id, quantity, total_amount
  )
  SELECT count(*), sum(i.total_amount),
         string_agg(format('%s× %s', i.quantity, c.name), ', ' ORDER BY c.category, c.sort_order)
    INTO v_count, v_total, v_summary
    FROM ins i JOIN public.consumables c ON c.id = i.consumable_id;

  IF coalesce(v_count, 0) = 0 THEN
    RAISE EXCEPTION 'Add at least one item before submitting.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.room_history (room_id, hotel_id, user_id, reservation_id, event_type, description)
  VALUES (r.id, r.hotel_id, v_uid, v_stay, 'checklist',
          format('Room checklist: %s', v_summary) || coalesce(format(' — %s', v_remarks), ''));

  RETURN jsonb_build_object('submission_id', p_submission_id, 'count', v_count, 'total', v_total, 'duplicate', false);
END;
$$;

REVOKE ALL ON FUNCTION public.save_consumable(uuid, text, text, text, text, numeric, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_consumable(uuid, text, text, text, text, numeric, integer) TO authenticated;
REVOKE ALL ON FUNCTION public.set_consumable_active(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_consumable_active(uuid, boolean) TO authenticated;
REVOKE ALL ON FUNCTION public.delete_consumable(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_consumable(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.reorder_consumables(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reorder_consumables(uuid[]) TO authenticated;
REVOKE ALL ON FUNCTION public.settle_consumptions(uuid[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.settle_consumptions(uuid[], text) TO authenticated;
REVOKE ALL ON FUNCTION public.consumption_summary(timestamptz, timestamptz, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consumption_summary(timestamptz, timestamptz, uuid, text) TO authenticated;
REVOKE ALL ON FUNCTION public.submit_room_checklist(uuid, jsonb, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_room_checklist(uuid, jsonb, uuid, text) TO authenticated;

COMMIT;
