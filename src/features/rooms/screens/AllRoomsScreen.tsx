import React, { useState, useRef, useMemo, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { View, FlatList, ScrollView, StyleSheet, RefreshControl, useWindowDimensions, Text, Platform } from 'react-native';
import { SafeKeyboardAvoidingView as KeyboardAvoidingView } from '@/components/ui/SafeKeyboardAvoidingView';
import { useNavigation, useRoute, useFocusEffect , NativeStackNavigationProp } from 'expo-router';
import { BottomTabNavigationProp } from 'expo-router/js-tabs';
import { colors } from '@/theme';
import type { ShiftType } from '@/types/shift.types';
import { logRoomHistoryEvent } from '../services/roomHistory';
import { submitCleaningReport, type CleaningReport } from '../services/cleaningReports';
import { useRoomsStore } from '../store/useRoomsStore';
import { setRoomOutOfOrder, runRoomDepartmentAction, type DepartmentRoundAction } from '../services/roomActions';
import { useAssignmentDepartment } from '@/domain/useAssignmentDepartment';
import { dashboardService } from '../services/dashboard';
import { LoadingOverlay } from '@/components/feedback/LoadingOverlay';
import {
  RoomCardData,
  StaffInfo,
  StatusChangeOption,
  isRoomPaused,
} from '../types/allRooms.types';
import AllRoomsHeader from '../components/allRooms/AllRoomsHeader';
import { RoomsHeader } from '../components/allRooms/RoomsHeader';
import FloorPickerBar from '../components/allRooms/FloorPickerBar';
import { LINEN_FOCI, LinenSummary, ViewOnlyChip, type LinenFocus } from '../components/allRooms/LinenSummary';
import { useUser } from '@features/account/hooks/useUser';
import RoomCard from '../components/allRooms/RoomCard';
import { ActiveFiltersBar } from '@/components/filters/ActiveFiltersBar';
import { RoomListCard, ROOM_CARD } from '../components/roomsList';
import { cardPx } from '../components/roomsList/roomCardLayout';
import BottomTabBar from '@/components/layout/BottomTabBar';
import StatusChangeModal, {
  STATUS_MODAL_SPACING,
  statusOptionsFor,
  statusSheetHeight,
  PROMISE_ROW_HEIGHT,
} from '../components/StatusChangeModal';
import type { RootStackParamList, MainTabsParamList } from '@/types/navigation';
import { useAuth } from '@features/auth/hooks/useAuth';
import {
  invalidateNotificationBadges,
  markAllRoomAssignmentNotificationsRead,
} from '@/lib/inAppNotifications';
import {
  getAssignedRoomIdsForUserAndShiftOrderedByAssignmentCreatedAt,
  getDistinctAssignedRoomIdsOrderedByAssignmentCreatedAt,
  unassignRoomsFromStaff,
} from '../services/rooms';
import { FilterState, FilterCounts } from '@/types/filter.types';
import type { CategoryName } from '@features/home/types/home.types';
import AllRoomsFilterModal from '../components/allRooms/AllRoomsFilterModal';
import ReassignModal from '../components/roomDetail/ReassignModal';
import StaffActionMenu, {
  STAFF_ACTION_MENU_TAIL,
  staffActionMenuHeight,
  type StaffRoomsAction,
} from '@features/staff/components/staffRooms/StaffActionMenu';
import type { MeasureAnchor, WindowRect } from '../hooks/useRevealBelow';
import { confirmUnassign } from '@/components/assignment/useAssigneeMenu';
import { CARD_DIMENSIONS } from '../constants/allRoomsStyles';
import { getShiftFromTime } from '@/utils/shiftUtils';
import { useShiftLock } from '@features/account/hooks/useShiftLock';
import OffShiftNotice from '@features/account/components/OffShiftNotice';
import { usePorterChecks } from '../hooks/usePorterChecks';
import { groupRoomsForPorter, isGuestIn, type PorterAction } from '../utils/porter';
import PorterStatusModal from '../components/PorterStatusModal';
import { getStayoverWithLinen } from '../utils/stayoverLinen';
import { getFloorFromRoomNumber } from '@/utils/formatting';
import { activeFilterGroups, applyRoomFilters, describeActiveFilters, hasAnyActiveFilter, roomVipTiers } from '../utils/roomFilters';
import { scrollTargetOf, trackRef, type ScrollTarget } from '../utils/scrollTarget';
import { mapFrontOfficeToRoomType } from '../utils/roomType';
import { groupRoomsByStatus } from '../utils/roomGroups';
import { GroupedRoomsList, type TrayPlacement } from '../components/allRooms/GroupedRoomsList';
import { RoomRow } from '../components/allRooms/RoomRow';
import { PERMISSIONS } from '@/domain/rbac/permissions';
import { usePermissions } from '@/domain/rbac/usePermissions';
import { useTabBack } from '@/domain/rbac/useTabBack';
import { useLiveRoomChanges } from '@/hooks/useLiveRoomChanges';
import { useRoomStatusAccess } from '../hooks/useRoomStatusAccess';
import { askReason } from '../utils/askReason';
import { useSendBackSheet } from '../components/SendBackSheet';
import { useMessageModal } from '@/contexts/MessageModalContext';
import { useToast } from '@/contexts/ToastContext';
import { useStatusPopoverAnchor } from '../hooks/useStatusPopoverAnchor';
import { useKeepRoomVisible } from '../hooks/useKeepRoomVisible';
import { useCollapsingHeader } from '../hooks/useCollapsingHeader';
import { useRevealBelow } from '../hooks/useRevealBelow';
import { useAssistantScreen, type ScreenFact } from '@features/ai-agent/screenContext';
import { ROOMS_LIST_CHROME } from '../constants/roomsListChrome';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Icon } from '@/components/Icon';
import { RoomListSkeleton } from '../components/roomsList/RoomCardSkeleton';
import { useHousekeepingLists } from '../hooks/useHousekeepingLists';

/** When user taps a status badge or priority badge on Home. */
export type CategoryFilterParam = {
  category: CategoryName;
  roomState?: 'dirty' | 'inProgress' | 'cleaned' | 'inspected' | 'priority';
};

const DESIGN_WIDTH = 440;

type AllRoomsScreenNavigationProp = BottomTabNavigationProp<MainTabsParamList, '(rooms)/index'> &
  NativeStackNavigationProp<RootStackParamList>;

export default function AllRoomsScreen() {
  const lists = useHousekeepingLists();
  const navigation = useNavigation<AllRoomsScreenNavigationProp>();
  const { session } = useAuth();
  const messageModal = useMessageModal();
  const sendBack = useSendBackSheet();
  const toast = useToast();

  /*
   * The Clean Checklist's report — the ticks, and any photos and note — filed
   * once the room is Cleaned. In the background: the status has already
   * changed, so a slow photo upload does not hold the list up.
   */
  const fileCleaningReport = (roomId: string, roomNumber: string, report: CleaningReport) => {
    const extras = report.photoUris.length > 0 || !!report.note;
    submitCleaningReport(roomId, report)
      .then(() => {
        // The note joined the room's notes: its bell shows now.
        if (report.note) void useRoomsStore.getState().refreshRoomBadges(roomId);
        if (extras) {
          toast.show(
            `Room ${roomNumber}: photos and note saved with the ${report.kind === 'inspection' ? 'inspection' : 'cleaning'}.`,
            { type: 'success' }
          );
        }
      })
      .catch((e) => {
        const message = e instanceof Error ? e.message : 'Please try again.';
        toast.show(`Room ${roomNumber} is ${report.kind === 'inspection' ? 'Inspected' : 'Cleaned'}, but its photos and note were not saved. ${message}`, {
          type: 'error',
          duration: 5000,
        });
      });
  };
  const insets = useSafeAreaInsets();
  const route = useRoute();
  const routeShift = (route.params as any)?.selectedShift as ShiftType | undefined;
  /** Room attendants work their own shift only: no toggle, and links cannot switch it (useShiftLock). */
  const shiftLock = useShiftLock();
  const initialShift = shiftLock.locked ? shiftLock.shift : routeShift || getShiftFromTime();
  // Only the fields this screen uses: a whole-store subscription re-rendered it
  // on every change, including the per-update "saving" flag.
  const { data: allRoomsData, loading, refreshing, lastFetchedShift, fetchRooms, updateRoom, runRoomAction, applyRoomRow, setSelectedShift, setRoomAssignee } = useRoomsStore(
    useShallow((st) => ({
      data: st.data,
      loading: st.loading,
      refreshing: st.refreshing,
      lastFetchedShift: st.lastFetchedShift,
      fetchRooms: st.fetchRooms,
      updateRoom: st.updateRoom,
      runRoomAction: st.runRoomAction,
      applyRoomRow: st.applyRoomRow,
      setSelectedShift: st.setSelectedShift,
      setRoomAssignee: st.setRoomAssignee,
    }))
  );
  /*
   * Whose assignment layer this reader works in (migration 20261118090000):
   * engineering sees and assigns technicians and runs its own round; everyone
   * else, housekeeping's room attendants. Same rooms, same cards.
   */
  const assignment = useAssignmentDepartment();
  const assigneeOf = useCallback(
    (room: RoomCardData | null | undefined): StaffInfo | null =>
      !room
        ? null
        : room.assignees?.[assignment.key] ?? (assignment.key === 'housekeeping' ? room.roomAttendantAssigned : null) ?? null,
    [assignment.key]
  );

  /*
   * Memoised, because this is read by the `filteredRooms` memo and by every
   * card. As a bare object literal it was a new identity on every render, so
   * every downstream memo keyed on it recomputed and no card could ever bail
   * out — the empty fallback alone invalidated the list.
   */
  const displayData = useMemo(
    () => allRoomsData ?? { selectedShift: initialShift, rooms: [], roomsPM: [] },
    [allRoomsData, initialShift]
  );
  // UI shift follows the selected shift. Do not coerce PM->AM during AM hours; that breaks
  // assignment-based navigation (HSK Portier) and can lead to empty results.
  const uiShift: ShiftType = (displayData.selectedShift ?? initialShift) as ShiftType;
  /*
   * The AM/PM toggle has switched shift and that shift's rooms are on their
   * way: until they land the store still holds the other shift's list, and
   * painting it in the new shift's colours, then swapping it out, read as a
   * glitch. The list shows skeleton cards instead (RoomListSkeleton) and the
   * pull-to-refresh spinner stays hidden. If the fetch fails, `refreshing`
   * drops and the list falls back to what it has, as before.
   */
  const switchingShift =
    !!allRoomsData && lastFetchedShift != null && lastFetchedShift !== uiShift && (refreshing || loading);

  React.useEffect(() => {
    fetchRooms(initialShift);
  }, [initialShift, fetchRooms]);

  const [searchQuery, setSearchQuery] = useState('');
  const [showFilterModal, setShowFilterModal] = useState(false);
  const [roomToAssign, setRoomToAssign] = useState<RoomCardData | null>(null);
  const [showAssignStaffModal, setShowAssignStaffModal] = useState(false);
  const [changingStatusRoomId, setChangingStatusRoomId] = useState<string | null>(null); // Track which room is updating status
  const [assigningStaffRoomId, setAssigningStaffRoomId] = useState<string | null>(null); // Track which room is assigning staff
  const currentScrollYRef = useRef<number>(0); // Track current scroll position
  /** Rooms with a status action in flight — see handleStatusSelect. */
  const actingRoomIds = useRef(new Set<string>());
  const cardRefs = useRef<{ [key: string]: any }>({});
  const statusButtonRefs = useRef<{ [key: string]: any }>({});

  // Stable, so a card's `ref` callback keeps its identity across renders and
  // React stops detaching and re-attaching it on every commit. See `RoomRow`.
  //
  // Each returns its unregister. The list is virtualised, so cards unmount as
  // they leave the render window; a detached handle may never answer
  // `measureInWindow`, and the hooks awaiting it would wait forever. A room can
  // be mounted twice (the floating In Progress band), so every live handle is
  // kept and the newest is the one the maps expose.
  const registerCardRef = useCallback(
    (roomId: string, ref: unknown) => trackRef(cardRefs.current, cardRefStacks.current, roomId, ref),
    [],
  );
  const registerPillRef = useCallback(
    (roomId: string, ref: unknown) => trackRef(statusButtonRefs.current, pillRefStacks.current, roomId, ref),
    [],
  );
  const cardRefStacks = useRef(new Map<string, unknown[]>());
  const pillRefStacks = useRef(new Map<string, unknown[]>());
  const scrollViewRef = useRef<ScrollTarget>(null);
  const { width: windowWidth, height: SCREEN_HEIGHT } = useWindowDimensions();
  const scaleX = windowWidth / DESIGN_WIDTH;
  const styles = useMemo(() => buildAllRoomsStyles(scaleX), [scaleX]);

  const routeFilters = (route.params as any)?.filters as FilterState | undefined;
  const routeCategoryFilter = (route.params as any)?.categoryFilter as CategoryFilterParam | undefined;
  /*
   * Which Rooms list this person reads. Keyed off the job title rather than a
   * permission: supervisors and attendants hold the same rights as the managers
   * above them, only their day differs.
   */
  const { roomsVariant, can, homeVariant, inLaundry } = usePermissions();
  /**
   * Porters (Figma 3859:1041) see every room grouped by their own round —
   * In Progress, Paused, Priority, Checked, UnChecked — and set that mark from
   * the pill. It is separate from the cleaning status (utils/porter.ts).
   */
  const isPorter = homeVariant === 'hsk_portier' && can(PERMISSIONS.ROOMS_PORTER_CHECK);
  const porterChecks = usePorterChecks(uiShift, isPorter);
  /*
   * Whether the status pill is a control or just a badge.
   *
   * Keyed on the right, not on the variant: Front Office and the porter read
   * the same banded screen as housekeeping leadership but hold no
   * `rooms.status.update`, so the screen someone reads and the actions they may
   * take are separate questions. Both card generations treat a missing handler
   * as "not a button", so withholding it is the whole gate.
   *
   * This is client-side only. The `rooms` RLS policy is tenant-scoped and does
   * not check this permission, so it stops the affordance, not the write.
   */
  const { accessFor, canChangeAnyStatus, canInspect } = useRoomStatusAccess();
  /** Assigning / reassigning a room — withheld from room attendants (no rooms.reassign). */
  /*
   * What the status menu offers this reader. Room attendants get neither
   * Priority (no rooms.rush.toggle) nor Inspected (inspection is a supervisor's
   * check on the attendant's work), and no Flag Room row (no rooms.flag.toggle).
   */
  const canSetPriority = can(PERMISSIONS.ROOMS_RUSH_TOGGLE);
  const canFlag = can(PERMISSIONS.ROOMS_FLAG_TOGGLE);
  const canToggleOutOfOrder = can(PERMISSIONS.ROOMS_OUT_OF_ORDER_TOGGLE);
  /*
   * The status pill is a button for anyone who can do something in the menu:
   * a status step (their own rooms, inspecting, acting for an attendant),
   * priority, or the flag. Front Office opens it for priority and promise time.
   */
  const canChangeStatus = canChangeAnyStatus || canSetPriority || canFlag;
  /** Tallest the menu can be for this reader (current status not excluded) — sizes the lift. */
  /*
   * How tall the status menu can be, so the list scrolls the room up far
   * enough to show all of it at once — no scrolling inside the menu (client,
   * 2026-11-26: "Promise time is hidden, you need to scroll to see it"). The
   * full two rows of options, the Flag row, and Promise Time (housekeeping) or
   * Out of Order (engineering).
   */
  const statusSheetDesignHeight =
    homeVariant === 'engineering'
      ? statusSheetHeight(4, canFlag) + (canToggleOutOfOrder ? 80 : 0)
      : statusSheetHeight(
          Math.max(8, statusOptionsFor('Unknown' as never, { canSetPriority, canInspect }).length),
          canFlag
        ) + (canInspect ? PROMISE_ROW_HEIGHT : 0);
  const { user: profile } = useUser();
  /**
   * Supervisors and housekeeping leadership get the profile header — Figma
   * 3883:5570 / 3838:1117. It has no back arrow and no "All Rooms" title, and
   * it sits in the flex flow, so the list needs no top padding. The other
   * variants stay on the legacy absolute header until their own design pass.
   */
  const chrome = ROOMS_LIST_CHROME[roomsVariant];
  const useProfileHeader = chrome.profileHeader;
  const [profileHeaderHeight, setProfileHeaderHeight] = useState<number | null>(null);
  /**
   * Both status modals take `headerHeight` in *design* pixels and multiply it by
   * `scaleX` themselves, so a measured real-px height has to be divided back out
   * or the modals shrink by the scale factor. Dividing here keeps the modals
   * untouched; removing their internal `* scaleX` is the tidier fix and is
   * tracked with the rest of the scaleX removal.
   */
  const modalHeaderHeight =
    useProfileHeader && profileHeaderHeight != null ? profileHeaderHeight / scaleX : 217;
  /**
   * Window y where the status popover's blur begins — the tapped card's bottom
   * edge, so that card stays sharp (Figma 406-1783). Null until measured, which
   * makes the popover fall back to blurring from below the screen header.
   */

  /**
   * Banded by housekeeping status with In Progress pinned — Figma 3838:1117 / 3838:1623.
   * Not for engineering: its rooms carry their own round, so housekeeping's
   * Dirty / In Progress / … sections mean nothing there (user, 2026-11-19) —
   * one flat list.
   */
  const isGroupedRooms = chrome.banded && assignment.key !== 'engineering';
  const isAttendant = chrome.assignedOnly;

  const prioritizeMyAssignedRooms =
    (route.params as { prioritizeMyAssignedRooms?: boolean } | undefined)?.prioritizeMyAssignedRooms === true;
  /**
   * Show only this user's rooms.
   *
   * Route param for everyone else — the Rooms tab sets it when you arrive from
   * an assignment notification, and clears it on a normal tap. Attendants are
   * never shown anyone else's rooms, so for them it is always on.
   */
  const shouldPrioritizeAssignedOnly = prioritizeMyAssignedRooms || isAttendant;

  const [assignedRoomIdsOrdered, setAssignedRoomIdsOrdered] = useState<string[]>([]);
  const [assignedRoomOrderLoading, setAssignedRoomOrderLoading] = useState(false);
  const [assignedRoomIdsForShiftOrdered, setAssignedRoomIdsForShiftOrdered] = useState<string[]>([]);
  const markedRoomAssignmentNotificationsReadRef = useRef(false);

  /**
   * Every room assigned to this user for the shift, before search or filters.
   *
   * The one-in-progress guard and the progress pill both read this rather than
   * `filteredRooms`: a search must not be able to hide the room that is blocking,
   * and filtering must not appear to change how much work is left.
   */
  const assignedRooms = useMemo(() => {
    const roomsPM = displayData.roomsPM ?? [];
    const usePMRooms = uiShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    const shiftRooms = usePMRooms ? roomsPM : (displayData.rooms ?? []);
    const assignedIds = new Set(assignedRoomIdsForShiftOrdered.map(String));
    return shiftRooms.filter((room) => assignedIds.has(String(room.id)));
  }, [displayData.rooms, displayData.roomsPM, uiShift, assignedRoomIdsForShiftOrdered]);

  /** Bumped by a live assignment change: re-reads "my rooms" quietly. */
  const [assignmentsVersion, setAssignmentsVersion] = useState(0);

  /*
   * Live: other devices assign rooms and change their status. A room's own
   * change arrives as its row and is applied to that card in place; an
   * assignment change reloads the list quietly (it changes who is on a card,
   * and for an attendant which rooms are theirs). Only while this screen is
   * showing; a hidden screen catches up once when it comes back.
   */
  useLiveRoomChanges(
    () => {
      setAssignmentsVersion((n) => n + 1);
      void fetchRooms(uiShift, { force: true, silent: true });
    },
    {
      // Stays too: a booking from the PMS changes the room's guests and status.
      reservations: true,
      isRelevant: (change) => {
        if (change.table === 'rooms' && change.event === 'UPDATE') {
          applyRoomRow(change.row);
          return false;
        }
        return true;
      },
    }
  );

  React.useEffect(() => {
    if (!shouldPrioritizeAssignedOnly || !session?.user?.id) {
      setAssignedRoomIdsOrdered([]);
      setAssignedRoomOrderLoading(false);
      setAssignedRoomIdsForShiftOrdered([]);
      return;
    }
    let cancelled = false;
    // A spinner only for the first read; a live re-read keeps the list up.
    if (assignmentsVersion === 0) setAssignedRoomOrderLoading(true);
    void Promise.all([
      getDistinctAssignedRoomIdsOrderedByAssignmentCreatedAt(session.user.id),
      getAssignedRoomIdsForUserAndShiftOrderedByAssignmentCreatedAt(session.user.id, uiShift),
    ]).then(([anyShiftIds, shiftIds]) => {
      if (!cancelled) {
        setAssignedRoomIdsOrdered(anyShiftIds);
        setAssignedRoomIdsForShiftOrdered(shiftIds);
        setAssignedRoomOrderLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [shouldPrioritizeAssignedOnly, session?.user?.id, uiShift, assignmentsVersion]);

  // Opening Rooms from the assignment badge: mark inbox rows read once so the tab badge clears (like Tickets).
  //
  // No route-name guard. There was one — `route.name !== 'Rooms'` — but the
  // route is named `(rooms)/index`, so it never matched and this never ran:
  // the badge stayed lit after opening the tab. `useFocusEffect` already scopes
  // this to the Rooms screen being focused, so the check bought nothing anyway.
  useFocusEffect(
    React.useCallback(() => {
      if (!prioritizeMyAssignedRooms) {
        markedRoomAssignmentNotificationsReadRef.current = false;
        return;
      }
      if (markedRoomAssignmentNotificationsReadRef.current) return;
      markedRoomAssignmentNotificationsReadRef.current = true;
      void markAllRoomAssignmentNotificationsRead().then((n) => n && invalidateNotificationBadges());
    }, [prioritizeMyAssignedRooms])
  );

  // Initialize local filters: merge route filters with categoryFilter.roomState when coming from Home badge tap
  const [localFilters, setLocalFilters] = useState<FilterState | undefined>(() => {
    const rf = routeFilters;
    const cf = routeCategoryFilter;
    if (cf) {
      const baseRoomStates = { dirty: false, inProgress: false, cleaned: false, inspected: false, priority: false };
      const roomStates = {
        ...baseRoomStates,
        ...(rf?.roomStates || {}),
        ...(cf.roomState ? { [cf.roomState]: true } : {}),
      };
      return {
        ...(rf || {}),
        roomStates,
        guests: rf?.guests ?? { arrivals: false, departures: false, turnDown: false, noTask: false, stayOver: false, stayOverWithLinen: false, stayOverNoLinen: false, checkedIn: false, checkedOut: false, checkedOutDueIn: false, outOfOrder: false, outOfService: false },
        reservations: rf?.reservations ?? { occupied: false, vacant: false },
        floors: rf?.floors ?? { all: false },
      } as FilterState;
    }
    return rf;
  });

  useFocusEffect(
    React.useCallback(() => {
      const params = route.params as any;
      const currentRouteShift = params?.selectedShift as ShiftType | undefined;
      if (!shiftLock.locked && currentRouteShift && currentRouteShift !== allRoomsData?.selectedShift) {
        setSelectedShift(currentRouteShift);
        fetchRooms(currentRouteShift);
        setLocalFilters(undefined);
        setSearchQuery('');
      }
    }, [route.params, allRoomsData?.selectedShift, fetchRooms, setSelectedShift, shiftLock.locked])
  );

  // A locked attendant always sees their own shift, once it is known.
  React.useEffect(() => {
    if (shiftLock.locked && allRoomsData && allRoomsData.selectedShift !== shiftLock.shift) {
      setSelectedShift(shiftLock.shift);
      fetchRooms(shiftLock.shift);
    }
  }, [shiftLock.locked, shiftLock.shift, allRoomsData, setSelectedShift, fetchRooms]);

  // Sync local filters with route params when navigating (e.g. from Home with categoryFilter)
  React.useEffect(() => {
    if (routeCategoryFilter) {
      setLocalFilters((prev) => {
        const baseRoomStates = { dirty: false, inProgress: false, cleaned: false, inspected: false, priority: false };
        const roomStates = {
          ...baseRoomStates,
          ...(prev?.roomStates || routeFilters?.roomStates || {}),
          ...(routeCategoryFilter.roomState ? { [routeCategoryFilter.roomState]: true } : {}),
        };
        return {
          ...(prev || routeFilters || {}),
          roomStates,
          guests: prev?.guests ?? routeFilters?.guests ?? { arrivals: false, departures: false, turnDown: false, noTask: false, stayOver: false, stayOverWithLinen: false, stayOverNoLinen: false, checkedIn: false, checkedOut: false, checkedOutDueIn: false, outOfOrder: false, outOfService: false },
          reservations: prev?.reservations ?? routeFilters?.reservations ?? { occupied: false, vacant: false },
          floors: prev?.floors ?? routeFilters?.floors ?? { all: false },
        } as FilterState;
      });
    } else if (routeFilters) {
      setLocalFilters(routeFilters);
    } else {
      /*
       * The route no longer carries a filter — the Rooms tab was opened afresh,
       * or Clear dropped the params. This screen stays mounted between visits,
       * so without this the last filter outlived the navigation that set it.
       */
      setLocalFilters(undefined);
    }
  }, [routeFilters, routeCategoryFilter]);
  
  // Prefer local filters (user's current selection) over route filters (initial state)
  // This allows reset to work properly by overriding route filters
  const activeFilters = localFilters !== undefined ? localFilters : routeFilters;
  
  // Check if there are active filters
  const hasActiveFilters = useMemo(
    () => hasAnyActiveFilter(activeFilters) || !!searchQuery,
    [activeFilters, searchQuery]
  );

  /*
   * Engineering's floor bar (Figma 4684:62): the floor comes from the floor
   * filter — Home → Floors → View Rooms sets it, the bar's menu changes it,
   * "All floors" clears it. The filter bar then leaves the floor out.
   */
  const showFloorBar = homeVariant === 'engineering';
  const selectedFloor = useMemo(() => {
    const on = Object.entries(activeFilters?.floors ?? {}).filter(([k, v]) => v && k !== 'all');
    return on.length === 1 ? on[0][0] : null;
  }, [activeFilters]);
  const handleFloorSelect = useCallback(
    (floor: string | null) => {
      setLocalFilters((prev) => {
        const base: FilterState = prev ??
          activeFilters ?? {
            roomStates: { dirty: false, inProgress: false, cleaned: false, inspected: false, priority: false },
            guests: { arrivals: false, departures: false, turnDown: false, stayOver: false },
          };
        return { ...base, floors: floor === null ? { all: false } : { all: false, [floor]: true } };
      });
    },
    [activeFilters]
  );

  /** What the filter bar lists — the Home category first, then the sheet's selection. */
  const activeFilterParts = useMemo(() => {
    const parts = describeActiveFilters(activeFilters, routeCategoryFilter?.category ?? null);
    // Shown as a chip so "Clear" visibly takes it off again.
    if (String((route.params as any)?.unassignedOnly) !== 'true') return parts;
    const ids = String((route.params as any)?.roomIds ?? '').split(',').filter(Boolean);
    const chip = ids.length ? `${ids.length} unassigned ${ids.length === 1 ? 'room' : 'rooms'}` : 'Unassigned';
    return [chip, ...parts];
  }, [activeFilters, routeCategoryFilter, route.params]);

  const handleShiftToggle = (shift: ShiftType) => {
    setSelectedShift(shift);
    fetchRooms(shift);
    setLocalFilters(undefined);
    setSearchQuery('');
  };

  const handleSearch = (text: string) => {
    setSearchQuery(text);
  };

  /** The profile header's wrapper, measured to hang the filter sheet under it. */
  const headerWrapRef = useRef<View>(null);
  const [filterAnchorTop, setFilterAnchorTop] = useState<number | undefined>(undefined);

  /*
   * The profile header stays on screen under the filter sheet, so the sheet
   * hangs from wherever the header ends right now — open or collapsed, with
   * or without its filters row. Measured at the tap; if the measure fails the
   * last layout height stands in, the header being flush with the top.
   */
  const handleFilterPress = () => {
    const header = headerWrapRef.current;
    if (!useProfileHeader || !header) {
      setShowFilterModal(true);
      return;
    }
    header.measureInWindow((_x, y, _width, height) => {
      const bottom = Number.isFinite(y + height) && height > 0 ? y + height : (profileHeaderHeight ?? undefined);
      setFilterAnchorTop(bottom);
      setShowFilterModal(true);
    });
  };

  // `useCallback` because every card holds this: a fresh identity re-renders
  // the whole list through `RoomRow`'s memo.
  const handleAssignStaffPress = useCallback((room: RoomCardData) => {
    setRoomToAssign(room);
    setShowAssignStaffModal(true);
  }, []);

  const handleAssignStaffSelect = async (staffId: string) => {
    if (!roomToAssign) return;
    const shift = displayData.selectedShift ?? 'AM';
    
    // Show loading indicator
    setAssigningStaffRoomId(roomToAssign.id);
    
    try {
      const staffInfo = await dashboardService.assignRoomToStaff(roomToAssign.id, staffId, shift, assignment.key);
      if (staffInfo) setRoomAssignee(roomToAssign.id, assignment.key, staffInfo);
    } catch (e) {
      console.warn('Assign room failed', e);
      toast.show(
        `Room ${roomToAssign.roomNumber} was not assigned. ${e instanceof Error ? e.message : 'Please try again.'}`,
        { type: 'error', duration: 4500 }
      );
    } finally {
      // Hide loading indicator
      setAssigningStaffRoomId(null);
    }
    
    setShowAssignStaffModal(false);
    setRoomToAssign(null);
  };

  // Calculate filter counts from current shift's room list (AM: rooms, PM: roomsPM)
  const filterCounts: FilterCounts = useMemo(() => {
    const roomsPM = displayData.roomsPM ?? [];
    const usePMRooms = uiShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    const sourceRooms = usePMRooms ? roomsPM : (displayData.rooms ?? []);

    const roomStates = {
      dirty: 0,
      inProgress: 0,
      cleaned: 0,
      inspected: 0,
      priority: 0,
      paused: 0,
      dnd: 0,
      refused: 0,
      returnLater: 0,
    };

    const guests = {
      arrivals: 0,
      departures: 0,
      turnDown: 0,
      noTask: 0,
      stayOver: 0,
      stayOverWithLinen: 0,
      stayOverNoLinen: 0,
      checkedIn: 0,
      checkedOut: 0,
      checkedOutDueIn: 0,
      outOfOrder: 0,
      outOfService: 0,
    };
    const reservations = {
      occupied: 0,
      vacant: 0,
    };
    const totalRooms = sourceRooms.length;
    // Rooms with a guest in each VIP tier ('1'–'5'); a room counts once per tier.
    const vip: Record<string, number> = {};

    sourceRooms.forEach((room) => {
      roomVipTiers(room).forEach((tier) => {
        vip[String(tier)] = (vip[String(tier)] ?? 0) + 1;
      });
      // Room state counts
      if (room.houseKeepingStatus === 'Dirty') roomStates.dirty++;
      if (room.houseKeepingStatus === 'InProgress') roomStates.inProgress++;
      if (room.houseKeepingStatus === 'Cleaned') roomStates.cleaned++;
      if (room.houseKeepingStatus === 'Inspected') roomStates.inspected++;
      if (room.isPriority) roomStates.priority++;
      if (isRoomPaused(room)) roomStates.paused++;
      if (room.dndAt) roomStates.dnd++;
      if ((room as any)?.returnLaterAt) roomStates.returnLater++;
      if ((room as any)?.refuseServiceReason || (room as any)?.refuseServiceAt) roomStates.refused++;

      // Guest counts based on category
      if (room.frontOfficeStatus === 'Arrival' || room.frontOfficeStatus === 'Arrival/Departure') {
        guests.arrivals++;
      }
      if (room.frontOfficeStatus === 'Departure' || room.frontOfficeStatus === 'Arrival/Departure') {
        guests.departures++;
      }
      if (room.frontOfficeStatus === 'Turndown') {
        guests.turnDown++;
      }
      if (room.frontOfficeStatus === 'No Task') {
        guests.noTask++;
      }
      if (room.frontOfficeStatus === 'Stayover') {
        guests.stayOver++;
        const withLinen = getStayoverWithLinen(room);
        if (withLinen === true) guests.stayOverWithLinen++;
        else if (withLinen === false) guests.stayOverNoLinen++;
      }

      // Reservation status counts (normalize casing for comparison)
      const res = (room.reservationStatus || '').toLowerCase();
      if (res === 'occupied') {
        reservations.occupied++;
      } else if (res === 'vacant') {
        reservations.vacant++;
      }
    });

    // Calculate floor counts from first digit of room number (101->1, 305->3, 507->5)
    const floorCounts: Record<number, number> = {};
    sourceRooms.forEach((room) => {
      const floor = getFloorFromRoomNumber(room.roomNumber);
      if (floor !== null) {
        floorCounts[floor] = (floorCounts[floor] || 0) + 1;
      }
    });

    const floors: Record<string, number> = {
      all: Object.values(floorCounts).reduce((sum, n) => sum + n, 0),
      ...Object.fromEntries(Object.entries(floorCounts).map(([k, v]) => [k, v])),
    };

    return { roomStates, guests, reservations, floors, vip, totalRooms };
  }, [displayData.rooms, displayData.roomsPM, uiShift]);

  /** Engineering's floor bar: room floors with counts, highest first. */
  const floorOptions = useMemo(
    () =>
      Object.entries(filterCounts.floors ?? {})
        .filter(([key, count]) => key !== 'all' && count > 0 && !Number.isNaN(Number(key)))
        .sort(([a], [b]) => Number(b) - Number(a))
        .map(([label, count]) => ({ label, count })),
    [filterCounts.floors]
  );
  /** The filter chips without the floor, which the floor bar already shows. */
  const nonFloorFilterParts = useMemo(
    () => activeFilterParts.filter((part) => !/^Floor \S+$|^\d+ floors$/.test(part)),
    [activeFilterParts]
  );

  /**
   * Back to every room: the sheet's selection, and the Home category / filters
   * that arrived in the route params. Those params used to outlive everything —
   * the sheet's Reset cleared only its own selection — so once a Home badge had
   * narrowed the list there was no way back to all rooms.
   */
  const clearAllFilters = useCallback(() => {
    setLocalFilters(undefined);
    (navigation as unknown as { setParams: (p: Record<string, unknown>) => void }).setParams({
      filters: undefined,
      categoryFilter: undefined,
      unassignedOnly: undefined,
      roomIds: undefined,
    });
  }, [navigation]);

  /**
   * The linen tile whose filter is on: exactly that one guest filter and
   * nothing else, so a selection made in the filter sheet never lights a tile.
   */
  const linenFocus = useMemo<LinenFocus | null>(() => {
    if (!chrome.linenSummary || !activeFilters) return null;
    const groups = activeFilterGroups(activeFilters);
    if (groups.roomStates || groups.reservations || groups.floors) return null;
    const on = Object.entries(activeFilters.guests).filter(([, v]) => v).map(([k]) => k);
    return on.length === 1 && LINEN_FOCI.includes(on[0] as LinenFocus) ? (on[0] as LinenFocus) : null;
  }, [chrome.linenSummary, activeFilters]);

  /** A linen tile: show only its rooms, or every room again when it is already on. */
  const handleLinenSelect = useCallback(
    (focus: LinenFocus) => {
      if (linenFocus === focus) {
        clearAllFilters();
        return;
      }
      setLocalFilters({
        roomStates: { dirty: false, inProgress: false, cleaned: false, inspected: false, priority: false },
        guests: { arrivals: false, departures: false, turnDown: false, stayOver: false, [focus]: true },
      });
    },
    [linenFocus, clearAllFilters]
  );

  const handleApplyFilters = (appliedFilters: FilterState) => {
    setShowFilterModal(false);
    // Applying an empty selection (Reset, then apply) means "all rooms".
    if (!hasAnyActiveFilter(appliedFilters)) {
      clearAllFilters();
      return;
    }
    setLocalFilters(appliedFilters);
  };

  // Not a bare goBack(): for someone without Home that looped (useTabBack).
  const { goBack: handleBackPress } = useTabBack('Rooms');

  // `useCallback` for the same reason as `handleAssignStaffPress`.
  const handleRoomPress = useCallback(
    (room: RoomCardData) => {
      // Shared with RoomDetailScreen, so the list and the detail screen can no
      // longer disagree about which layout a room gets.
      const roomType = mapFrontOfficeToRoomType(room.frontOfficeStatus, room.guests?.length ?? 0);

      // Navigate to Room Detail; pass roomId so screen can fetch full details via getRoomDetailsById
      navigation.navigate('room/[roomId]', { room, roomType, roomId: room.id } as any);
    },
    [navigation]
  );

  /**
   * The room whose pill was tapped, held for one layout pass before the popover
   * opens.
   *
   * Tapping hides the "Rooms" title, which shortens the header and reflows the
   * list beneath it. Measuring the pill inside the tap handler — as this used
   * to — read a position the card no longer occupied by the time the popover
   * drew, so the tail pointed at empty space. Staging the room here lets the
   * reflow land first; the effect below measures once the layout has settled.
   */
  /**
   * Placing the status sheet against the pill that opened it.
   *
   * All of the measure/scroll/re-measure sequence lives in the hook so every
   * Rooms variant gets it from one place — see `useStatusPopoverAnchor`.
   */
  const statusPopover = useStatusPopoverAnchor({
    scrollRef: scrollViewRef,
    cardRefs,
    pillRefs: statusButtonRefs,
    scrollOffsetRef: currentScrollYRef,
    scaleX,
    screenHeight: SCREEN_HEIGHT,
    topInset: insets.top,
    bottomInset: insets.bottom,
    sheetHeight: statusSheetDesignHeight,
    spacing: STATUS_MODAL_SPACING,
    // Lift no higher than the header's bottom edge, so the tapped pill stays in view above the menu.
    liftFloor: useProfileHeader && profileHeaderHeight != null ? profileHeaderHeight + 8 * scaleX : undefined,
  });

  /**
   * Bring a room back on screen after its own status change re-bands it.
   *
   * The bounds are the list's usable window: below the header and above the
   * bottom nav, matching the padding `scrollContent` already reserves for both.
   */
  const keepRoomVisible = useKeepRoomVisible({
    scrollRef: scrollViewRef,
    cardRefs,
    scrollOffsetRef: currentScrollYRef,
    topBound: insets.top + 8,
    bottomBound: SCREEN_HEIGHT - insets.bottom - 152 * scaleX,
  });

  // Read under the names the rest of the screen already uses.
  const showStatusModal = statusPopover.isOpen;
  const selectedRoomForStatusChange = statusPopover.room;
  const statusButtonPosition = statusPopover.anchor;
  const statusBlurTop = statusPopover.blurTop;
  const statusOverlayActive = statusPopover.overlayActive;
  /**
   * The profile band folds away as the list scrolls and comes back on a flick
   * up (RoomsHeader). Frozen while the status popover is up: it scrolls the
   * list itself to place the card, and a header changing height then would
   * move the card out from under its anchor.
   */
  /*
   * The VIP popover opens downward from a card's VIP disc, always: this makes
   * the room (pads the list's end, scrolls just enough). Its window ends where
   * the tab bar starts, as for keepRoomVisible below.
   */
  const vipReveal = useRevealBelow({
    scrollRef: scrollViewRef,
    scrollOffsetRef: currentScrollYRef,
    bottomBound: SCREEN_HEIGHT - insets.bottom - 152 * scaleX,
    // The profile header is flush with the top, so its height is its bottom
    // edge in the window; the VIP popover leaves it unblurred.
    headerBottom: useProfileHeader ? (profileHeaderHeight ?? 0) : 0,
  });
  /*
   * The attendant on a card, tapped: the Staff screen's action menu for this
   * one room — Reassign Room / Unassign (client, 2026-11-16). It always opens
   * *below* the attendant, a tail pointing up at them: the list scrolls first
   * to make room (useRevealBelow, as for the VIP popover), which also freezes
   * the collapsing header. The header and the tapped card stay sharp.
   * Kept after closing (open: false) so the menu fades out.
   */
  const [assigneeMenu, setAssigneeMenu] = useState<{
    room: RoomCardData;
    anchor: WindowRect;
    /** The tapped card, kept sharp in the blur. */
    card: WindowRect | null;
    /** Window y where the screen's header ends: never blurred. */
    headerBottom: number;
    open: boolean;
  } | null>(null);
  const ASSIGNEE_ACTIONS: StaffRoomsAction[] = ['reassign', 'unassign'];
  /** Between the attendant and the tail's tip (client, 2026-11-16: "a little lower"). */
  const ASSIGNEE_MENU_GAP = 16 * scaleX;
  /** Tail + gap + the menu itself: what the list makes room for under the attendant. */
  const assigneeMenuSpace =
    ASSIGNEE_MENU_GAP + STAFF_ACTION_MENU_TAIL.height + staffActionMenuHeight(ASSIGNEE_ACTIONS) + 12 * scaleX;
  const revealForMenu = vipReveal.reveal;
  const endRevealForMenu = vipReveal.end;
  const handleAssigneePress = useCallback(
    async (room: RoomCardData, measureAssignee: MeasureAnchor, measureCard: MeasureAnchor) => {
      const revealed = await revealForMenu(measureAssignee, assigneeMenuSpace);
      // Unmeasurable (scrolled away mid-tap): straight to the picker, as before.
      if (!revealed) {
        endRevealForMenu();
        handleAssignStaffPress(room);
        return;
      }
      const card = await measureCard();
      setAssigneeMenu({ room, anchor: revealed.rect, card, headerBottom: revealed.clearAbove, open: true });
    },
    [revealForMenu, endRevealForMenu, assigneeMenuSpace, handleAssignStaffPress]
  );
  const closeAssigneeMenu = () => {
    setAssigneeMenu((m) => (m ? { ...m, open: false } : m));
    endRevealForMenu();
  };

  /*
   * A move in engineering's round. The technician acts on their own room; a
   * lead acting on someone else's says why (they are told), as housekeeping's
   * supervisors do. Priority is the leads' and needs no reason.
   */
  const handleEngineeringAction = async (action: DepartmentRoundAction) => {
    const target = selectedRoomForStatusChange;
    if (!target) return;
    let reason: string | null = null;
    const technician = assigneeOf(target);
    const forSomeoneElse = !!technician?.userId && technician.userId !== session?.user?.id;
    if (!action.startsWith('priority') && forSomeoneElse) {
      reason = await askReason(
        messageModal,
        `Act for ${technician?.name ?? 'the technician'}?`,
        `This is ${technician?.name ?? 'the technician'}'s room. It is recorded as done for them, and they are told.`,
        lists.override
      );
      if (!reason) return;
    }
    setChangingStatusRoomId(target.id);
    try {
      await runRoomDepartmentAction(target.id, 'engineering', action, reason);
      await fetchRooms(uiShift, { force: true, silent: true });
    } catch (e) {
      toast.show(e instanceof Error ? e.message : 'The room could not be updated.', { type: 'error', duration: 4500 });
    } finally {
      setChangingStatusRoomId(null);
    }
  };

  const unassignRoom = async (room: RoomCardData) => {
    const staff = assigneeOf(room);
    const shift = displayData.selectedShift === 'PM' ? 'PM' : 'AM';
    if (!staff?.userId) {
      toast.show(`Room ${room.roomNumber} could not be unassigned. Pull to refresh and try again.`, { type: 'error' });
      return;
    }
    setAssigningStaffRoomId(room.id);
    try {
      await unassignRoomsFromStaff([room.id], staff.userId, shift, assignment.key);
      setRoomAssignee(room.id, assignment.key, null);
      toast.show(`Room ${room.roomNumber} is no longer ${staff.name ? `${staff.name}'s` : 'assigned'}.`, {
        type: 'success',
        title: 'Unassigned',
      });
    } catch (e) {
      toast.show(
        `Room ${room.roomNumber} was not unassigned. ${e instanceof Error ? e.message : 'Please try again.'}`,
        { type: 'error', duration: 4500 }
      );
    } finally {
      setAssigningStaffRoomId(null);
    }
  };

  const handleAssigneeAction = (action: StaffRoomsAction) => {
    const room = assigneeMenu?.room;
    closeAssigneeMenu();
    if (!room) return;
    if (action === 'reassign') {
      // After the menu has faded: iOS shows one modal at a time.
      setTimeout(() => handleAssignStaffPress(room), 350);
    } else if (action === 'unassign') {
      // The same question as everywhere else (useAssigneeMenu).
      confirmUnassign(`Room ${room.roomNumber}`, assigneeOf(room)?.name, () => void unassignRoom(room));
    }
  };

  /** Under the attendant, the tail pointing at their photo; left-aligned with them. */
  const assigneeMenuPlacement = (() => {
    const a = assigneeMenu?.anchor;
    if (!a) return { top: 0, left: 0, tailX: 0 };
    const width = 302 * scaleX;
    const top = a.y + a.height + ASSIGNEE_MENU_GAP + STAFF_ACTION_MENU_TAIL.height - 1;
    const left = Math.min(Math.max(8, a.x - 8 * scaleX), windowWidth - width - 8);
    return { top, left, tailX: a.x + ROOM_CARD.assigneeAvatar / 2 };
  })();

  const collapsingHeader = useCollapsingHeader({
    // Also frozen while the VIP popover places itself: a header changing
    // height would move the disc out from under its tail.
    enabled: !statusOverlayActive && !showFilterModal && !vipReveal.active,
  });
  const handleStatusPress = statusPopover.open;

  /** The status menu's remove button on a room's promise time. */
  const handleRemovePromise = async (roomToUpdate: RoomCardData) => {
    await statusPopover.close();
    setChangingStatusRoomId(roomToUpdate.id);
    try {
      await updateRoom(roomToUpdate.id, { promise_time_at: null });
      toast.show(`Promise time removed from room ${roomToUpdate.roomNumber}.`, { type: 'success' });
      void logRoomHistoryEvent({ roomId: roomToUpdate.id, type: 'promise_time', description: 'Promise time removed' });
    } catch (e) {
      const message = e instanceof Error ? e.message.replace(/^Could not update the room: /, '') : 'Please try again.';
      toast.show(`Room ${roomToUpdate.roomNumber} was not updated. ${message}`, { type: 'error', duration: 4500 });
    } finally {
      setChangingStatusRoomId(null);
    }
    await keepRoomVisible(roomToUpdate.id);
  };

  /**
   * A choice from the status menu. Every housekeeping status and service-state
   * change goes through `room_action()` (the menu only offers what the rules
   * allow this person; the server checks again under a lock). Priority is a
   * mark, not a state, and keeps its own write.
   *
   * `presetReason` comes from the inspection checklist's "Send back".
   */
  const handleStatusSelect = async (
    statusOption: StatusChangeOption,
    roomOverride?: RoomCardData | null,
    presetReason?: string
  ) => {
    const roomToUpdate = roomOverride ?? selectedRoomForStatusChange;
    if (!roomToUpdate) return false;
    // One at a time per room: a second tap during the first does nothing.
    if (actingRoomIds.current.has(roomToUpdate.id)) return false;
    const label = `Room ${roomToUpdate.roomNumber}`;

    // Set Promise Time (the row under the grid) opens its sheet on Room Detail.
    // A promise is an attribute of the room, not a status step.
    if (statusOption === 'PromisedTime') {
      await statusPopover.close();
      if (!canInspect) {
        toast.show('Only a manager or supervisor can set a promise time.', { type: 'error' });
        return false;
      }
      const roomType = mapFrontOfficeToRoomType(roomToUpdate.frontOfficeStatus, roomToUpdate.guests?.length ?? 0);
      navigation.navigate('room/[roomId]', {
        room: roomToUpdate,
        roomType,
        roomId: roomToUpdate.id,
        openActivity: 'promisedTime',
      } as any);
      return false;
    }

    if (statusOption === 'Priority') {
      await statusPopover.close();
      setChangingStatusRoomId(roomToUpdate.id);
      try {
        await updateRoom(roomToUpdate.id, { priority: roomToUpdate.isPriority ? 'normal' : 'high' });
      } catch (e) {
        toast.show(`${label} was not updated. ${e instanceof Error ? e.message : 'Please try again.'}`, {
          type: 'error',
          duration: 4000,
        });
        return false;
      } finally {
        setChangingStatusRoomId(null);
      }
      await keepRoomVisible(roomToUpdate.id);
      return true;
    }

    const resolved = accessFor(roomToUpdate).allowed.get(statusOption);
    if (!resolved) {
      await statusPopover.close();
      toast.show(`That is not available for ${label} right now.`, { type: 'error' });
      return false;
    }

    /*
     * Return Later and Refuse Service need a time or a reason, which their
     * sheets on Room Detail ask for; open the room with that sheet up.
     */
    if (statusOption === 'ReturnLater' || statusOption === 'RefuseService') {
      await statusPopover.close();
      const roomType = mapFrontOfficeToRoomType(roomToUpdate.frontOfficeStatus, roomToUpdate.guests?.length ?? 0);
      navigation.navigate('room/[roomId]', {
        room: roomToUpdate,
        roomType,
        roomId: roomToUpdate.id,
        openActivity: statusOption === 'ReturnLater' ? 'returnLater' : 'refuseService',
      } as any);
      return false;
    }

    await statusPopover.close();

    // A reason where the rules require one: sending back, acting for someone.
    let reason: string | null = null;
    let photoUrls: string[] = [];
    if (resolved.action === 'send_back') {
      // Why, in a preset or their own words, with photos of what to fix. A
      // preset from the Inspection Checklist's reject is ticked on opening.
      const sent = await sendBack.ask({
        roomNumber: roomToUpdate.roomNumber,
        fromInspected: roomToUpdate.houseKeepingStatus === 'Inspected',
        presetReason: presetReason ?? undefined,
      });
      if (!sent) return false;
      reason = sent.reason;
      photoUrls = sent.photoUrls;
    } else {
      reason = presetReason ?? null;
    }
    if (resolved.viaOverride && !reason) {
      const attendant = roomToUpdate.roomAttendantAssigned?.name ?? 'the attendant';
      reason = await askReason(
        messageModal,
        `Act for ${attendant}?`,
        `This is ${attendant}'s step. It is recorded as done for them, and they are told.`,
        lists.override
      );
      if (!reason) return false;
    }

    actingRoomIds.current.add(roomToUpdate.id);
    setChangingStatusRoomId(roomToUpdate.id);
    let saved = true;
    try {
      await runRoomAction(roomToUpdate.id, resolved.action, { reason, photoUrls });
      if (resolved.action === 'dnd') {
        toast.show(`${label}: Do Not Disturb recorded. Your supervisor has been told.`, { type: 'success' });
      } else if (resolved.action === 'dnd_recheck') {
        toast.show(`${label}: still Do Not Disturb — next check scheduled.`, { type: 'success' });
      }
    } catch (e) {
      saved = false;
      toast.show(`${label} was not updated. ${e instanceof Error ? e.message : 'Please try again.'}`, {
        type: 'error',
        duration: 4500,
      });
    } finally {
      actingRoomIds.current.delete(roomToUpdate.id);
      setChangingStatusRoomId(null);
    }
    await keepRoomVisible(roomToUpdate.id);
    return saved;
  };



  const onRefresh = React.useCallback(() => {
    // Pull-to-refresh means "go and look", so it ignores the staleness window.
    fetchRooms(uiShift, { force: true });
  }, [fetchRooms, uiShift]);

  /**
   * The list a given selection produces.
   *
   * Takes the filters as an argument instead of closing over `activeFilters` so
   * the filter sheet can ask what a *pending* selection would leave, through the
   * exact pipeline that renders it — category, filters, search, shift and
   * assignment rules included. Anything less and the two disagree.
   */
  const computeRooms = useCallback((selection: FilterState | undefined) => {
    const roomsPM = displayData.roomsPM ?? [];
    const usePMRooms = uiShift === 'PM' && Array.isArray(roomsPM) && roomsPM.length > 0;
    let rooms = usePMRooms ? roomsPM : (displayData.rooms ?? []);

    // When user tapped a status badge or priority badge on Home
    if (routeCategoryFilter) {
      const { category, roomState } = routeCategoryFilter;
      rooms = rooms.filter((room) => {
        const matchesCategory =
          category === 'Flagged' ? !!room.flagged
          : category === 'Arrivals' ? (room.frontOfficeStatus === 'Arrival' || room.frontOfficeStatus === 'Arrival/Departure')
          : category === 'Departures' ? (room.frontOfficeStatus === 'Departure' || room.frontOfficeStatus === 'Arrival/Departure')
          : category === 'StayOvers' ? room.frontOfficeStatus === 'Stayover'
          : category === 'Turndown' ? room.frontOfficeStatus === 'Turndown'
          : category === 'No Task' ? room.frontOfficeStatus === 'No Task'
          : category === 'Vacant' ? (room.reservationStatus || '').toLowerCase() === 'vacant'
          : false;
        if (!roomState) {
          return matchesCategory;
        }
        if (roomState === 'priority') {
          return matchesCategory && !!room.isPriority;
        }
        const statusToHouseKeeping: Record<string, string> = { dirty: 'Dirty', inProgress: 'InProgress', cleaned: 'Cleaned', inspected: 'Inspected' };
        const targetStatus = statusToHouseKeeping[roomState];
        return matchesCategory && room.houseKeepingStatus === targetStatus;
      });
    }

    rooms = applyRoomFilters(rooms, selection);

    // Apply search query filter
    if (searchQuery) {
      rooms = rooms.filter(
        (room) =>
          room.roomNumber.toLowerCase().includes(searchQuery.toLowerCase()) ||
          room.guests.some((guest) =>
            guest.name.toLowerCase().includes(searchQuery.toLowerCase())
          )
      );
    }

    if (uiShift === 'AM') {
      rooms = rooms.filter((room) => room.frontOfficeStatus !== 'Turndown');
    }

    /*
     * Attendants see only the rooms assigned to them on this shift — strictly.
     *
     * The shared path below shows every room while the assignment lookup is in
     * flight, and when this shift has none it falls back to matching the card's
     * assignee by user id *or by name*. For an attendant that flashed the whole
     * hotel on open and could show a namesake's rooms. Here: nothing until the
     * lookup lands, then exactly the DB's assignments for this shift.
     */
    if (isAttendant) {
      const idSet = new Set(assignedRoomIdsForShiftOrdered.map(String));
      rooms = assignedRoomOrderLoading ? [] : rooms.filter((r) => idSet.has(String(r.id)));
      const orderIndex = new Map(assignedRoomIdsForShiftOrdered.map((id, i) => [String(id), i]));
      rooms.sort((a, b) => (orderIndex.get(String(a.id)) ?? 0) - (orderIndex.get(String(b.id)) ?? 0));
    }
    // Tab badge: show only rooms assigned to this user, newest assignment first (room_assignments.created_at).
    else if (shouldPrioritizeAssignedOnly && !assignedRoomOrderLoading) {
      // Authoritative: filter by assignments from DB for the current shift.
      if (assignedRoomIdsForShiftOrdered.length > 0) {
        const idSet = new Set(assignedRoomIdsForShiftOrdered.map(String));
        rooms = rooms.filter((r) => idSet.has(String(r.id)));
        const orderIndex = new Map(assignedRoomIdsForShiftOrdered.map((id, i) => [String(id), i]));
        rooms.sort((a, b) => (orderIndex.get(String(a.id))! - orderIndex.get(String(b.id))!));
      } else {
        // Fallback: use the assignment info already embedded on the room card.
        const uid = session?.user?.id;
        const assignedByUserId =
          uid ? rooms.filter((r) => String(r.roomAttendantAssigned?.userId ?? '') === String(uid)) : [];

        const sessionName = String(
          (session as any)?.user?.user_metadata?.full_name ??
            (session as any)?.user?.user_metadata?.name ??
            ''
        )
          .trim()
          .toLowerCase();
        const assignedByName = sessionName
          ? rooms.filter((r) => String(r.roomAttendantAssigned?.name ?? '').trim().toLowerCase() === sessionName)
          : [];

        const assignedOnly = assignedByUserId.length > 0 ? assignedByUserId : assignedByName;
        rooms = assignedOnly;

        // Optional sort by recency across any shift.
        if (assignedRoomIdsOrdered.length > 0) {
          const orderIndex = new Map(assignedRoomIdsOrdered.map((id, i) => [String(id), i]));
          rooms.sort((a, b) => {
            const ai = orderIndex.get(String(a.id));
            const bi = orderIndex.get(String(b.id));
            if (ai === undefined && bi === undefined) return 0;
            if (ai === undefined) return 1;
            if (bi === undefined) return -1;
            return ai - bi;
          });
        }
      }
    }

    return rooms;
  }, [
    displayData.rooms,
    displayData.roomsPM,
    uiShift,
    searchQuery,
    routeCategoryFilter,
    isAttendant,
    shouldPrioritizeAssignedOnly,
    assignedRoomOrderLoading,
    assignedRoomIdsOrdered,
    assignedRoomIdsForShiftOrdered,
    // The assigned-only fallback reads the signed-in user off the session.
    session,
  ]);

  /*
   * Opened from a "rooms back in the pool" notice: the rooms it named (shown
   * even if one has been handed out since, so the notice and the list agree),
   * or — for a notice without them — every room nobody has.
   */
  const unassignedOnly = String((route.params as any)?.unassignedOnly) === 'true';
  const poolRoomIdsParam = (route.params as any)?.roomIds as string | undefined;
  const poolRoomIds = useMemo(
    () => (unassignedOnly && poolRoomIdsParam ? new Set(poolRoomIdsParam.split(',').filter(Boolean)) : null),
    [unassignedOnly, poolRoomIdsParam]
  );
  const filteredRooms = useMemo(() => {
    const rooms = computeRooms(activeFilters);
    if (!unassignedOnly) return rooms;
    if (poolRoomIds) return rooms.filter((room) => poolRoomIds.has(room.id));
    return rooms.filter((room) => !room.roomAttendantAssigned);
  }, [computeRooms, activeFilters, unassignedOnly, poolRoomIds]);

  /** What the filter sheet's confirm button describes, as the user ticks boxes. */
  const countMatching = useCallback(
    (selection: FilterState) => computeRooms(selection).length,
    [computeRooms]
  );

  const roomGroups = useMemo(
    () =>
      isGroupedRooms
        ? isPorter
          ? groupRoomsForPorter(filteredRooms, porterChecks.statusOf)
          : groupRoomsByStatus(filteredRooms)
        : [],
    [isGroupedRooms, isPorter, filteredRooms, porterChecks.statusOf]
  );

  /** What this list shows, for the assistant (see screenContext.ts). */
  const assistantFacts = useMemo<ScreenFact[]>(() => {
    const facts: ScreenFact[] = [{ label: 'Shift shown', value: uiShift }];
    if (shiftLock.offShift) {
      facts.push({ label: 'Notice', value: `You have no ${shiftLock.offShift.shift} shift` });
      return facts;
    }
    facts.push({ label: 'Rooms listed', value: filteredRooms.length });
    if (activeFilterParts.length) facts.push({ label: 'Filters on', value: activeFilterParts.join(', ') });
    if (searchQuery.trim()) facts.push({ label: 'Search', value: searchQuery.trim() });
    const numbers = (rooms: RoomCardData[]) => rooms.map((r) => r.roomNumber).join(', ');
    if (roomGroups.length) {
      for (const g of roomGroups) facts.push({ label: `${g.label} (${g.rooms.length})`, value: numbers(g.rooms) });
    } else {
      const byStatus = new Map<string, RoomCardData[]>();
      for (const r of filteredRooms) {
        const k = String(r.houseKeepingStatus ?? 'Unknown');
        byStatus.set(k, [...(byStatus.get(k) ?? []), r]);
      }
      for (const [k, rooms] of byStatus) facts.push({ label: `${k} (${rooms.length})`, value: numbers(rooms) });
    }
    const priority = filteredRooms.filter((r) => r.isPriority);
    if (priority.length) facts.push({ label: `Priority (${priority.length})`, value: numbers(priority) });
    return facts;
  }, [uiShift, shiftLock.offShift, filteredRooms, activeFilterParts, searchQuery, roomGroups]);
  useAssistantScreen(isPorter ? 'Rooms (porter round)' : 'Rooms', assistantFacts);

  /** A porter step chosen in the porter's Change Status menu. */
  const runPorterStep = useCallback(
    (room: RoomCardData, action: PorterAction) => {
      porterChecks
        .act(room.id, action)
        .then(() => {
          if (action === 'check') toast.show(`Room ${room.roomNumber} checked`, { type: 'success' });
        })
        .catch((e: unknown) =>
          toast.show(e instanceof Error ? e.message : 'The room could not be updated.', { type: 'error' })
        );
    },
    [porterChecks, toast]
  );

  /*
   * How far through the shift an attendant is — Figma 3883:4994.
   *
   * Counted over everything assigned for the shift rather than over
   * `filteredRooms`, so searching or filtering does not appear to change how much
   * work is left. Held back while the assignment query is still running, since
   * until it lands the denominator would read 0.
   */
  const attendantProgress = useMemo(() => {
    if (!isAttendant || assignedRoomOrderLoading) return undefined;
    const finished = assignedRooms.filter(
      (room) => room.houseKeepingStatus === 'Cleaned' || room.houseKeepingStatus === 'Inspected'
    ).length;
    return { finished, total: assignedRooms.length };
  }, [isAttendant, assignedRoomOrderLoading, assignedRooms]);

  const showNoMatchingRoomsEmptyState =
    filteredRooms.length === 0 &&
    (hasActiveFilters || (shouldPrioritizeAssignedOnly && !assignedRoomOrderLoading));

  return (
    <View style={[
      styles.container,
      displayData?.selectedShift === 'PM' && styles.containerPM
    ]}>
      {loading && !allRoomsData && <LoadingOverlay fullScreen message="Loading rooms…" />}
      {shouldPrioritizeAssignedOnly && assignedRoomOrderLoading && allRoomsData && (
        <LoadingOverlay fullScreen message="Loading your assigned rooms…" />
      )}
      <KeyboardAvoidingView
        style={styles.keyboardAvoidingView}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 0 : 0}
      >
        {useProfileHeader && (
          // zIndex here, on the list's sibling: the collapsed header's shadow falls on the cards.
          // Stays mounted under the filter sheet, which hangs from its bottom edge.
          <View
            ref={headerWrapRef}
            collapsable={false}
            style={{ zIndex: 2 }}
            onLayout={(e) => setProfileHeaderHeight(e.nativeEvent.layout.height)}
          >
            <RoomsHeader
              name={profile?.name}
              role={profile?.role}
              avatarUrl={profile?.avatar}
              shift={displayData.selectedShift}
              onShiftChange={shiftLock.locked ? undefined : handleShiftToggle}
              // Laundry's profile lives on Tickets, where their app opens.
              showProfile={!inLaundry}
              searchQuery={searchQuery}
              onSearch={handleSearch}
              onFilterPress={handleFilterPress}
              filterOpen={showFilterModal}
              filtersApplied={activeFilterParts.length > 0}
              progress={collapsingHeader.progress}
              // A banded list opens with its band heading, which brings its own
              // 32 above: the field leaves 8, not 40, so the two do not stack.
              listGap={isGroupedRooms ? 8 : undefined}
              progressPill={attendantProgress}
              accessory={chrome.linenSummary ? <ViewOnlyChip onDark={displayData.selectedShift === 'PM'} /> : undefined}
              summary={
                chrome.linenSummary ? (
                  <LinenSummary
                    counts={{
                      departures: filterCounts.guests.departures,
                      stayOverWithLinen: filterCounts.guests.stayOverWithLinen ?? 0,
                      arrivals: filterCounts.guests.arrivals,
                    }}
                    selected={linenFocus}
                    onSelect={handleLinenSelect}
                  />
                ) : undefined
              }
              footer={
                showFloorBar && !statusOverlayActive ? (
                  <>
                    <FloorPickerBar
                      floors={floorOptions}
                      selected={selectedFloor}
                      roomCount={filteredRooms.length}
                      onSelectFloor={handleFloorSelect}
                    />
                    {nonFloorFilterParts.length > 0 ? (
                      <View style={{ paddingBottom: 8 * scaleX }}>
                        <ActiveFiltersBar
                          parts={nonFloorFilterParts}
                          resultCount={filteredRooms.length}
                          onClear={clearAllFilters}
                          scaleX={scaleX}
                        />
                      </View>
                    ) : null}
                  </>
                ) : !statusOverlayActive && activeFilterParts.length > 0 ? (
                  <View style={{ paddingBottom: 8 * scaleX }}>
                    <ActiveFiltersBar
                      parts={activeFilterParts}
                      resultCount={filteredRooms.length}
                      onClear={clearAllFilters}
                      scaleX={scaleX}
                    />
                  </View>
                ) : undefined
              }
            />
          </View>
        )}

        {/* Scrollable Content with conditional blur */}
        <View
          style={[
            styles.scrollContainer,
            // The list must be clipped once the header is a real sibling above
            // it. `scrollContainer` carries `overflow: 'visible'`, which was
            // there because the legacy header was absolutely positioned *over*
            // the list — with the header in the flow, the same rule let list
            // content paint upward across it, so a card overlapped the profile
            // band and the "Rooms" title landed on top of a band heading.
            /*
             * ...except while the status popover is up. Then the tapped card is
             * deliberately scrolled over the search field, and a clip would cut
             * it off at the header instead. Safe to lift here and nowhere else:
             * the list is frozen (`scrollEnabled: !showStatusModal`), so nothing
             * can drift across the header the way free scrolling did. The list
             * is a later sibling than the header, so unclipping is all it takes
             * to paint above it — no z-index needed.
             */
            useProfileHeader && !statusOverlayActive && styles.scrollContainerClipped,
          ]}
        >
          {(() => {
            // Shared by both variants so scroll tracking, the refresh control
            // and the modal scroll-lock cannot drift between them.
            const scrollProps = {
              style: styles.scrollView,
              contentContainerStyle: [
                styles.scrollContent,
                // The in-flow header already occupies this space.
                useProfileHeader && styles.scrollContentInFlowHeader,
                /*
                 * Room to lift the last cards: the menu always opens *below*
                 * the pill, so a card near the end of the list must be able to
                 * scroll up by the menu's height. Only while it is opening/open.
                 */
                statusOverlayActive && { paddingBottom: (172 + statusSheetDesignHeight) * scaleX },
                // Room for the VIP popover under the last cards (useRevealBelow).
                vipReveal.active && { paddingBottom: 172 * scaleX + vipReveal.extraBottom },
              ],
              showsVerticalScrollIndicator: false,
              scrollEnabled: !showStatusModal,
              // 'never' with the header in the flow: the header owns the
              // safe area (HomeHeader pads by insets.top), so letting iOS
              // adjust the list as well inset it twice.
              contentInsetAdjustmentBehavior: (useProfileHeader
                ? 'never'
                : 'automatic') as 'never' | 'automatic',
              keyboardShouldPersistTaps: 'handled' as const,
              onScroll: (event: any) => {
                currentScrollYRef.current = event.nativeEvent.contentOffset.y;
                if (useProfileHeader) collapsingHeader.onScroll(event);
              },
              scrollEventThrottle: 16,
              refreshControl: (
                <RefreshControl refreshing={refreshing && !switchingShift} onRefresh={onRefresh} />
              ),
            };

            // A room attendant off the shift that is on now: say so, and when theirs is.
            if (shiftLock.offShift) return <OffShiftNotice info={shiftLock.offShift} onDark={displayData.selectedShift === 'PM'} />;

            // Shift just switched: the card outlines until its rooms arrive.
            if (switchingShift) {
              return (
                <ScrollView {...scrollProps}>
                  <RoomListSkeleton slotStyle={styles.roomCardSlot} />
                </ScrollView>
              );
            }

            const renderRoomCard = (room: RoomCardData, tray?: TrayPlacement) => (
              <RoomRow
                key={room.id}
                room={room}
                rebuilt={chrome.rebuiltCard}
                frontOffice={chrome.frontOffice}
                revealVip={vipReveal.reveal}
                endVipReveal={vipReveal.end}
                selectedShift={displayData.selectedShift}
                canChangeStatus={canChangeStatus}
                isChangingStatus={changingStatusRoomId === room.id || (isPorter && porterChecks.busyRoomId === room.id)}
                isAssigningStaff={assigningStaffRoomId === room.id}
                onPress={handleRoomPress}
                onStatusPress={handleStatusPress}
                porter={
                  isPorter ? { status: porterChecks.statusOf(room.id), guestIn: isGuestIn(room) } : undefined
                }
                onAssignPress={assignment.canAssign ? handleAssignStaffPress : undefined}
                onAssigneePress={assignment.canAssign ? handleAssigneePress : undefined}
                layer={assignment.key}
                registerCardRef={registerCardRef}
                registerPillRef={registerPillRef}
                RebuiltCard={RoomListCard}
                LegacyCard={RoomCard}
                slotStyle={tray ? (tray.last ? styles.trayLastSlot : styles.traySlot) : styles.roomCardSlot}
              />
            );

            const emptyState = (
              <View style={styles.emptyStateCard}>
                <View style={styles.emptyStateIconContainer}>
                  <View style={styles.emptyStateIconCircle}>
                    {/* SVG, not the old menu-icon.png: sharp at any scale. */}
                    <Icon name="action-filter" size={20 * scaleX} color="#5a759d" />
                  </View>
                </View>
                <Text style={styles.emptyStateTitle}>No rooms found</Text>
                <Text style={styles.emptyStateMessage}>
                  {shouldPrioritizeAssignedOnly
                    ? 'No assigned rooms match this shift or filters.\nTry another shift or clear filters.'
                    : 'The chosen filter options do not match any rooms.\nTry adjusting your filters or search query.'}
                </Text>
              </View>
            );

            // No bands at all (no rooms this shift): the flat path below shows the empty card.
            if (isGroupedRooms && !showNoMatchingRoomsEmptyState && roomGroups.length > 0) {
              return (
                <GroupedRoomsList
                  groups={roomGroups}
                  renderRoom={renderRoomCard}
                  stickyInProgress={chrome.stickyInProgress}
                  trayBands={chrome.frontOffice}
                  scrollProps={scrollProps}
                  scrollRef={scrollViewRef}
                />
              );
            }

            return (
              // Virtualised: only the cards near the screen are mounted.
              <FlatList
                ref={(list) => {
                  scrollViewRef.current = scrollTargetOf(list);
                }}
                {...scrollProps}
                data={showNoMatchingRoomsEmptyState ? [] : filteredRooms}
                keyExtractor={(room) => room.id}
                renderItem={({ item }) => renderRoomCard(item)}
                initialNumToRender={6}
                maxToRenderPerBatch={6}
                windowSize={11}
                ListHeaderComponent={
                  !useProfileHeader && activeFilterParts.length > 0 ? (
                    <View style={{ marginBottom: 12 * scaleX }}>
                      <ActiveFiltersBar
                        parts={activeFilterParts}
                        resultCount={filteredRooms.length}
                        onClear={clearAllFilters}
                        scaleX={scaleX}
                      />
                    </View>
                  ) : null
                }
                ListEmptyComponent={showNoMatchingRoomsEmptyState || !loading ? emptyState : null}
              />
            );
          })()}
        {/* The status modal's blur is drawn by StatusPopover, anchored at
            `statusBlurTop`. A second copy used to be sketched here, gated on
            `selectedCardTop > 0` while nothing ever set it — so it never
            rendered once. The measurement it wanted now lives in the effect
            above and is passed down instead. */}
        </View>

        {/* Header. The legacy one is absolute and painted last so it sits over
            the list; the profile header is a normal flex child, rendered above
            the list further up this tree. */}
        {!useProfileHeader && (
          <AllRoomsHeader
            selectedShift={displayData.selectedShift}
            onShiftToggle={handleShiftToggle}
            onSearch={handleSearch}
            searchQuery={searchQuery}
            onFilterPress={handleFilterPress}
            onBackPress={handleBackPress}
            showFilterModal={showFilterModal}
            progress={attendantProgress}
          />
        )}
      </KeyboardAvoidingView>

      {/* Bottom Navigation - Outside KeyboardAvoidingView to prevent movement */}
      <BottomTabBar />

      {/* Status Change Modal */}
      {sendBack.element}

      {/* Porters get the same menu, with the porter round's steps (Figma 3859:1041). */}
      <PorterStatusModal
        visible={showStatusModal && isPorter}
        onClose={statusPopover.close}
        room={isPorter ? selectedRoomForStatusChange : null}
        status={selectedRoomForStatusChange ? porterChecks.statusOf(selectedRoomForStatusChange.id) : 'unchecked'}
        onSelect={runPorterStep}
        buttonPosition={statusButtonPosition}
        headerHeight={modalHeaderHeight}
        blurTop={statusBlurTop}
      />

      <StatusChangeModal
        visible={showStatusModal && !isPorter}
        onClose={statusPopover.close}
        onStatusSelect={handleStatusSelect}
        onInspectComplete={(report) => {
          const target = selectedRoomForStatusChange;
          if (!target) return;
          void (async () => {
            if (await handleStatusSelect('Inspected', target)) fileCleaningReport(target.id, target.roomNumber, report);
          })();
        }}
        onInspectReject={() => {
          const target = selectedRoomForStatusChange;
          // Back to Dirty with the reason; the attendant is told why.
          if (target) void handleStatusSelect('Dirty', target, 'Failed inspection');
        }}
        currentStatus={selectedRoomForStatusChange?.houseKeepingStatus || 'InProgress'}
        room={selectedRoomForStatusChange || undefined}
        onRemovePromise={
          selectedRoomForStatusChange ? () => void handleRemovePromise(selectedRoomForStatusChange) : undefined
        }
        buttonPosition={statusButtonPosition}
        headerHeight={modalHeaderHeight}
        blurTop={statusBlurTop}
        canSetPriority={canSetPriority}
        canInspect={canInspect}
        canStartCleaning={
          !!selectedRoomForStatusChange?.roomAttendantAssigned ||
          selectedRoomForStatusChange?.houseKeepingStatus !== 'Dirty'
        }
        allowedOptions={selectedRoomForStatusChange ? accessFor(selectedRoomForStatusChange).allowed : undefined}
        canSetPromise={canInspect}
        overrideFor={selectedRoomForStatusChange?.roomAttendantAssigned?.name ?? null}
        engineering={
          homeVariant !== 'engineering'
            ? undefined
            : {
                // Engineering's round (migration 20261118100000): Unchecked → In
                // Progress ⇄ Paused → Checked, and its own Priority (leads).
                round: selectedRoomForStatusChange?.departmentStates?.engineering,
                canSetPriority: assignment.canAssign,
                onAction: (action) => void handleEngineeringAction(action),
                onOutOfOrderToggle: !canToggleOutOfOrder
                  ? undefined
                  : async (outOfOrder, reason) => {
                      const target = selectedRoomForStatusChange;
                      if (!target) return;
                      try {
                        await setRoomOutOfOrder(target.id, outOfOrder, reason);
                      } catch (e) {
                        toast.show(e instanceof Error ? e.message : 'The room could not be updated.', {
                          type: 'error',
                        });
                        throw e; // keeps the menu open with the text as typed
                      }
                      toast.show(
                        outOfOrder ? `Room ${target.roomNumber} is out of order.` : `Room ${target.roomNumber} is back in order.`,
                        { type: 'success' }
                      );
                      void fetchRooms(uiShift, { force: true, silent: true });
                    },
              }
        }
        onCleanComplete={(report) => {
          const target = selectedRoomForStatusChange;
          if (!target) return;
          void (async () => {
            if (await handleStatusSelect('Cleaned', target)) fileCleaningReport(target.id, target.roomNumber, report);
          })();
        }}
        onFlagToggle={!canFlag ? undefined : async (flagged, reason, mentionIds) => {
          if (selectedRoomForStatusChange) {
            const flagReason = flagged ? reason : null;
            // One write for the flag, its reason and the tags, so every
            // notification carries the reason. Awaited: the menu shows a
            // spinner and closes only once this has saved.
            try {
              await updateRoom(selectedRoomForStatusChange.id, {
                flagged,
                flag_reason: flagReason,
                flag_mention_ids: flagged ? mentionIds : [],
              });
            } catch (e) {
              toast.show(e instanceof Error ? e.message : 'Please try again.', {
                type: 'error',
                title: flagged ? 'Room not flagged' : 'Room not unflagged',
              });
              throw e;
            }
            statusPopover.patchRoom((current) => ({ ...current, flagged, flagReason }));
          }
        }}
      />

      {/* Assign Staff Modal - staff list when room has no assignee */}
      <ReassignModal
        visible={showAssignStaffModal}
        onClose={() => {
          setShowAssignStaffModal(false);
          setRoomToAssign(null);
        }}
        onStaffSelect={handleAssignStaffSelect}
        onAutoAssign={() => {}}
        roomNumber={roomToAssign?.roomNumber}
        showAutoAssign={false}
        shift={uiShift === 'PM' ? 'PM' : 'AM'}
        currentAssignedStaffId={assigneeOf(roomToAssign)?.userId}
        assignmentDepartment={assignment.key}
      />

      {/* Reassign / Unassign for one room, from its attendant (StaffActionMenu, as on Staff). */}
      <StaffActionMenu
        visible={!!assigneeMenu?.open}
        top={assigneeMenuPlacement.top}
        left={assigneeMenuPlacement.left}
        // The header and the tapped card stay sharp; the rest blurs lightly.
        blurTop={assigneeMenu?.headerBottom ?? 0}
        spotlight={assigneeMenu?.card}
        tailX={assigneeMenuPlacement.tailX}
        items={ASSIGNEE_ACTIONS}
        labels={{ reassign: 'Reassign Room' }}
        onClose={closeAssigneeMenu}
        onSelect={handleAssigneeAction}
      />

      {/* Filter Modal */}
      <AllRoomsFilterModal
        visible={showFilterModal}
        onClose={() => setShowFilterModal(false)}
        onApplyFilters={handleApplyFilters}
        initialFilters={activeFilters || undefined}
        filterCounts={filterCounts}
        onFilterIconPress={() => setShowFilterModal(false)}
        countMatching={countMatching}
        anchorTop={useProfileHeader ? filterAnchorTop : undefined}
      />

    </View>
  );
}

function buildAllRoomsStyles(scaleX: number) {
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
    position: 'relative',
    overflow: 'visible', // Allow content to overflow on iOS
  },
  scrollView: {
    flex: 1,
    overflow: 'visible', // Allow content to overflow on iOS
  },
  scrollContent: {
    paddingTop: (217 + 23) * scaleX, // Header height (217px) + spacing from search input (23px)
    paddingBottom: 152 * scaleX + 20 * scaleX, // Bottom nav height + extra padding
    overflow: 'visible', // Allow content to overflow on iOS
  },
  scrollContentInFlowHeader: {
    paddingTop: 0,
  },
  scrollContainerClipped: {
    overflow: 'hidden',
  },
  roomCardSlot: {
    // The design insets cards 9px and stacks them 16px apart. The card this
    // replaces carried its own marginHorizontal/marginBottom; the new one is
    // `w-full` and lets the list own the gutter.
    paddingHorizontal: ROOM_CARD.listGutter,
    paddingBottom: 16,
  },
  /**
   * A card inside Front Office's band tray (GroupedRoomsList): the tray owns
   * the gutter and its 18 top and bottom, cards are 15 apart (3859:2479).
   */
  traySlot: {
    paddingBottom: cardPx(15),
  },
  trayLastSlot: {},
  emptyStateCard: {
    width: CARD_DIMENSIONS.width * scaleX,
    alignSelf: 'center',
    backgroundColor: '#f8faff',
    borderWidth: 2,
    borderColor: '#d4e3f7',
    borderRadius: 16 * scaleX,
    padding: 32 * scaleX,
    marginTop: 20 * scaleX,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 220 * scaleX,
    shadowColor: 'rgba(90, 117, 157, 0.25)',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 1,
    shadowRadius: 16,
    elevation: 10,
    // Gradient-like effect using multiple layers
    overflow: 'hidden',
  },
  emptyStateIconContainer: {
    marginBottom: 20 * scaleX,
  },
  emptyStateIconCircle: {
    width: 80 * scaleX,
    height: 80 * scaleX,
    borderRadius: 40 * scaleX,
    backgroundColor: 'rgba(90, 117, 157, 0.15)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 3,
    borderColor: '#5a759d',
    shadowColor: '#5a759d',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 5,
  },
  emptyStateTitle: {
    fontSize: 22 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: '700' as any,
    color: '#5a759d',
    marginBottom: 12 * scaleX,
    textAlign: 'center',
  },
  emptyStateMessage: {
    fontSize: 15 * scaleX,
    fontFamily: 'Helvetica',
    fontWeight: '400' as any,
    color: '#607AA1',
    textAlign: 'center',
    lineHeight: 22 * scaleX,
    paddingHorizontal: 10 * scaleX,
  },
  emptyStateCardPM: {
    backgroundColor: '#3A3D49', // Dark gray for PM mode
    borderColor: '#4A4D59', // Darker border for PM mode
  },
  emptyStateTitlePM: {
    color: colors.text.white,
  },
  emptyStateMessagePM: {
    color: colors.text.white,
  },
});
}

