/**
 * Raccoon（商汤）自动接码注册服务：
 * - 管理飞狐接码配置与号码订单（取号 / 轮询短信 / 释放）；
 * - 为上游本地登录页（`/relay/<port>/raccoon/login`）注入自动接码脚本：
 *   取号 → 填手机号 → 触发阿里云验证码 → 提交短信 → 轮询飞狐验证码 → 自动填码登录。
 */
import { createFeihuSmsService, type FeihuSmsConfig, type FeihuSmsService } from "./feihu-sms.service.ts"

export interface RaccoonAutoRegisterService {
  load(): Promise<void>
  isEnabled(): boolean
  feihu: FeihuSmsService
  getStatus(): Promise<ReturnType<RaccoonAutoRegisterService["statusSync"]>>
  statusSync(): any
  updateSettings(patch: Partial<FeihuSmsConfig>): Promise<any>
  testConnection(): Promise<any>
  startOrder(projectId?: number): Promise<any>
  pollMessage(orderId: string): Promise<any>
  releaseOrder(orderId: string): Promise<void>
  /** 上游登录页 HTML 注入脚本（已启用飞狐配置时返回脚本，否则返回空串）。 */
  buildLoginPageScript(): string
}

const ORDER_MAX_AGE_MS = 15 * 60 * 1000

export interface RaccoonAutoRegisterServiceOptions {
  home: string
  logger?: { info?: (...args: any[]) => void; warn?: (...args: any[]) => void; error?: (...args: any[]) => void }
  env?: NodeJS.ProcessEnv
  feihu?: FeihuSmsService
}

export function createRaccoonAutoRegisterService(
  options: RaccoonAutoRegisterServiceOptions,
): RaccoonAutoRegisterService {
  const feihu =
    options.feihu ??
    createFeihuSmsService({
      home: options.home,
      logger: options.logger,
      env: options.env,
    })
  const logger = options.logger
  const activeOrders = new Map<string, { phone: string; orderId: string; pid: number; createdAt: number }>()

  async function load(): Promise<void> {
    await feihu.load()
  }

  function isEnabled(): boolean {
    const cfg = feihu.getConfig()
    return cfg.enabled && cfg.user.trim() !== "" && cfg.pass.trim() !== ""
  }

  function pruneOrders(): void {
    const now = Date.now()
    for (const [orderId, info] of activeOrders) {
      if (now - info.createdAt > ORDER_MAX_AGE_MS) {
        void feihu.releaseOrder(orderId)
        activeOrders.delete(orderId)
      }
    }
  }

  function statusSync() {
    pruneOrders()
    return {
      enabled: feihu.getConfig().enabled,
      configured: feihu.getConfig().user.trim() !== "" && feihu.getConfig().pass.trim() !== "",
      feihu: feihu.getPublicConfig(),
      activeOrders: [...activeOrders.values()].map((o) => ({
        orderId: o.orderId,
        phone: o.phone.slice(0, 3) + "****" + o.phone.slice(-4),
        pid: o.pid,
        createdAt: o.createdAt,
      })),
    }
  }

  async function getStatus() {
    return statusSync()
  }

  async function updateSettings(patch: Partial<FeihuSmsConfig>) {
    await feihu.updateSettings(patch)
    return statusSync()
  }

  async function testConnection() {
    return feihu.testConnection()
  }

  async function startOrder(projectId?: number) {
    pruneOrders()
    const order = await feihu.startOrder(projectId)
    activeOrders.set(order.orderId, {
      phone: order.phone,
      orderId: order.orderId,
      pid: order.pid,
      createdAt: Date.now(),
    })
    logger?.info?.(
      `[raccoon-auto-register] 飞狐取号成功：${order.phone.slice(0, 3)}****${order.phone.slice(-4)}（订单 ${order.orderId}，项目 ${order.pid}）`,
    )
    return order
  }

  async function pollMessage(orderId: string) {
    return feihu.pollMessage(orderId)
  }

  async function releaseOrder(orderId: string) {
    activeOrders.delete(orderId)
    await feihu.releaseOrder(orderId)
  }

  function buildLoginPageScript(): string {
    if (!isEnabled()) return ""
    return buildAutoRegisterPageScript()
  }

  return {
    load,
    isEnabled,
    feihu,
    getStatus,
    statusSync,
    updateSettings,
    testConnection,
    startOrder,
    pollMessage,
    releaseOrder,
    buildLoginPageScript,
  }
}

/**
 * 注入到 Raccoon 本地登录页（`/relay/<port>/raccoon/login`）的自动接码脚本。
 *
 * 说明：
 * - 页面内 `fetch` 会被 oauth-relay 的路径补丁把 `/` 开头的请求改写到 `/relay/<port>/...`，
 *   所以本站管理 API 必须用绝对 URL（`location.origin + '/admin/raccoon-auto-register/api/...'`）；
 * - 不 hook `initAliyunCaptcha`（避免干扰 SDK 初始化），由页面自身按钮触发验证码；
 * - 成功后页面自身调 `window.close()`，同时把进度显示在页面顶部状态条上；
 * - 任一步失败都会释放飞狐号码（`/release`），避免占用配额。
 */
export function buildAutoRegisterPageScript(): string {
  return `<script>(function(){
(function(){
  if (window.__c2aAutoRegisterLoaded) return;
  window.__c2aAutoRegisterLoaded = true;
  var API = location.origin + '/admin/raccoon-auto-register/api';
  var state = { orderId: null, done: false, failed: false };
  var sleep = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
  function setBanner(text, tone){
    var el = document.getElementById('c2a-auto-register-banner');
    if (!el) {
      el = document.createElement('div');
      el.id = 'c2a-auto-register-banner';
      el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:999999;padding:8px 12px;font:13px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.15)';
      (document.body || document.documentElement).appendChild(el);
    }
    el.style.background = tone === 'err' ? '#fde8e8' : tone === 'ok' ? '#e6f7ee' : '#eef2ff';
    el.style.color = tone === 'err' ? '#b42318' : tone === 'ok' ? '#067647' : '#3538cd';
    el.textContent = 'Raccoon 自动接码：' + text;
  }
  function waitFor(fn, timeoutMs, intervalMs){
    var start = Date.now();
    return new Promise(function(resolve){
      (function tick(){
        var v;
        try { v = fn(); } catch (e) { v = undefined; }
        if (v) return resolve(v);
        if (Date.now() - start >= timeoutMs) return resolve(null);
        setTimeout(tick, intervalMs || 150);
      })();
    });
  }
  function setInput(sel, value){
    var el = document.querySelector(sel);
    if (!el) return false;
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  function statusText(){ var el = document.getElementById('smsStatus'); return el ? (el.textContent || '') : ''; }
  function clearStatus(){ var el = document.getElementById('smsStatus'); if (el) el.textContent = ''; }
  function releaseOrder(orderId){
    if (!orderId) return;
    try { fetch(API + '/release', { method:'POST', credentials:'same-origin', headers:{ 'content-type':'application/json' }, body: JSON.stringify({ orderId: orderId }) }).catch(function(){}); } catch (e) {}
  }
  function fail(msg){
    if (state.done || state.failed) return;
    state.failed = true;
    setBanner('失败：' + msg, 'err');
    if (state.orderId) { releaseOrder(state.orderId); state.orderId = null; }
  }
  async function api(path, init){
    var res = await fetch(API + path, Object.assign({ credentials:'same-origin', headers: Object.assign({ accept:'application/json' }, init && init.body ? { 'content-type':'application/json' } : {}) }, init || {}));
    var data = await res.json().catch(function(){ return {}; });
    if (!res.ok) throw new Error(data && (data.error && (data.error.message || data.error)) || ('HTTP ' + res.status));
    return data;
  }
  // hook fetch 观察是否有正在进行的验证码/短信请求
  async function triggerCaptcha(){
    // 后台补号场景由宿主浏览器通过 CDP 发送真实鼠标点击（设置 __c2aAutoRegisterExternalClick），
    // 普通页面场景由脚本直接点击「获取验证码」按钮。
    if (window.__c2aAutoRegisterExternalClick) return 'external';
    var btn = document.querySelector('#sendCode');
    if (btn) { try { btn.click(); return 'click'; } catch (e) {} }
    return 'none';
  }
  async function run(){
    if (!/\\/raccoon\\/login/.test(location.pathname) && !document.querySelector('#phone')) return;
    var phoneEl = await waitFor(function(){ return document.getElementById('phone') || document.querySelector('input[type=tel]'); }, 15000);
    if (!phoneEl) return;
    setBanner('正在从飞狐取号…');
    var tabSms = document.getElementById('tabSms');
    if (tabSms) { try { tabSms.click(); } catch (e) {} }
    await sleep(300);
    var started;
    try { started = await api('/start', { method:'POST', body: JSON.stringify({}) }); }
    catch (e) { return fail('取号失败：' + (e && e.message || e)); }
    if (!started || !started.phone) return fail('飞狐未返回手机号');
    var MAX_SWITCH = 5;
    var switchCount = 0;
    for (;;) {
      state.orderId = started.orderId;
      setBanner('已取号 ' + started.phone + '，正在填写并发送验证码…' + (switchCount > 0 ? '（换号重试 ' + switchCount + '）' : ''));
      var input = document.getElementById('phone');
      if (!input) input = phoneEl;
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, started.phone);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(800);
      clearStatus();
      // 通知宿主（后台补号执行器）本轮需要重新真实点击「获取验证码」
      window.__c2aAutoRegisterClickSeq = (window.__c2aAutoRegisterClickSeq || 0) + 1;
      await triggerCaptcha();
      // 轮询页面状态，等待短信发送成功或失败
      var sent = await waitFor(function(){
        var txt = statusText();
        if (/验证码已发送/.test(txt)) return 'sent';
        if (/失败|错误|请重试|校验失败|未加载|error/i.test(txt) && txt.length > 0) return 'err:' + txt;
        return null;
      }, 40000, 300);
      if (sent === 'sent') break;
      var errText = String(sent || '超时');
      // 号码触发阿里云天级流控（Permits/40）：释放该号码并换新号重发验证码
      var isDailyLimit = /BUSINESS_LIMIT_CONTROL|触发号码天级流控|天级流控|Permits\\s*[:：]?\\s*\\d+/i.test(errText);
      if (isDailyLimit && switchCount < MAX_SWITCH) {
        switchCount += 1;
        setBanner('号码 ' + started.phone + ' 触发天级流控，正在释放并换号重试（' + switchCount + '/' + MAX_SWITCH + '）…', 'err');
        var oldOrderId = state.orderId;
        state.orderId = null;
        if (oldOrderId) { try { await api('/release', { method:'POST', body: JSON.stringify({ orderId: oldOrderId }) }); } catch (e) {} }
        await sleep(500);
        var next;
        try { next = await api('/start', { method:'POST', body: JSON.stringify({}) }); }
        catch (e) { return fail('天级流控换号失败：' + (e && e.message || e)); }
        if (!next || !next.phone) return fail('天级流控换号失败：飞狐未返回手机号');
        started = next;
        continue;
      }
      return fail('短信发送失败：' + errText);
    }
    setBanner('验证码已发送，正在轮询飞狐短信…');
    // 轮询飞狐短信（间隔由后端节流到 >=10s）
    var deadline = Date.now() + 120 * 1000;
    var code = null;
    while (Date.now() < deadline) {
      if (state.failed) return;
      try {
        var polled = await api('/poll?orderId=' + encodeURIComponent(state.orderId));
        if (polled && polled.status === 3 && (polled.code || polled.message)) {
          code = polled.code || (String(polled.message).match(/\\d{4,6}/) || [])[0];
          if (code) break;
        } else if (polled && (polled.status === 4 || polled.status === 5 || polled.status === 6)) {
          return fail('飞狐短信状态异常（' + polled.status + '）');
        }
      } catch (e) {}
      await sleep(5000);
    }
    if (!code) return fail('等待飞狐短信超时（120 秒内未收到验证码，已释放号码）');
    setBanner('已收到验证码 ' + code + '，正在登录…');
    var codeInput = document.getElementById('smsCode');
    if (codeInput) {
      var cs = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      cs.call(codeInput, String(code));
      codeInput.dispatchEvent(new Event('input', { bubbles: true }));
      codeInput.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await sleep(300);
    var loginBtn = document.getElementById('doLogin');
    if (loginBtn) { try { loginBtn.click(); } catch (e) {} }
    var loginResult = await waitFor(function(){
      var txt = statusText();
      if (/登录成功/.test(txt)) return 'ok';
      if (/失败|错误|不正确|过期|error/i.test(txt) && txt.length > 0) return 'err:' + txt;
      return null;
    }, 60000, 300);
    if (loginResult === 'ok') {
      state.done = true;
      state.orderId = null;
      setBanner('登录成功，账号已保存', 'ok');
    } else {
      return fail('登录失败：' + String(loginResult || '超时'));
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function(){ setTimeout(run, 600); });
  else setTimeout(run, 600);
})();
})();</script>`
}
