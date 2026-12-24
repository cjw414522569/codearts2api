/** Raccoon（商汤）自动接码 API 控制器（挂在 /admin/raccoon-auto-register/api 下）。 */
import express from "express"

import { AppError } from "../../core/errors.ts"
import { sendJson } from "../../http/respond.ts"
import type { RaccoonAutoRegisterService } from "./raccoon-auto-register.service.ts"
import type { RaccoonReplenishService } from "./raccoon-replenish.service.ts"

function badRequest(message: string): never {
  throw new AppError(400, "invalid_request", message)
}

export function createRaccoonAutoRegisterController({
  service,
  replenish,
}: {
  service: RaccoonAutoRegisterService
  replenish?: RaccoonReplenishService
}) {
  const router = express.Router()
  router.use(express.json({ limit: "1mb", type: () => true }))

  /** 查看飞狐接码配置与活跃订单（密钥已掩码）+ 补号状态。 */
  router.get("/", async (_req, res) => {
    const status: any = await service.getStatus()
    if (replenish) {
      status.replenish = {
        settings: replenish.getSettings(),
        status: replenish.getStatus(),
      }
    }
    sendJson(res, 200, status)
  })

  /** 更新后台补号设置（开关 / 目标账号数 / 重试次数）。 */
  router.patch("/replenish/settings", async (req, res) => {
    if (!replenish) badRequest("补号功能未装配")
    const body = req.body ?? {}
    try {
      const settings = await replenish!.updateSettings({
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(body.minAccounts !== undefined ? { minAccounts: Number(body.minAccounts) } : {}),
        ...(body.maxAttempts !== undefined ? { maxAttempts: Number(body.maxAttempts) } : {}),
      })
      sendJson(res, 200, { settings, status: replenish!.getStatus() })
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 手动触发一次后台补号（异步执行，立即返回）。 */
  router.post("/replenish", async (req, res) => {
    if (!replenish) badRequest("补号功能未装配")
    try {
      const result = await replenish!.trigger("manual")
      sendJson(res, 200, { ...result, status: replenish!.getStatus() })
    } catch (err: any) {
      sendJson(res, 200, { started: false, reason: err?.message ?? String(err), status: replenish!.getStatus() })
    }
  })

  /** 更新飞狐接码配置（开关 / API 账号 / 密钥 / 项目 ID / 备用地址）。 */
  router.patch("/settings", async (req, res) => {
    const body = req.body ?? {}
    try {
      const status = await service.updateSettings({
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.user === "string" ? { user: body.user } : {}),
        ...(typeof body.pass === "string" ? { pass: body.pass } : {}),
        ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        ...(Array.isArray(body.bases) ? { bases: body.bases } : {}),
      })
      sendJson(res, 200, status)
    } catch (err: any) {
      badRequest(err?.message ?? String(err))
    }
  })

  /** 测试飞狐连通性并返回余额。 */
  router.post("/test", async (_req, res) => {
    sendJson(res, 200, await service.testConnection())
  })

  /** 取号（供登录页自动接码脚本调用）。 */
  router.post("/start", async (req, res) => {
    const body = req.body ?? {}
    try {
      const order = await service.startOrder(body.projectId !== undefined ? Number(body.projectId) : undefined)
      sendJson(res, 200, { ok: true, ...order })
    } catch (err: any) {
      sendJson(res, 200, { ok: false, error: err?.message ?? String(err) })
    }
  })

  /** 轮询订单短信（后端节流到 10 秒一次）。 */
  router.get("/poll", async (req, res) => {
    const orderId = typeof req.query.orderId === "string" ? req.query.orderId.trim() : ""
    if (!orderId) badRequest("缺少 orderId")
    try {
      const result = await service.pollMessage(orderId)
      sendJson(res, 200, { ok: true, ...result })
    } catch (err: any) {
      sendJson(res, 200, { ok: false, error: err?.message ?? String(err) })
    }
  })

  /** 释放号码。 */
  router.post("/release", async (req, res) => {
    const body = req.body ?? {}
    if (typeof body.orderId !== "string" || !body.orderId.trim()) badRequest("缺少 orderId")
    await service.releaseOrder(body.orderId.trim())
    sendJson(res, 200, { ok: true })
  })

  return { router }
}
