(function (root, factory) {
  const api = factory(root.WsCommon);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WsLlmApi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Common) {
  'use strict';

  if (!Common) throw new Error('llm-api.js 需要先加载 common.js');

  function makeError(message, props) {
    const err = new Error(message);
    Object.assign(err, props || {});
    return err;
  }

  function isRetryableStatus(status) {
    return status === 408 || status === 425 || status === 429 || status >= 500;
  }

  /**
   * 调用 OpenAI 兼容的 /chat/completions。
   * purpose:
   *   - notes: 城院 AI 笔记；官方 DeepSeek 显式开启 high 思考模式
   *   - fast: 字幕翻译 / 旧版通用笔记；官方 DeepSeek 显式关闭思考模式
   * webSearch: 仅官方 DeepSeek deepseek-flash 的笔记请求可声明内置联网搜索工具
   */
  async function chat(options) {
    const opts = options || {};
    const settings = opts.settings || {};
    const messages = opts.messages;
    const purpose = opts.purpose || 'fast';
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60000;
    const fetchImpl = opts.fetchImpl || fetch;

    const base = Common.normalizeBaseUrl(settings.baseUrl);
    if (!base) throw makeError('请先在设置里填写大模型 API 地址', { retryable: false, code: 'CONFIG' });
    if (!settings.apiKey) throw makeError('请先在设置里填写 API Key', { retryable: false, code: 'CONFIG' });
    if (!settings.model) throw makeError('请先在设置里填写模型名称', { retryable: false, code: 'CONFIG' });
    if (!Array.isArray(messages)) throw makeError('缺少模型消息', { retryable: false, code: 'CONFIG' });

    const deepSeek = Common.isOfficialDeepSeek(base);
    const body = {
      model: String(settings.model).trim(),
      messages
    };

    if (deepSeek) {
      if (purpose === 'notes') {
        body.thinking = { type: 'enabled' };
        body.reasoning_effort = 'high';
        body.max_tokens = Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : 65536;
        if (opts.webSearch === true && Common.canUseDeepSeekWebSearch(settings)) {
          body.tools = [{ type: 'deepseek_web_search' }];
        }
      } else {
        body.thinking = { type: 'disabled' };
        body.temperature = 0.2;
      }
    } else {
      body.temperature = 0.2;
    }

    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const externalSignal = opts.signal || null;
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        externallyAborted = true;
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    try {
      if (externallyAborted) {
        throw makeError('已取消', { retryable: false, code: 'CANCELLED' });
      }

      let resp;
      try {
        resp = await fetchImpl(base + '/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + settings.apiKey
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
      } catch (e) {
        if (e && e.name === 'AbortError') {
          if (timedOut) throw makeError('大模型请求超时', { retryable: true, code: 'TIMEOUT' });
          if (externallyAborted) throw makeError('已取消', { retryable: false, code: 'CANCELLED' });
          throw makeError('大模型请求已中止', { retryable: true, code: 'ABORTED' });
        }
        if (e instanceof TypeError && /fetch|NetworkError|Failed to fetch/i.test(String(e))) {
          throw makeError('无法连接大模型接口：可能未授权该域名。请在“设置”页保存一次以申请访问权限，并确认地址正确。', {
            retryable: true,
            code: 'NETWORK'
          });
        }
        throw e;
      }

      const raw = await resp.text();
      if (!resp.ok) {
        let detail = 'HTTP ' + resp.status;
        try {
          const j = JSON.parse(raw);
          detail = j.error?.message || j.message || j.error || detail;
        } catch (_) {}
        throw makeError('大模型接口报错：' + detail, {
          retryable: isRetryableStatus(resp.status),
          code: 'HTTP_' + resp.status,
          status: resp.status
        });
      }

      let data;
      try {
        data = JSON.parse(raw);
      } catch (_) {
        throw makeError('大模型返回的不是合法 JSON', { retryable: true, code: 'INVALID_JSON' });
      }

      const choice = data.choices?.[0];
      const finishReason = choice?.finish_reason;
      if (finishReason === 'length') {
        throw makeError('大模型输出被截断（finish_reason=length）', { retryable: true, code: 'LENGTH' });
      }
      if (finishReason === 'content_filter') {
        throw makeError('大模型输出被内容过滤拦截（finish_reason=content_filter）', {
          retryable: false,
          code: 'CONTENT_FILTER'
        });
      }
      if (finishReason && finishReason !== 'stop') {
        throw makeError('大模型未正常完成（finish_reason=' + finishReason + '）', {
          retryable: true,
          code: 'UNFINISHED'
        });
      }

      const content = choice?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw makeError('大模型没有返回内容', { retryable: true, code: 'EMPTY' });
      }
      return {
        text: content.trim(),
        finishReason: finishReason || null,
        usage: data.usage || null,
        annotations: Array.isArray(choice?.message?.annotations) ? choice.message.annotations : [],
        serverToolCalls: Array.isArray(choice?.message?.server_tool_calls) ? choice.message.server_tool_calls : []
      };
    } catch (e) {
      if (e && e.name === 'AbortError') {
        if (timedOut) throw makeError('大模型请求超时', { retryable: true, code: 'TIMEOUT' });
        if (externallyAborted) throw makeError('已取消', { retryable: false, code: 'CANCELLED' });
        throw makeError('大模型请求已中止', { retryable: true, code: 'ABORTED' });
      }
      if (e instanceof TypeError && /fetch|NetworkError|Failed to fetch/i.test(String(e))) {
        throw makeError('无法连接大模型接口：可能未授权该域名。请在“设置”页保存一次以申请访问权限，并确认地址正确。', {
          retryable: true,
          code: 'NETWORK'
        });
      }
      throw e;
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  return { chat };
});
