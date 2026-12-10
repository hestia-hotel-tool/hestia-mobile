import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  FlatList,
  StyleSheet,
  RefreshControl,
  TouchableOpacity,
  Text,
  Switch,
  ActivityIndicator,
  TextInput,
  ScrollView,
  Alert,
  Animated,
} from 'react-native';
import { router, useNavigation, useRoute, useFocusEffect , NativeStackNavigationProp } from 'expo-router';
import type { RootStackParamList } from '@/types/navigation';
import BottomTabBar from '@/components/layout/BottomTabBar';
import { LoadingOverlay } from '@/components/feedback/LoadingOverlay';
import TicketsHeader from '../components/TicketsHeader';
import TicketCard from '../components/TicketCard';
import TicketDraftCard from '../components/TicketDraftCard';
import DaySeparator from '@/components/ui/DaySeparator';
import { dayLabel, isSameCalendarDay } from '@/utils/calendarDays';
import EmptyTicketsState from '../components/EmptyTicketsState';
import type { TicketStatusAnchorLayout } from '../components/TicketCard';
import { useTicketDrafts, type TicketDraft } from '../store/ticketDrafts';
import { TicketTab, TicketData, TicketsScreenData, TicketStatus } from '../types/tickets.types';
import {
  getTicketsTopShift,
  TICKETS_SPACING,
  TICKETS_COLORS,
  TICKET_STATUS_POPOVER,
  scaleX,
} from '../constants/ticketsStyles';
import { dashboardService } from '@features/rooms/services/dashboard';
import { updateTicketStatus, updateTicketDueAt, updateTicketPriority } from '../services/tickets';
import { useTicketAssignee } from '../hooks/useTicketAssignee';
import { useAuth } from '@features/auth/hooks/useAuth';
import { useUser } from '@features/account/hooks/useUser';
import { typography } from '@/theme';
import {
  markAllTicketTagNotificationsRead,
  invalidateNotificationBadges,
} from '@/lib/inAppNotifications';
import { Icon, type IconName } from '@/components/Icon';
import { useToast } from '@/contexts/ToastContext';
import StatusPopover from '@features/rooms/components/StatusPopover';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAssistantScreen, type ScreenFact } from '@features/ai-agent/screenContext';
import { useTicketAccess } from '../hooks/useTicketAccess';
import { usePermissions, useTabBack } from '@/domain/rbac';
import { departmentIconName, sortDepartmentsByDisplayOrder } from '@/lib/departments';
import { ActiveFiltersBar } from '@/components/filters/ActiveFiltersBar';
import { FilterModalOverlay, RoomsFilterSheet } from '@/components/filters';

/**
 * Figma 667:3068 (4702:2175): All / Open / Closed / Drafts (n) as chips, the
 * filter glyph at the end. My Tickets (n) is back after All (user, 2026-11-28:
 * "Felix needs a My Tickets section for viewing his assigned tickets
 * clearly") — the open tickets assigned to you, counted. Home's ticket
 * counts open this list filtered to their department and status (route
 * params); the filter bar names that filter and clears it.
 */
const TICKET_TABS: readonly TicketTab[] = ['all', 'myTickets', 'open', 'closed', 'drafts'];
/** A tab from a route or a stored selection; an unknown one opens All. */
const asTicketTab = (tab: unknown): TicketTab | undefined =>
  typeof tab === 'string' && (TICKET_TABS as readonly string[]).includes(tab) ? (tab as TicketTab) : tab ? 'all' : undefined;
const TICKET_TAB_LABELS: Record<TicketTab, string> = {
  all: 'All',
  myTickets: 'My Tickets',
  open: 'Open',
  closed: 'Closed',
  drafts: 'Drafts',
};

/** Change Status popover — height for vertical clamping (expanded when Due time fields visible). Figma ~295 / ~472. */
/**
 * Card height in **design px** — `StatusPopover` scales it and only uses it to
 * decide whether to open below the pill or flip above, so an estimate is fine.
 * Collapsed is the frame's own panel (3129:1649, 396 x 283); expanded is not
 * drawn anywhere, so the old estimate stands.
 */
/** Figma 667-3068 node 1085:2963 / 667:3096 — the header band. */
const TICKETS_HEADER_HEIGHT = 133;
const STATUS_POPOVER_HEIGHT_COLLAPSED = 283;
const STATUS_POPOVER_HEIGHT_EXPANDED = 455;

/** Figma 3129:2033–2034 — Time / Date field boxes. */
const DUE_TIME_BOX_W = 134 * scaleX;
const DUE_DATE_BOX_W = 175 * scaleX;
const DUE_FIELDS_GAP = 37 * scaleX;


type StackNavigationProp = NativeStackNavigationProp<RootStackParamList>;

export default function TicketsScreen() {
  const stackNavigation = useNavigation<StackNavigationProp>();
  const route = useRoute();
  const { session } = useAuth();
  // The signed-in profile, loaded here as Rooms does (laundry opens on Tickets).
  const { user: userProfile } = useUser();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  // Resolve: the ticket's department. Reassign: its leads. (migration 20261026090000)
  const { canResolve } = useTicketAccess();
  const { departmentTicketsOnly, departmentId, inLaundry } = usePermissions();
  /** Header, tab row and scroll content all hang off absolute tops, so they move together. */
  const topShift = getTicketsTopShift(insets.top, scaleX);
  const [selectedTab, setSelectedTab] = useState<TicketTab>('all');
  /*
   * Filter (Figma 667:3068: the glyph at the end of the chip row — no search
   * field): a filter sheet (Department, Priority) and the "Filtered: … — Clear"
   * bar. `filters` is applied; the sheet edits `pending` until See Tickets.
   */
  type TicketFilters = { departments: string[]; priorities: string[] };
  const NO_FILTERS: TicketFilters = { departments: [], priorities: [] };
  const [filters, setFilters] = useState<TicketFilters>(NO_FILTERS);
  const [pending, setPending] = useState<TicketFilters>(NO_FILTERS);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterAnchor, setFilterAnchor] = useState<{ top: number; bottom: number } | null>(null);
  const chipsRowRef = React.useRef<View>(null);
  /*
   * How far the list has scrolled: the chips slide up to the header as it
   * scrolls (client, 2026-11-26), back down at the top.
   */
  const [scrollY] = useState(() => new Animated.Value(0));
  const onListScroll = React.useMemo(
    () => Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], { useNativeDriver: false }),
    [scrollY]
  );
  const [ticketsData, setTicketsData] = useState<TicketsScreenData | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusMenuTicket, setStatusMenuTicket] = useState<TicketData | null>(null);
  /**
   * Which status option is mid-flight, so the tapped one can show a spinner.
   *
   * A single `statusUpdating` boolean could only disable all four, which is why
   * a change felt like it needed several hard taps: the first tap fired, the
   * options went silently inert for the length of a network round trip, and
   * nothing on screen said so.
   */
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  /**
   * Any write in flight. Was its own `statusUpdating` state that nothing ever
   * set to true after the due-time handlers stopped doing so, which left the
   * Switch and the H/M/DD/MM fields permanently enabled mid-write.
   */
  const statusUpdating = pendingAction !== null;
  const [dueTimeEnabled, setDueTimeEnabled] = useState(false);
  const [dueHour, setDueHour] = useState('');
  const [dueMinute, setDueMinute] = useState('');
  const [dueDay, setDueDay] = useState('');
  const [dueMonth, setDueMonth] = useState('');
  const [statusAnchor, setStatusAnchor] = useState<TicketStatusAnchorLayout | null>(null);

  const dueYearDisplay = React.useMemo(() => new Date().getFullYear(), []);

  const applyDueFieldsFromDate = React.useCallback((d: Date) => {
    setDueHour(String(d.getHours()).padStart(2, '0'));
    setDueMinute(String(d.getMinutes()).padStart(2, '0'));
    setDueDay(String(d.getDate()).padStart(2, '0'));
    setDueMonth(String(d.getMonth() + 1).padStart(2, '0'));
  }, []);

  React.useEffect(() => {
    if (!statusMenuTicket) return;
    const iso = statusMenuTicket.dueAt;
    setDueTimeEnabled(!!iso);
    if (iso) {
      const d = new Date(iso);
      if (Number.isFinite(d.getTime())) {
        applyDueFieldsFromDate(d);
        return;
      }
    }
    setDueHour('');
    setDueMinute('');
    setDueDay('');
    setDueMonth('');
  }, [statusMenuTicket, applyDueFieldsFromDate]);

  const loadTickets = useCallback(async (overrideInitialTab?: TicketTab, opts?: { silent?: boolean }) => {
    const silent = opts?.silent === true;
    try {
      if (!silent) setLoading(true);
      const data = await dashboardService.getTicketsData();
      setTicketsData(data);
      // If we came here with an explicit initial tab (e.g. after creating a ticket),
      // prefer that over the stored/dashboard selection.
      const wanted = asTicketTab(overrideInitialTab) ?? asTicketTab(data.selectedTab);
      if (wanted) setSelectedTab(wanted);
    } catch (e) {
      console.warn('[TicketsScreen] Failed to load tickets', e);
      const fallbackTab = asTicketTab(overrideInitialTab) ?? 'all';
      setTicketsData({ selectedTab: fallbackTab, tickets: [] });
      setSelectedTab(fallbackTab);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);
  /* The person pill, as on Rooms: assign, reassign, unassign. */
  const { onAssigneePressFor, canAssign, modal: assigneeModal } = useTicketAssignee(() => loadTickets(selectedTab, { silent: true }));

  useEffect(() => {
    // The tab asked for on arrival (e.g. after creating a ticket), as the focus load does.
    loadTickets(((route as any).params as { initialTab?: TicketTab } | undefined)?.initialTab);
    // Mount only; later arrivals go through the focus effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadTickets]);
  const focusedOnce = React.useRef(false);

  // Refresh on return to the tab, and clear the tickets badge. This used to sit
  // alongside a dead `activeTab` resync that compared `route.name` against
  // 'Tickets' — a name the router never uses. The resync is gone; the refresh
  // is the part that was doing real work.
  useFocusEffect(
    React.useCallback(() => {
      const params = (route as any).params as { initialTab?: TicketTab } | undefined;
      // An explicit initialTab (e.g. after creating a ticket) wins over the
      // stored selection.
      // The first focus comes with the mount load above; only later returns reload.
      if (!focusedOnce.current) focusedOnce.current = true;
      else loadTickets(params?.initialTab, { silent: true });
      void markAllTicketTagNotificationsRead().then((n) => n && invalidateNotificationBadges());
    }, [route, loadTickets])
  );



  // Not a bare goBack(): for someone without Home that looped (useTabBack).
  const tabBack = useTabBack('Tickets');

  /*
   * Straight to location. This used to open `create-ticket/index`, a grid of the
   * eight departments, and only then reach the location screen. Figma 1085-2628
   * makes location the first and only step before the form, and the form already
   * owns a department strip — so the grid was asking for a choice that the form
   * then asked for again, and only the form's answer reached `createTicket`.
   */
  // Drafts (Gmail-style): this user's unsent tickets, on this device.
  const drafts = useTicketDrafts((st) => st.drafts);
  const loadDrafts = useTicketDrafts((st) => st.load);
  const removeDraft = useTicketDrafts((st) => st.remove);
  const draftsUserId = session?.user?.id;
  useEffect(() => {
    void loadDrafts(draftsUserId);
  }, [loadDrafts, draftsUserId]);

  const openDraft = (draft: TicketDraft) => {
    stackNavigation.navigate('create-ticket-form/index', {
      roomId: draft.roomId,
      roomNumber: draft.roomNumber,
      isPublicArea: draft.isPublicArea,
      publicAreaName: draft.publicAreaName,
      draftId: draft.id,
    });
  };

  const discardDraft = (draft: TicketDraft) => {
    Alert.alert('Discard draft?', draft.title.trim() ? `“${draft.title.trim()}” will be deleted.` : 'This draft will be deleted.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Discard', style: 'destructive', onPress: () => removeDraft(draft.id) },
    ]);
  };

  const handleCreatePress = () => {
    stackNavigation.navigate('select-ticket-location/index');
  };

  const handleTabChange = (tab: TicketTab) => {
    scrollY.setValue(0); // the new list starts at the top
    setSelectedTab(tab);
    // TODO: Filter tickets based on selected tab
  };

  const handleTicketPress = (ticket: TicketData) => {
    router.push({ pathname: '/ticket/[id]', params: { id: ticket.id } });
  };

  const handleStatusPress = (ticket: TicketData, anchor?: TicketStatusAnchorLayout) => {
    setStatusMenuTicket(ticket);
    setStatusAnchor(anchor ?? null);
  };

  const buildDueAtIsoFromFields = React.useCallback((): string | null => {
    const h = parseInt(dueHour, 10);
    const mi = parseInt(dueMinute, 10);
    const d = parseInt(dueDay, 10);
    const mo = parseInt(dueMonth, 10);
    const y = dueYearDisplay;
    if (![h, mi, d, mo].every((n) => Number.isFinite(n))) return null;
    if (h < 0 || h > 23 || mi < 0 || mi > 59 || d < 1 || d > 31 || mo < 1 || mo > 12) return null;
    const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return dt.toISOString();
  }, [dueHour, dueMinute, dueDay, dueMonth, dueYearDisplay]);

  const persistDueAt = React.useCallback(async () => {
    if (!statusMenuTicket || !dueTimeEnabled) return;
    const iso = buildDueAtIsoFromFields();
    if (!iso) return;
    const ticketId = statusMenuTicket.id;
    try {
      await updateTicketDueAt(ticketId, iso);
      setStatusMenuTicket((t) => (t?.id === ticketId ? { ...t, dueAt: iso } : t));
      // Avoid freezing the UI with a full-screen loader while the popover is open.
      await loadTickets(selectedTab, { silent: true });
    } catch (e) {
      console.warn('[TicketsScreen] Failed to save due time', e);
    }
  }, [statusMenuTicket, dueTimeEnabled, buildDueAtIsoFromFields, loadTickets, selectedTab]);

  /*
   * Optimistic: the Switch and the fields flip immediately and the write
   * reports itself with the spinner beside them, rather than the control
   * sitting inert for a whole round trip with nothing to say it is working.
   */
  const handleDueTimeToggle = React.useCallback(
    async (value: boolean) => {
      if (!statusMenuTicket) {
        setDueTimeEnabled(value);
        return;
      }
      const ticketId = statusMenuTicket.id;
      const iso = value ? new Date().toISOString() : null;

      if (value) applyDueFieldsFromDate(new Date());
      setDueTimeEnabled(value);

      setPendingAction('dueTime');
      try {
        await updateTicketDueAt(ticketId, iso);
        if (!value) {
          setDueHour('');
          setDueMinute('');
          setDueDay('');
          setDueMonth('');
        }
        setStatusMenuTicket((t) => (t?.id === ticketId ? { ...t, dueAt: iso } : t));
        await loadTickets(selectedTab, { silent: true });
      } catch (e) {
        console.warn('[TicketsScreen] Failed to save due time', e);
        // Put the control back where it was — the write did not land.
        setDueTimeEnabled(!value);
        toast.show('Could not save the due time. Please try again.', { type: 'error' });
      } finally {
        setPendingAction(null);
      }
    },
    [statusMenuTicket, loadTickets, selectedTab, applyDueFieldsFromDate, toast]
  );

  /**
   * Run one status-grid action with feedback.
   *
   * Closes the popover only once the write has actually landed, keeps a spinner
   * on the tapped option until then, and surfaces a failure instead of only
   * logging it — a failed update used to look identical to a successful one.
   */
  const withBusy = async (key: string, work: () => Promise<void>) => {
    if (pendingAction) return false;
    setPendingAction(key);
    try {
      await work();
      return true;
    } catch (e) {
      console.warn('[TicketsScreen] Failed to update ticket', e);
      toast.show('Could not update the ticket. Please try again.', { type: 'error' });
      return false;
    } finally {
      setPendingAction(null);
    }
  };

  /** A grid action: on success the popover closes and the list refreshes. */
  const runStatusAction = async (key: string, work: () => Promise<void>) => {
    const ok = await withBusy(key, work);
    if (!ok) return;
    setStatusMenuTicket(null);
    // Refresh while keeping the current selected tab.
    await loadTickets(selectedTab);
  };

  /**
   * One status option: circle, label, spinner while it is the one in flight.
   *
   * A plain function, not a component — declaring a component inside render
   * remounts it (and loses the ActivityIndicator's animation) every pass.
   *
   * `hitSlop` matters here: the circle is 44 and the column 64, so the gaps
   * between the four options were dead space that swallowed near-misses.
   */
  const renderStatusOption = (
    key: string,
    label: string,
    circle: React.ReactNode,
    onPress: () => void,
    /** The state the ticket is in: ringed, and a tap does nothing. */
    current = false
  ) => {
    const busy = pendingAction === key;
    const blocked = pendingAction !== null || statusUpdating;
    return (
      <TouchableOpacity
        key={key}
        style={[styles.statusGridItem, blocked && !busy && styles.statusGridItemDimmed]}
        activeOpacity={0.6}
        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        disabled={blocked || current}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={current ? `${label}, current status` : label}
        accessibilityState={{ busy, disabled: blocked || current, selected: current }}
      >
        <View>
          {current ? <View style={styles.statusCurrentRing} pointerEvents="none" /> : null}
          {circle}
          {busy ? (
            <View style={styles.statusCircleBusy}>
              <ActivityIndicator size="small" color="#ffffff" />
            </View>
          ) : null}
        </View>
        <Text style={styles.statusGridLabel} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
          {label}
        </Text>
      </TouchableOpacity>
    );
  };

  const handleStatusSelect = (nextStatus: TicketStatus) =>
    runStatusAction(nextStatus, async () => {
      if (!statusMenuTicket) return;
      await updateTicketStatus(statusMenuTicket.id, nextStatus);
    });

  const onRefresh = React.useCallback(() => {
    setRefreshing(true);
    loadTickets().finally(() => setRefreshing(false));
  }, []);

  const currentUserId = session?.user?.id;
  /*
   * Laundry attendants, porters (client, 2026-11-09) and Engineering (client,
   * 2026-11-20) see their own tickets and their department's — not the whole
   * hotel's. Every tab works inside that: "All" is all of those, "Open" the
   * open ones.
   */
  const tickets: TicketData[] = (ticketsData?.tickets ?? []).filter(
    (t) =>
      !departmentTicketsOnly ||
      (!!currentUserId && t.assignedToId === currentUserId) ||
      (!!departmentId && t.departmentId === departmentId),
  );

  // Filter tickets based on selected tab
  // The tab's own rules (and any filter Home passed in), before the department filter.
  const isOpen = (ticket: TicketData) =>
    ticket.status === 'unsolved' || ticket.status === 'inProgress' || ticket.status === 'paused' || ticket.status === 'ofo';
  /** My Tickets: open and assigned to me (closed ones are under Closed). */
  const isMineOpen = (ticket: TicketData) => !!currentUserId && ticket.assignedToId === currentUserId && isOpen(ticket);
  const myOpenCount = tickets.filter(isMineOpen).length;
  const passesTab = (ticket: TicketData) => {
    const params = (route as any).params as
      | {
          assignedToMeOnly?: boolean;
          category?: string;
          statusFilter?: TicketStatus | 'priority';
        }
      | undefined;
    const assignedToMeOnly = params?.assignedToMeOnly === true;
    const categoryFilter = String(params?.category ?? '').trim().toLowerCase();
    const statusFilter = params?.statusFilter;

    if (categoryFilter) {
      if (String((ticket as any)?.category ?? '').trim().toLowerCase() !== categoryFilter) return false;
    }
    if (assignedToMeOnly) {
      if (!currentUserId) return false;
      if (ticket.assignedToId !== currentUserId) return false;
    }
    if (statusFilter) {
      if (statusFilter === 'priority') {
        if (ticket.priority !== 'urgent') return false;
      } else {
        // "Unsolved" from a dashboard counts In Progress too (getTicketCountsForDepartment).
        const matches =
          ticket.status === statusFilter ||
          (statusFilter === 'unsolved' && (ticket.status === 'inProgress' || ticket.status === 'paused'));
        if (!matches) return false;
      }
    }

    if (selectedTab === 'myTickets') {
      return isMineOpen(ticket);
    } else if (selectedTab === 'open') {
      return isOpen(ticket);
    } else if (selectedTab === 'closed') {
      return ticket.status === 'done';
    } else if (selectedTab === 'drafts') {
      return false; // drafts are not tickets yet — listed from the drafts store
    }
    return true; // 'all' shows all tickets
  };

  const tabTickets = tickets.filter(passesTab);
  const deptOf = (t: TicketData) => (t.category ?? '').trim() || 'No department';
  const PRIORITY_LABEL: Record<string, string> = { urgent: 'Urgent', medium: 'Medium', notUrgent: 'Not urgent' };
  const matchesFilters = (t: TicketData, f: TicketFilters) =>
    (f.departments.length === 0 || f.departments.includes(deptOf(t))) &&
    (f.priorities.length === 0 || f.priorities.includes(t.priority ?? 'notUrgent'));
  const filteredTickets = tabTickets.filter((t) => matchesFilters(t, filters));
  /*
   * The filter Home's counts opened this list with. Shown with the sheet's own
   * filters so it can be seen and cleared — it used to be invisible, and it
   * stayed on the tab after leaving, so the list looked empty for no reason.
   */
  const homeFilter = (route as any).params as
    | { assignedToMeOnly?: boolean; category?: string; statusFilter?: TicketStatus | 'priority' }
    | undefined;
  const HOME_STATUS_LABEL: Record<string, string> = {
    priority: 'Priority',
    unsolved: 'Unsolved',
    inProgress: 'In progress',
    done: 'Solved',
    ofo: 'Out of order',
  };
  const homeFilterParts = [
    homeFilter?.category ? String(homeFilter.category) : null,
    homeFilter?.statusFilter ? HOME_STATUS_LABEL[homeFilter.statusFilter] ?? String(homeFilter.statusFilter) : null,
    homeFilter?.assignedToMeOnly ? 'Assigned to me' : null,
  ].filter((part): part is string => !!part);
  const clearAllFilters = () => {
    setFilters(NO_FILTERS);
    if (homeFilterParts.length > 0) {
      (stackNavigation as any).setParams({ category: undefined, statusFilter: undefined, assignedToMeOnly: undefined });
    }
  };
  const activeDept = filters.departments.length ? filters.departments.join(', ') : null;
  const activeFilterParts = [
    ...homeFilterParts,
    ...filters.departments,
    ...filters.priorities.map((p) => PRIORITY_LABEL[p] ?? p),
  ];

  // The sheet's sections, counted on the tab's tickets.
  const searched = tabTickets;
  const filterSections = (() => {
    const deptCounts = new Map<string, number>();
    const prioCounts = new Map<string, number>();
    for (const t of searched) {
      deptCounts.set(deptOf(t), (deptCounts.get(deptOf(t)) ?? 0) + 1);
      const p = t.priority ?? 'notUrgent';
      prioCounts.set(p, (prioCounts.get(p) ?? 0) + 1);
    }
    const toggle = (key: keyof TicketFilters) => (id: string) =>
      setPending((prev) => ({
        ...prev,
        [key]: prev[key].includes(id) ? prev[key].filter((x) => x !== id) : [...prev[key], id],
      }));
    return [
      {
        key: 'department',
        title: 'Department',
        countFormat: 'number' as const,
        onToggle: toggle('departments'),
        options: sortDepartmentsByDisplayOrder(Array.from(deptCounts, ([name, count]) => ({ name, count }))).map((d) => {
          const icon = departmentIconName(d.name);
          return {
            id: d.name,
            label: d.name,
            count: d.count,
            selected: pending.departments.includes(d.name),
            indicator: icon ? { kind: 'icon' as const, name: icon, color: '#5a759d' } : { kind: 'dot' as const, color: '#9aa7bd' },
          };
        }),
      },
      {
        key: 'priority',
        title: 'Priority',
        countFormat: 'number' as const,
        onToggle: toggle('priorities'),
        options: (['urgent', 'medium', 'notUrgent'] as const).map((p) => ({
          id: p,
          label: PRIORITY_LABEL[p],
          count: prioCounts.get(p) ?? 0,
          selected: pending.priorities.includes(p),
          indicator: { kind: 'dot' as const, color: p === 'urgent' ? '#f92424' : p === 'medium' ? '#f0be1b' : '#9aa7bd' },
        })),
      },
    ];
  })();
  const pendingCount = searched.filter((t) => matchesFilters(t, pending)).length;

  const openFilter = () => {
    setPending(filters);
    chipsRowRef.current?.measureInWindow((_x, y, _w, h) => {
      setFilterAnchor({ top: y, bottom: y + h });
      setFilterOpen(true);
    });
  };

  /** What this list shows, for the assistant (see screenContext.ts). */
  const TAB_NAMES = TICKET_TAB_LABELS;
  const assistantKey = filteredTickets.map((t) => `${t.id}:${t.status}`).join('|');
  const assistantFacts = React.useMemo<ScreenFact[]>(
    () => [
      { label: 'Tab', value: TAB_NAMES[selectedTab] },
      ...(activeDept ? [{ label: 'Department filter', value: activeDept }] : []),
      { label: 'Tickets listed', value: filteredTickets.length },
      ...filteredTickets.slice(0, 30).map((t) => ({
        label: `Ticket "${t.title}"`,
        value: [t.status, t.priority, t.locationText || (t.roomNumber ? `Room ${t.roomNumber}` : ''), t.assignedTo?.name ? `assigned to ${t.assignedTo.name}` : 'unassigned']
          .filter(Boolean)
          .join(', '),
      })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedTab, assistantKey, activeDept]
  );
  useAssistantScreen('Tickets', assistantFacts);

  return (
    <View style={styles.container}>
      {(loading || refreshing) && <LoadingOverlay fullScreen message={loading ? 'Loading tickets…' : 'Refreshing…'} />}
      <View style={styles.scrollContainer}>
        {/* Virtualised: only the cards near the screen are mounted. */}
        {selectedTab === 'drafts' ? (
          <FlatList
            style={styles.scrollView}
            contentContainerStyle={[
              styles.scrollContent,
              { paddingTop: TICKETS_SPACING.contentPaddingTop * scaleX + topShift },
            ]}
            data={drafts}
            keyExtractor={(d) => d.id}
            renderItem={({ item: draft }) => (
              <View style={styles.cardSlot}>
                <TicketDraftCard draft={draft} onPress={() => openDraft(draft)} onDiscard={() => discardDraft(draft)} />
              </View>
            )}
            ListEmptyComponent={<EmptyTicketsState selectedTab="drafts" />}
            showsVerticalScrollIndicator={false}
            onScroll={onListScroll}
            scrollEventThrottle={16}
          />
        ) : (
        <FlatList
          style={styles.scrollView}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingTop: TICKETS_SPACING.contentPaddingTop * scaleX + topShift },
          ]}
          data={filteredTickets}
          keyExtractor={(ticket) => ticket.id}
          onScroll={onListScroll}
          scrollEventThrottle={16}
          renderItem={({ item: ticket, index }) => {
            // A line above each day's first ticket — "Today", "Yesterday", a
            // weekday or a date (as Lost & Found, Figma 4735:346). Tickets are
            // newest first by when they were raised, so each day is one run.
            const prev = index > 0 ? filteredTickets[index - 1] : null;
            const newDay =
              !!ticket.createdAt &&
              (!prev?.createdAt || !isSameCalendarDay(prev.createdAt, ticket.createdAt));
            const label = newDay ? dayLabel(ticket.createdAt!) : '';
            return (
            <View style={styles.cardSlot}>
            {label ? (
              <DaySeparator label={label} style={[styles.daySeparator, index === 0 && styles.daySeparatorFirst]} />
            ) : null}
            <TicketCard
              ticket={ticket}
              onPress={() => handleTicketPress(ticket)}
              // Always a button: a pill that ignored the tap let it fall through
              // to the card, which opened the details instead (tester feedback,
              // 2026-10-27). Outside the ticket's department it says who can.
              onStatusPress={(anchor) =>
                canResolve(ticket)
                  ? handleStatusPress(ticket, anchor)
                  : toast.show(
                      `Only ${ticket.assignedTo?.departmentName ?? "the ticket's department"} can change this ticket's status.`,
                      { type: 'info', title: 'Status locked' }
                    )
              }
              onAssigneePress={onAssigneePressFor(ticket)}
              assigneeLocked={!canAssign(ticket)}
            />
            </View>
            );
          }}
          ListHeaderComponent={
            activeFilterParts.length > 0 ? (
              <View style={styles.searchWrap}>
                <ActiveFiltersBar
                  parts={activeFilterParts}
                  resultCount={filteredTickets.length}
                  onClear={clearAllFilters}
                  scaleX={scaleX}
                />
              </View>
            ) : null
          }
          ListEmptyComponent={<EmptyTicketsState selectedTab={selectedTab} />}
          initialNumToRender={8}
          maxToRenderPerBatch={8}
          windowSize={7}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
          }
        />
        )}

        {/* Blur Overlay for content only */}
      </View>

      {/* Status dropdown */}
      {/*
        The same popover the room status opens in (Figma 2365:49), not a second
        one. It already owns the modal, the blur that starts below the header,
        tap-outside-to-close, the tail pointing back at the tapped control, the
        slide-in, and the flip-above-when-there-is-no-room decision — all of
        which this screen had re-implemented by hand against a fixed 8pt offset.
        Only the width differs, and the frame gives it: 396 at x=21.
      */}
      <StatusPopover
        visible={!!statusMenuTicket}
        onClose={() => setStatusMenuTicket(null)}
        buttonPosition={statusAnchor}
        headerHeight={TICKETS_HEADER_HEIGHT + topShift / scaleX}
        backdrop="clear"
        /* 3129-1500 puts the notch tip 4 below the pill, plus the 13.5 tail. */
        spacing={17.5}
        width={TICKET_STATUS_POPOVER.width}
        left={TICKET_STATUS_POPOVER.left}
        contentHeight={dueTimeEnabled ? STATUS_POPOVER_HEIGHT_EXPANDED : STATUS_POPOVER_HEIGHT_COLLAPSED}
      >
        {() => (
          <View style={styles.statusPanel}>
            <Text style={styles.statusSectionTitle}>Change Status</Text>

            <View style={styles.statusGrid}>
              {renderStatusOption(
                'priority',
                'Priority',
                <View style={[styles.statusCircle, styles.statusCirclePriority]}>
                  {/* Red on the pale disc, matching TicketStatusCircle.priority. */}
                  <Icon name="action-priority" size={30 * scaleX} color="#f92424" />
                </View>,
                () =>
                  runStatusAction('priority', async () => {
                    if (!statusMenuTicket) return;
                    const next = statusMenuTicket.priority === 'urgent' ? 'notUrgent' : 'urgent';
                    await updateTicketPriority(statusMenuTicket.id, next);
                  })
              )}
              {/*
                Priority, then the statuses the ticket can move to: Unsolved /
                In Progress / Solved / OFO without the one it is in (client,
                2026-11-26: "we need In Progress; the current one should not
                appear").
              */}
              {STATUS_MENU_ORDER.filter(
                (key) =>
                  key !== statusMenuTicket?.status &&
                  // Pause only what is in progress; a paused ticket resumes with In Progress.
                  (key !== 'paused' || statusMenuTicket?.status === 'inProgress')
              ).map((key) =>
                renderStatusOption(
                  key,
                  STATUS_MENU_LABEL[key],
                  key === 'ofo' ? (
                    <View style={styles.statusCircleOfoOuter}>
                      <View style={styles.statusCircleOfoInner} />
                    </View>
                  ) : (
                    <View
                      style={[
                        styles.statusCircle,
                        key === 'inProgress'
                          ? styles.statusCircleInProgress
                          : key === 'paused'
                            ? styles.statusCirclePaused
                            : key === 'done'
                            ? styles.statusCircleSolved
                            : styles.statusCircleUnsolved,
                      ]}
                    >
                      <Icon name={STATUS_MENU_ICON[key]} size={(key === 'inProgress' ? 30 : 27) * scaleX} color="#ffffff" />
                    </View>
                  ),
                  () => handleStatusSelect(key),
                  false
                )
              )}
            </View>

            <View style={styles.statusDivider} />

            <View style={styles.dueTimeRow}>
              <Text style={styles.statusSectionTitle}>Due time</Text>
              {pendingAction === 'dueTime' ? (
                <ActivityIndicator size="small" color="#5b769e" style={styles.dueTimeSpinner} />
              ) : null}
              <Switch
                value={dueTimeEnabled}
                onValueChange={handleDueTimeToggle}
                disabled={statusUpdating}
                trackColor={{ false: '#eef2f7', true: '#5b769e' }}
                thumbColor="#ffffff"
                style={styles.dueTimeSwitch}
              />
            </View>

            {dueTimeEnabled && (
              <View style={styles.dueTimeFields}>
                <View style={styles.dueTimeColumns}>
                  <View style={{ width: DUE_TIME_BOX_W }}>
                    <Text style={styles.dueTimeColLabel}>Time</Text>
                    <View style={[styles.dueTimeBox, { width: DUE_TIME_BOX_W }]}>
                      <TextInput
                        style={styles.dueTimeInput}
                        value={dueHour}
                        onChangeText={(t) => setDueHour(t.replace(/\D/g, '').slice(0, 2))}
                        onBlur={persistDueAt}
                        placeholder="H"
                        placeholderTextColor="rgba(0,0,0,0.35)"
                        keyboardType="number-pad"
                        maxLength={2}
                        editable={!statusUpdating}
                      />
                      <View style={styles.dueTimeInnerDivider} />
                      <TextInput
                        style={styles.dueTimeInput}
                        value={dueMinute}
                        onChangeText={(t) => setDueMinute(t.replace(/\D/g, '').slice(0, 2))}
                        onBlur={persistDueAt}
                        placeholder="M"
                        placeholderTextColor="rgba(0,0,0,0.35)"
                        keyboardType="number-pad"
                        maxLength={2}
                        editable={!statusUpdating}
                      />
                    </View>
                  </View>
                  <View style={{ width: DUE_DATE_BOX_W }}>
                    <Text style={styles.dueTimeColLabel}>Date</Text>
                    <View style={[styles.dueTimeBox, { width: DUE_DATE_BOX_W }]}>
                      <TextInput
                        style={styles.dueTimeInput}
                        value={dueDay}
                        onChangeText={(t) => setDueDay(t.replace(/\D/g, '').slice(0, 2))}
                        onBlur={persistDueAt}
                        placeholder="DD"
                        placeholderTextColor="rgba(0,0,0,0.35)"
                        keyboardType="number-pad"
                        maxLength={2}
                        editable={!statusUpdating}
                      />
                      <View style={styles.dueTimeInnerDivider} />
                      <TextInput
                        style={styles.dueTimeInput}
                        value={dueMonth}
                        onChangeText={(t) => setDueMonth(t.replace(/\D/g, '').slice(0, 2))}
                        onBlur={persistDueAt}
                        placeholder="MM"
                        placeholderTextColor="rgba(0,0,0,0.35)"
                        keyboardType="number-pad"
                        maxLength={2}
                        editable={!statusUpdating}
                      />
                      <View style={styles.dueTimeInnerDivider} />
                      <Text style={styles.dueYearStatic}>{dueYearDisplay}</Text>
                    </View>
                  </View>
                </View>
              </View>
            )}
          </View>
        )}
      </StatusPopover>

      {/* The person pill's picker (Reassign / Unassign), shared with Room Detail. */}
      {assigneeModal}
      <FilterModalOverlay
        visible={filterOpen}
        onClose={() => setFilterOpen(false)}
        blurTop={filterAnchor?.top ?? 0}
        sheetTop={(filterAnchor?.bottom ?? 0) + 10 * scaleX}
        sheetBottom={40 * scaleX}
        maxWidth={400 * scaleX}
      >
        <RoomsFilterSheet
          title="Tickets Filter"
          sections={filterSections}
          resultCount={pendingCount}
          noun={{ one: 'ticket', many: 'tickets' }}
          onSeeRooms={() => {
            setFilters(pending);
            setFilterOpen(false);
          }}
        />
      </FilterModalOverlay>

      {/* Header - Fixed at top */}
      <TicketsHeader
        // Hidden where Tickets is where the app opens (laundry, porters).
        onBackPress={tabBack.canGoBack ? tabBack.goBack : undefined}
        onCreatePress={handleCreatePress}
        // Laundry opens here: their profile replaces the title (it left Rooms).
        profile={
          inLaundry
            ? { name: userProfile?.name, role: userProfile?.role, avatarUrl: userProfile?.avatar }
            : null
        }
      />

      {/* Chips — Figma 4702:2175: 16 in, 12 apart; the filter glyph at the end. */}
      <Animated.View
        ref={chipsRowRef}
        collapsable={false}
        style={[
          styles.chipsRow,
          {
            top: TICKETS_HEADER_HEIGHT * scaleX + topShift,
            // 24 under the header at rest, 6 once the list has scrolled 24.
            paddingTop: scrollY.interpolate({
              inputRange: [0, 24],
              outputRange: [(157 - TICKETS_HEADER_HEIGHT) * scaleX, 6 * scaleX],
              extrapolate: 'clamp',
            }),
          },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipsScroll}
          style={styles.chipsScrollView}
        >
          {TICKET_TABS.map((tab) => {
            const active = selectedTab === tab;
            return (
              <TouchableOpacity
                key={tab}
                style={[styles.chip, active && styles.chipActive]}
                onPress={() => handleTabChange(tab)}
                activeOpacity={0.7}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]}>
                  {TICKET_TAB_LABELS[tab]}
                  {tab === 'drafts' ? <Text style={styles.chipCount}>{` (${drafts.length})`}</Text> : null}
                  {tab === 'myTickets' ? <Text style={styles.chipCount}>{` (${myOpenCount})`}</Text> : null}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
        <TouchableOpacity
          style={styles.filterButton}
          onPress={openFilter}
          disabled={selectedTab === 'drafts'}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Filter tickets"
        >
          <Icon name="action-filter" size={12 * scaleX} color={selectedTab === 'drafts' ? '#c3cddc' : '#5a759d'} />
        </TouchableOpacity>
      </Animated.View>

      {/* Bottom Navigation */}
      <BottomTabBar />
    </View>
  );
}

/** The Change Status row after Priority, in order. */
const STATUS_MENU_ORDER: TicketStatus[] = ['unsolved', 'inProgress', 'paused', 'done', 'ofo'];
const STATUS_MENU_LABEL: Record<TicketStatus, string> = {
  inProgress: 'In Progress',
  paused: 'Pause',
  unsolved: 'Unsolved',
  done: 'Solved',
  ofo: 'OFO',
};
const STATUS_MENU_ICON: Record<Exclude<TicketStatus, 'ofo'>, IconName> = {
  inProgress: 'action-in-progress',
  paused: 'status-pause-circle',
  unsolved: 'action-thumbs-down-solid',
  done: 'action-thumbs-up-solid',
};

const styles = StyleSheet.create({
  searchWrap: { marginBottom: 12, gap: 8, paddingHorizontal: 15.5 * scaleX },
  container: {
    flex: 1,
    backgroundColor: TICKETS_COLORS.background,
  },
  /* 4702:2175 — chips at y=157, 16 in; the filter glyph 26 wide at x=387. */
  /*
   * The chips sit 24 under the header (157 vs 133). The row starts at the
   * header's edge and pads that 24, so its white covers the gap — scrolled
   * cards no longer show between the blue and the chips (client, 2026-11-26).
   */
  chipsRow: {
    position: 'absolute',
    top: TICKETS_HEADER_HEIGHT * scaleX,
    left: 0,
    right: 0,
    height: (46 + 157 - TICKETS_HEADER_HEIGHT) * scaleX,
    paddingTop: (157 - TICKETS_HEADER_HEIGHT) * scaleX,
    flexDirection: 'row',
    alignItems: 'center',
    zIndex: 10,
    backgroundColor: TICKETS_COLORS.background,
  },
  chipsScrollView: {
    flex: 1,
  },
  chipsScroll: {
    alignItems: 'center',
    gap: 12 * scaleX,
    paddingLeft: 16 * scaleX,
    paddingRight: 12 * scaleX,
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
  },
  chipTextActive: {
    fontSize: 16 * scaleX,
    fontWeight: '700',
    color: '#ffffff',
  },
  chipCount: {
    fontWeight: '700',
  },
  filterButton: {
    width: 26 * scaleX,
    height: 44 * scaleX,
    marginLeft: 4 * scaleX,
    marginRight: 27 * scaleX,
    justifyContent: 'center',
    alignItems: 'center',
  },
  /* Inside a card slot: 34 under the card above (its 14 + 20), 36 over the next. */
  daySeparator: {
    marginTop: 20 * scaleX,
    marginBottom: 36 * scaleX,
  },
  /* The list's own top padding already sits above the first one. */
  daySeparatorFirst: {
    marginTop: 0,
  },
  /* Cards 409 wide (x=10.5); 14 between them. */
  cardSlot: {
    paddingHorizontal: 15.5 * scaleX,
    marginBottom: 14 * scaleX,
  },
  scrollContainer: {
    flex: 1,
    position: 'relative',
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: TICKETS_SPACING.contentPaddingTop * scaleX,
    paddingBottom: TICKETS_SPACING.contentPaddingBottom * scaleX,
    minHeight: '100%',
  },
  /* 4649:1747: the card's 24 padding + 13 puts the title 37 in, as drawn. */
  statusPanel: {
    paddingHorizontal: 13 * scaleX,
  },
  statusSectionTitle: {
    fontSize: 18 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '700',
    color: '#5b769e',
  },
  /* Discs 50 under the title; the last ends 55 from the card's right edge. */
  statusGrid: {
    marginTop: 50 * scaleX,
    paddingRight: 18 * scaleX,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  /** The current state: a ring 4 outside the disc. */
  statusCurrentRing: {
    position: 'absolute',
    top: -5 * scaleX,
    left: -5 * scaleX,
    right: -5 * scaleX,
    bottom: -5 * scaleX,
    borderRadius: 31 * scaleX,
    borderWidth: 2,
    borderColor: '#5b769e',
  },
  statusGridItem: {
    width: 64 * scaleX,
    alignItems: 'center',
  },
  /** The three options you did not tap, while one is in flight. */
  statusGridItemDimmed: {
    opacity: 0.4,
  },
  /** Sits over the tapped circle; the scrim keeps the spinner legible on any tone. */
  statusCircleBusy: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 25.5 * scaleX,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  /* 4649:1755 — 51 discs. */
  statusCircle: {
    width: 51 * scaleX,
    height: 51 * scaleX,
    borderRadius: 25.5 * scaleX,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /* Paused: the grey of a paused room. */
  statusCirclePaused: {
    backgroundColor: '#b0c0c6',
  },
  statusCirclePriority: {
    backgroundColor: '#ffebeb',
  },
  statusCircleUnsolved: {
    backgroundColor: '#f92424',
  },
  statusCircleSolved: {
    backgroundColor: '#41d541',
  },
  statusCircleInProgress: {
    backgroundColor: '#f0be1b',
  },
  /** Thick grey ring + white center (Figma OFO), not a thin outline. */
  statusCircleOfoOuter: {
    width: 51 * scaleX,
    height: 51 * scaleX,
    borderRadius: 25.5 * scaleX,
    backgroundColor: '#c6c5c5',
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusCircleOfoInner: {
    width: 23 * scaleX,
    height: 23 * scaleX,
    borderRadius: 11.5 * scaleX,
    backgroundColor: '#ffffff',
  },
  /** Priority / rush — full-color asset from Figma; do not tint. */
  /** Same glyph as ticket “done” state, white on green circle. */
  /* 4649:1760 — Inter Light 14, 10 under the disc. */
  statusGridLabel: {
    marginTop: 10 * scaleX,
    fontSize: 14 * scaleX,
    fontFamily: typography.fontFamily.secondary,
    fontWeight: '300',
    color: '#000000',
    textAlign: 'center',
    // Wider than the 64 item, centred on it, so "In Progress" stays on one
    // line; the row's space-between leaves the room either side.
    width: 84 * scaleX,
  },
  /* 4649:1786 — a fine #5a759d rule, 16 in from the card's edges. */
  statusDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(90, 117, 157, 0.45)',
    marginHorizontal: -21 * scaleX,
    marginTop: 37 * scaleX,
    marginBottom: 18 * scaleX,
  },
  dueTimeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  dueTimeSpinner: {
    marginRight: 10 * scaleX,
  },
  /* 4649:1788 — 78 x 39 (the native switch is 51 x 31), ending 55 from the card's right. */
  dueTimeSwitch: {
    transform: [{ scaleX: 1.2 }, { scaleY: 1.2 }],
    marginRight: 23 * scaleX,
  },
  dueTimeFields: {
    marginTop: 12 * scaleX,
  },
  dueTimeColumns: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: DUE_FIELDS_GAP,
  },
  dueTimeColLabel: {
    marginBottom: 8 * scaleX,
    fontSize: 14 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    color: '#000000',
  },
  dueTimeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 58 * scaleX,
    borderWidth: 1,
    borderColor: '#e5e5e5',
    borderRadius: 0,
    overflow: 'hidden',
  },
  dueTimeInput: {
    flex: 1,
    minWidth: 0,
    paddingVertical: 8 * scaleX,
    fontSize: 14 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    color: '#000000',
    textAlign: 'center',
  },
  dueTimeInnerDivider: {
    width: 1,
    height: 28 * scaleX,
    backgroundColor: '#e5e5e5',
  },
  dueYearStatic: {
    flexShrink: 0,
    paddingHorizontal: 10 * scaleX,
    fontSize: 14 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    color: 'rgba(0,0,0,0.18)',
  },
});

