const BLOCKS = 'h1,h2,h3,h4,h5,h6,p,li,blockquote,td,figcaption,div[data-block="true"],[data-testid="twitter-article-title"]';
const IGNORED = 'nav,aside,footer,form,button,pre,script,style,svg,canvas,iframe,details,dialog,template,[role="dialog"],[role="navigation"],[role="complementary"],[role="contentinfo"],[role="search"],[role="banner"],[role="menu"],[role="menubar"],[role="tablist"],[role="toolbar"],[role="region"][tabindex],[aria-live],[hidden],[aria-hidden="true"],[contenteditable="true"],[data-testid="markdown-code-block"],[data-quiet-translate]';
const INLINE = new Set(['A','STRONG','B','EM','I','CODE','KBD','SUP','SUB','S','MARK','BR']);
const NON_ARTICLE_TOKENS = new Set([
  'sidebar', 'related', 'relatedposts', 'relatedarticles', 'recommend', 'recommended',
  'recommendation', 'recommendations', 'breadcrumb', 'breadcrumbs', 'toc', 'chapternav',
  'newsletter', 'subscribe', 'signup', 'comments', 'commentlist', 'disqus', 'cookie',
  'cookies', 'consent', 'share', 'sharebar', 'social', 'promo', 'promotion', 'banner',
  'byline', 'metabar', 'metalist', 'authorbio', 'authorcard', 'taglist', 'pagination',
  'pager', 'codeblock', 'prism', 'shiki', 'hljs', 'resourcecard', 'postcard', 'articlecard',
  'cardgrid'
]);
const NON_ARTICLE_PHRASES = [
  'table-of-contents', 'more-posts', 'more-articles', 'further-reading', 'read-next',
  'read-more', 'up-next', 'post-meta', 'article-meta', 'author-bio', 'author-card',
  'tag-list', 'code-block', 'chapter-nav', 'detail-sidebar', 'related-posts',
  'related-articles', 'resource-card'
];

const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescape = text => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function extractAttrTokens(el) {
  const raw = `${el.id || ''} ${typeof el.className === 'string' ? el.className : ''}`.trim();
  if (!raw) return { tokens: [], normalized: '' };
  const splitCamel = raw.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const normalized = splitCamel.replace(/[^a-z0-9]+/g, '-');
  const tokens = normalized.split('-').filter(Boolean);
  return { tokens, normalized };
}

function isNonArticleElement(el, root, rootTextLen) {
  if (!el || el === root || ['HTML', 'BODY', 'MAIN', 'ARTICLE'].includes(el.tagName)) return false;
  const { tokens, normalized } = extractAttrTokens(el);
  if (!tokens.length) return false;
  const matched = tokens.some(t => NON_ARTICLE_TOKENS.has(t)) ||
    NON_ARTICLE_PHRASES.some(p => normalized.includes(p));
  if (!matched) return false;
  // 安全阀：如果该容器包含了文章主体的大部分文本，不将其误判为侧栏或推荐区。
  const len = el.textContent?.length || 0;
  if (rootTextLen > 0 && len > 800 && len / rootTextLen > 0.45) return false;
  return true;
}

function isInsideNonArticle(node, root, rootTextLen) {
  for (let cur = node; cur && cur !== root; cur = cur.parentElement) {
    if (isNonArticleElement(cur, root, rootTextLen)) return true;
  }
  return false;
}

function isInHeaderMetadata(node, root) {
  const header = node.closest('header');
  if (!header || !root.contains(header)) return false;
  if (node.tagName === 'H1') return false;
  if (node.closest('ul,ol')) return true;
  if (/^H[2-6]$/.test(node.tagName)) return true;
  // header 内的短文本通常是分类、日期、作者、阅读时间等元数据；较长段落保留为导语/副标题。
  const text = node.textContent.trim();
  return text.length < 25;
}

function hasTranslatableText(html) {
  const plain = unescape(html.replace(/<\/?i\d+>/g, '')).trim();
  if (!plain) return false;
  return /[\p{L}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(plain);
}

function serialize(node, templates) {
  if (node.nodeType === 3) return escape(node.textContent);
  if (node.nodeType !== 1 || node.matches(IGNORED) || node.matches(BLOCKS)) return '';
  const content = () => [...node.childNodes].map(child => serialize(child, templates)).join('');
  if (!INLINE.has(node.tagName)) return content();
  const id = `i${Object.keys(templates).length}`;
  templates[id] = node;
  // 行内代码作为不透明占位符，防止模型改写命令、字段名和标识符。
  return `<${id}>${['CODE','KBD','BR'].includes(node.tagName) ? '' : content()}</${id}>`;
}

function splitMarkup(html, limit) {
  const pieces = []; let current = ''; const stack = [];
  const flush = () => {
    if (!current) return;
    pieces.push(current + [...stack].reverse().map(tag => `</${tag}>`).join(''));
    current = stack.map(tag => `<${tag}>`).join('');
  };
  for (const token of html.match(/<\/?i\d+>|&(?:amp|lt|gt);|[^<&]+|[<&]/g) || []) {
    if (token.startsWith('<i')) { stack.push(token.slice(1, -1)); current += token; }
    else if (token.startsWith('</i')) { stack.pop(); current += token; }
    else {
      // 优先在句末切分；极长句按 Unicode 字符切分，不截断标签或转义实体。
      const sentences = token.startsWith('&') ? [token] : token.match(/[^.!?。！？]+[.!?。！？]*|[.!?。！？]+/g) || [token];
      for (const sentence of sentences) {
        for (const character of sentence.startsWith('&') ? [sentence] : [...sentence]) {
          if (current.length >= limit && !/^((<i\d+>))*$/.test(current)) flush();
          current += character;
        }
        if (current.length >= limit * 0.75) flush();
      }
    }
  }
  if (current && !/^((<i\d+>))*$/.test(current)) flush();
  return pieces;
}

function isHeadingBlock(node) {
  return /^H[1-6]$/.test(node.tagName) || node.dataset?.testid === 'twitter-article-title';
}

function isSkippedDraftBlock(node) {
  if (node.tagName !== 'DIV' || node.getAttribute('data-block') !== 'true') return false;
  if (node.getAttribute('contenteditable') === 'false') return true;
  if (node.classList?.contains('longform-atomic') || node.classList?.contains('longform-code-block')) return true;
  return false;
}

function selectArticleRoot(doc) {
  const xArticle = [...doc.querySelectorAll('[data-testid="twitterArticleReadView"]')].filter(el => !el.closest(IGNORED));
  if (xArticle.length) {
    return xArticle.sort((a, b) => b.textContent.length - a.textContent.length)[0];
  }
  const articles = [...doc.querySelectorAll('article')].filter(el => !el.closest(IGNORED));
  if (articles.length) {
    return articles.sort((a, b) => b.textContent.length - a.textContent.length)[0];
  }
  const mains = [...doc.querySelectorAll('main,[role="main"]')].filter(el => !el.closest(IGNORED));
  if (mains.length) {
    return mains.sort((a, b) => b.textContent.length - a.textContent.length)[0];
  }
  return doc.body;
}

export function collectArticle(doc, limit = 1600) {
  const root = selectArticleRoot(doc);
  if (!root) return { blocks: [], jobs: [] };
  const rootTextLen = root.textContent?.length || 0;
  const blocks = [];
  let section = doc.title || '';
  let sectionIndex = 0;

  for (const node of root.querySelectorAll(BLOCKS)) {
    if (node.closest(IGNORED)) continue;
    if (isSkippedDraftBlock(node)) continue;
    // 被 <a> 整体包裹的块通常是相关文章或导航卡片，不属于文章正文。
    if (node.closest('a[href]')) continue;
    if (isInsideNonArticle(node, root, rootTextLen)) continue;
    if (isInHeaderMetadata(node, root)) continue;

    let visible = true;
    for (let parent = node; parent; parent = parent.parentElement) {
      const style = doc.defaultView?.getComputedStyle(parent);
      if (style?.display === 'none' || style?.visibility === 'hidden') { visible = false; break; }
    }
    if (!visible) continue;

    const templates = {};
    const html = [...node.childNodes].map(child => serialize(child, templates)).join('').trim();
    if (!html || !hasTranslatableText(html)) continue;
    if (isHeadingBlock(node)) { section = node.textContent.trim(); sectionIndex++; }

    const block = {
      id: `b${blocks.length}`,
      node,
      templates,
      section,
      sectionIndex,
      parts: [],
      translations: new Map()
    };
    block.parts = splitMarkup(html, limit).map((part, i) => ({ id: `${block.id}p${i}`, html: part, block }));
    blocks.push(block);
  }

  // 每段（或超长段的单个 part）独立为一个流式任务，实现真正的一段一段快速输出。
  const jobs = [];
  for (let bi = 0; bi < blocks.length; bi++) {
    const block = blocks[bi];
    const prevBlock = bi > 0 && blocks[bi - 1].sectionIndex === block.sectionIndex ? blocks[bi - 1] : null;
    const context = prevBlock ? prevBlock.node.textContent.trim().slice(0, 400) : '';
    for (const part of block.parts) {
      jobs.push({
        id: part.id,
        section: block.section,
        sectionIndex: block.sectionIndex,
        block,
        part,
        parts: [part],
        state: 'waiting',
        attempts: 0,
        payload: {
          title: doc.title || '',
          section: block.section,
          context,
          id: part.id,
          html: part.html
        }
      });
    }
  }
  return { blocks, jobs };
}

function createInlineElement(original, doc) {
  const element = doc.createElement(original.tagName.toLowerCase());
  if (original.tagName === 'A') {
    const href = original.href;
    if (/^(https?:|mailto:)/i.test(href)) element.setAttribute('href', href);
    const style = doc.defaultView?.getComputedStyle(original);
    if (style) {
      element.style.color = style.color;
      element.style.textDecorationStyle = style.textDecorationStyle;
    }
  }
  if (['CODE', 'KBD'].includes(original.tagName)) element.textContent = original.textContent;
  return element;
}

export function translatedFragment(part, html, doc) {
  const source = part.html.match(/<\/?i\d+>/g) || [];
  const target = html.match(/<\/?i\d+>/g) || [];
  // 允许模型调整强调和链接的位置，但必须保留原有标记及正确的嵌套。
  if (source.slice().sort().join() !== target.slice().sort().join()) throw new Error('译文格式标记不完整');
  const fragment = doc.createDocumentFragment();
  const stack = [{ node: fragment, id: null, opaque: false }];
  for (const token of html.split(/(<\/?i\d+>)/g)) {
    if (!token) continue;
    const open = token.match(/^<(i\d+)>$/);
    const close = token.match(/^<\/(i\d+)>$/);
    if (open) {
      const original = part.block.templates[open[1]];
      if (!original) throw new Error('译文包含未知格式标记');
      const element = createInlineElement(original, doc);
      stack.at(-1).node.append(element);
      stack.push({ node: element, id: open[1], opaque: ['CODE', 'KBD', 'BR'].includes(original.tagName) });
    } else if (close) {
      if (stack.length === 1 || stack.at(-1).id !== close[1]) throw new Error('译文格式标记嵌套错误');
      stack.pop();
    } else {
      if (/<[^>]*>/.test(token)) throw new Error('译文返回了额外 HTML');
      if (!stack.at(-1).opaque) stack.at(-1).node.append(doc.createTextNode(unescape(token)));
    }
  }
  if (stack.length !== 1) throw new Error('译文格式标记未闭合');
  return fragment;
}

// 严格模式优先；当小模型偶发漏掉个别装饰性标记但无非法 HTML 时，安全容错渲染，避免整段失败。
export function safeTranslatedFragment(part, html, doc) {
  try {
    return translatedFragment(part, html, doc);
  } catch {
    // 仍严格拒绝模型返回的非白名单 HTML 标签。
    const withoutPlaceholders = html.replace(/<\/?i\d+>/g, '');
    if (/<[a-z/!][^>]*>/i.test(withoutPlaceholders)) throw new Error('译文返回了额外 HTML');
    return renderStreamingFragment(part, html, doc, { stripIncomplete: false });
  }
}

// 用于流式实时输出：隐藏末尾尚未闭合的半截标记，已到达的有效编号标签实时还原样式。
export function renderStreamingFragment(part, rawHtml, doc, { stripIncomplete = true } = {}) {
  let html = rawHtml || '';
  if (stripIncomplete) {
    html = html.replace(/<\/?i\d*$|&(?:a|am|amp|l|lt|g|gt)?$/i, '');
  }
  const fragment = doc.createDocumentFragment();
  const stack = [{ node: fragment, id: null, opaque: false }];
  for (const token of html.split(/(<\/?i\d+>)/g)) {
    if (!token) continue;
    const open = token.match(/^<(i\d+)>$/);
    const close = token.match(/^<\/(i\d+)>$/);
    if (open) {
      const original = part.block.templates[open[1]];
      if (!original) continue;
      const element = createInlineElement(original, doc);
      stack.at(-1).node.append(element);
      stack.push({ node: element, id: open[1], opaque: ['CODE', 'KBD', 'BR'].includes(original.tagName) });
    } else if (close) {
      const idx = stack.map(item => item.id).lastIndexOf(close[1]);
      if (idx > 0) stack.length = idx;
    } else {
      if (!stack.at(-1).opaque) stack.at(-1).node.append(doc.createTextNode(unescape(token)));
    }
  }
  return fragment;
}
