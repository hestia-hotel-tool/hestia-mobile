-- Staff screen: who is signed in to the app (client, 2026-11-28: "all staff
-- ON SHIFT should be listed — staff logged in should display the green dot").
--
-- user_signed_in_app() (20261026200000: a live app session in the last 16
-- hours, not a browser or script) is not callable by the app. This answers it
-- for a list of people, only within the caller's own hotel, and returns just
-- the ids that are signed in — nothing about the sessions themselves.

BEGIN;

CREATE OR REPLACE FUNCTION public.staff_signed_in_ids(p_user_ids uuid[])
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT u.id
    FROM public.users u
   WHERE u.id = ANY (coalesce(p_user_ids, '{}'))
     AND u.hotel_id = public.auth_hotel_id()
     AND public.user_signed_in_app(u.id);
$$;
REVOKE ALL ON FUNCTION public.staff_signed_in_ids(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_signed_in_ids(uuid[]) TO authenticated;

COMMIT;
