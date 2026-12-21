import React from 'react';
import { ActivityIndicator } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';

import { View, Text, Pressable } from '@/tw';
import { Avatar } from '@/components/ui/Avatar';
import { Icon } from '@/components/Icon';
import { colors } from '@/theme';
import type { AssistantChatMessage } from '../hooks/useAssistant';
import type { AssistantButton, AssistantReaction } from '../types';
import ReportCard from './cards/ReportCard';
import ChecklistCard from './cards/ChecklistCard';
import ActionButtons from './cards/ActionButtons';

/** Shown as the assistant's name on every answer. */
export const ASSISTANT_NAME = 'Hestia Assistant';

interface AssistantMessageRowProps {
  message: AssistantChatMessage;
  /** The signed-in person, for their own messages. */
  me: { name: string; avatar?: string | null };
  scaleX: number;
  /** An answer is streaming: buttons wait until it is done. */
  busy: boolean;
  /** Offered on the failed turn only. */
  onRetry: () => void;
  onButton: (button: AssistantButton) => void;
  onReact: (messageId: string, reaction: AssistantReaction) => void;
}

const AVATAR = 40;

function timeLabel(at: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(at));
  } catch {
    return '';
  }
}

/**
 * One message of the conversation, laid out as a team chat: avatar, name and
 * time, then the words — and for an answer, its cards, buttons and 👍 / 👎.
 *
 * Both sides read the same way, top to bottom down the left, because an
 * answer can now be a chart and a checklist; a right-aligned bubble cannot
 * hold that, and one layout for both makes the conversation easy to scan.
 */
export default function AssistantMessageRow({
  message,
  me,
  scaleX,
  busy,
  onRetry,
  onButton,
  onReact,
}: AssistantMessageRowProps) {
  const s = (n: number) => n * scaleX;
  const isUser = message.role === 'user';
  const isEmpty = message.content.length === 0 && message.cards.length === 0;

  return (
    <View className="flex-row" style={{ gap: s(12) }}>
      {isUser ? (
        <Avatar uri={me.avatar} name={me.name} size={s(AVATAR)} />
      ) : (
        <AssistantAvatar size={s(AVATAR)} />
      )}

      <View style={{ flex: 1, gap: s(6) }}>
        <View className="flex-row items-baseline" style={{ gap: s(8) }}>
          <Text
            className="font-hestia-primary font-bold text-ink-primary"
            style={{ fontSize: s(16) }}
            numberOfLines={1}
          >
            {isUser ? me.name : ASSISTANT_NAME}
          </Text>
          <Text className="font-hestia-primary text-ink-tertiary" style={{ fontSize: s(12) }}>
            {timeLabel(message.createdAt)}
          </Text>
        </View>

        {/*
          Nothing has arrived yet. A bare spinner would say "working" without
          saying on what, so the lookup in progress is named when there is one.
        */}
        {!isUser && isEmpty && message.streaming ? (
          <View className="flex-row items-center" style={{ gap: s(8) }}>
            <ActivityIndicator size="small" color={colors.primary.main} />
            <Text className="font-hestia-primary text-ink-secondary" style={{ fontSize: s(13) }}>
              {message.status ? `${message.status}…` : 'Thinking…'}
            </Text>
          </View>
        ) : null}

        {message.content.length > 0 ? (
          <Text
            className="font-hestia-primary text-ink-primary"
            style={{ fontSize: s(15), lineHeight: s(22) }}
            selectable
          >
            {message.content.trim()}
            {/*
              A caret while the text is still arriving. Without it a reply that
              pauses mid-sentence — which a lookup does — looks finished.
            */}
            {message.streaming ? (
              <Text className="text-ink-accent" style={{ fontSize: s(15) }}>
                {' ▌'}
              </Text>
            ) : null}
          </Text>
        ) : null}

        {/* A lookup after the text started: still say what it is doing. */}
        {!isUser && !isEmpty && message.streaming && message.status ? (
          <View className="flex-row items-center" style={{ gap: s(8) }}>
            <ActivityIndicator size="small" color={colors.primary.main} />
            <Text className="font-hestia-primary text-ink-secondary" style={{ fontSize: s(13) }}>
              {message.status}…
            </Text>
          </View>
        ) : null}

        {message.cards.map((card, i) => {
          const key = `${card.kind}-${i}`;
          if (card.kind === 'report') {
            return (
              <View key={key} style={{ marginTop: s(4) }}>
                <ReportCard title={card.title} figures={card.figures} chart={card.chart} scaleX={scaleX} />
              </View>
            );
          }
          if (card.kind === 'checklist') {
            return (
              <View key={key} style={{ marginTop: s(4) }}>
                <ChecklistCard title={card.title} items={card.items} scaleX={scaleX} />
              </View>
            );
          }
          return (
            <View key={key} style={{ marginTop: s(4) }}>
              <ActionButtons buttons={card.buttons} disabled={busy} onPress={onButton} scaleX={scaleX} />
            </View>
          );
        })}

        {message.error ? (
          <View
            className="flex-row items-center rounded-lg bg-surface-secondary"
            style={{ gap: s(10), paddingHorizontal: s(12), paddingVertical: s(10) }}
          >
            <Text
              className="flex-1 font-hestia-primary text-ink-secondary"
              style={{ fontSize: s(13), lineHeight: s(18) }}
            >
              {message.error}
            </Text>
            <Pressable onPress={onRetry} accessibilityRole="button" accessibilityLabel="Try again" hitSlop={10}>
              <Text className="font-hestia-primary font-bold text-ink-accent" style={{ fontSize: s(13) }}>
                Retry
              </Text>
            </Pressable>
          </View>
        ) : null}

        {!isUser && message.savedId && !message.streaming ? (
          <View className="flex-row" style={{ gap: s(8), marginTop: s(4) }}>
            {(
              [
                ['up', '👍', 'Helpful'],
                ['down', '👎', 'Not helpful'],
              ] as const
            ).map(([reaction, emoji, label]) => {
              const chosen = message.reaction === reaction;
              return (
                <Pressable
                  key={reaction}
                  onPress={() => onReact(message.savedId!, reaction)}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected: chosen }}
                  className="flex-row items-center rounded-full"
                  style={{
                    gap: s(4),
                    paddingHorizontal: s(10),
                    paddingVertical: s(4),
                    backgroundColor: chosen ? colors.background.header : colors.background.activity,
                    borderWidth: 1,
                    borderColor: chosen ? colors.primary.main : 'transparent',
                  }}
                >
                  <Text style={{ fontSize: s(15) }}>{emoji}</Text>
                  {chosen ? (
                    <Text className="font-hestia-primary text-ink-secondary" style={{ fontSize: s(13) }}>
                      1
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** The assistant's picture: its mark on a tile in the panel's pink→blue gradient. */
function AssistantAvatar({ size }: { size: number }) {
  return (
    <LinearGradient
      colors={[colors.border.aiPanelStart, colors.border.aiPanelEnd]}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.26,
        padding: 1.5,
      }}
    >
      <View
        className="flex-1 items-center justify-center bg-surface-primary"
        style={{ borderRadius: size * 0.26 - 1.5 }}
      >
        <Icon name="ai-assistant-mark" size={size * 0.68} />
      </View>
    </LinearGradient>
  );
}
