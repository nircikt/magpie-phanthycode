// magpie 插件入口 —— 只做钩子装配，实现全部在 `src/`。
//
// 这一个文件里能看到全部对外能力：
//   config            声明 provider 与静态模型表（未登录也要有模型，否则显示 0 models）
//   auth.options      设置项（邀请模式）
//   auth.methods      三种登录：浏览器授权 / 从本机导入 / 粘贴令牌
//   auth.refresh      续期（同账号串行；一次性 refresh_token 不会互相顶掉）
//   auth.loader       请求接管（每请求签名 + 推理令牌 403 换票重试）
//   auth.usage        额度卡片（积分 / 临期 / 套餐 + 今日活动一行）
//   auth.checkin      每日签到（幂等、可核对金额、失败可读）
//   provider.models   每账号模型目录（接口抖动退回上次快照，再退回静态表）
//   chat.headers      每请求会话头
//
// 三条不能破的规矩（改了会静默出错）：
//   ① config.models 必须有内容 —— 未登录时也要有。
//   ② authorize() 必须立刻返回 —— 等用户在 callback() 里等，不要在这里 await。
//   ③ refresh 的返回值是**合并**进旧记录的 —— 没给旧字段就等于把它们清空。

import { ApiError, asSignInExpired, isAuthFailure } from "./src/api.mjs"
import { assertNotHalted, isTerminalBan, markHalt } from "./src/account-halt.mjs"
import { catalogEntries } from "./src/catalog.mjs"
import { createCatalogCache } from "./src/catalog-cache.mjs"
import {
  BASE,
  ICON,
  MODELS,
  PROVIDER,
  PROVIDER_NAME,
  REFRESH_LEAD_MS,
  SDK,
  staticModels,
  WEBSITE,
} from "./src/context.mjs"
import { looksLikeIdentifier } from "./src/account-name.mjs"
import { accountScopeOf, fingerprint, metadataWithIdentity, uidOf } from "./src/credential.mjs"
import {
  adoptInstallationByScope,
  ensureInstallation,
  readInstallation,
  saveInstallation,
} from "./src/device-key.mjs"
import {
  clockSkewMsOf,
  desktopSessionState,
  ensureInstallationReady,
  inferenceTokenPayload,
  isInstallationReady,
  refreshInferenceToken,
} from "./src/production-auth.mjs"
import { launchIsolatedLogin } from "./src/isolated-login.mjs"
import { detectLocalLogin, readImportedAccess, summarizeDetection } from "./src/local-import.mjs"
import {
  CODES,
  OFFICIAL_INFERENCE_UA,
  defaultDeviceHeader,
  isLoginBroken,
  inferenceHeaders,
  officialStreamHeaders,
  readPrefix,
} from "./src/http.mjs"
import {
  DEFAULT_MAX_CALLS,
  createGlobalRateLimiter,
  createOutboundBudget,
  DEFAULT_WINDOW_MS,
} from "./src/outbound-budget.mjs"
import {
  assertNoPersonaMixing,
  codeoInferenceHeaders,
  officialCodeoDeviceHeader,
  PERSONA_B,
  resolvePersona,
} from "./src/persona.mjs"
import { fireProductEvent, PRODUCT_EVENTS } from "./src/product-events.mjs"
import { createInviteSourceStore, parseInviteShareCode } from "./src/invite-source.mjs"
import { buildInviteLoginUrl, createInviteStore, fetchReferralState } from "./src/invite.mjs"
import { readPreferredUid } from "./src/preferred.mjs"
import { fetchReferralCode, fetchReferralMe, isDeviceRegistered } from "./src/referrals.mjs"
import {
  CALLBACK_PATH,
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  isCredentialRejected,
  refreshAccessToken,
} from "./src/oauth.mjs"
import {
  generatePkce,
  hasRecentSuccess,
  parseAuthorizationCodeInput,
  randomState,
  recordLoginSuccess,
  startLoopback,
} from "./src/oauth-pkce.mjs"
import { assertTrustedUrl } from "./src/origin.mjs"
import { fetchCatalog, fetchProfile, request as phanthyRequest } from "./src/phanthy-api.mjs"
import { RESUME_CSP, RESUME_PATH, openInProfile, renderResumePage } from "./src/resume-window.mjs"
import { createDailyActivity, dayKeyOf, dailyLoginReward, dailyLoginStreak } from "./src/activity.mjs"
import { ACTIVITY_WINDOW_NAME, activityDisplayOf, activityStateOf } from "./src/activity-report.mjs"
import {
  importPrivateKey,
  inferenceCanonical,
  randomNonce,
  randomRequestId,
  signCanonical,
  timestampNow,
} from "./src/proof.mjs"
import { QuotaShapeError, usageWindow } from "./src/quota.mjs"
import { createRefreshLock } from "./src/refresh-lock.mjs"
import { rewriteRefusal, isAccountDisabled } from "./src/status.mjs"
import { buildUsageReport } from "./src/usage-windows.mjs"
import { createUsageCache } from "./src/usage-cache.mjs"
import { pasteTokenNotice, resolvePastedCredential } from "./src/token-login.mjs"

const ANTHROPIC_VERSION = "2023-06-01"

/**
 * 插件进程的会话 id（1.0.6）。
 *
 * 官方 CLI 每次请求都带 `X-Claude-Code-Session-Id`，桌面端再通过 ANTHROPIC_CUSTOM_HEADERS 注入
 * `x-phanthy-session`；sidecar 把后者改写成 `x-claude-code-session-id` 并**原样转发**前者，
 * 所以云端每条推理请求都能看到会话 id。1.0.5 及以前一个都不发，等于「没有会话的客户端」。
 *
 * 一个进程一个会话：值在进程内稳定，随插件重载轮换 —— 与「一个 CLI 进程 = 一个会话」同构。
 * 宿主自己带了 session 头时以宿主的为准，这里只补缺。
 */
const SESSION_ID = randomRequestId()

/** 官方 SDK 在 stream helper 下补 `X-Stainless-Helper-Method: stream` */
function isStreamingBody(body) {
  try {
    const parsed = JSON.parse(String(body ?? ""))
    return Boolean(parsed && typeof parsed === "object" && parsed.stream === true)
  } catch {
    return false
  }
}

/** 推理票载荷里的 `inference_public_key` 与安装记录公钥是否一致；失配时重签必被服务端拒验 */
function inferenceKeyMatchesToken(record, token) {
  const expected = String(record?.inferencePublicKey ?? "").trim()
  const payload = inferenceTokenPayload(token)
  return Boolean(expected && payload && String(payload.inference_public_key ?? "") === expected)
}

/** 官方 sidecar `xy()` 对 403 换票只认精确 error.code，不做正文模糊匹配 */
function isRequestNotAuthorized(text) {
  try {
    const body = JSON.parse(String(text ?? ""))
    return String(body?.error?.code ?? body?.code ?? "") === "request_not_authorized"
  } catch {
    return false
  }
}

/** 自定义 Retry-After（秒）钳到官方 20s 冷却窗口内 */
function retryAfterSecondsOf(response) {
  const raw = response?.headers?.get?.("retry-after")
  if (raw == null) return undefined
  const seconds = Number(String(raw).trim())
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

const SIGN_IN_EXPIRED_MESSAGE =
  "登录已失效：refresh_token 被服务端拒绝。若是登录过期，请重新登录；" +
  "若网页登录页显示「此账户已被禁用」，则是账号被服务端禁用 —— 重登不会恢复，请换号或联系客服。"

const INVITE_MODE_KEY = "invite_mode"

const INVITE_INPUT_KEY = "invite"

const CREDENTIAL_INPUT_KEY = "credential"

const LOGIN_INSTRUCTIONS =
  "已打开独立登录窗口（不带你日常浏览器的 Cookie 或旧账号会话）。请在里面完成 Phanthy 登录，完成后窗口会自动关闭。"

const INVITE_READY_NOTE = "邀请链接已准备，仅新注册账号有效。"

const INVITE_SOURCE_TEXT = {
  latest: "最新注册账号",
  preferred: "magpie 首选账号（Make first）",
  reserved: "预留邀请码",
  none: "无可用邀请源",
}

const INVITE_REASON_TEXT = {
  no_code: "未填写邀请码",
  no_state: "分享页里没有邀请状态",
  empty: "未填写邀请码",
  invalid_code: "邀请码格式不合法",
  short_invite_code: "人类可读短码只能在注册页手填",
  credential: "看起来是凭据，不是邀请码",
  untrusted_origin: "服务地址不可信",
  untrusted_scheme: "链接不是 https",
  redirect: "分享页要求跳转",
  http_error: "分享页返回错误",
  timeout: "分享页超时",
  aborted: "分享页请求被取消",
  network: "分享页网络错误",
  preferred_missing: "没有首选账号（请在 magpie 账号页用 Make first 指定）",
  preferred_ineligible: "首选账号没有邀请资格",
  preferred_no_code: "首选账号还没有邀请链接",
  no_account_code: "没有任何账号的邀请链接",
  reserved_unusable: "预留邀请码不可用",
}

const MAX_REMEMBERED_INVITE_CODES = 8

const INVITE_HARVEST_INTERVAL_MS = 24 * 60 * 60_000

const INVITE_HARVEST_TIMEOUT_MS = 2_000

/** inviteHarvestAttempts 的容量上限：超过后淘汰最旧的账号记录，避免长跑无限增长 */
const INVITE_HARVEST_ATTEMPTS_MAX = 256

const FALLBACK_LOGIN_NOTE =
  "没能打开独立登录窗口（没找到 Chromium / 启动失败 / 被已有的浏览器实例接管），已改用你的默认浏览器打开授权页。"

const RESUME_WINDOW_DELAY_MS = 40_000

const RESUME_NOTE =
  "如果 40 秒后还在等，插件会在同一个独立窗口里多开一页「继续授权」：它会先自动试一次，" +
  "不成功就点页面上的按钮（只对刚登录的那个账号有效，换号请回 magpie 重新点「+」）。"

// 官方桥的语义是「删掉固定的 9 个头，其余原样转发」（PROTOCOL-INFERENCE.md「官方转发三步」），
// 所以这里不是白名单，而是「删掉官方一定不会带、或带上就等于自报非官方客户端」的那些：
//   · 逐跳头 / fetch 自己管的长度类头
//   · 认证类（插件要重新写）
//   · 宿主内部头（另按 `x-magpie-` 前缀丢）
//   · 证明头与会话头（插件要重新生成）
//   · 浏览器特征头（官方 CLI 是 Node/Bun fetch，不发 sec-* / accept-language）
//   · 宿主侧的 x-stainless-*（magpie 用 @ai-sdk/anthropic，那份 SDK 版本与官方内嵌的 0.80.0 不同，
//     带上等于在指纹里写「我不是那个二进制」）；官方真值改由 officialSdkHeaders() 自己发
//   · x-phanthy-session **不丢**：官方桥只删 9 个头，其中没有它，桌面端注入的会话 id 是原样转发到云端的
//   · anthropic-dangerous-direct-browser-access **不丢**：官方 SDK 固定发 true，插件按真值补发
//   · anthropic-beta / x-anthropic-beta / x-app-server / x-request-id / x-claude-code-session-id：
//     宿主这些值与官方 CLI 不自洽，统一由插件按官方口径生成
const HOST_HEADERS_TO_DROP = [
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "authorization",
  "x-api-key",
  "user-agent",
  "accept-language",
  "anthropic-beta",
  "x-anthropic-beta",
  "x-app-server",
  "x-request-id",
  "x-claude-code-session-id",
  "x-phanthy-desktop-session",
  "x-phanthycode-session",
  "x-phanthy-proof-signature",
  "x-phanthy-proof-nonce",
  "x-phanthy-proof-timestamp",
]

const HOST_HEADER_PREFIXES_TO_DROP = ["x-stainless-", "sec-", "cf-", "x-forwarded-", "x-real-ip"]

/**
 * 官方 403 `request_not_authorized` 换票预算：最多 4 次、20s 冷却、45s 总预算
 * （claude-sidecar.exe `mnr=4`、`Wnr=20000`、`lnr=45000`）。
 */
const INFERENCE_MAX_RETRIES = 4
// 允许测试/诊断用环境变量缩短冷却；生产默认钉死官方 20s / 45s。
const INFERENCE_COOLDOWN_MS = Number(process.env.PHANTHY_INFERENCE_COOLDOWN_MS) > 0
  ? Number(process.env.PHANTHY_INFERENCE_COOLDOWN_MS)
  : 20_000
const INFERENCE_RETRY_BUDGET_MS = Number(process.env.PHANTHY_INFERENCE_RETRY_BUDGET_MS) > 0
  ? Number(process.env.PHANTHY_INFERENCE_RETRY_BUDGET_MS)
  : 45_000

/**
 * 推理面暂时性错误（429 / 5xx）的桥内退避：最多 2 次、尊重 Retry-After、30s 预算。
 * 数据面 GET 已有 Retry-After≤8s 的有界重试，推理面补上，避免瞬时限流直接交回宿主、
 * 由宿主立即重试形成外层重试风暴。克制：不换票、不重签链、最多 2 次。
 */
const INFERENCE_TRANSIENT_MAX_RETRIES = 2
const INFERENCE_TRANSIENT_BUDGET_MS = 30_000

/**
 * 推理首字节（响应头）超时，必须与官方 `x-stainless-timeout: 600` 口径一致（10 分钟）。
 * api.mjs 的 `TIMEOUT.stream`（300s）是通用流超时，与推理面声明的 600s 不一致：
 * 若本插件按 300s 掐断而请求头声明 600s，上游会看到一个「声明 10 分钟、3 分钟就放弃」
 * 的异常客户端。这里单独立一个推理面常量，与 http.mjs 的 `x-stainless-timeout` 对齐，
 * 两处口径唯一，改一处必须同步另一处。
 */
const INFERENCE_FIRST_BYTE_TIMEOUT_MS = 600_000

/** OAuth refresh 429/5xx 退避：3 次，5s → 300s 负缓存 */
const REFRESH_MAX_RETRIES = 3

/**
 * 退避等待：带可选 `signal`，取消时立即以 AbortError 结束，不再睡满最长 20s。
 * 防封上这保证「宿主已经取消的对话」不会继续占用出站节奏与重试预算。
 */
function sleep(ms, signal) {
  const wait = Math.max(0, ms)
  if (signal?.aborted) {
    const aborted = new Error("请求已取消")
    aborted.name = "AbortError"
    return Promise.reject(aborted)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, wait)
    function onAbort() {
      clearTimeout(timer)
      const aborted = new Error("请求已取消")
      aborted.name = "AbortError"
      reject(aborted)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function inferenceRetryDelay(attempt, retryAfterSeconds) {
  const explicit = Number(retryAfterSeconds)
  if (Number.isFinite(explicit) && explicit > 0) return Math.min(INFERENCE_COOLDOWN_MS, explicit * 1000)
  return INFERENCE_COOLDOWN_MS + Math.floor(Math.random() * 501)
}

function bearerOf(auth) {
  return String(auth?.access || auth?.key || "").trim()
}

function resolveFetch(options = {}) {
  if (typeof options.fetch === "function") return options.fetch
  if (typeof options.fetchImpl === "function") {
    throw new TypeError("请求器要用 { fetch } 注入，不是 { fetchImpl }")
  }
  return (input, init) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input ?? "")
    const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(url)
    if (process.env.NODE_TEST_CONTEXT && !loopback) {
      throw new TypeError(`测试环境禁止外部出站：${url.slice(0, 120)}（请用 { fetch } 注入假请求器）`)
    }
    return globalThis.fetch(input, init)
  }
}

export const PhanthyCodeAuthPlugin = async (_ctx = {}, _options = {}) => {
  // 全局出站限速兜底：所有出站（推理 / 换票 / 登录 / 后台）都先过进程级滑动窗口，
  // 超限等待到窗口释放再放行，把跨账号风暴平滑成官方客户端不会有的密集脉冲。
  const rawFetch = resolveFetch(_options)
  const globalBudget = createGlobalRateLimiter()
  const fetchImpl = async (url, init) => {
    await globalBudget.wait(init?.signal)
    return rawFetch(url, init)
  }
  const openIsolatedLogin = typeof _options.isolatedLogin === "function" ? _options.isolatedLogin : launchIsolatedLogin

  // 同一 refresh_token 的并发续期合并成一次，成功后 60 秒内回放结果。
  // 键必须是凭据身份（refresh_token），不能用 provider id —— 同渠道多账号会串结果。
  const refreshLock = createRefreshLock({ replayMs: 60_000 })

  // 额度卡片刷新很频繁：成功 60 秒 / 失败 5 秒，同 key 并发合并。
  const usageCache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000 })
  const walletCache = createUsageCache({ ttlMs: 2 * 60_000, failTtlMs: 5_000 })
  const summaryCache = createUsageCache({ ttlMs: 10 * 60_000, failTtlMs: 5_000 })

  // 签到按账号 single-flight；不回放成功结果（一天只有一次机会，回放没有意义）。
  const checkinLock = createRefreshLock({ replayMs: 0 })

  // 「今日活动」那一行：读数比额度更便宜也更稳，缓存 90 秒。
  const activityCache = createUsageCache({ ttlMs: 90_000, failTtlMs: 20_000 })

  // 模型目录：按账号缓存 10 分钟、失败 30 秒、同 key 单飞；上游挂了退回上次快照。
  const catalogCache = createCatalogCache({ ttlMs: 10 * 60_000, failTtlMs: 30_000 })

  // 登录 / 身份建立的 profile 短缓存：登录后短时间多次 identify 不重复打 /api/oauth/profile。
  const profileCache = createUsageCache({ ttlMs: 60_000, failTtlMs: 5_000 })

  // 登录身份建立（identify + 设备注册）按账号单飞 + 短回放：并发 / 短时间内重复登录
  // 合并成一次身份建立，不重复打 profile + 注册 + 换票。键用 access 指纹（换 token 即换键）。
  const identityEstablishLock = createRefreshLock({ replayMs: 2_000 })

  // 设备身份这次没准备成功的原因（按账号）；成功就清掉。
  const deviceFailures = new Map()
  const MAX_DEVICE_FAILURES = 64

  const inviteStore = createInviteStore(PROVIDER)

  const inviteSources = createInviteSourceStore(PROVIDER)

  const inviteHarvestAttempts = new Map()

  let pendingInviteSource = null
let referralFetchedFor = ""

  const inviteHarvestLock = createRefreshLock({ replayMs: 0 })

  const referralStates = new Map()

  // 403 `request_not_authorized` 的换票必须单飞 + 短回放：
  // 官方桥对一次失败只换一次票；插件 1.0.4 之前是「每个失败的请求各自换票」——
  // 一次额度抖动就能在几秒内打出十几个 `POST /api/oauth/activities/summary`，
  // 这是最像脚本的流量形状，也是账号风险最高的一处。
  // 官方 3s 短回放；回放窗口不得超过换票冷却，否则 403 连续重试会拿到同一张旧票。
  const inferenceRenewLock = createRefreshLock({ replayMs: Math.min(3_000, INFERENCE_COOLDOWN_MS) })

  // 后台自发请求（warmDevice / 活动行 / 邀请码采集）按账号限预算，
  // 避免长跑时打出真人客户端没有的后台请求节奏。
  const backgroundBudget = createOutboundBudget()

  /**
   * 后台出站计数到**真实请求**层：一次任务（注册 / 换票 / 活动 / 收码）内部可能发多条
   * 上游请求，只按任务计数会漏掉实际节奏。这里给每个后台任务包一层 fetch，
   * 消耗 `${account}:bgFetch` 的滑动窗口预算（默认 5 分钟 12 条），超预算直接
   * 抛出 `rate_limited`，调用方 catch 后静默跳过 —— 后台任务永远不值得多打一次。
   */
  function backgroundFetchFor(account, tag) {
    return async (url, init) => {
      assertNotHalted(account)
      if (!backgroundBudget.allow(`${account}:bgFetch`, { limit: DEFAULT_MAX_CALLS })) {
        throw new ApiError(
          `后台出站预算已用尽（${tag}）：${DEFAULT_MAX_CALLS} 条 / ${DEFAULT_WINDOW_MS / 60_000} 分钟，本次不发送。`,
          { status: 429, code: CODES.rateLimited },
        )
      }
      return await fetchImpl(url, init)
    }
  }

  // OAuth refresh 的失败负缓存（429/5xx）：同一账号在退避窗口内不重复打 /oauth/token。
  const refreshCooldown = new Map()
  const REFRESH_COOLDOWN_MAX = 256

  // 401 桥内刷新的去重锁：并发 401 共用一次 OAuth 续期，不放大 /oauth/token。
  const oauth401Lock = createRefreshLock({ replayMs: 3_000 })

  // 负缓存/尝试记录都要有淘汰：长跑多账号时 Map 不能无限增长。
  function pruneRefreshCooldown(now = Date.now()) {
    for (const [token, until] of refreshCooldown) {
      if (Number(until) <= now) refreshCooldown.delete(token)
    }
    while (refreshCooldown.size > REFRESH_COOLDOWN_MAX) {
      const oldest = refreshCooldown.keys().next().value
      if (oldest === undefined) break
      refreshCooldown.delete(oldest)
    }
  }

  // 产品事件节流：app_daily_active 每日一次，message_sent / api_request_failed 60s 一次。
  const telemetryDay = new Map()
  const telemetryLast = new Map()
  const injectedFetch = typeof _options?.fetch === "function"

  function telemetryAllowed() {
    // 注入假请求器的测试默认不收后台遥测；显式设 PHANTHY_TELEMETRY_TEST=1 可打开验证。
    return !injectedFetch || process.env.PHANTHY_TELEMETRY_TEST === "1"
  }

  function fireTelemetryOnce(name, account, { auth, periodMs = 0, detail = {} } = {}) {
    if (!telemetryAllowed() || !account) return
    // 终局熔断后连产品事件都不能带 Bearer 出站（fireProductEvent 自身不查熔断）。
    try {
      assertNotHalted(account)
    } catch {
      return
    }
    const key = `${account}\n${name}`
    const now = Date.now()
    if (name === PRODUCT_EVENTS.appDailyActive) {
      const day = dayKeyOf(now)
      if (telemetryDay.get(key) === day) return
      telemetryDay.set(key, day)
    } else if (periodMs > 0) {
      const last = Number(telemetryLast.get(key) ?? 0)
      if (now - last < periodMs) return
      telemetryLast.set(key, now)
    }
    fireProductEvent(name, { auth: { access: bearerOf(auth) }, fetchImpl, detail })
  }

  function clockSkewOf(record) {
    const n = Number(record?.clockSkewMs)
    if (Number.isFinite(n) && Math.abs(n) <= 300_000) return Math.trunc(n)
    return clockSkewMsOf({ time: record?.inferenceTokenServerTime })
  }

  /**
   * P0-4：取回与当前推理票公钥匹配的安装记录。
   * 先重读盘（403 换票可能已把新公钥/新票落到盘上，而闭包里仍是旧 installation），
   * 仍失配才换票；直连 production-auth 的账号锁，绕开 inferenceRenewLock 的 3s 短回放
   *（避免回放同一张失配票）。
   */
  async function matchingInferenceInstallation(account, auth, token, { fetch, signal } = {}) {
    assertNotHalted(account)
    const current = readInstallation(account)
    if (inferenceKeyMatchesToken(current, token)) return current
    const renewed = await refreshInferenceToken({ account, auth, fetchImpl: fetch, signal })
    if (!inferenceKeyMatchesToken(renewed, renewed?.inferenceToken)) {
      throw new ApiError("推理令牌与 inference 公钥不匹配，无法重签原请求", {
        status: 502,
        code: CODES.internalError,
      })
    }
    return renewed
  }

  /**
   * OAuth refresh 单飞 + 429/5xx 退避负缓存，供 auth.refresh 与 401 桥内刷新共用。
   * `signal` 透传给 refreshAccessToken / sleep：宿主已取消的请求不会继续睡满退避、
   * 也不会把 /oauth/token 打完才放弃。
   */
  async function renewOAuthAccess(auth, signal) {
    if (!auth?.refresh) return undefined
    assertNotHalted(uidOf(auth))
    pruneRefreshCooldown()
    const cooldownUntil = Number(refreshCooldown.get(auth.refresh) ?? 0)
    if (cooldownUntil > Date.now()) {
      throw new ApiError(
        `refresh_token 刚被限流，退避至 ${new Date(cooldownUntil).toISOString()} 后再试，避免继续打 /oauth/token`,
        { status: 429, code: CODES.rateLimited },
      )
    }
    let t
    for (let attempt = 0; ; attempt += 1) {
      try {
        t = await refreshLock.run(`${PROVIDER}\n${auth.refresh}`, () =>
          refreshAccessToken({ refreshToken: auth.refresh, base: BASE, fetchImpl, signal }),
        )
        refreshCooldown.delete(auth.refresh)
        break
      } catch (error) {
        const status = Number(error?.status ?? 0)
        const retryable = status === 429 || status >= 500
        if (!retryable || attempt >= REFRESH_MAX_RETRIES) throw error
        const raw = error?.body?.retry_after ?? error?.retryAfterRaw
        const explicit = Number(raw)
        const backoff = Number.isFinite(explicit) && explicit > 0
          ? Math.min(300_000, Math.max(5_000, explicit * 1000))
          : Math.min(300_000, 5_000 * 2 ** attempt)
        refreshCooldown.set(auth.refresh, Date.now() + backoff)
        if (attempt >= REFRESH_MAX_RETRIES - 1) throw error
        await sleep(backoff, signal)
      }
    }
    recordLoginSuccess()
    return t
  }

  /**
   * 把「桥内刷新失败」的原始 401 交回宿主时统一带 `x-magpie-sign-in: kept`：
   * 桥内刷新失败（网络错 / 429 / 5xx / refresh 轮换）都不是明确凭据失效，
   * 交裸 401 会让宿主把账号直接标成登录过期，丢掉一次可恢复的续期机会。
   * 保留原始状态码（默认 401）与正文，只加 kept 头并去掉会被重算的长度/编码头。
   */
  function keptAuthResponse(res, account) {
    const headers = new Headers(res?.headers)
    headers.set("x-magpie-sign-in", "kept")
    headers.delete("content-encoding")
    headers.delete("content-length")
    // 保留原始正文流（peek 用的是 clone，body 未被消费），状态码沿用原始 401。
    return new Response(res?.body ?? null, {
      status: Number(res?.status) || 503,
      statusText: res?.statusText || "",
      headers,
    })
  }

  const inviteModeOn = () => {
    try {
      return _ctx?.magpie?.option?.(PROVIDER, INVITE_MODE_KEY) === true
    } catch {
      return false
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: staticModels(),
      }
      cfg.provider[PROVIDER].website ??= WEBSITE
    },

    auth: {
      provider: PROVIDER,

      icon: ICON,
      // 官方桌面端对上游是串行对话；magpie 默认并发 4 会在一个账号上叠 4 条流，
      // 属于上游看不到的异常并发。并发降 1 只影响「同时点多个模型」的体验，换来的是账号安全。
      maxConcurrency: 1,
      refreshLead: REFRESH_LEAD_MS,

      options: [
        {
          key: INVITE_MODE_KEY,
          label: "邀请模式",
          description:
            "关闭时自动使用最新注册账号的邀请链接（最新还没码则回退上一个可用账号，都没有才用你预留的邀请码）；" +
            "开启时使用 magpie 账号页的首选账号（账号行「Make first」）作为邀请源。仅新注册账号可建立邀请关系。",
          labels: { zh: "邀请模式" },
          descriptions: {
            zh:
              "关闭时自动使用最新注册账号的邀请链接（最新还没码则回退上一个可用账号，都没有才用你预留的邀请码）；" +
              "开启时使用 magpie 账号页的首选账号（账号行「Make first」）作为邀请源。仅新注册账号可建立邀请关系。",
          },
          default: false,
          placement: "top",
        },
      ],

      methods: [
        {
          type: "oauth",
          label: "浏览器登录",

          // 邀请码不再单独占一步：点「浏览器登录」直接开授权窗口，不再先弹输入框。
          // 邀请链接仍在后台自动带上（最新注册账号 / magpie 首选账号 / 预留码）。
          // ask 只对「显式传了 invite」的调用保留兼容（脚本 / 旧自动化仍可用）；
          // 宿主第一步给的是空 inputs，这里直接返回 null 收尾，于是不弹任何问题。
          async ask(inputs) {
            // 1.0.2：宿主 1.0.1 起删掉 prompts，authorize 前只会给空 inputs。
            // 旧版在这里直接 return null，导致自动邀请源永远不被解析／不抓 referral_state，
            // GUI 新注册账号全部丢邀请关系。现在无显式 invite 也照常解析自动源并抓 state，
            // 只在有显式 invite 时覆盖 pendingInviteSource，最后仍返回 null（不弹问题）。
            const explicit = hasInput(inputs, INVITE_INPUT_KEY)
              && String(inputs?.[INVITE_INPUT_KEY] ?? "").trim() !== ""
              && String(inputs?.[INVITE_INPUT_KEY] ?? "").trim() !== "0"
              && String(inputs?.[INVITE_INPUT_KEY] ?? "").trim() !== "1"

            const source = resolveInviteSource(inputs)
            // 自动源每次 ask 都重算：开关（邀请模式 / 首选账号）随时可能变，
            // 沿用上一次缓存的源会让 authorize 拿错账号的码。
            pendingInviteSource = source
            if (!source.code) return null
            // 同一自动源重复 ask（宿主可能重试）只抓一次分享页，避免多余出站与重复写入。
            // 注意：referralFetchedFor 必须在抓成功**之后**置位——抓分享页抛错时若已置位，
            // 下次 ask 会直接 return null，邀请状态被静默丢弃。
            if (!explicit && referralFetchedFor === source.code) return null

            const { state: referralState, reason, status } = await fetchReferralState({
              base: BASE,
              code: source.code,
              fetchImpl,
            })
            // 只在抓取**成功**（HTTP 2xx）后置位：网络错 / 超时 / 取消时不置位，
            // 下次 ask 仍会重试，避免一次失败的抓取被记成「已抓过」而静默丢弃邀请状态。
            if (status >= 200 && status < 300) referralFetchedFor = source.code

            if (!referralState && (status === 404 || status === 410) && source.uid && source.kind !== "reserved") {
              try {
                inviteSources.dropCode(source.uid)
              } catch {
              }
            }

            if (source.kind === "reserved") {
              try {
                inviteStore.write(source.code, {
                  source: "chosen",
                  extra: { referralState, referralStateAt: referralState ? Date.now() : "" },
                })
              } catch {
              }
            }

            rememberReferralState(source.code, referralState, reason, source.kind)
            return null
          },

          async authorize(inputs) {
            const state = randomState()
            const pkce = generatePkce()
            let bridgeAuthorizeUrl = ""
            const listener = await startLoopback({
              state,
              path: CALLBACK_PATH,
              bridge: {
                path: RESUME_PATH,
                csp: RESUME_CSP,
                html: ({ done }) => renderResumePage({ authorizeUrl: bridgeAuthorizeUrl, done }),
              },
            })
            let launch = null
            let exchange = null
            const resumeTimers = []
            const stopResumeTimers = () => {
              while (resumeTimers.length) {
                try {
                  clearTimeout(resumeTimers.pop())
                } catch {}
              }
            }
            try {
              const authorizeUrl = buildAuthorizeUrl({
                base: BASE,
                redirectUri: listener.redirectUri,
                state,
                codeChallenge: pkce.challenge,
              })
              const { url, instructions } = inviteLoginOf(authorizeUrl, inputs)
              bridgeAuthorizeUrl = authorizeUrl
              try {
                launch = await openIsolatedLogin({ url })
              } catch (launchError) {
                launch = { ok: false, error: String(launchError?.message ?? launchError) }
              }
              const isolated = Boolean(launch?.ok)
              if (isolated) {
                launch.child?.once?.("exit", () => {
                  stopResumeTimers()
                  try {
                    listener.close()
                  } catch {}
                })
              }

              let resumeScheduled = false
              if (isolated && typeof launch?.userDataDir === "string" && launch.userDataDir !== "") {
                const timer = setTimeout(() => {
                  try {
                    openInProfile({
                      browser: launch.browser,
                      userDataDir: launch.userDataDir,
                      url: listener.bridgeUri ?? authorizeUrl,
                    })
                  } catch {}
                }, RESUME_WINDOW_DELAY_MS)
                // 后台定时器（非 await）：unref，不因它阻止进程退出。
                timer.unref?.()
                resumeTimers.push(timer)
                resumeScheduled = true
              }

              return {
                url,
                instructions: isolated
                  ? `${instructions}${resumeScheduled ? RESUME_NOTE : ""}`
                  : `${instructions}${FALLBACK_LOGIN_NOTE}`,
                method: "auto",
                opened: isolated,

                async callback(code) {
                  // 官方 pj1.submit() 的去重锁：同一 state 的换票只发一次，并发回调共用同一结果。
                  if (exchange) return exchange
                  exchange = (async () => {
                    let succeeded = false
                    try {
                      const redirected =
                        typeof code === "string" && code
                          ? parseAuthorizationCodeInput(code, state)
                          : await listener.wait()
                      if (redirected?.state && redirected.state !== state) {
                        return { type: "failed", error: "state 校验失败（可能有另一个页面撞到了回调端口），请重试" }
                      }
                      const token = await exchangeAuthorizationCode({
                        code: redirected?.code,
                        state,
                        codeVerifier: pkce.verifier,
                        redirectUri: listener.redirectUri,
                        base: BASE,
                        fetchImpl,
                      })

                      const who = await establishIdentity(token.access)

                      recordLoginSuccess()
                      succeeded = true
                      // 终局熔断期内不再上报带 Bearer 的登录事件，也不把熔断异常伪装成登录失败。
                      try {
                        assertNotHalted(who.uid)
                        fireProductEvent(PRODUCT_EVENTS.loginSucceeded, { auth: { access: token.access }, fetchImpl })
                      } catch {
                      }

                      return {
                        type: "success",
                        refresh: token.refresh || "",
                        access: token.access,
                        expires: token.expires,
                        accountId: who.accountId,
                        ...(who.accountId ? { email: who.accountId } : {}),
                        uid: who.uid,
                        ...(who.accountScope ? { accountScope: who.accountScope } : {}),
                        metadata: metadataWithIdentity(undefined, who),
                      }
                    } catch (error) {
                      return { type: "failed", error: String(error?.message ?? error) }
                    } finally {
                      stopResumeTimers()
                      if (succeeded) {
                        try {
                          await launch?.close?.()
                        } catch {}
                        try {
                          listener.close()
                        } catch {}
                      }
                      // 换票失败时保留 loopback 与 state（官方 @100064329），
                      // 允许用户在 10 分钟内重新粘贴正确的 code#state；超时/关闭由 listener 自己收尾。
                      exchange = null
                    }
                  })()
                  return exchange
                },
              }
            } catch (error) {
              stopResumeTimers()
              // startLoopback / 打开登录窗口失败：复位邀请抓取标记，下次 ask 重新抓，
              // 避免把一次失败的抓取记成「已抓过」而静默丢弃邀请状态。
              referralFetchedFor = ""
              try {
                listener.close()
              } catch {}
              try {
                await launch?.close?.()
              } catch {}
              return {
                type: "failed",
                error: `无法准备登录：${String(error?.message ?? error)}`,
              }
            }
          },
        },

        {
          type: "api",
          keyless: true,
          label: "从本机导入",

          async authorize() {
            const detection = detectLocalLogin()
            if (!detection.importable) {
              const summary = summarizeDetection(detection)
              return { type: "failed", error: `本机没有可导入的云端登录：${summary.lines.join("；")}` }
            }
            try {
              const imported = readImportedAccess()
              const who = await establishIdentity(imported.access)

              return {
                type: "success",
                key: imported.access,
                accountId: who.accountId,
                ...(who.accountId ? { email: who.accountId } : {}),
                ...(who.uid ? { uid: who.uid } : {}),
                ...(who.accountScope ? { accountScope: who.accountScope } : {}),
                ...(imported.expires > 0 ? { expires: imported.expires } : {}),
                metadata: metadataWithIdentity(undefined, who),
              }
            } catch (error) {
              return { type: "failed", error: String(error?.message ?? error) }
            }
          },
        },

        {
          type: "api",
          label: "粘贴令牌",

          get prompts() {
            return [
              {
                type: "text",
                key: CREDENTIAL_INPUT_KEY,
                message: "粘贴 access token，或官方客户端 .credentials.json 的全文",
                placeholder: "整段 JSON 最好（含 refreshToken 才能自动续期）",
              },
            ]
          },

          async authorize(inputs) {
            const text = String(inputs?.[CREDENTIAL_INPUT_KEY] ?? "")
            try {
              const resolved = await resolvePastedCredential({ text, fetchImpl })
              const who = await establishIdentity(resolved.access)

              const extra = {
                accountId: who.accountId,
                ...(who.accountId ? { email: who.accountId } : {}),
                ...(who.uid ? { uid: who.uid } : {}),
                ...(who.accountScope ? { accountScope: who.accountScope } : {}),
                metadata: metadataWithIdentity(undefined, who),
              }
              const note = pasteTokenNotice({ refresh: resolved.refresh })

              // 有 refresh_token 才可能自动续期 → 交 oauth 型登录态（宿主会存 refresh/access/expires）；
              // 只有一张 access token 时只能交 api 型，约半小时后要重新登录。
              if (resolved.refresh) {
                return {
                  type: "success",
                  refresh: resolved.refresh,
                  access: resolved.access,
                  expires: resolved.expires || undefined,
                  ...extra,
                  metadata: { ...extra.metadata, paste_note: note },
                }
              }
              return { type: "success", key: resolved.access, expires: resolved.expires || undefined, ...extra }
            } catch (error) {
              return { type: "failed", error: String(error?.message ?? error) }
            }
          },
        },
      ],

      async refresh(auth) {
        if (!auth?.refresh) return undefined
        assertNotHalted(uidOf(auth))
        try {
          const t = await renewOAuthAccess(auth)
          if (!t) return undefined

          let accountId = ""
          let accountScope = ""
          let uid = ""
          if (!auth.accountId) {
            try {
              const profile = await fetchProfile({ access: t.access }, { fetchImpl })
              accountScope = String(profile?.account?.uuid ?? "").trim()
              if (accountScope) uid = fingerprint(accountScope)
              const displayName = String(profile?.account?.display_name ?? profile?.account?.email ?? "").trim()
              if (displayName && !looksLikeIdentifier(displayName)) accountId = displayName
            } catch {
            }
          }

          const metadata = metadataWithIdentity(auth, { accountId, uid, accountScope })
          if (!metadata.userId && auth?.uid) metadata.userId = String(auth.uid).trim()
          if (!metadata.accountScope && auth?.accountScope) {
            metadata.accountScope = String(auth.accountScope).trim()
          }
          const stableUid = uidOf({ ...auth, metadata })

          return {
            access: t.access,
            refresh: t.refresh || auth.refresh,
            expires: t.expires,
            ...(accountId ? { accountId, email: accountId } : {}),
            ...(stableUid ? { uid: stableUid } : {}),
            ...(accountScope ? { accountScope } : {}),
            metadata,
          }
        } catch (error) {
          const text = `${error?.code ?? ""} ${error?.message ?? ""} ${JSON.stringify(error?.body ?? "")}`
          if (isTerminalBan(text)) {
            markHalt(uidOf(auth), { reason: text })
            throw new ApiError(
              "账号已被服务端禁用（disabled_account），这不是登录过期 —— " +
                "重新登录不会恢复；请换号，或联系 PhanthyCode 客服申诉。" +
                (error?.message ? ` 上游原文：${String(error.message).slice(0, 200)}` : ""),
              { status: 403, code: CODES.accountDisabled, body: error?.body },
            )
          }
          if (isCredentialRejected(error)) throw asSignInExpired(SIGN_IN_EXPIRED_MESSAGE)
          throw error
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth || !bearerOf(auth)) return {}

        return {
          baseURL: `${BASE}/v1`,
          apiKey: bearerOf(auth),
          headers: {
            "user-agent": OFFICIAL_INFERENCE_UA,
            "anthropic-version": ANTHROPIC_VERSION,
          },

          async fetch(input, init) {
            const req = input instanceof Request ? input : null
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : (req?.url ?? "")
            try {
              assertTrustedUrl(url)
            } catch (error) {
              throw new ApiError(
                `请求 URL 不在可信 origin（${new URL(BASE).origin}）上，已拒绝外发` +
                  (error?.reason ? `（${error.reason}）` : ""),
                { status: 400, code: "invalid_request" },
              )
            }

            const fresh = await getAuth()
            const bearer = bearerOf(fresh)
            if (!bearer) throw asSignInExpired(SIGN_IN_EXPIRED_MESSAGE)
            assertNotHalted(uidOf(fresh))

            const method = String(init?.method ?? req?.method ?? "POST").toUpperCase()
            const incoming = new Headers(init?.headers ?? req?.headers ?? {})
            const body =
              init?.body !== undefined && init?.body !== null
                ? typeof init.body === "string"
                  ? init.body
                  : null
                : req
                  ? await req.text()
                  : ""

            if (body === null) {
              throw new ApiError("请求体不是字符串，无法在签名前确定字节；请把 body 序列化后再发", {
                status: 400,
                code: "invalid_request",
              })
            }

            const persona = resolvePersona()
            let headers
            if (persona === PERSONA_B) {
              // 路线 B（phanthy-codeo/0.2.23）：无 proof、无 Stainless，12 字段设备头。
              // 与 A 路互斥，绝不混搭；活体对照完成前默认仍走 A。
              headers = {
                authorization: `Bearer ${bearer}`,
                ...codeoInferenceHeaders({
                  sessionId: SESSION_ID,
                  requestId: randomRequestId(),
                  project: process.env.PHANTHY_CODEX_PROJECT || "",
                }),
                "x-phanthy-cli-device": officialCodeoDeviceHeader(),
              }
            } else {
              headers = {
                authorization: `Bearer ${bearer}`,
                "anthropic-version": ANTHROPIC_VERSION,
                // A 路推理面固定头集：官方 SDK 的 8 个 X-Stainless-*（含 Timeout:600）、
                // 官方推理 UA、dangerous-direct-browser-access、来源/版本；不发 x-phanthy-cli-device。
                ...inferenceHeaders(),
                // 仅活体对照时按需开启官方 auto-router 的 6 字段设备头
                ...(process.env.PHANTHY_SEND_DEVICE_HEADER === "1"
                  ? { "x-phanthy-cli-device": defaultDeviceHeader() }
                  : {}),
              }
            }
            for (const [key, value] of incoming) {
              const lower = key.toLowerCase()
              // 宿主内部头（x-magpie-caller-agent / -name / -via）只用于 magpie 本地路由，
              // 绝不能写进第三方上游日志。1.0.2：按前缀丢弃，避免新增宿主头时再次漏过。
              if (lower.startsWith("x-magpie-")) continue
              if (HOST_HEADERS_TO_DROP.includes(lower)) continue
              // 1.0.5：SDK 特征头（x-stainless-*）与浏览器特征头（sec-*）按前缀丢，
              // 这两类的具体成员随 SDK / 运行时版本变化，列举式名单永远追不上。
              if (HOST_HEADER_PREFIXES_TO_DROP.some((prefix) => lower.startsWith(prefix))) continue
              headers[lower] = value
            }

            if (persona !== PERSONA_B) {
              // 官方 OI6() / SDK buildHeaders：A 路每请求固定 accept 与独立 UUID
              // `x-client-request-id`（与 x-phanthy-request / x-request-id 区分）；
              // 流式 helper 再补 `X-Stainless-Helper-Method: stream`（放前缀丢弃之后，
              // 宿主自带的 x-stainless-* 仍被一律丢掉，绝不污染指纹）。
              headers.accept = "application/json"
              const streaming = isStreamingBody(body)
              Object.assign(
                headers,
                officialStreamHeaders({
                  requestId: incoming.get("x-client-request-id"),
                  stream: streaming,
                }),
              )
            }

            // 官方桥的行为：入站有 x-phanthy-session 时把它改写成 x-claude-code-session-id，
            // 删掉 expert-id / skill-names（那两项目前只有 onboarding 证据模式才发），**保留** x-phanthy-session 转发。
            const phanthySession =
              incoming.get("x-phanthy-session") || incoming.get("x-phanthycode-session")
            if (persona === PERSONA_B) {
              headers["x-phanthy-session"] = SESSION_ID
              headers["x-phanthy-request"] = randomRequestId()
            } else {
              // 官方 `Y1()` 每会话 UUID；只认进程内稳定 UUID，不把宿主非 UUID 的 sessionID 截断透传。
              headers["x-claude-code-session-id"] = SESSION_ID
              if (phanthySession && /^[0-9a-f-]{36}$/i.test(phanthySession)) {
                headers["x-phanthy-session"] = phanthySession
              } else {
                headers["x-phanthy-session"] = SESSION_ID
              }
              delete headers["x-phanthy-expert-id"]
              delete headers["x-phanthy-skill-names"]
            }
            assertNoPersonaMixing(headers)

            // 取消语义：调用方已取消时，在做任何有副作用的事（设备注册、换推理票）之前就停。
            // 这些请求会写安装状态、消耗一次性 refresh_token，绝不能在预取消下照常发出。
            const callerSignal = init?.signal ?? req?.signal ?? undefined
            if (callerSignal?.aborted) {
              const err = new Error("请求已取消")
              err.name = "AbortError"
              throw err
            }

            const account = uidOf(fresh)
            if (!account) throw asSignInExpired("凭据缺少账号指纹，请重新登录")

            let installation = null
            let inferenceToken = ""
            let skew = 0
            let pathname = ""
            let requestId = ""
            let sessionId = ""
            let expertId = ""
            let skillNames = ""
            const needsProof = persona !== PERSONA_B
            if (needsProof) {
              installation = readInstallation(account)
              if (!isInstallationReady(installation)) {
                installation = await ensureInstallationReady({
                  account,
                  auth: fresh,
                  fetchImpl,
                  signal: callerSignal,
                })
              }
              // 官方 `g2i()` 自检：时钟偏移 / 过期 / 公钥失配时提前换票，不撞 403。
              skew = clockSkewOf(installation)
              const sessionState = desktopSessionState(installation, { clockSkewMs: skew })
              if (
                sessionState.state === "expired" ||
                sessionState.reason === "clock_skew" ||
                sessionState.reason === "key_mismatch" ||
                sessionState.reason === "proof_version_mismatch"
              ) {
                installation = await inferenceRenewLock.run(`${PROVIDER}\n${account}`, () =>
                  refreshInferenceToken({ account, auth: fresh, fetchImpl, signal: callerSignal }),
                )
                skew = clockSkewOf(installation)
              }
              inferenceToken = String(installation?.inferenceToken ?? "").trim()
              if (!inferenceToken) {
                throw new ApiError("设备注册完成但没拿到 desktop_inference_token", {
                  status: 502,
                  code: "internal_error",
                })
              }

              pathname = new URL(url).pathname
              // 官方桥只在入站带 x-phanthy-request 时才设 x-request-id（canonical 第 9 段）。
              requestId = incoming.get("x-phanthy-request")?.trim() || ""
              sessionId = String(headers["x-claude-code-session-id"] ?? "")
              expertId = String(headers["x-phanthy-expert-id"] ?? "")
              skillNames = String(headers["x-phanthy-skill-names"] ?? "")

              const timestamp = timestampNow(Date.now, skew)
              const nonce = randomNonce()
              const canonical = inferenceCanonical({
                method,
                pathname,
                timestamp,
                nonce,
                body,
                authorization: headers.authorization,
                inferenceToken,
                requestId,
                sessionId,
                expertId,
                skillNames,
              })
              const signature = signCanonical(inferenceKeyOf(installation), canonical)

              if (requestId) headers["x-request-id"] = requestId
              headers["x-phanthy-desktop-session"] = inferenceToken
              headers["x-phanthy-proof-timestamp"] = timestamp
              headers["x-phanthy-proof-nonce"] = nonce
              headers["x-phanthy-proof-signature"] = signature
            }

            const send = async (targetHeaders = headers) => {
              // 熔断闸门：403 循环里的重试 send 也带 Bearer，终局熔断后一律不再出站。
              assertNotHalted(account)
              const timeoutSignal = callerSignal ? undefined : AbortSignal.timeout(INFERENCE_FIRST_BYTE_TIMEOUT_MS)
              return await callUpstream(
                () =>
                  fetchImpl(url, {
                    method,
                    headers: targetHeaders,
                    body,
                    redirect: "manual",
                    signal: callerSignal ?? timeoutSignal,
                  }),
                { callerSignal, timeoutSignal, timeoutMs: INFERENCE_FIRST_BYTE_TIMEOUT_MS },
              )
            }

            let res = await send()

            let leaseReason = res.headers?.get?.("x-phanthy-lease-reason") ?? ""
            const retryStarted = Date.now()
            let currentToken = inferenceToken
            let retryCount = 0
            for (let attempt = 0; needsProof && attempt < INFERENCE_MAX_RETRIES; attempt += 1) {
              if (res.status !== 403 || callerSignal?.aborted) break
              // 官方 `lnr=45000` 是整段换票重试的截止时刻，不是「每次冷却前还要预留一整个 Wnr=20000」：
              // 只在已用尽总预算时停手，退避本身钳到剩余预算，保证总时长 ≤ 45s 且最多 mnr=4 次换票。
              // 默认 20s 冷却 / 45s 预算下实际换 3 次（约 20s / 40s / 45s），
              // 旧式 `elapsed + INFERENCE_COOLDOWN_MS > budget` 会在 40s 提前停手只换 2 次。
              if (Date.now() - retryStarted >= INFERENCE_RETRY_BUDGET_MS) break
              const peek = await readPrefix(res.clone(), 65_536)
              const headerReason = res.headers?.get?.("x-phanthy-lease-reason") ?? ""
              const banReason = isTerminalBan(peek)
                ? peek.slice(0, 200)
                : isTerminalBan(headerReason)
                  ? headerReason.slice(0, 200)
                  : ""
              if (banReason) {
                markHalt(account, { reason: banReason })
                leaseReason = res.headers?.get?.("x-phanthy-lease-reason") ?? leaseReason
                break
              }
              if (!isRequestNotAuthorized(peek)) { console.error("DBG break: not request_not_authorized", peek.slice(0, 200)); break }
              leaseReason = headerReason || leaseReason

              // 1.0.5：先退避 + 抖动，再**单飞**换票 —— 并发失败共用同一张新票（3 秒内直接回放）。
              const remainingBudget = INFERENCE_RETRY_BUDGET_MS - (Date.now() - retryStarted)
              const delay = Math.min(
                inferenceRetryDelay(attempt, retryAfterSecondsOf(res)),
                remainingBudget,
              )
              try {
                await sleep(delay, callerSignal)
              } catch {
                break
              }
              if (callerSignal?.aborted) break
              // 换票请求带 Bearer：终局熔断后不再出站。
              assertNotHalted(account)
              // 1.0.13：顺序重试必须拿到**新**票。inferenceRenewLock 的 replayMs（≤3s）本意是让
              // 并发失败共用一次换票，但当 Retry-After 小于该窗口（或测试里冷却只有 1ms）时，
              // 顺序重试会命中回放缓存里的旧票，被下面 `nextToken === currentToken` 判成「没换到」，
              // 4 次换票预算被掐成 1~3 次（CI 偶发 hits=4/5）。清掉回放槽：并发方仍会合流到
              // 同一个 inflight 换票，顺序方则强制换新票。
              const renewKey = `${PROVIDER}\n${account}`
              inferenceRenewLock.clear(renewKey)
              const renewed = await inferenceRenewLock.run(renewKey, () =>
                refreshInferenceToken({
                  account,
                  auth: fresh,
                  fetchImpl,
                  signal: callerSignal,
                }),
              )
              const nextToken = String(renewed?.inferenceToken ?? "").trim()
              if (!nextToken || nextToken === currentToken) break
              currentToken = nextToken
              // P0-4：换票可能同时轮换 inference 公私钥（或回放了另一进程的新安装记录），
              // 必须把闭包里的 installation / skew 同步到 renewed，否则后续 401 重签会
              // 用旧私钥 + 新票签名，云端验签必败。
              installation = renewed
              skew = clockSkewOf(installation)
              // 若票里的公钥与安装记录仍失配，先换一张与该公钥匹配的票再签。
              if (!inferenceKeyMatchesToken(installation, nextToken)) {
                const matched = await matchingInferenceInstallation(account, fresh, nextToken, {
                  fetch: fetchImpl,
                  signal: callerSignal,
                })
                installation = matched
                skew = clockSkewOf(installation)
                currentToken = String(matched?.inferenceToken ?? "").trim()
                if (!currentToken || currentToken === nextToken) break
              }

              const retryTimestamp = timestampNow(Date.now, skew)
              const retryNonce = randomNonce()
              const retryCanonical = inferenceCanonical({
                method,
                pathname,
                timestamp: retryTimestamp,
                nonce: retryNonce,
                body,
                authorization: headers.authorization,
                inferenceToken: currentToken,
                requestId,
                sessionId,
                expertId,
                skillNames,
              })
              headers["x-phanthy-desktop-session"] = currentToken
              headers["x-phanthy-proof-timestamp"] = retryTimestamp
              headers["x-phanthy-proof-nonce"] = retryNonce
              headers["x-phanthy-proof-signature"] = signCanonical(inferenceKeyOf(installation), retryCanonical)
              // 官方 @anthropic-ai/sdk 每次重试都会递增 x-stainless-retry-count，
              // 固定 "0" 会让「重试中的请求」带一个官方不可能出现的头组合。
              retryCount += 1
              if (persona !== PERSONA_B) headers["x-stainless-retry-count"] = String(retryCount)

              await res.body?.cancel().catch(() => {})
              res = await send()
              leaseReason = res.headers?.get?.("x-phanthy-lease-reason") ?? leaseReason
            }

            // 推理面暂时性错误（429 / 5xx）：尊重 Retry-After，在预算内做有界桥内退避重试。
            // 不换票、最多再退避 2 次；仍失败就交回宿主，避免瞬时限流被宿主立即重试放大成风暴。
            const transientRetryStarted = Date.now()
            for (
              let transientAttempt = 0;
              (res.status === 429 || res.status >= 500) && transientAttempt < INFERENCE_TRANSIENT_MAX_RETRIES;
              transientAttempt += 1
            ) {
              if (callerSignal?.aborted) break
              if (Date.now() - transientRetryStarted >= INFERENCE_TRANSIENT_BUDGET_MS) break
              const delay = Math.min(
                inferenceRetryDelay(transientAttempt, retryAfterSecondsOf(res)),
                INFERENCE_TRANSIENT_BUDGET_MS - (Date.now() - transientRetryStarted),
              )
              try {
                await sleep(delay, callerSignal)
              } catch {
                break
              }
              if (callerSignal?.aborted) break
              assertNotHalted(account)
              // 重签（不换票）：新 timestamp + nonce + signature，避免重放；persona B 无 proof。
              if (needsProof) {
                const retryTimestamp = timestampNow(Date.now, skew)
                const retryNonce = randomNonce()
                const retryCanonical = inferenceCanonical({
                  method,
                  pathname,
                  timestamp: retryTimestamp,
                  nonce: retryNonce,
                  body,
                  authorization: headers.authorization,
                  inferenceToken: currentToken,
                  requestId,
                  sessionId,
                  expertId,
                  skillNames,
                })
                headers["x-phanthy-desktop-session"] = currentToken
                headers["x-phanthy-proof-timestamp"] = retryTimestamp
                headers["x-phanthy-proof-nonce"] = retryNonce
                headers["x-phanthy-proof-signature"] = signCanonical(inferenceKeyOf(installation), retryCanonical)
              }
              retryCount += 1
              if (persona !== PERSONA_B) headers["x-stainless-retry-count"] = String(retryCount)

              await res.body?.cancel().catch(() => {})
              res = await send()
              leaseReason = res.headers?.get?.("x-phanthy-lease-reason") ?? leaseReason
            }

            // 401 桥内刷新：官方 Cnr() 在 access token 过期时先刷 OAuth，再重签原请求一次。
            // 单飞 + 只重试一次，避免把 401 直接丢给宿主触发外层重试风暴。
            if (res.status === 401 && !callerSignal?.aborted && fresh?.refresh) {
              const peek = await readPrefix(res.clone(), 65_536)
              const headerReason = res.headers?.get?.("x-phanthy-lease-reason") ?? ""
              if (isTerminalBan(peek) || isTerminalBan(headerReason)) {
                markHalt(account, { reason: (peek || headerReason).slice(0, 200) })
              } else if (isLoginBroken(401, peek)) {
                try {
                  const updated = await oauth401Lock.run(`${PROVIDER}\n${account}`, () =>
                    renewOAuthAccess(fresh, callerSignal),
                  )
                  // refresh_token 被轮换：桥内重试只能用新 access，但新 refresh 没有写回通道，
                  // 继续重试会把轮换后的 refresh 留在内存里丢给下一次续期。直接交回带 kept 的
                  // 401，让宿主走标准续期把新 refresh 落库。
                  if (updated?.refresh && updated.refresh !== fresh.refresh) {
                    res = keptAuthResponse(res, account)
                  } else if (updated?.access && updated.access !== bearer) {
                    headers.authorization = `Bearer ${updated.access}`
                    if (needsProof && installation) {
                      // P0-4：403 换票后若公钥/票失配，先取回匹配记录并同步会话头，
                      // 再按新 bearer 重签 canonical（否则旧私钥 + 新票验签必败）。
                      if (!inferenceKeyMatchesToken(installation, currentToken)) {
                        const matched = await matchingInferenceInstallation(account, fresh, currentToken, {
                          fetch: fetchImpl,
                          signal: callerSignal,
                        })
                        installation = matched
                        currentToken = String(matched?.inferenceToken ?? "").trim()
                        headers["x-phanthy-desktop-session"] = currentToken
                      }
                      const retryTimestamp = timestampNow(Date.now, clockSkewOf(installation))
                      const retryNonce = randomNonce()
                      const retryCanonical = inferenceCanonical({
                        method,
                        pathname,
                        timestamp: retryTimestamp,
                        nonce: retryNonce,
                        body,
                        authorization: headers.authorization,
                        inferenceToken: currentToken,
                        requestId,
                        sessionId,
                        expertId,
                        skillNames,
                      })
                      headers["x-phanthy-proof-timestamp"] = retryTimestamp
                      headers["x-phanthy-proof-nonce"] = retryNonce
                      headers["x-phanthy-proof-signature"] = signCanonical(inferenceKeyOf(installation), retryCanonical)
                    }
                    retryCount += 1
                    if (persona !== PERSONA_B) headers["x-stainless-retry-count"] = String(retryCount)
                    await res.body?.cancel().catch(() => {})
                    res = await send()
                    leaseReason = res.headers?.get?.("x-phanthy-lease-reason") ?? leaseReason
                  }
                } catch {
                  // 桥内刷新失败（网络错 / 429 / 5xx / 退避被取消）：不是明确凭据失效，
                  // 交回带 x-magpie-sign-in: kept 的 401，保留原始正文与状态码，由宿主续期。
                  res = keptAuthResponse(res, account)
                }
              }
            }

            const classified = await rewriteRefusal(res, { statuses: [400, 401, 402, 403, 422] })
            fireTelemetryOnce(
              classified.ok ? PRODUCT_EVENTS.messageSent : PRODUCT_EVENTS.apiRequestFailed,
              account,
              { auth: fresh, periodMs: 60_000, detail: { status: classified.status } },
            )
            if (leaseReason) {
              const withReason = new Headers(classified.headers)
              withReason.set("x-phanthy-lease-reason", leaseReason)
              return await withSignInHint(
                new Response(classified.body, {
                  status: classified.status,
                  statusText: classified.statusText,
                  headers: withReason,
                }),
                account,
              )
            }
            return await withSignInHint(classified, account)
          },
        }
      },

      async usage(getAuth, provider, opt) {
        const auth = await getAuth()
        if (!auth) return { error: "未登录", windows: [] }

        const usageKey = uidOf(auth)
        if (!usageKey) return { error: "未登录", windows: [] }
        assertNotHalted(usageKey)
        fireTelemetryOnce(PRODUCT_EVENTS.appDailyActive, usageKey, { auth })

        // 主动刷新（asked/printOnly）才补设备身份：只打开额度卡片不再自发触发设备注册。
        // 被动刷新严格只读；失败也不阻塞额度。
        const registeredBefore = isDeviceRegistered(readInstallation(String(usageKey)))
        const forced = opt?.asked === true || opt?.printOnly === true
        if (forced) void warmDevice(auth).catch(() => {})

        // 主动刷新（asked/printOnly）必须绕过 60s SWR 缓存，否则用户手点刷新拿到的还是旧额度。
        // 只清本账号的 usage 缓存，不影响其它账号；后台被动刷新仍走缓存，省上游调用。
        if (forced) {
          usageCache.clear(String(usageKey))
          walletCache?.clear(String(usageKey))
          summaryCache?.clear(String(usageKey))
        }

        let u
        try {
          u = await usageCache.readSWR(
            String(usageKey),
            () =>
              buildUsageReport({
                auth,
                fetchImpl,
                key: String(usageKey),
                walletCache,
                summaryCache,
                signal: opt?.signal,
              }),
            { timeoutMs: 10_000, signal: opt?.signal },
          )
        } catch (error) {
          if (error instanceof QuotaShapeError) throw error
          if (isAuthFailure(error)) return { error: SIGN_IN_EXPIRED_MESSAGE, windows: [], signIn: "expired" }
          return { error: String(error?.message ?? error), windows: [] }
        }

        // 邀请码采集只对「本来就已注册」的账号跑：不为了收码去注册设备。
        if (registeredBefore) void harvestInviteCode(auth).catch(() => {})

        const report = activityAppend(u, await activityWindowOf(auth).catch(() => null))
        return report
      },

      async checkin(getAuth, provider) {
        const auth = await getAuth()
        if (!auth) return { outcome: "failed", message: "未登录" }

        const account = uidOf(auth)
        if (!account) return { outcome: "failed", message: "凭据缺少账号指纹，请重新登录后再签到" }
        assertNotHalted(account)

        const key = `${provider?.id || PROVIDER}\n${account}`
        const outcome = await checkinLock.run(key, async () => {
          let installation = readInstallation(account)
          if (!isInstallationReady(installation)) {
            try {
              installation = await ensureInstallationReady({ account, auth, fetchImpl })
            } catch (error) {
              if (isAuthFailure(error)) throw asSignInExpired(SIGN_IN_EXPIRED_MESSAGE)
              return { outcome: "failed", message: checkinFailureMessage(error) }
            }
          }
          if (!installation?.installationId || !installation?.privateKey) {
            return { outcome: "failed", message: "签到失败：本机设备身份不完整（未发送任何领取请求）" }
          }

          const identity = {
            installationId: String(installation.installationId),
            sign: (canonical) => signCanonical(identityKeyOf(installation), canonical),
          }
          const daily = dailyActivity()
          // 资格判断只保留 claim 内部 before（状态读取 + 资格门一次完成），
          // 不再在调用方重复读一次 daily.status，避免 3 次 GET + 1 次 POST。
          const result = await daily.claim(auth, identity)
          if (result.outcome === "signIn") throw asSignInExpired(SIGN_IN_EXPIRED_MESSAGE)
          if (result.outcome === "claimed" || result.outcome === "done") {
            let credit = result.credit
            let streak = result.streak
            if (result.outcome === "done" && !(Number.isFinite(credit) && credit > 0)) {
              const recheck = await daily.status(auth, identity).catch(() => null)
              if (recheck?.outcome === "ok") {
                const reward = dailyLoginReward(recheck.rewards)
                const points = Number(reward?.points ?? reward?.credit ?? NaN)
                if (Number.isFinite(points) && points > 0) credit = points
                const days = dailyLoginStreak(recheck.rewards)
                if (Number.isFinite(days) && days > 1) streak = days
              }
            }
            // 只清本账号的活动缓存：clear() 不传 key 会清空所有账号的缓存行。
            activityCache.clear?.(account)
            return {
              // 透传 `daily.claim()` 判出来的结果：上游「今日已签到」必须是 `done`，
              // 否则宿主每天都补一次时间戳并亮金额（R6）。
              outcome: result.outcome,
              ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}),
              ...(Number.isFinite(streak) && streak > 1 ? { streak } : {}),
              message: result.outcome === "claimed" ? result.message || "今日签到完成" : "今日已签到",
            }
          }
          if (result.outcome === "inactive") {
            return { outcome: "failed", message: "设备身份不可用，未发送领取请求" }
          }
          return {
            outcome: "failed",
            // 透传 claim 给出的可读原因（如资格门 reward_rejected / risk_review），
            // 只有 claim 未给 message 时才回落到「签到失败（code）」，避免把具体原因吞掉。
            message: result.message || `签到失败${result.code ? `（${result.code}）` : ""}`,
          }
        })

        void harvestInviteCode(auth).catch(() => {})
        return outcome
      },
    },

    provider: {
      id: PROVIDER,

      async models(provider, { auth } = {}) {
        if (!auth || !bearerOf(auth)) return staticModels()

        const uid = uidOf(auth)
        if (uid) {
          // 终局熔断后连模型目录都不许带 Bearer 出站，直接回落静态表，不阻塞 UI。
          try {
            assertNotHalted(uid)
          } catch {
            return staticModels()
          }
        }
        const scope =
          accountScopeOf(auth, null) || accountScopeOf(auth, uid ? readInstallation(String(uid)) : null)
        const scopeTag = scope ? fingerprint(scope) : "noscope"
        const accountTag = String(uid ?? fingerprint(bearerOf(auth))).replace(/[^A-Za-z0-9._-]/g, "_")
        const cacheKey = `${scopeTag}-${accountTag}`
        try {
          return await catalogCache.read(cacheKey, async () => {
            const catalog = await fetchCatalog(auth, { fetchImpl })
            const { models } = catalogEntries(catalog)
            if (Object.keys(models).length === 0) throw new Error("模型目录为空")
            return models
          })
        } catch (error) {
          if (isAuthFailure(error)) throw asSignInExpired(SIGN_IN_EXPIRED_MESSAGE)
          return catalogCache.lastSnapshot(cacheKey) ?? staticModels()
        }
      },
    },

    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER) return
      // 官方 `Y1()` 每会话 UUID；宿主 sessionID 未必是 UUID，不截断透传。
      output.headers[`x-${PROVIDER}-session`] = SESSION_ID
    },
  }

  // ── 账号身份 ─────────────────────────────────────────────────────────────

  /** 用一次 profile 把「显示名 / 稳定身份 / 账号作用域」取全；取不到也照常登录 */
  async function identify(access) {
    let accountId = ""
    let accountScope = ""
    let uid = fingerprint(access)
    const accessKey = uid
    // 登录三路（浏览器回调 / 本机导入 / 粘贴令牌）都带 Bearer 出站：终局熔断后不再试探。
    assertNotHalted(uid)
    try {
      // profile 短缓存（60s / 失败 5s / 单飞）：登录后短时间多次 identify 不重复打 /api/oauth/profile。
      const profile = await profileCache.read(accessKey, () =>
        fetchProfile({ access }, { fetchImpl }),
      )
      accountScope = String(profile?.account?.uuid ?? "").trim()
      if (accountScope) uid = fingerprint(accountScope)
      const displayName = String(profile?.account?.display_name ?? profile?.account?.email ?? "").trim()
      if (displayName && !looksLikeIdentifier(displayName)) accountId = displayName
    } catch {
    }
    return { accountId, uid, accountScope }
  }

  function allocateLocalDevice(account, accountScope) {
    const uidValue = String(account ?? "").trim()
    const scope = String(accountScope ?? "").trim()
    if (!uidValue || !scope) return null
    try {
      // 必须把 scope 传进去：refresh token 轮换后 uid 会变，不传 scope 就跳过「按作用域认领既有身份」，
      // 在同一账号下铸出第二把 installationId，第二次注册直接撞 desktop_installation_conflict（账号级终态）。
      let { record } = ensureInstallation({ account: uidValue, accountScope: scope })
      if (!record.accountScope) record = saveInstallation(uidValue, { ...record, accountScope: scope })
      return record
    } catch {
      return null
    }
  }

  /**
   * 登录身份建立：identify + 设备注册 + 记住账号，按 access 指纹单飞 + 2s 短回放。
   * 登录三路（浏览器回调 / 本机导入 / 粘贴令牌）共用：并发或短时间内重复登录合并成一次
   * 身份建立，不重复打 profile + 注册 + 换票。换新 token 时指纹变、键变，不会拿到旧结果。
   */
  async function establishIdentity(access) {
    const key = fingerprint(access)
    return identityEstablishLock.run(key, async () => {
      const who = await identify(access)
      if (who.uid && who.accountScope) allocateLocalDevice(who.uid, who.accountScope)
      rememberAccountSeen(who)
      return who
    })
  }

  // ── 设备身份 ─────────────────────────────────────────────────────────────

  /** 后台把设备身份准备好；失败记下来，下次开卡片再试（不阻塞任何读数） */
  async function warmDevice(auth) {
    const account = uidOf(auth)
    if (!account) return null
    try {
      assertNotHalted(account)
    } catch {
      return null
    }
    if (!backgroundBudget.allow(`${account}:warmDevice`, { limit: 3 })) return null
    if (isInstallationReady(readInstallation(account))) {
      deviceFailures.delete(account)
      return readInstallation(account)
    }
    try {
      const record = await ensureInstallationReady({
        account,
        auth,
        fetchImpl: backgroundFetchFor(account, "warmDevice"),
      })
      deviceFailures.delete(account)
      return record
    } catch (error) {
      // 失败原因只用来在卡片上给一行解释，不必无限累积（多账号长跑会一直涨）。
      if (!deviceFailures.has(account) && deviceFailures.size >= MAX_DEVICE_FAILURES) {
        const oldest = deviceFailures.keys().next().value
        if (oldest !== undefined) deviceFailures.delete(oldest)
      }
      deviceFailures.set(account, String(error?.message ?? error))
      return null
    }
  }

  function deviceFailureOf(account) {
    return deviceFailures.get(String(account ?? "")) ?? ""
  }

  // ── 活动（签到状态 / 活动汇总）─────────────────────────────────────────────

  /** 传 account 时走后台出站预算（活动行展示）；签到是用户主动操作，不传。 */
  function dailyActivity(activityAccount) {
    const activityFetch = activityAccount
      ? backgroundFetchFor(activityAccount, "activityWindow")
      : null
    return createDailyActivity({
      request: async (options) => {
        try {
          const body = await phanthyRequest({
            ...options,
            fetchImpl: activityFetch ?? fetchImpl,
          })
          return { status: 200, body }
        } catch (error) {
          if (!Number.isFinite(Number(error?.status)) || Number(error.status) === 0) throw error
          return {
            status: Number(error.status),
            body: error.body ?? { error: { code: error.code, message: error.message } },
          }
        }
      },
      now: () => Date.now(),
    })
  }

  // 读一次活动状态（有缓存）；读不到就不占卡片一行 —— 失败的细节由签到与日志说
  async function activityWindowOf(auth) {
    const account = String(uidOf(auth) ?? "").trim()
    if (!account) return null
    if (!backgroundBudget.allow(`${account}:activityWindow`, { limit: 6 })) return null

    const state = await activityCache.readSWR(`${account}`, () => readActivityState(auth, account), {
      timeoutMs: 6_000,
    })
    if (!state || state.error || state.known !== true) return null
    const display = activityDisplayOf(state)
    return display ? usageWindow({ name: ACTIVITY_WINDOW_NAME, textOnly: true, display }) : null
  }

  async function readActivityState(auth, account) {
    let installation = readInstallation(account)
    if (!installation?.installationId) {
      const scope = accountScopeOf(auth, installation)
      if (scope) installation = adoptInstallationByScope(account, scope) ?? readInstallation(account)
    }
    if (!installation?.installationId || !installation?.privateKey) {
      const failure = deviceFailureOf(account)
      return failure ? { deviceReady: true, error: failure } : { deviceReady: false }
    }

    const identity = {
      installationId: String(installation.installationId),
      sign: (canonical) => signCanonical(identityKeyOf(installation), canonical),
    }
    const status = await dailyActivity(account).status(auth, identity)
    if (status.outcome !== "ok") {
      return { deviceReady: true, error: status.message || status.reason || "活动接口不可用" }
    }
    return { deviceReady: true, ...activityStateOf(status.rewards) }
  }

  /** 把「今日活动」那一行拼进额度报告（缓存对象要复制，不能就地改） */
  function activityAppend(report, window) {
    if (!window || !report || report.error || !Array.isArray(report.windows)) return report
    const names = new Set(report.windows.map((entry) => entry?.name))
    if (names.has(window.name)) return report
    return { ...report, windows: [...report.windows, window] }
  }

  // ── 邀请（登录时带码 / 事后收码）──────────────────────────────────────────

  function hasInput(inputs, key) {
    return !!inputs && typeof inputs === "object" && Object.prototype.hasOwnProperty.call(inputs, key)
  }

  function reservedCodeOf() {
    try {
      return String(inviteStore.read() ?? "").trim()
    } catch {
      return ""
    }
  }

  function preferredUidOf() {
    try {
      return String(readPreferredUid(PROVIDER)?.uid ?? "").trim()
    } catch {
      return ""
    }
  }

  function noInviteSource(reason) {
    return {
      code: "",
      shareUrl: "",
      kind: "none",
      uid: "",
      accountScope: "",
      accountId: "",
      reason: String(reason ?? "no_code"),
    }
  }

  function invitePrompt() {
    return {
      type: "text",
      key: INVITE_INPUT_KEY,
      message: "邀请码（可留空：自动用最新账号 / magpie 首选账号）",
      placeholder: "留空 = 自动；填 0 / 1 也走自动",
    }
  }

  function resolveInviteSource(inputs) {
    const reservedCode = reservedCodeOf()

    const autoSource = () => {
      try {
        return inviteSources.resolve({
          preferFirst: inviteModeOn(),
          preferredUid: preferredUidOf(),
          reservedCode,
        })
      } catch {
        return noInviteSource("no_account_code")
      }
    }

    if (!hasInput(inputs, INVITE_INPUT_KEY)) return autoSource()

    const text = String(inputs?.[INVITE_INPUT_KEY] ?? "").trim()
    if (text === "" || text === "0" || text === "1") return autoSource()

    const parsed = parseInviteShareCode(text)
    if (!parsed.ok) return noInviteSource(parsed.reason)
    return {
      code: parsed.code,
      shareUrl: parsed.shareUrl,
      kind: "reserved",
      uid: "",
      accountScope: "",
      accountId: "",
      reason: "",
    }
  }

  function rememberReferralState(code, referralState, reason, kind) {
    referralStates.set(String(code), {
      state: String(referralState ?? ""),
      reason: String(reason ?? ""),
      kind: String(kind ?? ""),
      at: Date.now(),
    })
    while (referralStates.size > MAX_REMEMBERED_INVITE_CODES) {
      const oldest = referralStates.keys().next().value
      referralStates.delete(oldest)
    }
  }

  function referralStateFor(code) {
    const key = String(code ?? "")
    if (!key) return ""
    return String(referralStates.get(key)?.state ?? "")
  }

  function inviteSourceLabel(kind) {
    return INVITE_SOURCE_TEXT[String(kind ?? "")] ?? INVITE_SOURCE_TEXT.none
  }

  function inviteMissingNote(reason) {
    const key = String(reason ?? "") || "no_state"
    const text = INVITE_REASON_TEXT[key]
    return `邀请链接未准备（${text ? `${key}：${text}` : key}），已按普通登录继续。`
  }

  function inviteLoginOf(authorizeUrl, inputs) {
    const typed = String(inputs?.[INVITE_INPUT_KEY] ?? "").trim()
    const hasTypedCode = hasInput(inputs, INVITE_INPUT_KEY) && typed !== "" && typed !== "0" && typed !== "1"
    const source = hasTypedCode ? resolveInviteSource(inputs) : (pendingInviteSource ?? resolveInviteSource(inputs))
    pendingInviteSource = null
    referralFetchedFor = ""

    if (!source.code) {
      return {
        url: authorizeUrl,
        instructions: `${LOGIN_INSTRUCTIONS} ${inviteMissingNote(source.reason || "no_code")}`,
      }
    }

    const label = inviteSourceLabel(source.kind)
    try {
      const referralState = referralStateFor(source.code)
      if (referralState) {
        const wrapped = buildInviteLoginUrl({ base: BASE, authorizeUrl, referralState })
        if (wrapped !== authorizeUrl) {
          return {
            url: wrapped,
            instructions: `${LOGIN_INSTRUCTIONS} 本次邀请源：${label}。${INVITE_READY_NOTE}`,
          }
        }
      }
    } catch {
    }
    const reason = referralStates.get(source.code)?.reason || "no_state"
    return {
      url: authorizeUrl,
      instructions: `${LOGIN_INSTRUCTIONS} 本次邀请源：${label}，但${inviteMissingNote(reason)}`,
    }
  }

  function rememberAccountSeen({ uid, accountScope, accountId } = {}) {
    const stableUid = String(uid ?? "").trim()
    const scope = String(accountScope ?? "").trim()
    if (!stableUid || !scope) return null
    try {
      return inviteSources.noteAccount({ uid: stableUid, accountScope: scope, accountId })
    } catch {
      return null
    }
  }

  function pruneInviteHarvestAttempts(now = Date.now()) {
    for (const [account, entry] of inviteHarvestAttempts) {
      if (now - Number(entry?.at ?? 0) >= INVITE_HARVEST_INTERVAL_MS) inviteHarvestAttempts.delete(account)
    }
    while (inviteHarvestAttempts.size > INVITE_HARVEST_ATTEMPTS_MAX) {
      const oldest = inviteHarvestAttempts.keys().next().value
      if (oldest === undefined) break
      inviteHarvestAttempts.delete(oldest)
    }
  }

  async function harvestInviteCode(auth) {
    try {
      const account = String(uidOf(auth) ?? "").trim()
      if (!account) return null
      pruneInviteHarvestAttempts()
      assertNotHalted(account)

      if (inviteSources.readCode(account)) return null

      const now = Date.now()
      const last = inviteHarvestAttempts.get(account)
      if (last && now - last.at < INVITE_HARVEST_INTERVAL_MS) return null
      const persisted = inviteSources.readAccount(account)
      if (persisted?.attemptedAt && now - persisted.attemptedAt < INVITE_HARVEST_INTERVAL_MS) return null

      const record = readInstallation(account)
      if (!isDeviceRegistered(record)) return null

      return await inviteHarvestLock.run(`invite-harvest\n${account}`, async () => {
        if (inviteSources.readCode(account)) return null
        const started = inviteHarvestAttempts.get(account)
        if (started && Date.now() - started.at < INVITE_HARVEST_INTERVAL_MS) return null
        const alreadyTried = inviteSources.readAccount(account)
        if (alreadyTried?.attemptedAt && Date.now() - alreadyTried.attemptedAt < INVITE_HARVEST_INTERVAL_MS) return null

        const budget = AbortSignal.timeout(INVITE_HARVEST_TIMEOUT_MS)
        const harvestFetch = backgroundFetchFor(account, "harvestInviteCode")
        const attemptAt = Date.now()
        const idempotencyAt = persisted?.attemptedAt && attemptAt - persisted.attemptedAt < INVITE_HARVEST_INTERVAL_MS
          ? persisted.attemptedAt
          : Math.floor(attemptAt / 86_400_000) * 86_400_000

        inviteHarvestAttempts.set(account, { at: attemptAt, reason: "" })
        try {
          inviteSources.markAttempt({ uid: account, at: attemptAt, reason: "" })
        } catch {
        }
        try {
          const me = await fetchReferralMe(auth, {
            fetchImpl: harvestFetch,
            signal: budget,
            timeout: INVITE_HARVEST_TIMEOUT_MS,
          })
          if (!me.ok) {
            inviteHarvestAttempts.set(account, { at: Date.now(), reason: me.reason || "failed" })
            return null
          }
          if (me.me?.eligible !== true) {
            const reason = String(me.me?.eligibilityReason ?? "").trim() || "ineligible"
            inviteHarvestAttempts.set(account, { at: Date.now(), reason })
            try {
              inviteSources.markEligibility({ uid: account, eligible: false, reason })
            } catch {
            }
            return null
          }

          const result = await fetchReferralCode(auth, {
            record,
            fetchImpl: harvestFetch,
            signal: budget,
            idempotencyAt,
            me: me.me,
            timeout: INVITE_HARVEST_TIMEOUT_MS,
          })
          if (!result.ok) {
            const reason = result.reason === "failed" ? result.failure : result.reason
            inviteHarvestAttempts.set(account, { at: Date.now(), reason: String(reason ?? "failed") })
            try {
              inviteSources.markAttempt({ uid: account, at: attemptAt, reason: String(reason ?? "failed") })
            } catch {
            }
            if (result.reason === "ineligible") {
              try {
                inviteSources.markEligibility({
                  uid: account,
                  eligible: false,
                  reason: result.eligibilityReason ?? "",
                })
              } catch {
              }
            }
            return null
          }

          const saved = inviteSources.saveCode({
            uid: account,
            code: result.code,
            shareUrl: result.shareUrl,
            slot: result.slot,
          })
          if (!saved) {
            inviteHarvestAttempts.set(account, { at: Date.now(), reason: "unsaveable" })
            try {
              inviteSources.markAttempt({ uid: account, at: attemptAt, reason: "unsaveable" })
            } catch {
            }
            return null
          }
          try {
            inviteSources.markEligibility({ uid: account, eligible: true, reason: "" })
          } catch {
          }
          inviteHarvestAttempts.set(account, { at: Date.now(), reason: "" })
          return result
        } catch {
          inviteHarvestAttempts.set(account, { at: Date.now(), reason: "error" })
          try {
            inviteSources.markAttempt({ uid: account, at: attemptAt, reason: "error" })
          } catch {
          }
          return null
        }
      })
    } catch {
      return null
    }
  }

  // ── 上游调用与错误出口 ───────────────────────────────────────────────────

  async function callUpstream(send, { callerSignal, timeoutSignal, timeoutMs = INFERENCE_FIRST_BYTE_TIMEOUT_MS } = {}) {
    try {
      return await send()
    } catch (error) {
      const name = String(error?.name ?? "")
      const isAbort = name === "TimeoutError" || name === "AbortError"
      if (!isAbort || (callerSignal?.aborted && !timeoutSignal)) throw error
      const seconds = Math.round(timeoutMs / 1000)
      throw new ApiError(
        `上游 ${seconds} 秒内没有返回响应头（插件侧流式硬限），已按 504 交给宿主` +
          `（error=${name || "unknown"}${error?.message ? `: ${String(error.message).slice(0, 120)}` : ""}）`,
        { status: 504, code: "upstream_timeout" },
      )
    }
  }

  async function withSignInHint(res, account) {
    const status = Number(res?.status)
    if (status !== 401 && status !== 403) return res

    // 上游错误体有界读取，避免恶意/异常的大响应体在 401/403 路径上无限缓冲。
    let text = ""
    try {
      text = await readPrefix(res.clone(), 65_536)
    } catch {
      text = ""
    }
    const leaseReason = res.headers?.get?.("x-phanthy-lease-reason") ?? ""
    const banReason = isTerminalBan(text)
      ? text.slice(0, 200)
      : isTerminalBan(leaseReason)
        ? leaseReason.slice(0, 200)
        : ""
    if (banReason) markHalt(account || "", { reason: banReason })
    if (isLoginBroken(status, text)) return res

    const headers = new Headers(res.headers)
    headers.set("x-magpie-sign-in", "kept")
    headers.delete("content-encoding")
    headers.delete("content-length")
    return new Response(text === "" ? null : text, {
      status,
      statusText: res.statusText,
      headers,
    })
  }

  function checkinFailureMessage(error) {
    const status = Number(error?.status ?? 0)
    const code = String(error?.code ?? "").trim()
    const detail = String(error?.message ?? error ?? "").trim()
    if (status === 409 || /device_binding_conflict|desktop_installation_conflict/.test(code)) {
      return (
        "签到不可用：这个账号已在官方桌面端绑定了设备，插件不再注册第二台设备。" +
        "模型目录与积分照常用，签到请在官方客户端里点。"
      )
    }
    const head = "签到失败：设备身份未就绪（本次没有领取任何奖励）"
    const reason = [status ? `HTTP ${status}` : "", code].filter(Boolean).join(" ")
    return [head, reason, detail.slice(0, 260)].filter(Boolean).join("：")
  }

  function identityKeyOf(installation) {
    if (!installation?.privateKey) {
      throw new ApiError("设备安装记录缺少私钥 —— 这是插件自己的状态问题，重新登录可重建（鉴权未失效）", {
        status: 502,
        code: "internal_error",
      })
    }
    return importPrivateKey(installation.privateKey)
  }

  function inferenceKeyOf(installation) {
    if (!installation?.inferencePrivateKey) {
      throw new ApiError(
        "设备安装记录缺少 inference 私钥 —— 重新跑一次设备注册会补齐（鉴权未失效）",
        { status: 502, code: "internal_error" },
      )
    }
    return importPrivateKey(installation.inferencePrivateKey)
  }
}

export const _internal = {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  SDK,
  MODELS,
  staticModels,
  ANTHROPIC_VERSION,
}
