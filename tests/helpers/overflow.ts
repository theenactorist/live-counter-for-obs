// T10 part 1: checks that the panel fits its width.
import { expect, type Page } from '@playwright/test';

// What reaches past the right edge: element boxes and lines of text. Values
// that are clipped on purpose (the fold summaries, screen-reader-only text,
// the scaled previews) are left out.
export async function overflowAt(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    window.scrollTo(0, 0);
    const W = document.documentElement.clientWidth;
    const out: string[] = [];
    if (document.documentElement.scrollWidth > W) out.push(`scrollWidth ${document.documentElement.scrollWidth}`);
    for (const e of Array.from(document.querySelectorAll('body *'))) {
      const r = e.getBoundingClientRect();
      if (r.width > 0 && r.right > W + 0.5 && !e.classList.contains('sr-only')) {
        out.push(`${e.tagName}[${(e as HTMLElement).dataset.testid ?? ''}]`);
      }
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      const parent = n.parentElement;
      if (!parent || parent.closest('.sr-only, .setup-fold-value, .status-fold-value, .setup-preview-scale-box, .fr-stage')) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      if (Array.from(range.getClientRects()).some((rr) => rr.right > W + 0.5)) {
        out.push(JSON.stringify((n.textContent ?? '').slice(0, 30)));
      }
    }
    return out;
  });
}

// A button squeezed to a letter per line grows tall; one or two lines don't.
export async function expectReadable(page: Page, testid: string): Promise<void> {
  const box = await page.getByTestId(testid).boundingBox();
  expect(box, testid).not.toBeNull();
  expect(box!.height, `${testid} height`).toBeLessThan(64);
}
