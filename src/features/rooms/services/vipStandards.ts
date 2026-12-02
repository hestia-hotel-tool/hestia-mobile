/**
 * VIP room standards — how a room should look once cleaned, per VIP tier
 * (migration 20261202120000; Figma 4873:147 "Room Standard").
 *
 * Photos per hotel, tier (V1–V5) and category (Bed / Bathroom / Minibar /
 * Extras). Everyone in the hotel reads them; only the people the hotel names
 * (Stella and Henry) add or remove them — the database enforces it, and
 * `canEditVipStandards` tells the app whether to offer Upload.
 */
import { supabase } from '@/lib/supabase';
import { uploadRoomActionPhotos } from './cleaningReports';
import type { VipTierLevel } from '@/domain/vip';

export type VipStandardCategory = 'bed' | 'bathroom' | 'minibar' | 'extras';

export const VIP_STANDARD_CATEGORIES: readonly { key: VipStandardCategory; label: string }[] = [
  { key: 'bed', label: 'Bed' },
  { key: 'bathroom', label: 'Bathroom' },
  { key: 'minibar', label: 'Minibar' },
  { key: 'extras', label: 'Extras' },
];

export type VipStandardPhoto = {
  id: string;
  category: VipStandardCategory;
  url: string;
  sortOrder: number;
};

// Cast: the generated types predate vip_room_standards.
const db = supabase as unknown as {
  from: (table: string) => any;
  rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
};

/** A tier's photos, every category, in order. */
export async function fetchVipStandards(tier: VipTierLevel): Promise<VipStandardPhoto[]> {
  const { data, error } = await db
    .from('vip_room_standards')
    .select('id, category, photo_url, sort_order')
    .eq('tier', tier)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message || 'The room standards could not be loaded.');
  return ((data ?? []) as { id: string; category: VipStandardCategory; photo_url: string; sort_order: number }[]).map(
    (r) => ({ id: r.id, category: r.category, url: r.photo_url, sortOrder: r.sort_order })
  );
}

/** May the signed-in person add or remove standard photos? */
export async function canEditVipStandards(): Promise<boolean> {
  const { data, error } = await db.rpc('can_edit_vip_standards');
  if (error) return false;
  return data === true;
}

/** Upload photos from the device and add them to a tier's category, after any already there. */
export async function addVipStandardPhotos(
  tier: VipTierLevel,
  category: VipStandardCategory,
  localUris: string[],
  after: number
): Promise<void> {
  if (localUris.length === 0) return;
  const urls = await uploadRoomActionPhotos(localUris);
  const rows = urls.map((url, i) => ({ tier, category, photo_url: url, sort_order: after + i + 1 }));
  const { error } = await db.from('vip_room_standards').insert(rows);
  if (error) throw new Error(error.message || 'The photos could not be added.');
}

/** Take a photo out of the standard. */
export async function removeVipStandardPhoto(id: string): Promise<void> {
  const { error } = await db.from('vip_room_standards').delete().eq('id', id);
  if (error) throw new Error(error.message || 'The photo could not be removed.');
}
