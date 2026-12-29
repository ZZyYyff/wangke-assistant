'use strict';

const NOTE_TIMEOUT_MS = 300000;
const NOTE_SEARCH_TIMEOUT_MS = 600000;
const NOTE_INITIAL_MAX_TOKENS = 65536;
const NOTE_RETRY_MAX_TOKENS = 131072;
const MAX_DIGEST_LEVELS = 4;

const worker = new Worker('offscreen-worker.js');
const jobs = new Map();
const pendingRpc = new Map();
let rpcSeq = 0;
let workerFailure = null;

function makeCancelledError() {
  const err = new Error('已取消');
  err.code = 'CANCELLED';
  err.retryable = false;
  return err;
}

function invalidOutput(message) {
  const err = new Error(message);
  err.code = 'INVALID_OUTPUT';
  err.retryable = true;
  return err;
}

function restoreError(data) {
  const err = new Error((data && data.message) || '大模型调用失败');
  if (data) {
    err.name = data.name || 'Error';
    if (data.code) err.code = data.code;
    if (data.status) err.status = data.status;
    if (data.retryable === false) err.retryable = false;
  }
  return err;
}

worker.onmessage = event => {
  const msg = event.data || {};
  if (msg.type !== 'chat-result') return;
  const pending = pendingRpc.get(msg.id);
  if (!pending) return;
  pendingRpc.delete(msg.id);
  if (msg.ok) pending.resolve(msg.result);
  else pending.reject(restoreError(msg.error));
};

worker.onerror = event => {
  const err = new Error('AI 请求后台线程异常：' + (event.message || '未知错误'));
  err.code = 'WORKER_ERROR';
  err.retryable = true;
  workerFailure = err;
  for (const pending of pendingRpc.values()) pending.reject(err);
  pendingRpc.clear();
};

function sendToBackground(message) {
  try {
    const p = chrome.runtime.sendMessage(message);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (_) {}
}

function emitEvent(event) {
  sendToBackground({ target: 'background', type: 'ws-offscreen-event', event });
}

function emitProgress(job, text) {
  if (job.cancelled) return;
  emitEvent({ type: 'progress', jobId: job.id, text });
}

function chatInWorker(job, payload) {
  if (job.cancelled) return Promise.reject(makeCancelledError());
  if (workerFailure) return Promise.reject(workerFailure);
  const id = ++rpcSeq;
  return new Promise((resolve, reject) => {
    pendingRpc.set(id, { resolve, reject });
    job.currentRpcId = id;
    try {
      worker.postMessage({ type: 'chat', id, payload });
    } catch (err) {
      pendingRpc.delete(id);
      job.currentRpcId = null;
      reject(err);
    }
  }).finally(() => {
    if (job.currentRpcId === id) job.currentRpcId = null;
  });
}

function cancelJob(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.cancelled) return;
  job.cancelled = true;
  const rpcId = job.currentRpcId;
  if (rpcId) {
    try { worker.postMessage({ type: 'abort', id: rpcId }); } catch (_) {}
    const pending = pendingRpc.get(rpcId);
    if (pending) {
      pendingRpc.delete(rpcId);
      pending.reject(makeCancelledError());
    }
  }
}

function waitForRetry(ms, job) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (job.cancelled) { reject(makeCancelledError()); return; }
      if (Date.now() - started >= ms) { resolve(); return; }
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function requestValidated(job, settings, messages, label, validate, options) {
  const opts = options || {};
  const officialDeepSeek = WsCommon.isOfficialDeepSeek(settings.baseUrl);
  const canRetryWithLargerOutput = opts.canRetryWithLargerOutput !== false;
  const webSearch = opts.webSearch === true;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : NOTE_TIMEOUT_MS;
  let attempt = 0;
  let maxTokens = officialDeepSeek ? NOTE_INITIAL_MAX_TOKENS : null;

  while (true) {
    if (job.cancelled) throw makeCancelledError();
    try {
      const result = await chatInWorker(job, {
        settings: {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.model
        },
        messages,
        purpose: 'notes',
        timeoutMs,
        maxTokens,
        webSearch
      });
      return {
        value: validate(result.text),
        annotations: Array.isArray(result.annotations) ? result.annotations : []
      };
    } catch (err) {
      if (job.cancelled || (err && err.code === 'CANCELLED')) throw makeCancelledError();
      const retryable = !err || err.retryable !== false;
      if (attempt >= 1 || !retryable) throw err;
      attempt++;
      if (officialDeepSeek && canRetryWithLargerOutput && err && err.code === 'LENGTH') {
        maxTokens = NOTE_RETRY_MAX_TOKENS;
      }
      emitProgress(job, label + '未通过，正在重试 1/1');
      await waitForRetry(800, job);
    }
  }
}

function bundleLength(digests) {
  return digests.reduce((sum, item) => sum + item.text.length + String(item.label || '').length + 30, 0);
}

function groupDigests(digests, budgetChars) {
  const groups = [];
  let current = [];
  let used = 0;
  for (const item of digests) {
    const cost = item.text.length + String(item.label || '').length + 60;
    if (current.length && used + cost > budgetChars) {
      groups.push(current);
      current = [];
      used = 0;
    }
    current.push(item);
    used += cost;
  }
  if (current.length) groups.push(current);
  return groups;
}

async function generateOverview(job, settings, plan, sections) {
  let digests = sections.map(section => ({ label: section.rangeLabel, text: section.markdown }));

  for (let level = 1; level <= MAX_DIGEST_LEVELS && digests.length > 1 && bundleLength(digests) > plan.budgetChars; level++) {
    const groups = groupDigests(digests, Math.max(1000, Math.floor(plan.budgetChars * 0.85)));
    emitProgress(job, '合并分节摘要（第 ' + level + ' 层，' + groups.length + ' 组）');
    const merged = [];
    for (let i = 0; i < groups.length; i++) {
      if (job.cancelled) throw makeCancelledError();
      const group = groups[i];
      const label = group.length === 1 ? group[0].label : '第 ' + (i + 1) + ' 组摘要';
      const messages = WsNotesCore.buildDigestMessages(plan, group);
      const response = await requestValidated(
        job,
        settings,
        messages,
        '合并分节摘要 ' + (i + 1) + '/' + groups.length,
        WsNotesCore.validateDigestResponse,
        { canRetryWithLargerOutput: true }
      );
      merged.push({ label, text: response.value });
    }
    digests = merged;
  }

  emitProgress(job, '生成全局知识总览');
  const messages = WsNotesCore.buildOverviewMessages(plan, digests);
  const response = await requestValidated(
    job,
    settings,
    messages,
    '生成全局知识总览',
    WsNotesCore.parseOverviewResponse,
    { canRetryWithLargerOutput: true }
  );
  return response.value;
}

async function executeJob(job, plan, settings) {
  let result;
  try {
    if (!settings || !settings.baseUrl || !settings.apiKey || !settings.model) {
      throw invalidOutput('模型配置不完整，请先在设置页填写 API 地址、Key 和模型名称');
    }
    if (!plan || !Array.isArray(plan.chunks) || !plan.chunks.length) {
      throw invalidOutput('没有可用于 AI 整理的课程内容');
    }

    let overview = '';
    const sections = [];
    const canSearch = WsCommon.canUseDeepSeekWebSearch(settings);
    const noteOptions = {
      canRetryWithLargerOutput: true,
      webSearch: canSearch,
      timeoutMs: canSearch ? NOTE_SEARCH_TIMEOUT_MS : NOTE_TIMEOUT_MS
    };

    if (plan.chunkCount === 1) {
      emitProgress(job, '生成 AI 笔记（1/1）');
      const messages = WsNotesCore.buildSingleMessages(plan, plan.chunks[0], { webSearch: canSearch });
      const response = await requestValidated(
        job,
        settings,
        messages,
        '生成 AI 笔记',
        WsNotesCore.parseSingleResponse,
        noteOptions
      );
      const parsed = response.value;
      overview = parsed.overview;
      sections.push({
        index: 0,
        rangeLabel: plan.chunks[0].rangeLabel,
        markdown: parsed.sections,
        sources: WsNotesCore.annotationsToSources(response.annotations)
      });
    } else {
      for (const chunk of plan.chunks) {
        if (job.cancelled) throw makeCancelledError();
        emitProgress(job, '生成分节笔记 ' + (chunk.index + 1) + '/' + plan.chunkCount);
        const messages = WsNotesCore.buildSectionMessages(plan, chunk, { webSearch: canSearch });
        const response = await requestValidated(
          job,
          settings,
          messages,
          '生成分节笔记 ' + (chunk.index + 1) + '/' + plan.chunkCount,
          WsNotesCore.validateSectionResponse,
          noteOptions
        );
        sections.push({
          index: chunk.index,
          rangeLabel: chunk.rangeLabel,
          markdown: response.value,
          sources: WsNotesCore.annotationsToSources(response.annotations)
        });
      }
      overview = await generateOverview(job, settings, plan, sections);
    }

    result = { ok: true, jobId: job.id, overview, sections };
  } catch (err) {
    const cancelled = job.cancelled || (err && err.code === 'CANCELLED');
    result = {
      ok: false,
      jobId: job.id,
      cancelled,
      error: cancelled ? '已取消' : ((err && err.message) || String(err))
    };
  } finally {
    jobs.delete(job.id);
  }
  emitEvent({ type: 'result', ...result });
}

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (!msg || msg.target !== 'offscreen') return undefined;
  if (msg.type === 'storm-run') {
    if (!msg.jobId || !msg.plan || !msg.settings || jobs.has(msg.jobId)) {
      respond({ ok: false, error: '无效或重复的整理任务' });
      return undefined;
    }
    const job = { id: msg.jobId, cancelled: false, currentRpcId: null };
    jobs.set(job.id, job);
    respond({ ok: true });
    void executeJob(job, msg.plan, msg.settings);
    return undefined;
  }
  if (msg.type === 'storm-cancel') {
    cancelJob(msg.jobId);
    respond({ ok: true });
    return undefined;
  }
  return undefined;
});
