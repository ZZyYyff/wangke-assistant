'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/shared/common.js');
const Api = require('../src/shared/llm-api.js');

function okResponse(content, finishReason, messageExtra) {
  return new Response(JSON.stringify({
    choices: [{
      message: { content, ...(messageExtra || {}) },
      finish_reason: finishReason || 'stop'
    }]
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function captureFetch(response) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (typeof response === 'function') return response(url, init);
    return response;
  };
  return { calls, fetchImpl };
}

test('official DeepSeek notes explicitly enable high thinking and a large output budget', async () => {
  const { calls, fetchImpl } = captureFetch(okResponse('笔记'));
  const result = await Api.chat({
    settings: { baseUrl: 'https://api.deepseek.com/', apiKey: 'sk-test', model: 'deepseek-flash' },
    messages: [{ role: 'user', content: '你好' }],
    purpose: 'notes',
    timeoutMs: 300000,
    maxTokens: 65536,
    fetchImpl
  });
  assert.equal(result.text, '笔记');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test');
  assert.deepEqual(calls[0].body.thinking, { type: 'enabled' });
  assert.equal(calls[0].body.reasoning_effort, 'high');
  assert.equal(calls[0].body.max_tokens, 65536);
  assert.equal(Object.hasOwn(calls[0].body, 'temperature'), false);
  assert.equal(Object.hasOwn(calls[0].body, 'tools'), false);
  assert.deepEqual(result.annotations, []);
  assert.deepEqual(result.serverToolCalls, []);
});

test('official DeepSeek deepseek-flash notes enable only web search when requested and retain citations', async () => {
  const annotations = [{
    type: 'url_citation',
    url_citation: {
      url: 'https://example.test/reference',
      title: '参考资料',
      start_index: 0,
      end_index: 10
    }
  }];
  const serverToolCalls = [{
    index: 1,
    calls: [{ index: 0, type: 'deepseek_web_search', kind: 'search', status: 'completed' }]
  }];
  const { calls, fetchImpl } = captureFetch(okResponse('笔记', 'stop', {
    annotations,
    server_tool_calls: serverToolCalls
  }));
  const result = await Api.chat({
    settings: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-test', model: 'deepseek-flash' },
    messages: [{ role: 'user', content: '你好' }],
    purpose: 'notes',
    webSearch: true,
    timeoutMs: 600000,
    maxTokens: 65536,
    fetchImpl
  });
  assert.deepEqual(calls[0].body.tools, [{ type: 'deepseek_web_search' }]);
  assert.deepEqual(result.annotations, annotations);
  assert.deepEqual(result.serverToolCalls, serverToolCalls);
});

test('web search tools are not sent to v4-pro or other OpenAI-compatible endpoints', async () => {
  const v4pro = captureFetch(okResponse('笔记'));
  await Api.chat({
    settings: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-test', model: 'deepseek-v4-pro' },
    messages: [{ role: 'user', content: '你好' }],
    purpose: 'notes',
    webSearch: true,
    fetchImpl: v4pro.fetchImpl
  });
  assert.equal(Object.hasOwn(v4pro.calls[0].body, 'tools'), false);

  const other = captureFetch(okResponse('笔记'));
  await Api.chat({
    settings: { baseUrl: 'https://api.example.test/v1', apiKey: 'key', model: 'deepseek-flash' },
    messages: [{ role: 'user', content: '你好' }],
    purpose: 'notes',
    webSearch: true,
    fetchImpl: other.fetchImpl
  });
  assert.equal(Object.hasOwn(other.calls[0].body, 'tools'), false);
});

test('official DeepSeek fast path disables thinking for translation and legacy calls', async () => {
  const { calls, fetchImpl } = captureFetch(okResponse('译文'));
  await Api.chat({
    settings: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test', model: 'deepseek-flash' },
    messages: [{ role: 'user', content: 'hello' }],
    purpose: 'fast',
    timeoutMs: 60000,
    fetchImpl
  });
  assert.deepEqual(calls[0].body.thinking, { type: 'disabled' });
  assert.equal(calls[0].body.temperature, 0.2);
  assert.equal(Object.hasOwn(calls[0].body, 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(calls[0].body, 'max_tokens'), false);
});

test('other OpenAI-compatible providers get the conservative generic body', async () => {
  const { calls, fetchImpl } = captureFetch(okResponse('笔记'));
  await Api.chat({
    settings: { baseUrl: 'https://api.example.test/v1', apiKey: 'key', model: 'some-model' },
    messages: [{ role: 'user', content: 'x' }],
    purpose: 'notes',
    timeoutMs: 300000,
    maxTokens: 65536,
    fetchImpl
  });
  assert.deepEqual(calls[0].body, {
    model: 'some-model',
    messages: [{ role: 'user', content: 'x' }],
    temperature: 0.2
  });
});

test('finish_reason=length is a retryable failure, never a successful partial result', async () => {
  const { fetchImpl } = captureFetch(okResponse('半截大纲', 'length'));
  await assert.rejects(
    () => Api.chat({
      settings: { baseUrl: 'https://api.deepseek.com', apiKey: 'key', model: 'deepseek-flash' },
      messages: [{ role: 'user', content: 'x' }],
      purpose: 'notes',
      fetchImpl
    }),
    err => err.code === 'LENGTH' && err.retryable === true
  );
});

test('HTTP 429 is retryable while HTTP 401 is a non-retryable configuration error', async () => {
  const rateLimited = captureFetch(new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 }));
  await assert.rejects(
    () => Api.chat({
      settings: { baseUrl: 'https://api.deepseek.com', apiKey: 'key', model: 'deepseek-flash' },
      messages: [{ role: 'user', content: 'x' }],
      fetchImpl: rateLimited.fetchImpl
    }),
    err => err.status === 429 && err.retryable === true
  );

  const unauthorized = captureFetch(new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 }));
  await assert.rejects(
    () => Api.chat({
      settings: { baseUrl: 'https://api.deepseek.com', apiKey: 'key', model: 'deepseek-flash' },
      messages: [{ role: 'user', content: 'x' }],
      fetchImpl: unauthorized.fetchImpl
    }),
    err => err.status === 401 && err.retryable === false
  );
});

test('external cancellation is reported as CANCELLED and keeps its abort reason', async () => {
  const controller = new AbortController();
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
  const promise = Api.chat({
    settings: { baseUrl: 'https://api.deepseek.com', apiKey: 'key', model: 'deepseek-flash' },
    messages: [{ role: 'user', content: 'x' }],
    purpose: 'notes',
    timeoutMs: 300000,
    fetchImpl,
    signal: controller.signal
  });
  controller.abort();
  await assert.rejects(promise, err => err.code === 'CANCELLED' && err.retryable === false);
});

test('request timeout is a retryable failure and is not mistaken for user cancellation', async () => {
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
  await assert.rejects(
    () => Api.chat({
      settings: { baseUrl: 'https://api.deepseek.com', apiKey: 'key', model: 'deepseek-flash' },
      messages: [{ role: 'user', content: 'x' }],
      purpose: 'notes',
      timeoutMs: 10,
      fetchImpl
    }),
    err => err.code === 'TIMEOUT' && err.retryable === true
  );
});
