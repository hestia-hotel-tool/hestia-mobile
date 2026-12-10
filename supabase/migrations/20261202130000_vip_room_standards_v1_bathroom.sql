-- V1 → Bathroom: the four photos from the design (Figma 4873:1422, client
-- 2026-12-02), uploaded to room-photos/<hotel>/vip-standards/v1/. The design's
-- last two tiles are empty placeholders, not photos.
--   1  marble bathroom        2  vanity and shelves
--   3  towel swans on the bed 4  amenities drawer

BEGIN;

INSERT INTO public.vip_room_standards (hotel_id, tier, category, photo_url, sort_order, created_by_id)
SELECT '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8'::uuid, 1, 'bathroom',
       'https://nkawubpnwkhzvwqkxhaz.supabase.co/storage/v1/object/public/room-photos/257e500a-5cd2-4424-a6d2-ef3d7e49ffe8/vip-standards/v1/bathroom-' || n || '.jpg',
       n, '3715a1eb-20cf-4bf1-885f-a7793b4e64fb'::uuid
  FROM generate_series(1, 4) AS n
 WHERE NOT EXISTS (
   SELECT 1 FROM public.vip_room_standards
    WHERE hotel_id = '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8' AND tier = 1 AND category = 'bathroom'
 );

COMMIT;
