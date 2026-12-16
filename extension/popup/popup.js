'use strict';

const $ = (id) => document.getElementById(id);

async function activeTabHost() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  try {
    const u = new URL(tab.url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname : '';
  } catch {
    return '';
  }
}

function parseList(text) {
  return text.split('\n').map(ffaNormalizePattern).filter(Boolean);
}

async function render() {
  const cfg = { ...FFA_DEFAULTS, ...(await browser.storage.local.get(Object.keys(FFA_DEFAULTS))) };
  const st = await browser.runtime.sendMessage({ type: 'getState' });

  $('enabled').checked = cfg.enabled;
  if (document.activeElement !== $('allowed')) $('allowed').value = cfg.allowedHosts.join('\n');
  if (document.activeElement !== $('port')) $('port').value = cfg.port;
  $('token').placeholder = cfg.token ? '•••••••• (saved — paste to replace)' : 'paste from: node server/index.js --token';

  const dot = $('dot');
  dot.className = 'dot' + (st.connected ? ' on' : cfg.enabled ? ' warn' : '');
  $('status').textContent = !cfg.enabled ? 'Off' : st.connected ? 'Connected to agent' : 'Not connected';
  $('statusDetail').textContent = st.connected ? '' : (st.lastError || '');

  const host = await activeTabHost();
  const btn = $('toggleSite');
  $('currentHost').textContent = host || '(not a web page)';
  $('siteNote').textContent = '';
  btn.disabled = !host;
  btn.classList.remove('danger');
  if (host && ffaHostAllowed(host, cfg.allowedHosts)) {
    btn.textContent = 'Stop allowing the agent on this site';
    btn.classList.add('danger');
    btn.dataset.mode = 'remove';
  } else {
    btn.textContent = host ? `Allow the agent on ${host}` : 'Allow the agent on this site';
    btn.dataset.mode = 'add';
  }
}

async function saveAllowed(list) {
  await browser.storage.local.set({ allowedHosts: [...new Set(list)] });
}

$('toggleSite').addEventListener('click', async () => {
  const host = await activeTabHost();
  if (!host) return;
  const cfg = { ...FFA_DEFAULTS, ...(await browser.storage.local.get('allowedHosts')) };
  if ($('toggleSite').dataset.mode === 'add') {
    await saveAllowed([...cfg.allowedHosts, host]);
  } else {
    const kept = cfg.allowedHosts.filter((p) => ffaNormalizePattern(p) !== host);
    await saveAllowed(kept);
    if (ffaHostAllowed(host, kept)) {
      $('siteNote').textContent = 'Still allowed by a wildcard entry — edit the list below to remove it.';
    }
  }
  await render();
});

$('enabled').addEventListener('change', () => browser.storage.local.set({ enabled: $('enabled').checked }));
$('allowed').addEventListener('change', () => saveAllowed(parseList($('allowed').value)).then(render));
$('port').addEventListener('change', () => {
  const port = Number($('port').value);
  if (port >= 1024 && port <= 65535) browser.storage.local.set({ port });
});
$('token').addEventListener('change', async () => {
  const token = $('token').value.trim();
  if (token) await browser.storage.local.set({ token });
  $('token').value = '';
  await render();
});

browser.storage.onChanged.addListener(() => setTimeout(render, 300));
render();
setInterval(render, 2000);
