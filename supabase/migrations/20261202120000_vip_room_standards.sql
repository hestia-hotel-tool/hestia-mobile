-- VIP room standards: how a room should look once cleaned, per VIP tier
-- (client, 2026-12-02, Figma 4566:1769 / 4873:147: the VIP popover becomes
-- "Room Standard" — Bed / Bathroom / Minibar / Extras, a grid of photos).
--
--   vip_room_standards   one row per photo: hotel, tier (V1–V5), category,
--                        the photo's public URL, order.
--   Read: everyone in the hotel. Add / remove: only the people the hotel
--   names in hotel_housekeeping_settings.vip_standards_editor_ids — here
--   Stella Kitou and Henry Tankeu ("photos are supposed to be uploaded only by
--   Henry, Stella"). Their uploads go to the existing public room-photos
--   bucket under their own folder, which its upload policy already allows.
--
-- V1 starts with the design's six bedroom photos (Bed). V2–V5 start empty:
-- the editors see Upload photo, everyone else is told to use the usual
-- standard they know.

BEGIN;

CREATE TABLE IF NOT EXISTS public.vip_room_standards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hotel_id uuid NOT NULL DEFAULT public.auth_hotel_id() REFERENCES public.hotels(id) ON DELETE CASCADE,
  tier smallint NOT NULL CHECK (tier BETWEEN 1 AND 5),
  category text NOT NULL CHECK (category IN ('bed', 'bathroom', 'minibar', 'extras')),
  photo_url text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_by_id uuid DEFAULT auth.uid() REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vip_room_standards_lookup
  ON public.vip_room_standards (hotel_id, tier, category, sort_order);

ALTER TABLE public.hotel_housekeeping_settings
  ADD COLUMN IF NOT EXISTS vip_standards_editor_ids uuid[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN public.hotel_housekeeping_settings.vip_standards_editor_ids IS
  'People who may add or remove VIP room-standard photos (vip_room_standards).';

-- May the signed-in person add or remove standard photos in their hotel?
CREATE OR REPLACE FUNCTION public.can_edit_vip_standards()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT coalesce(auth.uid() = ANY (h.vip_standards_editor_ids), false)
    FROM public.hotel_housekeeping_settings h
   WHERE h.hotel_id = public.auth_hotel_id();
$$;
REVOKE ALL ON FUNCTION public.can_edit_vip_standards() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_edit_vip_standards() TO authenticated;

ALTER TABLE public.vip_room_standards ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Hotel users read VIP standards" ON public.vip_room_standards;
CREATE POLICY "Hotel users read VIP standards" ON public.vip_room_standards
  FOR SELECT TO authenticated
  USING (hotel_id = (SELECT public.auth_hotel_id()));

DROP POLICY IF EXISTS "Editors add VIP standards" ON public.vip_room_standards;
CREATE POLICY "Editors add VIP standards" ON public.vip_room_standards
  FOR INSERT TO authenticated
  WITH CHECK (hotel_id = (SELECT public.auth_hotel_id()) AND (SELECT public.can_edit_vip_standards()));

DROP POLICY IF EXISTS "Editors remove VIP standards" ON public.vip_room_standards;
CREATE POLICY "Editors remove VIP standards" ON public.vip_room_standards
  FOR DELETE TO authenticated
  USING (hotel_id = (SELECT public.auth_hotel_id()) AND (SELECT public.can_edit_vip_standards()));

GRANT SELECT, INSERT, DELETE ON public.vip_room_standards TO authenticated;

-- This hotel: Stella Kitou and Henry Tankeu edit the standards.
UPDATE public.hotel_housekeeping_settings
   SET vip_standards_editor_ids = ARRAY[
     '3715a1eb-20cf-4bf1-885f-a7793b4e64fb'::uuid,  -- Stella Kitou
     '45eadd28-41b9-4074-846e-56f74ef99903'::uuid   -- Henry Tankeu
   ]
 WHERE hotel_id = '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8';

-- V1 → Bed: the design's six photos (uploaded to room-photos/<hotel>/vip-standards/v1/).
INSERT INTO public.vip_room_standards (hotel_id, tier, category, photo_url, sort_order, created_by_id)
SELECT '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8'::uuid, 1, 'bed',
       'https://nkawubpnwkhzvwqkxhaz.supabase.co/storage/v1/object/public/room-photos/257e500a-5cd2-4424-a6d2-ef3d7e49ffe8/vip-standards/v1/bed-' || n || '.png',
       n, '3715a1eb-20cf-4bf1-885f-a7793b4e64fb'::uuid
  FROM generate_series(1, 6) AS n
 WHERE NOT EXISTS (
   SELECT 1 FROM public.vip_room_standards
    WHERE hotel_id = '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8' AND tier = 1 AND category = 'bed'
 );

COMMIT;
