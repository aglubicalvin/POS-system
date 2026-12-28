import { el, fill } from '../shared/dom.js';
import { answered } from '../shared/parts.js';
import { activityLogPage } from './activity-log.js';
import { customersPage } from './customers.js';
import { contractsPage, payrollPage } from './office-lists.js';
import { salesHistoryPage } from './sales-history.js';
import { suppliersPage } from './suppliers.js';
import { syncPage } from './sync.js';

/**
 * The till's pages that are drawn here. Suppliers, Sales history and the Activity log are the till's own. The
 * others show the office's data: a copy that the till server fetched, which can only be read here. The
 * server decides who may open which page.
 */
const PAGES = {
  activity: { title: 'Activity log', show: activityLogPage },
  customers: { title: 'Customers', show: customersPage },
  hire: { title: 'Hire purchase', show: contractsPage },
  payroll: { title: 'Payroll deductions', show: payrollPage },
  suppliers: { title: 'Suppliers', show: suppliersPage },
  history: { title: 'Sales history', show: salesHistoryPage },
  sync: { title: 'Sync with the office', show: syncPage },
};

/**
 * Shows a page in `holder`.
 * @param {{ user: { role: string }, isOpen: () => boolean, showSync: (status: object) => void }} till
 *   `isOpen` is false once somebody opened another page or logged out: nothing more is shown then.
 */
export async function openTab(name, holder, { user, isOpen, showSync }) {
  const page = PAGES[name];
  const app = {
    user,
    showSync,
    show(...nodes) {
      if (!isOpen()) return;
      // What was pressed is gone now: whoever uses the keyboard goes on at the top.
      const wasInside = holder.contains(document.activeElement);
      fill(holder, nodes);
      const heading = holder.querySelector('h1');
      heading?.setAttribute('tabindex', '-1');
      if (wasInside) heading?.focus();
    },
    /** What the server says now. */
    async reload(note = '') {
      try {
        await answered(); // what is being saved right now may belong in this list
        const nodes = await page.show(app);
        app.show(nodes, note && el('p', { role: 'status' }, note));
      } catch (error) {
        app.show(el('h1', null, page.title), error.status === 409
          ? el('p', { class: 'till-notice' }, error.message)
          : [el('p', { role: 'alert' }, error.message), el('button', { type: 'button', onclick: () => app.reload() }, 'Try again')]);
      }
    },
  };
  app.show(el('h1', null, page.title), el('p', { class: 'till-muted' }, 'Loading…'));
  await app.reload();
}
