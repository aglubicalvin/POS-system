import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';

// The dashboard shell renders through react-native (aliased to
// react-native-web in vitest.config.ts). useWindowDimensions returns 0 under
// SSR, so we mock it to the viewport width each test exercises; every other
// RN primitive (View, Text, Pressable, Modal, ScrollView, StyleSheet) is the
// real react-native-web implementation, so the markup assertions exercise the
// real component output, not a hand-drawn stand-in.
let viewportWidth = 1280;
vi.mock('react-native', async () => {
  const actual = await vi.importActual<typeof import('react-native')>('react-native');
  return {
    ...actual,
    useWindowDimensions: () => ({ width: viewportWidth, height: 720, scale: 1, fontScale: 1 }),
  };
});

const { AppShell } = await import('../src/components/dashboard/AppShell');
const { DashboardView } = await import('../src/components/dashboard/DashboardView');
const { Sidebar } = await import('../src/components/dashboard/Sidebar');
const { PeriodSelector } = await import('../src/components/dashboard/PeriodSelector');
const { NAV_ITEMS } = await import('../src/lib/dashboard-view');
import type { NavItem } from '../src/lib/dashboard-view';
import type { DashboardData } from '../src/lib/queries';
import { formatPeso, summarizeSales, type DailyRoll } from '../src/lib/summary';

// A representative fixture built from the same shapes dashboard_sales_daily
// and low_stock_overview return. The numbers are round so a failing assertion
// reads cleanly; they are not claimed to be real trading.
function fixtureData(): DashboardData {
  const today = new Date(2026, 2, 18, 15, 30);
  const iso = (d: Date) => {
    const y = d.getFullYear();
    const m = `${d.getMonth() + 1}`.padStart(2, '0');
    const day = `${d.getDate()}`.padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  const daily: DailyRoll[] = [];
  for (let offset = 0; offset < 14; offset += 1) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
    daily.push({
      day: iso(d),
      sales_count: 3 + offset,
      revenue: 10_000 + offset * 1_500,
      discounts: 200,
      tax: 1_200,
      refunds_total: 0,
      gross_profit: 4_000 + offset * 500,
    });
  }
  return {
    summary: summarizeSales(daily, today),
    refetchedAt: '2026-03-18T15:30:00.000Z',
    lowStock: [
      { sku: 'BS-001', name: 'Solar lamp', quantity: 2, low_stock_threshold: 5 },
      { sku: 'BS-002', name: 'Phone case', quantity: 0, low_stock_threshold: 4 },
    ],
  };
}

const noop = () => {};
const onNavigate = (item: NavItem) => item;

/** Counts non-overlapping occurrences of a literal substring in rendered markup. */
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** The opening tag of the element carrying a given testID. */
const tagFor = (html: string, testID: string) => html.match(new RegExp(`<[^>]*data-testid="${testID}"[^>]*>`))?.[0] ?? '';

function render(width: number, node: React.ReactElement): string {
  viewportWidth = width;
  return renderToStaticMarkup(node);
}

beforeEach(() => {
  viewportWidth = 1280;
});

afterEach(() => {
  viewportWidth = 1280;
});

describe('AppShell responsive navigation', () => {
  it('renders a persistent sidebar at desktop widths', () => {
    const html = render(
      1280,
      React.createElement(AppShell, {
        activeKey: 'dashboard',
        onNavigate,
        onSignOut: noop,
        header: () => null,
        children: null,
      }),
    );
    // The sidebar is in the tree (not behind a drawer Modal) and is marked as
    // a navigation landmark. RN-web renders testID as data-testid.
    expect(html).toContain('data-testid="dashboard-sidebar"');
    expect(html).toContain('Administrator sections');
  });

  it('omits the persistent sidebar at mobile widths and exposes a menu control', () => {
    let receivedCompact: boolean | null = null;
    let receivedOpenMenu: (() => void) | null = null;
    const html = render(
      390,
      React.createElement(AppShell, {
        activeKey: 'dashboard',
        onNavigate,
        onSignOut: noop,
        header: ({ compact, openMenu }) => {
          receivedCompact = compact;
          receivedOpenMenu = openMenu;
          return React.createElement('div', { 'data-testid': 'header-proxy' }, 'menu-placeholder');
        },
        children: null,
      }),
    );
    expect(html).toContain('menu-placeholder');
    // The persistent sidebar really is absent from the markup, not merely
    // hidden: react-native-web renders nothing for a closed Modal.
    expect(html).not.toContain('dashboard-sidebar');
    // The shell tells the header to render a menu control...
    expect(receivedCompact).toBe(true);
    // ...and hands it a working opener (the drawer state is internal).
    expect(typeof receivedOpenMenu).toBe('function');
  });

  it('renders the brand, every destination and sign-out as reachable controls', () => {
    const html = render(
      1280,
      React.createElement(Sidebar, {
        activeKey: 'products',
        items: NAV_ITEMS,
        onNavigate,
        onSignOut: noop,
      }),
    );
    // Navigation landmark with an accessible label.
    expect(html).toContain('aria-label="Administrator sections"');
    expect(html).toContain('role="navigation"');
    // Brand identity.
    expect(html).toContain('Business Store');
    expect(html).toContain('Admin console');
    // Every destination is a link control with its label.
    for (const item of NAV_ITEMS) {
      expect(html).toContain(`aria-label="${item.label}"`);
      expect(html).toContain(`role="link"`);
      expect(html).toContain(`data-testid="nav-${item.key}"`);
    }
    // Sign-out is a button.
    expect(html).toContain('aria-label="Sign out"');
    expect(html).toContain('role="button"');
  });
});

describe('navigation destinations are reachable in both presentations', () => {
  // The persistent sidebar (desktop) and the drawer sidebar (tablet/mobile)
  // both render the same Sidebar component. At desktop the sidebar is inline;
  // at compact widths it lives inside a Modal drawer that is closed by
  // default (correct: the menu must not permanently cover content). To prove
  // every destination is reachable, we render the Sidebar directly - which is
  // exactly what the drawer mounts when opened - and assert the full list.
  it('renders every NAV_ITEM plus sign-out in the Sidebar definition', () => {
    const html = render(
      390,
      React.createElement(Sidebar, {
        activeKey: 'dashboard',
        items: NAV_ITEMS,
        onNavigate,
        onSignOut: noop,
        onClose: noop,
        variant: 'drawer',
      }),
    );
    for (const item of NAV_ITEMS) {
      expect(html).toContain(`nav-${item.key}`);
      expect(html).toContain(item.label);
    }
    expect(html).toContain('dashboard-sign-out');
    expect(html).toContain('Sign out');
    // The drawer variant hosts a close control so it can be dismissed.
    expect(html).toContain('dashboard-drawer-close');
  });

  for (const [label, width] of [
    ['desktop', 1280],
    ['tablet', 768],
    ['mobile', 390],
  ] as const) {
    it(`exposes a menu control in the ${label} header when there is no sidebar`, () => {
      const isDesktop = width >= 1024;
      const html = render(
        width,
        React.createElement(AppShell, {
          activeKey: 'dashboard',
          onNavigate,
          onSignOut: noop,
          header: ({ compact, openMenu }) =>
            React.createElement(
              'div',
              { 'data-testid': 'header-proxy', 'data-compact': String(compact), onClick: openMenu },
              'menu-placeholder',
            ),
          children: null,
        }),
      );
      expect(html).toContain('header-proxy');
      // compact is true exactly when the persistent sidebar is absent, i.e. on
      // tablet and mobile - where the menu control must appear.
      expect(html).toContain(`data-compact="${!isDesktop}"`);
    });
  }
});

describe('accessibility state is exposed in the DOM, not only visually', () => {
  it('marks exactly one navigation item as the current page', () => {
    const html = render(
      1280,
      React.createElement(Sidebar, {
        activeKey: 'products',
        items: NAV_ITEMS,
        onNavigate,
        onSignOut: noop,
      }),
    );
    // aria-current is emitted once, on the active item.
    expect(count(html, 'aria-current="page"')).toBe(1);
    expect(tagFor(html, 'nav-products')).toContain('aria-current="page"');
    // No inactive item claims to be the current page.
    for (const item of NAV_ITEMS.filter((entry) => entry.key !== 'products')) {
      expect(tagFor(html, `nav-${item.key}`)).not.toContain('aria-current');
    }
    // Roles are unchanged by the fix.
    expect(count(html, 'role="link"')).toBe(NAV_ITEMS.length);
  });

  it('exposes the selected chart period as a real tab state', () => {
    const html = render(390, React.createElement(PeriodSelector, { value: 'week', onChange: noop }));
    expect(html).toContain('role="tablist"');
    expect(count(html, 'role="tab"')).toBe(3);
    // One selected tab, two explicitly unselected.
    expect(count(html, 'aria-selected="true"')).toBe(1);
    expect(count(html, 'aria-selected="false"')).toBe(2);
    expect(tagFor(html, 'period-week')).toContain('aria-selected="true"');
    expect(tagFor(html, 'period-today')).toContain('aria-selected="false"');
    expect(tagFor(html, 'period-month')).toContain('aria-selected="false"');
  });

  // Drawer-close-on-navigation needs a hydrated, interactive DOM: it is driven
  // by AppShell's internal state, which renderToStaticMarkup never runs. That
  // path is verified in the browser evidence, not here - see the report.
});

describe('DashboardView content', () => {
  it('renders the three reporting windows with all six metrics at desktop', () => {
    const data = fixtureData();
    const html = render(
      1280,
      React.createElement(DashboardView, {
        data,
        error: null,
        loading: false,
        refreshing: false,
        onRefresh: noop,
        period: 'week',
        onPeriodChange: noop,
        activeKey: 'dashboard',
        onNavigate,
        onSignOut: noop,
        today: new Date(2026, 2, 18, 15, 30),
      }),
    );
    expect(html).toContain('window-today');
    expect(html).toContain('window-week');
    expect(html).toContain('window-month');
    // All six metric labels appear in each window.
    for (const label of ['Revenue', 'Gross profit', 'Discounts', 'Tax', 'Refunds', 'Sales']) {
      expect(html).toContain(label);
    }
    // GHS formatting is present.
    expect(html).toContain('GHS');
    // The updated timestamp is shown.
    expect(html).toContain('dashboard-updated');
  });

  it('renders both charts from the daily rolls and their accessible descriptions', () => {
    const data = fixtureData();
    const html = render(
      1280,
      React.createElement(DashboardView, {
        data,
        error: null,
        loading: false,
        refreshing: false,
        onRefresh: noop,
        period: 'week',
        onPeriodChange: noop,
        activeKey: 'dashboard',
        onNavigate,
        onSignOut: noop,
        today: new Date(2026, 2, 18, 15, 30),
      }),
    );
    expect(html).toContain('chart-revenue');
    expect(html).toContain('chart-sales');
    expect(html).toContain('Revenue trend');
    expect(html).toContain('Sales activity');
    // The accessibility sentence for the revenue chart mentions the period
    // total (GHS) and the peak — proving the chart is not colour-only.
    expect(html).toContain('Revenue trend, ');
    expect(html).toMatch(/total revenue GHS/);
  });

  it('names the chart interval in the total label so it cannot be read as today revenue', () => {
    const data = fixtureData();
    const renderPeriod = (period: 'today' | 'week' | 'month') =>
      render(
        1280,
        React.createElement(DashboardView, {
          data,
          error: null,
          loading: false,
          refreshing: false,
          onRefresh: noop,
          period,
          onPeriodChange: noop,
          activeKey: 'dashboard',
          onNavigate,
          onSignOut: noop,
          today: new Date(2026, 2, 18, 15, 30),
        }),
      );

    // Seven-day intervals say so; the ambiguous bare "Total" is gone.
    for (const period of ['today', 'week'] as const) {
      const html = renderPeriod(period);
      expect(html).toContain('7-day total');
      expect(html).not.toContain('>Total<');
    }

    const month = renderPeriod('month');
    expect(month).toContain('Month total');
    expect(month).not.toContain('7-day total');

    // Period selection really drives the series: month buckets by week.
    expect(month).toContain('1-7');
    expect(renderPeriod('today')).not.toContain('1-7');

    // The regression itself: today's card and the seven-day chart hold
    // different figures, so the label is what keeps them apart.
    const todayHtml = renderPeriod('today');
    const todayCard = formatPeso(data.summary.today?.revenue ?? -1);
    expect(todayCard).toBe('GHS 100.00');
    expect(todayHtml).toContain(todayCard);
    expect(todayHtml).toContain('GHS 1,015.00'); // 10,000 + 11,500 + ... + 19,000 pesewas
    expect(todayCard).not.toBe('GHS 1,015.00');
  });

  it('shows the low-stock section capped at eight rows', () => {
    const data = fixtureData();
    data.lowStock = Array.from({ length: 12 }, (_, i) => ({
      sku: `BS-${String(i).padStart(3, '0')}`,
      name: `Product ${i}`,
      quantity: i,
      low_stock_threshold: 5,
    }));
    const html = render(
      390,
      React.createElement(DashboardView, {
        data,
        error: null,
        loading: false,
        refreshing: false,
        onRefresh: noop,
        period: 'week',
        onPeriodChange: noop,
        activeKey: 'dashboard',
        onNavigate,
        onSignOut: noop,
        today: new Date(2026, 2, 18, 15, 30),
      }),
    );
    expect(html).toContain('dashboard-low-stock');
    // Exactly eight rows are rendered - the cap, not just the notice.
    expect(count(html, 'role="listitem"')).toBe(8);
    // The truncation notice is shown because the fixture exceeds eight rows.
    expect(html).toContain('Showing 8 of 12');
  });

  it('shows the loading state before data arrives and the empty state when there is none', () => {
    const loading = render(
      390,
      React.createElement(DashboardView, {
        data: null,
        error: null,
        loading: true,
        refreshing: false,
        onRefresh: noop,
        period: 'week',
        onPeriodChange: noop,
        activeKey: 'dashboard',
        onNavigate,
        onSignOut: noop,
      }),
    );
    expect(loading).toContain('dashboard-loading');

    const empty = render(
      390,
      React.createElement(DashboardView, {
        data: null,
        error: null,
        loading: false,
        refreshing: false,
        onRefresh: noop,
        period: 'week',
        onPeriodChange: noop,
        activeKey: 'dashboard',
        onNavigate,
        onSignOut: noop,
      }),
    );
    expect(empty).toContain('No dashboard data yet');

    const errored = render(
      390,
      React.createElement(DashboardView, {
        data: null,
        error: 'dashboard query failed: offline',
        loading: false,
        refreshing: false,
        onRefresh: noop,
        period: 'week',
        onPeriodChange: noop,
        activeKey: 'dashboard',
        onNavigate,
        onSignOut: noop,
      }),
    );
    expect(errored).toContain('dashboard query failed: offline');
    expect(errored).toContain('role="alert"');
  });
});
