import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import {
  createRaccoonReplenishService,
  type ReplenishCallbacks,
  type ReplenishExecutor,
} from "../src/modules/raccoon-auto-register/raccoon-replenish.service.ts"

function makeCallbacks(overrides: Partial<ReplenishCallbacks> = {}): {
  callbacks: ReplenishCallbacks
  state: {
    created: Array<{ accountId: string; loginUrl: string }>
    deleted: string[]
    forced: Array<string | null>
  }
} {
  const state = {
    created: [] as Array<{ accountId: string; loginUrl: string }>,
    deleted: [] as string[],
    forced: [] as Array<string | null>,
  }
  let seq = 0
  const callbacks: ReplenishCallbacks = {
    createAccount: async () => {
      seq += 1
      const entry = { accountId: `raccoon-test-${seq}`, loginUrl: `http://127.0.0.1:${40000 + seq}/raccoon/login` }
      state.created.push(entry)
      return entry
    },
    deleteAccount: async (accountId) => {
      state.deleted.push(accountId)
    },
    countEnabledAccounts: async () => 10,
    listProxies: async () => [
      { id: "p1", url: "socks5://u:p@10.0.0.1:1080", enabled: true },
      { id: "p2", url: "socks5://u:p@10.0.0.2:1080", enabled: false },
    ],
    pickProxy: async () => "p1",
    setForcedProxy: (proxyId) => {
      state.forced.push(proxyId)
    },
    localOrigin: () => "http://127.0.0.1:6000",
    adminSessionCookie: async () => ({ name: "c2a_admin", value: "token" }),
    isAutoRegisterReady: () => true,
    ...overrides,
  }
  return { callbacks, state }
}

test("后台补号：成功后强制代理复位且不删除账号", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-replenish-ok-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const { callbacks, state } = makeCallbacks()
  const calls: any[] = []
  const executor: ReplenishExecutor = async (ctx) => {
    calls.push({ proxyId: ctx.proxyId, proxyUrl: ctx.proxyUrl, accountId: ctx.accountId })
    ctx.onPhase("登录成功，账号已保存")
    return { ok: true }
  }
  const svc = createRaccoonReplenishService({ home, callbacks, executor, autoTimer: false })
  await svc.load()
  const result = await svc.runOnceForTest()
  assert.equal(result.ok, true)
  assert.equal(result.accountId, "raccoon-test-1")
  assert.equal(state.created.length, 1)
  assert.equal(state.deleted.length, 0)
  assert.equal(state.forced[0], "p1")
  assert.equal(state.forced[state.forced.length - 1], null, "结束后必须清除强制代理")
  assert.equal(calls[0].proxyId, "p1")
  assert.equal(calls[0].proxyUrl, "socks5://u:p@10.0.0.1:1080")
})

test("后台补号：失败会删除占位账号并清除强制代理", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-replenish-fail-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const { callbacks, state } = makeCallbacks()
  const executor: ReplenishExecutor = async () => ({ ok: false, error: "图形验证码校验失败" })
  const svc = createRaccoonReplenishService({ home, callbacks, executor, autoTimer: false })
  await svc.load()
  const result = await svc.runOnceForTest()
  assert.equal(result.ok, false)
  assert.match(result.error ?? "", /图形验证码/)
  assert.deepEqual(state.deleted, ["raccoon-test-1"])
  assert.equal(state.forced[state.forced.length - 1], null)
})

test("后台补号：trigger 串行执行、重试次数与状态上报", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-replenish-retry-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const { callbacks, state } = makeCallbacks()
  let attempts = 0
  const executor: ReplenishExecutor = async () => {
    attempts += 1
    if (attempts < 2) return { ok: false, error: "captcha_verify_error" }
    return { ok: true }
  }
  const svc = createRaccoonReplenishService({ home, callbacks, executor, autoTimer: false })
  await svc.load()
  await svc.updateSettings({ enabled: true, minAccounts: 30, maxAttempts: 3 })
  const first = await svc.trigger("manual")
  assert.equal(first.started, true)
  const second = await svc.trigger("manual")
  assert.equal(second.started, false, "进行中时不允许并发触发")
  // 等待完成
  for (let i = 0; i < 100; i += 1) {
    if (!svc.getStatus().running) break
    await new Promise((r) => setTimeout(r, 10))
  }
  const st = svc.getStatus()
  assert.equal(st.running, false)
  assert.equal(st.phase, "ok")
  assert.equal(st.lastResult, "ok")
  assert.equal(attempts, 2)
  assert.equal(state.deleted.length, 1, "第一次失败要删除占位账号")
  assert.equal(state.created.length, 2)
})

test("自动补号：账号数低于目标时触发，达到目标不触发", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-replenish-auto-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  let enabledAccounts = 5
  const { callbacks } = makeCallbacks({ countEnabledAccounts: async () => enabledAccounts })
  let runs = 0
  const executor: ReplenishExecutor = async () => {
    runs += 1
    return { ok: true }
  }
  const svc = createRaccoonReplenishService({ home, callbacks, executor, autoTimer: false })
  await svc.load()
  // 关闭时不自触发
  await svc.updateSettings({ enabled: false, minAccounts: 10, maxAttempts: 1 })
  await svc.checkAndTrigger()
  assert.equal(runs, 0)
  // 开启且不足：触发
  await svc.updateSettings({ enabled: true, minAccounts: 10, maxAttempts: 1 })
  await svc.checkAndTrigger()
  for (let i = 0; i < 100; i += 1) {
    if (!svc.getStatus().running) break
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.equal(runs, 1)
  // 达到目标：不触发
  enabledAccounts = 10
  await svc.checkAndTrigger()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(runs, 1)
})

test("自动补号：飞狐未就绪时不触发/不执行", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-replenish-notready-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const { callbacks } = makeCallbacks({ isAutoRegisterReady: () => false })
  const svc = createRaccoonReplenishService({
    home,
    callbacks,
    executor: async () => ({ ok: true }),
    autoTimer: false,
  })
  await svc.load()
  await svc.updateSettings({ enabled: true, minAccounts: 10, maxAttempts: 1 })
  const res = await svc.trigger("manual")
  assert.equal(res.started, false)
  assert.match(res.reason ?? "", /飞狐/)
  const once = await svc.runOnceForTest()
  assert.equal(once.ok, false)
})
