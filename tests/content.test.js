import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { ArticleReader } from '../extension/reader.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function setup(handler, options = {}) {
  const dom = new JSDOM(
    '<article><h1>One</h1><p>First.</p><h2>Two</h2><p>Second.</p><h2>Three</h2><p>Third.</p><h2>Four</h2><p>Fourth.</p></article>',
    { pretendToBeVisual: true }
  );
  dom.window.scrollBy = () => {};
  const nodes = [...dom.window.document.querySelectorAll('h1,h2,p')];
  const positions = [0, 80, 200, 280, 5000, 5080, 7000, 7080];
  nodes.forEach((node, i) => {
    node.getBoundingClientRect = () => ({ top: positions[i], bottom: positions[i] + 40 });
  });
  const reader = new ArticleReader(
    dom.window.document,
    (message, onDelta) => {
      if (message.type === 'cancel') return Promise.resolve({ ok: true });
      if (message.type === 'getLanguage') return Promise.resolve({ language: '简体中文' });
      return handler(message, onDelta);
    },
    options
  );
  return { dom, reader, positions, nodes };
}

const okResponse = m => ({ html: '译文 ' + m.payload.html, language: '简体中文' });

test('逐段并发流式输出、视口按序优先、离屏不请求、滚动后加载，恢复原文无残留', async () => {
  const pending = [];
  const calls = [];
  const { dom, reader, positions } = setup((m, onDelta) => {
    calls.push(m);
    return new Promise(resolve => pending.push({
      emit: text => onDelta?.(text),
      done: () => resolve(okResponse(m))
    }));
  }, { concurrency: 2 });

  try {
    await reader.start();
    // 视口内共 4 段，并发 2 先启动前两段，且严格按从上到下顺序。
    assert.equal(calls.length, 2);
    assert.equal(calls[0].payload.html, 'One');
    assert.equal(calls[1].payload.html, 'First.');
    assert.equal(reader.state().active, 2);

    // 实时流式推送增量并渲染。
    pending[0].emit('一');
    await new Promise(r => setTimeout(r, 25));
    assert.equal(reader.hosts.get(reader.blocks[0]).body.textContent, '一');

    // 完成前 2 段，自动拉起视口内剩下 2 段。
    pending.shift().done();
    pending.shift().done();
    await tick();
    assert.equal(calls.length, 4);
    assert.equal(reader.state().completed, 2);

    pending.shift().done();
    pending.shift().done();
    await tick();
    assert.equal(reader.state().completed, 4);
    assert.match(reader.state().status, /随滚动继续/);

    // 离屏段落滚动进入视口后自动继续翻译。
    positions[4] = 50;
    positions[5] = 100;
    reader.pump();
    assert.equal(calls.length, 6);
    pending.shift().done();
    pending.shift().done();
    await tick();
    assert.equal(reader.state().completed, 6);
    assert.equal(dom.window.document.querySelectorAll('[data-quiet-translate=translation]').length, 6);

    // 译文默认挂在原块元素内部（<span> Shadow Host），不破坏父级布局与兄弟选择器。
    const firstHost = reader.blocks[0].node.querySelector('[data-quiet-translate=translation]');
    assert.ok(firstHost);
    assert.equal(firstHost.tagName, 'SPAN');

    reader.restore();
    assert.equal(dom.window.document.querySelectorAll('[data-quiet-translate]').length, 0);
    assert.equal(dom.window.document.querySelector('article').textContent, 'OneFirst.TwoSecond.ThreeThird.FourFourth.');
  } finally {
    reader.restore();
    dom.window.close();
  }
});

test('toggle 一键开启与恢复原文，不给等待中段落插占位符', async () => {
  const pending = [];
  const { dom, reader } = setup(m => new Promise(resolve => pending.push(() => resolve(okResponse(m)))), { concurrency: 1 });
  try {
    await reader.toggle();
    assert.equal(reader.state().running, true);
    // 只有正在翻译的第 1 段有宿主，后面等待中的 3 段不插入任何占位指示器，避免页面跳动。
    assert.equal(reader.hosts.size, 1);
    assert.equal(reader.indicators.size, 0);

    await reader.toggle();
    assert.equal(reader.state().running, false);
    assert.equal(reader.state().status, '已恢复原文');
    assert.equal(dom.window.document.querySelectorAll('[data-quiet-translate]').length, 0);
  } finally {
    pending.forEach(fn => fn());
    reader.restore();
    dom.window.close();
  }
});

test('失败不阻塞其他段落，就地单段重试不影响其他失败段', async () => {
  let fail = true;
  const calls = [];
  const { dom, reader } = setup(async m => {
    calls.push(m);
    if ((m.payload.html === 'One' || m.payload.html === 'Two') && fail) return { error: '模拟失败' };
    return okResponse(m);
  }, { concurrency: 2 });

  try {
    await reader.start();
    await tick();
    await tick();
    assert.equal(reader.state().failed, 2);
    assert.equal(reader.state().completed, 2);

    const indicator = reader.indicators.get(reader.blocks[0]);
    assert.match(indicator.label.textContent, /翻译失败：模拟失败/);
    assert.equal(indicator.button.hidden, false);

    fail = false;
    indicator.button.click();
    await tick();
    assert.equal(reader.state().completed, 3);
    assert.equal(reader.indicators.has(reader.blocks[0]), false);
    assert.match(reader.indicators.get(reader.blocks[2]).label.textContent, /翻译失败：模拟失败/);
  } finally {
    reader.restore();
    dom.window.close();
  }
});

test('停止和恢复会忽略迟到的响应与流式增量', async () => {
  const pending = [];
  const { dom, reader } = setup((m, onDelta) => new Promise(resolve => pending.push({
    emit: t => onDelta?.(t),
    done: () => resolve(okResponse(m))
  })), { concurrency: 1 });
  try {
    await reader.start();
    reader.restore();
    pending.forEach(item => { item.emit('迟到流式'); item.done(); });
    await tick();
    assert.equal(reader.state().status, '已恢复原文');
    assert.equal(dom.window.document.querySelectorAll('[data-quiet-translate]').length, 0);
  } finally {
    dom.window.close();
  }
});

test('快速滚动后新的空闲槽位优先当前视口，不遍历远处段落', async () => {
  const pending = [];
  const calls = [];
  const { dom, reader, positions } = setup(m => {
    calls.push(m);
    return new Promise(resolve => pending.push(() => resolve(okResponse(m))));
  }, { concurrency: 1 });
  try {
    await reader.start();
    positions.splice(0, 8, -7000, -6920, -6800, -6720, -2000, -1920, 50, 100);
    pending.shift()();
    await tick();
    assert.equal(calls[1].payload.html, 'Four');
    assert.equal(calls.some(m => m.payload.html === 'Three'), false);
  } finally {
    reader.restore();
    pending.forEach(fn => fn());
    await tick();
    dom.window.close();
  }
});

test('临时错误退避重试，暂停会清理重试定时器', async () => {
  const { dom, reader } = setup(async () => ({ error: '限流', retryable: true }), { concurrency: 2 });
  try {
    const callbacks = [];
    dom.window.setTimeout = (callback, delay) => {
      if (delay < 30000) callbacks.push(callback);
      return callbacks.length;
    };
    await reader.start();
    await tick();
    await tick();
    assert.equal(reader.jobs.filter(j => j.state === 'backoff').length, 4);
    assert.equal(reader.timers.size, 4);
    callbacks[0]();
    await tick();
    assert.equal(reader.jobs[0].attempts, 2);
    reader.stop();
    assert.equal(reader.timers.size, 0);
    assert.equal(reader.state().running, false);
    callbacks.forEach(fn => fn());
    await tick();
    assert.equal(reader.state().active, 0);
  } finally {
    reader.restore();
    dom.window.close();
  }
});

test('成功历史进入后续请求，失败不入会话，暂停保留而恢复原文清空', async () => {
  const calls = [];
  let fail = true;
  const { dom, reader } = setup(async m => {
    calls.push(m);
    if (m.payload.html === 'One' && fail) return { error: 'HTTP 429 · 额度不足' };
    return okResponse(m);
  }, { concurrency: 1 });
  try {
    await reader.start();
    await tick();
    await tick();
    await tick();
    await tick();
    assert.equal(calls[0].history.length, 0);
    assert.equal(calls[1].history.length, 0);
    assert.equal(calls[2].history.length, 2);
    assert.equal(reader.turns.length, 3);
    fail = false;
    reader.stop();
    assert.equal(reader.turns.length, 3);
    await reader.start();
    await tick();
    assert.equal(calls.at(-1).payload.html, 'One');
    assert.equal(calls.at(-1).history.length, 6);
    reader.restore();
    assert.equal(reader.turns.length, 0);
  } finally {
    reader.restore();
    dom.window.close();
  }
});

test('后台无响应时超时进入退避并显示短错误；格式注入校验失败不入历史', async () => {
  const { dom, reader } = setup(() => new Promise(() => {}), { concurrency: 1 });
  try {
    let timeout;
    dom.window.setTimeout = (fn, delay) => { if (delay === 30000) timeout = fn; return 1; };
    await reader.start();
    timeout();
    await tick();
    assert.equal(reader.jobs[0].state, 'backoff');
    assert.match(reader.indicators.get(reader.blocks[0]).label.textContent, /TIMEOUT/);
  } finally {
    reader.restore();
    dom.window.close();
  }

  const calls = [];
  const s2 = setup(async m => {
    calls.push(m);
    if (m.payload.html === 'One') return { html: '<img src=x>', language: '简体中文' };
    return okResponse(m);
  }, { concurrency: 1 });
  try {
    await s2.reader.start();
    await tick();
    await tick();
    assert.equal(calls[1].history.length, 0);
    assert.equal(s2.reader.turns.some(t => t.id === s2.reader.jobs[0].id), false);
  } finally {
    s2.reader.restore();
    s2.dom.window.close();
  }
});

test('横向 flex/grid 块级元素安全回退到 after() 插入，避免破坏原有布局', async () => {
  const { dom, reader } = setup(async m => okResponse(m), { concurrency: 1 });
  const origGetComputedStyle = dom.window.getComputedStyle;
  dom.window.getComputedStyle = el => {
    const style = origGetComputedStyle(el);
    if (el.tagName === 'H1') {
      return new Proxy(style, {
        get(target, prop) {
          if (prop === 'display') return 'flex';
          if (prop === 'flexDirection') return 'row';
          return target[prop];
        }
      });
    }
    return style;
  };
  try {
    await reader.start();
    await tick();
    const h1 = reader.blocks[0].node;
    // H1 是横向 flex，译文不放入 H1 内部，而是插在 H1 之后。
    assert.equal(h1.querySelector('[data-quiet-translate]'), null);
    assert.equal(h1.nextElementSibling?.dataset.quietTranslate, 'translation');
  } finally {
    reader.restore();
    dom.window.close();
  }
});
