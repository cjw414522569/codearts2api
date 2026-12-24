import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"

import { createRaccoonProxyPoolService } from "../src/modules/raccoon-proxy/raccoon-proxy.service.ts"
import { resinProxyUrl } from "../src/modules/raccoon-proxy/resin-sync.ts"

const platformId = "platform-hk"
const adminToken = "resin-admin-token"
let count = 3
let generatedAt = "2026-12-24T08:00:00.000Z"

beforeEach(() => {
  count = 3
  generatedAt = "2026-12-24T08:00:00.000Z"
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith("/platforms")) return Response.json({ items: [{ id: platformId, name: "hk" }] })
      return Response.json({
        platform_id: platformId,
        routable_node_count: count,
        egress_ip_count: Math.min(count, 2),
        generated_at: generatedAt,
      })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

function pool(home: string) {
  return createRaccoonProxyPoolService({ home, now: () => Date.parse("2026-12-24T08:01:00.000Z") })
}

test("Resin 按可路由节点数扩缩并复用槽位和账号绑定", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-resin-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const service = pool(home)
  await service.load()
  await service.resin.configure({
    enabled: true,
    apiUrl: "http://resin.test:2260",
    platform: "hk",
    adminToken,
    useAdminToken: true,
  })
  let status = service.getStatus()
  assert.equal(status.proxies.length, 3)
  assert.equal(status.resin?.snapshot.routableNodeCount, 3)
  assert.equal(status.resin?.snapshot.egressIpCount, 2)
  assert.equal(status.resin?.hasProxyToken, false)
  assert.equal(JSON.stringify(status).includes(adminToken), false)
  assert.equal(status.proxies[0].url.includes("resin.test"), true)

  const firstIds = status.proxies.map((item) => item.id)
  count = 1
  await service.resin.sync()
  status = service.getStatus()
  assert.equal(status.proxies.length, 1)
  assert.equal(status.proxies[0].id, firstIds[0])

  count = 4
  await service.resin.sync()
  status = service.getStatus()
  assert.deepEqual(
    status.proxies.map((item) => item.resinSlot),
    [1, 2, 3, 4],
  )
  assert.deepEqual(
    status.proxies.slice(0, 3).map((item) => item.id),
    firstIds,
  )
})

test("Resin 错误或过期快照不会清空代理，关闭同步后会移除托管路由", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-resin-error-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const service = pool(home)
  await service.load()
  await service.resin.configure({ enabled: true, apiUrl: "http://resin.test:2260", platform: "hk", adminToken })
  const before = service.getStatus().proxies.map((item) => item.id)

  generatedAt = "2026-12-23T08:00:00.000Z"
  await assert.rejects(service.resin.sync(), /较早的快照/)
  assert.deepEqual(
    service.getStatus().proxies.map((item) => item.id),
    before,
  )
  assert.match(service.getStatus().resin?.error ?? "", /较早的快照/)

  await service.resin.configure({ enabled: false })
  assert.equal(service.getStatus().proxies.length, 0)
  assert.equal(service.getStatus().resin?.enabled, false)
  const saved = JSON.parse(readFileSync(join(home, "raccoon-proxy-pool.json"), "utf8"))
  assert.equal(JSON.stringify(saved).includes(adminToken), true)
  assert.equal(
    saved.proxies.every((item: { url?: string }) => !item.url),
    true,
  )
})

test("管理地址变更时不复用旧令牌，独立代理密码可编码特殊字符", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "c2a-resin-secret-"))
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const service = pool(home)
  await service.load()
  await service.resin.configure({
    enabled: true,
    apiUrl: "http://resin-a.test:2260",
    platform: "hk",
    adminToken,
    useAdminToken: false,
    proxyUrl: "socks5h://proxy.test:1080",
    proxyToken: "p:a@ss%word",
  })
  const config = service.resin.state()
  assert.match(resinProxyUrl(config!, 1), /p%3Aa%40ss%25word/)
  assert.equal(service.getStatus().resin?.hasProxyToken, true)
  await assert.rejects(
    service.resin.configure({
      enabled: true,
      apiUrl: "http://resin-b.test:2260",
      platform: "hk",
      useAdminToken: false,
    }),
    /重新填写/,
  )
})
