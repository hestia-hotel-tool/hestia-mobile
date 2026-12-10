-- Back office: the Hestia team reads the app's error reports (Step 10.8).
--
-- client_errors (20261021120000) is write-only for the app: each signed-in
-- user inserts their own reports and nobody can read them through the API.
-- The back office's App errors page (platform admins only) reads them through
-- this function instead of a SELECT policy, so hotel staff never see them.
--
--   platform_client_errors(p_since, p_hotel_id, p_limit)
--     newest first, with the hotel's and the person's names; reports since
--     p_since (default 30 days), one hotel or all, at most 1000 rows.

BEGIN;

CREATE OR REPLACE FUNCTION public.platform_client_errors(
  p_since    timestamptz DEFAULT NULL,
  p_hotel_id uuid        DEFAULT NULL,
  p_limit    integer     DEFAULT 500
) RETURNS TABLE (
  id          uuid,
  occurred_at timestamptz,
  created_at  timestamptz,
  message     text,
  stack       text,
  fatal       boolean,
  source      text,
  route       text,
  app_version text,
  platform    text,
  hotel_id    uuid,
  hotel_name  text,
  user_id     uuid,
  user_name   text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only the Hestia team can read app error reports.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT e.id, e.occurred_at, e.created_at, e.message, e.stack, e.fatal, e.source, e.route,
           e.app_version, e.platform, e.hotel_id, h.name, e.user_id, u.full_name
      FROM public.client_errors e
      LEFT JOIN public.hotels h ON h.id = e.hotel_id
      LEFT JOIN public.users  u ON u.id = e.user_id
     WHERE e.created_at >= coalesce(p_since, now() - interval '30 days')
       AND (p_hotel_id IS NULL OR e.hotel_id = p_hotel_id)
     ORDER BY e.created_at DESC
     LIMIT least(greatest(coalesce(p_limit, 500), 1), 1000);
END;
$$;
REVOKE ALL ON FUNCTION public.platform_client_errors(timestamptz, uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_client_errors(timestamptz, uuid, integer) TO authenticated;

COMMIT;
