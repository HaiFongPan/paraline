# Paraline (平行静读)

Stream parallel bilingual article translations using your own OpenAI-compatible API. Clean article-body focus, paragraph-by-paragraph streaming, zero layout breakage, and zero runtime dependencies.

[简体中文说明](#简体中文说明) · [Privacy Policy](./PRIVACY.md)

## Highlights

- **Bring Your Own OpenAI-Compatible API**: Works with OpenAI, OpenRouter, SiliconFlow, DeepSeek, DashScope, Ollama, vLLM, LiteLLM, or any `/v1/chat/completions` endpoint (HTTPS or local `localhost` / `127.0.0.1`).
- **Auto-Disable Thinking for Speed**: Sends `enable_thinking: false` by default to prevent reasoning models (e.g. Qwen3) from stalling on long thinking chains, with automatic HTTP 400 fallback & capability caching for strict OpenAI endpoints. Also strips stray `<think>…</think>` blocks.
- **True Paragraph-by-Paragraph Streaming**: Each paragraph streams independently over SSE (up to 3 concurrent requests, prioritized top-to-bottom within the viewport) so words appear immediately as you read.
- **Article Body Only**: Extracts the main article (`<article>` / `<main>`) while filtering out navigation, sidebars, metadata lists, code blocks, and related-post cards.
- **Zero Layout Breakage**: Mounts closed Shadow DOM `<span>` hosts inside original text blocks so parent CSS Grid / Flexbox layouts, prose `max-width`, and adjacent-sibling selectors remain intact. Preserves inline bold, italic, links, and opaque `<code>` tags safely without executing untrusted HTML.
- **One-Click Toggle (Dia & Chrome Friendly)**: No popup chrome window — click the toolbar icon to toggle bilingual reading immediately; configuration opens in a clean dedicated tab, with quick language switching and settings access in the floating status pill.
- **12 Target Languages & Transparent Prompting**: Supports 简体中文, 繁體中文, English, 日本語, 한국어, Français, Deutsch, Español, Português, Русский, Italiano, and العربية (RTL). View the built-in default prompt and full system protocol directly in Settings.

## Installation (Unpacked / Development)

1. Open `chrome://extensions` in Chrome or Dia and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` directory (or run `npm run package` and load `paraline/`).
3. Click the **Paraline** toolbar icon to open Settings, enter your API Endpoint and Key, fetch or enter a model, and save.
4. Open any article page and click the **Paraline** icon to start streaming bilingual reading; click again to restore the original page.

## Development & Packaging (Chrome Web Store)

```sh
npm ci
npm test
npm run check
npm run package
```

`npm run package` outputs:
- `paraline/`: ready-to-load unpacked extension directory
- `paraline.zip`: clean zip archive with `manifest.json` at the root, ready for Chrome Web Store upload

---

## 简体中文说明

**Paraline 平行静读** 是一款使用你自己的 OpenAI 兼容接口的网页文章双语阅读扩展：

- **默认关闭 Thinking 提速**：自动携带 `enable_thinking: false`（不兼容的严格接口自动降级并缓存），大幅缩短 Qwen3 等推理模型的首字延迟；并兜底过滤 `<think>…</think>`。
- **逐段流式输出**：每段独立走 SSE 流式翻译（并发 3、视口内从上到下优先），边读边流畅展开，离屏不抢占请求。
- **只译文章主体、不破坏排版**：精准过滤导航、侧栏元信息、代码块和相关文章卡片；译文以封闭 Shadow DOM 挂在原块元素内部，不破坏页面 Grid/Flex 布局，保留链接、加粗、斜体与行内代码。
- **一键直达无小窗**：移除 `default_popup`，点击工具栏图标直接开启/关闭翻译（在 Dia 浏览器中彻底避免带交通灯的弹窗）；设置页以独立标签页打开，支持 **12 种目标语言**，可直接查看并微调预置默认 Prompt 与完整系统提示词。
- **隐私与安全**：无任何第三方中转或统计，API Key 仅保存在本机 `chrome.storage.local`；详见 [PRIVACY.md](./PRIVACY.md)。
