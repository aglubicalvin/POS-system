import { Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, fontWeights, layout, radii, spacing, typography } from '@/theme/tokens';

interface PageHeaderProps {
  title: string;
  subtitle?: string;
  /** "Updated 14:03" - data age, shown so the operator knows what they see. */
  updatedLabel?: string;
  /** True below the desktop breakpoint, where the sidebar is a drawer. */
  compact: boolean;
  onOpenMenu: () => void;
}

/**
 * Dashboard heading row. On desktop it is just the title, subtitle and the
 * data-age pill; on compact widths it grows a menu control that opens the
 * navigation drawer, so no destination is hidden behind a gesture.
 */
export function PageHeader({ title, subtitle, updatedLabel, compact, onOpenMenu }: PageHeaderProps) {
  return (
    <View style={styles.header} role="banner">
      <View style={styles.left}>
        {compact ? (
          <Pressable
            onPress={onOpenMenu}
            style={({ pressed }) => [styles.menuButton, pressed && styles.pressed]}
            role="button"
            accessibilityLabel="Open navigation menu"
            accessibilityHint="Opens the dashboard navigation drawer"
            testID="dashboard-menu-button"
          >
            <View style={styles.menuLine} />
            <View style={styles.menuLine} />
            <View style={styles.menuLine} />
          </Pressable>
        ) : null}
        <View style={styles.titleBlock}>
          <Text role="heading" style={styles.title}>
            {title}
          </Text>
          {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
        </View>
      </View>
      {updatedLabel ? (
        <Text style={styles.updated} testID="dashboard-updated">
          {updatedLabel}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    paddingHorizontal: layout.screenPadding,
    paddingTop: spacing.lg,
    paddingBottom: spacing.md,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
    flexWrap: 'wrap',
  },
  left: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, flexShrink: 1 },
  titleBlock: { flexShrink: 1 },
  title: {
    fontSize: typography.pageTitle,
    fontWeight: fontWeights.bold,
    color: colors.text,
  },
  subtitle: {
    marginTop: spacing.xxs,
    fontSize: typography.meta,
    color: colors.textMuted,
  },
  updated: {
    fontSize: typography.meta,
    color: colors.textMuted,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    overflow: 'hidden',
  },
  menuButton: {
    width: layout.navItemHeight,
    height: layout.navItemHeight,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    backgroundColor: colors.surface,
  },
  pressed: { backgroundColor: colors.surfaceMuted },
  menuLine: { width: 18, height: 2, borderRadius: 1, backgroundColor: colors.text },
});
