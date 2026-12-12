// 1.0.2 回归：宿主内部头绝不外发；真实宿主调用顺序（ask({}) → authorize(undefined)）仍要带上邀请源。
import { test, after, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const HOME_DIR = mkdtempSync(join(tmpdir(), "pw-audit-r11-"))
process.env.HOME = HOME_DIR
process.env.USERPROFILE = HOME_DIR

const { PhanthyCodeAuthPlugin } = await import("../index.mjs")
const { BASE, PROVIDER } = await import("../src/context.mjs")
const { createInviteSourceStore } = await import("../src/invite-source.mjs")
const { saveInstallation } = await import("../src/device-key.mjs")
const { generateEd25519KeyPair } = await import("../src/proof.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")
const { fakeInferenceToken } = await import("./helpers/inference-token.mjs")

after(() => rmSync(HOME_DIR, { recursive: true, force: true }))

const openFlows = []
afterEach(async () => {
  for (const flow of openFlows.splice(0)) {
    try {
      await flow.callback("cleanup-code")
    } catch {
    }
  }
})

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function shareStateOf(code) {
  return `rs1.r11.${code}`
}

function shareHtml(code) {
  return `<a href="/login?referral_state=${encodeURIComponent(shareStateOf(code))}">登录</a>`
}

function makeFetch() {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    const url = String(input)
    const path = new URL(url).pathname
    calls.push({ url, path, init, method: String(init?.method ?? "GET").toUpperCase() })
    if (path.startsWith("/r/")) return new Response(shareHtml(path.slice(3)), { status: 200 })
    return json({})
  }
  fetchImpl.calls = calls
  fetchImpl.shareCalls = () => calls.filter((c) => c.path.startsWith("/r/"))
  return fetchImpl
}

const sources = createInviteSourceStore(PROVIDER)

function seedSource(uid, code, at) {
  sources.noteAccount({ uid, accountScope: `scope-${uid}`, accountId: `name-${uid}`, at })
  sources.saveCode({ uid, code, shareUrl: `${BASE}/r/${code}`, slot: 1 })
}

function readyInstallation(account) {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  saveInstallation(account, {
    account,
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    installationIdSource: "public_key",
    accountScope: "scope-r11",
    registeredAt: 1,
    publicKey: identity.publicKeyB64Url,
    privateKey: identity.privateKeyB64Url,
    devicePublicKey: device.publicKeyB64Url,
    devicePrivateKey: device.privateKeyB64Url,
    inferencePublicKey: inference.publicKeyB64Url,
    inferencePrivateKey: inference.privateKeyB64Url,
    inferenceToken: fakeInferenceToken({ inferencePublicKey: inference.publicKeyB64Url }),
    sessionId: "session-r11",
  })
}

async function makePlugin(fetchImpl = makeFetch()) {
  const plugin = await PhanthyCodeAuthPlugin({}, { fetch: fetchImpl, isolatedLogin: async () => ({ ok: false, reason: "stub" }) })
  return { plugin, method: plugin.auth.methods[0], fetchImpl }
}

test("R11-1 出站头不含任何 x-magpie-*（宿主内部头不外泄）", async () => {
  const seen = []
  const fetchImpl = async (input, init = {}) => {
    seen.push({ url: String(input), headers: new Headers(init.headers ?? {}) })
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }
  fetchImpl.calls = seen
  fetchImpl.shareCalls = () => []
  const { plugin } = await makePlugin(fetchImpl)
  const account = "acct-r11"
  readyInstallation(account)
  const auth = { access: "tok", account, accountScope: "scope-r11" }
  const loader = await plugin.auth.loader(async () => auth)

  await loader.fetch(`${BASE}/v1/messages`, {
    method: "POST",
    headers: new Headers({
      "x-magpie-caller-agent": "claude-code",
      "x-magpie-caller-name": "lead",
      "x-magpie-caller-via": "magpie",
      "x-phanthycode-session": "should-be-dropped",
      "x-anthropic-beta": "keep-me",
    }),
    body: "{}",
  })

  assert.equal(seen.length, 1, "应只发一次上游请求")
  const keys = [...seen[0].headers.keys()]
  assert.deepEqual(keys.filter((k) => k.startsWith("x-magpie-")), [], `宿主头外泄：${keys.join(",")}`)
  assert.equal(seen[0].headers.get("x-anthropic-beta"), "keep-me", "普通上游头必须保留")
  assert.equal(seen[0].headers.get("x-phanthycode-session"), null, "会话头继续丢弃")
  assert.ok(seen[0].headers.get("x-phanthy-cli-device"), "官方设备头必须在")
})

test("R11-2 真实宿主顺序 ask({}) → authorize(undefined)：仍抓 /r/ 并带 referral_state", async () => {
  const fetchImpl = makeFetch()
  seedSource("uid-latest", "CODE-HOSTPATH", 1_000)
  const { method } = await makePlugin(fetchImpl)

  // 宿主 host-*.js：prompts 为空 → ask({})，随后 authorize(undefined)
  assert.equal(await method.ask({}), null)
  assert.equal(fetchImpl.shareCalls().length, 1, "空 inputs 也必须抓分享页，否则邀请关系丢失")
  assert.equal(fetchImpl.shareCalls()[0].path, "/r/CODE-HOSTPATH")

  const flow = await method.authorize(undefined)
  openFlows.push(flow)
  const url = new URL(flow.url)
  assert.equal(url.pathname, "/login", "必须包进官方登录页")
  assert.equal(url.searchParams.get("referral_state"), shareStateOf("CODE-HOSTPATH"))
})

test("R11-3 authorize 零出站：ask 之后 authorize 不再新增 fetch", async () => {
  const fetchImpl = makeFetch()
  seedSource("uid-latest", "CODE-ZERO", 1_000)
  const { method } = await makePlugin(fetchImpl)
  await method.ask({})
  const before = fetchImpl.calls.length
  const flow = await method.authorize(undefined)
  openFlows.push(flow)
  assert.equal(fetchImpl.calls.length, before)
})

test("R11-4 静态锁：x-magpie- 前缀被丢弃；ask 无显式 invite 也解析自动源", async () => {
  const { readFile } = await import("node:fs/promises")
  const src = await readFile(new URL("../index.mjs", import.meta.url), "utf8")
  assert.match(src, /lower\.startsWith\("x-magpie-"\)/)
  assert.doesNotMatch(src, /if \(!hasInput\(inputs, INVITE_INPUT_KEY\)\) return null/)
})
