// T10: first-time setup (boards "Wizard-Text", "Wizard-Look",
// "Wizard-Motion", "Wizard-Scene" and "Wizard-Done") and the panel's first
// size (part 1). This file imports '@playwright/test' directly, not
// tests/helpers/first-run-off.ts, so setup opens by itself as it would for an
// operator.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { startMockObs, type MockObs, type MockInputSeed } from '../helpers/mock-obsws.js';
import { overflowAt, expectReadable } from '../helpers/overflow.js';
import { DEFAULT_STYLE } from '../../src/shared/default-style.js';
import { LOOK_TYPE } from '../../src/shared/overlay-looks.js';
import { PRESET_SCHEMA_VERSION, type Preset } from '../../src/engine/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(__dirname, '../../dist');
const DOCK_URL = pathToFileURL(path.join(DIST, 'dock.html')).href;
const OVERLAY_URL = pathToFileURL(path.join(DIST, 'overlay.html')).href;

const SCENES_TOP_TO_BOTTOM = ['Main', 'Worship', 'Sermon', 'Announcements'];

async function church(extra: { inputs?: MockInputSeed[] } = {}): Promise<MockObs> {
  return startMockObs({
    programScene: 'Main',
    scenes: SCENES_TOP_TO_BOTTOM.slice(1),
    sceneListTopToBottom: SCENES_TOP_TO_BOTTOM,
    ...extra,
  });
}

async function openDock(page: Page, port: number, extra: Record<string, string> = {}): Promise<void> {
  const params = new URLSearchParams({ wsPort: String(port), platform: 'mac', ...extra });
  await page.goto(`${DOCK_URL}?${params.toString()}`);
}

function overlaySeed(name: string, scenes: string[]): MockInputSeed {
  return {
    inputName: name,
    inputKind: 'browser_source',
    inputSettings: { url: OVERLAY_URL, width: 1920, height: 1080, shutdown: false, restart_when_active: false },
    scenes,
  };
}

function savedPreset(): Preset {
  const now = '2026-12-01T10:00:00.000Z';
  return {
    schemaVersion: PRESET_SCHEMA_VERSION,
    id: 'p-existing',
    title: 'Old one',
    description: null,
    startValue: 0,
    finishValue: 10,
    mode: 'manual',
    intervalSeconds: 1,
    template: null,
    style: DEFAULT_STYLE,
    animation: { type: 'none', target: 'number', durationMs: 300 },
    completion: { kind: 'hold' },
    createdAt: now,
    updatedAt: now,
  };
}

async function readPresets(page: Page): Promise<Preset[]> {
  return page.evaluate(() => {
    const raw = window.localStorage.getItem('lc.presets.v1');
    if (raw === null) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed as Preset[];
    return ((parsed as { presets?: Preset[] }).presets ?? []) as Preset[];
  });
}

async function nextStep(page: Page): Promise<void> {
  await page.getByTestId('fr-next').click();
}

test.describe('T10 first-time setup: when it shows', () => {
  test('opens by itself on the first connect, with the tabs hidden', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      await expect(page.getByTestId('first-run')).toBeVisible({ timeout: 5000 });
      await expect(page.getByTestId('fr-step')).toHaveText('Step 1 of 4');
      await expect(page.locator('.tabs')).toBeHidden();
      await expect(page.getByTestId('pane-live')).toBeHidden();
      await expect(page.getByTestId('fr-template')).toHaveValue('HALLELUJAH × {count}');
      await expect(page.getByTestId('fr-start')).toHaveValue('0');
      await expect(page.getByTestId('fr-finish')).toHaveValue('50');
      await expect(page.getByTestId('fr-mode-manual')).toHaveAttribute('aria-pressed', 'true');
      // The live preview shows the words and the start number, off air.
      await expect(page.getByTestId('fr-preview-number')).toHaveText('0');
      await expect(page.getByTestId('fr-preview')).toContainText('HALLELUJAH ×');
      await expect(page.getByTestId('fr-preview')).toContainText('Preview, not on air');
      await page.getByTestId('fr-start').fill('12');
      await expect(page.getByTestId('fr-preview-number')).toHaveText('12');
    } finally {
      await mock.close();
    }
  });

  test('Skip for now goes to Live and never shows it again by itself; Status runs it again', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      await page.getByTestId('fr-skip').click();
      await expect(page.getByTestId('first-run')).toHaveCount(0);
      await expect(page.locator('.tabs')).toBeVisible();
      await expect(page.getByTestId('pane-live')).toBeVisible();
      expect(await page.evaluate(() => window.localStorage.getItem('lc.firstRun.v1'))).toBe('"skipped"');

      await page.reload();
      await expect(page.getByTestId('live-empty')).toBeVisible({ timeout: 5000 });
      await page.waitForTimeout(800);
      await expect(page.getByTestId('first-run')).toHaveCount(0);

      await page.getByTestId('tab-diagnostics').click();
      await page.getByTestId('diag-run-first-run').click();
      await expect(page.getByTestId('first-run')).toBeVisible();
      await expect(page.getByTestId('fr-step')).toHaveText('Step 1 of 4');
      await expect(page.locator('.tabs')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  test('an install that already has presets never sees it unasked, but Status still opens it', async ({ page }) => {
    const mock = await church();
    try {
      await page.addInitScript((p) => {
        if (window.localStorage.getItem('lc.presets.v1') === null) window.localStorage.setItem('lc.presets.v1', JSON.stringify([p]));
      }, savedPreset());
      await openDock(page, mock.port);
      await expect(page.getByTestId('live-start-last')).toBeVisible({ timeout: 5000 });
      await page.waitForTimeout(800);
      await expect(page.getByTestId('first-run')).toHaveCount(0);
      await page.getByTestId('tab-diagnostics').click();
      await page.getByTestId('diag-run-first-run').click();
      await expect(page.getByTestId('first-run')).toBeVisible();
    } finally {
      await mock.close();
    }
  });

  test('a computer that has started a count before never sees it unasked', async ({ page }) => {
    const mock = await church();
    try {
      await page.addInitScript(() => {
        window.localStorage.setItem('lc.session.v1', JSON.stringify({ ended: true, revision: 3 }));
      });
      await openDock(page, mock.port);
      await expect(page.getByTestId('live-empty')).toBeVisible({ timeout: 5000 });
      await page.waitForTimeout(800);
      await expect(page.getByTestId('first-run')).toHaveCount(0);
    } finally {
      await mock.close();
    }
  });

  test('not connected: it waits for the first connect', async ({ page }) => {
    const mock = await church();
    const port = mock.port;
    await mock.close();
    await openDock(page, port);
    await expect(page.getByTestId('pane-live')).toBeVisible({ timeout: 5000 });
    await page.waitForTimeout(1500);
    await expect(page.getByTestId('first-run')).toHaveCount(0);
  });

  test('Reset everything brings it back on the next connect', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      await page.getByTestId('fr-skip').click();
      await page.getByTestId('tab-diagnostics').click();
      await page.getByTestId('diag-reset-all').click();
      await page.getByTestId('reset-all-confirm').click();
      await expect(page.getByTestId('diag-reset-done')).toBeVisible({ timeout: 8000 });
      expect(await page.evaluate(() => window.localStorage.getItem('lc.firstRun.v1'))).toBeNull();
      // Reset reconnects with the saved port, which here is not the mock's,
      // so open the panel again on the mock's port: a first connect again.
      await openDock(page, mock.port);
      await expect(page.getByTestId('first-run')).toBeVisible({ timeout: 8000 });
    } finally {
      await mock.close();
    }
  });
});

test.describe('T10 first-time setup: the steps', () => {
  test('step 1 checks Start and Finish before Next', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      await page.getByTestId('fr-finish').fill('0');
      await nextStep(page);
      await expect(page.getByTestId('fr-range-error')).toHaveText('Start and Finish must be different');
      await expect(page.getByTestId('fr-step')).toHaveText('Step 1 of 4');
      await page.getByTestId('fr-finish').fill('abc');
      await expect(page.getByTestId('fr-range-error')).toContainText('Enter whole numbers');
      await page.getByTestId('fr-finish').fill('20');
      await expect(page.getByTestId('fr-range-error')).toBeHidden();
      // Automatic asks how often.
      await page.getByTestId('fr-mode-automatic').click();
      await expect(page.getByTestId('fr-interval')).toBeVisible();
      await nextStep(page);
      await expect(page.getByTestId('fr-step')).toHaveText('Step 2 of 4');
    } finally {
      await mock.close();
    }
  });

  test('step 2: three looks with pictures, three sizes; Back keeps the answers', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      await page.getByTestId('fr-template').fill('AMEN {count}');
      await nextStep(page);
      await expect(page.getByRole('heading', { name: 'Where should it show?' })).toBeVisible();
      for (const look of ['lowerThird', 'centre', 'cornerBadge']) {
        await expect(page.getByTestId(`fr-look-${look}`).locator('.fr-thumb')).toBeVisible();
      }
      await expect(page.getByTestId('fr-look-lowerThird')).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByTestId('fr-look-lowerThird')).toContainText('Best for most services.');
      await expect(page.getByTestId('fr-size-medium')).toHaveAttribute('aria-pressed', 'true');
      await page.getByTestId('fr-look-cornerBadge').click();
      await page.getByTestId('fr-size-small').click();
      await expect(page.getByTestId('fr-look-cornerBadge')).toHaveAttribute('aria-checked', 'true');
      await page.getByTestId('fr-back').click();
      await expect(page.getByTestId('fr-template')).toHaveValue('AMEN {count}');
      await nextStep(page);
      await expect(page.getByTestId('fr-look-cornerBadge')).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByTestId('fr-size-small')).toHaveAttribute('aria-pressed', 'true');
    } finally {
      await mock.close();
    }
  });

  test('step 3: Pop is suggested and picked; the preview plays the choice and Play it again replays it', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      await nextStep(page);
      await nextStep(page);
      await expect(page.getByRole('heading', { name: 'How should it move?' })).toBeVisible();
      await expect(page.getByTestId('fr-motion-pop')).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByTestId('fr-motion-pop')).toContainText('Suggested');
      // The preview shows the first count, so the motion has something to show.
      await expect(page.getByTestId('fr-preview-number')).toHaveText('1');
      const animationsAfter = async (action: () => Promise<void>): Promise<number> => {
        await action();
        return page.evaluate(() => document.querySelector('[data-testid="fr-preview-number"]')!.getAnimations().length);
      };
      expect(await animationsAfter(() => page.getByTestId('fr-motion-fade').click())).toBeGreaterThan(0);
      await page.waitForTimeout(400);
      expect(await animationsAfter(() => page.getByTestId('fr-play-again').click())).toBeGreaterThan(0);
      await page.getByTestId('fr-motion-none').click();
      await page.waitForTimeout(400);
      expect(await animationsAfter(() => page.getByTestId('fr-play-again').click())).toBe(0);
    } finally {
      await mock.close();
    }
  });

  test('step 4 lists the real scenes in OBS order, with the Program scene picked and tagged', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      for (let i = 0; i < 3; i++) await nextStep(page);
      await expect(page.getByRole('heading', { name: 'Add it to a scene' })).toBeVisible();
      await expect(page.getByTestId('fr-scene')).toHaveText([/Main/, /Worship/, /Sermon/, /Announcements/]);
      const main = page.locator('[data-testid="fr-scene"][data-scene="Main"]');
      await expect(main).toHaveAttribute('aria-checked', 'true');
      await expect(main.getByTestId('fr-in-program')).toHaveText('In Program now');
      await expect(page.getByTestId('fr-add')).toHaveText('Add to Main');
      await page.locator('[data-testid="fr-scene"][data-scene="Sermon"]').click();
      await expect(page.getByTestId('fr-add')).toHaveText('Add to Sermon');
      await expect(page.getByTestId('fr-studio-mode')).toHaveCount(0);
    } finally {
      await mock.close();
    }
  });

  test('step 4 says when Studio Mode is on', async ({ page }) => {
    const mock = await church();
    try {
      mock.setStudioMode(true);
      await openDock(page, mock.port);
      for (let i = 0; i < 3; i++) await nextStep(page);
      await expect(page.getByTestId('fr-studio-mode')).toHaveText(
        'Studio Mode is on, so the counter reaches Program at your next Transition.',
      );
    } finally {
      await mock.close();
    }
  });

  test('add to a scene: creates the overlay password-free in the picked scene', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      for (let i = 0; i < 3; i++) await nextStep(page);
      await page.locator('[data-testid="fr-scene"][data-scene="Worship"]').click();
      await page.getByTestId('fr-add').click();
      await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
      expect([...mock.inputs.keys()].filter((n) => n.startsWith('Live Counter Overlay'))).toEqual(['Live Counter Overlay']);
      expect(mock.sceneItems.get('Worship')!.map((i) => i.sourceName)).toContain('Live Counter Overlay');
      expect(mock.sceneItems.get('Main')!.map((i) => i.sourceName)).not.toContain('Live Counter Overlay');
      expect(String(mock.inputs.get('Live Counter Overlay')!.inputSettings.url)).not.toContain('pw=');
      await expect(page.getByTestId('fr-check-scene')).toHaveText('Counter added to Worship, as a lower third');
    } finally {
      await mock.close();
    }
  });

  test('add to a scene that already has the overlay fixes it, never a second one', async ({ page }) => {
    const mock = await church({ inputs: [overlaySeed('Live Counter Overlay', ['Main'])] });
    try {
      mock.inputs.get('Live Counter Overlay')!.inputSettings.width = 800;
      await openDock(page, mock.port);
      for (let i = 0; i < 3; i++) await nextStep(page);
      await page.getByTestId('fr-add').click();
      await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
      expect([...mock.inputs.keys()]).toEqual(['Live Counter Overlay']);
      expect(mock.sceneItems.get('Main')!.filter((i) => i.sourceName === 'Live Counter Overlay')).toHaveLength(1);
      expect(mock.inputs.get('Live Counter Overlay')!.inputSettings.width).toBe(1920);
      expect(mock.requestLog).toContain('SetInputSettings');
    } finally {
      await mock.close();
    }
  });

  test('add to a scene when the overlay is in another scene adds that same source', async ({ page }) => {
    const mock = await church({ inputs: [overlaySeed('Live Counter Overlay', ['Sermon'])] });
    try {
      await openDock(page, mock.port);
      for (let i = 0; i < 3; i++) await nextStep(page);
      await page.getByTestId('fr-add').click();
      await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
      expect([...mock.inputs.keys()]).toEqual(['Live Counter Overlay']);
      expect(mock.sceneItems.get('Main')!.map((i) => i.sourceName)).toEqual(['Live Counter Overlay']);
      expect(mock.sceneItems.get('Sermon')!.map((i) => i.sourceName)).toEqual(['Live Counter Overlay']);
      await expect(page.getByTestId('fr-check-scene')).toHaveText('Counter added to Main, as a lower third');
    } finally {
      await mock.close();
    }
  });

  test('not connected at step 4: Try now, or Do this later and Ready says it is not in a scene yet', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      await expect(page.getByTestId('first-run')).toBeVisible({ timeout: 5000 });
      await mock.close();
      for (let i = 0; i < 3; i++) await nextStep(page);
      await expect(page.getByTestId('fr-not-connected')).toContainText('Not connected to OBS', { timeout: 5000 });
      await expect(page.getByTestId('fr-try-now')).toBeVisible();
      await page.getByTestId('fr-later').click();
      await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
      await expect(page.getByTestId('fr-check-connected')).toHaveText('Not connected to OBS yet');
      await expect(page.getByTestId('fr-check-scene')).toHaveText("The counter isn't in a scene yet. Add it from Live before you start.");
      await page.getByTestId('fr-without').click();
      await expect(page.getByTestId('pane-live')).toBeVisible();
    } finally {
      await mock.close().catch(() => undefined);
    }
  });
});

test.describe('T10 first-time setup: Ready and after', () => {
  test('Save and go to Live saves the preset as chosen and shows it as LAST USED, before any count', async ({ page }) => {
    const mock = await church();
    try {
      await openDock(page, mock.port);
      await page.getByTestId('fr-template').fill('AMEN × {count}');
      await page.getByTestId('fr-start').fill('5');
      await page.getByTestId('fr-finish').fill('25');
      await nextStep(page);
      await page.getByTestId('fr-look-centre').click();
      await page.getByTestId('fr-size-large').click();
      await nextStep(page);
      await page.getByTestId('fr-motion-slideUp').click();
      await nextStep(page);
      await page.getByTestId('fr-add').click();
      await expect(page.getByTestId('fr-check-connected')).toHaveText('Connected to OBS');
      await expect(page.getByTestId('fr-check-scene')).toHaveText('Counter added to Main, in the centre');
      await expect(page.getByTestId('fr-check-keys')).toHaveText('Keys ready: +1 is Ctrl Option =');
      await expect(page.getByTestId('fr-name')).toHaveValue('Sunday service');
      await page.getByTestId('fr-name').fill('');
      await page.getByTestId('fr-save').click();
      await expect(page.getByTestId('fr-name-error')).toHaveText('Give the preset a name.');
      await page.getByTestId('fr-name').fill('Sunday service');
      await page.getByTestId('fr-save').click();

      await expect(page.getByTestId('first-run')).toHaveCount(0);
      await expect(page.getByTestId('pane-live')).toBeVisible();
      await expect(page.getByTestId('live-start-last')).toContainText('LAST USED');
      await expect(page.getByTestId('live-start-last')).toContainText('Start Sunday service');
      // Before a count: nothing started.
      await expect(page.getByTestId('live-empty')).toBeVisible();

      const presets = await readPresets(page);
      expect(presets).toHaveLength(1);
      const p = presets[0]!;
      expect(p.title).toBe('Sunday service');
      expect(p.template).toBe('AMEN × {count}');
      expect([p.startValue, p.finishValue, p.mode]).toEqual([5, 25, 'manual']);
      expect(p.style.look).toBe('centre');
      expect(p.style.numberSizePx).toBe(Math.round(LOOK_TYPE.centre.numberSizePx * 1.33));
      expect(p.style.textSizePx).toBe(Math.round(LOOK_TYPE.centre.textSizePx * 1.33));
      expect(p.animation.type).toBe('slideUp');
      expect(await page.evaluate(() => window.localStorage.getItem('lc.firstRun.v1'))).toBe('"done"');
    } finally {
      await mock.close();
    }
  });

  test('the three sizes: Small, Medium and Large scale the look', async ({ page }) => {
    const mock = await church();
    try {
      const sizes: Record<string, number> = {};
      await openDock(page, mock.port);
      for (const size of ['small', 'medium', 'large'] as const) {
        // The first run opens by itself; the others from Status.
        if (size !== 'small') {
          await page.getByTestId('tab-diagnostics').click();
          await page.getByTestId('diag-run-first-run').click();
        }
        await expect(page.getByTestId('first-run')).toBeVisible({ timeout: 5000 });
        await nextStep(page);
        await page.getByTestId(`fr-size-${size}`).click();
        await nextStep(page);
        await nextStep(page);
        await page.getByTestId('fr-add').click();
        await page.getByTestId('fr-save').click();
        await expect(page.getByTestId('pane-live')).toBeVisible();
        const presets = await readPresets(page);
        sizes[size] = presets[presets.length - 1]!.style.numberSizePx;
      }
      const base = LOOK_TYPE.lowerThird.numberSizePx;
      expect(sizes).toEqual({ small: Math.round(base * 0.75), medium: base, large: Math.round(base * 1.33) });
    } finally {
      await mock.close();
    }
  });

  test('nothing goes on air by surprise: the overlay in Program shows nothing until Start, which asks first', async ({ page, context }) => {
    const mock = await church();
    try {
      const overlay = await context.newPage();
      await overlay.goto(`${OVERLAY_URL}?port=${mock.port}`);
      await openDock(page, mock.port, { livePollMs: '200', liveFreshnessMs: '400' });
      for (let i = 0; i < 3; i++) await nextStep(page);
      await page.getByTestId('fr-add').click();
      await page.getByTestId('fr-save').click();
      await expect(page.getByTestId('live-start-last')).toBeVisible();
      // In Program and showing: OBS says viewers can see the source.
      mock.setSourceActive('Live Counter Overlay', { active: true, showing: true });
      await page.waitForTimeout(1500);
      await expect(overlay.getByTestId('overlay-content')).toHaveCount(0);
      // Start from Live goes through the on-air confirm.
      await page.getByTestId('live-start-last').click();
      await expect(page.getByTestId('live-safety-layer')).toBeVisible();
      await expect(page.getByTestId('live-safety-layer')).toContainText('Start Sunday service on air?');
      await expect(overlay.getByTestId('overlay-content')).toHaveCount(0);
      await page.getByTestId('safety-proceed').click();
      await expect(overlay.getByTestId('overlay-number')).toHaveText('0', { timeout: 5000 });
    } finally {
      await mock.close();
    }
  });
});

// The tabs at narrow widths are in t10-panel-size.spec.ts; these are the
// setup steps.
test.describe('T10 part 1: setup at any size', () => {
  for (const width of [160, 240]) {
    test(`${width} px wide: every setup step fits and the line says how to widen it`, async ({ page }) => {
      const mock = await church();
      try {
        await page.setViewportSize({ width, height: 600 });
        await openDock(page, mock.port);
        await expect(page.getByTestId('narrow-hint')).toHaveText("Drag the panel's edge to make it wider.");
        await expect(page.getByTestId('narrow-hint')).toBeVisible();
        // Every setup step fits the width and stays readable.
        for (let i = 0; i < 4; i++) {
          expect(await overflowAt(page), `setup step ${i + 1}`).toEqual([]);
          if (i < 3) {
            await expectReadable(page, 'fr-next');
            await nextStep(page);
          }
        }
        await page.getByTestId('fr-scene').first().click();
        await page.getByTestId('fr-add').click();
        await expect(page.getByTestId('fr-save')).toBeVisible();
        expect(await overflowAt(page), 'ready').toEqual([]);
        await expectReadable(page, 'fr-save');
        await page.getByTestId('fr-without').click();
        for (const tab of ['live', 'presets', 'setup', 'diagnostics']) {
          await page.getByTestId(`tab-${tab}`).click();
          await expectReadable(page, `tab-${tab}`);
          if (tab === 'diagnostics') {
            await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
          }
          expect(await overflowAt(page), tab).toEqual([]);
        }
        await page.setViewportSize({ width: 320, height: 600 });
        await expect(page.getByTestId('narrow-hint')).toBeHidden();
      } finally {
        await mock.close();
      }
    });
  }

  test('under 160 px (OBS gives a new dock 80 px): only the line that says how to widen it shows', async ({ page }) => {
    const mock = await church();
    try {
      await page.setViewportSize({ width: 80, height: 535 });
      await openDock(page, mock.port);
      await expect(page.getByTestId('narrow-hint')).toBeVisible();
      await expect(page.getByTestId('first-run')).toBeHidden();
      for (const id of ['tab-live', 'pane-live', 'pane-first-run']) await expect(page.getByTestId(id)).toBeHidden();
      expect(await overflowAt(page)).toEqual([]);
      // Wider, and setup is there, waiting where it was.
      await page.setViewportSize({ width: 320, height: 535 });
      await expect(page.getByTestId('narrow-hint')).toBeHidden();
      await expect(page.getByTestId('first-run')).toBeVisible();
    } finally {
      await mock.close();
    }
  });

  test('a short dock: the footer stays on screen and the step scrolls', async ({ page }) => {
    const mock = await church();
    try {
      await page.setViewportSize({ width: 320, height: 380 });
      await openDock(page, mock.port);
      await nextStep(page);
      const next = page.getByTestId('fr-next');
      await expect(next).toBeInViewport();
      await page.getByTestId('fr-size-large').scrollIntoViewIfNeeded();
      await expect(page.getByTestId('fr-size-large')).toBeInViewport();
      await expect(next).toBeInViewport();
    } finally {
      await mock.close();
    }
  });
});
