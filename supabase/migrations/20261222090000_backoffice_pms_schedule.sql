-- Back office Step 10.20: the PMS syncs itself every 15 minutes (B22).
--
-- pg_cron runs _pms_schedule_tick() every 15 minutes. For each hotel with a
-- PMS, scheduled sync on and no sync in the last 14 minutes, it posts
-- {"hotel_id": …} to the back office (pg_net), which reads the PMS and calls
-- pms_sync_scheduled() with the service role. The URL and its shared secret
-- are in Vault (pms_sync_url, pms_sync_secret; docs/05-deploy.md); without
-- them the tick does nothing, as in development.
--
-- A scheduled sync acts as the person who connected the PMS: their hotel and
-- rights, checked as for Sync now. If they can't any more (they left the
-- hotel, lost a right), scheduled sync turns itself off and the log says why.
--
--   pms_connections.auto_sync     on by default
--   pms_sync_runs.trigger         manual | scheduled
--   pms_set_auto_sync(p_on)       settings.manage
--   pms_sync_scheduled(p_hotel, p_provider, p_items) → jsonb   service_role only
--   pms_sync_scheduled_failed(p_hotel, p_provider, p_error)    service_role only

ALTER TABLE public.pms_connections ADD COLUMN IF NOT EXISTS auto_sync boolean NOT NULL DEFAULT true;
ALTER TABLE public.pms_sync_runs ADD COLUMN IF NOT EXISTS trigger text NOT NULL DEFAULT 'manual'
  CHECK (trigger IN ('manual', 'scheduled'));

CREATE OR REPLACE FUNCTION public.pms_set_auto_sync(p_on boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only people who manage settings can change the PMS sync.' USING ERRCODE = '42501';
  END IF;
  UPDATE public.pms_connections SET auto_sync = coalesce(p_on, false) WHERE hotel_id = v_hotel AND auto_sync IS DISTINCT FROM coalesce(p_on, false);
  IF NOT FOUND THEN
    IF NOT EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = v_hotel) THEN
      RAISE EXCEPTION 'This hotel isn''t connected to a PMS.' USING ERRCODE = 'P0002';
    END IF;
    RETURN;
  END IF;
  INSERT INTO public.activity_logs (hotel_id, user_id, table_name, operation, action)
  VALUES (v_hotel, auth.uid(), 'pms_connections', 'UPDATE',
          CASE WHEN p_on THEN 'Turned on the PMS sync every 15 minutes' ELSE 'Turned off the PMS sync every 15 minutes' END);
END;
$$;

-- A scheduled run that couldn't go ahead: the log says why.
CREATE OR REPLACE FUNCTION public.pms_sync_scheduled_failed(p_hotel uuid, p_provider text, p_error text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_run uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.pms_connections WHERE hotel_id = p_hotel) THEN
    RAISE EXCEPTION 'This hotel isn''t connected to a PMS.' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.pms_sync_runs (hotel_id, provider, started_by, finished_at, status, error, trigger)
  VALUES (p_hotel, p_provider, NULL, clock_timestamp(), 'failed', left(coalesce(nullif(btrim(p_error), ''), 'Unknown error'), 500), 'scheduled')
  RETURNING id INTO v_run;
  RETURN v_run;
END;
$$;

CREATE OR REPLACE FUNCTION public.pms_sync_scheduled(p_hotel uuid, p_provider text, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_conn   public.pms_connections%ROWTYPE;
  v_result jsonb;
  v_name   text;
BEGIN
  SELECT * INTO v_conn FROM public.pms_connections WHERE hotel_id = p_hotel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This hotel isn''t connected to a PMS.' USING ERRCODE = 'P0002';
  END IF;
  IF NOT v_conn.auto_sync THEN
    RETURN jsonb_build_object('skipped', 'off');
  END IF;

  -- Act as the person who connected it, for this transaction only.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_conn.connected_by, 'role', 'authenticated')::text, true);
  IF v_conn.connected_by IS NULL
     OR public.auth_hotel_id() IS DISTINCT FROM p_hotel
     OR NOT public.auth_has_permission('settings.manage')
     OR NOT public.auth_has_permission('reservations.manage') THEN
    SELECT coalesce(full_name, 'The person who connected it') INTO v_name FROM public.users WHERE id = v_conn.connected_by;
    UPDATE public.pms_connections SET auto_sync = false WHERE hotel_id = p_hotel;
    PERFORM public.pms_sync_scheduled_failed(p_hotel, p_provider,
      coalesce(v_name, 'The person who connected the PMS') || ' can no longer sync this hotel, so syncing every 15 minutes is off. Sync now, or disconnect and connect again.');
    RETURN jsonb_build_object('skipped', 'connector');
  END IF;

  v_result := public.pms_sync(p_provider, p_items);
  UPDATE public.pms_sync_runs SET trigger = 'scheduled', started_by = NULL WHERE id = (v_result ->> 'run_id')::uuid;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.pms_set_auto_sync(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pms_set_auto_sync(boolean) TO authenticated;
REVOKE ALL ON FUNCTION public.pms_sync_scheduled(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.pms_sync_scheduled_failed(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pms_sync_scheduled(uuid, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.pms_sync_scheduled_failed(uuid, text, text) TO service_role;

-- Every 15 minutes: one request per hotel that is due.
CREATE OR REPLACE FUNCTION public._pms_schedule_tick()
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_url    text;
  v_secret text;
  v_hotel  uuid;
  v_n      int := 0;
BEGIN
  SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'pms_sync_url';
  SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'pms_sync_secret';
  IF v_url IS NULL OR v_secret IS NULL THEN
    RETURN 0;
  END IF;
  FOR v_hotel IN
    SELECT c.hotel_id FROM public.pms_connections c
     WHERE c.auto_sync
       AND NOT EXISTS (SELECT 1 FROM public.pms_sync_runs r
                        WHERE r.hotel_id = c.hotel_id AND r.started_at > now() - interval '14 minutes')
  LOOP
    PERFORM net.http_post(
      url := v_url,
      body := jsonb_build_object('hotel_id', v_hotel),
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_secret),
      timeout_milliseconds := 60000
    );
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public._pms_schedule_tick() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'pms-sync';
    PERFORM cron.schedule('pms-sync', '*/15 * * * *', 'SELECT public._pms_schedule_tick()');
  END IF;
END;
$$;
