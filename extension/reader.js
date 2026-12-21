import { collectArticle, safeTranslatedFragment, renderStreamingFragment } from './article.js';
import { rememberTurn, historyMessages } from './conversation.js';
import { LANGUAGES, LANG_CODES, RTL_LANGUAGES } from './languages.js';

const CONCURRENCY = 3;

function normalizeTransport(transport) {
  if (typeof transport === 'function') {
    return {
      translateStream: (message, onDelta) => transport(message, onDelta),
      cancel: () => transport({ type: 'cancel' }).catch(() => {}),
      openOptions: () => transport({ type: 'openOptions' }).catch(() => {}),
      setLanguage: language => transport({ type: 'setLanguage', language }).catch(() => {}),
      getLanguage: () => Promise.resolve('简体中文')
    };
  }
  return transport;
}

export class ArticleReader {
  constructor(doc, transport, { concurrency = CONCURRENCY, timeoutMs = 30000 } = {}) {
    this.doc = doc;
    this.win = doc.defaultView;
    this.transport = normalizeTransport(transport);
    this.concurrency = concurrency;
    this.timeoutMs = timeoutMs;
    this.blocks = [];
    this.jobs = [];
    this.enabled = false;
    this.generation = 0;
    this.turns = [];
    this.language = '简体中文';
    this.status = '尚未开始翻译';
    this.hosts = new Map();
    this.timers = new Set();
    this.indicators = new Map();
    this.renderFrames = new Map();
    this.scroll = () => {
      if (this.frame) return;
      this.frame = this.win.requestAnimationFrame(() => { this.frame = 0; this.pump(); });
    };
  }

  state() {
    return {
      status: this.status,
      running: this.enabled,
      completed: this.blocks.filter(b => b.rendered).length,
      total: this.blocks.length,
      active: this.jobs.filter(j => j.state === 'active').length,
      failed: this.jobs.filter(j => j.state === 'failed').length,
      language: this.language
    };
  }

  async toggle() {
    if (this.enabled || this.hosts.size > 0 || this.toolbar) {
      this.restore();
      return this.state();
    }
    await this.start();
    return this.state();
  }

  async start(retryFailures = true) {
    if (this.enabled) { this.retry(); return; }
    const run = ++this.generation;
    if (this.canceling) await this.canceling;
    if (run !== this.generation) return;
    try {
      const lang = await this.transport.getLanguage?.();
      if (lang && LANGUAGES.includes(lang)) this.language = lang;
    } catch {}
    if (run !== this.generation) return;
    if (!this.blocks.length) {
      // 清理扩展热重载后可能残留的旧实例 DOM，避免重复叠放或残留旧报错条。
      for (const stale of this.doc.querySelectorAll('[data-quiet-translate]')) stale.remove();
      Object.assign(this, collectArticle(this.doc));
    }
    if (!this.blocks.length) {
      this.status = '没有找到可翻译的文章正文';
      this.showNotice(this.status);
      return;
    }
    this.enabled = true;
    this.makeToolbar();
    this.win.addEventListener('scroll', this.scroll, { passive: true, capture: true });
    this.win.addEventListener('resize', this.scroll, { passive: true });
    if (retryFailures) this.retry(); else this.pump();
  }

  retry() {
    for (const job of this.jobs) {
      if (job.state === 'failed' || job.state === 'backoff') {
        job.state = 'waiting';
        job.attempts = 0;
        job.error = '';
      }
    }
    this.pump();
  }

  positionMetric(job) {
    const node = job.block.node;
    if (!node.isConnected) return { gap: Infinity, order: Infinity };
    const rect = node.getBoundingClientRect();
    const vh = this.win.innerHeight || 800;
    if (rect.bottom > 0 && rect.top < vh) {
      // 视口内严格按从上到下顺序输出。
      return { gap: 0, order: rect.top };
    }
    if (rect.top >= vh) {
      // 视口下方即将阅读的段落略优先于上方已滚过的段落。
      return { gap: rect.top - vh, order: rect.top };
    }
    return { gap: -rect.bottom + 80, order: -rect.bottom };
  }

  distance(job) {
    return this.positionMetric(job).gap;
  }

  pump() {
    if (!this.enabled) return;
    const activeCount = this.jobs.filter(j => j.state === 'active').length;
    const capacity = Math.max(0, this.concurrency - activeCount);
    const prefetch = Math.min((this.win.innerHeight || 800) * 0.65, 500);
    if (capacity > 0) {
      const candidates = this.jobs
        .filter(j => j.state === 'waiting')
        .map(job => ({ job, ...this.positionMetric(job) }))
        .filter(item => item.gap <= prefetch)
        .sort((a, b) => (a.gap - b.gap) || (a.order - b.order));
      for (const { job } of candidates.slice(0, capacity)) {
        void this.run(job, this.generation);
      }
    }
    this.syncIndicators();
    this.updateStatus();
  }

  async run(job, generation) {
    job.state = 'active';
    job.attempts++;
    job.error = '';
    const block = job.block;
    this.removeIndicator(block);
    this.ensureHost(block, this.language);
    this.paintBlockStreaming(block, true);
    this.updateStatus();

    try {
      const response = await this.request(job, generation, text => {
        if (generation !== this.generation) return;
        job.part.streaming = text;
        this.scheduleStreamingPaint(block);
      });
      if (generation !== this.generation) return;
      if (response?.error || typeof response?.html !== 'string') {
        const error = new Error(response?.error || '后台未响应');
        Object.assign(error, response);
        throw error;
      }
      const fragment = safeTranslatedFragment(job.part, response.html, this.doc);
      if (response.language) this.language = response.language;
      this.turns = rememberTurn(this.turns, job.id, job.part.html, response.html);
      job.part.streaming = undefined;
      block.translations.set(job.part.id, fragment);
      job.state = 'done';

      const anchor = this.readingAnchor();
      if (block.parts.every(p => block.translations.has(p.id))) {
        this.renderBlockFinal(block, this.language);
      } else {
        this.paintBlockStreaming(block, false);
      }
      this.keepPosition(anchor);
    } catch (error) {
      if (generation !== this.generation) return;
      job.part.streaming = undefined;
      job.error = error.message || 'UNKNOWN · 翻译失败';
      // 尚未译出任何内容时移除空宿主，避免留下空白块。
      if (!block.rendered && !block.translations.size && !block.parts.some(p => p.streaming)) {
        this.removeHost(block);
      }
      if (error.fatal) {
        this.stop();
        job.state = 'failed';
        this.status = error.message;
        this.syncIndicators();
        this.updateToolbar();
        return;
      }
      if (error.retryable && job.attempts < 3) {
        job.state = 'backoff';
        const timer = this.win.setTimeout(() => {
          this.timers.delete(timer);
          if (generation !== this.generation) return;
          job.state = 'waiting';
          this.pump();
        }, 1000 * 2 ** (job.attempts - 1));
        this.timers.add(timer);
      } else {
        job.state = 'failed';
      }
    } finally {
      if (generation === this.generation) this.pump();
    }
  }

  async request(job, generation, onDelta) {
    let timer;
    let settled = false;
    const armTimeout = reject => {
      this.win.clearTimeout(timer);
      timer = this.win.setTimeout(() => {
        if (settled) return;
        const error = new Error('TIMEOUT · 后台响应超时');
        error.retryable = true;
        reject(error);
      }, this.timeoutMs);
    };

    try {
      return await new Promise((resolve, reject) => {
        armTimeout(reject);
        Promise.resolve(this.transport.translateStream({
          type: 'translate',
          requestId: `${generation}-${job.id}-${job.attempts}`,
          payload: job.payload,
          history: historyMessages(this.turns.filter(turn => turn.id !== job.id))
        }, text => {
          if (settled || generation !== this.generation) return;
          // 只要持续有流式内容到达，就刷新超时计时器，避免长段被误判超时。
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

  readingAnchor() {
    const block = this.blocks.find(b => {
      if (!b.node.isConnected) return false;
      const r = b.node.getBoundingClientRect();
      return r.top >= 0 && r.top < (this.win.innerHeight || 800);
    });
    return block ? { node: block.node, top: block.node.getBoundingClientRect().top, y: this.win.scrollY } : null;
  }

  keepPosition(anchor) {
    if (!anchor || !anchor.node.isConnected) return;
    const shift = anchor.node.getBoundingClientRect().top - anchor.top;
    // 只补偿视口上方新增译文造成的位移，保持当前阅读位置稳定。
    if (Math.abs(shift) > 1 && this.win.scrollY === anchor.y) {
      this.win.scrollBy({ top: shift, behavior: 'instant' });
    }
  }

  shouldInsertAfter(node) {
    const style = this.win.getComputedStyle(node);
    const display = style?.display || '';
    const isRowFlex = display.includes('flex') && !style.flexDirection?.startsWith('column');
    const isGrid = display.includes('grid');
    const isInline = display === 'inline' || display === 'inline-block';
    const overflowHidden = style?.overflow === 'hidden' || style?.overflowY === 'hidden';
    const clamped = overflowHidden && (
      (style.maxHeight && style.maxHeight !== 'none') ||
      (style.webkitLineClamp && style.webkitLineClamp !== 'none')
    );
    return isRowFlex || isGrid || isInline || clamped;
  }

  insertAtBlock(block, host) {
    const node = block.node;
    if (['LI', 'TD', 'BLOCKQUOTE'].includes(node.tagName)) {
      const nested = [...node.children].find(child => child.matches('ul,ol,p,blockquote'));
      node.insertBefore(host, nested || null);
      return false;
    }
    if (this.shouldInsertAfter(node)) {
      node.after(host);
      return true;
    }
    // 默认将 <span> Shadow Host 挂在原块级元素内部末尾：
    // 不增加父级 flex/grid 子项数量，不打断相邻兄弟 CSS 选择器，并天然继承原段落 max-width 与对齐。
    node.append(host);
    return false;
  }

  ensureHost(block, language) {
    const existing = this.hosts.get(block);
    if (existing) {
      existing.body.lang = LANG_CODES[language] || '';
      existing.body.dir = RTL_LANGUAGES.has(language) ? 'rtl' : 'auto';
      return existing;
    }
    if (!block.node.isConnected) return null;
    const host = this.doc.createElement('span');
    host.dataset.quietTranslate = 'translation';
    const style = this.win.getComputedStyle(block.node);
    const isArticleTitle = block.node.dataset?.testid === 'twitter-article-title';
    const heading = /^H[1-6]$/.test(block.node.tagName) || isArticleTitle;
    const scale = (block.node.tagName === 'H1' || isArticleTitle) ? 0.78 : heading ? 0.88 : 1;
    const baseSize = parseFloat(style?.fontSize || '16') || 16;

    host.style.setProperty('font-family', style?.fontFamily || 'inherit');
    host.style.setProperty('font-size', `${(baseSize * scale).toFixed(2)}px`);
    host.style.setProperty('font-weight', heading ? (style?.fontWeight || '600') : '400');
    host.style.setProperty('color', style?.color || 'inherit');
    host.style.setProperty('text-align', style?.textAlign || 'start');

    const insertedAfter = this.insertAtBlock(block, host);
    if (insertedAfter) {
      if (style?.maxWidth && style.maxWidth !== 'none') host.style.setProperty('max-width', style.maxWidth);
      if (style?.marginLeft) host.style.setProperty('margin-left', style.marginLeft);
      if (style?.marginRight) host.style.setProperty('margin-right', style.marginRight);
      host.style.setProperty('--qt-margin', heading ? '.22em 0 .5em' : '.32em 0 .85em');
    } else if (heading) {
      host.style.setProperty('--qt-leading', '1.38');
      host.style.setProperty('--qt-margin', '.24em 0 0');
    }

    const shadow = host.attachShadow({ mode: 'closed' });
    const css = this.doc.createElement('style');
    css.textContent = [
      ':host{display:block!important;margin:var(--qt-margin,.38em 0 0)!important;padding:0!important;',
      'overflow-wrap:anywhere;line-height:var(--qt-leading,1.72);',
      'text-indent:0!important;letter-spacing:normal!important;text-transform:none!important;',
      'white-space:normal!important;font-style:normal!important;}',
      '.body{font:inherit;color:inherit;opacity:.9}',
      '.body.pending{opacity:.52;font-size:12px;line-height:1.5}',
      'a{color:inherit;text-decoration:underline;text-underline-offset:3px}',
      'code,kbd{font:.88em ui-monospace,SFMono-Regular,Menlo,monospace;background:color-mix(in srgb,currentColor 8%,transparent);padding:.08em .26em;border-radius:3px}',
      'strong,b{font-weight:650}'
    ].join('');
    const body = this.doc.createElement('span');
    body.className = 'body';
    body.style.display = 'block';
    body.lang = LANG_CODES[language] || '';
    body.dir = RTL_LANGUAGES.has(language) ? 'rtl' : 'auto';
    shadow.append(css, body);

    const entry = { host, body };
    this.hosts.set(block, entry);
    return entry;
  }

  removeHost(block) {
    const raf = this.renderFrames.get(block);
    if (raf) {
      this.win.cancelAnimationFrame(raf);
      this.renderFrames.delete(block);
    }
    const entry = this.hosts.get(block);
    if (entry) {
      entry.host.remove();
      this.hosts.delete(block);
    }
  }

  scheduleStreamingPaint(block) {
    if (this.renderFrames.has(block)) return;
    const raf = this.win.requestAnimationFrame(() => {
      this.renderFrames.delete(block);
      this.paintBlockStreaming(block, false);
    });
    this.renderFrames.set(block, raf);
  }

  paintBlockStreaming(block, showPendingText) {
    const entry = this.hosts.get(block);
    if (!entry) return;
    const hasContent = block.parts.some(p => block.translations.has(p.id) || (p.streaming && p.streaming.trim()));
    if (!hasContent) {
      if (showPendingText) {
        entry.body.className = 'body pending';
        entry.body.textContent = '翻译中…';
      }
      return;
    }
    entry.body.className = 'body';
    const frag = this.doc.createDocumentFragment();
    for (const part of block.parts) {
      const doneFrag = block.translations.get(part.id);
      if (doneFrag) {
        frag.append(doneFrag.cloneNode(true));
      } else if (part.streaming) {
        frag.append(renderStreamingFragment(part, part.streaming, this.doc));
      }
    }
    entry.body.replaceChildren(frag);
  }

  renderBlockFinal(block, language) {
    if (!block.node.isConnected) return;
    this.removeIndicator(block);
    const raf = this.renderFrames.get(block);
    if (raf) {
      this.win.cancelAnimationFrame(raf);
      this.renderFrames.delete(block);
    }
    const entry = this.ensureHost(block, language);
    if (!entry) return;
    entry.body.className = 'body';
    const frag = this.doc.createDocumentFragment();
    for (const part of block.parts) {
      const partFrag = block.translations.get(part.id);
      if (partFrag) frag.append(partFrag.cloneNode(true));
    }
    entry.body.replaceChildren(frag);
    block.rendered = true;
  }

  removeIndicator(block) {
    this.indicators.get(block)?.host.remove();
    this.indicators.delete(block);
  }

  makeIndicator(block) {
    const host = this.doc.createElement('span');
    host.dataset.quietTranslate = 'pending';
    host.style.color = this.win.getComputedStyle(block.node)?.color || 'inherit';
    const shadow = host.attachShadow({ mode: 'closed' });
    const css = this.doc.createElement('style');
    css.textContent = ':host{display:block!important;margin:.3em 0 0!important;font:12px/1.6 system-ui!important;text-align:start!important;text-indent:0!important;letter-spacing:normal!important;text-transform:none!important}.row{display:inline-flex;max-width:100%;align-items:center;gap:7px;opacity:.82}i{width:5px;height:5px;border-radius:50%;background:#c2410c;flex-shrink:0}button{flex-shrink:0;font:inherit;color:inherit;padding:0;border:0;background:none;text-decoration:underline;text-underline-offset:3px;cursor:pointer}button:focus-visible{outline:2px solid currentColor;outline-offset:3px}[hidden]{display:none!important}';
    const row = this.doc.createElement('span');
    row.className = 'row';
    const dot = this.doc.createElement('i');
    dot.setAttribute('aria-hidden', 'true');
    const label = this.doc.createElement('span');
    label.setAttribute('role', 'status');
    const button = this.doc.createElement('button');
    button.textContent = '重试';
    button.setAttribute('aria-label', '重试本段翻译');
    button.onclick = () => this.retryBlock(block);
    row.append(dot, label, button);
    shadow.append(css, row);
    this.insertAtBlock(block, host);
    const indicator = { host, dot, label, button };
    this.indicators.set(block, indicator);
    return indicator;
  }

  retryBlock(block) {
    for (const job of this.jobs) {
      if (job.block === block && ['failed', 'backoff'].includes(job.state)) {
        job.state = 'waiting';
        job.attempts = 0;
        job.error = '';
      }
    }
    if (!this.enabled) void this.start(false);
    else this.pump();
  }

  syncIndicators() {
    // 只在失败或退避重试的可见段落显示轻提示，不再给未开始的段落插入占位，杜绝页面跳动。
    const anchor = this.readingAnchor();
    for (const block of this.blocks) {
      const rect = block.node.getBoundingClientRect();
      const visible = block.node.isConnected && rect.bottom > 0 && rect.top < (this.win.innerHeight || 800);
      const jobs = this.jobs.filter(j => j.block === block);
      const failed = jobs.find(j => j.state === 'failed');
      const backoff = jobs.find(j => j.state === 'backoff');
      if (block.rendered || !visible || (!failed && (!this.enabled || !backoff))) {
        this.removeIndicator(block);
        continue;
      }
      const indicator = this.indicators.get(block) || this.makeIndicator(block);
      indicator.label.textContent = failed
        ? `翻译失败：${failed.error.slice(0, 100)}`
        : `稍后重试：${(backoff.error || '服务暂时繁忙').slice(0, 80)}`;
      indicator.label.title = failed?.error || backoff?.error || '';
      indicator.button.hidden = !failed;
      indicator.host.setAttribute('aria-busy', 'false');
    }
    this.keepPosition(anchor);
  }

  showNotice(text) {
    this.makeToolbar();
    this.label.textContent = text;
    if (this.pause) this.pause.hidden = true;
    if (this.retryButton) this.retryButton.hidden = true;
  }

  async changeLanguage(nextLang) {
    if (!nextLang || nextLang === this.language) return;
    this.language = nextLang;
    await this.transport.setLanguage?.(nextLang);
    // 切换语言后清理旧译文，重新按新语言流式翻译。
    this.restore();
    await this.start();
  }

  makeToolbar() {
    if (this.toolbar) return;
    const host = this.doc.createElement('div');
    host.dataset.quietTranslate = 'toolbar';
    const shadow = host.attachShadow({ mode: 'closed' });
    const css = this.doc.createElement('style');
    css.textContent = [
      ':host{position:fixed!important;right:20px!important;bottom:18px!important;z-index:2147483647!important;font:12px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif!important;color-scheme:light!important}',
      'section{display:flex;align-items:center;gap:8px;padding:7px 11px;background:rgba(255,255,255,.96);backdrop-filter:blur(10px);color:#2c3242;border:1px solid #e2e5ed;border-radius:11px;box-shadow:0 4px 18px rgba(15,23,42,.10);max-width:min(540px,calc(100vw - 32px))}',
      'span{overflow-wrap:anywhere;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:210px}',
      'select{appearance:none;-webkit-appearance:none;font:inherit;color:#2c3242;background:#f5f6fa url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2710%27 height=%2710%27 viewBox=%270 0 12 12%27 fill=%27none%27%3E%3Cpath d=%27M2.75 4.5L6 7.75L9.25 4.5%27 stroke=%27%236c7485%27 stroke-width=%271.6%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") no-repeat right 8px center/10px 10px;border:1px solid #dfe3ec;border-radius:6px;padding:2px 24px 2px 8px;cursor:pointer;outline:none}',
      'select:focus-visible{outline:2px solid #4e56b9}',
      'button{font:inherit;white-space:nowrap;border:0;background:none;color:#4e56b9;padding:2px 3px;cursor:pointer;border-radius:5px}',
      'button:hover{background:#eef0fa}',
      'button:focus-visible{outline:2px solid #4e56b9}',
      '.muted{color:#6c7485}',
      '.sep{width:1px;height:12px;background:#e2e5ed;flex-shrink:0}',
      'i{width:6px;height:6px;flex-shrink:0;background:#4e56b9;border-radius:50%}',
      '[hidden]{display:none!important}'
    ].join('');

    const bar = this.doc.createElement('section');
    bar.setAttribute('aria-label', '双语阅读状态');
    const dot = this.doc.createElement('i');
    this.label = this.doc.createElement('span');
    this.label.setAttribute('role', 'status');

    this.langSelect = this.doc.createElement('select');
    this.langSelect.setAttribute('aria-label', '目标语言');
    for (const lang of LANGUAGES) {
      const opt = this.doc.createElement('option');
      opt.value = lang;
      opt.textContent = lang;
      this.langSelect.append(opt);
    }
    this.langSelect.value = this.language;
    this.langSelect.onchange = () => void this.changeLanguage(this.langSelect.value);

    this.retryButton = this.doc.createElement('button');
    this.retryButton.textContent = '重试';
    this.retryButton.onclick = () => { if (this.enabled) this.retry(); else void this.start(); };

    this.pause = this.doc.createElement('button');
    this.pause.onclick = () => this.enabled ? this.stop() : void this.start();

    const sep = this.doc.createElement('div');
    sep.className = 'sep';

    const settings = this.doc.createElement('button');
    settings.className = 'muted';
    settings.textContent = '设置';
    settings.onclick = () => void this.transport.openOptions?.();

    const close = this.doc.createElement('button');
    close.className = 'muted';
    close.textContent = '×';
    close.setAttribute('aria-label', '恢复原文');
    close.onclick = () => this.restore();

    bar.append(dot, this.label, this.langSelect, this.retryButton, this.pause, sep, settings, close);
    shadow.append(css, bar);
    this.doc.documentElement.append(host);
    this.toolbar = host;
  }

  updateStatus() {
    const state = this.state();
    if (!this.enabled) this.status = `已暂停 · ${state.completed}/${state.total} 段`;
    else if (state.active) this.status = `翻译中 · ${state.completed}/${state.total} 段`;
    else if (state.failed) this.status = `${new Set(this.jobs.filter(j => j.state === 'failed').map(j => j.block)).size} 段失败 · 可重试`;
    else if (this.jobs.some(j => j.state === 'backoff')) this.status = '接口繁忙，稍后自动重试';
    else if (this.jobs.length && this.jobs.every(j => j.state === 'done')) this.status = `全文已译 · ${state.completed} 段`;
    else this.status = `已译 ${state.completed}/${state.total} 段 · 随滚动继续`;
    this.updateToolbar();
  }

  updateToolbar() {
    if (!this.toolbar) return;
    this.label.textContent = this.status;
    if (this.langSelect) this.langSelect.value = this.language;
    this.pause.hidden = !this.blocks.length;
    this.pause.textContent = this.enabled ? '暂停' : '继续';
    const failedJob = this.jobs.find(j => j.state === 'failed');
    this.retryButton.hidden = !failedJob;
    this.retryButton.title = failedJob?.error || '';
  }

  stop() {
    this.generation++;
    this.enabled = false;
    this.canceling = Promise.resolve(this.transport.cancel?.()).catch(() => {});
    for (const job of this.jobs) {
      if (['active', 'backoff'].includes(job.state)) {
        job.state = 'waiting';
        job.part.streaming = undefined;
      }
    }
    for (const [block, raf] of this.renderFrames) {
      this.win.cancelAnimationFrame(raf);
      this.renderFrames.delete(block);
    }
    // 清理尚未完成的流式半成品宿主。
    for (const block of this.blocks) {
      if (!block.rendered && !block.translations.size) this.removeHost(block);
    }
    this.win.removeEventListener('scroll', this.scroll, true);
    this.win.removeEventListener('resize', this.scroll);
    if (this.frame) this.win.cancelAnimationFrame(this.frame);
    this.frame = 0;
    for (const timer of this.timers) this.win.clearTimeout(timer);
    this.timers.clear();
    this.syncIndicators();
    this.updateStatus();
  }

  restore() {
    this.stop();
    for (const block of [...this.hosts.keys()]) this.removeHost(block);
    for (const block of [...this.indicators.keys()]) this.removeIndicator(block);
    this.toolbar?.remove();
    this.toolbar = null;
    this.jobs = [];
    this.blocks = [];
    this.turns = [];
    this.status = '已恢复原文';
  }
}
