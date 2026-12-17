import { normalizeVipCode, vipTierFor, type VipTier } from '@/domain/vip';

/**
 * What a room card shows where it used to show the room type code (RO1K,
 * JS2KT…): "VIP 1"–"VIP 5" for a VIP guest, else "STD". The client: the type
 * codes mean nothing on the floor (2026-12-17).
 *
 * The guest is the one the room is made up for that day: the stay arriving,
 * else the one staying on (not leaving that day). Their most important
 * (lowest) VIP code's tier in the hotel's tiers gives VIP n; no VIP, a
 * departure only, or an empty room is STD. Same rule as the back office
 * (`roomClassOn` in hestia-backoffice `features/board/logic.ts`).
 */

export const STANDARD_CLASS = 'STD';

export type ClassStay = {
  arrival_date: string;
  departure_date: string;
  vipCodes: (string | null | undefined)[];
};

export function roomClassOn(stays: readonly ClassStay[], day: string, tiers: readonly VipTier[]): string {
  const lead =
    stays.find((s) => s.arrival_date === day) ??
    stays.find((s) => s.arrival_date < day && s.departure_date > day);
  let best: number | null = null;
  for (const raw of lead?.vipCodes ?? []) {
    const code = normalizeVipCode(raw);
    if (code && (best === null || Number(code) < best)) best = Number(code);
  }
  const tier = best === null ? null : vipTierFor(best, tiers);
  return tier ? `VIP ${tier.tier}` : STANDARD_CLASS;
}
