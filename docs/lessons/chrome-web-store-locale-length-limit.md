---
scope: [Chrome Extension, Chrome Web Store, 国际化, package.mjs]
keywords: [The description translation in locale, 132 characters, _locales, messages.json, manifest, 上传失败]
---
# Chrome Web Store 多语言 description 超过 132 字符会导致上传被拒

规则：当 `extension/manifest.json` 通过 `__MSG_*__` 引用 `extension/_locales/*/messages.json` 时，**每一个 locale** 的 `description` 必须严格 `<= 132` 字符（按 JavaScript `.length` / UTF-16 长度计数），`name` 应控制在 `<= 45` 字符以内；修改文案或发版前必须在构建脚本和单元测试中强制校验，超限直接阻断打包与 CI。

原因：Chrome Web Store 在上传 zip 校验阶段会对每个 locale 的翻译文案分别执行硬性长度检查，哪怕超出 1 个字符也会直接拒绝上传（即使打包与扩展在本地加载均正常）。该限制同样适用于通过 GitHub Actions 自动上传商店的场景。

示例：
- 错误行为：`extension/_locales/en/messages.json` 的 `extDescription` 为 133 字符 → 本地加载和打包正常，但上传 Chrome Web Store 报错 `The description translation in locale en is too long: 133. It exceeds maximum size limit of 132 characters.`。
- 正确行为：精简为 `<= 132` 字符（当前 119 字符），且 [package.mjs](../../scripts/package.mjs) 与单测在构建阶段直接拦截超限文案。

回归：
- 单元测试：[tests/background.test.js](../../tests/background.test.js) 中用例 `manifest 不使用 default_popup（避免 Dia 交通灯窗口），改用独立设置页、点击直达与多语言 _locales`
- 构建门禁：`npm run package`（[scripts/package.mjs](../../scripts/package.mjs) 自动扫描全部 `_locales/*/messages.json` 校验长度）

来源：commit `369c765` / Release `v1.6.2`（https://github.com/HaiFongPan/paraline/releases/tag/v1.6.2）
