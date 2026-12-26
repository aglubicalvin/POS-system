import type { Page } from '@playwright/test';
import { FakeOffice } from '../helpers/fake-office.ts';
import { expect, test as base, type Till } from './fixture.ts';

/**
 * What the tests of the office pages share: a stand-in for the shop's database that refuses
 * every call the migrations don't know, a shop with two contracts, and signing in.
 * All names and numbers are invented.
 */
export const test = base.extend<{ office: FakeOffice }>({
  office: async ({}, use) => {
    const office = new FakeOffice();
    await office.start();
    try {
      await use(office);
    } finally {
      await office.stop();
    }
    expect(office.unknown, 'calls the real database does not know').toEqual([]);
  },
  officeDatabase: async ({ office }, use) => use(office.database),
});

export const KOFI = '11111111-1111-4111-8111-111111111111';
export const ESI = '22222222-2222-4222-8222-222222222222';

/** Two contracts as `office_hp_list` gives them: Kofi's TV on track, Esi's fridge two months late. */
export function shop(office: FakeOffice) {
  const contract = (id: string, more: object) => ({
    contract_id: id, customer_id: `customer-${id.slice(0, 2)}`, staff_number: 'S-100', full_name: 'Kofi Boateng', company: 'Ghana Water',
    product_id: 'tv', product_name: 'TV 32 inch', quantity: 1, retail_price: 300_000, duration_months: 12, installment_amount: 32_500,
    deposit: 0, total_amount: 390_000, remaining_balance: 390_000, status: 'active', start_date: '2026-12-23', end_date: '2027-12-23',
    display_status: 'active', phone: '0240000000', brand: 'Nasco', monthly_rate_bp: 250, tax_amount: 0, interest_amount: 90_000,
    next_due_date: '2027-01-23', next_due_amount: 32_500, late_state: 'ok', district_station: 'Tema Station', has_witness: false, form_signed_on: null,
    ...more,
  });
  const contracts = [
    contract(KOFI, {}),
    contract(ESI, {
      full_name: 'Esi Mensah', staff_number: 'S-200', product_name: 'Fridge', status: 'defaulted', display_status: 'defaulted', late_state: 'defaulted',
      remaining_balance: 100_000, next_due_date: '2026-10-20', next_due_amount: 25_000, form_signed_on: '2026-08-01', has_witness: true,
    }),
  ];
  office.functions.office_hp_list = () => contracts;
  office.rows.hire_purchase_overview = contracts;
  office.rows.hire_purchase_payments = [1, 2].map((no) => ({
    hp_payment_id: `aaaaaaaa-0000-4000-8000-00000000000${no}`, contract_id: KOFI, installment_no: no, due_date: `2027-0${no}-23`,
    amount: 32_500, paid_amount: 0, waived_amount: 0, waived_reason: null, status: 'pending',
  }));
  office.rows.hire_purchase_receipts = [];
  office.rows.customers = [
    { customer_id: 'customer-kofi', full_name: 'Kofi Boateng', staff_number: 'S-100', company: 'Ghana Water', phone: '0240000000', is_active: true },
    { customer_id: 'customer-yaa', full_name: 'Yaa Owusu', staff_number: null, company: null, phone: null, is_active: true },
  ];
  office.rows.products = [{ product_id: 'tv', sku: 'TV-32', name: 'TV 32 inch', unit_price: 300_000, is_active: true }];
  office.rows.hp_settings = [{ monthly_rate_bp: 250, updated_at: '2026-12-20T09:00:00Z' }];
  office.functions.admin_quote_hire_purchase = ({ p_months, p_deposit }) => ({
    unit_price: 300_000, tax_rate_bp: 0, monthly_rate_bp: 250, price: 300_000, tax: 0, interest: 90_000, total: 390_000, deposit: p_deposit,
    financed: 390_000 - p_deposit,
    schedule: Array.from({ length: p_months }, (_, i) => ({ installment_no: i + 1, due_date: `2027-${String(i + 1).padStart(2, '0')}-23`, amount: (390_000 - p_deposit) / p_months })),
  });
  office.functions.admin_create_hire_purchase_contract = () => KOFI;
}

/** Money that came in for Kofi's contract. Cash of GHS 325.00, unless `payment` says otherwise. */
export function receipt(id: string, payment: object = {}, reversal: { amount: number; was_deposit: boolean; reason: string } | null = null) {
  return {
    payment_id: id, contract_id: KOFI, received_on: '2026-12-23', recorded_at: '2026-12-23T10:00:00Z',
    payments: { amount: 32_500, method: 'cash', provider: null, provider_ref: null, ...payment },
    hire_purchase_allocations: reversal ? [] : [{ amount: 32_500 }],
    hire_purchase_reversals: reversal,
  };
}

type Role = 'admin' | 'manager' | 'cashier';

export async function open(page: Page, till: Till, office: FakeOffice, role: Role = 'admin', hash = ''): Promise<void> {
  await page.goto(`${till.base}/office${hash}`);
  await signIn(page, office, role);
}

export async function signIn(page: Page, office: FakeOffice, role: Role = 'admin'): Promise<void> {
  const { email, password } = office.person('Ama', role);
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

export const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { level: 1, name });

export { expect };
