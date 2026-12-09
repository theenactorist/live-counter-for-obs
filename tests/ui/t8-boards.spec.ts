// T8 part 8: every Live board reachable with the mock OBS, as drawn in
// docs/audit/t8/design/Panel-*.dc.html. The confirm on and off air
// (live.spec, presets-setup.spec), the jump sheet (live.spec), file export
// and import (presets-setup.spec "T8 part 5"), the three looks
// (presets-setup.spec "T8 part 7") and Status (diagnostics.spec "T8 part 6")
// are tested where they live; this file covers the Live boards that had no
// test of their own: before a count, the +1 key hint on both systems,
// automatic, finished, not connected, and the short dock at 300 x 300.
import { test, expect } from '../helpers/first-run-off.js';
import type { Page } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { startMockObs, type MockObs } from '../helpers/mock-obsws.js';
import { openStatusFolds } from '../helpers/open-folds';
import { BRIDGE_CHANNEL_INPUT, BRIDGE_SETTINGS_KEY } from '../../src/shared/bridge-contract.js';
import type { BridgeKeyBinding } from '../../src/shared/bridge-contract.js';
import { DEFAULT_STYLE } from '../../src/shared/default-style.js';
import { PRESET_SCHEMA_VERSION, type Preset } from '../../src/engine/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCK_URL = pathToFileURL(path.resolve(__dirname, '../../dist/dock.html')).href;

interface StartCfg {
  startValue: number;
  finishValue: number;
  mode: 'manual' | 'automatic';
  intervalSeconds?: number;
}

async function openDock(page: Page, opts: { port: number; platform?: 'mac' | 'windows'; devhook?: boolean }): Promise<void> {
  const params = new URLSearchParams();
  params.set('wsPort', String(opts.port));
  if (opts.devhook !== false) params.set('devhook', '1');
  if (opts.platform) params.set('platform', opts.platform);
  await page.goto(`${DOCK_URL}?${params.toString()}`);
}

async function startSession(page: Page, cfg: StartCfg): Promise<void> {
  await page.waitForFunction(() => Boolean((window as unknown as { __lc?: unknown }).__lc));
  await page.evaluate((c) => {
    (window as unknown as { __lc: { startSession: (cfg: StartCfg) => void } }).__lc.startSession(c);
  }, cfg);
}

/** The script's hello, as counter-hotkeys.lua writes it to the command channel. */
function injectHello(mock: MockObs, nonce: string, inc?: BridgeKeyBinding | null): void {
  const payload: Record<string, unknown> = { app: 'live-counter', v: 1, cmd: 'hello', nonce };
  if (inc !== undefined) payload.keys = { inc };
  mock.injectEvent('InputSettingsChanged', {
    inputName: BRIDGE_CHANNEL_INPUT,
    inputSettings: { [BRIDGE_SETTINGS_KEY]: JSON.stringify(payload) },
  });
}

function preset(id: string, title: string, start: number, finish: number, updatedAt: string): Preset {
  return {
    schemaVersion: PRESET_SCHEMA_VERSION,
    id,
    title,
    description: null,
    startValue: start,
    finishValue: finish,
    mode: 'manual',
    intervalSeconds: 5,
    template: null,
    style: DEFAULT_STYLE,
    animation: { type: 'none', target: 'number', durationMs: 300 },
    completion: { kind: 'hold' },
    createdAt: updatedAt,
    updatedAt,
  };
}

test.describe('T8 part 8: Live boards', () => {
  test.beforeEach(async ({ context }) => {
    await openStatusFolds(context);
  });

  test('before a count (board Idle): the most recent preset first with no label, the others below; LAST USED after a Start, kept across a reload', async ({
    page,
    context,
  }) => {
    const presets = [
      preset('p-old', 'Morning prayer', 1, 5, '2026-12-01T10:00:00.000Z'),
      preset('p-new', 'Sunday service', 3, 40, '2026-12-04T10:00:00.000Z'),
    ];
    await context.addInitScript((raw) => {
      if (window.sessionStorage.getItem('t8-seeded') === null) {
        window.localStorage.setItem('lc.presets.v1', raw);
        window.sessionStorage.setItem('t8-seeded', '1');
      }
    }, JSON.stringify(presets));
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      const empty = page.getByTestId('live-empty');
      await expect(empty).toContainText('Start a count');
      const last = page.getByTestId('live-start-last');
      // Nothing started yet: no label above the name (T8 V3, never MOST RECENT).
      await expect(last).not.toContainText('MOST RECENT');
      await expect(last).not.toContainText('LAST USED');
      await expect(last).toContainText('Start Sunday service');
      await expect(last).toContainText('3 to 40, manual');
      const rows = page.getByTestId('live-preset-row');
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('Morning prayer');
      await expect(rows.first()).toContainText('1 to 5, manual');
      await expect(page.getByTestId('live-new-count')).toHaveText('+ New count');

      // Off air, a row's Start begins at once.
      await rows.first().getByTestId('live-preset-start').click();
      await expect(page.getByTestId('live-safety-confirm')).toHaveCount(0);
      await expect(page.getByTestId('current-value')).toHaveText('1');
      await expect(page.getByTestId('live-of')).toHaveText('of 5');

      // End it: the card now says LAST USED Morning prayer, and still does after a reload.
      await page.getByTestId('btn-end').click();
      await page.getByTestId('end-hide').click();
      await expect(last).toContainText('LAST USED');
      await expect(last).toContainText('Start Morning prayer');
      await page.reload();
      await expect(page.getByTestId('live-start-last')).toContainText('LAST USED');
      await expect(page.getByTestId('live-start-last')).toContainText('Start Morning prayer');
      await expect(page.getByTestId('live-preset-row').first()).toContainText('Sunday service');
    } finally {
      await mock.close();
    }
  });

  test('before a count with no presets: says how to make one; + New count opens Setup', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await expect(page.getByTestId('live-empty')).toContainText('No presets yet. Make a count in Setup, then save it as a preset.');
      await expect(page.getByTestId('live-start-last')).toHaveCount(0);
      await page.getByTestId('live-new-count').click();
      await expect(page.getByTestId('tab-setup')).toHaveClass(/active/);
    } finally {
      await mock.close();
    }
  });

  for (const platform of ['mac', 'windows'] as const) {
    test(`+1 key hint on ${platform}: the system default, then the key the script reports, then none when cleared`, async ({
      page,
    }) => {
      const mock = await startMockObs();
      try {
        await openDock(page, { port: mock.port, platform });
        await startSession(page, { startValue: 0, finishValue: 10, mode: 'manual' });
        const hint = page.getByTestId('plus-key-hint');
        await expect(hint).toHaveText(platform === 'mac' ? 'Ctrl Option =' : 'Ctrl Alt =');

        injectHello(mock, `hello-${platform}-1`, { key: 'OBS_KEY_F9', control: true, alt: false, shift: true, command: false });
        await expect(hint).toHaveText('Ctrl Shift F9', { timeout: 3000 });

        injectHello(mock, `hello-${platform}-2`, { key: 'OBS_KEY_EQUAL', control: false, alt: true, shift: false, command: true });
        await expect(hint).toHaveText(platform === 'mac' ? 'Option Cmd =' : 'Alt Win =', { timeout: 3000 });

        // Status says the same key.
        await page.getByTestId('tab-diagnostics').click();
        await expect(page.getByTestId('diag-row-hotkeys')).toContainText(
          platform === 'mac' ? 'Keys ready (+1 is Option Cmd =)' : 'Keys ready (+1 is Alt Win =)',
        );
        await page.getByTestId('tab-live').click();

        // The key was cleared in OBS: the hint goes rather than promise a key.
        injectHello(mock, `hello-${platform}-3`, null);
        await expect(hint).toHaveCount(0, { timeout: 3000 });
        await expect(page.getByTestId('btn-plus')).toContainText('+1');
      } finally {
        await mock.close();
      }
    });
  }

  test('automatic (board Auto): chips say Automatic, Running then Paused; the rate shows', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port });
      await startSession(page, { startValue: 0, finishValue: 100, mode: 'automatic', intervalSeconds: 2 });
      await expect(page.getByTestId('live-root')).toHaveAttribute('data-mode', 'automatic');
      await expect(page.getByTestId('chip-mode')).toHaveText('Automatic');
      await expect(page.getByTestId('chip-direction')).toHaveText('Counting up');
      await expect(page.getByTestId('auto-rate')).toBeVisible();
      await expect(page.getByTestId('btn-plus')).toHaveCount(0);

      await page.getByTestId('auto-start').click();
      await expect(page.getByTestId('chip-state')).toHaveText('Running');
      await page.getByTestId('auto-pause').click();
      await expect(page.getByTestId('chip-state')).toHaveText('Paused');
    } finally {
      await mock.close();
    }
  });

  test('finished (board Finished): Reached N, what happens next, +1 says Finished at N and is off', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port });
      await startSession(page, { startValue: 0, finishValue: 3, mode: 'manual' });
      await expect(page.getByTestId('live-finished-card')).toHaveCount(0);
      for (let i = 0; i < 3; i++) await page.getByTestId('btn-plus').click();

      await expect(page.getByTestId('current-value')).toHaveText('3');
      await expect(page.getByTestId('live-root')).toHaveAttribute('data-finished', 'true');
      const card = page.getByTestId('live-finished-card');
      await expect(card).toContainText('Reached 3');
      await expect(card).toContainText('It stays on screen until you hide it.');
      await expect(card).toContainText('You can change this in Setup, under When it reaches 3.');
      await expect(page.getByTestId('chip-state')).toHaveText('Finished');
      await expect(page.getByTestId('plus-key-hint')).toHaveText('Finished at 3');
      await expect(page.getByTestId('btn-plus')).toBeDisabled();
      await expect(page.getByTestId('live-progress-fill')).toHaveAttribute('style', /width: 100%/);

      // -1 takes it back off the finish, and the card goes.
      await page.getByTestId('btn-minus').click();
      await expect(page.getByTestId('live-finished-card')).toHaveCount(0);
    } finally {
      await mock.close();
    }
  });

  test('not connected (board Offline): the card says counting still works, no key hint, +1 still counts', async ({ page }) => {
    const mock = await startMockObs();
    let closed = false;
    try {
      await openDock(page, { port: mock.port, platform: 'mac' });
      await startSession(page, { startValue: 0, finishValue: 10, mode: 'manual' });
      await expect(page.getByTestId('plus-key-hint')).toHaveText('Ctrl Option =');
      await expect(page.getByTestId('live-offline-card')).toHaveCount(0);

      await mock.close();
      closed = true;

      const card = page.getByTestId('live-offline-card');
      await expect(card).toBeVisible({ timeout: 10_000 });
      await expect(card).toContainText('Counting still works with these buttons.');
      await expect(card).toContainText('Your keys and the ON AIR light come back when OBS is connected again.');
      await expect(page.getByTestId('status-chip')).toContainText('NOT CONNECTED');
      await expect(page.getByTestId('status-bar-text')).toHaveText('Trying OBS again every few seconds');
      await expect(page.getByTestId('plus-key-hint')).toHaveCount(0);

      await page.getByTestId('btn-plus').click();
      await expect(page.getByTestId('current-value')).toHaveText('1');
    } finally {
      if (!closed) await mock.close();
    }
  });

  test('short dock at 300 x 300 (board Compact): number beside its bar, +1 -1 Undo in one row, nothing cut off', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await page.setViewportSize({ width: 300, height: 300 });
      await openDock(page, { port: mock.port });
      await startSession(page, { startValue: 0, finishValue: 50, mode: 'manual' });
      await page.getByTestId('btn-plus').click();
      await expect(page.getByTestId('current-value')).toHaveText('1');

      await expect(page.getByTestId('live-of-short')).toBeVisible();
      await expect(page.getByTestId('live-of-short')).toHaveText('of 50, manual');
      await expect(page.getByTestId('live-of')).toBeHidden();
      await expect(page.getByTestId('status-bar-text')).toBeHidden();
      await expect(page.getByTestId('status-chip')).toBeVisible();

      const plus = await page.getByTestId('btn-plus').boundingBox();
      const minus = await page.getByTestId('btn-minus').boundingBox();
      const undo = await page.getByTestId('btn-undo').boundingBox();
      expect(plus && minus && undo).toBeTruthy();
      // One row: the same top, left to right.
      expect(Math.abs(plus!.y - minus!.y)).toBeLessThan(2);
      expect(Math.abs(plus!.y - undo!.y)).toBeLessThan(2);
      expect(plus!.x).toBeLessThan(minus!.x);
      expect(minus!.x).toBeLessThan(undo!.x);
      for (const box of [plus!, minus!, undo!]) {
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.y + box.height).toBeLessThanOrEqual(300);
      }
      for (const id of ['btn-plus', 'btn-minus', 'btn-undo']) {
        await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    } finally {
      await mock.close();
    }
  });
});
