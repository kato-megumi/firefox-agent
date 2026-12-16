// End-to-end test: real MCP server + real browser (headless, temporary profile) + the extension,
// against a local fixture site. Nothing touches your own browser profile or the internet.
//
//   node test/e2e.mjs [--browser /Applications/Zen.app/Contents/MacOS/zen]
//
// Needs `npx` (downloads Mozilla's web-ext on first run).

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const argBrowser = process.argv.indexOf('--browser');
const BROWSER = argBrowser > 0 ? process.argv[argBrowser + 1] : '/Applications/Zen.app/Contents/MacOS/zen';

const BRIDGE_PORT = 17656;
const FIXTURE_PORT = 17657;
const TOKEN = 'e2e-test-token';
const ALLOWED = `http://127.0.0.1:${FIXTURE_PORT}`; // allowed in the patched extension
const BLOCKED = `http://localhost:${FIXTURE_PORT}`; // same machine, different host => not allowed

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 400)}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Fixture site ─────────────────────────────────────────────────────────────

const PAGE = `<!doctype html><html><head><title>Fixture</title></head><body>
<h1>Fixture page</h1><p>Some intro text.</p>
<form id="f"><label for="name">Name</label><input id="name" type="text" placeholder="Your name">
<input id="pw" type="password" aria-label="Password">
<select id="sel" aria-label="Choice"><option value="a">Alpha</option><option value="b">Beta</option></select>
<button type="button" id="greet">Greet</button></form>
<div id="out"></div><div id="selout"></div><div id="sub"></div>
<a href="${BLOCKED}/other">Other host</a> <a href="/second">Second page</a>
<div style="height:2500px"></div><button id="footer">Footer button</button>
<script>
document.getElementById('greet').addEventListener('click',()=>{document.getElementById('out').textContent='Hello, '+document.getElementById('name').value;});
document.getElementById('sel').addEventListener('change',e=>{document.getElementById('selout').textContent='selected: '+e.target.value;});
document.getElementById('f').addEventListener('submit',e=>{e.preventDefault();document.getElementById('sub').textContent='submitted:'+document.getElementById('name').value;});
document.getElementById('footer').addEventListener('click',()=>{document.getElementById('out').textContent='footer clicked';});
</script></body></html>`;
const FRAMED = `<!doctype html><title>Framed</title><h1>Outer page</h1>
<iframe id="ok" src="/inner" width="500" height="200"></iframe>
<iframe id="blocked" src="${BLOCKED}/inner?token=secret123" width="500" height="200"></iframe>`;
const INNER = `<!doctype html><title>Inner</title><h2>Inside the frame</h2>
<label for="q">Query</label><input id="q" type="text"><button id="go" type="button">Go</button><div id="res"></div>
<script>document.getElementById('go').addEventListener('click',()=>{document.getElementById('res').textContent='frame got: '+document.getElementById('q').value;});</script>`;
const PAGER = `<!doctype html><title>Pager</title><h1>Pager</h1>
<select id="m" aria-label="Month"><option>Month 10</option></select><button id="prev" type="button">Prev</button>
<input id="cc" aria-label="Card" autocomplete="cc-number" value="4111111111111111">
<div id="busy"></div><div id="body">Rows...<br>Summary: Month 10 total</div>
<script>let n=10;document.getElementById('prev').addEventListener('click',()=>{
if(n<=7)return;n--;document.getElementById('busy').textContent='Loading…';
setTimeout(()=>{document.getElementById('body').innerHTML='Rows...<br>Summary: Month '+n+' total';
document.getElementById('m').innerHTML='<option>Month '+n+'</option>';document.getElementById('busy').textContent='';},400);});</script>`;
const handler = (req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (req.url === '/redirect') { res.writeHead(302, { location: `${BLOCKED}/other?token=secret456` }); res.end(); return; }
  if (req.url === '/pager') res.end(PAGER);
  else if (req.url === '/framed') res.end(FRAMED);
  else if (req.url.startsWith('/inner')) res.end(INNER);
  else if (req.url === '/second') res.end('<!doctype html><title>Second</title><h1>Second page</h1>');
  else if (req.url === '/other') res.end('<!doctype html><title>Other</title><h1>Other host page</h1>');
  else res.end(PAGE);
};
const fixtures = [];
for (const host of ['127.0.0.1', '::1']) {
  const s = http.createServer(handler);
  s.on('error', () => { /* ::1 may be unavailable */ });
  s.listen(FIXTURE_PORT, host);
  fixtures.push(s);
}

// ── Patched copy of the extension (token, port and allowed host pre-set) ─────

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ffa-e2e-'));
const extDir = path.join(tmp, 'extension');
fs.cpSync(path.join(root, 'extension'), extDir, { recursive: true });
const cfgFile = path.join(extDir, 'config.js');
const cfgSrc = fs.readFileSync(cfgFile, 'utf8');
const patched = cfgSrc.replace(
  /const FFA_DEFAULTS = \{[^}]*\};/,
  `const FFA_DEFAULTS = { enabled: true, port: ${BRIDGE_PORT}, token: '${TOKEN}', allowedHosts: ['127.0.0.1'] };`,
);
if (patched === cfgSrc) throw new Error('could not patch extension defaults');
fs.writeFileSync(cfgFile, patched);

// ── MCP client → spawns the real server ──────────────────────────────────────

const client = new Client({ name: 'e2e', version: '0.0.0' });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, 'server', 'index.js')],
  env: { ...process.env, FIREFOX_AGENT_PORT: String(BRIDGE_PORT), FIREFOX_AGENT_TOKEN: TOKEN },
  stderr: 'pipe',
}));

async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const t = (r.content || []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  return { r, t, isError: Boolean(r.isError) };
}
const refFor = (snapshot, re) => (new RegExp(`\\[(e\\d+)\\] ${re}`).exec(snapshot) || [])[1];

let browserProc = null;
const stopBrowser = () => {
  if (browserProc && browserProc.exitCode === null) {
    try { process.kill(-browserProc.pid, 'SIGTERM'); } catch { /* gone */ }
  }
};

try {
  // ── 1. Server-side security (no browser needed) ────────────────────────────
  console.log('Server security');
  const tools = (await client.listTools()).tools.map((t) => t.name);
  check('exposes 15 browser_* tools', tools.length === 15 && tools.every((n) => n.startsWith('browser_')), tools.join(','));

  const wsAttempt = (headers, authToken) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/agent`, { headers });
    ws.on('unexpected-response', (_q, res) => resolve({ refused: res.statusCode }));
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: authToken })));
    ws.on('close', (code) => resolve({ closed: code }));
    ws.on('error', () => {});
    setTimeout(() => resolve({ timeout: true }), 4000);
  });
  check('rejects a connection with no Origin', (await wsAttempt({}, TOKEN)).refused === 403);
  check('rejects a website Origin', (await wsAttempt({ Origin: 'https://evil.example' }, TOKEN)).refused === 403);
  check('rejects a wrong Host header (DNS rebinding)', (await wsAttempt({ Origin: 'moz-extension://x', Host: 'evil.example' }, TOKEN)).refused === 403);
  check('rejects a wrong token', (await wsAttempt({ Origin: 'moz-extension://x' }, 'nope')).closed === 4401);
  // Valid JSON that is not an object (e.g. `null`) used to throw inside the message handler and kill the server.
  const rawAttempt = (payload) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/agent`, { headers: { Origin: 'moz-extension://x' } });
    ws.on('open', () => ws.send(payload));
    ws.on('close', (code) => resolve({ closed: code }));
    ws.on('error', () => {});
    setTimeout(() => resolve({ timeout: true }), 4000);
  });
  for (const payload of ['null', '[]', '5', '"str"']) {
    check(`closes cleanly on the non-object message ${payload} (no token needed to send it)`, (await rawAttempt(payload)).closed === 4400);
  }
  const alive = await call('browser_status').then((x) => x, () => null);
  check('server is still running after malformed messages', alive !== null && /Not connected/i.test(alive.t), alive && alive.t);
  const st0 = await call('browser_status');
  check('reports not connected before the browser starts', /Not connected/i.test(st0.t), st0.t);
  const early = await call('browser_tabs');
  check('tools fail cleanly when no browser is connected', early.isError && /not connected/i.test(early.t), early.t);

  // ── 2. Start the browser with the extension ────────────────────────────────
  console.log(`Starting ${path.basename(BROWSER)} (headless, temporary profile)…`);
  const log = fs.createWriteStream(path.join(tmp, 'web-ext.log'));
  browserProc = spawn('npx', [
    '--yes', 'web-ext@10', 'run', '--source-dir', extDir, '--firefox', BROWSER,
    '--no-input', '--no-reload', '--start-url', 'about:blank',
  ], { detached: true, env: { ...process.env, MOZ_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  browserProc.stdout.pipe(log);
  browserProc.stderr.pipe(log);

  let connected = false;
  for (let i = 0; i < 60 && !connected; i++) {
    await sleep(2000);
    if (browserProc.exitCode !== null) break;
    connected = /"connected": true/.test((await call('browser_status')).t);
  }
  console.log('Browser extension');
  check('extension connects to the server', connected, `log: ${path.join(tmp, 'web-ext.log')}`);
  if (!connected) throw new Error('browser never connected; see log');

  // ── 3. Tools against the fixture site ──────────────────────────────────────
  console.log('Tools');
  const opened = await call('browser_open', { url: `${ALLOWED}/` });
  check('browser_open on an allowed site', !opened.isError, opened.t);
  const tabId = JSON.parse(opened.t).tabId;

  const snap = await call('browser_snapshot', { tabId });
  check('snapshot has heading, textbox, select, button, links',
    /# Fixture page/.test(snap.t) && /textbox "Name"/.test(snap.t) && /select "Choice"/.test(snap.t)
    && /button "Greet"/.test(snap.t) && /link "Other host"/.test(snap.t), snap.t);
  check('snapshot marks page text as untrusted', /untrusted data/.test(snap.t));
  check('password field value is hidden', /password-field "Password" value=<hidden>/.test(snap.t), snap.t);

  const vp = await call('browser_snapshot', { tabId, viewportOnly: true });
  check('viewportOnly leaves off content below the fold', !/Footer button/.test(vp.t) && /Footer button/.test(snap.t));

  const nameRef = refFor(snap.t, 'textbox "Name"');
  const greetRef = refFor(snap.t, 'button "Greet"');
  const pwRef = refFor(snap.t, 'password-field');
  const selRef = refFor(snap.t, 'select "Choice"');
  const footerRef = refFor(snap.t, 'button "Footer button"');

  check('browser_type fills a text field', !(await call('browser_type', { tabId, ref: nameRef, text: 'Alice' })).isError);
  const clickRes = await call('browser_click', { tabId, ref: greetRef });
  const afterClick = (await call('browser_text', { tabId })).t;
  check('browser_click fires the page handler', !clickRes.isError && /Hello, Alice/.test(afterClick), `${clickRes.t} | ${afterClick}`);

  const pw = await call('browser_type', { tabId, ref: pwRef, text: 'secret' });
  check('refuses to type into a password field', pw.isError && /Refusing/.test(pw.t), pw.t);

  check('browser_type chooses a <select> option', !(await call('browser_type', { tabId, ref: selRef, text: 'Beta' })).isError
    && /selected: b/.test((await call('browser_text', { tabId })).t));

  const keyRes = await call('browser_key', { tabId, ref: nameRef, key: 'Enter' });
  const afterKey = (await call('browser_text', { tabId })).t;
  check('browser_key Enter submits the form', !keyRes.isError && /submitted:Alice/.test(afterKey), `${keyRes.t} | ${afterKey}`);

  const sc = await call('browser_scroll', { tabId, direction: 'to_element', ref: footerRef });
  check('browser_scroll to_element scrolls the page', !sc.isError && JSON.parse(sc.t).scrollY > 0, sc.t);
  await call('browser_click', { tabId, ref: footerRef });
  check('click after scroll works', /footer clicked/.test((await call('browser_text', { tabId })).t));

  const w = await call('browser_wait', { tabId, text: 'footer clicked', timeoutMs: 3000 });
  check('browser_wait for text', !w.isError, w.t);

  const shot = await call('browser_screenshot', { tabId });
  const img = shot.r.content.find((c) => c.type === 'image');
  check('browser_screenshot returns an image', Boolean(img) && img.data.length > 500, shot.t);

  // ── 3b. Frames (iframes) ───────────────────────────────────────────────────
  console.log('Frames');
  const fo = await call('browser_open', { url: `${ALLOWED}/framed` });
  const ftab = JSON.parse(fo.t).tabId;
  await call('browser_wait', { tabId: ftab, ms: 1500 });
  const fsnap = await call('browser_snapshot', { tabId: ftab });
  check('top-level snapshot says frame contents are not included', /contents not included/.test(fsnap.t) && !/Inside the frame/.test(fsnap.t), fsnap.t);
  check('iframe marker hides the query string', !/secret123/.test(fsnap.t), fsnap.t);
  const fl = await call('browser_frames', { tabId: ftab });
  const frames = JSON.parse(fl.t).frames;
  const okFrame = frames.find((f) => f.allowed && f.parentFrameId === 0 && /\/inner/.test(f.url));
  const badFrame = frames.find((f) => !f.allowed);
  check('browser_frames lists the allowed frame with its full URL', Boolean(okFrame), fl.t);
  check('a frame on a blocked site shows only its origin (no path/query)', Boolean(badFrame) && !/secret123|inner/.test(badFrame.url), fl.t);
  if (okFrame) {
    const insnap = await call('browser_snapshot', { tabId: ftab, frameId: okFrame.frameId });
    check('snapshot inside an allowed frame reads its content', /Inside the frame/.test(insnap.t), insnap.t);
    const qRef = refFor(insnap.t, 'textbox "Query"');
    const goRef = refFor(insnap.t, 'button "Go"');
    check('type + click inside the frame work',
      !(await call('browser_type', { tabId: ftab, frameId: okFrame.frameId, ref: qRef, text: 'hello' })).isError
      && !(await call('browser_click', { tabId: ftab, frameId: okFrame.frameId, ref: goRef })).isError
      && /frame got: hello/.test((await call('browser_text', { tabId: ftab, frameId: okFrame.frameId })).t));
    const w2 = await call('browser_wait', { tabId: ftab, frameId: okFrame.frameId, text: 'frame got: hello', timeoutMs: 3000 });
    check('browser_wait works inside the frame', !w2.isError, w2.t);
  }
  if (badFrame) {
    const bs = await call('browser_snapshot', { tabId: ftab, frameId: badFrame.frameId });
    check('reading a frame on a blocked site is refused', bs.isError && /not on the allowed list/.test(bs.t), bs.t);
    const bc = await call('browser_click', { tabId: ftab, frameId: badFrame.frameId, ref: 'e1' });
    check('acting in a frame on a blocked site is refused', bc.isError && /not on the allowed list/.test(bc.t), bc.t);
  }
  const nf = await call('browser_snapshot', { tabId: ftab, frameId: 987654 });
  check('unknown frameId gives a clear error', nf.isError && /does not exist/.test(nf.t), nf.t);
  await call('browser_close', { tabId: ftab });

  // ── 3c. browser_paginate ───────────────────────────────────────────────────
  console.log('Paginate');
  const po = await call('browser_open', { url: `${ALLOWED}/pager` });
  const ptab = JSON.parse(po.t).tabId;
  const psnap = await call('browser_snapshot', { tabId: ptab });
  const prevRef = refFor(psnap.t, 'button "Prev"');
  const monthRef = refFor(psnap.t, 'select "Month"');
  const pg = await call('browser_paginate', { tabId: ptab, nextRef: prevRef, labelRef: monthRef, from: 'Summary:', busyText: 'Loading…', count: 6, settleMs: 300 });
  const pr = pg.isError ? null : JSON.parse(pg.t.slice(pg.t.indexOf('{')));
  check('paginate collects the start page and each following page, in order',
    Boolean(pr) && pr.results.map((x) => x.label).join('|') === 'Month 10|Month 9|Month 8|Month 7', pg.t);
  check('paginate keeps only the text from the marker and never captures the loading state',
    Boolean(pr) && pr.results.every((x) => /^Summary: Month \d+ total$/.test(x.text)), pg.t);
  check('paginate stops when the page stops changing (end of range)',
    Boolean(pr) && pr.clicksDone === 3 && /stopped changing/.test(pr.stoppedBecause), pg.t);
  const pgBad = await call('browser_paginate', { tabId: ptab, nextRef: 'e9999', count: 2 });
  check('paginate reports a stale/unknown ref instead of looping', !pgBad.isError && /could not click/.test(pgBad.t), pgBad.t);
  const ccRef = refFor(psnap.t, 'textbox "Card"');
  check('snapshot hides a card-number field value', /textbox "Card" value=<hidden>/.test(psnap.t) && !/4111/.test(psnap.t), psnap.t);
  const pgCc = await call('browser_paginate', { tabId: ptab, nextRef: 'e9999', labelRef: ccRef, count: 1 });
  check('paginate labelRef cannot be used to read a card-number field',
    Boolean(ccRef) && !pgCc.isError && !/4111/.test(pgCc.t) && /"label": "<hidden>"/.test(pgCc.t), pgCc.t);
  await call('browser_close', { tabId: ptab });

  // ── 4. Allowed-site enforcement ────────────────────────────────────────────
  console.log('Site allowlist');
  // A redirect (think SSO) can land a tab we opened on a site that is not allowed. We must not describe that page.
  const redir = await call('browser_open', { url: `${ALLOWED}/redirect` });
  const rd = redir.isError ? null : JSON.parse(redir.t);
  check('open that redirects to a blocked site is reported as not allowed', Boolean(rd) && rd.allowed === false, redir.t);
  check('...and reveals only that site\'s origin: no path, query string or title',
    Boolean(rd) && rd.url === BLOCKED && !('title' in rd) && !/secret456|other/i.test(redir.t), redir.t);
  if (rd) await call('browser_close', { tabId: rd.tabId });
  const blockedOpen = await call('browser_open', { url: `${BLOCKED}/` });
  check('cannot open a site that is not allowed', blockedOpen.isError && /not on the allowed list/.test(blockedOpen.t), blockedOpen.t);
  const blockedNav = await call('browser_navigate', { tabId, url: `${BLOCKED}/` });
  check('cannot navigate to a site that is not allowed', blockedNav.isError && /not on the allowed list/.test(blockedNav.t), blockedNav.t);

  const snap2 = await call('browser_snapshot', { tabId });
  await call('browser_click', { tabId, ref: refFor(snap2.t, 'link "Other host"') });
  await call('browser_wait', { tabId, ms: 1500 });
  const stranded = await call('browser_snapshot', { tabId });
  check('after leaving for a blocked host, reading the page is refused', stranded.isError && /not on the allowed list/.test(stranded.t), stranded.t);
  const listed = JSON.parse((await call('browser_tabs')).t);
  check('tabs on blocked hosts are hidden from the agent', !listed.tabs.some((t) => t.tabId === tabId) && listed.hiddenTabs >= 1, JSON.stringify(listed));

  const rel = await call('browser_navigate', { tabId, url: 'reload' });
  const rl = rel.isError ? null : JSON.parse(rel.t);
  check('reload while stranded on a blocked site does not reveal its URL path or title',
    Boolean(rl) && rl.allowed === false && rl.url === BLOCKED && !('title' in rl) && !/other/i.test(rel.t), rel.t);

  const back = await call('browser_navigate', { tabId, url: 'back' });
  check('agent-opened tab can navigate back to an allowed page', !back.isError && JSON.parse(back.t).allowed === true, back.t);
  const second = await call('browser_navigate', { tabId, url: `${ALLOWED}/second` });
  check('browser_navigate to an allowed URL', !second.isError && /Second/.test(second.t), second.t);
  check('reading works again once back on an allowed site', /Second page/.test((await call('browser_text', { tabId })).t));

  const closed = await call('browser_close', { tabId });
  check('browser_close closes an agent-opened tab', !closed.isError, closed.t);
  const after = JSON.parse((await call('browser_tabs')).t);
  check('closed tab is gone', !after.tabs.some((t) => t.tabId === tabId));
} catch (e) {
  failed++;
  console.log(`  ✗ aborted: ${e.message}`);
} finally {
  stopBrowser();
  await client.close().catch(() => {});
  fixtures.forEach((s) => s.close());
  console.log(`\n${passed} passed, ${failed} failed   (logs: ${tmp})`);
  process.exit(failed ? 1 : 0);
}
