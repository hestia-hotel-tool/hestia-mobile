/**
 * Saved assistant conversations, read and tidied from the app.
 *
 * The Edge Function writes them (it saves each finished exchange); the app
 * lists them, reopens one, deletes one, and records 👍 / 👎. RLS limits every
 * one of these to the signed-in person's own conversations — see migration
 * 20261229090000_assistant_chat_history.sql.
 */

import { supabase } from '@/lib/supabase';
import {
  knownCards,
  type AssistantCard,
  type AssistantConversationSummary,
  type AssistantReaction,
} from '../types';

/** How many recent conversations the history list shows. */
const LIST_LIMIT = 50;

export interface SavedAssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  cards: AssistantCard[];
  reaction: AssistantReaction | null;
  createdAt: string;
}

export async function listConversations(): Promise<AssistantConversationSummary[]> {
  const { data, error } = await supabase
    // Not in the generated types yet (next `npm run db:types`).
    .from('assistant_conversations' as never)
    .select('id, title, updated_at')
    .order('updated_at', { ascending: false })
    .limit(LIST_LIMIT);
  if (error) throw new Error(error.message);
  return ((data ?? []) as { id: string; title: string; updated_at: string }[]).map((c) => ({
    id: c.id,
    title: c.title,
    updatedAt: c.updated_at,
  }));
}

/** Every message of one conversation, oldest first, as it was shown. */
export async function loadConversation(conversationId: string): Promise<SavedAssistantMessage[]> {
  const { data, error } = await supabase
    // Not in the generated types yet (next `npm run db:types`).
    .from('assistant_messages' as never)
    .select('id, role, content, cards, reaction, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return (
    (data ?? []) as {
      id: string;
      role: 'user' | 'assistant';
      content: string;
      cards: unknown;
      reaction: AssistantReaction | null;
      created_at: string;
    }[]
  ).map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    cards: knownCards(m.cards),
    reaction: m.reaction,
    createdAt: m.created_at,
  }));
}

export async function deleteConversation(conversationId: string): Promise<void> {
  const { error } = await supabase.from('assistant_conversations' as never).delete().eq('id', conversationId);
  if (error) throw new Error(error.message);
}

/** 👍 / 👎 on an answer; null takes it back. */
export async function setReaction(messageId: string, reaction: AssistantReaction | null): Promise<void> {
  const { error } = await supabase.from('assistant_messages' as never).update({ reaction } as never).eq('id', messageId);
  if (error) throw new Error(error.message);
}
