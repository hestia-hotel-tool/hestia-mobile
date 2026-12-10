-- Notification settings per hotel (Step 10.13).
--
-- A hotel chooses, for each kind of task notification, how it reaches people:
--   push    in the app and as a phone alert (the default, as today)
--   in_app  in the app's list and badge only, no phone alert
--   off     not sent at all
-- Everything goes through _notify_user (chat messages and announcements are
-- written elsewhere and are not affected). Three kinds are always sent with a
-- phone alert: the guest welfare check, and being taken off a room or a ticket
-- (each comes with a chat message from whoever did it).
--
--   1. hotel_notification_settings (only rows that differ from push).
--   2. notifications.push: whether this row raises a phone alert;
--      _notifications_dispatch_push sends only those.
--   3. _notify_user reads the setting.
--   4. set_notification_delivery(p_type, p_delivery): settings.manage.
-- The mobile app needs no change: it reads notifications as before.

BEGIN;

-- The kinds a hotel may change, and the ones it may not.
CREATE OR REPLACE FUNCTION public._notification_types_configurable()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY[
    'room_assignment', 'room_pool',
    'room_started', 'room_paused', 'room_cleaned', 'room_inspected', 'room_rejected', 'room_status_override', 'room_overdue',
    'room_dnd', 'room_dnd_cleared', 'room_dnd_check', 'room_refused', 'room_service_resumed',
    'room_return_later', 'room_return_due', 'room_return_overdue', 'room_promise',
    'room_flagged', 'room_flag_updated', 'room_unflagged', 'room_priority',
    'ticket_assigned', 'ticket_created', 'ticket_tag', 'ticket_solved',
    'eng_room_started', 'eng_room_paused', 'eng_room_checked', 'eng_room_priority', 'checklist_submitted',
    'lost_found_registered'
  ]::text[];
$$;

CREATE OR REPLACE FUNCTION public._notification_types_always()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY['room_dnd_welfare', 'room_unassigned', 'ticket_unassigned']::text[];
$$;

-- 1. Settings -------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.hotel_notification_settings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id    uuid NOT NULL REFERENCES public.hotels (id) ON DELETE CASCADE,
  type        text NOT NULL,
  delivery    text NOT NULL CHECK (delivery IN ('in_app', 'off')),
  updated_by  uuid REFERENCES public.users (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hotel_id, type)
);
COMMENT ON TABLE public.hotel_notification_settings IS
  'How a hotel sends a kind of task notification when not the default (push): in_app (no phone alert) or off.';

ALTER TABLE public.hotel_notification_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Hotel users read notification settings" ON public.hotel_notification_settings;
CREATE POLICY "Hotel users read notification settings" ON public.hotel_notification_settings
  FOR SELECT TO authenticated USING (hotel_id = (SELECT public.auth_hotel_id()));
REVOKE ALL ON public.hotel_notification_settings FROM anon;
GRANT SELECT ON public.hotel_notification_settings TO authenticated;

DROP TRIGGER IF EXISTS hotel_notification_settings_audit_trg ON public.hotel_notification_settings;
CREATE TRIGGER hotel_notification_settings_audit_trg
  AFTER INSERT OR UPDATE OR DELETE ON public.hotel_notification_settings
  FOR EACH ROW EXECUTE FUNCTION public.audit_changes();

-- 2. Which rows raise a phone alert -----------------------------------------------

ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS push boolean NOT NULL DEFAULT true;
COMMENT ON COLUMN public.notifications.push IS 'Raise a phone alert (false: the hotel set this kind to in-app only).';

CREATE OR REPLACE FUNCTION public._notifications_dispatch_push()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_url text;
  v_secret text;
  v_ids jsonb;
BEGIN
  SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'push_dispatch_url';
  SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'push_dispatch_secret';
  IF v_url IS NULL OR v_secret IS NULL THEN
    RETURN NULL;
  END IF;

  -- In-app-only rows (hotel_notification_settings) raise no phone alert.
  SELECT jsonb_agg(id) INTO v_ids FROM new_rows WHERE push;
  IF v_ids IS NULL THEN
    RETURN NULL;
  END IF;

  PERFORM net.http_post(
    url := v_url,
    body := jsonb_build_object('ids', v_ids),
    headers := jsonb_build_object('content-type', 'application/json', 'x-push-secret', v_secret),
    timeout_milliseconds := 10000
  );
  RETURN NULL;
EXCEPTION WHEN others THEN
  RAISE WARNING '[push] dispatch failed: %', SQLERRM;
  RETURN NULL;
END;
$function$;

-- 3. _notify_user reads the hotel's setting ----------------------------------------

CREATE OR REPLACE FUNCTION public._notify_user(p_user_id uuid, p_hotel_id uuid, p_type text, p_title text, p_body text, p_data jsonb DEFAULT '{}'::jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_delivery text;
BEGIN
  IF p_user_id IS NULL OR p_hotel_id IS NULL THEN
    RETURN;
  END IF;
  IF p_user_id = auth.uid() THEN
    RETURN;
  END IF;
  IF NOT (p_type = ANY (public._notification_types_always())) THEN
    SELECT delivery INTO v_delivery FROM public.hotel_notification_settings
     WHERE hotel_id = p_hotel_id AND type = p_type;
  END IF;
  IF v_delivery = 'off' THEN
    RETURN;
  END IF;
  INSERT INTO public.notifications (user_id, hotel_id, type, title, body, data, push)
  VALUES (p_user_id, p_hotel_id, p_type, p_title, p_body, coalesce(p_data, '{}'::jsonb), v_delivery IS DISTINCT FROM 'in_app');
END;
$function$;

-- 4. Changing a setting ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_notification_delivery(p_type text, p_delivery text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hotel uuid := public.auth_hotel_id();
BEGIN
  IF v_hotel IS NULL OR NOT public.auth_has_permission('settings.manage') THEN
    RAISE EXCEPTION 'Only a manager who can change settings can change notifications.' USING ERRCODE = '42501';
  END IF;
  IF p_type = ANY (public._notification_types_always()) THEN
    RAISE EXCEPTION 'That notification is always sent.' USING ERRCODE = '22023';
  END IF;
  IF p_type IS NULL OR NOT (p_type = ANY (public._notification_types_configurable())) THEN
    RAISE EXCEPTION 'Unknown notification: %.', p_type USING ERRCODE = '22023';
  END IF;
  IF p_delivery IS NULL OR p_delivery NOT IN ('push', 'in_app', 'off') THEN
    RAISE EXCEPTION 'Choose phone and app, app only, or off.' USING ERRCODE = '22023';
  END IF;

  IF p_delivery = 'push' THEN
    DELETE FROM public.hotel_notification_settings WHERE hotel_id = v_hotel AND type = p_type;
  ELSE
    INSERT INTO public.hotel_notification_settings (hotel_id, type, delivery, updated_by)
    VALUES (v_hotel, p_type, p_delivery, auth.uid())
    ON CONFLICT (hotel_id, type) DO UPDATE
      SET delivery = EXCLUDED.delivery, updated_by = EXCLUDED.updated_by, updated_at = now()
      WHERE hotel_notification_settings.delivery IS DISTINCT FROM EXCLUDED.delivery;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.set_notification_delivery(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_notification_delivery(text, text) TO authenticated;

COMMIT;
