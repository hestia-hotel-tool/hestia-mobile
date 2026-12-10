-- Back office Step 10.17: a new hotel's currency and starter minibar list.
--
--   create_hotel(p_name, p_timezone, p_currency) → uuid
--     Replaces create_hotel(p_name, p_timezone). The wizard now asks for the
--     currency (hotels.currency, Step 10.16) and the hotel starts with the
--     default hotel's active minibar and laundry items. Prices carry over
--     only when both hotels use the same currency; otherwise they start at
--     0, which means "not billed" until the manager sets a price.
--
-- Everything else create_hotel seeds is unchanged.

DROP FUNCTION IF EXISTS public.create_hotel(text, text);

CREATE FUNCTION public.create_hotel(p_name text, p_timezone text, p_currency text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_name     text := btrim(coalesce(p_name, ''));
  v_hotel    uuid;
  v_default  uuid;
  v_currency text;
BEGIN
  IF NOT public.platform_can_create_hotels() THEN
    RAISE EXCEPTION 'Only Hestia team members who can create hotels can add one.' USING ERRCODE = '42501';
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
  IF p_currency IS NULL OR NOT (p_currency = ANY (public._hotel_currencies())) THEN
    RAISE EXCEPTION 'Unknown currency: %', coalesce(p_currency, 'none') USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.hotels (name, timezone, currency) VALUES (v_name, p_timezone, p_currency) RETURNING id INTO v_hotel;

  -- The shifts every hotel starts with (edited in step 2 of the wizard, or on Shifts).
  INSERT INTO public.shifts (hotel_id, name, start_time, end_time)
  VALUES (v_hotel, 'AM', '06:00', '14:00'),
         (v_hotel, 'PM', '14:00', '22:00'),
         (v_hotel, 'Night', '22:00', '06:00');

  INSERT INTO public.public_areas (hotel_id, name, sort_order)
  VALUES (v_hotel, 'Reception', 1), (v_hotel, 'Lobby', 2);

  SELECT id, currency INTO v_default, v_currency
    FROM public.hotels WHERE is_default AND id <> v_hotel ORDER BY created_at LIMIT 1;
  IF v_default IS NOT NULL THEN
    -- The engineering round's checklist: the default hotel's, as it stands.
    INSERT INTO public.inspection_items (hotel_id, department_id, category, name, image_key, sort_order, active)
    SELECT v_hotel, department_id, category, name, image_key, sort_order, true
      FROM public.inspection_items
     WHERE hotel_id = v_default AND active;

    -- The minibar and laundry list: the default hotel's active items, priced
    -- only when the currency is the same (billable follows unit_price > 0).
    INSERT INTO public.consumables (hotel_id, name, category, description, image_key, unit_price, billable, sort_order, active, par_level)
    SELECT v_hotel, c.name, c.category, c.description, c.image_key, x.price, x.price > 0,
           row_number() OVER (ORDER BY c.sort_order, c.name), true, c.par_level
      FROM public.consumables c
     CROSS JOIN LATERAL (SELECT CASE WHEN v_currency = p_currency THEN coalesce(c.unit_price, 0) ELSE 0 END AS price) x
     WHERE c.hotel_id = v_default AND c.active;
  END IF;

  INSERT INTO public.platform_audit_log (actor_id, action, hotel_id, details)
  VALUES (auth.uid(), 'create_hotel', v_hotel, jsonb_build_object('name', v_name, 'timezone', p_timezone, 'currency', p_currency));

  RETURN v_hotel;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_hotel(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_hotel(text, text, text) TO authenticated;
