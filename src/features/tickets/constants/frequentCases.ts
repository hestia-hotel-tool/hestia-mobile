/**
 * Create Ticket › Frequent Cases, per department (client, 2026-12-03: "frequent
 * cases for each department should be different, like that of Laundry").
 *
 * Keyed by the department's name in lower case. Laundry is not here: it has
 * its own Pick Up / Drop Off choice (TicketForm). No case is in two lists, so
 * a case picked for one department can be told apart when another is chosen.
 */
const FREQUENT_CASES: Record<string, readonly string[]> = {
  housekeeping: [
    'Extra Towels',
    'Extra Pillows / Blankets',
    'Missing Toiletries',
    'Room Not Cleaned',
    'Stain / Spill Cleanup',
  ],
  engineering: [
    'Broken Shower',
    'Shower Drain Clogged',
    'Toilet Not Flushing Properly',
    'HVAC / Climate Control',
    'Furniture & Fixtures',
  ],
  'front office': [
    'Key Card Not Working',
    'Room Change Request',
    'Late Check-Out Request',
    'Billing Question',
    'Guest Complaint',
  ],
  concierge: [
    'Luggage Assistance',
    'Taxi / Transfer Booking',
    'Restaurant Reservation',
    'Tour / Ticket Booking',
    'Parcel Delivery',
  ],
  'in room dining': [
    'Tray Collection',
    'Minibar Refill',
    'Missing Order Item',
    'Late Order',
    'Special Dietary Request',
  ],
  it: ['Wi-Fi Not Working', 'TV Not Working', 'Phone Not Working', 'Casting / HDMI Issue', 'Computer / Tablet Issue'],
};

const ALL_CASES = new Set(Object.values(FREQUENT_CASES).flat());

/** A department's frequent cases; none for one without a list. */
export function frequentCasesFor(departmentName: string | null | undefined): readonly string[] {
  return FREQUENT_CASES[String(departmentName ?? '').trim().toLowerCase()] ?? [];
}

/** Whether a ticket name was picked from some department's list, rather than typed. */
export function isFrequentCase(name: string): boolean {
  return ALL_CASES.has(name);
}
