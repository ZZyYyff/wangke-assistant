'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const FORM_IDS = [
  'baseUrl', 'apiKey', 'model', 'targetLang', 'translateEnabled',
  'subtitlePosition', 'speed', 'stormUseAI', 'save', 'status', 'migrationNotice'
];

function createHarness(permissionResponse) {
  const elements = {};
  for (const id of FORM_IDS) {
    const type = id === 'translateEnabled' || id === 'stormUseAI' ? 'checkbox' : 'text';
    elements[id] = {
      id,
      type,
      value: '',
      checked: false,
      textContent: '',
      hidden: false,
      listeners: {},
      classList: {
        ok: false,
        toggle(name, on) { if (name === 'ok') this.ok = !!on; }
      },
      addEventListener(event, fn) { this.listeners[event] = fn; }
    };
  }

  const stored = {
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-options-test',
    model: 'deepseek-flash',
    targetLang: '简体中文',
    translateEnabled: false,
    subtitlePosition: 'bottom',
    speed: 1.5,
    stormUseAI: false
  };
  const calls = { set: [], remove: [], permissions: [] };

  const chrome = {
    runtime: {
      async sendMessage(msg) {
        calls.permissions.push(msg);
        return permissionResponse;
      }
    },
    storage: {
      local: {
        async get(defaults) {
          return { ...(defaults || {}), ...stored };
        },
        async set(values) { calls.set.push({ ...values }); },
        async remove(key) { calls.remove.push(key); }
      }
    }
  };

  const document = {
    getElementById(id) {
      if (!elements[id]) throw new Error('缺少模拟元素: ' + id);
      return elements[id];
    }
  };

  const context = vm.createContext({
    console,
    URL,
    setTimeout,
    chrome,
    document
  });
  for (const rel of ['src/shared/common.js', 'src/ui/options/options.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  }

  return {
    elements,
    calls,
    async clickSave() {
      await new Promise(resolve => setTimeout(resolve, 0));
      await elements.save.listeners.click();
    }
  };
}

test('denying API host permission shows an error and does not claim the settings were saved', async () => {
  const h = createHarness({ ok: true, granted: false });
  await h.clickSave();
  assert.equal(h.calls.set.length, 0);
  assert.equal(h.calls.remove.length, 0);
  assert.equal(h.elements.status.classList.ok, false);
  assert.match(h.elements.status.textContent, /未获 API 域名访问权限/);
  assert.equal(h.calls.permissions.length, 1);
  assert.equal(h.calls.permissions[0].origin, 'https://api.deepseek.com');
});

test('granting API host permission saves settings and clears the migration notice', async () => {
  const h = createHarness({ ok: true, granted: true });
  await h.clickSave();
  assert.equal(h.calls.set.length, 1);
  assert.equal(h.calls.set[0].apiKey, 'sk-options-test');
  assert.equal(h.calls.remove[0], 'legacyModelMigration');
  assert.equal(h.elements.migrationNotice.hidden, true);
  assert.equal(h.elements.status.classList.ok, true);
  assert.equal(h.elements.status.textContent, '已保存。');
});
