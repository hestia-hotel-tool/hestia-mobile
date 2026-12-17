/**
 * Rooms service (Supabase)
 * Fetches rooms with reservations and guests; updates room state.
 */

import { supabase } from '@/lib/supabase';
import { getMyHotelId } from '@/lib/tenant';
import { formatClockTime } from '@/utils/formatting';
import { normalizeVipCode } from '@/domain/vip';
import { ensureVipTiers, getVipTiers } from '@/store/vipTiers';
import { roomClassOn, type ClassStay } from '../utils/roomClass';
import { asAssignmentDepartment, type AssignmentDepartment } from '@/domain/assignments';
import type {
  AllRoomsScreenData,
  RoomCardData,
  GuestInfo,
  StaffInfo,
  FrontOfficeStatus,
  RoomStatus,
  ReservationStatus,
  PromisedTime,
  NoteMadeBy,
  DepartmentRoomState,
} from '../types/allRooms.types';

type RoomRow = {
  id: string;
  room_number: string;
  category: string | null;
  credit: number | null;
  linen_status: string | null;
  priority: string | null;
  flagged: boolean | null;
  flag_reason?: string | null;
  special_instructions: string | null;
  house_keeping_status: string | null;
  return_later_at?: string | null;
  return_later_reason?: string | null;
  paused_at?: string | null;
  refuse_service_at?: string | null;
  refuse_service_reason?: string | null;
  promise_time_at?: string | null;
  cleaning_started_at?: string | null;
  cleaning_elapsed_seconds?: number | null;
  in_progress_started_at?: string | null;
  dnd_at?: string | null;
  dnd_checked_at?: string | null;
  dnd_check_count?: number | null;
  dnd_next_check_at?: string | null;
  /** Back office setup (migration 20261014120000); absent on older databases. */
  active?: boolean | null;
  out_of_order_from?: string | null;
  out_of_order_to?: string | null;
  out_of_order_reason?: string | null;
};

/**
 * Inactive rooms are hidden everywhere (the back office deactivates rather than
 * deletes rooms with history). Rows from a database without the column stay.
 */
const isActiveRoom = (room: { active?: boolean | null }) => room.active !== false;

/** Today's date on the device, "yyyy-mm-dd" (the phone is in the hotel). */
function localDateString(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * The room's out-of-order period when today falls inside it (dates are
 * inclusive). No end date means until someone puts it back (engineering's
 * switch, set_room_out_of_order).
 */
function outOfOrderToday(room: RoomRow, today = localDateString()): RoomCardData['outOfOrder'] {
  const from = room.out_of_order_from;
  const to = room.out_of_order_to ?? null;
  if (!from || today < from || (to !== null && today > to)) return null;
  return { from, to, reason: room.out_of_order_reason ?? null };
}

/** Aggregated note info per room (from room_notes table) */
type RoomNotesAggregate = {
  count: number;
  lastNoteBy: { name: string; avatar?: string } | null;
};

type ReservationRow = {
  id: string;
  room_id: string;
  arrival_date: string;
  departure_date: string;
  eta: string | null;
  adults: number | null;
  kids: number | null;
  reservation_status: string | null;
  front_office_status: string | null;
  promised_time?: string | null;
};

type GuestRow = {
  id: string;
  full_name: string;
  vip_code: string | null;
  image_url: string | null;
};

type ReservationGuestRow = {
  reservation_id: string;
  guest_id: string;
  guest_order?: number | null;
  reservations?: ReservationRow | null;
  guests?: GuestRow | null;
};

/** Shift row from Supabase */
/** Room assignment row with user info */
type RoomAssignmentRow = {
  room_id: string;
  user_id: string;
  shift_id: string;
  work_status: string | null;
  users: { full_name: string; avatar_url: string | null } | null;
  /** Whose layer the row is (migration 20261118090000): housekeeping or engineering. */
  departments: { key: string } | null;
};

/** A room's assignee in each department's layer, for one shift. */
export type RoomAssignees = Partial<Record<AssignmentDepartment, StaffInfo>>;


/** Map `room_assignments.work_status` + user row to `StaffInfo` (incl. paused). */
function staffInfoFromAssignment(row: {
  user_id?: string | null;
  work_status: string | null;
  users: { full_name: string; avatar_url: string | null } | null;
}): StaffInfo {
  const name = row.users?.full_name ?? 'Staff';
  const initials =
    name
      .split(/\s+/)
      .map((s) => s[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || '?';
  const avatar = row.users?.avatar_url ?? undefined;
  const userId = row.user_id ?? undefined;
  const ws = (row.work_status ?? '').toLowerCase();
  if (ws === 'in_progress') {
    return {
      name,
      initials,
      avatar,
      userId,
      statusText: 'In Progress',
      statusColor: '#F0BE1B',
      assignmentWorkStatus: 'in_progress',
    };
  }
  if (ws === 'completed') {
    return {
      name,
      initials,
      avatar,
      userId,
      statusText: 'Finished',
      statusColor: '#41d541',
      assignmentWorkStatus: 'completed',
    };
  }
  if (ws === 'paused') {
    return {
      name,
      initials,
      avatar,
      userId,
      statusText: 'Paused',
      statusColor: '#F0BE1B',
      assignmentWorkStatus: 'paused',
    };
  }
  return {
    name,
    initials,
    avatar,
    userId,
    statusText: 'Not Started',
    statusColor: '#1e1e1e',
    assignmentWorkStatus: null,
  };
}

/*
 * Shift ids, cached per name for the life of the session.
 *
 * A hotel's shifts are a fixed lookup table, but every rooms fetch and every
 * assignment write started by spending a round-trip to turn the string 'AM'
 * into a UUID — on the Rooms path that was one of six sequential requests, for
 * a value that cannot change while the app is open.
 *
 * Same shape as `getMyHotelId` in `src/lib/tenant.ts`: a resolved value and an
 * in-flight promise, so concurrent callers share one request. Only successes
 * are cached — a `null` means the lookup failed or the table is empty, and
 * pinning that would keep failing for the whole session.
 *
 * Tenant-scoped, so `resetTenantScopedStores()` clears it: shift rows belong to
 * a hotel, and a user switch that kept them would assign rooms to the previous
 * hotel's shift.
 */
const shiftIdCache = new Map<string, string>();
const shiftIdInflight = new Map<string, Promise<string | null>>();

export function clearShiftIdCache() {
  shiftIdCache.clear();
  shiftIdInflight.clear();
}

/**
 * Fetch shift id by name (e.g. 'AM', 'PM'). Returns first matching shift, or first shift in table as fallback, or null.
 */
async function getShiftIdByName(shiftName: string): Promise<string | null> {
  const key = shiftName.toLowerCase();
  const cached = shiftIdCache.get(key);
  if (cached) return cached;
  const pending = shiftIdInflight.get(key);
  if (pending) return pending;

  const request = (async (): Promise<string | null> => {
    const { data, error } = await supabase
      .from('shifts')
      .select('id')
      .ilike('name', shiftName)
      .limit(1)
      .maybeSingle();
    if (!error && data) return (data as { id: string }).id;
    // Fallback: use first available shift so assignment can still be saved
    const { data: first } = await supabase.from('shifts').select('id').limit(1).maybeSingle();
    return first ? (first as { id: string }).id : null;
  })();

  shiftIdInflight.set(key, request);
  try {
    const id = await request;
    if (id) shiftIdCache.set(key, id);
    return id;
  } finally {
    shiftIdInflight.delete(key);
  }
}

/**
 * Fetch room assignments for a shift and map room_id -> each department's
 * assignee (the room attendant, the technician). Rooms not in the map have no
 * assignment in any department.
 *
 * Takes a resolved shift id rather than a name so `fetchAllRooms` can start the
 * shift lookup alongside the rooms query instead of after it.
 */
async function fetchRoomAssignmentsForShiftId(shiftId: string | null): Promise<Map<string, RoomAssignees>> {
  const map = new Map<string, RoomAssignees>();
  if (!shiftId) return map;

  // `!room_assignments_user_id_fkey`: since `assigned_by_id` there are two links to users; this is the assignee.
  const columns = 'room_id, user_id, work_status, shift_id, users!room_assignments_user_id_fkey(full_name, avatar_url), departments(key)';
  /*
   * Engineering's rows are cleared at every shift end, so any that exist are
   * today's: a technician given a room on the other tab still holds it, as the
   * round and the checklist treat it (migration 20261120110000). Housekeeping
   * stays per shift.
   */
  const [shiftRes, engineeringRes] = await Promise.all([
    supabase.from('room_assignments').select(columns).eq('shift_id', shiftId),
    supabase
      .from('room_assignments')
      .select(columns.replace('departments(key)', 'departments!inner(key)'))
      .eq('departments.key', 'engineering')
      .neq('shift_id', shiftId),
  ]);

  if (shiftRes.error) {
    // Logged, not thrown: the list still renders, but a broken query (like the
    // ambiguous users embed) no longer hides as "Not assigned" on every card.
    console.warn('[fetchRoomAssignmentsForShiftId]', shiftRes.error.message);
    return map;
  }
  if (engineeringRes.error) console.warn('[fetchRoomAssignmentsForShiftId] engineering', engineeringRes.error.message);

  // This shift's rows first, so they win over another shift's technician.
  const rows = [
    ...((shiftRes.data ?? []) as unknown as RoomAssignmentRow[]),
    ...((engineeringRes.data ?? []) as unknown as RoomAssignmentRow[]),
  ];
  for (const row of rows) {
    // A row from before the department column reads as housekeeping, as the database defaults it.
    const department = asAssignmentDepartment(row.departments?.key) ?? 'housekeeping';
    const assignees = map.get(row.room_id) ?? {};
    if (assignees[department]) continue;
    assignees[department] = staffInfoFromAssignment(row);
    map.set(row.room_id, assignees);
  }
  return map;
}

/** Each room's department rounds (engineering), by room. */
export type RoomDepartmentStates = Partial<Record<AssignmentDepartment, DepartmentRoomState>>;

/**
 * Departments' own rounds on rooms (migration 20261118100000): room_id -> each
 * department's state. A room with no row is Unchecked. Before the table exists
 * this logs and returns nothing, so the list still renders.
 */
async function fetchRoomDepartmentStates(): Promise<Map<string, RoomDepartmentStates>> {
  const map = new Map<string, RoomDepartmentStates>();
  const { data, error } = await supabase
    .from('room_department_states' as never)
    .select('room_id, status, priority, started_at, resumed_at, elapsed_seconds, checked_at, departments(key)');
  if (error) {
    console.warn('[fetchRoomDepartmentStates]', error.message);
    return map;
  }
  type Row = {
    room_id: string;
    status: DepartmentRoomState['status'];
    priority: boolean;
    started_at: string | null;
    resumed_at: string | null;
    elapsed_seconds: number | null;
    checked_at: string | null;
    departments: { key: string } | null;
  };
  for (const row of (data ?? []) as unknown as Row[]) {
    const department = asAssignmentDepartment(row.departments?.key);
    if (!department) continue;
    const states = map.get(row.room_id) ?? {};
    states[department] = {
      status: row.status,
      priority: row.priority,
      startedAt: row.started_at,
      resumedAt: row.resumed_at,
      elapsedSeconds: row.elapsed_seconds ?? 0,
      checkedAt: row.checked_at,
    };
    map.set(row.room_id, states);
  }
  return map;
}

/** Canonical house_keeping_status values for display (RoomStatus). */
const HOUSE_KEEPING_CANONICAL: Record<string, import('../types/allRooms.types').RoomStatus> = {
  dirty: 'Dirty',
  inprogress: 'InProgress',
  'in progress': 'InProgress',
  in_progress: 'InProgress',
  cleaned: 'Cleaned',
  inspected: 'Inspected',
};

/** Normalize DB house_keeping_status so room detail and cards display correctly (case-insensitive, snake_case). */
function normalizeHouseKeepingStatus(value: string | null | undefined): import('../types/allRooms.types').RoomStatus {
  const key = (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!key) return 'Dirty';
  return HOUSE_KEEPING_CANONICAL[key] ?? 'Dirty';
}

const FRONT_OFFICE_CANONICAL: Record<string, FrontOfficeStatus> = {
  'arrival/departure': 'Arrival/Departure',
  'arrival': 'Arrival',
  'departure': 'Departure',
  'stayover': 'Stayover',
  'turndown': 'Turndown',
  'no task': 'No Task',
  'refresh': 'Refresh',
};

/** Normalize DB front_office_status (trim, case-insensitive) so cards get correct layout. */
function normalizeFrontOfficeStatus(value: string | null | undefined): FrontOfficeStatus {
  const key = (value ?? '').trim().toLowerCase();
  if (key && FRONT_OFFICE_CANONICAL[key]) return FRONT_OFFICE_CANONICAL[key];
  return 'Stayover';
}

function mapToGuestInfo(
  res: ReservationRow,
  guest: GuestRow | null,
  index: number,
  roomId: string
): GuestInfo {
  const name = guest?.full_name ?? 'Guest';
  const from = res.arrival_date ?? '';
  const to = res.departure_date ?? '';
  // Some hotels encode "Arrival/Departure" as a single reservation with 2 guests:
  // guest[0] = arrival, guest[1] = departure. Ensure those render as distinct.
  const normalizedFrontOffice = normalizeFrontOfficeStatus(res.front_office_status);
  const isArrivalDeparture = normalizedFrontOffice === 'Arrival/Departure';
  const isArrival = normalizedFrontOffice === 'Arrival';
  const isDeparture = normalizedFrontOffice === 'Departure';
  // "17:00:00" -> "17:00". `GuestInfo.time` documents itself as "HH:mm (24h)";
  // this is where that becomes true, so the card, the detail screen and the
  // Return Later suggestions are all fixed at the one boundary they share.
  const formattedEta = formatClockTime(res.eta);
  const time = formattedEta || 'N/A';
  const timeLabel =
    isArrivalDeparture
      ? (index === 1 ? 'EDT' : 'ETA')
      : isDeparture
        ? 'EDT'
        : isArrival
          ? 'ETA'
          : (res.eta ? 'ETA' : (res.departure_date ? 'EDT' : 'N/A'));
  const isVacant = (res.reservation_status ?? '').toLowerCase() === 'vacant';
  return {
    name,
    datesOfStay: { from, to },
    time: time === 'N/A' || !time ? 'N/A' : time,
    timeLabel: timeLabel as 'ETA' | 'EDT' | 'N/A',
    guestCount: { adults: res.adults ?? 0, kids: res.kids ?? 0 },
    // Text, 1–10: anything else is a regular guest (no parseInt — it dropped non-numbers silently).
    vipCode: normalizeVipCode(guest?.vip_code) ?? undefined,
    arrivalDate: res.arrival_date,
    // Ensure every guest has an image on cards (fallback to deterministic placeholder).
    imageUrl: guest?.image_url ?? undefined, // no stock photo: the row draws its own placeholder
    isVacant: isVacant || undefined,
  };
}

/**
 * How many lost & found items each room still holds (status `stored`) — the
 * card's lost-and-found tile shows while this is above zero. Returned, shipped
 * and discarded items are dealt with, so they do not count.
 */
async function fetchStoredLostAndFoundCounts(roomIds: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (roomIds.length === 0) return map;
  const { data, error } = await supabase
    .from('lost_and_found_items')
    .select('room_id')
    .in('room_id', roomIds)
    .eq('status', 'stored');
  if (error) {
    console.warn('[fetchStoredLostAndFoundCounts]', error.message);
    return map;
  }
  for (const row of (data ?? []) as { room_id: string | null }[]) {
    if (row.room_id) map.set(row.room_id, (map.get(row.room_id) ?? 0) + 1);
  }
  return map;
}

function mapRoomToCard(
  room: RoomRow,
  reservations: { res: ReservationRow; guest: GuestRow | null }[],
  attendant: StaffInfo | null,
  notesAgg: RoomNotesAggregate | null,
  lostAndFoundCount = 0,
  assignees: RoomAssignees = attendant ? { housekeeping: attendant } : {}
): RoomCardData {
  const firstRes = reservations[0]?.res;
  const rawFrontOffice = firstRes?.front_office_status ?? 'Stayover';
  const reservationStatus = firstRes?.reservation_status ?? 'Occupied';
  const promisedTime = firstRes?.promised_time ?? null;

  const guests: GuestInfo[] = reservations.map(({ res, guest }, i) =>
    mapToGuestInfo(res, guest, i, room.id)
  );
  if (guests.length === 0) {
    guests.push({
      name: 'Guest',
      datesOfStay: { from: '', to: '' },
      time: 'N/A',
      timeLabel: 'N/A',
      guestCount: { adults: 0, kids: 0 },
      imageUrl: undefined,
    });
  }

  // Normalize so DB values (e.g. "No task", "Stayover") get correct card layout
  let frontOfficeStatus = normalizeFrontOfficeStatus(rawFrontOffice);
  if (reservations.length >= 2) {
    frontOfficeStatus = 'Arrival/Departure';
  }
  const guestsForCard = (() => {
    if (frontOfficeStatus !== 'Arrival/Departure') return guests.slice(0, 1);
    const arrival = guests.find((g) => g.timeLabel === 'ETA') ?? guests[0];
    const departure =
      guests.find((g) => g.timeLabel === 'EDT' && g !== arrival) ??
      guests.find((g) => g !== arrival) ??
      guests[1] ??
      guests[0];
    const ordered = [arrival, departure].filter(Boolean) as GuestInfo[];
    // Ensure max 2 and avoid duplicates
    return Array.from(new Set(ordered)).slice(0, 2);
  })();

  // STD / VIP n from the guest the room is made up for today, not the PMS type code.
  const classStays = new Map<string, ClassStay>();
  for (const { res, guest } of reservations) {
    const stay = classStays.get(res.id) ?? { arrival_date: res.arrival_date, departure_date: res.departure_date, vipCodes: [] };
    stay.vipCodes.push(guest?.vip_code);
    classStays.set(res.id, stay);
  }

  const noteCount = notesAgg?.count ?? 0;
  return {
    id: room.id,
    roomNumber: String(room.room_number ?? ''),
    roomCategory: roomClassOn([...classStays.values()], localDateString(), getVipTiers()),
    credit: room.credit ?? 0,
    frontOfficeStatus,
    withLinen: room.linen_status === 'with_linen',
    houseKeepingStatus: normalizeHouseKeepingStatus(room.house_keeping_status),
    reservationStatus: reservationStatus as ReservationStatus,
    promisedTime: (promisedTime === '12:00' || promisedTime === '13:00' ? promisedTime : null) as PromisedTime,
    returnLaterAt: (room.return_later_at ?? null) as string | null,
    returnLaterReason: (room.return_later_reason ?? null) as string | null,
    pausedAt: (room.paused_at ?? null) as string | null,
    refuseServiceAt: (room.refuse_service_at ?? null) as string | null,
    refuseServiceReason: (room.refuse_service_reason ?? null) as string | null,
    dndAt: room.dnd_at ?? null,
    dndCheckedAt: room.dnd_checked_at ?? null,
    dndCheckCount: room.dnd_check_count ?? 0,
    dndNextCheckAt: room.dnd_next_check_at ?? null,
    outOfOrder: outOfOrderToday(room),
    promiseTimeAt: room.promise_time_at ?? null,
    cleaningStartedAt: room.cleaning_started_at ?? null,
    cleaningElapsedSeconds: room.cleaning_elapsed_seconds ?? 0,
    inProgressStartedAt: room.in_progress_started_at ?? null,
    guests: guestsForCard,
    roomAttendantAssigned: attendant,
    assignees,
    isPriority: room.priority === 'high',
    flagged: room.flagged ?? false,
    flagReason: room.flag_reason ?? null,
    specialInstructions: room.special_instructions ?? null,
    roomNotes: noteCount > 0 ? undefined : null,
    noteMadeBy: notesAgg?.lastNoteBy ? ({ name: notesAgg.lastNoteBy.name, avatar: notesAgg.lastNoteBy.avatar } as NoteMadeBy) : null,
    notes: noteCount > 0 ? { count: noteCount, hasRushed: false } : undefined,
    lostAndFoundCount,
  };
}

/**
 * Fetch note count and last note author per room (for list/cards).
 * Defined before fetchAllRooms so it is always in scope when the module loads.
 */
const fetchRoomNotesAggregate = async (roomIds: string[]): Promise<Map<string, RoomNotesAggregate>> => {
  const map = new Map<string, RoomNotesAggregate>();
  if (roomIds.length === 0) return map;

  const { data, error } = await supabase
    .from('room_notes')
    .select('id, room_id, created_at, users(full_name, avatar_url)')
    .in('room_id', roomIds)
    .order('created_at', { ascending: false });

  if (error) return map;

  const rows = (data ?? []) as {
    room_id: string;
    users: { full_name: string | null; avatar_url: string | null } | null;
  }[];

  // One pass over the rows, not one filter per room. The rows arrive newest
  // first, so the first row seen for a room is its last note.
  for (const roomId of roomIds) {
    map.set(roomId, { count: 0, lastNoteBy: null });
  }
  for (const row of rows) {
    const agg = map.get(row.room_id);
    if (!agg) continue;
    agg.count += 1;
    if (agg.count === 1 && row.users) {
      agg.lastNoteBy = {
        name: row.users.full_name ?? 'Staff',
        avatar: row.users.avatar_url ?? undefined,
      };
    }
  }
  return map;
};

/**
 * One room's badge counts — its notes and the lost & found items still stored
 * from it — re-read after either changes, so its card's bell and
 * lost-and-found tiles update without refetching every room.
 */
export async function fetchRoomBadgeCounts(roomId: string): Promise<{
  noteCount: number;
  lastNoteBy: RoomNotesAggregate['lastNoteBy'];
  lostAndFoundCount: number;
}> {
  const [notes, lostAndFound] = await Promise.all([
    fetchRoomNotesAggregate([roomId]),
    fetchStoredLostAndFoundCounts([roomId]),
  ]);
  const agg = notes.get(roomId);
  return {
    noteCount: agg?.count ?? 0,
    lastNoteBy: agg?.lastNoteBy ?? null,
    lostAndFoundCount: lostAndFound.get(roomId) ?? 0,
  };
}

/**
 * Raw `rooms → reservations → guests` rows for location pickers
 * (Lost & Found "found location", Create Ticket "select location").
 * Callers keep their own row → view-model mapping.
 */
export async function listRoomsWithReservationGuests(roomIds?: string[]): Promise<any[]> {
  /*
   * `roomIds` narrows the fetch. Unfiltered this returns every room in the
   * hotel with every reservation and every guest, which is right for a picker
   * that lists them all and badly wrong for the Staff screen, which needs the
   * guests of the handful of rooms staff are currently standing in. On a
   * 200-room property that was a full-house payload to draw eight avatars.
   */
  if (roomIds && roomIds.length === 0) return [];

  const { data, error } = await withoutClosedStays((filter) => {
    let query = supabase
      .from('rooms')
      .select(
        `
          id,
          room_number,
          linen_status,
          active,
          reservations (
            guests (
              id,
              full_name,
              vip_code,
              image_url,
              primary_email
            ),
            arrival_date,
            departure_date,
            eta,
            adults,
            kids,
            front_office_status
          )
        `
      )
      .order('room_number', { ascending: true });

    if (roomIds) query = query.in('id', roomIds);
    // Only the stays that hold the room, not cancelled or no-show ones.
    if (filter) query = query.not('reservations.stay_status', 'in', CLOSED_STAYS);
    return query;
  });

  if (error) throw error;
  return ((data ?? []) as any[]).filter(isActiveRoom);
}

/** Resolve a set of room ids to a `roomId → room_number` map. */
export async function getRoomNumbersByIds(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = Array.from(new Set(ids.filter(Boolean)));
  if (unique.length === 0) return out;
  const { data } = await supabase.from('rooms').select('id, room_number').in('id', unique);
  (data ?? []).forEach((r: any) => out.set(r.id, String(r.room_number)));
  return out;
}

/**
 * Fetch all rooms with reservations and guests (Supabase).
 */
/**
 * Reservations the room lists read: current and future stays, and the last
 * month of past ones (a room's most recent guest). It used to read every
 * reservation the hotel ever had — the largest payload in the app, re-read on
 * every Rooms and Home open, and growing every day.
 */
/**
 * Cancelled and no-show stays don't belong on a room (back office, migration
 * 20261015140000: reservations.stay_status). A database without that column
 * answers 42703; then there is nothing to filter, so the query runs again
 * without the filter.
 */
export const CLOSED_STAYS = '(cancelled,no_show)';
export async function withoutClosedStays<T extends { error: { code?: string } | null }>(run: (filter: boolean) => PromiseLike<T>): Promise<T> {
  const first = await run(true);
  return first.error?.code === '42703' ? run(false) : first;
}

const RESERVATION_WINDOW_DAYS = 30;
function reservationWindowStart(): string {
  const d = new Date(Date.now() - RESERVATION_WINDOW_DAYS * 86_400_000);
  return d.toISOString().slice(0, 10);
}

export async function fetchAllRooms(shift: 'AM' | 'PM'): Promise<AllRoomsScreenData> {
  /*
   * Three waves, not six sequential round-trips.
   *
   * Only two real dependencies exist in this pipeline: everything keyed on
   * room ids needs `rooms` first, and `reservation_guests` needs the
   * reservation ids. Everything else was serial only because it was written
   * with `await` on consecutive lines. Measured against the dev instance, the
   * same six requests took 5589ms in sequence and 2267ms in parallel.
   *
   * The fan-out pattern is `getFullRoomDetails` further down this file.
   *
   * The shift lookup rides in wave 1 because it depends on nothing — it used to
   * sit behind the rooms query inside `fetchRoomAssignmentsForShift`. It is
   * also cached now, so after the first call it costs nothing at all.
   */

  // `return_later_at` and `return_later_reason` are added by later migrations;
  // gracefully fall back when the DB is behind.
  const roomsQuery = async (): Promise<RoomRow[]> => {
    // `unknown[]`, not the inferred row type: the generated schema predates
    // `return_later_at`, so the two selects below have incompatible shapes.
    let data: unknown[] | null = null;
    let error: any = null;

    ({ data, error } = await supabase
      .from('rooms')
      .select(
        'id, room_number, category, credit, linen_status, priority, flagged, flag_reason, special_instructions, house_keeping_status, return_later_at, return_later_reason, paused_at, refuse_service_at, refuse_service_reason, promise_time_at, cleaning_started_at, cleaning_elapsed_seconds, in_progress_started_at, dnd_at, dnd_checked_at, dnd_check_count, dnd_next_check_at, active, out_of_order_from, out_of_order_to, out_of_order_reason'
      )
      .order('room_number', { ascending: true }));

    if (error && error.code === '42703') {
      ({ data, error } = await supabase
        .from('rooms')
        .select('id, room_number, category, credit, linen_status, priority, flagged, special_instructions, house_keeping_status')
        .order('room_number', { ascending: true }));
    }

    if (error) throw error;
    return ((data ?? []) as RoomRow[]).filter(isActiveRoom);
  };

  // Wave 1: rooms, and the shift id nothing depends on.
  // The hotel's VIP tiers load alongside: each card's STD / VIP n needs them (roomClassOn).
  const [rooms, shiftId] = await Promise.all([roomsQuery(), getShiftIdByName(shift), ensureVipTiers()]);

  if (rooms.length === 0) {
    return { selectedShift: shift, rooms: [], roomsPM: [] };
  }

  const roomIds = rooms.map((r) => r.id);

  // Wave 2: the three room-keyed queries.
  const [notesByRoom, assignmentByRoom, reservations, lostAndFoundByRoom, statesByRoom] = await Promise.all([
    fetchRoomNotesAggregate(roomIds),
    fetchRoomAssignmentsForShiftId(shiftId),
    (async () => {
      const { data: resData, error: resError } = await withoutClosedStays((filter) => {
        let q = supabase
          .from('reservations')
          .select('id, room_id, arrival_date, departure_date, eta, adults, kids, reservation_status, front_office_status, promised_time')
          .in('room_id', roomIds)
          // Stays still relevant (see RESERVATION_WINDOW_DAYS), not every booking ever.
          .gte('departure_date', reservationWindowStart());
        if (filter) q = q.not('stay_status', 'in', CLOSED_STAYS);
        return q.order('arrival_date', { ascending: false });
      });
      if (resError) throw resError;
      return (resData ?? []) as ReservationRow[];
    })(),
    fetchStoredLostAndFoundCounts(roomIds),
    fetchRoomDepartmentStates(),
  ]);

  // Wave 3: the one query that genuinely depends on a previous result.
  const resIds = reservations.map((r) => r.id);
  let reservationGuests: ReservationGuestRow[] = [];
  if (resIds.length > 0) {
    /*
     * No nested `reservations (...)` here.
     *
     * It used to embed the whole reservation on every link row — the same rows
     * wave 2 already fetched, repeated once per guest. On a house where most
     * reservations have two guests that doubled the largest payload in this
     * pipeline to carry nothing new. The rows are joined below off the
     * reservation id we already have.
     */
    const { data: rgData, error: rgError } = await supabase
      .from('reservation_guests')
      .select(`
        reservation_id,
        guest_id,
        guest_order,
        guests (id, full_name, vip_code, image_url)
      `)
      .in('reservation_id', resIds);
    // Cast to `unknown` first so typed Supabase schema mismatches (e.g. older generated types missing `guest_order`) don't break builds.
    if (!rgError) reservationGuests = (rgData ?? []) as unknown as ReservationGuestRow[];
  }
  // Ensure deterministic guest ordering per reservation (and stable grouping).
  // NOTE: When `guest_order` is NULL/duplicated, PostgREST can return rows in arbitrary order.
  // We stabilize the ordering so Arrival/Departure cards render Arrival first, Departure second.
  reservationGuests.sort((a, b) => {
    const ra = String(a.reservation_id ?? '');
    const rb = String(b.reservation_id ?? '');
    if (ra !== rb) return ra.localeCompare(rb);
    const ao = a.guest_order;
    const bo = b.guest_order;
    // Prefer non-null guest_order; NULLs last so explicit ordering wins.
    if (ao == null && bo != null) return 1;
    if (ao != null && bo == null) return -1;
    if ((ao ?? 0) !== (bo ?? 0)) return (ao ?? 0) - (bo ?? 0);
    // Final deterministic tie-breaker.
    const ag = String(a.guest_id ?? '');
    const bg = String(b.guest_id ?? '');
    return ag.localeCompare(bg);
  });

  // Indexed, not scanned: the join below ran `reservations.find(...)` per guest
  // link, which is O(reservations x guests) on every fetch.
  const resById = new Map<string, ReservationRow>();
  for (const res of reservations) resById.set(res.id, res);

  const resByRoom = new Map<string, { res: ReservationRow; guest: GuestRow | null }[]>();
  for (const rg of reservationGuests) {
    const res = rg.reservations ?? resById.get(rg.reservation_id) ?? null;
    const guest = rg.guests ?? null;
    if (!res) continue;
    const list = resByRoom.get(res.room_id) ?? [];
    list.push({ res: res as ReservationRow, guest: guest as GuestRow | null });
    resByRoom.set(res.room_id, list);
  }
  for (const res of reservations) {
    if (!resByRoom.has(res.room_id)) {
      resByRoom.set(res.room_id, [{ res, guest: null }]);
    }
  }

  const cards: RoomCardData[] = rooms.map((room) => {
    const resList = resByRoom.get(room.id) ?? [];
    const notesAgg = notesByRoom.get(room.id) ?? null;
    const assignees = assignmentByRoom.get(room.id) ?? {};
    // `roomAttendantAssigned` stays housekeeping's assignee: the cleaning flow reads it.
    const attendant = assignees.housekeeping ?? null;
    const card = mapRoomToCard(room, resList, attendant, notesAgg, lostAndFoundByRoom.get(room.id) ?? 0, assignees);
    const departmentStates = statesByRoom.get(room.id);
    return departmentStates ? { ...card, departmentStates } : card;
  });

  return {
    selectedShift: shift,
    rooms: cards,
    roomsPM: cards,
  };
}

/** Fields that can be updated on a room (Supabase rooms table). Notes are in room_notes table. */
export type RoomStateUpdate = {
  house_keeping_status?: RoomStatus;
  priority?: 'high' | 'normal';
  flagged?: boolean;
  /** Why it is flagged (Figma 406-1783); null to clear. */
  flag_reason?: string | null;
  /** Staff @mentioned in the reason; newly added ones are notified by a trigger. */
  flag_mention_ids?: string[];
  special_instructions?: string | null;
  /** ISO timestamp (timestamptz) or null to clear. */
  return_later_at?: string | null;
  /** ISO timestamp (timestamptz) or null to clear. */
  paused_at?: string | null;
  /** ISO timestamp (timestamptz) or null to clear. */
  refuse_service_at?: string | null;
  /** Reason string or null to clear. */
  refuse_service_reason?: string | null;
  /** Reason string or null to clear. */
  return_later_reason?: string | null;
  /** Promised ready-by time (ISO), or null to clear. */
  promise_time_at?: string | null;
  /** Do Not Disturb found (ISO), or null when the sign is gone. The database keeps the first time. */
  dnd_at?: string | null;
  /** Written on each re-check of a DND door; the database counts it and schedules the next. */
  dnd_checked_at?: string;
};

/**
 * The cleaning clock as the database left it after a write. A trigger starts,
 * stops and resets it (see migration 20260926000400), so the client reads it
 * back rather than guessing.
 */
export type RoomClock = {
  promiseTimeAt: string | null;
  cleaningStartedAt: string | null;
  cleaningElapsedSeconds: number;
  /*
   * The room's state as the database left it. Triggers may change what was
   * sent (migration 20260929000400): a DND or refusal drops In Progress back
   * to Dirty, starting to clean ends a DND, a new service day ends a refusal.
   */
  houseKeepingStatus: string | null;
  pausedAt: string | null;
  returnLaterAt: string | null;
  returnLaterReason: string | null;
  refuseServiceAt: string | null;
  refuseServiceReason: string | null;
  dndAt: string | null;
  dndCheckedAt: string | null;
  dndCheckCount: number;
  dndNextCheckAt: string | null;
  /** When the current run started — the undo-start window counts from it. */
  inProgressStartedAt?: string | null;
};

function isValidUUID(id: string): boolean {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(id);
}

/** Room note row from Supabase with author info */
type RoomNoteRow = {
  id: string;
  room_id: string;
  text: string;
  created_at: string;
  created_by_id: string | null;
  users: { full_name: string | null; avatar_url: string | null } | null;
};

/** Note shape for room detail (matches roomDetail.types.Note) */
export interface RoomNote {
  id: string;
  text: string;
  staff: { name: string; avatar?: unknown };
  createdAt: string;
  /** The author: they may delete it, as may rooms.notes.manage. */
  createdById?: string | null;
  /** Photos filed with it — a cleaning report's, when the note is that report's text. */
  photos?: string[];
  /** A photo-only cleaning report shown among the notes: not a note, so not deletable. */
  fromReport?: boolean;
}

/**
 * Give each note the photos of the cleaning report it came from, and list the
 * reports filed with photos only.
 *
 * Filing a report (submitCleaningReport) saves the photos on the report and
 * copies its text to a room note a moment later, so the note showed the words
 * and lost the photos (client, 2026-11-26: "I see the 1 — Mei's photo — but I
 * can't open it"). A note is a report's when it has the same author and text
 * and was written within a few minutes of it. A report with photos and no
 * text never made a note; it is added as its own entry ("Cleaning report" /
 * "Inspection report"), newest first with the notes, and is not deletable.
 */
export async function attachReportPhotos<
  T extends { id: string; text: string; staff: { name: string; avatar?: unknown }; createdAt: string; createdById?: string | null; photos?: string[]; fromReport?: boolean },
>(roomId: string, notes: T[]): Promise<T[]> {
  if (!isValidUUID(roomId)) return notes;
  const { data, error } = await supabase
    .from('room_cleaning_reports' as never)
    .select('id, kind, user_id, note, photo_urls, created_at, users:users!room_cleaning_reports_user_id_fkey(full_name, avatar_url)')
    .eq('room_id', roomId)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error || !data) return notes;
  type ReportRow = {
    id: string;
    kind: string | null;
    user_id: string | null;
    note: string | null;
    photo_urls: string[] | null;
    created_at: string;
    users: { full_name: string | null; avatar_url: string | null } | null;
  };
  const withPhotos = (data as unknown as ReportRow[]).filter((r) => (r.photo_urls?.length ?? 0) > 0);
  if (withPhotos.length === 0) return notes;

  const WINDOW_MS = 3 * 60 * 1000;
  const withText = withPhotos.filter((r) => r.note?.trim());
  const merged = notes.map((note) => {
    const at = new Date(note.createdAt).getTime();
    const report = withText.find(
      (r) =>
        r.user_id === note.createdById &&
        (r.note ?? '').trim() === note.text.trim() &&
        Math.abs(new Date(r.created_at).getTime() - at) <= WINDOW_MS
    );
    return report ? { ...note, photos: report.photo_urls ?? [] } : note;
  });

  const photoOnly = withPhotos
    .filter((r) => !r.note?.trim())
    .map(
      (r) =>
        ({
          id: `report-${r.id}`,
          text: r.kind === 'inspection' ? 'Inspection report' : 'Cleaning report',
          staff: { name: r.users?.full_name ?? 'Staff', avatar: r.users?.avatar_url ?? undefined },
          createdAt: r.created_at,
          createdById: r.user_id,
          photos: r.photo_urls ?? [],
          fromReport: true,
        }) as unknown as T
    );
  if (photoOnly.length === 0) return merged;
  return [...merged, ...photoOnly].sort(
    (x, y) => new Date(y.createdAt).getTime() - new Date(x.createdAt).getTime()
  );
}

/**
 * Fetch all notes for a room (for room detail screen), with author info.
 */
export async function getRoomNotes(roomId: string): Promise<RoomNote[]> {
  if (!isValidUUID(roomId)) return [];

  const { data, error } = await supabase
    .from('room_notes')
    // Be explicit about the author FK to avoid incorrect/ambiguous joins.
    .select('id, text, created_at, created_by_id, users:users!room_notes_created_by_id_fkey(full_name, avatar_url)')
    .eq('room_id', roomId)
    .order('created_at', { ascending: false });

  if (error) return [];

  const rows = (data ?? []) as RoomNoteRow[];
  return attachReportPhotos(
    roomId,
    rows.map((row) => ({
      id: row.id,
      text: row.text,
      staff: {
        name: row.users?.full_name ?? 'Staff',
        avatar: row.users?.avatar_url ?? undefined,
      },
      createdAt: row.created_at,
      createdById: row.created_by_id,
    }))
  );
}

/**
 * Add a note to a room. Uses current authenticated user as author.
 * Returns the created note (with id, createdAt) or throws.
 */
export async function addRoomNote(roomId: string, text: string): Promise<RoomNote> {
  const { data } = await supabase.auth.getSession();
  const userId = data?.session?.user?.id ?? null;

  // Tenant-scoped RLS requires room_notes.hotel_id = auth_hotel_id() (and it is NOT NULL in tenant migrations).
  // Derive hotel_id from the room so inserts succeed under RLS.
  let hotelId: string | null = null;
  try {
    const { data: roomRow } = await supabase
      .from('rooms')
      .select('hotel_id')
      .eq('id', roomId)
      .limit(1)
      .maybeSingle();
    hotelId = (roomRow as any)?.hotel_id ?? null;
  } catch {
    hotelId = null;
  }

  let inserted: any = null;
  let insertError: any = null;

  // Try insert with hotel_id (new schema).
  ({ data: inserted, error: insertError } = await supabase
    .from('room_notes')
    .insert({
      room_id: roomId,
      text: text.trim(),
      created_by_id: userId,
      ...(hotelId ? { hotel_id: hotelId } : {}),
    } as any)
    .select('id')
    .single());

  // Back-compat: if PostgREST schema cache doesn't include hotel_id yet, retry without it.
  if (insertError && (insertError.code === '42703' || insertError.code === 'PGRST204')) {
    ({ data: inserted, error: insertError } = await supabase
      .from('room_notes')
      .insert({
        room_id: roomId,
        text: text.trim(),
        created_by_id: userId,
      })
      .select('id')
      .single());
  }

  if (insertError) throw insertError;
  if (!inserted?.id) throw new Error('Failed to create note');

  const { data: full, error: fetchError } = await supabase
    .from('room_notes')
    // Be explicit about the author FK to avoid incorrect/ambiguous joins.
    .select('id, text, created_at, created_by_id, users:users!room_notes_created_by_id_fkey(full_name, avatar_url)')
    .eq('id', inserted.id)
    .single();

  if (fetchError || !full) throw fetchError ?? new Error('Failed to fetch created note');
  const row = full as RoomNoteRow;
  return {
    id: row.id,
    text: row.text,
    staff: {
      name: row.users?.full_name ?? 'Staff',
      avatar: row.users?.avatar_url ?? undefined,
    },
    createdAt: row.created_at,
    createdById: row.created_by_id,
  };
}

/**
 * Delete a room note (migration 20261026160000): its author, or anyone with
 * rooms.notes.manage. Recorded in the room's History. Throws a readable message.
 */
export async function deleteRoomNote(noteId: string): Promise<void> {
  const { error } = await supabase.rpc('room_note_delete' as never, { p_note_id: noteId } as never);
  if (error) throw new Error((error as { message?: string }).message || 'The note could not be deleted.');
}

/**
 * Update room state in Supabase.
 * No-op if roomId is not a valid UUID (e.g. mock data). Throws on Supabase error.
 */
/**
 * A real `Error` from whatever PostgREST (or the fetch layer beneath it) hands back.
 *
 * supabase-js returns failures in `result.error` rather than rejecting, and that
 * value is a plain object — including for transport failures, where the message
 * is the only useful part. Re-throwing it verbatim, as this used to, meant every
 * `catch` downstream that did `e instanceof Error ? e : new Error(String(e))`
 * turned it into the string `[object Object]` and destroyed the one piece of
 * information worth logging.
 */
function postgrestError(
  context: string,
  error: { message?: string; code?: string; details?: string; hint?: string }
): Error {
  const detail = error?.message || error?.details || 'unknown error';
  const err = new Error(`${context}: ${detail}`);
  if (error?.code) (err as Error & { code?: string }).code = error.code;
  return err;
}

export async function updateRoom(roomId: string, updates: RoomStateUpdate): Promise<RoomClock | null> {
  if (!isValidUUID(roomId)) {
    return null;
  }
  const payload: Record<string, unknown> = {};
  if (updates.house_keeping_status != null) payload.house_keeping_status = updates.house_keeping_status;
  if (updates.priority != null) payload.priority = updates.priority;
  if (updates.flagged != null) payload.flagged = updates.flagged;
  if (updates.flag_reason !== undefined) payload.flag_reason = updates.flag_reason;
  if (updates.flag_mention_ids !== undefined) payload.flag_mention_ids = updates.flag_mention_ids;
  if (updates.special_instructions !== undefined) payload.special_instructions = updates.special_instructions;
  if (updates.return_later_at !== undefined) payload.return_later_at = updates.return_later_at;
  if (updates.paused_at !== undefined) payload.paused_at = updates.paused_at;
  if (updates.refuse_service_at !== undefined) payload.refuse_service_at = updates.refuse_service_at;
  if (updates.refuse_service_reason !== undefined) payload.refuse_service_reason = updates.refuse_service_reason;
  if (updates.return_later_reason !== undefined) payload.return_later_reason = updates.return_later_reason;
  if (updates.promise_time_at !== undefined) payload.promise_time_at = updates.promise_time_at;
  if (updates.dnd_at !== undefined) payload.dnd_at = updates.dnd_at;
  if (updates.dnd_checked_at !== undefined) payload.dnd_checked_at = updates.dnd_checked_at;
  if (Object.keys(payload).length === 0) return null;
  /**
   * Columns added by later migrations, which a database may not have yet.
   *
   * Listed so a write can drop one and still save the rest, rather than failing
   * the whole status update because one deployment is a migration behind.
   */
  const maybeNewCols = [
    'return_later_at',
    'return_later_reason',
    'paused_at',
    'refuse_service_at',
    'refuse_service_reason',
    'promise_time_at',
    'dnd_at',
    'dnd_checked_at',
  ] as const;

  /**
   * The column PostgREST is complaining about, if it named one.
   *
   * PGRST204 reads "Could not find the 'return_later_reason' column of 'rooms'
   * in the schema cache"; 42703 is Postgres' own `column "x" does not exist`.
   * Both quote the name, so the offending column can be dropped on its own.
   */
  const missingColumn = (error: { message?: string }): string | null => {
    const quoted = error?.message?.match(/'([a-z0-9_]+)' column|column "([a-z0-9_]+)"/i);
    return quoted ? (quoted[1] ?? quoted[2] ?? null) : null;
  };

  let result = await supabase.from('rooms').update(payload).eq('id', roomId);

  /*
   * Drop only what the database actually lacks.
   *
   * This used to strip *every* column in `maybeNewCols` on the first schema
   * error, which was fine while they arrived together but stops being fine as
   * the list grows: adding `return_later_reason` meant a database without it
   * would also lose `return_later_at` from the same write, so Return Later
   * would appear to work and persist nothing. Removing one column at a time
   * keeps a partial write partial.
   *
   * Bounded by the list length — a loop that cannot name a column falls back to
   * the old behaviour and strips the rest in one go, so a surprising message
   * cannot spin here.
   */
  for (let attempt = 0; attempt < maybeNewCols.length; attempt += 1) {
    const { error } = result;
    if (!error || (error.code !== '42703' && error.code !== 'PGRST204')) break;

    const named = missingColumn(error);
    const dropping =
      named && named in payload
        ? [named]
        : maybeNewCols.filter((key) => key in payload);
    if (dropping.length === 0) break;

    for (const key of dropping) delete (payload as Record<string, unknown>)[key];
    if (Object.keys(payload).length === 0) return null;
    result = await supabase.from('rooms').update(payload).eq('id', roomId);
  }
  if (result.error) throw postgrestError('Could not update the room', result.error);

  // Read back what the triggers made of it: the clock starts, stops or resets
  // on status and pause changes, and Cleaned/Inspected clear the promise time.
  let clock: RoomClock | null = null;
  {
    const { data: row } = await supabase
      .from('rooms')
      .select(
        'house_keeping_status, paused_at, return_later_at, return_later_reason, refuse_service_at, refuse_service_reason, dnd_at, dnd_checked_at, dnd_check_count, dnd_next_check_at, promise_time_at, cleaning_started_at, cleaning_elapsed_seconds, in_progress_started_at'
      )
      .eq('id', roomId)
      .maybeSingle();
    if (row) {
      // Via unknown: the generated Supabase types predate these columns.
      const r = row as unknown as Record<string, string | number | null>;
      const str = (k: string) => (r[k] as string | null) ?? null;
      clock = {
        promiseTimeAt: str('promise_time_at'),
        cleaningStartedAt: str('cleaning_started_at'),
        cleaningElapsedSeconds: (r.cleaning_elapsed_seconds as number | null) ?? 0,
        houseKeepingStatus: str('house_keeping_status'),
        pausedAt: str('paused_at'),
        returnLaterAt: str('return_later_at'),
        returnLaterReason: str('return_later_reason'),
        refuseServiceAt: str('refuse_service_at'),
        refuseServiceReason: str('refuse_service_reason'),
        dndAt: str('dnd_at'),
        dndCheckedAt: str('dnd_checked_at'),
        dndCheckCount: (r.dnd_check_count as number | null) ?? 0,
        dndNextCheckAt: str('dnd_next_check_at'),
        inProgressStartedAt: str('in_progress_started_at'),
      };
    }
  }

  // The assignment's work_status / start_time / end_time follow the room in
  // the database now (room_action, migration 20261006000100) — for that
  // room's assignee only, not every shift's row as this used to.
  return clock;
}

/**
 * Count rooms the user is assigned to for the given shift (`room_assignments`, one row per room per shift).
 */
export async function countRoomAssignmentsForUser(userId: string, shift: 'AM' | 'PM'): Promise<number> {
  if (!isValidUUID(userId)) return 0;
  const shiftId = await getShiftIdByName(shift);
  if (!shiftId) return 0;
  const { count, error } = await supabase
    .from('room_assignments')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('shift_id', shiftId);
  if (error) {
    console.warn('[rooms] countRoomAssignmentsForUser', error.message);
    return 0;
  }
  return count ?? 0;
}

/**
 * Distinct rooms assigned to this user across **all** shifts (tab badge).
 * Single-shift counts often read 0 when UI shift and stored `shift_id` don’t line up.
 */
export async function countDistinctRoomsAssignedToUser(userId: string): Promise<number> {
  if (!isValidUUID(userId)) return 0;
  const { data, error } = await supabase.from('room_assignments').select('room_id').eq('user_id', userId);
  if (error) {
    console.warn('[rooms] countDistinctRoomsAssignedToUser', error.message);
    return 0;
  }
  const ids = new Set<string>();
  for (const row of data ?? []) {
    const rid = (row as { room_id?: string }).room_id;
    if (rid) ids.add(rid);
  }
  return ids.size;
}

/**
 * Distinct rooms assigned to the user (any shift), ordered by latest `room_assignments.created_at` first.
 * Used when opening Rooms from the tab badge so assigned rooms appear at the top in recency order.
 */
export async function getDistinctAssignedRoomIdsOrderedByAssignmentCreatedAt(userId: string): Promise<string[]> {
  if (!isValidUUID(userId)) return [];
  const { data, error } = await supabase
    .from('room_assignments')
    .select('room_id, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (error) {
    console.warn('[rooms] getDistinctAssignedRoomIdsOrderedByAssignmentCreatedAt', error.message);
    return [];
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const row of data ?? []) {
    const rid = (row as { room_id?: string }).room_id;
    if (!rid || seen.has(rid)) continue;
    seen.add(rid);
    ordered.push(rid);
  }
  return ordered;
}

/**
 * Rooms assigned to the user for a specific shift (AM/PM), ordered by latest `room_assignments.created_at` first.
 * This is the authoritative source for "my assigned rooms" filtering on AllRooms.
 */
export async function getAssignedRoomIdsForUserAndShiftOrderedByAssignmentCreatedAt(
  userId: string,
  shift: 'AM' | 'PM'
): Promise<string[]> {
  if (!isValidUUID(userId)) return [];
  const shiftId = await getShiftIdByName(shift);
  if (!shiftId) return [];
  const { data, error } = await supabase
    .from('room_assignments')
    .select('room_id, created_at')
    .eq('user_id', userId)
    .eq('shift_id', shiftId)
    .order('created_at', { ascending: false });
  if (error) {
    console.warn('[rooms] getAssignedRoomIdsForUserAndShiftOrderedByAssignmentCreatedAt', error.message);
    return [];
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const row of data ?? []) {
    const rid = (row as { room_id?: string }).room_id;
    if (!rid || seen.has(rid)) continue;
    seen.add(rid);
    ordered.push(rid);
  }
  return ordered;
}

/**
 * Take rooms off a person for a shift: their `room_assignments` rows go. Only
 * rows that are still theirs, so a room reassigned in the meantime is left
 * with whoever has it now. Returns how many were removed.
 */
export async function unassignRoomsFromStaff(
  roomIds: string[],
  userId: string,
  shift: 'AM' | 'PM',
  department: AssignmentDepartment = 'housekeeping'
): Promise<number> {
  const ids = roomIds.filter(isValidUUID);
  if (ids.length === 0 || !isValidUUID(userId)) return 0;
  // Cast: the generated types predate departments.key and room_assignments.department_id.
  let query = (supabase as any).from('room_assignments').delete().in('room_id', ids).eq('user_id', userId);
  if (department === 'engineering') {
    // A technician's rooms are theirs whichever shift they were given on
    // (fetchRoomAssignmentsForShiftId shows them on both tabs).
    const { data: dept } = await (supabase as any).from('departments').select('id').eq('key', 'engineering').maybeSingle();
    if (!dept?.id) throw new Error('The Engineering department is not set up.');
    query = query.eq('department_id', (dept as { id: string }).id);
  } else {
    const shiftId = await getShiftIdByName(shift);
    if (!shiftId) throw new Error(`No ${shift} shift is set up for this hotel.`);
    query = query.eq('shift_id', shiftId);
  }
  const { data, error } = await query.select('id');
  if (error) throw new Error(error.message || 'The rooms could not be unassigned.');
  return (data ?? []).length;
}

/**
 * Assign several rooms to one person for a shift, in one department's layer —
 * Engineering → Assign Floor gives a technician every room on a floor. One
 * `assign_rooms()` call, so the person gets one notification for the batch.
 */
export async function assignRoomsToStaff(
  roomIds: string[],
  userId: string,
  shift: 'AM' | 'PM',
  department: AssignmentDepartment
): Promise<void> {
  const ids = roomIds.filter(isValidUUID);
  if (ids.length === 0 || !isValidUUID(userId)) return;
  const shiftId = await getShiftIdByName(shift);
  if (!shiftId) throw new Error(`No ${shift} shift is set up for this hotel, so the rooms could not be assigned.`);
  // Cast: the generated types predate assign_rooms(p_department).
  const rpc = supabase.rpc.bind(supabase) as unknown as (
    fn: string,
    args: Record<string, unknown>
  ) => PromiseLike<{ error: { message?: string } | null }>;
  const { error } = await rpc('assign_rooms', {
    p_room_ids: ids,
    p_user_id: userId,
    p_shift_id: shiftId,
    p_department: department,
  });
  if (error) throw new Error(error.message || 'The rooms could not be assigned.');
}

/**
 * Assign a room to a staff member for the given shift, in one department's
 * layer — the room attendant (housekeeping, the default) or the technician
 * (engineering). One assignee per room, shift and department.
 *
 * Through `assign_rooms()` (migration 20261118090000), which checks the
 * department's permission, that a technician is in Engineering, and sends the
 * assignee's notification. Returns the StaffInfo the room card shows.
 */
export async function assignRoomToStaff(
  roomId: string,
  userId: string,
  shift: 'AM' | 'PM',
  department: AssignmentDepartment = 'housekeeping'
): Promise<StaffInfo | null> {
  if (!isValidUUID(roomId) || !isValidUUID(userId)) return null;

  // Ensure tenant context is resolvable; without this, auth_hotel_id() returns NULL and RLS will reject inserts.
  const myHotelId = await getMyHotelId();
  if (!myHotelId) {
    throw new Error('Your account is not assigned to a hotel yet. Run ensure_current_user_profile / hotel assignment migration on Supabase.');
  }

  // Fetch user first so we can always return StaffInfo for the UI
  const { data: userData } = await supabase
    .from('users')
    .select('full_name, avatar_url')
    .eq('id', userId)
    .single();

  const name = (userData as { full_name: string; avatar_url: string | null } | null)?.full_name ?? 'Staff';
  const avatarUrl = (userData as { full_name: string; avatar_url: string | null } | null)?.avatar_url ?? null;
  const initials = name.split(/\s+/).map((s) => s[0]).join('').slice(0, 2).toUpperCase() || '?';
  const staffInfo: StaffInfo = {
    // The status rules tell the attendant from everyone else by this id.
    userId,
    name,
    initials,
    avatar: avatarUrl ?? undefined,
    statusText: 'Not Started',
    statusColor: '#1e1e1e',
  };

  const shiftId = await getShiftIdByName(shift);
  if (!shiftId) {
    // Nothing was saved, so do not tell the card it was.
    throw new Error(`No ${shift} shift is set up for this hotel, so the room could not be assigned.`);
  }

  // Cast: the generated types predate assign_rooms(p_department).
  const rpc = supabase.rpc.bind(supabase) as unknown as (
    fn: string,
    args: Record<string, unknown>
  ) => PromiseLike<{ error: { message?: string; code?: string } | null }>;
  const { error } = await rpc('assign_rooms', {
    p_room_ids: [roomId],
    p_user_id: userId,
    p_shift_id: shiftId,
    p_department: department,
  });
  if (error) {
    console.error('[assignRoomToStaff] Supabase error:', error.message, error.code);
    throw new Error(error.message || 'The room could not be assigned.');
  }

  // assign_rooms() writes the assignee's notification itself.

  // Defer so tab bar listeners run after Supabase write is visible to the next read.

  return staffInfo;
}

// ---------------------------------------------------------------------------
// Full room details endpoint (guest info, reservations, notes, assigned staff, etc.)
// ---------------------------------------------------------------------------

export interface ReservationDetail {
  id: string;
  room_id: string;
  arrival_date: string;
  departure_date: string;
  eta: string | null;
  adults: number | null;
  kids: number | null;
  reservation_status: string | null;
  front_office_status: string | null;
  promised_time: string | null;
  guests: {
    id: string;
    full_name: string;
    vip_code: string | null;
    image_url: string | null;
  }[];
}

export interface RoomNoteDetail {
  id: string;
  text: string;
  created_at: string;
  staff: { name: string; avatar_url: string | null };
  /** The author: they may delete it, as may rooms.notes.manage. */
  created_by_id: string | null;
}

export interface AssignedStaffDetail {
  user_id: string;
  shift_name: string;
  /** Whose layer: the room attendant (housekeeping) or the technician (engineering). */
  department: AssignmentDepartment;
  work_status: string | null;
  staff: {
    full_name: string;
    avatar_url: string | null;
    department_name?: string;
  };
}

export interface LostAndFoundItemDetail {
  id: string;
  tracking_number: string | null;
  item_name: string;
  description: string | null;
  status: string | null;
  found_at: string;
  found_by_id: string;
  registered_by_id: string | null;
  storage_location: string | null;
  image_url: string | null;
}

export interface TicketDetail {
  id: string;
  title: string;
  description: string | null;
  type: string | null;
  priority: string | null;
  status: string;
}

export interface FullRoomDetails {
  room: {
    id: string;
    room_number: string;
    category: string | null;
    credit: number | null;
    linen_status: string | null;
    priority: string | null;
    flagged: boolean | null;
    flag_reason?: string | null;
    special_instructions: string | null;
    house_keeping_status: string | null;
    return_later_at?: string | null;
    return_later_reason?: string | null;
    paused_at?: string | null;
    refuse_service_at?: string | null;
    refuse_service_reason?: string | null;
    dnd_at?: string | null;
    dnd_checked_at?: string | null;
    dnd_check_count?: number | null;
    dnd_next_check_at?: string | null;
    promise_time_at?: string | null;
    cleaning_started_at?: string | null;
    cleaning_elapsed_seconds?: number | null;
    in_progress_started_at?: string | null;
  };
  reservations: ReservationDetail[];
  notes: RoomNoteDetail[];
  assignedStaff: AssignedStaffDetail[];
  lostAndFoundItems: LostAndFoundItemDetail[];
  tickets: TicketDetail[];
}

/** Map one reservation + guest from full details to GuestInfo (for room cards). */
function mapReservationDetailToGuestInfo(
  res: ReservationDetail,
  guest: { id: string; full_name: string; vip_code: string | null; image_url: string | null } | null,
  index: number,
  roomId: string
): GuestInfo {
  const name = guest?.full_name ?? 'Guest';
  const from = res.arrival_date ?? '';
  const to = res.departure_date ?? '';
  const normalizedFrontOffice = normalizeFrontOfficeStatus(res.front_office_status);
  const isArrivalDeparture = normalizedFrontOffice === 'Arrival/Departure';
  const isArrival = normalizedFrontOffice === 'Arrival';
  const isDeparture = normalizedFrontOffice === 'Departure';
  // "17:00:00" -> "17:00". `GuestInfo.time` documents itself as "HH:mm (24h)";
  // this is where that becomes true, so the card, the detail screen and the
  // Return Later suggestions are all fixed at the one boundary they share.
  const formattedEta = formatClockTime(res.eta);
  const time = formattedEta || 'N/A';
  const timeLabel =
    isArrivalDeparture
      ? (index === 1 ? 'EDT' : 'ETA')
      : isDeparture
        ? 'EDT'
        : isArrival
          ? 'ETA'
          : (res.eta ? 'ETA' : (res.departure_date ? 'EDT' : 'N/A'));
  const isVacant = (res.reservation_status ?? '').toLowerCase() === 'vacant';
  return {
    name,
    datesOfStay: { from, to },
    time: time === 'N/A' || !time ? 'N/A' : time,
    timeLabel: timeLabel as 'ETA' | 'EDT' | 'N/A',
    guestCount: { adults: res.adults ?? 0, kids: res.kids ?? 0 },
    // Text, 1–10: anything else is a regular guest (no parseInt — it dropped non-numbers silently).
    vipCode: normalizeVipCode(guest?.vip_code) ?? undefined,
    arrivalDate: res.arrival_date,
    imageUrl: guest?.image_url ?? undefined, // no stock photo: the row draws its own placeholder
    isVacant: isVacant || undefined,
  };
}

/**
 * Convert full room details to RoomCardData for list/cards. Uses first reservation for
 * front_office_status; builds guests from all reservations; picks assigned staff for the given shift.
 */
export function fullRoomDetailsToRoomCardData(
  full: FullRoomDetails,
  shift: 'AM' | 'PM'
): RoomCardData {
  const room = full.room;
  const firstRes = full.reservations[0];
  const rawFrontOffice = firstRes?.front_office_status ?? 'Stayover';
  const reservationStatus = firstRes?.reservation_status ?? 'Occupied';
  const promisedTime = firstRes?.promised_time ?? null;

  const guests: GuestInfo[] = [];
  for (const res of full.reservations) {
    if (res.guests.length) {
      res.guests.forEach((g, i) => {
        guests.push(mapReservationDetailToGuestInfo(res, g, i, room.id));
      });
    } else {
      guests.push(mapReservationDetailToGuestInfo(res, null, 0, room.id));
    }
  }
  if (guests.length === 0) {
    guests.push({
      name: 'Guest',
      datesOfStay: { from: '', to: '' },
      time: 'N/A',
      timeLabel: 'N/A',
      guestCount: { adults: 0, kids: 0 },
      imageUrl: undefined,
    });
  }

  // Normalize status so DB values (e.g. "No task", "Stayover") match card layout; use Arrival/Departure when 2+ reservations so height/layout are correct
  let frontOfficeStatus = normalizeFrontOfficeStatus(rawFrontOffice);
  if (full.reservations.length >= 2) {
    frontOfficeStatus = 'Arrival/Departure';
  }
  // For single-guest card types, only pass first guest so layout/height match (card expects one guest section)
  const guestsForCard = (() => {
    if (frontOfficeStatus !== 'Arrival/Departure') return guests.slice(0, 1);
    const arrival = guests.find((g) => g.timeLabel === 'ETA') ?? guests[0];
    const departure =
      guests.find((g) => g.timeLabel === 'EDT' && g !== arrival) ??
      guests.find((g) => g !== arrival) ??
      guests[1] ??
      guests[0];
    const ordered = [arrival, departure].filter(Boolean) as GuestInfo[];
    return Array.from(new Set(ordered)).slice(0, 2);
  })();

  // Each department's assignee on this shift; the room attendant is housekeeping's.
  const assignees: RoomAssignees = {};
  // Engineering's technician from the other shift counts too (its rows are today's), after this shift's.
  const onShiftFirst = [...full.assignedStaff].sort(
    (a, b) => Number(b.shift_name === shift) - Number(a.shift_name === shift)
  );
  for (const a of onShiftFirst) {
    if (assignees[a.department]) continue;
    if (a.shift_name !== shift && a.department !== 'engineering') continue;
    assignees[a.department] = staffInfoFromAssignment({
      user_id: a.user_id,
      work_status: a.work_status,
      users: { full_name: a.staff.full_name, avatar_url: a.staff.avatar_url },
    });
  }
  const attendant: StaffInfo | null = assignees.housekeeping ?? null;

  const noteCount = full.notes.length;
  const lastNote = full.notes[0];
  const notesAgg: RoomNotesAggregate | null = noteCount
    ? { count: noteCount, lastNoteBy: lastNote ? { name: lastNote.staff.name, avatar: lastNote.staff.avatar_url ?? undefined } : null }
    : null;

  return {
    id: room.id,
    roomNumber: room.room_number,
    // STD / VIP n from the guest the room is made up for today, not the PMS type code.
    roomCategory: roomClassOn(
      full.reservations.map((r) => ({ arrival_date: r.arrival_date, departure_date: r.departure_date, vipCodes: r.guests.map((g) => g.vip_code) })),
      localDateString(),
      getVipTiers()
    ),
    credit: room.credit ?? 0,
    frontOfficeStatus,
    withLinen: room.linen_status === 'with_linen',
    houseKeepingStatus: normalizeHouseKeepingStatus(room.house_keeping_status),
    reservationStatus: reservationStatus as ReservationStatus,
    promisedTime: (promisedTime === '12:00' || promisedTime === '13:00' ? promisedTime : null) as PromisedTime,
    returnLaterAt: (room.return_later_at ?? null) as string | null,
    outOfOrder: outOfOrderToday(room),
    pausedAt: ((room as any).paused_at ?? null) as string | null,
    promiseTimeAt: ((room as any).promise_time_at ?? null) as string | null,
    cleaningStartedAt: ((room as any).cleaning_started_at ?? null) as string | null,
    cleaningElapsedSeconds: ((room as any).cleaning_elapsed_seconds ?? 0) as number,
    inProgressStartedAt: ((room as any).in_progress_started_at ?? null) as string | null,
    refuseServiceAt: ((room as any).refuse_service_at ?? null) as string | null,
    refuseServiceReason: ((room as any).refuse_service_reason ?? null) as string | null,
    dndAt: ((room as any).dnd_at ?? null) as string | null,
    dndCheckedAt: ((room as any).dnd_checked_at ?? null) as string | null,
    dndCheckCount: ((room as any).dnd_check_count ?? 0) as number,
    dndNextCheckAt: ((room as any).dnd_next_check_at ?? null) as string | null,
    guests: guestsForCard,
    roomAttendantAssigned: attendant,
    assignees,
    isPriority: room.priority === 'high',
    flagged: room.flagged ?? false,
    flagReason: room.flag_reason ?? null,
    specialInstructions: room.special_instructions ?? null,
    roomNotes: noteCount > 0 ? undefined : null,
    noteMadeBy: notesAgg?.lastNoteBy ? ({ name: notesAgg.lastNoteBy.name, avatar: notesAgg.lastNoteBy.avatar } as NoteMadeBy) : null,
    notes: noteCount > 0 ? { count: noteCount, hasRushed: false } : undefined,
    lostAndFoundCount: full.lostAndFoundItems.filter((i) => i.status === 'stored').length,
  };
}

/**
 * Fetch all rooms for the All Rooms screen using full room details (one source of truth).
 * Returns data in RoomCardData form so RoomCard can render by front_office_status.
 */
export async function fetchAllRoomsFromFullDetails(shift: 'AM' | 'PM'): Promise<AllRoomsScreenData> {
  const fullList = await getFullRoomDetails();
  const rooms = fullList.map((full) => fullRoomDetailsToRoomCardData(full, shift));
  return {
    selectedShift: shift,
    rooms,
    roomsPM: rooms,
  };
}

/**
 * Fetch full details for one room, a set of rooms, or all rooms: guest info,
 * reservations, room notes, assigned staff, lost & found, tickets.
 *
 * @param roomId - Optional. One id, **a list of ids**, or omitted for all rooms.
 *
 * The list form exists for "the rooms one person holds this shift" — a handful
 * out of the estate. Fetching all of them and filtering in JS was the
 * alternative, and it costs five `.in()` queries over every room in the hotel
 * to render three cards.
 */
export async function getFullRoomDetails(
  roomId?: string | readonly string[]
): Promise<FullRoomDetails[]> {
  // The cards built from these show STD / VIP n (roomClassOn): the hotel's tiers, loaded once per sign-in.
  await ensureVipTiers();
  const roomsQueryWithReturnLater = supabase
    .from('rooms')
    .select(
      'id, room_number, category, credit, linen_status, priority, flagged, flag_reason, special_instructions, house_keeping_status, return_later_at, return_later_reason, paused_at, refuse_service_at, refuse_service_reason, promise_time_at, cleaning_started_at, cleaning_elapsed_seconds, in_progress_started_at, dnd_at, dnd_checked_at, dnd_check_count, dnd_next_check_at, active, out_of_order_from, out_of_order_to, out_of_order_reason'
    )
    .order('room_number', { ascending: true });
  const roomsQueryBase = supabase
    .from('rooms')
    .select('id, room_number, category, credit, linen_status, priority, flagged, special_instructions, house_keeping_status')
    .order('room_number', { ascending: true });

  let roomsData: any[] | null = null;
  let roomsError: any = null;

  /*
   * `.in()` for both the single and the list form — one code path, and
   * `.in('id', [x])` is what `.eq('id', x)` compiles to anyway. An empty list
   * is "no rooms", not "all rooms", so it short-circuits rather than falling
   * through to the unfiltered branch below.
   */
  const wanted = roomId == null ? null : typeof roomId === 'string' ? [roomId] : [...roomId];
  if (wanted && wanted.length === 0) return [];

  if (wanted) {
    ({ data: roomsData, error: roomsError } = await roomsQueryWithReturnLater.in('id', wanted));
    if (roomsError && roomsError.code === '42703') {
      ({ data: roomsData, error: roomsError } = await roomsQueryBase.in('id', wanted));
    }
  } else {
    ({ data: roomsData, error: roomsError } = await roomsQueryWithReturnLater);
    if (roomsError && roomsError.code === '42703') {
      ({ data: roomsData, error: roomsError } = await roomsQueryBase);
    }
  }

  if (roomsError) throw roomsError;
  const rooms = ((roomsData ?? []) as RoomRow[]).filter(isActiveRoom);
  if (rooms.length === 0) {
    // An empty result is a normal state, not something to log on every call.
    return [];
  }

  const roomIds = rooms.map((r) => r.id);

  const [reservationsRes, notesRes, assignmentsRes, lfRes, ticketsRes] = await Promise.all([
    withoutClosedStays((filter) => {
      let q = supabase
        .from('reservations')
        .select('id, room_id, arrival_date, departure_date, eta, adults, kids, reservation_status, front_office_status, promised_time')
        .in('room_id', roomIds)
        .gte('departure_date', reservationWindowStart());
      if (filter) q = q.not('stay_status', 'in', CLOSED_STAYS);
      return q.order('arrival_date', { ascending: false });
    }),
    supabase
      .from('room_notes')
      .select('id, room_id, text, created_at, created_by_id, users:users!room_notes_created_by_id_fkey(full_name, avatar_url)')
      .in('room_id', roomIds)
      .order('created_at', { ascending: false }),
    supabase
      .from('room_assignments')
      // `!room_assignments_user_id_fkey`: since `assigned_by_id` there are two links to users; this is the assignee.
      .select('room_id, user_id, work_status, users!room_assignments_user_id_fkey(full_name, avatar_url), shifts(name), departments(key)')
      .in('room_id', roomIds),
    supabase
      .from('lost_and_found_items')
      .select('id, room_id, tracking_number, item_name, description, status, found_at, found_by_id, registered_by_id, storage_location, image_url')
      .in('room_id', roomIds)
      .order('found_at', { ascending: false }),
    supabase
      .from('tickets')
      .select('id, room_id, title, description, type, priority, status')
      .in('room_id', roomIds),
  ]);

  const reservations = (reservationsRes.data ?? []) as (ReservationRow & { promised_time?: string | null })[];
  const resIds = reservations.map((r) => r.id);

  let reservationGuests: ReservationGuestRow[] = [];
  if (resIds.length > 0) {
    const { data: rgData, error: rgError } = await supabase
      .from('reservation_guests')
      .select('reservation_id, guest_id, guest_order, guests(id, full_name, vip_code, image_url)')
      .in('reservation_id', resIds);
    // Cast to `unknown` first so typed Supabase schema mismatches (e.g. older generated types missing `guest_order`) don't break builds.
    if (!rgError) reservationGuests = (rgData ?? []) as unknown as ReservationGuestRow[];
  }
  // Ensure deterministic guest ordering per reservation (and stable grouping).
  reservationGuests.sort((a, b) => {
    const ra = String(a.reservation_id ?? '');
    const rb = String(b.reservation_id ?? '');
    if (ra !== rb) return ra.localeCompare(rb);
    return Number(a.guest_order ?? 0) - Number(b.guest_order ?? 0);
  });

  const resWithGuestsByRoom = new Map<string, ReservationDetail[]>();
  for (const rid of roomIds) {
    const roomReservations = reservations.filter((r) => r.room_id === rid);
    const list: ReservationDetail[] = roomReservations.map((res) => {
      const guests = reservationGuests
        .filter((rg) => rg.reservation_id === res.id && rg.guests)
        .sort((a, b) => (Number(a.guest_order ?? 0) - Number(b.guest_order ?? 0)))
        .map((rg) => rg.guests as GuestRow)
        .filter(Boolean);
      return {
        id: res.id,
        room_id: res.room_id,
        arrival_date: res.arrival_date,
        departure_date: res.departure_date,
        eta: res.eta ?? null,
        adults: res.adults ?? null,
        kids: res.kids ?? null,
        reservation_status: res.reservation_status ?? null,
        front_office_status: res.front_office_status ?? null,
        promised_time: res.promised_time ?? null,
        guests: guests.map((g) => ({
          id: g.id,
          full_name: g.full_name,
          vip_code: g.vip_code ?? null,
          image_url: g.image_url ?? null,
        })),
      };
    });
    resWithGuestsByRoom.set(rid, list);
  }

  type NoteRow = { id: string; room_id: string; text: string; created_at: string; created_by_id: string | null; users: { full_name: string | null; avatar_url: string | null } | null };
  const notesRows = (notesRes.data ?? []) as NoteRow[];
  const notesByRoom = new Map<string, RoomNoteDetail[]>();
  for (const rid of roomIds) {
    const roomNotes = notesRows
      .filter((n) => n.room_id === rid)
      .map((n) => ({
        id: n.id,
        text: n.text,
        created_at: n.created_at,
        staff: { name: n.users?.full_name ?? 'Staff', avatar_url: n.users?.avatar_url ?? null },
        created_by_id: n.created_by_id,
      }));
    notesByRoom.set(rid, roomNotes);
  }

  type AssignmentRow = {
    room_id: string;
    user_id: string;
    work_status: string | null;
    users: { full_name: string; avatar_url: string | null } | null;
    shifts: { name: string } | null;
    departments: { key: string } | null;
  };
  const assignmentRows = (assignmentsRes.data ?? []) as unknown as AssignmentRow[];
  const assignmentsByRoom = new Map<string, AssignedStaffDetail[]>();
  for (const rid of roomIds) {
    const roomAssignments = assignmentRows
      .filter((a) => a.room_id === rid)
      .map((a) => ({
        user_id: a.user_id,
        shift_name: a.shifts?.name ?? 'Unknown',
        department: asAssignmentDepartment(a.departments?.key) ?? 'housekeeping',
        work_status: a.work_status,
        staff: {
          full_name: a.users?.full_name ?? 'Staff',
          avatar_url: a.users?.avatar_url ?? null,
          department_name: undefined,
        },
      }));
    assignmentsByRoom.set(rid, roomAssignments);
  }

  const lfRows = (lfRes.data ?? []) as {
    id: string;
    room_id: string;
    tracking_number: string | null;
    item_name: string;
    description: string | null;
    status: string | null;
    found_at: string;
    found_by_id: string;
    registered_by_id: string | null;
    storage_location: string | null;
    image_url: string | null;
  }[];
  const lfByRoom = new Map<string, LostAndFoundItemDetail[]>();
  for (const rid of roomIds) {
    const items = lfRows
      .filter((i) => i.room_id === rid)
      .map((i) => ({
        id: i.id,
        tracking_number: i.tracking_number,
        item_name: i.item_name,
        description: i.description,
        status: i.status,
        found_at: i.found_at,
        found_by_id: i.found_by_id,
        registered_by_id: i.registered_by_id,
        storage_location: i.storage_location,
        image_url: i.image_url,
      }));
    lfByRoom.set(rid, items);
  }

  const ticketRows = (ticketsRes.data ?? []) as { id: string; room_id: string; title: string; description: string | null; type: string | null; priority: string | null; status: string }[];
  const ticketsByRoom = new Map<string, TicketDetail[]>();
  for (const rid of roomIds) {
    const roomTickets = ticketRows
      .filter((t) => t.room_id === rid)
      .map((t) => ({
        id: t.id,
        title: t.title,
        description: t.description,
        type: t.type,
        priority: t.priority,
        status: t.status,
      }));
    ticketsByRoom.set(rid, roomTickets);
  }

  const result: FullRoomDetails[] = rooms.map((room) => ({
    room: {
      id: room.id,
      room_number: room.room_number,
      category: room.category,
      credit: room.credit,
      linen_status: room.linen_status,
      priority: room.priority,
      flagged: room.flagged,
      special_instructions: room.special_instructions,
      house_keeping_status: room.house_keeping_status,
      /*
       * Every column the query selects is carried over. These five were
       * selected and then dropped here, so each consumer of this function saw
       * them as absent: the Staff Activity times read "0 mins" for rooms
       * cleaned in 29, and Staff Rooms cards lost their promise time, flag
       * reason and return-later reason.
       */
      flag_reason: (room as any).flag_reason ?? null,
      return_later_reason: (room as any).return_later_reason ?? null,
      promise_time_at: (room as any).promise_time_at ?? null,
      cleaning_started_at: (room as any).cleaning_started_at ?? null,
      cleaning_elapsed_seconds: (room as any).cleaning_elapsed_seconds ?? 0,
      in_progress_started_at: (room as any).in_progress_started_at ?? null,
      return_later_at: (room as any).return_later_at ?? null,
      paused_at: (room as any).paused_at ?? null,
      refuse_service_at: (room as any).refuse_service_at ?? null,
      refuse_service_reason: (room as any).refuse_service_reason ?? null,
      dnd_at: (room as any).dnd_at ?? null,
      dnd_checked_at: (room as any).dnd_checked_at ?? null,
      dnd_check_count: (room as any).dnd_check_count ?? 0,
      dnd_next_check_at: (room as any).dnd_next_check_at ?? null,
    },
    reservations: resWithGuestsByRoom.get(room.id) ?? [],
    notes: notesByRoom.get(room.id) ?? [],
    assignedStaff: assignmentsByRoom.get(room.id) ?? [],
    lostAndFoundItems: lfByRoom.get(room.id) ?? [],
    tickets: ticketsByRoom.get(room.id) ?? [],
  }));

  // Avoid logging full payloads here: JSON.stringify on large room graphs can block the JS thread
  // and make the app appear frozen on device.
  return result;
}

/**
 * Convenience helper: get full room details for a single room by id.
 * This includes:
 * - core room fields (number, category, credit, linen/priority/flagged, housekeeping status, special instructions)
 * - all reservations + guests for that room
 * - all notes for that room (with staff names/avatars)
 * - all assigned staff for that room
 * - all lost & found items for that room
 * - all tickets for that room
 */
export async function getRoomDetailsById(roomId: string): Promise<FullRoomDetails | null> {
  if (!roomId) return null;

  const list = await getFullRoomDetails(roomId);
  if (!list.length) {
    return null;
  }
  return list[0];
}
