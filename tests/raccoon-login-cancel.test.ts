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
