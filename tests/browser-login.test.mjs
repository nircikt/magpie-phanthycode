import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"

const {
  browserCandidates,
  findBrowser,
  registryAppPath,
  resetBrowserCache,
  _internal,
} = await import("../src/browser-login.mjs")

test("Windows 候选：注册表命中优先，Chrome 在 Edge 前，国产浏览器在列", () => {
  const env = {
    LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local",
    APPDATA: "C:\\Users\\x\\AppData\\Roaming",
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
  }
  const lookup = (exe) => (exe === "360ChromeX.exe" ? "C:\\360\\360ChromeX.exe" : "")
  const list = browserCandidates({ platform: "win32", env, lookup })
  const names = list.map((b) => b.name)
  assert.equal(list[0].path, "C:\\360\\360ChromeX.exe", "注册表命中的 360 极速应排最前")
  assert.ok(names.indexOf("Chrome") < names.indexOf("Edge"), "Chrome 在 Edge 之前")
  assert.ok(names.some((n) => n.includes("QQ")), "QQ 浏览器在候选里")
  assert.ok(list.every((b) => b.path), "候选不应有空路径")
})

test("findBrowser 只返回真实存在的候选；找不到返回 null", () => {
  const env = { PROGRAMFILES: "C:\\PF", LOCALAPPDATA: "C:\\L" }
  const chrome = join("C:\\PF", "Google", "Chrome", "Application", "chrome.exe")
  const found = findBrowser({
    platform: "win32",
    env,
    lookup: () => "",
    exists: (p) => p === chrome,
  })
  assert.equal(found.name, "Chrome")
  assert.equal(findBrowser({ platform: "win32", env, lookup: () => "", exists: () => false }), null)
})

test("registryAppPath：reg 的 stderr 丢弃、不弹窗、带上限时；命中路径原样返回", () => {
  const calls = []
  const exePath = "C:\\fake\\bin\\msedge.exe"
  const exec = (command, args, options) => {
    calls.push({ command, args, options })
    return Buffer.from("\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe\r\n    (Default)    REG_SZ    C:\\fake\\bin\\msedge.exe\r\n\r\n")
  }
  const found = registryAppPath("msedge.exe", { platform: "win32", exec, exists: (p) => p === exePath })

  assert.equal(found, exePath)
  assert.ok(calls.length >= 1, "应当真的去查注册表")
  for (const call of calls) {
    assert.equal(call.command, "reg")
    assert.deepEqual(call.options.stdio, ["ignore", "pipe", "ignore"], "stderr 必须丢掉（否则 56 行噪声）")
    assert.equal(call.options.windowsHide, true, "同步子进程必须 windowsHide")
    assert.equal(call.options.timeout, 5000)
    assert.equal(call.options.encoding, "buffer", "必须按 buffer 读回再按 OEM 码页解码，utf8 会毁掉中文路径")
  }

  const offPlatform = []
  assert.equal(registryAppPath("chrome.exe", { platform: "darwin", exec: (...args) => offPlatform.push(args) }), "")
  assert.deepEqual(offPlatform, [])
})

test("registryAppPath：GBK 编码的中文路径按 OEM 码页解码后能找到（不再 U+FFFD 假阴性）", () => {
  // 「中国」的 GBK 字节：D6 D0 B9 FA。若按 utf8 解码会产出 U+FFFD，exists() 永远 false。
  const exePath = "C:\\Users\\中国\\msedge.exe"
  const prefix = Buffer.from(
    "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe\r\n    (Default)    REG_SZ    C:\\Users\\",
    "binary"
  )
  const chinese = Buffer.from([0xd6, 0xd0, 0xb9, 0xfa])
  const suffix = Buffer.from("\\msedge.exe\r\n\r\n", "binary")
  const exec = () => Buffer.concat([prefix, chinese, suffix])
  const found = registryAppPath("msedge.exe", { platform: "win32", exec, exists: (p) => p === exePath })
  assert.equal(found, exePath, "GBK 字节必须解回真实中文路径，而不是 U+FFFD")
})

test("registryAppPath：REG_EXPAND_SZ 含 %VAR% 时展开、图标序号后缀剥掉、不切错 REG_SZ 子串", () => {
  const exePath = "C:\\Program Files\\Edge\\msedge.exe"
  // %VAR% 展开用测试自设的确定性变量：CI 跑在 Linux，没有 ProgramFiles 会把 %PROGRAMFILES%
  // 展开成空串，期望值直接变成 "\\Edge\\msedge.exe" 而误判（本机 Windows 才碰巧过）。
  const probeKey = "MAGPIE_REGAPP_PROBE"
  const probeVal = "C:\\Program Files"
  process.env[probeKey] = probeVal
  try {
    const out = `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe\r\n    (Default)    REG_EXPAND_SZ    %${probeKey}%\\Edge\\msedge.exe\r\n\r\n`
    const exec = () => Buffer.from(out)
    const found = registryAppPath("msedge.exe", {
      platform: "win32",
      exec,
      exists: (p) => p === exePath,
    })
    // 若仍用 split("REG_SZ") 会切出 "EXPAND_SZ %…%" 而匹配不到
    assert.equal(found, exePath)
  } finally {
    delete process.env[probeKey]
  }
})

test("registryAppPath：带引号路径与 ',3' 图标序号后缀被清洗", () => {
  const exePath = "C:\\fake\\bin\\msedge.exe"
  const out = Buffer.from(
    '\r\n    (Default)    REG_SZ    "C:\\fake\\bin\\msedge.exe",3\r\n\r\n'
  )
  const exec = () => out
  const found = registryAppPath("msedge.exe", { platform: "win32", exec, exists: (p) => p === exePath })
  assert.equal(found, exePath)
})

test("findBrowser 先查静态候选：静态路径命中时一次注册表都不查", () => {
  const chromePath = join("C:\\PF", "Google", "Chrome", "Application", "chrome.exe")
  let lookups = 0
  const found = findBrowser({
    platform: "win32",
    env: { PROGRAMFILES: "C:\\PF" },
    lookup: () => {
      lookups += 1
      return ""
    },
    exists: (p) => p === chromePath,
  })
  assert.equal(found?.name, "Chrome")
  assert.equal(lookups, 0, "静态路径命中后不该再 spawn reg（那 1 秒同步阻塞就是这么来的）")
})

test("findBrowser 静态全部没命中才回退注册表（注册表路径仍会被采用）", () => {
  const edgePath = join("C:\\Edge", "msedge.exe")
  let lookups = 0
  const found = findBrowser({
    platform: "win32",
    env: { PROGRAMFILES: "C:\\PF" },
    lookup: (exe) => {
      lookups += 1
      return exe === "msedge.exe" ? edgePath : ""
    },
    exists: (p) => p === edgePath,
  })
  assert.equal(found?.path, edgePath)
  assert.ok(lookups > 0, "静态没命中时必须能回退到注册表")
})

test("默认 findBrowser() 记忆化：命中才缓存；没命中不写缓存（装完浏览器即生效）", () => {
  resetBrowserCache()
  assert.equal(_internal.hasDefaultBrowserCache(), false, "reset 后应为空")

  const first = findBrowser()
  if (first) {
    assert.equal(_internal.hasDefaultBrowserCache(), true, "命中后应写入缓存")
    assert.equal(findBrowser(), first, "第二次默认调用必须复用第一次的发现结果")
  } else {
    assert.equal(
      _internal.hasDefaultBrowserCache(),
      false,
      "找不到时不许缓存 null —— 用户装完浏览器必须立刻生效，否则要重启 magpie",
    )
  }

  resetBrowserCache()
  assert.equal(_internal.hasDefaultBrowserCache(), false, "resetBrowserCache 必须真的清空")
})

test("自定义 exists / lookup / env / platform 的调用必须绕过缓存（测试串扰）", () => {
  resetBrowserCache()
  const chromePath = join("C:\\PF", "Google", "Chrome", "Application", "chrome.exe")
  const custom = findBrowser({
    platform: "win32",
    env: { PROGRAMFILES: "C:\\PF" },
    lookup: () => "",
    exists: (p) => p === chromePath,
  })
  assert.equal(custom?.name, "Chrome", "注入的 exists 必须真的被用上")
  assert.equal(_internal.hasDefaultBrowserCache(), false, "带参数的调用不许写默认缓存")
})
