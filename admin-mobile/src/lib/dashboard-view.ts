/**
 * Pure view model for the administrator dashboard.
 *
 * Everything here is plain data and arithmetic so it can be unit-tested in
 * node (the suite runs without React Native, see vitest.config.ts) and so the
 * components stay dumb: they render what this module returns.
 *
 * The charts are built ONLY from the daily rolls that the dashboard already
 * fetches (`dashboard_sales_daily`, 90 days, one row per day). No figure is
 * invented: a bucket with no row is reported as "no sales", not as zero-filled
 * history that looks like real trading.
 */
import { formatPeso, isoWeekDates, toLocalDateString, type DailyRoll, type SalesWindow } from './summary';
import { layout, spacing } from '../theme/tokens';
// Type-only: erased at build time, so this module stays importable from the
// node test suite while NAV_ITEMS still uses the router's real Href type.
import type { Href } from 'expo-router';

export type DashboardPeriod = 'today' | 'week' | 'month';

export interface PeriodOption {
  key: DashboardPeriod;
  label: string;
  /** What the chart shows for this period, in the operator's words. */
  caption: string;
}

export const PERIOD_OPTIONS: readonly PeriodOption[] = [
  { key: 'today', label: 'Today', caption: 'Last 7 days, by day' },
  { key: 'week', label: 'This week', caption: 'This ISO week (Mon-Sun), by day' },
  { key: 'month', label: 'This month', caption: 'This month, by week' },
] as const;

export interface SeriesPoint {
  /** Stable key: the ISO day, or the bucket range for month view. */
  key: string;
  /** Short axis label (Mon, Tue, ... or 1-7, 8-14, ...). */
  label: string;
  revenue: number;
  salesCount: number;
  /** True when at least one daily roll exists for this bucket. */
  hasData: boolean;
}

export type SeriesMetric = 'revenue' | 'sales';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function dateFromIsoDay(day: string): Date {
  const [y, m, d] = day.split('-').map((part) => Number.parseInt(part, 10));
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

function mergeRoll(a: DailyRoll, b: DailyRoll): DailyRoll {
  // The view is one row per day, but summing defensively means a duplicate row
  // can never silently overwrite the other and understate revenue.
  return {
    day: a.day,
    sales_count: a.sales_count + b.sales_count,
    revenue: a.revenue + b.revenue,
    discounts: a.discounts + b.discounts,
    tax: a.tax + b.tax,
    refunds_total: a.refunds_total + b.refunds_total,
    gross_profit: a.gross_profit + b.gross_profit,
  };
}

function indexByDay(daily: DailyRoll[]): Map<string, DailyRoll> {
  const byDay = new Map<string, DailyRoll>();
  for (const roll of daily) {
    const existing = byDay.get(roll.day);
    byDay.set(roll.day, existing ? mergeRoll(existing, roll) : roll);
  }
  return byDay;
}

function dayPoint(byDay: Map<string, DailyRoll>, day: string): SeriesPoint {
  const roll = byDay.get(day);
  return {
    key: day,
    label: WEEKDAYS[dateFromIsoDay(day).getDay()],
    revenue: roll?.revenue ?? 0,
    salesCount: roll?.sales_count ?? 0,
    hasData: roll !== undefined,
  };
}

/**
 * Builds the chart series for a period.
 *
 * - today: the last seven days ending today, so a single-day window is not a
 *   meaningless one-bar chart.
 * - week: the seven days of the current ISO week.
 * - month: calendar weeks (1-7, 8-14, ...) because 31 daily bars are unreadable
 *   on a phone.
 */
export function buildSeries(daily: DailyRoll[], today: Date, period: DashboardPeriod): SeriesPoint[] {
  const byDay = indexByDay(daily);

  if (period === 'today') {
    const points: SeriesPoint[] = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      const cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
      points.push(dayPoint(byDay, toLocalDateString(cursor)));
    }
    return points;
  }

  if (period === 'week') {
    return isoWeekDates(today).map((day) => dayPoint(byDay, day));
  }

  // Month: bucket the calendar month into 7-day spans. The last span may be
  // short (e.g. 29-31) and is labelled with its real bounds.
  const year = today.getFullYear();
  const month = today.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const points: SeriesPoint[] = [];
  for (let start = 1; start <= daysInMonth; start += 7) {
    const end = Math.min(start + 6, daysInMonth);
    let revenue = 0;
    let salesCount = 0;
    let hasData = false;
    for (let dayOfMonth = start; dayOfMonth <= end; dayOfMonth += 1) {
      const roll = byDay.get(toLocalDateString(new Date(year, month, dayOfMonth)));
      if (roll) {
        hasData = true;
        revenue += roll.revenue;
        salesCount += roll.sales_count;
      }
    }
    points.push({
      key: `${toLocalDateString(new Date(year, month, start))}..${toLocalDateString(new Date(year, month, end))}`,
      label: `${start}-${end}`,
      revenue,
      salesCount,
      hasData,
    });
  }
  return points;
}

export interface SeriesStats {
  /** Sum of the metric across the period. */
  total: number;
  /** Highest bucket, or null when the period has no rows at all. */
  peak: SeriesPoint | null;
  /** Mean per bucket that actually has data (0 when there is none). */
  average: number;
  hasData: boolean;
  bucketsWithData: number;
}

export function seriesStats(points: SeriesPoint[], metric: SeriesMetric): SeriesStats {
  const valueOf = (point: SeriesPoint) => (metric === 'revenue' ? point.revenue : point.salesCount);
  let total = 0;
  let bucketsWithData = 0;
  let peak: SeriesPoint | null = null;

  for (const point of points) {
    total += valueOf(point);
    if (point.hasData) bucketsWithData += 1;
    if (peak === null || valueOf(point) > valueOf(peak)) peak = point;
  }

  return {
    total,
    peak: bucketsWithData > 0 ? peak : null,
    average: bucketsWithData > 0 ? total / bucketsWithData : 0,
    hasData: bucketsWithData > 0,
    bucketsWithData,
  };
}

/** Compact money for an axis label: GHS 120, GHS 1.2k, GHS 18.4k. */
export function formatChartMoney(pesewas: number): string {
  const cedis = Math.abs(pesewas) / 100;
  const sign = pesewas < 0 ? '-' : '';
  if (cedis >= 1000) return `${sign}GHS ${(cedis / 1000).toFixed(1)}k`;
  return `${sign}GHS ${Math.round(cedis)}`;
}

/**
 * Headline label for a chart's total.
 *
 * A chart that sums seven days must not be labelled with a bare "Total" next to
 * a "Today" metric card: the two numbers differ, and a reader can take the
 * seven-day figure for today's revenue. Naming the interval in the label is the
 * fix - the arithmetic is untouched.
 */
export function chartTotalLabel(period: DashboardPeriod): string {
  return period === 'month' ? 'Month total' : '7-day total';
}

/**
 * One sentence per chart, used as the accessibility label AND rendered as the
 * visible caption, so the numbers are available to sighted and non-sighted
 * operators alike rather than colour-coded in a bar.
 */
export function describeSeries(points: SeriesPoint[], metric: SeriesMetric, caption: string): string {
  const stats = seriesStats(points, metric);
  if (!stats.hasData) return `${caption}: no sales recorded in this period.`;

  const unit = metric === 'revenue' ? 'revenue' : 'sales';
  const format = metric === 'revenue' ? formatChartMoney : (value: number) => `${value}`;
  const peak = stats.peak;
  const peakText = peak ? ` Peak ${format(metric === 'revenue' ? peak.revenue : peak.salesCount)} on ${peak.label}.` : '';
  const totalText = metric === 'revenue' ? formatChartMoney(stats.total) : `${stats.total}`;
  return `${caption}: total ${unit} ${totalText} across ${stats.bucketsWithData} of ${points.length} periods.${peakText}`;
}

/**
 * Short visible caption under a chart: total, peak and coverage, on one line.
 * The longer accessibility sentence is `describeSeries`.
 */
export function describeSeriesShort(points: SeriesPoint[], metric: SeriesMetric): string {
  const stats = seriesStats(points, metric);
  if (!stats.hasData) return 'No sales recorded in this period.';
  const format = metric === 'revenue' ? formatChartMoney : (value: number) => `${value}`;
  const peakValue = stats.peak ? (metric === 'revenue' ? stats.peak.revenue : stats.peak.salesCount) : 0;
  const noun = metric === 'revenue' ? 'Total' : 'Sales';
  return `${noun} ${format(stats.total)} - peak ${format(peakValue)} on ${stats.peak?.label ?? '-'} - ${
    stats.bucketsWithData
  } of ${points.length} periods with sales`;
}

export interface MetricDisplay {
  key: string;
  label: string;
  value: string;
}

/**
 * The six metrics every reporting window shows, in the documented order.
 * Money is integer pesewas formatted as GHS; sales is a count.
 */
export function windowMetrics(window: SalesWindow | null): MetricDisplay[] {
  if (!window) return [];
  return [
    { key: 'revenue', label: 'Revenue', value: formatPeso(window.revenue) },
    { key: 'grossProfit', label: 'Gross profit', value: formatPeso(window.grossProfit) },
    { key: 'discounts', label: 'Discounts', value: formatPeso(window.discounts) },
    { key: 'tax', label: 'Tax', value: formatPeso(window.tax) },
    { key: 'refunds', label: 'Refunds', value: formatPeso(window.refundsTotal) },
    { key: 'sales', label: 'Sales', value: `${window.salesCount}` },
  ];
}

export type NavKey = 'dashboard' | 'products' | 'customers' | 'hire-purchase' | 'inventory' | 'pos';

/**
 * The string form of Expo Router's `Href`. Every destination here is a path
 * string, so narrowing to the string branch keeps `NAV_ITEMS` assignable to
 * `router.push()` without the cast that previously hid a typo from the
 * compiler.
 */
export type NavHref = Extract<Href, string>;

export interface NavItem {
  key: NavKey;
  label: string;
  href: NavHref;
  description: string;
}

/**
 * Every destination the administrator app exposes from the shell. The list is
 * data, not markup, so a test can prove that all of them are rendered and
 * reachable in both the sidebar and the mobile drawer.
 */
export const NAV_ITEMS: readonly NavItem[] = [
  { key: 'dashboard', label: 'Dashboard', href: '/(admin)/dashboard', description: 'Revenue, profit and low stock' },
  { key: 'products', label: 'Products', href: '/(admin)/products', description: 'Catalog, prices and media' },
  { key: 'customers', label: 'Customers', href: '/(admin)/customers', description: 'Customer records and payroll' },
  { key: 'hire-purchase', label: 'Hire purchase', href: '/(admin)/hire-purchase', description: 'Contracts and installments' },
  { key: 'inventory', label: 'Inventory', href: '/(admin)/inventory', description: 'Stock levels and value' },
  { key: 'pos', label: 'POS preview', href: '/(admin)/pos', description: 'Read-only preview of the till' },
] as const;

/**
 * Maps an Expo Router pathname to the navigation item that should look active.
 * Group segments ("(admin)") are not part of the URL, but tolerate them anyway
 * because the value differs between platforms and router versions.
 */
export function activeNavKey(pathname: string | null | undefined): NavKey | null {
  if (!pathname) return null;
  const clean = pathname.split('?')[0].split('#')[0];
  const segments = clean.split('/').filter((segment) => segment.length > 0 && !segment.startsWith('('));
  const last = segments.at(-1) ?? 'dashboard';
  const match = NAV_ITEMS.find((item) => item.key === last);
  return match?.key ?? null;
}

export interface DashboardLayout {
  mode: 'desktop' | 'compact';
  sidebarVisible: boolean;
  /** Max width of the content column; keeps cards from stretching on 4K. */
  contentMaxWidth: number;
  windowColumns: 1 | 2 | 3;
  chartColumns: 1 | 2;
  gutter: number;
  chartHeight: number;
  drawerWidth: number;
}

/**
 * Responsive decisions, kept out of the components so the breakpoints are
 * testable: a persistent sidebar and three-up cards at desktop, a drawer and a
 * single column on a phone, two-up cards on a tablet.
 */
export function resolveLayout(width: number): DashboardLayout {
  const isDesktop = width >= layout.desktopBreakpoint;
  const isTablet = width >= layout.tabletBreakpoint;
  return {
    mode: isDesktop ? 'desktop' : 'compact',
    sidebarVisible: isDesktop,
    contentMaxWidth: layout.contentMaxWidth,
    windowColumns: isDesktop ? 3 : isTablet ? 2 : 1,
    chartColumns: isDesktop ? 2 : 1,
    gutter: isDesktop ? spacing.lg : spacing.md,
    chartHeight: isDesktop ? layout.chartHeight : layout.chartHeightCompact,
    drawerWidth: Math.max(220, Math.min(layout.drawerWidth, width - 48)),
  };
}

/**
 * Width available to the dashboard content column for a viewport: the viewport
 * minus the persistent sidebar and the page padding, capped at the documented
 * maximum so cards do not stretch across a 4K monitor.
 */
export function contentWidthFor(viewportWidth: number, resolved: DashboardLayout): number {
  const available = viewportWidth - (resolved.sidebarVisible ? layout.sidebarWidth : 0) - layout.screenPadding * 2;
  return Math.max(0, Math.min(available, resolved.contentMaxWidth));
}

/** Pixel width of one grid cell, so cards align instead of relying on flex luck. */
export function columnWidth(containerWidth: number, columns: number, gutter: number): number {
  if (columns <= 1) return Math.max(0, containerWidth);
  return Math.max(0, Math.floor((containerWidth - gutter * (columns - 1)) / columns));
}
