-- VIP room standards for V2–V5 (client, 2026-12-02: "get photos for V2 to
-- V5 standard — note that V5 is the normal guest"). Two photos per tab, stepping
-- down from V2 (near-V1 luxury) to V5 (a normal guest's room): free stock from
-- Unsplash under the Unsplash License (free to use, no attribution required),
-- uploaded to room-photos/<hotel>/vip-standards/v2..v5/. Stand-ins: Stella or
-- Henry can replace any of them in the app.
--
--   V2 bed       suite bed with runner and cushions; bed with a city view  (unsplash.com/photos/Yrxr3bsPdS0 , 7FweK4uGEX4)
--   V2 bathroom  freestanding bath and vanity; robes on hooks  (unsplash.com/photos/LbLSqPbnjRw , FHZaw-ubZJ0)
--   V2 minibar   champagne bucket and silverware; champagne, fruit and glasses  (unsplash.com/photos/ZTUk6hH7aYU , BNBxBNWupH0)
--   V2 extras    box of chocolates; macarons  (unsplash.com/photos/Fvmk6_Ryakg , WbZesfqwR-A)
--   V3 bed       upholstered headboard and white linen; crisp made bed  (unsplash.com/photos/AkqnZZR1oL4 , wItbwu49Wdc)
--   V3 bathroom  twin vessel sinks; toiletries in a woven tray  (unsplash.com/photos/HsYhKMQEFZE , 6O4n8TYtk2s)
--   V3 minibar   desk with snacks and drinks; stocked compact fridge  (unsplash.com/photos/xcuBlZgchLo , 3h7jbWXhpgM)
--   V3 extras    "Enjoy your stay" card; fruit bowl  (unsplash.com/photos/dJrnvVNGAoY , UkaxVVAgDaw)
--   V4 bed       made bed with pillows and lamp; room with folded towels on the bed  (unsplash.com/photos/1EL9yeKl6fY , 0R1GMsc2E7w)
--   V4 bathroom  clean sink and glasses; folded towels  (unsplash.com/photos/oFSch-wsJiw , COp-kDF4RWs)
--   V4 minibar   kettle and coffee corner; coffee maker with tea and sugar  (unsplash.com/photos/XJr8hG9weMQ , hV0pPY6Jifg)
--   V4 extras    towel animal on the bed; chocolates  (unsplash.com/photos/PxvOL2GVnoY , MUbR4H4UhAM)
--   V5 bed       simple made bed; standard room with bed runner  (unsplash.com/photos/g_omnIgVV2U , 6T3vtmK135w)
--   V5 bathroom  basin with dispensers; refillable toiletries  (unsplash.com/photos/qbqFBiXwp0I , FUKXEbDy05U)
--   V5 minibar   kettle, mugs and water; kettle, cup and water bottles  (unsplash.com/photos/jIVa2wGpIjg , eSHokQeI9-w)
--   V5 extras    amenity kits on a tray; rolled towels  (unsplash.com/photos/QrsWYUlz_tw , 0Qv4fUvlSrI)

BEGIN;

INSERT INTO public.vip_room_standards (hotel_id, tier, category, photo_url, sort_order, created_by_id)
SELECT '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8'::uuid, v.tier, v.category,
       'https://nkawubpnwkhzvwqkxhaz.supabase.co/storage/v1/object/public/room-photos/257e500a-5cd2-4424-a6d2-ef3d7e49ffe8/vip-standards/v' || v.tier || '/' || v.category || '-' || v.n || '.jpg',
       v.n, '3715a1eb-20cf-4bf1-885f-a7793b4e64fb'::uuid
  FROM (SELECT t AS tier, c AS category, n
          FROM generate_series(2, 5) AS t,
               unnest(ARRAY['bed', 'bathroom', 'minibar', 'extras']) AS c,
               generate_series(1, 2) AS n) v
 WHERE NOT EXISTS (
   SELECT 1 FROM public.vip_room_standards s
    WHERE s.hotel_id = '257e500a-5cd2-4424-a6d2-ef3d7e49ffe8' AND s.tier = v.tier AND s.category = v.category
 );

COMMIT;
