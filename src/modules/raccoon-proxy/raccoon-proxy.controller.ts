/** Raccoon (商汤) 代理池 REST 控制器（挂在 /admin/raccoon-proxy/api 下）。 */
import express from "express"

import { AppError } from "../../core/errors.ts"
import { sendJson } from "../../http/respond.ts"
import type { RaccoonProxyPoolService } from "./raccoon-proxy.service.ts"
import type { createRaccoonRetestService } from "./raccoon-retest.service.ts"

export interface RaccoonLoginCancelResult {
  accountId: string
  deleted: boolean
  reason?: string
}

function badRequest(message: string): never {
  throw new AppError(400, "invalid_request", message)
}

export function createRaccoonProxyController({
  service,
  retest,
  cancelLogin,
}: {
  service: RaccoonProxyPoolService
  retest: ReturnType<typeof createRaccoonRetestService>
  cancelLogin?: (accountId: string) => Promise<RaccoonLoginCancelResult>
}) {
  const router = express.Router()
  router.use(express.json({ limit: "1mb", type: () => true }))

  /** 获取代理池完整配置、账号绑定与健康状态。 */
  router.get("/", async (_req, res) => {
    sendJson(res, 200, await service.getStatusAsync())
  })

  router.put("/resin", async (req, res) => {
    try {
      if (!req.body || typeof req.body !== "object" || typeof req.body.enabled !== "boolean")
        badRequest("请设置 Resin 同步开关")
      await service.resin.configure(req.body)
      sendJson(res, 200, await service.getStatusAsync())
    } catch (err) {
      badRequest(err instanceof Error ? err.message : "无法配置 Resin")
    }
  })

  router.post("/resin/sync", async (_req, res) => {
    try {
      await service.resin.sync()
      sendJson(res, 200, await service.getStatusAsync())
    } catch (err) {
      badRequest(err instanceof Error ? err.message : "无法同步 Resin")
    }
  })

  /** 更新代理池全局设置（开关 / 策略 / IP 不可用自动均衡 / 回退直连 / 冷却时长）。 */
  router.patch("/settings", async (req, res) => {
    const body = req.body ?? {}
    try {
      const status = await service.updateSettings({
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(body.strategy !== undefined ? { strategy: body.strategy } : {}),
        ...(typeof body.fallbackDirect === "boolean" ? { fallbackDirect: body.fallbackDirect } : {}),
        ...(typeof body.rebalanceOnFailure === "boolean" ? { rebalanceOnFailure: body.rebalanceOnFailure } : {}),
        ...(body.cooldownMs !== undefined ? { cooldownMs: body.cooldownMs } : {}),
        ...(typeof body.autoRecoveryEnabled === "boolean" ? { autoRecoveryEnabled: body.autoRecoveryEnabled } : {}),
        ...(typeof body.recoveryIntervalMs === "number" ? { recoveryIntervalMs: body.recoveryIntervalMs } : {}),
      })
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 设置或清空单个 Raccoon 账号绑定的代理 IP 列表。 */
  router.put("/bindings/:accountId", async (req, res) => {
    const body = req.body ?? {}
    const proxyIds = Array.isArray(body.proxyIds) ? body.proxyIds.map((id: any) => String(id)) : []
    try {
      const status = await service.setAccountBinding(req.params.accountId, proxyIds)
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 新增单个代理。 */
  router.post("/proxies", async (req, res) => {
    const body = req.body ?? {}
    if (typeof body.url !== "string" || !body.url.trim()) badRequest("代理地址不能为空")
    try {
      const result = await service.addProxy({
        url: body.url,
        name: typeof body.name === "string" ? body.name : "",
        enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      })
      sendJson(res, 201, result)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 批量导入多行代理。 */
  router.post("/proxies/import", async (req, res) => {
    const body = req.body ?? {}
    if (typeof body.text !== "string") badRequest("请提供要导入的代理文本")
    const result = await service.importProxies(body.text)
    sendJson(res, 200, result)
  })

  /** 批量测试所有已启用代理。 */
  router.post("/proxies/test-all", async (_req, res) => {
    const results = await retest.testAllProxies()
    sendJson(res, 200, { results, status: await service.getStatusAsync() })
  })

  /** 取消 Raccoon 登录并清理没有凭据的占位账号。 */
  router.post("/login/cancel", async (req, res) => {
    if (!cancelLogin) badRequest("Raccoon 登录取消功能未装配")
    const accountId = typeof req.body?.accountId === "string" ? req.body.accountId.trim() : ""
    if (!accountId) badRequest("账号 id 不能为空")
    try {
      sendJson(res, 200, await cancelLogin(accountId))
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 重置所有或指定代理的冷却与健康计数。 */
  router.post("/health/reset", (req, res) => {
    const id = typeof req.body?.id === "string" && req.body.id.trim() ? req.body.id.trim() : undefined
    sendJson(res, 200, service.resetHealth(id))
  })

  /** 更新单个代理（地址 / 备注 / 启停）。 */
  router.patch("/proxies/:id", async (req, res) => {
    const body = req.body ?? {}
    try {
      const status = await service.updateProxy(req.params.id, {
        ...(typeof body.url === "string" ? { url: body.url } : {}),
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      })
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 删除单个代理。 */
  router.delete("/proxies/:id", async (req, res) => {
    try {
      const status = await service.deleteProxy(req.params.id)
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 测试单个代理连通性与账号可用性。 */
  router.post("/proxies/:id/test", async (req, res) => {
    try {
      const result = await retest.testProxy(req.params.id)
      sendJson(res, 200, { result, status: await service.getStatusAsync() })
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 先直连重测账号，再强制通过指定代理重测。 */
  router.post("/proxies/:proxyId/accounts/:accountId/retest", async (req, res) => {
    try {
      const result = await retest.retestAccountOnProxy(req.params.accountId, req.params.proxyId)
      sendJson(res, 200, result)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  return { router }
}
