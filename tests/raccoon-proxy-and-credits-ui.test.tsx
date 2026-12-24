/** @vitest-environment jsdom */
import assert from "node:assert/strict"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

import { recordAccountOrder, recordCreditsResult, resetCreditsStaleForTest } from "../web/api/credits-stale"
import { CreditsStaleBadge } from "../web/pages/channels/CreditsStaleBadge"
import { RaccoonProxyPool } from "../web/pages/channels/RaccoonProxyPool"

const initialPool = {
  enabled: false,
  strategy: "account-balanced",
  fallbackDirect: true,
  rebalanceOnFailure: true,
  cooldownMs: 60_000,
  autoRecoveryEnabled: true,
  recoveryIntervalMs: 600_000,
  summary: { total: 0, enabled: 0, healthy: 0 },
  proxies: [],
  accounts: [],
}

beforeEach(() => {
  resetCreditsStaleForTest()
  vi.restoreAllMocks()
})

afterEach(() => {
  cleanup()
})

test("RaccoonProxyPool 仅在选中 raccoon 时显示代理池按钮并支持弹窗添加代理", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/admin/raccoon-proxy/api/") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify(initialPool), { status: 200 })
    }
    if (url.endsWith("/admin/raccoon-proxy/api/proxies") && init?.method === "POST") {
      const nextStatus = {
        ...initialPool,
        summary: { total: 1, enabled: 1, healthy: 1 },
        proxies: [
          {
            id: "p1",
            url: "http://127.0.0.1:7890",
            name: "本地代理",
            enabled: true,
            createdAt: new Date().toISOString(),
            healthy: true,
            cooldownLeftMs: 0,
            consecutiveFailures: 0,
            successCount: 0,
            failureCount: 0,
            lastLatencyMs: null,
            lastCheckedAt: null,
            lastError: null,
          },
        ],
      }
      return new Response(JSON.stringify({ entry: nextStatus.proxies[0], status: nextStatus }), { status: 201 })
    }
    return new Response(JSON.stringify(initialPool), { status: 200 })
  })
  vi.stubGlobal("fetch", fetchMock)

  await act(async () => {
    render(
      <div>
        <div className="dim-jh-providerRow" data-provider="raccoon">
          <button type="button" className="dim-jh-provider" aria-selected="true">
            Raccoon (商汤)
          </button>
        </div>
        <main className="dim-jh-panel">
          <span className="dim-jh-channelModelActions">
            <button type="button">模型</button>
          </span>
        </main>
        <RaccoonProxyPool />
      </div>,
    )
  })

  const trigger = await screen.findByRole("button", { name: "Raccoon 代理池设置" })
  assert.ok(trigger)

  await act(async () => {
    fireEvent.click(trigger)
  })

  assert.ok(screen.getByRole("dialog", { name: "Raccoon (商汤) 代理池" }))
  const urlInput = screen.getByPlaceholderText(/socks5h/i)
  const nameInput = screen.getByPlaceholderText("备注（可选）")
  await act(async () => {
    fireEvent.change(urlInput, { target: { value: "http://127.0.0.1:7890" } })
    fireEvent.change(nameInput, { target: { value: "本地代理" } })
    fireEvent.click(screen.getByRole("button", { name: "添加" }))
  })

  assert.ok(await screen.findByText("http://127.0.0.1:7890"))
  assert.ok(screen.getByText("本地代理"))
})

test("代理列表中的账号重测先验证直连，再在指定代理失败时提示自动停用", async () => {
  const pool = {
    ...initialPool,
    enabled: true,
    summary: { total: 1, enabled: 1, healthy: 1 },
    proxies: [
      {
        id: "p1",
        url: "http://127.0.0.1:7890",
        name: "本地代理",
        enabled: true,
        createdAt: new Date().toISOString(),
        healthy: true,
        cooldownLeftMs: 0,
        consecutiveFailures: 0,
        successCount: 0,
        failureCount: 0,
        lastLatencyMs: null,
        lastCheckedAt: null,
        lastError: null,
        assignedAccounts: [{ accountId: "acc-1", nickname: "测试账号", bound: true, rebalanced: false }],
      },
    ],
    accounts: [
      {
        accountId: "acc-1",
        nickname: "测试账号",
        enabled: true,
        boundProxyIds: ["p1"],
        effectiveProxyId: "p1",
        effectiveProxyLabel: "本地代理",
        mode: "bound" as const,
      },
    ],
  }
  const recovery = {
    reason: "指定代理返回 HTTP 502，直连复核通过",
    lastCheckAt: Date.now(),
    nextCheckAt: Date.now() + 600000,
    successes: 0,
  }
  let disabled = false
  let interval = 600000
  const disabledPool = {
    ...pool,
    summary: { total: 1, enabled: 0, healthy: 0 },
    proxies: [{ ...pool.proxies[0], enabled: false, healthy: false, assignedAccounts: [], recovery }],
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/admin/raccoon-proxy/api/") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify(pool), { status: 200 })
    }
    if (url.endsWith("/settings") && init?.method === "PATCH") {
      interval = JSON.parse(String(init.body)).recoveryIntervalMs
      return Response.json({ ...pool, recoveryIntervalMs: interval })
    }
    if (url.endsWith("/proxies/p1") && init?.method === "PATCH") {
      assert.deepEqual(JSON.parse(String(init.body)), { enabled: false })
      return Response.json({ ...disabledPool, proxies: [{ ...disabledPool.proxies[0], recovery: undefined }] })
    }
    if (url.endsWith("/proxies/p1/test") && disabled) {
      recovery.successes++
      return Response.json({ status: disabledPool, result: { id: "p1", connected: true, ok: true, recovered: false } })
    }
    if (url.endsWith("/proxies/p1/test")) {
      return Response.json({
        status: pool,
        result: {
          id: "p1",
          connected: true,
          ok: false,
          status: 200,
          latencyMs: 4,
          accountTest: {
            accountId: "acc-1",
            nickname: "测试账号",
            direct: { ok: true, modelId: "model-a" },
            proxied: { ok: false, message: "限流" },
            proxyDisabled: false,
          },
        },
      })
    }
    if (url.endsWith("/proxies/test-all")) {
      return Response.json({
        status: pool,
        results: [
          {
            id: "p1",
            connected: true,
            ok: true,
            status: 200,
            latencyMs: 4,
            accountTest: {
              accountId: "acc-1",
              nickname: "测试账号",
              direct: { ok: true, modelId: "model-a" },
              proxied: { ok: true },
              proxyDisabled: false,
            },
          },
        ],
      })
    }
    if (url.endsWith("/admin/raccoon-proxy/api/proxies/p1/accounts/acc-1/retest") && init?.method === "POST") {
      disabled = true
      return new Response(
        JSON.stringify({
          accountId: "acc-1",
          proxyId: "p1",
          direct: { ok: true, modelId: "model-a" },
          proxied: { ok: false, modelId: "model-a", message: "代理连接失败" },
          proxyDisabled: true,
          status: disabledPool,
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify(pool), { status: 200 })
  })
  vi.stubGlobal("fetch", fetchMock)

  await act(async () => {
    render(
      <div>
        <div className="dim-jh-providerRow" data-provider="raccoon">
          <button type="button" className="dim-jh-provider" aria-selected="true">
            Raccoon (商汤)
          </button>
        </div>
        <main className="dim-jh-panel">
          <span className="dim-jh-channelModelActions">
            <button type="button">模型</button>
          </span>
        </main>
        <RaccoonProxyPool />
      </div>,
    )
  })
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "Raccoon 代理池设置" }))
  })
  await act(async () => {
    fireEvent.click(await screen.findByRole("button", { name: "测试" }))
  })
  assert.ok(await screen.findByText(/测试账号.*model-a.*未停用代理.*限流/))
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "全部测试" }))
  })
  assert.ok(await screen.findByText(/1 个通过账号重测，自动停用 0 个/))
  assert.ok(screen.getByText(/测试账号.*model-a.*直连和指定代理测试均通过/))
  const minutes = screen.getByLabelText("恢复检测间隔（分钟）") as HTMLInputElement
  assert.equal(minutes.value, "10")
  assert.equal((screen.getByLabelText("自动检测并恢复") as HTMLInputElement).checked, true)
  await act(async () => {
    fireEvent.change(minutes, { target: { value: "5" } })
    fireEvent.blur(minutes)
  })
  assert.equal(interval, 300000)
  const retest = await screen.findByRole("button", { name: "重测 测试账号" })
  await act(async () => {
    fireEvent.click(retest)
  })
  assert.ok(await screen.findByText(/直连可用，但指定代理测试失败/))
  assert.ok(screen.getByText("故障停用"))
  assert.ok(screen.getByText(recovery.reason))
  assert.ok(screen.getByText(/下次检测/))
  assert.ok(screen.getByText("连续通过 0/2"))
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "立即检测恢复" }))
  })
  assert.ok(screen.getByText("连续通过 1/2"))
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "转为手动停用" }))
  })
  assert.ok(screen.getByText("手动停用"))
  assert.equal(screen.queryByRole("button", { name: "立即检测恢复" }), null)
  assert.equal(screen.queryByText(/下次检测/), null)
})

test("CreditsStaleBadge 在积分查询失败回退缓存时于积分后追加括号提示，恢复后自动清除", async () => {
  await act(async () => {
    render(
      <div>
        <div className="dim-jh-providerRow" data-provider="raccoon">
          <button type="button" className="dim-jh-provider" aria-selected="true">
            Raccoon (商汤)
          </button>
        </div>
        <main className="dim-jh-panel">
          <div className="dim-jh-accountList">
            <div className="dim-jh-accountCard">
              <span className="dim-jh-accountName">RaccoonAva (1100)</span>
              <dd className="dim-jh-creditValue" title="3000 积分">
                <strong className="dim-jh-creditTotal">3,000</strong>
              </dd>
            </div>
          </div>
        </main>
        <CreditsStaleBadge />
      </div>,
    )
  })

  await act(async () => {
    recordAccountOrder("raccoon", [{ id: "acc-1", nickname: "RaccoonAva (1100)" }])
    recordCreditsResult("raccoon", [
      {
        accountId: "acc-1",
        nickname: "RaccoonAva (1100)",
        balance: { total: 3000 },
        staleError: "上游超时",
        cachedAt: Date.now() - 120_000,
      },
    ])
  })

  const badge = await screen.findByText("（积分查询失败）")
  assert.ok(badge)
  const dd = document.querySelector<HTMLElement>("dd.dim-jh-creditValue")
  assert.ok(dd?.title.includes("积分查询失败：上游超时"))

  // 恢复成功后自动移除提示
  await act(async () => {
    recordCreditsResult("raccoon", [{ accountId: "acc-1", nickname: "RaccoonAva (1100)", balance: { total: 2900 } }])
  })
  assert.equal(screen.queryByText("（积分查询失败）"), null)
  assert.equal(dd?.title, "3000 积分")
})
