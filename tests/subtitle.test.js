import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeSubtitlePrefs,
  computeResponsiveFontSize,
  isYouTubeWatchUrl,
  extractVideoId,
  isSameLanguage,
  pickPreferredTrack,
  parseTimedText,
  mergeCues,
  cleanDescription,
  buildBatches,
  parseStreamingBatch,
  findMisalignedIds,
  findActiveCueIndex
} from '../extension/subtitle.js';
import { buildSystemPrompt, DEFAULT_SUBTITLE_SYSTEM_PROMPT, translate, resetCapabilityCache } from '../extension/api.js';

test('字幕偏好归一化与 YouTube URL 解析', () => {
  assert.deepEqual(normalizeSubtitlePrefs(), { showOriginal: true, fontSize: 22 });
  assert.deepEqual(normalizeSubtitlePrefs({ showOriginal: false, fontSize: 99 }), { showOriginal: false, fontSize: 40 });
  assert.deepEqual(normalizeSubtitlePrefs({ showOriginal: true, fontSize: 8 }), { showOriginal: true, fontSize: 14 });
  assert.equal(isYouTubeWatchUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(isYouTubeWatchUrl('https://www.youtube.com/live/jfKfPfyJRdk?si=abc'), true);
  assert.equal(isYouTubeWatchUrl('https://www.youtube.com/shorts/abc123'), false);
  assert.equal(isYouTubeWatchUrl('https://example.com/watch?v=123'), false);
  assert.equal(extractVideoId('https://www.youtube.com/watch?v=abc_123&t=42s'), 'abc_123');
  assert.equal(extractVideoId('https://www.youtube.com/live/jfKfPfyJRdk?si=abc'), 'jfKfPfyJRdk');
});

test('字幕轨选择：英文视频优先人工原文字幕，中文视频识别同语言跳过不翻译', () => {
  assert.equal(isSameLanguage('zh-Hans', '简体中文'), true);
  assert.equal(isSameLanguage('zh-TW', '简体中文'), true);
  assert.equal(isSameLanguage('en-US', '简体中文'), false);
  assert.equal(isSameLanguage('en-GB', 'English'), true);

  // 1. 英文视频含英文人工 + 英文自动 + 中文人工：仍选英文人工原文字幕由 LLM 翻译。
  const enPick = pickPreferredTrack([
    { languageCode: 'en', kind: 'asr', vssId: 'a.en', baseUrl: 'https://yt/1' },
    { languageCode: 'en', kind: '', vssId: '.en', baseUrl: 'https://yt/2' },
    { languageCode: 'zh-Hans', kind: '', vssId: '.zh-Hans', baseUrl: 'https://yt/3' }
  ], { targetLanguage: '简体中文' });
  assert.equal(enPick.skip, false);
  assert.equal(enPick.track.vssId, '.en');

  // 2. 英文视频仅自带自动生成字幕轨：直接选用，无需自建语音识别。
  const enAsrOnly = pickPreferredTrack([
    { languageCode: 'en', kind: 'asr', vssId: 'a.en', baseUrl: 'https://yt/1' }
  ], { targetLanguage: '简体中文' });
  assert.equal(enAsrOnly.skip, false);
  assert.equal(enAsrOnly.track.vssId, 'a.en');

  // 3. 中文视频（原声 ASR 为中文，即使附带英文译轨）：跳过不翻译。
  const zhVideo = pickPreferredTrack([
    { languageCode: 'zh-Hans', kind: 'asr', vssId: 'a.zh-Hans', baseUrl: 'https://yt/1' },
    { languageCode: 'en', kind: '', vssId: '.en', baseUrl: 'https://yt/2' }
  ], { targetLanguage: '简体中文' });
  assert.equal(zhVideo.skip, true);
  assert.equal(zhVideo.reason, 'same_language');

  // 4. 仅含中文人工轨：跳过不翻译。
  const zhOnly = pickPreferredTrack([
    { languageCode: 'zh-CN', kind: '', vssId: '.zh-CN', baseUrl: 'https://yt/1' }
  ], { targetLanguage: '简体中文' });
  assert.equal(zhOnly.skip, true);

  // 5. 用户主动切到中文轨时尊重选择并跳过。
  const activeZh = pickPreferredTrack([
    { languageCode: 'en', kind: '', vssId: '.en', baseUrl: 'https://yt/1' },
    { languageCode: 'zh-Hans', kind: '', vssId: '.zh-Hans', baseUrl: 'https://yt/2' }
  ], { targetLanguage: '简体中文', activeVssId: '.zh-Hans' });
  assert.equal(activeZh.skip, true);
});

test('支持 json3、XML（srv3/legacy）与 WebVTT 字幕解析与碎片合句', () => {
  const json3 = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 1200, segs: [{ utf8: 'Hello ' }, { utf8: 'everyone' }] },
      { tStartMs: 1300, dDurationMs: 1500, segs: [{ utf8: 'welcome to the channel.' }] },
      { tStartMs: 3200, dDurationMs: 1800, segs: [{ utf8: 'Today we build\n' }, { utf8: 'a compiler.' }] },
      { tStartMs: 5200, dDurationMs: 1000, segs: [{ utf8: '   ' }] }
    ]
  });
  const parsedJson = parseTimedText(json3, 'json3');
  assert.equal(parsedJson.length, 3);
  assert.equal(parsedJson[2].text, 'Today we build a compiler.');

  const merged = mergeCues(parsedJson);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 1);
  assert.equal(merged[0].text, 'Hello everyone welcome to the channel.');
  assert.equal(merged[1].id, 2);
  assert.equal(merged[1].text, 'Today we build a compiler.');

  const xmlSrv3 = '<timedtext><body><p t="1000" d="2000"><s>First &amp;amp; </s><s>line</s></p></body></timedtext>';
  const parsedSrv3 = parseTimedText(xmlSrv3, 'xml');
  assert.equal(parsedSrv3.length, 1);
  assert.equal(parsedSrv3[0].startMs, 1000);
  assert.equal(parsedSrv3[0].endMs, 3000);
  assert.match(parsedSrv3[0].text, /First &amp; line|First & line/);

  const xmlLegacy = '<transcript><text start="1.5" dur="2.0">It&#39;s &quot;great&quot;!</text></transcript>';
  const parsedLegacy = parseTimedText(xmlLegacy);
  assert.equal(parsedLegacy.length, 1);
  assert.equal(parsedLegacy[0].text, 'It\'s "great"!');

  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.500\n<c>Hello</c> world\n';
  const parsedVtt = parseTimedText(vtt);
  assert.equal(parsedVtt.length, 1);
  assert.equal(parsedVtt[0].text, 'Hello world');
});

test('视频官方描述清洗、分批、流式容错解析与二分时间定位', () => {
  const desc = cleanDescription([
    'In this talk, Alice explains PostgreSQL MVCC internals.',
    'https://example.com/slides',
    'Subscribe for more weekly videos!',
    'We cover Vacuum, Freeze, and Transaction ID wraparound.',
    '#postgres #database'
  ].join('\n'), 200);
  assert.match(desc, /PostgreSQL MVCC/);
  assert.match(desc, /Vacuum/);
  assert.equal(desc.includes('https://'), false);
  assert.equal(desc.includes('Subscribe'), false);

  const cues = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1,
    startMs: i * 3000,
    endMs: (i + 1) * 3000,
    text: `Sentence number ${i + 1}.`
  }));
  const batches = buildBatches(cues, { maxItems: 8, maxChars: 1500 });
  assert.equal(batches.length, 3);
  assert.deepEqual(batches[0].ids, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.match(batches[0].text, /^\[1\] Sentence number 1\./);

  // 流式阶段：已完成行与当前正在输出的行都立即上屏，不等待换行；半截编号前缀不会误拼。
  const partial = parseStreamingBatch('[1] 第一句\n[2] 第二', [1, 2, 3], { isFinal: false });
  assert.equal(partial.translations.get(1), '第一句');
  assert.equal(partial.translations.get(2), '第二');
  const partialPrefix = parseStreamingBatch('[1] 第一句\n[2', [1, 2, 3], { isFinal: false });
  assert.equal(partialPrefix.translations.get(1), '第一句');
  assert.equal(partialPrefix.translations.has(2), false);

  // 结束阶段：过滤 think / 围栏，容错不同编号格式，并准确报告缺行。
  const final = parseStreamingBatch('<think>先思考</think>\n```\n[1] 第一句\n2. 第二句\n```', [1, 2, 3], { isFinal: true });
  assert.equal(final.translations.get(1), '第一句');
  assert.equal(final.translations.get(2), '第二句');
  assert.deepEqual(final.missingIds, [3]);

  // 单条补翻无编号兜底。
  const single = parseStreamingBatch('第三句译文', [3], { isFinal: true });
  assert.equal(single.translations.get(3), '第三句译文');

  // 二分查找。
  assert.equal(findActiveCueIndex(cues, 0), 0);
  assert.equal(findActiveCueIndex(cues, 2999), 0);
  assert.equal(findActiveCueIndex(cues, 3000), 1);
  assert.equal(findActiveCueIndex(cues, 59999), 19);
  assert.equal(findActiveCueIndex(cues, 60000), -1);
});

test('字幕模式 System Prompt 携带视频标题、频道作者与官方简介', () => {
  const prompt = buildSystemPrompt(
    { language: '简体中文', systemPrompt: '' },
    {
      mode: 'subtitle',
      title: 'How B-Trees Work',
      author: 'Database Lab',
      description: 'Deep dive into B-Tree pages and WAL.'
    }
  );
  assert.ok(prompt.includes(DEFAULT_SUBTITLE_SYSTEM_PROMPT));
  assert.match(prompt, /视频标题：How B-Trees Work/);
  assert.match(prompt, /频道作者：Database Lab/);
  assert.match(prompt, /视频简介：\nDeep dive into B-Tree pages/);
  assert.match(prompt, /\[编号\] 译文/);
});

test('OpenAI Responses 推理模型自动附加 reasoning.effort=minimal，遇 400 自动降级并缓存', async () => {
  resetCapabilityCache();
  const seen = [];
  const config = {
    endpoint: 'https://api.openai.com/v1/responses',
    key: 'sk-test',
    model: 'gpt-5-mini',
    language: '简体中文'
  };
  const fetcher = async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    if (body.reasoning) return new Response('unsupported', { status: 400 });
    return Response.json({ status: 'completed', output_text: '[1] 你好' });
  };
  const out1 = await translate(config, { mode: 'subtitle', id: 's1', html: '[1] Hello' }, undefined, fetcher);
  assert.equal(out1, '[1] 你好');
  assert.deepEqual(seen[0].reasoning, { effort: 'minimal' });
  assert.equal(seen[1].reasoning, undefined);

  // 第二次调用已缓存，不再触发 400。
  const out2 = await translate(config, { mode: 'subtitle', id: 's2', html: '[2] World' }, undefined, fetcher);
  assert.equal(out2, '[1] 你好');
  assert.equal(seen.length, 3);
  assert.equal(seen[2].reasoning, undefined);
});

test('词级 tOffsetMs 字幕按音频停顿与标点精准切分，不产生超长块与错位拼接', () => {
  const wordJson3 = JSON.stringify({
    events: [
      {
        tStartMs: 1000,
        dDurationMs: 5000,
        segs: [
          { utf8: 'Welcome', tOffsetMs: 0 },
          { utf8: ' back', tOffsetMs: 300 },
          { utf8: ' everyone.', tOffsetMs: 650 },
          { utf8: ' Today', tOffsetMs: 1800 },
          { utf8: ' we', tOffsetMs: 2100 },
          { utf8: ' explore', tOffsetMs: 2400 },
          { utf8: ' memory', tOffsetMs: 2900 },
          { utf8: ' safety', tOffsetMs: 3400 }
        ]
      },
      { tStartMs: 5000, dDurationMs: 10, aAppend: 1, segs: [{ utf8: '\n' }] },
      {
        tStartMs: 6200,
        dDurationMs: 2500,
        segs: [
          { utf8: 'inside', tOffsetMs: 0 },
          { utf8: ' the', tOffsetMs: 300 },
          { utf8: ' Linux', tOffsetMs: 500 },
          { utf8: ' kernel.', tOffsetMs: 900 }
        ]
      }
    ]
  });

  const parsed = parseTimedText(wordJson3, 'json3');
  const merged = mergeCues(parsed);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].text, 'Welcome back everyone.');
  assert.equal(merged[0].startMs, 1000);
  assert.ok(merged[0].endMs <= 2800);
  assert.equal(merged[1].text, 'Today we explore memory safety');
  assert.equal(merged[1].startMs, 2800);
  assert.equal(merged[2].text, 'inside the Linux kernel.');
  assert.equal(merged[2].startMs, 6200);

  // 无编号散落行不得被误拼进上一条译文。
  const strictParsed = parseStreamingBatch('[1] 第一句\n不小心多出来的解释\n[2] 第二句', [1, 2], { isFinal: true });
  assert.equal(strictParsed.translations.get(1), '第一句');
  assert.equal(strictParsed.translations.get(2), '第二句');

  // 跨行吞并/极短截断异常检测。
  const bad = findMisalignedIds(
    [
      { id: 1, text: 'Right now.' },
      { id: 2, text: 'Because when you build high performance systems in Rust everything works cleanly.' },
      { id: 3, text: 'Let us check the benchmark results.' }
    ],
    new Map([
      [1, '现在我们来看一下当你在 Rust 中构建高性能系统时为什么整个架构能够如此清晰地运行并且完全不出问题'],
      [2, '是的'],
      [3, '我们来看看基准测试结果。']
    ])
  );
  assert.deepEqual(bad, [1, 2]);
});

test('>> 说话人切换标记强制断句并从显示文本中清理', () => {
  const dialogueJson3 = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '>> I think this works' }] },
      { tStartMs: 2100, dDurationMs: 2000, segs: [{ utf8: '>> Totally agree with you' }] },
      { tStartMs: 4500, dDurationMs: 3000, segs: [{ utf8: 'First part >> Second speaker' }] }
    ]
  });
  const cues = mergeCues(parseTimedText(dialogueJson3, 'json3'));
  assert.equal(cues.length, 4);
  assert.equal(cues[0].text, 'I think this works');
  assert.equal(cues[1].text, 'Totally agree with you');
  assert.equal(cues[2].text, 'First part');
  assert.equal(cues[3].text, 'Second speaker');
  assert.equal(cues.some(c => c.text.includes('>>')), false);
});

test('字幕字号按播放器当前宽高自适应缩放：全屏放大、小窗缩小、标准窗口保持基准', () => {
  // 无尺寸信息时回退基准字号。
  assert.equal(computeResponsiveFontSize(22, { width: 0, height: 0 }), 22);
  // 标准 854x480 播放器：1.0x 基准。
  assert.equal(computeResponsiveFontSize(22, { width: 854, height: 480 }), 22);
  // 全屏 1708x960：按上限 1.85x 放大。
  assert.equal(computeResponsiveFontSize(22, { width: 1708, height: 960 }), 40.7);
  // 缩小窗口 480x270：自动缩小但保持清晰可读。
  const small = computeResponsiveFontSize(22, { width: 480, height: 270 });
  assert.ok(small >= 11 && small <= 14);
});
