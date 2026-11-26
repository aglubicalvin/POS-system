import { describe, expect, it } from 'vitest';
import {
  NAV_ITEMS,
  PERIOD_OPTIONS,
  activeNavKey,
  buildSeries,
  chartTotalLabel,
  columnWidth,
  contentWidthFor,
  describeSeries,
  describeSeriesShort,
  formatChartMoney,
  resolveLayout,
  seriesStats,
  windowMetrics,
  type DashboardPeriod,
} from '../src/lib/dashboard-view';
import type { DailyRoll } from '../src/lib/summary';

// Wednesday, 2026-03-18 - the same anchor the summary suite uses.
const TODAY = new Date(2026, 2, 18, 15, 30);

function roll(day: string, over: Partial<DailyRoll> = {}): DailyRoll {
  return {
    day,
    sales_count: 1,
    revenue: 10_000,
    discounts: 0,
    tax: 0,
    refunds_total: 0,
    gross_profit: 4_000,
    ...over,
  };
}

describe('buildSeries', () => {
  it('shows the last seven days for the "today" period, newest last', () => {
    const series = buildSeries([roll('2026-03-18')], TODAY, 'today');
    expect(series).toHaveLength(7);
    expect(series.map((point) => point.key)).toEqual([
      '2026-03-12',
      '2026-03-13',
      '2026-03-14',
      '2026-03-15',
      '2026-03-16',
      '2026-03-17',
      '2026-03-18',
    ]);
    expect(series.at(-1)).toMatchObject({ label: 'Wed', revenue: 10_000, hasData: true });
    // A day with no roll is reported as "no data", not as invented zero history.
    expect(series[0]).toMatchObject({ revenue: 0, salesCount: 0, hasData: false });
  });

  it('shows the current ISO week Monday to Sunday for the "week" period', () => {
    const series = buildSeries(
      [roll('2026-03-16', { revenue: 1_000, sales_count: 2 }), roll('2026-03-22', { revenue: 2_000, sales_count: 3 })],
      TODAY,
      'week',
    );
    expect(series.map((point) => point.label)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(series[0]).toMatchObject({ revenue: 1_000, salesCount: 2, hasData: true });
    expect(series[6]).toMatchObject({ revenue: 2_000, salesCount: 3, hasData: true });
    expect(series[1]).toMatchObject({ hasData: false });
  });

  it('buckets the month into calendar weeks and labels the short final week', () => {
    const series = buildSeries(
      [roll('2026-03-02', { revenue: 500 }), roll('2026-03-10', { revenue: 700 }), roll('2026-03-31', { revenue: 900 })],
      TODAY,
      'month',
    );
    expect(series.map((point) => point.label)).toEqual(['1-7', '8-14', '15-21', '22-28', '29-31']);
    expect(series[0].revenue).toBe(500);
    expect(series[1].revenue).toBe(700);
    expect(series[4].revenue).toBe(900);
    expect(series[4].key).toBe('2026-03-29..2026-03-31');
    expect(series[2].hasData).toBe(false);
  });

  it('sums duplicate rows for the same day instead of overwriting one', () => {
    const series = buildSeries([roll('2026-03-18', { revenue: 1_000, sales_count: 1 }), roll('2026-03-18', { revenue: 2_000, sales_count: 2 })], TODAY, 'today');
    expect(series.at(-1)).toMatchObject({ revenue: 3_000, salesCount: 3 });
  });

  it('returns an empty-data series for a period with no rows', () => {
    const series = buildSeries([], TODAY, 'month');
    expect(series.every((point) => point.hasData === false)).toBe(true);
    expect(seriesStats(series, 'revenue')).toMatchObject({ total: 0, hasData: false, peak: null, average: 0 });
  });
});

describe('seriesStats and descriptions', () => {
  const series = buildSeries(
    [
      roll('2026-03-16', { revenue: 1_000, sales_count: 1 }),
      roll('2026-03-17', { revenue: 3_000, sales_count: 4 }),
    ],
    TODAY,
    'week',
  );

  it('computes total, peak and coverage over buckets that have data', () => {
    expect(seriesStats(series, 'revenue')).toEqual({
      total: 4_000,
      peak: expect.objectContaining({ label: 'Tue', revenue: 3_000 }),
      average: 2_000,
      hasData: true,
      bucketsWithData: 2,
    });
    expect(seriesStats(series, 'sales')).toMatchObject({ total: 5, bucketsWithData: 2 });
  });

  it('describes the chart for screen readers and for the visible caption', () => {
    const long = describeSeries(series, 'revenue', 'Revenue trend, this ISO week');
    expect(long).toContain('Revenue trend, this ISO week');
    expect(long).toContain('GHS 40');
    expect(long).toContain('Peak GHS 30 on Tue');
    expect(long).toContain('2 of 7');

    const short = describeSeriesShort(series, 'sales');
    expect(short).toBe('Sales 5 - peak 4 on Tue - 2 of 7 periods with sales');
  });

  it('says so plainly when there is nothing to draw', () => {
    const empty = buildSeries([], TODAY, 'week');
    expect(describeSeriesShort(empty, 'revenue')).toBe('No sales recorded in this period.');
    expect(describeSeries(empty, 'revenue', 'Revenue trend')).toContain('no sales recorded in this period');
  });
});

describe('formatChartMoney', () => {
  it('keeps small amounts exact and abbreviates thousands', () => {
    expect(formatChartMoney(0)).toBe('GHS 0');
    expect(formatChartMoney(12_345)).toBe('GHS 123');
    expect(formatChartMoney(1_234_500)).toBe('GHS 12.3k');
    expect(formatChartMoney(-1_234_500)).toBe('-GHS 12.3k');
  });
});

describe('chartTotalLabel', () => {
  it('names a seven-day interval instead of a bare total', () => {
    // Both the trailing 7-day window and the ISO week span seven days.
    expect(chartTotalLabel('today')).toBe('7-day total');
    expect(chartTotalLabel('week')).toBe('7-day total');
  });

  it('names the month interval separately', () => {
    expect(chartTotalLabel('month')).toBe('Month total');
    expect(chartTotalLabel('month')).not.toContain('7-day');
  });
});

describe('windowMetrics', () => {
  it('keeps all six metrics, in order, with GHS money and a sales count', () => {
    const metrics = windowMetrics({
      salesCount: 12,
      revenue: 123_456,
      discounts: 500,
      tax: 1_000,
      refundsTotal: 250,
      grossProfit: 45_000,
    });
    expect(metrics.map((metric) => metric.label)).toEqual([
      'Revenue',
      'Gross profit',
      'Discounts',
      'Tax',
      'Refunds',
      'Sales',
    ]);
    expect(metrics[0].value).toBe('GHS 1,234.56');
    expect(metrics[5].value).toBe('12');
  });

  it('returns nothing for a window with no sales', () => {
    expect(windowMetrics(null)).toEqual([]);
  });
});

describe('navigation model', () => {
  it('exposes every required destination exactly once', () => {
    expect(NAV_ITEMS.map((item) => item.label)).toEqual([
      'Dashboard',
      'Products',
      'Customers',
      'Hire purchase',
      'Inventory',
      'POS preview',
    ]);
    expect(new Set(NAV_ITEMS.map((item) => item.key)).size).toBe(NAV_ITEMS.length);
    for (const item of NAV_ITEMS) {
      expect(item.href.startsWith('/(admin)/')).toBe(true);
      expect(item.description.length).toBeGreaterThan(0);
    }
  });

  it('resolves the active item from the router pathname', () => {
    expect(activeNavKey('/dashboard')).toBe('dashboard');
    expect(activeNavKey('/(admin)/products')).toBe('products');
    expect(activeNavKey('/hire-purchase')).toBe('hire-purchase');
    expect(activeNavKey('/pos?tab=1')).toBe('pos');
    expect(activeNavKey('/')).toBe('dashboard');
    expect(activeNavKey('/unknown')).toBeNull();
    expect(activeNavKey(null)).toBeNull();
  });
});

describe('responsive layout', () => {
  it('uses a persistent sidebar and three-up cards on a 1280 desktop', () => {
    const resolved = resolveLayout(1280);
    expect(resolved).toMatchObject({
      mode: 'desktop',
      sidebarVisible: true,
      windowColumns: 3,
      chartColumns: 2,
    });
  });

  it('keeps the drawer but goes two-up on a 768 tablet', () => {
    const resolved = resolveLayout(768);
    expect(resolved).toMatchObject({ mode: 'compact', sidebarVisible: false, windowColumns: 2, chartColumns: 1 });
  });

  it('collapses to one column on a 390 phone and keeps the drawer inside the viewport', () => {
    const resolved = resolveLayout(390);
    expect(resolved).toMatchObject({ mode: 'compact', windowColumns: 1, chartColumns: 1 });
    expect(resolved.drawerWidth).toBe(300);
    expect(resolveLayout(240).drawerWidth).toBe(220);
  });

  it('caps the content width instead of stretching across a wide screen', () => {
    expect(contentWidthFor(1280, resolveLayout(1280))).toBe(1000);
    expect(contentWidthFor(1600, resolveLayout(1600))).toBe(1120);
    expect(contentWidthFor(768, resolveLayout(768))).toBe(736);
    expect(contentWidthFor(390, resolveLayout(390))).toBe(358);
  });

  it('divides the content width into equal cells minus the gutters', () => {
    expect(columnWidth(1000, 3, 16)).toBe(322);
    expect(columnWidth(1000, 2, 16)).toBe(492);
    expect(columnWidth(358, 1, 12)).toBe(358);
    expect(columnWidth(0, 3, 16)).toBe(0);
  });
});

describe('period options', () => {
  it('keeps today, this week and this month with a chart caption each', () => {
    expect(PERIOD_OPTIONS.map((option) => option.key)).toEqual<DashboardPeriod[]>(['today', 'week', 'month']);
    expect(PERIOD_OPTIONS.every((option) => option.caption.length > 0)).toBe(true);
  });
});
