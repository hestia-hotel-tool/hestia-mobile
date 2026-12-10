-- Planning future dates in the back office (Step 10.12).
--
-- room_assignments has no date: it is what each shift holds now, kept from
-- day to day (or released at shift end, by the hotel's policy). A plan is a
-- separate, dated list for one shift: which housekeeping attendant gets which
-- room on that day. It touches nothing until the shift starts on that date;
-- then it replaces the shift's housekeeping assignments, exactly as if a
-- supervisor had made them, and each attendant gets one "rooms assigned"
-- notice. The mobile app reads room_assignments as before and needs no change.
--
--   1. shift_plans (one per shift and date) and shift_plan_rooms.
--   2. plan_assign_rooms / plan_copy_current / plan_clear: supervisors
--      (rooms.reassign), for a shift that hasn't started yet, up to 28 days ahead.
--   3. _apply_shift_plan / _process_shift_plans, every minute (pg_cron).
--
-- At the shift start:
--   - a room someone is cleaning (In Progress, paused included) stays as it is;
--   - a planned person who was disabled or left the hotel is skipped (the room
--     is left unassigned);
--   - every other housekeeping assignment of the shift is replaced by the plan
--     (rooms not in the plan become unassigned). Who planned a room becomes its
--     assigned_by, so the shift-end "back in the pool" notice reaches them.
-- A plan whose shift start passed without it being applied (pg_cron down for
-- the whole window) is marked missed, never applied late. Plans are kept 30
-- days, then deleted.

BEGIN;

-- 1. Tables -----------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.shift_plans (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id    uuid NOT NULL REFERENCES public.hotels (id) ON DELETE CASCADE,
  shift_id    uuid NOT NULL REFERENCES public.shifts (id) ON DELETE CASCADE,
  plan_date   date NOT NULL,
  status      text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'applied', 'missed')),
  created_by  uuid REFERENCES public.users (id) ON DELETE SET NULL,
  updated_by  uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  applied_at  timestamptz,
  -- After applying: rooms assigned, and the rooms left as they were with why.
  applied_rooms integer,
  skipped     jsonb NOT NULL DEFAULT '[]'::jsonb,
  UNIQUE (shift_id, plan_date)
);
CREATE INDEX IF NOT EXISTS idx_shift_plans_hotel_date ON public.shift_plans (hotel_id, plan_date);
CREATE INDEX IF NOT EXISTS idx_shift_plans_pending ON public.shift_plans (plan_date) WHERE status = 'planned';

CREATE TABLE IF NOT EXISTS public.shift_plan_rooms (
  plan_id     uuid NOT NULL REFERENCES public.shift_plans (id) ON DELETE CASCADE,
  room_id     uuid NOT NULL REFERENCES public.rooms (id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  planned_by  uuid REFERENCES public.users (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plan_id, room_id)
);
CREATE INDEX IF NOT EXISTS idx_shift_plan_rooms_user ON public.shift_plan_rooms (user_id);

COMMENT ON TABLE public.shift_plans IS
  'A dated housekeeping plan for one shift. Applied at the shift start on plan_date: it replaces the shift''s housekeeping room_assignments.';
COMMENT ON TABLE public.shift_plan_rooms IS 'The rooms of a shift plan and who is planned on each.';

-- Read: supervisors of the hotel. Writes only through the functions below.
ALTER TABLE public.shift_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shift_plan_rooms ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Supervisors read shift plans" ON public.shift_plans;
CREATE POLICY "Supervisors read shift plans" ON public.shift_plans
  FOR SELECT TO authenticated
  USING (hotel_id = (SELECT public.auth_hotel_id()) AND (SELECT public.auth_has_permission('rooms.reassign')));

DROP POLICY IF EXISTS "Supervisors read shift plan rooms" ON public.shift_plan_rooms;
CREATE POLICY "Supervisors read shift plan rooms" ON public.shift_plan_rooms
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.shift_plans p
                  WHERE p.id = plan_id AND p.hotel_id = (SELECT public.auth_hotel_id()))
         AND (SELECT public.auth_has_permission('rooms.reassign')));

REVOKE ALL ON public.shift_plans, public.shift_plan_rooms FROM anon;
GRANT SELECT ON public.shift_plans, public.shift_plan_rooms TO authenticated;

-- Live updates for other supervisors' planners.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.shift_plans, public.shift_plan_rooms;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END $$;

-- 2. Supervisors' functions ---------------------------------------------------

-- The plan for a shift and date, checked and locked for a change; created if
-- p_create. NULL when there is none (and p_create is false).
CREATE OR REPLACE FUNCTION public._shift_plan_for_change(p_shift_id uuid, p_date date, p_create boolean)
RETURNS public.shift_plans
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_start time;
  v_local timestamp;
  v_plan public.shift_plans%ROWTYPE;
BEGIN
  IF NOT public.auth_has_permission('rooms.reassign') THEN
    RAISE EXCEPTION 'Only supervisors can plan rooms.' USING ERRCODE = '42501';
  END IF;
  SELECT start_time INTO v_start FROM public.shifts WHERE id = p_shift_id AND hotel_id = v_hotel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That shift was not found.' USING ERRCODE = 'P0002';
  END IF;
  v_local := public._hotel_local_now(v_hotel);
  IF p_date IS NULL OR p_date + v_start <= v_local THEN
    RAISE EXCEPTION 'That shift has already started. Change today''s assignments instead.' USING ERRCODE = '22023';
  END IF;
  IF p_date > v_local::date + 28 THEN
    RAISE EXCEPTION 'Plan up to 28 days ahead.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM public.shift_plans WHERE shift_id = p_shift_id AND plan_date = p_date FOR UPDATE;
  IF FOUND AND v_plan.status <> 'planned' THEN
    RAISE EXCEPTION 'That plan has already been used.' USING ERRCODE = '22023';
  END IF;
  IF NOT FOUND AND p_create THEN
    INSERT INTO public.shift_plans (hotel_id, shift_id, plan_date, created_by, updated_by)
    VALUES (v_hotel, p_shift_id, p_date, auth.uid(), auth.uid())
    ON CONFLICT (shift_id, plan_date) DO NOTHING;
    SELECT * INTO v_plan FROM public.shift_plans WHERE shift_id = p_shift_id AND plan_date = p_date FOR UPDATE;
  END IF;
  RETURN v_plan;
END;
$$;
REVOKE ALL ON FUNCTION public._shift_plan_for_change(uuid, date, boolean) FROM PUBLIC, anon, authenticated;

-- An empty plan is no plan: the shift keeps whatever it holds.
CREATE OR REPLACE FUNCTION public._shift_plan_tidy(p_plan uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.shift_plan_rooms WHERE plan_id = p_plan) THEN
    DELETE FROM public.shift_plans WHERE id = p_plan;
  ELSE
    UPDATE public.shift_plans SET updated_by = auth.uid(), updated_at = now() WHERE id = p_plan;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._shift_plan_tidy(uuid) FROM PUBLIC, anon, authenticated;

-- Plan rooms for someone on a shift and date (p_user_id NULL: take them out
-- of the plan). Returns how many rooms changed.
CREATE OR REPLACE FUNCTION public.plan_assign_rooms(p_shift_id uuid, p_date date, p_room_ids uuid[], p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_plan public.shift_plans%ROWTYPE;
  v_ids uuid[];
  v_n int;
  v_name text;
  v_active boolean;
  v_changed int;
BEGIN
  SELECT array_agg(DISTINCT x) INTO v_ids FROM unnest(coalesce(p_room_ids, '{}')) x;
  v_n := coalesce(array_length(v_ids, 1), 0);
  IF v_n = 0 THEN
    RAISE EXCEPTION 'Pick at least one room.' USING ERRCODE = '22023';
  END IF;
  IF v_n > 500 THEN
    RAISE EXCEPTION 'Plan up to 500 rooms at a time.' USING ERRCODE = '22023';
  END IF;
  v_plan := public._shift_plan_for_change(p_shift_id, p_date, p_user_id IS NOT NULL);
  IF (SELECT count(*) FROM public.rooms WHERE id = ANY (v_ids) AND hotel_id = v_hotel AND active) <> v_n THEN
    RAISE EXCEPTION 'Some of those rooms no longer exist or are inactive.' USING ERRCODE = 'P0002';
  END IF;

  IF p_user_id IS NULL THEN
    IF v_plan.id IS NULL THEN
      RETURN 0;
    END IF;
    DELETE FROM public.shift_plan_rooms WHERE plan_id = v_plan.id AND room_id = ANY (v_ids);
    GET DIAGNOSTICS v_changed = ROW_COUNT;
  ELSE
    SELECT u.full_name, u.active INTO v_name, v_active FROM public.users u
     WHERE u.id = p_user_id AND u.hotel_id = v_hotel;
    IF NOT FOUND OR p_user_id = ANY (public.platform_team_ids()) THEN
      RAISE EXCEPTION 'That person isn''t on this hotel''s staff.' USING ERRCODE = 'P0002';
    END IF;
    IF NOT v_active THEN
      RAISE EXCEPTION '%''s account is disabled.', v_name USING ERRCODE = 'P0001';
    END IF;
    INSERT INTO public.shift_plan_rooms (plan_id, room_id, user_id, planned_by)
    SELECT v_plan.id, r, p_user_id, auth.uid() FROM unnest(v_ids) r
    ON CONFLICT (plan_id, room_id) DO UPDATE
      SET user_id = EXCLUDED.user_id, planned_by = EXCLUDED.planned_by, updated_at = now()
      WHERE shift_plan_rooms.user_id IS DISTINCT FROM EXCLUDED.user_id;
    GET DIAGNOSTICS v_changed = ROW_COUNT;
  END IF;
  PERFORM public._shift_plan_tidy(v_plan.id);
  RETURN v_changed;
END;
$$;
REVOKE ALL ON FUNCTION public.plan_assign_rooms(uuid, date, uuid[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.plan_assign_rooms(uuid, date, uuid[], uuid) TO authenticated;

-- Start a plan from what the shift holds now (replacing the plan's rooms).
-- Disabled people are left out. Returns the number of rooms planned.
CREATE OR REPLACE FUNCTION public.plan_copy_current(p_shift_id uuid, p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_plan public.shift_plans%ROWTYPE;
  v_n int;
BEGIN
  v_plan := public._shift_plan_for_change(p_shift_id, p_date, true);
  DELETE FROM public.shift_plan_rooms WHERE plan_id = v_plan.id;
  INSERT INTO public.shift_plan_rooms (plan_id, room_id, user_id, planned_by)
  SELECT v_plan.id, ra.room_id, ra.user_id, auth.uid()
    FROM public.room_assignments ra
    JOIN public.rooms ro ON ro.id = ra.room_id AND ro.active
    JOIN public.users u ON u.id = ra.user_id AND u.active AND u.hotel_id = v_plan.hotel_id
   WHERE ra.shift_id = p_shift_id
     AND ra.department_id = public._department_id('housekeeping')
     AND ra.user_id IS NOT NULL
     AND NOT (ra.user_id = ANY (public.platform_team_ids()));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM public._shift_plan_tidy(v_plan.id);
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.plan_copy_current(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.plan_copy_current(uuid, date) TO authenticated;

-- Drop a plan: the shift keeps whatever it holds on that day.
CREATE OR REPLACE FUNCTION public.plan_clear(p_shift_id uuid, p_date date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_plan public.shift_plans%ROWTYPE;
BEGIN
  v_plan := public._shift_plan_for_change(p_shift_id, p_date, false);
  IF v_plan.id IS NOT NULL THEN
    DELETE FROM public.shift_plans WHERE id = v_plan.id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.plan_clear(uuid, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.plan_clear(uuid, date) TO authenticated;

-- 3. Applying plans -----------------------------------------------------------

CREATE OR REPLACE FUNCTION public._apply_shift_plan(p_plan uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_plan public.shift_plans%ROWTYPE;
  v_hk uuid := public._department_id('housekeeping');
  v_busy uuid[];
  v_skipped jsonb;
  v_n int;
  g record;
BEGIN
  SELECT * INTO v_plan FROM public.shift_plans WHERE id = p_plan AND status = 'planned' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  -- Rooms someone is cleaning right now stay with them.
  SELECT coalesce(array_agg(id), '{}') INTO v_busy
    FROM public.rooms WHERE hotel_id = v_plan.hotel_id AND house_keeping_status = 'InProgress';

  SELECT coalesce(jsonb_agg(jsonb_build_object('room_id', pr.room_id, 'user_id', pr.user_id,
           'reason', CASE WHEN pr.room_id = ANY (v_busy) THEN 'cleaning' ELSE 'unavailable' END)), '[]'::jsonb)
    INTO v_skipped
    FROM public.shift_plan_rooms pr
    LEFT JOIN public.users u ON u.id = pr.user_id
   WHERE pr.plan_id = p_plan
     AND (pr.room_id = ANY (v_busy) OR u.id IS NULL OR NOT u.active OR u.hotel_id IS DISTINCT FROM v_plan.hotel_id);

  -- One notice per person below, not one per room.
  PERFORM set_config('hestia.bulk_assign', 'on', true);
  DELETE FROM public.room_assignments
   WHERE shift_id = v_plan.shift_id AND department_id = v_hk AND NOT (room_id = ANY (v_busy));
  INSERT INTO public.room_assignments (hotel_id, room_id, shift_id, user_id, department_id, assigned_by_id)
  SELECT v_plan.hotel_id, pr.room_id, v_plan.shift_id, pr.user_id, v_hk, coalesce(pr.planned_by, v_plan.updated_by)
    FROM public.shift_plan_rooms pr
    JOIN public.users u ON u.id = pr.user_id AND u.active AND u.hotel_id = v_plan.hotel_id
    JOIN public.rooms ro ON ro.id = pr.room_id AND ro.active
   WHERE pr.plan_id = p_plan AND NOT (pr.room_id = ANY (v_busy))
  ON CONFLICT (room_id, shift_id, department_id) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('hestia.bulk_assign', '', true);

  FOR g IN
    SELECT ra.user_id, array_agg(ra.room_id) AS room_ids
      FROM public.room_assignments ra
      JOIN public.shift_plan_rooms pr ON pr.plan_id = p_plan AND pr.room_id = ra.room_id AND pr.user_id = ra.user_id
     WHERE ra.shift_id = v_plan.shift_id AND ra.department_id = v_hk AND NOT (ra.room_id = ANY (v_busy))
     GROUP BY ra.user_id
  LOOP
    PERFORM public._room_assignment_notice(g.user_id, v_plan.hotel_id, g.room_ids, v_plan.shift_id);
  END LOOP;

  UPDATE public.shift_plans
     SET status = 'applied', applied_at = now(), applied_rooms = v_n, skipped = v_skipped
   WHERE id = p_plan;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public._apply_shift_plan(uuid) FROM PUBLIC, anon, authenticated;

-- Every minute: apply the plans whose shift has started today (hotel time);
-- mark missed those whose day has passed; forget plans older than 30 days.
CREATE OR REPLACE FUNCTION public._process_shift_plans()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  p record;
  v_local timestamp;
  v_n integer := 0;
BEGIN
  FOR p IN
    SELECT sp.id, sp.hotel_id, sp.plan_date, sh.start_time
      FROM public.shift_plans sp
      JOIN public.shifts sh ON sh.id = sp.shift_id
     WHERE sp.status = 'planned' AND sp.plan_date <= current_date + 1
  LOOP
    v_local := public._hotel_local_now(p.hotel_id);
    IF p.plan_date < v_local::date THEN
      UPDATE public.shift_plans SET status = 'missed', applied_at = now() WHERE id = p.id AND status = 'planned';
    ELSIF p.plan_date = v_local::date AND v_local::time >= p.start_time THEN
      PERFORM public._apply_shift_plan(p.id);
      v_n := v_n + 1;
    END IF;
  END LOOP;
  DELETE FROM public.shift_plans WHERE plan_date < current_date - 30;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public._process_shift_plans() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'apply-shift-plans';
    PERFORM cron.schedule('apply-shift-plans', '* * * * *', 'SELECT public._process_shift_plans()');
  END IF;
END $$;

COMMIT;
