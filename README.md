# Paraline (平行静读)

Stream parallel bilingual article translations using your own OpenAI-compatible API. Clean article-body focus, paragraph-by-paragraph streaming, zero layout breakage, and zero runtime dependencies.

[简体中文说明](#简体中文说明) · [Privacy Policy](./PRIVACY.md) · [Releases](https://github.com/HaiFongPan/paraline/releases)

<p align="center">
  <img src="store-assets/screenshot-1-bilingual-reading.png" alt="Paraline Parallel Bilingual Reading" width="100%">
</p>

<p align="center">
  <img src="store-assets/screenshot-2-settings-prompt.png" alt="Paraline Settings, 12 Languages, and Transparent Prompt" width="100%">
</p>

## Highlights

- **Bring Your Own OpenAI-Compatible API**: Works with OpenAI, OpenRouter, SiliconFlow, DeepSeek, DashScope, LiteLLM, or local servers like Ollama and vLLM (HTTPS or local `localhost` / `127.0.0.1`).
- **Auto-Disable Thinking for Speed**: Sends `enable_thinking: false` by default to prevent reasoning models (e.g. Qwen3) from stalling on long thinking chains, with automatic HTTP 400 fallback & capability caching for strict OpenAI endpoints. Also strips stray `<think>…</think>` blocks.
- **True Paragraph-by-Paragraph Streaming**: Each paragraph streams independently over SSE (up to 3 concurrent requests, prioritized top-to-bottom within the viewport) so words appear immediately as you read.
- **Article Body Only**: Extracts the main article (`<article>` / `<main>`) while filtering out navigation, sidebars, metadata lists, code blocks, and related-post cards.
- **Zero Layout Breakage**: Mounts closed Shadow DOM `<span>` hosts inside original text blocks so parent CSS Grid / Flexbox layouts, prose `max-width`, and adjacent-sibling selectors remain intact. Preserves inline bold, italic, links, and opaque `<code>` tags safely without executing untrusted HTML.
- **One-Click Toggle (Dia & Chrome Friendly)**: No popup chrome window — click the toolbar icon to toggle bilingual reading immediately; configuration opens in a clean dedicated tab, with quick language switching and settings access in the floating status pill.
- **12 Target Languages & Transparent Prompting**: Supports 简体中文, 繁體中文, English, 日本語, 한국어, Français, Deutsch, Español, Português, Русский, Italiano, and العربية (RTL). View the built-in default prompt and full system protocol directly in Settings.

## Installation (Unpacked / Development)

1. Download the latest `paraline.zip` from [Releases](https://github.com/HaiFongPan/paraline/releases) and unzip it (or clone this repo and use `extension/`).
2. Open `chrome://extensions` in Chrome or Dia and enable **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder (or `extension/`).
4. Click the **Paraline** toolbar icon to open Settings, enter your API Endpoint and Key, fetch or enter a model, and save.
5. Open any article page and click the **Paraline** icon to start streaming bilingual reading; click again to restore the original page.

## Development & Release Automation

```sh
npm ci
npm test
npm run check
npm run package
```

`npm run package` outputs:
- `paraline/`: ready-to-load unpacked extension directory
- `paraline.zip`: clean zip archive with `manifest.json` at the root, ready for Chrome Web Store upload

### Automated GitHub Release & Chrome Web Store Publishing

- **CI** (`.github/workflows/ci.yml`): Runs tests, syntax checks, and builds `paraline.zip` on every push to `main` and pull request.
- **Release** (`.github/workflows/release.yml`): Triggered on pushing a version tag `v*` (matching `extension/manifest.json` and `package.json`) or via manual `workflow_dispatch`:
  1. Verifies version consistency, runs `npm test` & `npm run check`, and packages `paraline-vX.Y.Z.zip` + `SHA256SUMS.txt`.
  2. Creates a GitHub Release with auto-generated release notes and attached zip archives.
  3. *(Optional)* Automatically uploads & publishes to the Chrome Web Store when the following repository Secrets are configured:
     - `CHROME_EXTENSION_ID`
     - `CHROME_CLIENT_ID`
     - `CHROME_CLIENT_SECRET`
     - `CHROME_REFRESH_TOKEN`

Release a new version:

```sh
# 1. Bump version in extension/manifest.json & package.json, then commit
git tag v1.5.0
git push origin v1.5.0
```

---

## 简体中文说明

**Paraline 平行静读** 是一款使用你自己的 OpenAI 兼容接口的网页文章双语阅读扩展：

- **默认关闭 Thinking 提速**：自动携带 `enable_thinking: false`（不兼容的严格接口自动降级并缓存），大幅缩短 Qwen3 等推理模型的首字延迟；并兜底过滤 `<think>…</think>`。
- **逐段流式输出**：每段独立走 SSE 流式翻译（并发 3、视口内从上到下优先），边读边流畅展开，离屏不抢占请求。
- **只译文章主体、不破坏排版**：精准过滤导航、侧栏元信息、代码块和相关文章卡片；译文以封闭 Shadow DOM 挂在原块元素内部，不破坏页面 Grid/Flex 布局，保留链接、加粗、斜体与行内代码。
- **一键直达无小窗**：移除 `default_popup`，点击工具栏图标直接开启/关闭翻译（在 Dia 浏览器中彻底避免带交通灯的弹窗）；设置页以独立标签页打开，支持 **12 种目标语言**，可直接查看并微调预置默认 Prompt 与完整系统提示词。
- **隐私与安全**：无任何第三方中转或统计，API Key 仅保存在本机 `chrome.storage.local`；详见 [PRIVACY.md](./PRIVACY.md)。
