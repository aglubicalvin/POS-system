import { api, askApproval } from '../app.js';

/**
 * Asks the till server something, or sends it something to save. Without an answer it may
 * have been saved or not: the error says `unsure`, and the form then asks again.
 */
export async function ask(path, body) {
  try {
    return await api(path, body && { method: 'POST', body: JSON.stringify(body) });
  } catch (error) {
    if (error.status === undefined) throw Object.assign(new Error('The till server does not answer.'), { unsure: true });
    throw Object.assign(error, { unsure: error.status >= 500 });
  }
}

/** Asks a manager to approve customer details with their PIN. Null when somebody pressed Cancel. */
export function managerApproval(message) {
  const dialog = document.getElementById('approval-dialog');
  return new Promise((resolve) => {
    let approvalId = null;
    let asking = false;
    askApproval(message, async (typed) => {
      if (asking) return;
      asking = true;
      try {
        ({ approvalId } = await ask('/api/shop/customers/approve', typed));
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
