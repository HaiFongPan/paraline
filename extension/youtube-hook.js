(() => {
  if (globalThis.__paralineYtHookInstalled) return;
  globalThis.__paralineYtHookInstalled = true;

  const EVENT_FROM_MAIN = 'paraline-yt:from-main';
  const EVENT_TO_MAIN = 'paraline-yt:to-main';
  const MAX_CACHE = 16;
  const captured = new Map();

  function emit(payload) {
    try {
      document.dispatchEvent(new CustomEvent(EVENT_FROM_MAIN, { detail: JSON.stringify(payload) }));
    } catch {}
  }

  function parseTimedTextUrl(rawUrl) {
    try {
      const url = new URL(rawUrl, location.href);
      if (!url.pathname.includes('/api/timedtext')) return null;
      return {
        href: url.href,
        videoId: url.searchParams.get('v') || '',
        lang: url.searchParams.get('lang') || '',
        tlang: url.searchParams.get('tlang') || '',
        kind: url.searchParams.get('kind') || '',
        fmt: url.searchParams.get('fmt') || 'auto'
      };
    } catch {
      return null;
    }
  }

  function cacheAndEmit(info, bodyText) {
    if (!info || !bodyText || !bodyText.trim()) return;
    const videoId = info.videoId || currentVideoId();
    const record = {
      type: 'timedtext',
      videoId,
      lang: info.lang,
      tlang: info.tlang,
      kind: info.kind,
      fmt: info.fmt,
      rawText: bodyText,
      capturedAt: Date.now()
    };
    const key = `${videoId}|${info.lang}|${info.kind}|${info.tlang}`;
    captured.delete(key);
    captured.set(key, record);
    while (captured.size > MAX_CACHE) {
      const oldest = captured.keys().next().value;
      captured.delete(oldest);
    }
    emit(record);
  }

  function currentVideoId() {
    try {
      const parsed = new URL(location.href);
      const fromQuery = parsed.searchParams.get('v');
      if (fromQuery) return fromQuery;
      const liveMatch = parsed.pathname.match(/^\/live\/([A-Za-z0-9_-]{6,})/);
      return liveMatch ? liveMatch[1] : '';
    } catch {
      return '';
    }
  }

  // 1. 拦截 fetch 中的 /api/timedtext 响应（带 YouTube 原生 pot 签名）。
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function paralineFetch(input, init) {
      const url = typeof input === 'string' ? input : input?.url;
      const info = url ? parseTimedTextUrl(url) : null;
      const promise = originalFetch.apply(this, arguments);
      if (info) {
        promise.then(response => {
          if (!response?.ok) return;
          response.clone().text().then(text => cacheAndEmit(info, text)).catch(() => {});
        }).catch(() => {});
      }
      return promise;
    };
  }

  // 2. 拦截 XMLHttpRequest 中的 /api/timedtext 响应。
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function paralineXhrOpen(method, url) {
    this.__paralineTimedTextInfo = typeof url === 'string' ? parseTimedTextUrl(url) : null;
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function paralineXhrSend() {
    const info = this.__paralineTimedTextInfo;
    if (info) {
      this.addEventListener('load', () => {
        try {
          if (this.status >= 200 && this.status < 300 && typeof this.responseText === 'string') {
            cacheAndEmit(info, this.responseText);
          }
        } catch {}
      }, { once: true });
    }
    return origSend.apply(this, arguments);
  };

  function getPlayer() {
    return document.getElementById('movie_player') || document.querySelector('.html5-video-player');
  }

  function extractPlayerResponse() {
    const player = getPlayer();
    const vid = currentVideoId();
    try {
      const resp = player?.getPlayerResponse?.();
      if (resp && (!vid || resp?.videoDetails?.videoId === vid)) return resp;
    } catch {}
    try {
      const init = window.ytInitialPlayerResponse;
      if (init && (!vid || init?.videoDetails?.videoId === vid)) return init;
    } catch {}
    try {
      const resp = player?.getPlayerResponse?.();
      if (resp) return resp;
    } catch {}
    return window.ytInitialPlayerResponse || null;
  }

  function collectMeta() {
    const resp = extractPlayerResponse();
    const player = getPlayer();
    const details = resp?.videoDetails || {};
    const renderer = resp?.captions?.playerCaptionsTracklistRenderer || {};
    const rawTracks = Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [];
    const tracks = rawTracks.map(t => ({
      baseUrl: t.baseUrl || '',
      languageCode: t.languageCode || '',
      vssId: t.vssId || '',
      kind: t.kind || '',
      name: t.name?.simpleText || t.name?.runs?.map(r => r.text).join('') || t.languageCode || '',
      isTranslatable: Boolean(t.isTranslatable)
    }));

    const defaultTrackIndex = Array.isArray(renderer.audioTracks) && typeof renderer.audioTracks[0]?.defaultCaptionTrackIndex === 'number'
      ? renderer.audioTracks[0].defaultCaptionTrackIndex
      : -1;

    let activeTrack = null;
    try {
      const current = player?.getOption?.('captions', 'track');
      if (current && current.languageCode) {
        activeTrack = {
          languageCode: current.languageCode || '',
          vssId: current.vss_id || current.vssId || '',
          kind: current.kind || ''
        };
      }
    } catch {}

    const videoId = details.videoId || currentVideoId();
    const isLive = Boolean(
      details.isLive ||
      resp?.microformat?.playerMicroformatRenderer?.liveBroadcastDetails?.isLiveNow ||
      player?.querySelector?.('.ytp-live')
    );
    const cachedList = [...captured.values()].filter(item => item.videoId === videoId && !item.tlang);

    return {
      type: 'meta',
      videoId,
      isLive,
      title: details.title || document.title.replace(/\s*-\s*YouTube\s*$/i, '').trim(),
      author: details.author || '',
      description: details.shortDescription || '',
      tracks,
      defaultTrackIndex,
      activeTrack,
      cachedCount: cachedList.length
    };
  }

  function emitCachedForTrack(videoId, track) {
    const exactKey = `${videoId}|${track.languageCode}|${track.kind || ''}|`;
    const exact = captured.get(exactKey);
    if (exact) {
      emit(exact);
      return true;
    }
    for (const item of captured.values()) {
      if (item.videoId === videoId && !item.tlang && item.lang === track.languageCode) {
        emit(item);
        return true;
      }
    }
    return false;
  }

  // 若用户在点击扩展前已开启 CC，播放器刚刚发出的带 pot 签名的 timedtext URL 仍在 PerformanceResourceTiming 中，可直接复用。
  async function fetchFromPerformanceHistory(videoId, track) {
    if (typeof performance?.getEntriesByType !== 'function') return false;
    try {
      const entries = performance.getEntriesByType('resource')
        .map(e => parseTimedTextUrl(e?.name))
        .filter(info => info && (!videoId || info.videoId === videoId) && !info.tlang);
      if (!entries.length) return false;

      const exact = [...entries].reverse().find(
        info => info.lang === track.languageCode && (!track.kind || info.kind === track.kind)
      );
      const langMatch = exact || [...entries].reverse().find(info => info.lang === track.languageCode);
      const chosen = langMatch || entries[entries.length - 1];
      if (!chosen) return false;

      const response = await originalFetch(chosen.href, { credentials: 'include' });
      if (!response.ok) return false;
      const text = await response.text();
      if (!text || !text.trim()) return false;
      cacheAndEmit(chosen, text);
      return true;
    } catch {
      return false;
    }
  }

  async function loadTrack(detail) {
    const videoId = detail?.videoId || currentVideoId();
    const track = detail?.track;
    if (!track || !track.languageCode) return;

    // 1. 已有拦截缓存直接复用，零重复请求。
    if (emitCachedForTrack(videoId, track)) return;

    // 2. 之前已开 CC 时，直接从浏览器资源计时记录复用带 pot 签名的真实请求 URL，免去重新切换 CC。
    if (await fetchFromPerformanceHistory(videoId, track)) return;

    const player = getPlayer();
    let triggeredByPlayer = false;
    const option = { languageCode: track.languageCode };
    if (track.vssId) option.vss_id = track.vssId;
    if (track.kind) option.kind = track.kind;

    try {
      if (player) {
        player.loadModule?.('captions');
        const ccBtn = player.querySelector?.('.ytp-subtitles-button');
        const ccAlreadyOn = ccBtn?.getAttribute('aria-pressed') === 'true';

        if (ccAlreadyOn) {
          // 原生 CC 已开启但未命中资源历史：先清空再重设轨道，强制播放器发起一次新的带 pot 请求。
          try { player.setOption?.('captions', 'track', {}); } catch {}
          setTimeout(() => {
            try { player.setOption?.('captions', 'track', option); } catch {}
          }, 60);
        } else {
          player.setOption?.('captions', 'track', option);
          if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'false') {
            ccBtn.click();
            setTimeout(() => {
              try { player.setOption?.('captions', 'track', option); } catch {}
            }, 120);
          }
        }
        triggeredByPlayer = true;
      }
    } catch {}

    // 3. 若 300ms 仍未捕获，尝试直接请求 baseUrl；若仍空且 CC 本就开着，自动轻切一次 CC 按钮触发刷新。
    setTimeout(async () => {
      if (emitCachedForTrack(videoId, track)) return;
      if (await fetchFromPerformanceHistory(videoId, track)) return;

      if (track.baseUrl) {
        try {
          const target = new URL(track.baseUrl, location.href);
          if (!target.searchParams.has('fmt')) target.searchParams.set('fmt', 'json3');
          const response = await originalFetch(target.href, { credentials: 'include' });
          if (response.ok) {
            const text = await response.text();
            if (text && text.trim()) {
              cacheAndEmit({
                href: target.href,
                videoId,
                lang: track.languageCode,
                tlang: '',
                kind: track.kind || '',
                fmt: target.searchParams.get('fmt') || 'json3'
              }, text);
              return;
            }
          }
        } catch {}
      }

      // 终极兜底：若 CC 原本就开着且 setOption 未触发网络请求，自动关开一次 CC 按钮。
      const ccBtn = player?.querySelector?.('.ytp-subtitles-button');
      if (ccBtn && ccBtn.getAttribute('aria-pressed') === 'true') {
        ccBtn.click();
        setTimeout(() => {
          if (ccBtn.getAttribute('aria-pressed') === 'false') ccBtn.click();
          setTimeout(() => {
            try { player?.setOption?.('captions', 'track', option); } catch {}
            setTimeout(() => {
              if (!emitCachedForTrack(videoId, track)) {
                emit({ type: 'track-error', videoId, error: '未能捕获字幕内容，请尝试点击播放器 CC 字幕按钮后重试' });
              }
            }, 500);
          }, 120);
        }, 80);
        return;
      }

      if (!triggeredByPlayer || !emitCachedForTrack(videoId, track)) {
        emit({ type: 'track-error', videoId, error: '未能捕获字幕内容，请尝试点击播放器 CC 字幕按钮后重试' });
      }
    }, 300);
  }

  function ensureLiveCaptions(detail) {
    const videoId = detail?.videoId || currentVideoId();
    const player = getPlayer();
    const ccBtn = player?.querySelector?.('.ytp-subtitles-button');
    const hidden = !ccBtn || ccBtn.disabled || ccBtn.style?.display === 'none' || ccBtn.getAttribute('aria-disabled') === 'true';
    try {
      player?.loadModule?.('captions');
      if (ccBtn && !hidden && ccBtn.getAttribute('aria-pressed') === 'false') {
        ccBtn.click();
      }
    } catch {}
    emit({
      type: 'live-cc-state',
      videoId,
      available: !hidden,
      active: ccBtn?.getAttribute('aria-pressed') === 'true'
    });
  }

  document.addEventListener(EVENT_TO_MAIN, event => {
    let msg;
    try { msg = JSON.parse(event.detail); } catch { return; }
    if (msg?.type === 'get-meta') {
      emit(collectMeta());
    } else if (msg?.type === 'load-track') {
      void loadTrack(msg);
    } else if (msg?.type === 'ensure-live-cc') {
      ensureLiveCaptions(msg);
    }
  });
})();
