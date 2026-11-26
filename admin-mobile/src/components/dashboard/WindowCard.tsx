import { StyleSheet, Text, View } from 'react-native';
import { windowMetrics } from '@/lib/dashboard-view';
import type { SalesWindow } from '@/lib/summary';
import { colors, fontWeights, hairlineWidth, spacing, typography } from '@/theme/tokens';
import { Card } from './Card';

interface WindowCardProps {
  title: string;
  /** What the window covers, e.g. "Calendar day" or "Monday to Sunday". */
  caption: string;
  window: SalesWindow | null;
  testID?: string;
}

/**
 * One reporting window (today / this week / this month) with all six metrics
 * the dashboard has always shown. Revenue leads; the rest follow in the
 * documented order. A window with no rows says so instead of showing zeros
 * that look like real trading.
 */
export function WindowCard({ title, caption, window, testID }: WindowCardProps) {
  const metrics = windowMetrics(window);
  return (
    <Card style={styles.card} testID={testID}>
      <Text role="heading" style={styles.title}>
        {title}
      </Text>
      <Text style={styles.caption}>{caption}</Text>
      {metrics.length === 0 ? (
        <Text style={styles.empty}>No sales recorded in this window.</Text>
      ) : (
        <View style={styles.metrics}>
          {metrics.map((metric, index) => (
            <View key={metric.key} style={[styles.row, index > 0 && styles.rowDivider]}>
              <Text style={styles.label}>{metric.label}</Text>
              <Text style={[styles.value, index === 0 && styles.leadValue]}>{metric.value}</Text>
            </View>
          ))}
        </View>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.xxs },
  title: { fontSize: typography.cardTitle, fontWeight: fontWeights.bold, color: colors.text },
  caption: { fontSize: typography.meta, color: colors.textMuted, marginBottom: spacing.sm },
  metrics: { gap: 0 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
  },
  rowDivider: { borderTopWidth: hairlineWidth, borderTopColor: colors.hairline },
  label: { fontSize: typography.meta, color: colors.textMuted },
  value: {
    fontSize: typography.metricValue,
    fontWeight: fontWeights.semibold,
    color: colors.text,
    fontVariant: ['tabular-nums'],
  },
  leadValue: { fontSize: typography.sectionTitle },
  empty: { fontSize: typography.body, color: colors.textMuted, paddingVertical: spacing.sm },
});
