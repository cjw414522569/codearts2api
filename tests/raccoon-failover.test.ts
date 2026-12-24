import assert from "node:assert/strict"
import { test, vi, type TestContext } from "vite-plus/test"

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
  const app = await startTestApp()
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
  return { calls, chat, enabled, app }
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
  const result = await chat()
  assert.notEqual(result.status, 200)
  assert.deepEqual(calls, ["bad", "good"])
  assert.deepEqual(await enabled(), [false, true, true])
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
