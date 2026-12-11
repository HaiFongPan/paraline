import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('manifest 不使用 default_popup（避免 Dia 交通灯窗口），改用独立设置页、点击直达与多语言 _locales', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.action.default_popup, undefined);
  assert.equal(manifest.options_ui.page, 'popup.html');
  assert.equal(manifest.options_ui.open_in_tab, true);
  assert.equal(manifest.default_locale, 'en');
  assert.equal(manifest.name, '__MSG_extName__');
  const en = JSON.parse(readFileSync(new URL('../extension/_locales/en/messages.json', import.meta.url), 'utf8'));
  const zh = JSON.parse(readFileSync(new URL('../extension/_locales/zh_CN/messages.json', import.meta.url), 'utf8'));
  assert.equal(en.extName.message, 'Paraline');
  assert.match(zh.extName.message, /Paraline/);
  // Chrome Web Store 硬性上限：每个 locale 的 description 不得超过 132 字符，name 不超过 45 字符。
  for (const [locale, messages] of [['en', en], ['zh_CN', zh]]) {
    assert.ok(messages.extName.message.length <= 45, `${locale} extName 超过 45 字符`);
    assert.ok(messages.extDescription.message.length <= 132, `${locale} extDescription (${messages.extDescription.message.length}) 超过 132 字符`);
  }
});

test('后台 Port 流式管道支持每文档 3 并发、实时 delta、取消与点击直达', async () => {
  let msgListener, connectListener, actionListener;
  const pending = [];
  const actions = { openedOptions: 0, executed: [], sentTabs: [] };
  let storedConfig = { endpoint: 'https://example.com/v1', key: 'test-key', model: 'test-model', language: '简体中文' };
  const originalChrome = globalThis.chrome;
  const originalFetch = globalThis.fetch;

  globalThis.chrome = {
    runtime: {
      id: 'test',
      onMessage: { addListener: fn => { msgListener = fn; } },
      onConnect: { addListener: fn => { connectListener = fn; } },
      openOptionsPage: () => { actions.openedOptions++; }
    },
    action: { onClicked: { addListener: fn => { actionListener = fn; } } },
    scripting: { executeScript: async arg => { actions.executed.push(arg); } },
    tabs: {
      onRemoved: { addListener: () => {} },
      sendMessage: async (tabId, msg) => { actions.sentTabs.push({ tabId, msg }); }
    },
    storage: {
      local: {
        setAccessLevel: async () => {},
        get: async () => ({ config: storedConfig }),
        set: async val => { if (val.config) storedConfig = val.config; }
      }
    }
  };

  globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
    const item = { resolve, reject, signal: options.signal, body: JSON.parse(options.body) };
    pending.push(item);
    options.signal.addEventListener('abort', () => reject(new DOMException('已停止', 'AbortError')));
  });

  await import(`../extension/background.js?test=${Date.now()}`);

  function createPort(tabId = 1, documentId = 'doc-a') {
    const posted = [];
    let onMsg, onDisc;
    const port = {
      name: 'quiet-translate-stream',
      sender: { id: 'test', tab: { id: tabId }, documentId },
      onMessage: { addListener: fn => { onMsg = fn; } },
      onDisconnect: { addListener: fn => { onDisc = fn; } },
      postMessage: msg => posted.push(msg),
      disconnect: () => onDisc?.(),
      emit: msg => onMsg(msg),
      posted
    };
    connectListener(port);
    return port;
  }

  try {
    // 1. 流式通道并发 3，第 4 个返回队列已满。
    const portA = createPort(1, 'doc-a');
    for (const id of ['1', '2', '3', '4']) {
      portA.emit({ type: 'translate', requestId: id, payload: { id, html: `hello ${id}` } });
    }
    await new Promise(r => setTimeout(r, 10));
    assert.equal(pending.length, 3);
    assert.equal(portA.posted.some(m => m.requestId === '4' && m.retryable === true), true);

    // 另一文档独立并发槽位。
    const portB = createPort(1, 'doc-b');
    portB.emit({ type: 'translate', requestId: 'b1', payload: { id: 'b1', html: 'other doc' } });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(pending.length, 4);

    // 取消 doc-a 不影响 doc-b。
    portA.emit({ type: 'cancel' });
    assert.equal(pending[0].signal.aborted, true);
    assert.equal(pending[3].signal.aborted, false);

    // doc-b 流式返回 delta 和 done。
    pending[3].resolve(sseResponse(['另一', '文档']));
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(
      portB.posted.filter(m => m.type === 'delta').map(m => m.text),
      ['另一', '另一文档']
    );
    assert.deepEqual(
      portB.posted.find(m => m.type === 'done'),
      { type: 'done', requestId: 'b1', html: '另一文档', language: '简体中文' }
    );

    // 2. 点击图标：普通文章页直接注入并 toggle；内置页或未配置打开设置页。
    await actionListener({ id: 9, url: 'https://example.com/articles/demo' });
    assert.equal(actions.executed.length, 1);
    assert.deepEqual(actions.sentTabs[0], { tabId: 9, msg: { type: 'toggle' } });

    await actionListener({ id: 10, url: 'chrome://extensions' });
    assert.equal(actions.openedOptions, 1);

    storedConfig = undefined;
    await actionListener({ id: 11, url: 'https://example.com/articles/demo' });
    assert.equal(actions.openedOptions, 2);

    // 3. 一次性消息兼容打开设置页。
    let replied;
    msgListener({ type: 'openOptions' }, { id: 'test' }, res => { replied = res; });
    assert.deepEqual(replied, { ok: true });
    assert.equal(actions.openedOptions, 3);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.fetch = originalFetch;
  }
});
