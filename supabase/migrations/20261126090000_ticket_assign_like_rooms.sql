-- Ticket assignment like Rooms (client, 2026-11-26: "this should work just
-- like rooms to assign people / tag them to a ticket and unassign, but it is
-- not working").
--
-- 1. Who can be picked: everyone active in the ticket's department, as the
--    room picker offers the whole roster. The 26 Oct rule (on shift right now
--    AND signed in to the app — 20261026200000) left Engineering with only
--    its Director to pick, so a technician could never be given a ticket.
--    ticket_assignable_staff now lists the whole department and says, per
--    person, whether they are on shift and signed in, so the picker can group
--    them and note who will not see it until they open the app.
-- 2. Who can assign / unassign: the ticket's department leads (as before) or
--    the person who raised it; hotel-wide managers as before.

BEGIN;

-- 1a. Assignable: an active account (the department check stays in the guard).
CREATE OR REPLACE FUNCTION public.ticket_assignable(p_user_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user_id AND u.active);
$$;

CREATE OR REPLACE FUNCTION public._tickets_assignee_available()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF auth.uid() IS NULL OR NEW.assigned_to_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.assigned_to_id IS NOT DISTINCT FROM OLD.assigned_to_id THEN
    RETURN NEW;
  END IF;
  IF NOT public.ticket_assignable(NEW.assigned_to_id) THEN
    RAISE EXCEPTION 'That account is not active. Assign someone else.' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

-- 1b. The picker's list: the whole department, with availability.
DROP FUNCTION IF EXISTS public.ticket_assignable_staff(uuid, boolean);
CREATE FUNCTION public.ticket_assignable_staff(p_department_id uuid, p_exclude_self boolean DEFAULT false)
RETURNS TABLE(id uuid, full_name text, avatar_url text, job_title text, department text, on_shift boolean, signed_in boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT u.id, u.full_name, u.avatar_url, jt.name, d.name,
         public.user_on_shift_now(u.id), public.user_signed_in_app(u.id)
    FROM public.users u
    JOIN public.job_titles jt ON jt.id = u.job_title_id
    JOIN public.departments d ON d.id = jt.department_id
   WHERE u.hotel_id = public.auth_hotel_id()
     AND jt.department_id = p_department_id
     AND u.active
     AND NOT (p_exclude_self AND u.id = auth.uid())
   ORDER BY public.user_on_shift_now(u.id) DESC, u.full_name;
$$;
REVOKE ALL ON FUNCTION public.ticket_assignable_staff(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ticket_assignable_staff(uuid, boolean) TO authenticated;

-- 2. Reassign: also the ticket's author.
CREATE OR REPLACE FUNCTION public._tickets_guard_edit()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid       uuid := auth.uid();
  v_hotelwide boolean;
  v_mine      uuid;
  v_dept_name text;
  v_rerouted  boolean := NEW.department_id IS DISTINCT FROM OLD.department_id;
BEGIN
  -- Server-side writes (no user) are trusted.
  IF v_uid IS NULL THEN
    RETURN NEW;
  END IF;

  v_hotelwide := public.auth_tickets_hotel_wide();
  v_mine := public.auth_department_id();
  SELECT name INTO v_dept_name FROM public.departments WHERE id = OLD.department_id;

  -- Resolve: the ticket's department only.
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT v_hotelwide THEN
    IF OLD.department_id IS NULL THEN
      IF NOT (v_uid = OLD.created_by_id OR public.auth_has_permission('tickets.manage')) THEN
        RAISE EXCEPTION 'Only the person who raised this ticket or a manager can change its status.'
          USING ERRCODE = '42501';
      END IF;
    ELSIF v_mine IS DISTINCT FROM OLD.department_id THEN
      RAISE EXCEPTION 'Only % can resolve this ticket.', coalesce(v_dept_name, 'its department')
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Reassign: the department's leads or the ticket's author, to someone in that department.
  -- Re-routing to another department (author or manager, checked below)
  -- carries its new assignee with it.
  IF NEW.assigned_to_id IS DISTINCT FROM OLD.assigned_to_id THEN
    IF NOT v_hotelwide AND NOT v_rerouted THEN
      IF OLD.department_id IS NULL THEN
        IF NOT (v_uid = OLD.created_by_id OR public.auth_has_permission('tickets.manage')) THEN
          RAISE EXCEPTION 'Only the person who raised this ticket or a manager can reassign it.'
            USING ERRCODE = '42501';
        END IF;
      -- The department's leads, or the person who raised it (client, 2026-11-26).
      ELSIF NOT ((public.auth_is_department_lead() AND v_mine = OLD.department_id) OR v_uid = OLD.created_by_id) THEN
        RAISE EXCEPTION 'Only the heads of % or the person who raised it can reassign this ticket.', coalesce(v_dept_name, 'its department')
          USING ERRCODE = '42501';
      END IF;
    END IF;
    IF NEW.assigned_to_id IS NOT NULL AND NEW.department_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.users u
        LEFT JOIN public.job_titles jt ON jt.id = u.job_title_id
       WHERE u.id = NEW.assigned_to_id
         AND coalesce(jt.department_id, u.department_id) = NEW.department_id
    ) THEN
      RAISE EXCEPTION 'A ticket can only be assigned to someone in its department.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- The ticket's own fields: its author or a manager (unchanged).
  IF v_uid = OLD.created_by_id OR public.auth_has_permission('tickets.manage') OR v_hotelwide THEN
    RETURN NEW;
  END IF;
  IF NEW.title IS DISTINCT FROM OLD.title
     OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.photo_urls IS DISTINCT FROM OLD.photo_urls
     OR NEW.room_id IS DISTINCT FROM OLD.room_id
     OR NEW.type IS DISTINCT FROM OLD.type
     OR v_rerouted
     OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id THEN
    RAISE EXCEPTION 'Only the person who raised this ticket or a manager can edit it.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

COMMIT;
