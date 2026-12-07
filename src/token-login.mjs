// 「粘贴令牌」登录 —— 第三条登录路径，用来兜住前两条都走不通的机器：
//   · 独立浏览器窗口打不开（没有 Chromium / 被已有实例接管 / 公司策略禁了）
//   · 官方桌面端没装，或装了但那份凭据已经过期
//
// 用户把下面任意一种东西粘进来都算数：
//   ① 官方客户端 `~/.phanthy-code/.credentials.json` 的**全文**（JSON，含 refreshToken）
//   ② 只有 access token 的 JSON（`{"accessToken": "…"}`）
//   ③ 裸 access token（可以带 `Bearer ` 前缀）
//   ④ 只有一个 refresh_token（`{"refreshToken": "…"}`）—— 插件自己去换一张 access
//
// ①③④ 走 oauth 型登录态（magpie 会保存 refresh / access / expires，到期自动续期）；
// 只有裸 access token 时是 api 型登录态，约半小时后要重新登录 —— 这条限制写在
// 登录方式的说明里，不让用户在半小时后自己猜为什么掉线。

import { isCredentialRejected, refreshAccessToken } from "./oauth.mjs"

export class TokenInputError extends Error {
  constructor(message) {
    super(message)
    this.name = "TokenInputError"
    this.code = "invalid_token_input"
    this.status = 400
  }
}

const ACCESS_KEYS = ["access", "accessToken", "access_token", "token"]
const REFRESH_KEYS = ["refresh", "refreshToken", "refresh_token"]
const EXPIRY_KEYS = ["expires", "expiresAt", "expires_at"]

/** 官方桌面端的凭据文件里，这些字段说明「这是设备会话」，不能当登录态复制 */
const SESSION_KEYS = ["desktop_inference_token", "privateKey", "private_key", "device_private_key"]

function textOf(value) {
  return typeof value === "string" ? value.trim() : ""
}

function numberOf(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 过期时间是数字（毫秒时间戳）或字符串，两种都要认 */
function expiryOf(node) {
  if (!node || typeof node !== "object") return 0
  for (const key of EXPIRY_KEYS) {
    if (!(key in node)) continue
    const n = numberOf(node[key])
    if (n > 0) return n
  }
  return 0
}

function pick(object, keys) {
  if (!object || typeof object !== "object") return ""
  for (const key of keys) {
    const value = textOf(object[key])
    if (value) return value
  }
  return ""
}

function stripQuotes(value) {
  const text = String(value ?? "").trim()
  if (text.length >= 2 && /^["'`]/.test(text) && text.endsWith(text[0])) return text.slice(1, -1).trim()
  return text
}

/** 一个像样的令牌：够长、没有空白、没有换行 */
export function looksLikeToken(value) {
  const text = textOf(value)
  if (text.length < 20) return false
  if (/\s/.test(text)) return false
  return /^[A-Za-z0-9._~+/-]+=*$/.test(text)
}

/**
 * 把用户粘进来的东西解析成 { access, refresh, expiresAt, source }。
 * 解析不出令牌时抛 `TokenInputError`，消息里写清下一步该粘什么。
 */
export function parsePastedCredential(input) {
  const raw = stripQuotes(input)
  if (!raw) {
    throw new TokenInputError(
      "没有收到内容。把 access token，或者官方客户端 ~/.phanthy-code/.credentials.json 的全文粘进来。",
    )
  }

  if (raw.startsWith("{")) {
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new TokenInputError(`看起来是 JSON，但解析失败：${String(error?.message ?? error).slice(0, 160)}`)
    }
    const node =
      (parsed?.claudeAiOauth && typeof parsed.claudeAiOauth === "object" ? parsed.claudeAiOauth : null) ??
      (parsed?.oauth && typeof parsed.oauth === "object" ? parsed.oauth : null) ??
      parsed
    if (SESSION_KEYS.some((key) => node && typeof node === "object" && key in node)) {
      throw new TokenInputError(
        "这份 JSON 里有设备会话字段（推理令牌 / 设备私钥），不是登录凭据。只要 claudeAiOauth 里的 accessToken / refreshToken。",
      )
    }
    const access = pick(node, ACCESS_KEYS)
    const refresh = pick(node, REFRESH_KEYS)
    const expiresAt = expiryOf(node)
    if (!access && !refresh) {
      throw new TokenInputError(
        "这份 JSON 里没有 accessToken 也没有 refreshToken。确认复制的是官方客户端的 .credentials.json。",
      )
    }
    if (access && !looksLikeToken(access)) {
      throw new TokenInputError("accessToken 的格式不像令牌（太短或含空白），确认没有把整段 JSON 粘到单个字段里。")
    }
    return { access, refresh, expiresAt, source: "json" }
  }

  const bearer = raw.replace(/^bearer\s+/i, "").trim()
  if (!looksLikeToken(bearer)) {
    throw new TokenInputError(
      "粘贴的内容不像令牌（access token 是 20 位以上、没有空格的一串）。可以粘裸令牌，也可以粘 .credentials.json 全文。",
    )
  }
  return { access: bearer, refresh: "", expiresAt: 0, source: "bearer" }
}

/**
 * 把粘贴内容变成 magpie 认得的登录态字段。
 *
 * 有 refresh_token 时**先用它换一张新 access**：这样粘进来的东西哪怕已经过期也能用，
 * 而换回来的新 refresh 会随登录态一起存下，之后由宿主自动续期。
 */
export async function resolvePastedCredential({ text, fetchImpl, now = Date.now } = {}) {
  const parsed = parsePastedCredential(text)

  if (parsed.refresh) {
    try {
      const token = await refreshAccessToken({ refreshToken: parsed.refresh, fetchImpl })
      return {
        access: token.access,
        refresh: token.refresh || parsed.refresh,
        expires: token.expires || parsed.expiresAt || 0,
        reusedRefresh: true,
        source: parsed.source,
      }
    } catch (error) {
      if (!isCredentialRejected(error)) throw error
      if (!parsed.access) {
        throw new TokenInputError(
          `这个 refresh_token 已经被服务端拒绝（${String(error?.code || error?.message || "invalid_grant")}）：` +
            "多半是官方客户端已经换过一张、旧的作废了。请重新复制最新的 .credentials.json，或改用浏览器登录。",
        )
      }
    }
  }

  const expires = parsed.expiresAt
  if (expires && expires <= now()) {
    throw new TokenInputError(
      `这张 access token 已经过期（${new Date(expires).toISOString()}）。请用浏览器登录，或粘含 refreshToken 的完整凭据。`,
    )
  }

  return {
    access: parsed.access,
    refresh: parsed.refresh,
    expires,
    reusedRefresh: false,
    source: parsed.source,
  }
}

/** 只有 access token（没有 refresh）时，登录态在宿主那边会退化：说清代价 */
export function pasteTokenNotice({ refresh }) {
  if (refresh) return "已用 refresh_token 换到新令牌，之后由 magpie 自动续期。"
  return "只导入了一张 access token：大约 30 分钟后失效，届时需要重新粘贴（想一劳永逸就用浏览器登录）。"
}
