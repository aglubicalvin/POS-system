import { defineConfig } from '@playwright/test';

/**
 * Browser tests for the till UI. Each test starts its own till server over a
 * fresh in-memory SQLite store (tests/browser/fixture.ts), so tests are
 * isolated and never touch a real database, network service or payment provider.
 * Locally it uses the installed Google Chrome (channel 'chrome'); in CI
 * (CI=true) it uses Playwright's own Chromium, which the `browser` job installs.
 */
export default defineConfig({
  testDir: 'tests/browser',
  testMatch: '**/*.e2e.ts',
  outputDir: 'test-results/browser',
  timeout: 30_000,
  workers: 2,
  reporter: [['list']],
  use: {
    ...(process.env.CI ? {} : { channel: 'chrome' }),
    headless: true,
    screenshot: 'only-on-failure',
  },
});
