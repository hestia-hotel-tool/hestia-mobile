import React, { useCallback, useState } from 'react';
import { Alert, useWindowDimensions, type View as RNView } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import StaffActionMenu, {
  STAFF_ACTION_MENU_TAIL,
  staffActionMenuHeight,
  type StaffRoomsAction,
} from '@features/staff/components/staffRooms/StaffActionMenu';
import { useToast } from '@/contexts/ToastContext';
import { scaleX } from '@/utils/responsive';

/** A rectangle in window coordinates (measureInWindow). */
export type AnchorRect = { x: number; y: number; width: number; height: number };

/** Measure a view in window coordinates; null when it cannot be measured. */
export function measureAnchor(ref: React.RefObject<RNView | null>): Promise<AnchorRect | null> {
  return new Promise((resolve) => {
    const node = ref.current;
    if (!node?.measureInWindow) {
      resolve(null);
      return;
    }
    // On iOS measureInWindow can fail to call back at all for some views
    // (see ItemStatusPill): never leave the tap hanging — open unanchored.
    let done = false;
    const finish = (rect: AnchorRect | null) => {
      if (done) return;
      done = true;
      resolve(rect);
    };
    const timer = setTimeout(() => finish(null), 200);
    try {
      node.measureInWindow((x, y, width, height) => {
        clearTimeout(timer);
        finish(height > 0 ? { x, y, width, height } : null);
      });
    } catch {
      clearTimeout(timer);
      finish(null);
    }
  });
}

/**
 * Unassign, asked first — the same question everywhere (client, 2026-11-28:
 * one Assign / Reassign / Unassign workflow across modules). `what` is
 * "Room 201", "Floor 3", "this ticket"; `who` the person losing it.
 */
export function confirmUnassign(what: string, who: string | null | undefined, onConfirm: () => void) {
  Alert.alert(`Unassign ${what}?`, `It will no longer be ${who ? `${who}'s` : 'assigned to anyone'}. They will be told.`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Unassign', style: 'destructive', onPress: onConfirm },
  ]);
}

export type AssigneeMenuRequest = {
  /** The person pill that was tapped: the menu hangs under it, its tail pointing up. */
  anchor: AnchorRect | null;
  /** Kept sharp in the blur — the card the menu is about. Optional. */
  spotlight?: AnchorRect | null;
  /** "Room 201", "Floor 3", "this ticket" — for the labels and the questions. */
  what: string;
  /** Who has it now. */
  assigneeName?: string | null;
  /** "Reassign Room", "Reassign Floor", "Reassign Ticket". */
  reassignLabel: string;
  /** Opens the picker. Called once the menu has faded (iOS shows one modal at a time). */
  onReassign: () => void;
  /** Takes it off them. Throw to report failure; the toast says what happened. */
  onUnassign: () => Promise<void>;
};

const ACTIONS: readonly StaffRoomsAction[] = ['reassign', 'unassign'];
/** Between the pill and the tail's tip, as on the Rooms list. */
const GAP = 16;

/**
 * The person pill's menu, the same in every module — Rooms list, Room Detail,
 * Engineering floors, Tickets (client, 2026-11-28):
 *
 *   empty pill      → the caller opens the picker directly ("Assign …")
 *   assigned pill   → this menu: Reassign … / Unassign
 *   Reassign        → the caller's picker
 *   Unassign        → asked first (confirmUnassign), then a toast
 *
 * The person taken off is told by the server (notice + a chat message from
 * whoever did it — migration 20261128100000), so callers only make the change.
 *
 * It is the Rooms list's menu (StaffActionMenu, Figma 4360:4196), hung under
 * the pill with its tail pointing at it, or above it with no tail when there
 * is no room below.
 */
export function useAssigneeMenu() {
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [request, setRequest] = useState<AssigneeMenuRequest | null>(null);
  const [open, setOpen] = useState(false);

  const show = useCallback((next: AssigneeMenuRequest) => {
    setRequest(next);
    setOpen(true);
  }, []);

  const close = useCallback(() => setOpen(false), []);

  const select = (action: StaffRoomsAction) => {
    const r = request;
    setOpen(false);
    if (!r) return;
    if (action === 'reassign') {
      setTimeout(r.onReassign, 350);
      return;
    }
    if (action === 'unassign') {
      setTimeout(
        () =>
          confirmUnassign(r.what, r.assigneeName, () => {
            r.onUnassign()
              .then(() =>
                toast.show(`${capitalise(r.what)} is no longer ${r.assigneeName ? `${r.assigneeName}'s` : 'assigned'}.`, {
                  type: 'success',
                  title: 'Unassigned',
                })
              )
              .catch((e: unknown) =>
                toast.show(e instanceof Error && e.message ? e.message : 'Please try again.', {
                  type: 'error',
                  title: 'Not unassigned',
                })
              );
          }),
        350
      );
    }
  };

  // Placement: under the pill if the card fits, else above it (no tail).
  const width = 302 * scaleX;
  const height = staffActionMenuHeight(ACTIONS);
  const a = request?.anchor;
  const belowTop = a ? a.y + a.height + GAP * scaleX + STAFF_ACTION_MENU_TAIL.height - 1 : insets.top + 80;
  const fitsBelow = belowTop + height <= windowHeight - insets.bottom - 12;
  const top = a && !fitsBelow ? Math.max(insets.top + 8, a.y - GAP * scaleX - height) : belowTop;
  const left = a ? Math.min(Math.max(8, a.x - 8 * scaleX), windowWidth - width - 8) : (windowWidth - width) / 2;
  const tailX = a && fitsBelow ? Math.min(Math.max(left + 20, a.x + Math.min(a.width, 40) / 2), left + width - 20) : undefined;

  const element = (
    <StaffActionMenu
      visible={open && !!request}
      top={top}
      left={left}
      blurTop={0}
      spotlight={request?.spotlight ?? null}
      tailX={tailX}
      items={ACTIONS}
      labels={{ reassign: request?.reassignLabel ?? 'Reassign' }}
      onClose={close}
      onSelect={select}
    />
  );

  return { show, close, element };
}

const capitalise = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
