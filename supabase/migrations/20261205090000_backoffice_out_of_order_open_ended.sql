-- Back office 5M.1: a room may be out of order with no end date.
--
-- set_room_out_of_order() (20261117100000) writes out_of_order_from with
-- out_of_order_to = NULL, meaning "until someone switches it off". The check
-- rooms_out_of_order_dates (20261014120000) still demanded both dates or
-- neither, so the mobile toggle failed. This migration:
--   1. lets `from` stand alone (`to` null = open-ended; `to` alone is still refused),
--   2. reads a null `to` as open-ended in room_board, dashboard_summary,
--      room_availability and _room_bookable,
--   3. trims the toggle's reason to 200 characters, the column's own limit
--      (rooms_out_of_order_reason_check); it trimmed to 500 and could fail.
-- Function bodies are the live definitions with only those edits.

ALTER TABLE public.rooms DROP CONSTRAINT IF EXISTS rooms_out_of_order_dates;
ALTER TABLE public.rooms ADD CONSTRAINT rooms_out_of_order_dates CHECK (
  (out_of_order_from IS NULL AND out_of_order_to IS NULL)
  OR (out_of_order_from IS NOT NULL AND out_of_order_to IS NULL)
  OR (out_of_order_from IS NOT NULL AND out_of_order_to IS NOT NULL AND out_of_order_from <= out_of_order_to)
);

COMMENT ON COLUMN public.rooms.out_of_order_to IS 'Last out-of-order day. NULL with out_of_order_from set: out of order until switched off.';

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
        'type', CASE WHEN rt.id IS NULL THEN NULL ELSE jsonb_build_object('code', rt.code, 'name', rt.name) END,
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
                   'eta', s.eta, 'adults', s.adults, 'kids', s.kids, 'stay_status', s.stay_status,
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
$function$;

CREATE OR REPLACE FUNCTION public.dashboard_summary(p_day date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_day date := coalesce(p_day, public.hotel_service_day(public.auth_hotel_id()));
  v_shift uuid := public._hotel_current_shift(public.auth_hotel_id());
BEGIN
  IF NOT (public.auth_has_permission('reports.view') OR public.auth_has_permission('rooms.read')) THEN
    RAISE EXCEPTION 'You can''t see the dashboard.' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'service_day', v_day,
    -- Rooms right now (the board's states), out of order apart.
    'rooms_by_state', (
      SELECT jsonb_build_object(
        'dirty', count(*) FILTER (WHERE st = 'dirty'), 'in_progress', count(*) FILTER (WHERE st = 'in_progress'),
        'paused', count(*) FILTER (WHERE st = 'paused'), 'cleaned', count(*) FILTER (WHERE st = 'cleaned'),
        'inspected', count(*) FILTER (WHERE st = 'inspected'), 'dnd', count(*) FILTER (WHERE st = 'dnd'),
        'refused', count(*) FILTER (WHERE st = 'refused'), 'return_later', count(*) FILTER (WHERE st = 'return_later'),
        'out_of_order', count(*) FILTER (WHERE st = 'out_of_order'), 'total', count(*))
        FROM (SELECT CASE WHEN r.out_of_order_from IS NOT NULL AND r.out_of_order_from <= v_day AND v_day <= coalesce(r.out_of_order_to, 'infinity'::date) THEN 'out_of_order'
                          ELSE public._room_state(r.house_keeping_status, r.paused_at, r.refuse_service_at, r.refuse_service_reason, r.return_later_at) END st
                FROM public.rooms r WHERE r.hotel_id = v_hotel AND r.active) x),
    'arrivals', (
      SELECT jsonb_build_object('total', count(*), 'checked_in', count(*) FILTER (WHERE stay_status IN ('checked_in', 'checked_out')))
        FROM public.reservations WHERE hotel_id = v_hotel AND arrival_date = v_day AND stay_status NOT IN ('cancelled', 'no_show')),
    'departures', (
      SELECT jsonb_build_object('total', count(*), 'checked_out', count(*) FILTER (WHERE stay_status = 'checked_out'))
        FROM public.reservations WHERE hotel_id = v_hotel AND departure_date = v_day AND stay_status NOT IN ('cancelled', 'no_show')),
    'in_house', (SELECT count(*) FROM public.reservations WHERE hotel_id = v_hotel AND stay_status = 'checked_in'),
    'staff', jsonb_build_object(
      'shift_id', v_shift,
      'on_shift', (SELECT count(*) FROM public.users u WHERE u.hotel_id = v_hotel AND u.active AND u.shift_id = v_shift
                     AND NOT (u.id = ANY (public.platform_team_ids()))),
      'on_break', (SELECT count(DISTINCT b.user_id) FROM public.staff_breaks b WHERE b.hotel_id = v_hotel AND b.ended_at IS NULL
                     AND b.started_at > now() - interval '12 hours')),
    'tickets_open', (
      SELECT jsonb_build_object('urgent', count(*) FILTER (WHERE priority = 'urgent'), 'medium', count(*) FILTER (WHERE priority = 'medium'),
                                'not_urgent', count(*) FILTER (WHERE priority IS NULL OR priority NOT IN ('urgent', 'medium')))
        FROM public.tickets WHERE hotel_id = v_hotel AND status <> 'done'),
    'lost_found_stored', (SELECT count(*) FROM public.lost_and_found_items WHERE hotel_id = v_hotel AND status = 'stored'),
    'overdue_rooms', (
      SELECT count(*) FROM public.rooms r
       WHERE r.hotel_id = v_hotel AND r.active AND r.house_keeping_status = 'InProgress' AND coalesce(r.credit, 0) > 0
         AND public._room_cleaned_seconds(r.cleaning_elapsed_seconds, r.cleaning_started_at) > r.credit * 60),
    'promises_due_60', (
      SELECT count(*) FROM public.rooms r
       WHERE r.hotel_id = v_hotel AND r.active AND r.promise_time_at IS NOT NULL AND r.promise_time_at <= now() + interval '60 minutes'
         AND coalesce(r.house_keeping_status, 'Dirty') NOT IN ('Cleaned', 'Inspected'))
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.room_availability(p_from date, p_to date, p_room_type_id uuid DEFAULT NULL::uuid, p_exclude_reservation uuid DEFAULT NULL::uuid)
 RETURNS TABLE(room_id uuid, room_number text, type_code text, floor text, state text, free boolean, conflict_reference text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF NOT public.auth_has_permission('reservations.manage') THEN
    RAISE EXCEPTION 'Only front office managers can check availability.' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from THEN
    RAISE EXCEPTION 'The departure must be after the arrival.' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT r.id, r.room_number, rt.code, f.name,
           CASE WHEN r.out_of_order_from IS NOT NULL AND r.out_of_order_from < p_to AND p_from <= coalesce(r.out_of_order_to, 'infinity'::date)
                THEN 'out_of_order' ELSE coalesce(r.house_keeping_status, 'Dirty') END,
           (c.id IS NULL AND NOT (r.out_of_order_from IS NOT NULL AND r.out_of_order_from < p_to AND p_from <= coalesce(r.out_of_order_to, 'infinity'::date))),
           c.reference
      FROM public.rooms r
      LEFT JOIN public.room_types rt ON rt.id = r.room_type_id
      LEFT JOIN public.floors f ON f.id = r.floor_id
      LEFT JOIN LATERAL (SELECT (public._room_conflict(r.id, p_from, p_to, p_exclude_reservation)).*) c ON true
     WHERE r.hotel_id = public.auth_hotel_id()
       AND r.active
       AND (p_room_type_id IS NULL OR r.room_type_id = p_room_type_id)
     ORDER BY r.room_number_sort;
END;
$function$;

CREATE OR REPLACE FUNCTION public._room_bookable(p_room_id uuid, p_from date, p_to date, p_exclude uuid)
 RETURNS rooms
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r public.rooms%ROWTYPE;
  c public.reservations%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.rooms WHERE id = p_room_id AND hotel_id = public.auth_hotel_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That room was not found.' USING ERRCODE = 'P0002';
  END IF;
  IF NOT r.active THEN
    RAISE EXCEPTION 'Room % is inactive.', r.room_number USING ERRCODE = 'P0001';
  END IF;
  IF r.out_of_order_from IS NOT NULL AND r.out_of_order_from < p_to AND p_from <= coalesce(r.out_of_order_to, 'infinity'::date) THEN
    IF r.out_of_order_to IS NULL THEN
      RAISE EXCEPTION 'Room % is out of order from % until switched off.', r.room_number, to_char(r.out_of_order_from, 'DD Mon')
        USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'Room % is out of order %–%.', r.room_number, to_char(r.out_of_order_from, 'DD Mon'), to_char(r.out_of_order_to, 'DD Mon')
      USING ERRCODE = 'P0001';
  END IF;
  c := public._room_conflict(p_room_id, p_from, p_to, p_exclude);
  IF c.id IS NOT NULL THEN
    RAISE EXCEPTION 'Room % is booked %–% (%).', r.room_number, to_char(c.arrival_date, 'DD Mon'), to_char(c.departure_date, 'DD Mon'), c.reference
      USING ERRCODE = 'P0001';
  END IF;
  RETURN r;
END;
$function$;

CREATE OR REPLACE FUNCTION public.set_room_out_of_order(p_room_id uuid, p_out_of_order boolean, p_reason text DEFAULT NULL::text, p_from date DEFAULT NULL::date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT (public.auth_has_permission('rooms.out_of_order.toggle') OR public.auth_has_permission('rooms.manage')) THEN
    RAISE EXCEPTION 'You cannot take rooms out of order.' USING ERRCODE = '42501';
  END IF;
  IF p_out_of_order AND nullif(btrim(coalesce(p_reason, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Say why the room is out of order.' USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('hestia.out_of_order', 'on', true);

  UPDATE public.rooms
     SET out_of_order_from   = CASE WHEN p_out_of_order THEN coalesce(p_from, current_date) END,
         out_of_order_to     = NULL,
         out_of_order_reason = CASE WHEN p_out_of_order THEN left(btrim(p_reason), 200) END
   WHERE id = p_room_id
     AND hotel_id = public.auth_hotel_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Room not found.' USING ERRCODE = 'P0002';
  END IF;

  PERFORM set_config('hestia.out_of_order', 'off', true);
END;
$function$;
