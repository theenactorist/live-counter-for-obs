// The install page (site/, built to dist/site/ by scripts/build-site.mjs and
// served by scripts/serve-site.mjs, as on the web), to the canvas design
// "Install page" (T5 V7). States: a detected Mac, a detected Windows PC, after
// the Mac and Windows switch, a computer the page cannot tell or JavaScript
// off (both commands), and a phone (install on the computer that runs OBS).
// Plus Copy, the working demo, the four installer scripts served as text,
// fonts served from the page itself, and no sideways scrolling at phone widths.
//
// Chromium's navigator.userAgentData follows only a CDP user agent override
// with metadata, not Playwright's userAgent option, so each state sets both.
import { test, expect, type Page, type BrowserContext, type Browser } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSiteServer } from '../../scripts/serve-site.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version as string;

type System = 'mac' | 'windows' | 'linux' | 'iphone';
const AGENTS: Record<System, { userAgent: string; platform: string; navPlatform: string; mobile: boolean }> = {
  mac: {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    platform: 'macOS',
    navPlatform: 'MacIntel',
    mobile: false,
  },
  windows: {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    platform: 'Windows',
    navPlatform: 'Win32',
    mobile: false,
  },
  linux: {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    platform: 'Linux',
    navPlatform: 'Linux x86_64',
    mobile: false,
  },
  iphone: {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    platform: 'iOS',
    navPlatform: 'iPhone',
    mobile: true,
  },
};

let site: Awaited<ReturnType<typeof startSiteServer>>;
test.beforeAll(async () => {
  site = await startSiteServer({ port: 0 });
});
test.afterAll(async () => {
  await site.close();
});

async function contextFor(browser: Browser, system: System, viewport = { width: 1280, height: 800 }): Promise<BrowserContext> {
  const mobile = AGENTS[system].mobile;
  return browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
}

async function openAs(context: BrowserContext, system: System): Promise<{ page: Page; errors: string[]; requests: string[] }> {
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('request', (req) => requests.push(req.url()));
  const agent = AGENTS[system];
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: agent.userAgent,
    platform: agent.navPlatform,
    userAgentMetadata: {
      brands: [{ brand: 'Chromium', version: '140' }],
      fullVersion: '140.0.0.0',
      platform: agent.platform,
      platformVersion: '15.0.0',
      architecture: agent.mobile ? '' : 'x86',
      model: '',
      mobile: agent.mobile,
    },
  });
  await page.goto(`${site.origin}/`);
  return { page, errors, requests };
}

const mac = (page: Page) => page.locator('#cmd-mac');
const win = (page: Page) => page.locator('#cmd-win');
const pick = (page: Page, os: 'mac' | 'windows') => page.locator(`#install [data-pick="${os}"]`);
const note = (page: Page) => page.locator('#os-note');

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test.describe('install page @p1 @install-page', () => {
  test('a detected Mac sees only the Mac line, with Mac picked in the switch', async ({ browser }) => {
    const context = await contextFor(browser, 'mac');
    const { page, errors } = await openAs(context, 'mac');
    await expect(page.locator('html')).toHaveAttribute('data-os-detected', 'mac');
    await expect(mac(page)).toBeVisible();
    await expect(mac(page)).toHaveText(`curl -fsSL ${site.origin}/install.sh | bash`);
    await expect(win(page)).toBeHidden();
    await expect(pick(page, 'mac')).toHaveAttribute('aria-pressed', 'true');
    await expect(pick(page, 'windows')).toHaveAttribute('aria-pressed', 'false');
    await expect(note(page)).toHaveText('We picked Mac for this computer. On Windows? Switch above.');
    await expect(page.getByText('Paste this in Terminal and press Return')).toBeVisible();
    // T10: step 3 says the panel's own setup puts the counter in the scene.
    // R5: and, before OBS opens, that the panel opens narrow once.
    await expect(page.locator('#install .step-text').last()).toHaveText(
      'The Live Counter panel is there and connected. It opens narrow the first time: drag its edge to make it wider. OBS remembers the size. A short setup in the panel puts the counter in your scene.',
    );
    await expect(page.getByText('Install on the computer that runs OBS.', { exact: false })).toBeHidden();
    await page.locator('#update > summary').click();
    await expect(page.locator('#cmd-mac-uninstall')).toHaveText(`curl -fsSL ${site.origin}/uninstall.sh | bash`);
    await expect(page.locator('#cmd-win-uninstall')).toBeHidden();
    // R5 (T10 Q11): the help fold says where to find a panel that is not there.
    await page.locator('#trouble > summary').click();
    await expect(page.locator('#trouble .fold-body p').first()).toHaveText(
      'No Live Counter panel? In OBS, open the Docks menu and tick Live Counter.',
    );
    await page.locator('#double-click > summary').click();
    await expect(page.getByText('Install Live Counter.command').first()).toBeVisible();
    await expect(page.getByText('Install Live Counter.bat')).toBeHidden();
    await expect(page.getByRole('heading', { name: 'On a Mac' }).first()).toBeHidden();
    await expect(page.locator('.version')).toHaveText(`v${VERSION}`);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('a detected Windows PC sees only the PowerShell line, with Windows picked', async ({ browser }) => {
    const context = await contextFor(browser, 'windows');
    const { page, errors } = await openAs(context, 'windows');
    await expect(page.locator('html')).toHaveAttribute('data-os-detected', 'windows');
    await expect(win(page)).toBeVisible();
    await expect(win(page)).toHaveText(`irm ${site.origin}/install.ps1 | iex`);
    await expect(mac(page)).toBeHidden();
    await expect(pick(page, 'windows')).toHaveAttribute('aria-pressed', 'true');
    await expect(note(page)).toHaveText('We picked Windows for this computer. On a Mac? Switch above.');
    await expect(page.getByText('Paste this in PowerShell and press Enter')).toBeVisible();
    await expect(page.locator('.key-list .kc', { hasText: 'Alt' }).first()).toBeVisible();
    await expect(page.locator('.key-list .kc', { hasText: 'Option' }).first()).toBeHidden();
    await page.locator('#update > summary').click();
    await expect(page.locator('#cmd-win-uninstall')).toHaveText(`irm ${site.origin}/uninstall.ps1 | iex`);
    await expect(page.locator('#cmd-mac-uninstall')).toBeHidden();
    await page.locator('#double-click > summary').click();
    await expect(page.getByText('Install Live Counter.bat')).toBeVisible();
    await expect(page.getByText('Install Live Counter.command')).toBeHidden();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('the switch swaps the line, the keys, the double-click steps and the uninstall line together', async ({ browser }) => {
    const context = await contextFor(browser, 'mac');
    const { page, errors } = await openAs(context, 'mac');
    await pick(page, 'windows').click();
    await expect(win(page)).toBeVisible();
    await expect(mac(page)).toBeHidden();
    await expect(pick(page, 'windows')).toHaveAttribute('aria-pressed', 'true');
    await expect(note(page)).toHaveText('Showing the Windows steps.');
    await expect(page.locator('.key-list .kc', { hasText: 'Alt' }).first()).toBeVisible();
    await page.locator('#double-click > summary').click();
    await expect(page.getByText('Install Live Counter.bat')).toBeVisible();
    await page.locator('#update > summary').click();
    await expect(page.locator('#cmd-win-uninstall')).toBeVisible();
    await expect(page.locator('#cmd-mac-uninstall')).toBeHidden();
    await pick(page, 'mac').click();
    await expect(mac(page)).toBeVisible();
    await expect(win(page)).toBeHidden();
    await expect(note(page)).toHaveText('Showing the Mac steps.');
    expect(errors).toEqual([]);
    await context.close();
  });

  test('a computer the page cannot tell shows both lines under their own headings, with no switch', async ({ browser }) => {
    const context = await contextFor(browser, 'linux');
    const { page, errors } = await openAs(context, 'linux');
    await expect(page.locator('html')).toHaveAttribute('data-os-detected', 'unknown');
    await expect(mac(page)).toBeVisible();
    await expect(win(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'On a Mac' }).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'On Windows' }).first()).toBeVisible();
    await expect(page.locator('#install .seg')).toBeHidden();
    await expect(note(page)).toBeHidden();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('with JavaScript off both lines show, built for the page address', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(`${site.origin}/`);
    await expect(mac(page)).toBeVisible();
    await expect(win(page)).toBeVisible();
    await expect(mac(page)).toHaveText(/^curl -fsSL https?:\/\/[^ ]+\/install\.sh \| bash$/);
    await expect(win(page)).toHaveText(/^irm https?:\/\/[^ ]+\/install\.ps1 \| iex$/);
    await expect(page.getByRole('heading', { name: 'On a Mac' }).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'On Windows' }).first()).toBeVisible();
    await expect(page.locator('#install .seg')).toBeHidden();
    await expect(page.locator('.phone-only')).toBeHidden();
    await expect(page.locator('.demo-note')).toBeHidden();
    await context.close();
  });

  test('a phone says to install on the computer that runs OBS, offers the page link, and shows the line to read', async ({ browser }) => {
    const context = await contextFor(browser, 'iphone', { width: 390, height: 844 });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: site.origin });
    const { page, errors } = await openAs(context, 'iphone');
    await expect(page.locator('html')).toHaveAttribute('data-device', 'phone');
    await expect(page.locator('#install')).toBeHidden();
    await expect(page.getByText("Install on the computer that runs OBS. Send yourself this page so it's there when you sit down.")).toBeVisible();
    const phoneCmd = page.locator('.phone-only .read-cmd');
    await expect(phoneCmd.filter({ visible: true })).toHaveText(`curl -fsSL ${site.origin}/install.sh | bash`);
    await page.locator('.phone-only [data-pick="windows"]').click();
    await expect(phoneCmd.filter({ visible: true })).toHaveText(`irm ${site.origin}/install.ps1 | iex`);
    await expect(page.getByText('Paste the line in PowerShell and press Enter.')).toBeVisible();
    await expect(
      page.getByText(
        'Open OBS. The panel is there and connected. It opens narrow the first time: drag its edge to make it wider. OBS remembers the size. A short setup puts the counter in your scene.',
      ),
    ).toBeVisible();
    await page.getByRole('button', { name: "Copy this page's link" }).click();
    await expect(page.getByRole('button', { name: 'Link copied' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${site.origin}/`);
    expect(errors).toEqual([]);
    await context.close();
  });

  test('Copy puts the exact line on the clipboard and says where to paste it', async ({ browser }) => {
    const context = await contextFor(browser, 'mac');
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: site.origin });
    const { page } = await openAs(context, 'mac');
    await page.locator('[data-copy="cmd-mac"]').click();
    await expect(page.getByText('Copied. Now paste it in Terminal and press Return.', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`curl -fsSL ${site.origin}/install.sh | bash`);
    await pick(page, 'windows').click();
    await page.locator('[data-copy="cmd-win"]').click();
    await expect(page.getByText('Copied. Now paste it in PowerShell and press Enter.', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`irm ${site.origin}/install.ps1 | iex`);
    await context.close();
  });

  test('the demo: +1 and -1 move the panel count and the on-screen count together', async ({ browser }) => {
    const context = await contextFor(browser, 'mac');
    const { page } = await openAs(context, 'mac');
    const counts = page.locator('[data-count]');
    await expect(counts).toHaveText(['37', '37']);
    await page.locator('#demo-inc').click();
    await expect(counts).toHaveText(['38', '38']);
    await expect(page.locator('#progress-fill')).toHaveAttribute('style', /width: 76%/);
    await page.locator('#demo-dec').click();
    await page.locator('#demo-dec').click();
    await expect(counts).toHaveText(['36', '36']);
    // R2: Undo takes back the last change.
    await page.locator('#demo-undo').click();
    await expect(counts).toHaveText(['37', '37']);
    await context.close();
  });

  // R2: the demo is the 0.5.0 Live tab: four tabs with Live first, the ON AIR
  // bar, the count of 50, a big +1 naming this system's key, then −1 and Undo.
  for (const os of ['mac', 'windows'] as const) {
    test(`the demo looks like the new Live panel (${os})`, async ({ browser }) => {
      const context = await contextFor(browser, os);
      const { page, errors } = await openAs(context, os);
      const panel = page.locator('.demo .panel');
      await expect(panel.locator('.panel-tabs span')).toHaveText(['Live', 'Presets', 'Setup', 'Status']);
      await expect(panel.locator('.panel-tabs .on')).toHaveText('Live');
      await expect(panel.locator('.panel-bar-title')).toHaveText('ON AIR');
      await expect(panel.locator('.panel-bar-text')).toHaveText('Viewers can see the counter');
      await expect(panel.locator('#progress')).toHaveText('of 50');
      await expect(panel.locator('.panel-chips span')).toHaveText(['Counting up', 'Manual']);
      await expect(panel.locator('#demo-inc .panel-key > span').filter({ visible: true })).toHaveText(
        os === 'mac' ? 'Ctrl Option =' : 'Ctrl Alt =',
      );
      await expect(page.locator('.demo .stage .live')).toHaveText('ON AIR');
      // The panel never covers the counter on the stage.
      const overlay = await page.locator('.demo .overlay').boundingBox();
      const box = await panel.boundingBox();
      expect(overlay && box && (overlay.x + overlay.width <= box.x || overlay.y + overlay.height <= box.y)).toBeTruthy();
      expect(errors).toEqual([]);
      await context.close();
    });
  }

  test('"What does this change on my computer?" opens under the steps', async ({ browser }) => {
    const context = await contextFor(browser, 'mac');
    const { page } = await openAs(context, 'mac');
    const item = page.getByText('Saves a copy of every OBS settings file before it changes it.', { exact: false });
    await expect(item).toBeHidden();
    await page.getByText('What does this change on my computer?').click();
    await expect(item).toBeVisible();
    await context.close();
  });

  test('the four installer scripts are served as plain text, byte for byte', async ({ request }) => {
    const scripts: Array<[string, string]> = [
      ['install.sh', 'installer/mac/install.sh'],
      ['uninstall.sh', 'installer/mac/uninstall.sh'],
      ['install.ps1', 'installer/windows/install.ps1'],
      ['uninstall.ps1', 'installer/windows/uninstall.ps1'],
    ];
    for (const [served, source] of scripts) {
      const res = await request.get(`${site.origin}/${served}`);
      expect(res.status(), served).toBe(200);
      expect(res.headers()['content-type'], served).toBe('text/plain; charset=utf-8');
      expect(Buffer.compare(await res.body(), readFileSync(path.join(ROOT, source))), served).toBe(0);
    }
  });

  test('fonts come from the page itself: no request leaves the page address, and all four families load', async ({ browser }) => {
    const context = await contextFor(browser, 'mac');
    const { page, requests } = await openAs(context, 'mac');
    await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
    await page.evaluate(() => document.fonts.ready);
    // document.fonts.check() is also true for a family with no face at all,
    // so look for faces that actually loaded.
    const loaded = await page.evaluate(() =>
      Array.from(new Set(Array.from(document.fonts).filter((f) => f.status === 'loaded').map((f) => f.family.replace(/["']/g, '')))).sort(),
    );
    expect(loaded).toEqual(['Bricolage Grotesque', 'Instrument Sans', 'JetBrains Mono', 'Oswald']);
    const elsewhere = requests.filter((u) => !u.startsWith(site.origin) && !u.startsWith('data:'));
    expect(elsewhere).toEqual([]);
    expect(await page.content()).not.toContain('googleapis');
    await context.close();
  });

  for (const width of [375, 390]) {
    for (const system of ['mac', 'windows', 'linux', 'iphone'] as const) {
      test(`no sideways scrolling at ${width} px (${system})`, async ({ browser }) => {
        const context = await contextFor(browser, system, { width, height: 800 });
        const { page } = await openAs(context, system);
        await page.evaluate(() => document.querySelectorAll('details').forEach((d) => (d.open = true)));
        await expectNoSidewaysScroll(page);
        await context.close();
      });
    }
  }

  test('on a 375 px phone the "install on the computer" note and Copy link are on the first screen', async ({ browser }) => {
    const context = await contextFor(browser, 'iphone', { width: 375, height: 667 });
    const { page } = await openAs(context, 'iphone');
    for (const locator of [page.locator('.on-computer'), page.locator('#copy-link')]) {
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.y + box!.height).toBeLessThanOrEqual(667);
    }
    await context.close();
  });

  for (const system of ['mac', 'windows'] as const) {
    test(`on a 1280 x 800 screen the line and Copy are on the first screen (${system})`, async ({ browser }) => {
      const context = await contextFor(browser, system);
      const { page } = await openAs(context, system);
      const id = system === 'mac' ? 'cmd-mac' : 'cmd-win';
      for (const selector of [`#${id}`, `[data-copy="${id}"]`]) {
        const box = await page.locator(selector).boundingBox();
        expect(box, selector).not.toBeNull();
        expect(box!.y + box!.height, selector).toBeLessThanOrEqual(800);
      }
      await context.close();
    });
  }

  // T5 V8: the whole line shows at every width. It wraps inside its box (the
  // longest real address is a Vercel preview's), never scrolls or hides; Copy
  // sits beside it on a computer screen and below it on a narrow one.
  const LONG = 'https://live-counter-for-csgyadjhh-theenactorists-projects.vercel.app';
  for (const [width, beside] of [[1280, true], [390, false], [375, false]] as const) {
    test(`the whole line shows, wrapped in its box, at ${width} px`, async ({ browser }) => {
      const context = await contextFor(browser, 'mac', { width, height: 900 });
      const { page } = await openAs(context, 'mac');
      const code = page.locator('#cmd-mac');
      await code.evaluate((el, origin) => (el.textContent = el.textContent!.replace(/https?:\/\/[^/\s]+/, origin)), LONG);
      const fit = await code.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight }));
      expect(fit.sw).toBeLessThanOrEqual(fit.cw);
      expect(fit.sh).toBeLessThanOrEqual(fit.ch);
      const box = (await code.boundingBox())!;
      const copy = (await page.locator('[data-copy="cmd-mac"]').boundingBox())!;
      const card = (await page.locator('#install').boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
      if (beside) {
        expect(copy.x).toBeGreaterThanOrEqual(box.x + box.width - 1);
        expect(copy.y).toBeLessThan(box.y + box.height);
      } else {
        expect(copy.y).toBeGreaterThanOrEqual(box.y + box.height - 1);
      }
      await expectNoSidewaysScroll(page);
      await context.close();
    });
  }

  test('every picture on the page loads, the double-click steps included', async ({ browser }) => {
    const context = await contextFor(browser, 'linux');
    const { page } = await openAs(context, 'linux');
    const broken = await page.evaluate(async () => {
      document.querySelectorAll('details').forEach((d) => (d.open = true));
      const imgs = Array.from(document.images);
      imgs.forEach((img) => (img.loading = 'eager'));
      await Promise.all(imgs.map((img) => img.decode().catch(() => undefined)));
      return imgs.filter((img) => img.naturalWidth === 0).map((img) => img.getAttribute('src'));
    });
    expect(broken).toEqual([]);
    await context.close();
  });
});
