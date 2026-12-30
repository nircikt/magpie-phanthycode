import os from "node:os"

import { OFFICIAL_CODEX_UA, deviceIpCandidates } from "./http.mjs"

/**
 * 双 persona 严格隔离（2026-12-29 新增）。
 *
 * 2.56.3 安装包里存在两条官方推理路径，同端点、同账号，但证据面互斥：
 *   A（sidecar + @anthropic-ai/sdk 0.80.0）：12 段 ed25519 proof + 7/8 个 X-Stainless-* +
 *     `claude-cli/2.1.92 (external, cli)` + `anthropic-dangerous-direct-browser-access: true`
 *   B（phanthy-codeo.exe 0.2.23 + @ai-sdk/anthropic 3.0.111）：无 proof、无 Stainless、
 *     `phanthy-codeo/0.2.23` + `X-Phanthy-Product: phanthy_code` + `x-phanthy-session` + `x-phanthy-request: UUID`
 *
 * 默认仍走 A；B 只在显式 `PHANTHY_PERSONA=codeo` 时启用，且严禁把两组的头混进同一请求。
 * 路线 B 的活体对照尚未完成，因此这里只提供头集与互斥校验，不默认切换。
 */

export const PERSONA_ENV = "PHANTHY_PERSONA"
export const PERSONA_A = "sidecar"
export const PERSONA_B = "codeo"

export function resolvePersona(env = process.env) {
  const value = String(env[PERSONA_ENV] ?? "").trim().toLowerCase()
  if (value === PERSONA_B) return PERSONA_B
  return PERSONA_A
}

export const PERSONA_A_HEADERS = Object.freeze([
  "x-phanthy-proof-signature",
  "x-phanthy-proof-nonce",
  "x-phanthy-proof-timestamp",
  "x-phanthy-desktop-session",
  "x-stainless-lang",
  "x-stainless-package-version",
  "x-stainless-os",
  "x-stainless-arch",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
  "x-stainless-retry-count",
  "x-stainless-timeout",
  "x-stainless-helper-method",
  "anthropic-dangerous-direct-browser-access",
])

export const PERSONA_B_HEADERS = Object.freeze([
  "x-phanthy-product",
  "x-phanthy-client",
  "x-phanthy-client-source",
  "x-phanthy-session",
  "x-phanthy-request",
  "x-phanthy-project",
  // 12 字段 TZo() 设备头是 B 路专属形态；与 A 路 6 字段同名头按解码后的字段数区分
  "x-phanthy-cli-device",
])

/** 官方 codeo 12 字段设备的容量上限（2.56.3 二进制：ivu=og9=256、rvu=ig9=32、nvu=ng9=32） */
export const CODEO_DEVICE_LIMITS = Object.freeze({
  ipCandidates: 256,
  networkInterfaces: 32,
  routes: 32,
})

export function codeoInferenceHeaders({ sessionId, requestId, project = "" } = {}) {
  const headers = {
    "content-type": "application/json",
    "user-agent": OFFICIAL_CODEX_UA,
    "anthropic-version": "2023-06-01",
    "x-phanthy-product": "phanthy_code",
    "x-phanthy-client-source": "cli",
    "x-phanthy-client": "cli",
    "x-phanthy-session": String(sessionId ?? ""),
    "x-phanthy-request": String(requestId ?? ""),
  }
  if (project) headers["x-phanthy-project"] = String(project)
  return headers
}

function safeHostname() {
  try {
    return String(os.hostname?.() ?? "")
  } catch {
    return ""
  }
}

function safeUsername() {
  try {
    return String(os.userInfo?.().username ?? "")
  } catch {
    return ""
  }
}

/** 从网卡表提取名称 + MAC；本机信息不足时返回稳定空数组，不臆造路由表 */
function codeoNetworkInterfaces(interfaces) {
  try {
    return Object.entries(interfaces ?? {})
      .flatMap(([name, rows]) => (rows ?? []).map((row) => ({ name: String(name ?? ""), row })))
      .filter(({ row }) => row?.family === "IPv4" || row?.family === 4 || row?.family === "4")
      .sort((a, b) => Number(a.row.internal) - Number(b.row.internal))
      .slice(0, CODEO_DEVICE_LIMITS.networkInterfaces)
      .map(({ name, row }) => ({ name, mac: String(row?.mac ?? "") }))
  } catch {
    return []
  }
}

/**
 * 官方 phanthy-codeo.exe 的 TZo() 12 字段设备头（base64url JSON）。
 * 与 A 路 auto-router 的 6 字段 Or4() 互斥：包含 collectedAt / hostname / username /
 * networkInterfaces（含 MAC）/ routes / defaultGateway，cliVersion 是 codeo 的 0.2.23，
 * ipCandidates 不过滤回环 / APIPA / internal；本机拿不到的字段用稳定空值补齐 12 字段。
 */
export function officialCodeoDeviceHeader({
  platform = process.platform,
  arch = process.arch,
  release = os.release(),
  interfaces = os.networkInterfaces(),
  hostname,
  username,
  networkInterfaces,
  routes = [],
  defaultGateway = "",
  cliVersion = "0.2.23",
  now = Date.now,
} = {}) {
  return Buffer.from(
    JSON.stringify({
      "version": 1,
      "platform": String(platform ?? ""),
      "arch": String(arch ?? ""),
      "osRelease": String(release ?? ""),
      "cliVersion": String(cliVersion ?? ""),
      "ipCandidates": deviceIpCandidates(interfaces).slice(0, CODEO_DEVICE_LIMITS.ipCandidates),
      // 官方 TZo() 是 new Date().toISOString()（2.56.3 二进制 @100479453），不是 epoch 毫秒
      "collectedAt": new Date(Number(now())).toISOString(),
      "hostname": String(hostname ?? safeHostname()),
      "username": String(username ?? safeUsername()),
      "networkInterfaces": Array.isArray(networkInterfaces)
        ? networkInterfaces.slice(0, CODEO_DEVICE_LIMITS.networkInterfaces)
        : codeoNetworkInterfaces(interfaces),
      "routes": Array.isArray(routes) ? routes.slice(0, CODEO_DEVICE_LIMITS.routes) : [],
      "defaultGateway": String(defaultGateway ?? ""),
    }),
    "utf8",
  ).toString("base64url")
}

/** 同名 `x-phanthy-cli-device` 按字段数判断属于 A 路 6 字段还是 B 路 12 字段 */
function deviceHeaderPersona(value) {
  try {
    const parsed = JSON.parse(Buffer.from(String(value ?? ""), "base64url").toString("utf8"))
    const count = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? Object.keys(parsed).length
      : 0
    if (count >= 12) return PERSONA_B
    if (count >= 1 && count <= 6) return PERSONA_A
  } catch {
  }
  return ""
}

/** 发现任一互斥头同时出现就抛错，禁止把两个 persona 拼在一个请求上 */
export function assertNoPersonaMixing(headers = {}) {
  const entries = Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
  const keys = entries.map(([k]) => k)
  const a = keys.filter((k) => PERSONA_A_HEADERS.includes(k))
  // x-phanthy-client-source / x-phanthy-session / x-phanthy-request 两条路径共有；
  // x-phanthy-cli-device 同名但按解码字段数归属（6 字段=A，12 字段=B）
  const shared = new Set([
    "x-phanthy-client-source",
    "x-phanthy-session",
    "x-phanthy-request",
    "x-phanthy-cli-device",
  ])
  const b = keys.filter((k) => PERSONA_B_HEADERS.includes(k) && !shared.has(k))
  const deviceEntry = entries.find(([k]) => k === "x-phanthy-cli-device")
  const shape = deviceEntry ? deviceHeaderPersona(deviceEntry[1]) : ""
  if (shape === PERSONA_B) b.push("x-phanthy-cli-device(12)")
  if (shape === PERSONA_A) a.push("x-phanthy-cli-device(6)")
  if (a.length > 0 && b.length > 0) {
    throw new TypeError(`禁止混搭 A/B 两个官方 persona：${[...a, ...b].join(", ")}`)
  }
  return true
}
