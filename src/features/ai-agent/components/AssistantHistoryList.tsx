import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView } from 'react-native';

import { View, Text, Pressable } from '@/tw';
import { colors } from '@/theme';
import { deleteConversation, listConversations } from '../services/assistantHistory';
import type { AssistantConversationSummary } from '../types';

interface AssistantHistoryListProps {
  /** Highlighted: the conversation currently open behind the list. */
  currentId: string | null;
  onOpen: (conversationId: string) => void;
  onNewChat: () => void;
  /** The open conversation was deleted from here. */
  onDeletedCurrent: () => void;
  scaleX: number;
}

/** "14:05" today, "Yesterday", a weekday this week, then the date. */
function whenLabel(iso: string): string {
  const at = new Date(iso);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 86_400_000;
  try {
    if (at.getTime() >= startOfToday) {
      return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(at);
    }
    if (at.getTime() >= startOfToday - day) return 'Yesterday';
    if (at.getTime() >= startOfToday - 6 * day) {
      return new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(at);
    }
    return new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }).format(at);
  } catch {
    return at.toDateString();
  }
}

/**
 * Past conversations, most recently used first. Tap one to read it and carry
 * on where it left off; hold one to delete it.
 */
export default function AssistantHistoryList({
  currentId,
  onOpen,
  onNewChat,
  onDeletedCurrent,
  scaleX,
}: AssistantHistoryListProps) {
  const s = (n: number) => n * scaleX;
  const [items, setItems] = useState<AssistantConversationSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchList = useCallback(
    () =>
      listConversations().then(
        (list) => {
          setError(null);
          setItems(list);
        },
        () => {
          setError('Could not load your conversations. Check your connection and try again.');
          setItems((prev) => prev ?? []);
        },
      ),
    [],
  );

  useEffect(() => {
    void fetchList();
  }, [fetchList]);

  const load = useCallback(() => {
    setError(null);
    void fetchList();
  }, [fetchList]);

  const confirmDelete = useCallback(
    (item: AssistantConversationSummary) => {
      Alert.alert('Delete conversation?', `"${item.title}" will be removed from your history.`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            try {
              await deleteConversation(item.id);
              setItems((prev) => (prev ?? []).filter((c) => c.id !== item.id));
              if (item.id === currentId) onDeletedCurrent();
            } catch {
              Alert.alert('Could not delete', 'Check your connection and try again.');
            }
          },
        },
      ]);
    },
    [currentId, onDeletedCurrent],
  );

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{ padding: s(16), gap: s(8) }}
      showsVerticalScrollIndicator={false}
    >
      <Pressable
        onPress={onNewChat}
        accessibilityRole="button"
        className="flex-row items-center justify-center rounded-xl bg-ink-accent"
        style={{ paddingVertical: s(12), marginBottom: s(8) }}
      >
        <Text className="font-hestia-primary font-bold text-ink-white" style={{ fontSize: s(15) }}>
          + New conversation
        </Text>
      </Pressable>

      {items === null ? (
        <View style={{ paddingVertical: s(24) }}>
          <ActivityIndicator color={colors.primary.main} />
        </View>
      ) : null}

      {error ? (
        <Pressable onPress={load} accessibilityRole="button">
          <Text
            className="text-center font-hestia-primary text-ink-secondary"
            style={{ fontSize: s(13), paddingVertical: s(8) }}
          >
            {error} Tap to retry.
          </Text>
        </Pressable>
      ) : null}

      {items !== null && items.length === 0 && !error ? (
        <Text
          className="text-center font-hestia-primary text-ink-secondary"
          style={{ fontSize: s(14), lineHeight: s(20), paddingVertical: s(24) }}
        >
          No conversations yet.{'\n'}Your questions and answers are saved here so you can come back to them.
        </Text>
      ) : null}

      {(items ?? []).map((item) => {
        const current = item.id === currentId;
        return (
          <Pressable
            key={item.id}
            onPress={() => onOpen(item.id)}
            onLongPress={() => confirmDelete(item)}
            accessibilityRole="button"
            accessibilityHint="Opens the conversation. Hold to delete it."
            className="flex-row items-center rounded-xl border"
            style={{
              gap: s(10),
              paddingHorizontal: s(14),
              paddingVertical: s(12),
              borderColor: current ? colors.primary.main : colors.border.medium,
              backgroundColor: current ? colors.background.tertiary : colors.background.primary,
            }}
          >
            <Text
              className="flex-1 font-hestia-primary text-ink-primary"
              style={{ fontSize: s(14) }}
              numberOfLines={2}
            >
              {item.title}
            </Text>
            <Text className="font-hestia-primary text-ink-tertiary" style={{ fontSize: s(12) }}>
              {whenLabel(item.updatedAt)}
            </Text>
          </Pressable>
        );
      })}

      {items && items.length > 0 ? (
        <Text
          className="text-center font-hestia-primary text-ink-tertiary"
          style={{ fontSize: s(12), marginTop: s(8) }}
        >
          Hold a conversation to delete it.
        </Text>
      ) : null}
    </ScrollView>
  );
}
