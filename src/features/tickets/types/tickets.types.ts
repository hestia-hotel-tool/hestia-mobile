/** `drafts`: this user's unsent tickets, kept on the device (store/ticketDrafts). */
export type TicketTab = 'all' | 'myTickets' | 'open' | 'closed' | 'drafts';

/**
 * `ofo` = out-of-order / OFT pill (Figma 3147:87). `inProgress` is someone
 * working on it (client feedback, 2026-10-27) — still open, stored as
 * `in_progress`.
 */
/** `paused`: work stopped on an In Progress ticket, to be resumed (client, 2026-11-26). */
export type TicketStatus = 'done' | 'unsolved' | 'inProgress' | 'paused' | 'ofo';

export interface TicketData {
  id: string;
  title: string;
  description: string;
  roomNumber: string;
  /** Optional image URLs attached to this ticket (if provided by backend). */
  images?: string[];
  /**
   * Raised from a room checklist: the item's bundled picture
   * (`inspection_items.image_key`), shown when the ticket has no photo of its own.
   */
  checklistImageKey?: string;
  /** Guest currently associated to the ticket's room (if any). */
  guest?: {
    name: string;
    /** Short range like `07/10-15/10` (DD/MM-DD/MM). */
    stayRange?: string;
    imageUrl?: string;
  };
  category?: string;
  locationText?: string; // e.g. "Room 201" or "Brasserie"
  dueTime?: string; // e.g., "10 mins" (relative display)
  /** ISO 8601 from `tickets.due_at` when set in Change Status → Due time. */
  dueAt?: string | null;
  createdAt?: string; // ISO string from Supabase (used for "Due in" timer)
  createdBy: {
    name: string;
    avatar?: any;
    departmentName?: string;
  };
  /** Staff assigned to this ticket (when `assigned_to_id` is set). */
  assignedTo?: {
    name: string;
    avatar?: any;
    departmentName?: string;
  };
  /**
   * Supabase user id of the assignee (tickets.assigned_to_id).
   * Used to power the "My Tickets" tab.
   */
  assignedToId?: string | null;
  /**
   * Supabase user id of the creator (tickets.created_by_id).
   * Currently not used for filtering but kept for future extensions.
   */
  createdById?: string;
  /** The department the ticket was raised for: who may resolve and reassign it. */
  departmentId?: string | null;
  /** Current session user appears in ticket_tags for this ticket. */
  viewerIsTagged?: boolean;
  priority?: 'urgent' | 'medium' | 'notUrgent';
  status: TicketStatus;
  locationIcon?: any; // Map pin icon
}

export interface TicketsScreenData {
  selectedTab: TicketTab;
  tickets: TicketData[];
}

