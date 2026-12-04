// Builds the install page into dist/site/: `npm run build:site` (and part of
// `npm run build`). Vercel runs this same script (vercel.json).
//
// 1. Copies site/ (the page and its preview image).
// 2. Adds the fonts and the Mac pictures from docs/install-guide/, so the page
//    and the guide share one copy of each.
// 3. Adds the four installer scripts from installer/, so the page always
//    serves the same scripts the release zip ships. They keep downloading the
//    zip itself from the latest GitHub Release.
// 4. Writes the page's own address into every command, replacing
//    __SITE_ORIGIN__: SITE_ORIGIN if set, else Vercel's production address
//    (VERCEL_PROJECT_PRODUCTION_URL, set by Vercel during a build), else the
//    local server (scripts/serve-site.mjs). In a browser the page swaps in
//    the address it is actually served from, so this matters only when
//    JavaScript is off.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const out = path.join(root, 'dist', 'site');

export const LOCAL_ORIGIN = 'http://localhost:4173';
export const SCRIPTS = [
  ['installer/mac/install.sh', 'install.sh'],
  ['installer/mac/uninstall.sh', 'uninstall.sh'],
  ['installer/windows/install.ps1', 'install.ps1'],
  ['installer/windows/uninstall.ps1', 'uninstall.ps1'],
];
const FONTS = ['oswald-latin-500-normal.woff2', 'oswald-latin-700-normal.woff2', 'oswald-OFL-LICENSE.txt'];
const PICTURES = ['mac-not-opened.png', 'mac-open-anyway.png', 'mac-open-anyway-confirm.png', 'mac-touch-id.png'];

function siteOrigin() {
  const set = process.env.SITE_ORIGIN?.trim();
  if (set) return set.replace(/\/+$/, '');
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercel) return `https://${vercel.replace(/\/+$/, '')}`;
  return LOCAL_ORIGIN;
}

function copy(from, to) {
  const src = path.join(root, from);
  if (!existsSync(src)) throw new Error(`build-site: missing ${from}`);
  mkdirSync(path.dirname(to), { recursive: true });
  cpSync(src, to);
}

rmSync(out, { recursive: true, force: true });
cpSync(path.join(root, 'site'), out, { recursive: true, filter: (p) => !path.basename(p).startsWith('.') });
for (const f of FONTS) copy(path.join('docs/install-guide/fonts', f), path.join(out, 'fonts', f));
for (const f of PICTURES) copy(path.join('docs/install-guide/img', f), path.join(out, 'img', f));
for (const [from, to] of SCRIPTS) copy(from, path.join(out, to));

const origin = siteOrigin();
const indexPath = path.join(out, 'index.html');
const html = readFileSync(indexPath, 'utf8');
if (!html.includes('__SITE_ORIGIN__')) throw new Error('build-site: site/index.html has no __SITE_ORIGIN__ to fill in');
writeFileSync(indexPath, html.replaceAll('__SITE_ORIGIN__', origin));

console.log(`Built dist/site/ for ${origin}`);
