'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Common = require('../src/shared/common.js');
const Core = require('../src/shared/notes-core.js');

function makeSource(transcript, ppt) {
  return {
    title: '概率统计A 第3-5节',
    meta: '罗老师 · 城市学院教三-105',
    url: 'https://classroom.hzcu.edu.cn/livingroom?course=1',
    transcript: transcript || [],
    ppt: ppt || []
  };
}

function clock(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return [h, m, s].map(n => String(n).padStart(2, '0')).join(':');
}

test('typical 25k-character course stays in one chunk and keeps every source item', () => {
  const transcript = [];
  const ppt = [];
  let remaining = 25000;
  for (let i = 0; remaining > 0; i++) {
    const text = '正态总体的抽样分布与参数估计讲解内容。'.repeat(10).slice(0, Math.min(200, remaining));
    remaining -= text.length;
    transcript.push({ time: clock(i * 20), timeSeconds: i * 20, text });
  }
  for (let i = 0; i < 392; i++) {
    ppt.push({ order: String(i + 1), time: clock(i * 3), timeSeconds: i * 3, src: 'https://example.test/' + i + '.png' });
  }

  const plan = Core.planNotes(makeSource(transcript, ppt), { budgetChars: Common.notesBudgetChars({ baseUrl: 'https://api.deepseek.com' }) });
  assert.equal(plan.chunkCount, 1);
  assert.equal(plan.minRequests, 1);
  assert.equal(plan.chunks[0].transcript.length, transcript.length);
  assert.equal(plan.chunks[0].ppt.length, 392);
  const input = Core.buildChunkUserContent(plan, plan.chunks[0]);
  assert.ok(input.includes(transcript[0].text));
  assert.ok(input.includes(transcript[transcript.length - 1].text));
  assert.ok(input.includes('PPT 第 392 页'));
});

test('long course splits by natural items with zero transcript or PPT loss', () => {
  const transcript = [];
  const ppt = [];
  for (let i = 0; i < 500; i++) {
    transcript.push({
      time: clock(i * 30),
      timeSeconds: i * 30,
      text: String(i).padStart(3, '0') + '：' + '这是一段关于抽样分布、点估计和假设检验的课程转写。'.repeat(8)
    });
  }
  for (let i = 0; i < 120; i++) {
    ppt.push({ order: String(i + 1), time: clock(i * 120), timeSeconds: i * 120 });
  }

  const plan = Core.planNotes(makeSource(transcript, ppt), { budgetChars: 50000 });
  assert.ok(plan.chunkCount > 1);
  assert.equal(plan.minRequests, plan.chunkCount + 1);
  assert.deepEqual(
    plan.chunks.flatMap(chunk => chunk.transcript.map(item => item.text)),
    transcript.map(item => item.text)
  );
  assert.deepEqual(
    plan.chunks.flatMap(chunk => chunk.ppt.map(item => item.order)),
    ppt.map(item => item.order)
  );
  for (const chunk of plan.chunks) {
    assert.ok(chunk.rangeLabel);
    assert.ok(chunk.transcript.length || chunk.ppt.length);
  }
});

test('an oversized transcript entry is split at punctuation without losing characters', () => {
  const original = '抽样分布很重要。'.repeat(6000);
  const plan = Core.planNotes(makeSource([
    { time: '00:00:00', timeSeconds: 0, text: original }
  ]), { budgetChars: 20000 });
  assert.ok(plan.chunkCount > 1);
  const rejoined = plan.chunks.flatMap(chunk => chunk.transcript.map(item => item.text)).join('');
  assert.equal(rejoined, original);
});

test('final note keeps AI sections first and complete source appendix last', () => {
  const rawMd = [
    '# 概率统计A',
    '',
    '- 原页面：https://classroom.hzcu.edu.cn/livingroom?id=1',
    '',
    '## PPT 幻灯片（1 页）',
    '',
    '1. `00:01:00` [查看幻灯片](https://example.test/slide-1.png)',
    '',
    '## 语音识别全文（1 段）',
    '',
    '- 00:00:00 老师说先复习抽样分布。',
    ''
  ].join('\n');

  const finalMd = Core.buildFinalNote({
    title: '概率统计A',
    rawMd,
    overview: '### 知识框架\n\n抽样分布 → 参数估计 → 假设检验。',
    sections: [
      { rangeLabel: '00:00:00–00:10:00', markdown: '#### 抽样分布\n\n- 三大抽样分布' },
      { rangeLabel: '00:10:00', markdown: '#### 参数估计\n\n- 无偏性' }
    ]
  });

  assert.ok(finalMd.indexOf('## 课程总览') < finalMd.indexOf('## 分节笔记'));
  assert.ok(finalMd.indexOf('## 分节笔记') < finalMd.indexOf('## 附录：完整原始材料'));
  assert.ok(finalMd.includes('### 00:00:00–00:10:00'));
  assert.ok(finalMd.includes('### 概率统计A'));
  assert.ok(finalMd.includes('#### PPT 幻灯片（1 页）'));
  assert.ok(finalMd.includes('https://example.test/slide-1.png'));
  assert.ok(finalMd.includes('老师说先复习抽样分布'));
  assert.equal(finalMd.includes('联网检索来源'), false);
});

test('fact-correction prompt is present and only search-capable requests are told they may search', () => {
  const plan = Core.planNotes(makeSource([
    { time: '00:00:00', timeSeconds: 0, text: '这是课程内容。' }
  ]), { budgetChars: 70000 });

  const noSearch = Core.buildSingleMessages(plan, plan.chunks[0], { webSearch: false })[0].content;
  assert.ok(noSearch.includes('唯一例外是下面的事实纠错规则'));
  assert.ok(noSearch.includes('明确、可验证且会实质性误导学习的严重事实错误'));
  assert.ok(noSearch.includes('`**【事实纠错】**`'));
  assert.ok(noSearch.includes('`#### 事实纠错`'));
  assert.ok(noSearch.includes('这类 ASR 纠错不属于事实纠错'));
  assert.ok(noSearch.includes('当前请求没有联网搜索能力'));
  assert.equal(noSearch.includes('使用当前请求提供的联网搜索能力'), false);

  const withSearch = Core.buildSingleMessages(plan, plan.chunks[0], { webSearch: true })[0].content;
  assert.ok(withSearch.includes('优先直接用自身知识纠正'));
  assert.ok(withSearch.includes('使用当前请求提供的联网搜索能力'));
  assert.ok(withSearch.includes('不要为了普通总结主动搜索'));
  assert.ok(withSearch.includes('学科通用知识（未联网核实）'));
  assert.equal(withSearch.includes('当前请求没有联网搜索能力'), false);

  const section = Core.buildSectionMessages(plan, plan.chunks[0], { webSearch: true })[0].content;
  assert.ok(section.includes('使用当前请求提供的联网搜索能力'));
});

test('overview and digest prompts use existing corrections but never add or research new ones', () => {
  const overview = Core.buildOverviewMessages({ title: '课程' }, [{ label: '第一节', text: '笔记' }])[0].content;
  assert.ok(overview.includes('不得新增、删除或重写具体纠错'));
  assert.ok(overview.includes('不要重新联网核实'));

  const digest = Core.buildDigestMessages({ title: '课程' }, [{ label: '第一节', text: '笔记' }])[0].content;
  assert.ok(digest.includes('事实纠错属于有效内容'));
  assert.ok(digest.includes('不要新增、删除或改写具体纠错'));
  assert.ok(digest.includes('不要联网核实'));
});

test('annotations become deduplicated http(s) sources and are rendered under the section', () => {
  const sources = Core.annotationsToSources([
    { type: 'url_citation', url_citation: { title: '权威资料', url: 'https://example.test/a' } },
    { type: 'url_citation', url_citation: { title: '重复', url: 'https://example.test/a' } },
    { type: 'url_citation', url_citation: { title: '', url: 'http://example.test/b' } },
    { type: 'url_citation', url_citation: { title: '本地脚本', url: 'javascript:alert(1)' } }
  ]);
  assert.deepEqual(sources, [
    { title: '权威资料', url: 'https://example.test/a' },
    { title: 'http://example.test/b', url: 'http://example.test/b' }
  ]);

  const finalMd = Core.buildFinalNote({
    title: '课程',
    rawMd: '# 课程\n\n## 原始材料\n\n内容\n',
    overview: '### 总览\n\n内容',
    sections: [
      {
        rangeLabel: '00:00:00–00:10:00',
        markdown: '#### 事实纠错\n\n- 内容',
        sources
      }
    ]
  });
  assert.ok(finalMd.includes('##### 联网检索来源'));
  assert.ok(finalMd.includes('- [权威资料](<https://example.test/a>)'));
  assert.ok(finalMd.includes('- [http://example.test/b](<http://example.test/b>)'));
  assert.equal(finalMd.includes('javascript:'), false);
});

test('single-response parser requires both exact sections and no extra wrapping text', () => {
  const valid = [
    '```markdown',
    '## 课程总览',
    '',
    '### 框架',
    '抽样分布',
    '',
    '## 分节笔记',
    '',
    '#### 第一节',
    '内容',
    '```'
  ].join('\n');
  assert.deepEqual(Core.parseSingleResponse(valid), {
    overview: '### 框架\n抽样分布',
    sections: '#### 第一节\n内容'
  });

  assert.throws(
    () => Core.parseSingleResponse('## 课程总览\n总览\n\n## 分节笔记\n正文\n\n## 额外结构'),
    err => err.code === 'INVALID_OUTPUT'
  );
  assert.throws(
    () => Core.parseSingleResponse('前言\n## 课程总览\n总览\n\n## 分节笔记\n正文'),
    err => err.code === 'INVALID_OUTPUT'
  );
  assert.throws(
    () => Core.parseSingleResponse('## 课程总览\n## 错误二级标题\n总览\n\n## 分节笔记\n正文'),
    err => err.code === 'INVALID_OUTPUT'
  );
});

test('section validator ignores headings inside fenced code blocks but rejects top-level headings', () => {
  assert.ok(Core.validateSectionResponse('#### 标题\n\n```bash\n# shell comment\n## another\n```\n正文'));
  assert.throws(
    () => Core.validateSectionResponse('## 不应出现的总览标题\n正文'),
    err => err.code === 'INVALID_OUTPUT'
  );
});

test('backslash LaTeX delimiters from model output are normalized to dollar math delimiters', () => {
  const modelOutput = [
    '## 课程总览',
    '',
    '正态总体 \\(X\\sim N(\\mu,\\sigma^2)\\)，均值为 \\(\\bar X\\)。',
    '',
    '## 分节笔记',
    '',
    '#### 分布',
    '',
    '\\[',
    '\\bar X\\sim N\\left(\\mu,\\frac{\\sigma^2}{n}\\right),',
    '\\]'
  ].join('\n');

  const parsed = Core.parseSingleResponse(modelOutput);
  assert.equal(parsed.overview, '正态总体 $X\\sim N(\\mu,\\sigma^2)$，均值为 $\\bar X$。');
  assert.ok(parsed.sections.includes('$$\n\\bar X\\sim N\\left(\\mu,\\frac{\\sigma^2}{n}\\right),\n$$'));
  assert.equal(parsed.sections.includes('\\['), false);
  assert.equal(parsed.overview.includes('\\('), false);
});

test('math normalization leaves fenced code and inline code untouched', () => {
  const input = [
    '#### 示例',
    '',
    '行内 `\\(not math\\)` 保持原样。',
    '',
    '```text',
    '\\(also code\\)',
    '```'
  ].join('\n');
  const output = Core.validateSectionResponse(input);
  assert.ok(output.includes('`\\(not math\\)`'));
  assert.ok(output.includes('\\(also code\\)'));
});

test('math normalization does not corrupt escaped LaTeX line breaks', () => {
  const aligned = [
    '$$',
    '\\begin{aligned}',
    'a &= b \\\\[4pt]',
    'c &= d',
    '\\end{aligned}',
    '$$'
  ].join('\n');
  assert.equal(Core.normalizeMathDelimiters(aligned), aligned);
});

test('plan notice reports minimum request count for multi-chunk courses', () => {
  const notice = Core.formatPlanNotice({ chunkCount: 3, minRequests: 4 });
  assert.ok(notice.includes('3 段'));
  assert.ok(notice.includes('至少需要 4 次'));
});
