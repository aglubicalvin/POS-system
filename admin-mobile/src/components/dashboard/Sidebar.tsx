import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { NavItem, NavKey } from '@/lib/dashboard-view';
import { colors, fontWeights, hairlineWidth, layout, radii, spacing, typography } from '@/theme/tokens';

/**
 * React Native 0.88's `AriaAttributes` omits `aria-current`, and its native
 * runtime ignores the attribute (native announces the active item through
 * `accessibilityState`). react-native-web 0.21 does forward `aria-current`
 * (see its forwardedProps list), which is where the gap actually bites: without
 * it a screen reader gets no "current page" signal at all.
 *
 * Declaring the shape locally keeps the attribute typed - the value is still
 * constrained to `'page'` - instead of casting a prop object to `any`.
 */
type AriaCurrentPage = { 'aria-current'?: 'page' };

interface SidebarProps {
  activeKey: NavKey | null;
  items: readonly NavItem[];
  onNavigate: (item: NavItem) => void;
  onSignOut: () => void;
  /** Present when the sidebar is inside the mobile drawer. */
  onClose?: () => void;
  /** 'persistent' fills the desktop rail; 'drawer' fills the drawer panel. */
  variant?: 'persistent' | 'drawer';
}

/**
 * The navigation rail: brand, the six sections, and sign-out. Rendered twice -
 * persistently on desktop and inside the drawer on compact widths - so there
 * is exactly one definition of "where can I go".
 */
export function Sidebar({ activeKey, items, onNavigate, onSignOut, onClose, variant = 'persistent' }: SidebarProps) {
  const inDrawer = variant === 'drawer';
  return (
    <View
      style={[styles.root, inDrawer ? styles.rootDrawer : styles.rootPersistent]}
      role="navigation"
      accessibilityLabel="Administrator sections"
      testID="dashboard-sidebar"
    >
      <View style={styles.brandRow}>
        <View style={styles.mark}>
          <Text style={styles.markText}>BS</Text>
        </View>
        <View style={styles.brandText}>
          <Text style={styles.brandName}>Business Store</Text>
          <Text style={styles.brandMeta}>Admin console</Text>
        </View>
        {onClose ? (
          <Pressable
            onPress={onClose}
            style={({ pressed }) => [styles.closeButton, pressed && styles.pressed]}
            role="button"
            accessibilityLabel="Close navigation menu"
            testID="dashboard-drawer-close"
          >
            <Text style={styles.closeGlyph}>X</Text>
          </Pressable>
        ) : null}
      </View>

      <ScrollView style={styles.items} contentContainerStyle={styles.itemsContent}>
        {items.map((item) => {
          const selected = item.key === activeKey;
          // Web: aria-current="page". Native: accessibilityState.selected.
          // Inactive items carry neither, so they never claim to be current.
          const currentPage: AriaCurrentPage = selected ? { 'aria-current': 'page' } : {};
          return (
            <Pressable
              key={item.key}
              {...currentPage}
              onPress={() => onNavigate(item)}
              style={({ pressed }) => [styles.item, selected && styles.itemActive, pressed && styles.pressed]}
              role="link"
              accessibilityLabel={item.label}
              accessibilityHint={item.description}
              accessibilityState={{ selected }}
              testID={`nav-${item.key}`}
            >
              <View style={[styles.activeBar, selected && styles.activeBarVisible]} />
              <Text style={[styles.itemLabel, selected && styles.itemLabelActive]}>{item.label}</Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <View style={styles.footer}>
        <Pressable
          onPress={onSignOut}
          style={({ pressed }) => [styles.signOut, pressed && styles.pressed]}
          role="button"
          accessibilityLabel="Sign out"
          testID="dashboard-sign-out"
        >
          <Text style={styles.signOutLabel}>Sign out</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    backgroundColor: colors.surface,
    paddingVertical: spacing.lg,
    height: '100%',
  },
  rootPersistent: {
    width: layout.sidebarWidth,
    borderRightWidth: hairlineWidth,
    borderRightColor: colors.border,
  },
  rootDrawer: { width: '100%' },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
  },
  mark: {
    width: 36,
    height: 36,
    borderRadius: radii.md,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  markText: { color: colors.surface, fontWeight: fontWeights.bold, fontSize: typography.body },
  brandText: { flexShrink: 1 },
  brandName: { fontSize: typography.cardTitle, fontWeight: fontWeights.bold, color: colors.text },
  brandMeta: { fontSize: typography.meta, color: colors.textMuted },
  items: { flexGrow: 1 },
  itemsContent: { paddingHorizontal: spacing.sm, gap: spacing.xxs, paddingBottom: spacing.lg },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: layout.navItemHeight,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.md,
  },
  itemActive: { backgroundColor: colors.accentSoft },
  pressed: { opacity: 0.7 },
  activeBar: { width: 3, height: 20, borderRadius: 2, backgroundColor: 'transparent' },
  activeBarVisible: { backgroundColor: colors.accent },
  itemLabel: { fontSize: typography.body, color: colors.text },
  // Contrast: accent on the active tint is ~3.1:1, below WCAG AA 4.5:1 for
  // 14 px text. The label uses the primary text colour (~13.4:1 on the tint);
  // the tint, the bar and the weight carry the active state instead of colour.
  itemLabelActive: { color: colors.text, fontWeight: fontWeights.semibold },
  footer: {
    borderTopWidth: hairlineWidth,
    borderTopColor: colors.hairline,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
  },
  signOut: {
    minHeight: layout.navItemHeight,
    justifyContent: 'center',
    borderRadius: radii.md,
  },
  // Same contrast rule as the active label: accent on white is ~3.5:1.
  signOutLabel: { color: colors.text, fontWeight: fontWeights.semibold, fontSize: typography.body },
  closeButton: {
    marginLeft: 'auto',
    // Same 44 px minimum as every other control (DESIGN.md §10).
    width: layout.navItemHeight,
    height: layout.navItemHeight,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceMuted,
  },
  closeGlyph: { fontSize: typography.body, fontWeight: fontWeights.bold, color: colors.textMuted },
});
