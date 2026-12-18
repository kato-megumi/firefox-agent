import fs from 'node:fs';
import path from 'node:path';

/**
 * Validate a URL for browser_fetch_image and ensure blob: URLs carry a tabId.
 */
export function assertFetchImageArgs(url, tabId) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (!['http:', 'https:', 'blob:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}": only http(s) and blob URLs are allowed.`);
  }
  if (parsed.protocol === 'blob:' && !tabId) {
    throw new Error("blob: URLs need tabId: the blob lives in that tab's page realm");
  }
  return parsed.protocol;
}

/**
 * Validate an existing absolute saveTo directory and build a safe destination file path.
 */
export function resolveImageSavePath(saveTo, url, mimeType = '') {
  if (!path.isAbsolute(saveTo)) {
    throw new Error('saveTo must be an absolute directory path.');
  }
  const dir = path.resolve(saveTo);
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new Error(`saveTo directory does not exist: ${dir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`saveTo is not a directory: ${dir}`);
  }

  const rawExt = (String(mimeType).split('/')[1] || 'bin').split('+')[0].trim().replace(/[^A-Za-z0-9]/g, '');
  const ext = rawExt || 'bin';
  const rawBase = (String(url).split('?')[0].split('#')[0].split('/').pop() || '');
  const base = rawBase.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  const name = /\.[A-Za-z]{2,5}$/.test(base) ? base : `${base || 'image'}.${ext}`;
  const target = path.join(dir, name);
  if (path.dirname(target) !== dir) {
    throw new Error('Invalid destination filename.');
  }
  return target;
}
