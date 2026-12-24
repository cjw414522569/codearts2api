/**
 * 飞狐接码平台客户端（Raccoon 商汤自动注册用）。
 *
 * 接口约定（飞狐文档）：
 * - 统一返回 `{ code: 200, msg: "OK", data: ... }`；
 * - `login?user&pass` 换取 `token`（一直有效，内存缓存；失效时自动重登）；
 * - `getPhone?token&pid` 取号 → `{ phone, order_id }`；
 * - `getMessage?token&order_id` 轮询短信（**间隔 ≥ 10 秒**，由本服务节流）；
 * - `cancelRecv?token&order_id` 释放号码；
 * - 多备用地址：连接失败时自动切换，**请求已发出但等待超时的不要换地址重发**
 *   （服务器可能已经处理，例如已取到号，重发会重复取号）。
 */
import { join } from "node:path"

import { readJson, writeJsonAtomic } from "../../core/fs-store.ts"

export const FEIHU_DEFAULT_BASES = [
  "https://api.feihu2026.com/api/sms",
  "https://se.feihu2026.com/api/sms",
  "https://by.feihu2026.com/api/sms",
  "https://dx.feihu2026.com/api/sms",
  "https://lt.feihu2026.com/api/sms",
  "https://yd.feihu2026.com/api/sms",
  "https://hk.feihu2026.xyz/api/sms",
]

/** 飞狐「办公小浣熊」项目 ID（实测 projectList：11825 办公小浣熊 / 10499 商汤科技）。 */
export const FEIHU_DEFAULT_RACCOON_PID = 11825

const CONFIG_FILENAME = "raccoon-auto-register.json"
const REQUEST_TIMEOUT_MS = 20_000
const POLL_MIN_INTERVAL_MS = 10_000
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000

export interface FeihuSmsConfig {
  enabled: boolean
  user: string
  pass: string
  projectId: number
  bases: string[]
}

export interface FeihuPhoneOrder {
  phone: string
  orderId: string
  pid: number
  province?: string
  city?: string
  isp?: string
}

export interface FeihuMessageResult {
  status: number
  code: string
  message: string
  phone?: string
  smsReceivedAt?: string
  orderId: string
}

type Logger = {
  info?: (...args: any[]) => void
  warn?: (...args: any[]) => void
  error?: (...args: any[]) => void
}

export interface FeihuSmsServiceOptions {
  home: string
  logger?: Logger
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface FeihuSmsService {
  load(): Promise<void>
  getConfig(): FeihuSmsConfig
  getPublicConfig(): {
    enabled: boolean
    configured: boolean
    user: string
    pass: string
    projectId: number
    bases: string[]
  }
  updateSettings(patch: Partial<FeihuSmsConfig>): Promise<ReturnType<FeihuSmsService["getPublicConfig"]>>
  testConnection(): Promise<{ ok: boolean; balance?: number; maxNum?: number; availableNum?: number; error?: string }>
  startOrder(projectId?: number): Promise<FeihuPhoneOrder>
  pollMessage(orderId: string): Promise<FeihuMessageResult>
  releaseOrder(orderId: string): Promise<void>
}

function maskSecret(value: string): string {
  if (!value) return ""
  if (value.length <= 4) return "*".repeat(value.length)
  return `${value.slice(0, 2)}***${value.slice(-2)}`
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const name = (error as { name?: string }).name
  if (name === "TimeoutError" || name === "AbortError") return true
  const code = (error as { code?: string }).code
  return code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT"
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || String(error.cause ?? error.name)
  return String(error)
}

export function resolveFeihuEnvConfig(env: NodeJS.ProcessEnv = process.env): Partial<FeihuSmsConfig> {
  const out: Partial<FeihuSmsConfig> = {}
  const user = env.FEIHU_API_USER?.trim()
  const pass = env.FEIHU_API_PASS?.trim()
  const pid = env.FEIHU_SMS_PROJECT_ID?.trim()
  const base = env.FEIHU_SMS_BASE?.trim()
  if (user) out.user = user
  if (pass) out.pass = pass
  if (pid) {
    const n = Number.parseInt(pid, 10)
    if (Number.isInteger(n) && n > 0) out.projectId = n
  }
  if (base)
    out.bases = base
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  return out
}

function defaultConfig(env: NodeJS.ProcessEnv): FeihuSmsConfig {
  const fromEnv = resolveFeihuEnvConfig(env)
  return {
    enabled: true,
    user: "",
    pass: "",
    projectId: FEIHU_DEFAULT_RACCOON_PID,
    bases: FEIHU_DEFAULT_BASES.slice(),
    ...fromEnv,
  }
}

export function createFeihuSmsService(options: FeihuSmsServiceOptions): FeihuSmsService {
  const env = options.env ?? process.env
  const logger = options.logger
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? (() => Date.now())
  const file = join(options.home, CONFIG_FILENAME)
  let config: FeihuSmsConfig = defaultConfig(env)
  let token: string | null = null
  let tokenAt = 0
  let loginInflight: Promise<string> | null = null
  let writeChain = Promise.resolve()
  const pollState = new Map<string, { lastAt: number; lastResult: FeihuMessageResult }>()

  async function load(): Promise<void> {
    const raw = await readJson(file)
    const envPatch = resolveFeihuEnvConfig(env)
    if (raw && typeof raw === "object") {
      config = {
        ...config,
        ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
        ...(typeof raw.user === "string" && raw.user.trim() ? { user: raw.user.trim() } : {}),
        ...(typeof raw.pass === "string" && raw.pass.trim() ? { pass: raw.pass.trim() } : {}),
        ...(Number.isInteger(raw.projectId) && raw.projectId > 0 ? { projectId: raw.projectId } : {}),
        ...(Array.isArray(raw.bases) && raw.bases.length > 0
          ? { bases: raw.bases.filter((b: any) => typeof b === "string" && b.trim()).map((b: string) => b.trim()) }
          : {}),
      }
    }
    // 环境变量优先级最高，便于容器部署时覆盖（不写回文件）。
    config = { ...config, ...envPatch }
  }

  async function save(): Promise<void> {
    const snapshot: FeihuSmsConfig = {
      enabled: config.enabled,
      user: config.user,
      pass: config.pass,
      projectId: config.projectId,
      bases: config.bases,
    }
    writeChain = writeChain.then(() => writeJsonAtomic(file, snapshot))
    await writeChain
  }

  function isConfigured(): boolean {
    return config.user.trim() !== "" && config.pass.trim() !== ""
  }

  function getConfig(): FeihuSmsConfig {
    return { ...config, bases: config.bases.slice() }
  }

  function getPublicConfig() {
    return {
      enabled: config.enabled,
      configured: isConfigured(),
      user: config.user ? maskSecret(config.user) : "",
      pass: config.pass ? maskSecret(config.pass) : "",
      projectId: config.projectId,
      bases: config.bases.slice(),
    }
  }

  async function updateSettings(
    patch: Partial<FeihuSmsConfig>,
  ): Promise<ReturnType<FeihuSmsService["getPublicConfig"]>> {
    if (typeof patch.enabled === "boolean") config.enabled = patch.enabled
    if (typeof patch.user === "string" && patch.user.trim() !== "") config.user = patch.user.trim()
    if (typeof patch.pass === "string" && patch.pass.trim() !== "") config.pass = patch.pass.trim()
    if (patch.projectId !== undefined) {
      const n = Number(patch.projectId)
      if (Number.isInteger(n) && n > 0) config.projectId = n
    }
    if (Array.isArray(patch.bases) && patch.bases.length > 0) {
      const bases = patch.bases.filter((b) => typeof b === "string" && b.trim() !== "").map((b) => b.trim())
      if (bases.length > 0) config.bases = bases
    }
    token = null
    tokenAt = 0
    await save()
    return getPublicConfig()
  }

  /** 单地址请求（GET），返回 { ok, status, json }。超时抛 TimeoutError（不切换地址重试）。 */
  async function requestAt(base: string, path: string, query: Record<string, string>): Promise<any> {
    const url = new URL(`${base.replace(/\/$/, "")}${path}`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    const response = await fetchImpl(url.href, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    let parsed: any
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`飞狐接口响应不是 JSON（HTTP ${response.status}）`)
    }
    if (!parsed || typeof parsed !== "object") {
      throw new Error(`飞狐接口响应格式异常（HTTP ${response.status}）`)
    }
    return parsed
  }

  /** 按配置顺序尝试各备用地址；超时不重发切换，其他连接错误才切换。 */
  async function requestWithFallback(
    path: string,
    query: Record<string, string>,
    accept?: (json: any) => boolean,
  ): Promise<{ json: any; base: string }> {
    const bases = config.bases.length > 0 ? config.bases : FEIHU_DEFAULT_BASES
    let lastError: unknown
    for (const base of bases) {
      try {
        const json = await requestAt(base, path, query)
        if (accept && !accept(json)) {
          return { json, base }
        }
        return { json, base }
      } catch (error) {
        lastError = error
        if (isTimeoutError(error)) {
          // 文档明确：请求已发出但等待超时的不要换地址重发，直接抛出。
          throw error
        }
        logger?.warn?.(`[raccoon-auto-register] 飞狐地址 ${base} 请求失败：${errorMessage(error)}，尝试下一个`)
      }
    }
    throw lastError instanceof Error ? lastError : new Error("飞狐所有地址均不可用")
  }

  async function login(): Promise<string> {
    if (!isConfigured()) throw new Error("飞狐 API 账号或密钥未配置")
    if (token && now() - tokenAt < TOKEN_TTL_MS) return token
    if (loginInflight) return loginInflight
    loginInflight = (async () => {
      const { json } = await requestWithFallback("/login", { user: config.user, pass: config.pass })
      if (json?.code !== 200 || typeof json?.data?.token !== "string" || !json.data.token) {
        throw new Error(`飞狐登录失败：${json?.msg ?? `code=${json?.code}`}`)
      }
      token = json.data.token
      tokenAt = now()
      return token
    })()
    try {
      return await loginInflight
    } finally {
      loginInflight = null
    }
  }

  /** 带 token 的请求：token 失效（code 401/100002 等）时重新登录一次。 */
  async function authedRequest(path: string, query: Record<string, string>): Promise<{ json: any; base: string }> {
    let current = await login()
    const run = async (tk: string) => requestWithFallback(path, { token: tk, ...query })
    let result = await run(current)
    const code = Number(result.json?.code)
    const authInvalid = code === 401 || code === 403 || /token/i.test(String(result.json?.msg ?? ""))
    if (authInvalid) {
      token = null
      tokenAt = 0
      current = await login()
      result = await run(current)
    }
    return result
  }

  async function testConnection() {
    try {
      if (!isConfigured()) return { ok: false, error: "飞狐 API 账号或密钥未配置" }
      const { json } = await authedRequest("/userInfo", {})
      if (Number(json?.code) !== 200) {
        return { ok: false, error: `飞狐查询账户失败：${json?.msg ?? `code=${json?.code}`}` }
      }
      return {
        ok: true,
        balance: Number(json?.data?.money) || 0,
        maxNum: Number(json?.data?.max_num) || 0,
        availableNum: Number(json?.data?.available_num) || 0,
      }
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
  }

  async function startOrder(projectId?: number): Promise<FeihuPhoneOrder> {
    if (!isConfigured()) throw new Error("飞狐 API 账号或密钥未配置")
    const pid = Number.isInteger(projectId) && (projectId as number) > 0 ? (projectId as number) : config.projectId
    const { json } = await authedRequest("/getPhone", { pid: String(pid) })
    if (Number(json?.code) !== 200 || !json?.data?.phone || !json?.data?.order_id) {
      throw new Error(`飞狐取号失败：${json?.msg ?? `code=${json?.code}`}`)
    }
    return {
      phone: String(json.data.phone),
      orderId: String(json.data.order_id),
      pid,
      ...(typeof json.data.province === "string" ? { province: json.data.province } : {}),
      ...(typeof json.data.city === "string" ? { city: json.data.city } : {}),
      ...(typeof json.data.isp === "string" ? { isp: json.data.isp } : {}),
    }
  }

  async function pollMessage(orderId: string): Promise<FeihuMessageResult> {
    if (!orderId) throw new Error("缺少订单号")
    const ts = now()
    const cached = pollState.get(orderId)
    if (cached && ts - cached.lastAt < POLL_MIN_INTERVAL_MS) {
      return cached.lastResult
    }
    const { json } = await authedRequest("/getMessage", { order_id: orderId })
    if (Number(json?.code) !== 200 || !json?.data) {
      throw new Error(`飞狐查询短信失败：${json?.msg ?? `code=${json?.code}`}`)
    }
    const data = json.data
    const result: FeihuMessageResult = {
      status: Number(data.status) || 0,
      code: typeof data.code === "string" ? data.code : "",
      message: typeof data.message === "string" ? data.message : "",
      phone: typeof data.phone === "string" ? data.phone : undefined,
      smsReceivedAt: typeof data.sms_received_at === "string" ? data.sms_received_at : undefined,
      orderId,
    }
    pollState.set(orderId, { lastAt: ts, lastResult: result })
    return result
  }

  async function releaseOrder(orderId: string): Promise<void> {
    if (!orderId) return
    try {
      await authedRequest("/cancelRecv", { order_id: orderId })
    } catch (error) {
      logger?.warn?.(`[raccoon-auto-register] 释放飞狐号码失败（${orderId}）：${errorMessage(error)}`)
    } finally {
      pollState.delete(orderId)
    }
  }

  return {
    load,
    getConfig,
    getPublicConfig,
    updateSettings,
    testConnection,
    startOrder,
    pollMessage,
    releaseOrder,
  }
}
