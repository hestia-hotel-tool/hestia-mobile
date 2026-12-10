import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import { icons, type IconName } from '@/components/Icon/registry';
import { OVERRIDE_REASONS, SEND_BACK_REASONS } from '../utils/roomStatusMachine';

/**
 * The hotel's checklists and reason lists, edited in the back office
 * (Settings → Checklists and reasons; tables hk_checklist_items and
 * hk_reasons, migration 20261208090000). Loaded once per session; the
 * built-in copies below cover the first frame, an offline start and a hotel
 * with an empty list.
 */
export type ChecklistEntry = { id: string; iconName: IconName; label: string };

export type HousekeepingLists = {
  clean: readonly ChecklistEntry[];
  inspection: readonly ChecklistEntry[];
  sendBack: readonly string[];
  override: readonly string[];
  refuse: readonly string[];
  returnLater: readonly string[];
};

/** Figma 2584:1276 — the attendant confirms these before marking a room Cleaned. */
const CLEAN: readonly ChecklistEntry[] = [
  { id: 'curtains', iconName: 'checklist-curtains', label: 'Curtains/blinds properly arranged' },
  { id: 'minibar', iconName: 'checklist-minibar', label: 'Items in the mini bar checked and replaced' },
];

/** Figma 2702-1025 — what a supervisor confirms before marking a room Inspected. */
const INSPECTION: readonly ChecklistEntry[] = [
  { id: 'dust', iconName: 'checklist-dust', label: 'No visible dust on surfaces, lamps, TV, or frames' },
  { id: 'bed', iconName: 'checklist-bed', label: 'Bed made to hotel standard' },
  { id: 'curtains', iconName: 'checklist-curtains', label: 'Curtains/blinds properly arranged' },
  { id: 'minibar', iconName: 'checklist-minibar', label: 'Items in the mini bar checked and replaced' },
];

/*
 * Why the guest said no. "Do Not Disturb sign" is not here: DND is its own
 * status (re-checked, escalated), not a refusal.
 */
const REFUSE = [
  'Guest Declined Service Today',
  'Guest Requested Privacy',
  'Guest Already Cleaned/Organized the Room',
  'Guest Is Resting or Sleeping',
] as const;

/* Why the attendant will come back later — a different question from Refuse Service's. */
const RETURN_LATER = [
  'Guest Is Still in the Room',
  'Guest Has a Do Not Disturb Sign',
  'Guest Requested a Later Time',
  'Waiting for Linen or Supplies',
] as const;

export const DEFAULT_HOUSEKEEPING_LISTS: HousekeepingLists = {
  clean: CLEAN,
  inspection: INSPECTION,
  sendBack: SEND_BACK_REASONS,
  override: OVERRIDE_REASONS,
  refuse: REFUSE,
  returnLater: RETURN_LATER,
};

type ChecklistRow = { id: string; kind: string; label: string; icon: string };
type ReasonRow = { kind: string; label: string };

const iconOf = (name: string): IconName => (name in icons ? (name as IconName) : 'checklist-dust');

/** Rows → lists; any list the hotel left empty keeps the built-in copy. Pure, for tests. */
export function toHousekeepingLists(checklist: readonly ChecklistRow[], reasons: readonly ReasonRow[]): HousekeepingLists {
  const items = (kind: string, fallback: readonly ChecklistEntry[]) => {
    const rows = checklist.filter((r) => r.kind === kind).map((r) => ({ id: r.id, iconName: iconOf(r.icon), label: r.label }));
    return rows.length > 0 ? rows : fallback;
  };
  const labels = (kind: string, fallback: readonly string[]) => {
    const rows = reasons.filter((r) => r.kind === kind).map((r) => r.label);
    return rows.length > 0 ? rows : fallback;
  };
  const d = DEFAULT_HOUSEKEEPING_LISTS;
  return {
    clean: items('clean', d.clean),
    inspection: items('inspection', d.inspection),
    sendBack: labels('send_back', d.sendBack),
    override: labels('override', d.override),
    refuse: labels('refuse', d.refuse),
    returnLater: labels('return_later', d.returnLater),
  };
}

let cached: Promise<HousekeepingLists> | null = null;

/** The hotel's lists (RLS: its own rows), active only, in the back office's order. Once per session. */
export function loadHousekeepingLists(): Promise<HousekeepingLists> {
  if (!isSupabaseConfigured) return Promise.resolve(DEFAULT_HOUSEKEEPING_LISTS);
  if (cached) return cached;
  cached = (async () => {
    const from = supabase.from as unknown as (t: string) => any;
    const [checklistRes, reasonsRes] = await Promise.all([
      from('hk_checklist_items').select('id, kind, label, icon').eq('active', true).order('sort_order'),
      from('hk_reasons').select('kind, label').eq('active', true).order('sort_order'),
    ]);
    // A table that isn't there yet (older database) reads as empty: the built-in lists apply.
    return toHousekeepingLists((checklistRes?.data as ChecklistRow[] | null) ?? [], (reasonsRes?.data as ReasonRow[] | null) ?? []);
  })().catch((e) => {
    if (__DEV__) console.warn('[housekeepingLists] Could not load the lists; using the built-in copy', e);
    cached = null;
    return DEFAULT_HOUSEKEEPING_LISTS;
  });
  return cached;
}

/** Forget the cached lists (a different hotel signed in). */
export function clearHousekeepingLists() {
  cached = null;
}
