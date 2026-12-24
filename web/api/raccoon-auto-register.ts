/** Raccoon（商汤）飞狐自动接码 API 客户端。 */

export interface ReplenishSettings {
  enabled: boolean
  minAccounts: number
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

export interface RaccoonAutoRegisterStatus {
  enabled: boolean
  configured: boolean
  feihu: {
    enabled: boolean
    configured: boolean
    user: string
    pass: string
    projectId: number
    bases: string[]
  }
  activeOrders: Array<{ orderId: string; phone: string; pid: number; createdAt: number }>
  replenish?: { settings: ReplenishSettings; status: ReplenishStatus }
}

export interface FeihuTestResult {
  ok: boolean
  balance?: number
  maxNum?: number
  availableNum?: number
  error?: string
}

const BASE = "/admin/raccoon-auto-register/api"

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

export function getRaccoonAutoRegister(signal?: AbortSignal): Promise<RaccoonAutoRegisterStatus> {
  return request<RaccoonAutoRegisterStatus>("/", { signal })
}

export function updateRaccoonAutoRegisterSettings(patch: {
  enabled?: boolean
  user?: string
  pass?: string
  projectId?: number
  bases?: string[]
}): Promise<RaccoonAutoRegisterStatus> {
  return request<RaccoonAutoRegisterStatus>("/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export function testFeihuConnection(): Promise<FeihuTestResult> {
  return request<FeihuTestResult>("/test", { method: "POST" })
}

export function updateReplenishSettings(patch: Partial<ReplenishSettings>): Promise<{
  settings: ReplenishSettings
  status: ReplenishStatus
}> {
  return request("/replenish/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export function triggerReplenish(): Promise<{
  started: boolean
  reason?: string
  status: ReplenishStatus
}> {
  return request("/replenish", { method: "POST" })
}
