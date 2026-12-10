import { translate, translateStream } from './api.js';
import { validHistory } from './conversation.js';
import { LANGUAGE_SET } from './languages.js';

const MAX_CONCURRENT_PER_DOC = 3;
const INITIAL_TIMEOUT_MS = 25000;
const STREAM_IDLE_TIMEOUT_MS = 15000;

chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });

const requests = new Map();

function cancelOwner(owner) {
  for (const [key, request] of requests) {
    if (request.owner === owner) {
      request.controller.abort();
      requests.delete(key);
    }
  }
}

function ownerActiveCount(owner) {
  let count = 0;
  for (const request of requests.values()) {
    if (request.owner === owner) count++;
  }
  return count;
}

function validateTranslateRequest(message) {
  const payload = message?.payload;
  const history = message?.history || [];
  if (
    typeof message?.requestId !== 'string' ||
    message.requestId.length > 120 ||
    !payload ||
    typeof payload.html !== 'string' ||
    !payload.html.trim() ||
    payload.html.length > 12000 ||
    !validHistory(history) ||
    JSON.stringify(payload).length > 16000
  ) {
    return { ok: false, error: '翻译内容不合法。' };
  }
  return { ok: true, payload, history };
}

function formatError(error) {
  return {
    error: error.name === 'AbortError'
      ? 'TIMEOUT · 请求超时或已停止'
      : error instanceof TypeError
        ? 'NETWORK · 无法连接翻译服务'
        : error.message,
    retryable: error.name === 'AbortError' || error instanceof TypeError || error.status === 429 || error.status >= 500,
    fatal: [401, 403, 404].includes(error.status)
  };
}

// 1. 流式长连接通道：按段落逐字推送译文，断开即自动取消在途请求。
chrome.runtime.onConnect?.addListener(port => {
  if (port.name !== 'quiet-translate-stream') return;
  const sender = port.sender;
  if (!sender || sender.id !== chrome.runtime.id || !sender.tab) {
    try { port.disconnect(); } catch {}
    return;
  }
  const owner = `${sender.tab.id}:${sender.documentId || sender.frameId}`;
  let disconnected = false;
  const safePost = msg => {
    if (disconnected) return;
    try { port.postMessage(msg); } catch { disconnected = true; }
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    cancelOwner(owner);
  });

  port.onMessage.addListener(message => {
    if (message?.type === 'cancel') {
      cancelOwner(owner);
      return;
    }
    if (message?.type !== 'translate') return;

    const check = validateTranslateRequest(message);
    if (!check.ok) {
      safePost({ type: 'error', requestId: message?.requestId, error: check.error });
      return;
    }
    if (ownerActiveCount(owner) >= MAX_CONCURRENT_PER_DOC) {
      safePost({ type: 'error', requestId: message.requestId, error: '请求队列已满，请稍后重试。', retryable: true });
      return;
    }
    const key = `${owner}:${message.requestId}`;
    if (requests.has(key)) {
      safePost({ type: 'error', requestId: message.requestId, error: '重复请求。' });
      return;
    }

    const controller = new AbortController();
    requests.set(key, { owner, controller, tabId: sender.tab.id });
    let timer = setTimeout(() => controller.abort(), INITIAL_TIMEOUT_MS);
    const bumpTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), STREAM_IDLE_TIMEOUT_MS);
    };

    (async () => {
      try {
        const { config } = await chrome.storage.local.get('config');
        if (!config?.endpoint || !config?.key || !config?.model) {
          const err = new Error('请先在设置页保存接口和模型。');
          err.status = 401;
          throw err;
        }
        const html = await translateStream(config, check.payload, {
          signal: controller.signal,
          fetcher: fetch,
          history: check.history,
          onDelta: (_chunk, fullText) => {
            bumpTimer();
            safePost({ type: 'delta', requestId: message.requestId, text: fullText });
          }
        });
        safePost({
          type: 'done',
          requestId: message.requestId,
          html,
          language: config.language || '简体中文'
        });
      } catch (error) {
        safePost({ type: 'error', requestId: message.requestId, ...formatError(error) });
      } finally {
        clearTimeout(timer);
        if (requests.get(key)?.controller === controller) requests.delete(key);
      }
    })();
  });
});

// 2. 一次性消息通道：兼容取消、设置语言、打开设置页与非流式翻译。
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;

  if (message?.type === 'openOptions') {
    chrome.runtime.openOptionsPage?.();
    reply({ ok: true });
    return;
  }

  if (message?.type === 'getLanguage') {
    chrome.storage.local.get('config').then(({ config }) => {
      reply({ language: config?.language || '简体中文' });
    }).catch(() => reply({ language: '简体中文' }));
    return true;
  }

  if (message?.type === 'setLanguage') {
    const language = message.language;
    if (!LANGUAGE_SET.has(language)) {
      reply({ error: '不支持的目标语言。' });
      return;
    }
    chrome.storage.local.get(['config', 'draft']).then(async ({ config, draft }) => {
      if (!config) { reply({ ok: false }); return; }
      const next = { ...config, language };
      const updates = { config: next };
      if (draft?.values) updates.draft = { ...draft, values: { ...draft.values, language } };
      await chrome.storage.local.set(updates);
      reply({ ok: true, language });
    }).catch(err => reply({ error: err.message }));
    return true;
  }

  if (!sender.tab) return;
  const owner = `${sender.tab.id}:${sender.documentId || sender.frameId}`;

  if (message?.type === 'cancel') {
    cancelOwner(owner);
    reply({ ok: true });
    return;
  }

  if (message?.type !== 'translate') return;

  const check = validateTranslateRequest(message);
  if (!check.ok) {
    reply({ error: check.error });
    return;
  }
  if (ownerActiveCount(owner) >= MAX_CONCURRENT_PER_DOC) {
    reply({ error: '请求队列已满，请稍后重试。', retryable: true });
    return;
  }
  const key = `${owner}:${message.requestId}`;
  if (requests.has(key)) {
    reply({ error: '重复请求。' });
    return;
  }

  const controller = new AbortController();
  requests.set(key, { owner, controller, tabId: sender.tab.id });
  const timer = setTimeout(() => controller.abort(), INITIAL_TIMEOUT_MS);

  (async () => {
    try {
      const { config } = await chrome.storage.local.get('config');
      if (!config?.endpoint || !config?.key || !config?.model) throw new Error('请先保存接口设置。');
      const html = await translate(config, check.payload, controller.signal, fetch, check.history);
      reply({ html, language: config.language || '简体中文' });
    } catch (error) {
      reply(formatError(error));
    } finally {
      clearTimeout(timer);
      if (requests.get(key)?.controller === controller) requests.delete(key);
    }
  })();
  return true;
});

// 3. 点击工具栏图标直达页面翻译，不弹出独立 Popup 窗口（彻底避免 Dia 交通灯小窗）。
chrome.action?.onClicked?.addListener(async tab => {
  try {
    const { config } = await chrome.storage.local.get('config');
    if (!config?.endpoint || !config?.key || !config?.model) {
      chrome.runtime.openOptionsPage?.();
      return;
    }
    if (!tab?.id || !tab.url || !/^https?:/i.test(tab.url)) {
      chrome.runtime.openOptionsPage?.();
      return;
    }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'toggle' });
  } catch {
    chrome.runtime.openOptionsPage?.();
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  for (const [key, request] of requests) {
    if (request.tabId === tabId) {
      request.controller.abort();
      requests.delete(key);
    }
  }
});
