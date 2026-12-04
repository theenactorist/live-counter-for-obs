// Where the release preview files go. release/ is git-ignored; the copy in
// site/img/ is the one the install page and the README show, so it is tracked
// and committed whenever a release changes it.
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '../..');
export const SHOTS = path.join(ROOT, 'release', 'preview-shots');
export const PREVIEW_NAME = 'live-counter-preview.png';
export const RELEASE_PREVIEW = path.join(ROOT, 'release', PREVIEW_NAME);
export const SITE_PREVIEW = path.join(ROOT, 'site', 'img', PREVIEW_NAME);
export const COMPOSE_HTML = path.join(here, 'compose.html');
