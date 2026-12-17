-- Back office: room types carry a class (STD, VIP 1–5).
--
-- The client classifies rooms as STD or VIP 1–5; the PMS type codes (RO1K, …)
-- mean nothing on the floor. Each room type gets a class, set on the back
-- office's Room types page: 0 is STD, 1–5 are VIP 1–5. Rooms take their
-- type's class; the board (room_board) returns it with the type, and mobile
-- reads it through rooms → room_types. The PMS sync does not write room types,
-- so a class set by hand stays.

ALTER TABLE public.room_types
  ADD COLUMN IF NOT EXISTS room_class smallint NOT NULL DEFAULT 0
  CONSTRAINT room_types_room_class_check CHECK (room_class BETWEEN 0 AND 5);

COMMENT ON COLUMN public.room_types.room_class IS
  'The class of the type''s rooms: 0 = STD (standard), 1–5 = VIP 1–5.';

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
$function$
;
