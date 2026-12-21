import { LANG_CODES } from './languages.js';

export const SUBTITLE_PREFS_DEFAULT = Object.freeze({
  showOriginal: true,
  fontSize: 22
});

export const MIN_SUBTITLE_FONT_SIZE = 14;
export const MAX_SUBTITLE_FONT_SIZE = 40;
export const BASE_PLAYER_WIDTH = 854;
export const BASE_PLAYER_HEIGHT = 480;

export function normalizeSubtitlePrefs(raw = {}) {
  const showOriginal = typeof raw?.showOriginal === 'boolean'
    ? raw.showOriginal
    : SUBTITLE_PREFS_DEFAULT.showOriginal;
  const parsed = Number(raw?.fontSize);
  const fontSize = Number.isFinite(parsed)
    ? Math.max(MIN_SUBTITLE_FONT_SIZE, Math.min(MAX_SUBTITLE_FONT_SIZE, Math.round(parsed)))
    : SUBTITLE_PREFS_DEFAULT.fontSize;
  return { showOriginal, fontSize };
}

// 按播放器当前宽高自适应缩放字幕字号（以标准 854×480 播放器为 1.0 基准），兼容全屏放大与小窗缩小。
export function computeResponsiveFontSize(baseFontSize, { width = 0, height = 0 } = {}) {
  const base = Number.isFinite(Number(baseFontSize)) ? Number(baseFontSize) : SUBTITLE_PREFS_DEFAULT.fontSize;
  if (!(width > 0 && height > 0)) return base;
  const rawScale = Math.min(width / BASE_PLAYER_WIDTH, height / BASE_PLAYER_HEIGHT);
  const scale = Math.max(0.58, Math.min(1.85, rawScale));
  return Math.round(Math.max(11, Math.min(68, base * scale)) * 10) / 10;
}

export function isYouTubeWatchUrl(url) {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)youtube\.com$/i.test(parsed.hostname)) return false;
    if (parsed.pathname === '/watch' && parsed.searchParams.has('v')) return true;
    if (/^\/live\/[A-Za-z0-9_-]{6,}/.test(parsed.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function isYouTubeHost(url) {
  try {
    return /(^|\.)youtube\.com$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function extractVideoId(url) {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)youtube\.com$/i.test(parsed.hostname)) return '';
    if (parsed.pathname === '/watch') return parsed.searchParams.get('v') || '';
    const liveMatch = parsed.pathname.match(/^\/live\/([A-Za-z0-9_-]{6,})/);
    if (liveMatch) return liveMatch[1];
    return '';
  } catch {
    return '';
  }
}

export function normalizeLangCode(code) {
  return String(code || '').trim().toLowerCase().replace(/_/g, '-');
}

export function baseLangCode(code) {
  const norm = normalizeLangCode(code);
  if (!norm) return '';
  return norm.split('-')[0];
}

export function isSameLanguage(trackLangCode, targetLanguage) {
  const targetCode = LANG_CODES[targetLanguage] || targetLanguage || 'zh-CN';
  const trackBase = baseLangCode(trackLangCode);
  const targetBase = baseLangCode(targetCode);
  if (!trackBase || !targetBase) return false;
  return trackBase === targetBase;
}

export function hasHighCjkRatio(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  if (!clean) return false;
  const cjk = (clean.match(/[\u4e00-\u9fff]/g) || []).length;
  return cjk / clean.length >= 0.3;
}

function isAsrTrack(track) {
  return track?.kind === 'asr' || String(track?.vssId || '').startsWith('a.');
}

function scoreSourceTrack(track, preferredBase) {
  const base = baseLangCode(track.languageCode);
  let score = 0;
  if (preferredBase && base === preferredBase) score += 100;
  if (!isAsrTrack(track)) score += 30;
  if (base === 'en') score += 10;
  if (!track.isAutoTranslated) score += 5;
  return score;
}

// 从 YouTube 字幕轨列表中挑选最合适的原文字幕轨，并判断是否与目标语言相同（相同则跳过翻译）。
export function pickPreferredTrack(tracks, {
  targetLanguage = '简体中文',
  activeVssId = '',
  defaultTrackIndex = -1,
  title = ''
} = {}) {
  const list = Array.isArray(tracks) ? tracks.filter(t => t && typeof t.languageCode === 'string' && t.languageCode.trim()) : [];
  if (!list.length) return { track: null, skip: false, reason: 'no_tracks' };

  // 1. 若用户当前在播放器中明确选中了某条字幕轨，尊重用户选择。
  if (activeVssId) {
    const active = list.find(t => t.vssId === activeVssId);
    if (active) {
      if (isSameLanguage(active.languageCode, targetLanguage)) {
        return { track: active, skip: true, reason: 'same_language' };
      }
      return { track: active, skip: false, reason: 'active_track' };
    }
  }

  // 2. 推断视频原声语言：YouTube 仅会为原声语言生成 ASR 轨，因此 ASR 轨语言通常即视频原声语言。
  const asrTrack = list.find(isAsrTrack);
  const defaultTrack = (defaultTrackIndex >= 0 && defaultTrackIndex < list.length) ? list[defaultTrackIndex] : null;
  const spokenLang = asrTrack?.languageCode || defaultTrack?.languageCode || '';

  if (spokenLang && isSameLanguage(spokenLang, targetLanguage)) {
    const matching = list.find(t => isSameLanguage(t.languageCode, targetLanguage) && !isAsrTrack(t)) || asrTrack || defaultTrack;
    return { track: matching, skip: true, reason: 'same_language' };
  }

  const nonTarget = list.filter(t => !isSameLanguage(t.languageCode, targetLanguage));
  if (!nonTarget.length) {
    return { track: list[0], skip: true, reason: 'same_language' };
  }

  // 无 ASR 轨时，若标题明显为中文且存在中文人工轨，视为中文视频跳过翻译。
  const targetBase = baseLangCode(LANG_CODES[targetLanguage] || targetLanguage);
  if (!asrTrack && targetBase === 'zh' && hasHighCjkRatio(title)) {
    const zhManual = list.find(t => isSameLanguage(t.languageCode, targetLanguage) && !isAsrTrack(t));
    if (zhManual) return { track: zhManual, skip: true, reason: 'same_language' };
  }

  const preferredBase = baseLangCode(spokenLang);
  const best = [...nonTarget].sort((a, b) => scoreSourceTrack(b, preferredBase) - scoreSourceTrack(a, preferredBase))[0];
  return { track: best, skip: false, reason: 'selected' };
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const SPEAKER_MARKER_RE = /(?:^|\s)>>+\s*/g;

export function stripSpeakerMarkers(text) {
  return String(text || '')
    .replace(SPEAKER_MARKER_RE, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function cleanCueText(text) {
  return String(text || '')
    .replace(/\u200b/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function splitSpeakerCue(cue) {
  const raw = cleanCueText(cue.text);
  if (!raw) return [];
  if (!/>>+/.test(raw)) return [{ ...cue, text: raw }];

  const parts = raw.split(/\s*>>+\s*/);
  const leadingMarker = /^\s*>>+/.test(raw);
  const nonEmpty = parts.map(p => cleanCueText(p)).filter(Boolean);
  if (!nonEmpty.length) return [];
  if (nonEmpty.length === 1) {
    return [{ ...cue, text: nonEmpty[0], speakerBreak: leadingMarker || cue.speakerBreak }];
  }

  const totalChars = nonEmpty.reduce((s, p) => s + p.length, 0) || 1;
  const totalDur = Math.max(400, (cue.endMs - cue.startMs) || 2000);
  let cursor = cue.startMs;
  return nonEmpty.map((part, idx) => {
    const dur = idx === nonEmpty.length - 1
      ? Math.max(300, cue.endMs - cursor)
      : Math.max(300, Math.round(totalDur * (part.length / totalChars)));
    const startMs = cursor;
    const endMs = idx === nonEmpty.length - 1 ? Math.max(startMs + 300, cue.endMs) : startMs + dur;
    cursor = endMs;
    return {
      startMs,
      endMs,
      text: part,
      speakerBreak: idx > 0 || leadingMarker || Boolean(cue.speakerBreak)
    };
  });
}

function finalizeParsedCues(cues) {
  const valid = cues
    .filter(c => Number.isFinite(c.startMs) && c.text)
    .sort((a, b) => a.startMs - b.startMs);

  const result = [];
  for (let i = 0; i < valid.length; i++) {
    const cur = valid[i];
    const next = valid[i + 1];
    let endMs = cur.endMs;
    if (!Number.isFinite(endMs) || endMs <= cur.startMs) {
      endMs = next ? Math.min(cur.startMs + 5000, Math.max(cur.startMs + 800, next.startMs)) : cur.startMs + 3500;
    }
    const split = splitSpeakerCue({
      startMs: Math.max(0, Math.round(cur.startMs)),
      endMs: Math.round(endMs),
      text: cur.text,
      speakerBreak: Boolean(cur.speakerBreak)
    });
    for (const item of split) {
      if (result.length && result[result.length - 1].text === item.text && Math.abs(item.startMs - result[result.length - 1].startMs) < 300) {
        result[result.length - 1].endMs = Math.max(result[result.length - 1].endMs, item.endMs);
        continue;
      }
      result.push(item);
    }
  }
  return result;
}

const TERMINAL_PUNCT = /[.?!。？！…]["'”’)\]]*$/;
const SOFT_PUNCT = /[,;:，；：]["'”’)\]]*$/;
const CLAUSE_STARTERS = /^(and|but|so|because|which|that|when|while|if|then|or|however|although|though|since|unless|where|who)$/i;

function segmentTimedWords(words, {
  maxChars = 76,
  maxDurationMs = 4500,
  pauseGapMs = 550
} = {}) {
  if (!words.length) return [];
  const cues = [];
  let buf = [];
  let text = '';

  const flush = () => {
    if (!buf.length) return;
    const clean = cleanCueText(text);
    if (clean) {
      cues.push({
        startMs: Math.max(0, Math.round(buf[0].startMs)),
        endMs: Math.max(Math.round(buf[0].startMs) + 300, Math.round(buf[buf.length - 1].endMs)),
        text: clean,
        wordSynced: true,
        speakerBreak: Boolean(buf[0].speakerBreak)
      });
    }
    buf = [];
    text = '';
  };

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const prev = buf[buf.length - 1];
    if (prev) {
      const gap = word.startMs - prev.endMs;
      const nextText = joinCueTexts(text, word.text);
      const nextDur = Math.max(word.endMs, word.startMs + 250) - buf[0].startMs;
      const hitSpeaker = Boolean(word.speakerBreak);
      const hitPause = gap >= pauseGapMs && buf.length >= 2;
      const hitSoftBreak = SOFT_PUNCT.test(text) && (text.length >= 42 || (prev.endMs - buf[0].startMs) >= 2800);
      const hitClauseBreak = CLAUSE_STARTERS.test(word.text) && (text.length >= 48 || (prev.endMs - buf[0].startMs) >= 3200);
      const hitLimit = nextText.length > maxChars || nextDur > maxDurationMs;
      if (hitSpeaker || hitPause || hitSoftBreak || hitClauseBreak || hitLimit) {
        flush();
      }
    }

    buf.push(word);
    text = joinCueTexts(text, word.text);
    if (TERMINAL_PUNCT.test(word.text)) {
      flush();
    }
  }
  flush();

  // 收拢极短尾碎（1~2 词），但不跨说话人切换点合并。
  const polished = [];
  for (const cue of cues) {
    const prev = polished[polished.length - 1];
    const isTinyTail = cue.text.length <= 14 && cue.text.split(/\s+/).length <= 2;
    if (
      prev &&
      isTinyTail &&
      !cue.speakerBreak &&
      !TERMINAL_PUNCT.test(prev.text) &&
      cue.startMs - prev.endMs <= 350 &&
      prev.text.length + cue.text.length + 1 <= 92 &&
      cue.endMs - prev.startMs <= 5400
    ) {
      prev.text = joinCueTexts(prev.text, cue.text);
      prev.endMs = Math.max(prev.endMs, cue.endMs);
    } else {
      polished.push(cue);
    }
  }
  return polished;
}

function parseJson3(rawText) {
  const data = JSON.parse(rawText);
  if (!Array.isArray(data?.events)) return [];

  // 检测是否包含 YouTube 自动字幕的词级时间戳（tOffsetMs）。
  let timedSegCount = 0;
  for (const event of data.events) {
    if (!Array.isArray(event?.segs) || typeof event.tStartMs !== 'number') continue;
    for (const seg of event.segs) {
      if (typeof seg?.tOffsetMs === 'number' && seg.tOffsetMs > 0 && cleanCueText(seg.utf8)) {
        timedSegCount++;
        if (timedSegCount >= 5) break;
      }
    }
    if (timedSegCount >= 5) break;
  }

  if (timedSegCount >= 5) {
    const words = [];
    let pendingSpeakerBreak = false;
    for (let ei = 0; ei < data.events.length; ei++) {
      const event = data.events[ei];
      if (!Array.isArray(event?.segs) || typeof event.tStartMs !== 'number') continue;
      if (event.aAppend === 1 && !cleanCueText(event.segs.map(s => s?.utf8 || '').join(''))) continue;
      const eventEnd = typeof event.dDurationMs === 'number' && event.dDurationMs > 0
        ? event.tStartMs + event.dDurationMs
        : event.tStartMs + 3000;

      for (let si = 0; si < event.segs.length; si++) {
        const seg = event.segs[si];
        const rawToken = cleanCueText(seg?.utf8 || '');
        if (!rawToken) continue;
        const hasMarker = />>+/.test(rawToken);
        const token = stripSpeakerMarkers(rawToken);
        if (!token) {
          if (hasMarker) pendingSpeakerBreak = true;
          continue;
        }
        const startMs = event.tStartMs + (typeof seg.tOffsetMs === 'number' ? seg.tOffsetMs : 0);
        words.push({
          startMs,
          endMs: eventEnd,
          text: token,
          speakerBreak: pendingSpeakerBreak || hasMarker
        });
        pendingSpeakerBreak = false;
      }
    }

    words.sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < words.length; i++) {
      const next = words[i + 1];
      if (next && next.startMs > words[i].startMs) {
        words[i].endMs = Math.min(words[i].endMs, next.startMs);
      }
      // 单次发音不会持续超过 1.2 秒，防止静音间隔被错误拉长。
      words[i].endMs = Math.min(words[i].endMs, words[i].startMs + 1200);
      if (words[i].endMs <= words[i].startMs) words[i].endMs = words[i].startMs + 250;
    }
    return segmentTimedWords(words);
  }

  const cues = [];
  for (const event of data.events) {
    if (!Array.isArray(event?.segs) || typeof event.tStartMs !== 'number') continue;
    const text = cleanCueText(event.segs.map(seg => seg?.utf8 || '').join(''));
    if (!text) continue;
    const startMs = event.tStartMs;
    const endMs = typeof event.dDurationMs === 'number' && event.dDurationMs > 0
      ? startMs + event.dDurationMs
      : NaN;
    cues.push({ startMs, endMs, text });
  }
  return finalizeParsedCues(cues);
}

function parseXmlTimedText(rawText) {
  const cues = [];
  // srv3: <p t="1200" d="3400">...</p>
  const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let match;
  while ((match = pRegex.exec(rawText))) {
    const attrs = match[1];
    const tMatch = attrs.match(/\bt="(\d+)"/i);
    if (!tMatch) continue;
    const dMatch = attrs.match(/\bd="(\d+)"/i);
    const startMs = Number(tMatch[1]);
    const endMs = dMatch ? startMs + Number(dMatch[1]) : NaN;
    const text = cleanCueText(decodeXmlEntities(match[2].replace(/<[^>]+>/g, '')));
    if (text) cues.push({ startMs, endMs, text });
  }
  if (cues.length) return finalizeParsedCues(cues);

  // srv1/legacy: <text start="1.2" dur="3.4">...</text>
  const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  while ((match = textRegex.exec(rawText))) {
    const attrs = match[1];
    const startMatch = attrs.match(/\bstart="([\d.]+)"/i);
    if (!startMatch) continue;
    const durMatch = attrs.match(/\bdur="([\d.]+)"/i);
    const startMs = Math.round(Number(startMatch[1]) * 1000);
    const endMs = durMatch ? startMs + Math.round(Number(durMatch[1]) * 1000) : NaN;
    const text = cleanCueText(decodeXmlEntities(match[2].replace(/<[^>]+>/g, '')));
    if (text) cues.push({ startMs, endMs, text });
  }
  return finalizeParsedCues(cues);
}

function parseVttTime(str) {
  const parts = str.trim().split(':');
  if (parts.length < 2 || parts.length > 3) return NaN;
  const sec = Number(parts.pop().replace(',', '.'));
  const min = Number(parts.pop());
  const hour = parts.length ? Number(parts.pop()) : 0;
  if (![hour, min, sec].every(Number.isFinite)) return NaN;
  return Math.round(((hour * 60 + min) * 60 + sec) * 1000);
}

function parseVtt(rawText) {
  const blocks = String(rawText || '').split(/\r?\n\r?\n+/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const timeIdx = lines.findIndex(l => l.includes('-->'));
    if (timeIdx === -1) continue;
    const [rawStart, rawEnd] = lines[timeIdx].split('-->');
    const startMs = parseVttTime(rawStart);
    const endMs = parseVttTime((rawEnd || '').split(/\s+/)[0]);
    const text = cleanCueText(decodeXmlEntities(lines.slice(timeIdx + 1).join(' ').replace(/<[^>]+>/g, '')));
    if (Number.isFinite(startMs) && text) cues.push({ startMs, endMs, text });
  }
  return finalizeParsedCues(cues);
}

export function parseTimedText(rawText, format = 'auto') {
  const body = String(rawText || '').trim();
  if (!body) return [];
  if (format === 'json3' || (format === 'auto' && body.startsWith('{'))) {
    try {
      return parseJson3(body);
    } catch {
      return [];
    }
  }
  if (format === 'vtt' || (format === 'auto' && /^WEBVTT\b/i.test(body))) {
    return parseVtt(body);
  }
  if (format === 'xml' || body.startsWith('<')) {
    return parseXmlTimedText(body);
  }
  return [];
}

function joinCueTexts(a, b) {
  if (!a) return b;
  if (!b) return a;
  // 若后段是前段滚动累加的完整前缀，直接取更长的后段，避免 ASR 滚动重复。
  if (b.startsWith(a)) return b;
  if (a.endsWith(b)) return a;
  const needsSpace = /[A-Za-z0-9,.;:!?)]$/.test(a) && /^[A-Za-z0-9(["']/.test(b);
  return needsSpace ? `${a} ${b}` : `${a}${b}`;
}

// 音频优先断句：词级同步字幕保留精准边界；人工字幕仅轻度合并极短无停顿残片，保持严格贴合音频节奏。
export function mergeCues(rawCues, {
  maxChars = 78,
  maxDurationMs = 4600,
  pauseGapMs = 250
} = {}) {
  if (!Array.isArray(rawCues) || !rawCues.length) return [];
  const merged = [];
  for (const cue of rawCues) {
    const text = stripSpeakerMarkers(cleanCueText(cue.text));
    if (!text) continue;
    if (cue.wordSynced) {
      merged.push({
        startMs: cue.startMs,
        endMs: Math.max(cue.endMs, cue.startMs + 300),
        text
      });
      continue;
    }

    const prev = merged[merged.length - 1];
    const gap = prev ? cue.startMs - prev.endMs : Infinity;
    const nextText = prev ? joinCueTexts(prev.text, text) : text;
    const nextDuration = prev ? Math.max(prev.endMs, cue.endMs) - prev.startMs : 0;
    const shouldMerge = prev &&
      !cue.speakerBreak &&
      !TERMINAL_PUNCT.test(prev.text) &&
      gap <= pauseGapMs &&
      nextText.length <= maxChars &&
      nextDuration <= maxDurationMs;

    if (shouldMerge) {
      prev.text = nextText;
      prev.endMs = Math.max(prev.endMs, cue.endMs);
    } else {
      merged.push({
        startMs: cue.startMs,
        endMs: Math.max(cue.endMs, cue.startMs + 400),
        text
      });
    }
  }

  // 消除相邻句时间重叠，确保按当前播放时间二分定位时无闪烁。
  for (let i = 0; i < merged.length; i++) {
    if (i + 1 < merged.length && merged[i].endMs > merged[i + 1].startMs) {
      merged[i].endMs = Math.max(merged[i].startMs + 200, merged[i + 1].startMs);
    }
    merged[i].id = i + 1;
  }
  return merged;
}

const PROMO_LINE_RE = /^(https?:\/\/\S+|www\.\S+|(#\S+\s*)+|(subscribe|follow\s+(us|me)|patreon|twitter|instagram|facebook|discord|tiktok|linkedin|sponsor|business\s+inquiries)\b.*)$/i;

export function cleanDescription(text, maxChars = 800) {
  const lines = String(text || '').split(/\r?\n/);
  const kept = [];
  for (const raw of lines) {
    const line = raw.replace(/https?:\/\/\S+/gi, '').replace(/\s{2,}/g, ' ').trim();
    if (!line) continue;
    if (PROMO_LINE_RE.test(raw.trim())) continue;
    if (line.length < 3) continue;
    kept.push(line);
    if (kept.join('\n').length >= maxChars) break;
  }
  const joined = kept.join('\n').trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 1).trimEnd()}…`;
}

export function formatBatchInput(cues) {
  return cues.map(cue => `[${cue.id}] ${cue.text}`).join('\n');
}

export function buildBatches(cues, { maxItems = 15, maxChars = 1500 } = {}) {
  if (!Array.isArray(cues) || !cues.length) return [];
  const batches = [];
  let current = [];
  let charCount = 0;

  const flush = () => {
    if (!current.length) return;
    batches.push({
      index: batches.length,
      startMs: current[0].startMs,
      endMs: current[current.length - 1].endMs,
      cues: current,
      ids: current.map(c => c.id),
      text: formatBatchInput(current)
    });
    current = [];
    charCount = 0;
  };

  for (const cue of cues) {
    const lineLen = cue.text.length + String(cue.id).length + 4;
    if (current.length && (current.length >= maxItems || charCount + lineLen > maxChars)) {
      flush();
    }
    current.push(cue);
    charCount += lineLen;
  }
  flush();
  return batches;
}

const NUMBERED_LINE_RE = /^\s*(?:\[(\d+)\]|(\d+)[.)\]:：])\s*(.*)$/;

function stripBatchWrappers(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
    .replace(/^<think>[\s\S]*$/i, '')
    .replace(/^\s*```[a-z]*\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .replace(/^\s*<translate>\s*/i, '')
    .replace(/\s*<\/translate>\s*$/i, '');
}

// 严格逐行解析按编号流式返回的字幕译文：只接受带有效编号的行，绝不把无编号散落文本误拼进上一条。
export function parseStreamingBatch(rawText, expectedIds, { isFinal = false } = {}) {
  const expectedSet = new Set(expectedIds);
  const translations = new Map();
  const cleaned = stripBatchWrappers(rawText);
  if (!cleaned.trim()) {
    return { translations, missingIds: [...expectedIds] };
  }

  const rawLines = cleaned.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    const match = line.match(NUMBERED_LINE_RE);
    if (!match) continue;
    const id = Number(match[1] ?? match[2]);
    const content = match[3].trim();
    if (expectedSet.has(id) && content) {
      translations.set(id, content);
    }
  }

  // 单条独立重翻时兼容模型省略编号直接返回纯译文。
  if (isFinal && !translations.size && expectedIds.length === 1) {
    const fallback = cleaned.replace(/[\r\n]+/g, ' ').trim();
    if (fallback) translations.set(expectedIds[0], fallback);
  }

  const missingIds = expectedIds.filter(id => !translations.has(id));
  return { translations, missingIds };
}

// 检测疑似跨行错位/吞并的异常译文（如极短英文配一大段中文，或长句英文配一两个字），用于自动触发单条纠偏重翻。
export function findMisalignedIds(cues, translations) {
  const bad = [];
  for (const cue of cues) {
    const tr = translations.get(cue.id);
    if (!tr) continue;
    const src = cue.text.trim();
    const srcLen = src.length;
    const srcWords = src.split(/\s+/).filter(Boolean).length;
    const trLen = tr.trim().length;

    const tooLongShort = srcLen <= 20 && trLen >= Math.max(24, srcLen * 2.2);
    const tooLongMedium = srcLen > 20 && srcLen <= 40 && trLen >= Math.max(42, srcLen * 1.6);
    const tooLongLong = srcLen > 40 && trLen >= Math.max(75, srcLen * 1.6);
    const tooShort = (srcLen >= 35 && srcWords >= 6 && trLen <= 2) || (srcLen >= 55 && srcWords >= 9 && trLen <= 4);

    if (tooLongShort || tooLongMedium || tooLongLong || tooShort) {
      bad.push(cue.id);
    }
  }
  return bad;
}

// 从给定字幕索引向后切片，用于播放点首屏微批或大块预取批。
export function sliceCueBatch(cues, startIndex, doneSet, inflightSet, {
  maxItems = 24,
  maxChars = 2200,
  maxEndMs = Infinity
} = {}) {
  const picked = [];
  let charCount = 0;
  for (let i = Math.max(0, startIndex); i < cues.length; i++) {
    const cue = cues[i];
    if (cue.startMs > maxEndMs && picked.length > 0) break;
    if (doneSet.has(cue.id) || inflightSet.has(cue.id)) {
      if (picked.length > 0) break;
      continue;
    }
    const lineLen = cue.text.length + String(cue.id).length + 4;
    if (picked.length && (picked.length >= maxItems || charCount + lineLen > maxChars)) {
      break;
    }
    picked.push(cue);
    charCount += lineLen;
  }
  if (!picked.length) return null;
  return {
    startIndex: cues.indexOf(picked[0]),
    startMs: picked[0].startMs,
    endMs: picked[picked.length - 1].endMs,
    cues: picked,
    ids: picked.map(c => c.id),
    text: formatBatchInput(picked)
  };
}

// 二分查找给定播放时间（ms）对应的字幕索引。
export function findActiveCueIndex(cues, timeMs) {
  if (!Array.isArray(cues) || !cues.length || !Number.isFinite(timeMs)) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cue = cues[mid];
    if (timeMs < cue.startMs) {
      hi = mid - 1;
    } else if (timeMs >= cue.endMs) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

// 从 YouTube 直播原生字幕容器提取当前可见字幕文本（去重、清 >> 标记，最多保留最近 2 行防止滚动过长）。
export function extractLiveCaptionText(container) {
  if (!container) return '';
  const visualLines = container.querySelectorAll?.('.caption-visual-line');
  let lines = [];
  if (visualLines && visualLines.length) {
    lines = [...visualLines].map(lineEl => {
      const segs = lineEl.querySelectorAll?.('.ytp-caption-segment');
      const raw = segs && segs.length
        ? [...segs].map(s => s.textContent || '').join(' ')
        : (lineEl.textContent || '');
      return stripSpeakerMarkers(cleanCueText(raw));
    }).filter(Boolean);
  } else {
    const segs = container.querySelectorAll?.('.ytp-caption-segment');
    const raw = segs && segs.length
      ? [...segs].map(s => s.textContent || '').join(' ')
      : (container.textContent || '');
    const cleaned = stripSpeakerMarkers(cleanCueText(raw));
    if (cleaned) lines = [cleaned];
  }

  // 去掉连续完全重复的行，只保留最新的 2 行（直播滚屏标准视图）。
  const deduped = [];
  for (const line of lines) {
    if (deduped[deduped.length - 1] !== line) deduped.push(line);
  }
  const recent = deduped.slice(-2);
  let merged = '';
  for (const line of recent) merged = joinCueTexts(merged, line);
  return merged.trim();
}
