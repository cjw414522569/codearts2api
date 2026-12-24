import assert from "node:assert/strict"
import { test, vi, type TestContext } from "vite-plus/test"

import type { RaccoonProxyPoolOptions } from "../src/modules/raccoon-proxy/raccoon-proxy.service"
import { rpc, startTestApp } from "./helpers"

function success() {
  const chunk = { choices: [{ index: 0, delta: { content: "pong" }, finish_reason: "stop" }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

async function setup(
  t: TestContext,
  credentials: object[],
  respond: (token: string) => Response | Promise<Response>,
  threshold: number | false = 1,
  raccoonTransport?: RaccoonProxyPoolOptions["transport"],
) {
  vi.stubEnv("CODEARTS2API_AUTO_DISABLE_502_THRESHOLD", String(threshold || 1))
  vi.stubEnv("CODEARTS2API_AUTO_DISABLE_502_ENABLED", threshold === false ? "0" : "1")
  t.onTestFinished(() => vi.unstubAllEnvs())
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname === "127.0.0.1") return original(input, init)
    if (url.hostname !== "xiaohuanxiong.com") throw new Error("测试禁止访问外网")
    if (url.pathname.endsWith("/model_catalog")) {
      const models = [{ name: "sn-glm-5-3", params: { context_window: 128000, max_tokens: 4096 } }]
      return Response.json({ code: 0, data: { categories: [{ type: "chat", models }] } })
    }
    if (url.pathname.endsWith("/refresh") || url.pathname.endsWith("/chat/completions")) {
      const token = url.pathname.endsWith("/refresh")
        ? JSON.parse(String(init?.body)).refresh_token
        : new Headers(init?.headers).get("authorization")?.slice(7)
      calls.push(token)
      return respond(token)
    }
    throw new Error(`未预期的请求 ${url.pathname}`)
  }
  t.onTestFinished(() => {
    globalThis.fetch = original
  })
  const app = await startTestApp({ raccoonTransport })
  t.onTestFinished(() => app.close())
  const accounts = credentials.map((_, i) => ({
    id: `raccoon-${i}`,
    provider: "raccoon",
    nickname: `test-${i}`,
    enabled: true,
    credentialRef: `RACCOON_ACCOUNT_${i}`,
    refreshable: true,
    createdAt: Date.now(),
  }))
  const imported = await rpc(app.origin, "backup.import", {
    payload: {
      format: "dsh-codearts-auth/backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      credentials: Object.fromEntries(accounts.map((a, i) => [a.credentialRef, JSON.stringify(credentials[i])])),
      accounts,
      disabledModels: {},
      permanentLocks: {},
    },
  })
  assert.equal(imported.ok, true)
  const key = (await rpc(app.origin, "gateway.getEnabled")).value.apiKey.value
  async function chat(stream = false) {
    const response = await fetch(`${app.origin}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: "raccoon/sn-glm-5-3", messages: [{ role: "user", content: "ping" }], stream }),
      signal: AbortSignal.timeout(10_000),
    })
    return { status: response.status, body: await response.text() }
  }
  async function enabled() {
    const { value } = await rpc(app.origin, "account.list", { provider: "raccoon" })
    // 账号列表会把限流中的账号移到末尾，按导入 ID 检查状态。
    return accounts.map(({ id }) => value.accounts.find((a) => a.id === id)?.enabled)
  }
  const pool = app.host.raccoonProxyPool
  async function addProxy(port: number, accountId?: string) {
    const { entry } = await pool.addProxy({ url: `http://127.0.0.1:${port}` })
    if (accountId) await pool.setAccountBinding(accountId, [entry.id])
    return entry.id
  }
  async function testProxy(path: string) {
    const response = await fetch(`${app.origin}/admin/raccoon-proxy/api/proxies/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${app.adminKey}` },
    })
    const data = await response.json()
    assert.equal(response.status, 200, JSON.stringify(data))
    return data
  }
  return { calls, chat, enabled, app, pool, addProxy, testProxy }
}

const stale = { access_token: "stale", refresh_token: "refresh-stale", expires_at: "1" }
const good = { access_token: "good", office_identity: "good-org" }

test("Raccoon 首号过期且续期被拒时，当前 API 请求切换账号并停用失效号", async (t) => {
  const { calls, chat, enabled } = await setup(t, [stale, good], (token) =>
    token === "good" ? success() : Response.json({ code: 200003 }, { status: 401 }),
  )
  const result = await chat()
  assert.equal(result.status, 200, result.body)
  assert.match(result.body, /pong/)
  assert.deepEqual(await enabled(), [false, true])
  assert.match((await chat(true)).body, /pong/)
  assert.deepEqual(calls, ["refresh-stale", "good", "good"])
})

test("Raccoon 首号 401 后续期确认失效，流式请求仍能从替补账号获取结果", async (t) => {
  const { calls, chat, enabled } = await setup(t, [{ ...stale, expires_at: undefined }, good], (token) => {
    if (token === "good") return success()
    return token === "stale" ? new Response("unauthorized", { status: 401 }) : Response.json({ code: 200003 })
  })
  const result = await chat(true)
  assert.match(result.body, /pong/)
  assert.deepEqual(calls, ["stale", "refresh-stale", "good"])
  assert.deepEqual(await enabled(), [false, true])
})

test("Raccoon 有效续期后继续用原账号，首次 403 不停用账号", async (t) => {
  const { calls, chat, enabled } = await setup(t, [{ ...stale, expires_at: undefined }, good], (token) => {
    if (token === "stale") return new Response("forbidden", { status: 403 })
    if (token === "refresh-stale") return Response.json({ code: 0, data: { access_token: "new" } })
    return success()
  })
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(calls, ["stale", "refresh-stale", "new"])
  assert.deepEqual(await enabled(), [true, true])
})

test("Raccoon 临时续期错误只在当前请求跳过，下一次可重新续期", async (t) => {
  let failed = false
  const { calls, chat, enabled } = await setup(t, [stale, good], (token) => {
    if (token !== "refresh-stale") return success()
    if (failed) return Response.json({ code: 0, data: { access_token: "renewed" } })
    failed = true
    throw new Error("network disconnected")
  })
  assert.match((await chat()).body, /pong/)
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(calls, ["refresh-stale", "good", "refresh-stale", "renewed"])
  assert.deepEqual(await enabled(), [true, true])
})

test("Raccoon 首号模型限流后续期只处理实际选中的账号", async (t) => {
  const { app, calls, chat, enabled } = await setup(t, [{ access_token: "cooling" }, stale, good], (token) =>
    token === "good" ? success() : Response.json({ code: 200003 }),
  )
  const pool = app.host.ctx.get("accountPool")
  await pool.updateModelRateLimit("raccoon-0", "sn-glm-5-3", Date.now() + 60_000)
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(calls, ["refresh-stale", "good"])
  assert.deepEqual(await enabled(), [true, false, true])
})

test("Raccoon 连续多个失效账号都被停用，自动跳过缺失令牌的配置", async (t) => {
  const { calls, chat, enabled } = await setup(
    t,
    [{ user_id: "broken" }, stale, { access_token: "expired", expires_at: "1" }, good],
    (token) => (token === "good" ? success() : Response.json({ code: 200003 })),
  )
  const result = await chat()
  assert.match(result.body, /pong/)
  assert.deepEqual(calls, ["refresh-stale", "good"])
  assert.deepEqual(await enabled(), [false, false, false, true])
})

test("Raccoon 没有可用的替补账号时保留原始续期错误", async (t) => {
  const { calls, chat, enabled } = await setup(t, [stale], () => Response.json({ code: 200003 }))
  const result = await chat()
  assert.notEqual(result.status, 200)
  assert.match(result.body, /重新登录/)
  assert.deepEqual(calls, ["refresh-stale"])
  assert.deepEqual(await enabled(), [false])
})

test("Raccoon 对话 HTTP 502 达到停用阈值后，当前请求换号", async (t) => {
  const { calls, chat, enabled } = await setup(t, [{ access_token: "bad" }, good], (token) =>
    token === "good" ? success() : new Response("bad gateway", { status: 502 }),
  )
  const result = await chat()
  assert.match(result.body, /pong/)
  assert.deepEqual(calls, ["bad", "good"])
  assert.deepEqual(await enabled(), [false, true])
})

test("Raccoon 上游连续返回 502 时限制尝试次数，不连带停用整池", async (t) => {
  const { calls, chat, enabled } = await setup(
    t,
    [{ access_token: "bad" }, good, { access_token: "spare" }],
    () => new Response("bad gateway", { status: 502 }),
  )
  for (let i = 0; i < 3; i++) {
    const result = await chat()
    assert.notEqual(result.status, 200)
    assert.deepEqual(calls.splice(0), ["bad", "good"])
    assert.deepEqual(await enabled(), [true, true, true])
  }
})

test("Raccoon 限流仍交给上游换号，账号保持启用", async (t) => {
  const { calls, chat, enabled } = await setup(t, [{ access_token: "busy" }, good], (token) =>
    token === "good" ? success() : new Response("busy", { status: 429 }),
  )
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(calls, ["busy", "good"])
  assert.deepEqual(await enabled(), [true, true])
})

test("Raccoon 并发请求已成功续期，迟到的失效结果不能停用新凭据", async (t) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let first = true
  const { chat, enabled, calls } = await setup(t, [stale, good], async (token) => {
    if (token !== "refresh-stale") return success()
    if (!first) return Response.json({ code: 0, data: { access_token: "new", refresh_token: "new-refresh" } })
    first = false
    started.resolve()
    await release.promise
    return Response.json({ code: 200003 })
  })
  const slow = chat()
  await started.promise
  try {
    assert.match((await chat()).body, /pong/)
  } finally {
    release.resolve()
  }
  assert.match((await slow).body, /pong/)
  assert.deepEqual(await enabled(), [true, true])
  assert.deepEqual(calls, ["refresh-stale", "refresh-stale", "new", "good"])
})

test("Raccoon 普通参数错误不重试也不禁用账号", async (t) => {
  const { chat, enabled, calls } = await setup(
    t,
    [{ access_token: "normal" }, good],
    () => new Response("invalid request", { status: 400 }),
  )
  assert.notEqual((await chat()).status, 200)
  assert.deepEqual(calls, ["normal"])
  assert.deepEqual(await enabled(), [true, true])
})

test("Raccoon 直连成功重置 502 连续计数，未达到阈值仍可临时换号", async (t) => {
  let fail = true
  const { calls, chat, enabled } = await setup(
    t,
    [{ access_token: "first" }, good],
    (token) => (token === "first" && fail ? new Response("bad gateway", { status: 502 }) : success()),
    2,
  )
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(await enabled(), [true, true])
  fail = false
  assert.match((await chat()).body, /pong/)
  fail = true
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(await enabled(), [true, true])
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(await enabled(), [false, true])
  assert.deepEqual(calls, ["first", "good", "first", "first", "good", "first", "good"])
})

test("Raccoon 已输出部分内容后发生流错误，不能切到其他账号重放", async (t) => {
  const { calls, chat, enabled } = await setup(t, [{ access_token: "first" }, good], () => {
    const partial = { choices: [{ index: 0, delta: { content: "partial" } }] }
    const error = { error: { message: "bad gateway", code: 502 } }
    return new Response(`data: ${JSON.stringify(partial)}\n\ndata: ${JSON.stringify(error)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  })
  assert.match((await chat(true)).body, /partial/)
  assert.deepEqual(calls, ["first"])
  assert.deepEqual(await enabled(), [true, true])
})

test("Raccoon 无续期令牌的首号被拒，备用号成功后才确认 401 失效，403 权限不足只跳过", async (t) => {
  const { calls, chat, enabled } = await setup(
    t,
    [{ access_token: "rejected" }, { access_token: "forbidden" }, good],
    (token) =>
      token === "good" ? success() : new Response("not authorized", { status: token === "rejected" ? 401 : 403 }),
  )
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(calls, ["rejected", "forbidden", "good"])
  assert.deepEqual(await enabled(), [false, true, true])
})

test("Raccoon 上游全站 401 且没有续期令牌时不会停用整池", async (t) => {
  const { calls, chat, enabled } = await setup(
    t,
    [{ access_token: "one" }, good],
    () => new Response("authorization_verify_error", { status: 401 }),
  )
  assert.notEqual((await chat()).status, 200)
  assert.deepEqual(calls, ["one", "good"])
  assert.deepEqual(await enabled(), [true, true])
})

test("Raccoon 关闭 502 自动停用后只在当前请求换号", async (t) => {
  const { calls, chat, enabled } = await setup(
    t,
    [{ access_token: "first" }, good],
    (token) => (token === "first" ? new Response("bad gateway", { status: 502 }) : success()),
    false,
  )
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(calls, ["first", "good"])
  assert.deepEqual(await enabled(), [true, true])
})

test("Raccoon 共用令牌的账号返回 502 时只停用实际选中的账号", async (t) => {
  const { app, calls, chat, enabled } = await setup(
    t,
    [{ access_token: "same" }, { access_token: "same" }, good],
    (token) => (token === "same" ? new Response("bad gateway", { status: 502 }) : success()),
  )
  const pool = app.host.ctx.get("accountPool")
  await pool.updateModelRateLimit("raccoon-0", "sn-glm-5-3", Date.now() + 60_000)
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(calls, ["same", "good"])
  assert.deepEqual(await enabled(), [true, false, true])
})

test("首号绑定代理断开且未允许均衡或直连时，当前请求和冷却期间均能换号", async (t) => {
  const ports: number[] = []
  const { addProxy, pool, chat, enabled, calls } = await setup(
    t,
    [{ access_token: "first" }, good],
    () => success(),
    1,
    async (input, _init, proxy) => {
      if (!String(input).endsWith("/chat/completions")) return Response.json({})
      ports.push(proxy.port)
      if (proxy.port === 9121) throw new Error("ECONNREFUSED")
      return success()
    },
  )
  await addProxy(9121, "raccoon-0")
  await addProxy(9122, "raccoon-1")
  await pool.updateSettings({ enabled: true, rebalanceOnFailure: false, fallbackDirect: false })
  assert.match((await chat()).body, /pong/)
  assert.match((await chat(true)).body, /pong/)
  assert.deepEqual(ports, [9121, 9122, 9122])
  assert.deepEqual(calls, [])
  assert.deepEqual(await enabled(), [true, true])
})

test("同令牌账号的续期、IAM 确认和对话均按实际选中的账号绑定代理", async (t) => {
  const ports: number[] = []
  const renewed = "test." + Buffer.from(JSON.stringify({ iss: "test/iam" })).toString("base64url") + ".fake"
  const { addProxy, pool, chat, app, calls } = await setup(
    t,
    [{ access_token: "stale" }, stale],
    () => success(),
    1,
    async (input, _init, proxy) => {
      const url = String(input)
      if (url.endsWith("/refresh")) {
        ports.push(proxy.port)
        return Response.json({ code: 0, data: { access_token: renewed } })
      }
      if (url.endsWith("/iam/confirm")) {
        ports.push(proxy.port)
        return Response.json({ code: 0 })
      }
      if (url.endsWith("/chat/completions")) {
        ports.push(proxy.port)
        return success()
      }
      return Response.json({})
    },
  )
  await addProxy(9121, "raccoon-0")
  await addProxy(9122, "raccoon-1")
  await pool.updateSettings({ enabled: true, rebalanceOnFailure: false, fallbackDirect: false })
  await app.host.ctx.get("accountPool").updateModelRateLimit("raccoon-0", "sn-glm-5-3", Date.now() + 60_000)
  assert.match((await chat()).body, /pong/)
  assert.deepEqual(ports, [9122, 9122, 9122])
  assert.deepEqual(calls, [])
})

test("单个代理测试先直连续期，再用相同模型通过指定代理完成重测", async (t) => {
  const order: string[] = []
  const { addProxy, testProxy, enabled } = await setup(
    t,
    [stale, good],
    (token) => {
      order.push(token)
      return token === "refresh-stale" ? Response.json({ code: 0, data: { access_token: "renewed" } }) : success()
    },
    1,
    async (input, init) => {
      if (init?.method === "HEAD") {
        order.push("HEAD")
        return new Response(null)
      }
      if (String(input).endsWith("/chat/completions")) {
        order.push(new Headers(init?.headers).get("authorization")!)
        return success()
      }
      throw new Error("意外请求")
    },
  )
  const id = await addProxy(9121, "raccoon-0")
  const { result } = await testProxy(id + "/test")
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.accountTest.accountId, "raccoon-0")
  assert.equal(result.accountTest.direct.modelId, result.accountTest.proxied.modelId)
  assert.deepEqual(order, ["HEAD", "refresh-stale", "renewed", "Bearer renewed"])
  assert.deepEqual(await enabled(), [true, true])
})

test("全部测试区分代理不可达、限流和直连复核后确认的出口失败", async (t) => {
  const { addProxy, testProxy, enabled, calls } = await setup(
    t,
    [good],
    () => success(),
    1,
    async (_input, init, proxy) => {
      if (init?.method === "HEAD") return new Response(null, { status: proxy.port === 9121 ? 403 : 200 })
      if (proxy.port === 9122) return new Response("busy", { status: 429 })
      if (proxy.port === 9123) return new Response("bad gateway", { status: 502 })
      return success()
    },
  )
  for (const port of [9121, 9122, 9123, 9124]) await addProxy(port)
  const { results, status } = await testProxy("test-all")
  assert.deepEqual(
    results.map((r) => [r.connected, r.ok, r.accountTest?.proxyDisabled]),
    [
      [false, false, undefined],
      [true, false, false],
      [true, false, true],
      [true, true, false],
    ],
  )
  assert.deepEqual(
    status.proxies.map((p) => p.enabled),
    [true, true, false, true],
  )
  assert.deepEqual(calls, ["good", "good"])
  assert.deepEqual(await enabled(), [true])
})

test("代理测试不借用明确绑定其他代理的账号，直连失效时可选择下一账号", async (t) => {
  const { addProxy, testProxy, calls } = await setup(
    t,
    [{ access_token: "bad" }, good],
    (token) => (token === "bad" ? new Response(null, { status: 502 }) : success()),
    1,
    async (_input, init) => (init?.method === "HEAD" ? new Response(null) : success()),
  )
  const id = await addProxy(9121)
  assert.equal((await testProxy(id + "/test")).result.accountTest.accountId, "raccoon-1")
  assert.deepEqual(calls.splice(0), ["bad", "good"])
  await addProxy(9122, "raccoon-0")
  await addProxy(9123, "raccoon-1")
  const { result } = await testProxy(id + "/test")
  assert.equal(result.connected, true)
  assert.equal(result.ok, false)
  assert.equal(result.accountTest, undefined)
  assert.deepEqual(calls, [])
})

test("账号重测期间直连也发生 502，保留代理和账号", async (t) => {
  let n = 0
  const { addProxy, testProxy, enabled } = await setup(
    t,
    [good, { access_token: "spare" }],
    () => (++n === 1 ? success() : new Response(null, { status: 502 })),
    1,
    async () => new Response(null, { status: 502 }),
  )
  const id = await addProxy(9121)
  const result = await testProxy(id + "/accounts/raccoon-0/retest")
  assert.equal(result.direct.ok, true)
  assert.equal(result.confirmation.ok, false)
  assert.equal(result.proxyDisabled, false)
  assert.deepEqual(await enabled(), [true, true])
})

test("账号直连返回 403 时停用指定代理，并延后 25 小时恢复检测", async (t) => {
  const { pool, addProxy, testProxy, enabled } = await setup(
    t,
    [good],
    () => new Response("forbidden", { status: 403 }),
    1,
    async (_input, init) => (init?.method === "HEAD" ? new Response(null) : success()),
  )
  await pool.updateSettings({ enabled: true, fallbackDirect: false })
  const id = await addProxy(9121)
  const result = await testProxy(id + "/test")
  assert.ok(result.result?.accountTest, JSON.stringify(result))
  assert.equal(result.result.accountTest.direct.ok, false)
  assert.equal(result.result.accountTest.proxyDisabled, true)
  assert.equal(result.result.accountTest.proxied, undefined)
  assert.equal(result.status.proxies[0].enabled, false)
  assert.equal(
    result.status.proxies[0].recovery.nextCheckAt - result.status.proxies[0].recovery.lastCheckAt,
    25 * 60 * 60 * 1000,
  )
  const recoveryTarget = pool.recoveryTarget(id)
  assert.ok(recoveryTarget, JSON.stringify(pool.getStatus()))
  assert.equal(await pool.finishRecovery(id, recoveryTarget), true, JSON.stringify(recoveryTarget))
  assert.equal(pool.getStatus().proxies[0].enabled, true)
  assert.deepEqual(await enabled(), [true])
})

test("账号测试的一次 502 只累计一次，RPC 未提供 provider 时仍按商汤账号处理", async (t) => {
  const { app, enabled, calls } = await setup(
    t,
    [good, { access_token: "spare" }],
    () => new Response("bad gateway", { status: 502 }),
    2,
  )
  const probe = () => rpc(app.origin, "account.test", { accountId: "raccoon-0", modelId: "sn-glm-5-3" })
  assert.equal((await probe()).value.ok, false)
  assert.deepEqual(await enabled(), [true, true])
  assert.equal((await probe()).value.ok, false)
  assert.deepEqual(await enabled(), [false, true])
  assert.deepEqual(calls, ["good", "good"])
})

test("重测期间删除账号，迟到的代理错误不会停用代理或恢复绑定", async (t) => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { app, addProxy, testProxy } = await setup(
    t,
    [good],
    () => success(),
    1,
    async () => {
      entered.resolve()
      await release.promise
      throw new Error("connection lost")
    },
  )
  const id = await addProxy(9121, "raccoon-0")
  const pending = testProxy(id + "/accounts/raccoon-0/retest")
  await entered.promise
  assert.equal((await rpc(app.origin, "account.delete", { accountId: "raccoon-0" })).ok, true)
  release.resolve()
  const result = await pending
  assert.equal(result.proxyDisabled, false)
  assert.equal(result.status.proxies[0].enabled, true)
  assert.deepEqual(result.status.accounts, [])
})

test("另一个登录会话指定的代理不影响普通 API 请求", async (t) => {
  const ports: number[] = []
  const { addProxy, pool, chat } = await setup(
    t,
    [good],
    () => success(),
    1,
    async (input, _init, proxy) => {
      if (String(input).endsWith("/chat/completions") || String(input).endsWith("/session")) ports.push(proxy.port)
      return success()
    },
  )
  await addProxy(9121, "raccoon-0")
  const other = await addProxy(9122)
  await pool.updateSettings({ enabled: true, rebalanceOnFailure: false, fallbackDirect: false })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const background = pool.runWithProxy(other, undefined, async () => {
    started.resolve()
    await release.promise
    return fetch("https://xiaohuanxiong.com/session")
  })
  await started.promise
  const result = await chat()
  release.resolve()
  await background
  assert.match(result.body, /pong/)
  assert.deepEqual(ports, [9121, 9122])
})

test("账号卡片重测遇到 401 时复用原账号续期并再次测试", async (t) => {
  const { app, calls } = await setup(t, [{ access_token: "unconfirmed", refresh_token: "refresh-old" }], (token) => {
    if (token === "unconfirmed") return new Response(null, { status: 401 })
    if (token === "refresh-old") return Response.json({ code: 0, data: { access_token: "renewed" } })
    return success()
  })
  const result = await rpc(app.origin, "account.test", { accountId: "raccoon-0", modelId: "sn-glm-5-3" })
  assert.equal(result.value.ok, true, JSON.stringify(result))
  assert.equal(calls.filter((token) => token === "refresh-old").length, 1)
  assert.equal(calls.at(-1), "renewed")
})

test("故障停用后立即检测恢复，只有两次连续通过才能重新分配给原账号", async (t) => {
  let link = 200
  let direct = 200
  let upstream = 502
  let proxyRequests = 0
  const { app, pool, addProxy, testProxy, enabled, chat, calls } = await setup(
    t,
    [good],
    () => (direct === 200 ? success() : new Response(null, { status: direct })),
    1,
    async (input, init) => {
      if (init?.method === "HEAD") return new Response(null, { status: link })
      if (String(input).endsWith("/chat/completions")) {
        proxyRequests++
        return upstream === 200 ? success() : new Response(null, { status: upstream })
      }
      return Response.json({})
    },
  )
  const id = await addProxy(9210, "raccoon-0")
  const settings = await fetch(app.origin + "/admin/raccoon-proxy/api/settings", {
    method: "PATCH",
    headers: { authorization: "Bearer " + app.adminKey, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      autoRecoveryEnabled: true,
      recoveryIntervalMs: 120000,
      fallbackDirect: false,
    }),
  })
  assert.equal((await settings.json()).recoveryIntervalMs, 120000)
  const first = await testProxy(id + "/test")
  const disabled = first.status.proxies[0]
  assert.equal(first.result.accountTest.proxyDisabled, true)
  assert.equal(disabled.enabled, false)
  assert.match(disabled.recovery.reason, /HTTP 502/)
  assert.equal(disabled.recovery.nextCheckAt - disabled.recovery.lastCheckAt, 120000)
  assert.equal((await testProxy("test-all")).results.length, 0)
  upstream = 200
  const check = () => testProxy(id + "/test")
  const once = await check()
  assert.equal(once.result.recovered, false)
  assert.equal(once.status.proxies[0].recovery.successes, 1)
  assert.equal(once.status.accounts[0].mode, "unavailable")
  const attempted = proxyRequests
  calls.length = 0
  link = 403
  const blocked = await check()
  assert.equal(blocked.status.proxies[0].recovery.successes, 0)
  assert.match(blocked.status.proxies[0].recovery.lastFailure, /连通/)
  assert.deepEqual(calls, [])
  assert.equal(proxyRequests, attempted)
  link = 200
  direct = 502
  assert.match((await check()).status.proxies[0].recovery.lastFailure, /直连/)
  assert.equal(proxyRequests, attempted)
  direct = 200
  upstream = 429
  assert.match((await check()).status.proxies[0].recovery.lastFailure, /代理下/)
  upstream = 200
  assert.equal((await check()).status.proxies[0].recovery.successes, 1)
  const twice = await check()
  assert.equal(twice.result.recovered, true)
  assert.equal(twice.status.proxies[0].enabled, true)
  assert.equal(twice.status.proxies[0].recovery, undefined)
  assert.equal(twice.status.accounts[0].effectiveProxyId, id)
  assert.deepEqual(await enabled(), [true])
  assert.match((await chat()).body, /pong/)
  await pool.updateProxy(id, { enabled: false })
  for (let i = 0; i < 2; i++) {
    const manual = await check()
    assert.equal(manual.result.ok, true)
    assert.equal(manual.status.proxies[0].enabled, false)
    assert.equal(manual.status.proxies[0].recovery, undefined)
  }
})
