import type { RoomChange } from './useLiveRoomChanges';

/**
 * Whether a live reservation change concerns a room: a stay in it now, or one
 * that just left it (the old row, sent in full since migration 20261231090000).
 * A delete whose room can't be read counts, so a removed stay is never missed.
 */
export function stayConcernsRoom(change: RoomChange, roomId: string | null | undefined): boolean {
  if (change.table !== 'reservations' || !roomId) return false;
  if (change.event === 'DELETE' && change.old.room_id === undefined) return true;
  return change.row.room_id === roomId || change.old.room_id === roomId;
}
