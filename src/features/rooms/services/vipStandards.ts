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
  /** How to prepare what the photo shows; required (migration 20261203090000). */
  description: string;
  sortOrder: number;
};

/** As the database allows. */
export const VIP_DESCRIPTION_MAX = 500;

// Cast: the generated types predate vip_room_standards.
const db = supabase as unknown as {
  from: (table: string) => any;
  rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message?: string } | null }>;
};

/** A tier's photos, every category, in order. */
export async function fetchVipStandards(tier: VipTierLevel): Promise<VipStandardPhoto[]> {
  const { data, error } = await db
    .from('vip_room_standards')
    .select('*')
    .eq('tier', tier)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message || 'The room standards could not be loaded.');
  return (
    (data ?? []) as {
      id: string;
      category: VipStandardCategory;
      photo_url: string;
      description?: string | null;
      sort_order: number;
    }[]
  ).map((r) => ({
    id: r.id,
    category: r.category,
    url: r.photo_url,
    description: r.description ?? '',
    sortOrder: r.sort_order,
  }));
}

/** May the signed-in person add or remove standard photos? */
export async function canEditVipStandards(): Promise<boolean> {
  const { data, error } = await db.rpc('can_edit_vip_standards');
  if (error) return false;
  return data === true;
}

/** Upload photos, each with its description, and add them to a tier's category after any already there. */
export async function addVipStandardPhotos(
  tier: VipTierLevel,
  category: VipStandardCategory,
  photos: { uri: string; description: string }[],
  after: number
): Promise<void> {
  if (photos.length === 0) return;
  // Checked before uploading, so a refused photo leaves nothing in storage.
  if (photos.some((p) => !p.description.trim())) throw new Error('Every photo needs a description.');
  const urls = await uploadRoomActionPhotos(photos.map((p) => p.uri));
  if (urls.length !== photos.length) throw new Error('Some photos could not be uploaded. Please try again.');
  const rows = urls.map((url, i) => ({
    tier,
    category,
    photo_url: url,
    description: photos[i].description.trim(),
    sort_order: after + i + 1,
  }));
  const { error } = await db.from('vip_room_standards').insert(rows);
  if (error) throw new Error(error.message || 'The photos could not be added.');
}

/** Reword a photo's description. */
export async function updateVipStandardDescription(id: string, description: string): Promise<void> {
  const { data, error } = await db
    .from('vip_room_standards')
    .update({ description: description.trim() })
    .eq('id', id)
    .select('id');
  if (error) throw new Error(error.message || 'The description could not be saved.');
  // RLS hides the row from anyone who may not change it: no error, nothing saved.
  if (!data?.length) throw new Error('Only the hotel’s named managers can change this.');
}

/** Take a photo out of the standard. */
export async function removeVipStandardPhoto(id: string): Promise<void> {
  const { error } = await db.from('vip_room_standards').delete().eq('id', id);
  if (error) throw new Error(error.message || 'The photo could not be removed.');
}
