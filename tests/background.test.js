'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', 'src');

function createHarness(initialStorage) {
  const stored = { ...(initialStorage || {}) };
  const portConnectListeners = [];
  const runtimeMessageListeners = [];
  const installedListeners = [];
  const startupListeners = [];
  const offscreenMessages = [];
  let offscreenExists = false;
  let createdCount = 0;
  let closedCount = 0;
  let importScripts = null;

  class MockPort {
    constructor(name) {
      this.name = name;
      this.posted = [];
      this.messageListeners = [];
      this.disconnectListeners = [];
      this.onMessage = { addListener: fn => this.messageListeners.push(fn) };
      this.onDisconnect = { addListener: fn => this.disconnectListeners.push(fn) };
    }
    postMessage(msg) { this.posted.push(msg); }
    sendFromClient(msg) { for (const fn of this.messageListeners) fn(msg); }
    simulateClientDisconnect() { for (const fn of this.disconnectListeners) fn(); }
    disconnect() { this.simulateClientDisconnect(); }
  }

  const chrome = {
    runtime: {
      onInstalled: { addListener: fn => installedListeners.push(fn) },
      onStartup: { addListener: fn => startupListeners.push(fn) },
      onConnect: { addListener: fn => portConnectListeners.push(fn) },
      onMessage: { addListener: fn => runtimeMessageListeners.push(fn) },
      getURL: p => 'chrome-extension://test/' + p,
      getContexts: async () => offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : [],
      sendMessage: async msg => {
        if (msg && msg.target === 'offscreen') {
          offscreenMessages.push(msg);
          if (msg.type === 'storm-run') return { ok: true };
          if (msg.type === 'storm-cancel') return { ok: true };
        }
        return undefined;
      }
    },
    offscreen: {
      createDocument: async () => { createdCount++; offscreenExists = true; },
      closeDocument: async () => { closedCount++; offscreenExists = false; }
    },
    storage: {
      local: {
        async get(keys) {
          if (Array.isArray(keys)) {
            const out = {};
            for (const key of keys) if (Object.hasOwn(stored, key)) out[key] = stored[key];
            return out;
          }
          if (keys && typeof keys === 'object') {
            const out = {};
            for (const [key, fallback] of Object.entries(keys)) {
              out[key] = Object.hasOwn(stored, key) ? stored[key] : fallback;
            }
            return out;
          }
          return { ...stored };
        },
        async set(values) { Object.assign(stored, values); }
      }
    }
  };

  const context = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    AbortController,
    URL,
    chrome,
    importScripts: (...files) => {
      for (const file of files) {
        const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
        vm.runInContext(source, context, { filename: file });
      }
    }
  });
  const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  vm.runInContext(source, context, { filename: 'background.js' });

  return {
    stored,
    offscreenMessages,
    connect() {
      const port = new MockPort('ws-storm');
      for (const fn of portConnectListeners) fn(port);
      return port;
    },
    emitOffscreenEvent(event) {
      for (const fn of runtimeMessageListeners) {
        fn({ target: 'background', type: 'ws-offscreen-event', event }, {}, () => {});
      }
    },
    get createdCount() { return createdCount; },
    get closedCount() { return closedCount; },
    async waitFor(predicate, timeoutMs) {
      const deadline = Date.now() + (timeoutMs || 2000);
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      throw new Error('等待条件超时');
    }
  };
}

test('legacy official DeepSeek deepseek-chat is migrated once to deepseek-flash and other settings are untouched', async () => {
  const h = createHarness({
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    apiKey: 'sk-keep',
    stormUseAI: true
  });
  await h.waitFor(() => h.stored.model === 'deepseek-flash');
  assert.equal(h.stored.model, 'deepseek-flash');
  assert.equal(h.stored.legacyModelMigration, true);
  assert.equal(h.stored.apiKey, 'sk-keep');
  assert.equal(h.stored.stormUseAI, true);
});

test('custom model names and non-DeepSeek endpoints are never migrated', async () => {
  const custom = createHarness({
    baseUrl: 'https://api.deepseek.com',
    model: 'my-deepseek-model'
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(custom.stored.model, 'my-deepseek-model');

  const otherHost = createHarness({
    baseUrl: 'https://api.example.test/v1',
    model: 'deepseek-chat'
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(otherHost.stored.model, 'deepseek-chat');
});

test('background creates one offscreen document, forwards settings, progress, and result', async () => {
  const h = createHarness({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    model: 'deepseek-flash'
  });
  const port = h.connect();
  port.sendFromClient({ type: 'storm-start', jobId: 'job-1', plan: { chunks: [{}] } });

  await h.waitFor(() => h.offscreenMessages.some(m => m.type === 'storm-run' && m.jobId === 'job-1'));
  const run = h.offscreenMessages.find(m => m.type === 'storm-run' && m.jobId === 'job-1');
  assert.equal(h.createdCount, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(run.settings)), {
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    model: 'deepseek-flash'
  });

  h.emitOffscreenEvent({ type: 'progress', jobId: 'job-1', text: '生成分节笔记 1/2' });
  assert.ok(port.posted.some(m => m.type === 'storm-progress' && m.text === '生成分节笔记 1/2'));

  h.emitOffscreenEvent({
    type: 'result',
    jobId: 'job-1',
    ok: true,
    overview: '总览',
    sections: [{ index: 0, rangeLabel: '00:00:00', markdown: '#### 内容' }]
  });
  await h.waitFor(() => port.posted.some(m => m.type === 'storm-result'));
  const result = port.posted.find(m => m.type === 'storm-result');
  assert.equal(result.ok, true);
  assert.equal(result.overview, '总览');
  await h.waitFor(() => h.closedCount === 1);
});

test('two tabs run concurrently in one offscreen document and it closes only after both finish', async () => {
  const h = createHarness({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    model: 'deepseek-flash'
  });
  const portA = h.connect();
  const portB = h.connect();
  portA.sendFromClient({ type: 'storm-start', jobId: 'a', plan: { chunks: [{}] } });
  portB.sendFromClient({ type: 'storm-start', jobId: 'b', plan: { chunks: [{}] } });
  await h.waitFor(() => ['a', 'b'].every(id => h.offscreenMessages.some(m => m.type === 'storm-run' && m.jobId === id)));
  assert.equal(h.createdCount, 1);

  h.emitOffscreenEvent({ type: 'result', jobId: 'a', ok: true, overview: 'A', sections: [] });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.closedCount, 0);
  assert.ok(portA.posted.some(m => m.type === 'storm-result' && m.jobId === 'a'));

  h.emitOffscreenEvent({ type: 'result', jobId: 'b', ok: true, overview: 'B', sections: [] });
  await h.waitFor(() => h.closedCount === 1);
  assert.ok(portB.posted.some(m => m.type === 'storm-result' && m.jobId === 'b'));
});

test('losing a tab connection cancels only that job in the offscreen document', async () => {
  const h = createHarness({
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    model: 'deepseek-flash'
  });
  const portA = h.connect();
  const portB = h.connect();
  portA.sendFromClient({ type: 'storm-start', jobId: 'a', plan: { chunks: [{}] } });
  portB.sendFromClient({ type: 'storm-start', jobId: 'b', plan: { chunks: [{}] } });
  await h.waitFor(() => ['a', 'b'].every(id => h.offscreenMessages.some(m => m.type === 'storm-run' && m.jobId === id)));

  portA.simulateClientDisconnect();
  await h.waitFor(() => h.offscreenMessages.some(m => m.type === 'storm-cancel' && m.jobId === 'a'));
  assert.equal(h.offscreenMessages.some(m => m.type === 'storm-cancel' && m.jobId === 'b'), false);
});
