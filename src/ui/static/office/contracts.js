import { contractList } from '../shared/contract-list.js';
import { el } from '../shared/dom.js';

/** The list of contracts. Opening it is in the activity log, because it shows districts. */
export async function contractsPage({ connection, person }) {
  // The saved status follows the calendar here. What the list shows is worked out for today anyway.
  if (person.role === 'admin') await connection.call('hp_refresh_status');
  const contracts = await connection.call('office_hp_list');
  return [
    el('div', { class: 'office-head' }, el('h1', null, 'Hire purchase'),
      person.role === 'admin' && el('a', { class: 'office-button', href: '#new' }, 'New contract')),
    contractList(contracts, (contract) => el('a', { href: `#contract/${contract.contract_id}` }, contract.full_name)),
  ];
}
