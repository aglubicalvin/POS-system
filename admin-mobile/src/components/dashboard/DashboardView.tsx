import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import {
  PERIOD_OPTIONS,
  buildSeries,
  chartTotalLabel,
  columnWidth,
  contentWidthFor,
  resolveLayout,
  type DashboardPeriod,
  type NavItem,
  type NavKey,
} from '@/lib/dashboard-view';
import type { DashboardData } from '@/lib/queries';
import type { SalesWindow } from '@/lib/summary';
import { colors, fontWeights, layout, radii, spacing, typography } from '@/theme/tokens';
import { AppShell } from './AppShell';
import { BarChart } from './BarChart';
import { LowStockCard } from './LowStockCard';
import { PageHeader } from './PageHeader';
import { PeriodSelector } from './PeriodSelector';
import { WindowCard } from './WindowCard';

export interface DashboardViewProps {
  data: DashboardData | null;
  error: string | null;
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  period: DashboardPeriod;
  onPeriodChange: (period: DashboardPeriod) => void;
  activeKey: NavKey | null;
  onNavigate: (item: NavItem) => void;
  onSignOut: () => void;
  /** Injectable clock so rendered evidence is reproducible. */
  today?: Date;
}

/**
 * The whole dashboard surface: shell, heading, three reporting windows, the
 * trend charts and low stock. It owns no data fetching - the route passes the
 * already-loaded DashboardData - which keeps it renderable outside the auth
 * gate for layout review.
 *
 * Everything the dashboard showed before is still here: today/week/month with
 * six metrics each, GHS formatting, the updated timestamp, eight low-stock
 * rows, pull-to-refresh, and the loading/empty/error states.
 */
export function DashboardView({
  data,
  error,
  loading,
  refreshing,
  onRefresh,
  period,
  onPeriodChange,
  activeKey,
  onNavigate,
  onSignOut,
  today = new Date(),
}: DashboardViewProps) {
  const { width } = useWindowDimensions();
  const resolved = resolveLayout(width);
  const contentWidth = contentWidthFor(width, resolved);
  const windowWidth = columnWidth(contentWidth, resolved.windowColumns, resolved.gutter);
  const chartWidth = columnWidth(contentWidth, resolved.chartColumns, resolved.gutter);

  const summary = data?.summary ?? null;
  const series = summary ? buildSeries(summary.daily, today, period) : [];
  const periodCaption = PERIOD_OPTIONS.find((option) => option.key === period)?.caption ?? '';
  const totalLabel = chartTotalLabel(period);
  const updatedLabel = data ? `Updated ${new Date(data.refetchedAt).toLocaleTimeString()}` : undefined;

  const windows: { key: string; title: string; caption: string; window: SalesWindow | null }[] = [
    { key: 'today', title: 'Today', caption: 'Calendar day', window: summary?.today ?? null },
    { key: 'week', title: 'This week', caption: 'Monday to Sunday', window: summary?.thisWeek ?? null },
    { key: 'month', title: 'This month', caption: 'Month to date', window: summary?.thisMonth ?? null },
  ];

  return (
    <AppShell
      activeKey={activeKey}
      onNavigate={onNavigate}
      onSignOut={onSignOut}
      header={({ compact, openMenu }) => (
        <PageHeader
          title="Business overview"
          subtitle="Revenue, profit and stock at a glance"
          updatedLabel={updatedLabel}
          compact={compact}
          onOpenMenu={openMenu}
        />
      )}
    >
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <View style={[styles.content, { maxWidth: resolved.contentMaxWidth }]}>
          {error ? (
            <View style={styles.errorBanner} role="alert">
              <Text style={styles.errorText}>{error}</Text>
              <Text style={styles.errorHint}>Pull down to try again.</Text>
            </View>
          ) : null}

          {loading && !summary ? (
            <View style={styles.loading} testID="dashboard-loading">
              <ActivityIndicator size="large" />
              <Text style={styles.loadingText}>Loading dashboard...</Text>
            </View>
          ) : null}

          {summary ? (
            <>
              <View style={[styles.grid, { gap: resolved.gutter }]} testID="dashboard-windows">
                {windows.map((entry) => (
                  <View key={entry.key} style={{ width: windowWidth }}>
                    <WindowCard
                      title={entry.title}
                      caption={entry.caption}
                      window={entry.window}
                      testID={`window-${entry.key}`}
                    />
                  </View>
                ))}
              </View>

              <View style={styles.sectionHead}>
                <View style={styles.sectionHeadText}>
                  <Text role="heading" style={styles.sectionTitle}>
                    Trends
                  </Text>
                  <Text style={styles.sectionCaption}>{periodCaption}</Text>
                </View>
                <PeriodSelector value={period} onChange={onPeriodChange} />
              </View>

              <View style={[styles.grid, { gap: resolved.gutter }]} testID="dashboard-charts">
                <View style={{ width: chartWidth }}>
                  <BarChart
                    title="Revenue trend"
                    caption={periodCaption}
                    totalLabel={totalLabel}
                    points={series}
                    metric="revenue"
                    height={resolved.chartHeight}
                    testID="chart-revenue"
                  />
                </View>
                <View style={{ width: chartWidth }}>
                  <BarChart
                    title="Sales activity"
                    caption={periodCaption}
                    totalLabel={totalLabel}
                    points={series}
                    metric="sales"
                    height={resolved.chartHeight}
                    testID="chart-sales"
                  />
                </View>
              </View>

              <LowStockCard rows={data?.lowStock ?? []} />
            </>
          ) : null}

          {!summary && !loading && !error ? (
            <Text style={styles.empty}>No dashboard data yet. Pull down to refresh.</Text>
          ) : null}
        </View>
      </ScrollView>
    </AppShell>
  );
}

const styles = StyleSheet.create({
  scroll: { flex: 1, backgroundColor: colors.canvas },
  scrollContent: { paddingHorizontal: layout.screenPadding, paddingBottom: spacing.xxl },
  content: { width: '100%', alignSelf: 'center', paddingTop: spacing.lg, gap: spacing.lg },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
    flexWrap: 'wrap',
    marginTop: spacing.sm,
  },
  sectionHeadText: { flexShrink: 1 },
  sectionTitle: { fontSize: typography.sectionTitle, fontWeight: fontWeights.bold, color: colors.text },
  sectionCaption: { fontSize: typography.meta, color: colors.textMuted },
  errorBanner: {
    backgroundColor: colors.dangerSoft,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
    padding: spacing.md,
    gap: spacing.xxs,
  },
  errorText: { color: colors.danger, fontSize: typography.body, fontWeight: fontWeights.medium },
  errorHint: { color: colors.textMuted, fontSize: typography.meta },
  loading: { alignItems: 'center', gap: spacing.md, paddingVertical: spacing.xxl },
  loadingText: { color: colors.textMuted, fontSize: typography.body },
  empty: { color: colors.textMuted, fontSize: typography.body },
});
