import { test, expect, firstRunOff } from '../helpers/first-run-off.js';
import type { Page } from '@playwright/test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { startMockObs, type MockObs } from '../helpers/mock-obsws.js';
import { ObsWsClient } from '../../src/protocol/obsws-client.js';
import { Bus } from '../../src/protocol/bus.js';
import { VERSION } from '../../src/shared/version.js';
import { BRIDGE_CHANNEL_INPUT, BRIDGE_SETTINGS_KEY } from '../../src/shared/bridge-contract.js';
import { openStatusFolds } from '../helpers/open-folds';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCK_URL = pathToFileURL(path.resolve(__dirname, '../../dist/dock.html')).href;
// T2: an overlay Browser Source in the SAME folder as the dock under test, so
// fixtures only show the "old copy" note when a test means them to (those
// use OLD_COPY_OVERLAY_URL instead).
const OVERLAY_SOURCE_URL = pathToFileURL(path.resolve(__dirname, '../../dist/overlay.html')).href;
const OLD_COPY_OVERLAY_URL = 'file:///Users/someone/Desktop/OBS%20Plugin/dist/overlay.html';

async function openDock(
  page: Page,
  opts: {
    port: number;
    devhook?: boolean;
    overlaySilenceMs?: number;
    diagRefreshMs?: number;
    hotkeyStaleMs?: number;
  },
): Promise<void> {
  const params = new URLSearchParams();
  params.set('wsPort', String(opts.port));
  if (opts.devhook !== false) params.set('devhook', '1');
  if (opts.overlaySilenceMs !== undefined) params.set('overlaySilenceMs', String(opts.overlaySilenceMs));
  if (opts.diagRefreshMs !== undefined) params.set('diagRefreshMs', String(opts.diagRefreshMs));
  if (opts.hotkeyStaleMs !== undefined) params.set('hotkeyStaleMs', String(opts.hotkeyStaleMs));
  await page.goto(`${DOCK_URL}?${params.toString()}`);
}

/** Injects a raw InputSettingsChanged event carrying a JSON-encoded hotkey-bridge payload. */
function injectBridgePayload(mock: MockObs, cmd: string, nonce: string): void {
  mock.injectEvent('InputSettingsChanged', {
    inputName: BRIDGE_CHANNEL_INPUT,
    inputSettings: { [BRIDGE_SETTINGS_KEY]: JSON.stringify({ app: 'live-counter', v: 1, cmd, nonce }) },
  });
}

/**
 * Waits until no NEW add-overlay detection scan has started for a beat.
 *
 * The dock seeds its scan from several independent triggers (mount, every
 * `identified`, every Diagnostics tab activation), so right after boot one
 * can still be on the wire. A test that arms a one-shot `failNext` while a
 * scan is in flight is racing which scan eats the failure — the flake this
 * helper removes. `GetInputList` is the per-scan marker: exactly one per scan.
 */
async function settleOverlayScans(mock: MockObs): Promise<void> {
  let last = -1;
  for (let i = 0; i < 30; i++) {
    const n = mock.requestLog.filter((t) => t === 'GetInputList').length;
    if (n === last) return;
    last = n;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Test-side "overlay" on the mock obs-websocket server — sends a real 'hello' over the real transport. */
async function connectTestBus(port: number): Promise<{ bus: Bus; close: () => void }> {
  const client = new ObsWsClient({ url: `ws://127.0.0.1:${port}`, eventSubscriptions: 0 });
  const identified = new Promise<void>((resolve) => {
    const unsub = client.on('identified', () => {
      unsub();
      resolve();
    });
  });
  client.connect();
  await identified;
  const bus = new Bus(client, 'overlay');
  return { bus, close: () => client.close() };
}

test.describe('Diagnostics view', () => {
  test.beforeEach(async ({ context }) => {
    await openStatusFolds(context);
  });

  // T8 part 4: Reset everything keeps its own confirm (it wipes data), and
  // on air that confirm also says what viewers will see.
  test('Reset everything on air: its confirm adds what viewers will see; off air it does not', async ({ page }) => {
    const name = 'Live Counter Overlay';
    const mock = await startMockObs({
      inputs: [{ inputName: name, inputKind: 'browser_source', inputSettings: { url: OVERLAY_SOURCE_URL } }],
    });
    try {
      await page.goto(`${DOCK_URL}?wsPort=${mock.port}&devhook=1&livePollMs=200`);
      await page.waitForFunction(() => Boolean((window as unknown as { __lc?: unknown }).__lc));
      await page.evaluate((cfg) => {
        (window as unknown as { __lc: { startSession: (c: unknown) => void } }).__lc.startSession(cfg);
      }, { startValue: 0, finishValue: 10, mode: 'manual' as const });
      await page.getByTestId('tab-diagnostics').click();
      await page.getByTestId('diag-reset-all').click();
      await expect(page.getByTestId('reset-all-on-air')).toBeHidden();
      await page.getByTestId('reset-all-cancel').click();

      mock.setSourceActive(name, { active: true });
      await page.getByTestId('tab-live').click();
      await expect(page.getByTestId('status-chip')).toHaveText('ON AIR', { timeout: 3000 });
      await page.getByTestId('tab-diagnostics').click();
      await page.getByTestId('diag-reset-all').click();
      await expect(page.getByTestId('reset-all-on-air')).toBeVisible();
      await expect(page.getByTestId('reset-all-on-air')).toHaveText('On air: viewers will see the counter leave the screen.');
      await page.getByTestId('reset-all-cancel').click();
    } finally {
      await mock.close();
    }
  });

  test('banner-ws click deep-links to the Diagnostics tab', async ({ page }) => {
    // Nothing listens on this port — banner-ws shows within its 3s grace window.
    await openDock(page, { port: 39433, devhook: false });
    // T8: on Live the status bar says NOT CONNECTED; banner-ws shows on the other tabs.
    await page.getByTestId('tab-presets').click();
    await expect(page.getByTestId('banner-ws')).toBeVisible({ timeout: 5000 });

    await page.getByTestId('banner-ws').click();

    await expect(page.getByTestId('pane-diagnostics')).toBeVisible();
    await expect(page.getByTestId('tab-diagnostics')).toHaveClass(/active/);
    await expect(page.getByTestId('diag-row-ws')).toBeVisible();
  });

  test('storage row is ok', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-storage')).toHaveAttribute('data-state', 'ok');
      await expect(page.getByTestId('diag-row-storage')).toContainText('Count saved on this computer');
    } finally {
      await mock.close();
    }
  });

  test('websocket row: connected shows ok + "Connected to OBS"', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      const row = page.getByTestId('diag-row-ws');
      await expect(row).toHaveAttribute('data-state', 'ok', { timeout: 5000 });
      await expect(row).toContainText('Connected to OBS');
    } finally {
      await mock.close();
    }
  });

  test('websocket row: unreachable server shows fail + the "Tools → WebSocket Server Settings" fix text', async ({
    page,
  }) => {
    // Nothing listens on this port — the client will never identify.
    await openDock(page, { port: 39411, devhook: false });
    await page.getByTestId('tab-diagnostics').click();
    const row = page.getByTestId('diag-row-ws');
    await expect(row).toHaveAttribute('data-state', 'fail', { timeout: 5000 });
    await expect(row).toContainText('Tools → WebSocket Server Settings');
  });

  test('websocket row: wrong password shows fail + the "Show Connect Info" fix text', async ({ page }) => {
    const mock = await startMockObs({ password: 'correct-horse-battery-staple' });
    try {
      // Dock connects with the default EMPTY password; the mock requires one.
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      const row = page.getByTestId('diag-row-ws');
      await expect(row).toHaveAttribute('data-state', 'fail', { timeout: 5000 });
      await expect(row).toContainText('Show Connect Info');
      await expect(row).toContainText('Connection settings below');
    } finally {
      await mock.close();
    }
  });

  test('overlay row: warn by default, flips to ok once a hello arrives', async ({ page }) => {
    const mock = await startMockObs();
    try {
      // Shrinks both the "overlay seen" grace window AND the checklist poll
      // interval (which must stay well BELOW the silence window, or the
      // post-hello "ok" period is too narrow for any poll tick to ever land
      // inside it — see diagnostics.ts's `refreshMs` option doc comment).
      await openDock(page, { port: mock.port, overlaySilenceMs: 600, diagRefreshMs: 100, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      const row = page.getByTestId('diag-row-overlay');
      await expect(row).toHaveAttribute('data-state', 'warn', { timeout: 3000 });
      await expect(row).toContainText('The overlay hasn’t answered');

      const { bus, close } = await connectTestBus(mock.port);
      try {
        await bus.send('hello', {});
        await expect(row).toHaveAttribute('data-state', 'ok', { timeout: 1000 });
        await expect(row).toContainText('The overlay is connected');
      } finally {
        close();
      }
    } finally {
      await mock.close();
    }
  });

  test('hotkeys row: never seen this boot renders neutral (never ok/warn/fail)', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      // Connected first: the install hint below only applies once the dock
      // can hear the script at all (see the not-connected test after this).
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });
      const row = page.getByTestId('diag-row-hotkeys');
      // Nothing has actually been verified yet — a green "ok" would
      // misrepresent a bridge that has never been seen this boot.
      await expect(row).toHaveAttribute('data-state', 'neutral');
      await expect(row).toContainText('counter-hotkeys.lua');
      await expect(row).toContainText('Tools → Scripts');

      // Distinct gray styling, not the 'ok' row's green.
      const color = await row.locator('.diag-row-text').evaluate((el) => getComputedStyle(el).color);
      expect(color).toBe('rgb(212, 213, 218)'); // #d4d5da (T8 palette)
      expect(color).not.toBe('rgb(123, 228, 149)'); // #7be495, the 'ok' color
    } finally {
      await mock.close();
    }
  });

  test('hotkeys row: not connected says shortcuts need the OBS connection, not the install hint', async ({ page }) => {
    // Nothing listens on this port. Hotkey presses reach the dock only
    // through obs-websocket, so telling the operator to add the script
    // (which may already be installed) would send them the wrong way.
    await openDock(page, { port: 39453, devhook: false });
    await page.getByTestId('tab-diagnostics').click();
    await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'fail', { timeout: 5000 });
    const row = page.getByTestId('diag-row-hotkeys');
    await expect(row).toHaveAttribute('data-state', 'warn');
    await expect(row).toContainText('The keys need the OBS connection');
    await expect(row).not.toContainText('counter-hotkeys.lua');
  });

  test('hotkeys row: flips to ok once a hello arrives, then to warn once it goes stale', async ({ page }) => {
    const mock = await startMockObs();
    try {
      // Same shrink-both-thresholds pattern as the overlay row test above:
      // hotkeyStaleMs must stay well ABOVE diagRefreshMs (or the "ok" window
      // is too narrow for any poll tick to land inside it) and small enough
      // that the "warn" transition doesn't require a real 90s wait.
      await openDock(page, { port: mock.port, hotkeyStaleMs: 600, diagRefreshMs: 100, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      const row = page.getByTestId('diag-row-hotkeys');
      await expect(row).toHaveAttribute('data-state', 'neutral');

      injectBridgePayload(mock, 'hello', 'hb-1');
      await expect(row).toHaveAttribute('data-state', 'ok', { timeout: 1000 });
      await expect(row).toContainText('Keys ready');

      await expect(row).toHaveAttribute('data-state', 'warn', { timeout: 3000 });
      await expect(row).toContainText('The keys have gone quiet');
    } finally {
      await mock.close();
    }
  });

  test('settings form: save persists port+password to lc.settings.v1 and reconnects', async ({ page }) => {
    const mock1 = await startMockObs();
    const mock2 = await startMockObs();
    try {
      await openDock(page, { port: mock1.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      await page.getByTestId('settings-port').fill(String(mock2.port));
      await page.getByTestId('settings-password').fill('new-pass');
      await page.getByTestId('settings-save').click();

      const stored = await page.evaluate(() => window.localStorage.getItem('lc.settings.v1'));
      expect(JSON.parse(stored ?? '{}')).toMatchObject({ wsPort: mock2.port, wsPassword: 'new-pass' });

      await expect.poll(() => mock2.clients()).toBeGreaterThan(0);
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });
    } finally {
      await mock1.close();
      await mock2.close();
    }
  });

  test('settings form: an out-of-range port shows an inline error and does not reconnect', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      await page.getByTestId('settings-port').fill('999999');
      await page.getByTestId('settings-save').click();

      await expect(page.getByTestId('diag-settings-error')).toBeVisible();
      // Still connected to the ORIGINAL port — no reconnect was triggered.
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok');
    } finally {
      await mock.close();
    }
  });

  test('overlay URL generator: copy produces file://.../overlay.html?port=<p>&pw=<password>', async ({
    page,
    context,
  }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.getByTestId('settings-password').fill('sekret pass');

      // T9 (R2 Q2): the field shows the password masked...
      const urlValue = await page.getByTestId('diag-overlay-url').inputValue();
      expect(urlValue).toMatch(/^file:\/\/.*\/overlay\.html\?/);
      expect(urlValue).not.toContain('sekret');
      const shown = new URLSearchParams(urlValue.split('?')[1]);
      expect(shown.get('port')).toBe(String(mock.port));
      expect(shown.get('pw')).toBe('******');

      // ...and Copy overlay URL copies the full address.
      await page.getByTestId('diag-copy-overlay-url').click();
      await expect(page.getByTestId('copy-confirm')).toBeVisible();
      const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
      expect(clipboardText).toMatch(/^file:\/\/.*\/overlay\.html\?/);
      expect(clipboardText.split('?')[0]).toBe(urlValue.split('?')[0]);
      const query = new URLSearchParams(clipboardText.split('?')[1]);
      expect(query.get('port')).toBe(String(mock.port));
      expect(query.get('pw')).toBe('sekret pass');
    } finally {
      await mock.close();
    }
  });

  test('dock URL: copy produces the dock\'s own current URL', async ({ page, context }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      const dockUrlValue = await page.getByTestId('diag-dock-url').inputValue();
      expect(dockUrlValue).toBe(page.url());

      await page.getByTestId('diag-copy-dock-url').click();
      await expect(page.getByTestId('copy-confirm')).toBeVisible();
      const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
      expect(clipboardText).toBe(dockUrlValue);
    } finally {
      await mock.close();
    }
  });

  test('event log renders rejected commands with reasons, newest first', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port }); // devhook on by default
      await page.waitForFunction(() => Boolean((window as unknown as { __lc?: unknown }).__lc));
      await page.evaluate((cfg) => {
        (window as unknown as { __lc: { startSession: (c: unknown) => void } }).__lc.startSession(cfg);
      }, { startValue: 0, finishValue: 10, mode: 'manual' as const });

      // A duplicate nonce is rejected by the controller regardless of what
      // the real UI otherwise gates client-side — a clean, deterministic way
      // to produce a real 'rejected' log entry via the exposed controller.
      await page.evaluate(() => {
        const lc = (
          window as unknown as { __lc: { controller: { dispatch: (c: { type: string; nonce: string }) => unknown } } }
        ).__lc;
        const nonce = crypto.randomUUID();
        lc.controller.dispatch({ type: 'increment', nonce });
        lc.controller.dispatch({ type: 'increment', nonce });
      });

      await page.getByTestId('tab-diagnostics').click();
      const log = page.getByTestId('diag-log');
      await expect(log).toContainText('rejected', { timeout: 5000 });
      await expect(log).toContainText('duplicate-nonce');

      // Newest-first: the rejection (the LAST thing logged) is the first line.
      const firstLineText = await log.locator('.diag-log-line').first().textContent();
      expect(firstLineText).toContain('rejected');
      expect(firstLineText).toContain('duplicate-nonce');
    } finally {
      await mock.close();
    }
  });

  test('event log: an operator selection inside the log survives the periodic poll (no destructive rebuild)', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      // Shrinks the poll interval so several ticks land well within the
      // test's own timeout — proving this isn't just "got lucky between
      // two rebuilds" but genuinely never rebuilds while selected.
      await openDock(page, { port: mock.port, diagRefreshMs: 100 }); // devhook on
      await page.waitForFunction(() => Boolean((window as unknown as { __lc?: unknown }).__lc));
      await page.evaluate(() => {
        const lc = (
          window as unknown as { __lc: { controller: { dispatch: (c: { type: string; nonce: string }) => unknown } } }
        ).__lc;
        const nonce = crypto.randomUUID();
        lc.controller.dispatch({ type: 'increment', nonce });
        lc.controller.dispatch({ type: 'increment', nonce }); // duplicate -> a real log line to select
      });

      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-log').locator('.diag-log-line').first()).toBeVisible();

      // T8 (R1 Q1): find the line and select it inside ONE evaluate, and tag
      // the exact node selected. Under full-suite load a poll tick could land
      // between a separate elementHandle() lookup and the select step, so the
      // handle pointed at a line the rebuild had already replaced and the test
      // failed for a reason that was not the bug it guards against.
      const selected = await page.evaluate(() => {
        const line = document.querySelector('[data-testid="diag-log"] .diag-log-line');
        if (!line) return false;
        line.setAttribute('data-t8-selected', '1');
        const range = document.createRange();
        range.selectNodeContents(line);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        return document.contains(line) && sel !== null && sel.rangeCount === 1;
      });
      expect(selected).toBe(true);

      // Several 100ms poll ticks pass. Without the selection guard, a
      // `textContent = ''` rebuild would have detached the selected node (and
      // destroyed the selection) many times over by now.
      await page.waitForTimeout(900);

      const stillAttached = await page.evaluate(() => document.querySelector('[data-t8-selected="1"]') !== null);
      expect(stillAttached).toBe(true);
    } finally {
      await mock.close();
    }
  });

  test('Copy diagnostics puts version + checklist states + recent log on the clipboard', async ({ page, context }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      await page.getByTestId('diag-copy-log').click();
      await expect(page.getByTestId('copy-confirm')).toBeVisible();

      const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
      expect(clipboardText).toContain(VERSION);
      expect(clipboardText).toContain('OBS WebSocket: ok');
      expect(clipboardText).toContain('Storage: ok');
      expect(clipboardText).toContain('Event log');

      // Task 3.1 — the Hotkeys line now mirrors its real state, same shape
      // as every other row; nothing has been sent this test, so it must read
      // 'neutral', never a false "ok".
      expect(clipboardText).toContain('Hotkeys: neutral.');
      expect(clipboardText).not.toContain('Hotkeys: ok');

      // T2: no installer file here, so the settings count as typed.
      expect(clipboardText).toContain('Connection: typed in this panel');
    } finally {
      await mock.close();
    }
  });

  test('overlay URL generator: a password with reserved query characters (&, =, #) round-trips through the real overlay page', async ({
    page,
    context,
  }) => {
    const trickyPassword = 'a&b=c#d';
    const mock = await startMockObs({ password: trickyPassword });
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      // Fill only — do NOT click Save (that would reconnect the DOCK
      // itself; this test is about what the GENERATED overlay URL carries,
      // read directly off the live preview).
      await page.getByTestId('settings-password').fill(trickyPassword);

      // T9: the field masks the password, so take the address the operator
      // would paste: the one Copy overlay URL puts on the clipboard.
      await page.getByTestId('diag-copy-overlay-url').click();
      await expect(page.getByTestId('copy-confirm')).toBeVisible();
      const urlValue = await page.evaluate(() => navigator.clipboard.readText());
      expect(new URLSearchParams(urlValue.split('?')[1]).get('pw')).toBe(trickyPassword);

      const overlayPage = await context.newPage();
      try {
        await overlayPage.goto(urlValue);
        // The overlay's own `?pw=` parsing (src/overlay/main.ts) hands
        // ObsWsClient whatever it extracted. If that extraction dropped or
        // mangled any of `&`/`=`/`#`, the mock's password check would
        // reject the identify and the overlay would never send 'hello'.
        await expect
          .poll(() =>
            mock.broadcasts.some((b) => {
              const d = b.eventData as { kind?: string; source?: string } | undefined;
              return d?.kind === 'hello' && d?.source === 'overlay';
            }),
          )
          .toBe(true);
      } finally {
        await overlayPage.close();
      }
    } finally {
      await mock.close();
    }
  });

  test('storage row: a failing localStorage.setItem shows fail state + text', async ({ page }) => {
    const mock = await startMockObs();
    try {
      // Patches Storage.prototype (covers window.localStorage, since
      // localStorage is an instance of Storage) BEFORE any page script
      // runs, so DockStorage's own writes and the diagnostics probe both
      // see a consistently throwing store for the whole test.
      await page.addInitScript(() => {
        Storage.prototype.setItem = () => {
          throw new Error('quota exceeded (test)');
        };
      });
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      const row = page.getByTestId('diag-row-storage');
      await expect(row).toHaveAttribute('data-state', 'fail');
      await expect(row).toContainText('won’t let the panel save');
    } finally {
      await mock.close();
    }
  });

  test('banner-ws is keyboard-accessible: focus + Enter deep-links to the Diagnostics tab', async ({ page }) => {
    // Nothing listens on this port — banner-ws shows within its 3s grace window.
    await openDock(page, { port: 39444, devhook: false });
    // T8: on Live the status bar says NOT CONNECTED; banner-ws shows on the other tabs.
    await page.getByTestId('tab-presets').click();
    const banner = page.getByTestId('banner-ws');
    await expect(banner).toBeVisible({ timeout: 5000 });
    await expect(banner).toHaveAttribute('role', 'button');
    await expect(banner).toHaveAttribute('tabindex', '0');

    await banner.focus();
    await page.keyboard.press('Enter');

    await expect(page.getByTestId('pane-diagnostics')).toBeVisible();
    await expect(page.getByTestId('tab-diagnostics')).toHaveClass(/active/);
  });

  // --- Task 2.10, item 4: settings-paste ----------------------------------
  // Real-world driver (controller clarification): OBS browser docks do NOT
  // deliver Cmd/Ctrl+V to their contents, so pasting a websocket password is
  // otherwise impossible for an operator testing this in real OBS.

  test('settings-paste fills the password field from the clipboard', async ({ page, context }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.evaluate(() => navigator.clipboard.writeText('sekret-from-clipboard'));
      await page.getByTestId('settings-paste').click();

      await expect(page.getByTestId('settings-password')).toHaveValue('sekret-from-clipboard');
      // diagnostics.ts builds its DOM once and toggles `.hidden` in place
      // (see the file's own module doc comment) rather than conditionally
      // rendering — same convention as its sibling diag-settings-error, so
      // this asserts hidden rather than absent.
      await expect(page.getByTestId('settings-paste-error')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  test('settings-paste shows an inline error and leaves the field untouched when the clipboard read is rejected', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      // Monkey-patch BEFORE any page script runs — same pattern as the
      // export-clipboard-failure test in presets-setup.spec.ts — so the
      // dock's own paste handler sees a consistently-rejecting clipboard.
      await page.addInitScript(() => {
        navigator.clipboard.readText = () => Promise.reject(new Error('denied (test)'));
      });
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.getByTestId('settings-password').fill('unchanged');
      await page.getByTestId('settings-paste').click();

      await expect(page.getByTestId('settings-paste-error')).toBeVisible();
      await expect(page.getByTestId('settings-paste-error')).toContainText('Paste is blocked inside OBS on this computer. Type it instead.');
      await expect(page.getByTestId('settings-password')).toHaveValue('unchanged');
    } finally {
      await mock.close();
    }
  });

  // Checklist B2 (real OBS 32.2.2, CEF 127 on macOS): the dock's
  // navigator.clipboard.readText() neither resolves nor rejects there, so
  // the Paste button used to do nothing at all. It must stop waiting and say
  // what to do instead.
  test('settings-paste stops waiting on a clipboard read that never settles: the hint shows within 3 s and the field is untouched', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await page.addInitScript(() => {
        navigator.clipboard.readText = () => new Promise<string>(() => {});
      });
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.getByTestId('settings-password').fill('unchanged');
      await page.getByTestId('settings-paste').click();

      await expect(page.getByTestId('settings-paste-error')).toBeVisible({ timeout: 3000 });
      await expect(page.getByTestId('settings-paste-error')).toHaveText(
        'Paste is blocked inside OBS on this computer. Type it instead.',
      );
      await expect(page.getByTestId('settings-password')).toHaveValue('unchanged');
    } finally {
      await mock.close();
    }
  });

  test('settings-paste with an empty clipboard read shows the same inline error and leaves the field untouched', async ({
    page,
    context,
  }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.evaluate(() => navigator.clipboard.writeText(''));
      await page.getByTestId('settings-password').fill('unchanged');
      await page.getByTestId('settings-paste').click();

      await expect(page.getByTestId('settings-paste-error')).toBeVisible();
      await expect(page.getByTestId('settings-paste-error')).toContainText('Paste is blocked inside OBS on this computer. Type it instead.');
      await expect(page.getByTestId('settings-password')).toHaveValue('unchanged');
    } finally {
      await mock.close();
    }
  });

  // --- Review fix: stale settings-paste-error must clear, not linger ------
  // (reviewer-confirmed: both only reset when Paste is clicked again, so a
  // stale "type it in manually" hint kept showing after the operator had
  // already acted on it.)

  test('settings-paste-error disappears as soon as the operator types into the password field (no save needed)', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await page.addInitScript(() => {
        navigator.clipboard.readText = () => Promise.reject(new Error('denied (test)'));
      });
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.getByTestId('settings-paste').click();
      await expect(page.getByTestId('settings-paste-error')).toBeVisible();

      await page.getByTestId('settings-password').pressSequentially('typed');
      await expect(page.getByTestId('settings-paste-error')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  test('settings-paste-error clears on Save even when the port is invalid (the port error shows instead)', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await page.addInitScript(() => {
        navigator.clipboard.readText = () => Promise.reject(new Error('denied (test)'));
      });
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.getByTestId('settings-paste').click();
      await expect(page.getByTestId('settings-paste-error')).toBeVisible();

      await page.getByTestId('settings-port').fill('999999');
      await page.getByTestId('settings-save').click();

      await expect(page.getByTestId('diag-settings-error')).toBeVisible();
      await expect(page.getByTestId('settings-paste-error')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  // --- Task 2.12: add-overlay-to-scene ------------------------------------
  // Driver: operator feedback after testing in real OBS — once connected,
  // the dock can add + configure the overlay Browser Source itself instead
  // of making the operator do it by hand.

  test('add-overlay: disabled while not identified', async ({ page }) => {
    // Nothing listens on this port — the client never identifies.
    await openDock(page, { port: 39461, devhook: false });
    await page.getByTestId('tab-diagnostics').click();
    await expect(page.getByTestId('add-overlay')).toBeDisabled();
  });

  test('add-overlay: creates exactly one CreateInput with the expected settings payload', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });
      await expect(page.getByTestId('add-overlay')).toBeEnabled();

      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-confirm')).toBeVisible({ timeout: 5000 });
      await expect(page.getByTestId('add-overlay-confirm')).toContainText('Overlay added to');

      const creates = mock.requestPayloads.filter((r) => r.type === 'CreateInput');
      expect(creates).toHaveLength(1);
      const payload = creates[0]!.data;
      expect(payload.inputKind).toBe('browser_source');
      expect(payload.inputName).toBe('Live Counter Overlay');
      const settings = payload.inputSettings as Record<string, unknown>;
      expect(String(settings.url)).toContain('overlay.html');
      expect(settings.width).toBe(1920);
      expect(settings.height).toBe(1080);
      expect(settings.shutdown).toBe(false);
      expect(settings.is_local_file).toBe(false);
      expect(settings.restart_when_active).toBe(false);
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: width/height follow a non-default GetVideoSettings', async ({ page }) => {
    const mock = await startMockObs({ videoSettings: { baseWidth: 2560, baseHeight: 1440 } });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-confirm')).toBeVisible({ timeout: 5000 });

      const creates = mock.requestPayloads.filter((r) => r.type === 'CreateInput');
      const settings = creates[0]!.data.inputSettings as Record<string, unknown>;
      expect(settings.width).toBe(2560);
      expect(settings.height).toBe(1440);
    } finally {
      await mock.close();
    }
  });

  // Gate fix wave (Ruling A item 3): a second click no longer mutates on its
  // own. Reconfiguring a source the operator already owns now goes through an
  // inline confirmation that names exactly what will change — the label
  // promised a fix, and a fix is what happens, but only after Apply.
  test('add-overlay: a second click offers a Fix confirmation and, on Apply, updates instead of duplicating', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-confirm')).toBeVisible({ timeout: 5000 });
      expect(mock.requestLog.filter((t) => t === 'CreateInput')).toHaveLength(1);
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay');

      await page.getByTestId('add-overlay').click();
      // Nothing has gone out yet — the confirmation names the input and the
      // exact dimensions it is about to force, and warns about the reload.
      const fixConfirm = page.getByTestId('add-overlay-fix-confirm');
      await expect(fixConfirm).toBeVisible();
      await expect(fixConfirm).toContainText("'Live Counter Overlay'");
      await expect(fixConfirm).toContainText('1920×1080');
      await expect(fixConfirm).toContainText('reload it on air');
      expect(mock.requestLog.filter((t) => t === 'SetInputSettings')).toHaveLength(0);

      await page.getByTestId('add-overlay-fix-apply').click();
      await expect(page.getByTestId('add-overlay-confirm')).toHaveText('Overlay settings updated', { timeout: 5000 });

      // Still exactly one CreateInput ever — the confirmed second click went
      // through SetInputSettings instead, on the overlay it just made.
      expect(mock.requestLog.filter((t) => t === 'CreateInput')).toHaveLength(1);
      expect(mock.requestLog.filter((t) => t === 'SetInputSettings').length).toBeGreaterThanOrEqual(1);
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: Cancel on the Fix confirmation sends nothing at all', async ({ page }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Hand-added counter',
          inputKind: 'browser_source',
          inputSettings: { url: `${OVERLAY_SOURCE_URL}?port=4455`, width: 800, height: 600 },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-fix-confirm')).toBeVisible();
      await page.getByTestId('add-overlay-fix-cancel').click();
      await expect(page.getByTestId('add-overlay-fix-confirm')).toBeHidden();

      expect(mock.requestLog.filter((t) => t === 'SetInputSettings')).toHaveLength(0);
      expect(mock.requestLog.filter((t) => t === 'CreateInput')).toHaveLength(0);
      // The operator's hand-tuned size is untouched.
      expect(mock.inputs.get('Hand-added counter')?.inputSettings.width).toBe(800);
    } finally {
      await mock.close();
    }
  });

  // --- Gate fix wave (Ruling A item 1): the label is truthful BEFORE the
  // first click. The reported defect: a fresh mount always read "Add overlay
  // to my scene", so the operator who had already added the source by hand
  // was promised an addition and got a reconfiguration.

  test('add-overlay: a pre-existing overlay in the program scene makes the button read "Fix the overlay" before any click', async ({
    page,
  }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'My own counter source',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1280, height: 720 },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      // Detection is by SETTINGS URL, not by name — a hand-added source under
      // any name is still found.
      await expect(page.getByTestId('add-overlay')).toBeEnabled();
      // Nothing was mutated merely by looking.
      expect(mock.requestLog.filter((t) => t === 'SetInputSettings')).toHaveLength(0);
      expect(mock.requestLog.filter((t) => t === 'CreateInput')).toHaveLength(0);
    } finally {
      await mock.close();
    }
  });

  // --- Gate fix wave (Ruling A item 2 + test gap 1): cross-scene cases.
  // GetInputList is scene-collection-GLOBAL, so before this wave an overlay
  // living in another scene was updated in place, "Overlay settings updated"
  // was reported, and the program scene stayed empty — the operator went
  // live with no counter.

  test('add-overlay: an overlay in ANOTHER scene reads "Add overlay to this scene", names that scene, and adds the existing source here', async ({
    page,
  }) => {
    const mock = await startMockObs({
      programScene: 'Starting Soon',
      scenes: ['Starting Soon', 'Main'],
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
          scenes: ['Main'], // NOT in the program scene
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await expect(page.getByTestId('add-overlay')).toHaveText('Add overlay to this scene', { timeout: 5000 });
      await expect(page.getByTestId('add-overlay-note')).toContainText("already exists in 'Main'");
      await expect(page.getByTestId('add-overlay-note')).toContainText("'Starting Soon'");

      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-confirm')).toContainText('Overlay added to Starting Soon', {
        timeout: 5000,
      });

      // The EXISTING source was added to the program scene...
      expect(mock.sceneItems.get('Starting Soon')?.map((i) => i.sourceName)).toEqual(['Live Counter Overlay']);
      // ...exactly once, with no duplicate input minted...
      expect(mock.requestLog.filter((t) => t === 'CreateInput')).toHaveLength(0);
      expect(mock.requestLog.filter((t) => t === 'CreateSceneItem')).toHaveLength(1);
      expect(mock.inputs.size).toBe(1);
      // ...and the other scene's copy was neither moved nor reconfigured.
      expect(mock.sceneItems.get('Main')?.map((i) => i.sourceName)).toEqual(['Live Counter Overlay']);
      expect(mock.requestLog.filter((t) => t === 'SetInputSettings')).toHaveLength(0);
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: once the existing source is in this scene, the button becomes the Fix path (never a second input)', async ({
    page,
  }) => {
    const mock = await startMockObs({
      programScene: 'Starting Soon',
      scenes: ['Starting Soon', 'Main'],
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
          scenes: ['Main'],
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Add overlay to this scene', { timeout: 5000 });
      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-confirm')).toBeVisible({ timeout: 5000 });

      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay');
      await expect(page.getByTestId('add-overlay-note')).toBeHidden();
      expect(mock.requestLog.filter((t) => t === 'CreateInput')).toHaveLength(0);
    } finally {
      await mock.close();
    }
  });

  // --- Gate fix wave (F6): a half-read scene is inconclusive, never "none".
  // Skipping a failing GetInputSettings used to risk missing the REAL overlay
  // and creating a duplicate "Live Counter Overlay 2" in the live scene.

  test('add-overlay: a failing GetInputSettings during the scan disables the button and offers a re-check, creating nothing', async ({
    page,
  }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      // Arms the failure for the NEXT scan, then forces one by re-activating
      // the tab — deterministic about WHICH scan sees it, unlike arming it
      // before boot and racing the identify-driven scan.
      await settleOverlayScans(mock);
      mock.failNext('GetInputSettings', 500, 'transient (test)');
      await page.getByTestId('tab-live').click();
      await page.getByTestId('tab-diagnostics').click();

      await expect(page.getByTestId('add-overlay-retry')).toBeVisible({ timeout: 5000 });
      await expect(page.getByTestId('add-overlay')).toBeDisabled();
      await expect(page.getByTestId('add-overlay')).not.toHaveText('Add overlay to my scene');
      await expect(page.getByTestId('add-overlay-error')).toContainText("Couldn't check your scene");
      expect(mock.requestLog.filter((t) => t === 'CreateInput')).toHaveLength(0);

      // The retry re-scans cleanly (the forced failure is one-shot) and lands
      // on the truthful verdict.
      await page.getByTestId('add-overlay-retry').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await expect(page.getByTestId('add-overlay-retry')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  // --- Gate fix wave (Ruling B): no credentials in what gets written --------

  test('add-overlay: the URL written into the scene collection carries NO password', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      // A password IS configured for this dock — the point is that it still
      // never reaches the Browser Source's settings.
      await page.getByTestId('settings-password').fill('super-secret-pass');
      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-confirm')).toBeVisible({ timeout: 5000 });

      const creates = mock.requestPayloads.filter((r) => r.type === 'CreateInput');
      const writtenUrl = String((creates[0]!.data.inputSettings as Record<string, unknown>).url);
      expect(writtenUrl).toContain('overlay.html');
      expect(writtenUrl).not.toContain('pw=');
      expect(writtenUrl).not.toContain('super-secret-pass');
      // The non-default port IS carried (it is not a secret, and it keeps the
      // websocket path usable for a custom-port setup).
      expect(writtenUrl).toContain(`port=${mock.port}`);

      // The MANUAL copy path still offers the credentialed URL, distinctly
      // labelled — the two are different URLs on purpose.
      // T9: shown with the password masked; the copy holds it.
      const previewUrl = await page.getByTestId('diag-overlay-url').inputValue();
      expect(previewUrl).toContain('pw=******');
      expect(previewUrl).not.toContain('super-secret-pass');
      await expect(page.getByTestId('diag-copy-overlay-url')).toContainText('with password');
      await expect(page.getByTestId('add-overlay-url-note')).toContainText('password-free');
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: the written URL follows the port the operator has TYPED, matching the URL preview above it', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      // Typed but deliberately NOT saved: the preview updates on every
      // keystroke, so the write must come from the same source of truth
      // rather than the value this mount happened to boot with.
      await page.getByTestId('settings-port').fill('4499');
      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-confirm')).toBeVisible({ timeout: 5000 });

      const creates = mock.requestPayloads.filter((r) => r.type === 'CreateInput');
      const writtenUrl = String((creates[0]!.data.inputSettings as Record<string, unknown>).url);
      expect(writtenUrl).toContain('port=4499');
      const previewUrl = await page.getByTestId('diag-overlay-url').inputValue();
      expect(previewUrl).toContain('port=4499');
    } finally {
      await mock.close();
    }
  });

  // --- Gate fix wave (L4 / AC 23): a denied clipboard write surfaces the
  // select-to-copy fallback instead of nothing at all.

  test('copy buttons: a denied clipboard write shows the manual-copy hint and no false "Copied!"', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await page.addInitScript(() => {
        navigator.clipboard.writeText = () => Promise.reject(new Error('denied (test)'));
      });
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.getByTestId('diag-copy-overlay-url').click();
      await expect(page.getByTestId('copy-fallback')).toBeVisible();
      await expect(page.getByTestId('copy-fallback')).toContainText('Copy blocked');
      await expect(page.getByTestId('copy-confirm')).toBeHidden();

      // The URL's own text is selected, so the operator's Cmd/Ctrl+C works.
      const selected = await page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>('[data-testid="diag-overlay-url"]');
        return input === null ? '' : input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0);
      });
      expect(selected).toContain('overlay.html');

      // Same for the dock URL and the diagnostics dump.
      await page.getByTestId('diag-copy-dock-url').click();
      await expect(page.getByTestId('copy-fallback')).toBeVisible();
      await page.getByTestId('diag-copy-log').click();
      await expect(page.getByTestId('copy-fallback')).toBeVisible();
      await expect(page.getByTestId('copy-confirm')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: a name collision with an unrelated existing input suffixes " 2"', async ({ page }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          // Deliberately NOT the overlay — no overlay.html in its URL — so
          // detection genuinely misses it and a create is genuinely
          // attempted (and genuinely rejected) against this name.
          inputSettings: { url: 'https://example.com/unrelated', width: 640, height: 480 },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay-confirm')).toBeVisible({ timeout: 5000 });

      const creates = mock.requestPayloads.filter((r) => r.type === 'CreateInput');
      expect(creates.length).toBeGreaterThanOrEqual(2);
      expect(creates[0]!.data.inputName).toBe('Live Counter Overlay');
      expect(creates[creates.length - 1]!.data.inputName).toBe('Live Counter Overlay 2');
      expect(mock.inputs.has('Live Counter Overlay 2')).toBe(true);
      // The unrelated original input was left alone, not overwritten.
      expect(mock.inputs.get('Live Counter Overlay')?.inputSettings.url).toBe('https://example.com/unrelated');
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: a failing CreateInput (not a name collision) surfaces add-overlay-error, nothing partially created', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      mock.failNext('CreateInput', 500, 'boom (test)');
      await page.getByTestId('add-overlay').click();

      await expect(page.getByTestId('add-overlay-error')).toBeVisible({ timeout: 5000 });
      await expect(page.getByTestId('add-overlay-error')).toContainText('boom (test)');
      await expect(page.getByTestId('add-overlay-confirm')).toBeHidden();
      expect(mock.inputs.size).toBe(0);
    } finally {
      await mock.close();
    }
  });

  // --- Review fix (Critical 1): the two entry points (this button and the
  // Live tab's `live-add-overlay` mirror) previously tracked "in flight"
  // independently — clicking Diagnostics' button, switching tabs, and
  // clicking the mirror before the first scan resolved raced two
  // CreateInputs, the second colliding into a genuine duplicate ("Live
  // Counter Overlay 2") in the live scene. Fix: a shared, coalesced lock
  // (diagnostics.ts module scope) that both buttons read and both disable
  // from.

  test('add-overlay: clicking both entry points during the same in-flight call coalesces into exactly one CreateInput, and cross-disables the other button', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      // Widens the in-flight window (real localhost round trips are far too
      // fast otherwise) so the cross-tab click below genuinely lands while
      // Diagnostics' own request sequence is still unresolved, rather than
      // this test merely getting lucky about ordering.
      mock.delayResponsesFor('GetVideoSettings', 1000);

      await page.getByTestId('add-overlay').click();
      await expect(page.getByTestId('add-overlay')).toBeDisabled();

      await page.getByTestId('tab-live').click();
      await expect(page.getByTestId('live-empty')).toBeVisible();
      const mirrorBtn = page.getByTestId('live-add-overlay');
      // The shared lock disables the OTHER entry point too — this is the
      // actual fix; the reported bug depended on this button staying
      // clickable while Diagnostics' own call was still in flight.
      await expect(mirrorBtn).toBeDisabled();

      // T8 V3: once the shared call resolves the overlay is in the scene and
      // healthy, so the Live block goes away (Fix stays in Status) rather
      // than offering a second request.
      await expect(mirrorBtn).toHaveCount(0, { timeout: 5000 });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      // Exactly one CreateInput ever, from Diagnostics' original click.
      expect(mock.requestLog.filter((t) => t === 'CreateInput')).toHaveLength(1);
      expect(mock.requestLog.filter((t) => t === 'SetInputSettings')).toHaveLength(0);
    } finally {
      await mock.close();
    }
  });

  // --- Task 2.14: Reset everything (PRD §9, AC 26) ------------------------

  async function allLcKeys(page: Page): Promise<string[]> {
    return page.evaluate(() => Object.keys(window.localStorage).filter((k) => k.startsWith('lc.')));
  }

  test('reset-all: the button is guarded by an inline confirm naming what will be destroyed; Cancel changes nothing', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port }); // devhook on
      await page.waitForFunction(() => Boolean((window as unknown as { __lc?: unknown }).__lc));
      await page.evaluate((cfg) => {
        (window as unknown as { __lc: { startSession: (c: unknown) => void } }).__lc.startSession(cfg);
      }, { startValue: 0, finishValue: 10, mode: 'manual' as const });

      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-reset-all-confirm')).toBeHidden();

      await page.getByTestId('diag-reset-all').click();
      const confirm = page.getByTestId('diag-reset-all-confirm');
      await expect(confirm).toBeVisible();
      // Names what is destroyed — settings, presets, session, snapshot, log.
      await expect(confirm).toContainText('setting');
      await expect(confirm).toContainText('preset');
      await expect(confirm).toContainText('session');
      await expect(confirm).toContainText('snapshot');
      await expect(confirm).toContainText('log');

      await page.getByTestId('reset-all-cancel').click();
      await expect(confirm).toBeHidden();

      // Nothing was cleared — the session created above is still there.
      const keysAfterCancel = await allLcKeys(page);
      expect(keysAfterCancel.some((k) => k === 'lc.session.v1')).toBe(true);
      await page.getByTestId('tab-live').click();
      await expect(page.getByTestId('current-value')).toHaveText('0');
    } finally {
      await mock.close();
    }
  });

  test('reset-all: confirming clears every lc.* key, clears the persistent mirror, and re-boots to first-run state without a page navigation', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port }); // devhook on
      await page.waitForFunction(() => Boolean((window as unknown as { __lc?: unknown }).__lc));
      await page.evaluate((cfg) => {
        (window as unknown as { __lc: { startSession: (c: unknown) => void } }).__lc.startSession(cfg);
      }, { startValue: 0, finishValue: 10, mode: 'manual' as const });

      // Seed a preset too, so lc.presets.v1 (+ its own mirror slot) is
      // populated alongside the session.
      await page.evaluate(() => {
        const now = new Date().toISOString();
        const preset = {
          schemaVersion: 2,
          id: 'reset-test-preset',
          title: 'Reset Test',
          description: null,
          startValue: 0,
          finishValue: 10,
          mode: 'manual',
          intervalSeconds: 1,
          template: null,
          style: {
            fontFamily: 'Inter',
            fontWeight: 700,
            numberSizePx: 96,
            textSizePx: 24,
            numberColor: '#ffffff',
            textColor: '#cccccc',
            alignH: 'center',
            alignV: 'middle',
            outline: null,
            shadow: null,
            background: null,
            paddingPx: 8,
            layout: 'numberOnly',
          },
          animation: { type: 'none', target: 'number', durationMs: 300 },
          completion: { kind: 'hold' },
          createdAt: now,
          updatedAt: now,
        };
        window.localStorage.setItem('lc.presets.v1', JSON.stringify([preset]));
      });

      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      const keysBefore = await allLcKeys(page);
      expect(keysBefore.length).toBeGreaterThan(0);
      // Final gate wave, ruling C — `lc.presentation.v1` (written by the
      // startSession above) is a NEW key since this test was written. Reset
      // enumerates every `lc.*` key rather than a hardcoded list, so it is
      // covered automatically — asserted explicitly here so the coverage is
      // verified, not assumed.
      expect(keysBefore).toContain('lc.presentation.v1');

      // A marker on `window` itself — survives an in-place JS re-boot but is
      // wiped by any real page navigation (location.reload() included). This
      // is the test-visible proof the brief requires: "re-boot through the
      // existing boot() path — do not location.reload()".
      await page.evaluate(() => {
        (window as unknown as { __resetTestMarker?: string }).__resetTestMarker = 'still-here';
      });

      await page.getByTestId('diag-reset-all').click();
      await page.getByTestId('reset-all-confirm').click();

      // Every lc.* key is gone.
      await expect.poll(() => allLcKeys(page)).toEqual([]);

      // The persistent-data mirror (both slots) was cleared too.
      await expect
        .poll(() => mock.persistent.get('OBS_WEBSOCKET_DATA_REALM_GLOBAL/live-counter/session'))
        .toBeNull();
      expect(mock.persistent.get('OBS_WEBSOCKET_DATA_REALM_GLOBAL/live-counter/presets')).toBeNull();

      // Still the same `window` — an in-place re-boot, never a navigation.
      const marker = await page.evaluate(() => (window as unknown as { __resetTestMarker?: string }).__resetTestMarker);
      expect(marker).toBe('still-here');

      // Back to first-run: the confirmation banner shows (still on the
      // Diagnostics tab — boot() never touches tab activation), the
      // connection settings reset to the built-in default too (so the fresh
      // boot no longer targets this test's mock port at all — a genuinely
      // untouched install's own experience), Live shows the first-run
      // connect card instead of any session, and the preset list is empty.
      await expect(page.getByTestId('diag-reset-done')).toBeVisible();
      await expect(page.getByTestId('diag-reset-done')).toHaveText('Everything cleared. The dock is back to first-run.');

      await page.getByTestId('tab-live').click();
      await expect(page.getByTestId('connect-card')).toBeVisible();
      await expect(page.getByTestId('current-value')).toHaveCount(0);

      await page.getByTestId('tab-presets').click();
      await expect(page.getByTestId('presets-empty')).toBeVisible();
    } finally {
      await mock.close();
    }
  });

  test('reset-all: never throws and still clears local storage when OBS is unreachable (mirror clearing degrades silently)', async ({
    page,
  }) => {
    // Nothing listens on this port — the client never identifies, so the
    // mirror half of the reset has nothing to talk to.
    await openDock(page, { port: 39477 }); // devhook on
    await page.waitForFunction(() => Boolean((window as unknown as { __lc?: unknown }).__lc));
    await page.evaluate((cfg) => {
      (window as unknown as { __lc: { startSession: (c: unknown) => void } }).__lc.startSession(cfg);
    }, { startValue: 0, finishValue: 10, mode: 'manual' as const });

    await page.getByTestId('tab-diagnostics').click();
    await page.getByTestId('diag-reset-all').click();
    await page.getByTestId('reset-all-confirm').click();

    await expect.poll(() => allLcKeys(page)).toEqual([]);
    await expect(page.getByTestId('diag-reset-done')).toBeVisible();
  });

  // Fix wave (review Important 1) — the OLD controller/timer must be
  // stopped BEFORE storage is cleared, not after. The original sequence
  // cleared localStorage + awaited the (real websocket round-trip) mirror
  // clear, THEN rebooted — which only tears down the old controller INSIDE
  // boot(), at the very end. An automatic session's still-running AutoTimer
  // ticks independently of that await; a tick landing in that window calls
  // storage.saveSession() (writing a fresh `lc.session.v1` right back) —
  // the operator was told "everything cleared" and got a resurrected
  // session on the next boot.
  test('reset-all: an automatic session mid-tick does not resurrect after the reset (old controller/timer stopped BEFORE storage is cleared)', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-setup').click();
      await page.getByTestId('setup-start').fill('0');
      await page.getByTestId('setup-finish').fill('1000');
      await page.getByTestId('setup-mode-automatic').click();
      // The fastest available tick (SPEED_LEVELS' own minimum) — the
      // shortest interval in which a still-running timer could land a tick
      // inside the widened window below.
      await page.getByTestId('setup-interval').selectOption('0.25');
      await page.getByTestId('setup-start-session').click();
      await expect(page.getByTestId('tab-live')).toHaveClass(/active/);

      // A freshly-created automatic session starts 'paused' (createSession's
      // own rule), NOT ticking — `auto-start` ("Resume", here) is what
      // actually arms the AutoTimer. Without this click there is no
      // still-running timer for the race below to matter at all.
      await page.getByTestId('auto-start').click();

      // Let it actually start ticking before touching Diagnostics.
      await page.waitForTimeout(400);

      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      // Widens resetPersistentMirror()'s own round trip well past several
      // 0.25s tick intervals — if the old controller/timer were NOT
      // disposed before this await (the bug this test guards against), at
      // least one tick would land in the window and write a fresh session
      // straight back into the storage this action just cleared.
      mock.delayResponsesFor('SetPersistentData', 1200);

      await page.getByTestId('diag-reset-all').click();
      await page.getByTestId('reset-all-confirm').click();

      // Past the delayed mirror clear, with a settle margin — several
      // 0.25s tick intervals have elapsed inside this window.
      await page.waitForTimeout(1600);

      await expect.poll(() => allLcKeys(page)).toEqual([]);

      // Back to first-run on Live too — no resurrected session anywhere.
      await page.getByTestId('tab-live').click();
      await expect(page.getByTestId('connect-card')).toBeVisible();
      await expect(page.getByTestId('current-value')).toHaveCount(0);
    } finally {
      await mock.close();
    }
  });

  // --- Task 2.19: keyboard clipboard everywhere ---------------------------
  // Real-world driver: OBS's Custom Browser Dock never delivers Cmd/Ctrl+V
  // (or C/X/A) to page content on macOS at all — the settings-paste BUTTON
  // above was a stopgap for just this one field; this task makes the
  // keyboard itself work here too, the same as every other text/number/
  // password field in the dock.
  const CLIPBOARD_MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

  test('Cmd/Ctrl+V pastes into settings-password (the keyboard path, not just the Paste button)', async ({
    page,
    context,
  }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      await page.evaluate(() => navigator.clipboard.writeText('keyboard-pasted-secret'));
      await page.getByTestId('settings-password').click();
      await page.keyboard.press(`${CLIPBOARD_MOD}+v`);

      await expect(page.getByTestId('settings-password')).toHaveValue('keyboard-pasted-secret');
    } finally {
      await mock.close();
    }
  });

  // Controller clarification: "Cut/copy on input[type=password]: allow paste
  // and select-all, but REFUSE copy/cut ... never put the password on the
  // clipboard from a keyboard shortcut". The explicit Copy buttons next to a
  // URL remain the only sanctioned copy path. Fix wave (review, M-4): silence
  // on the refused copy/cut used to read as broken (this task's own origin
  // story) — a hint now names why nothing happened.
  test('Cmd/Ctrl+C and Cmd/Ctrl+X on settings-password never put the password on the clipboard (and say why), and Cmd/Ctrl+A still selects it', async ({
    page,
    context,
  }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      // A known sentinel already on the clipboard — if copy/cut were not
      // refused, it would be overwritten by the password below.
      await page.evaluate(() => navigator.clipboard.writeText('sentinel-untouched'));

      const password = page.getByTestId('settings-password');
      await password.fill('super-secret');
      await password.evaluate((el) => (el as HTMLInputElement).setSelectionRange(0, (el as HTMLInputElement).value.length));

      await page.keyboard.press(`${CLIPBOARD_MOD}+c`);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('sentinel-untouched');
      await expect(password).toHaveValue('super-secret');
      await expect(page.getByTestId('clipboard-key-hint')).toBeVisible();
      await expect(page.getByTestId('clipboard-key-hint')).toContainText('Copying the password is disabled');

      await page.keyboard.press(`${CLIPBOARD_MOD}+x`);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('sentinel-untouched');
      // Cut is refused entirely on a password field — the value must survive too.
      await expect(password).toHaveValue('super-secret');
      await expect(page.getByTestId('clipboard-key-hint')).toContainText('Copying the password is disabled');

      // M-5: collapse the selection first — otherwise this assertion would
      // pass even if Cmd/Ctrl+A did nothing at all, since the field was
      // already selected end-to-end by the setSelectionRange() call above.
      await password.evaluate((el) => (el as HTMLInputElement).setSelectionRange(3, 3));
      // Select-all is still allowed on a password field (only copy/cut are refused).
      await page.keyboard.press(`${CLIPBOARD_MOD}+a`);
      const selection = await password.evaluate((el) => {
        const input = el as HTMLInputElement;
        return { start: input.selectionStart, end: input.selectionEnd };
      });
      expect(selection).toEqual({ start: 0, end: 'super-secret'.length });
    } finally {
      await mock.close();
    }
  });

  // I-1 (review): a denied async writeText on Cmd/Ctrl+C must not silently
  // swallow the operator's manual recovery keystroke after the existing
  // "select the text, copy it yourself" fallback (copyFallback/
  // selectFallbackSource in diagnostics.ts) already ran — this handler's own
  // legacy execCommand('copy') fallback is what keeps that recovery reachable
  // once the async Clipboard API is denied for real.
  test('after a denied Copy overlay URL, pressing Cmd/Ctrl+C on the now-selected field either copies via execCommand or shows the blocked hint — never silent nothing', async ({
    page,
    context,
  }) => {
    const mock = await startMockObs();
    try {
      // clipboard-read is granted so the VERIFICATION read below is never
      // itself the reason nothing is observed — only navigator.clipboard.
      // writeText (patched below, simulating a genuinely denied write) is
      // meant to fail here.
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.addInitScript(() => {
        navigator.clipboard.writeText = () => Promise.reject(new Error('denied (test)'));
      });
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      // T9: with a password set, the field shows it masked, and Cmd/Ctrl+C
      // on the field must still copy the full address.
      await page.getByTestId('settings-password').fill('key-pass');

      const shownValue = await page.getByTestId('diag-overlay-url').inputValue();
      expect(shownValue).toContain('pw=******');
      const overlayUrlValue = shownValue.replace('pw=******', 'pw=key-pass');

      await page.getByTestId('diag-copy-overlay-url').click();
      await expect(page.getByTestId('copy-fallback')).toBeVisible(); // existing recovery: field is now selected + focused

      await page.keyboard.press(`${CLIPBOARD_MOD}+c`);

      // Reading back is how we observe whether execCommand('copy') actually
      // landed the URL on the real OS clipboard a moment ago (writeText
      // itself stays patched to reject throughout).
      const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => null));
      const hintVisible = await page.getByTestId('clipboard-key-hint').isVisible().catch(() => false);

      // Assert SOMETHING observable happened — never both absent, which
      // would mean the operator's manual recovery keystroke vanished with
      // no feedback at all (the exact regression this finding guards
      // against).
      expect(clip === overlayUrlValue || hintVisible).toBe(true);
      // T9: whatever landed, it is never the masked placeholder.
      expect(clip ?? '').not.toContain('pw=******');
    } finally {
      await mock.close();
    }
  });

  // T9 (R2 Q2): the field shows `pw=******`, but Cmd/Ctrl+C on it, even on
  // a part of it, copies the whole working address, never the mask.
  test('Cmd/Ctrl+C on the masked overlay-URL field copies the full address', async ({ page, context }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await page.getByTestId('settings-password').fill('keyboard-pass');

      const field = page.getByTestId('diag-overlay-url');
      const shown = await field.inputValue();
      expect(shown).toContain('pw=******');
      await field.click();
      await page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>('[data-testid="diag-overlay-url"]');
        input?.setSelectionRange(input.value.length - 6, input.value.length); // just the mask
      });
      await page.keyboard.press(`${CLIPBOARD_MOD}+c`);

      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(shown.replace('pw=******', 'pw=keyboard-pass'));
    } finally {
      await mock.close();
    }
  });

  // I-2: a mutating combo (paste) must never touch a readonly field, even
  // though the SAME field is a fully legitimate target for Copy (C) and
  // Select-all (A) — see the settings-password test above for those two.
  test('Cmd/Ctrl+V onto the readonly overlay-URL field leaves it unchanged', async ({ page, context }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      const before = await page.getByTestId('diag-overlay-url').inputValue();
      await page.evaluate(() => navigator.clipboard.writeText('should-never-land-here'));
      await page.getByTestId('diag-overlay-url').click();
      await page.keyboard.press(`${CLIPBOARD_MOD}+v`);

      await expect(page.getByTestId('diag-overlay-url')).toHaveValue(before);
    } finally {
      await mock.close();
    }
  });

  // M-6/M-7 (review, cheap regression tests).

  // M-7: a settings-save reconnect tears down and remounts every view via
  // main.ts's boot() — installClipboardKeyboardHandler() must NOT be called
  // again from inside that path, or a single physical keypress would be
  // handled twice (e.g. a pasted value landing in the field twice over).
  test('a settings-save reconnect does not double-install the keyboard handler (one paste inserts the text exactly once)', async ({
    page,
    context,
  }) => {
    const mock = await startMockObs();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();

      // Trigger main.ts's boot() reconnect path (same one settings-save
      // always uses) — this is the moment a second installClipboardKeyboard
      // Handler() call, if one existed, would register a duplicate listener.
      await page.getByTestId('settings-port').fill(String(mock.port));
      await page.getByTestId('settings-save').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      await page.evaluate(() => navigator.clipboard.writeText('once-only'));
      await page.getByTestId('settings-password').click();
      await page.keyboard.press(`${CLIPBOARD_MOD}+v`);

      // A doubled listener would paste this twice ("once-onlyonce-only");
      // exactly one copy landing is what proves the handler is still a
      // singleton after the reconnect.
      await expect(page.getByTestId('settings-password')).toHaveValue('once-only');
    } finally {
      await mock.close();
    }
  });

  // --- Task 3.0: carry-forward fix wave — settings-save during a reset ---
  test('reset-all: a settings-save attempted while the reset is still in flight is refused, and never writes lc.settings.v1', async ({
    page,
  }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('diag-row-ws')).toHaveAttribute('data-state', 'ok', { timeout: 5000 });

      // Widens onResetAll's own resetPersistentMirror() round trip well past
      // the window this test needs to attempt a save inside — the OLD
      // Diagnostics view (boot() only tears it down AFTER this await
      // resolves) is still fully mounted and interactive the whole time.
      mock.delayResponsesFor('SetPersistentData', 1500);

      await page.getByTestId('diag-reset-all').click();
      await page.getByTestId('reset-all-confirm').click();

      // A settings-save attempted WHILE the reset is still in flight.
      await page.getByTestId('settings-port').fill('39999');
      await page.getByTestId('settings-save').click();

      const error = page.getByTestId('diag-settings-error');
      await expect(error).toBeVisible();
      await expect(error).toHaveText('Reset in progress. Try again in a moment.');

      // Never wrote a fresh lc.settings.v1 during the reset.
      expect(await page.evaluate(() => window.localStorage.getItem('lc.settings.v1'))).toBeNull();

      // Past the delayed mirror clear: the reset itself completed normally,
      // and lc.settings.v1 is STILL absent — the refused save left no trace,
      // not merely a delayed one.
      await expect(page.getByTestId('diag-reset-done')).toBeVisible({ timeout: 5000 });
      expect(await page.evaluate(() => window.localStorage.getItem('lc.settings.v1'))).toBeNull();
    } finally {
      await mock.close();
    }
  });

  // --- Task 3.4 (AC 29): source-settings mismatch diagnostic -------------
  // Exactly five checks against the in-scene source: width/height must match
  // the base canvas, shutdown/restart_when_active must be false, and a
  // custom fps below 30 warns. Each issue names its expected value.

  test('add-overlay: a mismatched width/height + shutdown:true on a 1920x1080 project names both issues with expected values', async ({
    page,
  }) => {
    const mock = await startMockObs({
      videoSettings: { baseWidth: 1920, baseHeight: 1080 },
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1280, height: 720, shutdown: true },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      const issues = page.getByTestId('add-overlay-settings-issues');
      await expect(issues).toBeVisible();
      await expect(issues).toContainText('width 1280, expected 1920');
      await expect(issues).toContainText('height 720, expected 1080');
      await expect(issues).toContainText('Shutdown source when not visible');

      // restart_when_active was never set (absent means false) — not named.
      await expect(issues).not.toContainText('Refresh browser when scene becomes active');

      // Copy diagnostics includes the same issues.
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await page.getByTestId('diag-copy-log').click();
      const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
      expect(clipboardText).toContain('width 1280, expected 1920');
      expect(clipboardText).toContain('height 720, expected 1080');
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: restart_when_active:true is named as its own issue', async ({ page }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: {
            url: OVERLAY_SOURCE_URL,
            width: 1920,
            height: 1080,
            restart_when_active: true,
          },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      const issues = page.getByTestId('add-overlay-settings-issues');
      await expect(issues).toBeVisible();
      await expect(issues).toContainText('Refresh browser when scene becomes active');
      await expect(issues).not.toContainText('width');
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: a source matching every recommended setting shows no issues (all-clear)', async ({ page }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      await expect(page.getByTestId('add-overlay-settings-issues')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: fps_custom + fps below 30 warns; fps_custom + fps 30 does not', async ({ page }) => {
    const mockLow = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: {
            url: OVERLAY_SOURCE_URL,
            width: 1920,
            height: 1080,
            fps_custom: true,
            fps: 15,
          },
        },
      ],
    });
    try {
      await openDock(page, { port: mockLow.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      const issues = page.getByTestId('add-overlay-settings-issues');
      await expect(issues).toBeVisible();
      await expect(issues).toContainText('fps 15, expected 30 or higher');
    } finally {
      await mockLow.close();
    }

    const mockOk = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: {
            url: OVERLAY_SOURCE_URL,
            width: 1920,
            height: 1080,
            fps_custom: true,
            fps: 30,
          },
        },
      ],
    });
    try {
      await openDock(page, { port: mockOk.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await expect(page.getByTestId('add-overlay-settings-issues')).toBeHidden();
    } finally {
      await mockOk.close();
    }
  });

  test('add-overlay: the Live tab mirror shows the same settings issues', async ({ page }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1280, height: 720 },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await expect(page.getByTestId('live-add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await expect(page.getByTestId('live-add-overlay-settings-issues')).toContainText('width 1280, expected 1920');
    } finally {
      await mock.close();
    }
  });

  // --- Task 3.4: eye-off note ----------------------------------------------

  test("add-overlay: the in-scene source's eye being off in this scene shows a note", async ({ page }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
          sceneItemEnabled: false,
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      await expect(page.getByTestId('add-overlay-eye-off')).toBeVisible();
      await expect(page.getByTestId('add-overlay-eye-off')).toContainText('hidden in this scene. Click the eye');
    } finally {
      await mock.close();
    }
  });

  test('add-overlay: an eye that is ON shows no eye-off note', async ({ page }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      await expect(page.getByTestId('add-overlay-eye-off')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  // --- Task 3.4 (AC 30): multi-source warning ------------------------------

  test('add-overlay: two browser_source inputs matching the overlay URL warn, naming both; one input shows no warning', async ({
    page,
  }) => {
    const mockTwo = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
        },
        {
          inputName: 'Duplicate Overlay Source',
          inputKind: 'browser_source',
          inputSettings: { url: `${OVERLAY_SOURCE_URL}?port=4455`, width: 1920, height: 1080 },
          // A second scene item so it doesn't collide with the program
          // scene's own item list ordering — membership doesn't matter for
          // this warning (it counts every match in the collection).
          scenes: ['Scene'],
        },
      ],
    });
    try {
      await openDock(page, { port: mockTwo.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      const warning = page.getByTestId('add-overlay-multi-source');
      await expect(warning).toBeVisible();
      await expect(warning).toContainText('The overlay is in 2 sources');
      await expect(warning).toContainText('Live Counter Overlay');
      await expect(warning).toContainText('Duplicate Overlay Source');
      await expect(warning).toContainText('Delete the extra one so ON AIR shows correctly.');
    } finally {
      await mockTwo.close();
    }

    const mockOne = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
        },
      ],
    });
    try {
      await openDock(page, { port: mockOne.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await expect(page.getByTestId('add-overlay-multi-source')).toBeHidden();
    } finally {
      await mockOne.close();
    }
  });

  // --- Task 3.4 (Phase 2 deferred): Fix-confirm credential note ------------

  test('add-overlay: Fix confirmation over a pw=-carrying URL appends the password sentence; a clean URL does not', async ({
    page,
  }) => {
    const mockWithPw = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: {
            url: `${OVERLAY_SOURCE_URL}?port=4455&pw=super-secret`,
            width: 1280,
            height: 720,
          },
        },
      ],
    });
    try {
      await openDock(page, { port: mockWithPw.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      await page.getByTestId('add-overlay').click();
      const fixConfirm = page.getByTestId('add-overlay-fix-confirm');
      await expect(fixConfirm).toBeVisible();
      await expect(fixConfirm).toContainText('WebSocket password');
      await expect(fixConfirm).toContainText('password-free');
    } finally {
      await mockWithPw.close();
    }

    const mockClean = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1280, height: 720 },
        },
      ],
    });
    try {
      await openDock(page, { port: mockClean.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });

      await page.getByTestId('add-overlay').click();
      const fixConfirm = page.getByTestId('add-overlay-fix-confirm');
      await expect(fixConfirm).toBeVisible();
      await expect(fixConfirm).not.toContainText('WebSocket password');
    } finally {
      await mockClean.close();
    }
  });
});

// T2: the overlay address check (improvement review INSTALL-5, T1 Q4). The
// installer moves Live Counter into obs-studio/live-counter/ and leaves
// Browser Sources alone, so an existing overlay can still point at the old
// folder. The note sits in its own slot in both views, apart from the
// "Overlay not rendering" banner and the scan-failed error.
test.describe('overlay address check (T2)', () => {
  test.beforeEach(async ({ context }) => {
    await openStatusFolds(context);
  });

  function oldCopyMock(): Promise<MockObs> {
    return startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OLD_COPY_OVERLAY_URL, width: 1920, height: 1080 },
        },
      ],
    });
  }

  test('an overlay in another folder shows the note in Diagnostics, Live and Copy diagnostics', async ({
    page,
    context,
  }) => {
    const mock = await oldCopyMock();
    try {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      await openDock(page, { port: mock.port, devhook: false });

      // Live (no session): the note sits under the Fix button.
      await expect(page.getByTestId('live-add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await expect(page.getByTestId('live-add-overlay-old-copy')).toHaveText(
        'The overlay points at an old copy of Live Counter.',
      );

      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay');
      await expect(page.getByTestId('add-overlay-old-copy')).toBeVisible();
      await expect(page.getByTestId('add-overlay-old-copy')).toHaveText('The overlay points at an old copy of Live Counter.');
      // Its own slot: the size is right here, so no settings issue shows.
      await expect(page.getByTestId('add-overlay-settings-issues')).toBeHidden();
      await expect(page.getByTestId('add-overlay-error')).toBeHidden();

      await page.getByTestId('diag-copy-log').click();
      await expect(page.getByTestId('copy-confirm')).toBeVisible();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied).toContain('The overlay points at an old copy of Live Counter.');
    } finally {
      await mock.close();
    }
  });

  test('Fix names the new address, repoints the source, and the note clears', async ({ page }) => {
    const mock = await oldCopyMock();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay-old-copy')).toBeVisible({ timeout: 5000 });

      await page.getByTestId('add-overlay').click();
      const fixText = page.getByTestId('add-overlay-fix-text');
      // The mock listens on a non-default port, which the written URL keeps.
      const newAddress = `${OVERLAY_SOURCE_URL}?port=${mock.port}`;
      await expect(fixText).toContainText(`point it at ${newAddress} and`);
      await expect(fixText).toContainText('reload it on air');
      await page.getByTestId('add-overlay-fix-apply').click();

      await expect(page.getByTestId('add-overlay-confirm')).toHaveText('Overlay settings updated', { timeout: 5000 });
      await expect(page.getByTestId('add-overlay-old-copy')).toBeHidden();
      expect(String(mock.inputs.get('Live Counter Overlay')?.inputSettings.url)).toBe(newAddress);

      // T8 V3: fixed and healthy, so Live shows no overlay block at all.
      await page.getByTestId('tab-live').click();
      await expect(page.getByTestId('live-empty')).toBeVisible();
      await expect(page.getByTestId('live-add-overlay')).toHaveCount(0);
      await expect(page.getByTestId('live-add-overlay-old-copy')).toHaveCount(0);
    } finally {
      await mock.close();
    }
  });

  test('an overlay in the dock folder shows no note', async ({ page }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await expect(page.getByTestId('add-overlay-old-copy')).toBeHidden();
      // T8 V3: a healthy overlay needs nothing on Live (Fix stays in Status).
      await page.getByTestId('tab-live').click();
      await expect(page.getByTestId('live-empty')).toBeVisible();
      await expect(page.getByTestId('live-add-overlay')).toHaveCount(0);
      await expect(page.getByTestId('live-add-overlay-old-copy')).toHaveCount(0);
    } finally {
      await mock.close();
    }
  });
});

// T4a: notes that need the operator to act read as warnings (the dock's
// warning colour and a mark), in Diagnostics and on the Live tab; helper
// notes stay neutral grey.
test.describe('warning notes (T4a)', () => {
  test.beforeEach(async ({ context }) => {
    await openStatusFolds(context);
  });

  const WARN_COLOR = 'rgb(255, 214, 153)'; // #ffd699, as .banner-warn
  const STATUS_WARN_COLOR = 'rgb(247, 226, 178)'; // #f7e2b2, the board's warning words
  const HELPER_COLOR = 'rgb(167, 168, 174)'; // #a7a8ae (T8 palette) // #a0a0a0, .diag-note

  test('old copy, settings, eye off and multi-source notes use the warning style; the URL note does not', async ({
    page,
  }) => {
    const mock = await startMockObs({
      inputs: [
        {
          inputName: 'Live Counter Overlay',
          inputKind: 'browser_source',
          inputSettings: { url: OLD_COPY_OVERLAY_URL, width: 1280, height: 720 },
          sceneItemEnabled: false,
        },
        {
          inputName: 'Counter (copy)',
          inputKind: 'browser_source',
          inputSettings: { url: `${OVERLAY_SOURCE_URL}?port=4455`, width: 1920, height: 1080 },
          scenes: ['Other'],
        },
      ],
    });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      const warnIds = ['old-copy', 'settings-issues', 'eye-off', 'multi-source'];

      await expect(page.getByTestId('live-add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      for (const id of warnIds) {
        const note = page.getByTestId(`live-add-overlay-${id}`);
        await expect(note).toBeVisible();
        await expect(note).toHaveClass(/\bdiag-note-warn\b/);
        await expect(note).toHaveCSS('color', WARN_COLOR);
      }

      // T8 part 6: on the Status tab each one is a check row of its own,
      // with the amber dot and warning words, and counts as a thing to check.
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay');
      for (const id of warnIds) {
        const note = page.getByTestId(`add-overlay-${id}`);
        await expect(note).toBeVisible();
        const row = page.locator('li.diag-row', { has: note });
        await expect(row).toHaveAttribute('data-state', 'warn');
        await expect(note).toHaveCSS('color', STATUS_WARN_COLOR);
        await expect(row.locator('.diag-row-dot')).toHaveCSS('background-color', 'rgb(242, 196, 98)');
      }
      await expect(page.getByTestId('status-summary')).toHaveAttribute('data-state', 'warn');
      await expect(page.getByTestId('status-summary-line')).toHaveText('Counting works. Fix the overlay before you go live.');
      // The fix sits in the first row it can fix.
      await expect(page.locator('li.diag-row', { has: page.getByTestId('add-overlay-old-copy') }).getByTestId('status-overlay-fix')).toHaveText(
        'Fix the overlay',
      );
      await expect(page.getByTestId('add-overlay-old-copy')).toHaveText('The overlay points at an old copy of Live Counter.');

      const urlNote = page.getByTestId('add-overlay-url-note');
      await expect(urlNote).not.toHaveClass(/\bdiag-note-warn\b/);
      await expect(urlNote).toHaveCSS('color', HELPER_COLOR);
    } finally {
      await mock.close();
    }
  });
});

// --- T8 part 6: the Status tab as drawn -----------------------------------
test.describe('Status tab (T8 part 6)', () => {
  test.beforeEach(async ({ context }) => {
    await openStatusFolds(context);
  });

  const goodOverlay = {
    inputName: 'Live Counter Overlay',
    inputKind: 'browser_source',
    inputSettings: { url: OVERLAY_SOURCE_URL, width: 1920, height: 1080 },
  };

  test('all good: the summary says so in one plain line', async ({ page }) => {
    const mock = await startMockObs({ inputs: [goodOverlay] });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await expect(page.getByTestId('status-summary')).toHaveAttribute('data-state', 'ok');
      await expect(page.getByTestId('status-summary-title')).toHaveText('All good');
      await expect(page.getByTestId('status-summary-line')).toHaveText('Counting, the overlay and the keys are ready.');
      await expect(page.getByTestId('diag-row-ws')).toHaveText('Connected to OBS');
      await expect(page.getByTestId('diag-row-storage')).toHaveText('Count saved on this computer');
      await expect(page.getByTestId('status-overlay-fix')).toBeHidden();
      // T8 V5: the fold rows show only their chevron; the transport line
      // lives inside Connection settings; Reset everything is red text.
      await expect(page.getByTestId('status-fold-overlay-summary')).toHaveText('Add the overlay to a scene');
      await expect(page.getByTestId('status-fold-connection-summary')).toHaveText('Connection settings');
      await expect(page.getByTestId('status-fold-events-summary')).toHaveText('Recent events');
      await expect(page.getByTestId('diagnostics-checklist').getByTestId('diag-row-transport')).toHaveCount(0);
      await expect(page.getByTestId('status-fold-connection').getByTestId('diag-row-transport')).toContainText(
        'The panel reaches the overlay directly and through OBS.',
        { timeout: 5000 },
      );
      await expect(page.getByTestId('diagnostics-checklist').getByTestId('diag-row-overlay')).toHaveText('The overlay is connected');
      await expect(page.getByTestId('diag-reset-all')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(page.getByTestId('diag-reset-all')).toHaveCSS('color', 'rgb(240, 138, 141)');
    } finally {
      await mock.close();
    }
  });

  test('not connected: "2 things to check", and the line says counting still works', async ({ page }) => {
    const mock = await startMockObs();
    const port = mock.port;
    await mock.close();
    await openDock(page, { port, devhook: false });
    await page.getByTestId('tab-diagnostics').click();
    await expect(page.getByTestId('status-summary-title')).toHaveText('2 things to check');
    await expect(page.getByTestId('status-summary-line')).toHaveText('Counting works. Connect to OBS for the keys and ON AIR.');
    await expect(page.getByTestId('tab-diagnostics')).toHaveAttribute('aria-label', 'Status, 2 things to check');
  });

  test('no overlay in the scene: its row offers Add overlay to my scene, which adds it', async ({ page }) => {
    const mock = await startMockObs();
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('status-overlay-missing')).toHaveText('The overlay isn’t in this scene yet.', { timeout: 5000 });
      const fix = page.getByTestId('status-overlay-fix');
      await expect(fix).toHaveText('Add overlay to my scene');
      await expect(fix).toHaveCSS('background-color', 'rgb(233, 185, 73)'); // gold (T8 V5)
      await expect(page.getByTestId('status-summary-title')).toHaveText('1 thing to check');
      await fix.click();
      await expect(page.getByTestId('add-overlay-confirm')).toContainText('Overlay added to Scene');
      await expect(page.getByTestId('status-overlay-missing')).toBeHidden();
    } finally {
      await mock.close();
    }
  });

  test('the overlay rows refresh by themselves when OBS says its eye or settings changed (T6 Q3)', async ({ page }) => {
    const mock = await startMockObs({ inputs: [goodOverlay] });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await expect(page.getByTestId('add-overlay-eye-off')).toBeHidden();

      // The eye goes off in OBS: no Check again, no tab switch.
      const item = mock.sceneItems.get('Scene')!.find((i) => i.sourceName === 'Live Counter Overlay')!;
      item.sceneItemEnabled = false;
      mock.injectEvent('SceneItemEnableStateChanged', { sceneName: 'Scene', sceneItemId: item.sceneItemId, sceneItemEnabled: false });
      await expect(page.getByTestId('add-overlay-eye-off')).toBeVisible({ timeout: 3000 });
      await expect(page.getByTestId('status-summary-title')).toHaveText('1 thing to check');

      // Its width changes in OBS.
      mock.inputs.get('Live Counter Overlay')!.inputSettings.width = 1280;
      mock.injectEvent('InputSettingsChanged', { inputName: 'Live Counter Overlay', inputSettings: { width: 1280 } });
      await expect(page.getByTestId('add-overlay-settings-issues')).toContainText('width 1280, expected 1920', { timeout: 3000 });
      await expect(page.getByTestId('status-summary-title')).toHaveText('2 things to check');
    } finally {
      await mock.close();
    }
  });

  test('a key press on the command channel does not rescan the scene', async ({ page }) => {
    const mock = await startMockObs({ inputs: [goodOverlay] });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('add-overlay')).toHaveText('Fix the overlay', { timeout: 5000 });
      await page.waitForTimeout(500);
      const before = mock.requestLog.filter((r) => r === 'GetInputList').length;
      for (let i = 0; i < 5; i++) {
        mock.injectEvent('InputSettingsChanged', { inputName: 'LiveCounterCommandChannel', inputSettings: { text: `{"n":${i}}` } });
      }
      await page.waitForTimeout(800);
      expect(mock.requestLog.filter((r) => r === 'GetInputList').length).toBe(before);
    } finally {
      await mock.close();
    }
  });

  // T8 V5 (Q11): while OBS has not answered yet the card says Checking, so
  // a normal start never shows "N things to check" on its way to All good.
  test('connecting never flashes "things to check": Checking, then All good', async ({ page, context }) => {
    await context.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __t8Titles: string[] }).__t8Titles = seen;
      new MutationObserver(() => {
        const t = document.querySelector('[data-testid="status-summary-title"]')?.textContent ?? '';
        if (t !== '' && seen[seen.length - 1] !== t) seen.push(t);
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    const mock = await startMockObs({ inputs: [goodOverlay] });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('status-summary-title')).toHaveText('All good', { timeout: 8000 });
      const titles = await page.evaluate(() => (window as unknown as { __t8Titles: string[] }).__t8Titles);
      expect(titles.filter((t) => /to check/.test(t))).toEqual([]);
      expect(titles).toContain('All good');
    } finally {
      await mock.close();
    }
  });

  // T8 V5 (Q10): not connected, Connection settings says so and opens.
  test('not connected: Connection settings says Not connected and opens by itself', async ({ browser }) => {
    const context = await browser.newContext(); // folds closed
    const page = await context.newPage();
    const mock = await startMockObs();
    const port = mock.port;
    await mock.close();
    try {
      await openDock(page, { port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('status-fold-connection-summary')).toHaveText(/Not connected/, { timeout: 8000 });
      await expect(page.getByTestId('settings-port')).toBeVisible();
      await expect(page.getByTestId('diag-log')).toBeHidden();
    } finally {
      await context.close();
    }
  });

  test('the folds start closed, say what they hold, and stay as left', async ({ browser }) => {
    // A context without the open-folds seed.
    const context = await browser.newContext();
    await firstRunOff(context);
    const page = await context.newPage();
    const mock = await startMockObs({ inputs: [goodOverlay] });
    try {
      await openDock(page, { port: mock.port, devhook: false });
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('settings-port')).toBeHidden();
      await expect(page.getByTestId('diag-log')).toBeHidden();
      await expect(page.getByTestId('status-summary-title')).toHaveText('All good', { timeout: 5000 });
      await expect(page.getByTestId('status-fold-connection-summary')).toHaveText('Connection settings');
      await expect(page.getByTestId('status-fold-overlay-summary')).toHaveText('Add the overlay to a scene');
      await page.getByTestId('status-fold-connection-summary').click();
      await expect(page.getByTestId('settings-port')).toBeVisible();
      await page.reload();
      await page.getByTestId('tab-diagnostics').click();
      await expect(page.getByTestId('settings-port')).toBeVisible();
      await expect(page.getByTestId('diag-log')).toBeHidden();
      // Copy details and Reset everything stay out of the folds.
      await expect(page.getByTestId('diag-copy-log')).toHaveText('Copy details for a helper');
      await expect(page.getByTestId('diag-reset-all')).toBeVisible();
    } finally {
      await mock.close();
      await context.close();
    }
  });
});
