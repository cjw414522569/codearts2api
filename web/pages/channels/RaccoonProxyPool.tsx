/**
 * Raccoon (商汤) 代理池管理入口与弹窗。
 * 仅在渠道管理页选中 Raccoon (商汤) 时，通过 Portal 在页头操作栏注入「代理池」按钮。
 */
import clsx from "clsx"
import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import {
  addRaccoonProxy,
  deleteRaccoonProxy,
  getRaccoonProxyPool,
  importRaccoonProxies,
  retestRaccoonAccountOnProxy,
  resetRaccoonProxyHealth,
  setRaccoonAccountBinding,
  testAllRaccoonProxies,
  testRaccoonProxy,
  updateRaccoonProxy,
  updateRaccoonProxySettings,
  type AccountAssignmentMode,
  type AccountTest,
  type ProxyTestResult,
  type ProxyStrategy,
  type RaccoonProxyPoolStatus,
} from "../../api/raccoon-proxy"
import styles from "./RaccoonProxyPool.module.less"
import { ResinPanel } from "./ResinPanel"

function selectedProviderId(): string {
  const button = document.querySelector<HTMLButtonElement>(
    '.dim-jh-providerRow[data-provider] button.dim-jh-provider[aria-selected="true"]',
  )
  return button?.closest<HTMLElement>(".dim-jh-providerRow[data-provider]")?.getAttribute("data-provider") || ""
}

function strategyLabel(strategy: ProxyStrategy | undefined): string {
  if (strategy === "random") return "随机"
  if (strategy === "round-robin") return "轮询"
  return "按账号均衡"
}

function modeBadge(mode: AccountAssignmentMode): { text: string; tone: "ok" | "warn" | "muted" } {
  switch (mode) {
    case "bound":
      return { text: "单独绑定", tone: "ok" }
    case "auto":
      return { text: "自动均衡", tone: "ok" }
    case "rebalanced":
      return { text: "故障已均衡", tone: "warn" }
    case "unavailable":
      return { text: "无可用代理", tone: "warn" }
    default:
      return { text: "直连", tone: "muted" }
  }
}

function accountTestText(result: AccountTest, name?: string) {
  const label = [name || result.nickname || result.accountId, result.direct.modelId].filter(Boolean).join(" · ")
  if (!result.direct.ok) {
    const action = result.proxyDisabled ? "代理已自动停用，25 小时后重新检测" : "未停用代理"
    return `${label} 直连测试未通过，${action}（${result.direct.message || "账号不可用"}）`
  }
  if (result.proxied?.ok) return `${label} 直连和指定代理测试均通过`
  const reason = result.proxied?.message || "代理下账号不可用"
  const action = result.proxyDisabled ? "代理已自动停用" : "未停用代理"
  const check = result.confirmation && !result.confirmation.ok ? "，直连复核也失败" : ""
  return `${label} 直连可用，但指定代理测试失败${check}，${action}（${reason}）`
}

function proxyTestText(result: ProxyTestResult) {
  if (!result.connected) return `连通测试失败（${result.error || "未知错误"}）`
  const link = `代理连通（HTTP ${result.status}，${result.latencyMs}ms）`
  return `${link} · ${result.accountTest ? accountTestText(result.accountTest) : "暂无可验证的账号"}`
}

export function RaccoonProxyPool() {
  const [buttonHost, setButtonHost] = useState<HTMLSpanElement | null>(null)
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<RaccoonProxyPoolStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testingAll, setTestingAll] = useState(false)
  const [retestingKey, setRetestingKey] = useState<string | null>(null)
  const [testResults, setTestResults] = useState<Record<string, string>>({})
  const testing = testingAll || testingId !== null || retestingKey !== null
  const [mode, setMode] = useState<"single" | "batch">("single")
  const [newUrl, setNewUrl] = useState("")
  const [newName, setNewName] = useState("")
  const [batchText, setBatchText] = useState("")
  const [cooldownSec, setCooldownSec] = useState("60")
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null)
  const [draftProxyIds, setDraftProxyIds] = useState<string[]>([])
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null)
  const loadedOnceRef = useRef(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const next = await getRaccoonProxyPool()
      setStatus(next)
      setCooldownSec(String(Math.round(next.cooldownMs / 1000)))
    } catch (err: any) {
      setNotice({ tone: "error", text: `加载代理池失败：${err?.message ?? String(err)}` })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let host: HTMLSpanElement | null = null

    const sync = () => {
      const isRaccoon = selectedProviderId() === "raccoon"
      const actions = isRaccoon
        ? document.querySelector<HTMLElement>("main.dim-jh-panel .dim-jh-channelModelActions")
        : null
      if (!isRaccoon || !actions) {
        host?.remove()
        host = null
        setButtonHost(null)
        return
      }
      if (!host) {
        host = document.createElement("span")
        host.setAttribute("data-c2a-raccoon-proxy-btn", "1")
        host.className = styles.triggerHost
      }
      if (host.parentElement !== actions) {
        actions.insertBefore(host, actions.firstChild)
      }
      setButtonHost(host)
      if (!loadedOnceRef.current) {
        loadedOnceRef.current = true
        void refresh()
      }
    }

    let scheduled = false
    const scheduleSync = () => {
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        sync()
      })
    }

    sync()
    const observer = new MutationObserver(scheduleSync)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-selected"],
    })
    return () => {
      observer.disconnect()
      host?.remove()
    }
  }, [refresh])

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  // 面板打开时跟进后台恢复与 Resin 同步。切换设置或开始手动测试时撤销旧请求。
  useEffect(() => {
    if (
      !open ||
      loading ||
      busy ||
      testing ||
      !status ||
      (!status.resin?.enabled && !status.proxies.some((p) => p.recovery?.nextCheckAt != null))
    )
      return
    const controller = new AbortController()
    const timer = setInterval(() => {
      if (document.hidden) return
      void getRaccoonProxyPool(controller.signal)
        .then((next) => {
          if (controller.signal.aborted) return
          setStatus(next)
          const restored = next.proxies.filter(
            (p) => p.enabled && status.proxies.some((prev) => prev.id === p.id && prev.recovery),
          )
          if (restored.length) {
            setTestResults((prev) =>
              Object.fromEntries(Object.entries(prev).filter(([id]) => !restored.some((p) => p.id === id))),
            )
            setNotice({ tone: "ok", text: `${restored.length} 个故障代理已恢复并重新参与分配` })
          }
        })
        .catch(() => {})
    }, 10_000)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [open, loading, busy, testing, status])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy && !testingAll) setOpen(false)
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [open, busy, testingAll])

  async function onSettingsChange(patch: {
    enabled?: boolean
    strategy?: ProxyStrategy
    fallbackDirect?: boolean
    rebalanceOnFailure?: boolean
    cooldownMs?: number
    autoRecoveryEnabled?: boolean
    recoveryIntervalMs?: number
  }) {
    setBusy(true)
    setNotice(null)
    try {
      const next = await updateRaccoonProxySettings(patch)
      setStatus(next)
      setCooldownSec(String(Math.round(next.cooldownMs / 1000)))
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onAddSingle(event: React.FormEvent) {
    event.preventDefault()
    if (!newUrl.trim()) return
    setBusy(true)
    setNotice(null)
    try {
      const res = await addRaccoonProxy({ url: newUrl.trim(), name: newName.trim() })
      setStatus(res.status)
      setNewUrl("")
      setNewName("")
      setNotice({ tone: "ok", text: `已添加代理 ${res.entry.url}` })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onImportBatch(event: React.FormEvent) {
    event.preventDefault()
    if (!batchText.trim()) return
    setBusy(true)
    setNotice(null)
    try {
      const res = await importRaccoonProxies(batchText)
      setStatus(res.status)
      if (res.added > 0) setBatchText("")
      const parts = [`新增 ${res.added} 条`]
      if (res.skipped > 0) parts.push(`跳过重复 ${res.skipped} 条`)
      if (res.errors.length > 0) parts.push(`失败 ${res.errors.length} 条：${res.errors.slice(0, 3).join("；")}`)
      setNotice({ tone: res.errors.length > 0 && res.added === 0 ? "error" : "ok", text: parts.join(" · ") })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onToggleProxy(id: string, enabled: boolean) {
    setBusy(true)
    setNotice(null)
    try {
      const next = await updateRaccoonProxy(id, { enabled })
      setStatus(next)
      setTestResults((prev) => ({ ...prev, [id]: "" }))
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onDeleteProxy(id: string) {
    setBusy(true)
    setNotice(null)
    try {
      const next = await deleteRaccoonProxy(id)
      setStatus(next)
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onTestProxy(id: string) {
    setTestingId(id)
    setNotice(null)
    try {
      const res = await testRaccoonProxy(id)
      setStatus(res.status)
      const item = res.status.proxies.find((p) => p.id === id)
      const text = res.result.recovered
        ? "连续两次恢复检测通过，代理已重新启用"
        : item?.recovery && res.result.recovered === false
          ? res.result.ok
            ? "恢复检测通过 1/2，再通过一次即可自动启用"
            : `恢复检测失败，代理保持停用（${item.recovery.lastFailure || "重测未通过"}）`
          : proxyTestText(res.result)
      setTestResults((prev) => ({ ...prev, [id]: "" }))
      setNotice({ tone: res.result.ok ? "ok" : "error", text })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setTestingId(null)
    }
  }

  async function onTestAll() {
    setTestingAll(true)
    setNotice(null)
    try {
      const res = await testAllRaccoonProxies()
      setStatus(res.status)
      setTestResults(Object.fromEntries(res.results.map((r) => [r.id, proxyTestText(r)])))
      const connected = res.results.filter((r) => r.connected).length
      const okCount = res.results.filter((r) => r.ok).length
      const disabled = res.results.filter((r) => r.accountTest?.proxyDisabled).length
      setNotice({
        tone: okCount === res.results.length ? "ok" : "error",
        text: `共测试 ${res.results.length} 个代理，${connected} 个连通，${okCount} 个通过账号重测，自动停用 ${disabled} 个`,
      })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setTestingAll(false)
    }
  }

  async function onRetestAccount(proxyId: string, accountId: string, nickname: string) {
    const key = `${proxyId}:${accountId}`
    setRetestingKey(key)
    setNotice(null)
    try {
      const result = await retestRaccoonAccountOnProxy(proxyId, accountId)
      setStatus(result.status)
      const text = accountTestText(result, nickname)
      setTestResults((prev) => ({ ...prev, [proxyId]: "" }))
      setNotice({ tone: result.proxied?.ok ? "ok" : "error", text })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setRetestingKey(null)
    }
  }

  async function onResetHealth() {
    setBusy(true)
    setNotice(null)
    try {
      const next = await resetRaccoonProxyHealth()
      setStatus(next)
      setNotice({ tone: "ok", text: "已清除全部代理的冷却状态与错误计数" })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  function startEditBinding(accountId: string, boundProxyIds: string[]) {
    setEditingAccountId(accountId)
    setDraftProxyIds(boundProxyIds.slice())
  }

  function toggleDraftProxy(proxyId: string) {
    setDraftProxyIds((prev) => (prev.includes(proxyId) ? prev.filter((id) => id !== proxyId) : [...prev, proxyId]))
  }

  async function onSaveBinding(accountId: string, proxyIds: string[]) {
    setBusy(true)
    setNotice(null)
    try {
      const next = await setRaccoonAccountBinding(accountId, proxyIds)
      setStatus(next)
      setEditingAccountId(null)
      setNotice({
        tone: "ok",
        text: proxyIds.length > 0 ? `已更新账号绑定（共绑定 ${proxyIds.length} 个 IP）` : "已恢复为自动均衡分配",
      })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  const summary = status?.summary ?? { total: 0, enabled: 0, healthy: 0 }
  const accounts = status?.accounts ?? []
  const activeProxyIds = new Set(status?.proxies.map((p) => p.id))
  const dotClass = status?.enabled ? (summary.healthy > 0 ? styles.dotOk : styles.dotWarn) : undefined
  const btnText =
    status && summary.total > 0
      ? status.enabled
        ? `代理池 ${summary.healthy}/${summary.enabled}`
        : `代理池 (${summary.total})`
      : "代理池"
  const btnTitle = status?.enabled
    ? `Raccoon 代理池已启用（${strategyLabel(status.strategy)}，健康 ${summary.healthy}/${summary.enabled}）`
    : "配置 Raccoon (商汤) 专属代理池（支持每 IP 自动均衡账号、账号单独绑定 IP 与故障转移）"

  return (
    <>
      {buttonHost
        ? createPortal(
            <button
              type="button"
              className="dim-jh-btn dim-jh-iconTextBtn"
              title={btnTitle}
              aria-label="Raccoon 代理池设置"
              onClick={() => setOpen(true)}
            >
              <span className={clsx(styles.dot, dotClass)} aria-hidden="true" />
              {btnText}
            </button>,
            buttonHost,
          )
        : null}

      {open
        ? createPortal(
            <div
              className={styles.backdrop}
              role="presentation"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget && !busy && !testingAll) setOpen(false)
              }}
            >
              <div className={styles.modal} role="dialog" aria-modal="true" aria-label="Raccoon (商汤) 代理池">
                <div className={styles.head}>
                  <div>
                    <h3 className={styles.title}>Raccoon (商汤) 代理池</h3>
                    <p className={styles.sub}>
                      支持每个 IP 自动均衡账号、指定账号单独绑定 IP，以及 IP 不可用时自动均衡到其他可用 IP。
                    </p>
                  </div>
                  <button
                    type="button"
                    className={styles.closeBtn}
                    aria-label="关闭代理池弹窗"
                    onClick={() => setOpen(false)}
                  >
                    ×
                  </button>
                </div>

                <div className={styles.body}>
                  <div className={styles.settingsGrid}>
                    <div className={styles.field}>
                      <span>代理池总开关</span>
                      <label className={styles.toggleLabel}>
                        <input
                          type="checkbox"
                          checked={status?.enabled === true}
                          disabled={busy || loading}
                          onChange={(e) => void onSettingsChange({ enabled: e.target.checked })}
                        />
                        {status?.enabled ? "已启用" : "未启用（直连）"}
                      </label>
                    </div>

                    <div className={styles.field}>
                      <label htmlFor="c2a-raccoon-strategy">调度策略</label>
                      <select
                        id="c2a-raccoon-strategy"
                        className={styles.select}
                        value={status?.strategy ?? "account-balanced"}
                        disabled={busy || loading}
                        onChange={(e) => void onSettingsChange({ strategy: e.target.value as ProxyStrategy })}
                      >
                        <option value="account-balanced">按账号均衡（每 IP 自动均衡账号）</option>
                        <option value="round-robin">按请求轮询（Round-Robin）</option>
                        <option value="random">按请求随机（Random）</option>
                      </select>
                    </div>

                    <div className={styles.field}>
                      <label htmlFor="c2a-raccoon-cooldown">失败冷却时长（秒）</label>
                      <input
                        id="c2a-raccoon-cooldown"
                        type="number"
                        min={5}
                        max={3600}
                        className={styles.input}
                        value={cooldownSec}
                        disabled={busy || loading}
                        onChange={(e) => setCooldownSec(e.target.value)}
                        onBlur={() => {
                          const sec = Number.parseInt(cooldownSec, 10)
                          if (Number.isFinite(sec) && sec >= 5) {
                            void onSettingsChange({ cooldownMs: sec * 1000 })
                          }
                        }}
                      />
                    </div>

                    <div className={styles.field}>
                      <span>IP 失效重均衡</span>
                      <label className={styles.toggleLabel}>
                        <input
                          type="checkbox"
                          checked={status?.rebalanceOnFailure !== false}
                          disabled={busy || loading}
                          onChange={(e) => void onSettingsChange({ rebalanceOnFailure: e.target.checked })}
                        />
                        IP 不可用时均衡到其他可用 IP
                      </label>
                    </div>

                    <div className={styles.field}>
                      <span>兜底策略</span>
                      <label className={styles.toggleLabel}>
                        <input
                          type="checkbox"
                          checked={status?.fallbackDirect !== false}
                          disabled={busy || loading}
                          onChange={(e) => void onSettingsChange({ fallbackDirect: e.target.checked })}
                        />
                        全部不可用时回退直连
                      </label>
                    </div>
                    <div className={styles.field}>
                      <span>故障代理恢复</span>
                      <label className={styles.toggleLabel}>
                        <input
                          type="checkbox"
                          checked={status?.autoRecoveryEnabled !== false}
                          disabled={busy || loading || testing}
                          onChange={(e) => void onSettingsChange({ autoRecoveryEnabled: e.target.checked })}
                        />
                        自动检测并恢复
                      </label>
                    </div>
                    <div className={styles.field}>
                      <label htmlFor="c2a-raccoon-recovery">恢复检测间隔（分钟）</label>
                      <input
                        key={status?.recoveryIntervalMs}
                        id="c2a-raccoon-recovery"
                        type="number"
                        min={1}
                        max={1440}
                        className={styles.input}
                        defaultValue={(status?.recoveryIntervalMs ?? 600000) / 60000}
                        disabled={busy || loading || testing || status?.autoRecoveryEnabled === false}
                        onBlur={(e) => {
                          const minutes = e.currentTarget.valueAsNumber
                          if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
                            e.currentTarget.value = String((status?.recoveryIntervalMs ?? 600000) / 60000)
                            setNotice({ tone: "error", text: "恢复检测间隔请填写 1 至 1440 之间的整数" })
                            return
                          }
                          if (minutes * 60000 !== status?.recoveryIntervalMs)
                            void onSettingsChange({ recoveryIntervalMs: minutes * 60000 })
                        }}
                      />
                    </div>
                    <div className={styles.recoveryHelp}>
                      代理池开启时，仅检测故障停用的代理。连通、直连和代理重测连续两轮通过后自动启用。检测会调用模型，可能消耗积分。
                    </div>
                  </div>

                  {status && (
                    <ResinPanel
                      pool={status}
                      disabled={busy || testing || loading}
                      setBusy={setBusy}
                      onUpdate={(next) => {
                        setStatus(next)
                        setNotice(null)
                        setTestResults({})
                      }}
                    />
                  )}

                  <div className={styles.addBox}>
                    <div className={styles.addTabs}>
                      <span className={styles.toolbarTitle}>添加代理</span>
                      <div className={styles.modeGroup}>
                        <button
                          type="button"
                          className="dim-jh-btn"
                          data-kind={mode === "single" ? "primary" : undefined}
                          onClick={() => setMode("single")}
                        >
                          单条添加
                        </button>
                        <button
                          type="button"
                          className="dim-jh-btn"
                          data-kind={mode === "batch" ? "primary" : undefined}
                          onClick={() => setMode("batch")}
                        >
                          批量导入
                        </button>
                      </div>
                    </div>

                    {mode === "single" ? (
                      <form className={styles.addRow} onSubmit={onAddSingle}>
                        <input
                          type="text"
                          className={styles.input}
                          placeholder="http://127.0.0.1:7890 或 socks5h://user:pass@host:1080"
                          value={newUrl}
                          onChange={(e) => setNewUrl(e.target.value)}
                          autoComplete="off"
                          spellCheck={false}
                        />
                        <input
                          type="text"
                          className={styles.input}
                          placeholder="备注（可选）"
                          value={newName}
                          onChange={(e) => setNewName(e.target.value)}
                        />
                        <button
                          type="submit"
                          className="dim-jh-btn"
                          data-kind="primary"
                          disabled={busy || !newUrl.trim()}
                        >
                          添加
                        </button>
                      </form>
                    ) : (
                      <form onSubmit={onImportBatch} className={styles.list}>
                        <textarea
                          className={styles.textarea}
                          placeholder={
                            "每行一条代理地址，可选空格或 # 后附备注：\nhttp://127.0.0.1:7890 # 节点A\nsocks5h://user:pass@10.0.0.2:1080 节点B"
                          }
                          value={batchText}
                          onChange={(e) => setBatchText(e.target.value)}
                          spellCheck={false}
                        />
                        <div className={styles.toolbarActions}>
                          <button
                            type="submit"
                            className="dim-jh-btn"
                            data-kind="primary"
                            disabled={busy || !batchText.trim()}
                          >
                            导入代理
                          </button>
                        </div>
                      </form>
                    )}
                  </div>

                  {notice ? (
                    <div
                      className={clsx(styles.notice, notice.tone === "ok" ? styles.noticeOk : styles.noticeError)}
                      role={notice.tone === "ok" ? "status" : "alert"}
                    >
                      {notice.text}
                    </div>
                  ) : null}

                  <div className={styles.toolbar}>
                    <span className={styles.toolbarTitle}>
                      代理列表（共 {summary.total} 条 · 启用 {summary.enabled} · 健康 {summary.healthy}）
                    </span>
                    <div className={styles.toolbarActions}>
                      <button
                        type="button"
                        className="dim-jh-btn"
                        disabled={busy || testing || summary.enabled === 0}
                        onClick={() => void onTestAll()}
                      >
                        {testingAll ? "测试中…" : "全部测试"}
                      </button>
                      <button
                        type="button"
                        className="dim-jh-btn"
                        disabled={busy || testing || summary.total === 0}
                        onClick={() => void onResetHealth()}
                      >
                        重置冷却
                      </button>
                    </div>
                  </div>

                  <div className={styles.list}>
                    {!status || status.proxies.length === 0 ? (
                      <div className={styles.empty}>
                        {status?.resin?.enabled
                          ? "暂无可路由的 Resin 节点，等待下次同步。"
                          : "代理池为空，请先添加代理或配置 Resin。"}
                      </div>
                    ) : (
                      status.proxies.map((item) => {
                        const coolingSec = Math.ceil(item.cooldownLeftMs / 1000)
                        const recovery = item.recovery
                        const badgeText = recovery
                          ? "故障停用"
                          : !item.enabled
                            ? "手动停用"
                            : coolingSec > 0
                              ? `冷却中 ${coolingSec}s`
                              : "健康"
                        const badgeClass = recovery
                          ? styles.badgeWarn
                          : !item.enabled
                            ? styles.badgeMuted
                            : coolingSec > 0
                              ? styles.badgeWarn
                              : styles.badgeOk
                        const assigned = item.assignedAccounts ?? []
                        return (
                          <div
                            key={item.id}
                            className={clsx(styles.item, !item.enabled && !recovery && styles.itemDisabled)}
                          >
                            <div className={styles.itemMain}>
                              <div className={styles.itemTop}>
                                <span className={styles.url}>{item.url}</span>
                                {item.name ? <span className={styles.nameTag}>{item.name}</span> : null}
                                <span className={clsx(styles.badge, badgeClass)}>{badgeText}</span>
                              </div>
                              <div className={styles.itemMeta}>
                                <span>分配账号 {assigned.length}</span>
                                <span>成功 {item.successCount}</span>
                                <span>失败 {item.failureCount}</span>
                                {item.lastLatencyMs !== null ? <span>延迟 {item.lastLatencyMs}ms</span> : null}
                                {item.egressIp ? <span>出口 {item.egressIp}</span> : null}
                                {(item.duplicateProxyIds?.length ?? 0) > 0 ? (
                                  <span className={styles.itemErr}>
                                    出口与 {item.duplicateProxyIds?.length} 条代理重复
                                  </span>
                                ) : null}
                                {item.lastError ? (
                                  <span className={styles.itemErr}>最近错误：{item.lastError}</span>
                                ) : null}
                              </div>
                              {recovery && (
                                <div className={styles.recoveryInfo}>
                                  <span>{recovery.reason}</span>
                                  <span>
                                    连续通过 {recovery.successes}/{recovery.requiredSuccesses ?? 2}
                                  </span>
                                  <span>
                                    {recovery.nextCheckAt == null
                                      ? "自动恢复已暂停"
                                      : `下次检测 ${new Date(recovery.nextCheckAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`}
                                  </span>
                                  {recovery.lastFailure && (
                                    <span className={styles.itemErr}>上次检测 · {recovery.lastFailure}</span>
                                  )}
                                </div>
                              )}
                              {testResults[item.id] ? (
                                <div className={styles.itemMeta}>上次测试 · {testResults[item.id]}</div>
                              ) : null}
                              {assigned.length > 0 ? (
                                <div className={styles.assignedRow}>
                                  {assigned.map((acc) => (
                                    <span
                                      key={acc.accountId}
                                      className={clsx(styles.assignedChip, acc.rebalanced && styles.assignedChipWarn)}
                                    >
                                      <span>
                                        {acc.rebalanced ? "故障均衡" : acc.bound ? "绑定" : "均衡"}：{acc.nickname}
                                      </span>
                                      <button
                                        type="button"
                                        className={styles.retestButton}
                                        disabled={busy || testing}
                                        aria-label={`重测 ${acc.nickname}`}
                                        onClick={() => void onRetestAccount(item.id, acc.accountId, acc.nickname)}
                                      >
                                        {retestingKey === `${item.id}:${acc.accountId}` ? "测试中…" : "重测"}
                                      </button>
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                            </div>
                            <div className={styles.itemActions}>
                              <button
                                type="button"
                                className="dim-jh-btn"
                                disabled={busy || testing}
                                onClick={() => void onTestProxy(item.id)}
                              >
                                {testingId === item.id
                                  ? "测试中…"
                                  : recovery?.nextCheckAt != null
                                    ? "立即检测恢复"
                                    : "测试"}
                              </button>
                              {recovery && (
                                <button
                                  type="button"
                                  className="dim-jh-btn"
                                  disabled={busy || testing}
                                  onClick={() => void onToggleProxy(item.id, false)}
                                >
                                  转为手动停用
                                </button>
                              )}
                              <button
                                type="button"
                                className="dim-jh-btn"
                                disabled={busy || testing}
                                onClick={() => void onToggleProxy(item.id, !item.enabled)}
                              >
                                {item.enabled ? "停用" : "启用"}
                              </button>
                              {!item.resinSlot && (
                                <button
                                  type="button"
                                  className="dim-jh-btn"
                                  disabled={busy || testing}
                                  onClick={() => void onDeleteProxy(item.id)}
                                >
                                  删除
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })
                    )}
                  </div>

                  <div className={styles.toolbar}>
                    <span className={styles.toolbarTitle}>账号 IP 绑定与均衡（{accounts.length} 个商汤账号）</span>
                  </div>

                  <div className={styles.list}>
                    {accounts.length === 0 ? (
                      <div className={styles.empty}>暂无 Raccoon (商汤) 账号，添加账号后可在此单独绑定 IP。</div>
                    ) : (
                      accounts.map((acc) => {
                        const badge = modeBadge(acc.mode)
                        const badgeClass =
                          badge.tone === "ok"
                            ? styles.badgeOk
                            : badge.tone === "warn"
                              ? styles.badgeWarn
                              : styles.badgeMuted
                        const isEditing = editingAccountId === acc.accountId
                        const parkedIds = (isEditing ? draftProxyIds : acc.boundProxyIds).filter(
                          (id) => !activeProxyIds.has(id),
                        )
                        return (
                          <div key={acc.accountId} className={styles.accountCard}>
                            <div className={styles.accountRow}>
                              <div className={styles.accountInfo}>
                                <div className={styles.accountTitle}>
                                  <span>{acc.nickname}</span>
                                  <span className={clsx(styles.badge, badgeClass)}>{badge.text}</span>
                                  {!acc.enabled ? (
                                    <span className={clsx(styles.badge, styles.badgeMuted)}>账号已停用</span>
                                  ) : null}
                                </div>
                                <div className={styles.accountSub}>当前生效：{acc.effectiveProxyLabel}</div>
                                {parkedIds.length > 0 && (
                                  <div className={styles.accountSub}>
                                    保留了 {parkedIds.length} 条暂时移出代理池的 Resin 绑定
                                  </div>
                                )}
                              </div>
                              <div className={styles.itemActions}>
                                {acc.boundProxyIds.length > 0 && !isEditing ? (
                                  <button
                                    type="button"
                                    className="dim-jh-btn"
                                    disabled={busy || testing}
                                    onClick={() => void onSaveBinding(acc.accountId, [])}
                                  >
                                    恢复自动均衡
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="dim-jh-btn"
                                  disabled={busy || (!isEditing && (status?.proxies.length ?? 0) === 0)}
                                  onClick={() =>
                                    isEditing
                                      ? setEditingAccountId(null)
                                      : startEditBinding(acc.accountId, acc.boundProxyIds)
                                  }
                                >
                                  {isEditing ? "取消" : "绑定 IP"}
                                </button>
                              </div>
                            </div>

                            {isEditing ? (
                              <div className={styles.bindingEditor}>
                                <span className={styles.bindingHint}>
                                  勾选该账号专属绑定的代理（可多选），清空全部绑定后恢复自动均衡。
                                </span>
                                <div className={styles.bindingChecks}>
                                  {parkedIds.length > 0 && (
                                    <button
                                      type="button"
                                      className="dim-jh-btn"
                                      onClick={() =>
                                        setDraftProxyIds((ids) => ids.filter((id) => activeProxyIds.has(id)))
                                      }
                                    >
                                      清除暂时移出的绑定
                                    </button>
                                  )}
                                  {(status?.proxies ?? []).map((proxy) => (
                                    <label key={proxy.id} className={styles.bindingOption}>
                                      <input
                                        type="checkbox"
                                        checked={draftProxyIds.includes(proxy.id)}
                                        onChange={() => toggleDraftProxy(proxy.id)}
                                      />
                                      <span>
                                        {proxy.name ? `${proxy.name} (${proxy.url})` : proxy.url}
                                        {!proxy.enabled ? " [已停用]" : proxy.cooldownLeftMs > 0 ? " [冷却中]" : ""}
                                      </span>
                                    </label>
                                  ))}
                                </div>
                                <div className={styles.toolbarActions}>
                                  <button
                                    type="button"
                                    className="dim-jh-btn"
                                    data-kind="primary"
                                    disabled={busy || testing}
                                    onClick={() => void onSaveBinding(acc.accountId, draftProxyIds)}
                                  >
                                    保存绑定
                                  </button>
                                </div>
                              </div>
                            ) : null}
                          </div>
                        )
                      })
                    )}
                  </div>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
