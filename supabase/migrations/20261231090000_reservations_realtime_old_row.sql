-- Hestia PMS, step 5: the app follows stays live.
--
-- reservations is in the realtime publication (20261015140000). The app's
-- room screens now listen to it; a stay moved from room A to room B must
-- reach the screens of room A too, which needs the row as it was. With
-- REPLICA IDENTITY FULL an UPDATE carries the full old row (a DELETE under
-- RLS still carries only the key; the app treats that as "may concern you").

ALTER TABLE public.reservations REPLICA IDENTITY FULL;
