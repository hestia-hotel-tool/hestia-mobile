-- Back office Step 8.1 — platform: create a hotel, list hotels.
--
--   create_hotel(p_name, p_timezone) → uuid      platform admins only
--     The hotel row's own triggers already seed housekeeping settings, L&F
--     storage locations, VIP tiers and the checklists/reasons (20261208090000).
--     This adds what has no trigger: the AM / PM / Night shifts, two public
--     areas (Reception, Lobby), and the engineering checklist, copied from the
--     default hotel. No shift breaks: the existing hotels have none either.
--   platform_hotels() now also returns logo_url and counts active staff only.
--   platform_audit_log accepts 'create_hotel'.

BEGIN;

ALTER TABLE public.platform_audit_log DROP CONSTRAINT IF EXISTS platform_audit_log_action_check;
ALTER TABLE public.platform_audit_log ADD CONSTRAINT platform_audit_log_action_check
  CHECK (action = ANY (ARRAY['grant_platform_admin', 'revoke_platform_admin', 'switch_hotel', 'create_hotel']));

CREATE OR REPLACE FUNCTION public.create_hotel(p_name text, p_timezone text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_name    text := btrim(coalesce(p_name, ''));
  v_hotel   uuid;
  v_default uuid;
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only the Hestia team can add a hotel.' USING ERRCODE = '42501';
  END IF;
  -- CHECK hotels_name_length (20261019090000) and UNIQUE hotels_name_key.
  IF char_length(v_name) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION 'The hotel name must be 1 to 40 characters.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.hotels WHERE lower(name) = lower(v_name)) THEN
    RAISE EXCEPTION 'Another hotel already uses that name.' USING ERRCODE = '23505';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = p_timezone) THEN
    RAISE EXCEPTION 'Unknown time zone: %', p_timezone USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.hotels (name, timezone) VALUES (v_name, p_timezone) RETURNING id INTO v_hotel;

  -- The shifts every hotel starts with (edited in step 2 of the wizard, or on Shifts).
  INSERT INTO public.shifts (hotel_id, name, start_time, end_time)
  VALUES (v_hotel, 'AM', '06:00', '14:00'),
         (v_hotel, 'PM', '14:00', '22:00'),
         (v_hotel, 'Night', '22:00', '06:00');

  INSERT INTO public.public_areas (hotel_id, name, sort_order)
  VALUES (v_hotel, 'Reception', 1), (v_hotel, 'Lobby', 2);

  -- The engineering round's checklist: the default hotel's, as it stands.
  SELECT id INTO v_default FROM public.hotels WHERE is_default AND id <> v_hotel ORDER BY created_at LIMIT 1;
  IF v_default IS NOT NULL THEN
    INSERT INTO public.inspection_items (hotel_id, department_id, category, name, image_key, sort_order, active)
    SELECT v_hotel, department_id, category, name, image_key, sort_order, true
      FROM public.inspection_items
     WHERE hotel_id = v_default AND active;
  END IF;

  INSERT INTO public.platform_audit_log (actor_id, action, hotel_id, details)
  VALUES (auth.uid(), 'create_hotel', v_hotel, jsonb_build_object('name', v_name, 'timezone', p_timezone));

  RETURN v_hotel;
END;
$$;
REVOKE ALL ON FUNCTION public.create_hotel(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_hotel(text, text) TO authenticated;

-- The return type changes (logo_url), so drop first. Only the back office calls it.
DROP FUNCTION IF EXISTS public.platform_hotels();
CREATE FUNCTION public.platform_hotels()
RETURNS TABLE(id uuid, name text, timezone text, logo_url text, rooms integer, staff integer, created_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only the Hestia team can see every hotel.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT h.id, h.name, h.timezone, h.logo_url,
           (SELECT count(*)::int FROM public.rooms r WHERE r.hotel_id = h.id AND r.active),
           (SELECT count(*)::int FROM public.users u WHERE u.hotel_id = h.id AND u.active),
           h.created_at
      FROM public.hotels h
     ORDER BY h.name;
END;
$$;
REVOKE ALL ON FUNCTION public.platform_hotels() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_hotels() TO authenticated;

COMMIT;
