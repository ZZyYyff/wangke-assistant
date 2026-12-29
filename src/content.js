'use strict';

// ============================================================
//  城院网课助手 —— 内容脚本
//  三个功能：① 视频倍速  ② 实时字幕翻译  ③ 课堂笔记（暴风吸入）
//  说明：API key 只在扩展内部流转，网页拿不到；长时 AI 笔记任务由 offscreen 文档承载。
// ============================================================

const DEFAULTS = WsCommon.DEFAULTS;

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

let settings = { ...DEFAULTS };
let shadow = null;
let overlayOrig = null;
let overlayTrans = null;
let speedLabel = null;
let stormBtn = null;
let translateToggle = null;
let lastCaptionText = '';
let captionEl = null;
let captionObserver = null;
let translateQueue = Promise.resolve();
let translateCache = new Map();   // 原文 -> 译文（会话内去重）
let collectedSubtitles = [];      // 累积字幕，供“吸入笔记”
let missingApiKeyHintShown = false;
let stormPanel = null;
let stormTitleEl = null;
let stormTextEl = null;
let stormWarningEl = null;
let stormConfirmBtn = null;
let stormCancelBtn = null;

// 当前标签页内只运行一个 AI 整理任务；不同标签页之间互不影响。
const storm = {
  active: false,
  phase: 'idle', // idle | confirm | running
  jobId: null,
  port: null,
  heartbeat: null,
  plan: null,
  rawMd: ''
};

const log = (...a) => console.log('[城院网课助手]', ...a);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ------------------------------------------------------------
// 设置
// ------------------------------------------------------------
async function loadSettings() {
  try {
    const data = await chrome.storage.local.get(null);
    settings = { ...DEFAULTS, ...data };
    if (!Number.isFinite(Number(settings.speed))) settings.speed = 1.5;
    settings.speed = Number(settings.speed);
  } catch (e) { log('读取设置失败', e); }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [k, v] of Object.entries(changes)) {
    if (Object.hasOwn(v, 'newValue')) settings[k] = v.newValue;
  }
  renderSpeed();
  // 设置页 / 弹窗改了开关时，同步浮条按钮与字幕位置
  if (shadow) {
    const tg = shadow.querySelector('#ws-toggle-translate');
    if (tg) tg.classList.toggle('on', !!settings.translateEnabled);
    const sb = shadow.querySelector('.subtitle');
    if (sb) {
      sb.classList.toggle('top', settings.subtitlePosition === 'top');
      sb.classList.toggle('bottom', settings.subtitlePosition !== 'top');
    }
    if (!settings.translateEnabled) hideSubtitle();
  }
});

// ------------------------------------------------------------
// 大模型（经后台）
// ------------------------------------------------------------
async function llm(messages) {
  const resp = await chrome.runtime.sendMessage({ type: 'llm', messages });
  if (!resp || !resp.ok) throw new Error((resp && resp.error) || '大模型调用失败');
  return resp.text;
}

async function translateText(text) {
  const key = String(text || '').trim();
  if (!key) return '';
  if (!String(settings.apiKey || '').trim()) {
    if (!missingApiKeyHintShown) {
      missingApiKeyHintShown = true;
      showToast('请先在设置中填写 API Key', 6000);
    }
    return '';
  }
  if (translateCache.has(key)) return translateCache.get(key);
  const out = await llm([
    { role: 'system', content: `你是字幕翻译助手。把用户给出的字幕翻译成${settings.targetLang}。只输出译文，不要解释、不要引号，保持简短自然，保留原文换行。` },
    { role: 'user', content: key }
  ]);
  translateCache.set(key, out);
  if (translateCache.size > 2000) {
    translateCache.delete(translateCache.keys().next().value);
  }
  return out;
}

// ------------------------------------------------------------
// 界面（Shadow DOM：倍速条 + 字幕浮层）
// ------------------------------------------------------------
function createHost() {
  const host = document.createElement('div');
  host.id = 'ws-host';
  host.style.cssText = 'all:initial; position:fixed; z-index:2147483000;';
  shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .bar {
        position: fixed; top: 12px; right: 12px; z-index: 2147483001;
        display: flex; align-items: center; gap: 6px;
        padding: 8px 10px; border-radius: 12px;
        background: rgba(255, 248, 239, 0.96); color: #30343b;
        border: 1px solid #eedccd; box-shadow: 0 8px 26px rgba(0,0,0,0.14);
        font: 13px/1 system-ui, "Segoe UI", "Microsoft YaHei", sans-serif;
        user-select: none;
      }
      .bar .rate {
        font-weight: 700; color: #c45221; min-width: 40px; text-align: center;
        cursor: pointer; padding: 4px 2px; border-radius: 6px;
      }
      .bar button {
        border: 0; background: transparent; color: #30343b;
        font: inherit; cursor: pointer; padding: 4px 6px; border-radius: 6px;
      }
      .bar button:hover { background: #fdebd0; }
      .bar button.on { background: #c45221; color: #fff; }
      .bar button:disabled { opacity: 0.65; cursor: wait; }
      .bar .sep { width: 1px; height: 16px; background: #eedccd; margin: 0 2px; }
      .storm-panel {
        position: fixed; top: 58px; right: 12px; z-index: 2147483001;
        width: min(360px, calc(100vw - 24px)); box-sizing: border-box;
        padding: 12px 14px; border-radius: 12px;
        background: rgba(255, 255, 255, 0.98); color: #30343b;
        border: 1px solid #eedccd; box-shadow: 0 8px 26px rgba(0,0,0,0.14);
        font: 13px/1.5 system-ui, "Segoe UI", "Microsoft YaHei", sans-serif;
        user-select: text;
      }
      .storm-panel[hidden], .storm-panel button[hidden] { display: none; }
      .storm-panel .storm-head { font-weight: 700; color: #c45221; margin-bottom: 4px; }
      .storm-panel .storm-text { white-space: pre-wrap; overflow-wrap: anywhere; }
      .storm-panel .storm-warning { margin-top: 8px; color: #8a5a32; font-size: 12px; }
      .storm-panel .storm-actions { display: flex; gap: 8px; margin-top: 10px; }
      .storm-panel button {
        border: 1px solid #e2c6b4; background: #fff; color: #30343b;
        cursor: pointer; padding: 5px 12px; border-radius: 7px; font: inherit;
      }
      .storm-panel button:hover { background: #fdebd0; }
      .storm-panel #ws-storm-confirm { background: #c45221; color: #fff; border-color: #c45221; }
      .storm-panel #ws-storm-confirm:hover { background: #a94018; }
      .subtitle {
        position: fixed; left: 50%; transform: translateX(-50%);
        width: min(86vw, 900px); z-index: 2147483000;
        display: none; flex-direction: column; gap: 2px; align-items: center;
        text-align: center; pointer-events: none;
        font: 15px/1.5 system-ui, "Segoe UI", "Microsoft YaHei", sans-serif;
      }
      .subtitle.bottom { bottom: 10vh; }
      .subtitle.top { top: 8vh; }
      .subtitle .orig { font-size: 13px; color: #4a4f57; background: rgba(255,255,255,0.82); padding: 2px 8px; border-radius: 6px; max-width: 100%; }
      .subtitle .trans { font-size: 17px; font-weight: 600; color: #fff; background: rgba(0,0,0,0.62); padding: 4px 12px; border-radius: 8px; max-width: 100%; white-space: pre-wrap; }
    </style>
    <div class="bar">
      <span class="rate" title="点击恢复默认">1×</span>
      ${SPEEDS.map(s => `<button data-speed="${s}">${s}×</button>`).join('')}
      <span class="sep"></span>
      <button id="ws-toggle-translate" title="开关字幕翻译">译</button>
      <button id="ws-storm" title="吸入当前课堂内容为笔记">📝 吸入</button>
    </div>
    <div class="storm-panel" id="ws-storm-panel" role="region" aria-label="AI 整理笔记" aria-live="polite" hidden>
      <div class="storm-head">AI 整理笔记</div>
      <div class="storm-text"></div>
      <div class="storm-warning">整理期间请不要刷新、关闭或离开本页面；离开会取消本次整理。</div>
      <div class="storm-actions">
        <button id="ws-storm-confirm" type="button" hidden>开始整理</button>
        <button id="ws-storm-cancel" type="button" hidden>取消</button>
      </div>
    </div>
    <div class="subtitle bottom">
      <span class="orig"></span>
      <span class="trans"></span>
    </div>
  `;
  document.documentElement.appendChild(host);

  const bar = shadow.querySelector('.bar');
  speedLabel = bar.querySelector('.rate');
  stormBtn = bar.querySelector('#ws-storm');
  translateToggle = bar.querySelector('#ws-toggle-translate');
  stormPanel = shadow.querySelector('#ws-storm-panel');
  stormTitleEl = stormPanel.querySelector('.storm-head');
  stormTextEl = stormPanel.querySelector('.storm-text');
  stormWarningEl = stormPanel.querySelector('.storm-warning');
  stormConfirmBtn = stormPanel.querySelector('#ws-storm-confirm');
  stormCancelBtn = stormPanel.querySelector('#ws-storm-cancel');

  overlayOrig = shadow.querySelector('.subtitle .orig');
  overlayTrans = shadow.querySelector('.subtitle .trans');
  const subtitleBox = shadow.querySelector('.subtitle');

  // 倍速按钮
  bar.querySelectorAll('button[data-speed]').forEach(btn => {
    btn.addEventListener('click', () => setRate(Number(btn.dataset.speed)));
  });
  speedLabel.addEventListener('click', () => setRate(DEFAULTS.speed));

  // 翻译开关
  const renderTranslateToggle = () => translateToggle.classList.toggle('on', !!settings.translateEnabled);
  translateToggle.addEventListener('click', async () => {
    settings.translateEnabled = !settings.translateEnabled;
    renderTranslateToggle();
    try { await chrome.storage.local.set({ translateEnabled: settings.translateEnabled }); } catch (_) {}
    if (!settings.translateEnabled) hideSubtitle();
  });
  renderTranslateToggle();

  // 吸入笔记
  stormBtn.addEventListener('click', () => doStorm());
  stormConfirmBtn.addEventListener('click', confirmStormStart);
  stormCancelBtn.addEventListener('click', cancelStorm);

  function setSubtitlePosition() {
    subtitleBox.classList.toggle('top', settings.subtitlePosition === 'top');
    subtitleBox.classList.toggle('bottom', settings.subtitlePosition !== 'top');
  }
  setSubtitlePosition();

  renderSpeed();
}

// ------------------------------------------------------------
// ① 视频倍速
// ------------------------------------------------------------
function forEachVideo(fn) {
  document.querySelectorAll('video').forEach(fn);
}

function setRate(rate) {
  rate = clamp(Number(rate) || 1, 0.25, 16);
  settings.speed = rate;
  forEachVideo(v => { try { v.playbackRate = rate; v.__wsRate = rate; } catch (_) {} });
  try { chrome.storage.local.set({ speed: rate }); } catch (_) {}
  renderSpeed();
}

function renderSpeed() {
  if (!speedLabel) return;
  const s = settings.speed;
  speedLabel.textContent = (Math.round(s * 100) / 100) + '×';
  if (shadow) {
    shadow.querySelectorAll('button[data-speed]').forEach(b => {
      b.classList.toggle('on', Math.abs(Number(b.dataset.speed) - s) < 1e-6);
    });
  }
}

// 视频可能是延迟加载的，监听 DOM 变化，给新出现的视频套用当前倍速。
new MutationObserver(() => {
  document.querySelectorAll('video').forEach(v => {
    if (v.__wsRate !== settings.speed) {
      try { v.playbackRate = settings.speed; v.__wsRate = settings.speed; } catch (_) {}
    }
  });
}).observe(document.documentElement, { childList: true, subtree: true });

// ------------------------------------------------------------
// ② 字幕翻译
// ------------------------------------------------------------
function showSubtitle(original, translated) {
  if (!overlayOrig || !overlayTrans) return;
  overlayOrig.textContent = original || '';
  overlayTrans.textContent = translated || '';
  const box = overlayOrig.parentElement;
  box.style.display = (original || translated) ? 'flex' : 'none';
}

function hideSubtitle() {
  if (overlayOrig && overlayOrig.parentElement) overlayOrig.parentElement.style.display = 'none';
}

function pushTranscript(text) {
  if (!text) return;
  const last = collectedSubtitles[collectedSubtitles.length - 1];
  if (last !== text) {
    collectedSubtitles.push(text);
    if (collectedSubtitles.length > 4000) collectedSubtitles.splice(0, collectedSubtitles.length - 4000);
  }
}

// 收到一条字幕：立即显示原文，再去重翻译。
function onSubtitle(text) {
  text = String(text || '').trim();
  if (!text || text === lastCaptionText) return;
  lastCaptionText = text;
  pushTranscript(text);
  showSubtitle(text, '');

  if (!settings.translateEnabled) return;
  const snapshot = text;
  translateQueue = translateQueue.then(async () => {
    try {
      const t = await translateText(snapshot);
      // 只更新仍显示中的那条字幕
      if (lastCaptionText === snapshot) showSubtitle(snapshot, t);
    } catch (e) {
      if (lastCaptionText === snapshot) showSubtitle(snapshot, '（翻译失败：' + escapeHtml(e.message) + '）');
    }
  }).catch(() => {});
}

// 原生 <video> 字幕轨（WebVTT）。
function hookTrack(track) {
  if (!track || track.__wsHooked) return;
  track.__wsHooked = true;
  try { if (track.mode === 'disabled') track.mode = 'hidden'; } catch (_) {}
  track.addEventListener('cuechange', () => {
    const text = Array.from(track.activeCues || []).map(c => c.text).join(' ').trim();
    if (text) onSubtitle(text);
  });
}

function hookNativeTracks() {
  document.querySelectorAll('video').forEach(video => {
    if (video.__wsVideo) return;
    video.__wsVideo = true;
    for (const track of video.textTracks || []) {
      if (track.kind === 'subtitles' || track.kind === 'captions') hookTrack(track);
    }
    video.addEventListener('loadedmetadata', () => {
      for (const track of video.textTracks || []) {
        if (track.kind === 'subtitles' || track.kind === 'captions') hookTrack(track);
      }
    });
    (video.textTracks || []).addEventListener('addtrack', e => {
      if (e.track && (e.track.kind === 'subtitles' || e.track.kind === 'captions')) hookTrack(e.track);
    });
  });
}

// DOM 字幕容器探测（很多播放器把字幕渲染在一个 div 里）。
const CAPTION_SELECTORS = [
  '.subtitle', '.subtitles', '.subtitle-text', '.vjs-text-track-display',
  '.prism-text-track', '.xplayer-subtitle', '.pup-subtitle',
  '[class*="subtitle"]', '[class*="caption"]', '[class*="lyric"]',
  '[data-testid*="subtitle"]'
];
// 这些是整块面板（例如 HZCU 的转写列表），不是“当前一行字幕”，要排除掉。
const CAPTION_EXCLUDE = '.subtitle-wrapper-wrapper, .voice-body_wrap, .trans-list_wrap, .sub-title-search-wrapper, .spoken-language-body, .sideComponentWrap';
const MAX_CAPTION_CHARS = 300;

function watchCaption(el) {
  if (!el || el.__wsWatched) return;
  el.__wsWatched = true;
  captionEl = el;
  const read = () => {
    const t = (el.textContent || '').trim();
    if (!t || t.length > MAX_CAPTION_CHARS) return; // 整块面板文本不当作字幕
    if (t !== lastCaptionText) onSubtitle(t);
  };
  if (captionObserver) captionObserver.disconnect();
  captionObserver = new MutationObserver(read);
  captionObserver.observe(el, { childList: true, subtree: true, characterData: true });
  read();
}

function findCaptionElement() {
  if (captionEl) return captionEl;
  for (const sel of CAPTION_SELECTORS) {
    for (const el of document.querySelectorAll(sel)) {
      if (el.closest(CAPTION_EXCLUDE)) continue;
      const text = (el.textContent || '').trim();
      if (!text || text.length > MAX_CAPTION_CHARS) continue;
      if (el.clientWidth > 0) { watchCaption(el); return el; }
    }
  }
  return null;
}

// ---- HZCU（智云课堂）语音识别转写：按页面高亮 / 时间轴取“当前这一句” ----
function parseClock(s) {
  const m = String(s || '').trim().match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  const m2 = String(s || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (m2) return Number(m2[1]) * 60 + Number(m2[2]);
  return null;
}

let hzcuTimeline = null;
let hzcuTimer = null;

function hzcuTranscriptContainer() {
  return document.querySelector('.voice-body_wrap .trans-list_wrap') || document.querySelector('.trans-list_wrap');
}

function ensureHzcuTimeline() {
  const container = hzcuTranscriptContainer();
  if (!container) return null;
  const count = container.querySelectorAll('.trans-item').length;
  if (!hzcuTimeline || hzcuTimeline.count !== count) {
    const seq = [];
    let time = 0;
    for (const k of container.children) {
      if (k.classList.contains('item-time')) {
        const p = parseClock(k.textContent);
        if (p !== null) time = p;
      } else if (k.classList.contains('trans-item')) {
        const textEl = k.querySelector('.item-origin span') || k.querySelector('.item-origin');
        const text = (textEl ? textEl.textContent : '').trim();
        seq.push({ time, text });
      }
    }
    hzcuTimeline = { count, seq };
  }
  return hzcuTimeline;
}

function pickHzcuTranscript() {
  const active = document.querySelector('.trans-item.hovered .item-origin span, .trans-item.hovered .item-origin');
  if (active) {
    const t = active.textContent.trim();
    if (t) return t;
  }
  const tl = ensureHzcuTimeline();
  const v = document.querySelector('video');
  if (!tl || !tl.seq.length || !v) return '';
  const t = v.currentTime || 0;
  let lo = 0, hi = tl.seq.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tl.seq[mid].time <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return tl.seq[ans] ? tl.seq[ans].text : '';
}

function startHzcuTranscript() {
  if (hzcuTimer) return;
  const tick = () => {
    const text = pickHzcuTranscript();
    if (text && text !== lastCaptionText) onSubtitle(text);
  };
  hzcuTimer = setInterval(tick, 700);
  document.addEventListener('timeupdate', tick, true);
  tick();
}

function startSubtitle() {
  hookNativeTracks();
  findCaptionElement();
  startHzcuTranscript();
  // 播放器可能后创建字幕 DOM，周期性补扫。
  setInterval(() => {
    hookNativeTracks();
    if (!captionEl) findCaptionElement();
  }, 3000);
}

// ------------------------------------------------------------
// ③ 课堂笔记（暴风吸入）
// ------------------------------------------------------------
function extractMainText() {
  const candidates = [
    'main', 'article', '#content', '.ppt', '.slide',
    '.courseware', '.lesson-content', '.course-content', '.teaching-content', '.content'
  ];
  for (const sel of candidates) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const text = (el.innerText || '').trim();
    // .content 在很多站点是提示条/菜单，文本太短就不当作正文
    if (text.length > (sel === '.content' ? 200 : 20)) return text;
  }
  const clone = document.body.cloneNode(true);
  clone.querySelectorAll('script,style,noscript,svg,header,footer,nav,aside,iframe').forEach(n => n.remove());
  return (clone.innerText || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// HZCU（智云课堂）回放页：把页面结构提取成一份结构化原始材料。
// 本地 Markdown 和 AI 分块都从这份数据生成，避免两边读到的内容或段落不一致。
function readHzcuSource() {
  const transcript = hzcuTranscriptContainer();
  const pptItems = Array.from(document.querySelectorAll('.note-ppt_item'));
  if (!transcript && !pptItems.length) return null;

  let title = '';
  const titleEl = document.querySelector('.info_lay .course_name');
  if (titleEl) title = titleEl.innerText.replace(/\s+/g, ' ').trim();
  if (!title) title = (document.title || '').trim();
  title = title.replace(/^回放\s*/, '');

  const meta = Array.from(document.querySelectorAll('.course_info_detail .info_icon'))
    .map(e => e.textContent.trim()).filter(Boolean).join(' · ');

  const ppt = pptItems.map(p => {
    const order = (p.querySelector('.ppt_order')?.textContent || '').trim();
    const time = (p.querySelector('.ppt_time')?.textContent || '').trim();
    const img = p.querySelector('img');
    const src = (img?.getAttribute('data-src') || img?.getAttribute('src') || '').trim();
    return { order, time, timeSeconds: parseClock(time), src };
  });

  const transcriptEntries = [];
  if (transcript) {
    let time = '';
    for (const k of transcript.children) {
      if (k.classList.contains('item-time')) time = k.textContent.trim();
      else if (k.classList.contains('trans-item')) {
        const text = (k.querySelector('.item-origin')?.textContent || '').trim();
        if (text) transcriptEntries.push({ time, timeSeconds: parseClock(time), text });
      }
    }
  }

  return {
    title,
    meta,
    url: location.href,
    ppt,
    transcript: transcriptEntries
  };
}

function buildHzcuNotesFromSource(source) {
  let md = '# ' + source.title + '\n\n';
  if (source.meta) md += '- ' + source.meta + '\n';
  md += '- 原页面：' + source.url + '\n\n';

  if (source.ppt.length) {
    md += '## PPT 幻灯片（' + source.ppt.length + ' 页）\n\n';
    for (const p of source.ppt) {
      md += `${p.order}. ${p.time ? '`' + p.time + '` ' : ''}${p.src ? '[查看幻灯片](' + p.src + ')' : ''}\n`;
    }
    md += '\n';
  }

  if (source.transcript.length) {
    const lines = source.transcript.map(item => `- ${item.time} ${item.text}`);
    if (lines.length) {
      md += '## 语音识别全文（' + lines.length + ' 段）\n\n' + lines.join('\n') + '\n\n';
    }
  }

  md += '\n> 由「城院网课助手」吸入 · ' + new Date().toLocaleString('zh-CN') + '\n';
  return md;
}

function buildHzcuNotes() {
  const source = readHzcuSource();
  return source ? buildHzcuNotesFromSource(source) : '';
}

function buildNotes() {
  const hz = buildHzcuNotes();
  if (hz) return hz;

  let title = (document.title || '').trim();
  title = title.replace(/[\s\-_|—–]+(网课|课堂|直播|回放|播放).*$/i, '').trim() || document.title;
  const body = extractMainText();
  const subs = collectedSubtitles.filter(Boolean);
  let md = '# ' + title + '\n\n';
  if (body) md += '## 页面内容\n\n' + body + '\n\n';
  if (subs.length) md += '## 字幕 / 讲稿\n\n' + subs.join('\n') + '\n\n';
  md += '\n> 由「城院网课助手」吸入 · ' + new Date().toLocaleString('zh-CN') + '\n';
  return md;
}

// 给大模型看的精简输入：优先“语音转写全文”（真正的知识内容），PPT 只给翻页时间点。
function buildStormAiInput() {
  const transcript = hzcuTranscriptContainer();
  const pptItems = Array.from(document.querySelectorAll('.note-ppt_item'));
  if (!transcript && !pptItems.length) return buildNotes().slice(0, 30000);

  let title = '';
  const titleEl = document.querySelector('.info_lay .course_name');
  if (titleEl) title = titleEl.innerText.replace(/\s+/g, ' ').trim();
  if (!title) title = (document.title || '').trim();
  title = title.replace(/^回放\s*/, '');
  const meta = Array.from(document.querySelectorAll('.course_info_detail .info_icon'))
    .map(e => e.textContent.trim()).filter(Boolean).join(' · ');

  let out = '# ' + title + '\n';
  if (meta) out += meta + '\n';

  if (transcript) {
    const texts = [];
    for (const k of transcript.children) {
      if (k.classList.contains('trans-item')) {
        const text = (k.querySelector('.item-origin')?.textContent || '').trim();
        if (text) texts.push(text);
      }
    }
    // 语音转写放在前面，保证截断时不会丢主体内容
    out += '\n## 语音转写全文（自动识别，可能有错别字；共 ' + texts.length + ' 段）\n' + texts.join('\n') + '\n';
  }

  if (pptItems.length) {
    const times = pptItems.map(p => (p.querySelector('.ppt_time')?.textContent || '').trim()).filter(Boolean);
    out += '\n## PPT 翻页时间点（共 ' + pptItems.length + ' 页）\n' + times.join(', ');
  }
  return out.slice(0, 30000);
}

function setStormButton(label, disabled) {
  if (!stormBtn) return;
  stormBtn.textContent = label;
  stormBtn.disabled = !!disabled;
}

function setStormBusy(busy) {
  setStormButton(busy ? '📝 整理中…' : '📝 吸入', busy);
}

function showStormPanel(mode, title, text) {
  if (!stormPanel) return;
  stormPanel.hidden = false;
  stormTitleEl.textContent = title || 'AI 整理笔记';
  stormTextEl.textContent = text || '';
  stormConfirmBtn.hidden = mode !== 'confirm';
  stormCancelBtn.hidden = !(mode === 'confirm' || mode === 'running');
  stormWarningEl.textContent = mode === 'confirm'
    ? '确认后会调用模型，长课可能需要多次请求。开始后请不要刷新、关闭或离开本页面；离开会取消本次整理。'
    : '整理期间请不要刷新、关闭或离开本页面；离开会取消本次整理。';
}

function hideStormPanel() {
  if (!stormPanel) return;
  stormPanel.hidden = true;
}

function clearStormHeartbeat() {
  if (storm.heartbeat) {
    clearInterval(storm.heartbeat);
    storm.heartbeat = null;
  }
}

function finishStormRuntime() {
  clearStormHeartbeat();
  const port = storm.port;
  storm.port = null;
  storm.active = false;
  storm.phase = 'idle';
  storm.jobId = null;
  storm.plan = null;
  storm.rawMd = '';
  hideStormPanel();
  setStormBusy(false);
  if (port) {
    try { port.disconnect(); } catch (_) {}
  }
}

async function deliverNote(markdown, savedMessage, copiedOnlyMessage) {
  const ok = downloadMarkdown(markdown);
  await copyText(markdown);
  showToast(ok ? savedMessage : copiedOnlyMessage, 5000);
}

function fallbackStormToLocal(reason) {
  const rawMd = storm.rawMd;
  finishStormRuntime();
  if (!rawMd) {
    showToast('AI 整理失败：' + reason, 8000);
    return;
  }
  void (async () => {
    const ok = downloadMarkdown(rawMd);
    await copyText(rawMd);
    const prefix = ok ? 'AI 整理失败，已保存完整本地笔记：' : 'AI 整理失败，已复制完整本地笔记：';
    showToast(prefix + reason, 8000);
  })();
}

function handleStormResult(jobId, msg) {
  if (!storm.active || storm.jobId !== jobId) return;
  if (!msg.ok) {
    if (msg.cancelled) {
      finishStormRuntime();
      showToast('AI 整理已取消');
      return;
    }
    fallbackStormToLocal(msg.error || '未知错误');
    return;
  }

  let finalMarkdown;
  try {
    finalMarkdown = WsNotesCore.buildFinalNote({
      title: storm.plan ? storm.plan.title : '',
      rawMd: storm.rawMd,
      overview: msg.overview,
      sections: msg.sections
    });
  } catch (e) {
    fallbackStormToLocal('AI 结果拼装失败：' + (e && e.message ? e.message : e));
    return;
  }
  finishStormRuntime();
  void deliverNote(
    finalMarkdown,
    'AI 整理完成，已保存笔记并复制到剪贴板',
    'AI 整理完成，已复制笔记到剪贴板'
  );
}

function makeStormJobId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch (_) {}
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

function beginStormJob() {
  if (!storm.active || storm.phase !== 'confirm' || !storm.plan) return;

  const jobId = makeStormJobId();
  storm.jobId = jobId;
  storm.phase = 'running';
  setStormBusy(true);
  showStormPanel('running', 'AI 整理笔记', '正在启动 AI 整理任务…');

  let port;
  try {
    port = chrome.runtime.connect({ name: 'ws-storm' });
  } catch (e) {
    fallbackStormToLocal('无法连接扩展后台：' + (e && e.message ? e.message : e));
    return;
  }
  storm.port = port;

  port.onMessage.addListener(msg => {
    if (!msg || msg.jobId !== jobId) return;
    if (msg.type === 'storm-progress') {
      if (storm.active && storm.jobId === jobId) stormTextEl.textContent = msg.text || '';
      return;
    }
    if (msg.type === 'storm-result') handleStormResult(jobId, msg);
  });

  port.onDisconnect.addListener(() => {
    if (storm.active && storm.jobId === jobId && storm.port === port) {
      fallbackStormToLocal('整理服务连接中断');
    }
  });

  try {
    port.postMessage({ type: 'storm-start', jobId, plan: storm.plan });
  } catch (e) {
    fallbackStormToLocal('无法启动 AI 整理任务：' + (e && e.message ? e.message : e));
    return;
  }

  storm.heartbeat = setInterval(() => {
    if (!storm.active || storm.port !== port) return;
    try { port.postMessage({ type: 'storm-ping', jobId }); } catch (_) {}
  }, 20000);
}

function confirmStormStart() {
  if (storm.active && storm.phase === 'confirm') beginStormJob();
}

function cancelStorm() {
  if (!storm.active) return;
  if (storm.phase === 'running' && storm.port) {
    try { storm.port.postMessage({ type: 'storm-cancel', jobId: storm.jobId }); } catch (_) {}
  }
  finishStormRuntime();
  showToast('已取消 AI 整理');
}

function startHzcuStorm(rawMd, source) {
  storm.rawMd = rawMd;

  const baseUrl = String(settings.baseUrl || '').trim();
  const apiKey = String(settings.apiKey || '').trim();
  const model = String(settings.model || '').trim();
  if (!baseUrl) { fallbackStormToLocal('请先在设置里填写大模型 API 地址'); return; }
  if (!apiKey) { fallbackStormToLocal('请先在设置里填写 API Key'); return; }
  if (!model) { fallbackStormToLocal('请先在设置里填写模型名称'); return; }

  let plan;
  try {
    plan = WsNotesCore.planNotes(source, {
      budgetChars: WsCommon.notesBudgetChars(settings)
    });
  } catch (e) {
    fallbackStormToLocal('无法准备 AI 整理：' + (e && e.message ? e.message : e));
    return;
  }
  if (!plan.chunks.length) {
    fallbackStormToLocal('没有可用于 AI 整理的课程内容');
    return;
  }

  storm.plan = plan;
  storm.phase = 'confirm';
  setStormButton('📝 待确认…', true);

  if (plan.chunkCount === 1) {
    beginStormJob();
    return;
  }

  showStormPanel('confirm', 'AI 整理笔记 · 确认', WsNotesCore.formatPlanNotice(plan));
}

function onStormBeforeUnload(e) {
  if (!storm.active || storm.phase !== 'running') return undefined;
  e.preventDefault();
  e.returnValue = '';
  return '';
}

function onStormPageHide() {
  if (!storm.active || storm.phase !== 'running') return;
  if (storm.port) {
    try { storm.port.postMessage({ type: 'storm-cancel', jobId: storm.jobId }); } catch (_) {}
  }
  // 用户已确认离开：立即清理，不再走失败回退下载。
  finishStormRuntime();
}

async function doStorm() {
  if (storm.active) {
    showToast('已有整理任务进行中');
    return false;
  }
  storm.active = true;

  let rawMd = '';
  try {
    rawMd = buildNotes();
  } catch (e) {
    storm.active = false;
    showToast('吸入笔记失败：' + (e && e.message ? e.message : e), 6000);
    return false;
  }

  if (settings.stormUseAI) {
    const source = readHzcuSource();
    if (source) {
      startHzcuStorm(rawMd, source);
      return true;
    }

    // 通用网页（非城院结构化页面）保持原来的 AI 路径与行为。
    setStormBusy(true);
    try {
      const md = await llm([
        { role: 'system', content: '你是学习笔记整理助手。把下面的课程内容整理成结构清晰的 Markdown 大纲，保留关键知识点、公式与数字，去重，用中文。' },
        { role: 'user', content: buildStormAiInput() }
      ]);
      const ok = downloadMarkdown(md);
      await copyText(md);
      showToast(ok ? '已保存笔记并复制到剪贴板' : '已复制笔记到剪贴板');
      return true;
    } catch (e) {
      showToast('吸入笔记失败：' + (e && e.message ? e.message : e), 6000);
      return false;
    } finally {
      storm.active = false;
      setStormBusy(false);
    }
  }

  setStormBusy(true);
  try {
    const ok = downloadMarkdown(rawMd);
    await copyText(rawMd);
    showToast(ok ? '已保存笔记并复制到剪贴板' : '已复制笔记到剪贴板');
    return true;
  } catch (e) {
    showToast('吸入笔记失败：' + (e && e.message ? e.message : e), 6000);
    return false;
  } finally {
    storm.active = false;
    setStormBusy(false);
  }
}

function downloadMarkdown(md) {
  try {
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const base = (document.title || '课堂').replace(/[\\/:*?"<>|]/g, '').slice(0, 40);
    a.href = url;
    a.download = '笔记_' + base + '_' + timestamp() + '.md';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return true;
  } catch (_) {
    return false;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (_) {}
    ta.remove();
  }
}

function timestamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function showToast(text, durationMs) {
  const el = document.createElement('div');
  el.textContent = text;
  el.style.cssText = 'position:fixed;left:50%;bottom:40px;transform:translateX(-50%);z-index:2147483002;background:rgba(0,0,0,0.82);color:#fff;padding:10px 18px;border-radius:10px;font:14px/1.5 system-ui,sans-serif;max-width:80vw;';
  document.documentElement.appendChild(el);
  setTimeout(() => el.remove(), durationMs || 3000);
}

// ------------------------------------------------------------
// 快捷键 & 与 popup 的通信
// ------------------------------------------------------------
function isTyping(e) {
  const t = e.target;
  if (!t) return false;
  const tag = (t.tagName || '').toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
}

document.addEventListener('keydown', e => {
  if (isTyping(e)) return;
  if (e.key === '>' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); setRate(settings.speed + 0.25); }
  else if (e.key === '<' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); setRate(settings.speed - 0.25); }
  else if (e.altKey && e.key.toLowerCase() === 't') { e.preventDefault(); translateToggle && translateToggle.click(); }
  else if (e.altKey && e.key.toLowerCase() === 'n') { e.preventDefault(); doStorm(); }
});

window.addEventListener('beforeunload', onStormBeforeUnload);
window.addEventListener('pagehide', onStormPageHide);

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'ws-storm') {
    if (storm.active) {
      respond({ ok: false, error: '当前页面已有整理任务进行中' });
      return true;
    }
    doStorm();
    respond({ ok: true });
    return true;
  }
  if (msg.type === 'ws-toggle-translate') {
    settings.translateEnabled = !!msg.enabled;
    if (translateToggle) translateToggle.classList.toggle('on', settings.translateEnabled);
    if (!settings.translateEnabled) hideSubtitle();
    respond({ ok: true });
    return true;
  }
  if (msg.type === 'ws-set-speed') { setRate(msg.speed); respond({ ok: true }); return true; }
  return undefined;
});

// ------------------------------------------------------------
// 启动
// ------------------------------------------------------------
(async () => {
  await loadSettings();
  createHost();
  startSubtitle();
  setTimeout(() => setRate(settings.speed), 600);
})();
