-- Supervisors hear about a room's status changes only when the room needs
-- watching (client rule, 2026-11-27: "notifications for In Progress, Return
-- Later, Refuse Service, DND should only be sent to Supervisor IF the room is
-- FLAGGED / PRIORITY / FLAGGED & PRIORITY").
--
-- "Needs watching" = rooms.flagged, or rooms.priority = 'high'.
--
--   room_started        (In Progress)     — 20261127090000 trigger + this job
--   room_return_later   (Return Later)
--   room_refused        (Refuse Service)
--   room_dnd            (Do Not Disturb)
--   room_service_resumed / room_dnd_cleared — the "it's over" follow-ups of
--                         the two above, held to the same rule so a supervisor
--                         never gets a "removed" for a sign they never heard of.
--
-- The room's attendant still gets these for any room (when someone else made
-- the change), as before — the rule is about supervisors only.
--
-- Unchanged: Paused and Promise time (other recipients), and the timed
-- escalations in process_room_service_timers — a DND check nobody is assigned
-- to, the DND welfare check and a missed Return Later. Those report a problem,
-- not a status change, and still reach supervisors for every room.

BEGIN;

-- Who hears of a room's status change: its supervisors and its attendant when
-- the room is flagged or priority; otherwise the attendant only (as before,
-- nobody is told of their own action).
CREATE OR REPLACE FUNCTION public._notify_room_status(p_room_id uuid, p_hotel_id uuid, p_type text, p_title text, p_body text, p_data jsonb, p_watch boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_attendant uuid;
BEGIN
  IF p_watch THEN
    PERFORM public._notify_room_supervisors(p_room_id, p_hotel_id, p_type, p_title, p_body, p_data, true);
    RETURN;
  END IF;
  v_attendant := (public._current_room_assignment(p_room_id)).user_id;
  IF v_attendant IS NOT NULL THEN
    PERFORM public._notify_user(v_attendant, p_hotel_id, p_type, p_title, p_body, p_data);
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public._notify_room_status(uuid, uuid, text, text, text, jsonb, boolean) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public._rooms_notify_activity()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  ra public.room_assignments := public._current_room_assignment(NEW.id);
  v_actor text;
  v_at text := public._hotel_local_time_label(NEW.hotel_id, now());
  v_data jsonb := jsonb_build_object('roomId', NEW.id);
  v_so_far integer := coalesce(NEW.cleaning_elapsed_seconds, 0);
  v_by text;
  v_span text;
  -- Supervisors are told of DND / Refused / Return Later only for these rooms;
  -- otherwise just the attendant (_notify_room_status).
  v_watch boolean := coalesce(NEW.flagged, false) OR NEW.priority = 'high';
BEGIN
  SELECT full_name INTO v_actor FROM public.users WHERE id = auth.uid();
  v_by := CASE WHEN v_actor IS NOT NULL THEN format(' (%s, %s)', v_actor, v_at) ELSE format(' (%s)', v_at) END;

  -- Do Not Disturb -------------------------------------------------------------
  IF NEW.dnd_at IS NOT NULL AND OLD.dnd_at IS NULL THEN
    PERFORM public._notify_room_status(NEW.id, NEW.hotel_id, 'room_dnd', 'Do Not Disturb',
      format('Room %s has a Do Not Disturb sign%s. Next check at %s.', NEW.room_number, v_by,
        public._hotel_local_time_label(NEW.hotel_id, NEW.dnd_next_check_at)),
      v_data || jsonb_build_object('nextCheckAt', NEW.dnd_next_check_at), v_watch);
  ELSIF OLD.dnd_at IS NOT NULL AND NEW.dnd_at IS NULL AND auth.uid() IS NOT NULL THEN
    v_span := public._minutes_label(greatest(60, extract(epoch FROM now() - OLD.dnd_at)::int));
    PERFORM public._notify_room_status(NEW.id, NEW.hotel_id, 'room_dnd_cleared', 'Do Not Disturb removed',
      format('Room %s: the Do Not Disturb sign is gone after %s%s%s.', NEW.room_number, v_span,
        CASE WHEN NEW.house_keeping_status = 'InProgress' THEN ' — cleaning has started' ELSE ' — ready to clean' END, v_by),
      v_data, v_watch);
  END IF;

  -- Refused Service (a DND refusal is announced as a DND, above) -----------------
  IF NEW.refuse_service_at IS NOT NULL AND OLD.refuse_service_at IS NULL AND NEW.dnd_at IS NULL THEN
    PERFORM public._notify_room_status(NEW.id, NEW.hotel_id, 'room_refused', 'Service refused',
      format('Room %s refused service%s%s.', NEW.room_number,
        CASE WHEN nullif(btrim(coalesce(NEW.refuse_service_reason, '')), '') IS NOT NULL
             THEN ' — ' || btrim(NEW.refuse_service_reason) ELSE '' END, v_by),
      v_data, v_watch);
  ELSIF OLD.refuse_service_at IS NOT NULL AND NEW.refuse_service_at IS NULL AND auth.uid() IS NOT NULL
        AND OLD.dnd_at IS NULL AND NEW.house_keeping_status NOT IN ('Cleaned', 'Inspected') THEN
    PERFORM public._notify_room_status(NEW.id, NEW.hotel_id, 'room_service_resumed', 'Service back on',
      format('Room %s: the guest now wants service%s%s.', NEW.room_number,
        CASE WHEN NEW.house_keeping_status = 'InProgress' THEN ' — cleaning has started' ELSE ' — ready to clean' END, v_by),
      v_data, v_watch);
  END IF;

  -- Return Later -----------------------------------------------------------------
  IF NEW.return_later_at IS NOT NULL AND NEW.return_later_at IS DISTINCT FROM OLD.return_later_at THEN
    PERFORM public._notify_room_status(NEW.id, NEW.hotel_id, 'room_return_later', 'Return later',
      format('Room %s: back at %s%s%s.', NEW.room_number,
        public._hotel_local_time_label(NEW.hotel_id, NEW.return_later_at),
        CASE WHEN nullif(btrim(coalesce(NEW.return_later_reason, '')), '') IS NOT NULL
             THEN ' — ' || btrim(NEW.return_later_reason) ELSE '' END, v_by),
      v_data || jsonb_build_object('returnLaterAt', NEW.return_later_at), v_watch);
  END IF;

  -- Pause (the attendant stepping away) — as before: the assigner and attendant.
  IF NEW.paused_at IS NOT NULL AND OLD.paused_at IS NULL AND ra.id IS NOT NULL
     AND coalesce(current_setting('hestia.handover', true), '') <> 'on' THEN
    PERFORM public._notify_user(ra.assigned_by_id, NEW.hotel_id, 'room_paused', 'Room Paused',
      format('%s paused Room %s', coalesce(v_actor, 'Someone'), NEW.room_number)
        || CASE WHEN v_so_far >= 60 THEN format(' after %s of cleaning.', public._minutes_label(v_so_far)) ELSE '.' END,
      v_data);
    IF ra.user_id IS DISTINCT FROM ra.assigned_by_id THEN
      PERFORM public._notify_user(ra.user_id, NEW.hotel_id, 'room_paused', 'Room Paused',
        format('%s paused Room %s.', coalesce(v_actor, 'Someone'), NEW.room_number), v_data);
    END IF;
  END IF;

  -- Promise time — as before: the attendant.
  IF NEW.promise_time_at IS NOT NULL AND NEW.promise_time_at IS DISTINCT FROM OLD.promise_time_at AND ra.id IS NOT NULL THEN
    PERFORM public._notify_user(ra.user_id, NEW.hotel_id, 'room_promise', 'Promise time',
      format('Room %s has been promised ready by %s.', NEW.room_number,
        public._hotel_local_time_label(NEW.hotel_id, NEW.promise_time_at)),
      jsonb_build_object('roomId', NEW.id, 'promiseTimeAt', NEW.promise_time_at));
  END IF;

  RETURN NEW;
END;
$function$;

-- The In Progress backstop job: same rule (the room is still marked notified,
-- so it is not picked up again every minute).
CREATE OR REPLACE FUNCTION public._process_room_started_notices()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r record;
  v_n integer := 0;
BEGIN
  FOR r IN
    SELECT ro.id, ro.hotel_id, ro.room_number, ro.flagged, ro.priority, ra.user_id, ra.assigned_by_id, u.full_name
      FROM public.rooms ro
      JOIN public.hotel_housekeeping_settings hs ON hs.hotel_id = ro.hotel_id
      LEFT JOIN LATERAL (
        SELECT * FROM public.room_assignments a WHERE a.room_id = ro.id AND a.department_id = public._department_id('housekeeping')
         ORDER BY a.updated_at DESC NULLS LAST LIMIT 1) ra ON true
      LEFT JOIN public.users u ON u.id = ra.user_id
     WHERE ro.house_keeping_status = 'InProgress'
       AND ro.in_progress_started_at IS NOT NULL
       AND ro.started_notified_at IS NULL
       AND ro.in_progress_started_at <= now() - make_interval(secs => hs.undo_start_seconds)
     FOR UPDATE OF ro SKIP LOCKED
  LOOP
    IF r.assigned_by_id IS NOT NULL AND r.assigned_by_id IS DISTINCT FROM r.user_id
       AND (coalesce(r.flagged, false) OR r.priority = 'high') THEN
      PERFORM public._notify_user(r.assigned_by_id, r.hotel_id, 'room_started', 'Cleaning started',
        format('%s started cleaning Room %s.', coalesce(r.full_name, 'Someone'), r.room_number),
        jsonb_build_object('roomId', r.id));
      v_n := v_n + 1;
    END IF;
    UPDATE public.rooms SET started_notified_at = now() WHERE id = r.id;
  END LOOP;
  RETURN v_n;
END;
$function$;

COMMIT;
