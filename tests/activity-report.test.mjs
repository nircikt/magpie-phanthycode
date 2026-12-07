import test from "node:test"
import assert from "node:assert/strict"

import { activityDisplayOf, activityStateOf, ACTIVITY_WINDOW_NAME } from "../src/activity-report.mjs"
import { readRewards } from "../src/activity.mjs"

const TODAY = Date.parse("2026-12-07T04:00:00Z") // +08:00 → 2026-12-07 12:00
const now = () => TODAY

function rewardsBody(extra = {}) {
  return {
    wallet: { availablePoints: 2_596, totalPoints: 2_600 },
    daily: { server_date: "2026-12-07" },
    bills: [
      { reasonCode: "daily_login", status: "granted", grantedAt: "2026-12-07T01:00:00Z", points: 300 },
      { reasonCode: "daily_login", status: "granted", grantedAt: "2026-12-06T01:00:00Z", points: 200 },
    ],
    ...extra,
  }
}

test("窗口名固定为「今日活动」", () => {
  assert.equal(ACTIVITY_WINDOW_NAME, "今日活动")
})

test("已签到：金额与连续天数都从账单里数出来", () => {
  const state = activityStateOf(readRewards(rewardsBody()), { now })
  assert.equal(state.known, true)
  assert.equal(state.checkedIn, true)
  assert.equal(state.credit, 300)
  assert.equal(state.streak, 2)

  const display = activityDisplayOf(state)
  assert.match(display, /今日已签到 \+300/)
  assert.match(display, /连续 2 天/)
})

test("未签到：说「今日未签到」，不编造金额", () => {
  const body = rewardsBody()
  body.bills = [body.bills[1]]
  body.daily = { server_date: "2026-12-07" }
  const state = activityStateOf(readRewards(body), { now })
  assert.equal(state.known, true)
  assert.equal(state.checkedIn, false)
  const display = activityDisplayOf(state)
  assert.match(display, /今日未签到/)
  assert.equal(/\+/.test(display), false, "没签到就不能出现 +N")
})

test("活动汇总：campaigns 的条数与总积分进同一行", () => {
  const state = activityStateOf(
    readRewards(
      rewardsBody({
        campaigns: [
          { name: "邀请返积分", totalPoints: 900 },
          { name: "会员日", totalPoints: 300 },
        ],
      }),
    ),
    { now },
  )
  assert.equal(state.campaigns.length, 2)
  assert.equal(state.campaignTotal, 1200)
  const display = activityDisplayOf(state)
  assert.match(display, /活动 2 个 共 1,200 积分/)
})

test("什么都没有：known=false，卡片不占一行（未知不当成未签到）", () => {
  const state = activityStateOf(readRewards({ wallet: { availablePoints: 1 } }), { now })
  assert.equal(state.known, false)
  assert.equal(activityDisplayOf(state), "今日签到状态未知")
})

test("设备未就绪：说清为什么，以及不影响什么", () => {
  const display = activityDisplayOf({ deviceReady: false })
  assert.match(display, /设备身份/)
  assert.match(display, /模型目录与积分不受影响/)
})

test("读失败：原文截断到一行，不冒充「已签到」", () => {
  const display = activityDisplayOf({ deviceReady: true, error: "HTTP 503\n upstream down" })
  assert.match(display, /^活动状态读取失败：HTTP 503/)
  assert.equal(/已签到/.test(display), false)
})

test("campaigns 形状脏数据：跳过，不把 undefined 算成积分", () => {
  const state = activityStateOf(
    readRewards({ campaigns: [null, {}, { name: "活动A", totalPoints: "abc" }] }),
    { now },
  )
  assert.equal(state.campaigns.length, 2, "空对象保留成「活动」，null 丢掉")
  assert.equal(Number.isFinite(state.campaignTotal), true)
})
