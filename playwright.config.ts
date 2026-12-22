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
    // In CI a stuck click or fill fails on its own line (instead of the whole
    // test timing out with no step named), and a failed test keeps its trace;
    // the browser job uploads test-results/ when it fails.
    ...(process.env.CI ? { trace: 'retain-on-failure' as const, actionTimeout: 10_000, navigationTimeout: 10_000 } : {}),
  },
});
