/** Types for side-menu.js, so the TypeScript tests can import it. */
export type Role = 'cashier' | 'manager' | 'admin';
export interface MenuItem {
  key: string;
  label: string;
  short?: string;
  icon: string;
  roles: Role[];
  page?: string;
  button?: string;
  manage?: string;
  target?: string;
  badge?: string;
}
export interface MenuSection {
  id: string;
  title: string | null;
  items: MenuItem[];
  shown: MenuItem[];
  hiddenCount: number;
  open: boolean;
}
export interface MenuState {
  folded: boolean;
  closed: Record<string, boolean>;
  more: Record<string, boolean>;
}
export declare const SECTIONS: { id: string; title: string | null; items: MenuItem[] }[];
export declare function menuFor(role: Role, state: Partial<MenuState>): MenuSection[];
export declare function readMenuState(raw: string | null): MenuState;
export declare function initials(name: string): string;
export declare function mountMenu(doc: unknown, options: { menuButton: unknown; details: unknown; onUser: (user: unknown) => void }): void;
