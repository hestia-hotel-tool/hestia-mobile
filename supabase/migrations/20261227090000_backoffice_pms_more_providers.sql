-- Back office: OPERA Cloud, SIHOT and Apaleo (B26).
--
-- Three more PMSs the back office reads, ready for the day each one's
-- credentials arrive. They connect with several credentials rather than one
-- token: the back office keeps them together in Vault as one JSON token, like
-- the test PMS's (B25). OPERA Cloud (its OHIP gateway) and SIHOT (its API) also
-- need the hotel's own address; Apaleo has one address for everyone.
--
--   pms_connections.provider   + opera, sihot, apaleo
--   pms_connect                accepts them; endpoint required for hestia_pms, opera, sihot
--   _pms_store_token           up to 2,000 characters (a JSON of credentials)
--
-- pms_sync, pms_set_access_token, pms_disconnect and the 15-minute sync work
-- for any provider already.

ALTER TABLE public.pms_connections DROP CONSTRAINT IF EXISTS pms_connections_provider_check;
ALTER TABLE public.pms_connections ADD CONSTRAINT pms_connections_provider_check
  CHECK (provider IN ('demo', 'mews', 'cloudbeds', 'hestia_pms', 'opera', 'sihot', 'apaleo'));

CREATE OR REPLACE FUNCTION public._pms_store_token(p_hotel uuid, p_token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_token  text := btrim(coalesce(p_token, ''));
  v_secret uuid;
BEGIN
  IF char_length(v_token) NOT BETWEEN 10 AND 2000 THEN
    RAISE EXCEPTION 'Enter the access token from the PMS.' USING ERRCODE = '22023';
  END IF;
  SELECT secret_id INTO v_secret FROM public.pms_connection_secrets WHERE hotel_id = p_hotel;
  IF v_secret IS NULL THEN
    v_secret := vault.create_secret(v_token, 'pms_access_token:' || p_hotel::text || ':' || gen_random_uuid()::text,
                                    'PMS access token of hotel ' || p_hotel::text);
    INSERT INTO public.pms_connection_secrets (hotel_id, secret_id) VALUES (p_hotel, v_secret);
  ELSE
    PERFORM vault.update_secret(v_secret, v_token);
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._pms_store_token(uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.pms_connect(p_provider text, p_property_name text, p_access_token text DEFAULT NULL, p_endpoint text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel    uuid := public.auth_hotel_id();
  v_name     text := btrim(coalesce(p_property_name, ''));
  v_endpoint text := nullif(rtrim(btrim(coalesce(p_endpoint, '')), '/'), '');
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can connect a PMS.' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('demo', 'mews', 'cloudbeds', 'hestia_pms', 'opera', 'sihot', 'apaleo') THEN
    RAISE EXCEPTION 'That PMS can''t be connected yet.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'The property name must be 1 to 80 characters.' USING ERRCODE = '22023';
  END IF;
  -- The PMSs whose address the hotel gives. The back office also refuses http
  -- in production; here only localhost may use it.
  IF p_provider IN ('hestia_pms', 'opera', 'sihot') THEN
    IF v_endpoint IS NULL OR char_length(v_endpoint) > 300
       OR v_endpoint !~ '^(https://[^/\s]+|http://(localhost|127\.0\.0\.1)(:\d+)?)(/[^\s]*)?$' THEN
      RAISE EXCEPTION 'The PMS address must start with https:// (http:// only for localhost).' USING ERRCODE = '22023';
    END IF;
  ELSE
    v_endpoint := NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'This hotel is already connected to a PMS. Disconnect it first.' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.pms_connections (hotel_id, provider, property_name, connected_by, endpoint)
  VALUES (v_hotel, p_provider, v_name, auth.uid(), v_endpoint);
  IF p_provider <> 'demo' THEN
    PERFORM public._pms_store_token(v_hotel, p_access_token);
  END IF;
  -- Never the token.
  INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action, new_data)
  VALUES (v_hotel, auth.uid(), 'pms_connections', 'INSERT', 'Connected the PMS (' || p_provider || ', ' || v_name || ')',
          jsonb_build_object('provider', p_provider, 'property_name', v_name));
END;
$$;
REVOKE ALL ON FUNCTION public.pms_connect(text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_connect(text, text, text, text) TO authenticated;
