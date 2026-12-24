import type { installRaccoonAccounts } from "../../host/raccoon-accounts.ts"
import type { ProbeTrace, ProxyRecovery, RaccoonProxyPoolService } from "./raccoon-proxy.service.ts"

interface Probe {
  ok: boolean
  modelId?: string
  status?: number
  message?: string
}

interface AccountTest {
  accountId: string
  nickname?: string
  proxyId: string
  direct: Probe
  proxied?: Probe
  confirmation?: Probe
  proxyDisabled: boolean
}

type Accounts = Pick<ReturnType<typeof installRaccoonAccounts>, "snapshot" | "runTest">
type Proxy = ReturnType<RaccoonProxyPoolService["listEnabledProxyUrls"]>[number]

function failed(error: unknown): Probe {
  return { ok: false, message: error instanceof Error ? error.message : String(error) }
}

const DIRECT_403_RECOVERY_INTERVAL_MS = 25 * 60 * 60 * 1000

function isHttp403Probe(probe: Probe): boolean {
  return probe.status === 403 || /\bHTTP\s*403\b/i.test(probe.message ?? "")
}

/** 同一账号、凭据、模型做对照。探测不参与正常请求的 502 停用计数。 */
export function createRaccoonRetestService(
  pool: RaccoonProxyPoolService,
  accounts: Accounts,
  rpc: (method: string, payload: object, tag: string) => Promise<any>,
  logger?: { warn?: (message: string) => void; info?: (message: string) => void },
) {
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined
  const proxyById = (id: string) => pool.listEnabledProxyUrls().find((p) => p.id === id)

  async function probe(accountId: string, trace: ProbeTrace, modelId?: string, proxyId?: string): Promise<Probe> {
    const test = () => rpc("account.test", { accountId, provider: "raccoon", modelId }, "raccoon-proxy-retest")
    try {
      const result = proxyId
        ? await pool.runWithProxy(proxyId, accountId, test, trace)
        : await pool.runDirect(test, trace)
      if (!result?.modelId || (modelId && modelId !== result.modelId)) return failed("无法确认测试模型一致")
      if (result.ok && !(trace.status >= 200 && trace.status < 300)) return failed("未确认模型请求成功")
      return {
        ok: result.ok === true,
        modelId: result.modelId,
        ...(trace.status !== undefined ? { status: trace.status } : {}),
        message: result.message,
      }
    } catch (error) {
      return failed(error)
    }
  }

  async function baseline(accountId: string) {
    try {
      const { result, snapshot } = await pool.runDirect(() =>
        accounts.runTest<Probe>(accountId, (trace, previous) => probe(accountId, trace, previous?.modelId)),
      )
      return { direct: result, snapshot }
    } catch (error) {
      return { direct: failed(error) }
    }
  }

  async function compare(
    accountId: string,
    proxy: Proxy,
    getBaseline = baseline,
    active = () => true,
  ): Promise<AccountTest> {
    const { direct, snapshot } = await getBaseline(accountId)
    const proxyId = proxy.id
    const result: AccountTest = { accountId, nickname: snapshot?.entry.nickname, proxyId, direct, proxyDisabled: false }
    const unchanged = async () => {
      const live = await accounts.snapshot(accountId).catch(() => undefined)
      const current = proxyById(proxyId)
      return (
        active() &&
        live?.entry.credentialRef === snapshot.entry.credentialRef &&
        live.raw === snapshot.raw &&
        current?.url === proxy.url &&
        current.enabled === proxy.enabled
      )
    }
    if (!direct.ok || !snapshot) {
      if (snapshot && proxy.enabled && isHttp403Probe(direct) && (await unchanged())) {
        result.proxyDisabled = await pool.disableForFailure(
          proxyId,
          "账号直连返回 HTTP 403，已停用代理，25 小时后自动恢复检测",
          DIRECT_403_RECOVERY_INTERVAL_MS,
          1,
        )
      }
      return result
    }
    const changed = () => ({ ...result, proxied: failed("账号、凭据或代理配置已变化，请重新测试") })
    if (!(await unchanged())) return changed()
    const trace: ProbeTrace = {}
    const proxied = await probe(accountId, trace, direct.modelId, proxyId)
    if (!(await unchanged())) return changed()
    result.proxied = proxied
    if (proxied.ok || !proxy.enabled || proxied.modelId !== direct.modelId) return result

    // 限流、余额不足、请求参数、模型权限等不能归因于出口。对疑似出口故障再直连复核，
    // 避免测试期间恰好发生上游故障或凭据变更时停用代理。
    if (!trace.transportFailed && ![401, 403, 451, 502, 503, 504].includes(trace.status)) return result
    if (/额度|余额|限流|配额|仍受限|quota|credit|rate.limit|insufficient/i.test(proxied.message ?? "")) return result
    result.confirmation = await probe(accountId, {}, direct.modelId)
    if (result.confirmation.ok && (await unchanged())) {
      const reason = trace.transportFailed
        ? "指定代理连接失败，直连复核通过"
        : `指定代理返回 HTTP ${trace.status}，直连复核通过`
      result.proxyDisabled = await pool.disableForFailure(proxyId, reason)
    }
    return result
  }

  async function retestAccountOnProxy(accountId: string, proxyId: string) {
    const proxy = proxyById(proxyId)
    if (!proxy) throw new Error("未找到指定代理")
    const result = await compare(accountId, proxy)
    return { ...result, status: await pool.getStatusAsync() }
  }

  async function checkProxy(id: string, getBaseline = baseline, index = 0, active = () => true) {
    const proxy = proxyById(id)
    if (!proxy) throw new Error("未找到指定代理")
    const link = await pool.testProxy(id)
    if (!link.ok) return { ...link, connected: false, accountTest: undefined }
    const { accounts: all } = await pool.getStatusAsync()
    const available = all.filter((a) => a.enabled && (!a.boundProxyIds.length || a.boundProxyIds.includes(id)))
    const assigned = available.filter((a) => a.effectiveProxyId === id)
    const bound = available.filter((a) => a.effectiveProxyId !== id && a.boundProxyIds.includes(id))
    const free = available.filter((a) => a.effectiveProxyId !== id && !a.boundProxyIds.length)
    const offset = free.length ? index % free.length : 0
    let accountTest: AccountTest | undefined
    for (const account of [...assigned, ...bound, ...free.slice(offset), ...free.slice(0, offset)]) {
      if (!active()) throw new Error("恢复检测已取消")
      accountTest = await compare(account.accountId, proxy, getBaseline, active)
      if (accountTest.direct.ok) break
    }
    const ok = accountTest?.proxied?.ok === true
    const error = accountTest?.proxied?.message ?? accountTest?.direct.message ?? "代理连通，暂无可验证的账号"
    return { ...link, connected: true, ok, accountTest, ...(!ok ? { error } : {}) }
  }

  function batchBaseline() {
    // 一轮批测只对同一账号建立一次直连基准，避免账号数少时并发反复续期、消耗额度。
    const baselines = new Map<string, ReturnType<typeof baseline>>()
    const shared = (id: string) => {
      if (!baselines.has(id)) baselines.set(id, baseline(id))
      return baselines.get(id)!
    }
    return shared
  }

  async function testAllProxies() {
    const shared = batchBaseline()
    return pool.testAllProxies((id, index) => checkProxy(id, shared, index))
  }

  // 恢复期间始终保持停用，只允许本次探测使用该代理。手动和定时检测共用同一在途任务。
  const inflight = new Map<string, ReturnType<typeof checkRecovery>>()
  async function checkRecovery(id: string, target: ProxyRecovery, getBaseline: typeof baseline, index: number) {
    const active = () => !stopped && pool.recoveryTarget(id) === target
    let result: Awaited<ReturnType<typeof checkProxy>>
    try {
      result = await checkProxy(id, getBaseline, index, active)
    } catch (error) {
      if (active()) await pool.finishRecovery(id, target, "检测异常，将在下次重试")
      throw error
    }
    if (!active()) throw new Error("代理设置已变化，已忽略本次检测结果")
    let failure: string | undefined
    if (!result.connected) failure = "连通检测未通过"
    else if (!result.accountTest) failure = "暂无可验证的账号"
    else if (!result.accountTest.direct.ok) failure = "账号直连未通过"
    else if (!result.accountTest.proxied?.ok) failure = "指定代理下的账号重测未通过"
    const recovered = await pool.finishRecovery(id, target, failure)
    if (recovered) logger?.info?.(`[raccoon-proxy] 代理 ${id} 连续两次恢复检测通过，已重新启用`)
    return { ...result, recovered }
  }

  function recover(id: string, target: ProxyRecovery, getBaseline = baseline, index = 0) {
    const pending = inflight.get(id)
    if (pending) return pending
    const task = checkRecovery(id, target, getBaseline, index).finally(() => inflight.delete(id))
    inflight.set(id, task)
    return task
  }

  function testProxy(id: string) {
    const target = pool.recoveryTarget(id)
    return target ? recover(id, target) : checkProxy(id)
  }

  let running = false
  async function checkDue() {
    if (stopped || running) return
    running = true
    try {
      const targets = pool.dueRecoveryIds().map((id) => ({ id, target: pool.recoveryTarget(id) }))
      const shared = batchBaseline()
      // 串行处理同一批到期代理，限制后台检测对正常推理和积分的影响。
      for (const [index, { id, target }] of targets.entries()) {
        if (stopped) break
        if (!target || pool.recoveryTarget(id) !== target) continue
        try {
          await recover(id, target, shared, index)
        } catch {
          if (!stopped) logger?.warn?.(`[raccoon-proxy] 代理 ${id} 恢复检测未完成`)
        }
      }
    } finally {
      running = false
    }
  }

  function start() {
    if (timer) return
    stopped = false
    const tick = () => void checkDue().catch(() => logger?.warn?.("[raccoon-proxy] 自动恢复检查失败"))
    timer = setInterval(tick, 10_000)
    timer.unref?.()
    tick()
  }

  function stop() {
    stopped = true
    clearInterval(timer)
    timer = undefined
  }

  return { testProxy, testAllProxies, retestAccountOnProxy, start, stop }
}
