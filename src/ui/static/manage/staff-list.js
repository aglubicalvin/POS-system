import { el, fill } from '../shared/dom.js';
import { ask as sure, field, formDialog, input } from '../shared/parts.js';
import { ask } from '../tabs/till.js';
import { row, rowButton } from './rows.js';

const ROLES = { cashier: 'Cashier', manager: 'Manager', admin: 'Admin' };

/**
 * Everybody who works at the tills, for admins: turn somebody off who has left, turn them
 * on again, or give them a new PIN.
 * @param {{ holder: HTMLElement, myId: () => string, act: (work: () => Promise<any>, done: (result: any) => string) => Promise<void>, changed: () => unknown }} options
 *   `act` runs something and says how it ended; `changed`: the names on the login page are others now
 * @returns {{ show: () => Promise<void> }}
 */
export function staffList({ holder, myId, act, changed }) {
  async function show() {
    const { staff } = await ask('/api/staff');
    fill(holder, staff.map((person) => {
      const { fullName: name, isActive, userId } = person;
      const mine = userId === myId();
      return row({
        name,
        about: [ROLES[person.role], mine && 'you', !isActive && 'turned off, can\'t log in'].filter(Boolean).join(', '),
        off: !isActive,
        buttons: [
          isActive && rowButton('New PIN', name, () => newPin(person, mine)),
          !mine && rowButton(isActive ? 'Turn off' : 'Turn on', name, () => turn(person)),
        ],
      });
    }));
  }

  async function turn({ userId, fullName, isActive }) {
    if (isActive && !(await sure({
      title: `Turn off ${fullName}?`,
      lines: ['They are logged out at once and their PIN stops working on every till. Their sales stay as they are, and you can turn them on again.'],
      button: 'Turn off',
    }))) return;
    await act(() => ask('/api/staff', { userId, isActive: !isActive }), async () => {
      await afterwards();
      return isActive ? `${fullName} is turned off and can't log in any more.` : `${fullName} can log in again, with the same PIN.`;
    });
  }

  function newPin({ userId, fullName }, mine) {
    const pin = input('password', { inputmode: 'numeric', autocomplete: 'new-password', maxlength: 8 });
    formDialog({ reload: (note) => act(afterwards, () => note) }, {
      title: `New PIN for ${fullName}`,
      lines: [mine ? 'Your other logins end. Here you stay logged in.' : 'Their old PIN stops working, and they are logged out on every till.'],
      fields: el('div', { class: 'office-fields' }, field('New PIN', pin, '4 to 8 digits')),
      button: 'Save the PIN',
      read: () => {
        if (!/^\d{4,8}$/.test(pin.value)) throw new Error('A PIN has 4 to 8 digits.');
        return { userId, pin: pin.value };
      },
      save: (_, details) => ask('/api/staff', details),
      saved: () => `${fullName} has a new PIN.`,
    });
  }

  // Not a reason to say that nothing was saved: the change is made by now.
  const afterwards = () => Promise.allSettled([show(), changed()]);

  return { show };
}
