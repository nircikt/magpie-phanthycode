import test from "node:test"
import assert from "node:assert/strict"

import {
  looksLikeToken,
  parsePastedCredential,
  pasteTokenNotice,
  resolvePastedCredential,
  TokenInputError,
} from "../src/token-login.mjs"
import { TOKEN_PATH } from "../src/oauth.mjs"

const ACCESS = "at_0123456789abcdefghijklmnop"
const REFRESH = "rt_0123456789abcdefghijklmnop"

function tokenResponse({ access = "at_new_access_token_000001", refresh = "" } = {}) {
  return new Response(
    JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 1800, scope: "user:profile" }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

function fetchCounted(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  return { calls, fetchImpl }
}

test("裸令牌：去 Bearer 前缀，按 access 处理", () => {
  const parsed = parsePastedCredential(`Bearer ${ACCESS}`)
  assert.equal(parsed.access, ACCESS)
  assert.equal(parsed.refresh, "")
  assert.equal(parsed.source, "bearer")
})

test("带引号 / 前后空白的整段文本不会把令牌弄脏", () => {
  const parsed = parsePastedCredential(`  "${ACCESS}"  `)
  assert.equal(parsed.access, ACCESS)
})

test("官方客户端的 .credentials.json：取 claudeAiOauth 里的两个令牌", () => {
  const text = JSON.stringify({
    claudeAiOauth: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 4_102_444_800_000 },
  })
  const parsed = parsePastedCredential(text)
  assert.equal(parsed.access, ACCESS)
  assert.equal(parsed.refresh, REFRESH)
  assert.equal(parsed.expiresAt, 4_102_444_800_000)
  assert.equal(parsed.source, "json")
})

test("只有 refreshToken 也算数（插件自己去换票）", () => {
  const parsed = parsePastedCredential(JSON.stringify({ refreshToken: REFRESH }))
  assert.equal(parsed.access, "")
  assert.equal(parsed.refresh, REFRESH)
})

test("含设备会话字段的 JSON 被拒绝，并说清为什么", () => {
  const text = JSON.stringify({ claudeAiOauth: { accessToken: ACCESS, desktop_inference_token: "x" } })
  assert.throws(() => parsePastedCredential(text), (error) => {
    assert.ok(error instanceof TokenInputError)
    assert.match(error.message, /设备会话字段/)
    return true
  })
})

test("空输入 / 乱输入 / 短串：都给出下一步做什么", () => {
  assert.throws(() => parsePastedCredential("   "), /没有收到内容/)
  assert.throws(() => parsePastedCredential("{ not json"), /解析失败/)
  assert.throws(() => parsePastedCredential("abc"), /不像令牌/)
  assert.throws(() => parsePastedCredential(JSON.stringify({ hello: 1 })), /没有 accessToken 也没有 refreshToken/)
})

test("looksLikeToken：长度与空白是硬条件", () => {
  assert.equal(looksLikeToken(ACCESS), true)
  assert.equal(looksLikeToken("short"), false)
  assert.equal(looksLikeToken(`${ACCESS} tail`), false)
  assert.equal(looksLikeToken(`${ACCESS.slice(0, 10)} y`), false)
})

test("有 refresh 时先换票：换回来的新 refresh 一起交出去（宿主据此自动续期）", async () => {
  const { calls, fetchImpl } = fetchCounted(() => tokenResponse({ access: "at_brand_new", refresh: "rt_new_rotated" }))
  const resolved = await resolvePastedCredential({
    text: JSON.stringify({ claudeAiOauth: { refreshToken: REFRESH } }),
    fetchImpl,
  })
  assert.equal(resolved.access, "at_brand_new")
  assert.equal(resolved.refresh, "rt_new_rotated")
  assert.equal(resolved.reusedRefresh, true)
  assert.equal(calls.length, 1)
  assert.ok(new URL(calls[0].url).pathname === TOKEN_PATH)
  assert.match(String(calls[0].init.body), /grant_type=refresh_token/)
  assert.match(String(calls[0].init.body), new RegExp(`refresh_token=${REFRESH}`))
})

test("refresh 被服务端拒绝且没有 access：失败说明指向「重新复制最新凭据」", async () => {
  const { fetchImpl } = fetchCounted(
    () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
  )
  await assert.rejects(
    () => resolvePastedCredential({ text: JSON.stringify({ refreshToken: REFRESH }), fetchImpl }),
    /已经被服务端拒绝/,
  )
})

test("refresh 被拒但手里有 access：退回用 access，不把登录判死", async () => {
  const { fetchImpl } = fetchCounted(
    () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
  )
  const resolved = await resolvePastedCredential({
    text: JSON.stringify({ accessToken: ACCESS, refreshToken: REFRESH }),
    fetchImpl,
  })
  assert.equal(resolved.access, ACCESS)
  assert.equal(resolved.refresh, REFRESH)
})

test("access 已过期：不猜它能用，直接让用户换一条路径", async () => {
  await assert.rejects(
    () =>
      resolvePastedCredential({
        text: JSON.stringify({ accessToken: ACCESS, expiresAt: Date.parse("2020-01-01T00:00:00Z") }),
        fetchImpl: fetchCounted(() => tokenResponse()).fetchImpl,
        now: () => Date.parse("2026-12-07T00:00:00Z"),
      }),
    /已经过期/,
  )
})

test("提示文案：有 refresh 说自动续期，没有就说明半小时后要重来", () => {
  assert.match(pasteTokenNotice({ refresh: "rt_x" }), /自动续期/)
  assert.match(pasteTokenNotice({ refresh: "" }), /30 分钟后/)
})
