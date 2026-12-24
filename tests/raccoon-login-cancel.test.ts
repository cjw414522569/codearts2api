import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import { rpc, startTestApp } from "./helpers"

function backupPayload(accountId: string, credentialRef: string, credential?: string) {
  return {
    format: "dsh-codearts-auth/backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    credentials: credential === undefined ? {} : { [credentialRef]: credential },
    accounts: [
      {
        id: accountId,
        provider: "raccoon",
        nickname: accountId,
        enabled: true,
        credentialRef,
        refreshable: false,
        createdAt: Date.now(),
      },
    ],
    disabledModels: {},
    permanentLocks: {},
  }
}

async function cancel(app: Awaited<ReturnType<typeof startTestApp>>, accountId: string) {
  const response = await fetch(`${app.origin}/admin/raccoon-proxy/api/login/cancel`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${app.adminKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ accountId }),
  })
  return { response, body: await response.json() }
}

test("关闭 Raccoon 登录窗口会删除没有凭据的占位账号", async (t) => {
  const app = await startTestApp()
  t.onTestFinished(() => app.close())

  await rpc(app.origin, "backup.import", {
    payload: backupPayload("raccoon-pending", "RACCOON_ACCOUNT_PENDING"),
  })
  const result = await cancel(app, "raccoon-pending")
  assert.equal(result.response.status, 200)
  assert.deepEqual(result.body, { accountId: "raccoon-pending", deleted: true })

  const listed = await rpc(app.origin, "account.list", { provider: "raccoon" })
  assert.deepEqual(listed.value.accounts, [])
})

test("已落盘凭据的 Raccoon 账号不会被窗口关闭清理", async (t) => {
  const app = await startTestApp()
  t.onTestFinished(() => app.close())

  await rpc(app.origin, "backup.import", {
    payload: backupPayload(
      "raccoon-valid",
      "RACCOON_ACCOUNT_VALID",
      JSON.stringify({ access_token: "token", user_id: "user-1" }),
    ),
  })
  const result = await cancel(app, "raccoon-valid")
  assert.equal(result.response.status, 200)
  assert.equal(result.body.deleted, false)

  const listed = await rpc(app.origin, "account.list", { provider: "raccoon" })
  assert.equal(listed.value.accounts.length, 1)
  assert.equal(listed.value.accounts[0].id, "raccoon-valid")
})

test("真实等待授权中的窗口取消后，关闭回调端并清理账号和代理绑定", async (t) => {
  const app = await startTestApp()
  t.onTestFinished(() => app.close())
  const created = await rpc(app.origin, "account.create", { provider: "raccoon" })
  assert.equal(created.ok, true)
  const { accountId, loginUrl } = created.value
  const pool = app.host.raccoonProxyPool
  const { entry } = await pool.addProxy({ url: "http://127.0.0.1:9911" })
  await pool.setAccountBinding(accountId, [entry.id])
  const { body } = await cancel(app, accountId)
  assert.deepEqual(body, { accountId, deleted: true })
  assert.equal(app.host.ctx.get("accountPool").findAccount(accountId), undefined)
  assert.deepEqual((await pool.getStatusAsync()).accounts, [])
  await assert.rejects(fetch(loginUrl, { signal: AbortSignal.timeout(1000) }))
})

test("授权成功后 user_info 尚未返回时取消，保留账号并等待上游保存凭据", async (t) => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.hostname === "127.0.0.1") return original(input, init)
    if (url.pathname.includes("user_info")) {
      entered.resolve()
      await release.promise
    }
    return Response.json({ code: 0, data: {} })
  }
  t.onTestFinished(() => {
    globalThis.fetch = original
  })
  const app = await startTestApp()
  t.onTestFinished(() => app.close())
  t.onTestFinished(() => release.resolve())
  const auth = app.host.ctx.get("raccoonAuth")
  const flow = Promise.withResolvers<object>()
  auth.startLogin = async () => ({ result: flow.promise, loginUrl: "http://127.0.0.1:10099/raccoon/login" })
  const created = await rpc(app.origin, "account.create", { provider: "raccoon" })
  const { accountId } = created.value
  flow.resolve({ access_token: "test-token" })
  await entered.promise
  const result = await cancel(app, accountId)
  assert.equal(result.body.deleted, false)
  release.resolve()
  for (let i = 0; i < 100; i++) {
    if ((await rpc(app.origin, "login.poll", { accountId, provider: "raccoon" })).value?.success) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const snapshot = await app.host.raccoonAccounts.snapshot(accountId)
  assert.equal(snapshot?.value.access_token, "test-token")
  assert.equal((await cancel(app, accountId)).body.deleted, false)
})
