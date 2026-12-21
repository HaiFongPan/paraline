import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { YouTubeSubtitleController } from '../extension/youtube.js';

const tick = (ms = 15) => new Promise(resolve => setTimeout(resolve, ms));

function createYouTubeDom(url = 'https://www.youtube.com/watch?v=vid001') {
  const dom = new JSDOM(`<!doctype html><html><head><title>Demo - YouTube</title></head><body>
    <div id="movie_player" class="html5-video-player">
      <video></video>
      <div class="ytp-caption-window-container">Native caption</div>
      <div class="ytp-chrome-bottom">
        <div class="ytp-right-controls">
          <button class="ytp-subtitles-button ytp-button" aria-pressed="true"></button>
          <button class="ytp-settings-button ytp-button"></button>
        </div>
      </div>
    </div>
  </body></html>`, { url });

  const { window } = dom;
  const video = window.document.querySelector('video');
  let currentTime = 1;
  Object.defineProperty(video, 'currentTime', {
    get: () => currentTime,
    set: v => { currentTime = v; }
  });

  // 模拟 closed Shadow DOM 可在测试中观测渲染结果（仅用于测试断言）。
  const shadows = new WeakMap();
  const origAttach = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function attachShadow(init) {
    const root = origAttach.call(this, { ...init, mode: 'open' });
    shadows.set(this, root);
    return root;
  };

  return { dom, window, doc: window.document, video, shadows, setTime: t => { currentTime = t; } };
}

function makeJson3(items) {
  return JSON.stringify({
    events: items.map(([tStartMs, dDurationMs, text]) => ({
      tStartMs,
      dDurationMs,
      segs: [{ utf8: text }]
    }))
  });
}

test('YouTube 中上英下双语字幕：挂载字幕旁设置按钮、流式上屏、带视频简介与历史段落、实时调整显示原语言与字号', async () => {
  const { dom, window, doc, video, shadows, setTime } = createYouTubeDom();
  const requests = [];
  const savedPrefs = [];
  let mainCommands = [];

  doc.addEventListener('paraline-yt:to-main', event => {
    const msg = JSON.parse(event.detail);
    mainCommands.push(msg);
    if (msg.type === 'get-meta') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'meta',
          videoId: 'vid001',
          title: 'Rust Ownership Explained',
          author: 'Systems Channel',
          description: 'Learn Rust ownership and borrowing.\nhttps://example.com\nSubscribe!',
          tracks: [
            { languageCode: 'en', kind: '', vssId: '.en', name: 'English', baseUrl: 'https://yt/en' }
          ],
          defaultTrackIndex: 0
        })
      }));
    } else if (msg.type === 'load-track') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'timedtext',
          videoId: 'vid001',
          lang: 'en',
          tlang: '',
          kind: '',
          fmt: 'json3',
          rawText: makeJson3([
            [0, 3000, 'Rust guarantees memory safety.'],
            [3000, 3000, 'It uses ownership rules at compile time.']
          ])
        })
      }));
    }
  });

  const transport = {
    async translateStream(message, onDelta) {
      requests.push(message);
      onDelta('[1] Rust 保证内存安全。\n');
      await tick(10);
      return {
        html: '[1] Rust 保证内存安全。\n[2] 它在编译期使用所有权规则。',
        language: '简体中文'
      };
    },
    cancel: async () => {},
    openOptions: async () => {},
    setLanguage: async () => {},
    getLanguage: async () => '简体中文',
    getSubtitlePrefs: async () => ({ showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: true }),
    setSubtitlePrefs: async prefs => { savedPrefs.push(prefs); return { ok: true, ...prefs }; }
  };

  const ctrl = new YouTubeSubtitleController(doc, transport);
  try {
    await ctrl.start();
    await tick(40);

    // 1. 设置按钮紧邻原生字幕按钮 (.ytp-subtitles-button) 右侧。
    const ccBtn = doc.querySelector('.ytp-subtitles-button');
    const paralineBtn = doc.querySelector('[data-paraline-yt="control-btn"]');
    assert.ok(paralineBtn);
    assert.equal(ccBtn.nextElementSibling, paralineBtn);

    // 2. 请求携带 subtitle 模式、标题、作者与清洗后的官方描述。
    assert.equal(requests.length, 1);
    assert.equal(requests[0].payload.mode, 'subtitle');
    assert.equal(requests[0].payload.title, 'Rust Ownership Explained');
    assert.equal(requests[0].payload.author, 'Systems Channel');
    assert.match(requests[0].payload.description, /Rust ownership and borrowing/);
    assert.equal(requests[0].payload.description.includes('https://'), false);

    // 3. 挂载在播放器内、原生字幕隐藏、渲染顺序为「中上英下」。
    const player = doc.querySelector('.html5-video-player');
    assert.equal(player.classList.contains('paraline-yt-hide-native'), true);
    const overlayHost = player.querySelector('[data-paraline-yt="overlay"]');
    const overlayShadow = shadows.get(overlayHost);
    const box = overlayShadow.querySelector('.box');
    const children = [...box.children];
    assert.equal(children[0].className, 'trans');
    assert.equal(children[1].className, 'orig');
    assert.equal(children[0].textContent, 'Rust 保证内存安全。');
    assert.equal(children[1].textContent, 'Rust guarantees memory safety.');
    assert.equal(children[1].hidden, false);

    // 4. 播放进度推进到第二句。
    setTime(4.2);
    video.dispatchEvent(new window.Event('timeupdate'));
    assert.equal(children[0].textContent, '它在编译期使用所有权规则。');
    assert.equal(children[1].textContent, 'It uses ownership rules at compile time.');

    // 5. 点击播放器字幕旁按钮打开设置面板，关闭原语言显示并调整字体大小。
    paralineBtn.click();
    const panelHost = player.querySelector('[data-paraline-yt="panel"]');
    assert.equal(panelHost.hidden, false);
    const panelShadow = shadows.get(panelHost);

    const origSwitch = panelShadow.querySelector('[aria-label="显示原语言"]');
    origSwitch.click();
    await tick(10);
    assert.equal(children[1].hidden, true);
    assert.equal(savedPrefs.at(-1).showOriginal, false);

    const incBtn = panelShadow.querySelector('[aria-label="增大字体"]');
    incBtn.click();
    await tick(10);
    assert.equal(overlayHost.style.getPropertyValue('--pl-font-size'), '24px');
    assert.equal(savedPrefs.at(-1).fontSize, 24);

    // 6. 广告时段自动隐藏字幕，广告结束恢复。
    player.classList.add('ad-showing');
    await tick(10);
    assert.equal(box.classList.contains('visible'), false);
    player.classList.remove('ad-showing');
    await tick(10);
    assert.equal(box.classList.contains('visible'), true);

    // 7. 关闭后恢复原生字幕显示。
    ctrl.stop(true);
    assert.equal(player.classList.contains('paraline-yt-hide-native'), false);
    assert.equal(box.classList.contains('visible'), false);
  } finally {
    ctrl.destroy();
    dom.window.close();
  }
});

test('中文原字幕视频识别同语言后跳过不翻译，保留原生字幕', async () => {
  const { dom, window, doc } = createYouTubeDom('https://www.youtube.com/watch?v=zhvid1');
  let translateCalls = 0;

  doc.addEventListener('paraline-yt:to-main', event => {
    const msg = JSON.parse(event.detail);
    if (msg.type === 'get-meta') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'meta',
          videoId: 'zhvid1',
          title: '数据库内核原理解析',
          author: '技术频道',
          description: '中文视频',
          tracks: [
            { languageCode: 'zh-Hans', kind: 'asr', vssId: 'a.zh-Hans', name: '中文（自动生成）', baseUrl: 'https://yt/zh' },
            { languageCode: 'en', kind: '', vssId: '.en', name: 'English', baseUrl: 'https://yt/en' }
          ],
          defaultTrackIndex: 0
        })
      }));
    }
  });

  const ctrl = new YouTubeSubtitleController(doc, {
    translateStream: async () => { translateCalls++; return { html: '' }; },
    cancel: async () => {},
    getSubtitlePrefs: async () => ({ showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: true }),
    setSubtitlePrefs: async prefs => prefs
  });

  try {
    await ctrl.start();
    await tick(30);
    assert.equal(translateCalls, 0);
    assert.match(ctrl.state().status, /无需翻译/);
    assert.equal(doc.querySelector('.html5-video-player').classList.contains('paraline-yt-hide-native'), false);
  } finally {
    ctrl.destroy();
    dom.window.close();
  }
});

test('多批次翻译携带前序段落历史，seek 后优先翻译跳转位置，SPA 切视频重置状态', async () => {
  const { dom, window, doc, video, setTime } = createYouTubeDom('https://www.youtube.com/watch?v=long01');
  const seenRequests = [];

  // 制造 35 条字幕（分成 3 批，跨度 0s ~ 140s）。
  const rawItems = Array.from({ length: 35 }, (_, i) => [i * 4000, 3500, `Line ${i + 1}.`]);

  doc.addEventListener('paraline-yt:to-main', event => {
    const msg = JSON.parse(event.detail);
    if (msg.type === 'get-meta') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'meta',
          videoId: 'long01',
          title: 'Long Talk',
          author: 'Speaker',
          description: 'Topic overview.',
          tracks: [{ languageCode: 'en', kind: '', vssId: '.en', baseUrl: 'https://yt/long' }],
          defaultTrackIndex: 0
        })
      }));
    } else if (msg.type === 'load-track') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'timedtext',
          videoId: 'long01',
          lang: 'en',
          tlang: '',
          kind: '',
          fmt: 'json3',
          rawText: makeJson3(rawItems)
        })
      }));
    }
  });

  // 并发=1，便于验证批次 2 携带批次 1 的历史译文段落。
  const ctrl = new YouTubeSubtitleController(doc, {
    async translateStream(message) {
      seenRequests.push(message);
      const out = message.payload.html
        .split('\n')
        .map(line => line.replace(/^(\[\d+\])\s*(.*)$/, '$1 译:$2'))
        .join('\n');
      await tick(10);
      return { html: out, language: '简体中文' };
    },
    cancel: async () => {},
    getSubtitlePrefs: async () => ({ showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: true }),
    setSubtitlePrefs: async prefs => prefs
  }, { concurrency: 1 });

  try {
    setTime(1);
    await ctrl.start();
    await tick(80);
    assert.ok(seenRequests.length >= 2);
    // 第二批请求携带第一批精简尾部作为多轮历史上下文。
    assert.equal(seenRequests[1].history.length, 2);
    assert.equal(seenRequests[1].history[0].role, 'user');
    assert.equal(seenRequests[1].history[1].role, 'assistant');
    assert.match(seenRequests[1].history[1].content, /译:Line/);

    // SPA 切换到另一非 watch 页后停止显示并清空状态。
    window.history.pushState({}, '', 'https://www.youtube.com/');
    window.dispatchEvent(new window.Event('yt-navigate-finish'));
    await tick(20);
    assert.equal(ctrl.cues.length, 0);
  } finally {
    ctrl.destroy();
    dom.window.close();
  }
});

test('首屏微批从当前播放点直出（跳过旧句）+ 高并发预取 + Seek 立即中断旧请求', async () => {
  const { dom, window, doc, video, setTime } = createYouTubeDom('https://www.youtube.com/watch?v=fast01');
  const requests = [];
  let cancelCount = 0;
  let resolvers = [];

  // 95 条字幕（0s ~ 380s，每句 4 秒）。
  const rawItems = Array.from({ length: 95 }, (_, i) => [i * 4000, 3500, `Sentence ${i + 1}.`]);

  doc.addEventListener('paraline-yt:to-main', event => {
    const msg = JSON.parse(event.detail);
    if (msg.type === 'get-meta') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'meta',
          videoId: 'fast01',
          title: 'Fast Talk',
          author: 'Host',
          description: 'Speed test.',
          tracks: [{ languageCode: 'en', kind: '', vssId: '.en', baseUrl: 'https://yt/fast' }],
          defaultTrackIndex: 0
        })
      }));
    } else if (msg.type === 'load-track') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'timedtext',
          videoId: 'fast01',
          lang: 'en',
          tlang: '',
          kind: '',
          fmt: 'json3',
          rawText: makeJson3(rawItems)
        })
      }));
    }
  });

  const ctrl = new YouTubeSubtitleController(doc, {
    translateStream(message) {
      requests.push(message);
      return new Promise(resolve => {
        resolvers.push(resolve);
      });
    },
    cancel: async () => { cancelCount++; },
    getSubtitlePrefs: async () => ({ showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: true }),
    setSubtitlePrefs: async prefs => prefs
  }, { concurrency: 4 });

  try {
    // 1. 从第 40 秒（第 11 句）启动：首屏微批必须直接从 [11] 开始（绝不浪费时间翻 [1]..[10]），
    //    且剩余 3 个并发槽位同时预取后续大批次！
    setTime(40.5);
    await ctrl.start();
    await tick(30);

    assert.equal(requests.length, 4);
    assert.match(requests[0].payload.html, /^\[11\] Sentence 11\./);
    assert.equal(requests[0].payload.html.split('\n').length, 5); // 首屏微批仅 5 句
    assert.match(requests[1].payload.html, /^\[16\] Sentence 16\./);
    assert.ok(requests[1].payload.html.split('\n').length >= 10); // 预取批稳定在 12 句内防止长批次漂移

    // 2. 拖动进度条到第 360 秒（第 91 句）：立即取消远离当前播放点的在途请求，并立刻发 [91] 首屏微批！
    setTime(360.5);
    video.dispatchEvent(new window.Event('seeked'));
    await tick(20);

    assert.ok(cancelCount >= 1);
    const seekReq = requests[4];
    assert.ok(seekReq);
    assert.match(seekReq.payload.html, /^\[91\] Sentence 91\./);
    assert.equal(seekReq.payload.html.split('\n').length, 5);
  } finally {
    for (const r of resolvers) r({ error: 'done' });
    ctrl.destroy();
    dom.window.close();
  }
});

test('批次返回疑似跨行错位译文时自动触发单条独立重翻纠偏', async () => {
  const { dom, window, doc } = createYouTubeDom('https://www.youtube.com/watch?v=align01');
  const seen = [];

  doc.addEventListener('paraline-yt:to-main', event => {
    const msg = JSON.parse(event.detail);
    if (msg.type === 'get-meta') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'meta',
          videoId: 'align01',
          title: 'Alignment Test',
          author: 'Host',
          description: '',
          tracks: [{ languageCode: 'en', kind: '', vssId: '.en', baseUrl: 'https://yt/align' }],
          defaultTrackIndex: 0
        })
      }));
    } else if (msg.type === 'load-track') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'timedtext',
          videoId: 'align01',
          lang: 'en',
          tlang: '',
          kind: '',
          fmt: 'json3',
          rawText: makeJson3([
            [0, 2000, 'Right now.'],
            [2000, 3500, 'Because when you build high performance systems in Rust everything stays fast.']
          ])
        })
      }));
    }
  });

  const ctrl = new YouTubeSubtitleController(doc, {
    async translateStream(message) {
      seen.push(message.payload.html);
      if (seen.length === 1) {
        // 模拟模型首次把两句内容错误堆到 [1]，而 [2] 只剩两个字。
        return {
          html: '[1] 现在当你在 Rust 中构建高性能系统时一切都会保持飞快运行且没有任何多余开销\n[2] 是的',
          language: '简体中文'
        };
      }
      if (message.payload.html.startsWith('[1]')) return { html: '[1] 就是现在。', language: '简体中文' };
      return { html: '[2] 因为在 Rust 中构建高性能系统时，一切都能保持高速。', language: '简体中文' };
    },
    cancel: async () => {},
    getSubtitlePrefs: async () => ({ showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: true }),
    setSubtitlePrefs: async prefs => prefs
  }, { concurrency: 2 });

  try {
    await ctrl.start();
    await tick(60);
    assert.equal(ctrl.translations.get(1), '就是现在。');
    assert.equal(ctrl.translations.get(2), '因为在 Rust 中构建高性能系统时，一切都能保持高速。');
  } finally {
    ctrl.destroy();
    dom.window.close();
  }
});

test('youtube-hook 在已开启 CC 时可直接从 performance 资源记录复用带 pot 签名的 timedtext URL', async () => {
  const hookSource = readFileSync(new URL('../extension/youtube-hook.js', import.meta.url), 'utf8');
  const dom = new JSDOM('<!doctype html><html><body><div id="movie_player"><button class="ytp-subtitles-button" aria-pressed="true"></button></div></body></html>', {
    url: 'https://www.youtube.com/watch?v=ccon01',
    runScripts: 'outside-only'
  });
  const { window } = dom;
  const events = [];
  const fetchedUrls = [];
  const signedUrl = 'https://www.youtube.com/api/timedtext?v=ccon01&lang=en&fmt=json3&pot=SIGNED_TOKEN_123';

  window.fetch = async url => {
    fetchedUrls.push(String(url));
    return {
      ok: true,
      text: async () => makeJson3([[0, 2000, 'Already on CC.']]),
      clone() { return this; }
    };
  };
  Object.defineProperty(window, 'performance', {
    value: {
      getEntriesByType: type => type === 'resource' ? [{ name: signedUrl }] : []
    }
  });

  window.document.addEventListener('paraline-yt:from-main', e => {
    events.push(JSON.parse(e.detail));
  });

  try {
    window.eval(hookSource);
    window.document.dispatchEvent(new window.CustomEvent('paraline-yt:to-main', {
      detail: JSON.stringify({
        type: 'load-track',
        videoId: 'ccon01',
        track: { languageCode: 'en', kind: '', vssId: '.en', baseUrl: 'https://www.youtube.com/api/timedtext?v=ccon01&lang=en' }
      })
    }));
    await tick(30);
    assert.equal(fetchedUrls[0], signedUrl);
    const tt = events.find(e => e.type === 'timedtext');
    assert.ok(tt);
    assert.equal(tt.videoId, 'ccon01');
    assert.match(tt.rawText, /Already on CC/);
  } finally {
    dom.window.close();
  }
});

test('YouTube 直播实时双语字幕：支持 /live/、监听 CC DOM 实时流式翻译与清理 >>', async () => {
  const { dom, window, doc, shadows } = createYouTubeDom('https://www.youtube.com/live/liveStream01');
  const mainCmds = [];
  const translatedInputs = [];

  doc.addEventListener('paraline-yt:to-main', event => {
    const msg = JSON.parse(event.detail);
    mainCmds.push(msg);
    if (msg.type === 'get-meta') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'meta',
          videoId: 'liveStream01',
          isLive: true,
          title: 'Keynote Live 2026',
          author: 'TechConf',
          description: 'Live product launch keynote.',
          tracks: [{ languageCode: 'en', kind: 'asr', vssId: 'a.en', name: 'English (auto-generated)', baseUrl: '' }],
          defaultTrackIndex: 0
        })
      }));
    }
  });

  const ctrl = new YouTubeSubtitleController(doc, {
    async translateStream(message, onDelta) {
      translatedInputs.push(message.payload.html);
      onDelta('[1] 欢迎来到');
      await tick(10);
      return { html: '[1] 欢迎来到直播发布会。', language: '简体中文' };
    },
    cancel: async () => {},
    getSubtitlePrefs: async () => ({ showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: true }),
    setSubtitlePrefs: async prefs => prefs
  });

  try {
    const container = doc.querySelector('.ytp-caption-window-container');
    container.innerHTML = '';

    await ctrl.start();
    await tick(30);
    assert.equal(ctrl.isLive, true);
    assert.ok(mainCmds.some(m => m.type === 'ensure-live-cc'));

    // 模拟 YouTube 直播实时滚入带 >> 的字幕行。
    container.innerHTML = '<div class="caption-window"><span class="caption-visual-line"><span class="ytp-caption-segment">&gt;&gt; Welcome to the live keynote.</span></span></div>';
    await tick(50);

    assert.equal(translatedInputs.length, 1);
    assert.equal(translatedInputs[0], '[1] Welcome to the live keynote.');

    const player = doc.querySelector('.html5-video-player');
    assert.equal(player.classList.contains('paraline-yt-hide-native'), true);
    const overlayShadow = shadows.get(player.querySelector('[data-paraline-yt="overlay"]'));
    assert.equal(overlayShadow.querySelector('.trans').textContent, '欢迎来到直播发布会。');
    assert.equal(overlayShadow.querySelector('.orig').textContent, 'Welcome to the live keynote.');
    assert.match(ctrl.state().status, /直播实时翻译/);
  } finally {
    ctrl.destroy();
    dom.window.close();
  }
});

test('YouTube Settings 弹层与 Paraline 字幕面板互斥，且面板保留原字幕轨选择与原生 CC 设置入口', async () => {
  const { dom, window, doc, shadows } = createYouTubeDom('https://www.youtube.com/watch?v=ui001');
  const player = doc.querySelector('.html5-video-player');
  const settingsBtn = doc.querySelector('.ytp-settings-button');
  const settingsMenu = doc.createElement('div');
  settingsMenu.className = 'ytp-settings-menu';
  settingsMenu.style.display = 'none';
  const ccMenuItem = doc.createElement('div');
  ccMenuItem.className = 'ytp-menuitem';
  ccMenuItem.textContent = 'Subtitles/CC';
  let ccMenuClicks = 0;
  ccMenuItem.addEventListener('click', () => { ccMenuClicks++; });
  settingsMenu.append(ccMenuItem);
  player.append(settingsMenu);

  // 模拟 YouTube 原生设置按钮开关弹层。
  settingsBtn.setAttribute('aria-expanded', 'false');
  settingsBtn.addEventListener('click', () => {
    const open = settingsBtn.getAttribute('aria-expanded') === 'true';
    settingsBtn.setAttribute('aria-expanded', String(!open));
    settingsMenu.style.display = open ? 'none' : 'block';
  });

  const mainCmds = [];
  doc.addEventListener('paraline-yt:to-main', event => {
    const msg = JSON.parse(event.detail);
    mainCmds.push(msg);
    if (msg.type === 'get-meta') {
      doc.dispatchEvent(new window.CustomEvent('paraline-yt:from-main', {
        detail: JSON.stringify({
          type: 'meta',
          videoId: 'ui001',
          title: 'UI Test',
          author: 'Host',
          description: '',
          tracks: [
            { languageCode: 'en', kind: '', vssId: '.en', name: 'English', baseUrl: 'https://yt/en' },
            { languageCode: 'ja', kind: '', vssId: '.ja', name: '日本語', baseUrl: 'https://yt/ja' }
          ],
          defaultTrackIndex: 0
        })
      }));
    }
  });

  const ctrl = new YouTubeSubtitleController(doc, {
    translateStream: async () => ({ html: '[1] 测试', language: '简体中文' }),
    cancel: async () => {},
    getSubtitlePrefs: async () => ({ showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: true }),
    setSubtitlePrefs: async prefs => prefs
  });

  try {
    await ctrl.start();
    await tick(30);

    const paralineBtn = doc.querySelector('[data-paraline-yt="control-btn"]');
    const panelHost = player.querySelector('[data-paraline-yt="panel"]');
    const panelShadow = shadows.get(panelHost);

    // 1. 先点开 YouTube 原生 Settings，再点 Paraline 字幕按钮：Settings 弹层自动收起，Paraline 面板展开。
    settingsBtn.click();
    assert.equal(settingsBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(settingsMenu.style.display, 'block');

    paralineBtn.click();
    assert.equal(settingsBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(settingsMenu.style.display, 'none');
    assert.equal(panelHost.hidden, false);

    // 2. 面板中展示 YouTube 原字幕轨下拉列表并支持切换。
    const trackSelect = panelShadow.querySelector('[aria-label="原字幕轨"]');
    assert.equal(trackSelect.options.length, 2);
    trackSelect.value = '.ja';
    trackSelect.dispatchEvent(new window.Event('change'));
    await tick(20);
    assert.ok(mainCmds.some(m => m.type === 'load-track' && m.track?.vssId === '.ja'));

    // 3. 点击「原生 CC 设置」：收起 Paraline 面板并打开 YouTube 原生设置里的字幕菜单。
    const nativeCcBtn = [...panelShadow.querySelectorAll('button')].find(b => b.textContent === '原生 CC 设置');
    assert.ok(nativeCcBtn);
    nativeCcBtn.click();
    await tick(90);
    assert.equal(panelHost.hidden, true);
    assert.equal(settingsBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(ccMenuClicks, 1);
  } finally {
    ctrl.destroy();
    dom.window.close();
  }
});

test('播放器窗口缩放与全屏切换时字幕字体自动自适应调整', async () => {
  const { dom, window, doc, shadows } = createYouTubeDom('https://www.youtube.com/watch?v=resize01');
  const player = doc.querySelector('.html5-video-player');
  let playerRect = { width: 854, height: 480 };
  player.getBoundingClientRect = () => playerRect;

  let resizeCb = null;
  window.ResizeObserver = class {
    constructor(cb) { resizeCb = cb; }
    observe() {}
    disconnect() {}
  };

  const ctrl = new YouTubeSubtitleController(doc, {
    translateStream: async () => ({ html: '[1] 测试', language: '简体中文' }),
    cancel: async () => {},
    getSubtitlePrefs: async () => ({ showOriginal: true, fontSize: 22, language: '简体中文', youtubeAuto: false, configured: true }),
    setSubtitlePrefs: async prefs => prefs
  });

  try {
    await ctrl.start();
    const overlayHost = player.querySelector('[data-paraline-yt="overlay"]');
    const panelShadow = shadows.get(player.querySelector('[data-paraline-yt="panel"]'));

    // 标准尺寸 854x480 -> 22px。
    assert.equal(overlayHost.style.getPropertyValue('--pl-font-size'), '22px');

    // 切全屏 1708x960 -> 自动放大至 40.7px。
    playerRect = { width: 1708, height: 960 };
    resizeCb?.();
    assert.equal(overlayHost.style.getPropertyValue('--pl-font-size'), '40.7px');
    assert.match(panelShadow.querySelector('.font-val').textContent, /22px（当前 41px）/);

    // 缩小窗口 480x270 -> 自动缩小至 12.8px 且紧凑底边距。
    playerRect = { width: 480, height: 270 };
    window.dispatchEvent(new window.Event('resize'));
    assert.equal(overlayHost.style.getPropertyValue('--pl-font-size'), '12.8px');
    assert.equal(overlayHost.style.bottom, '46px');
  } finally {
    ctrl.destroy();
    dom.window.close();
  }
});
