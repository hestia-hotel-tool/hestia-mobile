import type { RoomCardData, RoomStatus, RoomActivityState } from './allRooms.types';
import type { LostAndFoundItem } from '@features/lost-and-found/types/lostAndFound.types';

// Room Type Definitions
export type RoomType = 'Arrival' | 'Departure' | 'ArrivalDeparture' | 'Stayover' | 'Turndown';

export type GuestSlotRole = 'Arrival' | 'Departure' | 'Stayover' | 'Turndown';

/**
 * One guest block on the Overview, and how to find its guest.
 *
 * "Arrival only / Departure only / both" is a list of these rather than a chain
 * of `roomType === 'ArrivalDeparture'` checks — which used to appear in two
 * files, once to build a typed array and again to pick it apart.
 */
export interface GuestSlot {
  role: GuestSlotRole;
  /** How this slot picks its guest out of the room's guest list. */
  match: { by: 'index'; index: number } | { by: 'timeLabel'; timeLabel: 'ETA' | 'EDT' };
  /** Used when `match` finds nothing. */
  fallbackIndex?: number;
  /** Draw the Special Instructions block under this slot, when the room has any. */
  showsSpecialInstructions: boolean;
  /** 'inheritFromFirst' falls back to the first slot's badge when this one has none. */
  numberBadge: 'own' | 'inheritFromFirst' | 'none';
}

export interface RoomTypeConfig {
  type: RoomType;
  /** The guest blocks this room type shows, in render order. */
  guestSlots: GuestSlot[];
  cardHeight: number;
  lostAndFoundType: 'empty' | 'withItems';
}

export interface Note {
  id: string;
  text: string;
  staff: {
    name: string;
    avatar?: any;
  };
  createdAt: string;
  /** The author: they may delete it, as may rooms.notes.manage. */
  createdById?: string | null;
  /** Photos filed with it (a cleaning report's) — tap to view. */
  photos?: string[];
  /** A photo-only cleaning report shown among the notes: not a note, so not deletable. */
  fromReport?: boolean;
}

export interface Task {
  id: string;
  text: string;
  createdAt: string;
  /** The author; absent for the room type's standing task, which is not deletable. */
  createdById?: string | null;
  /** The standing task a room type shows when it has none — derived, not saved. */
  isDefault?: boolean;
}

export interface RoomDetailData extends Omit<RoomCardData, 'notes'> {
  roomType: RoomType; // NEW: Room type for dynamic layout
  specialInstructions?: string; // Special instructions for arrival guest
  /** Full note objects for detail view (card view uses NotesInfo with count) */
  notes: Note[];
  tasks?: Task[]; // Tasks for the room
  assignedTo?: {
    id: string;
    name: string;
    avatar?: any;
    initials?: string;
    avatarColor?: string;
    department?: string; // Department/role (e.g., "HSK")
  };
  isUrgent?: boolean;
  lostAndFoundItems?: LostAndFoundItem[]; // NEW: For Stayover/Turndown rooms
}

export type DetailTab = 'Overview' | 'Tickets' | 'Checklist' | 'History';

export interface HistoryEvent {
  id: string;
  action: string; // e.g., "clicked on in progress", "changed status to cleaned", "added note", etc.
  staff: {
    id: string;
    name: string;
    avatar?: any;
    initials?: string;
    avatarColor?: string;
  };
  timestamp: Date; // Full date/time for sorting
  createdAt: string; // ISO string for storage
}

export interface HistoryGroup {
  dateLabel: string; // "Today", "Yesterday", or formatted date
  date: Date; // Actual date for comparison
  events: HistoryEvent[];
}

/**
 * Props for the reusable RoomDetailContent component.
 * Any screen or host that shows room details should pass these props (e.g. RoomDetailScreen).
 * Layout is defined in RoomDetailContent; this interface is the data contract.
 */
export interface RoomDetailScreenProps {
  // Room identification
  roomId?: string;
  roomNumber: string;
  roomCode: string; // e.g., "ST2K - 1.4"
  
  // Room status
  status: RoomStatus;
  isPriority?: boolean;
  flagged?: boolean; // When true, show flag badge (flag room)
  frontOfficeStatus?: 'Arrival' | 'Departure' | 'Arrival/Departure' | 'Stayover' | 'Turndown' | 'No Task';
  
  // Room type determines layout structure
  roomType: RoomType;
  
  /**
   * The room's guests, in room-card order — pass `room.guests` straight through.
   *
   * Which of them fills which block is decided by the room type's `guestSlots`
   * (see `resolveGuestSlots`), so callers no longer tag each guest with a role.
   */
  guests: import('./allRooms.types').GuestInfo[];
  
  // Special instructions (shown after Arrival guest info for Arrival/Departure, or after guest info for other types)
  specialInstructions?: string | null;
  
  // Assigned staff
  assignedTo?: {
    id: string;
    name: string;
    avatar?: any;
    initials?: string;
    avatarColor?: string;
    department?: string;
  };

  /** When true, the Assigned To section is performing a mutation (e.g. reassign). */
  isAssigningStaff?: boolean;
  
  /**
   * The room's tasks. Was a single `taskDescription` string, so only the first
   * one could ever be seen and the Add-task callbacks had nothing to append to.
   */
  tasks?: Task[];
  
  // Notes
  notes?: Note[];
  
  // Lost & Found items (for Stayover/Turndown)
  lostAndFoundItems?: LostAndFoundItem[];
  
  // History events
  historyEvents?: HistoryEvent[];
  
  // Callbacks
  onBackPress?: () => void;
  onStatusPress?: () => void;
  /** The assignee row's button: with where it is, for the shared assignee menu. */
  onReassign?: (anchor: import('@/components/assignment/useAssigneeMenu').AnchorRect | null) => void;
  /*
   * Only the "open the modal" callbacks live here. Saving is the host screen's
   * job, since it owns every modal — the matching save callbacks were declared
   * and never called.
   */
  onAddNote?: () => void;
  onAddTask?: () => void;
  /** Opens a task in full — wired to ViewTaskModal. */
  onSeeMoreTask?: (task: Task) => void;
  /** Whether this person may delete a note or task: its author, or rooms.notes.manage. */
  canDeleteItem?: (item: { createdById?: string | null }) => boolean;
  onDeleteNote?: (note: Note) => void;
  onDeleteTask?: (task: Task) => void;
  onAddLostAndFoundItem?: () => void;
  /** Open the Lost & Found screen (the section title, or its item). */
  onOpenLostAndFound?: () => void;
  /** Open one lost & found item's detail screen, pushed over this room. */
  onOpenLostAndFoundItem?: (itemId: string) => void;
  onDownloadHistoryReport?: () => Promise<void>;
  /** When the room is paused, resume clears pause and returns to normal UI. */
  onResumePause?: () => void;
  /** When return later time elapses, clear it and return to normal UI. */
  onReturnLaterElapsed?: () => void;
  /** The room's credit and cleaning clock, for the header's countdown. */
  cleaning?: RoomCleaningInput;
  /**
   * The header's measured height, in design px, reported on every layout.
   *
   * The two status sheets are placed flush under `headerHeight * scaleX`, and
   * that number was a hard-coded 232 duplicated between the header's own
   * container and the screen. Now that the header is a flex column whose height
   * depends on its content *and* on the device's top inset, it has to be
   * measured and handed on.
   */
  onHeaderHeightChange?: (designPx: number) => void;
  /** Engineering's round in the header instead of housekeeping's status — see RoomDetailHeader. */
  departmentStatus?: { label: string; color: string; icon: import('@/components/Icon').IconName; glyphHeight: number };
  /**
   * The Checklist tab's content when the reader's department keeps its own
   * (engineering's inspection, Figma 4759:225); housekeeping's count otherwise.
   */
  checklistContent?: import('react').ReactNode;
  /** Clear Refuse Service and return to normal UI. */
  onClearRefuseService?: () => void;
  /** Do Not Disturb / Refused / Return Later actions for the panel at the top of Overview. */
  serviceActions?: import('../components/roomDetail/ServiceExceptionPanel').ServiceExceptionActions;
  
  /**
   * What the room is doing — paused, returning later, refused, or nothing.
   *
   * Replaces `customStatusText` plus four parallel timestamp props. Those could
   * describe combinations the data never produces, and the string was rebuilt on
   * every render from whichever modal happened to be open. Derive it with
   * `deriveRoomActivityState(room)`.
   */
  activity?: RoomActivityState;
  
  // Optional: Show stayover with linen badge
  showWithLinenBadge?: boolean;
  
  // Optional: Initial tab to display
  initialTab?: DetailTab;
  /** Bumped to switch to `initialTab` again on an open screen (returning from the ticket form). */
  tabRequest?: number;
  
  // Optional: Department name for ticket creation
  departmentName?: string;
}

/** What the header needs to show the cleaning countdown — see utils/cleaningClock. */
export type RoomCleaningInput = {
  /** Expected cleaning time, in minutes. */
  credit: number;
  cleaningStartedAt?: string | null;
  cleaningElapsedSeconds?: number;
};
