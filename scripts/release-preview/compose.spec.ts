// Release preview, step 2 of 2: lays capture.spec.ts's two shots side by side
// in compose.html and saves the 1600 x 900 image to release/ (the GitHub
// Release asset) and site/img/ (the install page and the README).
import { test, expect } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { COMPOSE_HTML, RELEASE_PREVIEW, SHOTS, SITE_PREVIEW } from './paths.js';

function dataUrl(file: string): string {
  const full = path.join(SHOTS, file);
  if (!existsSync(full)) throw new Error(`${full} is missing: run capture.spec.ts first`);
  return `data:image/png;base64,${readFileSync(full).toString('base64')}`;
}

test('compose the preview image', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1, colorScheme: 'dark' });
  const page = await ctx.newPage();
  await page.goto(pathToFileURL(COMPOSE_HTML).href);
  await page.evaluate(
    async ([dock, stage]) => {
      (document.getElementById('dock') as HTMLImageElement).src = dock;
      (document.getElementById('stage') as HTMLImageElement).src = stage;
      await document.fonts.ready;
      await Promise.all(Array.from(document.images).map((img) => img.decode()));
    },
    [dataUrl('dock-live.png'), dataUrl('overlay.png')],
  );
  mkdirSync(path.dirname(RELEASE_PREVIEW), { recursive: true });
  mkdirSync(path.dirname(SITE_PREVIEW), { recursive: true });
  await page.screenshot({ path: RELEASE_PREVIEW });
  copyFileSync(RELEASE_PREVIEW, SITE_PREVIEW);
  expect(existsSync(SITE_PREVIEW)).toBe(true);
  await ctx.close();
});
