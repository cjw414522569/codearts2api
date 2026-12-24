/** Resin 管理接口提供容量，正向代理用 Platform.Account 建立粘性会话。 */
export interface ResinConfig {
  enabled: boolean
  apiUrl: string
  platform: string
  platformId: string
  adminToken: string
  proxyUrl: string
  useAdminToken: boolean
  proxyToken: string
  prefix: string
  intervalSeconds: number
}

interface Snapshot {
  routableNodeCount: number
  egressIpCount: number
  generatedAt: string
}

export interface ResinState extends ResinConfig {
  snapshot: Snapshot
  syncedAt: number
}

export interface ResinStatus extends Omit<ResinState, "adminToken" | "proxyToken"> {
  hasProxyToken: boolean
  nextSyncAt: number | null
  error?: string
}

export class ResinError extends Error {}
export const MAX_RESIN_SLOTS = 10_000

function endpoint(raw: string, proxy = false) {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ResinError("请填写完整的 Resin 地址")
  }
  const schemes = proxy ? ["http:", "https:", "socks5:", "socks5h:"] : ["http:", "https:"]
  if (
    !schemes.includes(url.protocol) ||
    !url.hostname ||
    url.port === "0" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname && url.pathname !== "/")
  )
    throw new ResinError("Resin 地址只需填写协议、主机和端口")
  return `${url.protocol}//${url.host}`
}

function settings(input: Partial<ResinConfig>, previous?: ResinState): ResinConfig {
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new ResinError("Resin 同步开关格式无效")
  for (const key of ["apiUrl", "proxyUrl", "platform", "prefix", "adminToken", "proxyToken"] as const) {
    const value = input[key]
    if (value !== undefined && typeof value !== "string") throw new ResinError(`Resin 配置字段 ${key} 格式无效`)
  }
  if (input.intervalSeconds !== undefined && typeof input.intervalSeconds !== "number") {
    throw new ResinError("同步间隔必须是整数")
  }
  const apiUrl = endpoint(input.apiUrl ?? previous?.apiUrl ?? "")
  const useAdminToken = input.useAdminToken ?? previous?.useAdminToken ?? true
  if (typeof useAdminToken !== "boolean") throw new ResinError("请确认是否复用管理令牌")
  const proxyUrl = endpoint(input.proxyUrl ?? (useAdminToken ? apiUrl : (previous?.proxyUrl ?? apiUrl)), true)
  if (useAdminToken && proxyUrl !== apiUrl) throw new ResinError("仅当管理地址和代理地址相同时可复用管理令牌")
  const platform = (input.platform ?? previous?.platform ?? "hk").trim()
  const prefix = (input.prefix ?? previous?.prefix ?? "raccoon-").trim()
  const intervalSeconds = input.intervalSeconds ?? previous?.intervalSeconds ?? 60
  if (!platform || /[.:\s/@]/.test(platform) || !/^[a-zA-Z0-9_-]{1,64}$/.test(prefix))
    throw new ResinError("请检查平台名称和会话前缀，前缀仅支持字母、数字、下划线和短横线")
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 10 || intervalSeconds > 86400)
    throw new ResinError("同步间隔须为 10 至 86400 秒之间的整数")
  // 修改目标地址时严禁把原地址的密钥发往新主机。
  const adminToken = input.adminToken?.trim() || (apiUrl === previous?.apiUrl ? previous.adminToken : "")
  const proxyToken = useAdminToken
    ? ""
    : (input.proxyToken ??
      (proxyUrl === previous?.proxyUrl && !previous.useAdminToken ? previous.proxyToken : undefined))
  if (!adminToken || /[\r\n]/.test(adminToken)) throw new ResinError("请填写 Resin 管理令牌，修改管理地址后需重新填写")
  if (typeof proxyToken !== "string")
    throw new ResinError("请填写正向代理密码或明确选择无密码，修改代理地址后需重新填写")
  return {
    enabled: true,
    apiUrl,
    proxyUrl,
    useAdminToken,
    adminToken,
    proxyToken,
    platform,
    prefix,
    intervalSeconds,
    platformId: "",
  }
}

export function resinProxyUrl(config: ResinConfig, slot: number) {
  const url = new URL(config.proxyUrl)
  url.username = encodeURIComponent(`${config.platform}.${config.prefix}${slot}`)
  url.password = encodeURIComponent(config.useAdminToken ? config.adminToken : config.proxyToken)
  return url.href.replace(/\/$/, "")
}

function parseSnapshot(platformId: string, data: any): Snapshot {
  const { routable_node_count: count, egress_ip_count: ips, generated_at: time } = data ?? {}
  if (
    data?.platform_id !== platformId ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > MAX_RESIN_SLOTS ||
    !Number.isSafeInteger(ips) ||
    ips < 0 ||
    ips > count ||
    typeof time !== "string" ||
    !Number.isFinite(Date.parse(time))
  )
    throw new ResinError("Resin 快照无效，已保留原代理")
  return { routableNodeCount: count, egressIpCount: ips, generatedAt: time }
}

async function readApi(config: ResinConfig, path: string, signal: AbortSignal) {
  const response = await fetch(config.apiUrl + "/api/v1/" + path, {
    headers: { authorization: "Bearer " + config.adminToken, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new ResinError(`Resin 接口返回 HTTP ${response.status}，已保留原代理`)
  }
  return response.json()
}

async function readState(
  config: ResinConfig,
  previous: ResinState | undefined,
  signal: AbortSignal,
  now: () => number,
): Promise<ResinState> {
  let platformId = config.platformId
  if (!platformId) {
    const platforms = (await readApi(config, "platforms", signal)) as { items?: { name: string; id: string }[] }
    const match = Array.isArray(platforms?.items) && platforms.items.find((item) => item?.name === config.platform)
    if (typeof match?.id !== "string" || !match.id) throw new ResinError("Resin 未找到该平台，请核对平台名称")
    platformId = match.id
  }
  const data = await readApi(
    config,
    "metrics/snapshots/platform-node-pool?platform_id=" + encodeURIComponent(platformId),
    signal,
  )
  const snapshot = parseSnapshot(platformId, data)
  if (
    previous?.apiUrl === config.apiUrl &&
    previous.platform === config.platform &&
    previous.platformId === platformId &&
    Date.parse(snapshot.generatedAt) < Date.parse(previous.snapshot.generatedAt)
  )
    throw new ResinError("Resin 返回了较早的快照，已保留原代理")
  return { ...config, platformId, snapshot, syncedAt: now() }
}

export function createResinSync(now: () => number, apply: (state: ResinState) => void, save: () => Promise<void>) {
  let state: ResinState | undefined
  let error: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let current: AbortController | undefined
  let pending: Promise<void> | undefined
  let started = false
  let nextSyncAt: number | null = null

  function restore(raw: ResinState | undefined) {
    state = undefined
    if (typeof raw?.platformId !== "string" || !raw.platformId || !raw.snapshot || !Number.isFinite(raw.syncedAt))
      return
    try {
      const config = settings(raw)
      const snapshot = parseSnapshot(raw.platformId, {
        platform_id: raw.platformId,
        routable_node_count: raw.snapshot.routableNodeCount,
        egress_ip_count: raw.snapshot.egressIpCount,
        generated_at: raw.snapshot.generatedAt,
      })
      state = { ...config, enabled: raw.enabled === true, platformId: raw.platformId, snapshot, syncedAt: raw.syncedAt }
    } catch {
      /* 配置损坏时不创建任何 Resin 代理 */
    }
  }

  function status(): ResinStatus | undefined {
    if (!state) return
    const {
      enabled,
      apiUrl,
      platform,
      platformId,
      proxyUrl,
      useAdminToken,
      prefix,
      intervalSeconds,
      snapshot,
      syncedAt,
    } = state
    return {
      enabled,
      apiUrl,
      platform,
      platformId,
      proxyUrl,
      useAdminToken,
      prefix,
      intervalSeconds,
      snapshot,
      syncedAt,
      hasProxyToken: !!state.proxyToken,
      nextSyncAt,
      error,
    }
  }

  function schedule(delay?: number) {
    clearTimeout(timer)
    nextSyncAt = null
    if (!started || !state?.enabled) return
    const ms = delay ?? state.intervalSeconds * 1000
    nextSyncAt = now() + ms
    timer = setTimeout(() => void sync().catch(() => {}), ms)
    timer.unref?.()
  }

  function run(input?: Partial<ResinConfig>) {
    if (!input && pending) return pending
    if (!input && !state?.enabled) return Promise.reject(new ResinError("尚未启用 Resin 同步"))
    current?.abort()
    clearTimeout(timer)
    nextSyncAt = null
    const controller = new AbortController()
    current = controller
    const previous = state
    const job = async () => {
      try {
        let next: ResinState
        if (input?.enabled === false) {
          if (!previous) return
          next = { ...previous, enabled: false }
        } else {
          const config = input ? settings(input, previous) : previous!
          next = await readState(config, previous, controller.signal, now)
        }
        controller.signal.throwIfAborted()
        apply(next)
        state = next
        error = undefined
        await save()
      } catch (err) {
        if (controller.signal.aborted) throw new ResinError("本次 Resin 同步已取消")
        error = err instanceof ResinError ? err.message : "Resin 同步失败，请检查网络、接口响应及存储状态"
        throw new ResinError(error)
      }
    }
    pending = job().finally(() => {
      if (current !== controller) return
      pending = undefined
      current = undefined
      schedule()
    })
    return pending
  }
  function sync() {
    return run()
  }
  return {
    restore,
    state: () => state,
    status,
    sync,
    configure: (patch: Partial<ResinConfig>) => run(patch),
    start() {
      if (started) return
      started = true
      schedule(0)
    },
    stop() {
      started = false
      current?.abort()
      schedule()
    },
  }
}
