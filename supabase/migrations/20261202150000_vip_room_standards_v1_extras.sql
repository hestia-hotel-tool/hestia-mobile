-- V1 → Extras: three stand-in photos (client, 2026-12-02: "improvise any
-- three photos for Extras"), free stock from Unsplash under the Unsplash
-- License (free to use, no attribution required), uploaded to
-- room-photos/<hotel>/vip-standards/v1/. Stella or Henry can replace them in
-- the app.
--   1  welcome fruit platter and wine   engin akyurt      unsplash.com/photos/6ZS3L917CII
--   2  bathrobes ready in the wardrobe  Samuel Wibisono   unsplash.com/photos/lC0SPakhZwM
--   3  white orchids                    Susan Wilkinson   unsplash.com/photos/Gf10esu2sG0

BEGIN;

INSERT INTO public.vip_room_standards (hotel_id, tier, category, photo_url, sort_order, created_by_id)
SELECT '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8'::uuid, 1, 'extras',
       'https://nkawubpnwkhzvwqkxhaz.supabase.co/storage/v1/object/public/room-photos/257e500a-5cd2-4424-a6d2-ef3d7e49ffe8/vip-standards/v1/extras-' || n || '.jpg',
       n, '3715a1eb-20cf-4bf1-885f-a7793b4e64fb'::uuid
  FROM generate_series(1, 3) AS n
 WHERE NOT EXISTS (
   SELECT 1 FROM public.vip_room_standards
    WHERE hotel_id = '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8' AND tier = 1 AND category = 'extras'
 );

COMMIT;
