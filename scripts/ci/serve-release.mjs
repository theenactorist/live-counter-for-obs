// T6 (CI only): serves the release/ folder over http://127.0.0.1:<port>/ so
// the real-OBS job can point LC_ZIP_URL at the zip it just built, and
// install.ps1 takes its real download path (Invoke-WebRequest) instead of
// LC_ZIP. Never used on an operator's machine.
//   node scripts/ci/serve-release.mjs <port>
import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const port = Number(process.argv[2] || 8765);
const root = resolve('release');

createServer((req, res) => {
  // Only plain file names directly inside release/, nothing else.
  const name = basename(decodeURIComponent((req.url || '/').split('?')[0]));
  const path = join(root, name);
  let size = 0;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new Error('not a file');
    size = st.size;
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
    console.log(`404 ${req.url}`);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/zip', 'content-length': size });
  createReadStream(path).pipe(res);
  console.log(`200 ${req.url} ${size} bytes`);
}).listen(port, '127.0.0.1', () => console.log(`serving ${root} on http://127.0.0.1:${port}/`));
