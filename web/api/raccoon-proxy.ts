/** Raccoon (商汤) 代理池管理 API 客户端。 */

export type ProxyStrategy = "account-balanced" | "round-robin" | "random"

export interface AssignedAccountRef {
  accountId: string
  nickname: string
  bound: boolean
  rebalanced: boolean
}

export interface RaccoonProxyView {
  resinSlot?: number
  recovery?: {
    reason: string
    lastCheckAt: number
    nextCheckAt: number | null
    successes: number
    intervalMs?: number
    requiredSuccesses?: number
    lastFailure?: string
  }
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
  egressIp?: string | null
  duplicateProxyIds?: string[]
  assignedAccounts?: AssignedAccountRef[]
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
  accounts?: RaccoonAccountBindingView[]
}

interface ResinSettings {
  apiUrl: string
  platform: string
  prefix: string
  intervalSeconds: number
  proxyUrl: string
  useAdminToken: boolean
}

export interface ResinStatus extends ResinSettings {
  enabled: boolean
  platformId: string
  hasProxyToken: boolean
  snapshot: { routableNodeCount: number; egressIpCount: number; generatedAt: string }
  syncedAt: number
  nextSyncAt: number | null
  error?: string
}

export function configureResin(
  input: Partial<ResinSettings> & { enabled: boolean; adminToken?: string; proxyToken?: string },
): Promise<RaccoonProxyPoolStatus> {
  return request("/resin", { method: "PUT", body: JSON.stringify(input) })
}

export function syncResin(): Promise<RaccoonProxyPoolStatus> {
  return request("/resin/sync", { method: "POST" })
}

export interface ProxyTestResult {
  recovered?: boolean
  connected: boolean
  accountTest?: AccountTest
  egressIp?: string
  id: string
  ok: boolean
  status?: number
  latencyMs: number
  error?: string
}

const BASE = "/admin/raccoon-proxy/api"

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  })
  const data: any = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data?.error?.message ?? data?.error ?? `HTTP ${response.status}`)
  }
  return data as T
}

export function getRaccoonProxyPool(signal?: AbortSignal): Promise<RaccoonProxyPoolStatus> {
  return request<RaccoonProxyPoolStatus>("/", { signal })
}

export function updateRaccoonProxySettings(patch: {
  enabled?: boolean
  strategy?: ProxyStrategy
  fallbackDirect?: boolean
  rebalanceOnFailure?: boolean
  cooldownMs?: number
  autoRecoveryEnabled?: boolean
  recoveryIntervalMs?: number
}): Promise<RaccoonProxyPoolStatus> {
  return request<RaccoonProxyPoolStatus>("/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export function addRaccoonProxy(input: {
  url: string
  name?: string
  enabled?: boolean
}): Promise<{ entry: RaccoonProxyView; status: RaccoonProxyPoolStatus }> {
  return request("/proxies", {
    method: "POST",
    body: JSON.stringify(input),
  })
}

export function importRaccoonProxies(text: string): Promise<{
  added: number
  skipped: number
  errors: string[]
  status: RaccoonProxyPoolStatus
}> {
  return request("/proxies/import", {
    method: "POST",
    body: JSON.stringify({ text }),
  })
}

export function updateRaccoonProxy(
  id: string,
  patch: { url?: string; name?: string; enabled?: boolean },
): Promise<RaccoonProxyPoolStatus> {
  return request(`/proxies/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export function deleteRaccoonProxy(id: string): Promise<RaccoonProxyPoolStatus> {
  return request(`/proxies/${encodeURIComponent(id)}`, {
    method: "DELETE",
  })
}

export function setRaccoonAccountBinding(accountId: string, proxyIds: string[]): Promise<RaccoonProxyPoolStatus> {
  return request(`/bindings/${encodeURIComponent(accountId)}`, {
    method: "PUT",
    body: JSON.stringify({ proxyIds }),
  })
}

export function testRaccoonProxy(id: string): Promise<{ result: ProxyTestResult; status: RaccoonProxyPoolStatus }> {
  return request(`/proxies/${encodeURIComponent(id)}/test`, {
    method: "POST",
  })
}

export function testAllRaccoonProxies(): Promise<{ results: ProxyTestResult[]; status: RaccoonProxyPoolStatus }> {
  return request("/proxies/test-all", {
    method: "POST",
  })
}

export function resetRaccoonProxyHealth(id?: string): Promise<RaccoonProxyPoolStatus> {
  return request("/health/reset", {
    method: "POST",
    body: JSON.stringify(id ? { id } : {}),
  })
}

/** 取消未完成的 Raccoon 登录。服务端只会删除没有凭据的占位账号。 */
export function cancelRaccoonLogin(accountId: string): Promise<{
  accountId: string
  deleted: boolean
  reason?: string
}> {
  return request("/login/cancel", {
    method: "POST",
    body: JSON.stringify({ accountId }),
  })
}

export interface AccountTest {
  nickname?: string
  confirmation?: { ok: boolean; modelId?: string; message?: string }
  accountId: string
  proxyId: string
  direct: { ok: boolean; modelId?: string; status?: number; message?: string }
  proxied?: { ok: boolean; modelId?: string; status?: number; message?: string }
  proxyDisabled: boolean
}

export interface RaccoonAccountRetestResult extends AccountTest {
  status: RaccoonProxyPoolStatus
}

export function retestRaccoonAccountOnProxy(proxyId: string, accountId: string): Promise<RaccoonAccountRetestResult> {
  return request(`/proxies/${encodeURIComponent(proxyId)}/accounts/${encodeURIComponent(accountId)}/retest`, {
    method: "POST",
  })
}
