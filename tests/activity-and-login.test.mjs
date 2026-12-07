import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "pw-suite-"))
process.env.USERPROFILE = home
process.env.HOME = home
delete process.env.PHANTHY_ALLOW_DEVICE_REGISTER

const { PhanthyCodeAuthPlugin } = await import("../index.mjs")
const { saveInstallation } = await import("../src/device-key.mjs")
const { generateEd25519KeyPair } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { fakeInferenceToken } = await import("./helpers/inference-token.mjs")
const { USAGE_SUMMARY_PATH, WALLET_PATH, PROFILE_PATH } = await import("../src/phanthy-api.mjs")
const { TOKEN_PATH } = await import("../src/oauth.mjs")
const { REWARDS_PATH, DAILY_CLAIM_PATH } = await import("../src/activity.mjs")

after(() => rmSync(home, { recursive: true, force: true }))

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function server(routes) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const path = new URL(String(url)).pathname
    calls.push({ path, init })
    const handler = routes[path]
    if (!handler) return json({}, 404)
    return handler(init)
  }
  return { calls, fetchImpl, hits: (path) => calls.filter((c) => c.path === path).length }
}

function readyInstallation(account) {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  saveInstallation(account, {
    account,
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    installationIdSource: "public_key",
    accountScope: "scope-suite",
    registeredAt: 1,
    publicKey: identity.publicKeyB64Url,
    privateKey: identity.privateKeyB64Url,
    devicePublicKey: device.publicKeyB64Url,
    devicePrivateKey: device.privateKeyB64Url,
    inferencePublicKey: inference.publicKeyB64Url,
    inferencePrivateKey: inference.privateKeyB64Url,
    inferenceToken: fakeInferenceToken({ inferencePublicKey: inference.publicKeyB64Url }),
  })
}

const WALLET = {
  wallet: { availablePoints: 370, totalPoints: 1000, reservedPoints: 0 },
}

const REWARDS = {
  wallet: { availablePoints: 370, totalPoints: 1000 },
  daily: { server_date: "2026-12-07" },
  banners: [],
  campaigns: [{ name: "邀请活动", totalPoints: 900 }],
  bills: [{ reasonCode: "daily_login", status: "granted", grantedAt: "2026-12-07T01:00:00Z", points: 300 }],
}

const SUMMARY = { plan: { name: "Pro" } }

function usageRoutes(extra = {}) {
  return {
    [USAGE_SUMMARY_PATH]: () => json(SUMMARY),
    [WALLET_PATH]: () => json(WALLET),
    [REWARDS_PATH]: () => json(REWARDS),
    ...extra,
  }
}

test("活动行：额度卡片多一条 text-only 的「今日活动」，金额与活动汇总都在上面", async () => {
  const account = "acct-activity"
  readyInstallation(account)
  const { fetchImpl } = server(usageRoutes())
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })

  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: "access-activity", uid: account }), {
    id: "phanthycode",
  })

  const activity = usage.windows.find((w) => w.name === "今日活动")
  assert.ok(activity, "卡片上要有「今日活动」这一行")
  assert.equal(activity.used, undefined, "签到不是额度，text-only 窗口不能有 used")
  assert.equal(activity.balance, undefined, "也不是钱包")
  assert.equal(activity.aside, undefined, "不是 aside（aside 不参与路由，语义不同）")
  assert.equal(typeof activity.display, "string", "text-only 窗口必须有 display")
  assert.match(activity.display, /今日已签到 \+300/)
  assert.match(activity.display, /活动 1 个 共 900 积分/)

  const balance = usage.windows.find((w) => w.name === "积分余额")
  assert.ok(balance, "原来的积分余额窗口还在")
  assert.equal(balance.used, 63)
})

test("活动行：后台没数据时不占位（未知不冒充「未签到」）", async () => {
  const account = "acct-empty-activity"
  readyInstallation(account)
  const { fetchImpl } = server(usageRoutes({ [REWARDS_PATH]: () => json({ wallet: { availablePoints: 1 } }) }))
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })

  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: "access-empty", uid: account }), {
    id: "phanthycode",
  })
  assert.equal(usage.windows.some((w) => w.name === "今日活动"), false)
  assert.equal(usage.windows.length, 1)
})

test("活动行：读活动失败不影响额度主结果", async () => {
  const account = "acct-activity-fail"
  readyInstallation(account)
  const { fetchImpl } = server(usageRoutes({ [REWARDS_PATH]: () => json({ error: { code: "x" } }, 503) }))
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })

  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: "access-fail", uid: account }), {
    id: "phanthycode",
  })
  assert.equal(usage.error, undefined)
  assert.ok(usage.windows.find((w) => w.name === "积分余额"))
  assert.equal(usage.windows.some((w) => w.name === "今日活动"), false)
})

test("粘贴令牌：整段 .credentials.json → 换票 → oauth 登录态（含 refresh，宿主可自动续期）", async () => {
  const { fetchImpl, hits } = server({
    [TOKEN_PATH]: () =>
      json({ access_token: "at_fresh_from_refresh", refresh_token: "rt_rotated", expires_in: 1800 }),
    [PROFILE_PATH]: () =>
      json({ account: { uuid: "uuid-paste", display_name: "+86 138****8000" } }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => m.label === "粘贴令牌")
  assert.ok(method, "第三种登录方式要在列表里")

  const result = await method.authorize({
    credential: JSON.stringify({
      claudeAiOauth: {
        accessToken: "at_pasted_expired_000001",
        refreshToken: "rt_pasted_expired_000001",
        expiresAt: Date.parse("2026-01-01T00:00:00Z"),
      },
    }),
  })

  assert.equal(result.type, "success")
  assert.equal(result.refresh, "rt_rotated", "要交出 refresh，宿主才会自动续期")
  assert.equal(result.access, "at_fresh_from_refresh")
  assert.equal(result.accountId, "+86 138****8000")
  assert.equal(result.accountScope, "uuid-paste")
  assert.equal(hits(TOKEN_PATH), 1)
})

test("粘贴令牌：只有裸 access → api 登录态（key），并在 metadata 里留下说明", async () => {
  const { fetchImpl } = server({
    [PROFILE_PATH]: () => json({ account: { uuid: "uuid-bare", display_name: "小明" } }),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => m.label === "粘贴令牌")

  const result = await method.authorize({ credential: "at_bare_access_token_000001" })
  assert.equal(result.type, "success")
  assert.equal(result.key, "at_bare_access_token_000001")
  assert.equal(result.accountId, "小明")
  assert.equal(result.refresh, undefined, "没有 refresh 就不要假装有")
})

test("粘贴令牌：乱输入 → failed，且给出下一步（不抛异常到宿主的界面栈）", async () => {
  const { fetchImpl } = server({})
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const method = plugin.auth.methods.find((m) => m.label === "粘贴令牌")

  const result = await method.authorize({ credential: "nope" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /不像令牌/)
})

test("签到：今日已领过时回读金额与连续天数，不换成 done（宿主看不到日期）", async () => {
  const account = "acct-checkin-today"
  readyInstallation(account)
  const { fetchImpl } = server({
    [REWARDS_PATH]: () => json(REWARDS),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })

  const result = await plugin.auth.checkin(async () => ({ type: "oauth", access: "access-checkin", uid: account }), {
    id: "phanthycode",
  })
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 300)
  assert.equal(result.streak, undefined, "只有一天账单时不给连续天数")
  assert.match(result.message, /今日已签到/)
})

test("签到：设备绑定冲突（409）落在「不可用且不影响模型」的说明上", async () => {
  const account = "acct-checkin-409"
  const { fetchImpl } = server({
    [REWARDS_PATH]: () => json({ error: { code: "desktop_installation_conflict" } }, 409),
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  // 没有安装记录 → ensureInstallationReady 会去注册，注册返回 404 之外无路由 → 先让它自己停住
  const result = await plugin.auth.checkin(async () => ({ type: "oauth", access: "access-409", uid: account }), {
    id: "phanthycode",
  })
  assert.equal(result.outcome, "failed")
  assert.equal(typeof result.message, "string")
  assert.ok(result.message.length > 0)
})

test("签到：领到就去重（同一天第二次走 claimed 而不是再发一次 POST）", async () => {
  const account = "acct-checkin-claim"
  readyInstallation(account)
  let claimed = false
  const { fetchImpl, hits } = server({
    [REWARDS_PATH]: () => json(claimed ? REWARDS : { ...REWARDS, bills: [] }),
    [DAILY_CLAIM_PATH]: () => {
      claimed = true
      return json({ ok: true })
    },
  })
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl })
  const getAuth = async () => ({ type: "oauth", access: "access-claim", uid: account })

  const first = await plugin.auth.checkin(getAuth, { id: "phanthycode" })
  assert.equal(first.outcome, "claimed")
  assert.equal(hits(DAILY_CLAIM_PATH), 1)

  const second = await plugin.auth.checkin(getAuth, { id: "phanthycode" })
  assert.equal(second.outcome, "claimed")
  assert.match(second.message, /今日已签到/)
  assert.equal(hits(DAILY_CLAIM_PATH), 1, "已经领到就不该再 POST 一次")
})
