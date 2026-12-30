// 源码层 hardening 回归（报告 §3.1–3.4 / §4.2 / §5.2 / §6.1 / §6.3）
import test from "node:test"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { useTempHome } from "./helpers/home.mjs"

const home = useTempHome("pw-src-hardening-")

const { ApiError, TIMEOUT, headersFor, read } = await import("../src/api.mjs")
const { fetchCatalog, registerDevice, request, requestInferenceToken } = await import("../src/phanthy-api.mjs")
const {
  CODE_VALUES,
  MAX_IP_CANDIDATES,
  OFFICIAL_APP_VERSION,
  OFFICIAL_CODEX_UA,
  OFFICIAL_INFERENCE_UA,
  OFFICIAL_SDK_PACKAGE_VERSION,
  OFFICIAL_SDK_RUNTIME_VERSION,
  OFFICIAL_UA,
  deviceIpCandidates,
  officialDeviceHeader,
} = await import("../src/http.mjs")
const {
  BASE_CLIENT_VERSION,
  BASE_CODEX_UA,
  BASE_INFERENCE_UA,
  BASE_SDK_RUNTIME_VERSION,
  BASE_SDK_VERSION,
  resolveSdkConstants,
  resetSdkConstantsCache,
  scanSidecarConstants,
} = await import("../src/client-version.mjs")
const {
  PERSONA_A_HEADERS,
  PERSONA_B_HEADERS,
  assertNoPersonaMixing,
  codeoInferenceHeaders,
  officialCodeoDeviceHeader,
  CODEO_DEVICE_LIMITS,
} = await import("../src/persona.mjs")
const { generateEd25519KeyPair } = await import("../src/proof.mjs")
const { readInstallation, saveInstallation } = await import("../src/device-key.mjs")
const { ensureInstallationReady, refreshInferenceToken, _resetInflight } = await import("../src/production-auth.mjs")
const { installationIdFromPublicKey } = await import("../src/installation-id.mjs")

const AUTH = { type: "oauth", access: "access-hardening" }
const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const sorted = (headers) => Object.keys(headers).sort()

function fakeSidecarFile(name, bytes) {
  const file = join(home, name)
  writeFileSync(file, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "latin1"))
  return file
}

// ---------- 1. 端点级头集拆分 ----------

test("headersFor：data 保留 5 头；catalog 只有 2 头；signed 只发 extra + Bearer", () => {
  const data = headersFor(AUTH, {}, { family: "data" })
  assert.deepEqual(sorted(data), ["accept", "authorization", "content-type", "user-agent", "x-app", "x-phanthy-client-source"])
  assert.equal(data.authorization, "Bearer access-hardening")
  assert.equal(data["user-agent"], OFFICIAL_UA)

  const catalog = headersFor(AUTH, {}, { family: "catalog" })
  assert.deepEqual(sorted(catalog), ["accept", "authorization"])
  assert.equal(catalog.accept, "application/json")
  assert.equal(catalog["user-agent"], undefined)
  assert.equal(catalog["x-app"], undefined)
  assert.equal(catalog["x-phanthy-client-source"], undefined)
  assert.equal(catalog["content-type"], undefined)

  const signed = headersFor(AUTH, {
    "content-type": "application/json",
    accept: "application/json",
    "x-desktop-installation-id": "di_test",
    "x-desktop-timestamp": "1",
    "x-desktop-nonce": "N",
    "x-desktop-signature": "S",
    "idempotency-key": "register:di_test",
  }, { family: "signed" })
  assert.deepEqual(sorted(signed), [
    "accept", "authorization", "content-type", "idempotency-key",
    "x-desktop-installation-id", "x-desktop-nonce", "x-desktop-signature", "x-desktop-timestamp",
  ])
  assert.equal(signed["user-agent"], undefined, "签名活动桥不得注入数据面 UA")
  assert.equal(signed["x-app"], undefined, "签名活动桥不得注入 x-app")
  assert.equal(signed["x-phanthy-client-source"], undefined, "签名活动桥不得注入 x-phanthy-client-source")

  assert.deepEqual(sorted(headersFor(AUTH)), sorted(data), "family 缺省向后兼容 data")
  assert.throws(() => headersFor(AUTH, {}, { family: "bogus" }), TypeError)
})

test("headersFor 细分端点族：qrbData / profile / usageSummary / catalogNoCache / tokenCode / tokenRefresh / telemetry", () => {
  const qrb = headersFor(AUTH, {}, { family: "qrbData" })
  assert.deepEqual(sorted(qrb), ["accept", "authorization", "content-type", "user-agent", "x-phanthy-client-source"])
  assert.equal(qrb["x-app"], undefined)

  for (const family of ["profile", "usageSummary"]) {
    assert.deepEqual(sorted(headersFor(AUTH, {}, { family })), ["accept", "authorization"])
  }

  assert.deepEqual(sorted(headersFor(AUTH, {}, { family: "catalogNoCache" })), [
    "accept", "authorization", "cache-control",
  ])
  assert.deepEqual(sorted(headersFor(AUTH, {}, { family: "tokenCode" })), ["content-type"])
  assert.deepEqual(sorted(headersFor(AUTH, {}, { family: "tokenRefresh" })), ["accept", "content-type"])
  assert.deepEqual(sorted(headersFor(AUTH, {}, { family: "telemetry" })), ["authorization", "content-type"])
  assert.deepEqual(sorted(headersFor({}, {}, { family: "telemetry" })), ["content-type"])
})

test("fetchCatalog：官方模型目录只发 authorization + accept 2 头", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return jsonRes({ schema_version: 1, models: [] })
  }
  const result = await fetchCatalog(AUTH, { fetchImpl })
  assert.deepEqual(result, { schemaVersion: 1, defaultModel: "", models: [] })
  assert.equal(calls.length, 1)
  assert.deepEqual(sorted(calls[0].init.headers), ["accept", "authorization"])
  assert.equal(calls[0].init.headers.authorization, "Bearer access-hardening")
})

test("request()：sign 非空时用 signed family，精确 8 头且无 baseHeaders", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return jsonRes({ ok: true })
  }
  await request({
    path: "/api/oauth/activities/daily-login/claim",
    method: "POST",
    auth: AUTH,
    body: {},
    fetchImpl,
    sign: {
      installationId: "di_signed_0001",
      timestamp: "1700000000000",
      nonce: "NONCE_SIGNED_0001",
      idempotencyKey: "daily:di_signed_0001:2026-12-29",
      sign: () => "SIGNATURE_TEST",
    },
  })
  const headers = calls[0].init.headers
  assert.deepEqual(sorted(headers), [
    "accept", "authorization", "content-type", "idempotency-key",
    "x-desktop-installation-id", "x-desktop-nonce", "x-desktop-signature", "x-desktop-timestamp",
  ])
  assert.equal(headers["user-agent"], undefined)
  assert.equal(headers["x-app"], undefined)
  assert.equal(headers["x-phanthy-client-source"], undefined)
})

test("read()：非 JSON 不回显上游原文，status 与 code 仍合法", async () => {
  const secret = "UPSTREAM_SECRET_SHOULD_NOT_LEAK_9f8e7d"
  const res = new Response(`<html><body>token=${secret}</body></html>`, {
    status: 502,
    headers: { "content-type": "text/html" },
  })
  await assert.rejects(
    () => read(res, "https://code.phanthy.com/api/oauth/profile"),
    (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.message, "返回的不是 JSON（HTTP 502）")
      assert.equal(error.status, 502)
      assert.equal(CODE_VALUES.includes(error.code), true)
      assert.equal(error.message.includes(secret), false)
      assert.equal(JSON.stringify(error).includes(secret), false)
      return true
    },
  )
})

// ---------- 2. registerDevice：signed 8 头 + 12s 超时 ----------

test("registerDevice：signed family 8 头、timeout 为 TIMEOUT.activity(12s)", async () => {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  const record = {
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    publicKey: identity.publicKeyB64Url,
    privateKey: identity.privateKeyB64Url,
    devicePublicKey: device.publicKeyB64Url,
    devicePrivateKey: device.privateKeyB64Url,
    accountScope: "scope-hardening",
  }
  const captured = []
  const originalTimeout = AbortSignal.timeout
  try {
    AbortSignal.timeout = (ms) => {
      captured.push(ms)
      return originalTimeout.call(AbortSignal, 1000)
    }
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), init })
      return jsonRes({ status: "registered" })
    }
    const out = await registerDevice({
      auth: AUTH,
      record,
      policy: { bindingSigner: "device", headerSigner: "identity", deviceKeyDistinct: true },
      sessionKeyPublicKey: inference.publicKeyB64Url,
      accountScope: "scope-hardening",
      fetchImpl,
    })
    assert.equal(out.response.status, "registered")
    assert.equal(calls.length, 1)
    assert.equal(TIMEOUT.activity, 12_000)
    assert.deepEqual(captured, [12_000], "注册超时必须是 12s，不再是 120s")
    assert.deepEqual(sorted(calls[0].init.headers), [
      "accept", "authorization", "content-type", "idempotency-key",
      "x-desktop-installation-id", "x-desktop-nonce", "x-desktop-signature", "x-desktop-timestamp",
    ])
    assert.equal(calls[0].init.headers["user-agent"], undefined)
    assert.equal(calls[0].init.headers["x-phanthy-client-source"], undefined)
  } finally {
    AbortSignal.timeout = originalTimeout
  }
})

// ---------- 3. 设备头口径 ----------

test("MAX_IP_CANDIDATES = 256，对齐官方 Or4() 不过滤 IP", () => {
  assert.equal(MAX_IP_CANDIDATES, 256)
  const interfaces = {
    lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
    eth0: Array.from({ length: 300 }, (_, i) => ({
      family: "IPv4",
      address: `203.0.${Math.floor(i / 250)}.${i % 250}`,
      internal: false,
    })),
  }
  const ips = deviceIpCandidates(interfaces)
  assert.equal(ips.length, 256)
  assert.equal(ips[0], "127.0.0.1", "回环 IP 不过滤")
  assert.equal(ips[1], "203.0.0.0", "APIPA / internal 同类都不按用途过滤")
})

// ---------- 4. persona B 修正 ----------

test("codeoInferenceHeaders：B 路 UA 为 phanthy-codeo/0.2.23，不用数据面 OFFICIAL_UA", () => {
  assert.equal(OFFICIAL_CODEX_UA, "phanthy-codeo/0.2.23")
  const headers = codeoInferenceHeaders({ sessionId: "sess-b", requestId: "req-b" })
  assert.equal(headers["user-agent"], OFFICIAL_CODEX_UA)
  assert.notEqual(headers["user-agent"], OFFICIAL_UA)
  assert.notEqual(headers["user-agent"], OFFICIAL_INFERENCE_UA)
  assert.equal(headers["x-phanthy-product"], "phanthy_code")
  assert.equal(headers["x-phanthy-client-source"], "cli")
  assert.equal(headers["x-phanthy-client"], "cli")
  assert.equal(headers["x-phanthy-session"], "sess-b")
  assert.equal(headers["x-phanthy-request"], "req-b")
  assert.equal(headers["x-stainless-lang"], undefined)
})

test("officialCodeoDeviceHeader：12 字段 TZo() 形态，含 hostname/username/MAC/routes/gateway，IP 不过滤", () => {
  const interfaces = {
    lo: [{ family: "IPv4", address: "127.0.0.1", mac: "00:00:00:00:00:00" }],
    eth0: [{ family: "IPv4", address: "169.254.3.4", mac: "aa:bb:cc:dd:ee:ff" }],
  }
  const header = officialCodeoDeviceHeader({
    interfaces,
    platform: "win32",
    arch: "x64",
    release: "10.0.26300",
    now: () => 1_700_000_000_000,
  })
  const device = JSON.parse(Buffer.from(header, "base64url").toString("utf8"))
  assert.deepEqual(sorted(device), [
    "arch", "cliVersion", "collectedAt", "defaultGateway", "hostname", "ipCandidates",
    "networkInterfaces", "osRelease", "platform", "routes", "username", "version",
  ])
  assert.equal(device.cliVersion, "0.2.23")
  assert.equal(device.version, 1)
  assert.equal(device.platform, "win32")
  assert.equal(device.arch, "x64")
  assert.equal(device.osRelease, "10.0.26300")
  assert.equal(device.collectedAt, "2023-11-14T22:13:20.000Z", "官方 TZo() 是 ISO 串，不是 epoch 毫秒")
  assert.deepEqual(device.ipCandidates, ["127.0.0.1", "169.254.3.4"], "12 字段形态同样不过滤 IP")
  assert.deepEqual(device.networkInterfaces, [
    { name: "lo", mac: "00:00:00:00:00:00" },
    { name: "eth0", mac: "aa:bb:cc:dd:ee:ff" },
  ])
  assert.deepEqual(device.routes, [])
  assert.equal(device.defaultGateway, "")
  assert.equal(typeof device.hostname, "string")
  assert.equal(typeof device.username, "string")

  const minimal = JSON.parse(Buffer.from(officialCodeoDeviceHeader({ interfaces: {}, now: () => 0 }), "base64url").toString("utf8"))
  assert.equal(Object.keys(minimal).length, 12, "本机信息不足也补齐 12 个稳定字段")
  assert.deepEqual(minimal.networkInterfaces, [])
  assert.deepEqual(minimal.ipCandidates, [])
})

test("officialCodeoDeviceHeader：networkInterfaces 按 internal 升序取 32、routes 取 32、ipCandidates 取 256（官方容量上限）", () => {
  const many = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [
      `eth${i}`,
      [{ family: "IPv4", address: `10.0.0.${i + 1}`, mac: `0${i}:00:00:00:00:00`, internal: i >= 35 }],
    ]),
  )
  const device = JSON.parse(
    Buffer.from(officialCodeoDeviceHeader({ interfaces: many, now: () => 0 }), "base64url").toString("utf8"),
  )
  assert.equal(device.networkInterfaces.length, 32, "官方 networkInterfaces 上限 32")
  // internal=true 的 eth35..eth39 排序后落在末尾，恰好被 32 上限截掉——与官方行为一致
  assert.equal(device.networkInterfaces.at(-1).name, "eth31", "internal 排最后，截断后末位是 eth31")
  assert.deepEqual(
    device.networkInterfaces.map((n) => n.name),
    Array.from({ length: 32 }, (_, i) => `eth${i}`),
    "internal 网卡不进 32 上限内的列表",
  )
  assert.equal(CODEO_DEVICE_LIMITS.routes, 32)
  assert.equal(CODEO_DEVICE_LIMITS.ipCandidates, 256)
  const capped = JSON.parse(
    Buffer.from(
      officialCodeoDeviceHeader({ interfaces: {}, routes: Array.from({ length: 40 }, (_, i) => `r${i}`), now: () => 0 }),
      "base64url",
    ).toString("utf8"),
  )
  assert.equal(capped.routes.length, 32, "官方 routes 上限 32")
})

test("assertNoPersonaMixing：允许纯 A / 纯 B，拦截 12 字段头与 A 证明/Stainless 混搭", () => {
  assert.equal(PERSONA_A_HEADERS.includes("x-phanthy-proof-signature"), true)
  assert.equal(PERSONA_A_HEADERS.includes("x-stainless-helper-method"), true)
  assert.equal(PERSONA_B_HEADERS.includes("x-phanthy-cli-device"), true)
  const bDevice = officialCodeoDeviceHeader({ interfaces: {}, now: () => 1 })
  const aDevice = officialDeviceHeader({ interfaces: {}, clientVersion: "2.1.92" })
  assert.equal(assertNoPersonaMixing({ ...codeoInferenceHeaders({ sessionId: "s", requestId: "r" }), "x-phanthy-cli-device": bDevice }), true)
  assert.equal(assertNoPersonaMixing({ "x-stainless-lang": "js", "x-phanthy-cli-device": aDevice }), true)
  assert.throws(
    () => assertNoPersonaMixing({ "x-phanthy-proof-signature": "sig", "x-phanthy-cli-device": bDevice }),
    /禁止混搭/,
  )
  assert.throws(
    () => assertNoPersonaMixing({ "x-stainless-package-version": "0.80.0", "x-phanthy-product": "phanthy_code" }),
    /禁止混搭/,
  )
})

// ---------- 5. SDK 常量本机 sidecar 自解析 ----------

test("scanSidecarConstants：解析 qU / KQ / v24.3.0 / claude-cli UA 形态", () => {
  const parsed = scanSidecarConstants(
    Buffer.from('qU="0.80.0";KQ="2.1.92";"v24.3.0";claude-cli/2.1.92 (external, cli);"v24.3.0"', "latin1"),
  )
  assert.deepEqual(parsed, {
    sdkVersion: "0.80.0",
    claudeCliVersion: "2.1.92",
    inferenceUa: "claude-cli/2.1.92 (external, cli)",
    runtimeVersion: "v24.3.0",
  })
  assert.deepEqual(scanSidecarConstants("qU=\"not-a-version\" KQ=\"\" \"v99.0.0\""), {})
})

test("resolveSdkConstants：env > 本机 sidecar > 基线，带 TTL 与坏文件回落", () => {
  resetSdkConstantsCache()
  const sidecar = fakeSidecarFile(
    "claude-sidecar-test.bin",
    'qU="0.80.0" KQ="2.1.92" "v24.3.0" claude-cli/2.1.92 (external, cli)',
  )
  const local = resolveSdkConstants({ env: {}, scanFile: sidecar, now: () => 1_000_000 })
  assert.equal(local.sdkVersion, "0.80.0")
  assert.equal(local.runtimeVersion, "v24.3.0")
  assert.equal(local.claudeCliVersion, "2.1.92")
  assert.equal(local.inferenceUa, "claude-cli/2.1.92 (external, cli)")
  assert.equal(local.source, "local")

  const fromEnv = resolveSdkConstants({
    env: {
      PHANTHY_SDK_VERSION: "0.91.0",
      PHANTHY_SDK_RUNTIME_VERSION: "v25.1.0",
      PHANTHY_INFERENCE_UA: "claude-cli/2.3.0 (external, cli)",
    },
    scanFile: sidecar,
    now: () => 1_000_000,
  })
  assert.equal(fromEnv.sdkVersion, "0.91.0")
  assert.equal(fromEnv.runtimeVersion, "v25.1.0")
  assert.equal(fromEnv.inferenceUa, "claude-cli/2.3.0 (external, cli)")
  assert.equal(fromEnv.claudeCliVersion, "2.3.0")
  assert.equal(fromEnv.source, "env")
  assert.equal(fromEnv.sources.sdkVersion, "env")

  // 同一 TTL 窗口内修改文件不会重新扫描
  writeFileSync(sidecar, Buffer.from('qU="0.99.9" KQ="2.9.9" "v26.0.0" claude-cli/2.9.9 (external, cli)', "latin1"))
  assert.equal(resolveSdkConstants({ env: {}, scanFile: sidecar, now: () => 1_100_000 }).sdkVersion, "0.80.0")
  assert.equal(resolveSdkConstants({ env: {}, scanFile: sidecar, now: () => 1_400_000 }).sdkVersion, "0.99.9")

  resetSdkConstantsCache()
  const fallback = resolveSdkConstants({
    env: { PHANTHY_CLIENT_VERSION: BASE_CLIENT_VERSION, PHANTHY_DISABLE_LOCAL_PROBE: "1" },
    scanFile: join(home, "missing-sidecar.exe"),
    now: () => 2_000_000,
  })
  assert.equal(fallback.source, "base")
  assert.equal(fallback.sdkVersion, BASE_SDK_VERSION)
  assert.equal(fallback.runtimeVersion, BASE_SDK_RUNTIME_VERSION)
  assert.equal(fallback.inferenceUa, BASE_INFERENCE_UA)
  assert.equal(fallback.codeoUa, BASE_CODEX_UA)

  const baseline = resolveSdkConstants({
    env: {},
    scanFile: join(home, "missing-sidecar.exe"),
    now: () => 2_000_000,
  })
  assert.equal(OFFICIAL_SDK_PACKAGE_VERSION, baseline.sdkVersion)
  assert.equal(OFFICIAL_SDK_RUNTIME_VERSION, baseline.runtimeVersion)
  assert.equal(OFFICIAL_INFERENCE_UA, baseline.inferenceUa)
  assert.equal(OFFICIAL_CODEX_UA, baseline.codeoUa)
  resetSdkConstantsCache()
})

// ---------- 6. clockSkewMs 透传与持久化 ----------

function readyRecord(account) {
  const identity = generateEd25519KeyPair()
  const device = generateEd25519KeyPair()
  const inference = generateEd25519KeyPair()
  return saveInstallation(account, {
    account,
    installationId: installationIdFromPublicKey(identity.publicKeyB64Url),
    installationIdSource: "public_key",
    accountScope: "scope-skew",
    registeredAt: 1,
    registrationStatus: 200,
    publicKey: identity.publicKeyB64Url,
    privateKey: identity.privateKeyB64Url,
    devicePublicKey: device.publicKeyB64Url,
    devicePrivateKey: device.privateKeyB64Url,
    inferencePublicKey: inference.publicKeyB64Url,
    inferencePrivateKey: inference.privateKeyB64Url,
    inferenceToken: "",
  })
}

test("requestInferenceToken：clockSkewMs 校正 canonical 时间戳并从响应提取 clockSkewMs", async () => {
  const account = "skew-direct"
  const record = readyRecord(account)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return jsonRes({ desktop_inference_token: "token-skew", server_time: "2026-12-29T00:00:00Z", clock_skew_ms: -2500 })
  }
  const out = await requestInferenceToken({
    account,
    auth: AUTH,
    fetchImpl,
    now: () => 1_700_000_000_000,
    clockSkewMs: 4000,
    nonce: "NONCE_SKEW_DIRECT",
  })
  assert.equal(out.token, "token-skew")
  assert.equal(out.clockSkewMs, -2500)
  assert.equal(calls[0].init.headers["x-desktop-timestamp"], String(1_700_000_000_000 - 4000))
  assert.equal(record.installationId, calls[0].init.headers["x-desktop-installation-id"])
})

test("ensureInstallationReady / refreshInferenceToken：clockSkewMs 持久化到安装记录并用于下一次校时", async () => {
  _resetInflight()
  const account = "skew-persist"
  readyRecord(account)
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return jsonRes({ desktop_inference_token: "token-persist", clock_skew_ms: 3200 })
  }
  const ready = await ensureInstallationReady({
    account,
    auth: AUTH,
    fetchImpl,
    now: () => 1_700_000_000_000,
  })
  assert.equal(ready.clockSkewMs, 3200)
  assert.equal(readInstallation(account).clockSkewMs, 3200)

  const refreshed = await refreshInferenceToken({
    account,
    auth: AUTH,
    fetchImpl,
    now: () => 1_700_000_010_000,
  })
  assert.equal(refreshed.clockSkewMs, 3200)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].init.headers["x-desktop-timestamp"], String(1_700_000_010_000 - 3200), "上次持久化的偏移用于校时")
})
