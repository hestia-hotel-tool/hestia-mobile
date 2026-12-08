-- Back office Step 6.3 (docs/04-backend-changes.md B7, docs/pages/16-insights.md §4
-- in hestia-backoffice): the remaining reports. All behind _report_guard
-- (20261207100000): reports.view, the caller's hotel, at most 366 days.
-- Days are service days in the hotel's calendar (hotel_service_day).
--
--   report_inspection_quality(from, to)      per attendant
--   report_service_exceptions(from, to, floor) per day and floor
--   report_tickets(from, to)                 per department, with open tickets by age now
--   report_tickets_daily(from, to)           opened and closed per day (the chart)
--   report_lost_found(from, to)              per week registered, by outcome
--   report_occupancy(from, to)               arrivals, departures, in house per day
--
-- Sources and definitions:
--   Inspection: housekeeping_sessions. Judged = inspected or sent back at least
--     once; first time = inspected with no send-back. Reasons: room_history
--     "Sent the room back to Dirty: <reason>" / "Reopened the room: <reason>"
--     (room_action), credited to that room's attendant on that service day.
--   Exceptions: activity_logs on rooms (audit_changes) where dnd_at,
--     refuse_service_at or return_later_at went from empty to set. Floor is the
--     room's current floor.
--   Tickets: opened = created in range; closed = resolved_at in range and
--     status done; hours to resolve = created_at → resolved_at of those
--     closed. Open by age counts tickets open now (not done, not out of order).
--   Lost & found: items by the service day they were found (found_at, else
--     created_at), grouped by week (Monday); outcome = current status. Days to
--     return = found → returned_at or shipped_at, for returned or shipped items.
--   Occupancy: reservations not cancelled or no-show (as dashboard_summary);
--     in house on a day = arrival_date <= day < departure_date.
--
-- Mobile impact: none (new read-only functions).

CREATE OR REPLACE FUNCTION public.report_inspection_quality(p_from date, p_to date)
RETURNS TABLE (
  user_id uuid,
  full_name text,
  avatar_url text,
  inspected integer,
  first_time integer,
  sent_back integer,
  judged integer,
  first_time_rate numeric,
  top_reasons jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._report_guard(p_from, p_to);
BEGIN
  RETURN QUERY
  WITH s AS (
    SELECT hs.user_id, hs.room_id, hs.service_day, hs.inspected_at, hs.sent_back_count
      FROM public.housekeeping_sessions hs
     WHERE hs.hotel_id = v_hotel AND hs.service_day BETWEEN p_from AND p_to
  ),
  per_user AS (
    SELECT s.user_id,
           count(*) FILTER (WHERE s.inspected_at IS NOT NULL)                               AS inspected,
           count(*) FILTER (WHERE s.inspected_at IS NOT NULL AND s.sent_back_count = 0)     AS first_time,
           coalesce(sum(s.sent_back_count), 0)                                              AS sent_back,
           count(*) FILTER (WHERE s.inspected_at IS NOT NULL OR s.sent_back_count > 0)      AS judged
      FROM s
     GROUP BY s.user_id
  ),
  reasons AS (
    SELECT s.user_id, btrim(split_part(h.description, ': ', 2)) AS reason, count(*) AS n
      FROM public.room_history h
      JOIN s ON s.room_id = h.room_id AND s.service_day = public.hotel_service_day(v_hotel, h.created_at)
     WHERE h.hotel_id = v_hotel
       AND h.event_type = 'housekeeping_status'
       AND (h.description LIKE 'Sent the room back to Dirty: %' OR h.description LIKE 'Reopened the room: %')
       AND h.created_at >= (p_from - 1)::timestamptz AND h.created_at < (p_to + 2)::timestamptz
     GROUP BY 1, 2
  ),
  top AS (
    SELECT r.user_id,
           jsonb_agg(jsonb_build_object('reason', r.reason, 'count', r.n) ORDER BY r.n DESC, r.reason) FILTER (WHERE r.rank <= 3) AS top_reasons
      FROM (SELECT reasons.*, row_number() OVER (PARTITION BY reasons.user_id ORDER BY reasons.n DESC, reasons.reason) AS rank
              FROM reasons WHERE reasons.reason <> '') r
     GROUP BY r.user_id
  )
  SELECT u.id, u.full_name, u.avatar_url,
         p.inspected::integer, p.first_time::integer, p.sent_back::integer, p.judged::integer,
         CASE WHEN p.judged > 0 THEN round(100.0 * p.first_time / p.judged, 1) END,
         coalesce(t.top_reasons, '[]'::jsonb)
    FROM per_user p
    JOIN public.users u ON u.id = p.user_id AND u.hotel_id = v_hotel
    LEFT JOIN top t ON t.user_id = p.user_id
   WHERE p.judged > 0
   ORDER BY p.judged DESC, u.full_name;
END;
$$;
REVOKE ALL ON FUNCTION public.report_inspection_quality(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_inspection_quality(date, date) TO authenticated;

-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.report_service_exceptions(p_from date, p_to date, p_floor_id uuid DEFAULT NULL)
RETURNS TABLE (day date, floor_id uuid, floor text, dnd integer, refused integer, return_later integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._report_guard(p_from, p_to);
BEGIN
  RETURN QUERY
  WITH ev AS (
    SELECT public.hotel_service_day(v_hotel, a.created_at) AS d,
           a.record_id AS room_id,
           (a.new_data ->> 'dnd_at' IS NOT NULL AND a.old_data ->> 'dnd_at' IS NULL)                                    AS is_dnd,
           (a.new_data ->> 'refuse_service_at' IS NOT NULL AND a.old_data ->> 'refuse_service_at' IS NULL)              AS is_refused,
           (a.new_data ->> 'return_later_at' IS NOT NULL AND a.old_data ->> 'return_later_at' IS NULL)                  AS is_later
      FROM public.activity_logs a
     WHERE a.hotel_id = v_hotel
       AND a.table_name = 'rooms'
       AND a.operation = 'UPDATE'
       AND a.changed_fields && ARRAY['dnd_at', 'refuse_service_at', 'return_later_at']
       -- A day either side, then the service day decides.
       AND a.created_at >= (p_from - 1)::timestamptz AND a.created_at < (p_to + 2)::timestamptz
  )
  SELECT ev.d, r.floor_id, f.name,
         (count(*) FILTER (WHERE ev.is_dnd))::integer,
         (count(*) FILTER (WHERE ev.is_refused))::integer,
         (count(*) FILTER (WHERE ev.is_later))::integer
    FROM ev
    JOIN public.rooms r ON r.id = ev.room_id
    LEFT JOIN public.floors f ON f.id = r.floor_id
   WHERE ev.d BETWEEN p_from AND p_to
     AND (ev.is_dnd OR ev.is_refused OR ev.is_later)
     AND (p_floor_id IS NULL OR r.floor_id = p_floor_id)
   GROUP BY ev.d, r.floor_id, f.name, f.sort_order
   ORDER BY ev.d, f.sort_order NULLS LAST, f.name;
END;
$$;
REVOKE ALL ON FUNCTION public.report_service_exceptions(date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_service_exceptions(date, date, uuid) TO authenticated;

-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.report_tickets(p_from date, p_to date)
RETURNS TABLE (
  department_id uuid,
  department text,
  opened integer,
  closed integer,
  avg_hours_to_resolve numeric,
  open_now integer,
  open_0_1 integer,
  open_1_3 integer,
  open_3_plus integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._report_guard(p_from, p_to);
BEGIN
  RETURN QUERY
  WITH t AS (
    SELECT tk.department_id,
           public.hotel_service_day(v_hotel, tk.created_at) AS opened_day,
           CASE WHEN tk.status IN ('done', 'closed', 'resolved') AND tk.resolved_at IS NOT NULL
                THEN public.hotel_service_day(v_hotel, tk.resolved_at) END AS closed_day,
           extract(epoch FROM (tk.resolved_at - tk.created_at)) / 3600.0 AS hours,
           tk.status NOT IN ('done', 'closed', 'resolved', 'ofo', 'out_of_order', 'oof', 'oft') AS is_open,
           extract(epoch FROM (now() - tk.created_at)) / 86400.0 AS age_days
      FROM public.tickets tk
     WHERE tk.hotel_id = v_hotel
  ),
  g AS (
    SELECT t.department_id,
           count(*) FILTER (WHERE t.opened_day BETWEEN p_from AND p_to)                        AS opened,
           count(*) FILTER (WHERE t.closed_day BETWEEN p_from AND p_to)                        AS closed,
           avg(t.hours) FILTER (WHERE t.closed_day BETWEEN p_from AND p_to AND t.hours >= 0)   AS hours,
           count(*) FILTER (WHERE t.is_open)                                                   AS open_now,
           count(*) FILTER (WHERE t.is_open AND t.age_days < 1)                                AS a1,
           count(*) FILTER (WHERE t.is_open AND t.age_days >= 1 AND t.age_days < 3)            AS a3,
           count(*) FILTER (WHERE t.is_open AND t.age_days >= 3)                               AS a3p
      FROM t
     GROUP BY t.department_id
  )
  SELECT g.department_id, d.name,
         g.opened::integer, g.closed::integer, round(g.hours, 1),
         g.open_now::integer, g.a1::integer, g.a3::integer, g.a3p::integer
    FROM g
    LEFT JOIN public.departments d ON d.id = g.department_id
   WHERE g.opened > 0 OR g.closed > 0 OR g.open_now > 0
   ORDER BY g.opened DESC, d.name NULLS LAST;
END;
$$;
REVOKE ALL ON FUNCTION public.report_tickets(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_tickets(date, date) TO authenticated;

CREATE OR REPLACE FUNCTION public.report_tickets_daily(p_from date, p_to date)
RETURNS TABLE (day date, opened integer, closed integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._report_guard(p_from, p_to);
BEGIN
  RETURN QUERY
  WITH days AS (SELECT generate_series(p_from, p_to, interval '1 day')::date AS d),
  t AS (
    SELECT public.hotel_service_day(v_hotel, tk.created_at) AS opened_day,
           CASE WHEN tk.status IN ('done', 'closed', 'resolved') AND tk.resolved_at IS NOT NULL
                THEN public.hotel_service_day(v_hotel, tk.resolved_at) END AS closed_day
      FROM public.tickets tk
     WHERE tk.hotel_id = v_hotel
       AND (tk.created_at >= (p_from - 1)::timestamptz OR tk.resolved_at >= (p_from - 1)::timestamptz)
  )
  SELECT days.d,
         (SELECT count(*) FROM t WHERE t.opened_day = days.d)::integer,
         (SELECT count(*) FROM t WHERE t.closed_day = days.d)::integer
    FROM days
   ORDER BY days.d;
END;
$$;
REVOKE ALL ON FUNCTION public.report_tickets_daily(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_tickets_daily(date, date) TO authenticated;

-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.report_lost_found(p_from date, p_to date)
RETURNS TABLE (
  week date,
  registered integer,
  stored integer,
  returned integer,
  shipped integer,
  discarded integer,
  avg_days_to_return numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._report_guard(p_from, p_to);
BEGIN
  RETURN QUERY
  WITH i AS (
    SELECT public.hotel_service_day(v_hotel, coalesce(l.found_at, l.created_at)) AS d,
           coalesce(l.status, 'stored') AS status,
           coalesce(l.found_at, l.created_at) AS found,
           coalesce(l.returned_at, l.shipped_at, l.status_changed_at) AS handed_back
      FROM public.lost_and_found_items l
     WHERE l.hotel_id = v_hotel
       AND coalesce(l.found_at, l.created_at) >= (p_from - 1)::timestamptz
       AND coalesce(l.found_at, l.created_at) < (p_to + 2)::timestamptz
  )
  SELECT date_trunc('week', i.d)::date,
         count(*)::integer,
         (count(*) FILTER (WHERE i.status NOT IN ('returned', 'shipped', 'discarded')))::integer,
         (count(*) FILTER (WHERE i.status = 'returned'))::integer,
         (count(*) FILTER (WHERE i.status = 'shipped'))::integer,
         (count(*) FILTER (WHERE i.status = 'discarded'))::integer,
         round(avg(extract(epoch FROM (i.handed_back - i.found)) / 86400.0)
           FILTER (WHERE i.status IN ('returned', 'shipped') AND i.handed_back >= i.found), 1)
    FROM i
   WHERE i.d BETWEEN p_from AND p_to
   GROUP BY 1
   ORDER BY 1;
END;
$$;
REVOKE ALL ON FUNCTION public.report_lost_found(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_lost_found(date, date) TO authenticated;

-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.report_occupancy(p_from date, p_to date)
RETURNS TABLE (day date, arrivals integer, departures integer, in_house integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public._report_guard(p_from, p_to);
BEGIN
  RETURN QUERY
  WITH days AS (SELECT generate_series(p_from, p_to, interval '1 day')::date AS d),
  r AS (
    SELECT rs.arrival_date, rs.departure_date
      FROM public.reservations rs
     WHERE rs.hotel_id = v_hotel
       AND coalesce(rs.stay_status, '') NOT IN ('cancelled', 'no_show')
       AND rs.arrival_date <= p_to AND rs.departure_date >= p_from
  )
  SELECT days.d,
         (SELECT count(*) FROM r WHERE r.arrival_date = days.d)::integer,
         (SELECT count(*) FROM r WHERE r.departure_date = days.d)::integer,
         (SELECT count(*) FROM r WHERE r.arrival_date <= days.d AND r.departure_date > days.d)::integer
    FROM days
   ORDER BY days.d;
END;
$$;
REVOKE ALL ON FUNCTION public.report_occupancy(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_occupancy(date, date) TO authenticated;
