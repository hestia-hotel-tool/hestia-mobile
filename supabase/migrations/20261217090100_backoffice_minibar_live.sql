-- Back office Step 10.15: the Minibar and laundry page and a stay's Minibar
-- tab update live when a phone records a checklist or the desk settles a
-- charge. Reads stay as they were (the hotel's own rows, RLS).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (SELECT 1 FROM pg_publication_tables
                      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'consumptions') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.consumptions;
  END IF;
END $$;
