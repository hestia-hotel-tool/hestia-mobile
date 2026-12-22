-- Hestia PMS, step 4: Hestia tells the Hestia PMS about its rooms.
--
-- When a room of a hotel connected to the Hestia PMS is cleaned, inspected or
-- taken out of order (from the app, the back office or a sync), a
-- "room.status" event is queued here in the same transaction. The back
-- office's worker posts the queue to the PMS, signed with the hotel's secret
-- (src/features/integrations/pmsOutbox.server.ts). A newer change to a room
-- replaces one still waiting. "rooms.snapshot" sends the whole room list, so
-- the PMS can copy Hestia's rooms.
--
--   pms_outbox                     queue; service role only
--   pms_send_rooms() → int         queue the room list (settings.manage)
--   pms_outbox_status() → jsonb    {waiting, failing, last_error} (settings.manage)
--   pms_outbox_claim(int)          the worker takes due events (service role)
--   pms_outbox_result(bigint, boolean, text)   … and says how each went

CREATE TABLE public.pms_outbox (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  hotel_id     uuid NOT NULL REFERENCES public.hotels(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('room.status', 'rooms.snapshot')),
  room_id      uuid REFERENCES public.rooms(id) ON DELETE CASCADE,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts     int NOT NULL DEFAULT 0,
  next_at      timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  last_error   text
);
CREATE INDEX pms_outbox_due ON public.pms_outbox (next_at);
CREATE INDEX pms_outbox_hotel ON public.pms_outbox (hotel_id);
CREATE INDEX pms_outbox_room ON public.pms_outbox (room_id) WHERE room_id IS NOT NULL;
ALTER TABLE public.pms_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pms_outbox FROM anon, authenticated;

/** A room as the PMS reads it. Out of order is judged on the hotel's today. */
CREATE FUNCTION public._pms_room_item(p_room public.rooms, p_today date) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'number', p_room.room_number,
    'housekeeping', p_room.house_keeping_status,
    'out_of_order', p_room.out_of_order_from IS NOT NULL AND p_room.out_of_order_from <= p_today
                    AND (p_room.out_of_order_to IS NULL OR p_room.out_of_order_to >= p_today),
    'reason', p_room.out_of_order_reason);
$$;

CREATE FUNCTION public._pms_hotel_today(p_hotel uuid) RETURNS date
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT (now() AT TIME ZONE coalesce((SELECT timezone FROM public.hotels WHERE id = p_hotel), 'UTC'))::date;
$$;

CREATE FUNCTION public._pms_now() RETURNS text
LANGUAGE sql VOLATILE AS $$
  SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');
$$;

CREATE FUNCTION public._pms_room_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = NEW.hotel_id AND provider = 'hestia_pms') THEN
    RETURN NULL;
  END IF;
  -- Only the latest status of a room is worth sending.
  DELETE FROM public.pms_outbox WHERE room_id = NEW.id AND kind = 'room.status';
  INSERT INTO public.pms_outbox (hotel_id, kind, room_id, payload)
  VALUES (NEW.hotel_id, 'room.status', NEW.id,
          public._pms_room_item(NEW, public._pms_hotel_today(NEW.hotel_id)) || jsonb_build_object('at', public._pms_now()));
  RETURN NULL;
END;
$$;

CREATE TRIGGER rooms_pms_status
AFTER UPDATE OF house_keeping_status, out_of_order_from, out_of_order_to, out_of_order_reason ON public.rooms
FOR EACH ROW
WHEN (OLD.house_keeping_status IS DISTINCT FROM NEW.house_keeping_status
      OR OLD.out_of_order_from IS DISTINCT FROM NEW.out_of_order_from
      OR OLD.out_of_order_to IS DISTINCT FROM NEW.out_of_order_to
      OR OLD.out_of_order_reason IS DISTINCT FROM NEW.out_of_order_reason)
EXECUTE FUNCTION public._pms_room_changed();

/** Queue the hotel's active rooms for the PMS. Returns how many. */
CREATE FUNCTION public.pms_send_rooms() RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_today date;
  v_rooms jsonb;
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can send rooms to the PMS.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = v_hotel AND provider = 'hestia_pms') THEN
    RAISE EXCEPTION 'This hotel isn''t connected to the Hestia PMS.' USING ERRCODE = 'P0002';
  END IF;
  v_today := public._pms_hotel_today(v_hotel);
  SELECT coalesce(jsonb_agg(public._pms_room_item(r, v_today)
                            || jsonb_build_object('type', rt.name, 'type_code', rt.code, 'floor', f.name)
                            ORDER BY r.room_number_sort NULLS LAST, r.room_number), '[]'::jsonb)
    INTO v_rooms
    FROM public.rooms r
    LEFT JOIN public.room_types rt ON rt.id = r.room_type_id
    LEFT JOIN public.floors f ON f.id = r.floor_id
   WHERE r.hotel_id = v_hotel AND r.active;
  DELETE FROM public.pms_outbox WHERE hotel_id = v_hotel AND kind = 'rooms.snapshot';
  INSERT INTO public.pms_outbox (hotel_id, kind, payload)
  VALUES (v_hotel, 'rooms.snapshot', jsonb_build_object('rooms', v_rooms, 'at', public._pms_now()));
  RETURN jsonb_array_length(v_rooms);
END;
$$;

/** What is still waiting to reach the PMS: {waiting, failing, last_error}. */
CREATE FUNCTION public.pms_outbox_status() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can see this.' USING ERRCODE = '42501';
  END IF;
  RETURN (SELECT jsonb_build_object(
            'waiting', count(*),
            'failing', count(*) FILTER (WHERE last_error IS NOT NULL),
            'last_error', (SELECT last_error FROM public.pms_outbox WHERE hotel_id = v_hotel AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1))
            FROM public.pms_outbox WHERE hotel_id = v_hotel);
END;
$$;

/**
 * The worker takes up to p_limit due events, each held for two minutes so
 * two servers never post the same one. Events of hotels no longer connected
 * to the Hestia PMS are dropped.
 */
CREATE FUNCTION public.pms_outbox_claim(p_limit int DEFAULT 20)
RETURNS TABLE (id bigint, hotel_id uuid, kind text, payload jsonb, endpoint text, attempts int)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM public.pms_outbox o
   WHERE NOT EXISTS (SELECT 1 FROM public.pms_connections c WHERE c.hotel_id = o.hotel_id AND c.provider = 'hestia_pms');
  RETURN QUERY
  UPDATE public.pms_outbox o
     SET locked_until = now() + interval '2 minutes', attempts = o.attempts + 1
    FROM (SELECT x.id FROM public.pms_outbox x
           WHERE x.next_at <= now() AND (x.locked_until IS NULL OR x.locked_until < now())
           ORDER BY x.id LIMIT greatest(1, least(p_limit, 100))
           FOR UPDATE SKIP LOCKED) due,
         public.pms_connections c
   WHERE o.id = due.id AND c.hotel_id = o.hotel_id
  RETURNING o.id, o.hotel_id, o.kind, o.payload, c.endpoint, o.attempts;
END;
$$;

/**
 * How a delivery went. Delivered events are removed; others wait 10 s,
 * 20 s, 40 s … up to an hour, and are given up after 20 tries (about 14 hours).
 */
CREATE FUNCTION public.pms_outbox_result(p_id bigint, p_ok boolean, p_error text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_ok THEN
    DELETE FROM public.pms_outbox WHERE id = p_id;
    RETURN;
  END IF;
  DELETE FROM public.pms_outbox WHERE id = p_id AND attempts >= 20;
  UPDATE public.pms_outbox
     SET locked_until = NULL,
         last_error = left(coalesce(p_error, 'Failed.'), 500),
         next_at = now() + make_interval(secs => least(3600, 10 * power(2, least(attempts - 1, 12))))
   WHERE id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public._pms_room_item(public.rooms, date), public._pms_hotel_today(uuid), public._pms_now(),
  public._pms_room_changed(), public.pms_outbox_claim(int), public.pms_outbox_result(bigint, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_outbox_claim(int), public.pms_outbox_result(bigint, boolean, text) TO service_role;
REVOKE EXECUTE ON FUNCTION public.pms_send_rooms(), public.pms_outbox_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_send_rooms(), public.pms_outbox_status() TO authenticated;
