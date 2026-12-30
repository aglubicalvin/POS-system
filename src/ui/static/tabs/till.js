import { api, askApproval, openFindSale } from '../app.js';

/** With these the till server refuses an entry. It looks first whether it has it already. */
const REFUSED = [400, 403, 409];

/**
 * Asks the till server something, or sends it something to save. Without an answer it may
 * have been saved or not: the error says `unsure`, and the form then asks again until the
 * server has `answered`. `within`: how many milliseconds to wait, for something to read.
 */
export async function ask(path, body, { within } = {}) {
  try {
    return await api(path, {
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      ...(within && { signal: AbortSignal.timeout(within) }),
    });
  } catch (error) {
    if (error.status === undefined) throw Object.assign(new Error('The till server does not answer.'), { unsure: true });
    const answered = REFUSED.includes(error.status) && error.body?.code !== 'device_not_paired';
    throw Object.assign(error, { unsure: error.status >= 500, answered });
  }
}

/** Opens Find sale & refunds at this sale. `closed` runs once, when somebody closes it. */
export function openSale(sale, closed) {
  const dialog = document.getElementById('sale-dialog');
  dialog.addEventListener('close', function onClose() {
    if (dialog.open) return; // Escape while a refund is on its way: the window opened itself again
    dialog.removeEventListener('close', onClose);
    closed();
  });
  openFindSale(sale);
}

/**
 * Asks a manager to approve customer details with their PIN: for the customer with this ID, or
 * null for somebody new. Gives null when somebody pressed Cancel.
 */
export function managerApproval(message, customerId) {
  const dialog = document.getElementById('approval-dialog');
  return new Promise((resolve) => {
    let approvalId = null;
    let asking = false;
    askApproval(message, async (typed) => {
      if (asking) return;
      asking = true;
      try {
        ({ approvalId } = await ask('/api/shop/customers/approve', { ...typed, customerId }));
        dialog.close();
      } catch (error) {
        document.getElementById('approval-error').textContent = error.body?.code === 'approval_rejected' ? 'Manager PIN not accepted.' : error.message;
      } finally {
        asking = false;
      }
    }, 'Customer details');
    dialog.addEventListener('close', () => resolve(approvalId), { once: true });
  });
}
