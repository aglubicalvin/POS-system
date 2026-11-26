import { StyleSheet, Text, View, type DimensionValue } from 'react-native';
import {
  describeSeries,
  describeSeriesShort,
  seriesStats,
  type SeriesMetric,
  type SeriesPoint,
} from '@/lib/dashboard-view';
import { formatPeso } from '@/lib/summary';
import { colors, fontWeights, radii, spacing, typography } from '@/theme/tokens';
import { Card } from './Card';

interface BarChartProps {
  title: string;
  /** What the x axis covers, e.g. "Last 7 days, by day". */
  caption: string;
  /** Headline label for the total, naming the interval (e.g. "7-day total"). */
  totalLabel: string;
  points: SeriesPoint[];
  metric: SeriesMetric;
  height: number;
  testID?: string;
}

/**
 * A plain-View bar chart: no charting dependency, works on native and web, and
 * every bar is a real daily roll from dashboard_sales_daily.
 *
 * Accessibility: the plot carries one sentence describing totals and the peak
 * (role="img" + label), and the same numbers are printed underneath as a
 * caption, so the chart is never colour-only information.
 */
export function BarChart({ title, caption, totalLabel, points, metric, height, testID }: BarChartProps) {
  const stats = seriesStats(points, metric);
  const valueOf = (point: SeriesPoint) => (metric === 'revenue' ? point.revenue : point.salesCount);
  const max = Math.max(1, ...points.map(valueOf));
  const description = describeSeries(points, metric, `${title}, ${caption}`);

  return (
    <Card style={styles.card} testID={testID}>
      <View style={styles.head}>
        <View style={styles.headText}>
          <Text role="heading" style={styles.title}>
            {title}
          </Text>
          <Text style={styles.caption}>{caption}</Text>
        </View>
        <View style={styles.totalBlock}>
          <Text style={styles.totalLabel}>{totalLabel}</Text>
          <Text style={styles.totalValue}>
            {metric === 'revenue' ? formatPeso(stats.total) : `${stats.total}`}
          </Text>
        </View>
      </View>

      {stats.hasData ? (
        <View
          style={[styles.plot, { height }]}
          role="img"
          accessibilityLabel={description}
          testID={testID ? `${testID}-plot` : undefined}
        >
          {points.map((point) => {
            const value = valueOf(point);
            const ratio = value / max;
            const barHeight = `${Math.max(value > 0 ? 6 : 2, ratio * 100)}%` as DimensionValue;
            return (
              <View key={point.key} style={styles.slot}>
                <View style={styles.barTrack}>
                  <View
                    style={[
                      styles.bar,
                      { height: barHeight, backgroundColor: value > 0 ? colors.accent : colors.border },
                    ]}
                  />
                </View>
                <Text style={styles.axisLabel} numberOfLines={1}>
                  {point.label}
                </Text>
              </View>
            );
          })}
        </View>
      ) : (
        <Text style={styles.empty}>No sales recorded in this period.</Text>
      )}

      <Text style={styles.summary}>{describeSeriesShort(points, metric)}</Text>
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { gap: spacing.sm },
  head: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: spacing.sm },
  headText: { flexShrink: 1 },
  title: { fontSize: typography.cardTitle, fontWeight: fontWeights.bold, color: colors.text },
  caption: { fontSize: typography.meta, color: colors.textMuted },
  totalBlock: { alignItems: 'flex-end' },
  totalLabel: { fontSize: typography.axis, color: colors.textMuted, textTransform: 'uppercase' },
  totalValue: {
    fontSize: typography.sectionTitle,
    fontWeight: fontWeights.bold,
    color: colors.text,
    fontVariant: ['tabular-nums'],
  },
  plot: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: spacing.xs,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.md,
    paddingBottom: spacing.xs,
  },
  slot: { flex: 1, height: '100%', justifyContent: 'flex-end' },
  barTrack: { flex: 1, justifyContent: 'flex-end' },
  bar: { width: '100%', borderTopLeftRadius: radii.sm / 2, borderTopRightRadius: radii.sm / 2 },
  axisLabel: {
    marginTop: spacing.xs,
    fontSize: typography.axis,
    color: colors.textMuted,
    textAlign: 'center',
  },
  empty: { fontSize: typography.body, color: colors.textMuted, paddingVertical: spacing.lg },
  summary: { fontSize: typography.meta, color: colors.textMuted },
});
