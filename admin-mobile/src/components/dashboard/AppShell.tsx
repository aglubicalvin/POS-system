import { useState, type ReactNode } from 'react';
import { Modal, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { NAV_ITEMS, resolveLayout, type NavItem, type NavKey } from '@/lib/dashboard-view';
import { colors, hairlineWidth } from '@/theme/tokens';
import { Sidebar } from './Sidebar';

interface AppShellProps {
  activeKey: NavKey | null;
  onNavigate: (item: NavItem) => void;
  onSignOut: () => void;
  /** Receives the menu opener so the page header can host the mobile control. */
  header: (helpers: { compact: boolean; openMenu: () => void }) => ReactNode;
  children: ReactNode;
}

/**
 * The administrative shell: a persistent rail on desktop, a drawer on compact
 * widths. The drawer is a real modal (backdrop closes it, Escape/back closes
 * it, a close button closes it) so it can never trap the page behind it, and
 * both presentations render the same Sidebar with the same destinations.
 */
export function AppShell({ activeKey, onNavigate, onSignOut, header, children }: AppShellProps) {
  const { width } = useWindowDimensions();
  const resolved = resolveLayout(width);
  const [menuOpen, setMenuOpen] = useState(false);

  const closeMenu = () => setMenuOpen(false);
  const handleNavigate = (item: NavItem) => {
    // Close first: on a phone the drawer would otherwise stay over the screen
    // the operator just navigated to.
    setMenuOpen(false);
    onNavigate(item);
  };

  return (
    <View style={styles.root} testID="dashboard-shell">
      {resolved.sidebarVisible ? (
        <Sidebar activeKey={activeKey} items={NAV_ITEMS} onNavigate={handleNavigate} onSignOut={onSignOut} />
      ) : null}

      <View style={styles.main}>
        {header({ compact: !resolved.sidebarVisible, openMenu: () => setMenuOpen(true) })}
        <View style={styles.body}>{children}</View>
      </View>

      {!resolved.sidebarVisible ? (
        <Modal visible={menuOpen} transparent animationType="fade" onRequestClose={closeMenu}>
          <View style={styles.overlay}>
            <Pressable
              style={styles.backdrop}
              onPress={closeMenu}
              role="button"
              accessibilityLabel="Close navigation menu"
            />
            <View style={[styles.drawer, { width: resolved.drawerWidth }]} accessibilityViewIsModal>
              <Sidebar
                variant="drawer"
                activeKey={activeKey}
                items={NAV_ITEMS}
                onNavigate={handleNavigate}
                onSignOut={onSignOut}
                onClose={closeMenu}
              />
            </View>
          </View>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, flexDirection: 'row', backgroundColor: colors.canvas },
  main: { flex: 1, minWidth: 0 },
  body: { flex: 1 },
  overlay: { flex: 1, flexDirection: 'row', backgroundColor: colors.overlay },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  drawer: {
    height: '100%',
    backgroundColor: colors.surface,
    borderRightWidth: hairlineWidth,
    borderRightColor: colors.border,
  },
});
