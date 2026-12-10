import React from 'react';
import { ActivityIndicator, type LayoutChangeEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Pressable, Text, View } from '@/tw';
import { Icon } from '@/components/Icon';
import { typography } from '@/theme';
import { scaleX } from '@/utils/responsive';
import { LOST_AND_FOUND_SCREEN_LAYOUT as S } from '../constants/lostAndFoundScreenLayout';

export type LostAndFoundHeaderProps = {
  onBackPress?: () => void;
  /**
   * The old header pill (node 4372:51). Lost & Found now registers from a
   * floating button over the list (RegisterFab, client 2026-11-28); without
   * this the band has no pill.
   */
  onRegisterPress?: () => void;
  /** Non-blocking refetch — a small spinner beside the title, not an overlay. */
  syncing?: boolean;
  /** Reports the band's measured height so the status popover can clear it. */
  onHeightChange?: (height: number) => void;
};

/**
 * The Lost & Found band — Figma **3128:32**, nodes 3128:119 / 3128:121 /
 * 3128:120.
 *
 * **In the flow, not absolutely positioned.** This was three stacked absolute
 * layers — a container, a background and a "topSection" — each adding
 * `insets.top` to the frame's `top` values by hand. Two things were wrong with
 * that: the frame's y=69 already includes the status bar, so adding a 59pt
 * inset pushed the title to ~122pt; and every element below the header
 * (`LOST_AND_FOUND_TABS.container.top`, `contentPaddingTop: 213`) had to repeat
 * the same addition and stay in step by hand.
 *
 * Now the band pads by `insets.top + safeAreaGap` and everything below it is a
 * sibling in a column, so the gaps the frame specifies are the gaps in the
 * code. On an iPhone 16 Pro this reproduces the frame's 133 exactly; on a device
 * with no inset it is 74 and the content simply sits higher.
 */
export default function LostAndFoundHeader({
  onBackPress,
  onRegisterPress,
  syncing = false,
  onHeightChange,
}: LostAndFoundHeaderProps) {
  const insets = useSafeAreaInsets();

  const handleLayout = (event: LayoutChangeEvent) => {
    onHeightChange?.(event.nativeEvent.layout.height);
  };

  return (
    <View
      className="bg-surface-header"
      onLayout={onHeightChange ? handleLayout : undefined}
      style={{
        paddingTop: insets.top + S.safeAreaGap * scaleX,
        paddingBottom: S.header.bottomGap * scaleX,
        paddingLeft: 27 * scaleX,
        paddingRight: S.header.registerRight * scaleX,
      }}
    >

      <View className="flex-row items-center">
        <Pressable
          onPress={onBackPress}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          {/* Node 3128:123 — 14x28; `action-chevron`'s aspect is exactly 0.5. */}
          <Icon name="action-chevron" size={S.header.backChevron * scaleX} color="#5a759d" />
        </Pressable>

        {/* Chevron ends at x=41, title starts at x=69. */}
        <Text
          className="font-hestia-primary font-bold"
          style={{
            marginLeft: 28 * scaleX,
            fontSize: S.header.titleFontSize * scaleX,
            fontFamily: typography.fontFamily.primary,
            color: '#607aa1',
          }}
        >
          Lost &amp; Found
        </Text>

        {syncing ? (
          <ActivityIndicator
            size="small"
            color="#607aa1"
            style={{ marginLeft: 10 * scaleX }}
          />
        ) : null}

      </View>

      {/* After the row, so it is on top: the row spans the full width and,
          drawn later, took the taps meant for the pill's middle. */}
      {/* Node 4372:51 — out of the row: it is taller than the title and its
          top sits 22 above it (y=47 against y=69). Clamped so a device with
          no inset does not push it off the top. */}
      {onRegisterPress ? (
      <Pressable
        onPress={onRegisterPress}
        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        accessibilityRole="button"
        accessibilityLabel="Register a lost and found item"
        className="absolute items-center justify-center bg-ink-accent"
        style={{
          top: Math.max(4, insets.top + (S.safeAreaGap - S.header.register.liftAboveTitle) * scaleX),
          right: S.header.registerRight * scaleX,
          width: S.header.register.width * scaleX,
          height: S.header.register.height * scaleX,
          borderRadius: S.header.register.radius * scaleX,
        }}
      >
        <Text
          className="font-hestia-primary font-bold"
          style={{
            fontSize: S.header.register.fontSize * scaleX,
            fontFamily: typography.fontFamily.primary,
            color: S.header.register.color,
          }}
        >
          Register
        </Text>
      </Pressable>
      ) : null}
    </View>
  );
}
