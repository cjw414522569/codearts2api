/**
 * Raccoon（商汤）后台自动补号服务。
 *
 * 设计要点（实测结论，勿随意简化）：
 * 1. 阿里云图形验证码要求「浏览器访问验证码服务」与「服务端调用短信接口」使用**同一代理出口 IP**，
 *    否则 `send_sms` 会返回 `captcha_verify_error`（实测：浏览器直连+服务端走代理 ✗，
 *    浏览器与服务端走同一代理 ✓）。因此补号流程里：
 *    - 为选定代理起一个本地 HTTP CONNECT 桥接（把带认证的 SOCKS5/HTTP 代理转成
 *      无认证本地 HTTP 代理，chromium `--proxy-server` 才能使用）；
 *    - 代理选择仅作用于当前登录会话。
 * 2. 登录页使用上游本地服务器（`/relay/<loginPort>/raccoon/login`），由注入脚本完成
 *    取号 → 填手机号 → 触发阿里云验证码 → 发短信 → 轮询飞狐验证码 → 填码登录；
 * 3. 补号后台运行（不弹窗）：headful chromium 跑在 Xvfb 虚拟屏（headless 模式阿里云
 *    风控更难过，实测 `--headless=new` 校验失败）；若未设置 DISPLAY 会按需拉起 Xvfb；
 * 4. 全程串行（同一时间只跑一轮补号），失败自动释放飞狐号码并清理占位账号；
 * 5. 账号创建通过注入的 `createAccount` / `deleteAccount` / `accountCount` 回调完成，
 *    不直接依赖上游内部模块。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { createServer as createHttpServer, type Server } from "node:http"
import { createServer as createNetServer } from "node:net"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { openHttpConnectTunnel, openSocks5Tunnel, parseProxyUrl } from "../raccoon-proxy/proxy-transport.ts"

export interface ReplenishProxyInfo {
  id: string
  url: string
  enabled: boolean
}

export interface ReplenishCallbacks {
  /** 创建一个 Raccoon 登录会话（等价上游 account.create），返回 loginUrl 与 accountId。 */
  createAccount: (proxyId: string) => Promise<{ accountId: string; loginUrl: string }>
  /** 删除未完成登录的占位账号。 */
  deleteAccount: (accountId: string) => Promise<void>
  /** 当前 Raccoon 启用账号数（用于自动补号阈值判断）。 */
  countEnabledAccounts: () => Promise<number>
  /** 读取当前代理列表。 */
  listProxies: () => Promise<ReplenishProxyInfo[]>
  /** 返回本次补号应使用的代理 ID（null 表示找不到可用代理）。 */
  pickProxy: () => Promise<string | null>
  /** 返回浏览器访问本站的 origin（如 http://127.0.0.1:6000）。 */
  localOrigin: () => string
  /** 管理端会话 Cookie 名与值（用于在浏览器里通过 relay 页面的管理员鉴权）。 */
  adminSessionCookie: () => Promise<{ name: string; value: string } | null>
  /** 自动接码服务提供当前是否可用（飞狐已配置且启用）。 */
  isAutoRegisterReady: () => boolean
}

export interface ReplenishSettings {
  enabled: boolean
  /** 自动补号目标：启用账号数低于该值时自动补 1 个。0 表示关闭自动补号。 */
  minAccounts: number
  /** 一轮补号最多尝试次数（验证码/短信任一步失败会换新号重试）。 */
  maxAttempts: number
}

export interface ReplenishStatus {
  enabled: boolean
  minAccounts: number
  running: boolean
  phase: "idle" | "running" | "ok" | "failed"
  message: string
  lastRunAt: number | null
  lastResult: "ok" | "failed" | null
  lastError: string | null
  attempt: number
  maxAttempts: number
}

const SETTINGS_FILE = "raccoon-auto-register-replenish.json"
const DEFAULT_SETTINGS: ReplenishSettings = { enabled: false, minAccounts: 30, maxAttempts: 3 }
const AUTO_CHECK_INTERVAL_MS = 60_000
const BROWSER_READY_TIMEOUT_MS = 20_000
const REPLENISH_TIMEOUT_MS = 4 * 60_000
const CHROMIUM_CANDIDATES = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/chrome",
]

type Logger = { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }

export interface RaccoonReplenishService {
  load(): Promise<void>
  getSettings(): ReplenishSettings
  getStatus(): ReplenishStatus
  updateSettings(patch: Partial<ReplenishSettings>): Promise<ReplenishSettings>
  /** 手动触发一次补号（后台异步执行，立即返回是否已开始）。 */
  trigger(reason?: string): Promise<{ started: boolean; reason?: string; accountId?: string }>
  /** 检查账号数，低于阈值时自动触发补号。 */
  checkAndTrigger(): Promise<void>
  /** 停止定时器并清理子进程。 */
  stop(): void
  /** 测试：注入设置文件路径与执行器。 */
  runOnceForTest(proxyId?: string): Promise<{ ok: boolean; accountId?: string; error?: string }>
}

export interface RaccoonReplenishServiceOptions {
  home: string
  logger?: Logger
  callbacks: ReplenishCallbacks
  /** 注入：补号执行器（测试用）。默认使用 chromium + CDP 驱动。 */
  executor?: ReplenishExecutor
  /** 注入：自动检查间隔（测试可调小）。 */
  checkIntervalMs?: number
  /** 注入：是否启动每 60s 的自动检查定时器（默认 true）。 */
  autoTimer?: boolean
}

export type ReplenishExecutor = (ctx: {
  loginUrl: string
  accountId: string
  proxyId: string
  proxyUrl: string
  localOrigin: string
  adminCookie: { name: string; value: string } | null
  signal: AbortSignal
  onPhase: (phase: string) => void
}) => Promise<{ ok: boolean; error?: string }>

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 找空闲端口（只绑回环）。 */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error("无法分配空闲端口"))))
    })
  })
}

/**
 * 为指定代理起一个本地 HTTP 代理（CONNECT 桥接），chromium 用 `--proxy-server=http://127.0.0.1:<port>` 即可。
 * 仅监听 127.0.0.1；只支持 CONNECT 隧道（浏览器 HTTPS 流量）。
 */
export async function startProxyBridge(rawProxyUrl: string): Promise<{ port: number; close: () => Promise<void> }> {
  const proxy = parseProxyUrl(rawProxyUrl)
  const server: Server = createHttpServer((req, res) => {
    res.writeHead(405, { "content-type": "text/plain; charset=utf-8" })
    res.end("CONNECT only")
  })
  server.on("connect", (req, clientSocket, head) => {
    const authority = String(req.url ?? "")
    const lastColon = authority.lastIndexOf(":")
    const host = lastColon > 0 ? authority.slice(0, lastColon).replace(/^\[|\]$/g, "") : authority
    const port = lastColon > 0 ? Number.parseInt(authority.slice(lastColon + 1), 10) : 443
    const openTunnel =
      proxy.protocol === "http" || proxy.protocol === "https"
        ? (h: string, p: number) => openHttpConnectTunnel(proxy, h, p, 20_000)
        : (h: string, p: number) => openSocks5Tunnel(proxy, h, p, 20_000)
    openTunnel(host, Number.isInteger(port) && port > 0 ? port : 443)
      .then((upstream) => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head && head.length > 0) upstream.write(head)
        upstream.on("data", (chunk) => clientSocket.write(chunk))
        upstream.on("end", () => clientSocket.end())
        upstream.on("error", () => clientSocket.destroy())
        clientSocket.on("data", (chunk) => upstream.write(chunk))
        clientSocket.on("end", () => upstream.end())
        clientSocket.on("error", () => upstream.destroy())
      })
      .catch(() => {
        try {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n")
        } catch {
          /* ignore */
        }
        clientSocket.destroy()
      })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  if (!port) {
    server.close()
    throw new Error("本地代理桥接启动失败：未获得端口")
  }
  return {
    port,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function findChromium(): string | null {
  for (const candidate of CHROMIUM_CANDIDATES) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* ignore */
    }
  }
  return null
}

/** 简易 CDP 客户端（Runtime.evaluate + 页面导航）。 */
class CdpSession {
  private ws: WebSocket | null = null
  private nextId = 1
  private pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >()

  async connect(wsUrl: string): Promise<void> {
    this.ws = new WebSocket(wsUrl)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket 连接超时")), 10_000)
      this.ws!.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      })
      this.ws!.addEventListener("error", (event) => {
        clearTimeout(timer)
        reject(new Error(`CDP WebSocket 错误：${String((event as any)?.message ?? "unknown")}`))
      })
    })
    this.ws.addEventListener("message", (event) => {
      let message: any
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (typeof message?.id !== "number") return
      const waiter = this.pending.get(message.id)
      if (!waiter) return
      this.pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.error) waiter.reject(new Error(String(message.error.message ?? message.error)))
      else waiter.resolve(message.result)
    })
  }

  send(method: string, params: Record<string, any> = {}, timeoutMs = 30_000): Promise<any> {
    if (!this.ws) return Promise.reject(new Error("CDP 未连接"))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 调用超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws!.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression: string, timeoutMs = 30_000): Promise<any> {
    const result = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs,
    )
    if (result?.exceptionDetails) {
      throw new Error(`页面脚本异常：${String(result.exceptionDetails.text ?? result.exceptionDetails)}`)
    }
    return result?.result?.value
  }

  close(): void {
    try {
      this.ws?.close()
    } catch {
      /* ignore */
    }
  }
}

/** 等待调试端口就绪并返回首个 page 的 WebSocket URL。 */
async function waitForDebugTarget(port: number, timeoutMs: number, signal: AbortSignal): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error("补号已取消")
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (response.ok) {
        const list: any = await response.json()
        const page = Array.isArray(list)
          ? list.find((item) => item?.type === "page" && typeof item?.webSocketDebuggerUrl === "string")
          : null
        if (page) return page.webSocketDebuggerUrl
      }
    } catch {
      /* 端口尚未就绪 */
    }
    await sleepDefault(250)
  }
  throw new Error("chromium 调试端口未就绪")
}

/** 选一个未被占用的 X display 编号（避开已存在的 /tmp/.X11-unix/X<n>）。 */
async function pickFreeDisplayNumber(): Promise<number> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const num = 90 + Math.floor(Math.random() * 30)
    if (!existsSync(`/tmp/.X11-unix/X${num}`)) return num
  }
  return 90 + Math.floor(Math.random() * 30)
}

/** 默认执行器：启动 headful chromium（经本地代理桥接）驱动页面自动接码脚本。 */
export const defaultReplenishExecutor: ReplenishExecutor = async (ctx) => {
  const chromium = findChromium()
  if (!chromium) return { ok: false, error: "未找到 chromium 可执行文件（自动补号需要浏览器环境）" }
  const bridge = await startProxyBridge(ctx.proxyUrl)
  const profileDir = mkdtempSync(join(tmpdir(), "c2a-raccoon-replenish-"))
  const debugPort = await pickFreePort()
  const display = process.env.DISPLAY ?? ""
  let xvfb: ChildProcess | null = null
  let xvfbDisplay: string | null = null
  if (!display) {
    const candidate = await pickFreeDisplayNumber()
    xvfbDisplay = `:${candidate}`
    xvfb = spawn("/usr/bin/Xvfb", [xvfbDisplay, "-screen", "0", "1280x900x24", "-nolisten", "tcp"], {
      stdio: "ignore",
    })
    const socketPath = `/tmp/.X11-unix/X${candidate}`
    for (let i = 0; i < 40; i += 1) {
      if (existsSync(socketPath)) break
      await sleepDefault(100)
    }
    if (!existsSync(socketPath)) {
      try {
        xvfb.kill("SIGKILL")
      } catch {
        /* ignore */
      }
      return { ok: false, error: "Xvfb 虚拟屏启动失败（无法为自动补号创建显示环境）" }
    }
  }
  const env = { ...process.env, ...(xvfbDisplay ? { DISPLAY: xvfbDisplay } : {}) }
  const originUrl = new URL(ctx.localOrigin)
  const originPort = originUrl.port || (originUrl.protocol === "https:" ? "443" : "80")
  const args = [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--window-size=1280,900",
    `--proxy-server=http://127.0.0.1:${bridge.port}`,
    "--proxy-bypass-list=127.0.0.1;localhost",
    `--explicitly-allowed-ports=${originPort}`,
    "about:blank",
  ]
  const child = spawn(chromium, args, { stdio: ["ignore", "ignore", "pipe"], env })
  let chromiumStderr = ""
  let chromiumExit: string | null = null
  child.stderr?.on("data", (chunk: Buffer) => {
    if (chromiumStderr.length < 4000) chromiumStderr += chunk.toString("utf8")
  })
  child.once("exit", (code, signal) => {
    chromiumExit = `code=${code ?? "null"} signal=${signal ?? "null"}`
  })
  let session: CdpSession | null = null
  try {
    const wsUrl = await waitForDebugTarget(debugPort, BROWSER_READY_TIMEOUT_MS, ctx.signal).catch((error) => {
      const detail = [chromiumExit, chromiumStderr.trim().slice(-500)].filter(Boolean).join("；")
      throw new Error(`chromium 调试端口未就绪${detail ? `（${detail}）` : ""}：${errorMessage(error)}`)
    })
    session = new CdpSession()
    await session.connect(wsUrl)
    await session.send("Page.enable")
    await session.send("Runtime.enable")
    await session.send("Network.enable")
    // 通知注入脚本：本次由宿主用 CDP 真实鼠标点击「获取验证码」（synthetic click 无法通过阿里云验证）
    await session.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.__c2aAutoRegisterExternalClick = true;",
    })

    // 1) 先登录管理端以获取会话 Cookie（relay 页与自动接码 API 都需要管理员鉴权）
    const origin = ctx.localOrigin
    await session.send("Page.navigate", { url: `${origin}/admin/login` })
    await sleepDefault(1000)
    if (ctx.adminCookie) {
      await session.send("Network.setCookie", {
        name: ctx.adminCookie.name,
        value: ctx.adminCookie.value,
        domain: new URL(origin).hostname,
        path: "/",
        httpOnly: true,
      })
    }
    // 2) 打开上游本地登录页的 relay 版本（注入脚本会自动完成自动接码）
    const relayUrl = ctx.loginUrl.replace(/^http:\/\/127\.0\.0\.1:(\d+)/, `${origin}/relay/$1`)
    await session.send("Page.navigate", { url: relayUrl })
    ctx.onPhase("login-page")
    // 3) 轮询页面状态条，直到成功或失败/超时
    const deadline = Date.now() + REPLENISH_TIMEOUT_MS
    let lastPhase = ""
    let outcome: "ok" | "failed" | null = null
    let lastClickSeq = 0
    while (Date.now() < deadline) {
      if (ctx.signal.aborted) throw new Error("补号已取消")
      const state = (await session
        .evaluate(
          `(function(){
          var banner = document.getElementById('c2a-auto-register-banner');
          var sms = document.getElementById('smsStatus');
          var btn = document.getElementById('sendCode');
          var rect = btn ? btn.getBoundingClientRect() : null;
          return JSON.stringify({
            banner: banner ? (banner.textContent || '') : '',
            sms: sms ? (sms.textContent || '') : '',
            href: location.href,
            clickSeq: window.__c2aAutoRegisterClickSeq || 0,
            btn: rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, disabled: !!btn.disabled } : null
          });
        })()`,
        )
        .catch(() => null)) as string | null
      if (state) {
        let parsed: any = null
        try {
          parsed = JSON.parse(state)
        } catch {
          parsed = null
        }
        const text = `${parsed?.banner ?? ""} || ${parsed?.sms ?? ""}`
        if (text !== lastPhase) {
          lastPhase = text
          ctx.onPhase(text)
        }
        if (/登录成功|账号已保存/.test(text)) {
          outcome = "ok"
          break
        }
        if (/失败|超时|校验失败/.test(text)) {
          outcome = "failed"
          break
        }
        // 手机号填好后，用 CDP 发送真实鼠标点击「获取验证码」触发阿里云验证码；
        // 每次脚本开始新一轮发码都会递增 clickSeq（天级流控换号重试时需重新点击）。
        const clickSeq = Number(parsed?.clickSeq || 0)
        if (
          clickSeq > lastClickSeq &&
          /正在填写并发送验证码/.test(text) &&
          parsed?.btn &&
          parsed.btn.disabled === false
        ) {
          lastClickSeq = clickSeq
          await sleepDefault(600)
          await session.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: parsed.btn.x,
            y: parsed.btn.y,
          })
          await session.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: parsed.btn.x,
            y: parsed.btn.y,
            button: "left",
            clickCount: 1,
          })
          await session.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: parsed.btn.x,
            y: parsed.btn.y,
            button: "left",
            clickCount: 1,
          })
        }
      }
      await sleepDefault(1000)
    }
    if (outcome === "ok") return { ok: true }
    if (outcome === "failed") return { ok: false, error: `页面自动接码失败：${lastPhase}` }
    return { ok: false, error: "等待自动接码完成超时" }
  } finally {
    try {
      session?.close()
    } catch {
      /* ignore */
    }
    try {
      child.kill("SIGKILL")
    } catch {
      /* ignore */
    }
    try {
      if (xvfb) xvfb.kill("SIGKILL")
    } catch {
      /* ignore */
    }
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    await bridge.close().catch(() => undefined)
  }
}

export function createRaccoonReplenishService(options: RaccoonReplenishServiceOptions): RaccoonReplenishService {
  const logger = options.logger
  const callbacks = options.callbacks
  const executor = options.executor ?? defaultReplenishExecutor
  const settingsFile = join(options.home, SETTINGS_FILE)
  let settings: ReplenishSettings = { ...DEFAULT_SETTINGS }
  let status: ReplenishStatus = {
    enabled: false,
    minAccounts: DEFAULT_SETTINGS.minAccounts,
    running: false,
    phase: "idle",
    message: "",
    lastRunAt: null,
    lastResult: null,
    lastError: null,
    attempt: 0,
    maxAttempts: DEFAULT_SETTINGS.maxAttempts,
  }
  let timer: NodeJS.Timeout | null = null
  let currentAbort: AbortController | null = null
  let runPromise: Promise<{ ok: boolean; accountId?: string; error?: string }> | null = null

  async function load(): Promise<void> {
    const { readJson } = await import("../../core/fs-store.ts")
    const raw = await readJson(settingsFile)
    if (raw && typeof raw === "object") {
      settings = {
        enabled: raw.enabled === true,
        minAccounts:
          Number.isInteger(raw.minAccounts) && raw.minAccounts >= 0 ? raw.minAccounts : DEFAULT_SETTINGS.minAccounts,
        maxAttempts:
          Number.isInteger(raw.maxAttempts) && raw.maxAttempts >= 1 && raw.maxAttempts <= 10
            ? raw.maxAttempts
            : DEFAULT_SETTINGS.maxAttempts,
      }
    }
    status.enabled = settings.enabled
    status.minAccounts = settings.minAccounts
    if (options.autoTimer !== false) {
      timer = setInterval(() => {
        void checkAndTrigger().catch((error) =>
          logger?.warn?.(`[raccoon-replenish] 自动检查失败：${errorMessage(error)}`),
        )
      }, options.checkIntervalMs ?? AUTO_CHECK_INTERVAL_MS)
      timer.unref?.()
    }
  }

  function getSettings(): ReplenishSettings {
    return { ...settings }
  }

  function getStatus(): ReplenishStatus {
    return { ...status }
  }

  async function persist(): Promise<void> {
    const { writeJsonAtomic } = await import("../../core/fs-store.ts")
    await writeJsonAtomic(settingsFile, settings)
  }

  async function updateSettings(patch: Partial<ReplenishSettings>): Promise<ReplenishSettings> {
    if (typeof patch.enabled === "boolean") settings.enabled = patch.enabled
    if (patch.minAccounts !== undefined) {
      const n = Number(patch.minAccounts)
      if (Number.isInteger(n) && n >= 0 && n <= 1000) settings.minAccounts = n
    }
    if (patch.maxAttempts !== undefined) {
      const n = Number(patch.maxAttempts)
      if (Number.isInteger(n) && n >= 1 && n <= 10) settings.maxAttempts = n
    }
    status.enabled = settings.enabled
    status.minAccounts = settings.minAccounts
    await persist()
    return getSettings()
  }

  function setPhase(message: string, phase = status.phase): void {
    status.phase = phase
    status.message = message
  }

  async function runOnce(proxyIdOverride?: string): Promise<{ ok: boolean; accountId?: string; error?: string }> {
    if (!callbacks.isAutoRegisterReady()) {
      return { ok: false, error: "飞狐接码未启用或未配置" }
    }
    const proxyId = proxyIdOverride ?? (await callbacks.pickProxy())
    if (!proxyId) return { ok: false, error: "没有可用代理（请先在 Raccoon 代理池启用至少一个健康代理）" }
    const proxies = await callbacks.listProxies()
    const proxy = proxies.find((p) => p.id === proxyId)
    if (!proxy || !proxy.enabled) return { ok: false, error: `指定代理不可用：${proxyId}` }
    const cookie = await callbacks.adminSessionCookie()
    if (!cookie) return { ok: false, error: "无法获取管理端会话 Cookie（自动补号需要管理员会话）" }

    let created: { accountId: string; loginUrl: string } | null = null
    currentAbort = new AbortController()
    try {
      created = await callbacks.createAccount(proxy.id)
      setPhase("已创建占位账号，正在打开登录页…", "running")
      const result = await executor({
        loginUrl: created.loginUrl,
        accountId: created.accountId,
        proxyId: proxy.id,
        proxyUrl: proxy.url,
        localOrigin: callbacks.localOrigin(),
        adminCookie: cookie,
        signal: currentAbort.signal,
        onPhase: (phase) => setPhase(phase),
      })
      if (!result.ok) {
        await callbacks.deleteAccount(created.accountId).catch(() => undefined)
        return { ok: false, error: result.error ?? "补号失败" }
      }
      const count = await callbacks.countEnabledAccounts().catch(() => -1)
      return { ok: true, accountId: created.accountId, ...(count >= 0 ? {} : {}) }
    } catch (error) {
      if (created) await callbacks.deleteAccount(created.accountId).catch(() => undefined)
      return { ok: false, error: errorMessage(error) }
    } finally {
      currentAbort = null
    }
  }

  async function runWithRetry(proxyId?: string): Promise<{ ok: boolean; accountId?: string; error?: string }> {
    let lastError = ""
    for (let attempt = 1; attempt <= settings.maxAttempts; attempt += 1) {
      status.attempt = attempt
      status.maxAttempts = settings.maxAttempts
      setPhase(`第 ${attempt}/${settings.maxAttempts} 次尝试`, "running")
      const result = await runOnce(proxyId)
      if (result.ok) {
        status.lastResult = "ok"
        status.lastError = null
        status.lastRunAt = Date.now()
        setPhase(`补号成功（账号 ${result.accountId ?? ""}）`, "ok")
        logger?.info?.(`[raccoon-replenish] 后台补号成功：${result.accountId ?? ""}（第 ${attempt} 次）`)
        return result
      }
      lastError = result.error ?? "未知错误"
      logger?.warn?.(`[raccoon-replenish] 第 ${attempt}/${settings.maxAttempts} 次补号失败：${lastError}`)
    }
    status.lastResult = "failed"
    status.lastError = lastError
    status.lastRunAt = Date.now()
    setPhase(`补号失败：${lastError}`, "failed")
    return { ok: false, error: lastError }
  }

  async function trigger(reason = "manual"): Promise<{ started: boolean; reason?: string; accountId?: string }> {
    if (runPromise) return { started: false, reason: "已有补号任务在进行中" }
    if (!callbacks.isAutoRegisterReady()) return { started: false, reason: "飞狐接码未启用或未配置" }
    status.running = true
    status.lastRunAt = null
    status.lastResult = null
    status.lastError = null
    status.attempt = 0
    setPhase(`开始补号（${reason}）`, "running")
    logger?.info?.(`[raccoon-replenish] 开始补号（${reason}）`)
    runPromise = runWithRetry()
      .catch((error) => {
        const message = errorMessage(error)
        status.lastResult = "failed"
        status.lastError = message
        status.lastRunAt = Date.now()
        setPhase(`补号失败：${message}`, "failed")
        return { ok: false, error: message }
      })
      .finally(() => {
        status.running = false
        runPromise = null
      })
    void runPromise
    return { started: true }
  }

  async function checkAndTrigger(): Promise<void> {
    if (!settings.enabled || settings.minAccounts <= 0) return
    if (runPromise) return
    if (!callbacks.isAutoRegisterReady()) return
    const count = await callbacks.countEnabledAccounts().catch(() => -1)
    if (count < 0) return
    if (count >= settings.minAccounts) return
    logger?.info?.(`[raccoon-replenish] 当前启用账号 ${count} 个 < 目标 ${settings.minAccounts} 个，触发自动补号`)
    await trigger(`auto:${count}<${settings.minAccounts}`)
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    currentAbort?.abort()
  }

  return {
    load,
    getSettings,
    getStatus,
    updateSettings,
    trigger,
    checkAndTrigger,
    stop,
    runOnceForTest: (proxyId?: string) => runOnce(proxyId),
  }
}
