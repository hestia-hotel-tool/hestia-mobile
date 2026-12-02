import React from 'react';
import { Platform, Pressable, StyleSheet, Text } from 'react-native';
import { Icon } from '@/components/Icon';
import { typography } from '@/theme';
import { scaleX } from '@/utils/responsive';

/**
 * Register, floating over the list on the right (client, 2026-11-28: the
 * header pill was too big and rose into the status bar — "maybe we can put the
 * register button as a floating button on the right side of the items").
 *
 * Where Chat's floating + sits (CHAT_LIST.fab: 36 from the right, just above
 * the tab bar), as a labelled pill: it is this screen's main action, so it
 * says what it does.
 */
export const REGISTER_FAB = {
  height: 54,
  right: 20,
  /** Above the 152 tab bar, with a gap. */
  bottom: 172,
} as const;

/** What the list leaves free under its last card so the button never covers it. */
export const REGISTER_FAB_CLEARANCE = REGISTER_FAB.bottom + REGISTER_FAB.height + 12;

export function RegisterFab({ onPress }: { onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="Register a lost and found item"
      hitSlop={6}
      style={({ pressed }) => [styles.fab, pressed && styles.pressed]}
    >
      <Icon name="action-plus" size={16 * scaleX} color="#ffffff" />
      <Text style={styles.label}>Register</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  fab: {
    position: 'absolute',
    right: REGISTER_FAB.right * scaleX,
    bottom: REGISTER_FAB.bottom * scaleX,
    height: REGISTER_FAB.height * scaleX,
    borderRadius: (REGISTER_FAB.height / 2) * scaleX,
    paddingHorizontal: 22 * scaleX,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8 * scaleX,
    backgroundColor: '#5a759d',
    zIndex: 20,
    ...Platform.select({
      ios: {
        shadowColor: 'rgba(90, 117, 157, 0.5)',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 1,
        shadowRadius: 10,
      },
      android: { elevation: 6 },
      default: {},
    }),
  },
  pressed: { opacity: 0.85 },
  label: {
    fontSize: 17 * scaleX,
    fontFamily: typography.fontFamily.primary,
    fontWeight: '700',
    color: '#ffffff',
  },
});

export default RegisterFab;
