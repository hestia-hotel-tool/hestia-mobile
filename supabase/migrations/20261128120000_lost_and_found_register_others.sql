-- Lost & Found: only management registers items for other people (client,
-- 2026-11-28: "when a room attendant is registering an item they should ONLY
-- see themselves … RULE: the above rule extends to all NON-MANAGEMENT staff").
--
-- Until now the people on a new item (found by / registered by / stored by)
-- were fixed to the registrant only for those without lost_and_found.read_all
-- — housekeeping line staff. Front Office and Concierge agents, technicians,
-- F&B and In-Room Dining hold read_all (they answer guests about any item), so
-- they could still name anyone. Seeing every item and registering for someone
-- else are different rights; this separates them:
--
--   lost_and_found.read_all         unchanged — who sees every item
--   lost_and_found.register_others  NEW — who may name other people on an
--                                   item: management only (Full Access,
--                                   Senior Operations, Director of
--                                   Engineering, Director of IT)
--
-- Everyone else registers as themselves (the same three fields, all = them).
-- The department check for management stays as it was (20261026280000).

BEGIN;

INSERT INTO public.permissions (name, description)
VALUES ('lost_and_found.register_others', 'Register a lost & found item on someone else''s behalf (found by / stored by)')
ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description;

INSERT INTO public.role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM public.roles r JOIN public.permissions p ON p.name = 'lost_and_found.register_others'
 WHERE r.key IN ('full_access', 'ops_senior', 'engineering_lead', 'technical')
ON CONFLICT DO NOTHING;

DROP POLICY IF EXISTS "Hotel users can register lost_and_found" ON public.lost_and_found_items;
CREATE POLICY "Hotel users can register lost_and_found" ON public.lost_and_found_items
  FOR INSERT TO authenticated
  WITH CHECK (
    hotel_id = (SELECT public.auth_hotel_id())
    AND (
      -- Non-management: the item is theirs in every field.
      (
        NOT public.auth_has_permission('lost_and_found.register_others')
        AND coalesce(found_by_id, (SELECT auth.uid())) = (SELECT auth.uid())
        AND coalesce(registered_by_id, (SELECT auth.uid())) = (SELECT auth.uid())
        AND coalesce(stored_by_id, (SELECT auth.uid())) = (SELECT auth.uid())
      )
      OR
      -- Management: anyone, within the rule that already applied to them.
      (
        public.auth_has_permission('lost_and_found.register_others')
        AND (
          public.auth_tickets_hotel_wide()
          OR public.auth_department_id() IS DISTINCT FROM (SELECT d.id FROM public.departments d WHERE d.key = 'housekeeping')
          OR (
            public._user_in_department(found_by_id, public.auth_department_id())
            AND public._user_in_department(registered_by_id, public.auth_department_id())
            AND public._user_in_department(stored_by_id, public.auth_department_id())
          )
        )
      )
    )
  );

COMMIT;
