(() => {
  if (globalThis.quietTranslateLoaded) return;
  globalThis.quietTranslateLoaded = true;

  const EPOCH_ATTR = 'quietTranslateEpoch';
  const SUPERSEDE_EVENT = 'quiet-translate:supersede';
  const epoch = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const isInvalidated = err => /Extension context invalidated/i.test(String(err?.message || err || ''));
  const isRuntimeAlive = () => {
    try { return Boolean(chrome.runtime?.id); } catch { return false; }
  };

  function createPortTransport() {
    let port = null;
    const inflight = new Map();

    const failAll = (message, extra = {}) => {
      for (const [id, entry] of inflight) {
        inflight.delete(id);
        entry.resolve({ error: message, ...extra });
      }
    };

    const invalidatedResult = () => ({
      error: '扩展已更新或重新加载，请刷新页面后再试',
      retryable: false,
      fatal: true
    });

    const ensurePort = () => {
      if (!isRuntimeAlive()) throw new Error('Extension context invalidated.');
      if (port) return port;
      port = chrome.runtime.connect({ name: 'quiet-translate-stream' });
      port.onMessage.addListener(msg => {
        const entry = inflight.get(msg.requestId);
        if (!entry) return;
        if (msg.type === 'delta') {
          entry.onDelta?.(msg.text);
        } else if (msg.type === 'done') {
          inflight.delete(msg.requestId);
          entry.resolve({ html: msg.html, language: msg.language });
        } else if (msg.type === 'error') {
          inflight.delete(msg.requestId);
          entry.resolve({ error: msg.error, retryable: msg.retryable, fatal: msg.fatal });
        }
      });
      port.onDisconnect.addListener(() => {
        port = null;
        if (!isRuntimeAlive()) {
          failAll('扩展已更新或重新加载，请刷新页面后再试', { retryable: false, fatal: true });
        } else {
          failAll('NETWORK · 后台连接已断开', { retryable: true });
        }
      });
      return port;
    };

    return {
      translateStream(message, onDelta) {
        return new Promise(resolve => {
          try {
            const p = ensurePort();
            inflight.set(message.requestId, { resolve, onDelta });
            p.postMessage(message);
          } catch (error) {
            inflight.delete(message.requestId);
            if (isInvalidated(error) || !isRuntimeAlive()) {
              resolve(invalidatedResult());
            } else {
              resolve({ error: error.message || '后台连接失败', retryable: true });
            }
          }
        });
      },
      async cancel() {
        failAll('TIMEOUT · 已取消', { retryable: true });
        if (!isRuntimeAlive()) return;
        if (port) {
          try { port.postMessage({ type: 'cancel' }); } catch {}
        }
        try { await chrome.runtime.sendMessage({ type: 'cancel' }); } catch {}
      },
      openOptions() {
        if (!isRuntimeAlive()) return Promise.resolve();
        return chrome.runtime.sendMessage({ type: 'openOptions' }).catch(() => {});
      },
      setLanguage(language) {
        if (!isRuntimeAlive()) return Promise.resolve();
        return chrome.runtime.sendMessage({ type: 'setLanguage', language }).catch(() => {});
      },
      async getLanguage() {
        if (!isRuntimeAlive()) return '简体中文';
        const res = await chrome.runtime.sendMessage({ type: 'getLanguage' }).catch(() => null);
        return res?.language || '简体中文';
      },
      async getSubtitlePrefs() {
        if (!isRuntimeAlive()) return { showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: false };
        const res = await chrome.runtime.sendMessage({ type: 'getSubtitlePrefs' }).catch(() => null);
        return res || { showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: false };
      },
      async setSubtitlePrefs(prefs) {
        if (!isRuntimeAlive()) return null;
        return chrome.runtime.sendMessage({ type: 'setSubtitlePrefs', prefs }).catch(() => null);
      }
    };
  }

  // 通知页面上可能残留的旧扩展实例（扩展刷新后留下的旧 Isolated World）自行清理。
  document.documentElement.dataset[EPOCH_ATTR] = epoch;
  document.dispatchEvent(new CustomEvent(SUPERSEDE_EVENT, { detail: epoch }));

  const isYouTube = /(^|\.)youtube\.com$/i.test(location.hostname);
  const moduleUrl = chrome.runtime.getURL(isYouTube ? 'youtube.js' : 'reader.js');
  const ready = import(moduleUrl)
    .then(mod => {
      const Controller = isYouTube ? mod.YouTubeSubtitleController : mod.ArticleReader;
      const controller = new Controller(document, createPortTransport());
      const onSupersede = event => {
        if (event.detail !== epoch) {
          document.removeEventListener(SUPERSEDE_EVENT, onSupersede);
          controller.destroy ? controller.destroy() : controller.restore();
        }
      };
      document.addEventListener(SUPERSEDE_EVENT, onSupersede);
      if (isYouTube && typeof controller.maybeAutoStart === 'function') {
        void controller.maybeAutoStart();
      }
      return controller;
    });

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !['start', 'stop', 'restore', 'status', 'toggle'].includes(message.type)) return;
    ready.then(async reader => {
      if (message.type === 'toggle') await reader.toggle();
      if (message.type === 'start') await reader.start();
      if (message.type === 'stop') reader.stop();
      if (message.type === 'restore') reader.restore();
      reply(reader.state());
    }).catch(error => reply({ status: isInvalidated(error) ? '扩展已更新，请刷新页面' : error.message, running: false }));
    return true;
  });
})();
