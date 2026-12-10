-- "Cleaning started" reaches the supervisor at once (client, 2026-11-27: "Mei
-- sets In Progress → notification to HSK Supervisor comes through with MAJOR
-- DELAY").
--
-- It was sent by the minute job (process_room_service_timers →
-- _process_room_started_notices) only after the hotel's undo window
-- (hotel_housekeeping_settings.undo_start_seconds, 120 s) had passed — two to
-- three minutes after the tap, before push delivery. Now it goes out the
-- moment the room first turns In Progress, to the same person as before (who
-- assigned the room, when that is someone else), and the room is marked
-- notified so the job skips it. A resume from Paused is not a new start and
-- sends nothing, as before. The job stays as the backstop for any start that
-- did not pass through here.

BEGIN;

CREATE OR REPLACE FUNCTION public._rooms_started_notice_now()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_user uuid;
  v_by uuid;
  v_name text;
BEGIN
  IF NEW.house_keeping_status IS DISTINCT FROM 'InProgress'
     OR OLD.house_keeping_status IS NOT DISTINCT FROM 'InProgress'
     OR NEW.started_notified_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT a.user_id, a.assigned_by_id INTO v_user, v_by
    FROM public.room_assignments a
   WHERE a.room_id = NEW.id AND a.department_id = public._department_id('housekeeping')
   ORDER BY a.updated_at DESC NULLS LAST
   LIMIT 1;

  -- Only for a flagged and/or priority room (client rule, 2026-11-27 — see
  -- 20261127100000_room_notices_flagged_priority_only). Marked notified either
  -- way, so the job does not send it later.
  IF v_by IS NOT NULL AND v_by IS DISTINCT FROM v_user
     AND (coalesce(NEW.flagged, false) OR NEW.priority = 'high') THEN
    SELECT full_name INTO v_name FROM public.users WHERE id = v_user;
    PERFORM public._notify_user(v_by, NEW.hotel_id, 'room_started', 'Cleaning started',
      format('%s started cleaning Room %s.', coalesce(v_name, 'Someone'), NEW.room_number),
      jsonb_build_object('roomId', NEW.id));
  END IF;
  NEW.started_notified_at := now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public._rooms_started_notice_now() FROM PUBLIC, anon, authenticated;

-- After rooms_01_stamp_in_progress_start (which clears started_notified_at on a new start).
DROP TRIGGER IF EXISTS rooms_01b_started_notice_now ON public.rooms;
CREATE TRIGGER rooms_01b_started_notice_now
  BEFORE UPDATE OF house_keeping_status ON public.rooms
  FOR EACH ROW EXECUTE FUNCTION public._rooms_started_notice_now();

COMMIT;
