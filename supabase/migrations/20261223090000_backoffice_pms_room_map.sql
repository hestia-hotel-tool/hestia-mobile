-- Back office Step 10.21: matching the PMS's rooms to Hestia's (B23).
--
-- A PMS may name rooms differently ("sd 101", "Room 101") or sell things
-- that aren't rooms Hestia cleans (parking, apartments). The hotel matches a
-- PMS room name to a Hestia room, or marks it "not a room": its stays are
-- then skipped instead of failing. Names are matched upper-cased and trimmed.
-- A match goes with the PMS connection (disconnect clears them) and with
-- the Hestia room.
--
--   pms_room_map (hotel_id, pms_room, room_id NULL = not a room)
--   pms_sync_items.room_unmatched      the stay failed because its room is unknown
--   pms_map_room(p_pms_room, p_room_id)        room_id NULL: not a room; settings.manage
--   pms_unmap_room(p_pms_room)                 settings.manage
--   pms_unmatched_rooms() → (pms_room, stays)  from the latest run
--   pms_sync: the map first, then the number.

CREATE TABLE IF NOT EXISTS public.pms_room_map (
  hotel_id   uuid NOT NULL REFERENCES public.pms_connections (hotel_id) ON DELETE CASCADE,
  pms_room   text NOT NULL CHECK (pms_room = upper(btrim(pms_room)) AND char_length(pms_room) BETWEEN 1 AND 40),
  room_id    uuid REFERENCES public.rooms (id) ON DELETE CASCADE,
  created_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (hotel_id, pms_room)
);
CREATE INDEX IF NOT EXISTS pms_room_map_room_idx ON public.pms_room_map (room_id);
ALTER TABLE public.pms_room_map ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Settings managers read the PMS room matches" ON public.pms_room_map;
CREATE POLICY "Settings managers read the PMS room matches" ON public.pms_room_map
  FOR SELECT TO authenticated
  USING (hotel_id = (SELECT public.auth_hotel_id()) AND (SELECT public.auth_has_permission('settings.manage')));
REVOKE ALL ON public.pms_room_map FROM anon, authenticated;
GRANT SELECT ON public.pms_room_map TO authenticated;

ALTER TABLE public.pms_sync_items ADD COLUMN IF NOT EXISTS room_unmatched boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.pms_map_room(p_pms_room text, p_room_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_key   text := upper(btrim(coalesce(p_pms_room, '')));
  v_label text;
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can match PMS rooms.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'This hotel isn''t connected to a PMS.' USING ERRCODE = 'P0002';
  END IF;
  IF char_length(v_key) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION 'A PMS room name is 1 to 40 characters.' USING ERRCODE = '22023';
  END IF;
  IF p_room_id IS NOT NULL THEN
    SELECT room_number INTO v_label FROM public.rooms WHERE id = p_room_id AND hotel_id = v_hotel AND active;
    IF v_label IS NULL THEN
      RAISE EXCEPTION 'That room isn''t one of this hotel''s active rooms.' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  INSERT INTO public.pms_room_map (hotel_id, pms_room, room_id, created_by)
  VALUES (v_hotel, v_key, p_room_id, auth.uid())
  ON CONFLICT (hotel_id, pms_room) DO UPDATE SET room_id = EXCLUDED.room_id, created_by = EXCLUDED.created_by, created_at = now();
  INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action)
  VALUES (v_hotel, auth.uid(), 'pms_room_map', 'UPSERT',
          CASE WHEN p_room_id IS NULL THEN 'PMS room ' || v_key || ' marked as not a room'
               ELSE 'PMS room ' || v_key || ' matched to room ' || v_label END);
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_unmap_room(p_pms_room text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_key   text := upper(btrim(coalesce(p_pms_room, '')));
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can match PMS rooms.' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.pms_room_map WHERE hotel_id = v_hotel AND pms_room = v_key;
  IF FOUND THEN
    INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action)
    VALUES (v_hotel, auth.uid(), 'pms_room_map', 'DELETE', 'PMS room ' || v_key || ' no longer matched');
  END IF;
END;
$$;

-- The PMS rooms the latest run couldn't place, with how many stays each held up.
CREATE OR REPLACE FUNCTION public.pms_unmatched_rooms()
RETURNS TABLE (pms_room text, stays bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can match PMS rooms.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT i.room_number, count(*)
      FROM public.pms_sync_items i
     WHERE i.run_id = (SELECT r.id FROM public.pms_sync_runs r
                        WHERE r.hotel_id = v_hotel AND r.finished_at IS NOT NULL AND r.error IS NULL
                        ORDER BY r.started_at DESC LIMIT 1)
       AND i.room_unmatched
       AND NOT EXISTS (SELECT 1 FROM public.pms_room_map m WHERE m.hotel_id = v_hotel AND m.pms_room = upper(btrim(i.room_number)))
     GROUP BY i.room_number
     ORDER BY count(*) DESC, i.room_number;
END;
$$;

REVOKE ALL ON FUNCTION public.pms_map_room(text, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pms_unmap_room(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pms_unmatched_rooms() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_map_room(text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pms_unmap_room(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pms_unmatched_rooms() TO authenticated;

-- pms_sync as in 20261221090000, with the room map.
CREATE OR REPLACE FUNCTION public.pms_sync(p_provider text, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel   uuid := public.auth_hotel_id();
  v_conn    public.pms_connections%ROWTYPE;
  v_run     uuid;
  v_item    jsonb;
  v_pos     int := 0;
  v_res     public.reservations%ROWTYPE;
  v_found   boolean;
  v_room    uuid;
  v_guests  uuid[];
  v_old_g   uuid[];
  v_guest   jsonb;
  v_status  text;
  v_arrival date;
  v_depart  date;
  v_eta     time;
  v_adults  int;
  v_kids    int;
  v_req     text;
  v_ref     text;
  v_outcome text;
  v_changes text[];
  v_message text;
  v_res_id  uuid;
  c_created int := 0; c_updated int := 0; c_unchanged int := 0; c_skipped int := 0; c_failed int := 0;
  v_run_status text;
  v_pms_room  text;
  v_ignored   boolean;
  v_unmatched boolean;
BEGIN
  IF NOT public.auth_has_permission('settings.manage') OR NOT public.auth_has_permission('reservations.manage') THEN
    RAISE EXCEPTION 'Syncing the PMS needs both settings and reservations rights.' USING ERRCODE = '42501';
  END IF;
  -- One sync at a time per hotel: the second waits for the first.
  SELECT * INTO v_conn FROM public.pms_connections WHERE hotel_id = v_hotel FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This hotel isn''t connected to a PMS.' USING ERRCODE = 'P0002';
  END IF;
  IF v_conn.provider IS DISTINCT FROM p_provider THEN
    RAISE EXCEPTION 'The PMS connection changed. Reload the page.' USING ERRCODE = '40001';
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) > 500 THEN
    RAISE EXCEPTION 'A sync takes up to 500 reservations.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.pms_sync_runs (hotel_id, provider, started_by, status)
  VALUES (v_hotel, p_provider, auth.uid(), 'succeeded')
  RETURNING id INTO v_run;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_pos := v_pos + 1;
    v_changes := '{}';
    v_message := NULL;
    v_res_id := NULL;
    v_found := false;
    v_res := NULL;
    v_unmatched := false;
    BEGIN
      IF nullif(btrim(coalesce(v_item ->> 'external_id', '')), '') IS NULL THEN
        RAISE EXCEPTION 'The PMS sent a reservation without an id.' USING ERRCODE = '22023';
      END IF;
      v_status  := coalesce(v_item ->> 'status', 'confirmed');
      IF v_status NOT IN ('confirmed', 'checked_in', 'checked_out', 'cancelled', 'no_show') THEN
        RAISE EXCEPTION 'Unknown stay status from the PMS: %', v_status USING ERRCODE = '22023';
      END IF;
      v_arrival := (v_item ->> 'arrival')::date;
      v_depart  := (v_item ->> 'departure')::date;
      v_eta     := nullif(v_item ->> 'eta', '')::time;
      v_adults  := coalesce((v_item ->> 'adults')::int, 1);
      v_kids    := coalesce((v_item ->> 'kids')::int, 0);
      v_req     := nullif(btrim(coalesce(v_item ->> 'special_requests', '')), '');
      v_ref     := nullif(btrim(coalesce(v_item ->> 'reference', '')), '');

      SELECT * INTO v_res FROM public.reservations
       WHERE hotel_id = v_hotel AND external_id = v_item ->> 'external_id' FOR UPDATE;
      v_found := FOUND;

      IF NOT v_found AND v_status IN ('checked_out', 'cancelled', 'no_show') THEN
        v_outcome := 'skipped';
        v_message := CASE v_status WHEN 'checked_out' THEN 'Already checked out in the PMS; not brought in.'
                                   ELSE 'Cancelled in the PMS before it reached Hestia.' END;
      ELSIF btrim(coalesce(v_item ->> 'room_number', '')) = '' AND NOT v_found THEN
        -- Not placed in a room yet in the PMS: it comes in once it is.
        v_outcome := 'skipped';
        v_message := 'No room assigned in the PMS yet.';
      ELSE
        -- The hotel's own match first (Step 10.21), then the room number.
        v_pms_room := upper(btrim(coalesce(v_item ->> 'room_number', '')));
        v_room := NULL;
        v_ignored := false;
        SELECT m.room_id, m.room_id IS NULL INTO v_room, v_ignored
          FROM public.pms_room_map m WHERE m.hotel_id = v_hotel AND m.pms_room = v_pms_room;
        IF coalesce(v_ignored, false) THEN
          RAISE EXCEPTION 'PMS room % isn''t a room Hestia looks after.', v_item ->> 'room_number' USING ERRCODE = 'HX001';
        END IF;
        IF v_room IS NULL THEN
          SELECT id INTO v_room FROM public.rooms
           WHERE hotel_id = v_hotel AND active AND upper(room_number) = v_pms_room;
        END IF;
        IF v_room IS NULL THEN
          v_unmatched := true;
          RAISE EXCEPTION 'Room % isn''t in Hestia.', coalesce(nullif(v_item ->> 'room_number', ''), '(none)') USING ERRCODE = 'P0002';
        END IF;
        v_guests := '{}';
        FOR v_guest IN SELECT value FROM jsonb_array_elements(coalesce(v_item -> 'guests', '[]'::jsonb)) LOOP
          v_guests := v_guests || public._pms_guest(v_hotel, v_guest);
        END LOOP;

        IF NOT v_found THEN
          v_res_id := public.upsert_reservation(NULL, v_room, v_arrival, v_depart, v_eta, v_adults, v_kids, v_guests, NULL, NULL, v_req);
          UPDATE public.reservations
             SET source = 'pms', external_id = v_item ->> 'external_id',
                 reference = CASE WHEN v_ref IS NOT NULL
                                   AND NOT EXISTS (SELECT 1 FROM public.reservations WHERE hotel_id = v_hotel AND reference = v_ref)
                                  THEN v_ref ELSE reference END
           WHERE id = v_res_id
          RETURNING * INTO v_res;
          v_outcome := 'created';
          IF v_status = 'checked_in' THEN
            PERFORM public.reservation_transition(v_res_id, 'checked_in', NULL);
            v_changes := v_changes || 'checked_in'::text;
          END IF;
        ELSE
          v_res_id := v_res.id;
          SELECT coalesce(array_agg(guest_id ORDER BY guest_order), '{}') INTO v_old_g
            FROM public.reservation_guests WHERE reservation_id = v_res.id;
          IF v_res.room_id IS DISTINCT FROM v_room THEN v_changes := v_changes || 'room'::text; END IF;
          IF (v_res.arrival_date, v_res.departure_date) IS DISTINCT FROM (v_arrival, v_depart) THEN v_changes := v_changes || 'dates'::text; END IF;
          IF v_old_g IS DISTINCT FROM v_guests THEN v_changes := v_changes || 'guests'::text; END IF;
          IF (v_res.adults, v_res.kids) IS DISTINCT FROM (v_adults, v_kids) THEN v_changes := v_changes || 'party'::text; END IF;
          IF v_res.eta IS DISTINCT FROM v_eta THEN v_changes := v_changes || 'eta'::text; END IF;
          IF v_res.special_requests IS DISTINCT FROM v_req THEN v_changes := v_changes || 'requests'::text; END IF;

          IF cardinality(v_changes) > 0 THEN
            IF v_res.stay_status IN ('checked_out', 'cancelled', 'no_show') THEN
              -- A closed stay keeps what it was; only the status line below may still say why.
              v_message := 'The stay is closed in Hestia, so changes from the PMS were not applied.';
              v_changes := '{}';
            ELSE
              PERFORM public.upsert_reservation(v_res.id, v_room, v_arrival, v_depart, v_eta, v_adults, v_kids, v_guests,
                                                v_res.front_office_status, v_res.promised_time, v_req);
            END IF;
          END IF;

          -- The PMS's status, along the moves Hestia allows.
          IF v_res.stay_status IS DISTINCT FROM v_status THEN
            IF v_res.stay_status = 'confirmed' AND v_status IN ('checked_in', 'cancelled', 'no_show') THEN
              PERFORM public.reservation_transition(v_res.id, v_status,
                CASE v_status WHEN 'cancelled' THEN 'Cancelled in the PMS' WHEN 'no_show' THEN 'No-show in the PMS' END);
              v_changes := v_changes || v_status;
            ELSIF v_res.stay_status = 'confirmed' AND v_status = 'checked_out' THEN
              PERFORM public.reservation_transition(v_res.id, 'checked_in', NULL);
              PERFORM public.reservation_transition(v_res.id, 'checked_out', NULL);
              v_changes := v_changes || 'checked_out'::text;
            ELSIF v_res.stay_status = 'checked_in' AND v_status = 'checked_out' THEN
              PERFORM public.reservation_transition(v_res.id, 'checked_out', NULL);
              v_changes := v_changes || 'checked_out'::text;
            ELSE
              v_message := coalesce(v_message || ' ', '') || format('Hestia has it %s; the PMS says %s.',
                replace(v_res.stay_status, '_', ' '), replace(v_status, '_', ' '));
            END IF;
          END IF;

          v_outcome := CASE WHEN cardinality(v_changes) > 0 THEN 'updated'
                            WHEN v_message IS NOT NULL THEN 'skipped'
                            ELSE 'unchanged' END;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- A room the hotel marked "not a room" is skipped, not failed.
      v_outcome := CASE WHEN SQLSTATE = 'HX001' THEN 'skipped' ELSE 'failed' END;
      v_message := SQLERRM;
      v_changes := '{}';
      v_res_id := CASE WHEN v_found THEN v_res.id END;
    END;

    INSERT INTO public.pms_sync_items (run_id, hotel_id, position, external_id, reference, room_number, guest_name,
                                       arrival, departure, reservation_id, outcome, changes, message, room_unmatched)
    VALUES (v_run, v_hotel, v_pos, coalesce(v_item ->> 'external_id', '?'),
            coalesce((SELECT reference FROM public.reservations WHERE id = v_res_id), v_item ->> 'reference'),
            v_item ->> 'room_number', v_item -> 'guests' -> 0 ->> 'full_name',
            CASE WHEN (v_item ->> 'arrival') ~ '^\d{4}-\d{2}-\d{2}$' THEN (v_item ->> 'arrival')::date END,
            CASE WHEN (v_item ->> 'departure') ~ '^\d{4}-\d{2}-\d{2}$' THEN (v_item ->> 'departure')::date END,
            v_res_id, v_outcome, v_changes, v_message, v_unmatched);

    CASE v_outcome
      WHEN 'created' THEN c_created := c_created + 1;
      WHEN 'updated' THEN c_updated := c_updated + 1;
      WHEN 'unchanged' THEN c_unchanged := c_unchanged + 1;
      WHEN 'skipped' THEN c_skipped := c_skipped + 1;
      ELSE c_failed := c_failed + 1;
    END CASE;
  END LOOP;

  v_run_status := CASE WHEN c_failed = 0 THEN 'succeeded' WHEN c_failed = v_pos THEN 'failed' ELSE 'partial' END;
  UPDATE public.pms_sync_runs
     SET finished_at = clock_timestamp(), status = v_run_status,
         created = c_created, updated = c_updated, unchanged = c_unchanged, skipped = c_skipped, failed = c_failed
   WHERE id = v_run;

  RETURN jsonb_build_object('run_id', v_run, 'status', v_run_status, 'created', c_created, 'updated', c_updated,
                            'unchanged', c_unchanged, 'skipped', c_skipped, 'failed', c_failed);
END;
$$;
