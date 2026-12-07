# NOTICE

本插件以 MIT 许可发布，见 [LICENSE](./LICENSE)。

## 来源与改动

本仓库的工程基础来自 `magpie-PhanthyCode`（作者：白九 / baijiu666，MIT 许可）——
OAuth + PKCE 登录、设备身份生成、v1 / device / inference 三条 canonical 的签名实现、
额度与目录的解析、magpie 插件契约的落地方式都源自该工程。

在此基础上做了整合与优化：

- **入口重构**：`index.mjs` 只做钩子装配，活动、令牌登录、活动行各自成模块。
- **新增登录方式**：`src/token-login.mjs`（粘贴令牌：`.credentials.json` 全文 / 裸令牌 / 只有 refresh_token）。
- **新增活动面**：`src/activity-report.mjs`（今日签到 + 连续天数 + 活动汇总，进额度卡片）、
  `src/activity.mjs` 的 `readRewards()` 增加 `campaigns` 归一化。
- **登录态自愈**：额度读取时后台补齐设备身份（`warmDevice()`），失败原因只影响活动行，不影响额度。
- **成功/失败文案**：签到、登录、设备绑定冲突等用户可见的错误全部改成「发生了什么 + 下一步做什么」。
- **自检工具**：`scripts/doctor.mjs`。
- **测试**：新增 `tests/token-login.test.mjs`、`tests/activity-report.test.mjs`、
  `tests/activity-and-login.test.mjs`；原有 626 个用例全部保留并通过。
- **文档**：README 重写为功能说明。

## 第三方组件

本仓库不打包任何第三方运行时依赖，只用 Node.js 内置模块（`node:crypto` / `node:fs` / `node:http` 等）。
