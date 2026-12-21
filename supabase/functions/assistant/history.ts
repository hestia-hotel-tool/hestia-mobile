/// <reference lib="deno.ns" />
/**
 * Saved conversations: read the earlier turns, save the new one.
 *
 * Runs on the caller's database client, so the RLS in migration
 * 20261229090000 holds the function to "your own conversations only" — the
 * same as the app.
 *
 * Only what the person saw is saved: their question, the answer's text and
 * its cards. The lookups, tool results and the model's thinking from that
 * turn are not; replaying them would cost far more than they add, and a
 * fresh lookup is better than a stale one.
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.95.3";
import type { MessageParam } from "./anthropic.ts";
import { cardsAsText, type Card } from "./cards.ts";

/**
 * Earlier messages sent back to the model with a new question.
 *
 * Twelve messages is six exchanges — plenty for "and yesterday?" or "why is
 * Tuesday so high?". With caching the older ones cost a tenth of normal, but
 * a conversation kept going all week still should not grow without bound.
 */
const HISTORY_MESSAGES = 12;

interface SavedMessage {
  role: "user" | "assistant";
  content: string;
  context: string | null;
  cards: Card[] | null;
}

export class ConversationNotFound extends Error {}

/** The tail of a conversation, as model turns. Throws if it is not the caller's. */
export async function loadHistory(db: SupabaseClient, conversationId: string): Promise<MessageParam[]> {
  const { data: conversation, error: convError } = await db
    .from("assistant_conversations")
    .select("id")
    .eq("id", conversationId)
    .maybeSingle();
  if (convError) throw new Error(`load conversation: ${convError.message}`);
  if (!conversation) throw new ConversationNotFound();

  const { data, error } = await db
    .from("assistant_messages")
    .select("role, content, context, cards")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .limit(HISTORY_MESSAGES);
  if (error) throw new Error(`load messages: ${error.message}`);

  const messages = ((data ?? []) as SavedMessage[]).reverse();
  // The API wants the history to start with the person speaking.
  while (messages.length > 0 && messages[0].role !== "user") messages.shift();

  return messages.map((m): MessageParam => {
    if (m.role === "user") {
      return {
        role: "user",
        content: m.context
          ? [
              { type: "text", text: m.context },
              { type: "text", text: m.content },
            ]
          : m.content,
      };
    }
    const shown = cardsAsText(m.cards ?? []);
    const text = [m.content, shown].filter(Boolean).join("\n\n") || "(no answer)";
    return { role: "assistant", content: text };
  });
}

/** First question, cut to fit the history list. */
function titleFrom(question: string): string {
  const oneLine = question.replace(/\s+/g, " ").trim();
  return oneLine.length <= 80 ? oneLine : `${oneLine.slice(0, 79).trimEnd()}…`;
}

export async function createConversation(
  db: SupabaseClient,
  hotelId: string,
  question: string,
): Promise<{ id: string; title: string }> {
  const title = titleFrom(question);
  const { data, error } = await db
    .from("assistant_conversations")
    .insert({ hotel_id: hotelId, title })
    .select("id, title")
    .single();
  if (error || !data) throw new Error(`create conversation: ${error?.message ?? "no row"}`);
  return data as { id: string; title: string };
}

/**
 * Save one exchange: the question, then the answer. Two inserts in order so
 * `created_at` keeps them in sequence; the trigger bumps the conversation.
 */
export async function saveExchange(
  db: SupabaseClient,
  conversationId: string,
  question: { content: string; context: string },
  answer: { content: string; cards: Card[] },
): Promise<{ questionId: string; answerId: string }> {
  const q = await db
    .from("assistant_messages")
    .insert({ conversation_id: conversationId, role: "user", content: question.content, context: question.context })
    .select("id")
    .single();
  if (q.error || !q.data) throw new Error(`save question: ${q.error?.message ?? "no row"}`);

  const a = await db
    .from("assistant_messages")
    .insert({ conversation_id: conversationId, role: "assistant", content: answer.content, cards: answer.cards })
    .select("id")
    .single();
  if (a.error || !a.data) throw new Error(`save answer: ${a.error?.message ?? "no row"}`);

  return { questionId: (q.data as { id: string }).id, answerId: (a.data as { id: string }).id };
}
