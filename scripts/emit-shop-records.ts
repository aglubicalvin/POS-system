/**
 * Writes `contract/shop-records.json`: a day in the shop as the till server sends it to
 * Supabase, and what the till's own books say at the end of it.
 *
 * The real till code sells, refunds, voids and takes in a customer, and the real `ShopSync` sends. The server
 * test `TillSyncTest` puts these records through `till_push` (migration 0014) on a real
 * PostgreSQL and compares the books. So a field that one side renames fails a test.
 *
 * Run with:  npm run contract:emit-shop
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { all } from '../src/db/db.ts';
import { createApproval } from '../src/domain/approvals.ts';
import { checkout } from '../src/domain/checkout.ts';
import { customerOfSale } from '../src/domain/shop-customers.ts';
import { queueCustomerEntry, readCustomerEntry } from '../src/domain/customer-details.ts';
import { registerDevice } from '../src/domain/devices.ts';
import { newUuid } from '../src/domain/ids.ts';
import { disburseStock, receiveGoods } from '../src/domain/inventory.ts';
import { confirmPayment, createPayment, failPayment, type PaymentMethod } from '../src/domain/payments.ts';
import { refundSale, voidSale } from '../src/domain/sales.ts';
import { Sealer } from '../src/domain/sealed-payload.ts';
import { closeShift, openShift } from '../src/domain/shifts.ts';
import { createUser } from '../src/domain/users.ts';
import type { ShopRecord } from '../src/sync/shop-client.ts';
import { ShopSync } from '../src/sync/shop-sync.ts';
import { seedStore, STORE_ID } from '../tests/helpers.ts';

const { db, deviceId, cashier, manager, supplier, products } = seedStore();
// Nothing was ever sent, as on the first start after the update.
db.exec('DELETE FROM sync_rows');
const milo = products['MILO-400']!; // GHS 45.00 and 12.5% tax, so the pesewas have to be rounded
const soap = products['SOAP-BAR']!;
const first = { deviceId, cashier };
const second = {
  deviceId: registerDevice(db, { storeId: STORE_ID, name: 'TILL-2', model: 'browser' }).device.device_id,
  cashier: createUser(db, { fullName: 'Yaw Addo', role: 'cashier', pin: '5678' }),
};
const tills = [first, second] as const;
receiveGoods(db, {
  deviceId, supplierId: supplier.supplier_id, receivedBy: manager.user_id, reference: 'INV-1043',
  lines: [{ productId: milo.product_id, quantity: 60, unitCost: 3_050 }, { productId: soap.product_id, quantity: 2, unitCost: 500 }],
});
const shifts = tills.map((till) => openShift(db, { deviceId: till.deviceId, userId: till.cashier.user_id, openingFloat: 10_000 }));

type Line = Parameters<typeof checkout>[1]['lines'][number];
function sell(index: 0 | 1, lines: Line[], pay: Array<[PaymentMethod, number | 'rest', string?]>, approvalId?: string, customerRef: string | null = null) {
  const till = tills[index]!;
  const { sale, items } = checkout(db, {
    deviceId: till.deviceId, cashierId: till.cashier.user_id, shiftId: shifts[index]!.shift_id, lines, customerRef,
    ...(approvalId ? { approvalIds: { 'price.override': approvalId } } : {}),
  });
  let left = sale.total;
  const payments = pay.map(([method, amount, reference]) => {
    const due = amount === 'rest' ? left : amount;
    left -= due;
    return createPayment(db, {
      saleId: sale.sale_id, method, amount: due, idempotencyKey: `${sale.sale_id}:${method}`,
      ...(reference ? { providerRef: reference } : {}), ...(method === 'mobile_money' ? { provider: 'manual:mtn' } : {}),
    });
  });
  return { sale, items, payments };
}
const settle = (payments: Array<{ payment_id: string }>) => payments.forEach((p) => confirmPayment(db, p.payment_id));
const tins = (quantity: number, more: Partial<Line> = {}): Line => ({ productId: milo.product_id, quantity, ...more });

// Cash with a discount; MoMo that is checked later; card and cash together.
settle(sell(0, [tins(7, { discount: 50 }), { productId: soap.product_id, quantity: 1 }], [['cash', 'rest']]).payments);
const momo = sell(1, [tins(3)], [['mobile_money', 'rest', 'MM-1001']]);
settle(sell(0, [tins(11)], [['card', 500, 'SLIP-1'], ['cash', 'rest']]).payments);
settle(momo.payments);
// A price that the manager approved, and money that never came.
const approval = createApproval(db, {
  deviceId: second.deviceId, requestedBy: second.cashier.user_id, approverId: manager.user_id, approverRole: 'manager',
  action: 'price.override', entityType: 'sale', reason: 'damaged box',
});
settle(sell(1, [{ productId: soap.product_id, quantity: 1, overrideUnitPrice: 555, overrideReason: 'damaged box' }], [['cash', 'rest']], approval.approval_id).payments);
failPayment(db, sell(0, [tins(1)], [['mobile_money', 'rest', 'MM-1002']]).payments[0]!.payment_id, 'never arrived');
// Goods that come back in two parts, a sale that is undone, and four dented tins.
const back = sell(0, [tins(5)], [['cash', 'rest']]);
settle(back.payments);
for (const quantity of [1, 2]) {
  refundSale(db, { deviceId: first.deviceId, saleId: back.sale.sale_id, userId: manager.user_id, reason: 'leaking', lines: [{ itemId: back.items[0]!.item_id, quantity }], refundMethod: { method: 'cash' } });
}
const mistake = sell(1, [tins(2)], [['cash', 'rest']]);
settle(mistake.payments);
voidSale(db, { deviceId: second.deviceId, saleId: mistake.sale.sale_id, userId: manager.user_id, reason: 'wrong customer' });
disburseStock(db, { deviceId: first.deviceId, productId: milo.product_id, quantity: 4, userId: manager.user_id, reason: 'dented' });
// Somebody who gives the cashier a name and a telephone, and comes back for more.
const sealer = new Sealer('shop_only-for-tests');
const buyer = { fullName: 'Ama Owusu', phone: '0200000003' };
const { customerId } = customerOfSale(db, sealer, buyer, { deviceId: first.deviceId, userId: first.cashier.user_id, approvedBy: null });
const bought = [sell(0, [tins(2)], [['cash', 'rest']], undefined, customerId), sell(1, [tins(1)], [['card', 'rest', 'SLIP-2']], undefined, customerId)];
bought.forEach(({ payments }) => settle(payments));
closeShift(db, { shiftId: shifts[0]!.shift_id, userId: first.cashier.user_id, cashCount: 12_345, approverId: manager.user_id });
// Somebody new who wants to buy on hire purchase, typed in by a cashier. Everything is made up.
const person = readCustomerEntry({
  requestId: newUuid(), fullName: 'Efua Sarpong', staffNumber: '00888', company: 'GES', phone: '0200000001', ghanaCard: 'gha 000000001 2',
  districtStation: 'Kumasi', witness: { fullName: 'Kojo Baah', phone: '0200000002', ghanaCard: '', address: 'AK-000-0000', formSignedOn: '2026-12-21' },
});
queueCustomerEntry(db, sealer, { entry: person, deviceId: second.deviceId, enteredBy: second.cashier.user_id, approvedBy: manager.user_id });

const records: ShopRecord[] = [];
const till = new ShopSync(db, {
  push: async (events) => {
    records.push(...events);
    return { at: new Date().toISOString(), results: events.map(({ eventId }) => ({ eventId, status: 'applied' as const })) };
  },
  pull: async () => ({ at: new Date().toISOString(), stock: [], copyId: '', copy: null }),
}, { deviceId: first.deviceId, sealer });
await till.syncNow();
if (till.status().toSend !== 0) throw new Error(`not everything was sent: ${JSON.stringify(till.status())}`);

const books = {
  sales: all(db, 'SELECT kind, status, COUNT(*) AS n, SUM(subtotal) AS subtotal, SUM(discount_total) AS discount, SUM(tax_total) AS tax, SUM(total) AS total FROM sales GROUP BY kind, status ORDER BY kind, status'),
  items: all(db, 'SELECT s.kind, SUM(i.quantity) AS quantity, SUM(i.tax) AS tax, SUM(i.line_total) AS total FROM sale_items i JOIN sales s USING (sale_id) GROUP BY s.kind ORDER BY s.kind'),
  payments: all(db, 'SELECT method, status, COUNT(*) AS n, SUM(amount) AS amount FROM payments GROUP BY method, status ORDER BY method, status'),
  stock: all(db, 'SELECT product_id, quantity FROM stock_on_hand ORDER BY product_id'),
  people: [{
    name: person.fullName, staffNumber: person.staffNumber, ghanaCard: person.ghanaCard, station: person.districtStation,
    witness: person.witness!.fullName, address: person.witness!.address, signed: person.witness!.formSignedOn, checkedBy: manager.user_id,
  }],
  buyers: [{ name: buyer.fullName, phone: buyer.phone, n: bought.length, total: bought.reduce((sum, { sale }) => sum + sale.total, 0) }],
};
const out = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'contract/shop-records.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({ note: 'Written by scripts/emit-shop-records.ts from the real till code. Read by the server test TillSyncTest.', books, records }, null, 2)}\n`, 'utf8');
console.log(`${records.length} records in ${out}: ${[...new Set(records.map((r) => r.eventType))].join(', ')}`);
db.close();
