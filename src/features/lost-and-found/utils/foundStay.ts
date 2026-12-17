/**
 * Whose item it is: the stay linked to the item (the back office links one
 * when it registers an item), else the stay the room had on the day the item
 * was found, else the last stay to leave the room in the 30 days before.
 *
 * Never the room's current or next guest: someone who arrived after the item
 * was found can't have left it. The back office uses the same rule (`stayOn`
 * in hestia-backoffice `features/lost-and-found/queries.ts`), so both show and
 * search the same guest.
 */

type StayDates = { arrival_date?: string | null; departure_date?: string | null };

/** How far back the room's last stay still counts as the item's guest. */
const LOOK_BACK_DAYS = 30;

/** "YYYY-MM-DD" in the phone's own zone (staff phones are at the hotel). */
function localDay(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function daysBefore(day: string, days: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

export function foundStay<T extends StayDates>(
  linked: T | null | undefined,
  roomStays: T[] | T | null | undefined,
  foundAt: string | null | undefined
): T | null {
  if (linked) return linked;
  const day = foundAt ? localDay(foundAt) : null;
  if (!day) return null;
  // Newest first, as the back office's stayOn: on a changeover day the arriving stay wins.
  const stays = (Array.isArray(roomStays) ? roomStays : roomStays ? [roomStays] : [])
    .filter((s) => s.arrival_date && s.departure_date)
    .sort((a, b) => (a.arrival_date! < b.arrival_date! ? 1 : -1));
  const inRoom = stays.find((s) => s.arrival_date! <= day && day <= s.departure_date!);
  if (inRoom) return inRoom;
  const earliest = daysBefore(day, LOOK_BACK_DAYS);
  const left = stays
    .filter((s) => s.departure_date! <= day && s.departure_date! >= earliest)
    .sort((a, b) => (a.departure_date! < b.departure_date! ? 1 : -1));
  return left[0] ?? null;
}
