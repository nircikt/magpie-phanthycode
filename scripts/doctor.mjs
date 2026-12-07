#!/usr/bin/env node
// 一键体检：装完插件、或者「怎么不灵了」的时候跑这一条。
//
//   node scripts/doctor.mjs                   只看本机状态与连通性（不碰账号数据）
//   node scripts/doctor.mjs --token <access>  再用这张令牌读一次账号（只读：目录 / 额度 / 签到状态）
//
// 退出码：0 全通过（允许警告）；2 有失败项。失败项每条都带「下一步做什么」。

import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { BASE, PROVIDER, PROVIDER_NAME, staticModels } from "../src/context.mjs"
import { baseHeaders } from "../src/http.mjs"
import { findBrowser } from "../src/browser-login.mjs"
import { detectLocalLogin, summarizeDetection } from "../src/local-import.mjs"
import { readJson } from "../src/store.mjs"
import { ACTIVITY_SUMMARY_PATH, PROFILE_PATH, USAGE_SUMMARY_PATH, WALLET_PATH } from "../src/phanthy-api.mjs"
import { readRewards, rewardsPath } from "../src/activity.mjs"
import { activityDisplayOf, activityStateOf } from "../src/activity-report.mjs"

const args = process.argv.slice(2)
const tokenIndex = args.indexOf("--token")
const token = tokenIndex >= 0 ? String(args[tokenIndex + 1] ?? "").trim() : ""

const results = []
const pass = (name, note = "") => results.push({ level: "pass", name, note })
const warn = (name, note = "", fix = "") => results.push({ level: "warn", name, note, fix })
const fail = (name, note = "", fix = "") => results.push({ level: "fail", name, note, fix })

const ICON = { pass: "✓", warn: "!", fail: "✗" }

function majorMinorOf(version) {
  const [major, minor] = String(version).replace(/^v/, "").split(".").map(Number)
  return { major: major || 0, minor: minor || 0 }
}

async function httpGet(path, { authorization = "", timeout = 15_000 } = {}) {
  const res = await fetch(new URL(path, BASE), {
    method: "GET",
    headers: baseHeaders({ ...(authorization ? { authorization: `Bearer ${authorization}` } : {}) }),
    redirect: "manual",
    signal: AbortSignal.timeout(timeout),
  })
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { _text: text.slice(0, 200) }
  }
  return { status: res.status, body }
}

// ── 1. 运行环境 ────────────────────────────────────────────────────────────

const { major, minor } = majorMinorOf(process.version)
if (major > 24 || major === 24 || (major === 22 && minor >= 19)) {
  pass(`Node 版本 ${process.version}`)
} else {
  fail(`Node 版本 ${process.version}`, "插件要求 ^22.19.0 || >=24", "升级 Node 后重试")
}

// ── 2. 插件自身 ────────────────────────────────────────────────────────────

try {
  const mod = await import("../index.mjs")
  const plugin = await mod.PhanthyCodeAuthPlugin({}, {})
  const hooks = ["config", "auth", "provider"].filter((key) => key in plugin).length
  const models = Object.keys(staticModels()).length
  if (hooks === 3 && models > 0) {
    pass(`插件入口可加载：${PROVIDER_NAME}（${models} 个内置模型，${plugin.auth.methods.length} 种登录方式）`)
  } else {
    fail("插件入口不完整", `钩子 ${hooks}/3，静态模型 ${models}`)
  }
  if (plugin.auth.checkin) pass("签到钩子存在（magpie 设置 → 用量 里的「自动签到」打开后每天自动领）")
  else warn("签到钩子缺失", "", "更新插件")
} catch (error) {
  fail("插件入口加载失败", String(error?.stack ?? error).split("\n").slice(0, 3).join(" "))
}

// ── 3. 本机登录来源 ────────────────────────────────────────────────────────

try {
  const detection = detectLocalLogin()
  const summary = summarizeDetection(detection)
  if (detection.importable) {
    pass("本机有可导入的官方客户端登录（可以直接点「从本机导入」）")
  } else {
    warn(
      "本机没有可导入的官方客户端登录",
      summary.lines.join("；") || "未找到 ~/.phanthy-code/.credentials.json",
      "改用「浏览器登录」，或把 .credentials.json 全文粘到「粘贴令牌」",
    )
  }
} catch (error) {
  warn("本机登录探测失败", String(error?.message ?? error))
}

try {
  const browser = findBrowser()
  if (browser?.path) pass(`找到 Chromium 系浏览器：${browser.name ?? ""} ${browser.path}`)
  else warn("没找到 Chromium 系浏览器", "独立登录窗口开不起来，会回退到默认浏览器", "装 Chrome / Edge 任意一个")
} catch (error) {
  warn("浏览器探测失败", String(error?.message ?? error))
}

// ── 4. 云端连通性 ──────────────────────────────────────────────────────────

try {
  const probe = await httpGet(PROFILE_PATH)
  if (probe.status === 401) {
    pass("云端可达（未带令牌的 /api/oauth/profile 正常回 401）")
  } else if (probe.status === 0 || probe.status >= 500) {
    warn(`云端返回 HTTP ${probe.status}`, "可能是维护或代理问题", "稍后重试；开了代理的话确认 https 走代理")
  } else {
    pass(`云端可达（HTTP ${probe.status}）`)
  }
} catch (error) {
  fail("连不上 code.phanthy.com", String(error?.message ?? error), "检查网络 / 代理（HTTPS_PROXY）")
}

// ── 5. magpie 侧的记录（只读）──────────────────────────────────────────────

const magpieConfig = join(homedir(), ".config", "magpie")
try {
  const authFile = join(magpieConfig, "plugin-auth.json")
  if (!existsSync(authFile)) {
    warn("没找到 magpie 的 plugin-auth.json", "可能还没登录过任何插件账号")
  } else {
    const all = readJson(authFile, {}) ?? {}
    const mine = Object.keys(all).filter((key) => key.startsWith(`${PROVIDER}|`) || key.includes(PROVIDER))
    if (mine.length > 0) pass(`magpie 里有 ${mine.length} 个 ${PROVIDER} 账号记录`)
    else warn(`magpie 里还没有 ${PROVIDER} 账号`, "", "在 magpie 的插件页点登录")
  }
} catch (error) {
  warn("读 magpie 登录记录失败", String(error?.message ?? error))
}

try {
  const cacheDir = join(homedir(), ".cache", "magpie")
  const devices = existsSync(cacheDir)
    ? readdirSync(cacheDir).filter((name) => name.startsWith(`phanthycode-device-${PROVIDER}`) && name.endsWith(".json"))
    : []
  const registered = devices.filter((name) => {
    const record = readJson(join(cacheDir, name), null)
    return Boolean(record?.registeredAt)
  })
  if (devices.length === 0) {
    warn("本机还没有设备身份", "首次发模型请求 / 打开额度卡片时会自动生成并注册")
  } else if (registered.length === 0) {
    warn(`有 ${devices.length} 条设备记录，但都没有完成注册`, "发一次模型请求会自动补上")
  } else {
    pass(`设备身份已注册：${registered.length} 条（推理与签到要用）`)
  }
} catch (error) {
  warn("读设备记录失败", String(error?.message ?? error))
}

// ── 6. 可选：拿真令牌读一次账号 ────────────────────────────────────────────

if (!token) {
  warn("没有做账号级实测", "加 --token <access token> 可以再查目录 / 额度 / 签到状态（只读）")
} else {
  try {
    const profile = await httpGet(PROFILE_PATH, { authorization: token })
    if (profile.status === 200) {
      const name = String(profile.body?.account?.display_name ?? profile.body?.account?.email ?? "").trim()
      pass(`令牌有效：${name || "（账号没有显示名）"}`)
    } else if (profile.status === 401) {
      fail("令牌无效或已过期", `HTTP ${profile.status}`, "重新登录（浏览器登录会自动续期）")
    } else {
      warn(`账号档案返回 HTTP ${profile.status}`)
    }
  } catch (error) {
    fail("读账号档案失败", String(error?.message ?? error))
  }

  try {
    const catalog = await httpGet("/api/phanthy_code/models", { authorization: token })
    const count = Array.isArray(catalog.body?.models) ? catalog.body.models.length : 0
    if (catalog.status === 200 && count > 0) pass(`模型目录：${count} 个模型`)
    else warn(`模型目录返回 HTTP ${catalog.status}`, "目录拿不到时会退回内置静态表")
  } catch (error) {
    warn("读模型目录失败", String(error?.message ?? error))
  }

  try {
    const wallet = await httpGet(`${WALLET_PATH}?limit=5`, { authorization: token })
    const available = Number(wallet.body?.wallet?.availablePoints)
    if (wallet.status === 200 && Number.isFinite(available)) pass(`积分余额：${available}`)
    else warn(`钱包返回 HTTP ${wallet.status}`)
  } catch (error) {
    warn("读钱包失败", String(error?.message ?? error))
  }

  try {
    const summary = await httpGet(USAGE_SUMMARY_PATH, { authorization: token })
    const plan = String(summary.body?.plan?.name ?? "").trim()
    if (summary.status === 200) pass(`套餐：${plan || "（未给套餐名）"}`)
    else warn(`套餐端点返回 HTTP ${summary.status}`)
  } catch (error) {
    warn("读套餐失败", String(error?.message ?? error))
  }

  try {
    const activity = await httpGet(ACTIVITY_SUMMARY_PATH, { authorization: token })
    if (activity.status === 200) pass("活动汇总端点可达（推理令牌由插件自动换）")
    else warn(`活动汇总返回 HTTP ${activity.status}`, "不影响模型对话与签到")
  } catch (error) {
    warn("读活动汇总失败", String(error?.message ?? error))
  }

  try {
    const rewards = await httpGet(rewardsPath(), { authorization: token })
    if (rewards.status === 200) {
      const display = activityDisplayOf({ deviceReady: true, ...activityStateOf(readRewards(rewards.body)) })
      pass(`签到状态：${display}`)
    } else if (rewards.status === 401) {
      warn("签到状态读取需要设备签名（401）", "这张令牌没有绑定设备身份，卡片里的活动行会稍后自愈")
    } else {
      warn(`签到端点返回 HTTP ${rewards.status}`)
    }
  } catch (error) {
    warn("读签到状态失败", String(error?.message ?? error))
  }
}

// ── 输出 ──────────────────────────────────────────────────────────────────

const width = Math.max(...results.map((r) => r.name.length), 10)
console.log("")
console.log(`PhanthyCode 体检 · ${new Date().toISOString()}`)
console.log("")
for (const r of results) {
  console.log(` ${ICON[r.level]} ${r.name.padEnd(width)}  ${r.note ?? ""}`)
  if (r.fix) console.log(`${" ".repeat(3 + width)}  → ${r.fix}`)
}
const failures = results.filter((r) => r.level === "fail").length
const warnings = results.filter((r) => r.level === "warn").length
console.log("")
console.log(`通过 ${results.length - failures - warnings} · 警告 ${warnings} · 失败 ${failures}`)
if (failures > 0) {
  console.log("有失败项：按每一条后面的「→」处理后重跑。")
  process.exit(2)
}
