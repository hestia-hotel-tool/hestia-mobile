-- Every VIP standard photo carries a description (client, 2026-12-03: "for
-- each photo uploaded there should be a mandatory description, maybe how to
-- arrange the bed; when you open the photo its description appears below").
--
-- Required by the database, so a photo cannot be added without one. The photos
-- already there get a starter text written from what each photo shows; Stella
-- and Henry can reword any of them in Settings > VIP room standards, which
-- needs an UPDATE policy (there was none).

BEGIN;

ALTER TABLE public.vip_room_standards ADD COLUMN IF NOT EXISTS description text;

UPDATE public.vip_room_standards s
   SET description = v.description
  FROM (VALUES
  ('v1/bed-1.png', 'Smooth the quilted cover evenly and fold its edge at the foot. Stand the pillows against the headboard with the decorative cushions in front. Centre the bench at the foot of the bed.'),
  ('v1/bed-2.png', 'Line up the pillows against the headboard, then place the three cushions in front with the smallest in the middle. Pull the cover tight, with the top edge folded back straight. Both bedside lamps match and are on.'),
  ('v1/bed-3.png', 'Two patterned cushions stand side by side in front of the pillows. The cover hangs evenly on both sides with no creases. One lamp on each bedside table, shades straight.'),
  ('v1/bed-4.png', 'Red cushions at the back, the light cushion in front. Lay the dark throw across the foot of the bed and set the bench against it. Finish with fresh flowers on the side table.'),
  ('v1/bed-5.png', 'Two pink cushions centred in front of the pillows. Lay the dark throw across the foot of the bed, hanging evenly, with the bench centred behind it.'),
  ('v1/bed-6.png', 'One red cushion on each side and the light cushion in the middle. Lay the patterned throw over the lower half of the bed and centre the bench at the foot.'),
  ('v1/bathroom-1.jpg', 'Marble, mirrors and glass polished with no streaks or water marks. Keep the vanity clear except for the guest amenities.'),
  ('v1/bathroom-2.jpg', 'Towels folded and stacked neatly on the shelves, edges facing the same way. Toilet lid closed, mirror spotless and the stool in its place.'),
  ('v1/bathroom-3.jpg', 'Fold two bath towels into swans and place them facing each other in the centre of the bed, so their necks form a heart.'),
  ('v1/bathroom-4.jpg', 'Arrange the amenities in the drawer in neat rows, labels facing up. Replace anything opened or missing.'),
  ('v1/minibar-1.jpg', 'Bottles in straight rows with labels facing forward, snacks on the shelf below. Replace anything opened or missing.'),
  ('v1/minibar-2.jpg', 'Keep the minibar drawer tidy: boxes at the back, small items in front and the cards on top.'),
  ('v1/minibar-3.jpg', 'Fill every shelf, with labels facing forward: small bottles on top, cans and juices in the middle, wine at the bottom. Wipe the shelves and door.'),
  ('v1/minibar-4.jpg', 'Drinks in rows in the fridge and snacks in the drawer below, labels facing up. Coffee machine clean, with cups and capsules beside it.'),
  ('v1/extras-1.jpg', 'Place the fresh fruit platter on the table with the wine, clean glasses, plates, cutlery and folded napkins. Check that the fruit is ripe and unmarked.'),
  ('v1/extras-2.jpg', 'Hang two clean bathrobes in the wardrobe, facing the same way, belts tied and logo visible.'),
  ('v1/extras-3.jpg', 'Fresh white orchids in the room. Remove faded flowers and wipe any water marks. Check the guest''s notes for flower allergies first.'),
  ('v2/bed-1.jpg', 'White cover pulled tight with the runner across the foot of the bed. Pillows against the headboard with one cushion in front of each pair. Both bedside lamps on.'),
  ('v2/bed-2.jpg', 'Cover smooth with the top edge folded back, pillows standing against the headboard. Open the curtains so the guest sees the view.'),
  ('v2/bathroom-1.jpg', 'Bath clean and dry, taps polished. Hand towels hung straight at the vanity and the floor free of hair and water marks.'),
  ('v2/bathroom-2.jpg', 'Hang two clean bathrobes side by side, facing the same way, with belts tied.'),
  ('v2/minibar-1.jpg', 'Polish the silverware so there are no fingerprints. Set it on the tray with a folded white napkin.'),
  ('v2/minibar-2.jpg', 'Champagne on ice with a white napkin, two clean glasses, the fruit plate and the welcome card facing the guest.'),
  ('v2/extras-1.jpg', 'Place a selection of chocolates in the room, neatly spaced and unmarked.'),
  ('v2/extras-2.jpg', 'Place fresh macarons in the room, in mixed colours. Replace any that are cracked.'),
  ('v3/bed-1.jpg', 'White cover pulled tight and even on both sides. Two pairs of pillows against the headboard, openings facing away from the door. Both bedside lamps on.'),
  ('v3/bed-2.jpg', 'Cover smooth and even, pillows plumped and standing against the headboard. Reading light on.'),
  ('v3/bathroom-1.jpg', 'Both basins and taps dry and polished, mirrors free of streaks. Towels rolled on the shelf below.'),
  ('v3/bathroom-2.jpg', 'Set the toiletries on the tray with labels facing forward and the soaps in front. Use full, unopened items only.'),
  ('v3/minibar-1.jpg', 'Water, glasses and the snack basket together on the desk. Chair pushed in and the desk lamp on.'),
  ('v3/minibar-2.jpg', 'Cans and bottles in rows, labels facing forward. Wipe the shelves and place the price list on top.'),
  ('v3/extras-1.jpg', 'Leave the handwritten welcome card where the guest sees it on entering.'),
  ('v3/extras-2.jpg', 'Fill the bowl with fresh, washed fruit. Replace anything bruised.'),
  ('v4/bed-1.jpg', 'Pillows plumped and standing against the headboard, with the card resting on the front pillow. Sheets smooth.'),
  ('v4/bed-2.jpg', 'Cover smooth and even. Place the folded set at the foot of the bed, in the centre. Chairs tucked around the table.'),
  ('v4/bathroom-1.jpg', 'Basin and taps dry and polished. Two clean glasses on one side, folded towels on the other and the toiletries on the shelf.'),
  ('v4/bathroom-2.jpg', 'Stack the towels by size, the largest at the bottom, with the folded edge facing the guest.'),
  ('v4/minibar-1.jpg', 'Kettle and coffee machine on top, clean and dry. Cups on their saucers below, handles facing the same way.'),
  ('v4/minibar-2.jpg', 'Coffee machine clean, with the jug empty and dry. Refill the tray: coffee, tea, sugar and stirrers, labels facing forward.'),
  ('v4/extras-1.jpg', 'Fold a clean towel into an elephant and place it in the centre of the bed.'),
  ('v4/extras-2.jpg', 'Leave chocolates in their paper cups for the guest. Replace any that are marked or melted.'),
  ('v5/bed-1.jpg', 'Cover smooth and hanging evenly on both sides, pillows covered. Bedside table clean and clear.'),
  ('v5/bed-2.jpg', 'White cover pulled tight, with the runner across the foot of the bed. Pillows against the headboard with the cushion in front.'),
  ('v5/bathroom-1.jpg', 'Basin, taps and counter dry and polished. Tissues filled and clean glasses in place.'),
  ('v5/bathroom-2.jpg', 'Dispensers filled and wiped, all labels facing forward.'),
  ('v5/minibar-1.jpg', 'Kettle empty and dry, two clean mugs, two glasses and two bottles of water. Refill the tea, coffee and sugar.'),
  ('v5/minibar-2.jpg', 'Kettle empty and dry, with a clean cup and spoon and two sealed bottles of water beside it.'),
  ('v5/extras-1.jpg', 'Set the amenity kits on the tray in rows, logo facing up, with a clean towel beside it.'),
  ('v5/extras-2.jpg', 'Roll the towels tightly and stack them in a pyramid, loose ends facing down.')
  ) AS v(path, description)
 WHERE s.description IS NULL
   AND s.photo_url LIKE '%/vip-standards/' || v.path;

-- Anything uploaded from the app meanwhile.
UPDATE public.vip_room_standards
   SET description = 'Prepare it as shown in the photo.'
 WHERE description IS NULL;

ALTER TABLE public.vip_room_standards ALTER COLUMN description SET NOT NULL;
ALTER TABLE public.vip_room_standards DROP CONSTRAINT IF EXISTS vip_room_standards_description_check;
ALTER TABLE public.vip_room_standards ADD CONSTRAINT vip_room_standards_description_check
  CHECK (btrim(description) <> '' AND char_length(description) <= 500);

DROP POLICY IF EXISTS "Editors update VIP standards" ON public.vip_room_standards;
CREATE POLICY "Editors update VIP standards" ON public.vip_room_standards
  FOR UPDATE TO authenticated
  USING (hotel_id = (SELECT public.auth_hotel_id()) AND (SELECT public.can_edit_vip_standards()))
  WITH CHECK (hotel_id = (SELECT public.auth_hotel_id()) AND (SELECT public.can_edit_vip_standards()));
GRANT UPDATE ON public.vip_room_standards TO authenticated;

COMMIT;
