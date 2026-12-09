// T10: first-time setup opens by itself on the first connect to OBS with no
// presets and no count ever started, which is how nearly every UI spec
// starts. Specs that are not about setup import `test` from here instead of
// '@playwright/test': it sets the dock's test seam
// (`window.__LC_TEST_FIRST_RUN_OFF`, read once in src/dock/main.ts) on every
// page of the test's context, so the automatic offer stays off. Run first-
// time setup again (Status) still opens it. tests/ui/t10-first-run.spec.ts
// imports '@playwright/test' directly, so setup opens as it would for an
// operator.
import { test as base, type BrowserContext } from '@playwright/test';

export { expect } from '@playwright/test';
export type { Page, Locator, BrowserContext } from '@playwright/test';

/** For a context a spec makes itself with `browser.newContext()`. */
export async function firstRunOff(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    (window as unknown as { __LC_TEST_FIRST_RUN_OFF: boolean }).__LC_TEST_FIRST_RUN_OFF = true;
  });
}

export const test = base.extend({
  context: async ({ context }, use) => {
    await firstRunOff(context);
    await use(context);
  },
});
