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

import { ApiError, TIMEOUT, asSignInExpired, isAuthFailure } from "./src/api.mjs"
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
import { ensureInstallationReady, isInstallationReady, refreshInferenceToken } from "./src/production-auth.mjs"
import { launchIsolatedLogin } from "./src/isolated-login.mjs"
import { detectLocalLogin, readImportedAccess, summarizeDetection } from "./src/local-import.mjs"
import {
  CODES,
  OFFICIAL_APP_VERSION,
  OFFICIAL_CLIENT_SOURCE,
  OFFICIAL_INFERENCE_UA,
  defaultDeviceHeader,
  isLoginBroken,
  readPrefix,
} from "./src/http.mjs"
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
import { generatePkce, randomState, startLoopback } from "./src/oauth-pkce.mjs"
import { assertTrustedUrl } from "./src/origin.mjs"
import { fetchCatalog, fetchProfile, request as phanthyRequest } from "./src/phanthy-api.mjs"
import { RESUME_CSP, RESUME_PATH, openInProfile, renderResumePage } from "./src/resume-window.mjs"
import { createDailyActivity, dailyLoginReward, dailyLoginStreak } from "./src/activity.mjs"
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

const FALLBACK_LOGIN_NOTE =
  "没能打开独立登录窗口（没找到 Chromium / 启动失败 / 被已有的浏览器实例接管），已改用你的默认浏览器打开授权页。"

const RESUME_WINDOW_DELAY_MS = 40_000

const RESUME_NOTE =
  "如果 40 秒后还在等，插件会在同一个独立窗口里多开一页「继续授权」：它会先自动试一次，" +
  "不成功就点页面上的按钮（只对刚登录的那个账号有效，换号请回 magpie 重新点「+」）。"

const HOST_HEADERS_TO_DROP = [
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "authorization",
  "x-api-key",
  "user-agent",
  "x-phanthy-desktop-session",
  "x-phanthy-session",
  "x-phanthycode-session",
  "x-phanthy-proof-signature",
  "x-phanthy-proof-nonce",
  "x-phanthy-proof-timestamp",
]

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
  const fetchImpl = resolveFetch(_options)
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

  // 设备身份这次没准备成功的原因（按账号）；成功就清掉。
  const deviceFailures = new Map()

  const inviteStore = createInviteStore(PROVIDER)

  const inviteSources = createInviteSourceStore(PROVIDER)

  const inviteHarvestAttempts = new Map()

  let pendingInviteSource = null
let referralFetchedFor = ""

  const inviteHarvestLock = createRefreshLock({ replayMs: 0 })

  const referralStates = new Map()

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
      maxConcurrency: 4,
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
            if (!explicit && referralFetchedFor === source.code) return null
            referralFetchedFor = source.code

            const { state: referralState, reason, status } = await fetchReferralState({
              base: BASE,
              code: source.code,
              fetchImpl,
            })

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
                  try {
                    const redirected = typeof code === "string" && code ? { code, state } : await listener.wait()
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

                    const who = await identify(token.access)

                    allocateLocalDevice(who.uid, who.accountScope)
                    rememberAccountSeen(who)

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
                    try {
                      await launch?.close?.()
                    } catch {}
                    try {
                      listener.close()
                    } catch {}
                  }
                },
              }
            } catch (error) {
              stopResumeTimers()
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
              const who = await identify(imported.access)

              allocateLocalDevice(who.uid, who.accountScope)
              rememberAccountSeen(who)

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
              const who = await identify(resolved.access)

              allocateLocalDevice(who.uid, who.accountScope)
              rememberAccountSeen(who)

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
        try {
          const t = await refreshLock.run(`${PROVIDER}\n${auth.refresh}`, () =>
            refreshAccessToken({ refreshToken: auth.refresh, base: BASE, fetchImpl }),
          )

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
          if (isAccountDisabled(text)) {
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

            const headers = {
              authorization: `Bearer ${bearer}`,
              "content-type": "application/json",
              "anthropic-version": ANTHROPIC_VERSION,
              "user-agent": OFFICIAL_INFERENCE_UA,
              "x-app": "cli",
              "x-phanthy-client-source": OFFICIAL_CLIENT_SOURCE,
              "x-phanthy-client-version": OFFICIAL_APP_VERSION,
              "x-phanthy-cli-device": defaultDeviceHeader(),
            }
            for (const [key, value] of incoming) {
              const lower = key.toLowerCase()
              // 宿主内部头（x-magpie-caller-agent / -name / -via）只用于 magpie 本地路由，
              // 绝不能写进第三方上游日志。1.0.2：按前缀丢弃，避免新增宿主头时再次漏过。
              if (lower.startsWith("x-magpie-")) continue
              if (HOST_HEADERS_TO_DROP.includes(lower)) continue
              headers[lower] = value
            }

            const phanthySession =
              incoming.get("x-phanthy-session") || incoming.get("x-phanthycode-session")
            if (phanthySession) {
              headers["x-claude-code-session-id"] = phanthySession
              delete headers["x-phanthy-expert-id"]
              delete headers["x-phanthy-skill-names"]
            }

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

            let installation = readInstallation(account)
            if (!isInstallationReady(installation)) {
              installation = await ensureInstallationReady({ account, auth: fresh, fetchImpl })
            }
            const inferenceToken = String(installation?.inferenceToken ?? "").trim()
            if (!inferenceToken) {
              throw new ApiError("设备注册完成但没拿到 desktop_inference_token", {
                status: 502,
                code: "internal_error",
              })
            }

            const pathname = new URL(url).pathname
            const requestId = incoming.get("x-request-id") || randomRequestId()
            const sessionId = String(headers["x-claude-code-session-id"] ?? "")
            const expertId = String(headers["x-phanthy-expert-id"] ?? "")
            const skillNames = String(headers["x-phanthy-skill-names"] ?? "")

            const timestamp = timestampNow()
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

            headers["x-request-id"] = requestId
            headers["x-phanthy-desktop-session"] = inferenceToken
            headers["x-phanthy-proof-timestamp"] = timestamp
            headers["x-phanthy-proof-nonce"] = nonce
            headers["x-phanthy-proof-signature"] = signature

            const send = async () => {
              const timeoutSignal = callerSignal ? undefined : AbortSignal.timeout(TIMEOUT.stream)
              return await callUpstream(
                () =>
                  fetchImpl(url, {
                    method,
                    headers,
                    body,
                    redirect: "manual",
                    signal: callerSignal ?? timeoutSignal,
                  }),
                { callerSignal, timeoutSignal },
              )
            }

            let res = await send()

            const MAX_INFERENCE_RETRIES = 2
            let currentToken = inferenceToken
            for (let attempt = 0; attempt < MAX_INFERENCE_RETRIES; attempt += 1) {
              if (res.status !== 403 || callerSignal?.aborted) break
              const peek = await readPrefix(res.clone(), 65_536)
              if (!/request_not_authorized/.test(peek)) break

              const renewed = await refreshInferenceToken({
                account,
                auth: fresh,
                fetchImpl,
              })
              const nextToken = String(renewed?.inferenceToken ?? "").trim()
              if (!nextToken || nextToken === currentToken) break
              currentToken = nextToken

              const retryTimestamp = timestampNow()
              const retryNonce = randomNonce()
              const retryCanonical = inferenceCanonical({
                method,
                pathname,
                timestamp: retryTimestamp,
                nonce: retryNonce,
                body,
                authorization: headers.authorization,
                inferenceToken: nextToken,
                requestId,
                sessionId,
                expertId,
                skillNames,
              })
              headers["x-phanthy-desktop-session"] = nextToken
              headers["x-phanthy-proof-timestamp"] = retryTimestamp
              headers["x-phanthy-proof-nonce"] = retryNonce
              headers["x-phanthy-proof-signature"] = signCanonical(inferenceKeyOf(renewed), retryCanonical)

              await res.body?.cancel().catch(() => {})
              res = await send()
            }

            const classified = await rewriteRefusal(res, { statuses: [400, 401, 402, 403, 422] })
            return await withSignInHint(classified)
          },
        }
      },

      async usage(getAuth, provider, opt) {
        const auth = await getAuth()
        if (!auth) return { error: "未登录", windows: [] }

        const usageKey = uidOf(auth)
        if (!usageKey) return { error: "未登录", windows: [] }

        // 设备身份在后台补齐：推理与签到都要它，而卡片正是用户会先看一眼的地方。
        // 失败不阻塞额度 —— 只是没有那一行活动。
        const registeredBefore = isDeviceRegistered(readInstallation(String(usageKey)))
        void warmDevice(auth)

        // 主动刷新（asked/printOnly）必须绕过 60s SWR 缓存，否则用户手点刷新拿到的还是旧额度。
        // 只清本账号的 usage 缓存，不影响其它账号；后台被动刷新仍走缓存，省上游调用。
        const forced = opt?.asked === true || opt?.printOnly === true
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
              }),
            { timeoutMs: 10_000, signal: opt?.signal },
          )
        } catch (error) {
          if (error instanceof QuotaShapeError) throw error
          if (isAuthFailure(error)) return { error: SIGN_IN_EXPIRED_MESSAGE, windows: [] }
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
          const state = await daily.status(auth, identity)
          if (state.outcome === "ok") {
            const already = claimedFrom(state.rewards, "今日已签到")
            if (already) return already
          }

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
            activityCache.clear?.()
            return {
              outcome: "claimed",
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
            message: `签到失败${result.code ? `（${result.code}）` : ""}`,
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
      if (id !== PROVIDER || !input?.sessionID) return
      output.headers[`x-${PROVIDER}-session`] = String(input.sessionID).slice(0, 128)
    },
  }

  // ── 账号身份 ─────────────────────────────────────────────────────────────

  /** 用一次 profile 把「显示名 / 稳定身份 / 账号作用域」取全；取不到也照常登录 */
  async function identify(access) {
    let accountId = ""
    let accountScope = ""
    let uid = fingerprint(access)
    try {
      const profile = await fetchProfile({ access }, { fetchImpl })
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
      let { record } = ensureInstallation({ account: uidValue })
      if (!record.accountScope) record = saveInstallation(uidValue, { ...record, accountScope: scope })
      return record
    } catch {
      return null
    }
  }

  // ── 设备身份 ─────────────────────────────────────────────────────────────

  /** 后台把设备身份准备好；失败记下来，下次开卡片再试（不阻塞任何读数） */
  async function warmDevice(auth) {
    const account = uidOf(auth)
    if (!account) return null
    if (isInstallationReady(readInstallation(account))) {
      deviceFailures.delete(account)
      return readInstallation(account)
    }
    try {
      const record = await ensureInstallationReady({ account, auth, fetchImpl })
      deviceFailures.delete(account)
      return record
    } catch (error) {
      deviceFailures.set(account, String(error?.message ?? error))
      return null
    }
  }

  function deviceFailureOf(account) {
    return deviceFailures.get(String(account ?? "")) ?? ""
  }

  // ── 活动（签到状态 / 活动汇总）─────────────────────────────────────────────

  function dailyActivity() {
    return createDailyActivity({
      request: async (options) => {
        try {
          const body = await phanthyRequest({ ...options, fetchImpl })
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

  function claimedFrom(rewards, message) {
    const reward = dailyLoginReward(rewards)
    if (!reward) return null
    const credit = Number(reward.points ?? reward.credit ?? 0)
    const streak = dailyLoginStreak(rewards)
    return {
      outcome: "claimed",
      ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}),
      ...(Number.isFinite(streak) && streak > 1 ? { streak } : {}),
      message,
    }
  }

  /** 读一次活动状态（有缓存）；读不到就不占卡片一行 —— 失败的细节由签到与日志说 */
  async function activityWindowOf(auth) {
    const account = String(uidOf(auth) ?? "").trim()
    if (!account) return null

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
    const status = await dailyActivity().status(auth, identity)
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

  async function harvestInviteCode(auth) {
    try {
      const account = String(uidOf(auth) ?? "").trim()
      if (!account) return null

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
            fetchImpl,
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
            fetchImpl,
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

  async function callUpstream(send, { callerSignal, timeoutSignal } = {}) {
    try {
      return await send()
    } catch (error) {
      const name = String(error?.name ?? "")
      const isAbort = name === "TimeoutError" || name === "AbortError"
      if (!isAbort || (callerSignal?.aborted && !timeoutSignal)) throw error
      const seconds = Math.round(TIMEOUT.stream / 1000)
      throw new ApiError(
        `上游 ${seconds} 秒内没有返回响应头（插件侧流式硬限），已按 504 交给宿主` +
          `（error=${name || "unknown"}${error?.message ? `: ${String(error.message).slice(0, 120)}` : ""}）`,
        { status: 504, code: "upstream_timeout" },
      )
    }
  }

  async function withSignInHint(res) {
    const status = Number(res?.status)
    if (status !== 401 && status !== 403) return res

    let text = ""
    try {
      text = await res.clone().text()
    } catch {
      text = ""
    }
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
