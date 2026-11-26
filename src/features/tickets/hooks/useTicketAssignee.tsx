import React, { useCallback, useEffect, useState } from 'react';
import { Alert } from 'react-native';
import type { User } from '@/types';
import { useToast } from '@/contexts/ToastContext';
import TicketStaffSelectorModal from '../components/TicketStaffSelectorModal';
import { updateTicketAssignee } from '../services/tickets';
import { fetchAssignableTicketStaff } from '../services/ticketAccess';
import { useTicketAccess } from './useTicketAccess';
import type { TicketData } from '../types/tickets.types';

/**
 * A ticket card's person pill, as on Rooms (client, 2026-11-26): unassigned
 * opens the picker (the ticket's department, grouped On Shift / Shift End);
 * assigned offers Reassign or Unassign. Only for those who may — the ticket's
 * department leads, whoever raised it, hotel-wide managers (ticketAccess).
 *
 * Shared by the Tickets list and Room Detail → Tickets. `onChanged` reloads
 * the host's list after a change.
 */
export function useTicketAssignee(onChanged: () => void | Promise<void>) {
  const toast = useToast();
  const { canReassign } = useTicketAccess();
  const [ticket, setTicket] = useState<TicketData | null>(null);
  const [staff, setStaff] = useState<User[]>([]);
  const [loading, setLoading] = useState(false);

  const departmentId = ticket?.departmentId ?? null;
  useEffect(() => {
    if (!departmentId) return;
    let cancelled = false;
    setLoading(true);
    fetchAssignableTicketStaff(departmentId)
      .then((people) => {
        if (!cancelled) setStaff(people);
      })
      .catch((e) => {
        console.warn('[useTicketAssignee] Failed to load staff', departmentId, e);
        if (!cancelled) setStaff([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [departmentId]);

  const assign = useCallback(
    async (target: TicketData, assignedToId: string | null) => {
      try {
        await updateTicketAssignee(target.id, assignedToId);
        await onChanged();
      } catch (e) {
        const message = (e as { message?: string } | null)?.message;
        toast.show(message || 'The ticket could not be updated.', {
          type: 'error',
          title: assignedToId ? 'Not reassigned' : 'Not unassigned',
        });
      }
    },
    [onChanged, toast]
  );

  const press = useCallback(
    (target: TicketData) => {
      if (!target.departmentId) return;
      if (!target.assignedToId) {
        setTicket(target);
        return;
      }
      const who = target.assignedTo?.name ?? 'them';
      Alert.alert(target.title, `Assigned to ${who}.`, [
        { text: 'Reassign', onPress: () => setTicket(target) },
        { text: 'Unassign', style: 'destructive', onPress: () => void assign(target, null) },
        { text: 'Cancel', style: 'cancel' },
      ]);
    },
    [assign]
  );

  /**
   * The pill's handler for this ticket. Always set, so a tap on the pill never
   * falls through to the card (which opens the ticket — client, 2026-11-26):
   * someone who may not assign it is told who can.
   */
  const onAssigneePressFor = useCallback(
    (target: TicketData) => () => {
      if (canReassign(target)) {
        press(target);
        return;
      }
      const dept = target.category?.trim();
      Alert.alert(
        'You can’t assign this ticket',
        dept
          ? `Only the heads of ${dept} or the person who raised it can assign it.`
          : 'Only the person who raised it or a manager can assign it.'
      );
    },
    [canReassign, press]
  );
  /** May this person assign it — the pill reads "Assign Ticket" rather than "Unassigned". */
  const canAssign = useCallback((target: TicketData) => canReassign(target), [canReassign]);

  const modal = (
    <TicketStaffSelectorModal
      visible={!!ticket}
      onClose={() => setTicket(null)}
      onSelect={(ids) => {
        const target = ticket;
        if (target) void assign(target, ids.length > 0 ? ids[0] : null);
      }}
      staff={staff}
      selectedStaffIds={ticket?.assignedToId ? [ticket.assignedToId] : []}
      departmentName={ticket?.category ?? ''}
      loading={loading}
      assignableOnly
    />
  );

  return { onAssigneePressFor, canAssign, modal };
}
