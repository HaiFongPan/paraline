import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchModels } from '../extension/api.js';

test('基础地址与完整翻译地址均请求同级 models，携带认证并整理模型 ID', async () => {
  for (const endpoint of ['https://example.com/custom/v1/', 'https://example.com/custom/v1/chat/completions']) {
    const result = await fetchModels({ endpoint, key: 'test-key' }, undefined, async (url, options) => {
      assert.equal(url, 'https://example.com/custom/v1/models');
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, 'Bearer test-key');
      assert.equal(options.redirect, 'error');
      return Response.json({ data: [{id:'b'}, {id:'a'}, {id:'b'}, {}, {id:42}, {id:''}] });
    });
    assert.deepEqual(result, ['a', 'b']);
  }
});
test('模型列表处理缺少 Key、认证错误、不支持、空列表和异常结构', async () => {
  const config = { endpoint:'https://example.com/v1', key:'test-key' };
  await assert.rejects(fetchModels({...config, key:''}), /Key/);
  for (const status of [401,403,404,429,500]) {
    await assert.rejects(fetchModels(config, undefined, async()=>new Response('', {status})), new RegExp(String(status)));
  }
  for (const body of [{data:[]}, {}, {data:'invalid'}]) {
    await assert.rejects(fetchModels(config, undefined, async()=>Response.json(body)), /模型/);
  }
});
