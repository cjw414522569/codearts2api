/**
 * OAuth 中继工具（纯函数 + 浏览器副作用）。
 *
 * 背景：上游 provider 的回调服务器一律绑 127.0.0.1:<随机端口>，远程部署时浏览器打开
 * loopback 地址会 ERR_CONNECTION_REFUSED。后端有 `/relay/<port>/<path>` 反代；这里负责：
 *  1) 把 loopback URL 改写为 `<origin>/relay/<port>/<path>`（供 window.open / 页面链接）；
 *  2) 把用户可能粘贴的 relay 地址还原成 loopback（供「回调修复」重放接口使用）。
 *
 * 端口范围与后端 `src/modules/oauth-relay/oauth-relay.service.ts` 的 parseLoopbackUrl 保持一致：**1024–65535**。
 */

import { cancelRaccoonLogin } from "../api/raccoon-proxy"
import { consumeRaccoonLoginAccountId, finishCancelledRaccoonLogin } from "../api/rpc"

const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})(\/[^\s]*)?$/i

/** 端口是否在后端允许范围（1024–65535）。 */
function isAllowedPort(portText: string): boolean {
  const port = Number(portText)
  return Number.isInteger(port) && port >= 1024 && port <= 65535
}

/** loopback URL → 本站 `/relay/<port>/<rest>`；非 loopback 或端口越界原样返回。 */
export function relayLoopbackUrl(raw: string, origin?: string): string {
  if (typeof raw !== "string" || raw === "") return raw
  const base = origin ?? (typeof location !== "undefined" ? location.origin : "")
  const text = raw.trim()
  // 幂等：已经是本站中继地址（<origin>/relay/...）就原样返回。
  // 否则当 origin 本身是 loopback（如 http://localhost:3000 / http://127.0.0.1:8080）时，
  // 会把中继地址再次当成 loopback 反复改写 → DOM 观察器无限循环。
  if (base && text.startsWith(base.replace(/\/$/, "") + "/relay/")) return raw
  const match = LOOPBACK.exec(text)
  if (!match || !isAllowedPort(match[2])) return raw
  const rest = match[3] || "/"
  return base + "/relay/" + match[2] + rest
}

/** 本站 `/relay/<port>/<rest>` → `http://127.0.0.1:<port><rest>`；其它/越界原样返回。 */
export function loopbackFromRelay(raw: string, origin?: string): string {
  if (typeof raw !== "string") return raw
  const base = origin ?? (typeof location !== "undefined" ? location.origin : "")
  const text = raw.trim()
  const prefix = base.replace(/\/$/, "") + "/relay/"
  if (!text.startsWith(prefix)) return text
  const match = /^(\d{2,5})(\/.*)?$/.exec(text.slice(prefix.length))
  if (!match || !isAllowedPort(match[1])) return text
  return "http://127.0.0.1:" + match[1] + (match[2] || "/")
}

/** 校验输入是否是「可重放」的地址（端口合法范围内的 loopback，或本站 relay）。 */
export function isReplayableUrl(raw: string, origin?: string): boolean {
  const text = raw.trim()
  const m = LOOPBACK.exec(text)
  if (m && isAllowedPort(m[2])) return true
  return loopbackFromRelay(text, origin) !== text
}

/** 监视 Raccoon 登录弹窗。窗口关闭后延迟清理占位账号，给成功落库留出时间。 */
function watchRaccoonLoginWindow(loginWindow: Window | null, accountId: string): void {
  if (!loginWindow) return
  const startedAt = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  let sawOpen = false
  const check = () => {
    let closed = false
    try {
      closed = loginWindow.closed
    } catch {
      // WindowProxy 的 closed 属性通常可读，读取失败时停止监视，不做删除。
      return
    }
    if (closed && !sawOpen) {
      // 浏览器可能返回一个已关闭的 WindowProxy 表示弹窗被拦截。此时用户仍可能
      // 点击界面里的手动链接，不能把它当作用户主动关闭登录窗口。
      return
    }
    if (closed) {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        void cancelRaccoonLogin(accountId)
          .then((result) => {
            if (result.deleted && result.accountId === accountId) finishCancelledRaccoonLogin(accountId)
          })
          .catch(() => undefined)
      }, 2000)
      return
    }
    sawOpen = true
    // 上游登录轮询最长 5 分钟。超过这个时间交给上游自己的超时处理，避免宿主留下定时器。
    if (Date.now() - startedAt >= 6 * 60 * 1000) return
    timer = setTimeout(check, 250)
  }
  check()
}

/**
 * 安装浏览器端的自动中继（等价旧 UI 的 window.open 改写 + DOM 链接改写）。
 * 幂等；仅在浏览器环境执行。
 */
export function installOAuthRelay(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return
  const w = window as any
  if (w.__c2aOAuthRelayLoaded) return
  w.__c2aOAuthRelayLoaded = true

  w.__c2aRelayOf = (raw: string) => relayLoopbackUrl(raw, window.location.origin)

  // 1) 改写 window.open：上游一律 window.open(loginUrl, "_blank", "width=800,height=600")
  const rawOpen = w.open ? w.open.bind(window) : null
  if (rawOpen) {
    w.open = function (url?: any, name?: any, features?: any) {
      const rawUrl = String(url ?? "")
      const raccoonAccountId = consumeRaccoonLoginAccountId(rawUrl, window.location.origin)
      const targetUrl = relayLoopbackUrl(rawUrl, window.location.origin)
      try {
        const opened = rawOpen(targetUrl, name, features)
        if (raccoonAccountId) watchRaccoonLoginWindow(opened, raccoonAccountId)
        return opened
      } catch {
        const opened = rawOpen(url, name, features)
        if (raccoonAccountId) watchRaccoonLoginWindow(opened, raccoonAccountId)
        return opened
      }
    }
  }

  const LOOPBACK_TEXT = /https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})(\/\S*)?/i

  const fixElement = (el: Element) => {
    const tag = el.tagName
    if (tag === "A") {
      const href = el.getAttribute("href") || ""
      const next = relayLoopbackUrl(href, window.location.origin)
      if (next !== href) {
        el.setAttribute("href", next)
        el.setAttribute("data-c2a-relayed", "1")
      }
      // 注意：不 return —— <a class="dim-jh-loginLink"> 的可见文本也要一并改写。
    }
    if (tag === "CODE" || el.classList.contains("dim-jh-loginLink")) {
      const text = el.textContent || ""
      const next = relayLoopbackUrl(text, window.location.origin)
      if (next !== text) el.textContent = next
    }
  }

  // 处理「节点自身 + 其后代」里的 loopback 链接/文本；覆盖 addedNode 自身被替换成链接的情况
  const fixNode = (root: Node | null) => {
    if (!root) return
    if (root.nodeType === 1) fixElement(root as Element)
    const scope = root.nodeType === 1 ? (root as Element) : null
    scope?.querySelectorAll("a[href]").forEach(fixElement)
    scope?.querySelectorAll("code, .dim-jh-loginLink").forEach(fixElement)
  }

  // 文本节点原地更新：把命中 loopback 的文本节点也改写
  const fixTextNode = (node: Node) => {
    const text = node.textContent || ""
    if (!LOOPBACK_TEXT.test(text)) return
    const next = relayLoopbackUrl(text.trim(), window.location.origin)
    if (next !== text.trim()) node.textContent = next
  }

  const start = () => {
    fixNode(document.body)
    const observer = new MutationObserver((mutations) => {
      for (const mu of mutations) {
        if (mu.type === "characterData") {
          fixTextNode(mu.target)
          continue
        }
        mu.addedNodes.forEach((node) => {
          if (node.nodeType === 1) fixNode(node)
          else if (node.nodeType === 3) fixTextNode(node)
        })
      }
    })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start)
  else start()
}
