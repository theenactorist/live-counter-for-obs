// Release preview, step 1 of 2: captures the dock's Live tab and the overlay
// from the built dist/ pages, against the test-only mock obs-websocket. The
// session is set up through the dock, the way an operator would: one scene,
// "Main", the overlay added from Diagnostics, 0 to 50, manual, a bigger look
// (number 220 px, label 56 px) so the label reads at release-page width,
// +1 pressed 37 times, then Show. Neutral names only: no scene name, path,
// address, user name or password is in either shot (the Diagnostics tab,
// which shows the addresses, is not in the frame).
//
//   npm run release:preview   (builds first, then capture and compose)
import { test, expect } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { startMockObs } from '../../tests/helpers/mock-obsws.js';
import { ROOT, SHOTS } from './paths.js';

const DIST = path.join(ROOT, 'dist');
const DOCK = pathToFileURL(path.join(DIST, 'dock.html')).href;
const OVERLAY = pathToFileURL(path.join(DIST, 'overlay.html')).href;

const DOCK_VIEWPORT = { width: 420, height: 1000 };
const CANVAS = { width: 1920, height: 1080 };

test('capture the dock and the overlay', async ({ browser }) => {
  mkdirSync(SHOTS, { recursive: true });
  const mock = await startMockObs({ programScene: 'Main', scenes: ['Main'] });
  try {
    const overlayCtx = await browser.newContext({ viewport: CANVAS, deviceScaleFactor: 1, colorScheme: 'dark' });
    const overlay = await overlayCtx.newPage();
    const dockCtx = await browser.newContext({ viewport: DOCK_VIEWPORT, deviceScaleFactor: 2, colorScheme: 'dark' });
    const dock = await dockCtx.newPage();

    await overlay.goto(`${OVERLAY}?port=${mock.port}`);
    await dock.goto(`${DOCK}?wsPort=${mock.port}`);
    await dock.waitForTimeout(1500);

    // Status: "Add overlay to my scene" (in its fold) puts the overlay in Main.
    await dock.getByTestId('tab-diagnostics').click();
    await dock.getByTestId('status-fold-overlay-summary').click();
    await dock.getByTestId('add-overlay').click();
    await dock.getByTestId('add-overlay-confirm').waitFor({ timeout: 8000 });
    const overlayInputs = Array.from(mock.inputs.entries())
      .filter(([, input]) => input.inputKind === 'browser_source')
      .map(([name]) => name);
    expect(overlayInputs.length).toBe(1);

    await dock.getByTestId('tab-setup').click();
    await dock.getByTestId('setup-start').fill('0');
    await dock.getByTestId('setup-finish').fill('50');
    await dock.getByTestId('setup-mode-manual').click();
    await dock.getByTestId('setup-template').fill('HALLELUJAH × {count}');
    await dock.getByTestId('setup-fold-look').click();
    await dock.getByTestId('setup-number-size').fill('220');
    await dock.getByTestId('setup-text-size').fill('56');
    await dock.getByTestId('setup-start-session').click();
    await dock.getByTestId('setup-start-confirm').waitFor({ timeout: 3000 }).catch(() => {});

    await dock.getByTestId('tab-live').click();
    await dock.waitForTimeout(500);
    for (let i = 0; i < 37; i++) await dock.getByTestId('btn-plus').click();
    const showHide = dock.getByTestId('btn-show-hide');
    if (((await showHide.textContent()) ?? '').includes('Show')) {
      await showHide.click();
      const proceed = dock.getByTestId('safety-proceed');
      if (await proceed.count()) await proceed.click().catch(() => {});
    }

    // Main is in Program, so OBS reports the overlay source active: LIVE. The
    // dock picks up a source added after it connected on its next 30 s
    // rescan, as in real OBS, so this wait is long on purpose.
    mock.setSourceActive(overlayInputs[0], { active: true, showing: true });
    await expect(dock.getByTestId('status-chip')).toHaveText('LIVE', { timeout: 40_000 });
    await dock.waitForTimeout(1200);

    // Crop the Live pane to its content (no empty space below End).
    const pane = dock.getByTestId('pane-live');
    const lastBottom = await pane.evaluate((root) => {
      let bottom = 0;
      root.querySelectorAll('*').forEach((node) => {
        const r = (node as HTMLElement).getBoundingClientRect();
        if (r.width > 0 && r.height > 0) bottom = Math.max(bottom, r.bottom);
      });
      return bottom;
    });
    await dock.screenshot({
      path: path.join(SHOTS, 'dock-live.png'),
      clip: { x: 0, y: 0, width: DOCK_VIEWPORT.width, height: Math.ceil(lastBottom) + 12 },
    });
    console.log('dock text:', JSON.stringify(await pane.innerText()));

    // The overlay on a plain dark stage, full 16:9 canvas.
    await overlay.addStyleTag({ content: 'html,body{background:#111317 !important}' });
    await overlay.waitForTimeout(800);
    console.log('overlay text:', JSON.stringify(await overlay.locator('body').innerText()));
    await overlay.screenshot({ path: path.join(SHOTS, 'overlay.png') });

    await dockCtx.close();
    await overlayCtx.close();
  } finally {
    await mock.close();
  }
});
