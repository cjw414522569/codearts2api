/**
 * Jet Hub RPC 封装（协议不变）：
 * 以 `{ method, payload }` 信封 POST `/api/jet-hub`，响应 `{ type, rpcId, result }`，
 * `result = { ok:true, value }` 或 `{ ok:false, error }`。ok 为假时抛带 code 的 Error。
 */
export async function rpcCall(method: string, payload?: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch("/api/jet-hub", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: globalThis.crypto?.randomUUID?.() ?? String(Date.now()),
      method: "jet-hub",
      payload: { method, payload },
    }),
    signal,
  })
  if (!response.ok) throw new Error(`管理接口返回 HTTP ${response.status}`)
  const body: any = await response.json()
  const result = body?.result
  if (result?.ok === true) return result.value
  if (result?.ok === false) {
    const error: any = new Error(result.error?.message ?? "Jet Hub 请求失败")
    error.code = result.error?.code
    throw error
  }
  throw new Error("管理接口返回了无法识别的响应")
}

let proxyGatewayPromise: Promise<boolean> | null = null
function proxyGatewayEnabled(): Promise<boolean> {
  if (proxyGatewayPromise === null) {
    proxyGatewayPromise = fetch("/healthz", { headers: { accept: "application/json" } })
      .then((response) => (response.ok ? response.json() : null))
      .then((data: any) => data?.proxyGateway === true)
      .catch(() => false)
  }
  return proxyGatewayPromise
}

import { recordAccountOrder, recordCreditsResult } from "./credits-stale"

const RACCOON_LOGIN_PENDING_TTL_MS = 10 * 60 * 1000
const pendingRaccoonLogins = new Map<number, { accountId: string; expiresAt: number }>()
const cancelledRaccoonLogins = new Set<string>()

/** 仅在服务端确认删除后结束原窗口的轮询。上游对已删除条目会持续返回 done:false。 */
export function finishCancelledRaccoonLogin(accountId: string): void {
  cancelledRaccoonLogins.add(accountId)
  setTimeout(() => cancelledRaccoonLogins.delete(accountId), 5 * 60_000)
}

function raccoonLoginPort(raw: string, origin?: string): number | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined
  const text = raw.trim()
  const direct = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})\/raccoon\/login(?:[?#].*)?$/i.exec(text)
  if (direct) {
    const port = Number(direct[1])
    return port >= 1024 && port <= 65535 ? port : undefined
  }
  const base = (origin ?? (typeof location !== "undefined" ? location.origin : "")).replace(/\/$/, "")
  const prefix = `${base}/relay/`
  const relay = text.startsWith(prefix)
    ? /^(\d{2,5})\/raccoon\/login(?:[?#].*)?$/i.exec(text.slice(prefix.length))
    : null
  if (!relay) return undefined
  const port = Number(relay[1])
  return port >= 1024 && port <= 65535 ? port : undefined
}

/** 记录上游刚创建的 Raccoon 登录占位账号，供弹窗关闭监视器取回 id。 */
export function rememberRaccoonLogin(accountId: unknown, loginUrl: unknown): void {
  if (typeof accountId !== "string" || accountId.trim() === "" || typeof loginUrl !== "string") return
  const port = raccoonLoginPort(loginUrl)
  if (port === undefined) return
  pendingRaccoonLogins.set(port, { accountId: accountId.trim(), expiresAt: Date.now() + RACCOON_LOGIN_PENDING_TTL_MS })
}

/** 消费一个 Raccoon 登录窗口对应的账号 id，避免误取消其它渠道的弹窗。 */
export function consumeRaccoonLoginAccountId(rawUrl: unknown, origin?: string): string | undefined {
  if (typeof rawUrl !== "string") return undefined
  const port = raccoonLoginPort(rawUrl, origin)
  if (port === undefined) return undefined
  const pending = pendingRaccoonLogins.get(port)
  if (pending === undefined) return undefined
  pendingRaccoonLogins.delete(port)
  return pending.expiresAt > Date.now() ? pending.accountId : undefined
}

/** 包一层：网关开启且上游未给 publicUrl 时，补成 `location.origin + /v1`；同步记录积分失败回退标记。 */
export async function hostRpcCall(method: string, payload?: unknown, signal?: AbortSignal): Promise<any> {
  const provider =
    payload !== null && typeof payload === "object" && typeof (payload as any).provider === "string"
      ? (payload as any).provider
      : ""
  if (provider === "raccoon" && method === "login.poll") {
    const id = (payload as { accountId?: string }).accountId
    if (id && cancelledRaccoonLogins.delete(id)) return { done: true, cancelled: true }
  }
  const value: any = await rpcCall(method, payload, signal)
  if (provider && method === "account.list" && Array.isArray(value?.accounts)) {
    recordAccountOrder(provider, value.accounts)
  } else if (provider && method === "credits.balances" && Array.isArray(value?.accounts)) {
    recordCreditsResult(provider, value.accounts)
  }
  if (provider === "raccoon" && method === "account.create") {
    rememberRaccoonLogin(value?.accountId, value?.loginUrl)
  }
  if (
    method === "gateway.getEnabled" &&
    value !== null &&
    typeof value === "object" &&
    !(typeof value.publicUrl === "string" && value.publicUrl.trim() !== "") &&
    (await proxyGatewayEnabled())
  ) {
    return { ...value, publicUrl: `${window.location.origin}/v1` }
  }
  return value
}
