import type { Browser, Page } from '@playwright/test';
import { createProduct } from '../../src/domain/products.ts';
import { createUser } from '../../src/domain/users.ts';
import { expect, login, openForm, PIN, test } from './fixture.ts';

/**
 * Every browser gets the new till look. `?ui=old` turns it off and keeps it off in
 * that browser, `?ui=new` turns it on again, and a choice saved before is kept.
 * Whatever the look, an element the till hides stays hidden.
 */

const look = (page: Page) => page.evaluate(() => ((globalThis as any).document.documentElement.dataset.ui as string | undefined) ?? 'old');

/** Every element carrying the `hidden` attribute that is nonetheless rendered. */
const shownWhileHidden = (page: Page) =>
  page.evaluate(() => {
    const w = globalThis as any;
    return [...w.document.querySelectorAll('[hidden]')]
      .filter((el: any) => w.getComputedStyle(el).display !== 'none')
      .map((el: any) => String(el.id || el.className || el.tagName));
  });

const background = (page: Page) => page.evaluate(() => (globalThis as any).getComputedStyle((globalThis as any).document.body).backgroundColor as string);

/** A page in a browser of its own: nothing saved in it, or only a look somebody chose there before. */
async function freshPage(browser: Browser, base: string, chosen?: 'new' | 'old'): Promise<Page> {
  const localStorage = chosen ? [{ name: 'till-ui', value: chosen }] : [];
  const context = await browser.newContext({ storageState: { cookies: [], origins: [{ origin: base, localStorage }] } });
  return context.newPage();
}

test('29. a browser that never chose gets the new look; ?ui=old turns it off and is remembered, ?ui=new turns it on again; hidden stays hidden', async ({
  browser,
  till,
}) => {
  const page = await freshPage(browser, till.base);
  await page.goto(till.base);
  expect(await look(page)).toBe('new');
  expect(await page.evaluate(() => localStorage.getItem('till-ui')), 'nobody chose, so nothing is saved').toBeNull();
  expect(await page.evaluate(() => ((globalThis as any).getComputedStyle((globalThis as any).document.documentElement).getPropertyValue('--ui-bg') as string).trim())).not.toBe('');
  const newBackground = await background(page);
  expect(await shownWhileHidden(page)).toEqual([]);
  await login(page, till, 'Ama Cashier', PIN.cashier);
  expect(await look(page)).toBe('new');
  await expect(page.locator('.brand-bar')).toBeVisible();
  expect(await shownWhileHidden(page)).toEqual([]);

  // The way back, for this browser: the cashier stays logged in, and a plain reload stays old.
  await page.goto(`${till.base}/?ui=old`);
  expect(await look(page)).toBe('old');
  expect(await background(page)).not.toBe(newBackground);
  await page.goto(till.base);
  expect(await look(page)).toBe('old');
  await expect(page.locator('#find-sale')).toBeVisible();
  await expect(page.locator('.brand-bar')).toHaveCount(0);

  await page.goto(`${till.base}/?ui=new`);
  expect(await look(page)).toBe('new');
  await page.goto(till.base);
  expect(await look(page)).toBe('new');
  expect(await background(page)).toBe(newBackground);

  // Anything else in the address is no choice.
  await page.goto(`${till.base}/?ui=other`);
  expect(await look(page)).toBe('new');
  expect(await page.evaluate(() => localStorage.getItem('till-ui'))).toBe('new');
  await page.context().close();
});

for (const chosen of ['old', 'new'] as const) {
  test(`a browser that chose the ${chosen} look before keeps it`, async ({ browser, till }) => {
    const page = await freshPage(browser, till.base, chosen);
    await page.goto(till.base);
    expect(await look(page)).toBe(chosen);
    await login(page, till, 'Ama Cashier', PIN.cashier);
    expect(await look(page)).toBe(chosen);
    await page.context().close();
  });
}

test('this run tests the look it says: the old one with TILL_UI=old, else the new one', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  expect(await look(page)).toBe(process.env.TILL_UI === 'old' ? 'old' : 'new');
});

test('in the new look, every dialog fits a phone-width screen', async ({ page, till }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  // No opening animation, so no box is measured while it is still growing.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${till.base}/?ui=new`);
  await login(page, till, 'Ama Cashier', PIN.cashier);
  // Opened empty on purpose: this is about the box, not what a sale puts in it.
  const sizes = await page.evaluate(() => {
    const dialogs = [...(globalThis as any).document.querySelectorAll('dialog')];
    return dialogs.map((dialog: any) => {
      dialog.showModal();
      const box = dialog.getBoundingClientRect();
      dialog.close();
      return { id: String(dialog.id), left: Math.round(box.left), right: Math.round(box.right) };
    });
  });
  expect(sizes.length).toBeGreaterThan(5);
  // A dialog on a hidden screen measures 0 by 0 and would pass for nothing.
  expect(sizes.filter((box) => box.right - box.left < 200)).toEqual([]);
  expect(sizes.filter((box) => box.left < 0 || box.right > 360)).toEqual([]);
});

test('in the new look, no field or button of the Manage and report dialogs is cut off on a phone-width screen', async ({ page, till }) => {
  // A drop-down wants to be as wide as its longest line.
  createProduct(till.db, {
    deviceId: till.deviceId,
    sku: 'COOKER-75',
    name: 'Stainless Steel Pressure Cooker 7.5 Litres with Glass Lid',
    unitPrice: 45_000,
    costPrice: 30_000,
    taxRateBp: 0,
    lowStockThreshold: 1,
  });
  createUser(till.db, { deviceId: till.deviceId, fullName: 'Nana Akua Boatemaa Owusu-Ansah Sarpong Mensah', role: 'cashier', pin: '4444' });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${till.base}/?ui=new`);
  await login(page, till, 'Esi Admin', PIN.admin);

  for (const [name, form, fields, filled] of [
    // Each with the buttons of its list: 4 people (two each, but one's own) and 4 products (with their search).
    ['manage', 'staff-form', 5 + 7, '#staff-rows strong'],
    ['manage', 'product-form', 8 + 5, '#product-rows strong'],
    ['manage', 'stock-form', 7, '#stock-product option'],
    ['manage', 'cash-limit-form', 3, ''],
    ['manage', 'import-section', 5, ''],
    ['manage', 'backup-section', 2, ''],
    ['report', null, 5, '#report-cashier option'],
  ] as const) {
    if (form) await openForm(page, form);
    // The button may be inside a closed menu; what it opens is the same.
    else await page.locator('#sales-report').dispatchEvent('click');
    await expect(page.locator(`#${name}-dialog`)).toBeVisible();
    if (filled) await expect(page.locator(filled).filter({ hasText: /Pressure Cooker|Boatemaa/ })).toHaveCount(1);
    const { checked, cutOff } = await page.locator(`#${name}-dialog`).evaluate((dialog: any) => {
      const style = (globalThis as any).getComputedStyle(dialog);
      const box = dialog.getBoundingClientRect();
      const left = box.left + parseFloat(style.paddingLeft);
      const right = box.left + dialog.clientWidth - parseFloat(style.paddingRight);
      const fields = [...dialog.querySelectorAll('input, select, button')].filter((field: any) => field.getClientRects().length > 0);
      return {
        checked: fields.length,
        cutOff: fields
          .map((field: any) => ({ id: String(field.id || field.textContent), box: field.getBoundingClientRect() }))
          .filter((field: any) => field.box.left < left - 1 || field.box.right > right + 1)
          .map((field: any) => `${field.id} ${Math.round(field.box.left)} to ${Math.round(field.box.right)}, the dialog has ${Math.round(left)} to ${Math.round(right)}`),
      };
    });
    expect(checked, form ?? name).toBe(fields);
    expect(cutOff, form ?? name).toEqual([]);
    await page.click(`#${name}-close`);
  }
});
