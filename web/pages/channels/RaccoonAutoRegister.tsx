/**
 * Raccoon（商汤）飞狐自动接码配置入口与弹窗。
 * 仅在渠道管理页选中 Raccoon (商汤) 时注入「自动接码」按钮。
 * 在渠道页点击「+ 新建账号 → 短信登录」后，上游本地登录页会被注入自动接码脚本，
 * 由飞狐平台自动取号、收码并完成登录。
 */
import clsx from "clsx"
import { useCallback, useEffect, useState } from "react"
import { createPortal } from "react-dom"

import {
  getRaccoonAutoRegister,
  testFeihuConnection,
  triggerReplenish,
  updateRaccoonAutoRegisterSettings,
  updateReplenishSettings,
  type FeihuTestResult,
  type RaccoonAutoRegisterStatus,
} from "../../api/raccoon-auto-register"
import proxyStyles from "./RaccoonProxyPool.module.less"
import styles from "./RaccoonAutoRegister.module.less"

function selectedProviderId(): string {
  const button = document.querySelector<HTMLButtonElement>(
    '.dim-jh-providerRow[data-provider] button.dim-jh-provider[aria-selected="true"]',
  )
  return button?.closest<HTMLElement>(".dim-jh-providerRow[data-provider]")?.getAttribute("data-provider") || ""
}

export function RaccoonAutoRegister() {
  const [buttonHost, setButtonHost] = useState<HTMLSpanElement | null>(null)
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<RaccoonAutoRegisterStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [user, setUser] = useState("")
  const [pass, setPass] = useState("")
  const [projectId, setProjectId] = useState("11825")
  const [basesText, setBasesText] = useState("")
  const [testResult, setTestResult] = useState<FeihuTestResult | null>(null)
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null)
  const [replenishEnabled, setReplenishEnabled] = useState(false)
  const [minAccounts, setMinAccounts] = useState("30")
  const [maxAttempts, setMaxAttempts] = useState("3")
  const [replenishing, setReplenishing] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const next = await getRaccoonAutoRegister()
      setStatus(next)
      setProjectId(String(next.feihu.projectId ?? 11825))
      setBasesText((next.feihu.bases ?? []).join("\n"))
      setReplenishEnabled(next.replenish?.settings.enabled === true)
      setMinAccounts(String(next.replenish?.settings.minAccounts ?? 30))
      setMaxAttempts(String(next.replenish?.settings.maxAttempts ?? 3))
    } catch (err: any) {
      setNotice({ tone: "error", text: `加载自动接码配置失败：${err?.message ?? String(err)}` })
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
        host.setAttribute("data-c2a-raccoon-auto-register-btn", "1")
        host.className = proxyStyles.triggerHost
      }
      if (host.parentElement !== actions) {
        actions.insertBefore(host, actions.firstChild)
      }
      setButtonHost(host)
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
  }, [])

  useEffect(() => {
    if (!open) return
    void refresh()
  }, [open, refresh])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) setOpen(false)
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [open, busy])

  async function onToggle(enabled: boolean) {
    setBusy(true)
    setNotice(null)
    try {
      const next = await updateRaccoonAutoRegisterSettings({ enabled })
      setStatus(next)
      setNotice({ tone: "ok", text: enabled ? "已启用自动接码" : "已关闭自动接码" })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onSave(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      const patch: any = {
        projectId: Number.parseInt(projectId, 10) || 11825,
        bases: basesText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      }
      if (user.trim()) patch.user = user.trim()
      if (pass.trim()) patch.pass = pass.trim()
      const next = await updateRaccoonAutoRegisterSettings(patch)
      setStatus(next)
      setUser("")
      setPass("")
      setNotice({ tone: "ok", text: "已保存飞狐接码配置" })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onTest() {
    setBusy(true)
    setNotice(null)
    setTestResult(null)
    try {
      const result = await testFeihuConnection()
      setTestResult(result)
      setNotice({
        tone: result.ok ? "ok" : "error",
        text: result.ok
          ? `连接成功：余额 ${result.balance ?? 0} 元，可用取号 ${result.availableNum ?? 0}/${result.maxNum ?? 0}`
          : `连接失败：${result.error ?? "未知错误"}`,
      })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onSaveReplenish(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    setNotice(null)
    try {
      const res = await updateReplenishSettings({
        enabled: replenishEnabled,
        minAccounts: Number.parseInt(minAccounts, 10) || 0,
        maxAttempts: Number.parseInt(maxAttempts, 10) || 3,
      })
      setStatus((prev) => (prev ? { ...prev, replenish: res } : prev))
      setNotice({
        tone: "ok",
        text: replenishEnabled
          ? `已保存自动补号设置（启用账号少于 ${res.settings.minAccounts} 个时自动补号，最多尝试 ${res.settings.maxAttempts} 次）`
          : "已保存自动补号设置（已关闭自动补号）",
      })
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setBusy(false)
    }
  }

  async function onTriggerReplenish() {
    setReplenishing(true)
    setNotice(null)
    try {
      const res = await triggerReplenish()
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              replenish: {
                ...(prev.replenish ?? { settings: { enabled: false, minAccounts: 30, maxAttempts: 3 } }),
                status: res.status,
              },
            }
          : prev,
      )
      setNotice(
        res.started
          ? { tone: "ok", text: "已开始后台补号（不弹窗，会自动取号、发码、收码并登录；进度见下方状态）" }
          : { tone: "error", text: `未能开始补号：${res.reason ?? "未知原因"}` },
      )
      // 轮询刷新补号状态
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 2000))
        const next = await getRaccoonAutoRegister()
        setStatus(next)
        if (next.replenish?.status.running !== true) break
      }
    } catch (err: any) {
      setNotice({ tone: "error", text: err?.message ?? String(err) })
    } finally {
      setReplenishing(false)
    }
  }

  const enabled = status?.enabled === true
  const configured = status?.configured === true
  const replenishStatus = status?.replenish?.status

  return (
    <>
      {buttonHost
        ? createPortal(
            <button
              type="button"
              className="dim-jh-btn dim-jh-iconTextBtn"
              title="配置 Raccoon (商汤) 飞狐自动接码（新建账号→短信登录时自动取号收码）"
              aria-label="Raccoon 自动接码设置"
              onClick={() => setOpen(true)}
            >
              <span
                className={clsx(styles.dot, enabled && configured ? styles.dotOk : proxyStyles.dot)}
                aria-hidden="true"
              />
              自动接码
            </button>,
            buttonHost,
          )
        : null}

      {open
        ? createPortal(
            <div
              className={proxyStyles.backdrop}
              role="presentation"
              onMouseDown={(e) => {
                if (e.target === e.currentTarget && !busy) setOpen(false)
              }}
            >
              <div className={proxyStyles.modal} role="dialog" aria-modal="true" aria-label="Raccoon (商汤) 自动接码">
                <div className={proxyStyles.head}>
                  <div>
                    <h3 className={proxyStyles.title}>Raccoon (商汤) 自动接码</h3>
                    <p className={proxyStyles.sub}>
                      对接飞狐接码平台：在渠道页点击「+ 新建账号 →
                      短信登录」后，登录页自动取号、填写手机号、等待验证码并完成登录。
                    </p>
                  </div>
                  <button
                    type="button"
                    className={proxyStyles.closeBtn}
                    aria-label="关闭自动接码弹窗"
                    onClick={() => setOpen(false)}
                  >
                    ×
                  </button>
                </div>

                <div className={proxyStyles.body}>
                  <div className={styles.section}>
                    <div className={styles.row}>
                      <div className={styles.field}>
                        <span>自动接码总开关</span>
                        <label className={styles.toggleLabel}>
                          <input
                            type="checkbox"
                            checked={enabled}
                            disabled={busy || loading}
                            onChange={(e) => void onToggle(e.target.checked)}
                          />
                          {enabled ? "已启用" : "未启用"}
                        </label>
                      </div>
                      <div className={styles.field}>
                        <span>飞狐配置状态</span>
                        <span className={configured ? styles.badgeOk : styles.badgeWarn}>
                          {configured ? "已配置" : "未配置"}
                        </span>
                      </div>
                    </div>
                  </div>

                  <form className={styles.section} onSubmit={onSave}>
                    <div className={styles.grid}>
                      <div className={styles.field}>
                        <label htmlFor="c2a-feihu-user">飞狐 API 账号（已配置留空则不修改）</label>
                        <input
                          id="c2a-feihu-user"
                          className={proxyStyles.input}
                          placeholder={status?.feihu.user || "user（用户中心 - API对接 的 api_key）"}
                          value={user}
                          disabled={busy}
                          onChange={(e) => setUser(e.target.value)}
                        />
                      </div>
                      <div className={styles.field}>
                        <label htmlFor="c2a-feihu-pass">飞狐 API 密钥（已配置留空则不修改）</label>
                        <input
                          id="c2a-feihu-pass"
                          className={proxyStyles.input}
                          type="password"
                          placeholder={status?.feihu.pass || "pass（用户中心 - API对接 的 API密钥）"}
                          value={pass}
                          disabled={busy}
                          onChange={(e) => setPass(e.target.value)}
                        />
                      </div>
                      <div className={styles.field}>
                        <label htmlFor="c2a-feihu-pid">项目 ID（办公小浣熊默认 11825）</label>
                        <input
                          id="c2a-feihu-pid"
                          className={proxyStyles.input}
                          value={projectId}
                          disabled={busy}
                          onChange={(e) => setProjectId(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className={styles.field}>
                      <label htmlFor="c2a-feihu-bases">备用地址（每行一个，留空使用内置默认地址）</label>
                      <textarea
                        id="c2a-feihu-bases"
                        className={styles.textarea}
                        rows={3}
                        value={basesText}
                        disabled={busy}
                        onChange={(e) => setBasesText(e.target.value)}
                      />
                    </div>
                    <div className={styles.actions}>
                      <button type="submit" className={`dim-jh-btn dim-jh-btn-primary`} disabled={busy}>
                        保存配置
                      </button>
                      <button type="button" className="dim-jh-btn" disabled={busy} onClick={() => void onTest()}>
                        测试连接
                      </button>
                      {testResult?.ok ? (
                        <span className={styles.okText}>
                          余额 {testResult.balance} 元 · 可用 {testResult.availableNum}/{testResult.maxNum}
                        </span>
                      ) : null}
                    </div>
                  </form>

                  {notice ? (
                    <div className={notice.tone === "error" ? styles.errText : styles.okText}>{notice.text}</div>
                  ) : null}

                  <form className={styles.section} onSubmit={onSaveReplenish}>
                    <span className={styles.sectionTitle}>后台自动补号（不弹窗）</span>
                    <div className={styles.row}>
                      <div className={styles.field}>
                        <span>自动补号开关</span>
                        <label className={styles.toggleLabel}>
                          <input
                            type="checkbox"
                            checked={replenishEnabled}
                            disabled={busy}
                            onChange={(e) => setReplenishEnabled(e.target.checked)}
                          />
                          {replenishEnabled ? "已启用（账号不足时自动后台补号）" : "未启用"}
                        </label>
                      </div>
                      <div className={styles.field}>
                        <label htmlFor="c2a-replenish-min">目标启用账号数（低于该值自动补 1 个）</label>
                        <input
                          id="c2a-replenish-min"
                          className={proxyStyles.input}
                          type="number"
                          min={0}
                          max={1000}
                          value={minAccounts}
                          disabled={busy}
                          onChange={(e) => setMinAccounts(e.target.value)}
                        />
                      </div>
                      <div className={styles.field}>
                        <label htmlFor="c2a-replenish-attempts">单轮最多尝试次数</label>
                        <input
                          id="c2a-replenish-attempts"
                          className={proxyStyles.input}
                          type="number"
                          min={1}
                          max={10}
                          value={maxAttempts}
                          disabled={busy}
                          onChange={(e) => setMaxAttempts(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className={styles.actions}>
                      <button type="submit" className="dim-jh-btn" disabled={busy}>
                        保存补号设置
                      </button>
                      <button
                        type="button"
                        className="dim-jh-btn dim-jh-btn-primary"
                        disabled={busy || replenishing || replenishStatus?.running === true}
                        onClick={() => void onTriggerReplenish()}
                      >
                        {replenishStatus?.running || replenishing ? "补号进行中…" : "手动补号"}
                      </button>
                      {replenishStatus ? (
                        <span className={replenishStatus.phase === "failed" ? styles.errText : styles.okText}>
                          {replenishStatus.phase === "running"
                            ? `运行中：${replenishStatus.message}`
                            : replenishStatus.phase === "ok"
                              ? `上次补号成功：${replenishStatus.message}`
                              : replenishStatus.phase === "failed"
                                ? `上次补号失败：${replenishStatus.message}`
                                : "空闲"}
                        </span>
                      ) : null}
                    </div>
                    <p className={styles.hint}>
                      后台补号会在服务端启动浏览器（Xvfb +
                      chromium）并经代理池中同一个代理完成短信登录（浏览器与发码必须同出口
                      IP）；请确保代理池已启用且飞狐接码已配置。失败会自动释放号码并重试。
                    </p>
                  </form>

                  {status?.activeOrders?.length ? (
                    <div className={styles.section}>
                      <span className={styles.sectionTitle}>活跃订单</span>
                      <ul className={styles.list}>
                        {status.activeOrders.map((o) => (
                          <li key={o.orderId}>
                            {o.phone} · 订单 {o.orderId} · 项目 {o.pid}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  <p className={styles.hint}>
                    提示：商汤接口在本机直连会被 WAF 拦（403），请同时在「代理池」里启用代理（并只保留可用代理）；
                    否则短信接口会请求失败。
                  </p>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}
