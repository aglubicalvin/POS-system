import { el, timeText } from '../shared/dom.js';
import { moneyLong } from '../shared/money.js';
import { ask, field, input, openDialog, saveForm, table } from '../shared/parts.js';
import { parsePercent, percent } from './rate.js';

/** For admins: the interest rate of new contracts, and which till servers are connected. */
export async function settingsPage(app) {
  const [[rate], shops] = await Promise.all([
    app.connection.read('hp_settings', { select: 'monthly_rate_bp,updated_at', order: 'updated_at' }),
    app.connection.call('admin_shop_keys'),
  ]);
  return [el('h1', null, 'Settings'), rateSection(app, rate), shopsSection(app, shops)];
}

function rateSection(app, rate) {
  const typed = input('text', { inputmode: 'decimal', placeholder: '2.5', value: rate ? rate.monthly_rate_bp / 100 : '' });
  return el('section', { class: 'office-card' },
    el('h2', null, 'Hire purchase interest'),
    el('p', null, rate
      ? `New contracts pay ${percent(rate.monthly_rate_bp)} of the price for every month. Set on ${timeText(rate.updated_at)}.`
      : 'No rate is set yet, so no contract can be made.'),
    saveForm({
      button: 'Save the rate',
      fields: field('Percent a month', typed, 'For example 2.5. Contracts that are already made keep their own rate.'),
      read() {
        const basisPoints = parsePercent(typed.value);
        if (basisPoints === null) throw new Error('Enter the rate like 2.5, from 0 to 100.');
        return basisPoints;
      },
      check: (basisPoints) => ask({
        title: `Use ${percent(basisPoints)} a month for new contracts?`,
        lines: [`An item of GHS 1,000.00 over 10 months then costs ${moneyLong(basisPoints * 100)} in interest.`],
        button: 'Use this rate',
      }),
      save: (_, basisPoints) => app.connection.call('admin_set_hp_rate', { p_monthly_rate_bp: basisPoints }),
      saved: (_, basisPoints) => app.reload(`New contracts now pay ${percent(basisPoints)} a month.`),
    }));
}

function shopsSection(app, shops) {
  const name = input('text', { maxlength: 80, placeholder: 'Main shop' });
  return el('section', { class: 'office-card' },
    el('h2', null, 'Connected shops'),
    el('p', null, 'A till server sends its sales here with a key of its own. Disconnect it when the PC is lost or replaced.'),
    table('Connected shops', [
      { title: 'Shop', cell: (shop) => shop.shop_name },
      { title: 'Connected', cell: (shop) => [timeText(shop.created_at), shop.created_by].filter(Boolean).join(', ') },
      { title: 'Last heard from', cell: (shop) => (shop.last_used_at ? timeText(shop.last_used_at) : 'Never') },
      {
        title: 'State',
        cell: (shop) => (shop.cancelled_at
          ? `Disconnected ${[timeText(shop.cancelled_at), shop.cancelled_by].filter(Boolean).join(', ')}`
          : el('button', { type: 'button', class: 'is-small is-danger', onclick: () => disconnect(app, shop) }, 'Disconnect')),
      },
    ], shops, 'No shop is connected yet.'),
    saveForm({
      button: 'Make a key',
      fields: field('Name of the shop', name),
      read() {
        if (!name.value.trim()) throw new Error('Enter the name of the shop.');
        return name.value.trim();
      },
      save: (id, shopName) => app.connection.call('admin_create_shop_key', { p_request_id: id, p_shop_name: shopName }),
      saved: (key, shopName) => showKey(app, shopName, key),
    }));
}

/** The only time the key is shown: the database keeps no more than a hash of it. */
function showKey(app, shopName, key) {
  const dialog = openDialog(`The key of ${shopName}`,
    el('p', null, 'Type or paste it on the server PC, where "npm run till:connect" asks for it. It is shown only now. If it gets lost, make a new one.'),
    el('p', null, el('code', { class: 'office-key' }, key)),
    el('button', { type: 'submit', onclick: () => dialog.close() }, 'I have it'));
  dialog.addEventListener('close', () => app.reload(`${shopName} has a key.`));
}

async function disconnect(app, shop) {
  const sure = await ask({
    title: `Disconnect ${shop.shop_name}?`,
    lines: ['Its tills keep selling, but nothing is sent until the server PC gets a new key. Nothing is lost.'],
    button: 'Disconnect',
  });
  if (!sure) return;
  try {
    await app.connection.call('admin_cancel_shop_key', { p_key_id: shop.key_id });
    app.reload(`${shop.shop_name} is disconnected.`);
  } catch (error) {
    app.fail(error);
  }
}
