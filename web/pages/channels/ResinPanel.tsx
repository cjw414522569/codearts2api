import clsx from "clsx"
import { useState } from "react"

import { configureResin, syncResin, type RaccoonProxyPoolStatus, type ResinStatus } from "../../api/raccoon-proxy"
import styles from "./RaccoonProxyPool.module.less"

type Settings = Parameters<typeof configureResin>[0]

function ResinForm({
  resin,
  disabled,
  onSave,
}: {
  resin?: ResinStatus
  disabled: boolean
  onSave: (settings: Settings) => void
}) {
  const [shared, setShared] = useState(resin?.useAdminToken ?? true)
  const [noPassword, setNoPassword] = useState(!!resin && !resin.useAdminToken && !resin.hasProxyToken)
  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const value = (name: string) => String(data.get(name) ?? "").trim()
    const apiUrl = value("apiUrl")
    onSave({
      enabled: true,
      apiUrl,
      platform: value("platform"),
      adminToken: value("adminToken") || undefined,
      useAdminToken: shared,
      proxyUrl: value("proxyUrl") || apiUrl,
      proxyToken: shared ? undefined : noPassword ? "" : String(data.get("proxyToken") ?? "") || undefined,
      prefix: value("prefix"),
      intervalSeconds: Number(value("intervalSeconds")),
    })
  }

  return (
    <form onSubmit={submit} autoComplete="off">
      <fieldset className={styles.settingsGrid} disabled={disabled}>
        <label className={styles.field}>
          Resin 管理地址
          <input
            className={styles.input}
            name="apiUrl"
            type="url"
            required
            defaultValue={resin?.apiUrl}
            placeholder="http://resin:2260"
            spellCheck={false}
          />
        </label>
        <label className={styles.field}>
          管理令牌
          <input
            className={styles.input}
            name="adminToken"
            type="password"
            autoComplete="new-password"
            required={!resin}
            placeholder={resin ? "留空沿用，换地址需重填" : "填写令牌，无需 Bearer"}
          />
        </label>
        <label className={styles.field}>
          平台名称
          <input className={styles.input} name="platform" required defaultValue={resin?.platform ?? "hk"} />
        </label>
        <label className={styles.field}>
          同步间隔（秒）
          <input
            className={styles.input}
            type="number"
            required
            name="intervalSeconds"
            min={10}
            max={86400}
            defaultValue={resin?.intervalSeconds ?? 60}
          />
        </label>
        <label className={styles.field}>
          会话名前缀
          <input
            className={styles.input}
            name="prefix"
            required
            maxLength={64}
            defaultValue={resin?.prefix ?? "raccoon-"}
          />
        </label>
        <label className={styles.toggleLabel}>
          <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
          使用管理令牌作为代理密码（同地址）
        </label>
        {!shared && (
          <>
            <label className={styles.field}>
              正向代理地址
              <input
                className={styles.input}
                name="proxyUrl"
                type="url"
                defaultValue={resin?.proxyUrl === resin?.apiUrl ? "" : resin?.proxyUrl}
                placeholder="留空使用管理地址"
                spellCheck={false}
              />
            </label>
            <label className={styles.field}>
              正向代理密码
              <input
                className={styles.input}
                name="proxyToken"
                type="password"
                autoComplete="new-password"
                disabled={noPassword}
                required={!noPassword && !resin?.hasProxyToken}
                placeholder={resin?.hasProxyToken ? "留空沿用，换地址需重填" : "填写独立的代理密码"}
              />
            </label>
            <label className={styles.toggleLabel}>
              <input type="checkbox" checked={noPassword} onChange={(e) => setNoPassword(e.target.checked)} />
              代理无需密码
            </label>
          </>
        )}
        <div className={styles.recoveryHelp}>请使用可信网络或 HTTPS。令牌仅保存在服务端，修改地址后需重新填写。</div>
        <div>
          <button className="dim-jh-btn" data-kind="primary" type="submit">
            保存并同步
          </button>
        </div>
      </fieldset>
    </form>
  )
}

export function ResinPanel({
  pool,
  disabled,
  setBusy,
  onUpdate,
}: {
  pool: RaccoonProxyPoolStatus
  disabled: boolean
  setBusy: (busy: boolean) => void
  onUpdate: (status: RaccoonProxyPoolStatus) => void
}) {
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState("")
  const { resin } = pool
  async function run(settings?: Settings) {
    setBusy(true)
    setError("")
    try {
      onUpdate(await (settings ? configureResin(settings) : syncResin()))
      setEditing(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Resin 同步失败")
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={styles.addBox} aria-label="Resin 动态同步">
      <div className={styles.toolbar}>
        <span className={styles.toolbarTitle}>
          Resin 动态同步{resin && ` · ${resin.platform} · ${resin.enabled ? "已启用" : "已关闭"}`}
        </span>
        <div className={styles.toolbarActions}>
          {!editing && resin?.enabled && (
            <button type="button" className="dim-jh-btn" disabled={disabled} onClick={() => void run()}>
              立即同步
            </button>
          )}
          {!editing && resin && (
            <button
              type="button"
              className="dim-jh-btn"
              disabled={disabled}
              onClick={() => void run({ enabled: !resin.enabled })}
            >
              {resin.enabled ? "关闭同步" : "启用同步"}
            </button>
          )}
          <button
            type="button"
            className="dim-jh-btn"
            disabled={disabled}
            aria-expanded={editing}
            onClick={() => {
              setError("")
              setEditing(!editing)
            }}
          >
            {editing ? "取消配置" : "配置 Resin"}
          </button>
        </div>
      </div>
      {resin && (
        <div className={styles.recoveryInfo}>
          <span>托管 {pool.proxies.filter((p) => p.resinSlot).length} 条</span>
          <span>可路由节点 {resin.snapshot.routableNodeCount}</span>
          <span>不同出口 IP {resin.snapshot.egressIpCount}</span>
          <span>最近同步 {new Date(resin.syncedAt).toLocaleString()}</span>
          {resin.nextSyncAt != null && <span>下次同步 {new Date(resin.nextSyncAt).toLocaleTimeString()}</span>}
        </div>
      )}
      <div className={styles.recoveryHelp}>
        每个可路由节点创建一条粘性会话，出口由 Resin 分配，可能重复。缩容或关闭同步只移出托管代理，保留绑定和停用状态。
        {resin?.enabled && !pool.enabled && <strong> 代理池总开关已关闭，当前请求仍走直连。</strong>}
      </div>
      {editing && <ResinForm resin={resin} disabled={disabled} onSave={(settings) => void run(settings)} />}
      {(error || resin?.error) && (
        <div role="alert" className={clsx(styles.notice, styles.noticeError)}>
          {error || resin?.error}
        </div>
      )}
    </section>
  )
}
