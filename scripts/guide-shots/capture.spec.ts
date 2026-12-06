// Re-takes the setup page picture for docs/install-guide/img against the
// built dist/setup.html.
//
// T9 (R2 Q3): the five panel pictures (dock-*.png) and overlay-on-stage.png
// come from real OBS now (0.5.0, R2), so this script no longer takes them:
// a run here would have replaced them with mock pictures. Retake those in
// real OBS, with the capture guard that refuses a picture holding the
// WebSocket password. The OBS dialog pictures in that folder are real
// captures too and are not touched.
//
// Run after `npm run build`:
//   npx playwright test -c scripts/guide-shots/playwright.config.ts
import { test } from '@playwright/test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../..');
const OUT = path.join(ROOT, 'docs/install-guide/img');
// T5: setup.html shows its own file addresses, so it loads from a copy in a
// neutral folder, never this checkout: no user name or home folder in the
// picture. /Users/Shared on a Mac, as the pictures show a Mac; the system
// temp folder elsewhere.
const NEUTRAL = process.platform === 'darwin'
  ? '/Users/Shared/live-counter-for-obs'
  : path.join(os.tmpdir(), 'live-counter-for-obs');
const SETUP = pathToFileURL(path.join(NEUTRAL, 'setup.html')).href;

test('capture the setup page picture', async ({ browser }) => {
  mkdirSync(OUT, { recursive: true });
  rmSync(NEUTRAL, { recursive: true, force: true });
  mkdirSync(NEUTRAL, { recursive: true });
  try {
    for (const f of ['dock.html', 'overlay.html', 'setup.html', 'counter-hotkeys.lua']) {
      cpSync(path.join(ROOT, 'dist', f), path.join(NEUTRAL, f));
    }

    // setup.html in an ordinary browser window.
    const setupCtx = await browser.newContext({ viewport: { width: 900, height: 760 }, deviceScaleFactor: 2, colorScheme: 'dark' });
    const setupPage = await setupCtx.newPage();
    await setupPage.goto(SETUP);
    await setupPage.waitForTimeout(400);
    await setupPage.screenshot({ path: path.join(OUT, 'plugin-setup-page.png'), fullPage: true });
    await setupCtx.close();
  } finally {
    rmSync(NEUTRAL, { recursive: true, force: true });
  }
});
