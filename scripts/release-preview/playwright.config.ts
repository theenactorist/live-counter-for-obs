// Playwright config for the release preview image (`npm run release:preview`).
// capture.spec.ts drives the built dist/ pages against the test-only mock
// obs-websocket server; compose.spec.ts lays the two shots side by side.
// Runs one worker so compose always sees capture's shots.
import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  testDir: here,
  outputDir: path.resolve(here, '../../test-results/release-preview'),
  workers: 1,
  fullyParallel: false,
  timeout: 180_000,
  reporter: 'list',
  use: { colorScheme: 'dark' },
});
