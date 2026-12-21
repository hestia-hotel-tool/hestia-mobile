/**
 * The assistant's cards, as the `assistant` Edge Function sends them.
 *
 * Mirrors `supabase/functions/assistant/cards.ts`, which builds every card
 * from the model's tool call with types checked and lengths capped. The app
 * still renders defensively (unknown kinds are skipped): a card saved by a
 * newer server version may be opened by an older app.
 */

export const ASSISTANT_SCREENS = ['home', 'rooms', 'tickets', 'lost_and_found', 'staff', 'chat'] as const;
export type AssistantScreen = (typeof ASSISTANT_SCREENS)[number];

export interface AssistantFigure {
  label: string;
  value: string;
  note?: string;
  change?: { direction: 'up' | 'down'; text: string; good: boolean };
}

export interface AssistantChartSeries {
  name: string;
  values: number[];
  style: 'solid' | 'dashed';
}

export interface AssistantChart {
  title?: string;
  xLabel?: string;
  yLabel?: string;
  labels: string[];
  series: AssistantChartSeries[];
}

export type ChecklistState = 'done' | 'issue' | 'pending';

export interface ChecklistItem {
  label: string;
  state: ChecklistState;
  count?: number;
  detail?: string;
}

export type AssistantButton =
  | { label: string; type: 'open'; screen: AssistantScreen }
  | { label: string; type: 'ask'; question: string };

export type AssistantCard =
  | { kind: 'report'; title?: string; figures: AssistantFigure[]; chart?: AssistantChart }
  | { kind: 'checklist'; title?: string; items: ChecklistItem[] }
  | { kind: 'actions'; buttons: AssistantButton[] };

export type AssistantReaction = 'up' | 'down';

/** One saved conversation in the history list. */
export interface AssistantConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
}

/** Only the kinds this version can draw; anything else is dropped. */
export function knownCards(raw: unknown): AssistantCard[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (c): c is AssistantCard =>
      !!c &&
      typeof c === 'object' &&
      ['report', 'checklist', 'actions'].includes((c as { kind?: string }).kind ?? ''),
  );
}
