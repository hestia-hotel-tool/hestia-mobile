-- Back office Step 10.19: Mews, with its access token kept in Vault (B21).
--
-- Mews identifies an integration by its ClientToken (Hestia's, in the back
-- office's server configuration) and a property by its AccessToken, which
-- the hotel's manager enters. That token is stored encrypted in Vault and
-- can be read back only with the service role, that is by the back
-- office's server: never by a browser session, not even the manager's.
--
--   pms_connection_secrets          hotel → Vault secret id; no access at all from the API
--   pms_connect(p_provider, p_property_name, p_access_token DEFAULT NULL)
--                                   demo, or mews with a token (22023 without)
--   pms_set_access_token(p_access_token)   replace the token (settings.manage)
--   pms_disconnect()                also deletes the secret
--   _pms_access_token(p_hotel) → text      service_role only
--   pms_sync: a stay with no room assigned in the PMS is skipped, not failed.

CREATE TABLE IF NOT EXISTS public.pms_connection_secrets (
  hotel_id  uuid PRIMARY KEY REFERENCES public.pms_connections (hotel_id) ON DELETE CASCADE,
  secret_id uuid NOT NULL
);
ALTER TABLE public.pms_connection_secrets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pms_connection_secrets FROM PUBLIC, anon, authenticated;

-- The token, in Vault under a name per hotel.
CREATE OR REPLACE FUNCTION public._pms_store_token(p_hotel uuid, p_token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_token  text := btrim(coalesce(p_token, ''));
  v_secret uuid;
BEGIN
  IF char_length(v_token) NOT BETWEEN 10 AND 400 THEN
    RAISE EXCEPTION 'Enter the access token from the PMS.' USING ERRCODE = '22023';
  END IF;
  SELECT secret_id INTO v_secret FROM public.pms_connection_secrets WHERE hotel_id = p_hotel;
  IF v_secret IS NULL THEN
    v_secret := vault.create_secret(v_token, 'pms_access_token:' || p_hotel::text || ':' || gen_random_uuid()::text,
                                    'PMS access token of hotel ' || p_hotel::text);
    INSERT INTO public.pms_connection_secrets (hotel_id, secret_id) VALUES (p_hotel, v_secret);
  ELSE
    PERFORM vault.update_secret(v_secret, v_token);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._pms_store_token(uuid, text) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.pms_connect(text, text);
CREATE FUNCTION public.pms_connect(p_provider text, p_property_name text, p_access_token text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_name  text := btrim(coalesce(p_property_name, ''));
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can connect a PMS.' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('demo', 'mews') THEN
    RAISE EXCEPTION 'That PMS can''t be connected yet.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'The property name must be 1 to 80 characters.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'This hotel is already connected to a PMS. Disconnect it first.' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.pms_connections (hotel_id, provider, property_name, connected_by)
  VALUES (v_hotel, p_provider, v_name, auth.uid());
  IF p_provider = 'mews' THEN
    PERFORM public._pms_store_token(v_hotel, p_access_token);
  END IF;
  -- Never the token.
  INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action, new_data)
  VALUES (v_hotel, auth.uid(), 'pms_connections', 'INSERT', 'Connected the PMS (' || p_provider || ', ' || v_name || ')',
          jsonb_build_object('provider', p_provider, 'property_name', v_name));
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_set_access_token(p_access_token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_conn  public.pms_connections%ROWTYPE;
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can change the PMS access token.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_conn FROM public.pms_connections WHERE hotel_id = v_hotel FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This hotel isn''t connected to a PMS.' USING ERRCODE = 'P0002';
  END IF;
  IF v_conn.provider = 'demo' THEN
    RAISE EXCEPTION 'The Demo PMS has no access token.' USING ERRCODE = '22023';
  END IF;
  PERFORM public._pms_store_token(v_hotel, p_access_token);
  INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action)
  VALUES (v_hotel, auth.uid(), 'pms_connections', 'UPDATE', 'Changed the PMS access token (' || v_conn.provider || ')');
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_disconnect()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel  uuid := public.auth_hotel_id();
  v_row    public.pms_connections%ROWTYPE;
  v_secret uuid;
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can disconnect the PMS.' USING ERRCODE = '42501';
  END IF;
  SELECT secret_id INTO v_secret FROM public.pms_connection_secrets WHERE hotel_id = v_hotel;
  DELETE FROM public.pms_connections WHERE hotel_id = v_hotel RETURNING * INTO v_row;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_secret IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret;
  END IF;
  INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action, old_data)
  VALUES (v_hotel, auth.uid(), 'pms_connections', 'DELETE', 'Disconnected the PMS (' || v_row.provider || ', ' || v_row.property_name || ')',
          jsonb_build_object('provider', v_row.provider, 'property_name', v_row.property_name));
END;
$$;

-- For the back office's server (service role) only.
CREATE OR REPLACE FUNCTION public._pms_access_token(p_hotel uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT d.decrypted_secret
    FROM public.pms_connection_secrets s
    JOIN vault.decrypted_secrets d ON d.id = s.secret_id
   WHERE s.hotel_id = p_hotel;
$$;
REVOKE ALL ON FUNCTION public._pms_access_token(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._pms_access_token(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.pms_connect(text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pms_set_access_token(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_connect(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pms_set_access_token(text) TO authenticated;

-- pms_sync as in 20261220090000, with a new stay that has no room yet skipped.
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
        SELECT id INTO v_room FROM public.rooms
         WHERE hotel_id = v_hotel AND active AND upper(room_number) = upper(btrim(coalesce(v_item ->> 'room_number', '')));
        IF v_room IS NULL THEN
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
      v_outcome := 'failed';
      v_message := SQLERRM;
      v_changes := '{}';
      v_res_id := CASE WHEN v_found THEN v_res.id END;
    END;

    INSERT INTO public.pms_sync_items (run_id, hotel_id, position, external_id, reference, room_number, guest_name,
                                       arrival, departure, reservation_id, outcome, changes, message)
    VALUES (v_run, v_hotel, v_pos, coalesce(v_item ->> 'external_id', '?'),
            coalesce((SELECT reference FROM public.reservations WHERE id = v_res_id), v_item ->> 'reference'),
            v_item ->> 'room_number', v_item -> 'guests' -> 0 ->> 'full_name',
            CASE WHEN (v_item ->> 'arrival') ~ '^\d{4}-\d{2}-\d{2}$' THEN (v_item ->> 'arrival')::date END,
            CASE WHEN (v_item ->> 'departure') ~ '^\d{4}-\d{2}-\d{2}$' THEN (v_item ->> 'departure')::date END,
            v_res_id, v_outcome, v_changes, v_message);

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
