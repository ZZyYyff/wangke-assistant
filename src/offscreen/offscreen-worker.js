'use strict';

importScripts('../shared/common.js', '../shared/llm-api.js');

const running = new Map();

function serializeError(error) {
  return {
    name: error && error.name ? error.name : 'Error',
    message: error && error.message ? error.message : String(error),
    code: error && error.code ? error.code : '',
    status: error && Number.isFinite(error.status) ? error.status : 0,
    retryable: !(error && error.retryable === false)
  };
}

self.onmessage = event => {
  const msg = event.data || {};
  if (msg.type === 'chat') {
    const id = msg.id;
    const controller = new AbortController();
    running.set(id, controller);
    WsLlmApi.chat({ ...(msg.payload || {}), signal: controller.signal })
      .then(result => {
        self.postMessage({ type: 'chat-result', id, ok: true, result });
      })
      .catch(error => {
        self.postMessage({ type: 'chat-result', id, ok: false, error: serializeError(error) });
      })
      .finally(() => {
        if (running.get(id) === controller) running.delete(id);
      });
  } else if (msg.type === 'abort') {
    const controller = running.get(msg.id);
    if (controller) controller.abort();
  }
};
