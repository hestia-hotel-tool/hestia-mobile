-- Do Not Disturb is a refusal.
--
-- Recovered on 2026-12-09. This migration was applied to the dev project on
-- 2026-09-29 (schema_migrations 20260929000600, "dnd_is_a_refusal") but its
-- file never reached the repository, so a database built from the files
-- lacked it. The body below is the function as it runs on dev, byte for byte.
--
-- What it changes in _rooms_service_exceptions (20260929000400):
--   * An older app that writes rooms.dnd_at on its own is turned into a
--     refusal with the reason "Guest Has a Do Not Disturb Sign".
--   * DND tracking (dnd_at, check count, next check) now follows the
--     refusal's reason instead of being a separate state: a refusal whose
--     reason mentions "do not disturb" is DND; any other state clears it.

BEGIN;

CREATE OR REPLACE FUNCTION public._rooms_service_exceptions()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_recheck interval := make_interval(mins => coalesce(
    (SELECT dnd_recheck_minutes FROM hotels WHERE id = NEW.hotel_id), 60));
  v_refuse_set boolean;
  v_return_set boolean := NEW.return_later_at IS NOT NULL AND NEW.return_later_at IS DISTINCT FROM OLD.return_later_at;
  v_done boolean := NEW.house_keeping_status IN ('Cleaned', 'Inspected');
  v_started boolean := NEW.house_keeping_status = 'InProgress' AND OLD.house_keeping_status IS DISTINCT FROM 'InProgress';
  v_is_dnd boolean;
BEGIN
  -- An older app writes dnd_at on its own: that is a refusal with the DND reason.
  IF NEW.dnd_at IS NOT NULL AND OLD.dnd_at IS NULL AND NEW.refuse_service_at IS NULL THEN
    NEW.refuse_service_at := now();
    NEW.refuse_service_reason := 'Guest Has a Do Not Disturb Sign';
  END IF;
  v_refuse_set := NEW.refuse_service_at IS NOT NULL AND OLD.refuse_service_at IS NULL;

  -- Entering a state -------------------------------------------------------
  IF v_refuse_set OR v_return_set THEN
    IF v_done THEN
      RAISE EXCEPTION 'Room % is already %: nothing left to service today.', NEW.room_number, lower(NEW.house_keeping_status)
        USING ERRCODE = '22023';
    END IF;
    IF v_return_set AND NEW.return_later_at < now() - interval '2 minutes' THEN
      RAISE EXCEPTION 'The return time has already passed. Choose a later time.' USING ERRCODE = '22023';
    END IF;
    -- Nobody is cleaning a room they cannot get into.
    IF NEW.house_keeping_status = 'InProgress' THEN
      NEW.house_keeping_status := 'Dirty';
    END IF;
    NEW.paused_at := NULL;
    -- One state at a time: the one just set wins.
    IF v_refuse_set THEN
      NEW.return_later_at := NULL; NEW.return_later_reason := NULL;
    ELSE
      NEW.refuse_service_at := NULL; NEW.refuse_service_reason := NULL;
    END IF;
  ELSIF v_started OR v_done THEN
    -- Going in (or finishing) ends whatever was stopping service.
    NEW.refuse_service_at := NULL; NEW.refuse_service_reason := NULL;
    NEW.return_later_at := NULL; NEW.return_later_reason := NULL;
  END IF;

  -- Do Not Disturb tracking follows the refusal's reason ----------------------
  v_is_dnd := NEW.refuse_service_at IS NOT NULL AND NEW.refuse_service_reason ILIKE '%do not disturb%';
  IF v_is_dnd AND OLD.dnd_at IS NULL THEN
    -- The sign is found: the first check.
    NEW.dnd_at := now();
    NEW.dnd_checked_at := now();
    NEW.dnd_check_count := 1;
    NEW.dnd_next_check_at := now() + v_recheck;
    NEW.dnd_reminded_at := NULL;
    NEW.dnd_escalated_at := NULL;
  ELSIF v_is_dnd THEN
    -- Still DND. The first sighting's time stands; a new check time counts one more look.
    NEW.dnd_at := OLD.dnd_at;
    IF NEW.dnd_checked_at IS DISTINCT FROM OLD.dnd_checked_at THEN
      NEW.dnd_checked_at := now();
      NEW.dnd_check_count := OLD.dnd_check_count + 1;
      NEW.dnd_next_check_at := now() + v_recheck;
      NEW.dnd_reminded_at := NULL;
    END IF;
  ELSE
    NEW.dnd_at := NULL;
    NEW.dnd_checked_at := NULL;
    NEW.dnd_check_count := 0;
    NEW.dnd_next_check_at := NULL;
    NEW.dnd_reminded_at := NULL;
    NEW.dnd_escalated_at := NULL;
  END IF;

  IF NEW.return_later_at IS DISTINCT FROM OLD.return_later_at THEN
    NEW.return_later_reminded_at := NULL;
    NEW.return_later_escalated_at := NULL;
  END IF;

  -- Leaving a state without starting to clean: back to Dirty, ready to clean.
  IF NOT v_started AND NOT v_done AND NEW.house_keeping_status = 'InProgress'
     AND NEW.paused_at IS NULL
     AND ((OLD.refuse_service_at IS NOT NULL AND NEW.refuse_service_at IS NULL)
       OR (OLD.return_later_at IS NOT NULL AND NEW.return_later_at IS NULL)) THEN
    NEW.house_keeping_status := 'Dirty';
  END IF;

  RETURN NEW;
END;
$function$;

COMMIT;
