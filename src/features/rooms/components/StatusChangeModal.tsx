import React, { useEffect, useState } from 'react';
import { Ionicons } from '@expo/vector-icons';
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View, Text } from 'react-native';
import {
  RoomStatus,
  StatusChangeOption,
  STATUS_OPTIONS,
  PROMISE_TIME_ROW,
  RoomCardData,
  deriveRoomActivityState,
  type RoomActivityKind,
  type DepartmentRoomState,
} from '../types/allRooms.types';
import { scaleX } from '../constants/allRoomsStyles';
import { colors, typography } from '@/theme';
import { Icon } from '@/components/Icon';
import { Avatar } from '@/components/ui/Avatar';
import { formatDueTime } from '@/utils/formatting';
import { fetchStaffFromSupabase } from '@features/staff/services/staff';
import StatusOptionItem from './StatusOptionItem';
import { DEPARTMENT_STATUS_APPEARANCE } from '../constants/departmentStatus';
import type { DepartmentRoundAction } from '../services/roomActions';
import FlagToggle from './FlagToggle';
import StatusPopover, { type PopoverAnchor } from './StatusPopover';
import RoomChecklistPanel, { type ChecklistItem } from './RoomChecklistPanel';
import type { CleaningReport } from '../services/cleaningReports';
import type { ResolvedOption, RoomAction } from '../utils/roomStatusMachine';

export {
  STATUS_MODAL_WIDTH,
  STATUS_MODAL_LEFT,
  STATUS_MODAL_SPACING,
} from './StatusPopover';

/** Option ids that map to a single room status; hide the one that matches currentStatus */
const STATUS_OPTION_IDS: StatusChangeOption[] = ['Dirty', 'InProgress', 'Cleaned', 'Inspected'];

/**
 * Options that mean someone is cleaning the room — each sets it In Progress —
 * so they need a room attendant assigned first (enforced by the database too,
 * migration 20260928000000). Do Not Disturb, Return Later and Refuse Service
 * record what the guest wants and do not (20260929000400).
 */
const NEEDS_ATTENDANT: StatusChangeOption[] = ['InProgress', 'Pause'];

/**
 * Engineering's round on the menu (user, 2026-11-18): Unchecked, In Progress —
 * Pause while it runs, Resume while paused — and Checked; Priority first for
 * the leads. Housekeeping's analogy; the looks are DEPARTMENT_STATUS_APPEARANCE.
 */
type EngineeringOption = {
  id: string;
  label: string;
  action: DepartmentRoundAction;
  iconName: React.ComponentProps<typeof Icon>['name'];
  glyphHeight: number;
  circleColor: string;
  /** Where the room is already: shown, but nothing to do. */
  current: boolean;
  /** Not possible from here (Checked before it was started). */
  blocked: boolean;
};

function engineeringOptions(round: DepartmentRoomState | undefined): EngineeringOption[] {
  const status = round?.status ?? 'unchecked';
  const look = DEPARTMENT_STATUS_APPEARANCE;
  const middle: EngineeringOption =
    status === 'in_progress'
      ? { id: 'pause', label: 'Pause', action: 'pause', iconName: look.paused.icon, glyphHeight: 24, circleColor: look.paused.color, current: false, blocked: false }
      : status === 'paused'
        ? { id: 'resume', label: 'Resume', action: 'resume', iconName: look.in_progress.icon, glyphHeight: 22, circleColor: look.in_progress.color, current: false, blocked: false }
        : { id: 'start', label: 'In Progress', action: 'start', iconName: look.in_progress.icon, glyphHeight: 22, circleColor: look.in_progress.color, current: false, blocked: false };
  return [
    { id: 'uncheck', label: 'Uncheck', action: 'uncheck', iconName: look.unchecked.icon, glyphHeight: 25.5, circleColor: look.unchecked.color, current: status === 'unchecked', blocked: false },
    middle,
    { id: 'check', label: 'Checked', action: 'check', iconName: look.checked.icon, glyphHeight: 25.5, circleColor: look.checked.color, current: status === 'checked', blocked: status === 'unchecked' },
  ];
}

/** The two reason-carrying switches on the menu: Flag Room, and engineering's Out of Order. */
type ReasonKind = 'flag' | 'outOfOrder';
const REASON_KIND: Record<
  ReasonKind,
  { title: string; placeholder: string; inputLabel: string; offLabel: string; onLabel: string; mentions: boolean }
> = {
  flag: {
    title: 'Flag Room',
    placeholder: 'Why is this room flagged? Type @ to tag staff',
    inputLabel: 'Reason for flagging the room',
    offLabel: 'Flag room',
    onLabel: 'Save flag note',
    mentions: true,
  },
  outOfOrder: {
    title: 'Out of Order',
    placeholder: 'Why is this room out of order?',
    inputLabel: 'Reason the room is out of order',
    offLabel: 'Mark out of order',
    onLabel: 'Save out of order note',
    mentions: false,
  },
};

/** The disc a reason switch starts with: the pale flag, or the struck-through bed. */
function ReasonDisc({ kind, small = false }: { kind: ReasonKind; small?: boolean }) {
  const discStyle = small ? styles.flagIconCircleSmall : styles.flagIconCircle;
  if (kind === 'outOfOrder') {
    return (
      <View style={[discStyle, styles.outOfOrderDisc]}>
        <Icon name="ticket-out-of-order" size={(small ? 16 : 22) * scaleX} color="#5a759d" />
      </View>
    );
  }
  return (
    <View style={discStyle}>
      <Icon name="action-flag-outline" size={(small ? 18 : 24) * scaleX} color={colors.status.dirty} />
    </View>
  );
}

/**
 * How tall the status sheet actually renders, in design px.
 *
 * This is a *placement* estimate, not a size — the card is content-sized. It
 * decides whether the popover opens below the pill or flips above it, and
 * AllRoomsScreen imports it to work out how far to scroll. Both go wrong if it
 * lies, so it is measured from the running app rather than taken from the file:
 * 321pt on a 402pt-wide device is 351 design px.
 *
 * The frame draws 430 (path y=83.57 to y=513.57 — the 443.473 this used to be
 * was the `Union` bbox, which includes the tail). Ours is shorter because the
 * internal rhythm is tighter than the design's: the frame spaces its rows ~29px
 * apart against our 16, and pads 33.5/34.5 top and bottom against our 24.
 * Adopting those would land back on ~430, but it also makes the sheet 79px
 * taller, which on this screen leaves too little room for the card it points
 * at.
 */
export const STATUS_MODAL_HEIGHT = 351;

/** Which options a reader may pick — see `statusOptionsFor`. */
export type StatusOptionRights = {
  /** Mark / unmark priority — `rooms.rush.toggle`. Room attendants do not. */
  canSetPriority?: boolean;
  /** Mark Inspected — leadership and supervisors, never the attendant who cleaned it. */
  canInspect?: boolean;
};

/** The option that puts a room into each activity state. */
const ACTIVITY_OPTION: Partial<Record<RoomActivityKind, StatusChangeOption>> = {
  dnd: 'DoNotDisturb',
  refuseService: 'RefuseService',
  returnLater: 'ReturnLater',
  paused: 'Pause',
};

/**
 * The options this reader sees for a room currently in `currentStatus`, and
 * in `activity` (Do Not Disturb, refused…) when it is in one.
 */
export function statusOptionsFor(
  currentStatus: RoomStatus,
  rights: StatusOptionRights = {},
  activity: RoomActivityKind = 'none'
) {
  const { canSetPriority = true, canInspect = true } = rights;
  const activeOption = ACTIVITY_OPTION[activity];
  return STATUS_OPTIONS.filter((option) => {
    if (option.id === 'Priority' && !canSetPriority) return false;
    if (option.id === 'Inspected' && !canInspect) return false;
    // An option matching where the room already is would be a no-op: its
    // status, or the state it is in (DND on a Do Not Disturb room). Each
    // state's next step lives in the room's panel ("Still DND", "Sign removed").
    // A paused room is still In Progress underneath, and In Progress is how it
    // resumes, so it stays on the menu.
    if (STATUS_OPTION_IDS.includes(option.id) && option.id === currentStatus && !(option.id === 'InProgress' && activity === 'paused')) {
      return false;
    }
    if (option.id === activeOption) return false;
    return true;
  });
}

/**
 * Design px the status face will take for a given option count — the same
 * breakdown as STATUS_MODAL_HEIGHT (351 = 2 rows of 7 options + the flag row):
 * 48 padding, 40 title, ~92 per row of four, 25 rule + 55 flag row.
 *
 * Drives how far the list scrolls up before the sheet opens below the pill, so
 * an attendant's shorter menu does not lift the card further than it needs.
 */
export function statusSheetHeight(optionCount: number, hasFlagRow: boolean): number {
  const rows = Math.max(1, Math.ceil(optionCount / 4));
  return 48 + 40 + rows * 92 + (hasFlagRow ? 80 : 0);
}

/**
 * Roughly how tall the clean checklist stands — Figma 2584:1276 draws 678.968
 * for four items; the clean list has two.
 *
 * Only used to choose between opening below the button and flipping above it.
 * The card is clamped to the room actually available and scrolls inside it, so
 * this being a little out costs nothing.
 */
// Figma 1772-255: the card's body is 553 (566 with the tail).
const CLEAN_CHECKLIST_HEIGHT = 553;
// Figma 2702-1025: four checks, the card about 660 tall.
const INSPECTION_CHECKLIST_HEIGHT = 660;

/** Figma 2702-1025 — what a supervisor confirms before marking a room Inspected. */
const INSPECTION_CHECKLIST_ITEMS: readonly ChecklistItem[] = [
  { id: 'dust', iconName: 'checklist-dust', label: 'No visible dust on surfaces, lamps, TV, or frames' },
  { id: 'bed', iconName: 'checklist-bed', label: 'Bed made to hotel standard' },
  { id: 'curtains', iconName: 'checklist-curtains', label: 'Curtains/blinds properly arranged' },
  { id: 'minibar', iconName: 'checklist-minibar', label: 'Items in the mini bar checked and replaced' },
];

/**
 * A room cannot be marked clean on the attendant's word alone — these have to
 * be confirmed first. Figma 2584:1276 shows the inspection list; the cleaning
 * list is the shorter one the product already defined.
 */
const CLEAN_CHECKLIST_ITEMS: readonly ChecklistItem[] = [
  {
    id: 'curtains',
    iconName: 'checklist-curtains',
    label: 'Curtains/blinds properly arranged',
  },
  {
    id: 'minibar',
    iconName: 'checklist-minibar',
    label: 'Items in the mini bar checked and replaced',
  },
];

interface StatusChangeModalProps {
  visible: boolean;
  onClose: () => void;
  onStatusSelect: (status: StatusChangeOption) => void;
  /**
   * Inspected, confirmed through the Inspection Checklist, with its report.
   * Without it, choosing Inspected sets the status directly.
   */
  onInspectComplete?: (report: CleaningReport) => void;
  /** The inspection failed: "Send back to Dirty" under the slider. */
  onInspectReject?: () => void;
  currentStatus: RoomStatus;
  room?: RoomCardData; // Room data
  buttonPosition?: PopoverAnchor; // Status button position on screen
  showTriangle?: boolean; // Whether to show the triangle pointer (default: true)
  headerHeight?: number; // Header height in design pixels (default: 232, use 217 for AllRoomsScreen)
  /**
   * Window y in real px where the blur starts — pass the tapped card's measured
   * bottom to keep that card sharp, per Figma 406-1783. Forwarded untouched.
   */
  blurTop?: number | null;
  /** When provided, shows the Flag room row and calls this when the user toggles it */
  /**
   * Flag or unflag the room. Flagging carries the reason typed under the switch
   * (Figma 406-1783, "Reason/note"); unflagging passes null to clear it.
   */
  onFlagToggle?: (flagged: boolean, reason: string | null, mentionIds: string[]) => void | Promise<void>;
  /**
   * Cleaned, confirmed through the Clean Checklist, with its report (ticks,
   * photos, note) to file. Without it, the checklist just sets Cleaned.
   */
  onCleanComplete?: (report: CleaningReport) => void;
  /** Hide options this reader may not use (room attendants: no Priority, no Inspected). */
  canSetPriority?: boolean;
  canInspect?: boolean;
  /**
   * False when nobody is assigned to the room: In Progress, Pause, Return Later
   * and Refuse Service are then shown dimmed, and tapping one says to assign
   * a room attendant first.
   */
  canStartCleaning?: boolean;
  /**
   * Remove the room's promise time. When given and a promise is set, the
   * Set Promise Time row shows that time and a remove button.
   */
  onRemovePromise?: () => void;
  /**
   * The status options this reader may use on this room, from the room status
   * rules (`roomStatusMachine`). When given, every other status option is
   * hidden — Priority, the flag row and the promise row keep their own rules.
   */
  allowedOptions?: ReadonlyMap<StatusChangeOption, ResolvedOption>;
  /** The attendant a supervisor would be acting for, named in the note. */
  overrideFor?: string | null;
  /** Set / remove promise time — managers and supervisors only. Hides the row. */
  canSetPromise?: boolean;
  /**
   * Engineering's menu (Figma 4686:686, statuses per the user 2026-11-18):
   * Priority, Unchecked, In Progress / Pause / Resume, Checked, then Out of
   * Order and Flag Room. Replaces the housekeeping grid.
   */
  engineering?: {
    /** The room's engineering round now. */
    round?: DepartmentRoomState;
    /** Leads set engineering's own priority. */
    canSetPriority: boolean;
    onAction: (action: DepartmentRoundAction) => void;
    /** Out of order from today with a reason, or back in order. Without it, no row. */
    onOutOfOrderToggle?: (outOfOrder: boolean, reason: string | null) => Promise<void>;
  };
}

/**
 * What an option is called when it does something more specific than its
 * status name: "Dirty" on a Do Not Disturb room is the sign coming down.
 */
const ACTION_LABEL: Partial<Record<RoomAction, string>> = {
  resume: 'Resume',
  undo_start: 'Undo start',
  dnd_recheck: 'Still DND',
  dnd_clear: 'Sign removed',
  refuse_clear: 'Service back on',
  return_later_clear: 'Clear return',
};

/** Which face of the popover is showing. */
type PopoverFace = 'status' | 'cleanChecklist' | 'inspectionChecklist' | 'flag' | 'outOfOrder';

export default function StatusChangeModal({
  visible,
  onClose,
  onStatusSelect,
  onInspectComplete,
  onInspectReject,
  currentStatus,
  room,
  buttonPosition,
  showTriangle = true,
  headerHeight = 232,
  blurTop,
  onFlagToggle,
  onCleanComplete,
  canSetPriority = true,
  canInspect = true,
  canStartCleaning = true,
  onRemovePromise,
  allowedOptions,
  overrideFor,
  canSetPromise = true,
  engineering,
}: StatusChangeModalProps) {
  /*
   * Choosing "Cleaned" turns this card into the clean checklist rather than
   * handing off to a second modal. The old flow closed this popover and opened
   * another one that redrew the same blur, tail and anchoring maths from its own
   * copy — so the card visibly blinked, and the two copies had already drifted
   * apart on tail shape, margin and spacing.
   */
  const [view, setView] = useState<PopoverFace>('status');

  /*
   * Always reopen on the status list, whatever the last visit ended on.
   *
   * Done on the way out rather than in an effect watching `visible`: every exit
   * the popover has — a status chosen, the slider pulled, the backdrop tapped,
   * the back button — runs through `onClose`, so this is the one place it needs
   * to happen, and it avoids a setState that would cascade a render on open.
   */
  const handleClose = () => {
    setView('status');
    onClose();
  };

  if (!room) return null;

  const isInspection = view === 'inspectionChecklist';
  const isChecklist = view === 'cleanChecklist' || isInspection;
  const isFlagEditor = view === 'flag' && !!onFlagToggle;
  const isOutOfOrderEditor = view === 'outOfOrder' && !!engineering?.onOutOfOrderToggle;
  const hasOutOfOrderRow = !!engineering?.onOutOfOrderToggle;
  const priorityOption = STATUS_OPTIONS.find((o) => o.id === 'Priority');
  const options = allowedOptions
    ? STATUS_OPTIONS.filter(
        (option) => (option.id === 'Priority' && canSetPriority) || allowedOptions.has(option.id)
      )
    : statusOptionsFor(currentStatus, { canSetPriority, canInspect }, deriveRoomActivityState(room).kind);
  /** The name an option shows: its action's when that says more (see ACTION_LABEL). */
  const labelFor = (id: StatusChangeOption, fallback: string) => {
    const resolved = allowedOptions?.get(id);
    if (!resolved) return fallback;
    if (resolved.action === 'send_back') return currentStatus === 'Inspected' ? 'Reopen' : 'Send back';
    return ACTION_LABEL[resolved.action] ?? fallback;
  };
  const actsForAttendant = !!allowedOptions && [...allowedOptions.values()].some((o) => o.viaOverride);
  const nothingToChange = !!allowedOptions && options.filter((o) => o.id !== 'Priority').length === 0;
  const hasFlagRow = !!onFlagToggle;
  // A promise only stands until the room is clean (see promiseLine).
  const promiseAt = room.promiseTimeAt ? Date.parse(room.promiseTimeAt) : NaN;
  const hasPromise =
    Number.isFinite(promiseAt) && currentStatus !== 'Cleaned' && currentStatus !== 'Inspected';
  /** Rough design-px height of the flag editor, for the lift. */
  const FLAG_EDITOR_HEIGHT = 300;

  return (
    <StatusPopover
      visible={visible}
      onClose={handleClose}
      buttonPosition={buttonPosition}
      headerHeight={headerHeight}
      blurTop={blurTop}
      showTriangle={showTriangle}
      contentHeight={
        isChecklist
          ? isInspection
            ? INSPECTION_CHECKLIST_HEIGHT
            : CLEAN_CHECKLIST_HEIGHT
          : isFlagEditor || isOutOfOrderEditor
            ? FLAG_EDITOR_HEIGHT
            : engineering
              ? statusSheetHeight(3 + (engineering.canSetPriority ? 1 : 0), hasFlagRow) +
                (hasOutOfOrderRow ? 80 : 0)
              : statusSheetHeight(options.length, hasFlagRow) + (canSetPromise ? PROMISE_ROW_HEIGHT : 0)
      }
      clampHeight={isChecklist}
      // Always under the status pill, never flipped above it.
      placement="below"
    >
      {(dismiss) => {
        // Saved first, closed after: a failed save keeps the menu open (the
        // screen reports the error) instead of vanishing as if it worked.
        const submitFlag: FlagSubmit = async (flagged, reason, mentionIds) => {
          await onFlagToggle?.(flagged, reason, mentionIds);
          dismiss();
        };
        const submitOutOfOrder: FlagSubmit = async (on, reason) => {
          await engineering?.onOutOfOrderToggle?.(on, reason);
          dismiss();
        };
        if (isFlagEditor) {
          return (
            <FlagEditor
              flagged={room.flagged}
              savedReason={room.flagReason ?? ''}
              onBack={() => setView('status')}
              onSubmit={submitFlag}
            />
          );
        }
        if (isOutOfOrderEditor) {
          return (
            <FlagEditor
              kind="outOfOrder"
              flagged={!!room.outOfOrder}
              savedReason={room.outOfOrder?.reason ?? ''}
              onBack={() => setView('status')}
              onSubmit={submitOutOfOrder}
            />
          );
        }
        return isInspection ? (
          <RoomChecklistPanel
            variant="inspection"
            title="Inspection Checklist"
            accentColor={colors.status.inspected}
            thumbIcon="status-approved"
            items={INSPECTION_CHECKLIST_ITEMS}
            onComplete={(report) =>
              dismiss(() => onInspectComplete?.({ ...report, kind: 'inspection' }))
            }
            onReject={onInspectReject ? () => dismiss(onInspectReject) : undefined}
          />
        ) : isChecklist ? (
          <RoomChecklistPanel
            title="Clean Checklist"
            accentColor={colors.status.cleaned}
            items={CLEAN_CHECKLIST_ITEMS}
            onComplete={(report) =>
              dismiss(() => (onCleanComplete ? onCleanComplete(report) : onStatusSelect('Cleaned')))
            }
          />
        ) : engineering ? (
          <>
            <Text style={styles.headerText}>Change Status</Text>
            <View style={styles.optionsGrid}>
              {engineering.canSetPriority && priorityOption ? (
                <StatusOptionItem
                  key="Priority"
                  iconName={priorityOption.iconName}
                  glyphHeight={priorityOption.glyphHeight}
                  circleColor={priorityOption.circleColor}
                  glyphColor={priorityOption.glyphColor}
                  label={engineering.round?.priority ? 'Not priority' : priorityOption.label}
                  onPress={() =>
                    dismiss(() => engineering.onAction(engineering.round?.priority ? 'priority_off' : 'priority_on'))
                  }
                />
              ) : null}
              {engineeringOptions(engineering.round).map((option) => (
                <StatusOptionItem
                  key={option.id}
                  iconName={option.iconName}
                  glyphHeight={option.glyphHeight}
                  circleColor={option.circleColor}
                  glyphColor="#ffffff"
                  label={option.label}
                  disabled={option.current || option.blocked}
                  onPress={() => {
                    if (option.current || option.blocked) return;
                    dismiss(() => engineering.onAction(option.action));
                  }}
                />
              ))}
            </View>

            {hasOutOfOrderRow ? (
              <>
                <View style={styles.divider} />
                <FlagRow
                  kind="outOfOrder"
                  flagged={!!room.outOfOrder}
                  savedReason={room.outOfOrder?.reason ?? ''}
                  onOpenEditor={() => setView('outOfOrder')}
                  onSubmit={submitOutOfOrder}
                />
              </>
            ) : null}

            <View style={styles.divider} />
            {hasFlagRow ? (
              <FlagRow
                flagged={room.flagged}
                savedReason={room.flagReason ?? ''}
                onOpenEditor={() => setView('flag')}
                onSubmit={submitFlag}
              />
            ) : null}
          </>
        ) : (
          <>
            <Text style={styles.headerText}>Change Status</Text>
            {!canStartCleaning ? (
              <Text style={styles.needsAttendant} accessibilityRole="alert">
                Assign a room attendant to start cleaning this room.
              </Text>
            ) : actsForAttendant ? (
              <Text style={styles.needsAttendant}>
                {`Cleaning steps are ${overrideFor ? `${overrideFor}'s` : "the attendant's"}. Acting for them asks for a reason.`}
              </Text>
            ) : nothingToChange ? (
              <Text style={styles.needsAttendant}>Nothing to change on this room right now.</Text>
            ) : null}

            <View style={styles.optionsGrid}>
              {options.map((option) => {
                const blocked = !canStartCleaning && NEEDS_ATTENDANT.includes(option.id);
                return (
                <StatusOptionItem
                  key={option.id}
                  disabled={blocked}
                  iconName={option.iconName}
                  glyphHeight={option.glyphHeight}
                  circleColor={option.circleColor}
                  glyphColor={option.glyphColor}
                  label={labelFor(option.id, option.label)}
                  onPress={() => {
                    // Dimmed, and the line above says why; the room is not changed.
                    if (blocked) return;
                    // Cleaned swaps this card over to the checklist; the status
                    // only changes once the slider is pulled.
                    if (option.id === 'Cleaned') {
                      setView('cleanChecklist');
                      return;
                    }
                    // Inspected does the same with the inspection list.
                    if (option.id === 'Inspected' && onInspectComplete) {
                      setView('inspectionChecklist');
                      return;
                    }
                    dismiss(() => onStatusSelect(option.id));
                  }}
                />
                );
              })}
            </View>

            {/* Flag room row - matches Figma (red flag on a pale circle, red label, toggle).
                Only for readers who may flag (rooms.flag.toggle) — a disabled
                switch they can never use is noise, not information. */}
            {hasFlagRow ? (
              <>
                <View style={styles.divider} />
                <FlagRow
                  flagged={room.flagged}
                  savedReason={room.flagReason ?? ''}
                  onOpenEditor={() => setView('flag')}
                  onSubmit={submitFlag}
                />
              </>
            ) : (
              <View style={styles.divider} />
            )}

            {/* Managers and supervisors only (rooms.inspect). */}
            {canSetPromise ? (
            <>
            {/*
              Figma 406-1783: Promise Time is a row under the flag, not a circle
              in the grid. With a promise set it shows the time (tap to change
              it) and a remove button in place of the chevron.
            */}
            <Pressable
              onPress={() => dismiss(() => onStatusSelect('PromisedTime'))}
              style={({ pressed }) => [styles.promiseRow, pressed && styles.promiseRowPressed]}
              accessibilityRole="button"
              accessibilityLabel={hasPromise ? `Promise time ${formatDueTime(promiseAt)}. Change it` : PROMISE_TIME_ROW.label}
            >
              <View style={[styles.promiseDisc, { backgroundColor: PROMISE_TIME_ROW.circleColor }]}>
                <Icon
                  name={PROMISE_TIME_ROW.iconName}
                  size={PROMISE_TIME_ROW.glyphHeight * scaleX}
                  color={PROMISE_TIME_ROW.glyphColor}
                />
              </View>
              {hasPromise ? (
                <View style={styles.promiseText}>
                  <Text style={styles.promiseSetLabel}>Promise time</Text>
                  <Text style={styles.promiseSetTime} numberOfLines={1}>
                    Ready by {formatDueTime(promiseAt)} · tap to change
                  </Text>
                </View>
              ) : (
                <Text style={styles.promiseLabel}>{PROMISE_TIME_ROW.label}</Text>
              )}
              {hasPromise && onRemovePromise ? (
                <Pressable
                  onPress={() => dismiss(onRemovePromise)}
                  hitSlop={10}
                  style={({ pressed }) => [styles.promiseRemove, pressed && { opacity: 0.6 }]}
                  accessibilityRole="button"
                  accessibilityLabel="Remove promise time"
                >
                  <Ionicons name="close" size={18 * scaleX} color="#f92424" />
                  <Text style={styles.promiseRemoveText}>Remove</Text>
                </Pressable>
              ) : (
                <Icon name="action-chevron" size={23 * scaleX} color="#000000" style={styles.promiseChevron} />
              )}
            </Pressable>
            </>
            ) : null}
          </>
        );
      }}
    </StatusPopover>
  );
}

/** Design px the Set Promise Time row adds to the sheet — 78 tall, 37 above it. */
/** The Set Promise Time row's share of the sheet (exported: the Rooms list makes room for it). */
export const PROMISE_ROW_HEIGHT = 115;

const REASON_MAX = 280;
/** How many staff the @ list offers at once. */
const MENTION_LIMIT = 5;

type Mentionable = { id: string; name: string; subtitle?: string; avatar?: string };

/** The `@query` being typed at the end of the text, or null. Names may contain spaces. */
function activeMention(text: string): { start: number; query: string } | null {
  const at = text.lastIndexOf('@');
  if (at < 0) return null;
  // The @ must start a word, and the query may not run across a line break.
  if (at > 0 && !/\s/.test(text[at - 1])) return null;
  const query = text.slice(at + 1);
  if (query.includes('\n') || query.length > 30) return null;
  return { start: at, query };
}

/** Ids of staff whose "@Full Name" is still in the text. */
function mentionedIds(text: string, staff: readonly Mentionable[]): string[] {
  const lower = text.toLowerCase();
  return staff.filter((m) => lower.includes(`@${m.name.toLowerCase()}`)).map((m) => m.id);
}

/** Saves a flag change and waits; the caller closes the menu on success. */
type FlagSubmit = (flagged: boolean, reason: string | null, mentionIds: string[]) => Promise<void>;

/**
 * The Flag Room row on the status list — Figma 406-1783.
 *
 * Switching it on opens the flag editor (its own face of this menu, like the
 * clean checklist) so the reason box is always fully in view rather than
 * pushed below the fold of a height-capped card. On a flagged room the saved
 * reason shows under the label and tapping the row opens the editor to change
 * it; switching off unflags straight away.
 */
function FlagRow({
  kind = 'flag',
  flagged,
  savedReason,
  onOpenEditor,
  onSubmit,
}: {
  kind?: ReasonKind;
  flagged: boolean;
  savedReason: string;
  onOpenEditor: () => void;
  onSubmit: FlagSubmit;
}) {
  const [saving, setSaving] = useState(false);

  const toggle = async (next: boolean) => {
    if (next) {
      onOpenEditor();
      return;
    }
    if (!flagged || saving) return;
    setSaving(true);
    try {
      await onSubmit(false, null, []);
    } catch {
      setSaving(false);
    }
  };

  return (
    <Pressable
      style={styles.flagRoomContainer}
      onPress={flagged ? onOpenEditor : undefined}
      disabled={!flagged || saving}
      accessibilityRole={flagged ? 'button' : undefined}
      accessibilityLabel={flagged ? `Edit ${REASON_KIND[kind].title.toLowerCase()} reason` : undefined}
    >
      <ReasonDisc kind={kind} />
      <View style={styles.flagRoomLabel}>
        <Text style={styles.flagRoomText}>{REASON_KIND[kind].title}</Text>
        {flagged && savedReason ? (
          <Text style={styles.flagRoomReason} numberOfLines={1}>
            {savedReason}
          </Text>
        ) : null}
      </View>
      {saving ? (
        <ActivityIndicator color={colors.status.dirty} style={styles.flagRowSpinner} />
      ) : (
        <FlagToggle value={flagged} onValueChange={(next) => void toggle(next)} scaleX={scaleX} />
      )}
    </Pressable>
  );
}

/**
 * The flag editor — Flag Room > Reason/note, Figma 406-1783.
 *
 * The reason box takes focus at once. A send button appears inside it only
 * when there is something to save (a reason, or a change to the saved one);
 * tapping it shows a spinner, saves the flag, the reason and anyone @tagged,
 * and closes the menu once the database confirms. Typing "@" lists staff to
 * tag above the box (so the keyboard cannot hide them); they are notified on
 * save. The chevron goes back to the status list without saving; the switch
 * does the same for a new flag, or unflags a room that already was.
 */
function FlagEditor({
  kind = 'flag',
  flagged,
  savedReason,
  onBack,
  onSubmit,
}: {
  kind?: ReasonKind;
  flagged: boolean;
  savedReason: string;
  onBack: () => void;
  onSubmit: FlagSubmit;
}) {
  const [reason, setReason] = useState(savedReason);
  const [staff, setStaff] = useState<Mentionable[]>([]);
  const [saving, setSaving] = useState(false);
  const trimmed = reason.trim();
  const canSend = trimmed.length > 0 && (!flagged || trimmed !== savedReason.trim());

  const copy = REASON_KIND[kind];

  // Staff to tag, loaded once when the editor opens (Flag only).
  useEffect(() => {
    if (!copy.mentions) return;
    let cancelled = false;
    fetchStaffFromSupabase()
      .then((list) => {
        if (cancelled) return;
        setStaff(
          list
            .map((m) => ({
              id: m.id,
              name: m.name,
              subtitle: m.role ?? m.department,
              avatar: typeof m.avatar === 'string' ? m.avatar : undefined,
            }))
            .sort((x, y) => x.name.localeCompare(y.name))
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [copy.mentions]);

  const mention = copy.mentions ? activeMention(reason) : null;
  const suggestions =
    mention && !saving
      ? staff
          .filter((m) => m.name.toLowerCase().includes(mention.query.toLowerCase()))
          .slice(0, MENTION_LIMIT)
      : [];

  const pickMention = (person: Mentionable) => {
    if (!mention) return;
    setReason(`${reason.slice(0, mention.start)}@${person.name} `);
  };

  /** Save and wait; on failure stop the spinner and keep the text as typed. */
  const submit = async (nextFlagged: boolean, nextReason: string | null, ids: string[]) => {
    if (saving) return;
    setSaving(true);
    try {
      await onSubmit(nextFlagged, nextReason, ids);
    } catch {
      setSaving(false);
    }
  };

  const toggle = (next: boolean) => {
    if (next) return;
    if (flagged) void submit(false, null, []); // unflag
    else onBack(); // abandon a new flag
  };

  return (
    <View>
      <View style={styles.editorHeader}>
        <Pressable
          onPress={onBack}
          disabled={saving}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel="Back to status options"
        >
          <Icon name="action-chevron" size={20 * scaleX} color={colors.primary.main} />
        </Pressable>
        <View style={styles.editorTitleRow}>
          <ReasonDisc kind={kind} small />
          <Text style={styles.editorTitle}>{copy.title}</Text>
        </View>
        <FlagToggle value onValueChange={toggle} disabled={saving} scaleX={scaleX} />
      </View>

      <Text style={styles.reasonLabel}>Reason/note</Text>

      {/* Above the box, so the list stays in view over the keyboard. */}
      {suggestions.length > 0 ? (
        <View style={styles.mentionList}>
          {suggestions.map((person, index) => (
            <Pressable
              key={person.id}
              onPress={() => pickMention(person)}
              style={({ pressed }) => [
                styles.mentionRow,
                index > 0 && styles.mentionRowRule,
                pressed && styles.mentionRowPressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Tag ${person.name}`}
            >
              <Avatar uri={person.avatar} name={person.name} size={28 * scaleX} />
              <View style={styles.mentionText}>
                <Text style={styles.mentionName} numberOfLines={1}>
                  {person.name}
                </Text>
                {person.subtitle ? (
                  <Text style={styles.mentionSubtitle} numberOfLines={1}>
                    {person.subtitle}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          ))}
        </View>
      ) : null}

      <View style={styles.reasonBox}>
        <TextInput
          value={reason}
          onChangeText={setReason}
          editable={!saving}
          placeholder={copy.placeholder}
          placeholderTextColor="rgba(0,0,0,0.36)"
          multiline
          maxLength={REASON_MAX}
          textAlignVertical="top"
          autoFocus
          style={[styles.reasonInput, (canSend || saving) && styles.reasonInputWithSend]}
          accessibilityLabel={copy.inputLabel}
        />
        {canSend || saving ? (
          <Pressable
            onPress={() => void submit(true, trimmed, mentionedIds(trimmed, staff))}
            disabled={saving}
            hitSlop={8}
            style={({ pressed }) => [styles.sendButton, pressed && styles.sendButtonPressed]}
            accessibilityRole="button"
            accessibilityLabel={flagged ? copy.onLabel : copy.offLabel}
            accessibilityState={{ busy: saving }}
          >
            {saving ? (
              <ActivityIndicator size="small" color="#ffffff" />
            ) : (
              <Ionicons name="arrow-up" size={18 * scaleX} color="#ffffff" />
            )}
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Figma 406-1783: "Reason/note" Helvetica bold 15 at x46, the box 358x63 at
  // x45 with a 7% black hairline, its text light 13.
  editorHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 20 * scaleX,
  },
  editorTitleRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    marginLeft: 14 * scaleX,
  },
  /* Figma 4686:686 — the Out of Order disc is the pale #e7eaed of the tickets overview. */
  outOfOrderDisc: {
    backgroundColor: '#e7eaed',
  },
  flagIconCircleSmall: {
    width: 36 * scaleX,
    height: 36 * scaleX,
    borderRadius: 18 * scaleX,
    backgroundColor: colors.badge.priority,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10 * scaleX,
  },
  editorTitle: {
    fontSize: 18 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '700',
    color: colors.status.dirty,
  },
  flagRoomLabel: {
    flex: 1,
    minWidth: 0,
    marginRight: 8 * scaleX,
  },
  flagRoomReason: {
    marginTop: 2 * scaleX,
    fontSize: 12 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    color: '#1e1e1e',
  },
  flagRowSpinner: {
    width: 78 * scaleX,
  },
  reasonLabel: {
    fontSize: 15 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '700',
    color: '#000000',
    marginBottom: 12 * scaleX,
  },
  reasonBox: {
    borderWidth: 1,
    borderColor: 'rgba(0, 0, 0, 0.07)',
  },
  reasonInput: {
    minHeight: 63 * scaleX,
    maxHeight: 120 * scaleX,
    paddingHorizontal: 11 * scaleX,
    paddingTop: 12 * scaleX,
    paddingBottom: 12 * scaleX,
    fontSize: 13 * scaleX,
    lineHeight: 17 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    color: '#000000',
  },
  /** Keeps text clear of the send button in the bottom-right corner. */
  reasonInputWithSend: {
    paddingRight: 48 * scaleX,
  },
  sendButton: {
    position: 'absolute',
    right: 8 * scaleX,
    bottom: 8 * scaleX,
    width: 32 * scaleX,
    height: 32 * scaleX,
    borderRadius: 16 * scaleX,
    backgroundColor: colors.status.dirty,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendButtonPressed: {
    opacity: 0.8,
  },
  mentionList: {
    marginBottom: 6 * scaleX,
    borderWidth: 1,
    borderColor: '#e6e6e6',
    borderRadius: 9 * scaleX,
    backgroundColor: '#ffffff',
    overflow: 'hidden',
  },
  mentionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12 * scaleX,
    paddingVertical: 8 * scaleX,
  },
  mentionRowRule: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(0, 0, 0, 0.11)',
  },
  mentionRowPressed: {
    backgroundColor: 'rgba(90, 117, 157, 0.07)',
  },
  mentionText: {
    flex: 1,
    minWidth: 0,
    marginLeft: 10 * scaleX,
  },
  mentionName: {
    fontSize: 14 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '600',
    color: '#1e1e1e',
  },
  mentionSubtitle: {
    marginTop: 1 * scaleX,
    fontSize: 12 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    color: '#6b7a90',
  },
  headerText: {
    fontSize: 20 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: typography.fontWeights.bold as any,
    color: colors.primary.light,
    marginBottom: 16 * scaleX,
  },
  needsAttendant: {
    marginTop: -8 * scaleX,
    marginBottom: 14 * scaleX,
    fontSize: 14 * scaleX,
    fontFamily: typography.fontFamily.primary,
    color: '#f92424',
  },
  /*
   * Four equal columns, reaching into the sheet's side padding: the icons
   * spread wider and each label has more room (client, 2026-11-26: "increase
   * the space between each icon — there is a lot of space on the side").
   */
  optionsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-start',
    alignItems: 'flex-start',
    marginHorizontal: -16 * scaleX,
  },
  /** Figma 406-1783, node 4352:2919: 357 x 78 on #f7f9fb, disc at 18, label at 82. */
  promiseRow: {
    marginTop: 21 * scaleX,
    marginLeft: 11 * scaleX,
    marginRight: 0,
    height: 78 * scaleX,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 18 * scaleX,
    paddingRight: 35 * scaleX,
    backgroundColor: '#f7f9fb',
  },
  promiseRowPressed: { backgroundColor: '#eef2f7' },
  promiseDisc: {
    width: 51 * scaleX,
    height: 51 * scaleX,
    borderRadius: 25.5 * scaleX,
    alignItems: 'center',
    justifyContent: 'center',
  },
  promiseLabel: {
    flex: 1,
    marginLeft: 13 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '700',
    fontSize: 13 * scaleX,
    color: '#222427',
  },
  promiseText: { flex: 1, marginLeft: 13 * scaleX },
  promiseSetLabel: {
    fontFamily: typography.fontFamily.primary,
    fontWeight: '700',
    fontSize: 13 * scaleX,
    color: '#222427',
  },
  promiseSetTime: {
    marginTop: 3 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '300',
    fontSize: 13 * scaleX,
    color: '#334866',
  },
  /** A red pill: the one way out of a promise, easy to hit and hard to mistake. */
  promiseRemove: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2 * scaleX,
    marginRight: -19 * scaleX,
    paddingVertical: 6 * scaleX,
    paddingHorizontal: 10 * scaleX,
    borderRadius: 16 * scaleX,
    backgroundColor: '#ffebeb',
  },
  promiseRemoveText: {
    fontFamily: typography.fontFamily.primary,
    fontWeight: '700',
    fontSize: 12 * scaleX,
    color: '#f92424',
  },
  /** The registered chevron points left; the row's points right. */
  promiseChevron: { transform: [{ rotate: '180deg' }] },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(90, 117, 157, 0.35)', // Figma draws a 0.2px #5A759D rule
    marginTop: 8 * scaleX,
    marginBottom: 16 * scaleX,
    width: '100%',
  },
  flagRoomContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 4 * scaleX,
  },
  flagIconCircle: {
    width: 51.007 * scaleX,
    height: 51.007 * scaleX,
    borderRadius: (51.007 / 2) * scaleX,
    backgroundColor: colors.badge.priority,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12 * scaleX,
  },
  flagRoomText: {
    fontSize: 13 * scaleX,
    fontFamily: typography.fontFamily.secondary,
    fontWeight: typography.fontWeights.bold as any,
    color: colors.status.dirty,
    textAlign: 'left',
  },
});
