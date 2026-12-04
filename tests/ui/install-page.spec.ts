// The install page (site/, built to dist/site/ by scripts/build-site.mjs and
// served by scripts/serve-site.mjs, as on the web). Four states: a detected
// Mac, a detected Windows PC, after the switch to the other system, and a
// system the page cannot tell or JavaScript off, which shows both. Plus the
// four installer scripts served as text, the Copy button, and no sideways
// scrolling at phone widths.
//
// Chromium's navigator.userAgentData follows only a CDP user agent override
// with metadata, not Playwright's userAgent option, so each state sets both.
import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSiteServer } from '../../scripts/serve-site.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

type System = 'mac' | 'windows' | 'linux';
const AGENTS: Record<System, { userAgent: string; platform: string; navPlatform: string }> = {
  mac: {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    platform: 'macOS',
    navPlatform: 'MacIntel',
  },
  windows: {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    platform: 'Windows',
    navPlatform: 'Win32',
  },
  linux: {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    platform: 'Linux',
    navPlatform: 'Linux x86_64',
  },
};

let site: Awaited<ReturnType<typeof startSiteServer>>;
test.beforeAll(async () => {
  site = await startSiteServer({ port: 0 });
});
test.afterAll(async () => {
  await site.close();
});

async function openAs(context: BrowserContext, system: System): Promise<{ page: Page; errors: string[] }> {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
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
      architecture: 'x86',
      model: '',
      mobile: false,
    },
  });
  await page.goto(`${site.origin}/`);
  return { page, errors };
}

const mac = (page: Page) => page.locator('#cmd-mac');
const win = (page: Page) => page.locator('#cmd-win');

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test.describe('install page @p1 @install-page', () => {
  test('a detected Mac sees only the Mac command, says so, and offers Windows', async ({ browser }) => {
    const context = await browser.newContext();
    const { page, errors } = await openAs(context, 'mac');
    await expect(page.locator('html')).toHaveAttribute('data-os-detected', 'mac');
    await expect(mac(page)).toBeVisible();
    await expect(mac(page)).toHaveText(`curl -fsSL ${site.origin}/install.sh | bash`);
    await expect(win(page)).toBeHidden();
    await expect(page.getByText('For Mac', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'On Windows?' })).toBeVisible();
    await expect(page.locator('#cmd-mac-uninstall')).toHaveText(`curl -fsSL ${site.origin}/uninstall.sh | bash`);
    await expect(page.locator('#cmd-win-uninstall')).toBeHidden();
    await expect(page.getByText('Install Live Counter.command').first()).toBeVisible();
    await expect(page.getByText('Install Live Counter.bat')).toBeHidden();
    await expect(page.getByRole('heading', { name: 'On a Mac' }).first()).toBeHidden();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('a detected Windows PC sees only the PowerShell command, says so, and offers Mac', async ({ browser }) => {
    const context = await browser.newContext();
    const { page, errors } = await openAs(context, 'windows');
    await expect(page.locator('html')).toHaveAttribute('data-os-detected', 'windows');
    await expect(win(page)).toBeVisible();
    await expect(win(page)).toHaveText(`irm ${site.origin}/install.ps1 | iex`);
    await expect(mac(page)).toBeHidden();
    await expect(page.getByText('For Windows', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'On a Mac?' })).toBeVisible();
    await expect(page.locator('#cmd-win-uninstall')).toHaveText(`irm ${site.origin}/uninstall.ps1 | iex`);
    await expect(page.locator('#cmd-mac-uninstall')).toBeHidden();
    await expect(page.getByText('Install Live Counter.bat')).toBeVisible();
    await expect(page.getByText('Install Live Counter.command')).toBeHidden();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('the switch swaps the command, the double-click steps and the uninstall line together', async ({ browser }) => {
    const context = await browser.newContext();
    const { page, errors } = await openAs(context, 'mac');
    await page.getByRole('button', { name: 'On Windows?' }).click();
    await expect(win(page)).toBeVisible();
    await expect(mac(page)).toBeHidden();
    await expect(page.getByText('For Windows', { exact: true })).toBeVisible();
    await expect(page.getByText('Install Live Counter.bat')).toBeVisible();
    await expect(page.locator('#cmd-win-uninstall')).toBeVisible();
    await expect(page.locator('#cmd-mac-uninstall')).toBeHidden();
    await page.getByRole('button', { name: 'On a Mac?' }).click();
    await expect(mac(page)).toBeVisible();
    await expect(win(page)).toBeHidden();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('a system the page cannot tell shows both commands under their own headings, with no switch', async ({ browser }) => {
    const context = await browser.newContext();
    const { page, errors } = await openAs(context, 'linux');
    await expect(page.locator('html')).toHaveAttribute('data-os-detected', 'unknown');
    await expect(mac(page)).toBeVisible();
    await expect(win(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'On a Mac' }).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'On Windows' }).first()).toBeVisible();
    await expect(page.locator('#switch')).toBeHidden();
    expect(errors).toEqual([]);
    await context.close();
  });

  test('with JavaScript off both commands show, built for the page address', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(`${site.origin}/`);
    await expect(mac(page)).toBeVisible();
    await expect(win(page)).toBeVisible();
    await expect(mac(page)).toHaveText(/^curl -fsSL https?:\/\/[^ ]+\/install\.sh \| bash$/);
    await expect(win(page)).toHaveText(/^irm https?:\/\/[^ ]+\/install\.ps1 \| iex$/);
    await expect(page.locator('#switch')).toBeHidden();
    await expect(page.locator('#theme')).toBeHidden();
    await context.close();
  });

  test('Copy puts the exact line on the clipboard', async ({ browser }) => {
    const context = await browser.newContext();
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: site.origin });
    const { page } = await openAs(context, 'mac');
    await page.locator('[data-copy="cmd-mac"]').click();
    await expect(page.getByText('Copied. Now paste it.').first()).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`curl -fsSL ${site.origin}/install.sh | bash`);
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

  for (const width of [375, 390]) {
    for (const system of ['mac', 'windows', 'linux'] as const) {
      test(`no sideways scrolling at ${width} px (${system})`, async ({ browser }) => {
        const context = await browser.newContext({ viewport: { width, height: 800 } });
        const { page } = await openAs(context, system);
        await expectNoSidewaysScroll(page);
        await context.close();
      });
    }
  }

  // T5 V3: installing is the page's one job, so on a small phone (375 x 667,
  // the shortest common iPhone screen) the command and its Copy button are on
  // the first screen, above the preview picture.
  for (const system of ['mac', 'windows', 'linux'] as const) {
    test(`the command and Copy are on the first screen of a 375 px phone (${system})`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 375, height: 667 } });
      const { page } = await openAs(context, system);
      const first = system === 'windows' ? 'cmd-win' : 'cmd-mac';
      for (const selector of [`#${first}`, `[data-copy="${first}"]`]) {
        const box = await page.locator(selector).boundingBox();
        expect(box, selector).not.toBeNull();
        expect(box!.y + box!.height, selector).toBeLessThanOrEqual(667);
      }
      const preview = await page.locator('.preview').boundingBox();
      const copy = await page.locator(`[data-copy="${first}"]`).boundingBox();
      expect(preview!.y).toBeGreaterThan(copy!.y);
      await context.close();
    });
  }

  test('every picture on the page loads', async ({ browser }) => {
    const context = await browser.newContext();
    const { page } = await openAs(context, 'linux');
    const broken = await page.evaluate(async () => {
      const imgs = Array.from(document.images);
      imgs.forEach((img) => (img.loading = 'eager'));
      await Promise.all(imgs.map((img) => img.decode().catch(() => undefined)));
      return imgs.filter((img) => img.naturalWidth === 0).map((img) => img.getAttribute('src'));
    });
    expect(broken).toEqual([]);
    await context.close();
  });
});
