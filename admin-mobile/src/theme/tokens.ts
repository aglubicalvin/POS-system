/**
 * Design tokens for the administrator app.
 *
 * DESIGN.md is the source of the values; this file is the single place the
 * components read them from, so a colour or a radius is never hard-coded in a
 * screen again. The three documented colours that the dashboard used to
 * scatter around (#1c2733 text, #5a6a7a muted text, #208AEF accent) live here
 * once and are referenced by name everywhere else.
 *
 * Keep this module free of React Native imports beyond types: the pure view
 * model and the node test suite import the numbers, not the components.
 */

export const colors = {
  /** Screen background (DESIGN.md: canvas / mobile). */
  canvas: '#f7f8fa',
  /** Cards, sidebar, header surfaces. */
  surface: '#ffffff',
  /** Inset surfaces: segmented control track, chart plot area. */
  surfaceMuted: '#f1f4f7',
  /** Primary text and money (DESIGN.md: text). */
  text: '#1c2733',
  /** Secondary and meta text (DESIGN.md: muted text). */
  textMuted: '#5a6a7a',
  /** Card and header separators. */
  border: '#d8dde3',
  /** List row separators. */
  hairline: '#eef1f4',
  /** Navigation and action accent (DESIGN.md: accent). */
  accent: '#208AEF',
  /** Accent tint for the active navigation item and selected segment. */
  accentSoft: '#e8f2fd',
  /** Money-positive / status only (DESIGN.md: positive). */
  positive: '#0a7d33',
  /** Error text and alerts (DESIGN.md: danger / mobile). */
  danger: '#c0392b',
  /** Error banner background and border. */
  dangerSoft: '#fdf0ee',
  dangerBorder: '#f3c9c2',
  /** Drawer backdrop. */
  overlay: 'rgba(0, 0, 0, 0.45)',
} as const;

export const spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export const radii = {
  sm: 8,
  md: 10,
  lg: 12,
  pill: 999,
} as const;

export const typography = {
  pageTitle: 24,
  sectionTitle: 17,
  cardTitle: 15,
  metricValue: 15,
  body: 14,
  meta: 12,
  axis: 11,
  chartValue: 11,
} as const;

export const fontWeights = {
  regular: '400',
  medium: '500',
  semibold: '600',
  bold: '700',
} as const;

export const layout = {
  /** Persistent sidebar width at desktop widths. */
  sidebarWidth: 248,
  /** The dashboard stops stretching past this width on very wide screens. */
  contentMaxWidth: 1120,
  /** Horizontal page padding. */
  screenPadding: 16,
  /** At or above this width the sidebar is persistent; below it, a drawer. */
  desktopBreakpoint: 1024,
  /** At or above this width cards may sit two-up in compact mode. */
  tabletBreakpoint: 720,
  /** Minimum touch target for every navigation control (DESIGN.md §10). */
  navItemHeight: 44,
  /** Mobile drawer width; never wider than the viewport minus a margin. */
  drawerWidth: 300,
  chartHeight: 168,
  chartHeightCompact: 140,
  /** The dashboard keeps showing at most this many low-stock rows. */
  lowStockRows: 8,
} as const;

/** Hairline width, named so "1" is not sprinkled through the stylesheets. */
export const hairlineWidth = 1;
