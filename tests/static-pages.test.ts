import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The shop's other tills open these pages over plain http, where browsers leave
 * out every "secure context" function. A page that calls one still works on the
 * server PC (http://127.0.0.1) and fails, without a word, on all the others.
 */
const STATIC = fileURLToPath(new URL('../src/ui/static', import.meta.url));

const SECURE_ONLY = new RegExp(
  [
    String.raw`\brandomUUID\b|\bcrypto\b.*\bsubtle\b|\bsubtle\b.*\bcrypto\b`,
    String.raw`\bnavigator\??\.(?:bluetooth|clipboard|credentials|geolocation|gpu|hid|locks|mediaDevices|requestMIDIAccess|serial|serviceWorker|share|storage|usb|wakeLock|xr)\b`,
    String.raw`\b(?:showDirectoryPicker|showOpenFilePicker|showSaveFilePicker|BarcodeDetector|PaymentRequest|PushManager)\b`,
    String.raw`\bcaches\.(?:open|match|has|keys|delete)\b`,
    String.raw`\bnew Notification\b|\bNotification\.\w+`,
  ].join('|'),
  'g',
);

const pages = readdirSync(STATIC, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(?:js|html)$/.test(entry.name))
  .map((entry) => join(entry.parentPath, entry.name));

describe('till pages over plain http', () => {
  it('call no browser function that only exists on secure pages', () => {
    const found = pages.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) => [...line.matchAll(SECURE_ONLY)].map((match) => `${relative(STATIC, file)}:${index + 1} ${match[0]}`)),
    );
    expect(found).toEqual([]);
  });

  it('are all read by this check, which knows the usual culprits', () => {
    expect(pages.map((file) => relative(STATIC, file))).toEqual(expect.arrayContaining(['app.js', 'index.html', 'receipt.html']));
    const culprits = ['crypto.randomUUID()', "crypto['randomUUID']()", 'window.crypto.subtle.digest', 'const { subtle } = crypto;', 'navigator.clipboard.writeText(x)', "caches.open('v1')"];
    for (const bad of culprits) {
      expect(bad.match(SECURE_ONLY), bad).not.toBeNull();
    }
    expect('crypto.getRandomValues(bytes)'.match(SECURE_ONLY)).toBeNull();
  });
});
