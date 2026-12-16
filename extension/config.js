'use strict';

// Shared by the background script and the popup (loaded as a plain script, so these are globals).

const FFA_DEFAULTS = { enabled: true, port: 17655, token: '', allowedHosts: [] };

function ffaNormalizePattern(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '');
}

// A pattern is either an exact host ("example.com") or a wildcard ("*.example.com",
// which also matches example.com itself).
function ffaHostAllowed(hostname, patterns) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  return (patterns || []).some((raw) => {
    const p = ffaNormalizePattern(raw);
    if (!p) return false;
    if (p.startsWith('*.')) {
      const base = p.slice(2);
      return host === base || host.endsWith('.' + base);
    }
    return host === p;
  });
}

function ffaUrlAllowed(url, patterns) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return ffaHostAllowed(u.hostname, patterns);
  } catch {
    return false;
  }
}
