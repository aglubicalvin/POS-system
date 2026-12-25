import { defineConfig } from '@playwright/test';
import browser from './playwright.config.ts';

/** The tests that need a real, throwaway Supabase. `.github/workflows/supabase.yml` starts one and runs them. */
export default defineConfig({ ...browser, testDir: 'tests/supabase', outputDir: 'test-results/supabase', timeout: 60_000, workers: 1 });
