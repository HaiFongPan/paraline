import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  detectProtocol,
  endpointURL,
  modelsURL,
  translate,
  translateStream,
  createThinkFilter,
  resetCapabilityCache
} from '../extension/api.js';
import {
  collectArticle,
  translatedFragment,
  safeTranslatedFragment,
  renderStreamingFragment
} from '../extension/article.js';

function sseResponse(events) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' }
  });
}

test('兼容 Chat / Responses / Anthropic 地址识别与补全，拒绝不安全的远程 HTTP', () => {
  assert.equal(endpointURL('https://example.com/v1/'), 'https://example.com/v1/chat/completions');
  assert.equal(endpointURL('https://example.com/v1/chat/completions'), 'https://example.com/v1/chat/completions');
  assert.equal(endpointURL('https://example.com/v1/responses'), 'https://example.com/v1/responses');
  assert.equal(endpointURL('https://example.com/v1', 'responses'), 'https://example.com/v1/responses');
  assert.equal(endpointURL('https://example.com/v1/messages'), 'https://example.com/v1/messages');
  assert.equal(endpointURL('https://api.anthropic.com'), 'https://api.anthropic.com/v1/messages');
  assert.equal(endpointURL('https://api.anthropic.com/v1'), 'https://api.anthropic.com/v1/messages');
  assert.equal(endpointURL('https://proxy.example.com/v1', 'anthropic'), 'https://proxy.example.com/v1/messages');

  assert.equal(detectProtocol('https://example.com/v1/responses'), 'responses');
  assert.equal(detectProtocol('https://example.com/v1/messages'), 'anthropic');
  assert.equal(detectProtocol('https://api.anthropic.com/v1'), 'anthropic');
  assert.equal(detectProtocol('https://example.com/v1', 'responses'), 'responses');
  assert.equal(modelsURL('https://example.com/v1/responses'), 'https://example.com/v1/models');
  assert.equal(modelsURL('https://api.anthropic.com'), 'https://api.anthropic.com/v1/models');

  assert.throws(() => endpointURL('http://example.com/v1'));
  assert.equal(endpointURL('http://localhost:8000/v1'), 'http://localhost:8000/v1/chat/completions');
});

test('优先文章正文，排除侧栏元数据、相关文章卡片、导航、交互演示和代码块', () => {
  const html = `
    <main>
      <nav><p>导航</p></nav>
      <article class="BlogPostDetail__article">
        <header class="DetailHero__hero">
          <h1>标题</h1>
          <ul class="DetailSidebar__sidebar">
            <li class="DetailSidebar__item">Category Best practices</li>
            <li class="DetailSidebar__item">Authors Alice, Bob</li>
          </ul>
        </header>
        <div class="ArticleLayout__content">
          <p>前言内容</p>
          <h2>章节</h2>
          <p>正文内容</p>
          <section role="region" tabindex="0"><p>演示对话</p></section>
          <div class="CodeBlock__block"><button>Copy</button><pre>const x = 1;</pre></div>
          <p hidden>隐藏</p>
        </div>
        <section class="RelatedPosts__root">
          <header class="RelatedPosts__header">
            <h2>Related articles</h2>
            <p>Explore more posts.</p>
          </header>
          <a href="/other" class="ResourceCard__card">
            <h3>Other post</h3>
            <p>Excerpt text.</p>
          </a>
        </section>
      </article>
      <p>相关文章</p>
    </main>
  `;
  const doc = new JSDOM(html).window.document;
  const { blocks, jobs } = collectArticle(doc);
  assert.deepEqual(blocks.map(b => b.node.textContent.trim()), ['标题', '前言内容', '章节', '正文内容']);
  assert.equal(jobs.length, 4);
  assert.deepEqual(jobs.map(j => j.payload.html), ['标题', '前言内容', '章节', '正文内容']);
  assert.equal(jobs[3].payload.context, '章节');
});

test('安全还原强调、链接、列表行内格式与不透明代码，流式与容错均不泄露非法 HTML', () => {
  const doc = new JSDOM('<article><ul><li><strong>API</strong>: <em>read</em> <a href="https://example.com" onclick="bad()">docs</a> <code>x&lt;y</code></li></ul></article>').window.document;
  const { blocks } = collectArticle(doc);
  const part = blocks[0].parts[0];
  assert.equal(blocks.length, 1);

  const result = translatedFragment(part, part.html.replace('read', '阅读').replace('docs', '文档'), doc);
  assert.equal(result.querySelector('strong').textContent, 'API');
  assert.equal(result.querySelector('em').textContent, '阅读');
  assert.equal(result.querySelector('a').href, 'https://example.com/');
  assert.equal(result.querySelector('a').hasAttribute('onclick'), false);
  assert.equal(result.querySelector('code').textContent, 'x<y');

  assert.throws(() => translatedFragment(part, '丢了所有标记', doc), /不完整/);
  assert.throws(() => translatedFragment(part, part.html + '<img src=x onerror=bad()>', doc), /额外 HTML/);

  // 宽容模式允许偶发缺失装饰标签，但仍严格拒绝外部 HTML 注入。
  const degraded = safeTranslatedFragment(part, '<i0>API</i0>：阅读 <i2>文档</i2> <i3></i3>', doc);
  assert.equal(degraded.querySelector('strong').textContent, 'API');
  assert.equal(degraded.querySelector('code').textContent, 'x<y');
  assert.throws(() => safeTranslatedFragment(part, '<i0>API</i0><img src=x onerror=bad()>', doc), /额外 HTML/);

  // 流式阶段自动隐藏半截未闭合标签。
  const streaming = renderStreamingFragment(part, '<i0>API</i0>：阅读 <i2>文', doc);
  assert.equal(streaming.textContent, 'API：阅读 文');
  const partialTag = renderStreamingFragment(part, '<i0>API</i0>：正在输出<i', doc);
  assert.equal(partialTag.textContent, 'API：正在输出');
});

test('长段拆分不丢文字，标签和 Unicode 字符保持完整', () => {
  const text = '长段落😀。'.repeat(120);
  const doc = new JSDOM(`<article><p><strong>${text}</strong> &amp; tail</p></article>`).window.document;
  const { blocks, jobs } = collectArticle(doc, 180);
  assert.ok(jobs.length > 1);
  assert.equal(jobs.length, blocks[0].parts.length);
  const result = blocks[0].parts.map(p => translatedFragment(p, p.html, doc).textContent).join('');
  assert.equal(result, text + ' & tail');
});

test('嵌套列表和引用不重复提取', () => {
  const doc = new JSDOM('<article><ul><li>父项目<ul><li>子项目</li></ul></li></ul><blockquote><p>引文</p></blockquote></article>').window.document;
  assert.deepEqual(collectArticle(doc).blocks.map(b => b.parts.map(p => p.html).join('')), ['父项目', '子项目', '引文']);
});

test('支持 X Articles（Draft.js）普通正文段落、主标题、行内链接，并排除配图、代码块、编辑框和评论区', () => {
  const html = `
    <main>
      <article data-testid="tweet">
        <div data-testid="twitterArticleReadView">
          <div data-testid="twitter-article-title"><span>AI 10X acceleration in 2027</span></div>
          <div data-testid="twitterArticleRichTextView">
            <div data-contents="true">
              <div class="longform-unstyled" data-block="true" data-offset-key="p1-0-0">
                <div class="public-DraftStyleDefault-block public-DraftStyleDefault-ltr"><span><span data-text="true">Everything continues to accelerate in AI, and </span></span><div><a href="https://example.com/a"><span><span data-text="true">each year feels like 2 or 3 years</span></span></a></div><span><span data-text="true">.</span></span></div>
              </div>
              <div class="longform-unstyled" data-block="true" data-offset-key="p2-0-0">
                <div class="public-DraftStyleDefault-block"><span data-text="true">This is a special time.</span></div>
              </div>
              <div class="longform-unstyled" data-block="true" data-offset-key="empty-0-0">
                <div class="public-DraftStyleDefault-block"><br data-text="true"></div>
              </div>
              <section data-block="true" contenteditable="false">
                <a href="/media/1"><div data-testid="tweetPhoto"><img alt="图像" src="https://pbs.twimg.com/a.jpg"></div></a>
              </section>
              <div>
                <h2 class="longform-header-two" data-block="true">
                  <div class="public-DraftStyleDefault-block"><span data-text="true">Ramp into the singularity</span></div>
                </h2>
              </div>
              <div class="longform-unstyled" data-block="true" data-offset-key="p3-0-0">
                <div class="public-DraftStyleDefault-block">
                  <span><span data-text="true">November 2025 was pivotal.</span></span>
                </div>
              </div>
              <ol>
                <li class="longform-ordered-list-item" data-block="true">
                  <div class="public-DraftStyleDefault-block"><span data-text="true">Understanding gap.</span></div>
                </li>
              </ol>
              <div class="longform-code-block" data-block="true"><div class="public-DraftStyleDefault-block"><span data-text="true">const x = 1;</span></div></div>
              <div data-testid="markdown-code-block"><div class="longform-unstyled" data-block="true"><span>const y = 2;</span></div></div>
              <div class="longform-atomic" data-block="true"><span>Embedded card</span></div>
              <div contenteditable="true"><div class="longform-unstyled" data-block="true"><span>Draft reply</span></div></div>
            </div>
          </div>
        </div>
      </article>
      <article data-testid="tweet"><p>评论区的一段很长很长的回复文本，不应混入文章正文。</p></article>
    </main>
  `;
  const doc = new JSDOM(html).window.document;
  const { blocks, jobs } = collectArticle(doc);
  assert.deepEqual(
    blocks.map(b => b.parts.map(p => p.html).join('')),
    [
      'AI 10X acceleration in 2027',
      'Everything continues to accelerate in AI, and <i0>each year feels like 2 or 3 years</i0>.',
      'This is a special time.',
      'Ramp into the singularity',
      'November 2025 was pivotal.',
      'Understanding gap.'
    ]
  );
  assert.equal(jobs[1].section, 'AI 10X acceleration in 2027');
  assert.equal(jobs[4].section, 'Ramp into the singularity');
  assert.equal(jobs[4].payload.context, 'Ramp into the singularity');

  // 确认行内链接可完整还原。
  const linkPart = blocks[1].parts[0];
  const frag = translatedFragment(linkPart, 'AI 仍在持续加速，并且<i0>每一年都像是两三年</i0>。', doc);
  assert.equal(frag.querySelector('a')?.href, 'https://example.com/a');
  assert.equal(frag.querySelector('a')?.textContent, '每一年都像是两三年');
});

test('默认携带 enable_thinking:false；400 不兼容时自动降级并缓存', async () => {
  resetCapabilityCache();
  const config = { endpoint: 'https://strict.example.com/v1', key: 'test-key', model: 'strict-model', language: '简体中文' };
  const payload = { title: 'Title', section: 'Heading', context: '', id: 'b0p0', html: 'Hello' };
  const seen = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    if ('enable_thinking' in body) return new Response('unknown param', { status: 400 });
    return Response.json({ choices: [{ message: { content: '你好' } }] });
  };
  assert.equal(await translate(config, payload, undefined, fetcher), '你好');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].enable_thinking, false);
  assert.equal('enable_thinking' in seen[1], false);

  // 第二次请求直接走降级缓存，不再多发一次 400 请求。
  assert.equal(await translate(config, payload, undefined, fetcher), '你好');
  assert.equal(seen.length, 3);
  assert.equal('enable_thinking' in seen[2], false);
});

test('可选 temperature 按协议写入请求体，留空保持接口默认并按协议上限收敛', async () => {
  const payload = { title: '', section: '', context: '', id: 'b0p0', html: 'Hello' };
  const seen = [];
  const capture = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body });
    if (url.endsWith('/messages')) {
      return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '译文' }] });
    }
    if (url.endsWith('/responses')) {
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '译文' }] }] });
    }
    return Response.json({ choices: [{ message: { content: '译文' } }] });
  };

  await translate({ endpoint: 'https://example.com/v1', key: 'k', model: 'm', temperature: '0' }, payload, undefined, capture);
  await translate({ endpoint: 'https://example.com/v1', key: 'k', model: 'm', temperature: '' }, payload, undefined, capture);
  await translate({ endpoint: 'https://example.com/v1', key: 'k', model: 'm', temperature: '0.7' }, payload, undefined, capture);
  await translate({ endpoint: 'https://example.com/v1', key: 'k', model: 'm', temperature: '3' }, payload, undefined, capture);
  await translate({ endpoint: 'https://example.com/v1', key: 'k', model: 'm', temperature: 'abc' }, payload, undefined, capture);
  assert.equal(seen[0].body.temperature, 0);
  assert.equal('temperature' in seen[1].body, false);
  assert.equal(seen[2].body.temperature, 0.7);
  assert.equal(seen[3].body.temperature, 2);
  assert.equal('temperature' in seen[4].body, false);

  seen.length = 0;
  await translate({ endpoint: 'https://example.com/v1', protocol: 'responses', key: 'k', model: 'm', temperature: '1.25' }, payload, undefined, capture);
  assert.equal(seen[0].body.temperature, 1.25);

  seen.length = 0;
  await translate({ endpoint: 'https://example.com/v1', protocol: 'anthropic', key: 'k', model: 'm', temperature: '1.6' }, payload, undefined, capture);
  await translate({ endpoint: 'https://example.com/v1', protocol: 'anthropic', key: 'k', model: 'm', temperature: '0.2' }, payload, undefined, capture);
  assert.equal(seen[0].body.temperature, 1);
  assert.equal(seen[1].body.temperature, 0.2);
});

test('流式翻译逐块回调、过滤跨分片 <think> 块并兼容 JSON 降级响应', async () => {
  resetCapabilityCache();
  const config = { endpoint: 'https://stream.example.com/v1', key: 'test-key', model: 'qwen3', language: '简体中文' };
  const payload = { title: 'T', section: 'S', context: '', id: 'b0p0', html: 'Hello world' };
  const deltas = [];
  const result = await translateStream(config, payload, {
    fetcher: async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.stream, true);
      assert.equal(body.enable_thinking, false);
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>内部思考过程</th"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"ink>\\n你好"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"，世界"}}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    },
    onDelta: (chunk, full) => deltas.push({ chunk, full })
  });
  assert.equal(result, '你好，世界');
  assert.deepEqual(deltas, [
    { chunk: '你好', full: '你好' },
    { chunk: '，世界', full: '你好，世界' }
  ]);

  // 兼容忽略 stream:true 的 JSON 代理。
  const jsonDeltas = [];
  const jsonRes = await translateStream(config, payload, {
    fetcher: async () => Response.json({ choices: [{ message: { content: '你好世界' } }] }),
    onDelta: (_chunk, full) => jsonDeltas.push(full)
  });
  assert.equal(jsonRes, '你好世界');
  assert.deepEqual(jsonDeltas, ['你好世界']);

  // ThinkFilter 直接单测。
  const filter = createThinkFilter();
  assert.equal(filter.push('普通开头'), '普通开头');
  assert.equal(filter.push('继续'), '继续');
});

test('支持 OpenAI Responses API 流式与非流式翻译', async () => {
  const config = { endpoint: 'https://api.openai.com/v1/responses', key: 'test-key', model: 'gpt-4.1-mini', language: '简体中文' };
  const payload = { title: 'Doc', section: 'Intro', context: '', id: 'b0p0', html: 'Hello responses' };
  const deltas = [];
  const streamed = await translateStream(config, payload, {
    history: [{ role: 'user', content: 'Prev' }, { role: 'assistant', content: '上文' }],
    fetcher: async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(init.headers.Authorization, 'Bearer test-key');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gpt-4.1-mini');
      assert.equal(body.stream, true);
      assert.match(body.instructions, /简体中文/);
      assert.equal(body.input.length, 3);
      assert.match(body.input[2].content, /Hello responses/);
      return sseResponse([
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你好，"}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Responses"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n'
      ]);
    },
    onDelta: (chunk, full) => deltas.push({ chunk, full })
  });
  assert.equal(streamed, '你好，Responses');
  assert.deepEqual(deltas, [
    { chunk: '你好，', full: '你好，' },
    { chunk: 'Responses', full: '你好，Responses' }
  ]);

  const nonStream = await translate(
    { endpoint: 'https://proxy.example.com/v1', protocol: 'responses', key: 'test-key', model: 'gpt-4.1-mini', language: '简体中文' },
    payload,
    undefined,
    async (url, init) => {
      assert.equal(url, 'https://proxy.example.com/v1/responses');
      assert.equal(JSON.parse(init.body).stream, false);
      return Response.json({
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '非流式译文' }] }]
      });
    }
  );
  assert.equal(nonStream, '非流式译文');
});

test('支持 Anthropic Messages API 流式与非流式翻译并携带正确请求头', async () => {
  const config = { endpoint: 'https://api.anthropic.com/v1', key: 'ant-key', model: 'claude-sonnet-4-5', language: '简体中文' };
  const payload = { title: 'Doc', section: 'Intro', context: '', id: 'b0p0', html: 'Hello Claude' };
  const deltas = [];
  const streamed = await translateStream(config, payload, {
    fetcher: async (url, init) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(init.headers['x-api-key'], 'ant-key');
      assert.equal(init.headers['anthropic-version'], '2023-06-01');
      assert.equal(init.headers['anthropic-dangerous-direct-browser-access'], 'true');
      assert.equal(init.headers.Authorization, undefined);
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'claude-sonnet-4-5');
      assert.equal(body.max_tokens, 4096);
      assert.equal(body.stream, true);
      assert.match(body.system, /简体中文/);
      assert.equal(body.messages.length, 1);
      return sseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"skip me"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"你好，"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Claude"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'
      ]);
    },
    onDelta: (chunk, full) => deltas.push({ chunk, full })
  });
  assert.equal(streamed, '你好，Claude');
  assert.deepEqual(deltas, [
    { chunk: '你好，', full: '你好，' },
    { chunk: 'Claude', full: '你好，Claude' }
  ]);

  const nonStream = await translate(
    { endpoint: 'https://proxy.example.com/v1/messages', key: 'ant-key', model: 'claude-haiku-4-5', language: '简体中文' },
    payload,
    undefined,
    async (url, init) => {
      assert.equal(url, 'https://proxy.example.com/v1/messages');
      assert.equal(init.headers['x-api-key'], 'ant-key');
      return Response.json({
        stop_reason: 'end_turn',
        content: [
          { type: 'thinking', thinking: 'internal' },
          { type: 'text', text: '非流式 Claude 译文' }
        ]
      });
    }
  );
  assert.equal(nonStream, '非流式 Claude 译文');
});
