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

- **Multi-Protocol BYOK API**: Supports **OpenAI Chat Completions** (`/chat/completions`), **OpenAI Responses** (`/responses`), and **Anthropic Messages** (`/messages`) — auto-detected by endpoint path/host or selectable in Settings. Works with cloud providers and local servers (`localhost` / `127.0.0.1`).
- **Fast Paragraph-by-Paragraph Streaming**: Each paragraph streams independently over SSE (up to 3 concurrent requests, prioritized top-to-bottom within the viewport) with low first-token latency (automatically suppresses unnecessary reasoning overhead where supported).
- **Article Body Only**: Extracts the main article (`<article>` / `<main>`) while filtering out navigation, sidebars, metadata lists, code blocks, and related-post cards.
- **Zero Layout Breakage**: Mounts closed Shadow DOM `<span>` hosts inside original text blocks so parent CSS Grid / Flexbox layouts, prose `max-width`, and adjacent-sibling selectors remain intact. Preserves inline bold, italic, links, and opaque `<code>` tags safely without executing untrusted HTML.
- **One-Click Toggle (Dia & Chrome Friendly)**: No popup chrome window — click the toolbar icon to toggle bilingual reading immediately; configuration opens in a clean dedicated tab, with quick language switching and settings access in the floating status pill.
- **12 Target Languages, Adjustable Temperature & Transparent Prompting**: Supports 简体中文, 繁體中文, English, 日本語, 한국어, Français, Deutsch, Español, Português, Русский, Italiano, and العربية (RTL). View the built-in default prompt and full system protocol directly in Settings, and optionally set a sampling temperature (leave blank to use the API default).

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
- **Release** (`.github/workflows/release.yml`): Triggered on publishing a GitHub Release (`release: [published]`), pushing a version tag `v*` (matching `extension/manifest.json` and `package.json`), or via manual `workflow_dispatch`:
  1. Verifies version consistency, runs `npm test` & `npm run check`, and packages `paraline-vX.Y.Z.zip` + `SHA256SUMS.txt`.
  2. Creates or updates the GitHub Release with attached zip archives and checksums.
  3. *(Optional, non-prerelease)* Automatically uploads & submits to the Chrome Web Store via **Chrome Web Store API v2** (`scripts/publish-cws.mjs`, idempotent per version) when the following repository Secrets are configured:
     - `CHROME_PUBLISHER_ID` (from Chrome Web Store Developer Dashboard → Account)
     - `CHROME_EXTENSION_ID` (32-char extension ID from the dashboard item URL)
     - `CHROME_SERVICE_ACCOUNT_JSON` (Google Cloud Service Account JSON key linked under Developer Dashboard → Account, with **Chrome Web Store API** enabled)

Release a new version:

```sh
# 1. Bump version in extension/manifest.json & package.json, then commit
git tag v1.5.0
git push origin v1.5.0
```

---

## 简体中文说明

**Paraline 平行静读** 是一款使用你自己的大模型接口的网页文章双语阅读扩展：

- **三协议自带接口（BYOK）**：支持 **OpenAI Chat Completions**（`/chat/completions`）、**OpenAI Responses**（`/responses`）与 **Anthropic Messages**（`/messages`），可按地址自动识别或在设置页手动选择，兼容云端服务与本机模型。
- **极速逐段流式输出**：每段独立走 SSE 流式翻译（并发 3、视口内从上到下优先），低首字延迟、边读边流畅展开，离屏不抢占请求。
- **只译文章主体、不破坏排版**：精准过滤导航、侧栏元信息、代码块和相关文章卡片；译文以封闭 Shadow DOM 挂在原块元素内部，不破坏页面 Grid/Flex 布局，保留链接、加粗、斜体与行内代码。
- **一键直达无小窗**：移除 `default_popup`，点击工具栏图标直接开启/关闭翻译（在 Dia 浏览器中彻底避免带交通灯的弹窗）；设置页以独立标签页打开，支持 **12 种目标语言**，可直接查看并微调预置默认 Prompt 与完整系统提示词，并可设置采样温度（留空跟随接口默认）。
- **隐私与安全**：无任何第三方中转或统计，API Key 仅保存在本机 `chrome.storage.local`；详见 [PRIVACY.md](./PRIVACY.md)。
