// 「活动」这一行的数据面：把签到状态、连续天数、进行中的活动汇总成额度卡片上的一行字。
//
// 为什么不自己再发一套请求：`/api/oauth/rewards?type=daily_login` 本来就是
// 签到状态那次读取（`src/activity.mjs` 的 `status()`）用的端点，同一个响应里已经带着
// 钱包余额与 `campaigns`。所以这一行是「顺手读一次」的产物，不额外打接口。
//
// 卡片上是 text-only 窗口（`textOnly: true`）：签到不是额度，不能算占比 ——
// 给它 `used` 会让智能路由把「今天还没签到」当成「额度用了一半」。

import { ACTIVITY_TZ_OFFSET_MINUTES, dailyLoginReward, dailyLoginStreak } from "./activity.mjs"

/** 窗口名（额度卡片上显示在文字上方） */
export const ACTIVITY_WINDOW_NAME = "今日活动"

function pointsOf(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function campaignRows(rewards) {
  const raw = rewards?.campaigns
  if (!Array.isArray(raw)) return []
  const out = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const name = String(entry.name ?? entry.title ?? entry.campaignName ?? "").trim()
    const points = pointsOf(entry.totalPoints ?? entry.total_points ?? entry.points)
    out.push({ name: name || "活动", points })
  }
  return out
}

/**
 * 把一次 rewards 响应归纳成卡片上要用的状态。
 *
 * @param {{bills?: any[]|null, campaigns?: any[], serverDate?: string}|null} rewards
 * @returns {{known: boolean, checkedIn: boolean, credit: number, streak: number,
 *            campaigns: Array<{name: string, points: number}>, campaignTotal: number}}
 */
export function activityStateOf(rewards, { now = Date.now, offsetMinutes = ACTIVITY_TZ_OFFSET_MINUTES } = {}) {
  const bills = Array.isArray(rewards?.bills) ? rewards.bills : []
  const reward = dailyLoginReward(rewards, { now, offsetMinutes })
  const campaigns = campaignRows(rewards)
  const campaignTotal = campaigns.reduce((sum, entry) => sum + entry.points, 0)
  return {
    known: bills.length > 0 || campaigns.length > 0,
    checkedIn: reward !== null,
    credit: pointsOf(reward?.points ?? reward?.credit ?? reward?.amount),
    streak: dailyLoginStreak(rewards, { now, offsetMinutes }),
    campaigns,
    campaignTotal,
  }
}

function thousands(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n.toLocaleString("zh-CN") : String(value ?? "")
}

/**
 * 卡片上的那一行字。拿不到就说拿不到，不编造「已签到」。
 *
 * @param {object} state `activityStateOf()` 的返回值，或 `{deviceReady:false}` / `{error}`
 */
export function activityDisplayOf(state) {
  if (!state) return ""
  if (state.deviceReady === false) {
    return "签到与活动要先完成设备身份注册：发一次模型请求即可（模型目录与积分不受影响）"
  }
  if (state.error) {
    const short = String(state.error).replace(/\s+/g, " ").slice(0, 80)
    return `活动状态读取失败：${short}`
  }

  const parts = []
  if (state.checkedIn) {
    const credit = Number(state.credit) > 0 ? ` +${thousands(state.credit)}` : ""
    parts.push(`今日已签到${credit}`)
    if (Number(state.streak) > 1) parts.push(`连续 ${state.streak} 天`)
  } else if (state.known) {
    parts.push("今日未签到")
  } else {
    parts.push("今日签到状态未知")
  }

  if (state.campaigns?.length > 0) {
    parts.push(`活动 ${state.campaigns.length} 个 共 ${thousands(state.campaignTotal)} 积分`)
  }
  return parts.join(" · ")
}
