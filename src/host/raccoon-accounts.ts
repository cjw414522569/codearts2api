import { AsyncLocalStorage } from "node:async_hooks"
import type { ProbeTrace, RaccoonProxyPoolService } from "../modules/raccoon-proxy/raccoon-proxy.service.ts"
import type { AutoDisable502Service } from "../modules/auto-disable/auto-disable-502.service.ts"

interface Entry {
  id: string
  provider: string
  credentialRef: string
  nickname: string
  enabled: boolean
}

interface LoginFlow {
  result: Promise<unknown>
  close(): Promise<void>
}

/** 沿用上游的占位、授权、保存和失败收尾。取消只允许终止仍在等授权的会话。 */
export function installRaccoonAccounts(
  pool: {
    onAccountAdded(listener: (entry: Entry) => void): void
    findAccount(id: string): Entry | undefined
    listAccountsByProvider(provider: string): Entry[]
    removeAccount(id: string): Promise<void>
  },
  auth: {
    startLogin(): Promise<LoginFlow>
    persistLogin(credential: unknown, options?: { refName?: string }): Promise<unknown>
    refreshAccountCredential(ref: string, pool?: unknown, accountId?: string): Promise<unknown>
  },
  proxies: RaccoonProxyPoolService,
  counters: AutoDisable502Service,
  resolveCredential: (ref: string) => Promise<string | undefined>,
  checks: { isRaccoonExpired(value: unknown): boolean; isRaccoonRefreshable(value: unknown): boolean },
) {
  const creation = new AsyncLocalStorage<{ id?: string }>()
  const pending = new Map<string, LoginFlow>()
  const saving = new Set<string>()
  const removing = new Map<string, Promise<void>>()
  const listeners = new Set<(id: string) => void>()
  const known = new Set<string>()

  pool.onAccountAdded((entry) => {
    if (entry.provider === "raccoon") known.add(entry.id)
    const current = creation.getStore()
    if (current && entry.provider === "raccoon") current.id = entry.id
  })

  const start = auth.startLogin.bind(auth)
  auth.startLogin = async () => {
    const flow = await start()
    const id = creation.getStore()?.id
    if (id) {
      pending.set(id, flow)
      const settled = () => {
        if (pending.get(id) === flow) pending.delete(id)
      }
      void flow.result.then(settled, settled)
    }
    return flow
  }

  const persist = auth.persistLogin.bind(auth)
  auth.persistLogin = async (credential, options) => {
    const ref = options?.refName
    if (!ref) return persist(credential, options)
    const id = creation.getStore()?.id
    if (id && (removing.has(id) || pool.findAccount(id)?.credentialRef !== ref)) throw new Error("登录会话已结束")
    saving.add(ref)
    try {
      return await persist(credential, options)
    } finally {
      saving.delete(ref)
    }
  }

  const refresh = auth.refreshAccountCredential.bind(auth)
  auth.refreshAccountCredential = (ref, source, id) =>
    id ? proxies.runForAccount(id, () => refresh(ref, source, id)) : refresh(ref, source, id)

  function removed(id: string) {
    known.delete(id)
    counters.resetAccountCounter(id)
    for (const listener of listeners) listener(id)
  }

  const remove = pool.removeAccount.bind(pool)
  pool.removeAccount = async (id) => {
    const active = removing.get(id)
    if (active) return active
    const entry = pool.findAccount(id)
    if (entry?.provider !== "raccoon") return remove(id)
    if (saving.has(entry.credentialRef)) throw new Error("账号正在保存登录凭据，请稍后再删除")
    // close 会同步终止等待授权的 result，上游 failLogin 和主动删除可能并发到达。
    const flow = pending.get(id)
    if (flow) void flow.close().catch(() => {})
    const task = (async () => {
      await remove(id)
      removed(id)
      await proxies.forgetAccount(id)
    })()
    removing.set(id, task)
    try {
      await task
    } finally {
      removing.delete(id)
    }
  }

  async function cancelLogin(accountId: string) {
    const keep = (reason: string) => ({ accountId, deleted: false, reason })
    const entry = pool.findAccount(accountId)
    if (entry?.provider !== "raccoon" || !entry.credentialRef) return keep("未找到可清理的商汤账号")
    const ref = entry.credentialRef
    const flow = pending.get(accountId)
    if (saving.has(ref)) return keep("登录凭据正在保存")
    try {
      if ((await resolveCredential(ref))?.trim()) return keep("账号已登录")
    } catch {
      return keep("无法确认账号凭据状态，已保留账号")
    }
    const live = pool.findAccount(accountId)
    if (
      live?.provider !== "raccoon" ||
      live.credentialRef !== ref ||
      pending.get(accountId) !== flow ||
      saving.has(ref)
    )
      return keep("登录状态已变化，已保留账号")
    if (flow) {
      // close 只会拒绝尚未完成的 result。以 Promise 的最终结果消除授权与取消同一时刻到达的竞态。
      void flow.close().catch(() => {})
      if (
        await flow.result.then(
          () => true,
          () => false,
        )
      )
        return keep("已收到授权，正在保存凭据")
    }
    await pool.removeAccount(accountId)
    return { accountId, deleted: true }
  }

  const refreshing = new Map<string, Promise<unknown>>()
  async function snapshot(accountId: string) {
    const entry = pool.findAccount(accountId)
    if (entry?.provider !== "raccoon" || !entry.enabled) return
    const raw = await resolveCredential(entry.credentialRef)
    if (!raw) return
    let value
    try {
      value = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof value?.access_token !== "string" || !value.access_token.trim()) return
    return { entry, raw, value }
  }

  // 全部测试时多个代理可能共享一个账号，续期令牌只能轮换一次。
  async function prepareTest(id: string, rejected?: string) {
    const before = await snapshot(id)
    if (!before || !checks.isRaccoonRefreshable(before.value)) return before
    if (rejected !== undefined ? before.raw !== rejected : !checks.isRaccoonExpired(before.value)) return before
    const ref = before.entry.credentialRef
    let task = refreshing.get(ref)
    if (!task) {
      task = auth.refreshAccountCredential(ref, pool, id).finally(() => refreshing.delete(ref))
      refreshing.set(ref, task)
    }
    await task
    return snapshot(id)
  }

  async function runTest<T>(id: string, probe: (trace: ProbeTrace, previous?: T) => Promise<T>) {
    let current = await prepareTest(id)
    if (!current) throw new Error("账号未启用、已删除或缺少凭据")
    const trace: ProbeTrace = {}
    let result = await probe(trace)
    if (trace.status === 401 || trace.status === 403) {
      const refreshed = await prepareTest(id, current.raw)
      if (refreshed && refreshed.raw !== current.raw) {
        current = refreshed
        result = await probe({}, result)
      }
    }
    return { result, snapshot: current }
  }

  async function reconcile() {
    const entries = pool.listAccountsByProvider("raccoon")
    const ids = new Set(entries.map((entry) => entry.id))
    for (const id of known) if (!ids.has(id)) removed(id)
    for (const id of ids) known.add(id)
    await proxies.reconcileAccounts(entries)
  }

  return {
    snapshot,
    runTest,
    cancelLogin,
    runCreate: <T>(fn: () => Promise<T>) => creation.run({}, fn),
    onRemoved(listener: (id: string) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    reconcile,
  }
}
