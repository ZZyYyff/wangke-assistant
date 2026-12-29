'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Common = require('../src/shared/common.js');
const Core = require('../src/shared/notes-core.js');

const ROOT = path.join(__dirname, '..', 'src');

function loadScript(context, filename) {
  const source = fs.readFileSync(path.join(ROOT, filename), 'utf8');
  vm.runInContext(source, context, { filename });
}

function createHarness(settingsOverride) {
  const messageListeners = [];
  const events = [];
  const chatCalls = [];
  const abortIds = [];
  let handler = null;
  let workerInstance = null;

  class MockWorker {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      this.onerror = null;
      workerInstance = this;
    }

    postMessage(msg) {
      if (msg.type === 'abort') {
        abortIds.push(msg.id);
        return;
      }
      if (msg.type !== 'chat') return;
      chatCalls.push(msg);
      const deliver = data => queueMicrotask(() => {
        if (this.onmessage) this.onmessage({ data });
      });
      const api = {
        resolve(text, finishReason, extra) {
          const result = {
            text,
            finishReason: finishReason || 'stop',
            usage: null,
            annotations: [],
            serverToolCalls: []
          };
          if (extra && typeof extra === 'object') Object.assign(result, extra);
          deliver({
            type: 'chat-result',
            id: msg.id,
            ok: true,
            result
          });
        },
        reject(error) {
          deliver({ type: 'chat-result', id: msg.id, ok: false, error });
        }
      };
      if (!handler) throw new Error('测试尚未设置 Worker 处理器');
      handler(msg, api);
    }
  }

  const chrome = {
    runtime: {
      onMessage: { addListener(fn) { messageListeners.push(fn); } },
      sendMessage(msg) {
        if (msg && msg.target === 'background' && msg.type === 'ws-offscreen-event') {
          events.push(msg.event);
        }
        return Promise.resolve();
      }
    },
    storage: {
      local: {
        async get() {
          return {
            baseUrl: 'https://api.deepseek.com',
            apiKey: 'sk-test',
            model: 'deepseek-flash'
          };
        }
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
    Worker: MockWorker
  });
  loadScript(context, 'shared/common.js');
  loadScript(context, 'shared/notes-core.js');
  loadScript(context, 'offscreen/offscreen.js');

  const runSettings = {
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'sk-test',
    model: 'deepseek-flash',
    ...(settingsOverride || {})
  };

  return {
    setHandler(fn) { handler = fn; },
    worker() { return workerInstance; },
    send(msg) {
      let response;
      for (const listener of messageListeners) {
        listener(msg, {}, value => { response = value; });
      }
      return response;
    },
    run(jobId, plan) {
      return this.send({
        target: 'offscreen',
        type: 'storm-run',
        jobId,
        plan,
        settings: runSettings
      });
    },
    cancel(jobId) {
      return this.send({ target: 'offscreen', type: 'storm-cancel', jobId });
    },
    events,
    chatCalls,
    abortIds,
    async waitForResult(jobId, timeoutMs) {
      const deadline = Date.now() + (timeoutMs || 3000);
      while (Date.now() < deadline) {
        const found = events.find(e => e.type === 'result' && e.jobId === jobId);
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      throw new Error('等待结果超时');
    },
    async waitFor(predicate, timeoutMs) {
      const deadline = Date.now() + (timeoutMs || 3000);
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      throw new Error('等待条件超时');
    }
  };
}

function makeSmallPlan() {
  return Core.planNotes({
    title: '测试课程',
    meta: '测试教师',
    url: 'https://classroom.hzcu.edu.cn/livingroom?id=1',
    transcript: [{ time: '00:00:00', timeSeconds: 0, text: '这是课程内容。' }],
    ppt: [{ order: '1', time: '00:00:05', timeSeconds: 5 }]
  }, { budgetChars: Common.DEEPSEEK_NOTE_CHAR_BUDGET });
}

function makeMultiPlan() {
  const transcript = [];
  for (let i = 0; i < 5; i++) {
    transcript.push({
      time: '00:0' + i + ':00',
      timeSeconds: i * 60,
      text: String(i) + '：' + '抽样分布和参数估计的讲解。'.repeat(45)
    });
  }
  return Core.planNotes({
    title: '长课程',
    meta: '',
    url: 'https://classroom.hzcu.edu.cn/livingroom?id=1',
    transcript,
    ppt: []
  }, { budgetChars: 2500 });
}

const VALID_SINGLE = [
  '## 课程总览',
  '',
  '### 核心框架',
  '先讲抽样分布，再讲参数估计。',
  '',
  '## 分节笔记',
  '',
  '#### 抽样分布',
  '- 三大抽样分布'
].join('\n');

test('single-chunk job performs exactly one request and returns both overview and section', async () => {
  const h = createHarness();
  const plan = makeSmallPlan();
  assert.equal(plan.chunkCount, 1);
  h.setHandler((_msg, api) => api.resolve(VALID_SINGLE));

  assert.equal(h.run('single', plan).ok, true);
  const result = await h.waitForResult('single');
  assert.equal(result.ok, true);
  assert.equal(result.overview, '### 核心框架\n先讲抽样分布，再讲参数估计。');
  assert.equal(result.sections.length, 1);
  assert.equal(result.sections[0].rangeLabel, plan.chunks[0].rangeLabel);
  assert.match(result.sections[0].markdown, /#### 抽样分布/);
  assert.deepEqual(JSON.parse(JSON.stringify(result.sections[0].sources)), []);
  assert.equal(h.chatCalls.length, 1);
  assert.equal(h.chatCalls[0].payload.purpose, 'notes');
  assert.equal(h.chatCalls[0].payload.timeoutMs, 600000);
  assert.equal(h.chatCalls[0].payload.webSearch, true);
  assert.equal(h.chatCalls[0].payload.maxTokens, 65536);
  assert.ok(h.chatCalls[0].payload.messages[0].content.includes('使用当前请求提供的联网搜索能力'));
});

test('multi-chunk job creates each section first and only then generates the overview', async () => {
  const h = createHarness();
  const plan = makeMultiPlan();
  assert.ok(plan.chunkCount > 1);

  h.setHandler((msg, api) => {
    const system = msg.payload.messages[0].content;
    if (system.includes('只输出这一个时间段的详细分节笔记正文')) {
      api.resolve('#### 本节主题\n\n- 详细笔记');
    } else {
      api.resolve('### 整体框架\n\n- 总览');
    }
  });

  h.run('multi', plan);
  const result = await h.waitForResult('multi');
  assert.equal(result.ok, true);
  assert.equal(result.sections.length, plan.chunkCount);
  assert.equal(result.overview, '### 整体框架\n\n- 总览');
  assert.equal(h.chatCalls.length, plan.chunkCount + 1);
  assert.ok(h.chatCalls[plan.chunkCount].payload.messages[0].content.includes('总览助手'));
  for (let i = 0; i < plan.chunkCount; i++) {
    assert.equal(h.chatCalls[i].payload.webSearch, true);
    assert.equal(h.chatCalls[i].payload.timeoutMs, 600000);
  }
  assert.equal(h.chatCalls[plan.chunkCount].payload.webSearch, false);
  assert.equal(h.chatCalls[plan.chunkCount].payload.timeoutMs, 300000);
  assert.equal(
    h.chatCalls[plan.chunkCount].payload.messages[0].content.includes('使用当前请求提供的联网搜索能力'),
    false
  );
  assert.ok(h.events.some(e => e.type === 'progress' && e.text.startsWith('生成分节笔记 1/')));
  assert.ok(h.events.some(e => e.type === 'progress' && e.text === '生成全局知识总览'));
});

test('DeepSeek url citations are normalized onto the generated section', async () => {
  const h = createHarness();
  const annotations = [
    { type: 'url_citation', url_citation: { title: '权威来源', url: 'https://example.test/a' } },
    { type: 'url_citation', url_citation: { title: '重复来源', url: 'https://example.test/a' } },
    { type: 'url_citation', url_citation: { title: '非法来源', url: 'javascript:alert(1)' } }
  ];
  h.setHandler((_msg, api) => api.resolve(VALID_SINGLE, 'stop', { annotations }));

  h.run('sources', makeSmallPlan());
  const result = await h.waitForResult('sources');
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.sections[0].sources)), [
    { title: '权威来源', url: 'https://example.test/a' }
  ]);
});

test('non-web-search-capable models keep knowledge-only prompt and 300-second timeout', async () => {
  const h = createHarness({ model: 'deepseek-v4-pro' });
  h.setHandler((_msg, api) => api.resolve(VALID_SINGLE));

  h.run('no-search-model', makeSmallPlan());
  const result = await h.waitForResult('no-search-model');
  assert.equal(result.ok, true);
  assert.equal(h.chatCalls.length, 1);
  assert.equal(h.chatCalls[0].payload.webSearch, false);
  assert.equal(h.chatCalls[0].payload.timeoutMs, 300000);
  const system = h.chatCalls[0].payload.messages[0].content;
  assert.ok(system.includes('当前请求没有联网搜索能力'));
  assert.equal(system.includes('使用当前请求提供的联网搜索能力'), false);
});

test('invalid output is retried once, and a second valid answer completes the job', async () => {
  const h = createHarness();
  let calls = 0;
  h.setHandler((_msg, api) => {
    calls++;
    if (calls === 1) api.resolve('## 错误结构\n\n没有规定章节');
    else api.resolve(VALID_SINGLE);
  });

  h.run('retry-ok', makeSmallPlan());
  const result = await h.waitForResult('retry-ok');
  assert.equal(result.ok, true);
  assert.equal(calls, 2);
  assert.ok(h.events.some(e => e.type === 'progress' && e.text.includes('重试 1/1')));
});

test('a second invalid answer fails the job without a partial result', async () => {
  const h = createHarness();
  let calls = 0;
  h.setHandler((_msg, api) => {
    calls++;
    api.resolve('## 错误结构\n\n仍然不完整');
  });

  h.run('retry-fail', makeSmallPlan());
  const result = await h.waitForResult('retry-fail');
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, false);
  assert.match(result.error, /缺少|结构/);
  assert.equal(Object.hasOwn(result, 'overview'), false);
  assert.equal(calls, 2);
});

test('a length-truncated DeepSeek answer retries once with a larger output budget', async () => {
  const h = createHarness();
  let calls = 0;
  h.setHandler((_msg, api) => {
    calls++;
    if (calls === 1) {
      api.reject({ message: '输出被截断', code: 'LENGTH', retryable: true });
    } else {
      api.resolve(VALID_SINGLE);
    }
  });

  h.run('length-retry', makeSmallPlan());
  const result = await h.waitForResult('length-retry');
  assert.equal(result.ok, true);
  assert.equal(h.chatCalls.length, 2);
  assert.equal(h.chatCalls[0].payload.maxTokens, 65536);
  assert.equal(h.chatCalls[1].payload.maxTokens, 131072);
});

test('non-retryable configuration errors do not trigger a second request', async () => {
  const h = createHarness();
  h.setHandler((_msg, api) => {
    api.reject({ message: 'API Key 无效', code: 'HTTP_401', status: 401, retryable: false });
  });
  h.run('no-retry', makeSmallPlan());
  const result = await h.waitForResult('no-retry');
  assert.equal(result.ok, false);
  assert.match(result.error, /API Key 无效/);
  assert.equal(h.chatCalls.length, 1);
});

test('cancel aborts the in-flight request and returns a cancelled result', async () => {
  const h = createHarness();
  h.setHandler(() => {});
  h.run('cancel-me', makeSmallPlan());
  await h.waitFor(() => h.chatCalls.length === 1);
  assert.equal(h.abortIds.length, 0);
  h.cancel('cancel-me');
  const result = await h.waitForResult('cancel-me');
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(h.abortIds.length, 1);
});
