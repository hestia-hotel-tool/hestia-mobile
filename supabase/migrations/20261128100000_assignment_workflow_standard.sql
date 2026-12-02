-- One Assign / Reassign / Unassign workflow across Rooms, Engineering and
-- Tickets (client, 2026-11-28: "standardise Assign / Reassign / Unassign …
-- go ahead, send a chat message in all modules").
--
-- The rule, everywhere:
--   assigned    the new person is told (unchanged: room_assignment, ticket_assigned)
--   unassigned  the person taken off is told who did it, and gets a chat
--               message from them
--   reassigned  the person taken off is told who did it and to whom, and gets
--               a chat message from them; the new person is told it is theirs
-- Wording: "<who> unassigned you from <what>." / "<who> reassigned <what> to
-- <whom>." A reassign's data carries toUserId (for the chat message).
--
-- What was missing or uneven before:
--   1. Engineering: reassigning a room told the technician taken off nothing
--      (_room_assignments_transfer handled housekeeping only).
--   2. assign_rooms() reassigns row by row and unassigns with one DELETE per
--      room, so a floor or a batch sent one notice — and one chat message —
--      per room. It now collects them and sends one per person.
--   3. A mid-clean handover told the attendant with a `room_assignment`
--      notice, which the chat-message trigger ignored. It is now
--      `room_unassigned` ("Room handed over"), so a message follows.
--   4. The chat message was rooms-only; tickets (20261128090000) get it too.
--   5. Bug: reassigning a room mid-clean within the same shift failed
--      ("ON CONFLICT DO UPDATE command cannot affect row a second time") — the
--      insert trigger edited the very row the upsert then updated. It now
--      leaves the same shift's row to the update trigger.
--
-- Unchanged on purpose: a housekeeping room already Cleaned/Inspected moves
-- without telling the attendant (their work is done); shift-end release (no
-- signed-in actor) sends notices but no chat message.

BEGIN;

-- 1. The "taken off" notice for rooms, one per person for any number of rooms.
--    p_to_user NULL = unassigned, else reassigned to that person.
CREATE OR REPLACE FUNCTION public._room_unassigned_notice(
  p_user_id uuid, p_hotel_id uuid, p_room_ids uuid[], p_shift_id uuid, p_to_user uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_actor text;
  v_to text;
  v_numbers text;
  v_n integer;
  v_what text;
  v_shift text;
  v_data jsonb;
BEGIN
  IF p_user_id IS NULL OR coalesce(array_length(p_room_ids, 1), 0) = 0 THEN
    RETURN;
  END IF;
  SELECT full_name INTO v_actor FROM public.users WHERE id = auth.uid();
  SELECT string_agg(room_number, ', ' ORDER BY room_number_sort, room_number), count(*)
    INTO v_numbers, v_n
    FROM public.rooms WHERE id = ANY (p_room_ids);
  IF coalesce(v_n, 0) = 0 THEN
    RETURN;
  END IF;
  v_what := CASE WHEN v_n = 1 THEN 'Room ' ELSE 'Rooms ' END || v_numbers;
  SELECT btrim(name) INTO v_shift FROM public.shifts WHERE id = p_shift_id;
  v_data := CASE WHEN v_n = 1 THEN jsonb_build_object('roomId', p_room_ids[1])
                 ELSE jsonb_build_object('roomIds', to_jsonb(p_room_ids)) END;

  IF p_to_user IS NULL THEN
    PERFORM public._notify_user(p_user_id, p_hotel_id, 'room_unassigned', 'Room unassigned',
      CASE WHEN v_actor IS NOT NULL
        THEN format('%s unassigned you from %s%s.', v_actor, v_what,
               CASE WHEN coalesce(v_shift, '') <> '' THEN format(' (%s shift)', v_shift) ELSE '' END)
        ELSE format('You were unassigned from %s%s.', v_what,
               CASE WHEN coalesce(v_shift, '') <> '' THEN format(' (%s shift)', v_shift) ELSE '' END)
      END,
      v_data);
  ELSE
    SELECT full_name INTO v_to FROM public.users WHERE id = p_to_user;
    PERFORM public._notify_user(p_user_id, p_hotel_id, 'room_unassigned', 'Room reassigned',
      format('%s reassigned %s to %s.', coalesce(v_actor, 'Someone'), v_what, coalesce(v_to, 'someone else')),
      v_data || jsonb_build_object('toUserId', p_to_user));
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._room_unassigned_notice(uuid, uuid, uuid[], uuid, uuid) FROM PUBLIC, anon, authenticated;

-- 2. Unassign (rows deleted in one statement): one notice per person, via the
--    helper. assign_rooms() sends its own (bulk), so it is skipped there.
CREATE OR REPLACE FUNCTION public._room_assignments_unassigned_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  g record;
BEGIN
  IF auth.uid() IS NULL OR current_setting('hestia.bulk_assign', true) = 'on' THEN
    RETURN NULL;
  END IF;
  FOR g IN
    SELECT o.user_id, o.hotel_id, array_agg(o.room_id) AS room_ids, min(o.shift_id::text)::uuid AS shift_id
      FROM old_rows o
     WHERE o.user_id IS NOT NULL
     GROUP BY o.user_id, o.hotel_id
  LOOP
    PERFORM public._room_unassigned_notice(g.user_id, g.hotel_id, g.room_ids, g.shift_id, NULL);
  END LOOP;
  RETURN NULL;
END;
$function$;

-- 3. Reassign (user_id changed on a row).
CREATE OR REPLACE FUNCTION public._room_assignments_transfer()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  ro public.rooms%ROWTYPE;
  v_state text;
  v_mins integer;
  v_new text;
  v_actor text;
  v_bulk boolean := current_setting('hestia.bulk_assign', true) = 'on';
BEGIN
  IF NEW.user_id IS NOT DISTINCT FROM OLD.user_id THEN
    RETURN NEW;
  END IF;
  -- Other departments (Engineering): no cleaning handover, but the person
  -- taken off is told (assign_rooms() groups its own).
  IF NEW.department_id IS DISTINCT FROM public._department_id('housekeeping') THEN
    IF NOT v_bulk AND OLD.user_id IS NOT NULL THEN
      PERFORM public._room_unassigned_notice(OLD.user_id, NEW.hotel_id, ARRAY[NEW.room_id], NEW.shift_id, NEW.user_id);
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO ro FROM public.rooms WHERE id = NEW.room_id FOR UPDATE;
  v_state := public._room_state(ro.house_keeping_status, ro.paused_at, ro.refuse_service_at, ro.refuse_service_reason, ro.return_later_at);

  IF v_state IN ('in_progress', 'paused') THEN
    -- Stop the clock on the old attendant's time; the new one resumes it.
    IF v_state = 'in_progress' THEN
      PERFORM set_config('hestia.room_action', 'on', true);
      PERFORM set_config('hestia.handover', 'on', true);
      UPDATE public.rooms SET paused_at = now() WHERE id = ro.id;
      PERFORM set_config('hestia.handover', '', true);
      SELECT * INTO ro FROM public.rooms WHERE id = NEW.room_id;
    END IF;
    v_mins := round(coalesce(ro.cleaning_elapsed_seconds, 0) / 60.0);
    NEW.work_status := 'paused';
    SELECT full_name INTO v_new FROM public.users WHERE id = NEW.user_id;
    INSERT INTO public.room_history (room_id, hotel_id, user_id, event_type, description)
    VALUES (ro.id, ro.hotel_id, auth.uid(), 'assignment',
      format('Handed over to %s after %s min of cleaning', coalesce(v_new, 'another attendant'), v_mins));
    -- Always its own notice (even in a batch): it carries the minutes kept.
    IF OLD.user_id IS NOT NULL THEN
      SELECT full_name INTO v_actor FROM public.users WHERE id = auth.uid();
      PERFORM public._notify_user(OLD.user_id, ro.hotel_id, 'room_unassigned', 'Room handed over',
        format('%s reassigned Room %s to %s. Your %s min on it are kept.', coalesce(v_actor, 'Someone'),
          ro.room_number, coalesce(v_new, 'another attendant'), v_mins),
        jsonb_build_object('roomId', ro.id, 'toUserId', NEW.user_id));
    END IF;
  ELSE
    -- Not started yet: tell the person it was taken from (assign_rooms()
    -- groups its own).
    IF NOT v_bulk AND OLD.user_id IS NOT NULL AND v_state NOT IN ('cleaned', 'inspected') THEN
      PERFORM public._room_unassigned_notice(OLD.user_id, ro.hotel_id, ARRAY[ro.id], NEW.shift_id, NEW.user_id);
    END IF;
    -- A new person starts fresh: no inherited progress.
    NEW.work_status := CASE WHEN v_state IN ('cleaned', 'inspected') THEN OLD.work_status ELSE NULL END;
    IF v_state NOT IN ('cleaned', 'inspected') THEN
      NEW.start_time := NULL;
      NEW.end_time := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

-- 3b. Handover when a new row is inserted for a room someone else is cleaning.
CREATE OR REPLACE FUNCTION public._room_assignments_transfer_on_insert()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  ro public.rooms%ROWTYPE;
  v_old_user uuid;
  v_mins integer;
  v_new text;
  v_actor text;
BEGIN
  -- Cleaning handover is housekeeping's; other departments' rows pass.
  IF NEW.department_id IS DISTINCT FROM public._department_id('housekeeping') THEN
    RETURN NEW;
  END IF;
  SELECT * INTO ro FROM public.rooms WHERE id = NEW.room_id FOR UPDATE;
  -- Only a room someone else is cleaning right now is handed over.
  IF ro.house_keeping_status IS DISTINCT FROM 'InProgress' OR ro.paused_at IS NOT NULL
     OR ro.refuse_service_at IS NOT NULL OR ro.return_later_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  SELECT ra.user_id INTO v_old_user FROM public.room_assignments ra
   WHERE ra.room_id = NEW.room_id AND ra.user_id IS DISTINCT FROM NEW.user_id
     AND ra.department_id = public._department_id('housekeeping')
     AND ra.work_status = 'in_progress'
     -- The same shift's row is the one this upsert updates: the update
     -- trigger (_room_assignments_transfer) hands that over. Touching it here
     -- made the upsert fail ("ON CONFLICT DO UPDATE command cannot affect row
     -- a second time") — a room could not be reassigned mid-clean.
     AND ra.shift_id IS DISTINCT FROM NEW.shift_id
   ORDER BY ra.updated_at DESC NULLS LAST LIMIT 1;
  IF v_old_user IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM set_config('hestia.room_action', 'on', true);
  PERFORM set_config('hestia.handover', 'on', true);
  UPDATE public.rooms SET paused_at = now() WHERE id = ro.id;
  PERFORM set_config('hestia.handover', '', true);
  UPDATE public.room_assignments SET work_status = 'paused'
   WHERE room_id = ro.id AND user_id = v_old_user AND department_id = public._department_id('housekeeping');
  SELECT * INTO ro FROM public.rooms WHERE id = NEW.room_id;
  NEW.work_status := 'paused';

  v_mins := round(coalesce(ro.cleaning_elapsed_seconds, 0) / 60.0);
  SELECT full_name INTO v_new FROM public.users WHERE id = NEW.user_id;
  SELECT full_name INTO v_actor FROM public.users WHERE id = auth.uid();
  INSERT INTO public.room_history (room_id, hotel_id, user_id, event_type, description)
  VALUES (ro.id, ro.hotel_id, auth.uid(), 'assignment',
    format('Handed over to %s after %s min of cleaning', coalesce(v_new, 'another attendant'), v_mins));
  PERFORM public._notify_user(v_old_user, ro.hotel_id, 'room_unassigned', 'Room handed over',
    format('%s reassigned Room %s to %s. Your %s min on it are kept.', coalesce(v_actor, 'Someone'),
      ro.room_number, coalesce(v_new, 'another attendant'), v_mins),
    jsonb_build_object('roomId', ro.id, 'toUserId', NEW.user_id));
  RETURN NEW;
END;
$function$;

-- 4. assign_rooms(): as before, plus one "taken off" notice per person for
--    the whole batch (handovers excepted — they send their own, above).
CREATE OR REPLACE FUNCTION public.assign_rooms(p_room_ids uuid[], p_user_id uuid, p_shift_id uuid, p_department text DEFAULT 'housekeeping'::text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_dept uuid;
  v_hk uuid := public._department_id('housekeeping');
  v_ids uuid[];
  v_room record;
  v_changed uuid[] := '{}';
  v_name text;
  v_active boolean;
  v_user_dept uuid;
  v_n int;
  v_old uuid;
  v_state text;
  v_taken_users uuid[] := '{}';
  v_taken_rooms uuid[] := '{}';
  g record;
BEGIN
  IF p_department NOT IN ('housekeeping', 'engineering') THEN
    RAISE EXCEPTION 'Rooms are assigned by Housekeeping or Engineering.' USING ERRCODE = '22023';
  END IF;
  v_dept := public._department_id(p_department);
  IF NOT public.auth_has_permission(public._assign_permission(v_dept)) THEN
    RAISE EXCEPTION 'Only supervisors can assign rooms.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.shifts WHERE id = p_shift_id AND hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'That shift was not found.' USING ERRCODE = 'P0002';
  END IF;
  SELECT array_agg(DISTINCT x) INTO v_ids FROM unnest(coalesce(p_room_ids, '{}')) x;
  v_n := coalesce(array_length(v_ids, 1), 0);
  IF v_n = 0 THEN
    RAISE EXCEPTION 'Pick at least one room.' USING ERRCODE = '22023';
  END IF;
  IF v_n > 500 THEN
    RAISE EXCEPTION 'Assign up to 500 rooms at a time.' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM public.rooms WHERE id = ANY (v_ids) AND hotel_id = v_hotel AND active) <> v_n THEN
    RAISE EXCEPTION 'Some of those rooms no longer exist or are inactive.' USING ERRCODE = 'P0002';
  END IF;
  IF p_user_id IS NOT NULL THEN
    SELECT u.full_name, u.active, jt.department_id INTO v_name, v_active, v_user_dept
      FROM public.users u
      LEFT JOIN public.job_titles jt ON jt.id = u.job_title_id
     WHERE u.id = p_user_id AND u.hotel_id = v_hotel;
    IF NOT FOUND OR p_user_id = ANY (public.platform_team_ids()) THEN
      RAISE EXCEPTION 'That person isn''t on this hotel''s staff.' USING ERRCODE = 'P0002';
    END IF;
    IF NOT v_active THEN
      RAISE EXCEPTION '%''s account is disabled.', v_name USING ERRCODE = 'P0001';
    END IF;
    -- A technician is someone in Engineering (housekeeping keeps its old rule).
    IF p_department = 'engineering' AND v_user_dept IS DISTINCT FROM v_dept THEN
      RAISE EXCEPTION '% isn''t in Engineering.', v_name USING ERRCODE = 'P0001';
    END IF;
  END IF;

  PERFORM set_config('hestia.bulk_assign', 'on', true);
  FOR v_room IN
    SELECT id, house_keeping_status, paused_at, refuse_service_at, refuse_service_reason, return_later_at
      FROM public.rooms WHERE id = ANY (v_ids) ORDER BY room_number_sort, room_number
  LOOP
    SELECT user_id INTO v_old FROM public.room_assignments
     WHERE room_id = v_room.id AND shift_id = p_shift_id AND department_id = v_dept;
    -- Whom this room is being taken from, for the grouped notice. Housekeeping
    -- skips a finished room (as before) and a handover (it sends its own).
    IF v_old IS NOT NULL AND v_old IS DISTINCT FROM p_user_id THEN
      v_state := CASE WHEN v_dept = v_hk THEN public._room_state(v_room.house_keeping_status, v_room.paused_at,
                   v_room.refuse_service_at, v_room.refuse_service_reason, v_room.return_later_at) END;
      IF v_state IS NULL
         OR (v_state NOT IN ('cleaned', 'inspected')
             AND (p_user_id IS NULL OR v_state NOT IN ('in_progress', 'paused'))) THEN
        v_taken_users := v_taken_users || v_old;
        v_taken_rooms := v_taken_rooms || v_room.id;
      END IF;
    END IF;

    IF p_user_id IS NULL THEN
      DELETE FROM public.room_assignments
       WHERE room_id = v_room.id AND shift_id = p_shift_id AND department_id = v_dept;
      IF FOUND THEN v_changed := v_changed || v_room.id; END IF;
    ELSIF NOT EXISTS (
      SELECT 1 FROM public.room_assignments
       WHERE room_id = v_room.id AND shift_id = p_shift_id AND department_id = v_dept AND user_id = p_user_id
    ) THEN
      INSERT INTO public.room_assignments (hotel_id, room_id, shift_id, user_id, department_id)
      VALUES (v_hotel, v_room.id, p_shift_id, p_user_id, v_dept)
      ON CONFLICT (room_id, shift_id, department_id) DO UPDATE SET user_id = EXCLUDED.user_id;
      v_changed := v_changed || v_room.id;
    END IF;
  END LOOP;
  PERFORM set_config('hestia.bulk_assign', '', true);

  IF p_user_id IS NOT NULL THEN
    PERFORM public._room_assignment_notice(p_user_id, v_hotel, v_changed, p_shift_id);
  END IF;
  -- One "unassigned" / "reassigned" notice per person taken off.
  FOR g IN
    SELECT u AS user_id, array_agg(r) AS room_ids
      FROM unnest(v_taken_users, v_taken_rooms) AS t(u, r)
     GROUP BY u
  LOOP
    PERFORM public._room_unassigned_notice(g.user_id, v_hotel, g.room_ids, p_shift_id, p_user_id);
  END LOOP;
  RETURN coalesce(array_length(v_changed, 1), 0);
END;
$function$;

-- 5. The chat message, for rooms and tickets: from whoever did it, in their
--    one-to-one chat with the person taken off (created if missing).
CREATE OR REPLACE FUNCTION public._notifications_unassigned_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_room_ids uuid[];
  v_numbers text;
  v_n integer;
  v_title text;
  v_room text;
  v_to text;
  v_what text;
  v_chat uuid;
BEGIN
  IF v_actor IS NULL OR v_actor = NEW.user_id THEN
    RETURN NULL;
  END IF;

  IF NEW.type = 'ticket_unassigned' THEN
    SELECT t.title, r.room_number INTO v_title, v_room
      FROM public.tickets t LEFT JOIN public.rooms r ON r.id = t.room_id
     WHERE t.id = (NEW.data->>'ticketId')::uuid;
    IF v_title IS NULL THEN
      RETURN NULL;
    END IF;
    v_what := format('The ticket "%s"%s is', v_title,
      CASE WHEN v_room IS NOT NULL THEN format(' (Room %s)', v_room) ELSE '' END);
  ELSE
    v_room_ids := CASE
      WHEN NEW.data ? 'roomIds' THEN ARRAY(SELECT jsonb_array_elements_text(NEW.data->'roomIds'))::uuid[]
      WHEN NEW.data ? 'roomId' THEN ARRAY[(NEW.data->>'roomId')::uuid]
      ELSE ARRAY[]::uuid[]
    END;
    SELECT string_agg(r.room_number, ', ' ORDER BY r.room_number_sort, r.room_number), count(*)
      INTO v_numbers, v_n
      FROM public.rooms r
     WHERE r.id = ANY (v_room_ids);
    IF coalesce(v_n, 0) = 0 THEN
      RETURN NULL;
    END IF;
    v_what := CASE WHEN v_n = 1 THEN format('Room %s is', v_numbers) ELSE format('Rooms %s are', v_numbers) END;
  END IF;

  IF NEW.data ? 'toUserId' THEN
    SELECT full_name INTO v_to FROM public.users WHERE id = (NEW.data->>'toUserId')::uuid;
  END IF;

  v_chat := public._direct_chat_between(v_actor, NEW.user_id, NEW.hotel_id);
  INSERT INTO public.messages (chat_id, sender_id, type, content, hotel_id)
  VALUES (
    v_chat, v_actor, 'text',
    format('%s no longer assigned to you%s.', v_what,
      CASE WHEN v_to IS NOT NULL
        THEN format(' — I have given %s to %s', CASE WHEN coalesce(v_n, 1) > 1 THEN 'them' ELSE 'it' END, v_to)
        ELSE '' END),
    NEW.hotel_id
  );
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public._notifications_unassigned_message() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS notifications_room_unassigned_message ON public.notifications;
DROP FUNCTION IF EXISTS public._notifications_room_unassigned_message();
DROP TRIGGER IF EXISTS notifications_unassigned_message ON public.notifications;
CREATE TRIGGER notifications_unassigned_message
  AFTER INSERT ON public.notifications
  FOR EACH ROW
  WHEN (NEW.type IN ('room_unassigned', 'ticket_unassigned'))
  EXECUTE FUNCTION public._notifications_unassigned_message();

COMMIT;
