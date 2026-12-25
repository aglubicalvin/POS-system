import type { Page } from '@playwright/test';
import { createUser } from '../../src/domain/users.ts';
import { startTillUi } from '../../src/ui/server.ts';
import { ACTIVE_BRAND, count, expect, selectByText, test } from './fixture.ts';

/**
 * A till opened for the first time on a phone-sized touch screen: an admin pairs it,
 * then a cashier works from login to the cash count. Nobody chose a look in this
 * browser, so it is also what a new till PC shows, whichever look the run is for.
 */
const PHONE = { width: 360, height: 800 };

/** Nothing on the screen (or in the open dialog) may be cut off at a side or squeezed into a narrow column, and the page may not scroll sideways. */
async function fits(page: Page, screen: string): Promise<void> {
  const seen = await page.evaluate(() => {
    const { document: doc, innerWidth: width, getComputedStyle: styleOf } = globalThis as any;
    // Wide tables scroll sideways inside their own box, on purpose.
    const inScroller = (el: any) => {
      for (let up = el.parentElement; up; up = up.parentElement) if (/auto|scroll/.test(styleOf(up).overflowX) && up.scrollWidth > up.clientWidth + 1) return true;
      return false;
    };
    const parts = [...(doc.querySelector('dialog[open]') ?? doc.body).querySelectorAll('button, input, select, a, h1, h2, h3, h4, p, li, td, th, span, strong')]
      .filter((el: any) => el.getClientRects().length > 0 && styleOf(el).visibility !== 'hidden')
      .map((el: any) => ({ el, name: String(el.id || el.textContent).trim().slice(0, 40), box: el.getBoundingClientRect() }));
    const lines = (el: any) => {
      const text = doc.createRange();
      text.selectNodeContents(el);
      return new Set([...text.getClientRects()].map((r: any) => Math.round(r.top))).size;
    };
    return {
      looked: parts.length,
      squeezed: parts
        .filter(({ el, box }: any) => el.children.length === 0 && box.width > 2 && box.width < 110 && lines(el) > 4)
        .map(({ el, name, box }: any) => `${name}: ${lines(el)} lines in ${Math.round(box.width)} px`),
      cutOff: parts
        .filter(({ el, box }: any) => (box.left < -1 || box.right > width + 1) && !inScroller(el))
        .map(({ name, box }: any) => `${name}: ${Math.round(box.left)} to ${Math.round(box.right)} of ${width}`),
      sideways: doc.documentElement.scrollWidth - width,
    };
  });
  expect(seen.looked, `${screen}: nothing to look at`).toBeGreaterThan(3);
  expect(seen.cutOff, `${screen}: cut off`).toEqual([]);
  expect(seen.squeezed, `${screen}: squeezed`).toEqual([]);
  expect(seen.sideways, `${screen}: scrolls sideways`).toBeLessThanOrEqual(0);
}

test('a new till on a phone-sized screen: pairing, login, open shift, sale, receipt and close shift, in the new look', async ({ browser, till }) => {
  // Shop-wide staff, made the way the till setup makes them (not tied to one till).
  const admin = createUser(till.db, { fullName: 'Efua Owner', role: 'admin', pin: '4444' });
  createUser(till.db, { fullName: 'Yaw Cashier', role: 'cashier', pin: '5555' });
  // Nothing is trusted for being local, so this browser has to be paired like any other till.
  const server = await startTillUi(till.db, { port: 0, loopbackAddresses: [], brand: ACTIVE_BRAND });
  // A browser of its own, with nothing saved in it.
  const phone = await browser.newContext({ viewport: PHONE, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  try {
    const page = await phone.newPage();
    await page.goto(`http://127.0.0.1:${server.port}`);
    expect(await page.evaluate(() => (globalThis as any).document.documentElement.dataset.ui as string | undefined)).toBe('new');

    await expect(page.locator('#pair-admin option', { hasText: 'Efua Owner' })).toHaveCount(1);
    await fits(page, 'pairing');
    await page.locator('#pair-name').fill('TILL-PHONE');
    await page.locator('#pair-admin').selectOption(admin.user_id);
    await page.locator('#pair-pin').fill('4444');
    await page.locator('#pair-form button[type=submit]').tap();

    await expect(page.locator('#login-view')).toBeVisible();
    await selectByText(page, '#login-user', 'Yaw Cashier');
    await fits(page, 'login');
    await page.locator('#login-pin').fill('5555');
    await page.locator('#login-form button[type=submit]').tap();
    await expect(page.locator('#till-view')).toBeVisible();
    await expect(page.locator('.brand-bar')).toBeVisible();

    page.once('dialog', (dialog) => void dialog.accept('50.00'));
    await page.locator('#open-shift').tap();
    await expect(page.locator('#close-shift')).toBeVisible();
    await fits(page, 'the sale screen');

    const water = page.locator('#catalog .product', { hasText: 'Sachet Water' });
    await water.tap();
    await water.tap();
    await expect(page.locator('#cart-total')).toContainText('GHS 3.00');
    await fits(page, 'a sale');
    const top = async (button: string) => Math.round((await page.locator(`#cart-lines [data-cart=${button}]`).boundingBox())!.y);
    expect(await top('inc'), 'minus, the count and plus stand on one line').toBe(await top('dec'));
    await page.locator('#checkout').tap();

    await expect(page.locator('#receipt')).toBeVisible();
    await expect(page.locator('#receipt-totals')).toContainText('Total GHS 3.00');
    await fits(page, 'the receipt');
    // This till has no printer. That is a warning, so it isn't in the green of a receipt that printed.
    await expect(page.locator('#receipt-print-status')).toHaveText('No receipt printer is set up for this till. The sale is saved.');
    await expect(page.locator('#receipt-print-status')).toHaveCSS('color', 'rgb(127, 29, 29)');
    await page.locator('#receipt-close').tap();

    // The drawer holds the GHS 50.00 it started with and GHS 3.00 from the sale.
    await page.locator('#close-shift').tap();
    await expect(page.locator('#cashup-dialog')).toBeVisible();
    await page.getByLabel('How many GHS 50 note').fill('1');
    await page.getByLabel('How many GHS 1 (note or coin)').fill('3');
    await expect(page.locator('#cashup-total')).toHaveText('GHS 53.00');
    await fits(page, 'the cash count');
    await page.locator('#cashup-submit').tap();

    await expect(page.locator('#zreport-dialog')).toBeVisible();
    await expect(page.locator('#zreport-rows')).toContainText('Expected cash');
    await fits(page, 'the Z-report');
    await page.locator('#zreport-close').tap();
    await expect(page.locator('#open-shift')).toBeVisible();

    const here = "JOIN devices d ON d.device_id = x.device_id WHERE d.name = 'TILL-PHONE'";
    expect(count(till.db, `SELECT COUNT(*) AS n FROM sales x ${here}`)).toBe(1);
    expect(till.db.prepare(`SELECT x.status, x.variance FROM shifts x ${here}`).all()).toEqual([{ status: 'closed', variance: 0 }]);
  } finally {
    await phone.close();
    server.server.closeAllConnections();
    await server.close();
  }
});
