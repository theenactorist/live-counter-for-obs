// Runs the release preview capture, then the compose step, against the
// dist/ already built (`npm run release:preview` builds first;
// `npm run release:assets` runs `npm run package`, which builds, first).
// Two separate runs so compose never starts before capture has finished.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const config = path.join('scripts', 'release-preview', 'playwright.config.ts');

for (const spec of ['capture.spec.ts', 'compose.spec.ts']) {
  const run = spawnSync('npx', ['playwright', 'test', '-c', config, spec], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (run.status !== 0) {
    console.error(`release-preview: ${spec} failed.`);
    process.exit(run.status ?? 1);
  }
}
console.log('Wrote release/live-counter-preview.png and site/img/live-counter-preview.png.');
