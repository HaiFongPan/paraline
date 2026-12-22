import { endpointURL, fetchModels, DEFAULT_SYSTEM_PROMPT, buildSystemPrompt } from './api.js';
import { LANGUAGES } from './languages.js';
const $ = id => document.getElementById(id);
const fields = ['protocol', 'endpoint', 'key', 'model', 'language', 'systemPrompt', 'temperature'];
const defaults = { protocol: 'auto', language: '简体中文' };
const YT_ORIGIN = 'https://www.youtube.com/*';
let tabId, isOptionsTab = false, config, modelRequest, pending;
let subtitlePrefs = { showOriginal: true, fontSize: 22 };
let models = [];
let activeIndex = -1;
let initialized = false;
let authorizing = false;
let draftWrites = Promise.resolve();
function setStatus(id, text, error = false) {
  $(id).textContent = text;
  $(id).classList.toggle('error', error);
}
const tell = (text, error) => setStatus('status', text, error);

function showView(view) {
  closeModels();
  $('home-view').hidden = view !== 'home';
  $('provider-view').hidden = view !== 'provider';
  $('back-home').hidden = !config;
}

function populateLanguages() {
  const select = $('home-language');
  if (!select) return;
  select.replaceChildren();
  for (const lang of LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang;
    opt.textContent = lang;
    select.append(opt);
  }
}

function paintTemperature() {
  const input = $('temperature');
  const slider = $('temperature-slider');
  const custom = input.value !== '';
  slider.value = custom ? String(Number(input.value)) : '1';
  slider.dataset.default = String(!custom);
  slider.setAttribute('aria-valuetext', custom ? slider.value : '跟随接口默认');
  $('temperature-mode').textContent = !input.validity.valid
    ? '请输入 0–2 之间的数值，步进为 0.1'
    : custom ? '自定义温度' : '跟随接口默认';
}

function paintPromptPreview() {
  const defaultPreview = $('default-prompt-preview');
  const fullPreview = $('full-prompt-preview');
  const badge = $('prompt-mode-badge');
  const custom = $('systemPrompt')?.value.trim() || '';
  const lang = $('language')?.value || config?.language || '简体中文';
  if (defaultPreview) defaultPreview.textContent = DEFAULT_SYSTEM_PROMPT;
  if (badge) {
    badge.textContent = custom ? '已覆盖' : '默认';
    badge.dataset.custom = String(Boolean(custom));
  }
  if (fullPreview) {
    fullPreview.textContent = buildSystemPrompt({ systemPrompt: custom, language: lang });
  }
}

function paintHome() {
  $('current-model').textContent = config?.model || '尚未配置';
  $('current-model').title = config?.model || '';
  $('home-language').value = config?.language || '简体中文';
  $('draft-notice').hidden = !config || isSaved();
  if ($('youtube-auto')) $('youtube-auto').checked = Boolean(config?.youtubeAuto);
  if ($('subtitle-show-original')) $('subtitle-show-original').checked = subtitlePrefs.showOriginal !== false;
  if ($('subtitle-font-size')) $('subtitle-font-size').value = String(subtitlePrefs.fontSize || 22);
  if ($('subtitle-font-size-value')) $('subtitle-font-size-value').textContent = `${subtitlePrefs.fontSize || 22}px`;
  paintPromptPreview();
  if (isOptionsTab) {
    $('start').hidden = true;
    $('restore').hidden = true;
  }
}

$('open-provider').addEventListener('click', () => showView('provider'));
$('draft-notice').addEventListener('click', () => showView('provider'));
$('back-home').addEventListener('click', () => { paintHome(); showView('home'); });
$('home-language').addEventListener('change', async () => {
  if (!config) return;
  try {
    const next = { ...config, language: $('home-language').value };
    await resetReaderForConfig(next);
    await chrome.storage.local.set({ config: next });
    config = next;
    $('language').value = next.language;
    await persistDraft();
    paintHome();
    tell(isOptionsTab ? '目标语言已保存' : '语言已保存');
  } catch (error) { paintHome(); tell(`保存失败：${error.message}`, true); }
});

async function saveSubtitlePrefs(patch) {
  const fontSize = Math.max(14, Math.min(40, Math.round(Number(patch.fontSize ?? subtitlePrefs.fontSize) || 22)));
  const showOriginal = typeof patch.showOriginal === 'boolean' ? patch.showOriginal : subtitlePrefs.showOriginal !== false;
  subtitlePrefs = { showOriginal, fontSize };
  await chrome.storage.local.set({ subtitlePrefs });
  paintHome();
}

$('youtube-auto')?.addEventListener('change', async () => {
  if (!config) { $('youtube-auto').checked = false; return; }
  const enabled = $('youtube-auto').checked;
  try {
    if (enabled) {
      const granted = await chrome.permissions.request({ origins: [YT_ORIGIN] });
      if (!granted) {
        $('youtube-auto').checked = false;
        tell('未授予 YouTube 访问权限，未开启自动启用', true);
        return;
      }
    }
    const next = { ...config, youtubeAuto: enabled };
    await chrome.storage.local.set({ config: next });
    config = next;
    await chrome.runtime?.sendMessage?.({ type: 'syncYouTubeAuto', enabled }).catch(() => {});
    tell(enabled ? '已开启 YouTube 自动双语字幕' : '已关闭 YouTube 自动启用');
  } catch (error) {
    $('youtube-auto').checked = Boolean(config?.youtubeAuto);
    tell(`设置失败：${error.message}`, true);
  }
});

$('subtitle-show-original')?.addEventListener('change', async () => {
  try {
    await saveSubtitlePrefs({ showOriginal: $('subtitle-show-original').checked });
    tell('字幕显示设置已保存');
  } catch (error) { tell(`保存失败：${error.message}`, true); }
});

$('subtitle-font-size')?.addEventListener('input', () => {
  if ($('subtitle-font-size-value')) $('subtitle-font-size-value').textContent = `${$('subtitle-font-size').value}px`;
});

$('subtitle-font-size')?.addEventListener('change', async () => {
  try {
    await saveSubtitlePrefs({ fontSize: Number($('subtitle-font-size').value) });
    tell('字幕字体大小已保存');
  } catch (error) { tell(`保存失败：${error.message}`, true); }
});

const normalizeValue = (id, value) => id === 'temperature' && value !== '' ? String(Number(value)) : value;
const values = () => Object.fromEntries(fields.map(id => {
  const value = ($(id)?.value ?? defaults[id] ?? '').trim();
  return [id, normalizeValue(id, value)];
}));
const fieldValue = (obj, id) => normalizeValue(id, obj?.[id] ?? defaults[id] ?? '');
const isSaved = () => config && fields.every(id => values()[id] === fieldValue(config, id));

function persistDraft() {
  const draft = { values: values(), models, pending };
  // 逐次排队，避免快速输入时旧值覆盖新值；不依赖弹窗关闭事件。
  draftWrites = draftWrites.catch(() => {}).then(() => chrome.storage.local.set({ draft }));
  draftWrites.then(() => { paintHome(); $('draft-status').textContent = isSaved() ? '已保存' : '未保存'; }, () => {
    $('draft-status').textContent = '暂存失败';
  });
  return draftWrites;
}

function closeModels() {
  $('model-list').hidden = true;
  $('model').setAttribute('aria-expanded', 'false');
  $('model').removeAttribute('aria-activedescendant');
  activeIndex = -1;
}

function chooseModel(id) {
  $('model').value = id;
  closeModels();
  void persistDraft();
  $('model').focus();
}

function showModels(filter = '') {
  const matches = models.filter(id => id.toLowerCase().includes(filter.toLowerCase()));
  $('model-list').replaceChildren();
  activeIndex = -1;
  $('model').removeAttribute('aria-activedescendant');
  for (const [i, id] of matches.entries()) {
    const option = document.createElement('button');
    option.type = 'button'; option.role = 'option'; option.id = `model-option-${i}`;
    option.tabIndex = -1; option.textContent = id;
    option.setAttribute('aria-selected', 'false');
    option.addEventListener('mousedown', event => event.preventDefault());
    option.addEventListener('click', () => chooseModel(id));
    $('model-list').append(option);
  }
  if (!matches.length) {
    const empty = document.createElement('div'); empty.className = 'empty';
    empty.textContent = models.length ? '无匹配模型' : '暂无列表';
    $('model-list').append(empty);
  }
  $('model-list').hidden = false;
  $('model').setAttribute('aria-expanded', 'true');
}

function resetModels() {
  modelRequest?.abort(); modelRequest = null; pending = undefined; models = [];
  $('fetch-models').disabled = false; $('fetch-models').textContent = '获取模型';
  closeModels(); $('model-list').replaceChildren();
  $('model-status').textContent = '';
}

async function loadModels() {
  modelRequest?.abort();
  const controller = new AbortController(); modelRequest = controller;
  $('fetch-models').disabled = true; $('fetch-models').textContent = '获取中…';
  setStatus('model-status', '正在获取模型…');
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const result = await fetchModels(values(), controller.signal);
    if (modelRequest !== controller) return;
    models = result; pending = undefined;
    await persistDraft();
    if (modelRequest !== controller) return;
    $('model-status').textContent = `已获取 ${models.length} 个模型`;
    showModels();
  } catch (error) {
    if (modelRequest !== controller) return;
    pending = undefined; void persistDraft();
    setStatus('model-status', controller.signal.aborted ? '请求超时，请重试' : error.message, true);
  } finally {
    clearTimeout(timer);
    if (modelRequest === controller) {
      modelRequest = null; $('fetch-models').disabled = false; $('fetch-models').textContent = '获取模型';
    }
  }
}

async function resetReaderForConfig(next) {
  if (isOptionsTab || !tabId || !config || fields.every(id => fieldValue(config, id) === fieldValue(next, id))) return;
  let state;
  try { state = await chrome.tabs.sendMessage(tabId, { type: 'status' }); } catch { return; }
  if (state?.total) paintReader(await chrome.tabs.sendMessage(tabId, { type: 'restore' }));
}

async function saveConfig() {
  const next = { ...values(), ...(config?.youtubeAuto ? { youtubeAuto: true } : {}) };
  await resetReaderForConfig(next);
  await chrome.storage.local.set({ config: next });
  config = next;
  pending = undefined;
  await persistDraft();
  paintHome();
  showView('home');
  tell('已保存');
}

async function authorize(action) {
  if (authorizing) return;
  authorizing = true;
  $('save').disabled = true;
  if (action === 'models') { $('fetch-models').disabled = true; $('fetch-models').textContent = '获取中…'; }
  try {
    $('provider-status').textContent = '';
    const current = values();
    if (!current.key) throw new Error('请先填写 API Key。');
    const origin = `${new URL(endpointURL(current.endpoint, current.protocol)).origin}/*`;
    pending = action;
    // 授权窗口可能关闭弹窗，因此先落盘；重开后根据授权状态继续操作。
    await persistDraft();
    const granted = await chrome.permissions.request({ origins: [origin] });
    if (pending !== action || fields.some(id => values()[id] !== current[id])) {
      pending = undefined; await persistDraft(); return;
    }
    if (!granted) throw new Error('未允许访问该接口，可重试授权。');
    if (action === 'models') await loadModels(); else await saveConfig();
  } catch (error) {
    pending = undefined; void persistDraft();
    if (action === 'models') setStatus('model-status', error.message, true);
    else $('provider-status').textContent = error.message;
  } finally {
    authorizing = false; $('save').disabled = false;
    if (!modelRequest) { $('fetch-models').disabled = false; $('fetch-models').textContent = '获取模型'; }
  }
}

async function init() {
  try {
    populateLanguages();
    const stored = await chrome.storage.local.get(['config', 'draft', 'subtitlePrefs']);
    config = stored.config;
    if (stored.subtitlePrefs) {
      subtitlePrefs = {
        showOriginal: typeof stored.subtitlePrefs.showOriginal === 'boolean' ? stored.subtitlePrefs.showOriginal : true,
        fontSize: Math.max(14, Math.min(40, Math.round(Number(stored.subtitlePrefs.fontSize) || 22)))
      };
    }
    const draft = stored.draft;
    const initial = draft?.values || config;
    if (initial) fields.forEach(id => { if ($(id)) $(id).value = fieldValue(initial, id); });
    paintTemperature();
    models = draft?.models || []; pending = draft?.pending;
    if (models.length) $('model-status').textContent = `已获取 ${models.length} 个模型`;
    $('draft-status').textContent = isSaved() ? '已保存' : draft ? '未保存' : '';
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id;
    isOptionsTab = Boolean(tab?.url && tab.url.startsWith('chrome-extension://'));
    initialized = true; $('fields').disabled = false;
    paintHome();
    showView(!config || pending ? 'provider' : 'home');
    if (pending) {
      const action = pending; const snapshot = values();
      const allowed = await chrome.permissions.contains({ origins: [`${new URL(endpointURL(snapshot.endpoint, snapshot.protocol)).origin}/*`] });
      if (pending !== action || fields.some(id => values()[id] !== snapshot[id])) return;
      if (allowed) { if (pending === 'models') await loadModels(); else await saveConfig(); }
      else { pending = undefined; await persistDraft(); $('provider-status').textContent = '输入已恢复，请再次点击以授权接口'; }
    }
  } catch (error) { showView('provider'); $('provider-status').textContent = `恢复设置失败：${error.message}`; }
}

$('settings').addEventListener('input', event => {
  if (!initialized) return;
  if (['endpoint', 'key', 'protocol'].includes(event.target.id)) resetModels();
  if (event.target.id === 'temperature-slider') $('temperature').value = event.target.value;
  if (event.target.id === 'temperature' || event.target.id === 'temperature-slider') paintTemperature();
  if (event.target.id === 'systemPrompt') paintPromptPreview();
  void persistDraft();
});
$('protocol')?.addEventListener('change', () => {
  if (!initialized) return;
  resetModels();
  void persistDraft();
});
$('use-default-prompt')?.addEventListener('click', () => {
  $('systemPrompt').value = DEFAULT_SYSTEM_PROMPT;
  paintPromptPreview();
  void persistDraft();
  $('systemPrompt').focus();
});
$('reset-temperature').addEventListener('click', () => {
  $('temperature').value = '';
  paintTemperature();
  void persistDraft();
});
$('reset-prompt').addEventListener('click', () => {
  $('systemPrompt').value = '';
  paintPromptPreview();
  void persistDraft();
});
$('settings').addEventListener('submit', event => { event.preventDefault(); if ($('temperature').reportValidity()) void authorize('save'); });
$('fetch-models').addEventListener('click', () => authorize('models'));
$('toggle-models').addEventListener('click', () => {
  if ($('model-list').hidden) { $('model').focus(); showModels(); } else closeModels();
});
$('model').addEventListener('blur', event => {
  if (!event.relatedTarget?.closest('.combobox')) closeModels();
});
$('model').addEventListener('input', () => showModels($('model').value));
$('model').addEventListener('keydown', event => {
  if (event.key === 'Escape') { closeModels(); event.preventDefault(); return; }
  if (event.key === 'Tab') { closeModels(); return; }
  if (event.key === 'Enter' && !$('model-list').hidden) {
    event.preventDefault();
    const option = $('model-list').querySelectorAll('[role=option]')[activeIndex];
    if (option) chooseModel(option.textContent); else closeModels();
    return;
  }
  if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
  event.preventDefault();
  if ($('model-list').hidden) showModels();
  const options = [...$('model-list').querySelectorAll('[role=option]')];
  if (!options.length) return;
  activeIndex = activeIndex < 0 ? (event.key === 'ArrowDown' ? 0 : options.length - 1) : (activeIndex + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length;
  options.forEach((option, i) => option.setAttribute('aria-selected', String(i === activeIndex)));
  $('model').setAttribute('aria-activedescendant', options[activeIndex].id);
  options[activeIndex].scrollIntoView?.({ block: 'nearest' });
});
document.addEventListener('click', event => { if (!event.target.closest('.combobox') && event.target.id !== 'fetch-models') closeModels(); });

async function command(type) {
  try {
    if (type === 'start' && !config) throw new Error('请先保存接口设置。');
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    const state = await chrome.tabs.sendMessage(tabId, { type }); paintReader(state);
    if (type === 'start') {
      if (state.running) window.close();
      else tell(state.status || '未能启动翻译，请重试。', true);
    }
  } catch (error) { tell(error.message.includes('保存') ? error.message : '无法操作此页面，请打开普通网页文章。', true); }
}
for (const type of ['start', 'restore']) $(type).addEventListener('click', () => command(type));

function paintReader(state) {
  if (state.total || state.status === '已恢复原文') tell(state.status);
  $('start').textContent = state.failed ? '重试未完成的内容' : state.running ? '双语阅读已开启' : state.total ? '继续双语阅读' : '开启双语阅读';
  $('start').disabled = !!state.running && !state.failed;
}

setInterval(async () => {
  if (isOptionsTab || !tabId || !config || !$('provider-view').hidden) return;
  try { paintReader(await chrome.tabs.sendMessage(tabId, { type: 'status' })); } catch {}
}, 1000);
void init();
