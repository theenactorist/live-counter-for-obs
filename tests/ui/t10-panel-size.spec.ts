// T10 part 1: the panel's first size. OBS gives a new panel 80 px (see
// docs/installer-spike.md, "The panel's first size (T10)"), and the
// installers can't change that, so the panel works at any width.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { startMockObs } from '../helpers/mock-obsws.js';
import { overflowAt, expectReadable } from '../helpers/overflow.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCK_URL = pathToFileURL(path.join(__dirname, '../../dist/dock.html')).href;
const HINT = "Drag the panel's edge to make it wider.";

async function openDock(page: Page, port: number, width: number): Promise<void> {
  // Keeps first-time setup (T10 part 2) out of the way: this file is about the tabs.
  await page.addInitScript(() => {
    (window as unknown as { __LC_TEST_FIRST_RUN_OFF: boolean }).__LC_TEST_FIRST_RUN_OFF = true;
  });
  await page.setViewportSize({ width, height: 600 });
  await page.goto(`${DOCK_URL}?wsPort=${port}&platform=mac`);
}

test.describe('T10 part 1: the panel at any width', () => {
  for (const width of [160, 240]) {
    test(`${width} px: the line says how to widen it, and every tab fits`, async ({ page }) => {
      const mock = await startMockObs();
      try {
        await openDock(page, mock.port, width);
        await expect(page.getByTestId('narrow-hint')).toHaveText(HINT);
        await expect(page.getByTestId('narrow-hint')).toBeVisible();
        for (const tab of ['live', 'presets', 'setup', 'diagnostics']) {
          await page.getByTestId(`tab-${tab}`).click();
          await expectReadable(page, `tab-${tab}`);
          if (tab === 'diagnostics') {
            await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
          }
          expect(await overflowAt(page), tab).toEqual([]);
        }
      } finally {
        await mock.close();
      }
    });
  }

  test('80 px, the width OBS gives a new panel: only the line shows', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, mock.port, 80);
      await expect(page.getByTestId('narrow-hint')).toHaveText(HINT);
      await expect(page.getByTestId('narrow-hint')).toBeVisible();
      for (const id of ['tab-live', 'pane-live']) await expect(page.getByTestId(id)).toBeHidden();
      expect(await overflowAt(page)).toEqual([]);
      await page.setViewportSize({ width: 320, height: 600 });
      await expect(page.getByTestId('narrow-hint')).toBeHidden();
      await expect(page.getByTestId('tab-live')).toBeVisible();
    } finally {
      await mock.close();
    }
  });

  test('300 px and wider: no line, as drawn', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, mock.port, 300);
      await expect(page.getByTestId('tab-live')).toBeVisible();
      await expect(page.getByTestId('narrow-hint')).toBeHidden();
    } finally {
      await mock.close();
    }
  });
});
