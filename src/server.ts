/**
 * 对外 HTTP 服务 —— 基于 **Express** 的路由编排层。
 * 具体职责在 `src/http/*`：security / body / admin-login / gateway / frontend。
 * 管理端 handler（dashboard/callers/models/oauth-relay）以 Express 中间件方式挂载；
 * `/v1/*` 仍以原始 handler 调用（streaming + caller-gate 记账保持不变）。
 */
import { createServer } from "node:http"

import cookieParser from "cookie-parser"
import express from "express"

import { LoginThrottle } from "./modules/auth/auth.service.ts"
import { createErrorHandler } from "./http/error.ts"
import { createCallersController } from "./modules/callers/callers.controller.ts"
import { createCallersService } from "./modules/callers/callers.service.ts"
import { createDashboardController } from "./modules/dashboard/dashboard.controller.ts"
import { createAdminGuard } from "./http/admin-guard.ts"
import { createAuthRouter } from "./modules/auth/login.controller.ts"
import { readBody } from "./http/body.ts"
import { serveFrontend } from "./modules/frontend/frontend.controller.ts"
import { createGatewayController } from "./modules/gateway/gateway.controller.ts"
import { providerIds, readGatewayState } from "./modules/gateway/gateway.service.ts"
import { send, sendAdmin, sendAdminJson } from "./http/security.ts"
import { createModelsController } from "./modules/models/models.controller.ts"
import { createModelsService } from "./modules/models/models.service.ts"
import { createOAuthRelay } from "./modules/oauth-relay/oauth-relay.controller.ts"
import {
  createAutoDisable502Service,
  createCredentialResolver,
  isHttp502Error,
} from "./modules/auto-disable/auto-disable-502.service.ts"
import { createCreditsCacheService } from "./modules/credits-cache/credits-cache.service.ts"
import { createRaccoonProxyController } from "./modules/raccoon-proxy/raccoon-proxy.controller.ts"
import { createRaccoonAutoRegisterController } from "./modules/raccoon-auto-register/raccoon-auto-register.controller.ts"
import { createRaccoonAutoRegisterService } from "./modules/raccoon-auto-register/raccoon-auto-register.service.ts"
import { createRaccoonReplenishService } from "./modules/raccoon-auto-register/raccoon-replenish.service.ts"
import { createRaccoonProxyPoolService } from "./modules/raccoon-proxy/raccoon-proxy.service.ts"
import { CARRIER_PATH, JET_HUB_ENDPOINT, JET_HUB_PATH, rpcEnvelope } from "./core/upstream.ts"
import { resolvePort } from "./config/env.ts"

/** node req/res ↔ WHATWG Request/Response 适配。 */
async function toWebRequest(request, href) {
  const headers = new Headers()
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const item of value) headers.append(key, item)
    else headers.set(key, value as string)
  }
  const method = request.method ?? "GET"
  const body = method === "GET" || method === "HEAD" ? undefined : await readBody(request)
  return new Request(href, { method, headers, body, ...(body === undefined ? {} : { duplex: "half" }) })
}

async function sendWebResponse(response, web) {
  const headers = {}
  web.headers.forEach((value, key) => {
    headers[key] = value
  })
  response.writeHead(web.status, headers)
  response.end(Buffer.from(await web.arrayBuffer()))
}

/**
 * 创建 HTTP 服务。
 * @param host { logger, home, routes, handleRpc, ctx }
 * @param options { logger, proxyGateway, adminAuth, adminKey, callerGate, upstreamTimeoutMs }
 */
export async function createHttpServer(host, options: any = {}) {
  const proxyGateway = options.proxyGateway === true
  const callerGate = options.callerGate ?? null
  const logger = options.logger
  const callersService = createCallersService({ home: host.home, logger })
  const callerAdmin = createCallersController({ service: callersService })
  const raccoonAutoRegister =
    host.raccoonAutoRegister ??
    (await (async () => {
      const svc = createRaccoonAutoRegisterService({ home: host.home, logger })
      await svc.load()
      return svc
    })())
  const oauthRelay = createOAuthRelay({
    logger,
    raccoonAutoRegisterScript: () => raccoonAutoRegister.buildLoginPageScript(),
  })
  const raccoonProxyPool =
    host.raccoonProxyPool ??
    (await (async () => {
      const svc = createRaccoonProxyPoolService({
        home: host.home,
        logger,
        resolveCredential: createCredentialResolver(host.ctx),
      })
      await svc.load()
      return svc
    })())
  /** 账号被自动停用后触发补号检查（在自动补号服务创建后赋值）。 */
  let onRaccoonAccountDisabled: (() => void) | null = null
  const autoDisable502 =
    host.autoDisable502 ??
    createAutoDisable502Service({
      home: host.home,
      logger,
      resolveCredential: createCredentialResolver(host.ctx),
      disableAccount: async (accountId) => {
        const route = host.routes?.get?.(JET_HUB_PATH)
        if (route === undefined) return
        await route.fetch(
          new Request(`http://127.0.0.1${JET_HUB_PATH}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              rpcEnvelope("account.update", { accountId, patch: { enabled: false } }, "auto-disable-502"),
            ),
          }),
        )
        onRaccoonAccountDisabled?.()
      },
    })
  const creditsCache = createCreditsCacheService({
    home: host.home,
    logger,
    onHttp502Account: ({ provider, accountId, error }) =>
      autoDisable502.disableAccountOn502({ provider, accountId, reason: `积分查询返回 502：${error}` }),
    onAccountSuccess: ({ accountId }) => autoDisable502.resetAccountCounter(accountId),
  })
  await creditsCache.load()
  const adminAuthEnabled = options.adminAuth !== false

  /** 管理密钥（读到就不变；null 表示鉴权已关闭）。 */
  let adminKey = typeof options.adminKey === "string" && options.adminKey !== "" ? options.adminKey : null
  if (adminAuthEnabled && adminKey === null) {
    const { loadOrCreateAdminKey } = await import("./modules/auth/auth.service.ts")
    const loaded = await loadOrCreateAdminKey(host.home)
    adminKey = loaded.value
    if (loaded.generated) {
      logger?.info?.(`[admin-auth] 已生成管理密钥（仅本次打印，之后请查看文件）：${loaded.value}`)
      logger?.info?.(`[admin-auth] 密钥文件：${loaded.path}`)
    } else if (loaded.fromEnv) {
      logger?.info?.("[admin-auth] 管理密钥取自 CODEARTS2API_ADMIN_KEY 环境变量")
    } else {
      logger?.info?.(`[admin-auth] 管理密钥文件：${loaded.path}`)
    }
  } else if (!adminAuthEnabled) {
    logger?.warn?.(
      "[admin-auth] ⚠️ 管理端鉴权已被 CODEARTS2API_ADMIN_AUTH=0 关闭 —— /admin 与 /api/jet-hub 对任何能访问该端口的人开放。",
    )
  }
  const adminKeyEnabled = () => adminAuthEnabled && typeof adminKey === "string" && adminKey !== ""

  // 管理端 RPC（dashboard/models 共用）：直接打在插件路由上，不走网络。
  const rawAdminRpc = async (method, payload, tag) => {
    const route = host.routes.get(JET_HUB_PATH)
    if (route === undefined) throw new Error("jet-hub 路由未注册")
    const web = await route.fetch(
      new Request(`http://127.0.0.1${JET_HUB_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(rpcEnvelope(method, payload ?? {}, tag)),
      }),
    )
    const parsed = await web.json()
    if (parsed?.result?.error !== undefined) {
      const errObj = parsed.result.error
      const message = typeof errObj === "object" && errObj !== null && "message" in errObj ? errObj.message : errObj
      throw new Error(String(message))
    }
    if (parsed?.result?.ok === true) return parsed.result.value
    if (parsed?.result?.value === undefined) throw new Error(parsed?.result?.message ?? "空响应")
    return parsed.result.value
  }

  const raccoonProxyAdmin = createRaccoonProxyController({
    service: raccoonProxyPool,
    cancelLogin: async (accountId) => {
      const normalizedId = accountId.trim()
      if (!normalizedId) return { accountId: normalizedId, deleted: false, reason: "账号 id 不能为空" }

      // 只从 Raccoon 列表中寻找目标，避免这个宿主层清理接口被拿来删除其它渠道账号。
      const listed: any = await rawAdminRpc("account.list", { provider: "raccoon" }, "raccoon-login-cancel")
      const account = Array.isArray(listed?.accounts)
        ? listed.accounts.find((entry: any) => entry?.id === normalizedId && entry?.provider === "raccoon")
        : undefined
      if (!account) {
        return { accountId: normalizedId, deleted: false, reason: "账号不存在或不是 Raccoon 账号" }
      }

      // 删除会连带清除 credentialRef。只有明确确认凭据不存在或为空，才允许删除。
      // 读取异常按保守策略保留账号，避免把已登录账号误删。
      const resolveCredential = createCredentialResolver(host.ctx)
      if (!resolveCredential || typeof account.credentialRef !== "string" || !account.credentialRef.trim()) {
        return { accountId: normalizedId, deleted: false, reason: "无法确认账号凭据状态，已保留账号" }
      }
      let rawCredential: string | undefined
      try {
        rawCredential = await resolveCredential(account.credentialRef)
      } catch {
        return { accountId: normalizedId, deleted: false, reason: "读取账号凭据失败，已保留账号" }
      }
      if (typeof rawCredential === "string" && rawCredential.trim() !== "") {
        return { accountId: normalizedId, deleted: false, reason: "账号凭据已存在，已保留账号" }
      }

      // 登录落库与窗口关闭可能同时发生，再读一次缩小竞态窗口。
      try {
        const latestCredential = await resolveCredential(account.credentialRef)
        if (typeof latestCredential === "string" && latestCredential.trim() !== "") {
          return { accountId: normalizedId, deleted: false, reason: "账号凭据已存在，已保留账号" }
        }
      } catch {
        return { accountId: normalizedId, deleted: false, reason: "读取账号凭据失败，已保留账号" }
      }

      await rawAdminRpc("account.delete", { accountId: normalizedId }, "raccoon-login-cancel")
      creditsCache.invalidateProvider("raccoon", normalizedId)
      return { accountId: normalizedId, deleted: true }
    },
    retestAccountOnProxy: async (accountId, proxyId) => {
      const test = async () => rawAdminRpc("account.test", { accountId, provider: "raccoon" }, "raccoon-proxy-retest")
      let direct: any
      try {
        direct = await raccoonProxyPool.runDirect(test)
      } catch (error) {
        direct = { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
      if (direct?.ok !== true) {
        return {
          accountId,
          proxyId,
          direct: {
            ok: false,
            ...(typeof direct?.modelId === "string" ? { modelId: direct.modelId } : {}),
            message: typeof direct?.message === "string" ? direct.message : "账号直连测试未通过",
          },
          proxyDisabled: false,
          status: await raccoonProxyPool.getStatusAsync(),
        }
      }

      let proxied: any
      try {
        proxied = await raccoonProxyPool.runWithProxy(proxyId, accountId, test)
      } catch (error) {
        proxied = { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
      let proxyDisabled = false
      if (proxied?.ok !== true) {
        await raccoonProxyPool.updateProxy(proxyId, { enabled: false })
        proxyDisabled = true
      }
      return {
        accountId,
        proxyId,
        direct: {
          ok: true,
          ...(typeof direct?.modelId === "string" ? { modelId: direct.modelId } : {}),
          ...(typeof direct?.message === "string" ? { message: direct.message } : {}),
        },
        proxied: {
          ok: proxied?.ok === true,
          ...(typeof proxied?.modelId === "string" ? { modelId: proxied.modelId } : {}),
          ...(typeof proxied?.message === "string" ? { message: proxied.message } : {}),
        },
        proxyDisabled,
        status: await raccoonProxyPool.getStatusAsync(),
      }
    },
  })
  const adminRpc = async (method, payload, tag) => {
    if (method === "credits.balances") {
      return creditsCache.query(payload ?? {}, (nextPayload) =>
        nextPayload?.force === true
          ? raccoonProxyPool.runWithBalanceBypass(() => rawAdminRpc(method, nextPayload, tag))
          : rawAdminRpc(method, nextPayload, tag),
      )
    }
    return rawAdminRpc(method, payload, tag)
  }

  const raccoonReplenish = createRaccoonReplenishService({
    home: host.home,
    logger,
    callbacks: {
      createAccount: async () => {
        const value: any = await rawAdminRpc("account.create", { provider: "raccoon" }, "raccoon-replenish")
        if (!value || typeof value.accountId !== "string" || typeof value.loginUrl !== "string") {
          throw new Error("上游未返回有效的 Raccoon 登录会话")
        }
        return { accountId: value.accountId, loginUrl: value.loginUrl }
      },
      deleteAccount: async (accountId) => {
        await rawAdminRpc("account.delete", { accountId }, "raccoon-replenish")
        creditsCache.invalidateProvider("raccoon", accountId)
      },
      countEnabledAccounts: async () => {
        const listed: any = await rawAdminRpc("account.list", { provider: "raccoon" }, "raccoon-replenish")
        const accounts = Array.isArray(listed?.accounts) ? listed.accounts : []
        return accounts.filter((a: any) => a && a.enabled !== false).length
      },
      listProxies: async () =>
        raccoonProxyPool.listEnabledProxyUrls().map((p: any) => ({ id: p.id, url: p.url, enabled: p.enabled })),
      pickProxy: async () => {
        const status = await raccoonProxyPool.getStatusAsync()
        const healthy = status.proxies.filter((p: any) => p.enabled && p.healthy)
        if (healthy.length > 0) return healthy[0].id
        const enabled = status.proxies.filter((p: any) => p.enabled)
        return enabled.length > 0 ? enabled[0].id : null
      },
      setForcedProxy: (proxyId) => raccoonProxyPool.setForcedProxy(proxyId),
      localOrigin: () => `http://127.0.0.1:${resolvePort()}`,
      adminSessionCookie: async () => {
        if (!adminKeyEnabled() || typeof adminKey !== "string") return null
        const { sessionToken, SESSION_COOKIE } = await import("./modules/auth/auth.service.ts")
        return { name: SESSION_COOKIE, value: sessionToken(adminKey) }
      },
      isAutoRegisterReady: () => raccoonAutoRegister.isEnabled(),
    },
  })
  await raccoonReplenish.load()
  onRaccoonAccountDisabled = () => {
    void raccoonReplenish
      .checkAndTrigger()
      .catch((error) => logger?.warn?.(`[raccoon-replenish] 停用后触发补号检查失败：${String(error)}`))
  }
  const raccoonAutoRegisterAdmin = createRaccoonAutoRegisterController({
    service: raccoonAutoRegister,
    replenish: raccoonReplenish,
  })

  const dashboardAdmin = createDashboardController({
    dataDir: host.home,
    rpc: (method, payload) => adminRpc(method, payload, "dashboard"),
    gateway: async () => {
      const state = await readGatewayState(host)
      return { ok: state?.running === true && state?.enabled !== false, gateway: state, providers: providerIds(host) }
    },
    logger,
  })
  const modelsService = createModelsService({ rpc: (method, payload) => adminRpc(method, payload, "models"), logger })
  const modelsAdmin = createModelsController({ service: modelsService })

  const throttle = new LoginThrottle()
  const { proxyToGateway } = createGatewayController({
    host,
    callerGate,
    logger,
    upstreamTimeoutMs: options.upstreamTimeoutMs,
  })
  const authRouter = createAuthRouter({ adminKeyEnabled, adminKey, throttle, logger })
  const adminGuard = createAdminGuard({ adminKeyEnabled, adminKey, throttle })

  const app = express()
  app.disable("x-powered-by")
  // 大小写敏感：防止 /API/JET-HUB、/ADMIN/... 之类的变体绕过路由级鉴权；
  // 受保护前缀另有 caseSensitive:false 的兜底中间件（见下方 protectedApi）。
  app.set("case sensitive routing", true)
  app.use(cookieParser())

  const urlOf = (req) => new URL(req.originalUrl ?? req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`)
  const a = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next)
  }
  // 健康检查（无鉴权）
  app.get(
    "/healthz",
    a(async (req, res) => {
      const gateway = await readGatewayState(host)
      sendAdminJson(res, 200, {
        ok: true,
        home: host.home,
        routes: [...host.routes.keys()],
        providers: providerIds(host),
        proxyGateway,
        adminAuth: adminKeyEnabled(),
        gateway,
      })
    }),
  )

  // 登录 / 登出 / 会话（公开）
  app.use("/admin", authRouter)

  // 首页与 /admin 等价 → /admin/
  app.get("/", (req, res) => sendAdmin(res, 302, "", { location: "/admin/" }))

  // /v1/* 反代（自带 Bearer 鉴权；保留 streaming + caller-gate）
  app.use("/v1", (req, res, next) => {
    if (!proxyGateway) {
      sendAdminJson(res, 404, {
        error: {
          message:
            "/v1/* 在本端口不可用：已通过 PROXY_GATEWAY=0 关闭反代。请改为直连插件网关（默认 127.0.0.1:8326，地址见 /healthz），或去掉 PROXY_GATEWAY=0 后重启。",
          type: "invalid_request_error",
          code: "proxy_disabled",
        },
      })
      return
    }
    proxyToGateway(req, res, urlOf(req)).catch(next)
  })

  // 验证码载体页（放行）
  app.all(
    CARRIER_PATH,
    a(async (req, res) => {
      const outcome = await host.handleRpc(CARRIER_PATH, await toWebRequest(req, urlOf(req).href))
      if (outcome === undefined) {
        send(res, 404, "载体页未注册")
        return
      }
      await sendWebResponse(res, outcome)
    }),
  )

  // 受保护前缀的大小写不敏感兜底：Express 路由 case-sensitive 后，大写变体不会被下面的小写
  // 路由命中，但也绝不能落到 SPA；这里统一按前缀跑鉴权中间件（仍返回 401/302，而不是 200 页面）。
  const protectedApi = express.Router({ caseSensitive: false })
  protectedApi.use(
    [
      "/api/jet-hub",
      "/relay",
      "/admin/callers/api",
      "/admin/dashboard/api",
      "/admin/models/api",
      "/admin/oauth-relay",
      "/admin/raccoon-proxy/api",
      "/admin/raccoon-auto-register/api",
    ],
    adminGuard,
  )
  app.use(protectedApi)

  // 调用方管理：只路由 API（/admin/callers/api）。页面由前端 SPA 提供，
  // 避免 caller-admin 里的旧独立页（PAGE_PATH=/admin/callers）抢先响应 SPA 路由。
  const adminApi = express.Router()
  adminApi.use("/callers/api", adminGuard, callerAdmin.router)
  adminApi.use("/dashboard/api", adminGuard, dashboardAdmin.router)
  adminApi.use("/models/api", adminGuard, modelsAdmin.router)
  adminApi.use("/oauth-relay", adminGuard, oauthRelay.replayRouter)
  adminApi.use("/raccoon-proxy/api", adminGuard, raccoonProxyAdmin.router)
  adminApi.use("/raccoon-auto-register/api", adminGuard, raccoonAutoRegisterAdmin.router)
  app.use("/admin", adminApi)
  app.use("/relay", adminGuard, oauthRelay.relayRouter)

  const CREDITS_INVALIDATING_METHODS = new Set([
    "account.add",
    "account.delete",
    "account.import",
    "account.restore",
    "account.refresh",
    "credits.claimAll",
    "onboarding.claim",
  ])

  // Jet Hub 管理 RPC
  app.all(
    JET_HUB_PATH,
    adminGuard,
    a(async (req, res) => {
      const webRequest = await toWebRequest(req, urlOf(req).href)
      let parsedRpc: any = null
      if ((req.method ?? "GET").toUpperCase() === "POST") {
        try {
          parsedRpc = await webRequest.clone().json()
        } catch {
          parsedRpc = null
        }
      }

      if (
        parsedRpc &&
        parsedRpc.method === JET_HUB_ENDPOINT &&
        parsedRpc.payload &&
        parsedRpc.payload.method === "credits.balances"
      ) {
        const rpcId = parsedRpc.rpcId ?? "rpc"
        try {
          const value = await creditsCache.query(parsedRpc.payload.payload ?? {}, async (nextPayload) => {
            const runUpstream = async () => {
              const upstreamReq = new Request(urlOf(req).href, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(rpcEnvelope("credits.balances", nextPayload ?? {}, rpcId)),
              })
              const upstreamRes = await host.handleRpc(JET_HUB_PATH, upstreamReq)
              if (upstreamRes === undefined) throw new Error("Jet Hub 端点未注册")
              const upstreamJson: any = await upstreamRes.json()
              if (upstreamJson?.result?.ok === true) return upstreamJson.result.value
              const errMsg = upstreamJson?.result?.error?.message ?? upstreamJson?.result?.error ?? "积分查询失败"
              throw new Error(String(errMsg))
            }
            return nextPayload?.force === true ? raccoonProxyPool.runWithBalanceBypass(runUpstream) : runUpstream()
          })
          sendAdminJson(res, 200, { type: "server-response", rpcId, result: { ok: true, value } })
        } catch (err: any) {
          sendAdminJson(res, 200, {
            type: "server-response",
            rpcId,
            result: { ok: false, error: { message: err?.message ?? String(err) } },
          })
        }
        return
      }

      const rpcMethodForBypass =
        parsedRpc?.method === JET_HUB_ENDPOINT && typeof parsedRpc?.payload?.method === "string"
          ? parsedRpc.payload.method
          : ""
      const outcome =
        rpcMethodForBypass === "credits.claimAll" || rpcMethodForBypass === "onboarding.claim"
          ? await raccoonProxyPool.runWithBalanceBypass(() => host.handleRpc(JET_HUB_PATH, webRequest))
          : await host.handleRpc(JET_HUB_PATH, webRequest)
      if (outcome === undefined) {
        sendAdminJson(res, 404, { error: "Jet Hub 端点未注册" })
        return
      }

      if (parsedRpc?.method === JET_HUB_ENDPOINT && typeof parsedRpc?.payload?.method === "string") {
        const rpcMethod = parsedRpc.payload.method
        const rpcPayload = parsedRpc.payload.payload ?? {}
        if (CREDITS_INVALIDATING_METHODS.has(rpcMethod)) {
          const provider = typeof rpcPayload.provider === "string" ? rpcPayload.provider : undefined
          const deletedId =
            rpcMethod === "account.delete" && typeof rpcPayload.accountId === "string"
              ? rpcPayload.accountId
              : undefined
          creditsCache.invalidateProvider(provider, deletedId)
        } else if (rpcMethod === "account.test" && typeof rpcPayload.accountId === "string") {
          try {
            const testJson: any = await outcome.clone().json()
            const val = testJson?.result?.value
            const msg = val?.ok === false ? val?.message : testJson?.result?.error?.message
            if (isHttp502Error(msg)) {
              const provider = typeof rpcPayload.provider === "string" ? rpcPayload.provider : undefined
              await autoDisable502.disableAccountOn502({
                accountId: rpcPayload.accountId,
                provider,
                reason: `账号测试返回 502：${msg}`,
              })
            } else if (val?.ok === true) {
              autoDisable502.resetAccountCounter(rpcPayload.accountId)
            }
          } catch {
            /* 忽略非 JSON 响应 */
          }
        }
      }

      await sendWebResponse(res, outcome)
    }),
  )

  // 前端 dist/（assets + SPA 回退）
  app.use(
    a(async (req, res, next) => {
      if (await serveFrontend(req, res, urlOf(req).pathname)) return
      next()
    }),
  )

  // 404
  app.use((req, res) => {
    if (!res.headersSent) sendAdminJson(res, 404, { error: "not found" })
  })

  // 统一错误处理
  app.use(createErrorHandler(logger))

  return createServer(app)
}
