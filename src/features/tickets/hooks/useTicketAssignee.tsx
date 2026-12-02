import React, { useCallback, useMemo, useState } from 'react';
import { Alert } from 'react-native';
import { useToast } from '@/contexts/ToastContext';
import ReassignModal from '@features/rooms/components/roomDetail/ReassignModal';
import { useAssigneeMenu, type AnchorRect } from '@/components/assignment/useAssigneeMenu';
import { updateTicketAssignee } from '../services/tickets';
import { useTicketAccess } from './useTicketAccess';
import type { TicketData } from '../types/tickets.types';

/** The roster tab to open on: the shift the day is in (before 15:00 is AM). */
const currentShift = (): 'AM' | 'PM' => (new Date().getHours() < 15 ? 'AM' : 'PM');

/**
 * A ticket card's person pill, in the app-wide Assign / Reassign / Unassign
 * workflow (client, 2026-11-28 — the same as Rooms and Engineering floors):
 *
 *   unassigned → the picker (ReassignModal, everyone in the ticket's
 *                department, AM / PM roster with On Shift / Shift End)
 *   assigned   → the shared menu (useAssigneeMenu): Reassign Ticket / Unassign,
 *                Unassign asked first, a toast after
 *
 * Only for those who may — the ticket's department leads, whoever raised it,
 * hotel-wide managers (ticketAccess); anyone else is told who can. The person
 * taken off is told by the server, with a chat message from whoever did it.
 *
 * Shared by the Tickets list and Room Detail → Tickets. `onChanged` reloads
 * the host's list after a change.
 */
export function useTicketAssignee(onChanged: () => void | Promise<void>) {
  const toast = useToast();
  const { canReassign } = useTicketAccess();
  const menu = useAssigneeMenu();
  const showMenu = menu.show;
  const [ticket, setTicket] = useState<TicketData | null>(null);
  const [shift, setShift] = useState<'AM' | 'PM'>('AM');

  const departmentId = ticket?.departmentId ?? null;
  const departmentName = ticket?.category?.trim() || 'the department';
  // Stable for the picker's load effect.
  const departmentScope = useMemo(
    () => (departmentId ? { id: departmentId, name: departmentName } : null),
    [departmentId, departmentName]
  );

  const openPicker = useCallback((target: TicketData) => {
    setShift(currentShift());
    setTicket(target);
  }, []);

  const assign = useCallback(
    async (target: TicketData, assignedToId: string) => {
      try {
        await updateTicketAssignee(target.id, assignedToId);
        await onChanged();
      } catch (e) {
        const message = (e as { message?: string } | null)?.message;
        toast.show(message || 'The ticket could not be updated.', {
          type: 'error',
          title: target.assignedToId ? 'Not reassigned' : 'Not assigned',
        });
      }
    },
    [onChanged, toast]
  );

  /**
   * The pill's handler for this ticket. Always set, so a tap on the pill never
   * falls through to the card (which opens the ticket — client, 2026-11-26).
   */
  const onAssigneePressFor = useCallback(
    (target: TicketData) => (anchor: AnchorRect | null) => {
      if (!canReassign(target)) {
        const dept = target.category?.trim();
        Alert.alert(
          'You can’t assign this ticket',
          dept
            ? `Only the heads of ${dept} or the person who raised it can assign it.`
            : 'Only the person who raised it or a manager can assign it.'
        );
        return;
      }
      if (!target.departmentId) return;
      if (!target.assignedToId) {
        openPicker(target);
        return;
      }
      showMenu({
        anchor,
        what: 'this ticket',
        assigneeName: target.assignedTo?.name ?? null,
        reassignLabel: 'Reassign Ticket',
        onReassign: () => openPicker(target),
        onUnassign: async () => {
          await updateTicketAssignee(target.id, null);
          await onChanged();
        },
      });
    },
    [canReassign, showMenu, onChanged, openPicker]
  );
  /** May this person assign it — the pill reads "Assign Ticket" rather than "Unassigned". */
  const canAssign = useCallback((target: TicketData) => canReassign(target), [canReassign]);

  const modal = (
    <>
      {menu.element}
      <ReassignModal
        visible={!!ticket}
        onClose={() => setTicket(null)}
        onStaffSelect={(id) => {
          const target = ticket;
          if (target) void assign(target, id);
        }}
        onAutoAssign={() => {}}
        showAutoAssign={false}
        currentAssignedStaffId={ticket?.assignedToId ?? undefined}
        title={ticket?.assignedToId ? 'Reassign Ticket' : 'Assign Ticket'}
        shift={shift}
        departmentScope={departmentScope}
      />
    </>
  );

  return { onAssigneePressFor, canAssign, modal };
}
