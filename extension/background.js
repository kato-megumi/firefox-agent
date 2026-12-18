'use strict';

// Background script: keeps a WebSocket open to the local MCP server and executes its commands.
// Every command is checked against the allowed-sites list *at execution time*.

let ws = null;
let retryTimer = null;
const state = { connected: false, lastError: '' };
const agentTabs = new Set(); // tabs opened by the agent (the only ones it may close)

// Pure geometry for screenshot clip/downscale: box is a CSS-px rect in the main frame
// (null for full viewport), innerWidth is the main-frame viewport width in CSS px.
function captureGeometry(bmpW, bmpH, box, innerWidth, maxWidth) {
  let sx = 0, sy = 0, sw = bmpW, sh = bmpH;
  if (box) {
    if (!Number.isFinite(innerWidth) || innerWidth <= 0) throw new Error('Invalid viewport width');
    if (!(box.width > 0) || !(box.height > 0)) throw new Error('Clip region is empty');
    const s = bmpW / innerWidth;
    const x1 = Math.max(0, Math.round(box.x * s));
    const y1 = Math.max(0, Math.round(box.y * s));
    const x2 = Math.min(bmpW, Math.round((box.x + box.width) * s));
    const y2 = Math.min(bmpH, Math.round((box.y + box.height) * s));
    sx = x1;
    sy = y1;
    sw = x2 - x1;
    sh = y2 - y1;
    if (sw < 1 || sh < 1) throw new Error('Clip region is empty');
  }
  const scale = maxWidth ? Math.min(1, maxWidth / sw) : 1;
  return { sx, sy, sw, sh, w: Math.max(1, Math.round(sw * scale)), h: Math.max(1, Math.round(sh * scale)) };
}

async function getConfig() {
  const stored = await browser.storage.local.get(Object.keys(FFA_DEFAULTS));
  return { ...FFA_DEFAULTS, ...stored };
}

// ── Connection ───────────────────────────────────────────────────────────────

function setState(connected, lastError = '') {
  state.connected = connected;
  state.lastError = lastError;
  getConfig().then((cfg) => {
    if (!cfg.enabled) {
      browser.browserAction.setBadgeText({ text: 'OFF' });
      browser.browserAction.setBadgeBackgroundColor({ color: '#6b7280' });
    } else if (connected) {
      browser.browserAction.setBadgeText({ text: 'ON' });
      browser.browserAction.setBadgeBackgroundColor({ color: '#2e7d32' });
    } else {
      browser.browserAction.setBadgeText({ text: '' });
    }
  });
}

function scheduleRetry(ms = 3000) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, ms);
}

async function connect() {
  clearTimeout(retryTimer);
  if (ws) {
    const old = ws;
    ws = null;
    try { old.close(); } catch { /* already closed */ }
  }

  const cfg = await getConfig();
  if (!cfg.enabled) return setState(false, 'Agent control is switched off.');
  if (!cfg.token) return setState(false, 'No token set. Paste it in the popup.');

  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${cfg.port}/agent`);
  } catch (e) {
    setState(false, e.message);
    return scheduleRetry();
  }
  ws = sock;

  sock.onopen = async () => {
    let browserInfo = null;
    try { browserInfo = await browser.runtime.getBrowserInfo(); } catch { /* optional */ }
    sock.send(JSON.stringify({ type: 'auth', token: cfg.token, browser: browserInfo }));
  };
  sock.onmessage = (ev) => onSocketMessage(sock, ev.data);
  sock.onerror = () => { /* onclose follows */ };
  sock.onclose = (ev) => {
    if (ws !== sock) return;
    ws = null;
    setState(false, ev.reason || 'MCP server not reachable (is Claude Code running with the browser MCP server?).');
    // A wrong token or a second browser: back off instead of hammering the server.
    scheduleRetry(ev.code === 4401 || ev.code === 4409 ? 15000 : 3000);
  };
}

async function onSocketMessage(sock, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }

  if (msg.type === 'ready') {
    setState(true);
    return;
  }
  if (msg.id === undefined) return;

  try {
    const result = await handle(msg.method, msg.params || {});
    sock.send(JSON.stringify({ id: msg.id, result }));
  } catch (e) {
    sock.send(JSON.stringify({ id: msg.id, error: (e && e.message) || String(e) }));
  }
}

if (typeof browser !== 'undefined') {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') connect();
  });

  browser.tabs.onRemoved.addListener((tabId) => agentTabs.delete(tabId));

  browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'getState') return Promise.resolve({ ...state });
    if (msg && msg.type === 'reconnect') { connect(); return Promise.resolve({ ok: true }); }
    return undefined;
  });
}

// ── Allowed-site enforcement ─────────────────────────────────────────────────

function describeHost(url) {
  try { return new URL(url).hostname || url; } catch { return url; }
}

function assertUrlAllowed(url, cfg) {
  if (!ffaUrlAllowed(url, cfg.allowedHosts)) {
    throw new Error(
      `Site "${describeHost(url)}" is not on the allowed list. ` +
      'Ask the user to open the extension popup and allow it (the agent cannot do this itself).'
    );
  }
}

async function allowedTab(tabId, cfg) {
  let tab;
  try { tab = await browser.tabs.get(tabId); } catch { throw new Error(`Tab ${tabId} does not exist. Call browser_tabs for current ids.`); }
  assertUrlAllowed(tab.url, cfg);
  return tab;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function waitForLoad(tabId, timeout = 15000) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      browser.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    const timer = setTimeout(finish, timeout);
    browser.tabs.onUpdated.addListener(onUpdated);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A frame (iframe) is treated like a tab: its own site must be on the allowed list.
async function allowedFrame(tabId, frameId, cfg) {
  let f = null;
  try { f = await browser.webNavigation.getFrame({ tabId, frameId }); } catch { /* handled below */ }
  if (!f) throw new Error(`Frame ${frameId} does not exist in tab ${tabId}. Call browser_frames for current ids.`);
  assertUrlAllowed(f.url, cfg);
}

async function callContent(tabId, cfg, message, frameId = 0) {
  await allowedTab(tabId, cfg);
  if (frameId) await allowedFrame(tabId, frameId, cfg);
  // Injecting is idempotent: content.js guards against double-initialisation.
  await browser.tabs.executeScript(tabId, { file: '/content.js', frameId });
  const res = await browser.tabs.sendMessage(tabId, { __ffAgent: true, ...message }, { frameId });
  if (res && res.error) throw new Error(res.error);
  return res;
}

// An element addressed by role/name may not exist yet (the page is still rendering): keep looking for a
// few seconds before giving up. Timers live here, not in the page, because background tabs throttle them.
const TARGET_WAIT_MS = 4000;
async function callContentTargeted(tabId, cfg, message, frameId = 0) {
  const byName = !message.ref && Boolean(message.role || message.name);
  const deadline = Date.now() + TARGET_WAIT_MS;
  for (;;) {
    try {
      return await callContent(tabId, cfg, message, frameId);
    } catch (e) {
      if (!byName || !/^No visible element matches/.test(e.message) || Date.now() > deadline) throw e;
      await sleep(300);
    }
  }
}

// While polling a page that may be navigating, most errors are just "not ready yet". These are not:
// a site that is not allowed, and a content script that does not know the command (the extension was
// updated on disk but not reloaded, so background and content scripts are different versions).
const fatalForPolling = (e) => /not on the allowed list|Unknown content command/.test(e.message);

// Wait until the page text has stopped changing for `settleMs` (best effort, gives up after `timeout`).
// Only an allowed-list failure is an error.
async function settlePage(tabId, cfg, frameId, { settleMs = 500, timeout = 5000 } = {}) {
  const t0 = Date.now();
  await sleep(250); // let a click that starts a navigation actually start it
  try {
    if ((await browser.tabs.get(tabId)).status === 'loading') await waitForLoad(tabId, timeout);
  } catch { /* the tab is gone; the probe below reports it */ }
  let last = null;
  let lastChange = Date.now();
  while (Date.now() - t0 < timeout) {
    let stamp = null;
    try { stamp = (await callContent(tabId, cfg, { cmd: 'probe' }, frameId)).stamp; } catch (e) { if (fatalForPolling(e)) throw e; }
    if (stamp !== null) {
      if (stamp !== last) { last = stamp; lastChange = Date.now(); }
      else if (Date.now() - lastChange >= settleMs) return;
    }
    await sleep(150);
  }
}

// `snapshot: true` on an action returns the page outline in the same call, once the page has settled.
// The action has already happened by then, so a failure here is reported next to its result, not instead of it.
async function withSnapshot(p, cfg, result, tabId) {
  if (!p.snapshot) return result;
  try {
    await settlePage(tabId, cfg, p.frameId || 0);
    const s = await callContent(tabId, cfg, { cmd: 'snapshot' }, p.frameId || 0);
    return { ...result, snapshot: s.text };
  } catch (e) {
    return { ...result, snapshotError: e.message };
  }
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return '(no url)'; }
}

async function tabSummary(tabId, cfg) {
  const t = await browser.tabs.get(tabId);
  const allowed = ffaUrlAllowed(t.url, cfg.allowedHosts);
  // A tab can end up on a site that is not allowed (an SSO redirect, "back", "reload"). Its full URL
  // and title can carry tokens or personal data, so describe it by origin only, as browser_frames does.
  if (!allowed) return { tabId: t.id, url: originOf(t.url), allowed };
  return { tabId: t.id, url: t.url, title: t.title, allowed };
}

// ── Command handlers ─────────────────────────────────────────────────────────

async function handle(method, p) {
  const cfg = await getConfig();
  if (!cfg.enabled) throw new Error('Agent control is switched off in the extension popup.');

  switch (method) {
    case 'status': {
      const v = browser.runtime.getManifest().version;
      return { extensionVersion: v, allowedHosts: cfg.allowedHosts };
    }

    case 'tabs': {
      const all = await browser.tabs.query({});
      const tabs = [];
      let hidden = 0;
      for (const t of all) {
        if (ffaUrlAllowed(t.url, cfg.allowedHosts)) {
          tabs.push({
            tabId: t.id, windowId: t.windowId, active: t.active,
            title: t.title, url: t.url, openedByAgent: agentTabs.has(t.id),
          });
        } else {
          hidden++;
        }
      }
      return { tabs, hiddenTabs: hidden };
    }

    case 'open': {
      assertUrlAllowed(p.url, cfg);
      const tab = await browser.tabs.create({ url: p.url, active: false });
      agentTabs.add(tab.id);
      await waitForLoad(tab.id);
      return withSnapshot(p, cfg, await tabSummary(tab.id, cfg), tab.id);
    }

    case 'navigate': {
      // A tab the agent opened may leave a not-allowed page (e.g. a login redirect) so it can get
      // back on track; leaving a page reveals nothing. The target must still be allowed.
      if (agentTabs.has(p.tabId)) await browser.tabs.get(p.tabId);
      else await allowedTab(p.tabId, cfg);
      const loaded = waitForLoad(p.tabId);
      if (p.url === 'back') await browser.tabs.goBack(p.tabId);
      else if (p.url === 'forward') await browser.tabs.goForward(p.tabId);
      else if (p.url === 'reload') await browser.tabs.reload(p.tabId);
      else {
        assertUrlAllowed(p.url, cfg);
        await browser.tabs.update(p.tabId, { url: p.url });
      }
      await loaded;
      return withSnapshot(p, cfg, await tabSummary(p.tabId, cfg), p.tabId);
    }

    case 'close': {
      if (!agentTabs.has(p.tabId)) throw new Error('The agent may only close tabs it opened itself.');
      await browser.tabs.remove(p.tabId);
      agentTabs.delete(p.tabId);
      return { closed: p.tabId };
    }

    case 'screenshot': {
      await allowedTab(p.tabId, cfg);
      const dataUrl = await browser.tabs.captureTab(p.tabId, { format: 'jpeg', quality: 70 });
      const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
      if (!m) throw new Error('Unexpected screenshot format');
      const maxWidth = p.maxWidth || 0;
      const clip = p.clip || null;
      const clipRef = p.clipRef || null;
      if (!maxWidth && !clip && !clipRef) return { mimeType: m[1], data: m[2] };
      // Re-encode through a canvas so the result fits the MCP image ingest cap: optional clip
      // (snapshot ref or CSS-px box in the main frame) and optional downscale to maxWidth.
      const bin = atob(m[2]);
      const src = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) src[i] = bin.charCodeAt(i);
      const bmp = await createImageBitmap(new Blob([src], { type: m[1] }));
      let box = clip;
      if (clipRef) box = await callContent(p.tabId, cfg, { cmd: 'rect', ref: clipRef }, 0);
      const met = box ? await callContent(p.tabId, cfg, { cmd: 'metrics' }, 0) : null;
      const { sx, sy, sw, sh, w, h } = captureGeometry(bmp.width, bmp.height, box, met ? met.innerWidth : 0, maxWidth);
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 85 });
      const out = new Uint8Array(await blob.arrayBuffer());
      let acc = '';
      for (let i = 0; i < out.length; i += 0x8000) acc += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
      return { mimeType: 'image/jpeg', data: btoa(acc), width: w, height: h };
    }

    case 'fetchImage': {
      if (p.tabId) await allowedTab(p.tabId, cfg);
      if (!ffaUrlAllowed(p.url, cfg.allowedHosts)) throw new Error('URL not in allowed hosts: ' + p.url);
      const res = await fetch(p.url);
      if (res.url && !ffaUrlAllowed(res.url, cfg.allowedHosts)) {
        throw new Error('Redirected URL not in allowed hosts: ' + res.url);
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const mime = (res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
      const out = new Uint8Array(await res.arrayBuffer());
      let acc = '';
      for (let i = 0; i < out.length; i += 0x8000) acc += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
      return { mimeType: mime, data: btoa(acc), bytes: out.length };
    }

    case 'src': {
      await allowedTab(p.tabId, cfg);
      return callContent(p.tabId, cfg, { cmd: 'src', ref: p.ref }, p.frameId || 0);
    }

    case 'fetchBlob': {
      await allowedTab(p.tabId, cfg);
      return callContent(p.tabId, cfg, { cmd: 'fetchBlob', url: p.url }, p.frameId || 0);
    }

    case 'frames': {
      await allowedTab(p.tabId, cfg);
      const all = await browser.webNavigation.getAllFrames({ tabId: p.tabId });
      return {
        frames: all.filter((f) => !f.errorOccurred).map((f) => {
          const allowed = ffaUrlAllowed(f.url, cfg.allowedHosts);
          // Only reveal the full URL (which can carry tokens) for frames on allowed sites.
          return { frameId: f.frameId, parentFrameId: f.parentFrameId, allowed, url: allowed ? f.url : originOf(f.url) };
        }),
      };
    }

    case 'paginate': {
      // Click a "next/previous" control repeatedly and collect an excerpt of each page, in one call.
      // Every step goes through callContent, so the tab/frame allowlist is enforced each time.
      const { tabId, nextRef, labelRef, from, busyText } = p;
      const frameId = p.frameId || 0;
      const clicks = Math.min(Math.max(1, p.count | 0 || 12), 200);
      const maxChars = Math.min(Math.max(200, p.maxChars | 0 || 1500), 5000);
      const settleMs = Math.min(Math.max(200, p.settleMs | 0 || 900), 5000);
      const budget = Math.min(p.timeBudgetMs || 50000, 100000);
      const started = Date.now();
      const readPage = async () => (await callContent(tabId, cfg, { cmd: 'text', maxChars: 200000 }, frameId)).text;
      const tidy = (t) => t.replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();

      // Wait until the page text differs from `baseline` (when given) and has stopped changing.
      const settle = async (baseline, timeout) => {
        const t0 = Date.now();
        let last = null;
        let lastChange = Date.now();
        for (;;) {
          let cur = null;
          try { cur = await readPage(); } catch (e) { if (/not on the allowed list/.test(e.message)) throw e; }
          if (cur !== null) {
            if (cur !== last) { last = cur; lastChange = Date.now(); }
            const busy = busyText && cur.includes(busyText);
            if (!busy && cur !== baseline && Date.now() - lastChange >= settleMs) return cur;
          }
          if (Date.now() - t0 > timeout) return null;
          await sleep(200);
        }
      };
      const excerpt = async (text) => {
        let label = null;
        if (labelRef) { try { label = (await callContent(tabId, cfg, { cmd: 'readValue', ref: labelRef }, frameId)).value; } catch { /* stale ref */ } }
        let body;
        if (from) {
          const i = text.lastIndexOf(from);
          body = i >= 0 ? text.slice(i) : `(marker "${from}" not found)`;
        } else body = text;
        body = tidy(body);
        return { label, text: body.length > maxChars ? body.slice(0, maxChars) + '…' : body };
      };

      const results = [];
      let cur = await settle(null, 15000);
      if (cur === null) throw new Error('The page never settled (still loading or changing).');
      if (p.includeCurrent !== false) results.push(await excerpt(cur));
      let stopped = 'reached the requested count';
      let done = 0;
      for (; done < clicks; done++) {
        if (Date.now() - started > budget) { stopped = 'time budget reached; call again (includeCurrent:false) to continue'; break; }
        try { await callContent(tabId, cfg, { cmd: 'click', ref: nextRef }, frameId); }
        catch (e) { stopped = `could not click: ${e.message}`; break; }
        const next = await settle(cur, 6000);
        if (next === null) { stopped = 'page stopped changing after the click (reached the end of the range?)'; break; }
        cur = next;
        results.push(await excerpt(cur));
      }
      return { clicksDone: done, pages: results.length, stoppedBecause: stopped, results };
    }

    case 'wait': {
      // Conditions, all of which must hold: `text` is on the page, `gone` is not, and the page text has
      // not changed for `settleMs` (a streaming reply has finished). With none of them: a plain delay.
      const settleMs = Math.min(Math.max(p.settleMs | 0, 0), 30000);
      if (!p.text && !p.gone && !settleMs) {
        await sleep(Math.min(p.ms || 1000, 15000));
        return { waited: true };
      }
      await allowedTab(p.tabId, cfg);
      const frameId = p.frameId || 0;
      if (frameId) await allowedFrame(p.tabId, frameId, cfg);
      const started = Date.now();
      const deadline = started + Math.min(p.timeoutMs || 10000, 120000);
      let last = null;
      let lastChange = Date.now();
      let lastError = '';
      for (;;) {
        let r = null;
        try {
          r = await callContent(p.tabId, cfg, { cmd: 'probe', text: p.text, gone: p.gone }, frameId);
        } catch (e) {
          // The page may be navigating; keep polling until the deadline.
          if (fatalForPolling(e)) throw e;
          lastError = e.message;
        }
        if (r) {
          if (r.stamp !== last) { last = r.stamp; lastChange = Date.now(); }
          if (r.textOk && r.goneOk && Date.now() - lastChange >= settleMs) break;
        }
        if (Date.now() > deadline) {
          const unmet = [
            p.text && !(r && r.textOk) ? `text to appear: ${p.text}` : null,
            p.gone && !(r && r.goneOk) ? `text to disappear: ${p.gone}` : null,
            settleMs && r && r.textOk && r.goneOk ? `the page to stop changing for ${settleMs} ms` : null,
          ].filter(Boolean).join('; ');
          throw new Error(`Timed out waiting for ${unmet || 'the page'}.${lastError ? ` The page could not be read: ${lastError}` : ''}`);
        }
        await sleep(settleMs ? 200 : 400);
      }
      const out = { found: true, waitedMs: Date.now() - started };
      if (p.read) {
        out.text = (await callContent(p.tabId, cfg, { cmd: 'text', maxChars: p.maxChars, from: p.from }, frameId)).text;
      }
      return out;
    }

    case 'snapshot': {
      const { tabId, frameId, ...rest } = p;
      return callContent(tabId, cfg, { cmd: method, ...rest }, frameId || 0);
    }

    case 'text':
    case 'click':
    case 'type':
    case 'key':
    case 'scroll': {
      const { tabId, frameId, snapshot, ...rest } = p;
      const res = await callContentTargeted(tabId, cfg, { cmd: method, ...rest }, frameId || 0);
      return withSnapshot({ snapshot, frameId }, cfg, res, tabId);
    }

    default:
      throw new Error(`Unknown command: ${method}`);
  }
}

if (typeof browser !== 'undefined') connect();

// Test hook: undefined inside Firefox, so the browser never sees this.
if (typeof module !== 'undefined' && module.exports) module.exports = { captureGeometry };
