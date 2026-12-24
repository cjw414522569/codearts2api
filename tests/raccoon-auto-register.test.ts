import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

import { createFeihuSmsService } from "../src/modules/raccoon-auto-register/feihu-sms.service.ts"
import {
  buildAutoRegisterPageScript,
  createRaccoonAutoRegisterService,
} from "../src/modules/raccoon-auto-register/raccoon-auto-register.service.ts"

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

test("飞狐客户端：登录、取号、轮询节流与释放", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-feihu-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  let clock = 1_000_000
  const calls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    calls.push(`${url.pathname}${url.search}`)
    if (url.pathname.endsWith("/login")) {
      assert.equal(url.searchParams.get("user"), "user-1234")
      assert.equal(url.searchParams.get("pass"), "pass-5678")
      return jsonResponse({ code: 200, msg: "OK", data: { token: "tk-1" } })
    }
    if (url.pathname.endsWith("/getPhone")) {
      assert.equal(url.searchParams.get("token"), "tk-1")
      assert.equal(url.searchParams.get("pid"), "11825")
      return jsonResponse({
        code: 200,
        msg: "OK",
        data: { phone: "13800138000", order_id: "ord-1", pid: 11825, province: "广东" },
      })
    }
    if (url.pathname.endsWith("/getMessage")) {
      assert.equal(url.searchParams.get("order_id"), "ord-1")
      return jsonResponse({
        code: 200,
        msg: "OK",
        data: { order_id: "ord-1", phone: "13800138000", message: "【小浣熊】验证码 4829", code: "4829", status: 3 },
      })
    }
    if (url.pathname.endsWith("/cancelRecv")) {
      assert.equal(url.searchParams.get("order_id"), "ord-1")
      return jsonResponse({ code: 200, msg: "OK", data: {} })
    }
    return jsonResponse({ code: 404, msg: "not found" })
  }) as typeof fetch

  const svc = createFeihuSmsService({
    home,
    fetchImpl,
    now: () => clock,
    env: {},
  })
  await svc.load()
  await svc.updateSettings({ user: "user-1234", pass: "pass-5678", projectId: 11825, enabled: true })

  const order = await svc.startOrder()
  assert.equal(order.phone, "13800138000")
  assert.equal(order.orderId, "ord-1")
  assert.equal(order.pid, 11825)

  const first = await svc.pollMessage("ord-1")
  assert.equal(first.status, 3)
  assert.equal(first.code, "4829")
  assert.equal(calls.filter((c) => c.includes("/getMessage")).length, 1)

  // 10 秒内重复轮询走缓存，不重复请求上游
  clock += 5_000
  await svc.pollMessage("ord-1")
  assert.equal(calls.filter((c) => c.includes("/getMessage")).length, 1)

  // 超过 10 秒后才真正再请求
  clock += 6_000
  await svc.pollMessage("ord-1")
  assert.equal(calls.filter((c) => c.includes("/getMessage")).length, 2)

  await svc.releaseOrder("ord-1")
  assert.equal(calls.filter((c) => c.includes("/cancelRecv")).length, 1)

  const status = svc.getPublicConfig()
  assert.equal(status.configured, true)
  assert.equal(status.user, "us***34")
  assert.equal(status.pass, "pa***78")
})

test("飞狐客户端：连接失败自动切换备用地址；超时则不重发不切换", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-feihu-fallback-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  const tried: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    tried.push(url.host)
    if (url.host === "bad.example") throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })
    return jsonResponse({ code: 200, msg: "OK", data: { token: "tk" } })
  }) as typeof fetch

  const svc = createFeihuSmsService({
    home,
    fetchImpl,
    env: {},
  })
  await svc.load()
  await svc.updateSettings({
    user: "u",
    pass: "p",
    bases: ["https://bad.example/api/sms", "https://good.example/api/sms"],
  })
  const result = await svc.testConnection()
  assert.equal(result.ok, true)
  assert.deepEqual(tried, ["bad.example", "good.example", "bad.example", "good.example"])
})

test("飞狐客户端：请求超时不切换地址重发", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-feihu-timeout-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  const tried: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    tried.push(url.host)
    const err = new Error("The operation was aborted due to timeout")
    err.name = "TimeoutError"
    throw err
  }) as typeof fetch

  const svc = createFeihuSmsService({ home, fetchImpl, env: {} })
  await svc.load()
  await svc.updateSettings({
    user: "u",
    pass: "p",
    bases: ["https://first.example/api/sms", "https://second.example/api/sms"],
  })
  const result = await svc.testConnection()
  assert.equal(result.ok, false)
  assert.deepEqual(tried, ["first.example"])
})

test("注入脚本包含自动接码关键环节，且仅在启用并配置时注入", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-auto-register-script-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))

  const script = buildAutoRegisterPageScript()
  assert.match(script, /raccoon-auto-register\/api/)
  assert.match(script, /__c2aAutoRegisterExternalClick/)
  assert.match(script, /#sendCode/)
  assert.doesNotMatch(script, /initAliyunCaptcha/)
  assert.match(script, /#phone|\bphone\b/)
  assert.match(script, /#smsCode|smsCode/)
  assert.match(script, /#doLogin|doLogin/)
  assert.match(script, /\/poll/)
  assert.match(script, /\/release/)
  // 号码触发阿里云天级流控时释放并换号重试
  assert.match(script, /BUSINESS_LIMIT_CONTROL/)
  assert.match(script, /触发号码天级流控/)
  assert.match(script, /释放并换号重试/)
  assert.match(script, /__c2aAutoRegisterClickSeq/)
  // 短信等待超时为 120 秒，超时后释放号码
  assert.match(script, /Date\.now\(\) \+ 120 \* 1000/)
  assert.match(script, /120 秒内未收到验证码，已释放号码/)

  const svc = createRaccoonAutoRegisterService({ home, env: {} })
  await svc.load()
  assert.equal(svc.buildLoginPageScript(), "", "未配置飞狐时不应注入脚本")
  await svc.updateSettings({ enabled: true, user: "u", pass: "p" })
  assert.match(svc.buildLoginPageScript(), /raccoon-auto-register\/api/, "配置后应注入自动接码脚本")
})
