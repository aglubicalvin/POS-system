import type { Page } from '@playwright/test';
import { expect, KOFI, open, shop, test } from './office-fixture.ts';
import type { FakeOffice } from '../helpers/fake-office.ts';

/** The photo of the signed form, in a real browser: made small there, and without the place it was taken. */

const ADDED = { photo_id: 'photo-1', photo_added_by: 'Mansa Manager', photo_added_at: '2026-12-23T10:00:00Z' };
const NONE = { photo_id: null, photo_added_by: null, photo_added_at: null };

/** Kofi's contract with one witness, opened by a manager at the private details. */
async function showWitness(page: Page, till: Parameters<typeof open>[1], office: FakeOffice, more: Record<string, unknown> = {}, role: 'manager' | 'admin' = 'manager') {
  shop(office);
  const witness: Record<string, unknown> = {
    witness_id: 'w-1', contract_id: KOFI, full_name: 'Abena Witness', phone: null, ghana_card: null, address: null,
    form_signed_on: '2026-12-01', form_checked_by: 'Mansa Manager', form_checked_at: '2026-12-01T10:00:00Z',
    ...NONE, ...more,
  };
  office.functions.office_read_private_details = () => ({ ghana_card: null, district_station: null, witnesses: [witness] });
  office.functions.office_save_form_photo = () => void Object.assign(witness, ADDED);
  office.functions.office_remove_form_photo = () => void Object.assign(witness, NONE);
  await open(page, till, office, role, `#contract/${KOFI}`);
  await page.getByRole('button', { name: 'Show private details' }).click();
  await expect(page.getByRole('heading', { name: 'Photo of the signed form' })).toBeVisible();
}

/** A JPEG drawn by the browser, as base64. Noise, so that it doesn't get small by itself. */
const drawn = (page: Page, width: number, height: number) => page.evaluate<string>(`(() => {
  const canvas = document.createElement('canvas');
  canvas.width = ${width};
  canvas.height = ${height};
  const context = canvas.getContext('2d');
  const noise = context.createImageData(${width}, ${height});
  for (let i = 0; i < noise.data.length; i += 1) noise.data[i] = i % 4 === 3 ? 255 : (i * 7919) % 251;
  context.putImageData(noise, 0, 0);
  return canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
})()`);

test('a photo from a phone is made small and loses the place it was taken, before it is sent', async ({ page, till, office }) => {
  await page.addInitScript(`{
    const usual = AbortSignal.timeout.bind(AbortSignal);
    window.waits = [];
    AbortSignal.timeout = (ms) => { window.waits.push(ms); return usual(ms); };
  }`);
  await showWitness(page, till, office);
  const photo = Buffer.from(await drawn(page, 3000, 4000), 'base64');
  const place = Buffer.from('Exif\0\0GPSLatitude 5.6037 GPSLongitude -0.1870', 'latin1');
  const buffer = Buffer.concat([photo.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, place.length + 2]), place, photo.subarray(2)]);
  expect(buffer.length).toBeGreaterThan(1_000_000);
  office.loseAnswerOf.push('office_save_form_photo');
  await page.locator('input[type=file]').setInputFiles({ name: 'form.jpg', mimeType: 'image/jpeg', buffer });
  await page.getByRole('button', { name: 'Add the photo' }).click();
  await page.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByText('Added on 23 Dec 2026, 10:00 by Mansa Manager.')).toBeVisible();

  const [first, again] = office.callsOf('office_save_form_photo') as Array<{ p_photo: string }>;
  expect(again).toEqual(first);
  expect(first).toMatchObject({ p_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), p_witness_id: 'w-1' });
  const waits = await page.evaluate<number[]>('window.waits');
  expect(waits.filter((ms) => ms === 60_000), 'a slow line gets a minute for a photo').toHaveLength(2);
  const sent = Buffer.from(first!.p_photo, 'base64');
  expect([...sent.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  expect(sent.length).toBeLessThanOrEqual(500_000);
  expect(sent.includes('GPS') || sent.includes('Exif')).toBe(false);
});

test('the photo is fetched only when somebody opens it, and leaves the page again', async ({ page, till, office }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await showWitness(page, till, office, ADDED);
  const photo = await drawn(page, 900, 1200);
  office.functions.office_open_form_photo = () => photo;
  expect(office.callsOf('office_open_form_photo')).toEqual([]);
  await expect(page.locator('input[type=file]'), 'no photo takes the place of another').toHaveCount(0);
  await page.getByRole('button', { name: 'Open the photo' }).click();
  const image = page.getByRole('img', { name: 'The signed form' });
  await expect.poll(() => image.evaluate((node) => (node as unknown as { naturalWidth: number }).naturalWidth)).toBe(900);
  expect((await image.boundingBox())!.width).toBeLessThanOrEqual(360);
  await page.getByRole('button', { name: 'Close' }).click();
  await expect(image).toHaveCount(0);
  expect(await page.content()).not.toContain('data:image');

  await page.getByRole('button', { name: 'Remove the photo' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByRole('button', { name: 'Open the photo' })).toHaveCount(0);
  expect(office.callsOf('office_remove_form_photo')).toEqual([{ p_witness_id: 'w-1', p_photo_id: 'photo-1' }]);
});

test('the photo goes together with its page', async ({ page, till, office }) => {
  await showWitness(page, till, office, ADDED);
  const photo = await drawn(page, 90, 120);
  office.functions.office_open_form_photo = () => photo;
  const image = page.getByRole('img', { name: 'The signed form' });
  await page.getByRole('button', { name: 'Open the photo' }).click();
  await expect(image).toBeVisible();
  await page.evaluate("location.hash = '#contracts'"); // as the browser's Back does
  await expect(page.getByRole('heading', { name: 'Hire purchase' })).toBeVisible();
  await expect(image).toHaveCount(0);
});

test('a photo that comes late does not open once its page is gone', async ({ page, till, office }) => {
  await showWitness(page, till, office, ADDED);
  const photo = await drawn(page, 90, 120);
  office.functions.office_open_form_photo = () => photo;
  office.holdAnswerOf = 'office_open_form_photo';
  await page.getByRole('button', { name: 'Open the photo' }).click();
  await expect.poll(() => office.callsOf('office_open_form_photo').length).toBe(1);
  await page.getByRole('button', { name: 'Hide' }).click();
  const answered = page.waitForResponse((response) => response.url().endsWith('/office_open_form_photo') && response.request().method() === 'POST');
  office.letGo();
  await (await answered).finished();
  await page.waitForTimeout(200); // time for a photo to appear that shouldn't
  await expect(page.getByRole('img', { name: 'The signed form' })).toHaveCount(0);
});

const choosePhoto = async (page: Page) => page.locator('input[type=file]')
  .setInputFiles({ name: 'form.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(await drawn(page, 90, 120), 'base64') });

test('what somebody typed above the photo stays there', async ({ page, till, office }) => {
  await showWitness(page, till, office);
  await page.getByLabel('Telephone').fill('0201234567');
  await choosePhoto(page);
  await page.getByRole('button', { name: 'Add the photo' }).click();
  await expect(page.getByRole('button', { name: 'Open the photo' })).toBeVisible();
  await expect(page.getByLabel('Telephone')).toHaveValue('0201234567');

  // Also when the photo is removed, but the page can't read what there is now.
  office.loseAnswerOf.push('office_read_private_details');
  await page.getByRole('button', { name: 'Remove the photo' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'This is done, but it can\'t be shown now.' })).toBeVisible();
  await expect(page.getByLabel('Telephone')).toHaveValue('0201234567');
});

test('a photo on its way holds nothing up, and puts no payment in doubt', async ({ page, till, office }) => {
  await showWitness(page, till, office, {}, 'admin');
  await choosePhoto(page);
  office.holdAnswerOf = 'office_save_form_photo';
  await page.getByRole('button', { name: 'Add the photo' }).click();
  await expect.poll(() => office.callsOf('office_save_form_photo').length).toBe(1);
  await page.getByLabel('Amount in GHS').fill('325');
  await page.getByRole('button', { name: 'Record the payment' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Record the payment' }).click();
  await expect(page.locator('#office-message')).toHaveText('GHS 325.00 from Kofi Boateng is recorded.');
  await expect(page.getByRole('button', { name: 'Show private details' })).toBeVisible();
  office.letGo();
});

test('the question before removing a witness names the photo that there is now', async ({ page, till, office }) => {
  const names = 'The photo of the signed form is removed too, for good.';
  const dialog = page.getByRole('dialog');
  await showWitness(page, till, office);
  await choosePhoto(page);
  await page.getByRole('button', { name: 'Add the photo' }).click();
  await page.getByRole('button', { name: 'Remove the photo' }).waitFor();
  await page.getByRole('button', { name: 'Remove this witness' }).click();
  await expect(dialog).toContainText(names);
  await dialog.getByRole('button', { name: 'Go back' }).click();

  await page.getByRole('button', { name: 'Remove the photo' }).click();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('button', { name: 'Add the photo' }).waitFor();
  await page.getByRole('button', { name: 'Remove this witness' }).click();
  await expect(dialog).toContainText('Remove Abena Witness as a witness?');
  await expect(dialog).not.toContainText(names);
});

test('something that is no photo is not sent', async ({ page, till, office }) => {
  await showWitness(page, till, office);
  await page.getByRole('button', { name: 'Add the photo' }).click();
  await expect(page.getByText('Choose the photo first.')).toBeVisible();
  await page.locator('input[type=file]').setInputFiles({ name: 'form.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not a photo') });
  await page.getByRole('button', { name: 'Add the photo' }).click();
  await expect(page.getByText('This file is not a photo that the browser can open.')).toBeVisible();
  expect(office.callsOf('office_save_form_photo')).toEqual([]);
});

test('a form without a date takes no photo', async ({ page, till, office }) => {
  await showWitness(page, till, office, { form_signed_on: null, form_checked_by: null, form_checked_at: null });
  await expect(page.getByText('Save the date on the form first.')).toBeVisible();
  await expect(page.locator('input[type=file]')).toHaveCount(0);
});
