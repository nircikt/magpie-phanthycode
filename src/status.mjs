const MONEY =
  /(?:积分|点数|余额|额度|配额|钱包)[^。．!！\n]{0,10}(?:不足|用尽|耗尽|不够|已用完|为零|为 ?0)|(?:不足|用尽|耗尽|不够)[^。．!！\n]{0,6}(?:积分|点数|余额|额度)|欠费|请充值|需要充值|充值通道|充值后|insufficient\s+(?:credit|credits|balance|funds?|points?|quota)|(?:credit|credits|balance|funds?|points?|quota)\s+(?:is\s+|are\s+)?(?:insufficient|exhausted|empty|zero|too\s+low)|out\s+of\s+(?:credits?|funds?|points?|balance|quota)|no\s+(?:credits?|balance|quota)(?:\s+(?:left|remaining))?|insufficient_quota|exceeded\s+your\s+current\s+quota/i

const NO_CREDITS = /insufficient_credits|out\s+of\s+credits|credits\s+exhausted/i

const MODEL_ENTITLEMENT =
  /model_not_allowed|model_not_entitled|not\s+(?:allowed|permitted)\s+for\s+(?:this|your)\s+plan|not\s+in\s+(?:your|the)\s+plan|不在(?:你的|当前)?套餐内|(?:该|此)?模型[^。．!！\n]{0,12}套餐/i

const PLAN_REQUIRED =
  /missing_or_expired_plan|\bplan_required\b|no\s+active\s+plan|not\s+subscribed|subscription\s+required|missing_entitlement|套餐(?:已)?到期|未订阅|无可用套餐/i

const ACCOUNT_DISABLED =
  /disabled_account|account_disabled|account_frozen|account[^。．!！\n]{0,24}(?:has been\s+|is\s+)?(?:disabled|frozen|suspended)|(?:账户|账号)[^。．!！\n]{0,12}(?:已被)?(?:禁用|冻结|封禁)|此账户已被禁用/i

const UPSTREAM_TIMEOUT = /\btimeout\b|\btimed?\s*out\b|超时/i

const UPSTREAM_UNAVAILABLE =
  /temporarily\s+unavailable|暂时(?:不可用|无法使用)|临时(?:不可用|无法使用)|上游(?:服务)?不可用|服务(?:暂时|临时)?不可用|(?:upstream|service|gateway)(?:\s+is)?\s+(?:temporarily\s+)?unavailable/i

const CHANNEL_DOWN =
  /bad[_ ]response[_ ]status[_ ]code|bad\s+response\s+status\s+code|no\s+available\s+channels?|无可用渠道|所有渠道|上游(?:服务)?(?:错误|异常|失败)|网关(?:错误|异常)|upstream\s+(?:error|failure)/i

const MODEL_UNSERVED =
  /(?:模型|该模型|此模型)[^。．!！\n]{0,60}(?:不存在|不支持|不可用|无权|未开通|未授权|已下线|已停用)|无权(?:访问|使用)(?:该|此)?模型|(?:no such|unknown|invalid|unsupported)\s+model|model[^。\n]{0,80}(?:not\s+(?:supported|accessible|available|found|enabled|allowed|permitted|exist)|does\s?n[o']?t\s+exist)|model_not_found|model_not_allowed|model_not_entitled|not\s+(?:authorized|permitted)\s+to\s+(?:use|access)\s+(?:this\s+)?model/i

const RATE_LIMIT = /每分钟|每秒|一分钟内|频率限制|请求(?:数|频率)限制|rate.?limit|too many requests|per\s+(?:second|sec|minute|min)\b|\b[rt]p[ms]\b|throttl/i

const TOO_LONG =
  /max_tokens|max_output_tokens|max_completion_tokens|context[_ ](?:length|window|limit)|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|maximum\s+context|too\s+many\s+(?:input\s+|prompt\s+)?tokens|token\s+limit\s+exceeded|reduce\s+the\s+length\s+of\s+the\s+messages|上下文(?:长度)?(?:超|过长)|超(?:过|出)(?:了)?(?:模型)?(?:的)?(?:最大)?上下文/i

export function isMoneyRefusal(text) {
  return MONEY.test(String(text ?? "")) || NO_CREDITS.test(String(text ?? ""))
}

// 「暂时停用 / 欠费暂停」不是永久禁用：这类账号充值或冷却后即可恢复，
// 不能被当成 account_disabled（那会 reuse 停止、提示换号、重登无用）。
const TEMPORARY_DISABLE =
  /non[-_ ]?payment|temporar(?:y|ily)|暂时|临时|欠费|未付费|past due|trial\s+ended|free\s+trial/i

function disabledStatusText(text) {
  const t = String(text ?? "")
  if (!ACCOUNT_DISABLED.test(t)) return false
  // 明确的永久禁用词优先，不受 temporary 排除影响。
  if (/disabled_account|account_disabled|account_frozen|此账户已被禁用|(?:账户|账号)[^。．!！\n]{0,12}已被(?:禁用|冻结|封禁)/i.test(t)) return true
  return !TEMPORARY_DISABLE.test(t)
}

export function isAccountDisabled(text) {
  return disabledStatusText(text)
}

export function isUpstreamTimeout(text) {
  return UPSTREAM_TIMEOUT.test(String(text ?? ""))
}

export function isUpstreamUnavailable(text) {
  return UPSTREAM_UNAVAILABLE.test(String(text ?? ""))
}

export function isChannelDown(text) {
  return CHANNEL_DOWN.test(String(text ?? ""))
}

export function isModelUnserved(text) {
  return MODEL_UNSERVED.test(String(text ?? ""))
}

export function classifyRefusal(status, text) {
  const s = Number(status)
  if (s !== 400 && s !== 401 && s !== 402 && s !== 403 && s !== 422) return 0
  const t = String(text ?? "")
  if (!t) return 0

  // 401 不再短路吞掉业务错。真·登录失效保持 401（交给宿主标账号/刷新），
  // 但文案明确是欠费/限流/套餐/模型/超时/禁用的，按业务语义重映射，
  // 避免把「insufficient credits 的 401」打成账号失效去 failover。
  if (s === 401) {
    if (disabledStatusText(t)) return 403
    // 鉴权类、模型级文案保持 401：鉴权交给宿主标账号刷新，模型级加 kept 只搁置模型。
    // 两者都不能被重映射成 4xx/5xx，否则会误触发 failover 或当成上游故障。
    if (/unauthor|invalid[_ -]?(?:token|access|credential)|登录|凭据|cookie|session[_ -]?expired|token[_ -]?(?:expired|invalid)/i.test(t)) return 0
    if (MODEL_UNSERVED.test(t) || MODEL_ENTITLEMENT.test(t)) return 0
    const mapped = classifyBusinessRefusal(t)
    return mapped === 0 || mapped === 401 ? 0 : mapped
  }

  return classifyBusinessRefusal(t)
}

// 400/402/403/422 共用的业务错分类（与状态无关，纯看文案）。
function classifyBusinessRefusal(t) {
  if (TOO_LONG.test(t)) return 0
  if (disabledStatusText(t)) return 403
  if (MODEL_ENTITLEMENT.test(t)) return 404
  if (PLAN_REQUIRED.test(t)) return 403
  if (NO_CREDITS.test(t) || MONEY.test(t)) return 402
  if (UPSTREAM_TIMEOUT.test(t)) return 504
  if (UPSTREAM_UNAVAILABLE.test(t)) return 503
  if (CHANNEL_DOWN.test(t)) return 502
  if (MODEL_UNSERVED.test(t)) return 404
  if (RATE_LIMIT.test(t)) return 429
  return 0
}

export function upstreamText(text, status) {
  const t = String(text ?? "").trim()
  if (!t) return ""
  if (t.startsWith("<")) {
    const title = (t.match(/<title[^>]*>([^<]{0,80})<\/title>/i)?.[1] || "").trim()
    const shown = title && title !== String(status) ? `（${title}）` : ""
    return `上游返回 HTML 错误页${shown}，不是接口响应（HTTP ${status}）`
  }
  return t.slice(0, 200)
}

const REASON = {
  402: "Payment Required",
  404: "Not Found",
  429: "Too Many Requests",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
}

export const DEFAULT_REFUSAL_STATUSES = Object.freeze([400, 422])

export async function rewriteRefusal(response, { statuses = DEFAULT_REFUSAL_STATUSES } = {}) {
  const status = Number(response?.status)
  if (!Array.isArray(statuses) || !statuses.includes(status)) return response

  let text
  try {
    text = await response.clone().text()
  } catch {
    return response
  }

  const mapped = classifyRefusal(status, text)
  if (!mapped || mapped === status) return response

  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("x-magpie-vendor-status", String(status))

  // 改写出的 429 必须带退避提示：上游原始 400/422 通常没有 Retry-After，
  // 宿主网关看到 429 缺该头可能立即重试，反而放大限流。补一个保守默认值；
  // 上游本来就带了 Retry-After 的，原样保留不覆盖。
  if (mapped === 429 && !headers.has("retry-after")) {
    headers.set("retry-after", "30")
  }

  return new Response(text, {
    status: mapped,
    statusText: REASON[mapped] ?? "",
    headers,
  })
}
