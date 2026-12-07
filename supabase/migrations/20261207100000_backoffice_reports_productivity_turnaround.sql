-- Back office Step 6.2 (docs/04-backend-changes.md B7 in hestia-backoffice):
-- the first two reports, read from housekeeping_sessions (written by
-- _rooms_record_session since 20261014120000) and staff_breaks.
--
--   report_data_since()                         first service day with history
--   report_hk_productivity(from, to, users, department)
--   report_turnaround(from, to, room type, floor)
--
-- All three: reports.view, the caller's hotel only, service days in the
-- hotel's calendar, at most 366 days per call. SECURITY DEFINER so a report
-- counts every attendant, not just the rows the caller could list one by one;
-- the permission check is the gate.
--
-- Definitions:
--   actual minutes   = housekeeping_sessions.elapsed_seconds (cleaning time,
--                      pauses excluded), for rooms that reached Cleaned
--   variance         = credit − actual (negative = took longer than credited)
--   to clean         = started_at → cleaned_at (wall clock, pauses included)
--   to inspect       = cleaned_at → inspected_at
-- There is no "became dirty" stamp, so "to clean" starts when cleaning starts.
--
-- Mobile impact: none (new read-only functions).

CREATE OR REPLACE FUNCTION public._report_guard(p_from date, p_to date)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF v_hotel IS NULL OR NOT public.auth_has_permission('reports.view') THEN
    RAISE EXCEPTION 'You do not have access to reports.' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'Pick a start date on or before the end date.' USING ERRCODE = '22023';
  END IF;
  IF p_to - p_from > 366 THEN
    RAISE EXCEPTION 'A report covers at most a year.' USING ERRCODE = '22023';
  END IF;
  RETURN v_hotel;
END;
$$;
REVOKE ALL ON FUNCTION public._report_guard(date, date) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.report_data_since()
RETURNS date
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF v_hotel IS NULL OR NOT public.auth_has_permission('reports.view') THEN
    RAISE EXCEPTION 'You do not have access to reports.' USING ERRCODE = '42501';
  END IF;
  RETURN (SELECT min(service_day) FROM public.housekeeping_sessions WHERE hotel_id = v_hotel);
END;
$$;
REVOKE ALL ON FUNCTION public.report_data_since() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_data_since() TO authenticated;

-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.report_hk_productivity(
  p_from date,
  p_to date,
  p_user_ids uuid[] DEFAULT NULL,
  p_department_id uuid DEFAULT NULL
)
RETURNS TABLE (
  user_id uuid,
  full_name text,
  avatar_url text,
  rooms_cleaned integer,
  credit_minutes integer,
  actual_minutes integer,
  variance_minutes integer,
  sent_back integer,
  break_minutes integer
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
  WITH sessions AS (
    SELECT s.user_id,
           count(*) FILTER (WHERE s.cleaned_at IS NOT NULL)                                   AS rooms,
           coalesce(sum(s.credit_minutes) FILTER (WHERE s.cleaned_at IS NOT NULL), 0)         AS credit,
           coalesce(sum(s.elapsed_seconds) FILTER (WHERE s.cleaned_at IS NOT NULL), 0) / 60.0 AS actual,
           coalesce(sum(s.sent_back_count), 0)                                                AS sent_back
      FROM public.housekeeping_sessions s
     WHERE s.hotel_id = v_hotel
       AND s.service_day BETWEEN p_from AND p_to
     GROUP BY s.user_id
  ),
  breaks AS (
    SELECT b.user_id,
           sum(extract(epoch FROM (coalesce(b.ended_at, least(now(), b.started_at + interval '4 hours')) - b.started_at))) / 60.0 AS minutes
      FROM public.staff_breaks b
     WHERE b.hotel_id = v_hotel
       AND public.hotel_service_day(v_hotel, b.started_at) BETWEEN p_from AND p_to
     GROUP BY b.user_id
  ),
  people AS (
    SELECT coalesce(s.user_id, b.user_id) AS user_id, s.rooms, s.credit, s.actual, s.sent_back, b.minutes AS break_minutes
      FROM sessions s
      FULL JOIN breaks b ON b.user_id = s.user_id
  )
  SELECT u.id,
         u.full_name,
         u.avatar_url,
         coalesce(p.rooms, 0)::integer,
         coalesce(p.credit, 0)::integer,
         round(coalesce(p.actual, 0))::integer,
         (coalesce(p.credit, 0) - round(coalesce(p.actual, 0)))::integer,
         coalesce(p.sent_back, 0)::integer,
         round(coalesce(p.break_minutes, 0))::integer
    FROM people p
    JOIN public.users u ON u.id = p.user_id AND u.hotel_id = v_hotel
    LEFT JOIN public.job_titles j ON j.id = u.job_title_id
   WHERE (p_user_ids IS NULL OR cardinality(p_user_ids) = 0 OR u.id = ANY (p_user_ids))
     AND (p_department_id IS NULL OR coalesce(j.department_id, u.department_id) = p_department_id)
   ORDER BY coalesce(p.rooms, 0) DESC, u.full_name;
END;
$$;
REVOKE ALL ON FUNCTION public.report_hk_productivity(date, date, uuid[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_hk_productivity(date, date, uuid[], uuid) TO authenticated;

-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.report_turnaround(
  p_from date,
  p_to date,
  p_room_type_id uuid DEFAULT NULL,
  p_floor_id uuid DEFAULT NULL
)
RETURNS TABLE (
  room_id uuid,
  room_number text,
  room_type_id uuid,
  type text,
  floor_id uuid,
  floor text,
  avg_minutes_to_clean numeric,
  avg_minutes_to_inspect numeric,
  samples integer,
  inspect_samples integer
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
  SELECT r.id,
         r.room_number,
         r.room_type_id,
         coalesce(t.name, r.category),
         r.floor_id,
         f.name,
         round(avg(extract(epoch FROM (s.cleaned_at - s.started_at)) / 60.0)
           FILTER (WHERE s.started_at IS NOT NULL AND s.cleaned_at > s.started_at), 1),
         round(avg(extract(epoch FROM (s.inspected_at - s.cleaned_at)) / 60.0)
           FILTER (WHERE s.inspected_at > s.cleaned_at), 1),
         (count(*) FILTER (WHERE s.started_at IS NOT NULL AND s.cleaned_at > s.started_at))::integer,
         (count(*) FILTER (WHERE s.inspected_at > s.cleaned_at))::integer
    FROM public.housekeeping_sessions s
    JOIN public.rooms r ON r.id = s.room_id
    LEFT JOIN public.room_types t ON t.id = r.room_type_id
    LEFT JOIN public.floors f ON f.id = r.floor_id
   WHERE s.hotel_id = v_hotel
     AND s.service_day BETWEEN p_from AND p_to
     AND s.cleaned_at IS NOT NULL
     AND (p_room_type_id IS NULL OR r.room_type_id = p_room_type_id)
     AND (p_floor_id IS NULL OR r.floor_id = p_floor_id)
   GROUP BY r.id, r.room_number, r.room_type_id, t.name, r.category, r.floor_id, f.name
   ORDER BY 7 DESC NULLS LAST, r.room_number;
END;
$$;
REVOKE ALL ON FUNCTION public.report_turnaround(date, date, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_turnaround(date, date, uuid, uuid) TO authenticated;
