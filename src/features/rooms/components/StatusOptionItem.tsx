import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Dimensions } from 'react-native';
import { typography } from '@/theme';
import { Icon, type IconName } from '@/components/Icon';

const { width: SCREEN_WIDTH } = Dimensions.get('window');
const DESIGN_WIDTH = 440;
const scaleX = SCREEN_WIDTH / DESIGN_WIDTH;

interface StatusOptionItemProps {
  iconName: IconName;
  /** Glyph height in design px; width follows the glyph's own aspect ratio. */
  glyphHeight: number;
  /** Fill of the circle behind the glyph. */
  circleColor: string;
  /** Tint of the glyph. */
  /** Omit for a two-tone mark. */
  glyphColor?: string;
  label: string;
  onPress: () => void;
  /**
   * Shown dimmed. Still pressable, so the menu can say *why* it is unavailable
   * rather than leave a tap that does nothing.
   */
  disabled?: boolean;
}

/** Figma 2365:49 — every option is a 51.007px circle, label ~10px beneath it. */
const CIRCLE_SIZE = 51.007 * scaleX;
const CIRCLE_TO_LABEL_GAP = 10 * scaleX;
const LABEL_FONT_SIZE = 13 * scaleX;

export default function StatusOptionItem({
  iconName,
  glyphHeight,
  circleColor,
  glyphColor,
  label,
  onPress,
  disabled = false,
}: StatusOptionItemProps) {
  return (
    <TouchableOpacity
      style={[styles.container, disabled && styles.disabled]}
      onPress={onPress}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
    >
      <View style={[styles.iconContainer, { backgroundColor: circleColor }]}>
        <Icon name={iconName} size={glyphHeight * scaleX} color={glyphColor} />
      </View>
      {/* One line always (client, 2026-11-26): shrinks a little rather than wrap. */}
      <Text style={styles.label} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
        {label}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  disabled: {
    opacity: 0.35,
  },
  container: {
    alignItems: 'center',
    justifyContent: 'flex-start',
    width: '25%', // 4 columns: 100% / 4 = 25% each
    marginBottom: 16 * scaleX,
  },
  iconContainer: {
    width: CIRCLE_SIZE,
    height: CIRCLE_SIZE,
    borderRadius: CIRCLE_SIZE / 2,
    marginBottom: CIRCLE_TO_LABEL_GAP,
    justifyContent: 'center',
    alignItems: 'center',
  },
  label: {
    fontFamily: typography.fontFamily.secondary,
    fontSize: LABEL_FONT_SIZE,
    fontWeight: typography.fontWeights.light as any,
    color: '#000000',
    textAlign: 'center',
    lineHeight: 15 * scaleX,
    paddingHorizontal: 2 * scaleX,
  },
});
