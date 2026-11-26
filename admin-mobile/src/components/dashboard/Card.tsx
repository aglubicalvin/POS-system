import type { PropsWithChildren } from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { colors, hairlineWidth, radii, spacing } from '@/theme/tokens';

/**
 * The one card surface the dashboard uses. White on the canvas, 1 px border
 * and 12 px radius per DESIGN.md §4 - no shadows, so the page stays flat and
 * the numbers stay the loudest thing on screen.
 */
export function Card({
  children,
  style,
  testID,
}: PropsWithChildren<{ style?: StyleProp<ViewStyle>; testID?: string }>) {
  return (
    <View style={[styles.card, style]} testID={testID}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: hairlineWidth,
    borderColor: colors.border,
    padding: spacing.lg,
  },
});
