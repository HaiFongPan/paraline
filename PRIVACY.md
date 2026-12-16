# Privacy Policy — Paraline

_Last updated: 2026-12-10_

Paraline ("Paraline 平行静读") is a bring-your-own-key (BYOK) browser extension for parallel bilingual article reading. Your privacy is a core design principle of this extension.

## 1. Data We Do Not Collect

- Paraline operates **no developer servers, no proxy servers, no telemetry, no analytics, and no advertising SDKs**.
- We do **not** collect, store, sell, or share your browsing history, page contents, API keys, or personal information.

## 2. Local Storage Only

- Your API endpoint URL, API key, selected model, target language, custom system prompt, and unsaved form drafts are stored **exclusively on your device** in `chrome.storage.local` (restricted to trusted extension contexts; web page scripts cannot read them).
- Nothing is synced to or transmitted to the extension developer.

## 3. Data Sent to Your Chosen API Provider

- Paraline stays inactive until you explicitly click the extension toolbar icon on a web page.
- When you activate translation on an article, the extension extracts only the article's main text blocks (along with lightweight title/section context and up to 4 recent translated paragraphs for terminology consistency) and sends them **directly from your browser to the OpenAI-compatible API endpoint you configured**, authenticated with your own API key.
- Data handling at that endpoint is governed by the privacy policy of the API provider you choose (including local self-hosted models such as Ollama/vLLM where data never leaves your machine).

## 4. Permissions Explanation

- **`storage`**: Save your API configuration, model selection, target language, and custom prompt locally.
- **`activeTab` & `scripting`**: Inject the article reader script into the currently active tab **only when you click the toolbar icon**.
- **`optional_host_permissions` (`https://*/*`, `http://localhost/*`, `http://127.0.0.1/*`)**: Requested on demand **only for the specific origin of the API endpoint you configure**, so the extension can call `/models` and `/chat/completions`, `/responses`, or `/messages`, and (optionally, only if you enable "Auto-enable YouTube bilingual subtitles") for `https://www.youtube.com/*` to attach the bilingual subtitle controller on YouTube video pages.

## 5. Contact

If you have any questions about this privacy policy, please open an issue on GitHub:
https://github.com/HaiFongPan/paraline/issues

---

# 隐私政策 — Paraline 平行静读

_最后更新：2026-12-10_

Paraline（Paraline 平行静读）是一款自带接口（BYOK）的网页文章双语阅读扩展。

1. **零收集、零追踪**：本扩展不包含任何开发者中转服务器、统计分析、埋点或广告代码，不会收集、上传或出售你的浏览记录、网页内容或 API 密钥。
2. **仅本机存储**：你填写的接口地址、API Key、模型名称、目标语言、自定义 System Prompt 与输入草稿仅保存在本地浏览器的 `chrome.storage.local` 中（且限制为仅受信任扩展上下文可访问，网页脚本无法读取）。
3. **直连你指定的接口**：仅在你主动点击扩展图标开启双语阅读后，扩展才会提取当前文章主体段落（及精简标题/章节与最近 4 段已译历史），由浏览器直接发送到你自己配置的 OpenAI 兼容接口地址，不经过任何第三方中转。
4. **最小权限原则**：`storage` 用于保存本地设置；`activeTab` 与 `scripting` 仅在你点击图标时注入当前标签页；可选主机权限仅按需向你填写的接口域名单独申请（若你在设置页主动开启「YouTube 自动启用双语字幕」，则会额外按需申请 `https://www.youtube.com/*`）。
