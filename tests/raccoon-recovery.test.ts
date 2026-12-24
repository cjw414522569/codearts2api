import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, vi, type TestContext } from "vite-plus/test"

import { createRaccoonProxyPoolService } from "../src/modules/raccoon-proxy/raccoon-proxy.service.ts"
import { createRaccoonRetestService } from "../src/modules/raccoon-proxy/raccoon-retest.service.ts"

function tempHome(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "c2a-recovery-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test("旧配置里的停用代理保持手动停用，重启保留新故障代理的进度和检测时间", async (t) => {
  const home = tempHome(t)
  const old = { id: "old", url: "http://127.0.0.1:9111", enabled: false }
  writeFileSync(join(home, "raccoon-proxy-pool.json"), JSON.stringify({ enabled: true, proxies: [old] }))
  let clock = 1_000_000
  const create = async () => {
    const pool = createRaccoonProxyPoolService({ home, now: () => clock })
    await pool.load()
    return pool
  }
  const first = await create()
  assert.equal(first.getStatus().autoRecoveryEnabled, true)
  assert.equal(first.getStatus().recoveryIntervalMs, 600000)
  assert.equal(first.getStatus().proxies[0].recovery, undefined)
  const {
    entry: { id },
  } = await first.addProxy({ url: "http://127.0.0.1:9112" })
  await first.disableForFailure(id, "代理请求异常")
  await first.updateSettings({ recoveryIntervalMs: 300000 })
  clock += 299999
  assert.deepEqual(first.dueRecoveryIds(), [])
  clock++
  assert.deepEqual(first.dueRecoveryIds(), [id])
  await first.finishRecovery(id, first.recoveryTarget(id)!)
  first.resetHealth()
  await first.updateSettings({ autoRecoveryEnabled: false })
  const second = await create()
  assert.equal(second.getStatus().autoRecoveryEnabled, false)
  assert.equal(second.getStatus().proxies[1].recovery?.successes, 1)
  assert.equal(second.getStatus().proxies[1].recovery?.nextCheckAt, null)
  clock += 300000
  assert.deepEqual(second.dueRecoveryIds(), [])
  await second.updateSettings({ autoRecoveryEnabled: true })
  assert.equal(second.getStatus().proxies[1].recovery?.nextCheckAt, clock)
  assert.deepEqual(second.dueRecoveryIds(), [id])
  await second.finishRecovery(id, second.recoveryTarget(id)!)
  const third = await create()
  assert.deepEqual(
    third.getStatus().proxies.map((p) => p.enabled),
    [false, true],
  )
  assert.deepEqual(third.dueRecoveryIds(), [])
})

test("故障代理改为手动停用、换地址、全局暂停或删除后，迟到的通过结果无效", async (t) => {
  const pool = createRaccoonProxyPoolService({ home: tempHome(t) })
  await pool.load()
  await pool.updateSettings({ enabled: true })
  const {
    entry: { id },
  } = await pool.addProxy({ url: "http://127.0.0.1:9113" })
  await pool.disableForFailure(id, "代理请求异常")
  const stale = pool.recoveryTarget(id)!
  await pool.finishRecovery(id, stale)
  assert.equal(await pool.finishRecovery(id, stale), false)
  for (const flag of ["enabled", "autoRecoveryEnabled"]) {
    const inFlight = pool.recoveryTarget(id)!
    await pool.updateSettings({ [flag]: false })
    assert.equal(pool.recoveryTarget(id), undefined)
    await pool.updateSettings({ [flag]: true })
    assert.equal(await pool.finishRecovery(id, inFlight), false)
  }
  const interrupted = pool.recoveryTarget(id)!
  await pool.updateProxy(id, { enabled: false })
  assert.equal(await pool.finishRecovery(id, interrupted), false)
  assert.equal(pool.getStatus().proxies[0].recovery, undefined)
  assert.equal(pool.getStatus().proxies[0].enabled, false)
  await pool.updateProxy(id, { enabled: true })
  await pool.disableForFailure(id, "新故障")
  const previous = pool.recoveryTarget(id)!
  await pool.updateProxy(id, { url: "http://127.0.0.1:9114" })
  assert.equal(pool.recoveryTarget(id), undefined)
  assert.equal(await pool.finishRecovery(id, previous), false)
  await pool.deleteProxy(id)
  assert.equal(await pool.finishRecovery(id, previous), false)
  assert.deepEqual(pool.getStatus().proxies, [])
})

test("定时恢复仅检查到期的故障代理，手动点击与后台任务合并，停机后不再检测", async (t) => {
  const home = tempHome(t)
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
  t.onTestFinished(() => vi.useRealTimers())
  let clock = 1_000_000
  const calls: string[] = []
  const wait = Promise.withResolvers<void>()
  const account = { id: "acc", nickname: "A", enabled: true, credentialRef: "test", provider: "raccoon" }
  const state = { entry: account, raw: "test", value: {} }
  const pool = createRaccoonProxyPoolService({
    home,
    now: () => clock,
    listAccounts: () => [account],
    transport: async (_url, init, proxy) => {
      assert.equal(proxy.port, 9116)
      if (init?.method === "HEAD") {
        calls.push("HEAD")
        await wait.promise
        return new Response(null)
      }
      calls.push("proxy")
      return new Response(null)
    },
  })
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    calls.push("direct")
    return new Response(null)
  }
  const restore = pool.installGlobalFetchHook()
  t.onTestFinished(() => {
    restore()
    globalThis.fetch = original
  })
  await pool.load()
  await pool.updateSettings({ enabled: true, recoveryIntervalMs: 60000 })
  await pool.addProxy({ url: "http://127.0.0.1:9115", enabled: false })
  const {
    entry: { id },
  } = await pool.addProxy({ url: "http://127.0.0.1:9116" })
  await pool.disableForFailure(id, "连接失败")
  const retest = createRaccoonRetestService(
    pool,
    {
      snapshot: async () => state,
      runTest: async (_id, probe) => ({ snapshot: state, result: await probe({}) }),
    },
    async () => {
      const response = await fetch("https://xiaohuanxiong.com/api/web/llm/v2/chat/completions")
      return { ok: response.ok, modelId: "example" }
    },
  )
  t.onTestFinished(() => retest.stop())
  retest.start()
  retest.start()
  clock += 59999
  await vi.advanceTimersByTimeAsync(60000)
  assert.deepEqual(calls, [])
  clock++
  await vi.advanceTimersByTimeAsync(20000)
  assert.deepEqual(calls, ["HEAD"])
  const manual = retest.testProxy(id)
  wait.resolve()
  await manual
  assert.deepEqual(calls, ["HEAD", "direct", "proxy"])
  assert.equal(pool.getStatus().proxies[1].recovery?.successes, 1)
  clock += 60000
  await vi.advanceTimersByTimeAsync(10000)
  await vi.waitFor(() => assert.equal(pool.getStatus().proxies[1].enabled, true))
  assert.deepEqual(calls, ["HEAD", "direct", "proxy", "HEAD", "direct", "proxy"])
  await pool.disableForFailure(id, "再次故障")
  retest.stop()
  clock += 60000
  await vi.advanceTimersByTimeAsync(60000)
  assert.equal(calls.length, 6)
})
