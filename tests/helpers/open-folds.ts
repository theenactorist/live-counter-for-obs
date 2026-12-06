import type { BrowserContext } from '@playwright/test';

// T8 part 6: the Status tab folds Add the overlay to a scene, Connection
// settings and Recent events away, and remembers which are open in
// lc.statusFolds.v1. Tests that fill those fields start with every fold
// open (unless the test itself already set the key). The folds' own tests
// open them by hand instead.
export async function openStatusFolds(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    if (window.localStorage.getItem('lc.statusFolds.v1') === null) {
      window.localStorage.setItem('lc.statusFolds.v1', JSON.stringify(['overlay', 'connection', 'events']));
    }
  });
}
