'use strict';

const DEFAULTS = { translateEnabled: true, speed: 1.5 };
const $ = id => document.getElementById(id);

let settings = { ...DEFAULTS };

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function setStatus(text) { $('status').textContent = text; }

// 通知当前标签页的内容脚本应用更改（不要求一定成功）。
async function notifyContent(msg) {
  try {
    const tab = await activeTab();
    if (tab?.id) await chrome.tabs.sendMessage(tab.id, msg);
  } catch (_) {}
}

async function load() {
  const data = await chrome.storage.local.get(DEFAULTS);
  settings = { ...DEFAULTS, ...data };
  $('translate').checked = !!settings.translateEnabled;
  $('speed').value = String(settings.speed);
}

$('translate').addEventListener('change', async () => {
  const enabled = $('translate').checked;
  settings.translateEnabled = enabled;
  await chrome.storage.local.set({ translateEnabled: enabled });
  await notifyContent({ type: 'ws-toggle-translate', enabled });
});

$('speed').addEventListener('change', async () => {
  const speed = Number($('speed').value);
  settings.speed = speed;
  await chrome.storage.local.set({ speed });
  await notifyContent({ type: 'ws-set-speed', speed });
});

$('storm').addEventListener('click', async () => {
  setStatus('');
  const tab = await activeTab();
  if (!tab?.id) { setStatus('未找到当前标签页'); return; }
  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { type: 'ws-storm' });
    if (resp?.ok) { setStatus('已开始吸入笔记'); window.close(); }
    else setStatus(resp?.error || '当前页面不可用（请打开城院课堂页面）');
  } catch (_) {
    setStatus('当前页面不可用（请打开城院课堂页面）');
  }
});

$('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());

load();
