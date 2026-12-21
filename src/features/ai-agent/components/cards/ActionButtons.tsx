import React from 'react';

import { View, Text, Pressable } from '@/tw';
import type { AssistantButton } from '../../types';

interface ActionButtonsProps {
  buttons: AssistantButton[];
  /** Disabled while an answer is still streaming: one question at a time. */
  disabled?: boolean;
  onPress: (button: AssistantButton) => void;
  scaleX: number;
}

/**
 * Buttons under an answer, as in the reference: the first filled, the rest
 * outlined. They open a screen or ask a follow-up — never change data.
 */
export default function ActionButtons({ buttons, disabled, onPress, scaleX }: ActionButtonsProps) {
  const s = (n: number) => n * scaleX;
  return (
    <View className="flex-row flex-wrap" style={{ gap: s(10) }}>
      {buttons.map((button, i) => {
        const primary = i === 0;
        return (
          <Pressable
            key={`${button.label}-${i}`}
            onPress={() => onPress(button)}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={button.label}
            className={
              primary
                ? 'items-center justify-center rounded-xl bg-ink-accent'
                : 'items-center justify-center rounded-xl border border-border-light bg-surface-primary'
            }
            style={{
              minWidth: s(110),
              paddingHorizontal: s(18),
              paddingVertical: s(11),
              opacity: disabled ? 0.5 : 1,
            }}
          >
            <Text
              className={
                primary
                  ? 'font-hestia-primary font-bold text-ink-white'
                  : 'font-hestia-primary font-bold text-ink-primary'
              }
              style={{ fontSize: s(14) }}
            >
              {button.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
