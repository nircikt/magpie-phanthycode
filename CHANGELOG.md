# 更新记录

## 1.0.14 — 2026-12-30

修 1.0.13 在 Linux CI 上的两处尾巴：`browser-login.test.mjs` 的 `%PROGRAMFILES%` 用例依赖
Windows 专有 env（Linux 上展开成空串而失败），以及 `index.mjs` 残留的一条 DBG 调试输出。

### 修复

- **`registryAppPath` 的 REG_EXPAND_SZ 用例去平台依赖**（`tests/browser-login.test.mjs`）：
  `%VAR%` 改用测试自设的确定性探针变量（`MAGPIE_REGAPP_PROBE`），跑完即删；不再依赖
  `process.env.PROGRAMFILES`（Linux CI 上不存在，期望值会变成 `\Edge\msedge.exe` 而误判）。
- **移除 403 换票循环里残留的 DBG 调试输出**（`index.mjs`）：之前临时加在
  `!isRequestNotAuthorized(peek)` 分支的 `console.error` 会打印响应正文片段，已删掉，
  恢复为静默 `break`。

## 1.0.13 — 2026-12-30

修复 403 换票重试被**回放缓存**误判为「没换到」的竞态（CI 偶发 `hits=4/5`，1.0.12 的
release 就栽在这条上）。

### 修复

- **403 换票顺序重试强制换新票**（`index.mjs`）：`inferenceRenewLock` 的 `replayMs`
  （`min(3_000, 冷却)`，默认 3s）本意是让并发失败共用一次换票，但当 `Retry-After`
  小于该窗口（或测试里冷却只有 1ms）时，顺序重试会命中回放缓存里的旧票，被
  `nextToken === currentToken` 判成「没换到」直接 break，官方 4 次换票预算被掐成 1~3 次。
  现在每次顺序重试前先 `inferenceRenewLock.clear(key)` 清回放槽：并发方仍会合流到同一个
  inflight 换票，顺序方保证拿到新票。

### 验证

- 复现：修复前 `node --test --test-name-pattern "403 request_not_authorized"` 连跑 40 次
  有 3 次失败（`actual 3~4 / expected 5`，DBG 显示 `same-or-empty token`）；修复后连跑
  60 次 0 失败。
- 全量 `node --test "tests/**/*.test.mjs"` 901/901 全过。

## 1.0.12 — 2026-12-30

对 2.56.3 官方安装包二进制再复核后的保真度与登录探测修复。官方客户端未更新
（本机 exe 与远端下载页同为 2.56.3，Last-Modified 2026-12-25）；A 路推理头集与
版本常量经逐项比对与官方一致，无需改动。

### 修复

- **浏览器注册表探测的中文路径解码**（`src/browser-login.mjs`）：`registryAppPath`
  改为按 buffer 读回 `reg query` 输出，交给 `client-version.mjs` 的 `decodeRegOutput`
  按 OEM 码页（cp936 → gbk → gb18030）解码，不再用 utf8 把中文安装路径解成
  U+FFFD 导致 `exists()` 假阴性（浏览器已装、插件却找不到）；解析同时认
  `REG_SZ` 与 `REG_EXPAND_SZ`，用正则取整段值（不再 `split("REG_SZ")` 被
  `REG_EXPAND_SZ` 切错），并复用 `cleanWindowsPath` 展开 `%VAR%`、去引号、去图标序号。
- **`cleanWindowsPath` 引号与图标序号顺序**（`src/client-version.mjs`）：先剥
  `,3` 再剥引号，修复 `"C:\x.exe",3` 这类写法剥完序号后残留尾引号的问题。
- **codeo B 路设备头保真度**（`src/persona.mjs`）：`collectedAt` 由 epoch 毫秒改为
  官方 `TZo()` 的 `new Date().toISOString()` ISO 串（2.56.3 二进制 @100479453 直证）；
  `networkInterfaces` 过滤 IPv4、按 internal 升序、slice 32；`routes` slice 32；
  `ipCandidates` slice 256；导出 `CODEO_DEVICE_LIMITS`。A 路 6 字段设备头
  （`Or4()`）与推理头集经二进制复核与官方一致，未动。

### 验证

- 二进制复核（2.56.3 安装包）：A 路 6 字段设备头 @109696401（`version, platform, arch,
  osRelease, cliVersion, ipCandidates`）；B 路 12 字段 @100479453；SDK 0.80.0 /
  claude-cli 2.1.92 / codeo 0.2.23 / runtime v24.3.0 无漂移；OAuth scopes 六项与官方
  二进制常量逐项一致。
- 新增 `tests/browser-login.test.mjs` 的 GBK 解码、REG_EXPAND_SZ、引号+图标序号
  3 例；`tests/src-hardening.test.mjs` 补 `collectedAt` ISO 与容量上限回归。
- 全量 `node --test "tests/**/*.test.mjs"` **901/901** 全过；
  `check.mjs` / `check-ua` / `check-error-codes` / `check-docs` / `privacy-scan` 全绿。

## 1.0.11 — 2026-12-30

在 1.0.10 的运行时加固基础上，进一步收紧推理、登录和设备注册的出站节奏，避免瞬时限流或多账号并发形成机械化流量脉冲。

### 反封与出站节奏

- **推理面 429/5xx 桥内退避**（`index.mjs`）：尊重 `Retry-After`，在 30 秒预算内最多退避重试 2 次；仍失败才交回宿主，避免外层立即重试放大限流。
- **设备注册失败负缓存**（`src/production-auth.mjs`）：网络错 / 429 / 5xx 注册失败按 5s 起步指数退避至 60s，窗口内不再重复撞注册端点；绑定冲突仍走独立的 24h 熔断。
- **登录 profile 短缓存**（`index.mjs`）：同一 access 指纹的 profile 60s 成功缓存、5s 失败缓存并单飞，登录后短时间重复身份查询不重复出站。
- **登录身份建立单飞**（`index.mjs`）：三种登录入口共用 `identify + 设备身份建立` 的每凭据单飞与 2s 短回放，合并并发/短时间重复登录。
- **全局出站限速兜底**（`src/outbound-budget.mjs` / `index.mjs`）：新增进程级 600 次 / 60 秒滑动窗口，超限等待而非丢弃，并支持 `AbortSignal` 取消，覆盖推理、换票、登录和后台出站。

### 回归与发布

- 新增 `tests/hardening-1.0.11.test.mjs`，覆盖全局限速取消、注册失败负缓存、推理 429/5xx 桥内退避。
- 全量回归：`897/897` 通过；源码、UA、错误码、文档与 Actions 门禁全绿。

## 1.0.10 — 2026-12-30

在 1.0.9 的防封接线之上做一轮运行时与源码层加固：把「会打死账号 / 会静默吞状态 / 会无限增长 /
会因限流或时钟回拨误判」的路径逐条收口，并把发布与文档门禁补成可测、可复现。
门槛：`npm test` **894/894 全过**；`scripts/check.mjs` **65 项全过**；`check-ua.mjs` /
`check-error-codes.mjs` / `check-docs.mjs` / `contract-diff.mjs --constants-only` 全绿；
`check-maintenance.mjs` 无阻断项。

### 推理恢复、熔断与签到

- **401 桥内刷新失败不再裸打死账号**（`index.mjs`）：网络错 / 429 / 5xx / 退避被取消时统一交回
  带 `x-magpie-sign-in: kept` 的 401（保留原状态码与正文，去掉会被重算的长度/编码头），由宿主走
  标准续期；`renewOAuthAccess` 把 `signal` 透传给 `refreshAccessToken` 与退避 `sleep`，宿主已取消的
  请求不再睡满退避、也不把 `/oauth/token` 打完。
- **refresh_token 轮换不再桥内重试**（`index.mjs`）：`updated.refresh` 与原值不一致时直接交回 kept 401，
  交宿主标准续期把新 refresh 落库，避免把轮换后的 refresh 留在内存里丢给下一次续期。
- **熔断后带 Bearer 出站全路收口**（`index.mjs`）：推理 `send`、403 循环内 `refreshInferenceToken`、
  `matchingInferenceInstallation`、登录三路 `identify` 全部前置 `assertNotHalted`，终局熔断后一律不再出站。
- **签到资格判断收敛、请求减半**（`index.mjs` / `src/activity.mjs`）：调用方不再重复读一次 `daily.status`，
  资格门只保留 `claim` 内部 before（状态读取 + 资格门一次完成），GET 由 3 次降为 1 次；上游「今日已签到」
  归一为 `done`（R6），签到失败透传 `claim` 给出的可读原因（如 `reward_rejected`）。
- **推理首字节超时对齐官方 600s**（`index.mjs`）：新增 `INFERENCE_FIRST_BYTE_TIMEOUT_MS = 600_000`，
  与 `x-stainless-timeout: 600` 口径唯一，避免「声明 10 分钟、3 分钟就放弃」的异常客户端画像。
- **usage 超时真正可取消**（`index.mjs` / `src/usage-windows.mjs`）：`buildUsageReport` 接收 `signal`，
  合成带超时的 signal 传给 `fetchWallet` / `fetchUsageSummary`，外层 10s 超时后底层请求不再空跑。
- **邀请状态不再被静默丢弃**（`index.mjs`）：`referralFetchedFor` 改为抓取成功（HTTP 2xx）后置位，
  网络错 / 超时 / 取消时下次 `ask` 仍会重试；`startLoopback` 失败时复位该标记。
- **缓存与定时器有界**（`index.mjs`）：`activityCache.clear(account)` 按账号清除；`refreshCooldown` /
  `inviteHarvestAttempts` 增加时间 + 容量淘汰；后台 resume 定时器 `unref`，不阻止进程退出。

### 源码层加固

- **本机版本探测更稳**（`src/client-version.mjs`）：`reg.exe` 输出按系统 OEM 码页（cp936 / gbk /
  gb18030）解码，避免中文系统下多字节路径被解成 U+FFFD 导致版本静默回落基线；发现 / 探测缓存键纳入
  `os.homedir()`，换用户 / 换 HOME 后不再返回上一个用户的发现结果；sidecar 扫描收敛为最多 2 个文件、
  单文件「已尽其用」提前退出、跨块重叠区去重计数，启动开销随候选数不再线性放大。
- **熔断原因不落原文**（`src/account-halt.mjs`）：`markHalt` 的 reason 只保留命中的标记片段或
  code（`sanitizeHaltReason`），绝不落上游回显的请求原文（可能夹带凭据）。
- **Bearer 注入不变式统一**（`src/api.mjs`）：`attachBearer` / `headersFor` 对显式 `authorization`
  一律原样保留（含 `Basic` 等非空值），空值 / 裸 `Bearer` 按既有不变式删除后再注入，只有缺头才注入 token。
- **成功信封不再被 64KiB 误截**（`src/api.mjs` / `src/body-read.mjs`）：成功路径（2xx）读取放宽到 4MiB，
  新增 `readPrefixResult` 返回 `{text,bytes,truncated}`；被上限截断时明确报 502，绝不伪装成 invalid_request；
  非 JSON 分支带 `sessionExpired` code 与 `retryAfterRaw`，供调用方判登录失效与退避。
- **重试等待必须真正发生**（`src/api.mjs`）：`sleep` 由 `unref` 改为 `ref`，被 await 的退避定时器不再
  因无其它句柄而让 Node 静默 exit、重试永远不触发。
- **活动状态错误不再被吞成 ok**（`src/activity.mjs`）：`status()` 对 HTTP ≥ 400 如实返回 `failed` 并带真实
  status；`claim` 内部 before 非 ok 时绝不继续发 POST claim。
- **出站预算抗时钟回拨**（`src/outbound-budget.mjs`）：`clampClock` 把当前时间钳到不早于上次，
  系统时间回拨时滑动窗口不会永不过期、预算不会永不释放。
- **产品事件日预算落地**（`src/product-events.mjs`）：按「事件 + UTC 日 + 账号」计数，超限或该事件无预算档
  静默丢弃（fail-silent），不重试、不抛错、不阻塞主流程。
- **注册请求不写空 Bearer**（`src/registration.mjs`）：缺 `accessToken` 时不写 `authorization: "Bearer "`。
- **原子写抗 Windows 占用**（`src/store.mjs`）：`renameWithRetry` 对 EPERM / EBUSY / EACCES / ENOTEMPTY
  做有限次退避重试，保持「临时文件 + rename」原子写语义。
- **usage SWR 语义修正**（`src/usage-cache.mjs`）：`readSWR` 只清过期失败记录与失败条目，保留过期成功值
  （SWR 本就该服务 stale）；已 abort 时无论有没有 stale 都立即拒绝，绝不返回过期值。

### 门禁与发布

- **action 引用检查可判定限流**（`scripts/check-actions.mjs`）：40 位完整 SHA 记 `pinned`；GitHub 限流
  单独成 `ratelimited`，与「真的查不到」区分；CI 下 `unknown` / `ratelimited` 判失败，本地只警告；
  判定逻辑抽成纯函数 `classifyAction` / `resolveExit` 便于回归。
- **文档时新性检查补锚点与无扩展名链接**（`scripts/check-docs.mjs`）：标题「N 条」核对跨子标题累加表格行；
  相对链接查文件存在性 + markdown 锚点有效性 + 无扩展名链接（如 `./LICENSE`）；逻辑抽成纯函数可测。
- **维护门禁口径统一**（`scripts/check-maintenance.mjs`）：`git status` 加 `core.quotepath=false`；
  CHANGELOG 标题正则允许 `v` 前缀 / 多空格 / `##`·`###`，与 release 抽取口径一致。
- **Release 抽取兼容 mawk**（`.github/workflows/release.yml`）：CHANGELOG 版本抽取不再用 `#{2,4}` 区间
  正则（ubuntu-latest 的 mawk 支持不一致），改为数行首 `#` 个数（2~4）逐字符比对，行为与 gawk 一致。
- **全档门禁补齐**（`scripts/hooks/pre-push`）：全档加 `contract-diff --constants-only`，门禁文件缺失即
  阻止推送，不静默关闸。
- **打包不再被钩子阻断**（`scripts/install-hooks.mjs`）：非 git 目录（`npm pack` / `publish` 的常规情形）
  跳过钩子安装并 `exit 0`，钩子只是便利项、不是门禁，不能因此把打包 / 安装搞失败。
- **发版失败条件收紧**（`scripts/release.mjs`）：有 token 且未交给 workflow 时，Release 建失败也算失败，
  不再把「没建上 Release」当成功。

### 测试

新增 / 扩充回归用例覆盖上述全部改动：`tests/runtime-hardening.test.mjs`、`tests/src-misc-fixes.test.mjs`、
`tests/check-actions.test.mjs`、`tests/check-docs.test.mjs`、`tests/check-maintenance.test.mjs`、
`tests/changelog-parse.test.mjs`、`tests/api-response.test.mjs`，并在 `tests/anti-ban-wiring.test.mjs`
追加「熔断后 403 循环零出站」用例。全量 `node --test "tests/**/*.test.mjs"` **894/894 全过**。

## 1.0.9 — 2026-12-30

按 2.56.3 官方安装包明文 JS 与本机 sidecar 实测修正 1.0.8 残留的防封接线与本地探针缺陷。
门槛：`npm test` **829/829 全过**；`scripts/check.mjs` **65 项全过**；`check-ua.mjs` /
`check-error-codes.mjs` / `check-docs.mjs` / `contract-diff.mjs --constants-only` 全绿；
`check-maintenance.mjs` 无阻断项。

### 推理恢复与熔断

- **403→401 组合路径公钥同步**（`index.mjs`）：403 换票成功后同步 `installation` / `skew` /
  `currentToken`；401 重签前校验票内 `inference_public_key` 与安装记录一致，失配时先换匹配票再重签。
  新增 `inferenceKeyMatchesToken` / `matchingInferenceInstallation` 与对应回归用例。
- **终局封禁熔断全覆盖**（`index.mjs`）：`backgroundFetchFor` / `fireTelemetryOnce` / `fireProductEvent` /
  `provider.models` / `authorize.callback` / `warmDevice` / `harvestInviteCode` 统一 `assertNotHalted`；
  `usage()` 被动调用不再触发设备注册，只有用户主动刷新才 `warmDevice`。
- **默认 403 换票预算对齐官方 `lnr=45000`**（`index.mjs`）：改用总时长截止判定、退避钳到剩余预算，
  默认 20s 冷却 / 45s 预算可换满 3 次票（上限 mnr=4），不再依赖测试 env 缩短冷却。
- **推理 A 路官方头**（`index.mjs` / `src/http.mjs`）：每请求 UUID `x-client-request-id`
  （宿主合法 UUID 沿用）、固定 `accept: application/json`、流式补 `X-Stainless-Helper-Method: stream`；
  保持 `HOST_HEADER_PREFIXES_TO_DROP` 与 `SESSION_ID` 会话头契约不变。

### 本地探针、头集与产品事件

- **本机 sidecar 全量扫描**（`src/client-version.mjs`）：扫描窗口 4MB → 128MB、跨 64KB 块累积解析，
  支持打包后的短变量名字面量、runtime 从 `nodejs.org/download/release/v24.3.0/` 提取、UA 模板拼接；
  同时枚举 `claude-sidecar.exe` / `phanthy-codeo.exe`，钉住单文件时不回落到其它二进制。
  `resolveClientVersion()` / `resolveSdkConstants()` 本机实测均为 `source:"local"`（首次 ~265ms，缓存 5min）。
- **客户端安装目录发现**（`src/client-version.mjs`）：新增卸载项 / App Paths / `PhanthyWork` 注册表只读查询、
  env 覆盖与盘符候选，缓存键同步纳入新增 env。
- **端点细分家族接线**（`src/api.mjs` / `src/phanthy-api.mjs` / `src/http.mjs`）：新增 `qrbData` /
  `catalogNoCache` / `profile` / `usageSummary` / `tokenCode` / `tokenRefresh` / `telemetry` / `localEvents`
  与便捷函数；`fetchUsage` / `fetchWallet` 走 `qrbData`，`fetchProfile` / `fetchUsageSummary` 走
  `profile` / `usageSummary` 且 8s 超时；`catalog` 2 头与 `signed` 8 头契约保持不变。
- **产品事件官方信封**（`src/product-events.mjs`）：单事件字段 `event` → `event_name`，
  按官方 `{event_name, properties, occurred_at, dedupe_key}` 信封与云端直发头集发送，上限 64KiB。
- **时钟与 OAuth 加固**（`src/clock-skew.mjs` / `src/oauth.mjs` / `src/production-auth.mjs`）：
  ISO 时间解析、403/401 轮换与公钥失配防护、错误码与超时一致性。

### 测试与门禁

- 新增 `tests/local-probe.test.mjs`、`tests/product-events.test.mjs`、`tests/clock-skew-iso.test.mjs`；
  `tests/anti-ban-wiring.test.mjs` 增补 6 条组合路径 / 熔断 / 预算 / 官方头回归；
  `tests/invite-mode.test.mjs` 同步 `event_name` 契约。

## 1.0.8 — 2026-12-29

按官方安装包明文 JS 与本机 sidecar 自解析结果补齐防封接线，核心是把推理侧 403/401 恢复、终局封禁熔断、
时钟偏移、后台出站节奏与产品事件对齐官方桌面客户端。门槛：`npm test`（`node --test --import ./tests/helpers/network-guard.mjs`，
实测 802 个用例全过）；`node scripts/check.mjs` **65 项全过**；`check-ua.mjs` / `check-error-codes.mjs` /
`check-docs.mjs` / `privacy-scan.mjs` 全绿；`contract-diff.mjs --constants-only` 四项常量无漂移。

### 推理与恢复

- **403 `request_not_authorized` 换票预算**（`index.mjs`）：严格按 `error.code` 判定（不再做正文子串匹配），
  最多 4 次、每次冷却 20s、总预算 45s，尊重 `Retry-After` 并透传 `x-phanthy-lease-reason`；
  单飞+3s 短回放（回放窗口随冷却缩放）。
- **401 桥内刷新**（`index.mjs`）：新建 `oauth401Lock` + 复用 `refreshLock.run` 的 `renewOAuthAccess()`，
  仅在明确登录失效 401 时刷一次 OAuth、用新 `authorization` 重签 12 段 canonical 并重发原请求一次，不循环重试。
- **时钟偏移与预检**（`src/production-auth.mjs` / `src/phanthy-api.mjs` / `index.mjs`）：
  `requestInferenceToken` 返回校时结果并持久化 `clockSkewMs`；`timestampNow(Date.now, clockSkewMs)` 参与每次签名；
  `desktopSessionState()` 在过期 / 偏移 / 公钥失配时提前换票。
- **终局封禁熔断**（`src/account-halt.mjs`）：`isTerminalBan` 命中后 `markHalt` 落盘 24h，
  `loader` / `usage` / `checkin` / `refresh` 全部 `assertNotHalted`，映射 `CODES.accountDisabled`。

### 协议、常量与节奏

- **端点级头集**（`src/api.mjs` `headersFor`）：catalog 2 头、signed 8 头（不注入数据面 UA / 来源头）、data 5 头；
  `registerDevice` 用 signed + `TIMEOUT.activity`（12s）；非 JSON 错误不回显原文。
- **SDK 常量本机自解析**（`src/client-version.mjs` `resolveSdkConstants()`）：env → 本机 `claude-sidecar.exe`
  有限窗口扫描 → 内置基线回落；SDK `0.80.0` / Runtime `v24.3.0` / CLI `2.1.92` / codeo `0.2.23`。
- **会话与请求 ID 归一**（`index.mjs`）：`chat.headers` 与推理面只发进程内 UUID，不透传宿主非 UUID 会话串；
  `x-request-id` 只认入站 `x-phanthy-request`。
- **后台出站预算**（`src/outbound-budget.mjs`）：`warmDevice` / 活动行 / 邀请码采集按账号限预算。
- **产品事件 4 类**（`src/product-events.mjs`）：`login_succeeded` / `app_daily_active` /
  `message_sent` / `api_request_failed`，按日/分钟节流；测试注入假请求器默认不收后台遥测。
- **路线 B 隔离**（`src/persona.mjs`）：`PHANTHY_PERSONA=codeo` 切 `phanthy-codeo/0.2.23`、
  `x-phanthy-product: phanthy_code`、12 字段设备头，零 proof / 零 Stainless；`assertNoPersonaMixing` 防混搭。
- `MAX_IP_CANDIDATES = 256`（官方 `Or4()` 口径）。

### 门禁与文档

- `scripts/check.mjs` 新增 15 项防封接线静态门禁（50 → 65）；`scripts/contract-diff.mjs` 新增四项官方常量差分；
  新增 `tests/anti-ban-wiring.test.mjs`、`tests/src-hardening.test.mjs`、`tests/check-contract.test.mjs`。
- `PROTOCOL-INFERENCE.md` §十八之二与 `README.md` 同步最终口径。

### 门禁与脚本加固

- `scripts/contract-diff.mjs` 拆成 `--constants-only`（CI/release 安全默认、漂移 exit 2）与 `--contract <file>`（显式快照，缺文件打印用法而非 exit 1）；
  官方常量基线集中到 `scripts/official-constants.mjs`，与 `check.mjs` 单一真源。
- `extract-contract.py` 去掉 30KB 单章硬截断，路径改由参数或 `MAGPIE_EXE` 环境变量给出；契约内部标识符白名单改为可维护常量 + 可选配置。
- `scripts/check.mjs` 统一词法扫描（模板字符串 `${...}` 内注释、调用点、对象字面量顶层键），`aside`/`resetsAt` 改为同对象字面量内判定并兼容 `YYYY/MM/DD`，TTY 才输出 ANSI 颜色；config.website 改读 ROOT 下的 `package.json`。
- `scripts/check-error-codes.mjs` 去模块级可变状态、相对路径报行、R5 严格校验 401 分支 `x-magpie-sign-in: kept` 实际值、R9 只认测试里的真实字符串字面量、预计算行号避免 O(n²)。
- `scripts/check-ua.mjs` 词法级注释剥离、动态 UA 标识符向上追溯赋值（解析不出保留 warn）、`pathToFileURL` 判定主入口、官方 Bun `1.3.x` 版本形状放行。
- `scripts/privacy-scan.mjs` 去掉超长行跳过，改 4000 字符 / 80 字符重叠滑窗，图标 base64 按文件 + 键名白名单屏蔽；`scripts/check-docs.mjs` 只取紧邻首张表并支持可选 root 参数。
- `scripts/check-maintenance.mjs` 支持 `--offline` / `--remote`（按 origin 自动选择，离线零网络等待）、严格 CHANGELOG 标题正则、历史 tag 缺口标为提示而当前版本缺 tag 仍为阻断。
- `.github/workflows/release.yml` / `ci.yml` 补 `check-docs.mjs`、`privacy-scan.mjs`、`contract-diff.mjs --constants-only`；`scorecard.yml` 启用真身仓库守卫并升级 `ossf/scorecard-action@v2.6.0`；`check-actions.mjs` 并发查询 + 磁盘缓存。

## 1.0.7 — 2026-12-28

封号定位后的关键修复：1.0.6 补回 7 个 `X-Stainless-*` 时把 `Runtime-Version` 直接取了宿主
`process.version`，而 magpie 插件宿主是 Bun **1.5.0**（`v26.12.1`），官方 2.56.3 内嵌 Bun
**1.3.14**（`v24.3.0`）—— 每条推理请求都带一个官方客户端不可能发出的运行时版本。
门槛：`node --test tests/*.test.mjs` **742/742**；`node scripts/check.mjs` **50 项全过**。

### 取证（第二轮解包补充）

- `phanthy-codeo.exe`（153,907,584 B）与 `claude-sidecar.exe`（121,969,536 B）都内嵌
  `Bun v1.3.14 (0d9b296a)`，二进制 6 处 `"v24.3.0"` 常量；官方 `$Sb()` node 分支发
  `globalThis.process.version` → 实测真值 `v24.3.0`。
- 本机 magpie 插件宿主进程 `magpie-bun.exe`（缓存 bun 1.5.0）：实测 `process.version = v26.12.1`。
- 桌面 `activityStore` bundle：`_()` = `base64url(18 随机字节)`；推理面 sidecar `XQ6(24)` = 24 字节。

### 修复

- **`OFFICIAL_SDK_RUNTIME_VERSION = "v24.3.0"`**（`src/http.mjs`，P0）：`officialSdkHeaders()`
  不再取宿主 `process.version`，与客户端版本基线同源钉住官方真值。
- **`DESKTOP_NONCE_BYTES = 18`**（`src/proof.mjs`）：注册、`v1Canonical` 请求头与
  `requestInferenceToken` 的 nonce 改为 18 字节（24 字符 base64url），与官方桌面端一致；
  推理面 nonce 仍为 24 字节（32 字符）。
- 新增 `tests/chan-f-runtime-pin.test.mjs` 3 例；`chan-e` 断言改为钉死值。
- 文档：`PROTOCOL-INFERENCE.md` §二之四补充运行时版本漂移与账号面 nonce 证据。

### 仍未解决（非插件层能完全消除）

1. **传输层指纹**：magpie 宿主 Bun 1.5.0 与官方 Bun 1.3.14 的 TLS/JA4、HTTP/2 SETTINGS
   与 header 顺序不同，插件改不了；只能靠后续 magpie 宿主版本更新靠近。
2. **`x-phanthy-cli-device` 双物种**：sidecar 的 auto-router 用 6 字段（IP 不过滤），
   桌面 `phanthy-codeo.exe` 的 `GVt.headers()` 用 12 字段（含 `collectedAt` / `hostname` /
   `username` / `networkInterfaces` + MAC / `routes` / `defaultGateway`）；官方推理面注入的是
   哪一种无法从安装包静态确证，插件保持 1.0.5 的 6 字段精简口径。
3. **`anthropic-beta`**：官方 CLI 会按能力发一整套 beta flag，插件只透传宿主那份；未确证
   宿主实际取值，不臆造。

## 1.0.6 — 2026-12-28

主线是「按 2.56.3 安装包里的明文 JS 把官方固定头补回来」——1.0.5 把 `x-stainless-*` 整类删掉、把
`x-phanthy-session` 丢掉、又凭空造 `x-request-id`，三处都与官方相反。
门槛：`node --test tests/*.test.mjs` **739/739**；`node scripts/check.mjs` **50 项全过**。

### 取证（可复现）

- `GET /api/download/client?...` → 302 → COS `PhanthyWork-windows-x64.exe`（93 008 736 B，Last-Modified 2026-12-25）
- `7z e` 解 NSIS → `claude-sidecar.exe`（121 969 536 B，Bun 单文件，内嵌明文 JS）+ `phanthy-codeo.exe`
- 关键偏移（十进制，sidecar）：`99907453` canonical 12 段（`.join("\n")`）、`100002537` 转发核心 `Cnr()`、
  `99629524` CLI 出站头 `TP()`、`97813737` SDK `X-Stainless-*` 构造、`97812719` `qU="0.80.0"`、
  `98804463` `KQ="2.1.92"`、`99628372` `fI6()`（client-source）、`118670002` 数据面 `qrb()`、
  `118671625` `tX4 = APP_VERSION || "2.1.0"`

### 修复（画像补全，P0）

- **`X-Stainless-*` 7 个头不再整类丢弃（P0）**：官方 CLI 用 `@anthropic-ai/sdk 0.80.0`，每次请求都发
  `Lang/Package-Version/OS/Arch/Runtime/Runtime-Version/Retry-Count`；sidecar 转发时只删 9 个头，
  不含 `x-stainless-*`。1.0.5 的「官方是 Bun 编译的 CLI 不发 SDK 头」是错的。新增 `officialSdkHeaders()`
  （`src/http.mjs`）：照抄官方 `$Sb()` node 分支（`uK_`/`KK_` 映射），`Runtime: node`（Bun 下官方 `vSb()`
  同样返回 node）、`Runtime-Version: process.version`（带 v，不是 `process.versions.node`）、`Retry-Count: 0`；
  宿主带来的那份按前缀丢弃，由官方真值覆盖。不发 `x-stainless-timeout`（官方只在显式传 timeout 时带）。
- **会话头不再缺席（P0）**：官方每条推理都带 `x-claude-code-session-id`，`x-phanthy-session` 原样转发。
  1.0.6 入站给 `x-phanthy-session` / `x-phanthycode-session` 就用它（并把 `x-phanthy-session` 回写成同值、
  不再删除），没给就补进程级 UUID（`SESSION_ID`，两个头同值，进程内稳定）。
- **`x-request-id` 只在入站有 `x-phanthy-request` 时才发（P0）**：官方 `o = f.get("x-phanthy-request")?.trim();
  if (o) f.set("x-request-id", o)`，没给就不发。1.0.5 凭空造 UUID。`inferenceCanonical` 第 9 段随之
  从 `requiredString` 放宽成 `optionalString`（与官方 `?? ""` 对齐）。
- **`x-phanthy-session` 从丢弃清单移除**：官方 9 个删除项里没有它。

### 测试

- 新增 `tests/chan-e-official-headers.test.mjs` 10 例：SDK 真值 / OS·Arch 映射 / 宿主污染覆盖 /
  会话头补齐与透传 / `x-request-id` 三态（无、`x-phanthy-request`、`x-request-id`）/ 不发 timeout。
- `tests/loader-ua.test.mjs` 的 12 段验签用例补传 `sessionId`（新行为下 canonical 第 10 段非空）。

## 1.0.5 — 2026-12-28

主线是「别让客户端画像出卖自己」：版本号不再写死、请求节奏更像单个真人客户端、错误串不再回显凭据。
门槛：`node --test tests/*.test.mjs` **729/729**；`node scripts/check.mjs` **50 项全过**。

### 修复（版本与指纹）

- **版本号硬编码过期（R1，P0）**：插件一直发 `x-phanthy-client-version: 2.51.0` 与 `phanthy-code-cli/2.51.0`，而 2026-12-28 实测官方桌面端已是 **2.56.3**（`GET /api/download/client?edition=work&platform=windows&version=latest` → 302 → COS `releases/work/latest/PhanthyWork-windows-x64.exe`，PE `FileVersion=2.56.3`、`Last-Modified: 2026-12-25`）。落后 5 个小版本的版本号配上「来源=桌面端」，正是最容易进风控记账的组合。新增 `src/client-version.mjs` 四级解析链：`PHANTHY_CLIENT_VERSION` → 本机官方客户端 PE `FileVersion` / macOS `Info.plist` 自解析（5 分钟 TTL，`PHANTHY_DISABLE_LOCAL_PROBE=1` 可关）→ 基线 `2.56.3`（`BASE_PROBED_AT = 2026-12-28`）。版本头、`x-phanthy-cli-device.cliVersion`、数据面 UA、注册 body 的 `version`（原写死 `2.51.0`）全部同源。远端协商只留给运维脚本，**运行时绝不探测**——官方 sidecar 不会去查自己的下载页。
- **设备指纹报脏 IP 且永不过期（R1，P0）**：`x-phanthy-cli-device.ipCandidates` 原先直取 `os.networkInterfaces()`，把 `127.0.0.1`、`169.254.*`、`internal` 网卡一起发上去，而且是模块级常量、进程活多久就陈旧多久。现只收可用公网形态 IPv4（去回环 / APIPA / `0.*` / 广播 / internal），去重后取前 4，并加 60 秒 TTL 重算。

### 修复（节奏与并发）

- **429/503 完全不退避（P1）**：数据面 `get()` 原先一条都不重试，429 直接把上游文案丢给宿主。现 GET 在 `retry-after` 预算内（钳 1–60 秒，单次总预算 8 秒）最多再试 2 次，缺省退避 5s→20s→20s；**计费生成（POST）永不自动重试**；3xx 仍是 502 `upstream_unavailable`、不跟随跳转。
- **403 换票风暴（P1）**：`refreshInferenceToken` 原先无单飞、无退避、无抖动，多请求同时 403 会各自换票，等于把「同一把钥被并发重签」写在脸上。现换票走独立锁 `inferenceRenewLock`（`replayMs` 3000，不挪用登录用的 `refreshLock`），重试前 250ms→500ms 退避 + 0–125ms 抖动，并检查调用方 signal。
- **并发闸门 4 → 1（P1）**：`package.json` 的 `magpie.maxConcurrency` 改为 1，与官方单体客户端一致。
- **签到设备失败无上限（R10，P2）**：`deviceFailures` 加 64 条 FIFO 上限，长跑不再无界增长。

### 修复（身份与密钥）

- **身份「读不出来」被当成「没有记录」（R5/R8，P1）**：`store.mjs` 区分 ok / missing / unreadable / corrupt 四态；`device-key.mjs` 读到不可读一律 502 并拒写，写前再守一次，避免另铸身份覆盖原文件。
- **同作用域铸出第二把 installationId（R5，P0）**：`desktop_installation_conflict` 是账号级终态，一旦触发该账号 24 小时内不可用。现注册前先 adopt 同作用域已有身份，未注册时沿用旧 id，冲突按四分支处理而不是硬铸新钥。
- **换 inference 钥后注册失败留脏公钥（R8，P1）**：盘上会留一把未登记的公钥且无法回滚。现保留 `previous*` 槽并提供 `restoreInferenceKey()`，失败即回滚。
- **`autoSign:false` 把占位符当签名发出（R8，P1）**：`registration.mjs` 遇到 `"SIGNATURE_PENDING"` 直接抛 `TypeError`。
- **device canonical 第 5 段可传错钥（R5，P1）**：加 `assertSessionKeyShape()`。
- **私钥缓存永久驻留（R10，P2）**：`proof.mjs` 改 LRU 32。
- **撤销一处误判**：`assertScopeNotForked` 按 publicKey 全量判身份，正常多账号场景大面积误报，已移除。

### 修复（可观测痕迹）

- **本机凭据解析失败把 token 原文写进错误消息（R10，P1）**：`local-import.mjs` 新增 `errorKindOf()`，只保留 `code`/`name`，消息改为「读取或解析失败（非法 JSON / 读取失败）」。
- **`/oauth/token` 非 JSON 时错误串塞响应体前 200 字符（R10，P1）**：`oauth.mjs` 只报形状（`content-type` 截 60 字 + 字节数）。
- **`/api/oauth/referrals/me` 白名单字段错层（R8，P1）**：实测字段在顶层，代码只读 `body.referral.*`，导致邀请资格整块静默失效。现两级都认。

### 修复（宿主契约与语义）

- **签到 `claimed` / `done` 语义（R6，P0）**：服务端「今日已签到」也回 200 且 `credit:0`，旧代码把这种情况也报 `claimed`。按 `HOOKS.md:122`（`claimed` = 刚签到成功、`done` = 今天已经签过了），滥用 `claimed` 会让宿主补一个假的领取时间戳、当天不再重试。现 `src/activity.mjs` 按 before/after 账单差 + 钱包差判定，`index.mjs` 的 `claimedFrom()` 无条件用 rewards 回填 `credit` / `streak`，**今日已领一律 `done`，金额与连续天数照常显示**。
- **失败缓存节奏（R7，P2）**：`src/usage-cache.mjs` 成功缓存加 ±20% 抖动（只缩短不延长），避免多实例同一秒齐刷；失败缓存不抖动。
- **到期窗口缺字段（R7，P2）**：`src/usage-windows.mjs` 上游没给 `nextExpiry` 时降级成「N 积分 30 天内到期」，不再挂空 `runsOutAt`。
- **宿主头过滤扩展（P1）**：`HOST_HEADERS_TO_DROP` 13 → 21 项，并新增前缀丢弃 `x-stainless-` / `sec-` / `cf-` / `x-forwarded-` / `x-real-ip`。这是「扩黑名单」而非白名单——官方桥语义是删固定 8 头、其余透传，改成白名单会漏掉官方后来新加的头。

### 工具与文档

- `scripts/check-ua.mjs` 从「常量放行」升级为形状校验（`phanthy-code-cli/x.y.z`），UA 写错版本号会被门禁拦下；`tests/check-ua.test.mjs` 同步。
- 11 个探针/运维脚本的 UA 改为从 `dataUserAgent()` 派生，不再各自写死版本。
- 新增 `tests/chan-a-version.test.mjs` / `tests/chan-a-retry.test.mjs`（版本链 + 重试退避共 21 例）。
- `PROTOCOL-INFERENCE.md` 补 §二之三「版本号从哪来」（302 / COS / PE 证据链、`PhanthyCode → PhanthyWork` 改名、为什么运行时不做远端探测），并修正 §9.6 待修项状态与签到 outcome 映射表。

## 1.0.4 — 2026-12-14

修 1.0.3 引入的 `scripts/verify-release.mjs` 两处误判（发布门自身缺陷，不影响插件运行时）。

- **未登录 provider 被判未注册**：第 6 项原先只查 `magpie providers` 表格，而该表格不列未登录 provider，导致刚装好、尚未登录的 provider 被误判失败。现表格查不到时回退 `plugin list --json` 权威注册视图，命中即通过并注明「未登录，providers 表格不列」。
- **`plugin list --json` 输出溢出**：该命令带全部工具 schema，远超 `execFileSync` 默认 1MB `maxBuffer`，抛 `ENOBUFS` 使 JSON 解析失败、provider 判定随之误判。现把 `sh` 的 `maxBuffer` 提到 64MB。

## 1.0.3 — 2026-12-14

四路红队子智能体按 skill §8 审计 + lead 逐条红绿复现，修复全部已复现 bug（未证实的候选不动）。

### 修复（运行时，均已实测红→绿）
- **401 短路吞业务错**：`classifyRefusal` 原先 `if (s===401) return …?403:0`，把 401+「insufficient credits / rate limit / plan required」全打成账号失效并触发换号 failover。现 401 只对「真鉴权失效 / 模型级」保持 401（宿主标账号或加 kept），欠费/限流/套餐/超时按业务语义重映射（402/429/403/504）；账号禁用仍优先 403。
- **账号禁用正则过宽**：`account suspended due to non-payment`、`temporarily suspended/disabled` 这类可恢复的欠费/限流文案不再误判成永久禁用（不再提示换号、不再停止刷新）；`account_frozen`/`disabled_account`/中文「已禁用/已冻结」等明确永久禁用仍命中。
- **missing_entitlement 双表分叉**：从 `MODEL_UNSERVED` 移除，统一归套餐类（403），消除 `classifyRefusal`(403) 与 `isModelUnserved`(404 语义) 同文案相反结论。
- **签到假成功**：HTTP 200/201 但信封带 `error.code` / `success:false` 时不再报 `claimed`（否则宿主当天不再重试、奖励静默丢失）；`{}` / `{ok:true}` / `success:true` 等成功信封保持正常。
- **跨日已领检测失配**：`dailyLoginReward` 原先拿 UTC 日的 `server_date` 当「今天」、却用 UTC+8 比账单 grantedAt，北京时间零点后 8 小时内会把当天奖励判成未领、重复 POST 并丢金额。现 server_date 存在时账单按 UTC 日同源比较，缺失时回退 UTC+8。
- **readPrefix 空闲挂死**：错误体前缀读取原先无空闲上限，403 换票探测遇到「首字节后 idle」的 body 会永久 pending 挂死整个推理请求。现加空闲看门狗（仅真实 chunk 续期，默认 2s）+ 超时 cancel reader。
- **usage 主动刷新拿旧值**：`auth.usage` 原先忽略宿主 `asked`/`printOnly`，主动刷新命中 60s 缓存。现主动刷新清本账号 usage/wallet/summary 三层缓存并接 `signal`，被动刷新仍走缓存省上游调用。
- **预取消仍发副作用请求**：loader 原先在设备注册/换推理票之前不检查调用方 signal，预取消信号下仍照常完成注册拿票（写安装状态、消耗一次性 refresh_token）。现入口处显式检查 `aborted`，直接抛 AbortError，零上游请求。
- **改写出的 429 缺退避提示**：`rewriteRefusal` 把上游 400/422 的限流文案映射成 429 时，原响应通常没有 `Retry-After`，宿主网关看到 429 缺该头可能立即重试、放大限流。现映射出 429 且上游未带该头时补保守默认 `retry-after: 30`；上游自带的原样保留。

### 交付（按 skill §8 收口）
- `npm test` 递归全量 660 用例；`scripts/check.mjs` 门禁改为 `readdirSync` 动态发现全仓（不再硬编码顶层目录造成假绿），新增 U+FFFD / C0 控制字符编码纪律检查。
- `ERROR-CODES.md` §6 最小模板标注「12 码教学子集，完整 16 码以 §3 / src/http.mjs 为准」，消除误导。
- 补 `scripts/verify-release.mjs`（七项发布断言）+ `npm run verify:release`；`package.json` `files` 白名单纳入 `scripts`。

## 1.0.2 — 2026-12-12

### 修复

- **宿主内部头外泄**：`x-magpie-caller-agent` / `-name` / `-via` 原来原样转发给 `code.phanthy.com`，等于把调用方 agent 与机器身份写进第三方日志。现按 `x-magpie-` 前缀统一丢弃（新增宿主头也不会再漏）。
- **自动邀请源在真实宿主下失效**：1.0.1 删掉 `prompts` 后宿主只传空 inputs，旧 `ask` 立即返回 null，分享页一次都不抓，`referral_state` 恒为空 —— 与 1.0.1 更新记录里「邀请链接仍在后台按自动源带上」相反。现无显式邀请码也会解析自动源并抓 state；开关切换实时生效，同一源重复 ask 只抓一次。

## 1.0.1 — 2026-12-07

### 登录体验

- 浏览器登录取消邀请码输入步骤：点「浏览器登录」直接打开授权窗口，不再先弹「邀请码（可留空）」输入框。邀请链接仍在后台按自动源带上。

## 1.0.0 — 2026-12-07

PhanthyCode 一体化版本：登录、模型目录、积分额度、每日签到、活动汇总、签名推理收进一个包。

### 登录

- 三种登录方式：浏览器授权（独立窗口 + 回退默认浏览器 + 40 秒「继续授权」页）、从本机导入、**粘贴令牌**（新增）。
- 粘贴令牌支持 `.credentials.json` 全文、裸 access token、只有 refresh_token 三种输入；有 refresh 时先换票，
  交出的登录态由 magpie 自动续期；只有 access token 时明确说明约 30 分钟后需要重新粘贴。
- 账号显示名取服务端给出的打码手机号 / 邮箱；取不到就回退，不编造。
- **浏览器登录不再弹邀请码输入框**：原来点登录会先弹一步「邀请码（可留空）」，现在点一下直接开授权窗口；邀请链接仍在后台按自动源带上，功能不丢。

### 额度

- 积分余额（剩余 / 总量 · 任务预留 · 临期积分）为可路由窗口；临期信息挂在同一条窗口上。
- 套餐名与到期时间来自套餐接口。

### 活动（新增）

- 额度卡片新增一行「今日活动」：今日是否已签到、金额、连续天数、进行中活动的条数与总积分。
- `readRewards()` 归一化 `campaigns`；活动行是 text-only 窗口，不参与占比与路由。
- 拿不到数据时这一行不出现，不会把「不知道」写成「未签到」。

### 签到

- 每日自动领取（幂等键 = 设备身份 + 服务端日期），重复调用不重复领。
- 金额用前后账单差核对，连续天数从账单数出来。
- 设备未注册 / 账号已在桌面端绑定设备 / 登录失效分别给出可行动的说明；均不影响模型与额度。

### 稳定

- 额度读取时后台补齐设备身份（`warmDevice()`），失败原因只影响活动行。
- 邀请码采集不再为了收码而注册设备（只对本来已注册的账号跑）。
- 新增 `scripts/doctor.mjs`：一条命令体检环境、插件、登录来源、浏览器、云端连通与 magpie 侧记录，
  可选用一张令牌实测档案 / 目录 / 积分 / 套餐 / 签到状态。

### 测试

- 660 个用例全部通过（递归全量口径）；新增粘贴令牌、活动行、签到幂等等 29 个用例。
- 登录方式列表从 2 个变 3 个，相关契约测试同步更新。
