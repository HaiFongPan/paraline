import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { endpointURL, DEFAULT_SYSTEM_PROMPT, buildSystemPrompt } from '../extension/api.js';
import { LANGUAGES } from '../extension/languages.js';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function setup(fetchModels, {granted=true, storage={}, request, sendMessage, executeScript} = {}) {
  const html = readFileSync(new URL('../extension/popup.html', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../extension/popup.js', import.meta.url), 'utf8');
  const dom = new JSDOM(html, {runScripts:'outside-only'});
  const win = dom.window;
  win.chrome = {
    storage:{local:{get:async()=>structuredClone(storage),set:async value=>{Object.assign(storage,structuredClone(value));}}},
    tabs:{query:async()=>[{id:1}],sendMessage:sendMessage || (async()=>({status:'尚未翻译'}))},
    scripting:{executeScript:executeScript || (async()=>[])},
    permissions:{request:request || (async()=>granted),contains:async()=>granted}
  };
  win.endpointURL = endpointURL;
  win.fetchModels = fetchModels;
  win.DEFAULT_SYSTEM_PROMPT = DEFAULT_SYSTEM_PROMPT;
  win.buildSystemPrompt = buildSystemPrompt;
  win.LANGUAGES = LANGUAGES;
  win.eval(source.replace(/^(?:import .*;\n)+/, ''));
  await tick();
  const $ = id=>win.document.getElementById(id);
  function input(id,value) { $(id).value=value; $(id).dispatchEvent(new win.Event('input',{bubbles:true})); }
  return {dom,win,$,storage,input};
}
test('单一模型框选择、搜索、手动输入及保存', async()=>{
  const {dom,win,$,storage,input}=await setup(async()=>['model-a','model-b']);
  try {
    input('endpoint','https://example.com/v1');input('key','test-key');input('model','custom');
    $('fetch-models').click(); await tick();
    assert.equal($('model').value,'custom');
    assert.equal($('model-list').hidden,false);
    assert.equal($('model-list').querySelectorAll('[role=option]').length,2);
    assert.equal($('model').tagName,'INPUT');
    assert.equal($('model').getAttribute('role'),'combobox');
    input('model','model-b');
    assert.equal($('model-list').querySelectorAll('[role=option]').length,1);
    $('model').dispatchEvent(new win.KeyboardEvent('keydown',{key:'ArrowDown'}));
    $('model').dispatchEvent(new win.KeyboardEvent('keydown',{key:'Enter'}));
    assert.equal($('model').value,'model-b');
    assert.equal($('model-list').hidden,true);
    $('settings').dispatchEvent(new win.Event('submit',{cancelable:true})); await tick();
    assert.equal(storage.config.model,'model-b');
    input('model','my-custom'); await tick();
    assert.equal(storage.draft.values.model,'my-custom');
    assert.equal(storage.config.model,'model-b');
  } finally { dom.window.close(); }
});
test('切换地址时取消旧请求并忽略迟到结果', async()=>{
  let finish;
  const {dom,$,input,storage}=await setup(()=>new Promise(resolve=>{finish=resolve;}));
  try {
    input('endpoint','https://example.com/v1');input('key','test-key');
    $('fetch-models').click(); await tick();
    assert.equal($('fetch-models').disabled,true);
    input('endpoint','https://other.example/v1');
    finish(['old-model']); await tick();
    assert.equal($('model-list').hidden,true);
    assert.equal($('model-list').children.length,0);
    assert.equal($('fetch-models').disabled,false);
    assert.deepEqual(storage.draft.models,[]);
  } finally { dom.window.close(); }
});
test('权限请求前草稿落盘，关闭重开后恢复字段并继续获取，列表也能恢复', async()=>{
  const storage={};
  const first=await setup(()=>{throw new Error('授权未返回，不应获取');},{storage,request:()=>{
    assert.equal(storage.draft.values.endpoint,'https://example.com/v1');
    assert.equal(storage.draft.values.key,'test-key');
    assert.equal(storage.draft.pending,'models');
    return new Promise(()=>{});
  }});
  first.input('endpoint','https://example.com/v1');first.input('key','test-key');first.input('model','custom');
  first.$('fetch-models').click();await tick();first.dom.window.close();
  let calls=0;
  const second=await setup(async()=>{calls++;return ['a','b'];},{storage});
  try {
    await tick();
    assert.equal(second.$('endpoint').value,'https://example.com/v1');
    assert.equal(second.$('key').value,'test-key');
    assert.equal(second.$('model').value,'custom');
    assert.equal(calls,1);
    assert.deepEqual(storage.draft.models,['a','b']);
    assert.equal(storage.config,undefined);
  } finally {second.dom.window.close();}
  const third=await setup(()=>{throw new Error('不应重复获取');},{storage});
  try {third.$('toggle-models').click();assert.equal(third.$('model-list').querySelectorAll('[role=option]').length,2);}
  finally {third.dom.window.close();}
});
test('拒绝域名授权不发请求，不丢输入，仍可手动填写', async()=>{
  const {dom,$,input,storage}=await setup(()=>{throw new Error('不应该发请求');},{granted:false});
  try {
    input('endpoint','https://example.com/v1');input('key','test-key');
    $('fetch-models').click(); await tick();
    assert.match($('model-status').textContent,/允许访问/);
    assert.equal($('model').disabled,false);
    assert.equal(storage.draft.values.key,'test-key');
    assert.equal(storage.draft.pending,undefined);
  } finally {dom.window.close();}
});
test('仅输入就关闭弹窗，重开保留草稿，不覆盖已保存配置',async()=>{
  const storage={config:{endpoint:'https://old.example/v1',key:'old-key',model:'old-model',language:'简体中文'}};
  const first=await setup(async()=>[],{storage});
  first.input('endpoint','https://new.example/v1');first.input('key','new-key');await tick();first.dom.window.close();
  const second=await setup(async()=>[],{storage});
  try {
    assert.equal(second.$('endpoint').value,'https://new.example/v1');
    assert.equal(second.$('key').value,'new-key');
    assert.equal(storage.config.key,'old-key');
  }finally{second.dom.window.close();}
});
test('首次进入服务页，保存后回首页；再次打开隐藏端点和密钥',async()=>{
 const storage={};
 const first=await setup(async()=>[],{storage});
 try {
  assert.equal(first.$('provider-view').hidden,false);assert.equal(first.$('home-view').hidden,true);
  first.input('endpoint','https://example.com/v1');first.input('key','test-key');first.input('model','test-model');
  first.$('settings').dispatchEvent(new first.win.Event('submit',{cancelable:true}));await tick();
  assert.equal(first.$('home-view').hidden,false);assert.equal(first.$('provider-view').hidden,true);
  assert.equal(first.$('current-model').textContent,'test-model');
 }finally{first.dom.window.close();}
 const second=await setup(async()=>[],{storage});
 try {
  assert.equal(second.$('provider-view').hidden,true);
  second.$('open-provider').click();assert.equal(second.$('provider-view').hidden,false);
  second.input('endpoint','https://new.example/v1');await tick();
  second.$('back-home').click();assert.equal(second.$('home-view').hidden,false);
  assert.equal(second.$('draft-notice').hidden,false);assert.equal(storage.config.endpoint,'https://example.com/v1');
  second.$('home-language').value='English';
  second.$('home-language').dispatchEvent(new second.win.Event('change'));await tick();
  assert.equal(storage.config.language,'English');assert.equal(storage.config.endpoint,'https://example.com/v1');
  assert.equal(storage.draft.values.endpoint,'https://new.example/v1');
 }finally{second.dom.window.close();}
});
test('自定义 System Prompt 暂存、保存、恢复默认，旧配置正常迁移且无停止按钮',async()=>{
 const storage={config:{endpoint:'https://example.com/v1',key:'test-key',model:'test-model',language:'简体中文'}};
 const first=await setup(async()=>[],{storage});
 try {
  assert.equal(first.$('stop'),null);assert.equal(first.$('draft-notice').hidden,true);
  first.$('open-provider').click();first.input('systemPrompt','workspace 统一译为工作空间');await tick();
  assert.equal(storage.draft.values.systemPrompt,'workspace 统一译为工作空间');
 }finally{first.dom.window.close();}
 const second=await setup(async()=>[],{storage});
 try {
  second.$('open-provider').click();assert.equal(second.$('systemPrompt').value,'workspace 统一译为工作空间');
  second.$('settings').dispatchEvent(new second.win.Event('submit',{cancelable:true}));await tick();
  assert.equal(storage.config.systemPrompt,'workspace 统一译为工作空间');
  second.$('open-provider').click();second.$('reset-prompt').click();await tick();
  assert.equal(storage.draft.values.systemPrompt,'');
  assert.equal(storage.config.systemPrompt,'workspace 统一译为工作空间');
  second.$('settings').dispatchEvent(new second.win.Event('submit',{cancelable:true}));await tick();
  assert.equal(storage.config.systemPrompt,'');
 }finally{second.dom.window.close();}
});
test('确认翻译已启动后关闭弹窗，未找到正文或注入失败则保留错误提示',async()=>{
 const config={endpoint:'https://example.com/v1',key:'test-key',model:'test-model',language:'简体中文'};
 for(const scenario of [
  {state:{status:'正在翻译附近内容',running:true,total:4},closes:1},
  {state:{status:'没有找到可翻译的文章正文',running:false,total:0},closes:0,error:/没有找到/},
  {executeScript:async()=>{throw new Error('禁止注入');},closes:0,error:/无法操作此页面/}
 ]) {
  const {win,$}=await setup(async()=>[],{storage:{config},sendMessage:async()=>scenario.state,executeScript:scenario.executeScript});
  const cleanup=win.close.bind(win);let closed=0;
  win.close=()=>{closed++;};
  try {
   $('start').click();await tick();
   assert.equal(closed,scenario.closes);
   if(scenario.error)assert.match($('status').textContent,scenario.error);
  }finally{cleanup();}
 }
});

test('设置页展示多语言选项与当前预置 Prompt，支持一键填入微调与完整协议预览', async () => {
  const storage = { config: { endpoint: 'https://example.com/v1', key: 'test-key', model: 'test-model', language: '简体中文' } };
  const { dom, win, $, input } = await setup(async () => [], { storage });
  try {
    const langOptions = [...$('home-language').options].map(o => o.value);
    assert.ok(langOptions.length >= 10);
    assert.ok(langOptions.includes('한국어') && langOptions.includes('Français') && langOptions.includes('Deutsch'));

    $('home-language').value = 'Français';
    $('home-language').dispatchEvent(new win.Event('change'));
    await tick();
    assert.equal(storage.config.language, 'Français');

    $('open-provider').click();
    assert.equal($('default-prompt-preview').textContent, DEFAULT_SYSTEM_PROMPT);
    assert.equal($('prompt-mode-badge').textContent, '默认');
    assert.match($('full-prompt-preview').textContent, /Français/);
    assert.match($('full-prompt-preview').textContent, /<translate>/);

    $('use-default-prompt').click();
    await tick();
    assert.equal($('systemPrompt').value, DEFAULT_SYSTEM_PROMPT);
    assert.equal($('prompt-mode-badge').textContent, '已覆盖');

    input('systemPrompt', '简洁学术风格');
    await tick();
    assert.match($('full-prompt-preview').textContent, /简洁学术风格/);

    $('reset-prompt').click();
    await tick();
    assert.equal($('systemPrompt').value, '');
    assert.equal($('prompt-mode-badge').textContent, '默认');

    $('protocol').value = 'anthropic';
    $('protocol').dispatchEvent(new win.Event('change', { bubbles: true }));
    await tick();
    assert.equal(storage.draft.values.protocol, 'anthropic');
    $('settings').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(storage.config.protocol, 'anthropic');
  } finally {
    dom.window.close();
  }
});

test('设置页开放采样温度：暂存、保存、滑块同步、恢复默认并兼容旧配置', async () => {
  const storage = { config: { endpoint: 'https://example.com/v1', key: 'test-key', model: 'test-model', language: '简体中文' } };
  const first = await setup(async () => [], { storage });
  try {
    first.$('open-provider').click();
    assert.equal(first.$('temperature').value, '');
    assert.equal(first.$('temperature-mode').textContent, '跟随接口默认');
    assert.equal(first.$('temperature-slider').dataset.default, 'true');

    first.input('temperature', '0.70');
    await tick();
    assert.equal(storage.draft.values.temperature, '0.7');
    assert.equal(first.$('temperature-slider').value, '0.7');
    assert.equal(first.$('temperature-mode').textContent, '自定义温度');

    first.input('temperature-slider', '0.3');
    await tick();
    assert.equal(first.$('temperature').value, '0.3');
    assert.equal(storage.draft.values.temperature, '0.3');

    first.$('settings').dispatchEvent(new first.win.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(storage.config.temperature, '0.3');
  } finally {
    first.dom.window.close();
  }

  const second = await setup(async () => [], { storage });
  try {
    second.$('open-provider').click();
    assert.equal(second.$('temperature').value, '0.3');
    assert.equal(second.$('temperature-slider').value, '0.3');
    assert.equal(second.$('temperature-mode').textContent, '自定义温度');

    second.$('reset-temperature').click();
    await tick();
    assert.equal(second.$('temperature').value, '');
    assert.equal(second.$('temperature-mode').textContent, '跟随接口默认');
    assert.equal(storage.draft.values.temperature, '');

    second.$('settings').dispatchEvent(new second.win.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(storage.config.temperature, '');
  } finally {
    second.dom.window.close();
  }
});

test('设置页支持 YouTube 自动启用授权、显示原语言与默认字幕字号保存', async () => {
  const requested = [];
  const storage = { config: { endpoint: 'https://example.com/v1', key: 'test-key', model: 'test-model', language: '简体中文' } };
  const { dom, win, $ } = await setup(async () => [], {
    storage,
    request: async opts => { requested.push(opts); return true; }
  });
  try {
    $('youtube-auto').checked = true;
    $('youtube-auto').dispatchEvent(new win.Event('change'));
    await tick();
    assert.deepEqual([...requested[0].origins], ['https://www.youtube.com/*']);
    assert.equal(storage.config.youtubeAuto, true);

    $('subtitle-show-original').checked = false;
    $('subtitle-show-original').dispatchEvent(new win.Event('change'));
    await tick();
    assert.equal(storage.subtitlePrefs.showOriginal, false);

    $('subtitle-font-size').value = '28';
    $('subtitle-font-size').dispatchEvent(new win.Event('input'));
    assert.equal($('subtitle-font-size-value').textContent, '28px');
    $('subtitle-font-size').dispatchEvent(new win.Event('change'));
    await tick();
    assert.equal(storage.subtitlePrefs.fontSize, 28);

    // 重新保存服务配置不丢失 youtubeAuto 开关。
    $('open-provider').click();
    $('settings').dispatchEvent(new win.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(storage.config.youtubeAuto, true);
  } finally {
    dom.window.close();
  }
});
