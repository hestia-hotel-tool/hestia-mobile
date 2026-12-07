-- Back office 5M.11: Full Access may assign engineering rooms and run the
-- engineering round for a technician, as an engineering lead can.
--
-- rooms.engineering.assign (20261118090000) went to engineering_lead only, so
-- a hotel's Full Access user (who plans housekeeping in the back office)
-- could not plan engineering. Decision 2026-12-05 (back office roadmap 5M):
-- grant it to full_access as well. Nothing else changes: assign_rooms,
-- room_department_action and the checklist RPCs already read this permission.

INSERT INTO public.role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM public.roles r
  JOIN public.permissions p ON p.name = 'rooms.engineering.assign'
 WHERE r.key = 'full_access'
ON CONFLICT DO NOTHING;
