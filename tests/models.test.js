import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchModels } from '../extension/api.js';

test('基础地址与完整翻译地址（Chat/Responses/Anthropic）均请求同级 models，携带对应认证并整理模型 ID', async () => {
  for (const endpoint of [
    'https://example.com/custom/v1/',
    'https://example.com/custom/v1/chat/completions',
    'https://example.com/custom/v1/responses'
  ]) {
    const result = await fetchModels({ endpoint, key: 'test-key' }, undefined, async (url, options) => {
      assert.equal(url, 'https://example.com/custom/v1/models');
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, 'Bearer test-key');
      assert.equal(options.redirect, 'error');
      return Response.json({ data: [{id:'b'}, {id:'a'}, {id:'b'}, {}, {id:42}, {id:''}] });
    });
    assert.deepEqual(result, ['a', 'b']);
  }

  const antModels = await fetchModels(
    { endpoint: 'https://api.anthropic.com/v1/messages', key: 'ant-key' },
    undefined,
    async (url, options) => {
      assert.equal(url, 'https://api.anthropic.com/v1/models');
      assert.equal(options.headers['x-api-key'], 'ant-key');
      assert.equal(options.headers['anthropic-version'], '2023-06-01');
      assert.equal(options.headers.Authorization, undefined);
      return Response.json({ data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }] });
    }
  );
  assert.deepEqual(antModels, ['claude-haiku-4-5', 'claude-sonnet-4-5']);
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
