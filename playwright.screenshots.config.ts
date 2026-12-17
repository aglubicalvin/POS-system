import { defineConfig } from '@playwright/test';
import base from './playwright.config.ts';

/**
 * Takes the screenshots in docs/screenshots (not part of the test suite):
 *   npx playwright test --config playwright.screenshots.config.ts
 * Fake data only; PIN fields are password fields and are captured empty or masked.
 */
export default defineConfig({
  ...base,
  testMatch: '**/*.shots.ts',
  workers: 1,
  use: { ...base.use, viewport: { width: 1280, height: 800 } },
});
