'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

test('manifest only injects into and requests the HZCU classroom origin', () => {
  const expected = 'https://classroom.hzcu.edu.cn/*';
  assert.deepEqual(manifest.host_permissions, [expected]);
  assert.deepEqual(manifest.content_scripts.map(item => item.matches), [[expected]]);
});

test('API permissions remain optional and unchanged for OpenAI-compatible providers', () => {
  assert.deepEqual(manifest.permissions, ['storage', 'offscreen']);
  assert.deepEqual(manifest.optional_host_permissions, [
    'https://*/*',
    'http://localhost/*',
    'http://127.0.0.1/*'
  ]);
});

test('user-visible branding is HZCU-specific while the internal package name stays stable', () => {
  assert.equal(manifest.name, '城院网课助手');
  assert.equal(manifest.action.default_title, '城院网课助手');
  assert.equal(pkg.name, 'wangke-assistant-extension');
  for (const rel of [
    'README.md',
    'src/offscreen/offscreen.html',
    'src/ui/options/options.html',
    'src/ui/popup/popup.html'
  ]) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(text.includes('城院网课助手'), rel + ' 应使用统一品牌名');
  }
});

test('all manifest-referenced extension resources exist', () => {
  const resources = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_page,
    ...manifest.content_scripts.flatMap(item => item.js || []),
    ...Object.values(manifest.icons || {})
  ];
  for (const rel of resources) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), '缺少 manifest 资源: ' + rel);
  }
});

test('release metadata declares version 0.3.0 and the MIT license', () => {
  assert.equal(manifest.version, '0.3.0');
  assert.equal(pkg.version, '0.3.0');
  const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  assert.match(license, /^MIT License\r?\n/);
  assert.ok(license.includes('Copyright (c) 2026 ZZyYyff'));
});
