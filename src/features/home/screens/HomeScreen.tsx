import React, { useState, useMemo, useEffect } from 'react';
import { getTicketCountsForDepartment } from '@features/tickets/services/tickets';
import { useShallow } from 'zustand/react/shallow';
import { View, ScrollView, StyleSheet, RefreshControl, Platform, Pressable, Text, Alert } from 'react-native';
import { SafeKeyboardAvoidingView as KeyboardAvoidingView } from '@/components/ui/SafeKeyboardAvoidingView';
import { useLiveRoomChanges } from '@/hooks/useLiveRoomChanges';
import { useDesignScale } from '@/hooks/useDesignScale';
import { HOME_CHROME } from '../constants/homeChrome';
import { useNavigation, useRoute, useFocusEffect, useRouter, NativeStackNavigationProp } from 'expo-router';
import { CompositeNavigationProp } from 'expo-router/react-navigation';
import { BottomTabNavigationProp } from 'expo-router/js-tabs';
import { colors } from '@/theme';

import type { ShiftType , CategorySection } from '../types/home.types';
import { useAuth } from '@features/auth/hooks/useAuth';
import { userProfileFromSession } from '@features/account/services/user';
import { useUserStore } from '@features/account/store/useUserStore';
import { assignRoomsToStaff, getDistinctAssignedRoomIdsOrderedByAssignmentCreatedAt, getRoomNumbersByIds, unassignRoomsFromStaff } from '@features/rooms/services/rooms';
import { useAssigneeMenu, type AnchorRect } from '@/components/assignment/useAssigneeMenu';
import ReassignModal from '@features/rooms/components/roomDetail/ReassignModal';
import { useAssignmentDepartment } from '@/domain/useAssignmentDepartment';
import { useRoomsStore } from '@features/rooms/store/useRoomsStore';
import { LoadingOverlay } from '@/components/feedback/LoadingOverlay';
import type { } from '@/types/more.types';
import type { RootStackParamList , MainTabsParamList } from '@/types/navigation';
import { HomeHeader } from '../components/HomeHeader';
import { HousekeepingDashboard } from '../components/HousekeepingDashboard';
import { usePermissions } from '@/domain/rbac/usePermissions';
import { SearchAndFilterBar } from '@/components/ui/SearchAndFilterBar';
import { TicketsOverviewCard } from '../components/TicketsOverviewCard';
import { useToast } from '@/contexts/ToastContext';
import FloorsOverviewCard, { type FloorRow } from '../components/FloorsOverviewCard';
import { TicketActivityItem } from '../components/TicketActivityItem';
import type { TicketActivityKey } from '@/components/ui/TicketStatusCircle';
import HskPortierTasksOverviewCard from '../components/HskPortierTasksOverviewCard';
import HskPortierCategoryListCard from '../components/HskPortierCategoryListCard';
import BottomTabBar from '@/components/layout/BottomTabBar';
import HomeFilterModal from '../components/HomeFilterModal';
import { ActiveFiltersBar } from '@/components/filters/ActiveFiltersBar';
import { describeActiveFilters, hasAnyActiveFilter } from '@features/rooms/utils/roomFilters';
import { FilterState, FilterCounts } from '@/types/filter.types';
import type { RoomCardData } from '@features/rooms/types/allRooms.types';
import { getShiftFromTime } from '@/utils/shiftUtils';
import { useShiftLock } from '@features/account/hooks/useShiftLock';
import OffShiftNotice from '@features/account/components/OffShiftNotice';
import { useRenderLoopProbe } from '@/utils/useRenderLoopProbe';
import { useAssistantScreen, type ScreenFact } from '@features/ai-agent/screenContext';
import { getFloorFromRoomNumber } from '@/utils/formatting';
import { getRecentActivityLogs } from '@/lib/activityLogs';
import { getLatestPausedAssignment } from '../services/home';
import { pmSurface } from '@/theme/shiftSurface';


type HomeScreenNavigationProp = CompositeNavigationProp<
  BottomTabNavigationProp<MainTabsParamList, '(home)/index'>,
  NativeStackNavigationProp<RootStackParamList>
>;

/**
 * How many ticket-dashboard activity rows to fetch, and to add each time "Load
 * more" is pressed. The frames (3843-52, 3859:3355) show two rows, but that is
 * the sample data — what they actually establish is that the list is paged.
 */
const ACTIVITY_PAGE_SIZE = 5;

/**
 * Rooms on the floors selected in the filter sheet.
 *
 * "All", or nothing ticked, means no filtering. Floor comes from the first digit
 * of the room number (101 -> 1, 305 -> 3), via the same helper AllRoomsScreen
 * uses, so both screens agree on what a selection means.
 */
function filterRoomsBySelectedFloors<T extends { roomNumber: string }>(
  rooms: T[],
  floors: Record<string, boolean> | undefined
): T[] {
  if (!floors || floors.all) return rooms;

  const allowed = new Set<number>();
  for (const [key, selected] of Object.entries(floors)) {
    if (key === 'all' || !selected) continue;
    const floor = parseInt(key, 10);
    if (!Number.isNaN(floor)) allowed.add(floor);
  }
  if (allowed.size === 0) return rooms;

  return rooms.filter((room) => {
    const floor = getFloorFromRoomNumber(room.roomNumber);
    return floor !== null && allowed.has(floor);
  });
}

export default function HomeScreen() {
  const { scaleX } = useDesignScale();
  const styles = useMemo(() => buildHomeScreenStyles(scaleX), [scaleX]);
  const navigation = useNavigation<HomeScreenNavigationProp>();
  const router = useRouter();
  const route = useRoute();
  const { session } = useAuth();
  const { homeVariant } = usePermissions();

  // The filter modal positions its blur and sheet below the chrome. It used to
  // derive that from HOME_HEADER_HEIGHT_DESIGN_PX (180), which stopped being
  // true when the header became flex + safe-area based — so the blur started at
  // the wrong y and the sheet sat over unblurred content. Measure it instead.
  const [headerBottom, setHeaderBottom] = useState<number | undefined>(undefined);
  const [homeData, setHomeData] = useState(() => ({
    // Avoid mock fallbacks — hydrate from Supabase stores/session only.
    user: undefined as any,
    selectedShift: getShiftFromTime(),
    categories: [] as any[],
  }));
  const { data: roomsStoreData, loading: roomsLoading, fetchRooms, runRoomAction, applyRoomRow } = useRoomsStore(
    useShallow((st) => ({
      data: st.data,
      loading: st.loading,
      fetchRooms: st.fetchRooms,
      runRoomAction: st.runRoomAction,
      applyRoomRow: st.applyRoomRow,
    }))
  );
  const roomsForHome = useMemo(
    () => ({
      rooms: roomsStoreData?.rooms ?? [],
      roomsPM: roomsStoreData?.roomsPM ?? [],
    }),
    [roomsStoreData?.rooms, roomsStoreData?.roomsPM]
  );
  const [activeFilters, setActiveFilters] = useState<FilterState | undefined>(
    (route.params as any)?.filters as FilterState | undefined
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [showFilterModal, setShowFilterModal] = useState(false);
  const [assignedRoomIdsOrdered, setAssignedRoomIdsOrdered] = useState<string[]>([]);

  /*
   * Room attendants work their own shift only: no AM/PM toggle, and Home
   * follows their rostered shift (useShiftLock).
   */
  const shiftLock = useShiftLock();
  // Colours for text drawn on the page itself, which is dark in PM mode.
  const pm = pmSurface(homeData?.selectedShift ?? null);
  useEffect(() => {
    if (shiftLock.locked && homeData.selectedShift !== shiftLock.shift) {
      setHomeData((prev) => ({ ...prev, selectedShift: shiftLock.shift }));
    }
  }, [shiftLock.locked, shiftLock.shift, homeData.selectedShift]);

  // PM should behave like AM during AM hours; PM home categories differ from AM (see derivedCategories).
  // Not for a locked attendant: a PM attendant opening the app in the morning sees their PM rooms.
  const currentShiftFromClock = useMemo(() => getShiftFromTime(), []);
  const effectiveShift: ShiftType =
    !shiftLock.locked && homeData.selectedShift === 'PM' && currentShiftFromClock === 'AM'
      ? 'AM'
      : homeData.selectedShift;

  const { profile, loading: userLoading, fetchProfile } = useUserStore();
  const sessionFallback = useMemo(
    () =>
      session?.user
        ? userProfileFromSession(session.user.user_metadata, session.user.email, false)
        : undefined,
    [session?.user]
  );
  // useFocusEffect already fires on mount, so the separate useEffect that used
  // to sit here fetched the same profile a second time on every cold start.
  useFocusEffect(
    React.useCallback(() => {
      if (session?.user && sessionFallback) fetchProfile(session.user.id, sessionFallback);
    }, [session?.user?.id, sessionFallback, fetchProfile])
  );

  useEffect(() => {
    let cancelled = false;
    const uid = session?.user?.id;
    if (!uid) {
      setAssignedRoomIdsOrdered([]);
      return;
    }
    void getDistinctAssignedRoomIdsOrderedByAssignmentCreatedAt(uid).then((ids) => {
      if (!cancelled) setAssignedRoomIdsOrdered(ids);
    });
    return () => {
      cancelled = true;
    };
  }, [session?.user?.id]);
  useEffect(() => {
    const nextUser = session ? (profile ?? sessionFallback) : undefined;
    // Bail when nothing actually changed. Returning `prev` lets React skip the
    // re-render entirely; an unconditional `{...prev}` re-renders every time
    // this effect runs, and if any dependency churns by reference that is an
    // infinite update loop rather than one wasted pass.
    setHomeData((prev) => (prev.user === nextUser ? prev : { ...prev, user: nextUser }));
  }, [session, profile, sessionFallback]);

  const safeUser = useMemo(
    () =>
      (homeData.user as any) ?? {
        name: '',
        role: '',
        avatar: '',
        hasFlag: false,
        department: '',
      },
    [homeData.user]
  );

  // Which dashboard this person sees comes from their job title
  // (job_titles.home_variant -> get_my_home_variant()), not from comparing the
  // department's display string. AGENT.md forbids branching on role or
  // department names, and the old comparison broke the moment a hotel renamed
  // "HSK Portier" or a title moved department.
  const isHskPortierUser = homeVariant === 'hsk_portier';
  // The parts of the screen that differ by variant without differing in kind —
  // see HOME_CHROME. `homeVariant` is narrowed by `asHomeVariant` before it
  // reaches here, so this lookup cannot come back undefined.
  const chrome = HOME_CHROME[homeVariant];
  const toast = useToast();
  /** Engineering → Assign Floor: the floor being given to a technician, while the picker is open. */
  const assignment = useAssignmentDepartment();
  const [floorToAssign, setFloorToAssign] = useState<{ label: string; roomIds: string[] } | null>(null);
  /** An assigned floor's Reassign Floor / Unassign menu (useAssigneeMenu). */
  const floorMenu = useAssigneeMenu();
  const showFloorMenu = floorMenu.show;

  /*
   * Engineering and In Room Dining read the same dashboard over their own
   * department's tickets — Figma 3843-52 and 3859:3355.
   *
   * Keyed on the chrome's `ticketDepartment` rather than on `homeVariant ===
   * 'engineering'`, so adding a third department is a row in HOME_CHROME
   * instead of another branch down here. `null` means the housekeeping category
   * dashboard.
   */
  const ticketDepartment = chrome.ticketDepartment;
  const isTicketDashboard = ticketDepartment !== null;

  const [ticketCounts, setTicketCounts] = useState<{
    total: number;
    priority: number;
    unsolved: number;
    solved: number;
    outOfOrder: number;
  }>({ total: 0, priority: 0, unsolved: 0, solved: 0, outOfOrder: 0 });

  const [ticketRecent, setTicketRecent] = useState<
    {
      id: string;
      /** The room the activity is about — tapping the row opens it. */
      roomId?: string;
      roomLabel: string;
      message: string;
      timeLabel: string;
      status: TicketActivityKey;
    }[]
  >([]);

  /**
   * How many activity rows to ask the server for — Figma 3843:1009 puts a
   * "Load more" under the list. Held in state and grown a page at a time; the
   * button hides once a fetch comes back short, which is the only reliable
   * signal that there is nothing further to read.
   */
  const [ticketActivityLimit, setTicketActivityLimit] = useState(ACTIVITY_PAGE_SIZE);
  const [ticketActivityExhausted, setTicketActivityExhausted] = useState(false);

  const refreshTicketDashboard = React.useCallback(async () => {
    if (!isTicketDashboard) return;

    try {
      // The department's queue (open, plus closed in the last 30 days) — not
      // only the viewer's own: a director saw 0 while the team had tickets.
      setTicketCounts(await getTicketCountsForDepartment(ticketDepartment ?? ''));
    } catch (e) {
      console.warn('[HomeScreen] Failed to load ticket dashboard counts', e);
    }

    try {
      // Ticket activity now records the ticket as the entity and the room as
      // the correlation, so read table_name='tickets' and map by room_id.
      const logs = await getRecentActivityLogs({
        tableName: 'tickets',
        limit: ticketActivityLimit,
      });
      // Short of what we asked for means the table has no more to give.
      setTicketActivityExhausted((logs ?? []).length < ticketActivityLimit);
      const roomIds = Array.from(new Set((logs ?? []).map((l: any) => l.room_id).filter(Boolean)));
      const roomNumberById = await getRoomNumbersByIds(roomIds);

      const items = (logs ?? [])
        .map((l: any) => {
          const roomNum = l.room_id ? roomNumberById.get(l.room_id) : undefined;
          const staffName = l.users?.full_name ?? 'Staff';
          const action = String(l.action ?? '').trim();

          const createdAt = l.created_at ? new Date(l.created_at) : null;
          const nowMs = Date.now();
          const ageMs = createdAt && Number.isFinite(createdAt.getTime()) ? nowMs - createdAt.getTime() : NaN;
          const timeLabel =
            Number.isFinite(ageMs) && ageMs < 60_000 ? 'now' :
            createdAt && Number.isFinite(createdAt.getTime())
              ? `${String(createdAt.getHours()).padStart(2, '0')}:${String(createdAt.getMinutes()).padStart(2, '0')}`
              : '';

          // Named for the same states the overview card counts, so the two
          // halves of the screen cannot describe one ticket differently. The
          // old mapping called Out of Order "unsolved".
          const status: TicketActivityKey =
            /status to\s+solved|status to\s+done/i.test(action) ? 'solved' :
            /out of order|status to\s+ofo/i.test(action) ? 'outOfOrder' :
            /status to\s+(unsolved|in_progress)/i.test(action) ? 'unsolved' :
            'neutral';

          return {
            id: l.id,
            roomId: l.room_id ?? undefined,
            roomLabel: roomNum ? `Room ${roomNum}` : 'Room',
            // The column stores `in_progress`; the feed says it in words.
            message: `${staffName} ${action.charAt(0).toLowerCase()}${action.slice(1).replace(/\bin_progress\b/gi, 'In Progress')}`,
            timeLabel,
            status,
          };
        })
        .filter((x: any) => x.roomLabel && x.message);

      setTicketRecent(items as any);
    } catch (e) {
      console.warn('[HomeScreen] Failed to load ticket dashboard recent activity', e);
    }
  }, [isTicketDashboard, ticketDepartment, ticketActivityLimit]);

  /*
   * On every visit, not once: Home stays mounted behind the other tabs, so a
   * ticket created from Tickets never reached the counts until a restart.
   * And every minute while it is on screen, for tickets others create.
   */
  useFocusEffect(
    React.useCallback(() => {
      if (!isTicketDashboard) return;
      void refreshTicketDashboard();
      const timer = setInterval(() => void refreshTicketDashboard(), 60_000);
      return () => clearInterval(timer);
    }, [isTicketDashboard, refreshTicketDashboard])
  );

  const [portierOverview, setPortierOverview] = useState<{
    total: number;
    dirty: number;
    inProgress: number;
    cleaned: number;
    inspected: number;
    priority: number;
    progressText: string;
    latestPill?: {
      type: 'paused' | 'returnLater' | 'refused';
      roomLabel: string;
      /** The room to resume. Without it HskPortierTasksOverviewCard cannot
          wire its Resume tap — see the gate at that component's onPress. */
      roomId?: string;
      /** ISO time used for elapsed/countdown when relevant */
      timeIso?: string;
      /** Secondary line text (timer or message) */
      subText?: string;
    };
  }>({ total: 0, dirty: 0, inProgress: 0, cleaned: 0, inspected: 0, priority: 0, progressText: '0/0' });

  const [portierRows, setPortierRows] = useState<
    {
      label: string;
      count: number;
      icon: any;
      circleBg: string;
      iconTint?: string;
      flipIconHorizontal?: boolean;
    }[]
  >([]);

  const refreshPortierHome = React.useCallback(async () => {
    if (!isHskPortierUser) return;

    const roomsPM = roomsForHome.roomsPM ?? [];
    const usePMRooms = homeData.selectedShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    const sourceRooms = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);

    // HSK Portier: badge figures should reflect only rooms assigned to the logged-in user.
    // Prefer assignment userId from Supabase; fall back to matching the assigned staff name.
    const uid = session?.user?.id;
    const assignedByUserId =
      uid ? sourceRooms.filter((r) => String(r.roomAttendantAssigned?.userId ?? '') === String(uid)) : [];
    const normalizedUserName = String(safeUser?.name ?? '').trim().toLowerCase();
    const assignedByName =
      normalizedUserName.length > 0
        ? sourceRooms.filter((r) => String(r.roomAttendantAssigned?.name ?? '').trim().toLowerCase() === normalizedUserName)
        : [];
    const workingRooms = assignedByUserId.length > 0 ? assignedByUserId : assignedByName;

    const dirty = workingRooms.filter((r) => r.houseKeepingStatus === 'Dirty').length;
    const inProgress = workingRooms.filter((r) => r.houseKeepingStatus === 'InProgress').length;
    const cleaned = workingRooms.filter((r) => r.houseKeepingStatus === 'Cleaned').length;
    const inspected = workingRooms.filter((r) => r.houseKeepingStatus === 'Inspected').length;
    const total = dirty + inProgress + cleaned + inspected;
    const priority = workingRooms.filter((r) => !!r.isPriority).length;

    // Figma shows "2/8" as progress text (completed-ish). We treat Cleaned+Inspected as "done".
    const done = cleaned + inspected;
    const progressText = `${done}/${total || 0}`;

    // Latest pill (under progress bar): choose most recent of Pause / Return Later / Refuse Service.
    let pausedRoomLabel: string | undefined;
    let pausedStartedAtIso: string | undefined;
    try {
      const uid = session?.user?.id;
      if (uid) {
        const paused = await getLatestPausedAssignment(uid, homeData.selectedShift);
        if (paused) {
          const room = workingRooms.find((r) => r.id === paused.roomId);
          if (room?.roomNumber) pausedRoomLabel = `Room ${room.roomNumber}`;
          // Prefer the persisted pause start time on the room record when available; fallback to assignment updated_at.
          const roomPausedAt = (room as any)?.pausedAt as string | null | undefined;
          pausedStartedAtIso = roomPausedAt ?? paused.updatedAt ?? undefined;
        }
      }
    } catch (e) {
      // Non-blocking; UI can render without paused row.
    }

    // Fallback: show any paused room (persisted on room record) even when assignment isn't paused.
    if (!pausedRoomLabel) {
      const pausedRooms = workingRooms
        .filter((r) => Boolean((r as any)?.pausedAt))
        .map((r) => ({ r, t: new Date(String((r as any).pausedAt)).getTime() }))
        .filter((x) => Number.isFinite(x.t))
        .sort((a, b) => b.t - a.t);
      const top = pausedRooms[0]?.r;
      if (top?.roomNumber) {
        pausedRoomLabel = `Room ${top.roomNumber}`;
        pausedStartedAtIso = String((top as any).pausedAt);
      }
    }

    // Return Later candidate (most recent returnLaterAt)
    let returnLaterRoomLabel: string | undefined;
    let returnLaterAtIso: string | undefined;
    const returnLaterRooms = workingRooms
      .filter((r) => Boolean((r as any)?.returnLaterAt))
      .map((r) => ({ r, t: new Date(String((r as any).returnLaterAt)).getTime() }))
      .filter((x) => Number.isFinite(x.t))
      .sort((a, b) => b.t - a.t);
    const topReturnLater = returnLaterRooms[0]?.r;
    if (topReturnLater?.roomNumber) {
      returnLaterRoomLabel = `Room ${topReturnLater.roomNumber}`;
      returnLaterAtIso = String((topReturnLater as any).returnLaterAt);
    }

    // Refuse Service candidate (most recent refuse_service_at, fallback to any with reason)
    let refuseServiceRoomLabel: string | undefined;
    let refuseServiceTimeIso: string | undefined;
    let refuseServiceText: string | undefined;
    const refusedRooms = workingRooms
      .filter((r) => Boolean((r as any)?.refuseServiceReason) || Boolean((r as any)?.refuseServiceAt))
      .map((r) => ({ r, t: new Date(String((r as any).refuseServiceAt ?? 0)).getTime() }))
      .sort((a, b) => (Number.isFinite(b.t) ? b.t : 0) - (Number.isFinite(a.t) ? a.t : 0));
    const topRefused = refusedRooms[0]?.r;
    if (topRefused?.roomNumber) {
      refuseServiceRoomLabel = `Room ${topRefused.roomNumber}`;
      const tIso = (topRefused as any).refuseServiceAt as string | null | undefined;
      refuseServiceTimeIso = tIso ? String(tIso) : undefined;
      const reason = (topRefused as any).refuseServiceReason as string | null | undefined;
      refuseServiceText = reason ? String(reason) : '—';
    }

    const candidates: {
      type: 'paused' | 'returnLater' | 'refused';
      roomId?: string;
      roomLabel?: string;
      timeIso?: string;
      timeMs: number;
      subText?: string;
    }[] = [
      {
        type: 'paused',
        roomId: pausedRoomLabel ? (workingRooms.find((r) => `Room ${r.roomNumber}` === pausedRoomLabel)?.id ?? undefined) : undefined,
        roomLabel: pausedRoomLabel,
        timeIso: pausedStartedAtIso,
        timeMs: pausedStartedAtIso ? new Date(pausedStartedAtIso).getTime() : -1,
      },
      {
        type: 'returnLater',
        roomId: returnLaterRoomLabel ? (workingRooms.find((r) => `Room ${r.roomNumber}` === returnLaterRoomLabel)?.id ?? undefined) : undefined,
        roomLabel: returnLaterRoomLabel,
        timeIso: returnLaterAtIso,
        timeMs: returnLaterAtIso ? new Date(returnLaterAtIso).getTime() : -1,
      },
      {
        type: 'refused',
        roomId: refuseServiceRoomLabel ? (workingRooms.find((r) => `Room ${r.roomNumber}` === refuseServiceRoomLabel)?.id ?? undefined) : undefined,
        roomLabel: refuseServiceRoomLabel,
        timeIso: refuseServiceTimeIso,
        timeMs: refuseServiceTimeIso ? new Date(refuseServiceTimeIso).getTime() : -1,
        subText: refuseServiceText,
      },
    ].filter((c) => Boolean(c.roomLabel)) as any;

    candidates.sort((a, b) => (Number.isFinite(b.timeMs) ? b.timeMs : -1) - (Number.isFinite(a.timeMs) ? a.timeMs : -1));
    const latest = candidates[0];

    setPortierOverview({
      total,
      dirty,
      inProgress,
      cleaned,
      inspected,
      priority,
      progressText,
      latestPill: latest?.roomLabel
        ? {
            type: latest.type,
            roomLabel: latest.roomLabel,
            roomId: latest.roomId,
            timeIso: latest.timeIso,
            subText: latest.subText,
          }
        : undefined,
    });

    const flagged = workingRooms.filter((r) => !!r.flagged).length;
    const stayover = workingRooms.filter((r) => r.frontOfficeStatus === 'Stayover').length;
    const turndown = workingRooms.filter((r) => r.frontOfficeStatus === 'Turndown').length;
    const departures = workingRooms.filter((r) => r.frontOfficeStatus === 'Departure' || r.frontOfficeStatus === 'Arrival/Departure').length;
    const arrivals = workingRooms.filter((r) => r.frontOfficeStatus === 'Arrival' || r.frontOfficeStatus === 'Arrival/Departure').length;
    const baseRows = [
      { label: 'Flagged', count: flagged, icon: require('../../../../assets/icons/flag.png'), circleBg: '#ffebeb', iconTint: '#f92424' },
      {
        label: 'Stayover',
        count: stayover,
        icon: require('../../../../assets/icons/rooms-icon.png'),
        circleBg: '#4a91fc',
        iconTint: '#ffffff',
      },
      {
        label: 'Turndowns',
        count: turndown,
        icon: require('../../../../assets/icons/moon.png'),
        circleBg: '#7c3aed',
      },
      {
        label: 'Departures',
        count: departures,
        icon: require('../../../../assets/icons/spear-arrow.png'),
        circleBg: '#ffebeb',
        iconTint: '#f92424',
      },
      {
        label: 'Arrivals',
        count: arrivals,
        icon: require('../../../../assets/icons/spear-arrow.png'),
        circleBg: '#daf4e8',
        iconTint: '#41d541',
        flipIconHorizontal: true,
      },
    ];

    setPortierRows(baseRows);
  }, [isHskPortierUser, roomsForHome, homeData.selectedShift, session?.user?.id, safeUser?.name]);

  useEffect(() => {
    void refreshPortierHome();
  }, [refreshPortierHome]);


  const handleShiftToggle = (shift: ShiftType) => {
    setHomeData(prev => ({ ...prev, selectedShift: shift }));
    // Reset filters and search when shift changes
    setActiveFilters(undefined);
    setSearchQuery('');
  };

  const handleSearch = (text: string) => {
    setSearchQuery(text);
  };

  const handleFilterPress = () => {
    setShowFilterModal(true);
  };




  const handleCategoryPress = (category: CategorySection) => {
    const uiShift = homeData.selectedShift;
    const roomsPM = roomsForHome.roomsPM ?? [];
    const usePMRooms = uiShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    const sourceRooms = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);
    const uid = session?.user?.id;
    navigation.navigate('(rooms)/index', {
      showBackButton: true,
      filters: activeFilters,
      categoryFilter: { category: category.name },
      selectedShift: effectiveShift,
      prioritizeMyAssignedRooms: isHskPortierUser ? true : false,
    } as any);
  };

  /** When user taps a status badge (e.g. cleaned[2] under Flagged), filter and show only those rooms. */
  const handleStatusPress = (category: CategorySection, roomState: keyof import('../types/home.types').RoomStatus) => {
    const uiShift = homeData.selectedShift;
    const roomsPM = roomsForHome.roomsPM ?? [];
    const usePMRooms = uiShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    const sourceRooms = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);
    const uid = session?.user?.id;
    navigation.navigate('(rooms)/index', {
      showBackButton: true,
      filters: activeFilters,
      categoryFilter: { category: category.name, roomState },
      selectedShift: effectiveShift,
      prioritizeMyAssignedRooms: isHskPortierUser ? true : false,
    } as any);
  };

  /** When user taps priority badge, filter and show only priority rooms for that category. */
  const handlePriorityPress = (category: CategorySection) => {
    const uiShift = homeData.selectedShift;
    const roomsPM = roomsForHome.roomsPM ?? [];
    const usePMRooms = uiShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    const sourceRooms = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);
    const uid = session?.user?.id;
    navigation.navigate('(rooms)/index', {
      showBackButton: true,
      filters: activeFilters,
      categoryFilter: { category: category.name, roomState: 'priority' },
      selectedShift: effectiveShift,
      prioritizeMyAssignedRooms: isHskPortierUser ? true : false,
    } as any);
  };

  const buildCategory = (name: CategorySection['name'], id: string, borderColor: string, rooms: RoomCardData[]): CategorySection => {
    const status = {
      dirty: 0,
      inProgress: 0,
      cleaned: 0,
      inspected: 0,
    };

    rooms.forEach((room) => {
      if (room.houseKeepingStatus === 'Dirty') status.dirty += 1;
      if (room.houseKeepingStatus === 'InProgress') status.inProgress += 1;
      if (room.houseKeepingStatus === 'Cleaned') status.cleaned += 1;
      if (room.houseKeepingStatus === 'Inspected') status.inspected += 1;
    });

    const priority = rooms.reduce((sum, r) => sum + (r.isPriority ? 1 : 0), 0);

    return {
      id,
      name,
      total: rooms.length,
      priority,
      borderColor,
      status,
    };
  };

  const derivedCategories = useMemo(() => {
    const roomsPM = roomsForHome.roomsPM ?? [];
    // Match the AM/PM toggle, not `effectiveShift` (which can force AM during morning hours for fetch).
    const uiShift = homeData.selectedShift;
    const usePMRooms = uiShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    const sourceRooms = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);
    
    // Home stats reflect the floors chosen in the filter sheet. They used to
    // ignore it — the filter only took effect after navigating to the rooms
    // list, so applying it here looked like nothing had happened.
    let rooms = filterRoomsBySelectedFloors(sourceRooms, activeFilters?.floors);

    // Only HSK Portier stats are scoped to the signed-in user's assigned rooms.
    if (isHskPortierUser) {
      // Prefer assignment userId from Supabase; fall back to assigned name match.
      const uid = session?.user?.id;
      const assignedByUserId =
        uid ? rooms.filter((r) => String(r.roomAttendantAssigned?.userId ?? '') === String(uid)) : [];
      const normalizedName = String(safeUser?.name ?? '').trim().toLowerCase();
      const assignedByName =
        normalizedName
          ? rooms.filter((r) => String(r.roomAttendantAssigned?.name ?? '').trim().toLowerCase() === normalizedName)
          : [];
      const assignedOnly = assignedByUserId.length > 0 ? assignedByUserId : assignedByName;
      rooms = assignedOnly;
    }

    const categories: CategorySection[] = [];

    if (uiShift === 'PM') {
      // PM shift: Flagged, Arrivals, Departures, Turndown
      const flaggedRooms = rooms.filter((r) => !!r.flagged);
      const arrivalRooms = rooms.filter(
        (r) => r.frontOfficeStatus === 'Arrival' || r.frontOfficeStatus === 'Arrival/Departure'
      );
      const departureRooms = rooms.filter(
        (r) => r.frontOfficeStatus === 'Departure' || r.frontOfficeStatus === 'Arrival/Departure'
      );
      const turndownRooms = rooms.filter((r) => r.frontOfficeStatus === 'Turndown');
      categories.push(buildCategory('Flagged', 'flagged', '#6e1eee', flaggedRooms));
      categories.push(buildCategory('Arrivals', 'arrivals', '#41d541', arrivalRooms));
      categories.push(buildCategory('Departures', 'departures', '#f92424', departureRooms));
      categories.push(buildCategory('Turndown', 'turndown', '#4a91fc', turndownRooms));
    } else {
      // AM shift: Flagged, Arrivals, StayOvers — Figma 2702:3231, in that order.
      // Departures is deliberately absent: the design's third card is StayOvers,
      // so a Departures card here pushed StayOvers below the fold. Turndown is a
      // PM bucket and is filtered out of the AM room set entirely.
      rooms = rooms.filter((r) => r.frontOfficeStatus !== 'Turndown');
      const flaggedRooms = rooms.filter((r) => !!r.flagged);
      const arrivalRooms = rooms.filter((r) => r.frontOfficeStatus === 'Arrival' || r.frontOfficeStatus === 'Arrival/Departure');
      const stayOverRooms = rooms.filter((r) => r.frontOfficeStatus === 'Stayover');
      categories.push(buildCategory('Flagged', 'flagged', '#6e1eee', flaggedRooms));
      categories.push(buildCategory('Arrivals', 'arrivals', '#41d541', arrivalRooms));
      categories.push(buildCategory('StayOvers', 'stayovers', '#8d908d', stayOverRooms));
    }

    return categories;
  }, [homeData.selectedShift, roomsForHome, assignedRoomIdsOrdered, session?.user?.id, safeUser?.name, isHskPortierUser, activeFilters]);

  /*
   * Sync route filters -> local state.
   *
   * Compared by value, not by reference. The dependency is an object read off
   * `route.params` — navigation can hand back a fresh object for the same
   * filters, and this effect then set state to it, re-rendered, read a fresh
   * object again and set state again. That is the shape of "Maximum update
   * depth exceeded", and it only bites when the screen is entered *with*
   * filters, which is why it does not reproduce on a plain launch.
   */
  useEffect(() => {
    const routeFilters = (route.params as any)?.filters as FilterState | undefined;
    if (!routeFilters) return;
    setActiveFilters((prev) =>
      JSON.stringify(prev) === JSON.stringify(routeFilters) ? prev : routeFilters
    );
  }, [(route.params as any)?.filters]);

  // Update visible home categories based on derived data. Same bail-out: the
  // memo returns a fresh array whenever any of its seven inputs changes
  // identity, and writing it back unconditionally re-renders on each one.
  useEffect(() => {
    setHomeData((prev) =>
      JSON.stringify(prev.categories) === JSON.stringify(derivedCategories)
        ? prev
        : { ...prev, categories: derivedCategories }
    );
  }, [derivedCategories]);

  // One fetch, not two. There was an identical `useEffect` beside this with the
  // same body and the same deps; `useFocusEffect` already runs on mount, so
  // every mount and every shift change fired the whole pipeline twice.
  useFocusEffect(
    React.useCallback(() => {
      fetchRooms(effectiveShift);
    }, [effectiveShift, fetchRooms])
  );

  // Live, as the Rooms list: a room's change patches its card in place, an
  // assignment change reloads quietly — the dashboard counts follow.
  // A stay changing (the PMS, the back office) reloads quietly too: guests,
  // ETA/ETD and front office status are on the cards.
  useLiveRoomChanges(() => void fetchRooms(effectiveShift, { force: true, silent: true }), {
    reservations: true,
    isRelevant: (change) => {
      if (change.table === 'rooms' && change.event === 'UPDATE') {
        applyRoomRow(change.row);
        return false;
      }
      return true;
    },
  });

  const onRefresh = React.useCallback(async () => {
    setRefreshing(true);
    // Pull-to-refresh means "go and look", so it ignores the staleness window.
    await fetchRooms(effectiveShift, { force: true });
    await refreshTicketDashboard();
    await refreshPortierHome();
    setRefreshing(false);
  }, [fetchRooms, effectiveShift, refreshTicketDashboard, refreshPortierHome]);

  // Calculate filter counts from homeData (use derivedCategories when categories not yet synced for current shift)
  const filterCounts: FilterCounts = useMemo(() => {
    const categoriesForCounts = homeData.categories.length > 0 ? homeData.categories : derivedCategories;

    // Aggregate counts from all categories
    const roomStates = {
      dirty: 0,
      inProgress: 0,
      cleaned: 0,
      inspected: 0,
      priority: 0,
      paused: 0,
      refused: 0,
      returnLater: 0,
    };

    const guests = {
      arrivals: 0,
      departures: 0,
      turnDown: 0,
      stayOver: 0,
    };
    let totalRooms = 0;

    const roomsPM = roomsForHome.roomsPM ?? [];
    const usePMRooms = homeData.selectedShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    const sourceRooms = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);

    // HSK Portier: filter stats should reflect rooms assigned to the logged-in staff member.
    const normalizedUserName = String(homeData.user?.name ?? '').trim().toLowerCase();
    const roomsAssignedByName =
      isHskPortierUser && normalizedUserName.length > 0
        ? sourceRooms.filter(
            (r) => String(r.roomAttendantAssigned?.name ?? '').trim().toLowerCase() === normalizedUserName
          )
        : [];
    const workingRooms = roomsAssignedByName.length > 0 ? roomsAssignedByName : sourceRooms;

    if (!isHskPortierUser) {
      categoriesForCounts.forEach((category) => {
        // Room state counts
        roomStates.dirty += category.status.dirty;
        roomStates.inProgress += category.status.inProgress;
        roomStates.cleaned += category.status.cleaned;
        roomStates.inspected += category.status.inspected;
        if (category.priority) {
          roomStates.priority += category.priority;
        }

        // Guest counts based on category name
        if (category.name === 'Arrivals') {
          guests.arrivals += category.total;
        } else if (category.name === 'StayOvers') {
          guests.stayOver += category.total;
        } else if (category.name === 'Turndown') {
          guests.turnDown += category.total;
        }
        totalRooms += category.total;
      });
    } else {
      roomStates.dirty = workingRooms.filter((r) => r.houseKeepingStatus === 'Dirty').length;
      roomStates.inProgress = workingRooms.filter((r) => r.houseKeepingStatus === 'InProgress').length;
      roomStates.cleaned = workingRooms.filter((r) => r.houseKeepingStatus === 'Cleaned').length;
      roomStates.inspected = workingRooms.filter((r) => r.houseKeepingStatus === 'Inspected').length;
      roomStates.priority = workingRooms.filter((r) => !!r.isPriority).length;

      guests.arrivals = workingRooms.filter((r) => r.frontOfficeStatus === 'Arrival' || r.frontOfficeStatus === 'Arrival/Departure').length;
      guests.stayOver = workingRooms.filter((r) => r.frontOfficeStatus === 'Stayover').length;
      guests.turnDown = workingRooms.filter((r) => r.frontOfficeStatus === 'Turndown').length;
      totalRooms = workingRooms.length;
    }

    // Persisted room state badges (Pause / Refuse Service / Return Later) live on the room record.
    workingRooms.forEach((r) => {
      if ((r as any)?.pausedAt) roomStates.paused += 1;
      if ((r as any)?.returnLaterAt) roomStates.returnLater += 1;
      if ((r as any)?.refuseServiceReason || (r as any)?.refuseServiceAt) roomStates.refused += 1;
    });

    const reservations = {
      occupied: 0,
      vacant: 0,
    };
    workingRooms.forEach((r) => {
      if (r.reservationStatus === 'Vacant') reservations.vacant += 1;
      else if (r.reservationStatus === 'Occupied') reservations.occupied += 1;
    });

    // Calculate departures from actual room data for current shift
    const departureRooms = workingRooms.filter(
      (r) => r.frontOfficeStatus === 'Departure' || r.frontOfficeStatus === 'Arrival/Departure'
    );
    guests.departures = departureRooms.length;

    // Calculate floor counts from first digit of room number (101->1, 305->3, 507->5)
    const floorCounts: Record<number, number> = {};
    workingRooms.forEach((room) => {
      const floor = getFloorFromRoomNumber(room.roomNumber);
      if (floor !== null) {
        floorCounts[floor] = (floorCounts[floor] || 0) + 1;
      }
    });

    const floors: Record<string, number> = {
      all: Object.values(floorCounts).reduce((sum, n) => sum + n, 0),
      ...Object.fromEntries(Object.entries(floorCounts).map(([k, v]) => [k, v])),
    };

    return { roomStates, guests, floors, totalRooms, reservations };
  }, [homeData.categories, derivedCategories, homeData.selectedShift, roomsForHome]);

  /*
   * Engineering → Floors (Figma 3843:52): the hotel's room floors, highest
   * first, from the same per-floor counts the filter sheet shows; then the
   * levels without rooms. Those are a fixed list for now (user, 2026-11-17).
   */
  /** Room floors with counts, highest first. */
  const roomFloorOptions = useMemo(
    () =>
      Object.entries(filterCounts.floors ?? {})
        .filter(([key, count]) => key !== 'all' && count > 0 && !Number.isNaN(Number(key)))
        .sort(([a], [b]) => Number(b) - Number(a))
        .map(([label, count]) => ({ label, count })),
    [filterCounts.floors]
  );

  /** Each floor's technicians (Engineering), most rooms first — shown on its row. */
  const assigneesByFloor = useMemo(() => {
    const roomsPM = roomsForHome.roomsPM ?? [];
    const usePMRooms = homeData.selectedShift === 'PM' && roomsPM.length > 0;
    const source = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);
    const byFloor = new Map<string, Map<string, { name: string; avatar?: string; rooms: number }>>();
    for (const room of source) {
      const tech = room.assignees?.engineering;
      const floor = getFloorFromRoomNumber(room.roomNumber);
      if (!tech?.userId || floor === null) continue;
      const people = byFloor.get(String(floor)) ?? new Map();
      const entry = people.get(tech.userId) ?? { name: tech.name, avatar: tech.avatar, rooms: 0 };
      entry.rooms += 1;
      people.set(tech.userId, entry);
      byFloor.set(String(floor), people);
    }
    const out = new Map<string, { name: string; avatar?: string; others: number }>();
    for (const [floor, people] of byFloor) {
      const sorted = [...people.values()].sort((a, b) => b.rooms - a.rooms);
      out.set(floor, { name: sorted[0].name, avatar: sorted[0].avatar, others: sorted.length - 1 });
    }
    return out;
  }, [roomsForHome, homeData.selectedShift]);

  /** Each floor's technicians and the rooms each holds there — what Unassign takes back. */
  const holdersByFloor = useMemo(() => {
    const roomsPM = roomsForHome.roomsPM ?? [];
    const usePMRooms = homeData.selectedShift === 'PM' && roomsPM.length > 0;
    const source = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);
    const byFloor = new Map<string, Map<string, string[]>>();
    for (const room of source) {
      const tech = room.assignees?.engineering;
      const floor = getFloorFromRoomNumber(room.roomNumber);
      if (!tech?.userId || floor === null || !room.id) continue;
      const people = byFloor.get(String(floor)) ?? new Map<string, string[]>();
      people.set(tech.userId, [...(people.get(tech.userId) ?? []), room.id]);
      byFloor.set(String(floor), people);
    }
    return byFloor;
  }, [roomsForHome, homeData.selectedShift]);

  /** The shift's rooms by floor — what Assign Floor gives a technician. */
  const roomIdsByFloor = useMemo(() => {
    const roomsPM = roomsForHome.roomsPM ?? [];
    const usePMRooms = homeData.selectedShift === 'PM' && roomsPM.length > 0;
    const source = usePMRooms ? roomsPM : (roomsForHome.rooms ?? []);
    const byFloor = new Map<string, string[]>();
    for (const room of source) {
      const floor = getFloorFromRoomNumber(room.roomNumber);
      if (floor === null || !room.id) continue;
      const key = String(floor);
      byFloor.set(key, [...(byFloor.get(key) ?? []), room.id]);
    }
    return byFloor;
  }, [roomsForHome, homeData.selectedShift]);

  const floorRows: FloorRow[] = useMemo(() => {
    if (!chrome.floors) return [];
    // Assigning is the leads' (Director, Supervisors); technicians get View Rooms only.
    const canAssignFloors = assignment.key === 'engineering' && assignment.canAssign;
    // Levels without rooms (Kitchen, Spa…) will have their own checklists; rooms first (user, 2026-11-20).
    const assignSoon = canAssignFloors
      ? () => toast.show('Kitchen, Spa and the other areas come next — for now, floors with rooms.', { type: 'info', title: 'Assign Floor' })
      : undefined;
    // View Rooms opens the Rooms tab on that floor (its floor bar, Figma 4684:62).
    const roomFloors = roomFloorOptions.map(({ label, count }) => ({
      label,
      caption: `${count} ${count === 1 ? 'Room' : 'Rooms'}`,
      onViewRooms: () =>
        navigation.navigate('(rooms)/index', {
          selectedShift: homeData.selectedShift,
          filters: {
            roomStates: { dirty: false, inProgress: false, cleaned: false, inspected: false, priority: false },
            guests: { arrivals: false, departures: false, turnDown: false, stayOver: false },
            reservations: { occupied: false, vacant: false },
            floors: { all: false, [label]: true },
          },
        } as any),
      // Every room on the floor to one technician, for the shift on screen.
      // Nobody on it → the picker; someone → Reassign Floor / Unassign (the
      // app-wide workflow, client 2026-11-28).
      onAssign: canAssignFloors
        ? (anchor: AnchorRect | null) => {
            const pick = () => setFloorToAssign({ label, roomIds: roomIdsByFloor.get(label) ?? [] });
            const holders = holdersByFloor.get(label);
            const who = assigneesByFloor.get(label);
            if (!holders || holders.size === 0 || !who) {
              pick();
              return;
            }
            showFloorMenu({
              anchor,
              what: `Floor ${label}`,
              assigneeName: who.others > 0 ? null : who.name,
              reassignLabel: 'Reassign Floor',
              onReassign: pick,
              onUnassign: async () => {
                const shift = homeData.selectedShift === 'PM' ? 'PM' : 'AM';
                for (const [userId, roomIds] of holders) {
                  await unassignRoomsFromStaff(roomIds, userId, shift, 'engineering');
                }
                await fetchRooms(effectiveShift, { force: true, silent: true });
              },
            });
          }
        : undefined,
      assignee: assigneesByFloor.get(label),
    }));
    const levelsWithoutRooms: FloorRow[] = [
      { label: '-2', caption: 'Kitchen, HSK Office', onAssign: assignSoon },
      { label: '-1', caption: 'Technical Room', onAssign: assignSoon },
    ];
    return [...roomFloors, ...levelsWithoutRooms];
  }, [chrome.floors, roomFloorOptions, navigation, homeData.selectedShift, toast, assignment.key, assignment.canAssign, roomIdsByFloor, assigneesByFloor, holdersByFloor, showFloorMenu, fetchRooms, effectiveShift]);

  const handleFloorTechnicianSelect = async (staffId: string, member?: { name?: string }) => {
    const floor = floorToAssign;
    setFloorToAssign(null);
    if (!floor) return;
    if (floor.roomIds.length === 0) {
      toast.show(`Floor ${floor.label} has no rooms to assign.`, { type: 'error' });
      return;
    }
    const shift = homeData.selectedShift === 'PM' ? 'PM' : 'AM';
    try {
      await assignRoomsToStaff(floor.roomIds, staffId, shift, 'engineering');
      toast.show(
        `${floor.roomIds.length} ${floor.roomIds.length === 1 ? 'room' : 'rooms'} on floor ${floor.label} assigned${member?.name ? ` to ${member.name}` : ''} (${shift}).`,
        { type: 'success', title: 'Floor assigned' }
      );
      await fetchRooms(effectiveShift, { force: true, silent: true });
    } catch (e) {
      toast.show(e instanceof Error ? e.message : 'The floor could not be assigned.', { type: 'error', duration: 4500 });
    }
  };

  /*
   * What this Home shows, for the assistant: "I can read 18 on my Home screen"
   * should be something it can see (tester feedback). The same figures the
   * cards draw, for whichever Home this viewer has.
   */
  const assistantFacts = useMemo<ScreenFact[]>(() => {
    const facts: ScreenFact[] = [{ label: 'Shift shown', value: homeData.selectedShift }];
    if (shiftLock.offShift) {
      facts.push({ label: 'Notice', value: `You have no ${shiftLock.offShift.shift} shift` });
      return facts;
    }
    if (isTicketDashboard) {
      facts.push(
        { label: 'Tickets overview (open, plus the last 30 days)', value: ticketCounts.total },
        { label: 'Priority tickets', value: ticketCounts.priority },
        { label: 'Unsolved tickets', value: ticketCounts.unsolved },
        { label: 'Solved tickets', value: ticketCounts.solved },
        { label: 'Out of order', value: ticketCounts.outOfOrder },
      );
      return facts;
    }
    if (isHskPortierUser) {
      facts.push(
        { label: 'My rooms', value: portierOverview.total },
        { label: 'Done (cleaned + inspected)', value: portierOverview.progressText },
        { label: 'Dirty', value: portierOverview.dirty },
        { label: 'In progress', value: portierOverview.inProgress },
        { label: 'Cleaned', value: portierOverview.cleaned },
        { label: 'Inspected', value: portierOverview.inspected },
        { label: 'Priority', value: portierOverview.priority },
        ...portierRows.map((r) => ({ label: r.label, value: r.count })),
      );
      return facts;
    }
    const { roomStates, guests, reservations, totalRooms } = filterCounts;
    facts.push({ label: 'Rooms on this shift', value: totalRooms ?? 0 });
    for (const c of derivedCategories) {
      const detail = `dirty ${c.status.dirty}, in progress ${c.status.inProgress}, cleaned ${c.status.cleaned}, inspected ${c.status.inspected}`;
      facts.push({
        label: `${c.name} card`,
        value: `${c.total} rooms (${detail}${c.priority ? `, priority ${c.priority}` : ''})`,
      });
    }
    facts.push(
      { label: 'Stayovers', value: guests.stayOver },
      { label: 'Arrivals', value: guests.arrivals },
      { label: 'Departures', value: guests.departures },
      { label: 'Turndowns', value: guests.turnDown ?? 0 },
      { label: 'Dirty', value: roomStates.dirty },
      { label: 'In progress', value: roomStates.inProgress },
      { label: 'Cleaned', value: roomStates.cleaned },
      { label: 'Inspected', value: roomStates.inspected },
      { label: 'Priority', value: roomStates.priority },
      { label: 'Paused', value: roomStates.paused ?? 0 },
      { label: 'Return later', value: roomStates.returnLater ?? 0 },
      { label: 'Refused service', value: roomStates.refused ?? 0 },
      { label: 'Occupied', value: reservations?.occupied ?? 0 },
      { label: 'Vacant', value: reservations?.vacant ?? 0 },
    );
    return facts;
  }, [
    homeData.selectedShift,
    shiftLock.offShift,
    isTicketDashboard,
    ticketCounts,
    isHskPortierUser,
    portierOverview,
    portierRows,
    filterCounts,
    derivedCategories,
  ]);

  useAssistantScreen('Home', assistantFacts);

  /**
   * "See Rooms" in the filter sheet.
   *
   * This used to only call setActiveFilters, so picking floors and pressing the
   * button stored the selection and closed the sheet — and nothing happened.
   * The filter was applied only later, incidentally, when the user tapped a
   * category card, because those pass `activeFilters` along in their navigation
   * params.
   *
   * Applying it navigated to the rooms list for a while, which moved the user
   * off the screen they were filtering. It now applies in place: the category
   * cards re-derive from the selected floors and the sheet closes.
   *
   * Tapping a card still carries `activeFilters` through to the rooms list, so
   * drilling in keeps the same selection.
   */
  const handleGoToResults = (filters: FilterState) => {
    // An empty selection (the sheet's Reset) means no filter at all.
    if (!hasAnyActiveFilter(filters)) {
      clearHomeFilters();
      return;
    }
    setActiveFilters(filters);
  };

  /** Drop every Home filter, including one that arrived in the route params. */
  const clearHomeFilters = () => {
    setActiveFilters(undefined);
    (navigation as unknown as { setParams: (p: Record<string, unknown>) => void }).setParams({
      filters: undefined,
    });
  };

  const handleAdvanceFilter = () => {
    // TODO: Navigate to advanced filter screen when implemented
    // TODO: navigate to the advanced filter screen when it exists.
  };

  /*
   * Temporary. Three rounds of hardening have not stopped the "Maximum update
   * depth exceeded" report from this screen, and it does not reproduce here —
   * not on any of the four home variants, and not when the screen is entered
   * with filters already applied. So stop guessing and have the screen name the
   * culprit where it actually happens. Remove once it has reported once.
   */
  useRenderLoopProbe('HomeScreen', {
    homeData,
    'homeData.user': homeData.user,
    'homeData.categories': homeData.categories,
    activeFilters,
    searchQuery,
    headerBottom,
    showFilterModal,
    refreshing,
    assignedRoomIdsOrdered,
    ticketCounts,
    ticketRecent,
    ticketActivityLimit,
    portierOverview,
    portierRows,
    derivedCategories,
    filterCounts,
    roomsForHome,
    roomsStoreData,
    profile,
    sessionFallback,
    session,
    safeUser,
    chrome,
    styles,
    refreshTicketDashboard,
    refreshPortierHome,
    'route.params': route.params,
    'route.params.filters': (route.params as any)?.filters,
  });

  return (
    <View style={[
      styles.container,
      homeData.selectedShift === 'PM' && styles.containerPM
    ]}>
      {(roomsLoading && !roomsStoreData) ? <LoadingOverlay fullScreen message="Loading…" /> : null}
      {(session && userLoading && !profile) ? <LoadingOverlay fullScreen message="Loading profile…" /> : null}
      <KeyboardAvoidingView
        style={styles.keyboardAvoidingView}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 0 : 0}
      >
        {/* Header and search sit in the flex flow. They used to be absolutely
            positioned on top of the ScrollView, which forced the content to
            compensate with paddingTop: (180 + 14 + 59) * scaleX — a magic sum
            repeated in three more places. */}
        {/* Measured alone. Wrapping the search bar in here too made the height
            change when the modal opened, since the search bar unmounts then. */}
        <View onLayout={(e) => setHeaderBottom(e.nativeEvent.layout.height)}>
          <HomeHeader
            name={safeUser?.name}
            role={safeUser?.role}
            avatarUrl={safeUser?.avatar}
            shift={homeData.selectedShift}
            onShiftChange={shiftLock.locked ? undefined : handleShiftToggle}
          />
        </View>

        {!showFilterModal && (
          <SearchAndFilterBar
            value={searchQuery}
            onChangeText={handleSearch}
            onFilterPress={handleFilterPress}
            placeholderLead="Search"
            placeholderRest={
              chrome.searchTarget === 'tickets' ? 'Tickets, Rooms, Floors etc' : 'Rooms, Guests, Floors etc'
            }
            size={chrome.searchSize}
            className="px-lg py-md"
          />
        )}

        {/* A room attendant off the shift that is on now: say so, and when theirs is. */}
        {shiftLock.offShift ? (
          <OffShiftNotice info={shiftLock.offShift} onDark={homeData.selectedShift === 'PM'} />
        ) : (
        <View style={styles.scrollContainer}>
          <ScrollView
            style={styles.scrollView}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
            scrollEnabled={true}
            keyboardShouldPersistTaps="handled"
            refreshControl={
              <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
            }
          >
            {/* Says a filter is on and clears it — it used to be invisible. */}
            {!isTicketDashboard && hasAnyActiveFilter(activeFilters) ? (
              <View style={{ paddingTop: 8 * scaleX, paddingBottom: 4 * scaleX }}>
                <ActiveFiltersBar
                  parts={describeActiveFilters(activeFilters)}
                  onClear={clearHomeFilters}
                  scaleX={scaleX}
                />
              </View>
            ) : null}
            {isTicketDashboard ? (
              <>
                <View style={{ paddingTop: 12 * scaleX, paddingBottom: 24 * scaleX }}>
                  {chrome.ticketsTitle ? <Text style={[styles.ticketDashboardTitle]}>Tickets Overview</Text> : null}
                  {/*
                    Each circle opens the tickets it counted: the department's, not
                    only the viewer's (Tom saw Sara's Engineering tickets counted
                    here, then an empty list — it was filtered to "assigned to me").
                  */}
                  <TicketsOverviewCard
                    total={ticketCounts.total}
                    priority={ticketCounts.priority}
                    unsolved={ticketCounts.unsolved}
                    solved={ticketCounts.solved}
                    outOfOrder={ticketCounts.outOfOrder}
                    onPressPriority={() => {
                      navigation.navigate('(tickets)/index' as any, {
                        initialTab: 'all',
                        category: ticketDepartment ?? undefined,
                        statusFilter: 'priority',
                      });
                    }}
                    onPressUnsolved={() => {
                      navigation.navigate('(tickets)/index' as any, {
                        initialTab: 'all',
                        category: ticketDepartment ?? undefined,
                        statusFilter: 'unsolved',
                      });
                    }}
                    onPressSolved={() => {
                      navigation.navigate('(tickets)/index' as any, {
                        initialTab: 'all',
                        category: ticketDepartment ?? undefined,
                        statusFilter: 'done',
                      });
                    }}
                    onPressOutOfOrder={() => {
                      navigation.navigate('(tickets)/index' as any, {
                        initialTab: 'all',
                        category: ticketDepartment ?? undefined,
                        statusFilter: 'ofo',
                      });
                    }}
                  />

                  {chrome.floors ? (
                    <>
                      {/* Figma 3843:52 — "Floors" (3856:1010) and the list (4686:524). */}
                      <Text style={[styles.ticketDashboardRecentTitle, styles.floorsTitle, pm && { color: pm.text }]}>Floors</Text>
                      <FloorsOverviewCard floors={floorRows} />
                    </>
                  ) : null}

                  {chrome.recentActivity ? (
                  <>
                  <Text style={[styles.ticketDashboardRecentTitle, pm && { color: pm.text }]}>Recent activity</Text>
                  {ticketRecent.length === 0 ? (
                    <TicketActivityItem
                      roomLabel="—"
                      message="No recent ticket activity"
                      timeLabel=""
                      status="neutral"
                    />
                  ) : (
                    ticketRecent.map((it) => (
                      <TicketActivityItem
                        key={it.id}
                        roomLabel={it.roomLabel}
                        message={it.message}
                        timeLabel={it.timeLabel}
                        status={it.status}
                        // Opens that room's details (engineering, dining).
                        onPress={
                          it.roomId
                            ? () => router.push({ pathname: '/room/[roomId]', params: { roomId: it.roomId! } } as never)
                            : undefined
                        }
                      />
                    ))
                  )}

                  {/* Node 3856:1009. Hidden once the table has no more rows,
                      so it never sits there doing nothing. */}
                  {!ticketActivityExhausted && ticketRecent.length > 0 && (
                    <Pressable
                      onPress={() =>
                        setTicketActivityLimit((limit) => limit + ACTIVITY_PAGE_SIZE)
                      }
                      accessibilityRole="button"
                      style={styles.ticketDashboardLoadMore}
                    >
                      <Text style={[styles.ticketDashboardLoadMoreText, pm && { color: pm.accent }]}>Load more</Text>
                    </Pressable>
                  )}
                  </>
                  ) : null}
                </View>
              </>
            ) : isHskPortierUser ? (
              <View style={{ paddingTop: 12 * scaleX, paddingBottom: 24 * scaleX }}>
                <Text style={[styles.portierTitle, pm && { color: pm.text }]}>Tasks Overview</Text>
                <HskPortierTasksOverviewCard
                  total={portierOverview.total}
                  dirty={portierOverview.dirty}
                  inProgress={portierOverview.inProgress}
                  cleaned={portierOverview.cleaned}
                  inspected={portierOverview.inspected}
                  priority={portierOverview.priority}
                  progressText={portierOverview.progressText}
                  latestPill={portierOverview.latestPill}
                  onResumePause={(roomId) => {
                    // Room Detail's "Resume": the attendant's step, through room_action.
                    runRoomAction(roomId, 'resume').catch((e) =>
                      Alert.alert('Not resumed', e instanceof Error ? e.message : 'Please try again.')
                    );
                  }}
                  onPriorityPress={() => {
                    const baseRoomStates = {
                      dirty: false,
                      inProgress: false,
                      cleaned: false,
                      inspected: false,
                      priority: false,
                      paused: false,
                      returnLater: false,
                      refused: false,
                    };
                    const nextFilters: FilterState = {
                      ...(activeFilters ?? {
                        roomStates: baseRoomStates,
                        guests: {
                          arrivals: false,
                          departures: false,
                          turnDown: false,
                          noTask: false,
                          stayOver: false,
                          stayOverWithLinen: false,
                          stayOverNoLinen: false,
                          checkedIn: false,
                          checkedOut: false,
                          checkedOutDueIn: false,
                          outOfOrder: false,
                          outOfService: false,
                        },
                        reservations: { occupied: false, vacant: false },
                        floors: { all: false },
                      }),
                      roomStates: { ...baseRoomStates, ...(activeFilters?.roomStates ?? {}), priority: true },
                    };
                    navigation.navigate('(rooms)/index', {
                      showBackButton: true,
                      filters: nextFilters,
                      selectedShift: homeData.selectedShift,
                      prioritizeMyAssignedRooms: true,
                    } as any);
                  }}
                  onStatusPress={(roomState) => {
                    const baseRoomStates = {
                      dirty: false,
                      inProgress: false,
                      cleaned: false,
                      inspected: false,
                      priority: false,
                      paused: false,
                      returnLater: false,
                      refused: false,
                    };
                    const nextFilters: FilterState = {
                      ...(activeFilters ?? {
                        roomStates: baseRoomStates,
                        guests: {
                          arrivals: false,
                          departures: false,
                          turnDown: false,
                          noTask: false,
                          stayOver: false,
                          stayOverWithLinen: false,
                          stayOverNoLinen: false,
                          checkedIn: false,
                          checkedOut: false,
                          checkedOutDueIn: false,
                          outOfOrder: false,
                          outOfService: false,
                        },
                        reservations: { occupied: false, vacant: false },
                        floors: { all: false },
                      }),
                      roomStates: { ...baseRoomStates, ...(activeFilters?.roomStates ?? {}), [roomState]: true },
                    };
                    navigation.navigate('(rooms)/index', {
                      showBackButton: true,
                      filters: nextFilters,
                      selectedShift: homeData.selectedShift,
                      prioritizeMyAssignedRooms: true,
                    } as any);
                  }}
                />
                <HskPortierCategoryListCard
                  rows={portierRows}
                  onRowPress={(row) => {
                    const category =
                      row.label === 'Flagged'
                        ? 'Flagged'
                        : row.label === 'Arrivals'
                          ? 'Arrivals'
                          : row.label === 'Departures'
                            ? 'Departures'
                            : row.label === 'Stayover'
                              ? 'StayOvers'
                              : row.label === 'Turndowns'
                                ? 'Turndown'
                                : row.label;
                    navigation.navigate('(rooms)/index', {
                      showBackButton: true,
                      categoryFilter: { category },
                      // Use the UI-selected shift; AllRooms will apply the "PM behaves like AM during AM hours" rule internally.
                      selectedShift: homeData.selectedShift,
                      prioritizeMyAssignedRooms: true,
                    } as any);
                  }}
                />
              </View>
            ) : (
              <HousekeepingDashboard
                categories={derivedCategories}
                onCategoryPress={handleCategoryPress}
                onStatusPress={handleStatusPress}
                onPriorityPress={handlePriorityPress}
              />
            )}
          </ScrollView>
          
        </View>
        )}

      </KeyboardAvoidingView>

      {/* Bottom Navigation - Outside KeyboardAvoidingView to prevent movement */}
      <BottomTabBar />

      {/* Filter Modal */}
      <HomeFilterModal
        visible={showFilterModal}
        onClose={() => setShowFilterModal(false)}
        onGoToResults={handleGoToResults}
        // Opens on what is applied, so it can be changed or reset.
        initialFilters={activeFilters}
        onAdvanceFilter={handleAdvanceFilter}
        filterCounts={filterCounts}
        onFilterIconPress={handleFilterPress}
        selectedShift={homeData.selectedShift}
        headerHeight={headerBottom}
      />

      {floorMenu.element}
      {/* Engineering → Assign Floor: pick the technician who takes every room on it. */}
      <ReassignModal
        visible={!!floorToAssign}
        onClose={() => setFloorToAssign(null)}
        onStaffSelect={(staffId, member) => void handleFloorTechnicianSelect(staffId, member)}
        onAutoAssign={() => {}}
        title={floorToAssign ? `Assign Floor ${floorToAssign.label}` : undefined}
        showAutoAssign={false}
        shift={homeData.selectedShift === 'PM' ? 'PM' : 'AM'}
        assignmentDepartment="engineering"
      />
    </View>
  );
}

function buildHomeScreenStyles(scaleX: number) {
  return StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background.primary,
  },
  containerPM: {
    backgroundColor: '#38414F', // Dark slate gray for PM mode
  },
  keyboardAvoidingView: {
    flex: 1,
  },
  scrollContainer: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: 8,
    paddingBottom: 172, // clears the bottom tab bar
  },
  ticketDashboardTitle: {
    fontSize: 20 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: '700' as any,
    color: '#1e1e1e',
    marginLeft: 20 * scaleX,
    marginTop: 0,
    marginBottom: 16 * scaleX,
  },
  // Nodes 3843:53 and 3856:1010 are the same run: 20px bold #1e1e1e in a 21px
  // box. This was 14px Inter regular #000000, which matched neither the other
  // title above it nor the frame.
  // Node 3856:1010 sits 26 under the ticket card, x=13; its card 16 below.
  floorsTitle: {
    marginTop: 26 * scaleX,
    marginBottom: 16 * scaleX,
    marginLeft: 13 * scaleX,
  },
  ticketDashboardRecentTitle: {
    fontSize: 20 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: '700' as any,
    color: '#1e1e1e',
    marginTop: 16 * scaleX,
    marginBottom: 12 * scaleX,
    marginLeft: 20 * scaleX,
  },
  // Node 3856:1009 — centred under the last row.
  ticketDashboardLoadMore: {
    alignSelf: 'center',
    paddingVertical: 12 * scaleX,
    paddingHorizontal: 20 * scaleX,
    marginTop: 20 * scaleX,
  },
  ticketDashboardLoadMoreText: {
    fontSize: 13 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: '700' as any,
    color: '#5a759d',
  },
  portierTitle: {
    fontSize: 20 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: '700' as any,
    color: '#1e1e1e',
    marginLeft: 20 * scaleX,
    marginBottom: 16 * scaleX,
    marginTop: 0,
  },
});
}

