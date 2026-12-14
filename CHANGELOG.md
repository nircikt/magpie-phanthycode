# 更新记录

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
