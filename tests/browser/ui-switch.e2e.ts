import type { Page } from '@playwright/test';
import { expect, login, PIN, test } from './fixture.ts';

/**
 * The new till look is opt-in per browser: `?ui=new` turns it on (and keeps it
 * on in this browser), `?ui=old` turns it off again, and with neither the till
 * looks exactly as before. Whatever the look, an element the till hides stays hidden.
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

test('27. the new look is off by default, turned on by ?ui=new or the browser setting, off again with ?ui=old; hidden stays hidden', async ({
  page,
  till,
}) => {
  // This test sets the look itself, so it starts from a clean browser setting
  // whichever look the suite runs in (the till's logout clears sessionStorage,
  // so the "already started" mark lives in localStorage).
  await page.addInitScript(() => {
    if (!localStorage.getItem('ui-switch-test')) {
      localStorage.removeItem('till-ui');
      localStorage.setItem('ui-switch-test', '1');
    }
  });

  await page.goto(till.base);
  expect(await look(page)).toBe('old');
  const oldBackground = await page.evaluate(() => (globalThis as any).getComputedStyle((globalThis as any).document.body).backgroundColor as string);

  await page.goto(`${till.base}/?ui=new`);
  expect(await look(page)).toBe('new');
  expect(await page.evaluate(() => ((globalThis as any).getComputedStyle((globalThis as any).document.documentElement).getPropertyValue('--ui-bg') as string).trim())).not.toBe('');
  expect(await page.evaluate(() => (globalThis as any).getComputedStyle((globalThis as any).document.body).backgroundColor as string)).not.toBe(oldBackground);
  expect(await shownWhileHidden(page)).toEqual([]);

  // The choice is kept in this browser: a plain reload stays new.
  await page.goto(till.base);
  expect(await look(page)).toBe('new');
  await login(page, till, 'Ama Cashier', PIN.cashier);
  expect(await look(page)).toBe('new');
  expect(await shownWhileHidden(page)).toEqual([]);

  await page.goto(`${till.base}/?ui=old`);
  expect(await look(page)).toBe('old');
  await page.goto(till.base);
  expect(await look(page)).toBe('old');
  expect(await page.evaluate(() => (globalThis as any).getComputedStyle((globalThis as any).document.body).backgroundColor as string)).toBe(oldBackground);

  // The browser setting alone turns it on.
  await page.evaluate(() => localStorage.setItem('till-ui', 'new'));
  await page.goto(till.base);
  expect(await look(page)).toBe('new');
});
