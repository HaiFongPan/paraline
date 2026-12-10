import { endpointURL, fetchModels, DEFAULT_SYSTEM_PROMPT, buildSystemPrompt } from './api.js';
import { LANGUAGES } from './languages.js';
const $ = id => document.getElementById(id);
const fields = ['protocol', 'endpoint', 'key', 'model', 'language', 'systemPrompt'];
const defaults = { protocol: 'auto', language: '简体中文' };
let tabId, isOptionsTab = false, config, modelRequest, pending;
let models = [];
let activeIndex = -1;
let initialized = false;
let authorizing = false;
let draftWrites = Promise.resolve();
const tell = text => { $('status').textContent = text; };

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

function paintPromptPreview() {
  const defaultPreview = $('default-prompt-preview');
  const fullPreview = $('full-prompt-preview');
  const badge = $('prompt-mode-badge');
  const custom = $('systemPrompt')?.value.trim() || '';
  const lang = $('language')?.value || config?.language || '简体中文';
  if (defaultPreview) defaultPreview.textContent = DEFAULT_SYSTEM_PROMPT;
  if (badge) {
    badge.textContent = custom ? '已自定义覆盖' : '生效中';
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
    tell(isOptionsTab ? '默认目标语言已保存，回到文章页点击插件图标即可开始翻译。' : '语言已保存，点击开启双语阅读');
  } catch (error) { paintHome(); tell(`语言保存失败：${error.message}`); }
});

const values = () => Object.fromEntries(fields.map(id => [id, ($(id)?.value ?? defaults[id] ?? '').trim()]));
const fieldValue = (obj, id) => (obj?.[id] ?? defaults[id] ?? '');
const isSaved = () => config && fields.every(id => values()[id] === fieldValue(config, id));

function persistDraft() {
  const draft = { values: values(), models, pending };
  // 逐次排队，避免快速输入时旧值覆盖新值；不依赖弹窗关闭事件。
  draftWrites = draftWrites.catch(() => {}).then(() => chrome.storage.local.set({ draft }));
  draftWrites.then(() => { paintHome(); $('draft-status').textContent = isSaved() ? '设置已保存' : '草稿已暂存'; }, () => {
    $('draft-status').textContent = '暂存失败，请重试';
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
    empty.textContent = models.length ? '无匹配项，可直接使用输入的模型名称' : '先获取模型列表，或直接输入名称';
    $('model-list').append(empty);
  }
  $('model-list').hidden = false;
  $('model').setAttribute('aria-expanded', 'true');
}

function resetModels() {
  modelRequest?.abort(); modelRequest = null; pending = undefined; models = [];
  $('fetch-models').disabled = false; $('fetch-models').textContent = '获取模型';
  closeModels(); $('model-list').replaceChildren();
  $('model-status').textContent = '可获取列表，也可直接输入模型名称。';
}

async function loadModels() {
  modelRequest?.abort();
  const controller = new AbortController(); modelRequest = controller;
  $('fetch-models').disabled = true; $('fetch-models').textContent = '获取中…';
  $('model-status').textContent = '正在获取模型…';
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const result = await fetchModels(values(), controller.signal);
    if (modelRequest !== controller) return;
    models = result; pending = undefined;
    await persistDraft();
    if (modelRequest !== controller) return;
    $('model-status').textContent = `已获取 ${models.length} 个模型，可输入关键词筛选。`;
    showModels();
  } catch (error) {
    if (modelRequest !== controller) return;
    pending = undefined; void persistDraft();
    $('model-status').textContent = controller.signal.aborted ? '请求超时，可重试或手动输入。' : `${error.message} 可手动输入。`;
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
  const next = values();
  await resetReaderForConfig(next);
  await chrome.storage.local.set({ config: next });
  config = next;
  pending = undefined;
  await persistDraft();
  paintHome();
  showView('home');
  tell(isOptionsTab ? '服务已保存 · 切回文章页点击工具栏「Paraline」图标即可开始翻译。' : '服务已保存，可以开始翻译');
}

async function authorize(action) {
  if (authorizing) return;
  authorizing = true;
  $('save').disabled = true;
  if (action === 'models') { $('fetch-models').disabled = true; $('fetch-models').textContent = '获取中…'; }
  try {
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
    if (action === 'models') $('model-status').textContent = error.message;
    else $('provider-status').textContent = error.message;
  } finally {
    authorizing = false; $('save').disabled = false;
    if (!modelRequest) { $('fetch-models').disabled = false; $('fetch-models').textContent = '获取模型'; }
  }
}

async function init() {
  try {
    populateLanguages();
    const stored = await chrome.storage.local.get(['config', 'draft']);
    config = stored.config;
    const draft = stored.draft;
    const initial = draft?.values || config;
    if (initial) fields.forEach(id => { if ($(id)) $(id).value = fieldValue(initial, id); });
    models = draft?.models || []; pending = draft?.pending;
    if (models.length) $('model-status').textContent = `已获取 ${models.length} 个模型，可输入关键词筛选。`;
    $('draft-status').textContent = isSaved() ? '设置已保存' : draft ? '已恢复暂存内容' : '输入会自动暂存到本机';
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
  $('provider-status').textContent = '已填入预置默认提示词，可按需修改后保存';
});
$('reset-prompt').addEventListener('click', () => {
  $('systemPrompt').value = '';
  paintPromptPreview();
  void persistDraft();
  $('provider-status').textContent = '已恢复默认提示词，保存后生效';
});
$('settings').addEventListener('submit', event => { event.preventDefault(); void authorize('save'); });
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
      else tell(state.status || '未能启动翻译，请重试。');
    }
  } catch (error) { tell(error.message.includes('保存') ? error.message : '无法操作此页面，请打开普通网页文章。'); }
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
