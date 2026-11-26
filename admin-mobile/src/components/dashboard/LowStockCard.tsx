import { StyleSheet, Text, View } from 'react-native';
import type { LowStockRow } from '@/lib/queries';
import { colors, fontWeights, hairlineWidth, layout, radii, spacing, typography } from '@/theme/tokens';
import { Card } from './Card';

interface LowStockCardProps {
  rows: LowStockRow[];
}

/**
 * Low-stock list. The dashboard keeps showing at most eight rows (the rest are
 * on the Inventory screen), and it says so when it truncates instead of
 * silently dropping the tail.
 */
export function LowStockCard({ rows }: LowStockCardProps) {
  const visible = rows.slice(0, layout.lowStockRows);
  const hidden = rows.length - visible.length;

  return (
    <Card testID="dashboard-low-stock">
      <View style={styles.head}>
        <Text role="heading" style={styles.title}>
          Low stock
        </Text>
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{rows.length}</Text>
        </View>
      </View>
      <Text style={styles.caption}>Products at or below their reorder threshold.</Text>

      {visible.length === 0 ? (
        <Text style={styles.empty}>Every product is above its stock threshold.</Text>
      ) : (
        <View style={styles.list} role="list">
          {visible.map((row) => (
            <View key={row.sku} style={styles.row} role="listitem">
              <View style={styles.rowText}>
                <Text style={styles.name} numberOfLines={1}>
                  {row.name}
                </Text>
                <Text style={styles.sku} numberOfLines={1}>
                  {row.sku}
                </Text>
              </View>
              <Text style={styles.quantity}>
                {row.quantity}/{row.low_stock_threshold}
              </Text>
            </View>
          ))}
        </View>
      )}

      {hidden > 0 ? (
        <Text style={styles.more}>
          Showing {visible.length} of {rows.length}. The rest are on the Inventory screen.
        </Text>
      ) : null}
    </Card>
  );
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  title: { fontSize: typography.cardTitle, fontWeight: fontWeights.bold, color: colors.text },
  badge: {
    minWidth: 24,
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
    borderRadius: radii.pill,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
  },
  badgeText: { fontSize: typography.axis, fontWeight: fontWeights.bold, color: colors.accent },
  caption: { fontSize: typography.meta, color: colors.textMuted, marginTop: spacing.xxs },
  list: { marginTop: spacing.sm },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    borderTopWidth: hairlineWidth,
    borderTopColor: colors.hairline,
  },
  rowText: { flexShrink: 1 },
  name: { fontSize: typography.body, color: colors.text, fontWeight: fontWeights.medium },
  sku: { fontSize: typography.axis, color: colors.textMuted },
  quantity: {
    fontSize: typography.body,
    fontWeight: fontWeights.semibold,
    color: colors.text,
    fontVariant: ['tabular-nums'],
  },
  empty: { fontSize: typography.body, color: colors.textMuted, paddingVertical: spacing.sm },
  more: { fontSize: typography.meta, color: colors.textMuted, marginTop: spacing.sm },
});
