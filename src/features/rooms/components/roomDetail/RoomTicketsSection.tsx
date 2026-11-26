import React from 'react';
import { Alert, ScrollView, StyleSheet, View, Text, ActivityIndicator, TouchableOpacity, Platform } from 'react-native';
import { router, useFocusEffect, useNavigation, NativeStackNavigationProp } from 'expo-router';
import type { RootStackParamList } from '@/types/navigation';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, typography } from '@/theme';
import { scaleX } from '../../constants/roomDetailStyles';
import TicketCard from '@features/tickets/components/TicketCard';
import TicketDraftCard from '@features/tickets/components/TicketDraftCard';
import { useTicketDrafts, type TicketDraft } from '@features/tickets/store/ticketDrafts';
import { useAuth } from '@features/auth/hooks/useAuth';
import { useTicketAssignee } from '@features/tickets/hooks/useTicketAssignee';
import CreateTicketButton from '@features/tickets/components/CreateTicketButton';
import { getTicketsForRoom } from '@features/tickets/services/tickets';
import type { TicketData } from '@features/tickets/types/tickets.types';

interface RoomTicketsSectionProps {
  roomNumber: string;
  departmentName?: string;
  roomId?: string;
  onSubmit?: (ticketData: any) => void;
}

type StatusFilter = 'all' | 'open' | 'closed' | 'drafts';

const STATUS_CHIPS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'open', label: 'Open' },
  { key: 'closed', label: 'Closed' },
];

/**
 * Room Detail → Tickets — Figma 285:4037.
 *
 * Chips (All / Open / Closed / Drafts (n) — Drafts replaced the Department
 * filter, client 2026-11-26), then every ticket on the room as
 * a card, newest first; "Create Ticket" (bottom right) opens the ticket form
 * with this room already chosen, and comes back here after submitting.
 */
export default function RoomTicketsSection({ roomNumber, departmentName, roomId }: RoomTicketsSectionProps) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const [tickets, setTickets] = React.useState<TicketData[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('all');

  /* This room's unsent tickets, on this device (the Tickets list's Drafts, narrowed to the room). */
  const { session } = useAuth();
  const draftsUserId = session?.user?.id;
  const allDrafts = useTicketDrafts((st) => st.drafts);
  const loadDrafts = useTicketDrafts((st) => st.load);
  const removeDraft = useTicketDrafts((st) => st.remove);
  React.useEffect(() => {
    void loadDrafts(draftsUserId);
  }, [loadDrafts, draftsUserId]);
  const drafts = React.useMemo(() => allDrafts.filter((d) => !!roomId && d.roomId === roomId), [allDrafts, roomId]);

  const loadTickets = React.useCallback(async () => {
    if (!roomId) {
      setTickets([]);
      return;
    }
    setLoading(true);
    try {
      setTickets(await getTicketsForRoom(roomId));
    } finally {
      setLoading(false);
    }
  }, [roomId]);

  /* The person pill, as on the Tickets list: assign, reassign, unassign. */
  const { onAssigneePressFor, canAssign, modal: assigneeModal } = useTicketAssignee(loadTickets);

  // On open, and again on return from a ticket or the form.
  useFocusEffect(
    React.useCallback(() => {
      void loadTickets();
    }, [loadTickets])
  );

  const visible = React.useMemo(
    () =>
      tickets.filter((t) => {
        if (statusFilter === 'open' && t.status === 'done') return false;
        if (statusFilter === 'closed' && t.status !== 'done') return false;
        return true;
      }),
    [tickets, statusFilter]
  );

  const openDraft = (draft: TicketDraft) => {
    navigation.navigate('create-ticket-form/index', {
      roomId: draft.roomId,
      roomNumber: draft.roomNumber,
      isPublicArea: draft.isPublicArea,
      publicAreaName: draft.publicAreaName,
      draftId: draft.id,
      returnToRoom: true,
    });
  };

  const discardDraft = (draft: TicketDraft) => {
    Alert.alert('Discard draft?', draft.title.trim() ? `“${draft.title.trim()}” will be deleted.` : 'This draft will be deleted.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Discard', style: 'destructive', onPress: () => removeDraft(draft.id) },
    ]);
  };

  const openCreateTicket = () => {
    navigation.navigate('create-ticket-form/index', {
      roomId,
      roomNumber,
      departmentName,
      isPublicArea: false,
      returnToRoom: true,
    });
  };

  const emptyText =
    statusFilter === 'closed'
      ? 'No closed tickets for this room.'
      : statusFilter === 'open'
        ? 'No open tickets for this room.'
        : 'No tickets for this room yet.';

  return (
    <View style={styles.container}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: (120 + insets.bottom) * scaleX }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Chips — 4649:690…695 */}
        <View style={styles.chips}>
          {STATUS_CHIPS.map(({ key, label }) => {
            const active = statusFilter === key;
            return (
              <TouchableOpacity
                key={key}
                style={[styles.chip, active && styles.chipActive]}
                onPress={() => setStatusFilter(key)}
                activeOpacity={0.7}
                accessibilityRole="radio"
                accessibilityState={{ selected: active }}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]}>{label}</Text>
              </TouchableOpacity>
            );
          })}
          {/* Drafts (n): this room's unsent tickets. */}
          <TouchableOpacity
            style={[styles.chip, statusFilter === 'drafts' && styles.chipActive]}
            onPress={() => setStatusFilter('drafts')}
            activeOpacity={0.7}
            accessibilityRole="radio"
            accessibilityState={{ selected: statusFilter === 'drafts' }}
            accessibilityLabel={`Drafts, ${drafts.length}`}
          >
            <Text style={[styles.chipText, statusFilter === 'drafts' && styles.chipTextActive]}>
              Drafts <Text style={styles.chipCount}>{`(${drafts.length})`}</Text>
            </Text>
          </TouchableOpacity>
        </View>

        {statusFilter === 'drafts' ? (
          drafts.length === 0 ? (
            <View style={styles.empty}>
              <Text style={styles.emptyText}>No drafts for this room.</Text>
            </View>
          ) : (
            <View style={styles.list}>
              {drafts.map((draft) => (
                <TicketDraftCard key={draft.id} draft={draft} onPress={() => openDraft(draft)} onDiscard={() => discardDraft(draft)} />
              ))}
            </View>
          )
        ) : loading && tickets.length === 0 ? (
          <View style={styles.empty}>
            <ActivityIndicator size="small" color={colors.primary.main} />
          </View>
        ) : visible.length === 0 ? (
          <View style={styles.empty}>
            <Text style={styles.emptyText}>{emptyText}</Text>
          </View>
        ) : (
          <View style={styles.list}>
            {visible.map((ticket) => (
              <TicketCard
                key={ticket.id}
                ticket={ticket}
                onPress={() => router.push({ pathname: '/ticket/[id]', params: { id: ticket.id } })}
                onAssigneePress={onAssigneePressFor(ticket)}
                assigneeLocked={!canAssign(ticket)}
              />
            ))}
          </View>
        )}
      </ScrollView>

      {assigneeModal}

      {/* 710:138 — the AI "Create Ticket" pill, bottom right (26 in). */}
      <View style={[styles.createButton, { bottom: (24 + insets.bottom) * scaleX }]}>
        <CreateTicketButton onPress={openCreateTicket} scaleX={scaleX} />
      </View>
    </View>
  );
}

const androidText = Platform.select({ android: { includeFontPadding: false } as const, default: {} as const });

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background.primary,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
  },
  /* 23 under the tab rule; All at x=16; 12 between chips. */
  chips: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12 * scaleX,
    paddingTop: 23 * scaleX,
    paddingHorizontal: 16 * scaleX,
  },
  chip: {
    height: 44 * scaleX,
    minWidth: 57 * scaleX,
    paddingHorizontal: 18 * scaleX,
    borderRadius: 77 * scaleX,
    backgroundColor: '#eef2f7',
    justifyContent: 'center',
    alignItems: 'center',
  },
  chipActive: {
    height: 46 * scaleX,
    backgroundColor: '#5a759d',
  },
  chipText: {
    fontSize: 14 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    color: '#5a759d',
    ...androidText,
  },
  chipTextActive: {
    fontSize: 16 * scaleX,
    fontWeight: '700',
    color: '#ffffff',
  },
  /* "(2)" in Drafts — bold, as on the Tickets list. */
  chipCount: {
    fontWeight: '700',
  },
  /* Cards 409 wide (x=10), 20 under the chips. */
  list: {
    marginTop: 20 * scaleX,
    paddingHorizontal: 15.5 * scaleX,
    gap: 16 * scaleX,
  },
  empty: {
    marginTop: 20 * scaleX,
    marginHorizontal: 16 * scaleX,
    minHeight: 80 * scaleX,
    borderRadius: 10 * scaleX,
    borderWidth: 1,
    borderColor: '#e3e3e3',
    backgroundColor: '#f9fafc',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 16 * scaleX,
  },
  emptyText: {
    fontSize: 14 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    color: '#5a759d',
    textAlign: 'center',
    ...androidText,
  },
  createButton: {
    position: 'absolute',
    right: 26 * scaleX,
  },
});
