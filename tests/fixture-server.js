import http from 'node:http';

const article = '<!doctype html><html lang="en"><title>翻译测试文章</title><body><nav><p>Navigation</p></nav><article><header><h1>A quiet morning</h1><ul class="DetailSidebar"><li>Date June 3</li></ul></header><p>The town wakes up slowly.</p><h2>By the river</h2><p>People walk along the river.</p><section class="RelatedPosts"><h2>Related</h2><a href="/x"><h3>Other</h3></a></section></article></body></html>';
const stats = { requests: [], active: 0, maxActive: 0 };

function mockTranslation(html) {
  if (html === 'A quiet morning') return '宁静的清晨';
  if (html === 'The town wakes up slowly.') return '小镇慢慢苏醒。';
  if (html === 'By the river') return '河畔';
  if (html === 'People walk along the river.') return '人们沿着河岸散步。';
  return html.split(/(<\/?i\d+>)/g).map(s => s.startsWith('<') || !s.trim() ? s : '这是一段用于检查双语排版的样例译文。'.repeat(Math.max(1, Math.ceil(s.length / 55)))).join('');
}

http.createServer(async (req, res) => {
  if (req.url === '/stats') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(stats));
    return;
  }
  if (req.url === '/v1/models' || req.url === '/v1/chat/completions') {
    if (req.headers.authorization !== 'Bearer test-key') { res.writeHead(401).end(); return; }
    if (req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'test-model' }, { id: 'test-model-2' }] }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    const messages = parsed.messages;
    const source = messages.at(-1).content;
    const translated = mockTranslation(source);
    stats.requests.push({
      stream: Boolean(parsed.stream),
      enable_thinking: parsed.enable_thinking,
      source,
      roles: messages.map(m => m.role),
      historyTurns: (messages.length - 2) / 2
    });
    stats.active++;
    stats.maxActive = Math.max(stats.active, stats.maxActive);

    if (parsed.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      const pieces = [...translated];
      let i = 0;
      const timer = setInterval(() => {
        const chunk = pieces.slice(i, i + 4).join('');
        i += 4;
        if (chunk) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`);
        }
        if (i >= pieces.length) {
          clearInterval(timer);
          stats.active--;
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 40);
      return;
    }

    res.setHeader('Content-Type', 'application/json');
    setTimeout(() => {
      stats.active--;
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: translated } }] }));
    }, 300);
  } else {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(article);
  }
}).listen(18765, '127.0.0.1', () => console.log('测试服务 http://127.0.0.1:18765'));
