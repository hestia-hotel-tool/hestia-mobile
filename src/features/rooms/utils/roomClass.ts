/**
 * What a room card shows where it used to show the room type code (RO1K,
 * JS2KT…): the room type's class, set on the back office's Room types page
 * (room_types.room_class: 0 = STD, 1–5 = VIP 1–5). The client: the type codes
 * mean nothing on the floor (2026-12-17). Same labels as the back office
 * (`roomClassOf` in hestia-backoffice `features/room-types/roomClass.ts`).
 */
export const STANDARD_CLASS = 'STD';

/** A room without a type, a class of 0 or an unknown value is STD. */
export function roomClassLabel(value: number | null | undefined): string {
  return value != null && Number.isInteger(value) && value >= 1 && value <= 5 ? `VIP ${value}` : STANDARD_CLASS;
}
