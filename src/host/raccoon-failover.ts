import type { GenerateOptions, LlmAdapter, LlmRuntime, StreamChunk } from "@deepseek-ai/dsh-llm"
import { AsyncLocalStorage } from "node:async_hooks"

import type { AutoDisable502Service } from "../modules/auto-disable/auto-disable-502.service.ts"

const PROVIDER = "raccoon"
const MAX_ATTEMPTS = 8

interface Entry {
  id: string
  provider: string
  enabled: boolean
  credentialRef: string
}

interface Selection {
  entry: Entry
  credential: { access_token?: string; refresh_token?: string }
}

interface AccountPool {
  getAvailableAccount(
    provider: string,
    model: string,
    exclude?: ReadonlySet<string>,
    start?: string,
  ): Promise<Selection | null>
  findAccount(id: string): Entry | undefined
  findAccountIdByCredential(provider: string, identity: string): Promise<string>
}

interface Attempt {
  model: string
  skipped: Set<string>
  selected?: Selection
  authStatus?: 401 | 403
  failure?: "refresh" | "invalid" | "502" | "proxy"
}

/**
 * 只包真实的 Raccoon 推理适配器。上游自己处理限流、额度和认证后的轮换，
 * 但续期抛错会在进入轮换之前中断。重开原适配器让它按新账号重新准备
 * IAM、组织头、代理和记账。后台续期、账号重测均不经过此处。
 */
export function installRaccoonFailover(
  llm: LlmRuntime,
  {
    autoDisable502,
    resolveCredential,
    disableAccount,
    logger,
  }: {
    autoDisable502: AutoDisable502Service
    resolveCredential: (ref: string) => Promise<string | undefined>
    disableAccount: (accountId: string) => Promise<void>
    logger: { warn?: (message: string) => void }
  },
) {
  const scope = new AsyncLocalStorage<Attempt>()
  let pool: AccountPool

  function attachPool(accountPool: AccountPool) {
    if (typeof accountPool?.getAvailableAccount !== "function" || typeof accountPool.findAccount !== "function") {
      throw new Error("上游账号池接口不匹配，无法为 Raccoon 自动切换账号")
    }
    pool = accountPool
    const identify = pool.findAccountIdByCredential.bind(pool)
    pool.findAccountIdByCredential = async (provider, token) => {
      const selected = scope.getStore()?.selected
      if (provider === PROVIDER && selected?.credential?.access_token === token) return selected.entry.id
      return identify(provider, token)
    }
    const select = pool.getAvailableAccount.bind(pool)
    pool.getAvailableAccount = async (provider, model, excluded, start) => {
      const attempt = scope.getStore()
      if (provider !== PROVIDER || !attempt) return select(provider, model, excluded, start)
      // 上游 refresh 闭包会用空模型重新选号。锁定刚才实际选中的账号，
      // 避免误刷/误停因当前模型限流而被跳过的列表首号。
      if (!model && attempt.selected) {
        attempt.failure = "refresh"
        return attempt.selected
      }
      if (model !== attempt.model) return select(provider, model, excluded, start)
      // 合并上游已试过的账号，避免下一轮重新命中它们。
      for (const id of excluded ?? []) attempt.skipped.add(id)
      attempt.authStatus = undefined
      attempt.failure = undefined
      const selected = await select(provider, model, attempt.skipped, start)
      attempt.selected = selected ?? undefined
      const token = selected?.credential?.access_token
      if (selected && (typeof token !== "string" || !token.trim())) {
        attempt.failure = "invalid"
        throw new Error("Raccoon 账号凭据缺少 access_token，请重新登录")
      }
      return selected
    }
  }

  async function stillCurrent({ entry, credential }: Selection): Promise<boolean> {
    // 慢请求期间可能已重新登录、删除账号或由另一个请求完成续期。
    const raw = await resolveCredential(entry.credentialRef)
    if (!raw) return false
    const current = JSON.parse(raw)
    const live = pool.findAccount(entry.id)
    return (
      live?.enabled === true &&
      live.provider === PROVIDER &&
      live.credentialRef === entry.credentialRef &&
      current?.access_token === credential?.access_token &&
      current?.refresh_token === credential?.refresh_token
    )
  }

  async function disableExpired(selected: Selection) {
    const { entry } = selected
    try {
      if (!(await stillCurrent(selected))) return
      await disableAccount(entry.id)
      autoDisable502.resetAccountCounter(entry.id)
      logger.warn?.(`[auto-disable] Raccoon 账号 ${entry.id} 登录凭据失效，已停用，请重新登录`)
    } catch {
      logger.warn?.(`[auto-disable] Raccoon 账号 ${entry.id} 停用失败，本次请求跳过该账号`)
    }
  }

  async function* stream(options: GenerateOptions, open: () => AsyncIterable<StreamChunk>) {
    const skipped = new Set<string>()
    const unrefreshable: Selection[] = []
    let pending502: Selection | undefined
    for (;;) {
      const attempt: Attempt = { model: options.model, skipped }
      const iterator = open()[Symbol.asyncIterator]()
      let first: IteratorResult<StreamChunk>
      try {
        // 异步生成器在 next() 才真正执行。只在第一帧前允许重试。
        first = await scope.run(attempt, () => iterator.next())
      } catch (error) {
        const selected = attempt.selected
        if (!selected || options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error
        if (attempt.failure === "refresh") {
          if (error instanceof Error && error.name === "RefreshTokenExpiredError") {
            // 无续期令牌时，403 可能只是模型权限不足。401 也可能来自全站鉴权故障，
            // 只有同一请求换号成功才确认该号不可用。已过期或服务端拒绝续期则直接停用。
            const refresh = selected.credential.refresh_token
            if (attempt.authStatus && (typeof refresh !== "string" || !refresh.trim())) {
              if (attempt.authStatus === 401) unrefreshable.push(selected)
            } else {
              await disableExpired(selected)
            }
          }
          // 临时续期失败仅对本次请求排除。
        } else if (attempt.failure === "invalid") {
          await disableExpired(selected)
        } else if (attempt.failure === "502") {
          if (pending502) {
            // 同一请求在两个账号上都失败，不能归因到单个账号。
            autoDisable502.pauseRaccoon()
            throw error
          }
          pending502 = selected
        } else if (attempt.failure !== "proxy") {
          throw error
        }
        skipped.add(selected.entry.id)
        if (skipped.size >= MAX_ATTEMPTS || !(await pool.getAvailableAccount(PROVIDER, options.model, skipped)))
          throw error
        options.signal?.throwIfAborted()
        continue
      }
      if (first.done) return
      if (attempt.selected) autoDisable502.resetAccountCounter(attempt.selected.entry.id)
      // 备用账号已经开始输出才确认首号的 502，避免上游故障逐次耗尽整池。
      if (
        pending502 &&
        attempt.selected &&
        pending502.entry.id !== attempt.selected.entry.id &&
        (await stillCurrent(pending502).catch(() => false))
      ) {
        await autoDisable502.disableAccountOn502({
          accountId: pending502.entry.id,
          provider: PROVIDER,
          reason: "对话返回 HTTP 502，换号成功",
        })
      }
      for (const account of unrefreshable) await disableExpired(account)
      let step: IteratorResult<StreamChunk> = first
      try {
        while (!step.done) {
          yield step.value
          step = await iterator.next()
        }
      } finally {
        if (!step.done) await iterator.return?.()
      }
      return
    }
  }

  const register = llm.registerAdapter
  llm.registerAdapter = function (providers, adapter) {
    if (providers.length !== 1 || providers[0] !== PROVIDER) return register.call(this, providers, adapter)
    // LlmRuntime 既支持直接 stream，也支持 prepareCall 返回的闭包。
    const wrapped = new Proxy(adapter, {
      get(target, property) {
        if (property === "stream") {
          return (options: GenerateOptions) => stream(options, () => target.stream(options))
        }
        if (property === "prepareCall") {
          return async (...args: Parameters<LlmAdapter["prepareCall"]>) => {
            const call = await target.prepareCall(...args)
            return { ...call, stream: (options: GenerateOptions) => stream(options, () => call.stream(options)) }
          }
        }
        return Reflect.get(target, property, target)
      },
    })
    return register.call(this, providers, wrapped)
  }

  function onAuthRejected(token: string, status: 401 | 403) {
    const attempt = scope.getStore()
    if (attempt?.selected?.credential?.access_token === token) attempt.authStatus = status
  }

  function onProxyUnavailable(accountId: string) {
    const attempt = scope.getStore()
    if (attempt?.selected?.entry.id === accountId) attempt.failure = "proxy"
  }

  async function onHttp502(info: { accessToken: string; url: string; accountId?: string }) {
    const attempt = scope.getStore()
    if (attempt?.selected && new URL(info.url).pathname.endsWith("/chat/completions")) {
      if (attempt.selected.credential.access_token === info.accessToken) attempt.failure = "502"
      return
    }
    if (info.accountId) {
      await autoDisable502.disableAccountOn502({
        accountId: info.accountId,
        provider: PROVIDER,
        reason: "上游返回 HTTP 502",
      })
    } else {
      await autoDisable502.disableRaccoonByTokenOn502(info)
    }
  }

  return {
    attachPool,
    onHttp502,
    onAuthRejected,
    onProxyUnavailable,
    currentAccountId: () => scope.getStore()?.selected?.entry.id,
  }
}
