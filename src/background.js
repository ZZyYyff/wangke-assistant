'use strict';

// 城院网课助手 —— 后台 Service Worker。
// 职责：
//   1) 作为字幕翻译 / 旧版通用笔记的大模型网关；
//   2) 按需申请第三方大模型 API 域名的访问权限（optional_host_permissions）；
//   3) 调度 offscreen 隐藏文档执行长时 AI 笔记任务，并在内容脚本与 offscreen 之间转发进度和取消。

importScripts('shared/common.js', 'shared/llm-api.js');

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
const STORM_PORT_NAME = 'ws-storm';

async function getSettings() {
  const data = await chrome.storage.local.get(WsCommon.DEFAULTS);
  return { ...WsCommon.DEFAULTS, ...data };
}

async function chatCompletions(messages) {
  const settings = await getSettings();
  const result = await WsLlmApi.chat({
    settings,
    messages,
    purpose: 'fast',
    timeoutMs: 60000
  });
  return result.text;
}

// 仅迁移已确认不可用的组合：官方 DeepSeek 地址 + deepseek-chat。
// 其他自定义模型名一律不动。
async function migrateLegacyDeepSeekSettings() {
  try {
    const data = await chrome.storage.local.get(['baseUrl', 'model']);
    if (
      data.model === WsCommon.LEGACY_DEEPSEEK_MODEL &&
      WsCommon.isOfficialDeepSeek(data.baseUrl)
    ) {
      await chrome.storage.local.set({
        model: WsCommon.DEEPSEEK_MODEL,
        legacyModelMigration: true
      });
      return true;
    }
  } catch (e) {
    console.warn('[城院网课助手] 旧模型配置迁移失败', e);
  }
  return false;
}

chrome.runtime.onInstalled.addListener(() => { void migrateLegacyDeepSeekSettings(); });
chrome.runtime.onStartup.addListener(() => { void migrateLegacyDeepSeekSettings(); });
void migrateLegacyDeepSeekSettings();

// ------------------------------------------------------------
// offscreen 生命周期与并发任务路由
// ------------------------------------------------------------
let lifecycle = Promise.resolve();
const jobs = new Map(); // jobId -> { port, cancelled, started }

function queueLifecycle(task) {
  const next = lifecycle.then(task, task);
  lifecycle = next.catch(() => {});
  return lifecycle;
}

async function getOffscreenContexts() {
  return chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
  });
}

async function ensureOffscreenDocument() {
  const existing = await getOffscreenContexts();
  if (existing.length) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS'],
      justification: '在扩展的隐藏文档中运行 Web Worker，承载可能超过 Service Worker 生命周期的 AI 笔记请求。'
    });
  } catch (err) {
    // 并发生成时另一个调用可能已经创建成功。
    const again = await getOffscreenContexts();
    if (!again.length) throw err;
  }
}

async function closeOffscreenIfIdle() {
  if (jobs.size) return;
  const existing = await getOffscreenContexts();
  if (existing.length) await chrome.offscreen.closeDocument();
}

async function sendToOffscreen(message) {
  return chrome.runtime.sendMessage({ target: 'offscreen', ...message });
}

async function cancelOffscreenJob(jobId) {
  try {
    await sendToOffscreen({ type: 'storm-cancel', jobId });
  } catch (_) {}
}

function startJobFromPort(jobId, plan, port) {
  if (jobs.has(jobId)) {
    port.postMessage({ type: 'storm-result', jobId, ok: false, error: '重复的整理任务' });
    return;
  }
  const job = { jobId, port, cancelled: false, started: false };
  jobs.set(jobId, job);

  void queueLifecycle(async () => {
    try {
      if (job.cancelled) {
        jobs.delete(jobId);
        void queueLifecycle(closeOffscreenIfIdle);
        return;
      }
      await ensureOffscreenDocument();
      if (job.cancelled) {
        jobs.delete(jobId);
        void queueLifecycle(closeOffscreenIfIdle);
        return;
      }
      const settings = await getSettings();
      const resp = await sendToOffscreen({
        type: 'storm-run',
        jobId,
        plan,
        settings: {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.model
        }
      });
      if (!resp || !resp.ok) throw new Error((resp && resp.error) || '无法启动 AI 整理任务');
      job.started = true;
      if (job.cancelled) await cancelOffscreenJob(jobId);
    } catch (err) {
      jobs.delete(jobId);
      try {
        if (job.port) {
          job.port.postMessage({
            type: 'storm-result',
            jobId,
            ok: false,
            error: (err && err.message) || String(err)
          });
        }
      } catch (_) {}
      void queueLifecycle(closeOffscreenIfIdle);
    }
  });
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== STORM_PORT_NAME) return;

  port.onMessage.addListener(msg => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'storm-ping') {
      try { port.postMessage({ type: 'storm-pong', jobId: msg.jobId }); } catch (_) {}
      return;
    }

    if (msg.type === 'storm-start') {
      if (!msg.jobId || !msg.plan) {
        port.postMessage({ type: 'storm-result', jobId: msg.jobId, ok: false, error: '无效的整理任务' });
        return;
      }
      startJobFromPort(msg.jobId, msg.plan, port);
      return;
    }

    if (msg.type === 'storm-cancel') {
      const job = jobs.get(msg.jobId);
      if (!job) return;
      job.cancelled = true;
      if (job.started) void cancelOffscreenJob(job.jobId);
    }
  });

  port.onDisconnect.addListener(() => {
    for (const job of jobs.values()) {
      if (job.port !== port) continue;
      job.port = null;
      job.cancelled = true;
      if (job.started) void cancelOffscreenJob(job.jobId);
    }
  });
});

chrome.runtime.onMessage.addListener(msg => {
  if (!msg || msg.target !== 'background' || msg.type !== 'ws-offscreen-event') return undefined;
  const event = msg.event;
  if (!event || !event.jobId) return undefined;

  const job = jobs.get(event.jobId);
  if (event.type === 'progress') {
    try {
      if (job && job.port) {
        job.port.postMessage({ type: 'storm-progress', jobId: event.jobId, text: event.text });
      }
    } catch (_) {}
    return undefined;
  }

  if (event.type === 'result') {
    try {
      if (job && job.port) {
        job.port.postMessage({
          type: 'storm-result',
          jobId: event.jobId,
          ok: !!event.ok,
          overview: event.overview,
          sections: event.sections,
          error: event.error,
          cancelled: !!event.cancelled
        });
      }
    } catch (_) {}
    jobs.delete(event.jobId);
    if (!jobs.size) void queueLifecycle(closeOffscreenIfIdle);
  }
  return undefined;
});

// ------------------------------------------------------------
// 旧版网关（字幕翻译 / 通用网页笔记）
// ------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg && msg.type === 'llm' && Array.isArray(msg.messages)) {
    chatCompletions(msg.messages)
      .then(text => respond({ ok: true, text }))
      .catch(err => respond({ ok: false, error: err && err.message ? err.message : String(err) }));
    return true; // 异步响应
  }
  return undefined;
});

// 设置页保存时调用：确保当前配置的 API 域名已授权（否则后台 fetch 会被拦）。
chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  if (msg && msg.type === 'ensure-host-permission' && typeof msg.origin === 'string') {
    const origin = msg.origin;
    if (!/^https?:\/\/[^/]+$/.test(origin)) {
      respond({ ok: false, error: '非法的 API 地址' });
      return undefined;
    }
    const pattern = origin + '/*';
    chrome.permissions.contains({ origins: [pattern] }, has => {
      if (has) { respond({ ok: true, granted: true }); return; }
      chrome.permissions.request({ origins: [pattern] }, granted => {
        respond({ ok: true, granted: !!granted });
      });
    });
    return true;
  }
  return undefined;
});
