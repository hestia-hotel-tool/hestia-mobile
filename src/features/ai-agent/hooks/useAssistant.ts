import { useCallback, useRef, useState } from 'react';

import { askAssistant } from '../services/assistantClient';
import { loadConversation, setReaction } from '../services/assistantHistory';
import type { AssistantCard, AssistantReaction } from '../types';

export interface AssistantChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Reports, checklists and buttons shown under an answer. */
  cards: AssistantCard[];
  /** When it was asked or answered, for the time beside the name. */
  createdAt: number;
  /** Set when this turn failed. The row shows it and offers a retry. */
  error?: string;
  /** True while text is still arriving into this message. */
  streaming?: boolean;
  /** "Checking rooms" — what the assistant is looking up right now. */
  status?: string;
  /** The saved answer's id, once saved; 👍 / 👎 need it. */
  savedId?: string;
  reaction?: AssistantReaction | null;
}

let sequence = 0;
const nextId = () => `m${Date.now().toString(36)}-${(sequence += 1)}`;

export interface UseAssistantResult {
  messages: AssistantChatMessage[];
  isStreaming: boolean;
  /** The saved conversation on screen; null for a new one not yet answered. */
  conversationId: string | null;
  /** True while a conversation from history is being opened. */
  isLoadingConversation: boolean;
  send: (text: string) => void;
  /** Re-send the last question, replacing the failed answer. */
  retry: () => void;
  /** Stop the current answer and keep whatever has arrived. */
  cancel: () => void;
  /** Start a new conversation. The current one stays in history. */
  newChat: () => void;
  /** Reopen a saved conversation to read it or carry on. */
  openConversation: (conversationId: string) => Promise<void>;
  react: (messageId: string, reaction: AssistantReaction) => void;
}

/**
 * The assistant conversation.
 *
 * Owns the transcript, the in-flight request and which saved conversation
 * this is. The earlier turns are not sent up: the function loads them by
 * `conversationId`, so a conversation can be left and picked up again — on
 * another day, with the same context.
 */
export function useAssistant(): UseAssistantResult {
  const [messages, setMessages] = useState<AssistantChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [isLoadingConversation, setIsLoadingConversation] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const conversationRef = useRef<string | null>(null);

  /*
   * The transcript is also read inside the streaming callbacks, which outlive
   * the render that started them. A ref keeps them reading the current one
   * without making every callback depend on `messages` and re-create on each
   * token.
   */
  const messagesRef = useRef<AssistantChatMessage[]>([]);
  const write = useCallback(
    (update: (prev: AssistantChatMessage[]) => AssistantChatMessage[]) => {
      setMessages((prev) => {
        const next = update(prev);
        messagesRef.current = next;
        return next;
      });
    },
    [],
  );

  const switchConversation = useCallback((id: string | null) => {
    conversationRef.current = id;
    setConversationId(id);
  }, []);

  const run = useCallback(
    async (history: AssistantChatMessage[], question: string) => {
      const answerId = nextId();
      write(() => [
        ...history,
        { id: answerId, role: 'assistant', content: '', cards: [], createdAt: Date.now(), streaming: true },
      ]);
      setIsStreaming(true);

      const controller = new AbortController();
      abortRef.current = controller;
      // Answers belong to the conversation they were asked in, even if the
      // person switches conversation before this one finishes.
      const askedIn = conversationRef.current;

      const patch = (change: Partial<AssistantChatMessage>) =>
        write((prev) => prev.map((m) => (m.id === answerId ? { ...m, ...change } : m)));

      try {
        await askAssistant(
          { question, conversationId: askedIn, signal: controller.signal },
          {
            onDelta: (text) =>
              write((prev) =>
                prev.map((m) =>
                  m.id === answerId ? { ...m, content: m.content + text, status: undefined } : m,
                ),
              ),
            onStatus: (label) => patch({ status: label }),
            onCard: (card) =>
              write((prev) =>
                prev.map((m) => (m.id === answerId ? { ...m, cards: [...m.cards, card] } : m)),
              ),
            onDone: (info) => {
              patch({
                streaming: false,
                status: undefined,
                savedId: info.messageId ?? undefined,
                reaction: null,
                createdAt: Date.now(),
              });
              if (info.conversationId && conversationRef.current === askedIn) {
                switchConversation(info.conversationId);
              }
            },
            onError: (message) => patch({ streaming: false, status: undefined, error: message }),
          },
        );
      } finally {
        // A newer question may already have replaced this one.
        if (abortRef.current === controller) {
          abortRef.current = null;
          setIsStreaming(false);
        }
        patch({ streaming: false });
      }
    },
    [write, switchConversation],
  );

  const send = useCallback(
    (text: string) => {
      const question = text.trim();
      if (!question || abortRef.current || isLoadingConversation) return;
      void run(
        [
          ...messagesRef.current,
          { id: nextId(), role: 'user' as const, content: question, cards: [], createdAt: Date.now() },
        ],
        question,
      );
    },
    [run, isLoadingConversation],
  );

  const retry = useCallback(() => {
    if (abortRef.current) return;
    /*
     * Drop the failed answer and re-ask. A failed exchange is never saved, so
     * the server has nothing to undo; the question just goes up again.
     */
    const current = messagesRef.current;
    const lastUser = [...current].reverse().find((m) => m.role === 'user');
    if (!lastUser) return;
    void run(current.slice(0, current.indexOf(lastUser) + 1), lastUser.content);
  }, [run]);

  const stopStreaming = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsStreaming(false);
  }, []);

  const cancel = useCallback(() => {
    stopStreaming();
    write((prev) => prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)));
  }, [stopStreaming, write]);

  const newChat = useCallback(() => {
    stopStreaming();
    switchConversation(null);
    write(() => []);
  }, [stopStreaming, switchConversation, write]);

  const openConversation = useCallback(
    async (id: string) => {
      stopStreaming();
      switchConversation(id);
      write(() => []);
      setIsLoadingConversation(true);
      try {
        const saved = await loadConversation(id);
        if (conversationRef.current !== id) return; // switched again meanwhile
        write(() =>
          saved.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            cards: m.cards,
            createdAt: new Date(m.createdAt).getTime(),
            savedId: m.role === 'assistant' ? m.id : undefined,
            reaction: m.reaction,
          })),
        );
      } catch {
        if (conversationRef.current !== id) return;
        write(() => [
          {
            id: nextId(),
            role: 'assistant',
            content: '',
            cards: [],
            createdAt: Date.now(),
            error: 'Could not open that conversation. Check your connection and try again.',
          },
        ]);
      } finally {
        if (conversationRef.current === id) setIsLoadingConversation(false);
      }
    },
    [stopStreaming, switchConversation, write],
  );

  const react = useCallback(
    (messageId: string, reaction: AssistantReaction) => {
      const target = messagesRef.current.find((m) => m.savedId === messageId);
      if (!target) return;
      // Tapping the chosen one again takes it back.
      const next = target.reaction === reaction ? null : reaction;
      const previous = target.reaction ?? null;
      write((prev) => prev.map((m) => (m.savedId === messageId ? { ...m, reaction: next } : m)));
      setReaction(messageId, next).catch(() => {
        write((prev) => prev.map((m) => (m.savedId === messageId ? { ...m, reaction: previous } : m)));
      });
    },
    [write],
  );

  return {
    messages,
    isStreaming,
    conversationId,
    isLoadingConversation,
    send,
    retry,
    cancel,
    newChat,
    openConversation,
    react,
  };
}
