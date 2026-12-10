-- Back office Step 10.16: a currency per hotel (docs B18 in the back office repo).
--
-- Prices were plain numbers ("4.50") on phones and in the back office. Each
-- hotel now has a currency (ISO 4217 code, CHF by default: the hotels so far
-- are Swiss), set in Settings → Hotel profile, and shown with every amount:
-- "CHF 4.50". Only currencies with two decimals are offered, matching the
-- prices' numeric(10,2).
--
--   hotels.currency                      NOT NULL DEFAULT 'CHF'
--   set_hotel_currency(p_currency)       settings.manage
--   room_checklist()                     also returns 'currency' (phones)

BEGIN;

CREATE OR REPLACE FUNCTION public._hotel_currencies()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT ARRAY['AED', 'AUD', 'BRL', 'CAD', 'CHF', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD',
               'INR', 'MXN', 'NOK', 'NZD', 'PLN', 'SEK', 'SGD', 'THB', 'USD', 'ZAR'];
$$;

ALTER TABLE public.hotels ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'CHF';
ALTER TABLE public.hotels DROP CONSTRAINT IF EXISTS hotels_currency_check;
ALTER TABLE public.hotels ADD CONSTRAINT hotels_currency_check CHECK (currency = ANY (public._hotel_currencies()));

CREATE OR REPLACE FUNCTION public.set_hotel_currency(p_currency text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF auth.uid() IS NULL OR v_hotel IS NULL OR NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only a manager who can change settings can change the currency.' USING ERRCODE = '42501';
  END IF;
  IF p_currency IS NULL OR NOT (p_currency = ANY (public._hotel_currencies())) THEN
    RAISE EXCEPTION 'Choose a currency from the list.' USING ERRCODE = '22023';
  END IF;
  UPDATE public.hotels SET currency = p_currency WHERE id = v_hotel AND currency IS DISTINCT FROM p_currency;
END;
$$;
REVOKE ALL ON FUNCTION public.set_hotel_currency(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_hotel_currency(text) TO authenticated;

-- The Checklist tab: as before, plus the hotel's currency.
CREATE OR REPLACE FUNCTION public.room_checklist(p_room_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  r public.rooms%ROWTYPE;
  v_stay uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in.' USING ERRCODE = '42501';
  END IF;
  IF NOT public.auth_has_permission('rooms.checklist.view') THEN
    RAISE EXCEPTION 'You do not have access to the room checklist.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM public.rooms WHERE id = p_room_id AND hotel_id = public.auth_hotel_id();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Room not found.' USING ERRCODE = 'P0002';
  END IF;
  v_stay := public._room_current_stay(r.id);

  RETURN jsonb_build_object(
    'currency', (SELECT h.currency FROM public.hotels h WHERE h.id = r.hotel_id),
    'me', (SELECT jsonb_build_object('id', u.id, 'full_name', u.full_name, 'avatar_url', u.avatar_url)
             FROM public.users u WHERE u.id = v_uid),
    'stay', (
      SELECT jsonb_build_object(
        'reservation_id', res.id,
        'arrival_date', res.arrival_date,
        'departure_date', res.departure_date,
        'guest_name', (SELECT g.full_name FROM public.reservation_guests rg
                         JOIN public.guests g ON g.id = rg.guest_id
                        WHERE rg.reservation_id = res.id
                        ORDER BY rg.guest_order LIMIT 1))
        FROM public.reservations res WHERE res.id = v_stay),
    'items', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', c.id, 'name', c.name, 'category', c.category, 'description', c.description,
               'image_key', c.image_key, 'unit_price', c.unit_price, 'billable', c.billable,
               'par_level', c.par_level)
             ORDER BY c.category, c.sort_order, c.name)
        FROM public.consumables c
       WHERE c.hotel_id = r.hotel_id AND c.active), '[]'::jsonb),
    -- What was recorded this stay (or, with no guest, in the last day).
    'submissions', coalesce((
      SELECT jsonb_agg(s ORDER BY s->>'reported_at' DESC)
        FROM (
          SELECT jsonb_build_object(
                   'submission_id', coalesce(x.submission_id, x.id),
                   'reported_at', min(x.consumed_at),
                   'reported_by', jsonb_build_object('id', u.id, 'full_name', u.full_name, 'avatar_url', u.avatar_url),
                   'remarks', max(x.remarks),
                   'total', sum(x.total_amount),
                   'items', jsonb_agg(jsonb_build_object(
                              'consumable_id', x.consumable_id, 'name', c.name, 'category', c.category,
                              'image_key', c.image_key, 'quantity', x.quantity,
                              'unit_price', x.unit_price, 'total', x.total_amount)
                            ORDER BY c.category, c.sort_order)) AS s
            FROM public.consumptions x
            JOIN public.consumables c ON c.id = x.consumable_id
            LEFT JOIN public.users u ON u.id = x.reported_by_id
           WHERE x.room_id = r.id
             AND CASE WHEN v_stay IS NOT NULL THEN x.reservation_id = v_stay
                      ELSE x.reservation_id IS NULL AND x.consumed_at > now() - interval '1 day' END
           GROUP BY coalesce(x.submission_id, x.id), u.id, u.full_name, u.avatar_url
           ORDER BY min(x.consumed_at) DESC
           LIMIT 20
        ) sub(s)), '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.room_checklist(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.room_checklist(uuid) TO authenticated;

COMMIT;
