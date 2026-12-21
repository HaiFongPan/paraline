import { rememberTurn, historyMessages } from './conversation.js';
import { LANGUAGES, LANG_CODES, RTL_LANGUAGES } from './languages.js';
import {
  SUBTITLE_PREFS_DEFAULT,
  MIN_SUBTITLE_FONT_SIZE,
  MAX_SUBTITLE_FONT_SIZE,
  normalizeSubtitlePrefs,
  computeResponsiveFontSize,
  isYouTubeWatchUrl,
  extractVideoId,
  baseLangCode,
  isSameLanguage,
  hasHighCjkRatio,
  pickPreferredTrack,
  parseTimedText,
  mergeCues,
  cleanDescription,
  formatBatchInput,
  sliceCueBatch,
  parseStreamingBatch,
  findMisalignedIds,
  findActiveCueIndex,
  extractLiveCaptionText
} from './subtitle.js';

const CONCURRENCY = 6;
const EVENT_FROM_MAIN = 'paraline-yt:from-main';
const EVENT_TO_MAIN = 'paraline-yt:to-main';
const URGENT_BATCH_ITEMS = 5;
const URGENT_BATCH_CHARS = 450;
const URGENT_HORIZON_MS = 10000;
const PREFETCH_BATCH_ITEMS = 12;
const PREFETCH_BATCH_CHARS = 1200;
const PREFETCH_WINDOW_MS = 300000;
const SEEK_STALE_GAP_MS = 15000;
const MAX_VIDEO_CACHE = 6;
const HISTORY_EXCERPT_LINES = 4;
const LIVE_DEBOUNCE_MS = 360;
const LIVE_HIDE_DELAY_MS = 1500;
const MAX_LIVE_CACHE = 60;

function formatClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function normalizeTransport(transport) {
  if (typeof transport === 'function') {
    return {
      translateStream: (message, onDelta) => transport(message, onDelta),
      cancel: () => transport({ type: 'cancel' }).catch(() => {}),
      openOptions: () => transport({ type: 'openOptions' }).catch(() => {}),
      setLanguage: language => transport({ type: 'setLanguage', language }).catch(() => {}),
      getLanguage: () => Promise.resolve('简体中文'),
      getSubtitlePrefs: () => Promise.resolve({ ...SUBTITLE_PREFS_DEFAULT, language: '简体中文', youtubeAuto: false, configured: true }),
      setSubtitlePrefs: prefs => Promise.resolve({ ok: true, ...normalizeSubtitlePrefs(prefs) })
    };
  }
  return transport;
}

export class YouTubeSubtitleController {
  constructor(doc, transport, {
    concurrency = CONCURRENCY,
    timeoutMs = 30000,
    urgentBatchItems = URGENT_BATCH_ITEMS,
    prefetchBatchItems = PREFETCH_BATCH_ITEMS
  } = {}) {
    this.doc = doc;
    this.win = doc.defaultView;
    this.transport = normalizeTransport(transport);
    this.concurrency = concurrency;
    this.timeoutMs = timeoutMs;
    this.urgentBatchItems = urgentBatchItems;
    this.prefetchBatchItems = prefetchBatchItems;

    this.enabled = false;
    this.autoMode = false;
    this.generation = 0;
    this.jobSeq = 0;
    this.language = '简体中文';
    this.prefs = { ...SUBTITLE_PREFS_DEFAULT };
    this.status = '尚未开启双语字幕';

    this.videoId = '';
    this.isLive = false;
    this.meta = null;
    this.selectedTrack = null;
    this.cues = [];
    this.translations = new Map();
    this.doneIds = new Set();
    this.inflightIds = new Set();
    this.backoffIds = new Set();
    this.failedIds = new Set();
    this.repairIds = new Set();
    this.cueAttempts = new Map();
    this.activeRequests = new Map();
    this.backoffCount = 0;
    this.lastError = '';
    this.turns = [];
    this.videoCache = new Map();

    // 直播实时字幕状态。
    this.liveObserver = null;
    this.liveContainer = null;
    this.liveDebounceTimer = null;
    this.liveHideTimer = null;
    this.liveSourceText = '';
    this.liveLastSentText = '';
    this.liveDisplayTranslation = '';
    this.liveCommittedSource = '';
    this.liveCommittedTranslation = '';
    this.liveSeq = 0;
    this.liveAppliedSeq = 0;
    this.liveLastReqAt = 0;
    this.liveTranslatedCount = 0;
    this.liveSameLanguage = false;
    this.liveCache = new Map();

    this.timers = new Set();
    this.panelOpen = false;
    this.mountedPlayer = null;
    this.mountedVideo = null;
    this.controlButton = null;
    this.panelHost = null;
    this.overlayHost = null;
    this.hostStyle = null;
    this.playerObserver = null;
    this.playerResizeObserver = null;
    this.domObserver = null;
    this.effectiveFontSize = SUBTITLE_PREFS_DEFAULT.fontSize;
    this.lastActiveCueId = -1;
    this.lastRenderedKey = '';
    this.lastPumpAt = 0;
    this.destroyed = false;

    this._onMainEvent = event => this.handleMainEvent(event);
    this._onNavigate = () => void this.handleNavigation();
    this._onVideoTime = () => {
      this.renderCurrentCue();
      if (this.enabled && this.cues.length && Date.now() - this.lastPumpAt > 500) {
        this.pump();
      }
    };
    this._onVideoSeeked = () => this.handleSeek();
    this._onDocClick = event => {
      if (!this.panelOpen) return;
      const path = event.composedPath ? event.composedPath() : [event.target];
      if (path.includes(this.controlButton) || path.includes(this.panelHost)) return;
      this.setPanelOpen(false);
    };
    this._onDocKeyDown = event => {
      if (this.panelOpen && event.key === 'Escape') {
        this.setPanelOpen(false);
      }
    };
    this._onPlayerResize = () => {
      this.applyOverlayPrefs();
      this.syncPlayerClasses();
      this.updateUI();
    };

    this.doc.addEventListener(EVENT_FROM_MAIN, this._onMainEvent);
    this.win.addEventListener('yt-navigate-finish', this._onNavigate);
    this.win.addEventListener('popstate', this._onNavigate);
    this.win.addEventListener('resize', this._onPlayerResize, { passive: true });
    this.doc.addEventListener('fullscreenchange', this._onPlayerResize);
    this.doc.addEventListener('click', this._onDocClick, true);
    this.doc.addEventListener('keydown', this._onDocKeyDown, true);
  }

  state() {
    return {
      status: this.status,
      running: this.enabled,
      isLive: this.isLive,
      completed: this.isLive ? this.liveTranslatedCount : this.doneIds.size,
      total: this.isLive ? this.liveTranslatedCount : this.cues.length,
      active: this.activeRequests.size,
      failed: this.failedIds.size,
      language: this.language,
      showOriginal: this.prefs.showOriginal,
      fontSize: this.prefs.fontSize
    };
  }

  async loadPrefs() {
    try {
      const res = await this.transport.getSubtitlePrefs?.();
      if (res) {
        this.prefs = normalizeSubtitlePrefs(res);
        if (res.language && LANGUAGES.includes(res.language)) this.language = res.language;
        this.autoMode = Boolean(res.youtubeAuto);
        return res;
      }
    } catch {}
    try {
      const lang = await this.transport.getLanguage?.();
      if (lang && LANGUAGES.includes(lang)) this.language = lang;
    } catch {}
    return { ...this.prefs, language: this.language, youtubeAuto: this.autoMode, configured: true };
  }

  async maybeAutoStart() {
    if (this.destroyed) return;
    const info = await this.loadPrefs();
    if (this.destroyed) return;
    this.watchPlayerDom();
    if (!info?.youtubeAuto || !info?.configured) return;
    if (isYouTubeWatchUrl(this.win.location.href)) {
      await this.start();
    }
  }

  async toggle() {
    if (this.enabled) {
      this.stop(true);
      return this.state();
    }
    await this.start();
    return this.state();
  }

  async start() {
    if (this.destroyed) return;
    await this.loadPrefs();
    this.watchPlayerDom();
    this.attachToPlayer();

    if (!isYouTubeWatchUrl(this.win.location.href)) {
      this.status = '请打开 YouTube 视频播放页';
      this.updateUI();
      return;
    }

    const nextVideoId = extractVideoId(this.win.location.href);
    const run = ++this.generation;
    if (this.canceling) await this.canceling;
    if (run !== this.generation || this.destroyed) return;

    this.enabled = true;
    this.videoId = nextVideoId;
    this.applyNativeCaptionVisibility();

    // 命中同视频同语言缓存时直接恢复显示，无需重复请求。
    if (this.cues.length && this.selectedTrack && !isSameLanguage(this.selectedTrack.languageCode, this.language)) {
      this.retryFailedCues();
      this.renderCurrentCue(true);
      this.pump();
      this.updateUI();
      return;
    }

    this.status = '正在识别视频字幕…';
    this.updateUI();
    this.requestMetaFromMain();
  }

  abortInflight() {
    this.generation++;
    this.canceling = Promise.resolve(this.transport.cancel?.()).catch(() => {});
    this.inflightIds.clear();
    this.backoffIds.clear();
    this.repairIds.clear();
    this.activeRequests.clear();
    this.backoffCount = 0;
    for (const timer of this.timers) this.win.clearTimeout(timer);
    this.timers.clear();
    this.clearLiveTimers();
  }

  stop(keepControl = true) {
    this.enabled = false;
    this.stopLiveObserver();
    this.abortInflight();
    this.applyNativeCaptionVisibility();
    this.hideOverlay();
    this.status = '已关闭双语字幕';
    if (!keepControl) this.detachUI();
    this.updateUI();
  }

  restore() {
    this.stop(true);
    this.setPanelOpen(false);
    this.status = '已恢复原生字幕';
    this.updateUI();
  }

  destroy() {
    this.destroyed = true;
    this.stop(false);
    this.doc.removeEventListener(EVENT_FROM_MAIN, this._onMainEvent);
    this.win.removeEventListener('yt-navigate-finish', this._onNavigate);
    this.win.removeEventListener('popstate', this._onNavigate);
    this.win.removeEventListener('resize', this._onPlayerResize);
    this.doc.removeEventListener('fullscreenchange', this._onPlayerResize);
    this.doc.removeEventListener('click', this._onDocClick, true);
    this.doc.removeEventListener('keydown', this._onDocKeyDown, true);
    this.domObserver?.disconnect();
    this.domObserver = null;
  }

  async handleNavigation() {
    if (this.destroyed) return;
    const isWatch = isYouTubeWatchUrl(this.win.location.href);
    const nextVideoId = extractVideoId(this.win.location.href);

    if (!isWatch) {
      if (this.enabled) {
        this.abortInflight();
        this.hideOverlay();
        this.applyNativeCaptionVisibility();
      }
      this.videoId = '';
      this.resetVideoState();
      return;
    }

    this.attachToPlayer();
    if (nextVideoId === this.videoId && this.cues.length) {
      this.renderCurrentCue(true);
      return;
    }

    // 切换到新视频：中止旧视频翻译并清理当前轨道状态。
    this.abortInflight();
    this.videoId = nextVideoId;
    this.resetVideoState();
    this.hideOverlay();

    if (this.enabled || this.autoMode) {
      await this.start();
    } else {
      this.status = '尚未开启双语字幕';
      this.updateUI();
    }
  }

  resetVideoState() {
    this.stopLiveObserver();
    this.isLive = false;
    this.meta = null;
    this.selectedTrack = null;
    this.cues = [];
    this.translations = new Map();
    this.doneIds = new Set();
    this.inflightIds = new Set();
    this.backoffIds = new Set();
    this.failedIds = new Set();
    this.repairIds = new Set();
    this.cueAttempts = new Map();
    this.activeRequests = new Map();
    this.backoffCount = 0;
    this.lastError = '';
    this.turns = [];
    this.lastActiveCueId = -1;
    this.lastRenderedKey = '';
    this.liveSourceText = '';
    this.liveLastSentText = '';
    this.liveDisplayTranslation = '';
    this.liveCommittedSource = '';
    this.liveCommittedTranslation = '';
    this.liveSeq = 0;
    this.liveAppliedSeq = 0;
    this.liveLastReqAt = 0;
    this.liveTranslatedCount = 0;
    this.liveSameLanguage = false;
    this.liveCache.clear();
  }

  sendToMain(payload) {
    try {
      this.doc.dispatchEvent(new this.win.CustomEvent(EVENT_TO_MAIN, { detail: JSON.stringify(payload) }));
    } catch {}
  }

  requestMetaFromMain() {
    this.sendToMain({ type: 'get-meta' });
    const gen = this.generation;
    const timer = this.win.setTimeout(() => {
      this.timers.delete(timer);
      if (gen !== this.generation || !this.enabled || this.meta?.videoId === this.videoId) return;
      this.sendToMain({ type: 'get-meta' });
    }, 500);
    this.timers.add(timer);
  }

  handleMainEvent(event) {
    if (this.destroyed) return;
    let msg;
    try { msg = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail; } catch { return; }
    if (!msg || !msg.type) return;

    if (msg.type === 'meta') {
      this.handleMeta(msg);
    } else if (msg.type === 'timedtext') {
      this.handleTimedText(msg);
    } else if (msg.type === 'live-cc-state') {
      if (this.enabled && this.isLive && (!msg.videoId || msg.videoId === this.videoId) && !msg.available) {
        this.status = '当前直播未开启或不支持 CC 字幕';
        this.updateUI();
      }
    } else if (msg.type === 'track-error') {
      if (this.enabled && !this.isLive && (!msg.videoId || msg.videoId === this.videoId) && !this.cues.length) {
        this.status = msg.error || '未能获取字幕内容';
        this.updateUI();
      }
    }
  }

  handleMeta(msg) {
    if (!this.enabled) return;
    const currentId = extractVideoId(this.win.location.href);
    if (currentId && msg.videoId && msg.videoId !== currentId) return;

    const videoId = msg.videoId || currentId;
    this.videoId = videoId;
    this.meta = {
      videoId,
      isLive: Boolean(msg.isLive),
      title: msg.title || '',
      author: msg.author || '',
      description: cleanDescription(msg.description || '', 550),
      tracks: Array.isArray(msg.tracks) ? msg.tracks : [],
      defaultTrackIndex: typeof msg.defaultTrackIndex === 'number' ? msg.defaultTrackIndex : -1,
      activeTrack: msg.activeTrack || null
    };

    const picked = pickPreferredTrack(this.meta.tracks, {
      targetLanguage: this.language,
      activeVssId: this.meta.activeTrack?.vssId || '',
      defaultTrackIndex: this.meta.defaultTrackIndex,
      title: this.meta.title
    });

    // 直播模式：不依赖完整 timedtext 文件，直接监听实时 CC 字幕流并低延迟流式翻译。
    if (this.meta.isLive) {
      if (picked.track && picked.skip) {
        this.isLive = true;
        this.liveSameLanguage = true;
        this.stopLiveObserver();
        this.applyNativeCaptionVisibility();
        this.hideOverlay();
        this.status = `原字幕已是${this.language}，无需翻译`;
        this.updateUI();
        return;
      }
      this.startLiveMode(videoId);
      return;
    }

    this.isLive = false;
    this.stopLiveObserver();

    if (!picked.track) {
      this.selectedTrack = null;
      this.applyNativeCaptionVisibility();
      this.status = '当前视频暂无可用字幕轨';
      this.updateUI();
      return;
    }

    this.selectedTrack = picked.track;
    if (picked.skip) {
      this.cues = [];
      this.doneIds = new Set();
      this.inflightIds = new Set();
      this.failedIds = new Set();
      this.applyNativeCaptionVisibility();
      this.hideOverlay();
      this.status = `原字幕已是${this.language}，无需翻译`;
      this.updateUI();
      return;
    }

    const cacheKey = this.cacheKeyFor(videoId, picked.track);
    const cached = this.videoCache.get(cacheKey);
    if (cached) {
      this.cues = cached.cues;
      this.translations = cached.translations;
      this.doneIds = cached.doneIds;
      this.turns = cached.turns;
      this.inflightIds = new Set();
      this.backoffIds = new Set();
      this.failedIds = new Set();
      this.repairIds = new Set();
      this.cueAttempts = new Map();
      this.activeRequests = new Map();
      this.applyNativeCaptionVisibility();
      this.renderCurrentCue(true);
      this.pump();
      this.updateStatus();
      return;
    }

    this.status = `正在加载${picked.track.name || picked.track.languageCode}字幕…`;
    this.updateUI();
    this.sendToMain({ type: 'load-track', videoId, track: picked.track });
  }

  handleTimedText(msg) {
    if (!this.enabled || this.isLive) return;
    if (msg.tlang) return;
    const currentId = extractVideoId(this.win.location.href);
    if (currentId && msg.videoId && msg.videoId !== currentId) return;

    const trackLang = msg.lang || this.selectedTrack?.languageCode || '';
    if (trackLang && isSameLanguage(trackLang, this.language)) {
      this.applyNativeCaptionVisibility();
      this.hideOverlay();
      this.status = `原字幕已是${this.language}，无需翻译`;
      this.updateUI();
      return;
    }

    const track = this.selectedTrack || { languageCode: trackLang, kind: msg.kind || '', vssId: '' };
    const trackChanged = Boolean(this.selectedTrack && trackLang && this.selectedTrack.languageCode !== trackLang);
    if (trackChanged) {
      this.abortInflight();
      this.selectedTrack = { languageCode: trackLang, kind: msg.kind || '', vssId: '' };
    }

    const rawCues = parseTimedText(msg.rawText, msg.fmt || 'auto');
    if (!rawCues.length) {
      if (!this.cues.length) {
        this.status = '字幕内容为空';
        this.updateUI();
      }
      return;
    }

    const cacheKey = this.cacheKeyFor(msg.videoId || currentId, this.selectedTrack || track);
    if (this.videoCache.has(cacheKey) && this.cues.length && !trackChanged) return;

    this.cues = mergeCues(rawCues);
    this.translations = new Map();
    this.doneIds = new Set();
    this.inflightIds = new Set();
    this.backoffIds = new Set();
    this.failedIds = new Set();
    this.repairIds = new Set();
    this.cueAttempts = new Map();
    this.activeRequests = new Map();
    this.backoffCount = 0;
    this.lastError = '';
    this.turns = [];

    this.saveCache(cacheKey, {
      cues: this.cues,
      translations: this.translations,
      doneIds: this.doneIds,
      turns: this.turns
    });

    this.applyNativeCaptionVisibility();
    this.renderCurrentCue(true);
    this.pump();
    this.updateStatus();
  }

  cacheKeyFor(videoId, track) {
    return `${videoId}|${track?.languageCode || ''}|${track?.kind || ''}|${this.language}`;
  }

  saveCache(key, entry) {
    this.videoCache.delete(key);
    this.videoCache.set(key, entry);
    while (this.videoCache.size > MAX_VIDEO_CACHE) {
      const oldest = this.videoCache.keys().next().value;
      this.videoCache.delete(oldest);
    }
  }

  currentTimeMs() {
    const t = this.mountedVideo?.currentTime;
    return Number.isFinite(t) ? t * 1000 : 0;
  }

  // 定位当前正在播放的字幕索引，若落在空白停顿处则指向即将到来的下一句，避免回翻已播放旧句。
  findPlayheadIndex(nowMs) {
    if (!this.cues.length) return -1;
    const exact = findActiveCueIndex(this.cues, nowMs);
    if (exact !== -1) return exact;
    let lo = 0;
    let hi = this.cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.cues[mid].endMs <= nowMs) lo = mid + 1;
      else hi = mid;
    }
    return lo < this.cues.length ? lo : -1;
  }

  bufferedUntilMs(nowMs) {
    const startIdx = this.findPlayheadIndex(nowMs);
    if (startIdx === -1) return 0;
    let until = 0;
    for (let i = startIdx; i < this.cues.length; i++) {
      if (!this.doneIds.has(this.cues[i].id)) break;
      until = this.cues[i].endMs;
    }
    return until;
  }

  // 用户拖动进度条：若跳转目标尚未翻译且不在当前在途批次内，立即取消远离播放点的旧任务，秒级响应新位置。
  handleSeek() {
    this.renderCurrentCue(true);
    if (!this.enabled || !this.cues.length) return;
    const nowMs = this.currentTimeMs();
    const playIdx = this.findPlayheadIndex(nowMs);
    if (playIdx === -1) return;
    const targetCue = this.cues[playIdx];

    if (!this.doneIds.has(targetCue.id) && !this.inflightIds.has(targetCue.id)) {
      const hasStaleActive = [...this.activeRequests.values()].some(
        entry => entry.batch.endMs < nowMs - SEEK_STALE_GAP_MS || entry.batch.startMs > nowMs + SEEK_STALE_GAP_MS
      );
      if (hasStaleActive && this.activeRequests.size > 0) {
        this.abortInflight();
      }
    }
    this.pump();
  }

  findFirstPendingIndex(startIdx, maxStartMs) {
    for (let i = startIdx; i < this.cues.length; i++) {
      const cue = this.cues[i];
      if (cue.startMs > maxStartMs) break;
      if (
        !this.doneIds.has(cue.id) &&
        !this.inflightIds.has(cue.id) &&
        !this.backoffIds.has(cue.id) &&
        !this.failedIds.has(cue.id)
      ) {
        return i;
      }
    }
    return -1;
  }

  pump() {
    if (!this.enabled || !this.cues.length) return;
    this.lastPumpAt = Date.now();
    const nowMs = this.currentTimeMs();
    const playIdx = this.findPlayheadIndex(nowMs);
    if (playIdx === -1) {
      this.updateStatus();
      return;
    }

    const maxPrefetchStartMs = nowMs + PREFETCH_WINDOW_MS;
    const blocked = new Set([...this.doneIds, ...this.backoffIds, ...this.failedIds]);

    while (this.activeRequests.size < this.concurrency) {
      // 0. 若有疑似跨行错位的异常单句，优先逐条独立重翻，彻底消除跨行吞并。
      if (this.repairIds.size > 0) {
        const nextRepairId = [...this.repairIds].find(
          id => !this.doneIds.has(id) && !this.inflightIds.has(id) && !this.failedIds.has(id)
        );
        if (nextRepairId !== undefined) {
          this.repairIds.delete(nextRepairId);
          const cue = this.cues.find(c => c.id === nextRepairId);
          if (cue) {
            const singleBatch = {
              startIndex: this.cues.indexOf(cue),
              startMs: cue.startMs,
              endMs: cue.endMs,
              cues: [cue],
              ids: [cue.id],
              text: formatBatchInput([cue])
            };
            void this.dispatchBatch(singleBatch, { urgent: true, generation: this.generation });
            continue;
          }
        }
      }

      // 1. 优先保障当前播放点紧邻 10 秒内的首屏微批（4~5 句，极低首字延迟，绝不浪费时间翻旧句）。
      const urgentIdx = this.findFirstPendingIndex(playIdx, nowMs + URGENT_HORIZON_MS);
      if (urgentIdx !== -1) {
        const urgentBatch = sliceCueBatch(this.cues, urgentIdx, blocked, this.inflightIds, {
          maxItems: this.urgentBatchItems,
          maxChars: URGENT_BATCH_CHARS
        });
        if (urgentBatch) {
          void this.dispatchBatch(urgentBatch, { urgent: true, generation: this.generation });
          continue;
        }
      }

      // 2. 其余并发槽位全速预取未来 5 分钟的大批次（每批 ~24 句，5 路并发可超实时 10 倍以上）。
      const nextIdx = this.findFirstPendingIndex(playIdx, maxPrefetchStartMs);
      if (nextIdx === -1) break;
      const prefetchBatch = sliceCueBatch(this.cues, nextIdx, blocked, this.inflightIds, {
        maxItems: this.prefetchBatchItems,
        maxChars: PREFETCH_BATCH_CHARS,
        maxEndMs: maxPrefetchStartMs + 60000
      });
      if (!prefetchBatch) break;
      void this.dispatchBatch(prefetchBatch, { urgent: false, generation: this.generation });
    }

    this.updateStatus();
  }

  async dispatchBatch(batch, { urgent, generation, attempt = 1 }) {
    const jobId = `${this.videoId}:j${++this.jobSeq}`;
    for (const id of batch.ids) {
      this.backoffIds.delete(id);
      this.inflightIds.add(id);
      this.cueAttempts.set(id, (this.cueAttempts.get(id) || 0) + 1);
    }
    this.activeRequests.set(jobId, { batch, urgent, attempt });
    this.updateStatus();

    const payload = {
      mode: 'subtitle',
      id: jobId,
      title: this.meta?.title || '',
      author: this.meta?.author || '',
      description: this.meta?.description || '',
      html: batch.text
    };

    // 首屏微批最多带 1 轮极简历史以最小化 TTFT；常规预取批带最近 3 轮精简尾部语境保持术语连贯。
    const recentTurns = urgent ? this.turns.slice(-1) : this.turns.slice(-3);
    const history = historyMessages(recentTurns);

    try {
      const response = await this.requestStream(jobId, attempt, generation, payload, history, text => {
        if (generation !== this.generation || !this.enabled) return;
        const { translations } = parseStreamingBatch(text, batch.ids, { isFinal: false });
        let updated = false;
        for (const [id, tr] of translations) {
          if (this.translations.get(id) !== tr) {
            this.translations.set(id, tr);
            updated = true;
          }
        }
        if (updated) this.renderCurrentCue();
      });

      if (generation !== this.generation || !this.enabled) return;
      if (response?.error || typeof response?.html !== 'string') {
        const err = new Error(response?.error || '后台未响应');
        Object.assign(err, response);
        throw err;
      }

      const { translations, missingIds } = parseStreamingBatch(response.html, batch.ids, { isFinal: true });
      const misaligned = batch.ids.length > 1 ? new Set(findMisalignedIds(batch.cues, translations)) : new Set();

      for (const [id, tr] of translations) {
        if (misaligned.has(id) && (this.cueAttempts.get(id) || 0) < 2) {
          // 检测到疑似跨行错位/长度严重失衡：暂不采纳为最终结果，转入单条独立纠偏重翻。
          this.translations.delete(id);
          this.doneIds.delete(id);
          this.repairIds.add(id);
          continue;
        }
        this.translations.set(id, tr);
        this.doneIds.add(id);
      }

      if (!translations.size) {
        const err = new Error('FORMAT_ERROR · 译文格式无法解析');
        err.retryable = true;
        throw err;
      }

      // 仅保留本批末尾几句作为轻量多轮语境，避免历史无限膨胀拖慢 TTFT。
      const tailCues = batch.cues.filter(c => this.doneIds.has(c.id)).slice(-HISTORY_EXCERPT_LINES);
      if (tailCues.length) {
        const srcExcerpt = formatBatchInput(tailCues);
        const outExcerpt = tailCues.map(c => `[${c.id}] ${this.translations.get(c.id)}`).join('\n');
        this.turns = rememberTurn(this.turns, jobId, srcExcerpt, outExcerpt);
        const cached = this.videoCache.get(this.cacheKeyFor(this.videoId, this.selectedTrack));
        if (cached) cached.turns = this.turns;
      }

      // 偶发漏译个别行：最多允许补翻 2 次，避免异常字幕行死循环。
      if (missingIds.length) {
        for (const id of missingIds) {
          this.doneIds.delete(id);
          if ((this.cueAttempts.get(id) || 0) >= 3) this.failedIds.add(id);
          else this.repairIds.add(id);
        }
      }

      this.renderCurrentCue(true);
    } catch (error) {
      if (generation !== this.generation) return;
      this.lastError = error.message || 'UNKNOWN · 翻译失败';

      if (error.fatal) {
        for (const id of batch.ids) {
          if (!this.doneIds.has(id)) this.failedIds.add(id);
        }
        this.stop(true);
        this.status = error.message;
        this.updateUI();
        return;
      }

      const remainingCues = batch.cues.filter(c => !this.doneIds.has(c.id));
      if (remainingCues.length && error.retryable && attempt < 3) {
        this.backoffCount++;
        for (const c of remainingCues) this.backoffIds.add(c.id);
        const retryBatch = {
          ...batch,
          cues: remainingCues,
          ids: remainingCues.map(c => c.id),
          text: formatBatchInput(remainingCues)
        };
        const timer = this.win.setTimeout(() => {
          this.timers.delete(timer);
          this.backoffCount = Math.max(0, this.backoffCount - 1);
          if (generation !== this.generation || !this.enabled) return;
          void this.dispatchBatch(retryBatch, { urgent, generation, attempt: attempt + 1 });
        }, 1000 * 2 ** (attempt - 1));
        this.timers.add(timer);
      } else {
        for (const c of remainingCues) this.failedIds.add(c.id);
      }
    } finally {
      if (generation === this.generation) {
        this.activeRequests.delete(jobId);
        for (const id of batch.ids) this.inflightIds.delete(id);
        if (this.enabled) this.pump();
      }
    }
  }

  async requestStream(jobId, attempt, generation, payload, history, onDelta) {
    let timer;
    let settled = false;
    const armTimeout = reject => {
      this.win.clearTimeout(timer);
      timer = this.win.setTimeout(() => {
        if (settled) return;
        const err = new Error('TIMEOUT · 后台响应超时');
        err.retryable = true;
        reject(err);
      }, this.timeoutMs);
    };

    try {
      return await new Promise((resolve, reject) => {
        armTimeout(reject);
        Promise.resolve(this.transport.translateStream({
          type: 'translate',
          requestId: `${generation}-${jobId}-${attempt}`,
          payload,
          history
        }, text => {
          if (settled || generation !== this.generation) return;
          armTimeout(reject);
          onDelta(text);
        })).then(res => {
          settled = true;
          resolve(res);
        }, err => {
          settled = true;
          reject(err);
        });
      });
    } finally {
      settled = true;
      this.win.clearTimeout(timer);
    }
  }

  retryFailedCues() {
    for (const id of this.failedIds) this.cueAttempts.delete(id);
    this.failedIds.clear();
    this.lastError = '';
  }

  async updatePrefs(patch) {
    const next = normalizeSubtitlePrefs({ ...this.prefs, ...patch });
    this.prefs = next;
    this.applyOverlayPrefs();
    this.renderCurrentCue(true);
    this.updateUI();
    await this.transport.setSubtitlePrefs?.(next);
  }

  async changeLanguage(nextLang) {
    if (!nextLang || !LANGUAGES.includes(nextLang) || nextLang === this.language) return;
    this.language = nextLang;
    await this.transport.setLanguage?.(nextLang);
    if (!this.enabled) {
      this.updateUI();
      return;
    }
    this.abortInflight();
    this.resetVideoState();
    this.hideOverlay();
    await this.start();
  }

  // ===== 直播实时双语字幕模式（监听原生 CC DOM + 智能去抖 + 丝滑流式替换） =====

  clearLiveTimers() {
    if (this.liveDebounceTimer) {
      this.win.clearTimeout(this.liveDebounceTimer);
      this.liveDebounceTimer = null;
    }
    if (this.liveHideTimer) {
      this.win.clearTimeout(this.liveHideTimer);
      this.liveHideTimer = null;
    }
  }

  stopLiveObserver() {
    this.clearLiveTimers();
    this.liveObserver?.disconnect();
    this.liveObserver = null;
    this.liveContainer = null;
  }

  startLiveMode(videoId) {
    this.isLive = true;
    this.liveSameLanguage = false;
    this.cues = [];
    this.status = '直播模式 · 等待 CC 字幕…';
    this.updateUI();
    this.sendToMain({ type: 'ensure-live-cc', videoId });
    this.bindLiveObserver();
    this.onLiveCaptionChange();
  }

  bindLiveObserver() {
    if (!this.isLive || !this.enabled || !this.mountedPlayer) return;
    const container = this.mountedPlayer.querySelector('.ytp-caption-window-container') || this.mountedPlayer;
    if (this.liveObserver && this.liveContainer === container) return;
    this.liveObserver?.disconnect();
    this.liveContainer = container;
    this.liveObserver = new this.win.MutationObserver(() => {
      if (this.enabled && this.isLive) this.onLiveCaptionChange();
    });
    this.liveObserver.observe(container, { childList: true, subtree: true, characterData: true });
  }

  onLiveCaptionChange() {
    if (!this.enabled || !this.isLive || this.liveSameLanguage) return;
    const container = this.mountedPlayer?.querySelector('.ytp-caption-window-container');
    if (container && this.liveContainer !== container) {
      this.bindLiveObserver();
    }
    const text = extractLiveCaptionText(container);

    if (!text) {
      if (!this.liveHideTimer && this.liveSourceText) {
        this.liveHideTimer = this.win.setTimeout(() => {
          this.liveHideTimer = null;
          this.liveSourceText = '';
          this.hideOverlay();
        }, LIVE_HIDE_DELAY_MS);
      }
      return;
    }

    if (this.liveHideTimer) {
      this.win.clearTimeout(this.liveHideTimer);
      this.liveHideTimer = null;
    }

    if (text === this.liveSourceText) return;

    // 针对无 captionTracks 的内嵌 CEA-608 直播字幕，首次捕获文本时做一次同语言检测（如中文直播目标中文则不翻译）。
    const targetBase = baseLangCode(LANG_CODES[this.language] || this.language);
    if (!this.liveTranslatedCount && targetBase === 'zh' && text.length >= 8 && hasHighCjkRatio(text)) {
      this.liveSameLanguage = true;
      this.stopLiveObserver();
      this.applyNativeCaptionVisibility();
      this.hideOverlay();
      this.status = `原字幕已是${this.language}，无需翻译`;
      this.updateUI();
      return;
    }

    // 字幕滚屏切换到新句子时，将上一条已译结果写入精简多轮上下文，保持术语与人名连贯。
    if (this.liveCommittedSource && this.liveCommittedTranslation) {
      const prefix = this.liveCommittedSource.slice(0, Math.min(12, this.liveCommittedSource.length));
      if (prefix && !text.startsWith(prefix)) {
        this.turns = rememberTurn(
          this.turns,
          `live-ctx-${this.liveTranslatedCount}`,
          `[1] ${this.liveCommittedSource}`,
          `[1] ${this.liveCommittedTranslation}`
        );
        this.liveCommittedSource = '';
        this.liveCommittedTranslation = '';
      }
    }

    this.liveSourceText = text;
    this.applyNativeCaptionVisibility();

    const cached = this.liveCache.get(text);
    if (cached) {
      this.liveDisplayTranslation = cached;
      this.liveLastSentText = text;
      this.renderLiveOverlay(true);
      return;
    }

    this.renderLiveOverlay(true);

    if (this.liveDebounceTimer) {
      this.win.clearTimeout(this.liveDebounceTimer);
      this.liveDebounceTimer = null;
    }

    if (text === this.liveLastSentText || text.length < 3) return;

    const endsSentence = /[.?!。？！…]["'”’)\]]*$/.test(text);
    const prevPrefix = this.liveLastSentText.slice(0, Math.min(12, this.liveLastSentText.length));
    const isLineRollover = Boolean(prevPrefix) && !text.startsWith(prevPrefix);
    const grewEnough = (text.length - this.liveLastSentText.length >= 24) && (Date.now() - this.liveLastReqAt >= 550);

    const gen = this.generation;
    if (endsSentence || isLineRollover || grewEnough) {
      void this.translateLiveText(text, gen);
    } else {
      this.liveDebounceTimer = this.win.setTimeout(() => {
        this.liveDebounceTimer = null;
        if (gen !== this.generation || !this.enabled || !this.isLive) return;
        void this.translateLiveText(text, gen);
      }, LIVE_DEBOUNCE_MS);
    }
  }

  async translateLiveText(text, generation) {
    const seq = ++this.liveSeq;
    const jobId = `${this.videoId || 'live'}:l${seq}`;
    this.liveLastSentText = text;
    this.liveLastReqAt = Date.now();
    this.activeRequests.set(jobId, { live: true, seq });
    this.updateStatus();

    const payload = {
      mode: 'subtitle',
      id: jobId,
      title: this.meta?.title || '',
      author: this.meta?.author || '',
      description: this.meta?.description || '',
      html: `[1] ${text}`
    };
    const history = historyMessages(this.turns.slice(-2));

    const extractSingle = (raw, isFinal) => {
      const parsed = parseStreamingBatch(raw, [1], { isFinal });
      if (parsed.translations.has(1)) return parsed.translations.get(1);
      const plain = String(raw || '')
        .replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
        .replace(/^\s*(?:\[1\]|1[.)\]:：])\s*/, '')
        .replace(/[\r\n]+/g, ' ')
        .trim();
      return plain;
    };

    try {
      const response = await this.requestStream(jobId, 1, generation, payload, history, raw => {
        if (generation !== this.generation || !this.enabled || !this.isLive) return;
        if (seq < this.liveAppliedSeq) return;
        const partial = extractSingle(raw, false);
        if (partial) {
          this.liveAppliedSeq = seq;
          this.liveDisplayTranslation = partial;
          this.renderLiveOverlay();
        }
      });

      if (generation !== this.generation || !this.enabled || !this.isLive) return;
      if (response?.error || typeof response?.html !== 'string') {
        if (response?.fatal) {
          this.stop(true);
          this.status = response.error || '翻译失败';
          this.updateUI();
        }
        return;
      }

      const finalText = extractSingle(response.html, true);
      if (!finalText) return;

      this.liveCache.delete(text);
      this.liveCache.set(text, finalText);
      while (this.liveCache.size > MAX_LIVE_CACHE) {
        const oldest = this.liveCache.keys().next().value;
        this.liveCache.delete(oldest);
      }

      if (seq >= this.liveAppliedSeq) {
        this.liveAppliedSeq = seq;
        this.liveDisplayTranslation = finalText;
        this.liveCommittedSource = text;
        this.liveCommittedTranslation = finalText;
        this.liveTranslatedCount++;
        this.renderLiveOverlay(true);
      }
    } catch (error) {
      if (generation !== this.generation) return;
      if (error?.fatal) {
        this.stop(true);
        this.status = error.message;
        this.updateUI();
      }
    } finally {
      if (generation === this.generation) {
        this.activeRequests.delete(jobId);
        if (this.enabled && this.isLive) this.updateStatus();
      }
    }
  }

  renderLiveOverlay(force = false) {
    if (!this.enabled || !this.isLive || !this.overlayBox) {
      this.hideOverlay();
      return;
    }
    if (this.mountedPlayer?.classList.contains('ad-showing') || !this.liveSourceText) {
      this.hideOverlay();
      return;
    }

    const translated = this.liveDisplayTranslation;
    const renderKey = `live|${this.liveSourceText}|${translated}|${this.prefs.showOriginal}|${this.prefs.fontSize}`;
    if (!force && renderKey === this.lastRenderedKey) return;
    this.lastRenderedKey = renderKey;

    if (translated) {
      this.overlayTrans.className = 'trans';
      this.overlayTrans.textContent = translated;
      this.overlayTrans.hidden = false;
    } else {
      this.overlayTrans.className = 'trans pending';
      this.overlayTrans.textContent = '直播翻译中…';
      this.overlayTrans.hidden = false;
    }

    this.overlayOrig.textContent = this.liveSourceText;
    this.overlayOrig.hidden = !this.prefs.showOriginal;
    this.overlayBox.classList.add('visible');
  }

  // ===== 播放器 DOM 挂载、原生字幕隐藏与渲染 =====

  watchPlayerDom() {
    if (this.domObserver || !this.doc.body) return;
    this.attachToPlayer();
    this.domObserver = new this.win.MutationObserver(() => {
      if (this.destroyed) return;
      if (!this.mountedPlayer?.isConnected || !this.controlButton?.isConnected) {
        this.attachToPlayer();
      }
    });
    this.domObserver.observe(this.doc.body, { childList: true, subtree: true });
  }

  ensureHostStyle() {
    if (this.hostStyle?.isConnected) return;
    const style = this.doc.createElement('style');
    style.dataset.paralineYt = 'host-style';
    style.textContent = [
      '.paraline-yt-hide-native .ytp-caption-window-container{opacity:0!important;pointer-events:none!important;}',
      '.paraline-yt-btn{position:relative!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;vertical-align:top!important;}',
      '.paraline-yt-btn svg{width:24px;height:24px;pointer-events:none;}',
      '.paraline-yt-btn[data-active="true"]::after{content:"";position:absolute;left:50%;bottom:8px;transform:translateX(-50%);width:18px;height:2.5px;border-radius:2px;background:#7c86ff;}'
    ].join('');
    (this.doc.head || this.doc.documentElement).append(style);
    this.hostStyle = style;
  }

  attachToPlayer() {
    const player = this.doc.querySelector('.html5-video-player');
    if (!player) return;
    this.ensureHostStyle();

    if (this.mountedPlayer !== player) {
      this.playerObserver?.disconnect();
      this.playerResizeObserver?.disconnect();
      this.mountedPlayer = player;
      this.playerObserver = new this.win.MutationObserver(() => {
        this.syncPlayerClasses();
      });
      this.playerObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
      if (typeof this.win.ResizeObserver === 'function') {
        this.playerResizeObserver = new this.win.ResizeObserver(() => this._onPlayerResize());
        this.playerResizeObserver.observe(player);
      }
    }

    const video = player.querySelector('video');
    if (video && this.mountedVideo !== video) {
      this.detachVideoListeners();
      this.mountedVideo = video;
      video.addEventListener('timeupdate', this._onVideoTime);
      video.addEventListener('seeked', this._onVideoSeeked);
      video.addEventListener('play', this._onVideoTime);
      video.addEventListener('pause', this._onVideoTime);
    }

    this.ensureControlButton(player);
    this.ensureOverlay(player);
    this.ensurePanel(player);
    if (this.isLive && this.enabled) this.bindLiveObserver();
    this.applyNativeCaptionVisibility();
    this.syncPlayerClasses();
    this.updateUI();
  }

  detachVideoListeners() {
    if (!this.mountedVideo) return;
    this.mountedVideo.removeEventListener('timeupdate', this._onVideoTime);
    this.mountedVideo.removeEventListener('seeked', this._onVideoSeeked);
    this.mountedVideo.removeEventListener('play', this._onVideoTime);
    this.mountedVideo.removeEventListener('pause', this._onVideoTime);
    this.mountedVideo = null;
  }

  detachUI() {
    this.playerObserver?.disconnect();
    this.playerObserver = null;
    this.playerResizeObserver?.disconnect();
    this.playerResizeObserver = null;
    this.detachVideoListeners();
    this.mountedPlayer?.classList.remove('paraline-yt-hide-native');
    this.controlButton?.remove();
    this.panelHost?.remove();
    this.overlayHost?.remove();
    this.hostStyle?.remove();
    this.controlButton = null;
    this.panelHost = null;
    this.overlayHost = null;
    this.hostStyle = null;
    this.mountedPlayer = null;
  }

  ensureControlButton(player) {
    const rightControls = player.querySelector('.ytp-right-controls');
    if (!rightControls) return;
    if (this.controlButton && this.controlButton.isConnected && rightControls.contains(this.controlButton)) return;

    const btn = this.doc.createElement('button');
    btn.type = 'button';
    btn.className = 'ytp-button paraline-yt-btn';
    btn.dataset.paralineYt = 'control-btn';
    btn.title = 'Paraline 双语字幕设置';
    btn.setAttribute('aria-label', 'Paraline 双语字幕设置');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15" rx="2.6" stroke="currentColor" stroke-width="1.7"/><path d="M6.8 10.2h10.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M6.8 14.3h7.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" opacity=".78"/></svg>';
    btn.addEventListener('click', event => {
      event.stopPropagation();
      this.setPanelOpen(!this.panelOpen);
    });

    const ccBtn = rightControls.querySelector('.ytp-subtitles-button');
    if (ccBtn) ccBtn.after(btn);
    else rightControls.prepend(btn);
    this.controlButton = btn;
  }

  ensureOverlay(player) {
    if (this.overlayHost && this.overlayHost.isConnected && player.contains(this.overlayHost)) return;
    const host = this.doc.createElement('div');
    host.dataset.paralineYt = 'overlay';
    host.style.cssText = 'position:absolute;left:0;right:0;bottom:62px;z-index:59;pointer-events:none;display:flex;justify-content:center;padding:0 5%;transition:bottom 160ms ease;';

    const shadow = host.attachShadow({ mode: 'closed' });
    const css = this.doc.createElement('style');
    css.textContent = [
      ':host{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans CJK SC","Microsoft YaHei",system-ui,sans-serif;}',
      '.box{display:none;max-width:min(1360px,100%);padding:.32em .64em;border-radius:.32em;background:rgba(10,12,18,.78);backdrop-filter:blur(4px);text-align:center;text-shadow:0 1px 2px rgba(0,0,0,.85);box-shadow:0 2px 12px rgba(0,0,0,.28);font-size:var(--pl-font-size,22px);}',
      '.box.visible{display:inline-flex;flex-direction:column;align-items:center;gap:.18em;}',
      '.trans{color:#ffffff;font-size:1em;font-weight:550;line-height:1.36;letter-spacing:.01em;overflow-wrap:anywhere;}',
      '.trans.pending{color:rgba(220,226,242,.72);font-size:max(11px,.72em);font-weight:400;}',
      '.orig{color:rgba(232,238,248,.88);font-size:max(10px,.78em);font-weight:400;line-height:1.34;overflow-wrap:anywhere;}',
      '[hidden]{display:none!important;}'
    ].join('');

    const box = this.doc.createElement('div');
    box.className = 'box';
    const transEl = this.doc.createElement('div');
    transEl.className = 'trans';
    const origEl = this.doc.createElement('div');
    origEl.className = 'orig';
    box.append(transEl, origEl);
    shadow.append(css, box);
    player.append(host);

    this.overlayHost = host;
    this.overlayBox = box;
    this.overlayTrans = transEl;
    this.overlayOrig = origEl;
    this.applyOverlayPrefs();
  }

  ensurePanel(player) {
    if (this.panelHost && this.panelHost.isConnected && player.contains(this.panelHost)) return;
    const host = this.doc.createElement('div');
    host.dataset.paralineYt = 'panel';
    host.hidden = !this.panelOpen;
    host.style.cssText = 'position:absolute;right:14px;bottom:58px;z-index:72;';

    const stopBubble = event => event.stopPropagation();
    host.addEventListener('click', stopBubble);
    host.addEventListener('mousedown', stopBubble);
    host.addEventListener('keydown', event => {
      if (event.key === 'Escape') this.setPanelOpen(false);
      event.stopPropagation();
    });

    const shadow = host.attachShadow({ mode: 'closed' });
    const css = this.doc.createElement('style');
    css.textContent = [
      ':host{font:13px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;color-scheme:dark;}',
      '.card{width:288px;padding:12px 14px;border-radius:12px;background:rgba(20,23,32,.95);backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.12);color:#eef1f8;box-shadow:0 12px 32px rgba(0,0,0,.46);}',
      '.head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,.09);}',
      '.title{display:flex;align-items:center;gap:7px;font-weight:650;font-size:13px;color:#fff;}',
      '.dot{width:7px;height:7px;border-radius:50%;background:#7c86ff;flex-shrink:0;}',
      '.status{margin:9px 0 10px;font-size:11px;color:#a5b0c7;display:flex;align-items:center;justify-content:space-between;gap:8px;}',
      '.status-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 0;}',
      '.row-label{font-size:12px;color:#dce2ef;}',
      '.switch{position:relative;width:36px;height:20px;border-radius:999px;border:0;background:rgba(255,255,255,.2);cursor:pointer;padding:0;flex-shrink:0;transition:background 140ms ease;}',
      '.switch[aria-checked="true"]{background:#6366f1;}',
      '.switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform 140ms ease;}',
      '.switch[aria-checked="true"]::after{transform:translateX(16px);}',
      '.font-block{padding:7px 0;}',
      '.font-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;}',
      '.font-val{font-size:12px;color:#a5b0c7;font-variant-numeric:tabular-nums;}',
      '.font-controls{display:flex;align-items:center;gap:8px;}',
      '.step-btn{width:24px;height:24px;border-radius:6px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.07);color:#eef1f8;font:600 14px/1 system-ui;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0;}',
      '.step-btn:hover{background:rgba(255,255,255,.15);}',
      'input[type="range"]{flex:1;accent-color:#7c86ff;cursor:pointer;height:4px;}',
      'select{font:inherit;font-size:12px;color:#eef1f8;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);border-radius:7px;padding:4px 8px;cursor:pointer;outline:none;max-width:130px;}',
      'select option{background:#181b25;color:#eef1f8;}',
      '.foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;padding-top:9px;border-top:1px solid rgba(255,255,255,.09);}',
      '.link{border:0;background:none;color:#93a0ff;font:inherit;font-size:11px;padding:2px 4px;border-radius:5px;cursor:pointer;}',
      '.link:hover{background:rgba(124,134,255,.14);}',
      '.muted{color:#96a0b5;}',
      '[hidden]{display:none!important;}'
    ].join('');

    const card = this.doc.createElement('section');
    card.className = 'card';
    card.setAttribute('aria-label', 'Paraline 双语字幕设置');

    const head = this.doc.createElement('div');
    head.className = 'head';
    const title = this.doc.createElement('div');
    title.className = 'title';
    const dot = this.doc.createElement('i');
    dot.className = 'dot';
    title.append(dot, this.doc.createTextNode('Paraline 双语字幕'));

    const enableSwitch = this.doc.createElement('button');
    enableSwitch.type = 'button';
    enableSwitch.className = 'switch';
    enableSwitch.setAttribute('role', 'switch');
    enableSwitch.setAttribute('aria-label', '开启或关闭双语字幕');
    enableSwitch.addEventListener('click', () => void this.toggle());
    head.append(title, enableSwitch);

    const statusRow = this.doc.createElement('div');
    statusRow.className = 'status';
    const statusText = this.doc.createElement('span');
    statusText.className = 'status-text';
    statusText.setAttribute('role', 'status');
    const retryBtn = this.doc.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'link';
    retryBtn.textContent = '重试';
    retryBtn.hidden = true;
    retryBtn.addEventListener('click', () => {
      this.retryFailedCues();
      if (!this.enabled) void this.start();
      else this.pump();
    });
    statusRow.append(statusText, retryBtn);

    const origRow = this.doc.createElement('div');
    origRow.className = 'row';
    const origLabel = this.doc.createElement('span');
    origLabel.className = 'row-label';
    origLabel.textContent = '显示原语言（中上英下）';
    const origSwitch = this.doc.createElement('button');
    origSwitch.type = 'button';
    origSwitch.className = 'switch';
    origSwitch.setAttribute('role', 'switch');
    origSwitch.setAttribute('aria-label', '显示原语言');
    origSwitch.addEventListener('click', () => void this.updatePrefs({ showOriginal: !this.prefs.showOriginal }));
    origRow.append(origLabel, origSwitch);

    const fontBlock = this.doc.createElement('div');
    fontBlock.className = 'font-block';
    const fontHead = this.doc.createElement('div');
    fontHead.className = 'font-head';
    const fontLabel = this.doc.createElement('span');
    fontLabel.className = 'row-label';
    fontLabel.textContent = '字幕字体大小';
    const fontVal = this.doc.createElement('span');
    fontVal.className = 'font-val';
    fontHead.append(fontLabel, fontVal);

    const fontControls = this.doc.createElement('div');
    fontControls.className = 'font-controls';
    const decBtn = this.doc.createElement('button');
    decBtn.type = 'button';
    decBtn.className = 'step-btn';
    decBtn.textContent = '−';
    decBtn.setAttribute('aria-label', '减小字体');
    decBtn.addEventListener('click', () => void this.updatePrefs({ fontSize: this.prefs.fontSize - 2 }));

    const range = this.doc.createElement('input');
    range.type = 'range';
    range.min = String(MIN_SUBTITLE_FONT_SIZE);
    range.max = String(MAX_SUBTITLE_FONT_SIZE);
    range.step = '1';
    range.setAttribute('aria-label', '字幕字体大小');
    range.addEventListener('input', () => {
      this.prefs = normalizeSubtitlePrefs({ ...this.prefs, fontSize: Number(range.value) });
      this.applyOverlayPrefs();
      this.updateUI();
    });
    range.addEventListener('change', () => void this.updatePrefs({ fontSize: Number(range.value) }));

    const incBtn = this.doc.createElement('button');
    incBtn.type = 'button';
    incBtn.className = 'step-btn';
    incBtn.textContent = '+';
    incBtn.setAttribute('aria-label', '增大字体');
    incBtn.addEventListener('click', () => void this.updatePrefs({ fontSize: this.prefs.fontSize + 2 }));
    fontControls.append(decBtn, range, incBtn);
    fontBlock.append(fontHead, fontControls);

    // 原生 YouTube 字幕轨选择（CC 轨道列表）。
    const trackRow = this.doc.createElement('div');
    trackRow.className = 'row';
    trackRow.hidden = true;
    const trackLabel = this.doc.createElement('span');
    trackLabel.className = 'row-label';
    trackLabel.textContent = '原字幕轨 (CC)';
    const trackSelect = this.doc.createElement('select');
    trackSelect.setAttribute('aria-label', '原字幕轨');
    trackSelect.addEventListener('change', () => void this.changeSourceTrack(trackSelect.value));
    trackRow.append(trackLabel, trackSelect);

    const langRow = this.doc.createElement('div');
    langRow.className = 'row';
    const langLabel = this.doc.createElement('span');
    langLabel.className = 'row-label';
    langLabel.textContent = '目标语言';
    const langSelect = this.doc.createElement('select');
    langSelect.setAttribute('aria-label', '目标语言');
    for (const lang of LANGUAGES) {
      const opt = this.doc.createElement('option');
      opt.value = lang;
      opt.textContent = lang;
      langSelect.append(opt);
    }
    langSelect.addEventListener('change', () => void this.changeLanguage(langSelect.value));
    langRow.append(langLabel, langSelect);

    const foot = this.doc.createElement('div');
    foot.className = 'foot';
    const nativeCcBtn = this.doc.createElement('button');
    nativeCcBtn.type = 'button';
    nativeCcBtn.className = 'link muted';
    nativeCcBtn.textContent = '原生 CC 设置';
    nativeCcBtn.addEventListener('click', () => this.openNativeCaptionSettings());
    const optBtn = this.doc.createElement('button');
    optBtn.type = 'button';
    optBtn.className = 'link';
    optBtn.textContent = '扩展设置';
    optBtn.addEventListener('click', () => void this.transport.openOptions?.());
    foot.append(nativeCcBtn, optBtn);

    card.append(head, statusRow, origRow, fontBlock, trackRow, langRow, foot);
    shadow.append(css, card);
    player.append(host);

    this.panelHost = host;
    this.panelEls = { enableSwitch, statusText, retryBtn, origSwitch, fontVal, range, trackRow, trackSelect, langSelect, nativeCcBtn };
  }

  closeYouTubeSettingsMenu() {
    const player = this.mountedPlayer;
    if (!player) return;
    const settingsBtn = player.querySelector('.ytp-settings-button');
    const settingsMenu = player.querySelector('.ytp-settings-menu');
    const isExpanded = settingsBtn?.getAttribute('aria-expanded') === 'true';
    const isMenuVisible = Boolean(
      settingsMenu &&
      settingsMenu.style?.display !== 'none' &&
      !settingsMenu.hidden
    );
    if (settingsBtn && (isExpanded || isMenuVisible)) {
      settingsBtn.click();
    }
  }

  openNativeCaptionSettings() {
    this.setPanelOpen(false);
    const player = this.mountedPlayer;
    if (!player) return;
    const settingsBtn = player.querySelector('.ytp-settings-button');
    if (!settingsBtn) return;
    if (settingsBtn.getAttribute('aria-expanded') !== 'true') {
      settingsBtn.click();
    }
    // 尝试自动点进 YouTube 设置面板中的「字幕 / Subtitles/CC」子菜单。
    const timer = this.win.setTimeout(() => {
      this.timers.delete(timer);
      const items = [...player.querySelectorAll('.ytp-settings-menu .ytp-menuitem')];
      const ccItem = items.find(el => /字幕|subtitles|captions|\bcc\b/i.test(el.textContent || ''));
      if (ccItem) ccItem.click();
    }, 60);
    this.timers.add(timer);
  }

  async changeSourceTrack(trackKey) {
    const tracks = this.meta?.tracks || [];
    const nextTrack = tracks.find(t => (t.vssId || `${t.languageCode}:${t.kind || ''}`) === trackKey);
    if (!nextTrack) return;

    this.selectedTrack = nextTrack;
    if (isSameLanguage(nextTrack.languageCode, this.language)) {
      this.abortInflight();
      this.stopLiveObserver();
      this.cues = [];
      this.liveSameLanguage = this.isLive;
      this.applyNativeCaptionVisibility();
      this.hideOverlay();
      this.status = `原字幕已是${this.language}，无需翻译`;
      this.sendToMain({ type: 'load-track', videoId: this.videoId, track: nextTrack });
      this.updateUI();
      return;
    }

    if (this.isLive) {
      this.liveSameLanguage = false;
      this.liveSourceText = '';
      this.liveDisplayTranslation = '';
      this.liveLastSentText = '';
      this.sendToMain({ type: 'load-track', videoId: this.videoId, track: nextTrack });
      this.bindLiveObserver();
      this.updateStatus();
      return;
    }

    this.abortInflight();
    this.cues = [];
    this.translations = new Map();
    this.doneIds = new Set();
    this.failedIds = new Set();
    this.cueAttempts = new Map();
    this.turns = [];
    this.hideOverlay();
    this.status = `正在加载${nextTrack.name || nextTrack.languageCode}字幕…`;
    this.updateUI();
    this.sendToMain({ type: 'load-track', videoId: this.videoId, track: nextTrack });
  }

  setPanelOpen(open) {
    const next = Boolean(open);
    if (next) this.closeYouTubeSettingsMenu();
    this.panelOpen = next;
    if (this.panelHost) this.panelHost.hidden = !this.panelOpen;
    if (this.controlButton) this.controlButton.setAttribute('aria-expanded', String(this.panelOpen));
    if (this.panelOpen) this.updateUI();
  }

  measurePlayerSize() {
    if (!this.mountedPlayer) return { width: 0, height: 0 };
    const rect = this.mountedPlayer.getBoundingClientRect?.();
    const width = rect?.width || this.mountedPlayer.clientWidth || 0;
    const height = rect?.height || this.mountedPlayer.clientHeight || 0;
    return { width, height };
  }

  applyOverlayPrefs() {
    const size = this.measurePlayerSize();
    this.effectiveFontSize = computeResponsiveFontSize(this.prefs.fontSize, size);
    if (!this.overlayHost || !this.overlayTrans || !this.overlayOrig) return;
    this.overlayHost.style.setProperty('--pl-font-size', `${this.effectiveFontSize}px`);
    this.overlayTrans.lang = LANG_CODES[this.language] || '';
    this.overlayTrans.dir = RTL_LANGUAGES.has(this.language) ? 'rtl' : 'auto';
    this.overlayOrig.hidden = !this.prefs.showOriginal;
  }

  applyNativeCaptionVisibility() {
    if (!this.mountedPlayer) return;
    const hideNative = this.enabled && (
      this.cues.length > 0 ||
      (this.isLive && !this.liveSameLanguage && Boolean(this.liveSourceText))
    );
    this.mountedPlayer.classList.toggle('paraline-yt-hide-native', hideNative);
  }

  syncPlayerClasses() {
    if (!this.mountedPlayer || !this.overlayHost) return;
    const isAd = this.mountedPlayer.classList.contains('ad-showing');
    const autohide = this.mountedPlayer.classList.contains('ytp-autohide');
    const { height } = this.measurePlayerSize();
    const compact = height > 0 && height < 340;
    this.overlayHost.style.bottom = autohide
      ? (compact ? '12px' : '24px')
      : (compact ? '46px' : '62px');
    if (isAd) {
      this.hideOverlay();
    } else if (this.enabled) {
      this.renderCurrentCue(true);
    }
  }

  hideOverlay() {
    if (this.overlayBox) this.overlayBox.classList.remove('visible');
    this.lastRenderedKey = '';
  }

  renderCurrentCue(force = false) {
    if (this.isLive) {
      this.renderLiveOverlay(force);
      return;
    }
    if (!this.enabled || !this.cues.length || !this.overlayBox) {
      this.hideOverlay();
      return;
    }
    if (this.mountedPlayer?.classList.contains('ad-showing')) {
      this.hideOverlay();
      return;
    }

    const nowMs = this.currentTimeMs();
    const idx = findActiveCueIndex(this.cues, nowMs);
    if (idx === -1) {
      this.hideOverlay();
      this.lastActiveCueId = -1;
      return;
    }

    const cue = this.cues[idx];
    const translated = this.translations.get(cue.id) || '';
    const renderKey = `${cue.id}|${translated}|${this.prefs.showOriginal}|${this.prefs.fontSize}`;
    if (!force && renderKey === this.lastRenderedKey) return;
    this.lastRenderedKey = renderKey;
    this.lastActiveCueId = cue.id;

    // 中上英下：译文固定在上方，原语言在下方（可由用户开关控制隐藏）。
    if (translated) {
      this.overlayTrans.className = 'trans';
      this.overlayTrans.textContent = translated;
      this.overlayTrans.hidden = false;
    } else {
      this.overlayTrans.className = 'trans pending';
      this.overlayTrans.textContent = '翻译中…';
      this.overlayTrans.hidden = false;
    }

    this.overlayOrig.textContent = cue.text;
    this.overlayOrig.hidden = !this.prefs.showOriginal;
    this.overlayBox.classList.add('visible');
  }

  updateStatus() {
    if (!this.enabled) {
      this.status = '已关闭双语字幕';
    } else if (this.isLive) {
      if (this.liveSameLanguage) {
        this.status = `原字幕已是${this.language}，无需翻译`;
      } else if (this.liveTranslatedCount > 0) {
        this.status = `直播实时翻译 · 已译 ${this.liveTranslatedCount} 句`;
      } else if (this.activeRequests.size > 0) {
        this.status = '直播实时翻译中…';
      } else {
        this.status = '直播模式 · 等待 CC 字幕…';
      }
    } else if (this.cues.length) {
      const done = this.doneIds.size;
      const total = this.cues.length;
      const bufferedMs = this.bufferedUntilMs(this.currentTimeMs());
      const bufHint = bufferedMs > 0 ? ` · 缓冲至 ${formatClock(bufferedMs)}` : '';
      if (this.activeRequests.size > 0) this.status = `翻译中 · ${done}/${total} 句${bufHint}`;
      else if (this.failedIds.size > 0) this.status = `${this.failedIds.size} 句失败 · 可点击重试`;
      else if (this.backoffCount > 0) this.status = '接口繁忙，稍后自动重试';
      else if (done === total) this.status = `全部已译 · ${total} 句`;
      else this.status = `已译 ${done}/${total} 句${bufHint}`;
    }
    this.updateUI();
  }

  updateUI() {
    const activeDisplay = this.enabled && (this.cues.length > 0 || (this.isLive && !this.liveSameLanguage));
    if (this.controlButton) {
      this.controlButton.dataset.active = String(activeDisplay);
      this.controlButton.title = `Paraline 双语字幕 · ${this.status}`;
    }
    if (!this.panelEls) return;
    this.panelEls.enableSwitch.setAttribute('aria-checked', String(this.enabled));
    this.panelEls.statusText.textContent = this.status;
    this.panelEls.statusText.title = this.status;
    this.panelEls.retryBtn.hidden = this.failedIds.size === 0;
    this.panelEls.retryBtn.title = this.lastError || '';
    this.panelEls.origSwitch.setAttribute('aria-checked', String(this.prefs.showOriginal));
    const shownPx = Math.round(this.effectiveFontSize || this.prefs.fontSize);
    this.panelEls.fontVal.textContent = shownPx !== this.prefs.fontSize
      ? `${this.prefs.fontSize}px（当前 ${shownPx}px）`
      : `${this.prefs.fontSize}px`;
    this.panelEls.range.value = String(this.prefs.fontSize);
    this.panelEls.langSelect.value = this.language;

    // 同步 YouTube 原生字幕轨下拉列表。
    const tracks = this.meta?.tracks || [];
    if (this.panelEls.trackRow && this.panelEls.trackSelect) {
      this.panelEls.trackRow.hidden = tracks.length === 0;
      const trackSig = tracks.map(t => `${t.vssId || t.languageCode}:${t.name}`).join('|');
      if (this.panelEls.trackSelect.dataset.sig !== trackSig) {
        this.panelEls.trackSelect.dataset.sig = trackSig;
        this.panelEls.trackSelect.replaceChildren();
        for (const t of tracks) {
          const opt = this.doc.createElement('option');
          opt.value = t.vssId || `${t.languageCode}:${t.kind || ''}`;
          opt.textContent = t.name || t.languageCode;
          this.panelEls.trackSelect.append(opt);
        }
      }
      if (this.selectedTrack) {
        this.panelEls.trackSelect.value = this.selectedTrack.vssId || `${this.selectedTrack.languageCode}:${this.selectedTrack.kind || ''}`;
      }
    }
  }
}
