-- Taken off a ticket → told (client, 2026-11-28: "Felix can open the ENG
-- ticket, remove Tom's name and unassign that ticket — Tom is not getting
-- notified").
--
-- _tickets_notify only told the NEW assignee and returned early when the
-- ticket was left unassigned, so the person taken off heard nothing. Now,
-- whenever the assignee changes away from someone, that person gets
-- `ticket_unassigned`:
--   unassigned  "Felix Fuhrken unassigned you from the ticket Broken Shower (Room 201)."
--   reassigned  "Felix Fuhrken reassigned the ticket Broken Shower (Room 201) to Ivan Petrov."
-- (the same "<who> unassigned you from <what>" / "<who> reassigned <what> to
-- <whom>" wording as rooms — 20261128100000). A reassign's data carries
-- toUserId, for the chat message that follows (20261128100000).
-- The new assignee still gets `ticket_assigned` as before. Nobody is told of
-- their own action (_notify_user skips the actor).

BEGIN;

CREATE OR REPLACE FUNCTION public._tickets_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_room text;
  v_where text;
  v_actor text;
  v_new text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.assigned_to_id IS NOT DISTINCT FROM OLD.assigned_to_id THEN
    RETURN NEW;
  END IF;

  SELECT room_number INTO v_room FROM public.rooms WHERE id = NEW.room_id;
  v_where := CASE WHEN v_room IS NOT NULL THEN format(' (Room %s)', v_room) ELSE '' END;

  -- The person taken off it.
  IF TG_OP = 'UPDATE' AND OLD.assigned_to_id IS NOT NULL THEN
    SELECT full_name INTO v_actor FROM public.users WHERE id = auth.uid();
    IF NEW.assigned_to_id IS NULL THEN
      PERFORM public._notify_user(
        OLD.assigned_to_id, NEW.hotel_id, 'ticket_unassigned', 'Ticket unassigned',
        CASE WHEN v_actor IS NOT NULL
          THEN format('%s unassigned you from the ticket %s%s.', v_actor, NEW.title, v_where)
          ELSE format('You were unassigned from the ticket %s%s.', NEW.title, v_where)
        END,
        jsonb_build_object('ticketId', NEW.id, 'roomId', NEW.room_id));
    ELSE
      SELECT full_name INTO v_new FROM public.users WHERE id = NEW.assigned_to_id;
      PERFORM public._notify_user(
        OLD.assigned_to_id, NEW.hotel_id, 'ticket_unassigned', 'Ticket reassigned',
        format('%s reassigned the ticket %s%s to %s.', coalesce(v_actor, 'Someone'),
          NEW.title, v_where, coalesce(v_new, 'someone else')),
        jsonb_build_object('ticketId', NEW.id, 'roomId', NEW.room_id, 'toUserId', NEW.assigned_to_id));
    END IF;
  END IF;

  -- The person now on it (as before).
  IF NEW.assigned_to_id IS NOT NULL THEN
    PERFORM public._notify_user(
      NEW.assigned_to_id, NEW.hotel_id, 'ticket_assigned', 'Ticket assigned',
      format('You have been assigned a ticket: %s%s.', NEW.title, v_where),
      jsonb_build_object('ticketId', NEW.id, 'roomId', NEW.room_id));
  END IF;
  RETURN NEW;
END;
$function$;

COMMIT;
