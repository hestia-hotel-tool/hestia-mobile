-- Back office: the Hestia test PMS, pushing every change by webhook (B25).
--
-- A small PMS of our own (the hestia-pms project) for testing Hestia end to
-- end: guests book, the front desk checks them in and out, and every change
-- is posted to the back office, signed, the moment it is saved. The back
-- office checks the signature and hands the one stay to pms_sync_pushed().
-- "Sync now" reads the same PMS's API, as for Mews and Cloudbeds.
--
-- The test PMS also says what the room needs from housekeeping because of
-- the stay (Arrival, Stayover, Turndown, Departure), worked out from the date
-- and time, and the guest's expected departure time (ETD). pms_sync takes
-- both when a PMS sends them; for Demo, Mews and Cloudbeds nothing changes.
--
--   reservations.etd                     expected time of departure
--   pms_connections.endpoint             the PMS's address (test PMS)
--   pms_connections.provider             + hestia_pms
--   pms_sync_runs.trigger                + webhook
--   pms_connect(p_provider, p_property_name, p_access_token, p_endpoint DEFAULT NULL)
--                                        hestia_pms: token = {"api_key","webhook_secret"} (Vault), endpoint required
--   pms_sync: front_office_status and etd, when sent
--   pms_sync_pushed(p_hotel, p_provider, p_items) → jsonb   service_role only (the webhook)
--   room_board: stays carry etd

-- ===========================================================================
-- 1. Columns and checks
-- ===========================================================================

ALTER TABLE public.reservations ADD COLUMN IF NOT EXISTS etd time;
COMMENT ON COLUMN public.reservations.etd IS 'Expected time of departure, from the PMS or the front desk.';

ALTER TABLE public.pms_connections ADD COLUMN IF NOT EXISTS endpoint text
  CONSTRAINT pms_connections_endpoint_check CHECK (endpoint IS NULL OR char_length(endpoint) BETWEEN 10 AND 300);

ALTER TABLE public.pms_connections DROP CONSTRAINT IF EXISTS pms_connections_provider_check;
ALTER TABLE public.pms_connections ADD CONSTRAINT pms_connections_provider_check
  CHECK (provider IN ('demo', 'mews', 'cloudbeds', 'hestia_pms'));

ALTER TABLE public.pms_sync_runs DROP CONSTRAINT IF EXISTS pms_sync_runs_trigger_check;
ALTER TABLE public.pms_sync_runs ADD CONSTRAINT pms_sync_runs_trigger_check
  CHECK (trigger IN ('manual', 'scheduled', 'webhook'));

-- ===========================================================================
-- 2. Connect: the test PMS needs its address and its two secrets
-- ===========================================================================

DROP FUNCTION IF EXISTS public.pms_connect(text, text, text);
CREATE FUNCTION public.pms_connect(p_provider text, p_property_name text, p_access_token text DEFAULT NULL, p_endpoint text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel    uuid := public.auth_hotel_id();
  v_name     text := btrim(coalesce(p_property_name, ''));
  v_endpoint text := nullif(rtrim(btrim(coalesce(p_endpoint, '')), '/'), '');
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can connect a PMS.' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('demo', 'mews', 'cloudbeds', 'hestia_pms') THEN
    RAISE EXCEPTION 'That PMS can''t be connected yet.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'The property name must be 1 to 80 characters.' USING ERRCODE = '22023';
  END IF;
  IF p_provider = 'hestia_pms' THEN
    IF v_endpoint IS NULL OR char_length(v_endpoint) > 300
       OR v_endpoint !~ '^(https://[^/\s]+|http://(localhost|127\.0\.0\.1)(:\d+)?)(/[^\s]*)?$' THEN
      RAISE EXCEPTION 'The PMS address must start with https:// (http:// only for localhost).' USING ERRCODE = '22023';
    END IF;
  ELSE
    v_endpoint := NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'This hotel is already connected to a PMS. Disconnect it first.' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.pms_connections (hotel_id, provider, property_name, connected_by, endpoint)
  VALUES (v_hotel, p_provider, v_name, auth.uid(), v_endpoint);
  IF p_provider IN ('mews', 'cloudbeds', 'hestia_pms') THEN
    PERFORM public._pms_store_token(v_hotel, p_access_token);
  END IF;
  -- Never the token.
  INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action, new_data)
  VALUES (v_hotel, auth.uid(), 'pms_connections', 'INSERT', 'Connected the PMS (' || p_provider || ', ' || v_name || ')',
          jsonb_build_object('provider', p_provider, 'property_name', v_name));
END;
$$;
REVOKE ALL ON FUNCTION public.pms_connect(text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_connect(text, text, text, text) TO authenticated;

-- ===========================================================================
-- 3. pms_sync as in 20261223090000, with the front-office status and ETD
-- ===========================================================================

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
  v_has_fo  boolean;
  v_fo      text;
  v_has_etd boolean;
  v_etd     time;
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
      -- Sent only by a PMS that knows them (the test PMS): otherwise Hestia's own stay.
      v_has_fo  := v_item ? 'front_office_status';
      v_fo      := nullif(btrim(coalesce(v_item ->> 'front_office_status', '')), '');
      IF v_fo IS NOT NULL AND v_fo NOT IN ('Arrival', 'Departure', 'Arrival/Departure', 'Stayover', 'Turndown', 'No Task', 'Refresh') THEN
        RAISE EXCEPTION 'Unknown front-office status from the PMS: %', v_fo USING ERRCODE = '22023';
      END IF;
      v_has_etd := v_item ? 'etd';
      v_etd     := nullif(v_item ->> 'etd', '')::time;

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
          v_res_id := public.upsert_reservation(NULL, v_room, v_arrival, v_depart, v_eta, v_adults, v_kids, v_guests,
                                                CASE WHEN v_has_fo THEN v_fo END, NULL, v_req);
          UPDATE public.reservations
             SET source = 'pms', external_id = v_item ->> 'external_id', etd = CASE WHEN v_has_etd THEN v_etd END,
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
          IF v_has_etd AND v_res.etd IS DISTINCT FROM v_etd THEN v_changes := v_changes || 'etd'::text; END IF;
          IF v_has_fo AND v_res.front_office_status IS DISTINCT FROM v_fo THEN v_changes := v_changes || 'front_office'::text; END IF;

          IF cardinality(v_changes) > 0 THEN
            IF v_res.stay_status IN ('checked_out', 'cancelled', 'no_show') THEN
              -- A closed stay keeps what it was; only the status line below may still say why.
              -- The PMS's clock moving a closed stay's housekeeping status (Departure → none) is not news.
              IF NOT (v_changes <@ ARRAY['front_office', 'etd']::text[]) THEN
                v_message := 'The stay is closed in Hestia, so changes from the PMS were not applied.';
              END IF;
              v_changes := '{}';
            ELSE
              PERFORM public.upsert_reservation(v_res.id, v_room, v_arrival, v_depart, v_eta, v_adults, v_kids, v_guests,
                                                CASE WHEN v_has_fo THEN v_fo ELSE v_res.front_office_status END,
                                                v_res.promised_time, v_req);
              IF v_has_etd THEN
                UPDATE public.reservations SET etd = v_etd WHERE id = v_res.id AND etd IS DISTINCT FROM v_etd;
              END IF;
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


-- ===========================================================================
-- 4. A webhook: one stay, pushed by the PMS
-- ===========================================================================

-- As pms_sync_scheduled, but for a change the PMS pushed: it runs whether or
-- not the 15-minute sync is on, and the log says "webhook". If the person
-- who connected the PMS can't sync any more, the webhook is refused and the
-- log says why; nothing is turned off.
CREATE OR REPLACE FUNCTION public.pms_sync_pushed(p_hotel uuid, p_provider text, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_conn   public.pms_connections%ROWTYPE;
  v_result jsonb;
  v_name   text;
  v_run    uuid;
BEGIN
  SELECT * INTO v_conn FROM public.pms_connections WHERE hotel_id = p_hotel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This hotel isn''t connected to a PMS.' USING ERRCODE = 'P0002';
  END IF;
  IF v_conn.provider IS DISTINCT FROM p_provider THEN
    RAISE EXCEPTION 'This hotel is connected to another PMS.' USING ERRCODE = '40001';
  END IF;

  -- Act as the person who connected it, for this transaction only.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_conn.connected_by, 'role', 'authenticated')::text, true);
  IF v_conn.connected_by IS NULL
     OR public.auth_hotel_id() IS DISTINCT FROM p_hotel
     OR NOT public.auth_has_permission('settings.manage')
     OR NOT public.auth_has_permission('reservations.manage') THEN
    SELECT coalesce(full_name, 'The person who connected it') INTO v_name FROM public.users WHERE id = v_conn.connected_by;
    INSERT INTO public.pms_sync_runs (hotel_id, provider, started_by, finished_at, status, error, trigger)
    VALUES (p_hotel, p_provider, NULL, clock_timestamp(), 'failed',
            coalesce(v_name, 'The person who connected the PMS') || ' can no longer sync this hotel, so changes from the PMS are refused. Disconnect and connect again.',
            'webhook')
    RETURNING id INTO v_run;
    RETURN jsonb_build_object('run_id', v_run, 'status', 'failed', 'refused', 'connector');
  END IF;

  v_result := public.pms_sync(p_provider, p_items);
  UPDATE public.pms_sync_runs SET trigger = 'webhook', started_by = NULL WHERE id = (v_result ->> 'run_id')::uuid;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.pms_sync_pushed(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_sync_pushed(uuid, text, jsonb) TO service_role;

-- ===========================================================================
-- 5. room_board as in 20261225090000, the stays with their ETD
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.room_board(p_shift_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_shift uuid := coalesce(p_shift_id, public._hotel_current_shift(public.auth_hotel_id()));
  v_day date := public.hotel_service_day(public.auth_hotel_id());
BEGIN
  IF NOT public.auth_has_permission('rooms.read') THEN
    RAISE EXCEPTION 'You can''t see the rooms.' USING ERRCODE = '42501';
  END IF;
  IF p_shift_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.shifts WHERE id = p_shift_id AND hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'That shift was not found.' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'service_day', v_day,
    'shift_id', v_shift,
    'rooms', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', r.id,
        'room_number', r.room_number,
        'room_number_sort', r.room_number_sort,
        'floor', CASE WHEN f.id IS NULL THEN NULL ELSE jsonb_build_object('id', f.id, 'name', f.name, 'sort_order', f.sort_order) END,
        'section', r.section,
        'type', CASE WHEN rt.id IS NULL THEN NULL ELSE jsonb_build_object('code', rt.code, 'name', rt.name, 'class', rt.room_class) END,
        'credit', r.credit,
        'linen_status', r.linen_status,
        'state', public._room_state(r.house_keeping_status, r.paused_at, r.refuse_service_at, r.refuse_service_reason, r.return_later_at),
        'house_keeping_status', r.house_keeping_status,
        'priority', r.priority,
        'flagged', r.flagged,
        'flag_reason', r.flag_reason,
        'promise_time_at', r.promise_time_at,
        'paused_at', r.paused_at,
        'dnd_at', r.dnd_at,
        'dnd_next_check_at', r.dnd_next_check_at,
        'refuse_service_at', r.refuse_service_at,
        'refuse_service_reason', r.refuse_service_reason,
        'return_later_at', r.return_later_at,
        'return_later_reason', r.return_later_reason,
        'in_progress_started_at', r.in_progress_started_at,
        'cleaning_started_at', r.cleaning_started_at,
        'cleaning_elapsed_seconds', r.cleaning_elapsed_seconds,
        'out_of_order', r.out_of_order_from IS NOT NULL AND r.out_of_order_from <= v_day AND v_day <= coalesce(r.out_of_order_to, 'infinity'::date),
        'out_of_order_reason', r.out_of_order_reason,
        'assignment', (
          SELECT jsonb_build_object('user_id', ra.user_id, 'full_name', u.full_name, 'avatar_url', u.avatar_url, 'work_status', ra.work_status)
            FROM public.room_assignments ra LEFT JOIN public.users u ON u.id = ra.user_id
           WHERE ra.room_id = r.id AND ra.shift_id = v_shift
             AND ra.department_id = public._department_id('housekeeping')
           LIMIT 1),
        'reservations', coalesce((
          SELECT jsonb_agg(jsonb_build_object(
                   'id', s.id, 'reference', s.reference, 'arrival_date', s.arrival_date, 'departure_date', s.departure_date,
                   'eta', s.eta, 'etd', s.etd, 'adults', s.adults, 'kids', s.kids, 'stay_status', s.stay_status,
                   'front_office_status', s.front_office_status, 'reservation_status', s.reservation_status,
                   'guests', coalesce((
                     SELECT jsonb_agg(jsonb_build_object('full_name', g.full_name, 'vip_code', g.vip_code) ORDER BY rg.guest_order)
                       FROM public.reservation_guests rg JOIN public.guests g ON g.id = rg.guest_id
                      WHERE rg.reservation_id = s.id), '[]'::jsonb))
                 ORDER BY s.arrival_date)
            FROM public.reservations s
           WHERE s.room_id = r.id
             AND s.stay_status NOT IN ('cancelled', 'no_show')
             AND s.arrival_date <= v_day AND v_day <= s.departure_date), '[]'::jsonb),
        'notes_count', (SELECT count(*) FROM public.room_notes n WHERE n.room_id = r.id)
      ) ORDER BY f.sort_order NULLS LAST, r.room_number_sort, r.room_number)
        FROM public.rooms r
        LEFT JOIN public.floors f ON f.id = r.floor_id
        LEFT JOIN public.room_types rt ON rt.id = r.room_type_id
       WHERE r.hotel_id = v_hotel AND r.active), '[]'::jsonb)
  );
END;
$function$
;
