// T6 (CI only): reads the Live Counter dock's Diagnostics rows from inside the
// real OBS, through CEF's remote debugging port (OBS started with
// --remote-debugging-port=9222). Waits until the OBS WebSocket row says
// "Connected to OBS" and the Hotkeys row says "Hotkey bridge connected", or
// gives up after the given number of seconds. Prints the rows; exit 0 when
// both are connected. Never used on an operator's machine.
//   node scripts/ci/read-dock.mjs <seconds>
const seconds = Number(process.argv[2] || 90);
const deadline = Date.now() + seconds * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EXPRESSION = `(() => {
  const tab = document.querySelector('[data-testid=tab-diagnostics]');
  if (tab) tab.click();
  const row = (t) => (document.querySelector('[data-testid=' + t + ']')?.textContent ?? '').replace(/\\s+/g, ' ').trim();
  return JSON.stringify({ ws: row('diag-row-ws'), hotkeys: row('diag-row-hotkeys'), overlay: row('diag-row-overlay') });
})()`;

async function evaluate(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('could not open the debugging socket'));
  });
  const reply = new Promise((resolve) => {
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id === 1) resolve(msg);
    };
  });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: EXPRESSION, returnByValue: true } }));
  const msg = await Promise.race([reply, sleep(8000).then(() => null)]);
  ws.close();
  return msg?.result?.result?.value ? JSON.parse(msg.result.result.value) : null;
}

let last = null;
let pages = [];
while (Date.now() < deadline) {
  try {
    const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
    pages = targets.filter((t) => t.type === 'page').map((t) => t.url);
    const dock = targets.find((t) => t.type === 'page' && t.url.includes(process.env.LC_DOCK_MATCH || '/live-counter/dock.html'));
    if (dock) {
      last = await evaluate(dock.webSocketDebuggerUrl);
      if (last && last.ws.includes('Connected to OBS') && last.hotkeys.includes('Hotkey bridge connected')) {
        console.log(JSON.stringify(last, null, 1));
        process.exit(0);
      }
    }
  } catch {
    // OBS or its browser is still starting.
  }
  await sleep(2000);
}
console.log('pages:', JSON.stringify(pages));
console.log('last dock rows:', JSON.stringify(last, null, 1));
process.exit(1);
