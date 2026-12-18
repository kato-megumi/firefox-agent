import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { assertFetchImageArgs, resolveImageSavePath } from '../fetch-image.js';

const require = createRequire(import.meta.url);
const { captureGeometry } = require('../../extension/background.js');

test('captureGeometry: full viewport without maxWidth keeps native dimensions', () => {
  assert.deepEqual(captureGeometry(1920, 1080, null, 0, 0), {
    sx: 0, sy: 0, sw: 1920, sh: 1080, w: 1920, h: 1080,
  });
});

test('captureGeometry: maxWidth downscales without upscaling smaller images', () => {
  assert.deepEqual(captureGeometry(1920, 1080, null, 0, 960), {
    sx: 0, sy: 0, sw: 1920, sh: 1080, w: 960, h: 540,
  });
  assert.deepEqual(captureGeometry(800, 600, null, 0, 1200), {
    sx: 0, sy: 0, sw: 800, sh: 600, w: 800, h: 600,
  });
});

test('captureGeometry: scales CSS box by DPR and downscales output', () => {
  assert.deepEqual(
    captureGeometry(2000, 1200, { x: 100, y: 50, width: 400, height: 300 }, 1000, 400),
    { sx: 200, sy: 100, sw: 800, sh: 600, w: 400, h: 300 },
  );
});

test('captureGeometry: clamps negative origin without shifting crop past right/bottom edge', () => {
  assert.deepEqual(
    captureGeometry(1000, 800, { x: -20, y: -10, width: 100, height: 50 }, 1000, 0),
    { sx: 0, sy: 0, sw: 80, sh: 40, w: 80, h: 40 },
  );
  assert.deepEqual(
    captureGeometry(1000, 800, { x: 950, y: 760, width: 100, height: 100 }, 1000, 0),
    { sx: 950, sy: 760, sw: 50, sh: 40, w: 50, h: 40 },
  );
});

test('captureGeometry: rejects empty, off-screen, or invalid viewport inputs', () => {
  assert.throws(() => captureGeometry(1000, 800, { x: 10, y: 10, width: 0, height: 20 }, 1000, 0), /empty/i);
  assert.throws(() => captureGeometry(1000, 800, { x: -100, y: 10, width: 50, height: 20 }, 1000, 0), /empty/i);
  assert.throws(() => captureGeometry(1000, 800, { x: 1010, y: 10, width: 50, height: 20 }, 1000, 0), /empty/i);
  assert.throws(() => captureGeometry(1000, 800, { x: 10, y: 10, width: 50, height: 20 }, 0, 0), /viewport/i);
});

test('assertFetchImageArgs: accepts http(s) and blob with tabId, rejects others', () => {
  assert.equal(assertFetchImageArgs('https://example.com/a.png'), 'https:');
  assert.equal(assertFetchImageArgs('http://127.0.0.1:8080/x'), 'http:');
  assert.equal(assertFetchImageArgs('blob:https://chatgpt.com/abc', 7), 'blob:');
  assert.throws(() => assertFetchImageArgs('blob:https://chatgpt.com/abc'), /tabId/);
  assert.throws(() => assertFetchImageArgs('file:///etc/passwd'), /Unsupported URL scheme/);
  assert.throws(() => assertFetchImageArgs('not a url'), /Invalid URL/);
});

test('resolveImageSavePath: validates folder and derives safe filename with extension', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffa-unit-'));
  try {
    assert.equal(
      resolveImageSavePath(tmpDir, 'blob:https://chatgpt.com/550e8400', 'image/png'),
      path.join(tmpDir, '550e8400.png'),
    );
    assert.equal(
      resolveImageSavePath(tmpDir, 'https://example.com/assets/photo.webp?w=100', 'image/webp'),
      path.join(tmpDir, 'photo.webp'),
    );
    assert.equal(
      resolveImageSavePath(tmpDir, 'https://example.com/v1.2', 'image/png'),
      path.join(tmpDir, 'v1.2.png'),
    );
    assert.equal(
      resolveImageSavePath(tmpDir, 'https://example.com/icon', 'image/svg+xml'),
      path.join(tmpDir, 'icon.svg'),
    );
    assert.equal(
      resolveImageSavePath(tmpDir, 'https://example.com/..', 'image/jpeg'),
      path.join(tmpDir, 'image.jpeg'),
    );
    assert.throws(() => resolveImageSavePath('relative/dir', 'https://example.com/a.png', 'image/png'), /absolute/);
    assert.throws(() => resolveImageSavePath(path.join(tmpDir, 'missing'), 'https://example.com/a.png', 'image/png'), /does not exist/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
