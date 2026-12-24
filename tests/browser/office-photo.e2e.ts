import type { Page } from '@playwright/test';
import { expect, KOFI, open, shop, test } from './office-fixture.ts';
import type { FakeOffice } from '../helpers/fake-office.ts';

/** The photo of the signed form, in a real browser: made small there, and without the place it was taken. */

const ADDED = { photo_added_by: 'Mansa Manager', photo_added_at: '2026-12-23T10:00:00Z' };

/** Kofi's contract with one witness, opened by a manager at the private details. */
async function showWitness(page: Page, till: Parameters<typeof open>[1], office: FakeOffice, more: Record<string, unknown> = {}) {
  shop(office);
  const witness: Record<string, unknown> = {
    witness_id: 'w-1', contract_id: KOFI, full_name: 'Abena Witness', phone: null, ghana_card: null, address: null,
    form_signed_on: '2026-12-01', form_checked_by: 'Mansa Manager', form_checked_at: '2026-12-01T10:00:00Z',
    photo_added_by: null, photo_added_at: null, ...more,
  };
  office.functions.office_read_private_details = () => ({ ghana_card: null, district_station: null, witnesses: [witness] });
  office.functions.office_save_form_photo = () => void Object.assign(witness, ADDED);
  office.functions.office_remove_form_photo = () => void Object.assign(witness, { photo_added_by: null, photo_added_at: null });
  await open(page, till, office, 'manager', `#contract/${KOFI}`);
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

  const [first, again] = office.callsOf('office_save_form_photo') as Array<{ p_witness_id: string; p_photo: string }>;
  expect(again).toEqual(first);
  expect(first!.p_witness_id).toBe('w-1');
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
  expect(office.callsOf('office_remove_form_photo')).toEqual([{ p_witness_id: 'w-1' }]);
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
