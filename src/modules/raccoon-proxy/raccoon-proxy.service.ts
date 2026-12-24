/**
 * Raccoon (商汤) 代理池服务：
 * - 管理多代理配置、持久化（<home>/raccoon-proxy-pool.json，权限 0600）；
 * - 支持三种策略：按账号均衡（每个 IP 自动均衡账号）、按请求轮询、按请求随机；
 * - 支持为单个账号单独绑定 1 个或多个指定 IP；
 * - 支持「IP 不可用时自动均衡到其他可用 IP」开关（rebalanceOnFailure）；
 * - 仅拦截发往 xiaohuanxiong.com 的请求，不影响任何其他渠道。
 */

import { randomUUID } from "node:crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import { join } from "node:path"

import { readJson, writeJsonAtomic } from "../../core/fs-store.ts"
import { extractBearerToken } from "../auto-disable/auto-disable-502.service.ts"
import {
  fetchViaProxy,
  maskProxyUrl,
  parseProxyUrl,
  type FetchInput,
  type ParsedProxyUrl,
  type ProxyTransportOptions,
} from "./proxy-transport.ts"
import {
  createResinSync,
  MAX_RESIN_SLOTS,
  ResinError,
  resinProxyUrl,
  type ResinState,
  type ResinStatus,
} from "./resin-sync.ts"
import { createRaccoonBalanceThrottle, isRaccoonBalanceRequest } from "./raccoon-balance-throttle.ts"

export type ProxyStrategy = "account-balanced" | "round-robin" | "random"

/** 仅故障停用时存在。恢复进度与临时冷却分开，避免重置健康计数改变停用意图。 */
export interface ProxyRecovery {
  readonly reason: string
  readonly lastCheckAt: number
  readonly successes: number
  /** 单条代理的恢复间隔，未设置时沿用代理池全局设置。 */
  readonly intervalMs?: number
  /** 单条代理恢复所需的连续通过次数，未设置时为两次。 */
  readonly requiredSuccesses?: number
  readonly lastFailure?: string
}

export interface RaccoonProxyEntry {
  resinSlot?: number
  recovery?: ProxyRecovery
  id: string
  url: string
  name: string
  enabled: boolean
  createdAt: string
}

export interface RaccoonProxyPoolConfig {
  enabled: boolean
  strategy: ProxyStrategy
  fallbackDirect: boolean
  /** IP 停用或冷却不可用时，是否允许受影响账号自动均衡到其他健康 IP。 */
  rebalanceOnFailure: boolean
  cooldownMs: number
  autoRecoveryEnabled: boolean
  recoveryIntervalMs: number
  proxies: RaccoonProxyEntry[]
  /** 账号单独绑定的代理 ID 列表：accountId -> proxyId[]（空数组或未配置表示自动均衡）。 */
  accountBindings: Record<string, string[]>
}

export interface RaccoonProxyHealth {
  consecutiveFailures: number
  cooldownUntil: number
  successCount: number
  failureCount: number
  lastLatencyMs: number | null
  lastCheckedAt: string | null
  lastError: string | null
  lastSuccessAt: number
  /** 最近一次出口探测得到的公网 IP。只用于诊断，不作为 Raccoon 健康判据。 */
  egressIp: string | null
  /** 记录该 IP 下各账号最近的成功/失败状态；failures 用于限制「单账号偶发异常」的豁免次数。 */
  accountStates: Record<string, { ok: boolean; at: number; failures: number }>
}

export interface AssignedAccountRef {
  accountId: string
  nickname: string
  bound: boolean
  rebalanced: boolean
}

export interface RaccoonProxyView {
  resinSlot?: number
  recovery?: ProxyRecovery & { nextCheckAt: number | null }
  id: string
  url: string
  name: string
  enabled: boolean
  createdAt: string
  healthy: boolean
  cooldownLeftMs: number
  consecutiveFailures: number
  successCount: number
  failureCount: number
  lastLatencyMs: number | null
  lastCheckedAt: string | null
  lastError: string | null
  egressIp: string | null
  duplicateProxyIds: string[]
  assignedAccounts: AssignedAccountRef[]
}

export type AccountAssignmentMode = "bound" | "auto" | "rebalanced" | "direct" | "unavailable"

export interface RaccoonAccountBindingView {
  accountId: string
  nickname: string
  enabled: boolean
  boundProxyIds: string[]
  effectiveProxyId: string | null
  effectiveProxyLabel: string
  mode: AccountAssignmentMode
}

export interface RaccoonProxyPoolStatus {
  resin?: ResinStatus
  enabled: boolean
  strategy: ProxyStrategy
  fallbackDirect: boolean
  rebalanceOnFailure: boolean
  cooldownMs: number
  autoRecoveryEnabled: boolean
  recoveryIntervalMs: number
  summary: {
    total: number
    enabled: number
    healthy: number
  }
  proxies: RaccoonProxyView[]
  accounts: RaccoonAccountBindingView[]
}

interface RaccoonAccountRecord {
  id: string
  nickname: string
  enabled: boolean
  credentialRef?: string
}

const FILE_NAME = "raccoon-proxy-pool.json"
const DEFAULT_RECOVERY_INTERVAL_MS = 10 * 60_000
const MAX_ENTRY_RECOVERY_INTERVAL_MS = 7 * 24 * 60 * 60_000
const REQUIRED_RECOVERY_SUCCESSES = 2
const DEFAULT_COOLDOWN_MS = 60_000
const MIN_COOLDOWN_MS = 5_000
const MAX_COOLDOWN_MS = 3_600_000
const DEFAULT_PROBE_URL = "https://xiaohuanxiong.com/"
const DEFAULT_EGRESS_PROBE_URL = "https://api.ipify.org?format=json"
const PROBE_TIMEOUT_MS = 10_000
const MAX_FAILOVER_ATTEMPTS = 3
const TOKEN_CACHE_TTL_MS = 30_000
/** 「同 IP 其他账号近期成功」的有效窗口：只认最近 2 分钟，避免旧成功长期兜底一个坏 IP。 */
const ACCOUNT_HEALTH_WINDOW_MS = 2 * 60_000
/** 同一账号连续出现多少次传输异常后，判定为代理/链路级故障（不再享受单账号豁免）。 */
const MAX_ACCOUNT_TRANSIENT_FAILURES = 3
/** 明确属于代理/链路层的错误码：这些错误必须冷却 IP，不能拿其他账号的成功兜底。 */
const PROXY_LEVEL_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
])

type RaccoonFetchHandler = (
  input: FetchInput,
  init: RequestInit | undefined,
  baseFetch: typeof fetch,
) => Promise<Response>

export interface ProbeTrace {
  status?: number
  transportFailed?: boolean
}

type RaccoonRequestOverride =
  | { kind: "direct"; trace?: ProbeTrace }
  | { kind: "proxy"; proxyId: string; accountId?: string; trace?: ProbeTrace }

/**
 * 进程级 Raccoon fetch 钩子栈：支持多个宿主实例并发创建与任意顺序卸载，
 * 避免多实例或热重载时直接覆盖 globalThis.fetch 导致恢复错乱。
 */
const raccoonFetchHandlers: RaccoonFetchHandler[] = []
let savedOriginalFetch: typeof fetch | null = null
let installedDispatcherFetch: typeof fetch | null = null

function registerRaccoonFetchHandler(handler: RaccoonFetchHandler): () => void {
  if (raccoonFetchHandlers.length === 0) {
    savedOriginalFetch = globalThis.fetch
    const base = savedOriginalFetch
    const dispatcher: typeof fetch = (input: FetchInput, init?: RequestInit) => {
      const current = raccoonFetchHandlers[raccoonFetchHandlers.length - 1]
      if (!current || !isRaccoonUrl(input)) {
        return base(input, init)
      }
      return current(input, init, base)
    }
    installedDispatcherFetch = dispatcher
    globalThis.fetch = dispatcher
  }
  raccoonFetchHandlers.push(handler)

  let removed = false
  return () => {
    if (removed) return
    removed = true
    const idx = raccoonFetchHandlers.lastIndexOf(handler)
    if (idx !== -1) raccoonFetchHandlers.splice(idx, 1)
    if (raccoonFetchHandlers.length === 0 && savedOriginalFetch !== null) {
      if (globalThis.fetch === installedDispatcherFetch) {
        globalThis.fetch = savedOriginalFetch
      }
      savedOriginalFetch = null
      installedDispatcherFetch = null
    }
  }
}

/** 判断目标请求是否发往 Raccoon (商汤) 域名。 */
export function isRaccoonUrl(input: FetchInput): boolean {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (!raw) return false
    const parsed = new URL(raw)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase()
    return host === "xiaohuanxiong.com" || host.endsWith(".xiaohuanxiong.com")
  } catch {
    return false
  }
}

function defaultConfig(): RaccoonProxyPoolConfig {
  return {
    enabled: false,
    strategy: "account-balanced",
    fallbackDirect: true,
    rebalanceOnFailure: true,
    cooldownMs: DEFAULT_COOLDOWN_MS,
    autoRecoveryEnabled: true,
    recoveryIntervalMs: DEFAULT_RECOVERY_INTERVAL_MS,
    proxies: [],
    accountBindings: {},
  }
}

function defaultHealth(): RaccoonProxyHealth {
  return {
    consecutiveFailures: 0,
    cooldownUntil: 0,
    successCount: 0,
    failureCount: 0,
    lastLatencyMs: null,
    lastCheckedAt: null,
    lastError: null,
    lastSuccessAt: 0,
    egressIp: null,
    accountStates: {},
  }
}

function normalizeStrategy(value: unknown): ProxyStrategy {
  if (value === "random") return "random"
  if (value === "round-robin") return "round-robin"
  return "account-balanced"
}

function normalizeCooldownMs(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(num)) return DEFAULT_COOLDOWN_MS
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(num)))
}

function recoveryInterval(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_RECOVERY_INTERVAL_MS
  return Math.max(1, Math.min(1440, Math.round(value / 60_000))) * 60_000
}

function entryRecoveryInterval(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (value < 1_000 || value > MAX_ENTRY_RECOVERY_INTERVAL_MS) return undefined
  return Math.round(value)
}

function isAbortError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true
  if (error instanceof Error && error.name === "AbortError") return true
  return false
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseEgressIp(body: string): string | null {
  try {
    const parsed = JSON.parse(body)
    const value = parsed && typeof parsed === "object" ? (parsed.ip ?? parsed.data?.ip) : undefined
    if (typeof value === "string" && value.trim()) return value.trim()
  } catch {
    /* 兼容纯文本出口探测响应。 */
  }
  const match = body.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[0-9a-f:]{2,}\b/i)
  return match?.[0] ?? null
}

/** 判断一个传输层异常是否明确来自代理/链路，而不是某个账号的上游偶发抖动。 */
function isProxyLevelError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === "string" && PROXY_LEVEL_ERROR_CODES.has(code)) return true
  return /代理连接超时|等待代理响应头超时|TLS 握手超时|SOCKS5|HTTP 代理 CONNECT|代理认证失败/.test(errorMessage(error))
}

function proxyLabelOf(entry: RaccoonProxyEntry): string {
  const masked = maskProxyUrl(entry.url)
  return entry.name ? `${entry.name} (${masked})` : masked
}

export interface RaccoonProxyPoolOptions {
  home: string
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
  probeUrl?: string
  /** 出口 IP 探测地址。传 null 可关闭出口探测，默认生产实例启用，测试替身默认关闭。 */
  egressProbeUrl?: string | null
  now?: () => number
  /** Raccoon 余额端点 HTTP 级缓存时长（默认 10 分钟，跟随 CODEARTS2API_CREDITS_CACHE_TTL_MS）。 */
  balanceThrottleTtlMs?: number
  resolveCredential?: (ref: string) => Promise<string | undefined>
  currentAccountId?: () => string | undefined
  listAccounts?: () => RaccoonAccountRecord[] | undefined
  onProxyUnavailable?: (accountId: string) => void
  onRaccoonAuthRejected?: (accessToken: string, status: 401 | 403) => void
  onRaccoonHttp502?: (info: { accessToken: string; url: string; accountId?: string }) => Promise<unknown> | unknown
  /** 实际对话或余额请求成功时清空连续 502 计数。 */
  onRaccoonSuccess?: (info: { accountId?: string; url: string }) => void
  transport?: (
    input: FetchInput,
    init: RequestInit | undefined,
    proxy: ParsedProxyUrl,
    options?: ProxyTransportOptions,
  ) => Promise<Response>
}

interface ProxyLinkTest {
  id: string
  ok: boolean
  status?: number
  latencyMs: number
  egressIp?: string
  error?: string
}

export interface RaccoonProxyPoolService {
  resin: ReturnType<typeof createResinSync>
  load(): Promise<void>
  getStatus(): RaccoonProxyPoolStatus
  getStatusAsync(): Promise<RaccoonProxyPoolStatus>
  updateSettings(patch: {
    enabled?: boolean
    strategy?: ProxyStrategy
    fallbackDirect?: boolean
    rebalanceOnFailure?: boolean
    cooldownMs?: number
    autoRecoveryEnabled?: boolean
    recoveryIntervalMs?: number
  }): Promise<RaccoonProxyPoolStatus>
  addProxy(input: { url: string; name?: string; enabled?: boolean }): Promise<{
    entry: RaccoonProxyView
    status: RaccoonProxyPoolStatus
  }>
  importProxies(text: string): Promise<{
    added: number
    skipped: number
    errors: string[]
    status: RaccoonProxyPoolStatus
  }>
  updateProxy(id: string, patch: { url?: string; name?: string; enabled?: boolean }): Promise<RaccoonProxyPoolStatus>
  deleteProxy(id: string): Promise<RaccoonProxyPoolStatus>
  setAccountBinding(accountId: string, proxyIds: string[]): Promise<RaccoonProxyPoolStatus>
  resetHealth(id?: string): RaccoonProxyPoolStatus
  runForAccount<T>(accountId: string, fn: () => Promise<T>, trace?: ProbeTrace): Promise<T>
  forgetAccount(accountId: string): Promise<void>
  reconcileAccounts(accounts: RaccoonAccountRecord[]): Promise<void>
  runDirect<T>(fn: () => Promise<T>, trace?: ProbeTrace): Promise<T>
  runWithProxy<T>(proxyId: string, accountId: string | undefined, fn: () => Promise<T>, trace?: ProbeTrace): Promise<T>
  disableForFailure(id: string, reason: string, intervalMs?: number, requiredSuccesses?: number): Promise<boolean>
  recoveryTarget(id: string): ProxyRecovery | undefined
  dueRecoveryIds(): string[]
  finishRecovery(id: string, target: ProxyRecovery, failure?: string): Promise<boolean>
  /** 返回代理及启用状态（含原始 URL，仅供宿主内部使用，不对外暴露）。 */
  listEnabledProxyUrls(): Array<{ id: string; url: string; enabled: boolean }>
  testProxy(id: string): Promise<ProxyLinkTest>
  testAllProxies(test?: (id: string, index: number) => Promise<ProxyLinkTest>): Promise<ProxyLinkTest[]>
  fetchWithPool(
    input: FetchInput,
    init: RequestInit | undefined,
    baseFetch: typeof fetch,
    accountIdHint?: string,
  ): Promise<Response>
  runWithBalanceBypass<T>(fn: () => Promise<T>): Promise<T>
  installGlobalFetchHook(): () => void
}

export function createRaccoonProxyPoolService(options: RaccoonProxyPoolOptions): RaccoonProxyPoolService {
  const file = join(options.home, FILE_NAME)
  const stateFile = join(options.home, "jet-hub", "state.json")
  const probeUrl = options.probeUrl ?? DEFAULT_PROBE_URL
  const egressProbeUrl =
    options.egressProbeUrl === undefined
      ? options.transport
        ? null
        : DEFAULT_EGRESS_PROBE_URL
      : options.egressProbeUrl
  const now = options.now ?? (() => Date.now())
  const transport = options.transport ?? fetchViaProxy
  const balanceThrottle = createRaccoonBalanceThrottle({ ttlMs: options.balanceThrottleTtlMs, now })

  let config: RaccoonProxyPoolConfig = defaultConfig()
  // 缩容的代理退出路由和后台探测，但保留 ID、停用状态及绑定，扩容时复用。
  let parked: RaccoonProxyEntry[] = []
  const resin = createResinSync(now, applyResin, save)
  const healthMap = new Map<string, RaccoonProxyHealth>()
  let cachedAccounts: RaccoonAccountRecord[] = []
  let tokenMapAt = 0
  let tokenGeneration = 0
  let tokenToAccountId = new Map<string, string>()
  let rrCursor = 0
  let writeChain = Promise.resolve()
  const requestOverride = new AsyncLocalStorage<RaccoonRequestOverride>()
  const accountScope = new AsyncLocalStorage<{ accountId: string; trace?: ProbeTrace }>()

  function runForAccount<T>(accountId: string, fn: () => Promise<T>, trace?: ProbeTrace): Promise<T> {
    return accountScope.run({ accountId, trace }, fn)
  }

  function runDirect<T>(fn: () => Promise<T>, trace?: ProbeTrace): Promise<T> {
    return requestOverride.run({ kind: "direct", trace }, fn)
  }

  async function runWithProxy<T>(
    proxyId: string,
    accountId: string | undefined,
    fn: () => Promise<T>,
    trace?: ProbeTrace,
  ): Promise<T> {
    if (!config.proxies.some((proxy) => proxy.id === proxyId)) throw new Error("未找到指定代理")
    return requestOverride.run({ kind: "proxy", proxyId, accountId, trace }, fn)
  }

  async function forgetAccount(accountId: string) {
    delete config.accountBindings[accountId]
    for (const health of healthMap.values()) delete health.accountStates[accountId]
    cachedAccounts = cachedAccounts.filter((a) => a.id !== accountId)
    tokenGeneration++
    tokenToAccountId.clear()
    tokenMapAt = 0
    balanceThrottle.clear()
    await save()
  }

  function healthOf(id: string): RaccoonProxyHealth {
    let h = healthMap.get(id)
    if (!h) {
      h = defaultHealth()
      healthMap.set(id, h)
    }
    return h
  }

  function isProxyHealthy(entry: RaccoonProxyEntry, ts: number): boolean {
    return entry.enabled && healthOf(entry.id).cooldownUntil <= ts
  }

  async function refreshAccountsFromDisk(): Promise<RaccoonAccountRecord[]> {
    const live = options.listAccounts?.()
    if (live) return (cachedAccounts = live)
    const state = await readJson(stateFile)
    const raw = state?.accounts
    const list: any[] = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : []
    cachedAccounts = list
      .filter((a) => a && a.provider === "raccoon" && typeof a.id === "string")
      .map((a) => ({
        id: String(a.id),
        nickname: typeof a.nickname === "string" && a.nickname.trim() ? a.nickname.trim() : String(a.id),
        enabled: a.enabled !== false,
        ...(typeof a.credentialRef === "string" ? { credentialRef: a.credentialRef } : {}),
      }))
    return cachedAccounts
  }

  async function resolveAccountIdByToken(accessToken: string): Promise<string | undefined> {
    if (!accessToken || !options.resolveCredential) return undefined
    const ts = now()
    if (ts - tokenMapAt < TOKEN_CACHE_TTL_MS && tokenToAccountId.has(accessToken)) {
      const hit = tokenToAccountId.get(accessToken)
      const live = options.listAccounts?.()
      if (!live || live.some((a) => a.enabled && a.id === hit)) return hit
    }
    const generation = tokenGeneration
    const accounts = await refreshAccountsFromDisk()
    const nextMap = new Map<string, string>()
    const ambiguous = new Set<string>()
    for (const acc of accounts) {
      if (!acc.enabled || !acc.credentialRef) continue
      try {
        const raw = await options.resolveCredential(acc.credentialRef)
        if (!raw) continue
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed.access_token === "string" && parsed.access_token) {
          if (nextMap.has(parsed.access_token)) ambiguous.add(parsed.access_token)
          nextMap.set(parsed.access_token, acc.id)
        }
      } catch {
        continue
      }
    }
    if (generation !== tokenGeneration) return undefined
    for (const token of ambiguous) nextMap.delete(token)
    tokenToAccountId = nextMap
    tokenMapAt = ts
    return nextMap.get(accessToken)
  }

  function allEntries() {
    return [...config.proxies, ...parked]
  }

  function applyResin(next: ResinState) {
    const current = new Set(config.proxies)
    const manual = config.proxies.filter((p) => !p.resinSlot)
    const manualUrls = new Set(manual.map((p) => new URL(p.url).href))
    const old = allEntries().filter((p) => p.resinSlot)
    const bySlot = new Map(old.map((p) => [p.resinSlot, p]))
    const active: RaccoonProxyEntry[] = []
    const inactive: RaccoonProxyEntry[] = []
    const count = next.enabled ? next.snapshot.routableNodeCount : 0
    const total = Math.max(count, ...old.map((p) => p.resinSlot!))
    const reset: string[] = []
    for (let slot = 1; slot <= total; slot++) {
      const url = resinProxyUrl(next, slot)
      if (manualUrls.has(new URL(url).href)) throw new ResinError("Resin 会话与手动代理重复，请调整会话前缀")
      const prev = bySlot.get(slot)
      let entry: RaccoonProxyEntry
      if (prev && prev.url === url) entry = prev
      else {
        if (prev) reset.push(prev.id)
        entry = {
          id: prev?.id ?? randomUUID(),
          url,
          name: `Resin · ${next.platform} #${slot}`,
          resinSlot: slot,
          enabled: prev?.enabled ?? true,
          createdAt: prev?.createdAt ?? new Date(now()).toISOString(),
          ...(prev?.recovery
            ? {
                recovery: {
                  reason: prev.recovery.reason,
                  lastCheckAt: now(),
                  successes: 0,
                  ...(prev.recovery.intervalMs ? { intervalMs: prev.recovery.intervalMs } : {}),
                  ...(prev.recovery.requiredSuccesses ? { requiredSuccesses: prev.recovery.requiredSuccesses } : {}),
                },
              }
            : {}),
        }
      }
      if (slot <= count) active.push(entry)
      else {
        // 丢弃已离开代理池的在途探测，避免复用上一次状态误恢复。
        if (current.has(entry)) {
          reset.push(entry.id)
          entry = {
            ...entry,
            ...(entry.recovery
              ? {
                  recovery: {
                    reason: entry.recovery.reason,
                    lastCheckAt: now(),
                    successes: 0,
                    ...(entry.recovery.intervalMs ? { intervalMs: entry.recovery.intervalMs } : {}),
                    ...(entry.recovery.requiredSuccesses
                      ? { requiredSuccesses: entry.recovery.requiredSuccesses }
                      : {}),
                  },
                }
              : {}),
          }
        }
        inactive.push(entry)
      }
    }
    for (const id of reset) healthMap.delete(id)
    parked = inactive
    // 原地保留已有条目的相对次序，避免每次同步改变手动代理的调度顺序。
    const remaining = new Map(active.map((p) => [p.id, p]))
    config.proxies = config.proxies
      .flatMap((p) => {
        if (!p.resinSlot) return [p]
        const entry = remaining.get(p.id)
        remaining.delete(p.id)
        return entry ? [entry] : []
      })
      .concat([...remaining.values()])
  }

  function sanitizeBindings(
    rawBindings: Record<string, string[]>,
    validProxyIds: Set<string>,
  ): Record<string, string[]> {
    const out: Record<string, string[]> = {}
    for (const [accountId, ids] of Object.entries(rawBindings)) {
      if (!accountId || !Array.isArray(ids)) continue
      const unique = [...new Set(ids.filter((id) => typeof id === "string" && validProxyIds.has(id)))]
      if (unique.length > 0) out[accountId] = unique
    }
    return out
  }

  function normalizeHealth(raw: unknown): RaccoonProxyHealth {
    const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
    const accountStates: RaccoonProxyHealth["accountStates"] = {}
    if (source.accountStates && typeof source.accountStates === "object") {
      for (const [accountId, value] of Object.entries(source.accountStates as Record<string, unknown>)) {
        if (!value || typeof value !== "object") continue
        const state = value as Record<string, unknown>
        accountStates[accountId] = {
          ok: state.ok === true,
          at: Number.isFinite(Number(state.at)) ? Number(state.at) : 0,
          failures: Number.isFinite(Number(state.failures)) ? Math.max(0, Number(state.failures)) : 0,
        }
      }
    }
    return {
      consecutiveFailures: Number.isFinite(Number(source.consecutiveFailures))
        ? Math.max(0, Number(source.consecutiveFailures))
        : 0,
      cooldownUntil: Number.isFinite(Number(source.cooldownUntil)) ? Math.max(0, Number(source.cooldownUntil)) : 0,
      successCount: Number.isFinite(Number(source.successCount)) ? Math.max(0, Number(source.successCount)) : 0,
      failureCount: Number.isFinite(Number(source.failureCount)) ? Math.max(0, Number(source.failureCount)) : 0,
      lastLatencyMs:
        source.lastLatencyMs === null || source.lastLatencyMs === undefined
          ? null
          : Number.isFinite(Number(source.lastLatencyMs))
            ? Math.max(0, Number(source.lastLatencyMs))
            : null,
      lastCheckedAt: typeof source.lastCheckedAt === "string" ? source.lastCheckedAt : null,
      lastError: typeof source.lastError === "string" ? source.lastError : null,
      lastSuccessAt: Number.isFinite(Number(source.lastSuccessAt)) ? Math.max(0, Number(source.lastSuccessAt)) : 0,
      egressIp: typeof source.egressIp === "string" && source.egressIp.trim() ? source.egressIp.trim() : null,
      accountStates,
    }
  }

  /**
   * 计算每个 Raccoon 账号当前的有效代理分配与每个代理的挂载账号列表。
   * 规则：
   * 1. 先处理单独绑定 IP 的账号：优先在绑定 IP 中选负载最轻的健康代理；若全部不可用，
   *    当 rebalanceOnFailure=true 时自动均衡到池内其他负载最轻的健康代理。
   * 2. 再处理未单独绑定的账号：在所有健康代理中按当前账号数最少（负载最轻）稳定分配，
   *    实现每个 IP 自动均衡账号。
   */
  function computeAssignments(ts: number): {
    accountViews: RaccoonAccountBindingView[]
    byAccountId: Map<
      string,
      { primary: RaccoonProxyEntry | null; candidates: RaccoonProxyEntry[]; mode: AccountAssignmentMode }
    >
    assignedByProxy: Map<string, AssignedAccountRef[]>
  } {
    const proxyById = new Map(config.proxies.map((p) => [p.id, p]))
    const knownIds = new Set(allEntries().map((p) => p.id))
    const healthyProxies = config.proxies.filter((p) => isProxyHealthy(p, ts))
    const enabledProxies = config.proxies.filter((p) => p.enabled)
    const loadCount = new Map<string, number>(config.proxies.map((p) => [p.id, 0]))
    const assignedByProxy = new Map<string, AssignedAccountRef[]>(config.proxies.map((p) => [p.id, []]))
    const byAccountId = new Map<
      string,
      { primary: RaccoonProxyEntry | null; candidates: RaccoonProxyEntry[]; mode: AccountAssignmentMode }
    >()

    const pickLightest = (pool: RaccoonProxyEntry[]): RaccoonProxyEntry | null => {
      if (pool.length === 0) return null
      let best = pool[0]
      let bestLoad = loadCount.get(best.id) ?? 0
      for (let i = 1; i < pool.length; i += 1) {
        const cand = pool[i]
        const candLoad = loadCount.get(cand.id) ?? 0
        if (candLoad < bestLoad) {
          best = cand
          bestLoad = candLoad
        }
      }
      return best
    }

    const sortByLoadAsc = (pool: RaccoonProxyEntry[]): RaccoonProxyEntry[] =>
      pool.slice().sort((a, b) => (loadCount.get(a.id) ?? 0) - (loadCount.get(b.id) ?? 0))

    // 绑定仅是配置，账号是否存在以实际账号池为准。
    const allAccounts = cachedAccounts

    const boundAccounts: RaccoonAccountRecord[] = []
    const autoAccounts: RaccoonAccountRecord[] = []
    for (const acc of allAccounts) {
      const boundIds = (config.accountBindings[acc.id] ?? []).filter((id) => knownIds.has(id))
      if (boundIds.length > 0) boundAccounts.push(acc)
      else autoAccounts.push(acc)
    }

    const viewMap = new Map<string, RaccoonAccountBindingView>()

    // 第一阶段：处理单独绑定了 IP 的账号
    for (const acc of boundAccounts) {
      const boundIds = (config.accountBindings[acc.id] ?? []).filter((id) => knownIds.has(id))
      if (!config.enabled) {
        byAccountId.set(acc.id, { primary: null, candidates: [], mode: "direct" })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: boundIds,
          effectiveProxyId: null,
          effectiveProxyLabel: "直连",
          mode: "direct",
        })
        continue
      }
      const boundEntries = boundIds.map((id) => proxyById.get(id)!).filter(Boolean)
      const healthyBound = boundEntries.filter((p) => isProxyHealthy(p, ts))

      if (healthyBound.length > 0) {
        const primary = pickLightest(healthyBound)!
        const othersHealthy = config.rebalanceOnFailure
          ? sortByLoadAsc(healthyProxies.filter((p) => !boundIds.includes(p.id)))
          : []
        const candidates = [primary, ...healthyBound.filter((p) => p.id !== primary.id), ...othersHealthy]
        if (acc.enabled) {
          loadCount.set(primary.id, (loadCount.get(primary.id) ?? 0) + 1)
          assignedByProxy.get(primary.id)?.push({
            accountId: acc.id,
            nickname: acc.nickname,
            bound: true,
            rebalanced: false,
          })
        }
        byAccountId.set(acc.id, { primary, candidates, mode: "bound" })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: boundIds,
          effectiveProxyId: primary.id,
          effectiveProxyLabel: proxyLabelOf(primary),
          mode: "bound",
        })
        continue
      }

      // 绑定 IP 全部不可用
      if (config.rebalanceOnFailure && healthyProxies.length > 0) {
        const fallback = pickLightest(healthyProxies)!
        const candidates = [fallback, ...sortByLoadAsc(healthyProxies.filter((p) => p.id !== fallback.id))]
        if (acc.enabled) {
          loadCount.set(fallback.id, (loadCount.get(fallback.id) ?? 0) + 1)
          assignedByProxy.get(fallback.id)?.push({
            accountId: acc.id,
            nickname: acc.nickname,
            bound: true,
            rebalanced: true,
          })
        }
        byAccountId.set(acc.id, { primary: fallback, candidates, mode: "rebalanced" })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: boundIds,
          effectiveProxyId: fallback.id,
          effectiveProxyLabel: proxyLabelOf(fallback),
          mode: "rebalanced",
        })
      } else {
        const mode: AccountAssignmentMode = config.fallbackDirect ? "direct" : "unavailable"
        byAccountId.set(acc.id, { primary: null, candidates: [], mode })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: boundIds,
          effectiveProxyId: null,
          effectiveProxyLabel: config.fallbackDirect ? "回退直连" : "无可用绑定代理",
          mode,
        })
      }
    }

    // 第二阶段：处理未单独绑定的账号（按每 IP 账号数自动均衡）
    for (const acc of autoAccounts) {
      if (!config.enabled || enabledProxies.length === 0) {
        const mode = config.enabled && !config.fallbackDirect ? "unavailable" : "direct"
        byAccountId.set(acc.id, { primary: null, candidates: [], mode })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: [],
          effectiveProxyId: null,
          effectiveProxyLabel: mode === "direct" ? "直连" : "无可用代理",
          mode,
        })
        continue
      }

      if (config.strategy !== "account-balanced") {
        const label = config.strategy === "round-robin" ? "按请求轮询" : "按请求随机"
        const candidates = healthyProxies.length > 0 ? healthyProxies.slice() : []
        byAccountId.set(acc.id, { primary: null, candidates, mode: "auto" })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: [],
          effectiveProxyId: null,
          effectiveProxyLabel: `${label}（每次请求选择）`,
          mode: "auto",
        })
        continue
      }

      // 计算原本（忽略冷却时）应归属的稳定槽位，用于判断当前是否因故障被重新均衡
      const enabledCount = enabledProxies.length
      const autoIndex = autoAccounts.indexOf(acc)
      const homeProxy = enabledProxies[autoIndex % enabledCount]

      if (healthyProxies.length > 0) {
        const primary = pickLightest(healthyProxies)!
        const rebalanced = !isProxyHealthy(homeProxy, ts) && primary.id !== homeProxy.id
        const candidates = config.rebalanceOnFailure
          ? [primary, ...sortByLoadAsc(healthyProxies.filter((p) => p.id !== primary.id))]
          : isProxyHealthy(homeProxy, ts)
            ? [homeProxy]
            : []

        const effective = config.rebalanceOnFailure ? primary : isProxyHealthy(homeProxy, ts) ? homeProxy : null
        if (effective) {
          if (acc.enabled) {
            loadCount.set(effective.id, (loadCount.get(effective.id) ?? 0) + 1)
            assignedByProxy.get(effective.id)?.push({
              accountId: acc.id,
              nickname: acc.nickname,
              bound: false,
              rebalanced,
            })
          }
          const mode: AccountAssignmentMode = rebalanced ? "rebalanced" : "auto"
          byAccountId.set(acc.id, { primary: effective, candidates, mode })
          viewMap.set(acc.id, {
            accountId: acc.id,
            nickname: acc.nickname,
            enabled: acc.enabled,
            boundProxyIds: [],
            effectiveProxyId: effective.id,
            effectiveProxyLabel: proxyLabelOf(effective),
            mode,
          })
        } else {
          const mode: AccountAssignmentMode = config.fallbackDirect ? "direct" : "unavailable"
          byAccountId.set(acc.id, { primary: null, candidates: [], mode })
          viewMap.set(acc.id, {
            accountId: acc.id,
            nickname: acc.nickname,
            enabled: acc.enabled,
            boundProxyIds: [],
            effectiveProxyId: null,
            effectiveProxyLabel: config.fallbackDirect ? "回退直连" : "原分配代理不可用",
            mode,
          })
        }
      } else {
        const mode: AccountAssignmentMode = config.fallbackDirect ? "direct" : "unavailable"
        byAccountId.set(acc.id, { primary: null, candidates: [], mode })
        viewMap.set(acc.id, {
          accountId: acc.id,
          nickname: acc.nickname,
          enabled: acc.enabled,
          boundProxyIds: [],
          effectiveProxyId: null,
          effectiveProxyLabel: config.fallbackDirect ? "回退直连" : "无健康代理",
          mode,
        })
      }
    }

    const accountViews = allAccounts.map((acc) => viewMap.get(acc.id)!)
    return { accountViews, byAccountId, assignedByProxy }
  }

  function toView(
    entry: RaccoonProxyEntry,
    assignedAccounts: AssignedAccountRef[] = [],
    duplicateProxyIds: string[] = [],
  ): RaccoonProxyView {
    const h = healthOf(entry.id)
    const cooldownLeftMs = Math.max(0, h.cooldownUntil - now())
    return {
      id: entry.id,
      url: maskProxyUrl(entry.url),
      ...(entry.resinSlot ? { resinSlot: entry.resinSlot } : {}),
      name: entry.name,
      enabled: entry.enabled,
      ...(entry.recovery ? { recovery: { ...entry.recovery, nextCheckAt: nextRecoveryAt(entry) } } : {}),
      createdAt: entry.createdAt,
      healthy: entry.enabled && cooldownLeftMs === 0,
      cooldownLeftMs,
      consecutiveFailures: h.consecutiveFailures,
      successCount: h.successCount,
      failureCount: h.failureCount,
      lastLatencyMs: h.lastLatencyMs,
      lastCheckedAt: h.lastCheckedAt,
      lastError: h.lastError,
      egressIp: h.egressIp,
      duplicateProxyIds,
      assignedAccounts,
    }
  }

  function getStatus(): RaccoonProxyPoolStatus {
    const ts = now()
    const { accountViews, assignedByProxy } = computeAssignments(ts)
    const egressGroups = new Map<string, string[]>()
    for (const entry of config.proxies) {
      const egressIp = healthOf(entry.id).egressIp
      if (!egressIp) continue
      const group = egressGroups.get(egressIp) ?? []
      group.push(entry.id)
      egressGroups.set(egressIp, group)
    }
    const views = config.proxies.map((entry) => {
      const egressIp = healthOf(entry.id).egressIp
      const duplicateProxyIds = egressIp ? (egressGroups.get(egressIp) ?? []).filter((id) => id !== entry.id) : []
      return toView(entry, assignedByProxy.get(entry.id) ?? [], duplicateProxyIds)
    })
    const enabledCount = views.filter((p) => p.enabled).length
    const healthyCount = views.filter((p) => p.healthy).length
    return {
      enabled: config.enabled,
      strategy: config.strategy,
      fallbackDirect: config.fallbackDirect,
      rebalanceOnFailure: config.rebalanceOnFailure,
      cooldownMs: config.cooldownMs,
      autoRecoveryEnabled: config.autoRecoveryEnabled,
      recoveryIntervalMs: config.recoveryIntervalMs,
      resin: resin.status(),
      summary: {
        total: views.length,
        enabled: enabledCount,
        healthy: healthyCount,
      },
      proxies: views,
      accounts: accountViews,
    }
  }

  async function getStatusAsync(): Promise<RaccoonProxyPoolStatus> {
    await refreshAccountsFromDisk()
    return getStatus()
  }

  async function save(): Promise<void> {
    const validIds = new Set(allEntries().map((p) => p.id))
    config.accountBindings = sanitizeBindings(config.accountBindings, validIds)
    const snapshot = {
      enabled: config.enabled,
      strategy: config.strategy,
      fallbackDirect: config.fallbackDirect,
      rebalanceOnFailure: config.rebalanceOnFailure,
      cooldownMs: config.cooldownMs,
      autoRecoveryEnabled: config.autoRecoveryEnabled,
      recoveryIntervalMs: config.recoveryIntervalMs,
      resin: resin.state(),
      // 托管地址从配置派生，避免在状态文件重复存储代理密码。
      proxies: allEntries().map((p) => ({ ...p, url: p.resinSlot ? undefined : p.url })),
      accountBindings: { ...config.accountBindings },
      health: Object.fromEntries(
        [...healthMap.entries()].map(([id, value]) => [id, { ...value, accountStates: { ...value.accountStates } }]),
      ),
    }
    writeChain = writeChain.catch(() => {}).then(() => writeJsonAtomic(file, snapshot))
    await writeChain
  }

  function scheduleSave(): void {
    void save().catch((error) => {
      options.logger?.warn?.(`[raccoon-proxy] 保存代理池健康状态失败：${errorMessage(error)}`)
    })
  }

  async function load(): Promise<void> {
    await refreshAccountsFromDisk()
    const raw = await readJson(file)
    if (!raw || typeof raw !== "object") {
      config = defaultConfig()
      return
    }
    resin.restore(raw.resin)
    const source = resin.state()
    const proxies: RaccoonProxyEntry[] = []
    if (Array.isArray(raw.proxies)) {
      for (const item of raw.proxies) {
        if (!item || typeof item !== "object") continue
        const slot = item.resinSlot
        if (slot !== undefined && (!source || !Number.isSafeInteger(slot) || slot < 1 || slot > MAX_RESIN_SLOTS))
          continue
        const url = slot ? resinProxyUrl(source!, slot) : item.url
        if (typeof url !== "string") continue
        try {
          parseProxyUrl(url)
        } catch {
          continue
        }
        // 旧配置没有停用来源，永远按手动停用处理。
        const state = item.enabled === false ? item.recovery : undefined
        const recoveryIntervalMs = entryRecoveryInterval(state?.intervalMs)
        const requiredSuccesses =
          state?.requiredSuccesses === 1 || state?.requiredSuccesses === 2 ? state.requiredSuccesses : undefined
        const recovery: ProxyRecovery | undefined =
          typeof state?.reason === "string" &&
          state.reason &&
          Number.isFinite(state.lastCheckAt) &&
          state.lastCheckAt >= 0
            ? {
                reason: state.reason,
                lastCheckAt: Math.min(now(), state.lastCheckAt),
                successes: state.successes === 1 ? 1 : 0,
                ...(recoveryIntervalMs ? { intervalMs: recoveryIntervalMs } : {}),
                ...(requiredSuccesses ? { requiredSuccesses } : {}),
                ...(typeof state.lastFailure === "string" ? { lastFailure: state.lastFailure } : {}),
              }
            : undefined
        proxies.push({
          ...(recovery ? { recovery } : {}),
          id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : randomUUID(),
          url: url.trim(),
          ...(slot ? { resinSlot: slot } : {}),
          name: typeof item.name === "string" ? item.name.trim() : "",
          enabled: item.enabled !== false,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
        })
      }
    }
    const count = source?.enabled ? source.snapshot.routableNodeCount : 0
    parked = proxies.filter((p) => p.resinSlot && p.resinSlot > count)
    const validIds = new Set(proxies.map((p) => p.id))
    const rawBindings =
      raw.accountBindings && typeof raw.accountBindings === "object" && !Array.isArray(raw.accountBindings)
        ? (raw.accountBindings as Record<string, string[]>)
        : {}
    config = {
      enabled: raw.enabled === true,
      strategy: normalizeStrategy(raw.strategy),
      fallbackDirect: raw.fallbackDirect !== false,
      rebalanceOnFailure: raw.rebalanceOnFailure !== false,
      cooldownMs: normalizeCooldownMs(raw.cooldownMs),
      autoRecoveryEnabled: raw.autoRecoveryEnabled !== false,
      recoveryIntervalMs: recoveryInterval(raw.recoveryIntervalMs),
      proxies: proxies.filter((p) => !p.resinSlot || p.resinSlot <= count),
      accountBindings: sanitizeBindings(rawBindings, validIds),
    }
    healthMap.clear()
    if (raw.health && typeof raw.health === "object") {
      for (const [id, value] of Object.entries(raw.health as Record<string, unknown>)) {
        if (validIds.has(id)) healthMap.set(id, normalizeHealth(value))
      }
    }
    // 仅在权威账号池已装载后清理历史孤立绑定，读取失败时不能清空用户配置。
    const live = options.listAccounts?.()
    if (live) await reconcileAccounts(live)
  }

  async function reconcileAccounts(accounts: RaccoonAccountRecord[]) {
    const ids = new Set(accounts.map((a) => a.id))
    let dirty = false
    for (const id of Object.keys(config.accountBindings)) {
      if (!ids.has(id)) {
        delete config.accountBindings[id]
        dirty = true
      }
    }
    for (const health of healthMap.values()) {
      for (const id of Object.keys(health.accountStates)) {
        if (!ids.has(id)) {
          delete health.accountStates[id]
          dirty = true
        }
      }
    }
    cachedAccounts = accounts
    tokenGeneration++
    tokenToAccountId.clear()
    balanceThrottle.clear()
    if (dirty) await save()
  }

  async function updateSettings(patch: {
    enabled?: boolean
    strategy?: ProxyStrategy
    fallbackDirect?: boolean
    rebalanceOnFailure?: boolean
    cooldownMs?: number
    autoRecoveryEnabled?: boolean
    recoveryIntervalMs?: number
  }): Promise<RaccoonProxyPoolStatus> {
    const wasRecovering = config.enabled && config.autoRecoveryEnabled
    if (typeof patch.enabled === "boolean") config.enabled = patch.enabled
    if (typeof patch.autoRecoveryEnabled === "boolean") config.autoRecoveryEnabled = patch.autoRecoveryEnabled
    if (patch.recoveryIntervalMs !== undefined) config.recoveryIntervalMs = recoveryInterval(patch.recoveryIntervalMs)
    if (wasRecovering && !(config.enabled && config.autoRecoveryEnabled)) {
      // 使暂停前开始的检测失效，即使检测结束前重新打开开关也不会恢复代理。
      for (const proxy of config.proxies) if (proxy.recovery) proxy.recovery = { ...proxy.recovery }
    }
    if (patch.strategy !== undefined) config.strategy = normalizeStrategy(patch.strategy)
    if (typeof patch.fallbackDirect === "boolean") config.fallbackDirect = patch.fallbackDirect
    if (typeof patch.rebalanceOnFailure === "boolean") config.rebalanceOnFailure = patch.rebalanceOnFailure
    if (patch.cooldownMs !== undefined) config.cooldownMs = normalizeCooldownMs(patch.cooldownMs)
    await save()
    return getStatusAsync()
  }

  async function addProxy(input: {
    url: string
    name?: string
    enabled?: boolean
  }): Promise<{ entry: RaccoonProxyView; status: RaccoonProxyPoolStatus }> {
    const parsed = parseProxyUrl(input.url)
    if (allEntries().some((p) => new URL(p.url).href === new URL(parsed.raw).href)) {
      throw new Error("代理池中已存在相同的代理地址")
    }
    const entry: RaccoonProxyEntry = {
      id: randomUUID(),
      url: parsed.raw,
      name: typeof input.name === "string" ? input.name.trim() : "",
      enabled: input.enabled !== false,
      createdAt: new Date(now()).toISOString(),
    }
    config.proxies.push(entry)
    await save()
    const status = await getStatusAsync()
    const view = status.proxies.find((p) => p.id === entry.id) ?? toView(entry)
    return { entry: view, status }
  }

  async function importProxies(text: string): Promise<{
    added: number
    skipped: number
    errors: string[]
    status: RaccoonProxyPoolStatus
  }> {
    const lines = String(text ?? "").split(/\r?\n/)
    let added = 0
    let skipped = 0
    const errors: string[] = []
    const existing = new Set(allEntries().map((p) => new URL(p.url).href))

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim()
      if (!trimmed || trimmed.startsWith("#")) continue
      let urlPart = trimmed
      let namePart = ""
      const hashIdx = trimmed.indexOf(" #")
      if (hashIdx > 0) {
        urlPart = trimmed.slice(0, hashIdx).trim()
        namePart = trimmed.slice(hashIdx + 2).trim()
      } else {
        const spaceIdx = trimmed.search(/\s+/)
        if (spaceIdx > 0) {
          urlPart = trimmed.slice(0, spaceIdx).trim()
          namePart = trimmed.slice(spaceIdx).trim()
        }
      }
      let parsed: ParsedProxyUrl
      try {
        parsed = parseProxyUrl(urlPart)
      } catch (err) {
        errors.push(`第 ${i + 1} 行：${errorMessage(err)}`)
        continue
      }
      if (existing.has(new URL(parsed.raw).href)) {
        skipped += 1
        continue
      }
      existing.add(new URL(parsed.raw).href)
      config.proxies.push({
        id: randomUUID(),
        url: parsed.raw,
        name: namePart,
        enabled: true,
        createdAt: new Date(now()).toISOString(),
      })
      added += 1
    }

    if (added > 0) await save()
    return { added, skipped, errors, status: await getStatusAsync() }
  }

  async function updateProxy(
    id: string,
    patch: { url?: string; name?: string; enabled?: boolean },
  ): Promise<RaccoonProxyPoolStatus> {
    const index = config.proxies.findIndex((p) => p.id === id)
    if (index === -1) throw new Error("未找到指定代理")
    const target = { ...config.proxies[index] }
    if (target.resinSlot && (patch.url !== undefined || patch.name !== undefined))
      throw new Error("Resin 托管代理请在同步设置中修改")
    if (typeof patch.url === "string" && patch.url.trim() !== "") {
      const parsed = parseProxyUrl(patch.url)
      if (allEntries().some((p) => p.id !== id && new URL(p.url).href === new URL(parsed.raw).href)) {
        throw new Error("代理池中已存在相同的代理地址")
      }
      if (target.url !== parsed.raw) {
        target.url = parsed.raw
        delete target.recovery
        healthMap.set(id, defaultHealth())
      }
    }
    if (typeof patch.name === "string") target.name = patch.name.trim()
    if (typeof patch.enabled === "boolean") {
      target.enabled = patch.enabled
      delete target.recovery
    }
    config.proxies[index] = target
    await save()
    return getStatusAsync()
  }

  async function disableForFailure(
    id: string,
    reason: string,
    intervalMs?: number,
    requiredSuccesses?: number,
  ): Promise<boolean> {
    const index = config.proxies.findIndex((p) => p.id === id && p.enabled)
    if (index < 0) return false
    const recoveryIntervalMs = entryRecoveryInterval(intervalMs)
    const recoveryRequiredSuccesses = requiredSuccesses === 1 || requiredSuccesses === 2 ? requiredSuccesses : undefined
    config.proxies[index] = {
      ...config.proxies[index],
      enabled: false,
      recovery: {
        reason,
        lastCheckAt: now(),
        successes: 0,
        ...(recoveryIntervalMs ? { intervalMs: recoveryIntervalMs } : {}),
        ...(recoveryRequiredSuccesses ? { requiredSuccesses: recoveryRequiredSuccesses } : {}),
      },
    }
    await save()
    return true
  }

  function nextRecoveryAt(entry: RaccoonProxyEntry): number | null {
    if (!config.enabled || !config.autoRecoveryEnabled || entry.enabled || !entry.recovery) return null
    return entry.recovery.lastCheckAt + (entry.recovery.intervalMs ?? config.recoveryIntervalMs)
  }

  function recoveryTarget(id: string) {
    const entry = config.proxies.find((p) => p.id === id)
    return entry && nextRecoveryAt(entry) !== null ? entry.recovery : undefined
  }

  function dueRecoveryIds() {
    if (!config.enabled || !config.autoRecoveryEnabled) return []
    const ts = now()
    return config.proxies
      .filter((entry) => {
        const next = nextRecoveryAt(entry)
        return next !== null && next <= ts
      })
      .map((entry) => entry.id)
  }

  async function finishRecovery(id: string, target: ProxyRecovery, failure?: string): Promise<boolean> {
    // 只接受本次故障的结果。手动停用、换地址、删除或另一轮检测完成后，旧结果无效。
    if (!target || recoveryTarget(id) !== target) return false
    const entry = config.proxies.find((p) => p.id === id)!
    const successes = failure ? 0 : target.successes + 1
    if (successes >= (target.requiredSuccesses ?? REQUIRED_RECOVERY_SUCCESSES)) {
      entry.enabled = true
      delete entry.recovery
      const health = healthOf(id)
      health.cooldownUntil = 0
      health.consecutiveFailures = 0
      health.lastError = null
    } else {
      entry.recovery = {
        reason: target.reason,
        lastCheckAt: now(),
        successes,
        ...(target.intervalMs ? { intervalMs: target.intervalMs } : {}),
        ...(target.requiredSuccesses ? { requiredSuccesses: target.requiredSuccesses } : {}),
        ...(failure ? { lastFailure: failure } : {}),
      }
    }
    await save()
    return successes >= (target.requiredSuccesses ?? REQUIRED_RECOVERY_SUCCESSES)
  }

  async function deleteProxy(id: string): Promise<RaccoonProxyPoolStatus> {
    const index = config.proxies.findIndex((p) => p.id === id)
    if (index === -1) throw new Error("未找到指定代理")
    if (config.proxies[index].resinSlot) throw new Error("Resin 托管代理可手动停用，数量由同步管理")
    config.proxies.splice(index, 1)
    config.accountBindings = sanitizeBindings(config.accountBindings, new Set(allEntries().map((p) => p.id)))
    healthMap.delete(id)
    await save()
    return getStatusAsync()
  }

  async function setAccountBinding(accountId: string, proxyIds: string[]): Promise<RaccoonProxyPoolStatus> {
    const cleanAccountId = accountId.trim()
    if (!cleanAccountId) throw new Error("账号 ID 不能为空")
    if (proxyIds.length && !(await refreshAccountsFromDisk()).some((a) => a.id === cleanAccountId))
      throw new Error("商汤账号不存在")
    const validIds = new Set(allEntries().map((p) => p.id))
    const cleaned = [...new Set(proxyIds.filter((id) => typeof id === "string" && validIds.has(id)))]
    if (cleaned.length === 0) {
      delete config.accountBindings[cleanAccountId]
    } else {
      config.accountBindings[cleanAccountId] = cleaned
    }
    await save()
    return getStatusAsync()
  }

  function resetHealth(id?: string): RaccoonProxyPoolStatus {
    if (id) {
      healthMap.set(id, defaultHealth())
    } else {
      healthMap.clear()
    }
    scheduleSave()
    return getStatus()
  }

  function hasOtherHealthyAccount(h: RaccoonProxyHealth, excludeAccountId: string | undefined, ts: number): boolean {
    for (const [accId, state] of Object.entries(h.accountStates)) {
      if (excludeAccountId && accId === excludeAccountId) continue
      if (state.ok && ts - state.at < ACCOUNT_HEALTH_WINDOW_MS) {
        return true
      }
    }
    return false
  }

  function isCurrent(id: string, accountId?: string) {
    if (!config.proxies.some((p) => p.id === id)) return false
    const live = accountId ? options.listAccounts?.() : undefined
    return !live || live.some((a) => a.id === accountId)
  }

  function recordSuccess(id: string, latencyMs: number, accountId?: string) {
    if (!isCurrent(id, accountId)) return
    const ts = now()
    const h = healthOf(id)
    h.consecutiveFailures = 0
    h.cooldownUntil = 0
    h.successCount += 1
    h.lastLatencyMs = latencyMs
    h.lastCheckedAt = new Date(ts).toISOString()
    h.lastError = null
    h.lastSuccessAt = ts
    if (accountId) {
      h.accountStates[accountId] = { ok: true, at: ts, failures: 0 }
    }
    scheduleSave()
  }

  function recordFailure(
    id: string,
    message: string,
    opts: { latencyMs?: number; accountId?: string; forceCooldown?: boolean } = {},
  ): boolean {
    if (!isCurrent(id, opts.accountId)) return false
    const ts = now()
    const h = healthOf(id)
    h.failureCount += 1
    if (opts.latencyMs !== undefined) h.lastLatencyMs = opts.latencyMs
    h.lastCheckedAt = new Date(ts).toISOString()
    h.lastError = message
    let accountFailures = 0
    if (opts.accountId) {
      accountFailures = (h.accountStates[opts.accountId]?.failures ?? 0) + 1
      h.accountStates[opts.accountId] = { ok: false, at: ts, failures: accountFailures }
    }
    // 只有「能明确归因到某个账号」的**偶发**失败，才允许因同 IP 其他账号近期正常而豁免冷却：
    // - accountId 为空 = 无法归因的通用代理失败，不兜底；
    // - 代理/链路级错误由调用方以 forceCooldown 传入，不兜底；
    // - 同一账号连续异常达到阈值后不再豁免 —— 否则一个坏 IP 会被另一个健康账号无限期掩盖。
    if (
      !opts.forceCooldown &&
      opts.accountId &&
      accountFailures < MAX_ACCOUNT_TRANSIENT_FAILURES &&
      hasOtherHealthyAccount(h, opts.accountId, ts)
    ) {
      h.consecutiveFailures = 0
      h.cooldownUntil = 0
      scheduleSave()
      return false
    }
    h.consecutiveFailures += 1
    h.cooldownUntil = ts + config.cooldownMs
    scheduleSave()
    return true
  }

  async function testProxy(id: string) {
    const entry = config.proxies.find((p) => p.id === id)
    if (!entry) throw new Error("未找到指定代理")
    const parsed = parseProxyUrl(entry.url)
    if (egressProbeUrl) healthOf(id).egressIp = null
    const startedAt = now()
    try {
      const response = await transport(
        probeUrl,
        { method: "HEAD", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
        parsed,
        {
          connectTimeoutMs: PROBE_TIMEOUT_MS,
          responseHeaderTimeoutMs: PROBE_TIMEOUT_MS,
          readIdleTimeoutMs: PROBE_TIMEOUT_MS,
        },
      )
      await response.body?.cancel().catch(() => {})
      const latencyMs = Math.max(0, now() - startedAt)
      if (!config.proxies.includes(entry)) throw new Error("代理配置已变化，请重新测试")
      if (response.status < 200 || response.status >= 400) {
        const msg =
          response.status === 407 ? "代理认证失败（HTTP 407）" : `代理探测返回异常状态（HTTP ${response.status}）`
        recordFailure(id, msg, { latencyMs, forceCooldown: true })
        return { id, ok: false, status: response.status, latencyMs, error: msg }
      }
      recordSuccess(id, latencyMs)
      let egressIp: string | null = null
      if (egressProbeUrl) {
        try {
          const egressResponse = await transport(
            egressProbeUrl,
            { method: "GET", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
            parsed,
            {
              connectTimeoutMs: PROBE_TIMEOUT_MS,
              responseHeaderTimeoutMs: PROBE_TIMEOUT_MS,
              readIdleTimeoutMs: PROBE_TIMEOUT_MS,
            },
          )
          const body = await egressResponse.text()
          if (config.proxies.includes(entry) && egressResponse.status >= 200 && egressResponse.status < 300) {
            egressIp = parseEgressIp(body)
            healthOf(id).egressIp = egressIp
            scheduleSave()
          }
        } catch (error) {
          options.logger?.info?.(
            `[raccoon-proxy] 出口 IP 探测失败（${maskProxyUrl(entry.url)}）：${errorMessage(error)}`,
          )
        }
      }
      return { id, ok: true, status: response.status, latencyMs, ...(egressIp ? { egressIp } : {}) }
    } catch (error) {
      const latencyMs = Math.max(0, now() - startedAt)
      const msg = errorMessage(error)
      if (config.proxies.includes(entry)) recordFailure(id, msg, { latencyMs, forceCooldown: true })
      return { id, ok: false, latencyMs, error: msg }
    }
  }

  async function testAllProxies(test: (id: string, index: number) => Promise<ProxyLinkTest> = testProxy) {
    const targets = config.proxies.filter((p) => p.enabled)
    const results: ProxyLinkTest[] = []
    let cursor = 0
    async function worker() {
      while (cursor < targets.length) {
        const index = cursor++
        const { id } = targets[index]
        try {
          results[index] = await test(id, index)
        } catch (error) {
          results[index] = { id, ok: false, latencyMs: 0, error: errorMessage(error) }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker))
    return results
  }

  function pickGenericCandidates(): RaccoonProxyEntry[] {
    const enabled = config.proxies.filter((p) => p.enabled)
    if (enabled.length === 0) return []
    const ts = now()
    const ready = enabled.filter((p) => healthOf(p.id).cooldownUntil <= ts)
    const pool =
      ready.length > 0
        ? ready
        : enabled.slice().sort((a, b) => healthOf(a.id).cooldownUntil - healthOf(b.id).cooldownUntil)

    if (config.strategy === "random") {
      const shuffled = pool.slice()
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1))
        const tmp = shuffled[i]
        shuffled[i] = shuffled[j]
        shuffled[j] = tmp
      }
      return shuffled
    }

    const start = rrCursor % pool.length
    rrCursor = (rrCursor + 1) % 1_000_000
    return pool.slice(start).concat(pool.slice(0, start))
  }

  function pickCandidatesForAccount(accountId: string | undefined): {
    candidates: RaccoonProxyEntry[]
    strictBoundUnavailable: boolean
  } {
    if (!accountId) {
      return { candidates: pickGenericCandidates(), strictBoundUnavailable: false }
    }
    const hasExplicitBinding = (config.accountBindings[accountId]?.length ?? 0) > 0
    if (!hasExplicitBinding && config.strategy !== "account-balanced") {
      return { candidates: pickGenericCandidates(), strictBoundUnavailable: false }
    }

    const { byAccountId } = computeAssignments(now())
    const assigned = byAccountId.get(accountId)
    if (!assigned) {
      return { candidates: pickGenericCandidates(), strictBoundUnavailable: false }
    }
    if (assigned.candidates.length === 0) {
      return { candidates: [], strictBoundUnavailable: assigned.mode === "unavailable" }
    }
    return { candidates: assigned.candidates, strictBoundUnavailable: false }
  }

  async function fetchFromCandidates(
    input: FetchInput,
    init: RequestInit | undefined,
    baseFetch: typeof fetch,
    accountId: string | undefined,
    candidates: RaccoonProxyEntry[],
    allowFallback: boolean,
    maxAttempts = candidates.length,
  ): Promise<Response> {
    const attempts = Math.min(candidates.length, maxAttempts)
    let lastError: unknown
    for (let i = 0; i < attempts; i += 1) {
      const entry = candidates[i]
      if (!config.proxies.includes(entry)) continue
      let parsed: ParsedProxyUrl
      try {
        parsed = parseProxyUrl(entry.url)
      } catch (err) {
        recordFailure(entry.id, errorMessage(err), { accountId, forceCooldown: true })
        lastError = err
        continue
      }
      const startedAt = now()
      try {
        const response = await transport(input, init, parsed)
        if (!config.proxies.includes(entry) && response.status !== 407) return response
        const latencyMs = Math.max(0, now() - startedAt)
        if (response.status === 407) {
          await response.body?.cancel().catch(() => {})
          if (config.proxies.includes(entry))
            recordFailure(entry.id, "代理认证失败（HTTP 407）", { latencyMs, accountId, forceCooldown: true })
          lastError = new Error("代理认证失败（HTTP 407）")
          continue
        }
        // 收到上游 HTTP 响应说明代理链路已通：
        // - 2xx/3xx/4xx（含 429 账号限流）：记为代理成功（仅 2xx/3xx/非 429 计入该账号正常状态）；
        // - 5xx（如 502 账号失效）：属于账号或上游服务端异常，绝不因此将代理 IP 判死冷却。
        if (response.status < 500) {
          const accountHealthy = response.status !== 429 && response.status !== 401 && response.status !== 403
          recordSuccess(entry.id, latencyMs, accountHealthy ? accountId : undefined)
        }
        return response
      } catch (error) {
        if (isAbortError(error, init?.signal)) throw error
        if (!config.proxies.includes(entry)) {
          lastError = error
          continue
        }
        const msg = errorMessage(error)
        const cooled = recordFailure(entry.id, msg, {
          latencyMs: Math.max(0, now() - startedAt),
          accountId,
          // 传输层/代理链路错误即使带有 accountId 也不能归因到账号，必须冷却 IP；
          // 只有普通的上游连接抖动才允许走「同 IP 其他账号近期成功」的偶发豁免。
          forceCooldown: isProxyLevelError(error),
        })
        if (cooled) {
          options.logger?.warn?.(
            `[raccoon-proxy] 代理 ${maskProxyUrl(entry.url)} 请求失败，已冷却 ${Math.round(config.cooldownMs / 1000)}s：${msg}`,
          )
        } else {
          options.logger?.warn?.(
            `[raccoon-proxy] 代理 ${maskProxyUrl(entry.url)} 单账号请求异常（该 IP 下仍有其他正常账号，保持健康）：${msg}`,
          )
        }
        lastError = error
      }
    }

    if (allowFallback) {
      options.logger?.warn?.("[raccoon-proxy] 代理池均不可用，已回退直连")
      return baseFetch(input, init)
    }
    if (accountId && !requestOverride.getStore()) options.onProxyUnavailable?.(accountId)
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "Raccoon 代理池无可用代理"))
  }

  async function fetchWithPool(
    input: FetchInput,
    init: RequestInit | undefined,
    baseFetch: typeof fetch,
    accountIdHint?: string,
  ): Promise<Response> {
    const override = requestOverride.getStore()
    if (override?.kind === "direct") return baseFetch(input, init)
    if (!config.enabled && override?.kind !== "proxy") return baseFetch(input, init)

    if (override?.kind === "proxy") {
      const entry = config.proxies.find((proxy) => proxy.id === override.proxyId)
      if (!entry) throw new Error("未找到指定代理")
      return fetchFromCandidates(input, init, baseFetch, override.accountId, [entry], false, 1)
    }

    let accountId = accountIdHint ?? accountScope.getStore()?.accountId ?? options.currentAccountId?.()
    if (accountId) {
      const live = options.listAccounts?.()
      if (live) cachedAccounts = live
      else if (!cachedAccounts.some((a) => a.id === accountId)) await refreshAccountsFromDisk()
    }
    if (!accountId) {
      const token = extractBearerToken(input, init)
      if (token) {
        accountId = await resolveAccountIdByToken(token)
      }
    }

    const { candidates, strictBoundUnavailable } = pickCandidatesForAccount(accountId)
    if (candidates.length === 0) {
      if (!config.fallbackDirect) {
        if (accountId) options.onProxyUnavailable?.(accountId)
        if (strictBoundUnavailable) {
          throw new Error(`账号 ${accountId} 绑定的代理 IP 当前均不可用，且未开启自动均衡或回退直连`)
        }
        throw new Error("Raccoon 代理池无可用代理，且未开启回退直连")
      }
      if (config.fallbackDirect) {
        return baseFetch(input, init)
      }
    }

    const maxAttempts = config.rebalanceOnFailure
      ? Math.min(candidates.length, MAX_FAILOVER_ATTEMPTS)
      : candidates.length
    return fetchFromCandidates(input, init, baseFetch, accountId, candidates, config.fallbackDirect, maxAttempts)
  }

  function installGlobalFetchHook(): () => void {
    const handler: RaccoonFetchHandler = (input, init, baseFetch) => {
      // 计数必须在节流器内部，缓存命中和并发合并不能重复记一次 HTTP 失败。
      return balanceThrottle.handle(input, init, async () => {
        const override = requestOverride.getStore()
        const token = extractBearerToken(input, init)
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const chat = new URL(url).pathname.endsWith("/chat/completions")
        const accountId = accountScope.getStore()?.accountId ?? options.currentAccountId?.()
        let response: Response
        try {
          response = await fetchWithPool(input, init, baseFetch, accountId)
        } catch (error) {
          if (override?.trace && chat && !isAbortError(error, init?.signal)) override.trace.transportFailed = true
          throw error
        }
        if (override) {
          if (override.trace && chat) override.trace.status = response.status
          return response
        }
        const trace = accountScope.getStore()?.trace
        if (trace && chat) trace.status = response.status
        // 目录、IAM 等辅助请求不能代表模型或余额的可用性。
        if (!token || (!chat && !isRaccoonBalanceRequest(input, init))) return response
        if (response.status === 502) {
          await Promise.resolve(options.onRaccoonHttp502?.({ accessToken: token, url, accountId })).catch(() => {})
        } else {
          if ((response.status === 401 || response.status === 403) && chat) {
            options.onRaccoonAuthRejected?.(token, response.status)
          }
          if (response.ok && options.onRaccoonSuccess) {
            const id = accountId ?? (await resolveAccountIdByToken(token))
            if (id) options.onRaccoonSuccess({ accountId: id, url })
          }
        }
        return response
      })
    }
    return registerRaccoonFetchHandler(handler)
  }

  return {
    load,
    resin,
    runDirect,
    runWithProxy,
    runForAccount,
    forgetAccount,
    reconcileAccounts,
    listEnabledProxyUrls(): Array<{ id: string; url: string; enabled: boolean }> {
      return config.proxies.map((p) => ({ id: p.id, url: p.url, enabled: p.enabled }))
    },
    getStatus,
    getStatusAsync,
    updateSettings,
    addProxy,
    importProxies,
    updateProxy,
    disableForFailure,
    recoveryTarget,
    dueRecoveryIds,
    finishRecovery,
    deleteProxy,
    setAccountBinding,
    resetHealth,
    testProxy,
    testAllProxies,
    fetchWithPool,
    runWithBalanceBypass: balanceThrottle.runWithBypass,
    installGlobalFetchHook,
  }
}
