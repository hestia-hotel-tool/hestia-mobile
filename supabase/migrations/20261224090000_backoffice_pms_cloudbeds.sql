-- Back office Step 10.22: Cloudbeds (B24).
--
-- A Cloudbeds property connects with an API key its manager creates in
-- Cloudbeds (Apps & Marketplace → API Credentials, read scopes). It is kept
-- like the Mews access token: in Vault, read back only by the back office's
-- server with the service role. Nothing else changes: pms_set_access_token,
-- pms_disconnect and pms_sync already work for any provider with a token.
--
--   pms_connect(p_provider, p_property_name, p_access_token)
--                                   demo, or mews / cloudbeds with a token (22023 without)

CREATE OR REPLACE FUNCTION public.pms_connect(p_provider text, p_property_name text, p_access_token text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
  v_name  text := btrim(coalesce(p_property_name, ''));
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can connect a PMS.' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('demo', 'mews', 'cloudbeds') THEN
    RAISE EXCEPTION 'That PMS can''t be connected yet.' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_name) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'The property name must be 1 to 80 characters.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = v_hotel) THEN
    RAISE EXCEPTION 'This hotel is already connected to a PMS. Disconnect it first.' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.pms_connections (hotel_id, provider, property_name, connected_by)
  VALUES (v_hotel, p_provider, v_name, auth.uid());
  IF p_provider IN ('mews', 'cloudbeds') THEN
    PERFORM public._pms_store_token(v_hotel, p_access_token);
  END IF;
  -- Never the token.
  INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action, new_data)
  VALUES (v_hotel, auth.uid(), 'pms_connections', 'INSERT', 'Connected the PMS (' || p_provider || ', ' || v_name || ')',
          jsonb_build_object('provider', p_provider, 'property_name', v_name));
END;
$$;
