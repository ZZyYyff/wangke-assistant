'use strict';

const DEFAULTS = WsCommon.DEFAULTS;

const ids = ['baseUrl', 'apiKey', 'model', 'targetLang', 'translateEnabled', 'subtitlePosition', 'speed', 'stormUseAI'];
const $ = id => document.getElementById(id);

async function load() {
  const data = await chrome.storage.local.get(DEFAULTS);
  const v = { ...DEFAULTS, ...data };
  for (const id of ids) {
    const el = $(id);
    if (el.type === 'checkbox') el.checked = !!v[id];
    else el.value = v[id];
  }
  const notice = $('migrationNotice');
  if (data.legacyModelMigration) {
    notice.textContent = '已停用的 deepseek-chat 已自动迁移为 deepseek-flash。请确认下方配置并保存。';
    notice.hidden = false;
  } else {
    notice.hidden = true;
  }
}

function collect() {
  const out = {};
  for (const id of ids) {
    const el = $(id);
    out[id] = el.type === 'checkbox' ? el.checked : el.value;
  }
  out.speed = Number(out.speed);
  if (!Number.isFinite(out.speed) || out.speed < 0.25) out.speed = 1.5;
  return out;
}

function setStatus(text, ok) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('ok', !!ok);
}

async function save() {
  const v = collect();
  const statusEl = $('status');
  statusEl.textContent = '';

  // 申请当前 API 域名的访问权限，保证后台能正常发请求。
  let origin = '';
  try { origin = new URL(v.baseUrl).origin; } catch (_) {}
  if (origin && /^https?:\/\//.test(v.baseUrl)) {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'ensure-host-permission', origin });
      if (!r?.ok) { setStatus(r?.error || '权限申请失败', false); return; }
      if (!r.granted) {
        setStatus('未获 API 域名访问权限，设置未保存。请允许该域名后重试。', false);
        return;
      }
    } catch (_) {
      setStatus('保存失败：无法申请 API 域名权限', false);
      return;
    }
  }

  try {
    await chrome.storage.local.set(v);
    await chrome.storage.local.remove('legacyModelMigration');
    $('migrationNotice').hidden = true;
    setStatus('已保存。', true);
  } catch (e) {
    setStatus('保存失败：' + (e && e.message ? e.message : e), false);
  }
}

document.getElementById('save').addEventListener('click', save);
load();
