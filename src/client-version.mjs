import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"

/**
 * 官方客户端版本解析。
 *
 * 为什么需要这个模块（防封相关的硬事实）：
 * 服务端「用量」页的来源 / OS / 版本三列，由 `x-phanthy-client-source`、`x-phanthy-cli-device`
 * 与 `x-phanthy-client-version` 推导。插件长期硬编码 2.51.0，而官方 latest 实测已是 2.56.3
 * （2026-12-25 构建的安装包，PE 资源 FileVersion）。「来源=桌面端 + 版本落后 5 个小版本」
 * 是与 2026-11-13 封号同类的画像不自洽信号，因此版本必须能从多个来源取到真值。
 *
 * 解析链（同步、零网络，按优先级）：
 *   1. 环境变量 PHANTHY_CLIENT_VERSION —— 运维逃生口，手工钉住任意版本
 *   2. 本机官方客户端安装包 PE 的 RT_VERSION 资源（Windows）/ Info.plist（macOS）
 *   3. 内置基线 BASE_CLIENT_VERSION —— 由「下载接口 302 → COS 对象 → Range 读 PE 资源」实测得到
 *
 * ⚠ 刻意**不做**运行时远端探测：插件在每次请求前去打 COS / 下载接口，本身就等于凭空多出
 * 官方客户端不会有的出站行为（多一个可观测特征）。远端探测放在 scripts/probe-client-version.mjs，
 * 由人 / CI 手动跑完再把 BASE_CLIENT_VERSION 更新进来。
 *
 * ⚠ 2.1.92（claude-cli 侧车版本）与本模块无关：那是官方内置的 Claude Code 版本，走
 * OFFICIAL_INFERENCE_UA，两条版本线不要混。
 */

/** 内置基线：2026-12-28 由 scripts/probe-client-version.mjs 实测 */
export const BASE_CLIENT_VERSION = "2.56.3"

/** 基线探测日期（写进文档与日志，避免又变成无人核对的死常量） */
export const BASE_PROBED_AT = "2026-12-28"

export const CLIENT_VERSION_ENV = "PHANTHY_CLIENT_VERSION"
export const DISABLE_LOCAL_PROBE_ENV = "PHANTHY_DISABLE_LOCAL_PROBE"
export const CLIENT_INSTALL_DIR_ENV = "PHANTHY_CLIENT_INSTALL_DIR"
export const CLIENT_EXE_ENV = "PHANTHY_CLIENT_EXE"

/**
 * 官方 SDK / 运行时 / CLI 版本基线（2026-12-28 由 2.56.3 安装包 claude-sidecar.exe 实测）。
 * 这些常量与 BASE_CLIENT_VERSION 一样只在本地探测不到时兜底，不作为唯一真源。
 */
export const BASE_SDK_VERSION = "0.80.0"
export const BASE_SDK_RUNTIME_VERSION = "v24.3.0"
export const BASE_CLAUDE_CLI_VERSION = "2.1.92"
export const BASE_INFERENCE_UA = "claude-cli/2.1.92 (external, cli)"
export const BASE_CODEX_UA = "phanthy-codeo/0.2.23"

export const SDK_VERSION_ENV = "PHANTHY_SDK_VERSION"
export const SDK_RUNTIME_VERSION_ENV = "PHANTHY_SDK_RUNTIME_VERSION"
export const INFERENCE_UA_ENV = "PHANTHY_INFERENCE_UA"
export const CODEX_UA_ENV = "PHANTHY_CODEX_UA"
export const SIDECAR_PATH_ENV = "PHANTHY_SIDECAR_PATH"

/**
 * 本机 sidecar 二进制扫描窗口与体积上限（零网络，出错一律回落基线）。
 * 真实 2.56.3 安装包把常量打在 ~94MB~101MB（`nodejs.org/download/release/v24.3.0/`
 * 约 94MB、`qU="0.80.0"` 约 97.8MB、`KQ="2.1.92"` 与 CLI UA 模板约 98.8MB、
 * `phanthy-codeo.exe` 的 `_L="0.2.23"` 与 UA 模板约 100MB），所以窗口需覆盖 128MB。
 * 按 64KB 分块流式扫描（带 512B 跨块重叠），命中即用锚点预筛 + 提前退出，
 * 结果缓存 5 分钟，避免一次读 128MB 再 toString("latin1") 做全局正则阻塞启动。
 */
export const SIDECAR_SCAN_WINDOW_BYTES = 128 * 1024 * 1024
export const MAX_SIDECAR_SIZE_BYTES = 256 * 1024 * 1024
/**
 * 启动期扫描的文件数上限。官方安装包把常量分散在 claude-sidecar.exe（sdk / runtime /
 * claude-cli / inference UA）与 phanthy-codeo.exe（codeo UA）两个二进制里，因此至少需要
 * 扫这两个文件才能在不降精度的前提下拿全 5 个字段；旧实现最多扫 6 个文件 ×128MB，
 * 启动开销随候选数线性放大。这里收敛为「1 文件 1 窗口、最多 2 个文件」。
 */
export const MAX_SIDECAR_SCAN_FILES = 2
export const SDK_PROBE_TTL_MS = 5 * 60_000
export const SDK_PROBE_CHUNK_BYTES = 64 * 1024
export const SDK_PROBE_NEGATIVE_TTL_MS = 30_000
export const LOCAL_PROBE_NEGATIVE_TTL_MS = 30_000

/** 版本号形状：2.56.3，允许 2 / 3 / 4 段，允许 -beta.1 这类后缀 */
const VERSION_PATTERN = /^\d{1,3}(?:\.\d{1,3}){1,3}(?:[-+][0-9A-Za-z.-]{1,32})?$/

/** 大于这个体积的 .rsrc 段直接放弃（正常 PhanthyWork 约 43KB） */
const MAX_RSRC_BYTES = 8 * 1024 * 1024
/** PE 头部读取窗口：DOS + PE + 可选头 + 96 个节表足够 */
const PE_HEAD_READ = 8 * 1024
const LOCAL_PROBE_TTL_MS = 5 * 60_000

/** 只接受看起来像官方客户端版本号的字符串；其余一律当作「没读到」 */
export function normalizeVersion(value) {
  const text = String(value ?? "").trim().replace(/^v/i, "")
  if (!text) return ""
  if (!VERSION_PATTERN.test(text)) return ""
  const core = text.split(/[-+]/)[0]
  const parts = core.split(".").map((part) => Number(part))
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 999)) return ""
  // 0.0.0 / 1.0.0 之类不可能是官方客户端版本，避免把占位资源当成真值
  if (parts.every((part) => part === 0)) return ""
  return text
}

function align4(value) {
  return (value + 3) & ~3
}

function utf16le(text) {
  const buf = Buffer.alloc(text.length * 2)
  for (let i = 0; i < text.length; i += 1) buf.writeUInt16LE(text.charCodeAt(i), i * 2)
  return buf
}

/**
 * 在 VS_VERSIONINFO 资源里找 `FileVersion` / `ProductVersion` 的值。
 *
 * 资源布局（每个字符串块）：wLength(2) wValueLength(2) wType(2) szKey(UTF-16LE, 以 \0 结尾)
 * → 补齐到 4 字节 → Value(UTF-16LE)。这里不追求完整遍历资源目录，只按 key 定位再按布局取值；
 * 取到的值必须过 normalizeVersion，坏值直接丢弃（宁可回落到基线，也不要发出畸形版本号）。
 */
export function scanVersionResource(buf, { keys = ["FileVersion", "ProductVersion"] } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return ""
  for (const key of keys) {
    const needle = utf16le(key)
    let at = buf.indexOf(needle)
    while (at >= 0) {
      const keyStart = at - 6
      if (keyStart >= 0 && at + needle.length + 8 <= buf.length) {
        const wLength = buf.readUInt16LE(keyStart)
        const wValueLength = buf.readUInt16LE(keyStart + 2)
        if (wLength > 0 && wValueLength > 0 && wValueLength <= 256) {
          // szKey 以 U+0000 结尾，Value 从「key + 结尾 NUL」之后的 4 字节对齐处开始。
          // 早先只按 key 文本长度对齐，会落在结尾 NUL/填充字节上，值恒读成空串（本机探测静默失效）。
          let valueStart = align4(at + needle.length + 2)
          // 少数资源在 Value 前多补了 0（对齐到 8/16），跳过这些零字节对；正常版本号不会以 U+0000 开头。
          while (valueStart + 1 < buf.length && buf.readUInt16LE(valueStart) === 0) valueStart += 2
          const take = Math.min(wValueLength * 2, 512, buf.length - valueStart)
          if (take > 0) {
            const text = buf
              .subarray(valueStart, valueStart + take)
              .toString("utf16le")
              .replace(/\0[\s\S]*$/, "")
              .trim()
            const version = normalizeVersion(text)
            if (version) return version
          }
        }
      }
      at = buf.indexOf(needle, at + 2)
    }
  }
  return ""
}

/** 读一个 PE 文件的 RT_VERSION 资源；任何异常都返回 ""（探测是尽力而为，绝不能拖垮请求路径） */
export function readPeClientVersion(file) {
  let fd = null
  try {
    fd = fs.openSync(file, "r")
    const head = Buffer.alloc(PE_HEAD_READ)
    const read = fs.readSync(fd, head, 0, PE_HEAD_READ, 0)
    if (read < 512) return ""
    if (head.readUInt16LE(0) !== 0x5a4d) return "" // "MZ"
    const peOffset = head.readUInt32LE(0x3c)
    if (peOffset <= 0 || peOffset + 24 > read) return ""
    if (head.readUInt32LE(peOffset) !== 0x00004550) return "" // "PE\0\0"
    const sections = head.readUInt16LE(peOffset + 6)
    const optionalSize = head.readUInt16LE(peOffset + 20)
    const tableOffset = peOffset + 24 + optionalSize
    if (sections <= 0 || sections > 96) return ""
    for (let index = 0; index < sections; index += 1) {
      const entry = tableOffset + index * 40
      if (entry + 40 > read) return ""
      const name = head.toString("latin1", entry, entry + 8).replace(/\0+$/, "")
      if (name !== ".rsrc") continue
      const rawSize = head.readUInt32LE(entry + 16)
      const rawPointer = head.readUInt32LE(entry + 20)
      if (!rawSize || !rawPointer || rawSize > MAX_RSRC_BYTES) return ""
      const rsrc = Buffer.alloc(rawSize)
      const got = fs.readSync(fd, rsrc, 0, rawSize, rawPointer)
      if (got <= 0) return ""
      return scanVersionResource(rsrc.subarray(0, got))
    }
    return ""
  } catch {
    return ""
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
      }
    }
  }
}

/** macOS：/Applications/PhanthyWork.app/Contents/Info.plist 的 CFBundleShortVersionString */
export function readPlistClientVersion(file) {
  try {
    const text = fs.readFileSync(file, "utf8").slice(0, 256 * 1024)
    const match = /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i.exec(text)
    return match ? normalizeVersion(match[1]) : ""
  } catch {
    return ""
  }
}

const LOCALAPPDATA_KEY = "LOCALAPPDATA"
const PROGRAMFILES_KEY = "PROGRAMFILES"
const PROGRAMFILES_X86_KEY = "PROGRAMFILES(X86)"

const CLIENT_EXE_NAMES = ["PhanthyWork.exe", "PhanthyCode.exe"]
const PHANTHY_NAME_RE = /phanthy/i

/**
 * 本机 reg.exe 的输出按系统 OEM 码页编码（中文系统为 GBK/cp936），不是 UTF-8。
 * 用 UTF-8 解码会把多字节路径解成 U+FFFD，导致「路径过了盘符校验但实际不存在」，
 * 版本探测静默回落基线。这里按 OEM 码页解码：优先 cp936，回落 gbk / gb18030，
 * 最后兜底 latin1（单字节码页，绝不抛错）。
 */
function decodeRegOutput(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return ""
  for (const label of ["cp936", "gbk", "gb18030"]) {
    try {
      return new TextDecoder(label).decode(buf)
    } catch {
      // 当前运行时未内建该码页标签，试下一个
    }
  }
  return buf.toString("latin1")
}

/** 供测试与复用：按 OEM 码页解码 reg 输出（导出以便回归用例直接断言 GBK 路径不产生 U+FFFD） */
export { decodeRegOutput }

/** Windows 注册表查询（零网络、有超时、任何失败静默吞掉） */
function regQueryLines(key, filter) {
  try {
    const args = ["query", key]
    if (filter) args.push("/f", filter)
    args.push("/s")
    const out = execFileSync("reg.exe", args, {
      encoding: "buffer",
      timeout: 2000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    return decodeRegOutput(out).split(/\r?\n/)
  } catch {
    return []
  }
}

export function cleanWindowsPath(value) {
  let text = String(value ?? "").trim()
  if (!text) return ""
  if (text.includes("%")) text = text.replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? "")
  text = text.replace(/,[ \t]*[0-9]+[ \t]*$/, "") // DisplayIcon 结尾的图标序号（兼容 ",3" 与 ", 3"）
  text = text.replace(/^"+|"+$/g, "").trim() // 先剥图标序号再剥引号：'"C:\\x.exe",3' 才剥得干净
  text = text.replace(/[\\/]+$/, "")
  if (!/^[A-Za-z]:[\\/]/.test(text) && !text.startsWith("\\\\")) return ""
  return text
}

/** 从卸载项 / App Paths / HKLM(HKCU)\SOFTWARE\PhanthyWork 提取安装目录与 exe */
function registryInstallPaths() {
  const exes = []
  const dirs = []
  const keys = [
    ["HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "Phanthy"],
    ["HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "Phanthy"],
    ["HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths", "Phanthy"],
    ["HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths", "Phanthy"],
    ["HKLM\\SOFTWARE\\PhanthyWork", null],
    ["HKCU\\SOFTWARE\\PhanthyWork", null],
  ]
  for (const [key, filter] of keys) {
    let current = ""
    for (const line of regQueryLines(key, filter)) {
      const keyMatch = /^(HKEY_[A-Z_]+\\[^\r\n]+)$/.exec(line)
      if (keyMatch) {
        current = keyMatch[1].trim()
        continue
      }
      const valueMatch = /^\s*(\([^)]+\)|[A-Za-z0-9_. -]+)\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/.exec(line)
      if (!valueMatch) continue
      if (current && !PHANTHY_NAME_RE.test(current) && !PHANTHY_NAME_RE.test(valueMatch[2])) continue
      const value = cleanWindowsPath(valueMatch[2])
      if (!value) continue
      if (/\.exe$/i.test(value)) exes.push(value)
      else dirs.push(value)
    }
  }
  return { exes, dirs }
}

/** 可选：从本机进程表拿可执行文件路径（WMI 只读；失败静默） */
function runningProcessExePaths() {
  try {
    const where = "name='PhanthyWork.exe' or name='PhanthyCode.exe' or name='claude-sidecar.exe' or name='phanthy-codeo.exe'"
    const out = execFileSync("wmic", ["process", "where", where, "get", "ExecutablePath", "/format:list"], {
      encoding: "utf8",
      timeout: 2000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    })
    return String(out)
      .split(/\r?\n/)
      .map((line) => /^\s*ExecutablePath=(.+)$/i.exec(line)?.[1])
      .filter(Boolean)
      .map(cleanWindowsPath)
      .filter(Boolean)
  } catch {
    return []
  }
}

/** 系统盘 + C..Z 各盘符下的 PhanthyWork 目录（只读 stat，命中的盘才会加入候选） */
function driveInstallDirs(env) {
  const roots = []
  const systemDrive = String(env.SystemDrive ?? "").trim().toUpperCase()
  if (/^[A-Z]:?$/.test(systemDrive)) roots.push(`${systemDrive[0]}:\\`)
  for (let code = 67; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`
    if (!roots.includes(root)) roots.push(root)
  }
  const dirs = []
  for (const root of roots) {
    const dir = path.join(root, "PhanthyWork")
    try {
      if (fs.statSync(dir).isDirectory()) dirs.push(dir)
    } catch {
    }
  }
  return dirs
}

/**
 * 注册表发现缓存键：必须包含影响候选装配的全部环境事实（含 os.homedir()）。
 * 旧实现是无键缓存，换用户 / 换 HOME / 换盘符后 60s 内仍返回上一个用户的发现结果。
 */
export function windowsDiscoveryCacheKey(env) {
  return JSON.stringify([
    String(env.SystemDrive ?? ""),
    String(env.LOCALAPPDATA ?? ""),
    String(env.PROGRAMFILES ?? ""),
    String(env["PROGRAMFILES(X86)"] ?? ""),
    String(os.homedir() ?? ""),
  ])
}

let windowsDiscoveryCache = { key: "", at: 0, exes: [], dirs: [] }

function windowsDiscovered(env) {
  const current = Date.now()
  const key = windowsDiscoveryCacheKey(env)
  if (windowsDiscoveryCache.key === key && current - windowsDiscoveryCache.at < 60_000) {
    return windowsDiscoveryCache
  }
  const registry = registryInstallPaths()
  windowsDiscoveryCache = {
    key,
    at: current,
    exes: registry.exes,
    dirs: registry.dirs,
  }
  return windowsDiscoveryCache
}

/** 本机官方客户端的安装位置候选（按命中概率排序，全部不存在就返回 ""） */
export function clientInstallCandidates(env = process.env, platform = process.platform) {
  const out = []
  const push = (value) => {
    const text = String(value ?? "").trim()
    if (text && !out.includes(text)) out.push(text)
  }
  const pushExe = (file) => {
    const value = cleanWindowsPath(file)
    if (value && /\.exe$/i.test(value)) return push(value)
    // env 显式覆盖允许 POSIX 绝对路径（CI / 跨平台单测复用同一候选装配逻辑）
    const text = String(file ?? "").trim()
    if (path.isAbsolute(text) && /\.exe$/i.test(text)) push(text)
  }
  const pushDir = (dir) => {
    const value = cleanWindowsPath(dir)
    if (!value) {
      const text = String(dir ?? "").trim()
      if (!path.isAbsolute(text)) return
      for (const exe of CLIENT_EXE_NAMES) push(path.join(text, exe))
      return
    }
    for (const exe of CLIENT_EXE_NAMES) push(path.join(value, exe))
  }
  if (platform === "win32") {
    // 显式 env 逃生口优先级最高
    pushExe(env[CLIENT_EXE_ENV])
    pushDir(env[CLIENT_INSTALL_DIR_ENV])
    const skipDiscovery = String(env[DISABLE_LOCAL_PROBE_ENV] ?? "") === "1"
    if (!skipDiscovery) {
      const discovered = windowsDiscovered(env)
      for (const exe of discovered.exes) pushExe(exe)
      for (const dir of discovered.dirs) pushDir(dir)
    }
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
    const programFiles = env.PROGRAMFILES || "C:\\Program Files"
    const programFilesX86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)"
    for (const exe of CLIENT_EXE_NAMES) {
      push(path.join(localAppData, "Programs", "PhanthyWork", exe))
      push(path.join(localAppData, "Programs", "PhanthyCode", exe))
      push(path.join(localAppData, "PhanthyWork", exe))
      push(path.join(programFiles, "PhanthyWork", exe))
      push(path.join(programFilesX86, "PhanthyWork", exe))
    }
    if (!skipDiscovery) {
      for (const dir of driveInstallDirs(env)) pushDir(dir)
      if (!out.some((file) => {
        try {
          return fs.statSync(file).isFile()
        } catch {
          return false
        }
      })) {
        for (const exe of runningProcessExePaths()) pushExe(exe)
      }
    }
  } else if (platform === "darwin") {
    push("/Applications/PhanthyWork.app/Contents/Info.plist")
    push(path.join(os.homedir(), "Applications", "PhanthyWork.app", "Contents", "Info.plist"))
  }
  return out
}

function localProbeKey(env, platform) {
  return JSON.stringify([
    platform,
    env[CLIENT_VERSION_ENV] ?? "",
    env[DISABLE_LOCAL_PROBE_ENV] ?? "",
    env[CLIENT_EXE_ENV] ?? "",
    env[CLIENT_INSTALL_DIR_ENV] ?? "",
    env.SystemDrive ?? "",
    env.LOCALAPPDATA ?? "",
    env.PROGRAMFILES ?? "",
    env["PROGRAMFILES(X86)"] ?? "",
    String(os.homedir() ?? ""),
  ])
}

let localProbeCache = { key: "", at: 0, version: "" }

/**
 * 探测本机已安装的官方客户端版本。结果缓存 5 分钟（探测是几十毫秒的文件读，
 * 但请求路径上没必要每次都摸盘）。读不到就返回 ""，绝不抛错、绝不阻塞。
 */
export function readLocalClientVersion({ env = process.env, platform = process.platform, now = Date.now } = {}) {
  if (String(env[DISABLE_LOCAL_PROBE_ENV] ?? "") === "1") return ""
  const current = Number(now())
  const key = localProbeKey(env, platform)
  const ttl = localProbeCache.version ? LOCAL_PROBE_TTL_MS : LOCAL_PROBE_NEGATIVE_TTL_MS
  if (localProbeCache.key === key && localProbeCache.at > 0 && current - localProbeCache.at < ttl) {
    return localProbeCache.version
  }
  let version = ""
  for (const file of clientInstallCandidates(env, platform)) {
    try {
      if (!fs.statSync(file).isFile()) continue
    } catch {
      continue
    }
    version = platform === "darwin" ? readPlistClientVersion(file) : readPeClientVersion(file)
    if (version) break
  }
  localProbeCache = { key, at: current, version }
  return version
}

/** 测试用：清掉本机探测缓存 */
export function resetLocalVersionCache() {
  localProbeCache = { key: "", at: 0, version: "" }
  windowsDiscoveryCache = { key: "", at: 0, exes: [], dirs: [] }
}

/**
 * 解析最终要发出去的客户端版本。
 * @returns {{version: string, source: "env"|"local"|"base"}}
 */
export function resolveClientVersion({ env = process.env, platform = process.platform, now = Date.now } = {}) {
  const fromEnv = normalizeVersion(env[CLIENT_VERSION_ENV])
  if (fromEnv) return { version: fromEnv, source: "env" }
  const fromLocal = readLocalClientVersion({ env, platform, now })
  if (fromLocal) return { version: fromLocal, source: "local" }
  return { version: BASE_CLIENT_VERSION, source: "base" }
}

export function dataUserAgent(version) {
  const text = normalizeVersion(version) || BASE_CLIENT_VERSION
  return `phanthy-code-cli/${text}`
}

/** SDK 版本号：0.80.0；只接受 x.y.z 形状，避免把二进制里的任意数字当版本 */
export function normalizeSdkVersion(value) {
  const text = String(value ?? "").trim()
  return VERSION_PATTERN.test(text) ? text : ""
}

/** Bun 的 Node 兼容 process.version：v24.3.0；只接受合理的 Node 主版本 */
export function normalizeRuntimeVersion(value) {
  const text = String(value ?? "").trim()
  if (!/^v\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]{1,16})?$/.test(text)) return ""
  const major = Number(text.slice(1).split(".")[0])
  return major >= 18 && major <= 30 ? text : ""
}

/** 官方 CLI 推理 UA：claude-cli/<KQ> (external, cli)；只认官方形状，不接受任意 UA 注入 */
export function parseInferenceUa(value) {
  const text = String(value ?? "").trim()
  const match = /^claude-cli\/(\d{1,3}(?:\.\d{1,3}){1,3}) \(external, cli\)$/.exec(text)
  if (!match || !normalizeSdkVersion(match[1])) return null
  return { ua: text, version: match[1] }
}

/** 路线 B（phanthy-codeo）UA：phanthy-codeo/<x.y.z> */
export function normalizeCodeoUa(value) {
  const text = String(value ?? "").trim()
  const match = /^phanthy-codeo\/(\d{1,3}(?:\.\d{1,3}){1,3})$/.exec(text)
  if (!match || !normalizeSdkVersion(match[1])) return ""
  return text
}

/** 流式扫描状态：按 64KB 分块累积，跨块边界由调用方的 512B 重叠兜底 */
function createSdkScanState() {
  return {
    sdkVersion: "",
    claudeCliVersion: "",
    codeoVersion: "",
    inferenceUa: "",
    codeoUa: "",
    sawCliTemplate: false,
    sawCodeoTemplate: false,
    runtimeUrlCounts: new Map(),
    runtimeQuotedCounts: new Map(),
  }
}

/** 锚点预筛：绝大多数 64KB 块不含任何常量，直接跳过后续正则 */
const SDK_ANCHOR_RE = /qU\s*=|KQ\s*=|nodejs\.org\/download\/release|_L\s*=|claude-cli\/|phanthy-codeo\/|["']v\d/

function absorbSdkChunk(state, text, { countFrom = 0 } = {}) {
  if (typeof text !== "string" || text.length < 16) return
  if (!SDK_ANCHOR_RE.test(text)) return

  // 确切字面量：qU="0.80.0" / KQ="2.1.92" / _L="0.2.23"
  if (!state.sdkVersion) {
    const m = /\bqU\s*=\s*["']([^"']{1,48})["']/.exec(text)
    if (m) state.sdkVersion = normalizeSdkVersion(m[1])
  }
  if (!state.claudeCliVersion) {
    const m = /\bKQ\s*=\s*["']([^"']{1,48})["']/.exec(text)
    if (m) state.claudeCliVersion = normalizeSdkVersion(m[1])
  }
  if (!state.codeoVersion) {
    for (const m of text.matchAll(/\b_L\s*=\s*["']([^"']{1,48})["']/g)) {
      const version = normalizeSdkVersion(m[1])
      if (version) {
        state.codeoVersion = version
        break
      }
    }
  }

  // Bun 内嵌 Node 运行时：真值在 nodejs.org/download/release/v<ver>/ 下载 URL 中，
  // 优先于二进制里大量 `"v1.0.0"` 之类的占位字符串（后者仅作旧包/测试夹具兜底）。
  for (const m of text.matchAll(/nodejs\.org\/download\/release\/(v\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]{1,16})?)\//g)) {
    // 跨块 512B 重叠区里的常量在上一块已计过数，这里只统计延伸到新块的部分，避免重复计数。
    if (m.index + m[0].length <= countFrom) continue
    const version = normalizeRuntimeVersion(m[1])
    if (version) state.runtimeUrlCounts.set(version, (state.runtimeUrlCounts.get(version) ?? 0) + 1)
  }
  for (const m of text.matchAll(/["'](v\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]{1,16})?)["']/g)) {
    if (m.index + m[0].length <= countFrom) continue
    const version = normalizeRuntimeVersion(m[1])
    if (version) state.runtimeQuotedCounts.set(version, (state.runtimeQuotedCounts.get(version) ?? 0) + 1)
  }

  // 推理 UA：真实打包形态是模板串 `claude-cli/${KQ} (${process.env.USER_TYPE}, ...)`，
  // 需与 KQ 字面量组合成 `claude-cli/<KQ> (external, cli)`；老包/测试夹具里的完整字面量继续支持。
  if (!state.inferenceUa) {
    const m = /claude-cli\/(\d{1,3}(?:\.\d{1,3}){1,3}) \(external, cli\)/.exec(text)
    if (m) state.inferenceUa = parseInferenceUa(`claude-cli/${m[1]} (external, cli)`)?.ua ?? ""
  }
  if (!state.sawCliTemplate) {
    state.sawCliTemplate = /claude-cli\/\$\{\s*KQ\s*\}\s*\(\s*\$\{\s*process\.env\.USER_TYPE\s*/.test(text)
  }

  // B 路 UA：真值来自 phanthy-codeo.exe 的 `_L="0.2.23"` + `phanthy-codeo/${_L}` 模板。
  if (!state.codeoUa) {
    const m = /phanthy-codeo\/(\d{1,3}(?:\.\d{1,3}){1,3})/.exec(text)
    if (m) state.codeoUa = normalizeCodeoUa(`phanthy-codeo/${m[1]}`)
  }
  if (!state.sawCodeoTemplate) {
    state.sawCodeoTemplate = /phanthy-codeo\/\$\{\s*_L\s*\}/.test(text)
  }
}

function mostCommonVersion(counts) {
  let best = ""
  let bestCount = 0
  for (const [version, count] of counts) {
    if (count > bestCount) {
      best = version
      bestCount = count
    }
  }
  return best
}

function finalizeSdkState(state) {
  const out = {}
  if (state.sdkVersion) out.sdkVersion = state.sdkVersion
  const runtime = mostCommonVersion(state.runtimeUrlCounts) || mostCommonVersion(state.runtimeQuotedCounts)
  if (runtime) out.runtimeVersion = runtime

  let cliVersion = state.claudeCliVersion
  let inferenceUa = state.inferenceUa
  if (!inferenceUa && state.sawCliTemplate && cliVersion) {
    inferenceUa = parseInferenceUa(`claude-cli/${cliVersion} (external, cli)`)?.ua ?? ""
  }
  if (inferenceUa) {
    out.inferenceUa = inferenceUa
    if (!cliVersion) cliVersion = parseInferenceUa(inferenceUa)?.version ?? ""
  }
  if (cliVersion) out.claudeCliVersion = cliVersion

  let codeoUa = state.codeoUa
  if (!codeoUa && state.sawCodeoTemplate && state.codeoVersion) {
    codeoUa = normalizeCodeoUa(`phanthy-codeo/${state.codeoVersion}`)
  }
  if (codeoUa) out.codeoUa = codeoUa
  return out
}

/**
 * 在官方二进制的有限窗口字节里解析常量。
 * 对齐 2.56.3 安装包实测的 `qU="0.80.0"`、`KQ="2.1.92"`、
 * `nodejs.org/download/release/v24.3.0/`、`` `claude-cli/${KQ} (${process.env.USER_TYPE}, ...)` ``、
 * `_L="0.2.23"` + `` `phanthy-codeo/${_L}` `` 形态；只返回命中的字段，坏值一律丢弃。
 * @param {Buffer|string} buf
 * @returns {{sdkVersion?: string, runtimeVersion?: string, claudeCliVersion?: string, inferenceUa?: string, codeoUa?: string}}
 */
export function scanSidecarConstants(buf) {
  if (!buf) return {}
  const text = Buffer.isBuffer(buf) ? buf.toString("latin1") : String(buf)
  if (text.length < 16) return {}
  const state = createSdkScanState()
  absorbSdkChunk(state, text)
  return finalizeSdkState(state)
}

/** 本机官方 sidecar / codeo 的候选路径；支持 PHANTHY_SIDECAR_PATH 显式注入 */
export function sidecarCandidates(env = process.env, platform = process.platform) {
  const out = []
  const push = (value) => {
    const text = String(value ?? "").trim()
    if (text && !out.includes(text)) out.push(text)
  }
  push(env[SIDECAR_PATH_ENV])
  for (const install of clientInstallCandidates(env, platform)) {
    const dir = path.dirname(install)
    for (const name of ["claude-sidecar.exe", "phanthy-codeo.exe"]) {
      push(path.join(dir, name))
      push(path.join(dir, "resources", name))
      push(path.join(dir, "resources", "app", name))
      push(path.join(dir, "bin", name))
    }
  }
  if (platform !== "win32") {
    push(path.join(os.homedir(), ".phanthy", "claude-sidecar"))
  }
  return out
}

function sdkCacheKey(env, platform, scanFile) {
  return JSON.stringify([
    platform,
    String(scanFile ?? ""),
    env[SIDECAR_PATH_ENV] ?? "",
    env[DISABLE_LOCAL_PROBE_ENV] ?? "",
    env[CLIENT_EXE_ENV] ?? "",
    env[CLIENT_INSTALL_DIR_ENV] ?? "",
    env.SystemDrive ?? "",
    env[LOCALAPPDATA_KEY] ?? "",
    env[PROGRAMFILES_KEY] ?? "",
    env[PROGRAMFILES_X86_KEY] ?? "",
    String(os.homedir() ?? ""),
  ])
}

let sdkLocalCache = { key: "", at: 0, result: null }

/**
 * 单文件「已尽其用」判据：sidecar 文件命中 sdk/runtime/claude-cli/inference UA 四字段、
 * codeo 文件命中 codeo UA，即可停止读完该文件的 128MB 窗口（跨文件合并后才要求五字段全中）。
 * 常量集中在窗口尾部，提前退出能显著减少启动期的同步分块读。
 */
function fileSatisfied(state) {
  const sidecarFields = state.sdkVersion && state.runtimeVersion && state.claudeCliVersion && state.inferenceUa
  return Boolean(sidecarFields || state.codeoUa)
}

/**
 * 同步读本机 claude-sidecar.exe / phanthy-codeo.exe 的有限窗口并解析常量。
 * 5 分钟正缓存 / 30 秒负缓存、128MB 扫描窗口、64KB 流式分块、256MB 体积上限、
 * 最多扫 MAX_SIDECAR_SCAN_FILES 个文件（1 文件 1 窗口）；缓存键包含新增 env 与
 * os.homedir()；任何异常都当「没读到」，绝不抛错或阻塞。
 */
export function readLocalSdkConstants({
  env = process.env,
  platform = process.platform,
  now = Date.now,
  scanFile,
} = {}) {
  if (String(env[DISABLE_LOCAL_PROBE_ENV] ?? "") === "1") return {}
  const current = Number(now())
  const key = sdkCacheKey(env, platform, scanFile)
  const hasResult = Boolean(sdkLocalCache.result && Object.keys(sdkLocalCache.result).length > 0)
  const ttl = hasResult ? SDK_PROBE_TTL_MS : SDK_PROBE_NEGATIVE_TTL_MS
  if (sdkLocalCache.key === key && sdkLocalCache.at > 0 && current - sdkLocalCache.at < ttl) {
    return sdkLocalCache.result
  }
  let result = {}
  try {
    // 显式 scanFile / PHANTHY_SIDECAR_PATH 是钉住单个文件的逃生口，不再回落到其它本机二进制
    const pinned = scanFile ? String(scanFile).trim() : String(env[SIDECAR_PATH_ENV] ?? "").trim()
    const files = pinned ? [pinned] : sidecarCandidates(env, platform)
    let reads = 0
    for (const file of files) {
      if (reads >= MAX_SIDECAR_SCAN_FILES) break
      let stat
      try {
        stat = fs.statSync(file)
        if (!stat.isFile() || stat.size > MAX_SIDECAR_SIZE_BYTES) continue
      } catch {
        continue
      }
      let fd = null
      try {
        fd = fs.openSync(file, "r")
        const window = Math.min(stat.size, SIDECAR_SCAN_WINDOW_BYTES)
        const chunk = Math.max(1024, SDK_PROBE_CHUNK_BYTES)
        const overlap = 512
        const buf = Buffer.allocUnsafe(chunk + overlap)
        const state = createSdkScanState()
        let offset = 0
        while (offset < window) {
          const want = Math.min(chunk, window - offset)
          // 从上一段尾部 overlap 字节处开始读，保证跨块边界的常量不会被切开。
          const readAt = Math.max(0, offset - overlap)
          const got = fs.readSync(fd, buf, 0, want + overlap, readAt)
          if (got <= 0) break
          // 首块无重叠；后续块只有延伸到新块（index + len > overlap）的常量才计入，避免重叠区重复计数。
          const countFrom = offset === 0 ? 0 : Math.min(overlap, got)
          absorbSdkChunk(state, buf.subarray(0, got).toString("latin1"), { countFrom })
          offset += want
          if (fileSatisfied(state)) break
        }
        reads += 1
        result = { ...finalizeSdkState(state), ...result }
        if (result.sdkVersion && result.runtimeVersion && result.inferenceUa && result.codeoUa) break
      } catch {
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd)
          } catch {
          }
        }
      }
    }
  } catch {
    result = {}
  }
  sdkLocalCache = { key, at: current, result }
  return result
}

/** 测试用：清掉 SDK 常量本机探测缓存 */
export function resetSdkConstantsCache() {
  sdkLocalCache = { key: "", at: 0, result: null }
}

/**
 * 解析官方 SDK 头与双 persona UA 的真值（同步、零网络）。
 * 按字段优先级：环境变量 → 本机 sidecar 有限窗口扫描 → 内置基线。
 * @returns {{sdkVersion: string, runtimeVersion: string, claudeCliVersion: string, inferenceUa: string, codeoUa: string, source: "env"|"local"|"base", sources: object}}
 */
export function resolveSdkConstants({
  env = process.env,
  platform = process.platform,
  now = Date.now,
  scanFile,
} = {}) {
  const envInference = parseInferenceUa(env[INFERENCE_UA_ENV])
  const overrides = {
    sdkVersion: normalizeSdkVersion(env[SDK_VERSION_ENV]),
    runtimeVersion: normalizeRuntimeVersion(env[SDK_RUNTIME_VERSION_ENV]),
    claudeCliVersion: envInference?.version ?? "",
    inferenceUa: envInference?.ua ?? "",
    codeoUa: normalizeCodeoUa(env[CODEX_UA_ENV]),
  }
  const allFromEnv = Object.values(overrides).every(Boolean)
  const local = allFromEnv ? {} : readLocalSdkConstants({ env, platform, now, scanFile })

  const baseline = {
    sdkVersion: BASE_SDK_VERSION,
    runtimeVersion: BASE_SDK_RUNTIME_VERSION,
    claudeCliVersion: BASE_CLAUDE_CLI_VERSION,
    inferenceUa: BASE_INFERENCE_UA,
    codeoUa: BASE_CODEX_UA,
  }
  const sources = {}
  const result = {}
  for (const key of Object.keys(baseline)) {
    if (overrides[key]) {
      result[key] = overrides[key]
      sources[key] = "env"
    } else if (local[key]) {
      result[key] = local[key]
      sources[key] = "local"
    } else {
      result[key] = baseline[key]
      sources[key] = "base"
    }
  }
  const source = Object.values(sources).includes("env")
    ? "env"
    : Object.values(sources).includes("local") ? "local" : "base"
  return { ...result, source, sources }
}
