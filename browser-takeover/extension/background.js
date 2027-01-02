// ============================================================
// QikaCode —— 扩展后台 Service Worker（codex 化版）
//
// 改完本文件跑 node scripts/browser-ext-smoke.mjs（隔离的无头 Chromium，约 50 秒，不碰用户浏览器），
// 并把 manifest.json 与 pi-agent/extensions/browser-ctl.ts 的 EXT_VERSION 一起升版。
//
// 角色：浏览器侧的「执行器」。
// 架构：
//
//   Agent CLI (drive.js)
//        │  JSON 命令
//        ▼
//   Native Host (host.js，本地进程)
//        │  4字节长度前缀 JSON（Native Messaging 线协议）
//        ▼
//   本扩展 (background.js)  ←→  chrome.debugger (CDP)  ←→  目标页面
//
// 命令集（面向 AI 浏览器 agent，接近 codex 的操作能力）：
//   快照/观察：snapshot / getText / queryAll / pageInfo / windowState（窗口可见性，bridge 截图前用）
//   导航：open / navigate / newTab / closeTab / listTabs / active
//   受信任操作：click / hover / fill / type / pressKey / scroll
//   条件等待：waitFor（selector / 自定义 JS 条件）
//   截图：screenshot（视口 / 全页 / 元素级）
//   底层：evaluate（任意 JS）
//
// 关键改进（相比教学版）：
//   1. snapshot 输出 AI 可读的「可交互元素清单」+ 稳定 CSS 选择器 + e0/e1 编号，
//      模型据此决定操作目标。
//   2. click/hover 走 CDP Input.dispatchMouseEvent（真实坐标、受信任事件），
//      替代合成 MouseEvent（isTrusted=false 的场景会不响应）。
//   3. fill/type 用 CDP Input.insertText（受信任键盘输入），并针对 React 受控
//      组件用 native setter 清值，解决「填了等于没填」的坑。
//   4. 「受控标签页」：agent 用 open/newTab 打开的那一页是它自己的操作对象，
//      所有不带 tabId 的命令默认打到它，而不是"当前活动标签"——活动标签跟着
//      用户焦点走（用户盯着 Qika Code 控制台时就是控制台本身），按活动标签
//      导航会把控制台页面跳走。
//   5. 弹框当场处理（v1.4.0）：命令期间页面弹出 confirm/prompt/「离开此网站？」默认点取消并报出原文，
//      带 options.dialog="accept" 才点确定。不处理的话整页卡死，连断开调试都救不回来。
//   6. e 编号跟着元素走（v1.4.0）：重新快照不重排，旧编号不会指到别的元素上。
//   7. click/pressKey 之后只报异常（v1.4.0）：新标签、跳转、失败请求、控制台报错，随回包的 notices 带回。
//   8. 装包后自己换上新版（v1.5.0）：磁盘上的版本变了就在空闲时重载，不用用户去扩展页点「重新加载」。
// ============================================================

const HOST_NAME = "com.example.browser_takeover";

// snapshot 结果缓存：tabId -> { gen, map: { e编号: css 选择器 } }
// 页内同步维护 window.__qikaSnap（WeakRef 映射原 DOM 节点 + 代际号），导航/重渲染后旧编号直接报陈旧错误，
// 不静默误点移位后的 :nth-of-type 元素。
const snapshotCache = new Map();
// tabId -> 下一个可用的 e 编号。跨导航也不归零：否则上一页的 e3 会在新页面里指到另一个元素。
const nextRefId = new Map();

// ---- 受控标签页 --------------------------------------------------
// id 存 chrome.storage.session：MV3 SW 休眠重启后内存清零，不持久化就会
// 悄悄退回"活动标签"语义。storage 不可用（旧 manifest 未授权）时只靠内存。
const CONTROLLED_KEY = "controlledTabId";
let controlledTabId = null;
let controlledLoaded = false;

async function loadControlled() {
  if (controlledLoaded) return;
  controlledLoaded = true;
  try {
    const v = await chrome.storage?.session?.get(CONTROLLED_KEY);
    if (v && typeof v[CONTROLLED_KEY] === "number") controlledTabId = v[CONTROLLED_KEY];
  } catch (e) {
    console.warn("[browser-ctl] 读取受控标签失败:", e);
  }
}

async function setControlled(tabId) {
  controlledTabId = tabId;
  controlledLoaded = true;
  try {
    await chrome.storage?.session?.set({ [CONTROLLED_KEY]: tabId });
  } catch (e) {
    console.warn("[browser-ctl] 保存受控标签失败:", e);
  }
}

async function tabExists(tabId) {
  try { await chrome.tabs.get(tabId); return true; } catch { return false; }
}

// 受控标签仍在则返回 id，否则 null（不清状态：被关掉的 id 留着让 resolveTabId 报错）。
async function liveControlledTabId() {
  await loadControlled();
  if (controlledTabId == null) return null;
  return (await tabExists(controlledTabId)) ? controlledTabId : null;
}

// 命令目标标签解析：显式 tabId > 受控标签 > 活动标签。
// 受控标签曾存在但已被关闭时直接报错，不回退到活动标签（那多半是用户正看的页）。
async function resolveTabId(tabId) {
  if (tabId != null) {
    if (await tabExists(tabId)) return tabId;
    throw new Error(`标签页 ${tabId} 已被关闭或不存在，请先 open(url) 重新打开目标页面`);
  }
  await loadControlled();
  if (controlledTabId != null) {
    if (await tabExists(controlledTabId)) return controlledTabId;
    throw new Error(`受控标签页 ${controlledTabId} 已被关闭，请先 open(url) 重新打开目标页面`);
  }
  return mustActiveTabId();
}

// 把 e编号 解析成目标描述 { selector, refId, gen }；普通 CSS 选择器返回 { selector, refId: null, gen: null }。
// tabId 缺省时按受控标签解析，与操作目标保持一致。
async function resolveTarget(tabId, sel) {
  if (typeof sel === "string" && /^e\d+$/.test(sel)) {
    const key = await resolveTabId(tabId);
    const entry = snapshotCache.get(key);
    if (entry && entry.map && entry.map[sel]) {
      return { selector: entry.map[sel], refId: sel, gen: entry.gen || null };
    }
    throw new Error("快照元素 " + sel + " 不在缓存（页面可能已导航或尚未快照，请先对该页执行 snapshot）");
  }
  return { selector: sel, refId: null, gen: null };
}

// ---- 与本地 host 的双向通道 ------------------------------------
let port = null;
let connecting = false;

// 幂等连接：若已连或正在连则跳过。返回是否真正发起了连接。
function connectToHost() {
  if (port || connecting) return false;
  connecting = true;
  try {
    const p = chrome.runtime.connectNative(HOST_NAME);
    port = p;
    connecting = false;
    console.log("[browser-ctl] 已连接 Native Host:", HOST_NAME);

    p.onMessage.addListener(async (msg) => {
      // 脱敏日志：不打印 fill/type 的 value、eval 的 expression 或 steps 明文，避免密码/令牌落入 DevTools 控制台
      console.log("[browser-ctl] 收到命令:", {
        id: msg && msg.id,
        cmd: msg && msg.cmd,
        ...(msg && msg.tabId !== undefined ? { tabId: msg.tabId } : {}),
        ...(msg && msg.selector ? { selector: msg.selector } : {}),
        ...(msg && msg.url ? { url: msg.url } : {}),
      });
      // msg: { id, cmd, ...args }
      const notices = [];
      runningCommands++;
      try {
        const result = await handleCommand(msg, notices);
        // 把结果回传给 host；notices 是命令期间页面上发生的意外（弹框、新标签、失败请求…），没有就不带
        if (port === p) p.postMessage({ id: msg.id, ok: true, result, ...(notices.length ? { notices } : {}) });
      } catch (err) {
        const during = notices.length ? `（期间：${notices.join("；")}）` : "";
        if (port === p) p.postMessage({ id: msg.id, ok: false, error: String(err && err.message || err) + during });
      } finally {
        runningCommands--;
        lastCommandAt = Date.now();
      }
    });

    p.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError;
      console.log("[browser-ctl] Native Host 断开:", err && err.message);
      if (port === p) port = null;
      // 断线重连：MV3 SW 可能休眠导致 setTimeout 不触发，所以这里同时触发一次
      // （若 SW 即将休眠，alarms 保活会在下次唤醒时兜底重连）。
      setTimeout(() => { if (!port) connectToHost(); }, 500);
    });
  } catch (e) {
    connecting = false;
    console.error("[browser-ctl] connectNative 失败:", e);
  }
  return true;
}

// ---- MV3 SW 保活：SW 会休眠导致长连接断开，用 alarms 周期性唤醒并重连 ----
// 浏览器启动 / 扩展安装 / 定时闹钟 都会唤醒 SW 并确保 host 连接存活。
const KEEPALIVE_NAME = "browser-ctl-keepalive";

function ensureConnected() {
  // 已连接且 port 有效则无需重建
  if (port) return;
  connectToHost();
}

function setupKeepalive() {
  // 扩展安装/更新时触发一次连接（onInstalled 是 SW 的稳定唤醒源）
  chrome.runtime.onInstalled.addListener(() => ensureConnected());
  // 浏览器启动时连接（onStartup 也是稳定唤醒源）
  chrome.runtime.onStartup.addListener(() => ensureConnected());
  // 点击扩展图标：手动触发连接（排障/使用入口）
  chrome.action.onClicked.addListener((tab) => {
    ensureConnected();
    chrome.tabs.sendMessage(tab.id, { browserCtl: "connected", time: Date.now() }).catch(() => {});
  });
  // 周期闹钟保活：Chrome MV3 最小间隔约 30s。
  try {
    chrome.alarms.create(KEEPALIVE_NAME, { periodInMinutes: 0.5 });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== KEEPALIVE_NAME) return;
      ensureConnected();
      reloadIfUpdated().catch((e) => console.warn("[browser-ctl] 检查新版失败:", e));
    });
  } catch (e) {
    console.error("[browser-ctl] alarms 保活不可用:", e);
  }
}

// ---- 装包后自己换上新版 ------------------------------------------
// 扩展是「加载已解压的扩展程序」装的：装包只换磁盘上的文件，浏览器里跑的还是旧代码，要有人去点「重新加载」。
// 2026-12-23 发现浏览器里的扩展落后了好几版而没人知道，所以跟着保活闹钟（30 秒一次）自己查、自己重载。
const TRIED_KEY = "selfReloadTried"; // storage.local：已经为哪个磁盘版本重载过。同一版本只试一次，换不上也不会反复重载
const SEEN_KEY = "diskVersionSeen"; // storage.session：上次闹钟读到的新版本号
const IDLE_BEFORE_RELOAD_MS = 60000;
let runningCommands = 0;
let lastCommandAt = 0;

// 磁盘上等着换上的版本；没有新版、读不出来（装包正写到一半）、已经试过，都返回 null。
async function pendingVersion() {
  try {
    const res = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    const disk = (await res.json()).version;
    if (!disk || disk === chrome.runtime.getManifest().version) return null;
    return (await chrome.storage.local.get(TRIED_KEY))[TRIED_KEY] === disk ? null : disk;
  } catch {
    return null;
  }
}

// 连续两次闹钟读到同一个新版本才动手（第一次读到时别的文件可能还没写完），且最近一分钟没有命令在跑：
// 重载会断开通道，正在跑的命令会失败。
async function reloadIfUpdated() {
  const disk = await pendingVersion();
  const seen = (await chrome.storage.session.get(SEEN_KEY))[SEEN_KEY] ?? null;
  if (disk !== seen) await chrome.storage.session.set({ [SEEN_KEY]: disk });
  if (!disk || disk !== seen) return;
  if (runningCommands || Date.now() - lastCommandAt < IDLE_BEFORE_RELOAD_MS) return;
  await chrome.storage.local.set({ [TRIED_KEY]: disk });
  console.log("[browser-ctl] 换上新版:", disk);
  chrome.runtime.reload();
}

// 启动：先保活机制，再立即连接一次。
setupKeepalive();
ensureConnected();

// 导航/关标签时立即作废该标签的 snapshot 缓存，避免旧 e编号 误用到新页面。
chrome.tabs?.onUpdated?.addListener((tabId, info) => {
  if (info && (info.status === "loading" || info.url)) snapshotCache.delete(tabId);
});
chrome.tabs?.onRemoved?.addListener((tabId) => {
  snapshotCache.delete(tabId);
  nextRefId.delete(tabId);
});

// content script 唤醒：任何页面加载时触发，确保 host 连接存活。
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "browserCtlPing") {
    ensureConnected();
    sendResponse({ connected: !!port, time: Date.now() });
  }
  return false;
});

// ---- 命令分发 --------------------------------------------------
// 要在页面里执行的命令：整条命令包在一个调试作用域里，期间弹框有人处理、页面卡死能报出来。
// open/newTab/navigate/closeTab 自己开作用域：目标标签要先定下来，且 chrome:// 页面附着不上也得能用。
const PAGE_COMMANDS = new Set([
  "snapshot", "markdown", "getText", "queryAll", "pageInfo", "screenshot", "windowState",
  "click", "hover", "fill", "type", "pressKey", "scroll", "waitFor", "evaluate",
]);
// 弹框多半是这些动作自己引出来的：替它点了取消，就得让动作报失败。
// 其余命令期间冒出来的弹框是页面自己弹的，点取消后照常返回，只附一句说明。
const ACTING_COMMANDS = new Set(["click", "fill", "type", "pressKey", "evaluate"]);

async function handleCommand(msg, notices = []) {
  const opts = msg.options || {};
  const watch = { dialog: opts.dialog, promptText: opts.promptText, notices, failOn: () => ACTING_COMMANDS.has(msg.cmd) };
  if (!PAGE_COMMANDS.has(msg.cmd)) return dispatch(msg, watch);
  return withDebugger(msg.tabId, (target) => dispatch({ ...msg, tabId: target.tabId }, watch), { ...watch, needsPage: true });
}

async function dispatch(msg, watch) {
  switch (msg.cmd) {
    // 观察
    case "snapshot":    return snapshot(msg.tabId);
    case "markdown":    return extractMarkdown(msg.tabId, msg.options || {});
    case "getText":     return getText(msg.tabId, msg.selector);
    case "queryAll":    return queryAll(msg.tabId, msg.selector, msg.max);
    case "pageInfo":    return pageInfo(msg.tabId);
    case "windowState": return windowState(msg.tabId);
    case "version":     return { version: chrome.runtime?.getManifest?.()?.version ?? null, selfUpdating: !!(await pendingVersion()) };
    // 导航 / 标签
    case "listTabs":    return listTabs();
    case "getActiveTab":return getActiveTab();
    case "open":        return openPage(msg.url, watch);
    case "navigate":    return navigate(msg.url, msg.tabId, watch);
    case "newTab":      return newTab(msg.url, watch);
    case "closeTab":    return closeTab(msg.tabId, watch);
    // 受信任操作
    case "click":       return click(msg.tabId, msg.selector, msg.options || {}, watch.notices);
    case "hover":       return hover(msg.tabId, msg.selector);
    case "fill":        return fill(msg.tabId, msg.selector, msg.value);
    case "type":        return type(msg.tabId, msg.selector, msg.value);
    case "pressKey":    return pressKey(msg.tabId, msg.key, watch.notices);
    case "scroll":      return scroll(msg.tabId, msg.options || {});
    // 等待
    case "waitFor":     return waitFor(msg.tabId, msg.options || {});
    // 截图
    case "screenshot":  return screenshot(msg.tabId, msg.options || {});
    // 底层
    case "evaluate":    return evaluate(msg.tabId, msg.expression, { awaitPromise: msg.awaitPromise !== false });
    default:
      throw new Error("未知命令: " + msg.cmd);
  }
}

// ---- 用 chrome.tabs 获取当前打开的标签（接管"现有浏览器"） -------
async function listTabs() {
  await loadControlled();
  const tabs = await chrome.tabs.query({});
  return tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active, controlled: t.id === controlledTabId }));
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ? { id: tab.id, title: tab.title, url: tab.url } : null;
}

// windowState：目标标签所在窗口的可见性事实，供 bridge 决定截图前要不要临时还原窗口。
// visibility 取页面自己的 document.visibilityState：窗口最小化、被别的窗口完全遮挡、
// 标签不在前台，Chromium 一律报 hidden——hidden 的页面不出帧，CDP 截图会一直等不到画面。
// windowTitle 是该窗口前台标签的标题（OS 窗口标题 = 它 + " - Google Chrome"），原生侧靠它定位窗口。
async function windowState(tabId) {
  tabId = await resolveTabId(tabId);
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  const [front] = await chrome.tabs.query({ windowId: win.id, active: true });
  const visibility = await evaluate(tabId, "document.visibilityState").catch(() => null);
  return {
    tabId,
    windowId: win.id,
    state: win.state,
    focused: !!win.focused,
    tabActive: !!tab.active,
    windowTitle: front?.title ?? tab.title ?? "",
    visibility,
  };
}

function assertUrl(url) {
  if (!/^(https?|data|file|about|chrome):/.test(String(url))) throw new Error("URL 需以 http(s):// 开头: " + url);
}

// 判"同一页面"用的归一化：去 hash、去末尾斜杠（模型给 https://a.com，标签是 https://a.com/）。
function normalizeUrl(u) {
  try {
    const x = new URL(u);
    x.hash = "";
    return x.href.replace(/\/+$/, "");
  } catch {
    return String(u);
  }
}

async function findTabByUrl(url) {
  const want = normalizeUrl(url);
  const tabs = await chrome.tabs.query({});
  return tabs.find((t) => t.url && normalizeUrl(t.url) === want) || null;
}

// 等标签页加载到 complete。不抛错，超时交给后续 waitFor 处理。
// requireLoading：tabs.update 改 URL 后旧页可能还处于 complete，要先见到一次
// loading/url 变化再认 complete；2s 内都没动静视为没发生导航（如仅 hash 变化）。
// 用它时必须在发起 tabs.update **之前**调用（先挂监听），loading 事件可能早于 update 的 promise 落定。
function waitForLoad(tabId, { requireLoading = false, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let sawLoading = !requireLoading;
    let done = false;
    const timers = [];
    const finish = (status) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      timers.forEach(clearTimeout);
      resolve(status);
    };
    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading" || info.url) sawLoading = true;
      if (info.status === "complete" && sawLoading) finish("complete");
    };
    const onRemoved = (id) => { if (id === tabId) finish("closed"); };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timers.push(setTimeout(() => finish("timeout"), timeoutMs));
    if (requireLoading) {
      timers.push(setTimeout(() => { if (!sawLoading) finish("nochange"); }, 2000));
    } else {
      chrome.tabs.get(tabId)
        .then((t) => { if (t.status === "complete") finish("complete"); })
        .catch(() => finish("closed"));
    }
  });
}

async function describeTab(tabId, extra) {
  const t = await chrome.tabs.get(tabId);
  return { tabId: t.id, url: t.url, title: t.title, ...extra };
}

// open：找已在目标 URL 的标签页复用，没有才新开；结果成为受控标签。
// 两种情况都切到前台——CDP 截图/布局对后台标签不可靠，且用户能看见 agent 在干什么。
async function openPage(url, watch) {
  assertUrl(url);
  const existing = await findTabByUrl(url);
  if (existing) {
    await setControlled(existing.id);
    await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
    const loadStatus = await waitForLoad(existing.id);
    return describeTab(existing.id, { reused: true, loadStatus });
  }
  return createTab(url, watch);
}

async function newTab(url, watch) {
  if (url != null) assertUrl(url);
  return createTab(url, watch);
}

// 加载期间也看着弹框：页面一打开就 alert() 的话，没人关它，之后每条命令都会卡住。
// 弹框比附着还快时（本机页面几毫秒就加载完）仍会漏接，那时后续命令会报「没有回应」并提示 navigate，navigate 接得住。
// 不要改成「先开 about:blank、附着好再跳转」：2026-12-23 实测 270 次里 5 次标签页停在 about:blank 再无反应，直接带网址 0 次。
async function createTab(url, watch) {
  const created = await chrome.tabs.create(url != null ? { url, active: true } : { active: true });
  await setControlled(created.id);
  const loadStatus = await withDebugger(created.id, () => waitForLoad(created.id), { ...watch, optional: true });
  return describeTab(created.id, { reused: false, loadStatus });
}

// 页面有 beforeunload 时 tabs.remove 会弹「离开此网站？」且一直不返回，所以也要在作用域里关。
async function closeTab(tabId, watch) {
  const target = tabId ?? (await liveControlledTabId());
  if (target == null) throw new Error("closeTab 需要 tabId（当前没有受控标签页）");
  await withDebugger(target, () => chrome.tabs.remove(target), { ...watch, optional: true, failOn: isLeaveDialog });
  return { tabId: target, closed: true };
}

// ---- 导航：只移动受控标签（或显式 tabId），绝不隐式改写活动标签 ----
// 没有受控标签（从未 open 过 / 已被关闭）时退化为 open：查找或新开。
async function navigate(url, tabId, watch) {
  assertUrl(url);
  const target = tabId ?? (await liveControlledTabId());
  if (target == null) return openPage(url, watch);
  const loadStatus = await withDebugger(target, async () => {
    const loaded = waitForLoad(target, { requireLoading: true });
    await chrome.tabs.update(target, { url });
    await setControlled(target);
    return loaded;
  }, { ...watch, optional: true, failOn: isLeaveDialog });
  const tab = await describeTab(target, { loadStatus });
  // 没开始加载、网址也不是要去的那个 = 根本没跳走，不能当成功返回（旧版在这里报「已导航」，下一条命令就卡死）
  if (loadStatus === "nochange" && !sameHref(tab.url, url)) {
    throw new Error(`没有跳走：页面没有开始加载，仍停在 ${tab.url}`);
  }
  return tab;
}

// navigate/closeTab 只有「离开此网站？」被取消才算没做成；新页面加载时弹的别的框不影响跳转已经发生
const isLeaveDialog = (type) => type === "beforeunload";

function sameHref(a, b) {
  try { return new URL(a).href === new URL(b).href; } catch { return a === b; }
}

// ================================================================
// CDP 基础设施
// ================================================================

// 统一 attach/debugger 作用域：attach 前先清掉可能残留的旧 attachment，
// 避免 "Another debugger is already attached"。返回 isNew 决定是否 detach。
async function attachDebugger(target) {
  try {
    await chrome.debugger.attach(target, "1.3");
    return true;
  } catch (e) {
    const msg = String(e && e.message || e);
    if (msg.includes("already attached")) return false;
    throw e;
  }
}

async function mustActiveTabId() {
  const t = await getActiveTab();
  if (!t) throw new Error("没有活动标签页");
  return t.id;
}

// ---- 调试作用域：同一标签页同一时刻只附着一次，嵌套和并发的命令共用，最后一个用完才断开 ----
// tabId -> { target, refs, watchers, ready, alive, isNew, onEvent }
const scopes = new Map();

// 页面这么久不回应就报错（比工具侧 20s 上限早一点，才来得及把原因和恢复办法带回去）
const PAGE_UNRESPONSIVE_MS = 15000;
// 工具侧早已放弃的命令到点强制断开调试，不把附着状态永远留在标签页上
const COMMAND_CLEANUP_MS = 25000;

function openScope(tabId) {
  const target = { tabId };
  const scope = { target, refs: 0, watchers: new Set(), isNew: false };
  scope.onEvent = (src, method, params) => {
    if (src.tabId === tabId && method === "Page.javascriptDialogOpening") handleDialog(scope, params || {});
  };
  chrome.debugger.onEvent?.addListener(scope.onEvent);
  scope.ready = attachDebugger(target).then((isNew) => {
    scope.isNew = isNew;
    // 这两条都不等回包：页面卡在早已打开的弹框上时它们永远不回（2026-12-23 实测）。命令按发送顺序执行，不等也不会乱。
    // Page.enable 之后才收得到弹框事件；它回没回包，正好用来判断页面还活不活着。
    scope.alive = chrome.debugger.sendCommand(target, "Page.enable").then(() => {}, () => {});
    // 页面不在前台（窗口最小化/被遮挡/标签在后台）时 Chromium 不给它焦点：focus 事件不触发、
    // 惰性初始化的编辑器不激活，受信任输入"打了等于没打"。仿真焦点让后台页面按前台语义响应
    // （Playwright 对 Chromium 页面默认同样开启）。detach 时随 session 一并清除。
    chrome.debugger.sendCommand(target, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  });
  scopes.set(tabId, scope);
  return scope;
}

async function closeScope(scope) {
  if (scopes.get(scope.target.tabId) !== scope) return;
  scopes.delete(scope.target.tabId);
  chrome.debugger.onEvent?.removeListener(scope.onEvent);
  if (scope.isNew) await chrome.debugger.detach(scope.target).catch(() => {});
}

const DIALOG_NAMES = { alert: "提示框", confirm: "确认框", prompt: "输入框", beforeunload: "「离开此网站？」确认框（页面上有没保存的内容）" };

// 弹框一出现就处理，不能留到下一条命令：断开调试后弹框仍卡着，再附着既收不到事件也关不掉（2026-12-23 实测）。
// alert 只有一个按钮，关掉并告知；其余默认点取消，命令自己带了 options.dialog 才照它的意思办。
function handleDialog(scope, p) {
  const watchers = [...scope.watchers];
  const chosen = watchers.find((w) => w.dialog === "accept" || w.dialog === "dismiss");
  const accept = p.type === "alert" || chosen?.dialog === "accept";
  chrome.debugger.sendCommand(scope.target, "Page.handleJavaScriptDialog", {
    accept,
    ...(p.type === "prompt" && accept ? { promptText: String(chosen.promptText ?? p.defaultPrompt ?? "") } : {}),
  }).catch(() => {});
  const name = DIALOG_NAMES[p.type] || "弹框";
  const quoted = p.message ? `：「${String(p.message).slice(0, 300)}」` : "";
  if (p.type === "alert") return watchers.forEach((w) => w.notices.push(`页面弹出${name}${quoted}，已关闭`));
  if (chosen) return watchers.forEach((w) => w.notices.push(`页面弹出${name}${quoted}，已按 options.dialog 点${accept ? "确定" : "取消"}`));
  const hint = p.type === "prompt" ? 'options={dialog:"accept", promptText:"要填的内容"}' : 'options={dialog:"accept"}';
  for (const w of watchers) {
    if (w.failOn?.(p.type)) w.cancel(`页面弹出${name}${quoted}，已点取消。确认要继续就带 ${hint} 重发同一个动作`);
    else w.notices.push(`页面弹出${name}${quoted}，已点取消。要点确定，就给会引出它的动作带 ${hint}`);
  }
}

// 在调试作用域内执行 fn(target)。
// watch（只有最外层命令传）：dialog/promptText=弹框怎么处理，notices=要带回给模型的话，
//   failOn(弹框类型)=替它点了取消算不算命令失败，needsPage=页面不回应就报错，
//   optional=附着不上（chrome:// 等页面）也照常执行 fn。
async function withDebugger(tabId, fn, watch) {
  const id = await resolveTabId(tabId);
  const scope = scopes.get(id) ?? openScope(id);
  scope.refs++;
  let watcher = null;
  const timers = [];
  try {
    try {
      await scope.ready;
    } catch (e) {
      if (!watch?.optional) throw e;
      return await fn(scope.target);
    }
    if (!watch) return await fn(scope.target);

    let stop;
    const stopped = new Promise((_, reject) => { stop = reject; });
    watcher = {
      dialog: watch.dialog, promptText: watch.promptText, notices: watch.notices ?? [], failOn: watch.failOn,
      cancel: (text) => stop(Object.assign(new Error(text), { dialog: true })),
    };
    scope.watchers.add(watcher);
    const giveUpAfter = (ms, text) => {
      const timer = setTimeout(() => {
        stop(new Error(text));
        void closeScope(scope); // 断开后，卡在页面里的 CDP 命令会一起失败收场
      }, ms);
      timers.push(timer);
      return timer;
    };
    giveUpAfter(COMMAND_CLEANUP_MS, "命令超时，已断开调试");
    if (watch.needsPage) {
      const silent = giveUpAfter(PAGE_UNRESPONSIVE_MS, `页面 ${PAGE_UNRESPONSIVE_MS / 1000} 秒没有回应：脚本卡住了，或停在早先打开的弹框上。navigate 到同一网址可以关掉弹框并重新加载（没保存的内容会丢），或用 newTab 另开`);
      scope.alive.then(() => clearTimeout(silent));
    }
    const work = Promise.resolve(fn(scope.target));
    try {
      return await Promise.race([work, stopped]);
    } catch (e) {
      // 点了取消之后给动作一点收尾时间（鼠标抬起等）；关标签这类被取消就不再返回的不能死等
      if (e.dialog) await Promise.race([work.catch(() => {}), sleep(300)]);
      throw e;
    }
  } finally {
    timers.forEach(clearTimeout);
    if (watcher) scope.watchers.delete(watcher);
    if (--scope.refs === 0) await closeScope(scope);
  }
}

// ---- click/pressKey 之后发生了什么：只在有异常时往 notices 里加话 ----
const EFFECT_SETTLE_MS = 200;       // 动作后至少看这么久
const EFFECT_REQUEST_WAIT_MS = 600; // 动作引出的请求还没回来时，最多看到这么久
const EFFECT_MAX_ITEMS = 3;

async function reportEffects(target, notices, act) {
  const { tabId } = target;
  const created = [], windowOpens = new Set(), failed = [], errors = [];
  const pending = new Map();
  let armed = false;
  const short = (v) => { const t = String(v ?? "").replace(/\s+/g, " ").trim(); return t.length > 200 ? t.slice(0, 200) + "…" : t; };
  const onEvent = (src, method, p) => {
    if (!armed || src.tabId !== tabId) return;
    if (method === "Page.windowOpen") {
      windowOpens.add(p.url);
    } else if (method === "Runtime.exceptionThrown") {
      errors.push(p.exceptionDetails?.exception?.description?.split("\n")[0] || p.exceptionDetails?.text);
    } else if (method === "Runtime.consoleAPICalled" && p.type === "error") {
      errors.push((p.args || []).map((a) => a.value ?? a.description?.split("\n")[0]).join(" "));
    } else if (method === "Network.requestWillBeSent" && /^(XHR|Fetch|Document)$/.test(p.type)) {
      // 去掉查询串：里面常带令牌，也不影响认出是哪个接口
      pending.set(p.requestId, `${p.request.method} ${p.request.url.split(/[?#]/)[0]}`);
    } else if (method === "Network.responseReceived" && pending.has(p.requestId)) {
      if (p.response.status >= 400) failed.push(`${p.response.status} ${pending.get(p.requestId)}`);
      pending.delete(p.requestId);
    } else if (method === "Network.loadingFailed" && pending.has(p.requestId)) {
      // 页面自己取消的、被广告拦截挡掉的不算异常
      if (!p.canceled && !/ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(p.errorText || "")) failed.push(`${p.errorText} ${pending.get(p.requestId)}`);
      pending.delete(p.requestId);
    }
  };
  const onCreated = (t) => { created.push(t); };
  chrome.debugger.onEvent?.addListener(onEvent);
  chrome.tabs.onCreated?.addListener(onCreated);
  try {
    const before = (await chrome.tabs.get(tabId)).url;
    // Runtime.enable 会先把历史报错重放一遍再回包，等它回来再开始记
    await Promise.all(["Runtime.enable", "Network.enable"].map((m) => chrome.debugger.sendCommand(target, m).catch(() => {})));
    armed = true;
    const result = await act();
    const t0 = Date.now();
    await sleep(EFFECT_SETTLE_MS);
    while (pending.size && Date.now() - t0 < EFFECT_REQUEST_WAIT_MS) await sleep(50);

    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (!now) notices.push("这个标签页已经关闭");
    else if (now.pendingUrl && now.pendingUrl !== before) notices.push(`页面正在跳转到 ${short(now.pendingUrl)}，还没加载出来，后续先 waitFor`);
    else if (now.url !== before) notices.push(`页面地址变成 ${short(now.url)}${now.status === "loading" ? "（还在加载）" : ""}`);
    // 本页在后台时，Chrome 把新标签的 openerTabId 记成前台那个标签（2026-12-23 实测），所以还要按网址对 Page.windowOpen
    const opened = [];
    for (const c of created) {
      const t = await chrome.tabs.get(c.id).catch(() => null);
      if (t && (c.openerTabId === tabId || [c.pendingUrl, c.url, t.pendingUrl, t.url].some((u) => u && windowOpens.has(u)))) opened.push(t);
    }
    for (const t of opened.slice(0, EFFECT_MAX_ITEMS)) {
      notices.push(`打开了新标签页 tabId=${t.id}：${short(t.pendingUrl || t.url)}。要操作它就给后续动作传 tabId=${t.id}`);
    }
    const list = (label, items) => {
      const uniq = [...new Set(items.map(short).filter(Boolean))];
      if (uniq.length) notices.push(`${label}：${uniq.slice(0, EFFECT_MAX_ITEMS).join("；")}${uniq.length > EFFECT_MAX_ITEMS ? `；另有 ${uniq.length - EFFECT_MAX_ITEMS} 条` : ""}`);
    };
    list("请求失败", failed);
    list("控制台报错", errors);
    return result;
  } finally {
    chrome.debugger.onEvent?.removeListener(onEvent);
    chrome.tabs.onCreated?.removeListener(onCreated);
  }
}

// 在页面里执行一段 JS 表达式，返回 returnByValue 的 value；
// 若执行抛异常则把异常转为 Error（便于 CLI/agent 看到真实原因）。
async function evaluate(tabId, expression, { awaitPromise = true, timeoutMs = 15000 } = {}) {
  return withDebugger(tabId, async (target) => {
    await chrome.debugger.sendCommand(target, "Runtime.enable");
    const res = await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
      ...(timeoutMs ? { timeout: timeoutMs } : {}),
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      const msg = d.exception?.description || d.exception?.value || d.text || "执行 JS 出错";
      throw new Error(String(msg).split("\n")[0]);
    }
    return res.result?.value;
  });
}

// 把「纯 DOM 函数 + 参数」序列化到页面执行 —— 比手写模板字符串更清晰。
// fn 必须是自包含的纯函数（不依赖外部闭包），参数以 JSON 传入。
async function inPage(tabId, fn, args) {
  const expression = `((${fn.toString()}))(${JSON.stringify(args)})`;
  return evaluate(tabId, expression);
}

// 页内统一目标定位器：e编号 走 window.__qikaSnap 的 WeakRef + 代际号校验，节点移除/重渲染替换即报陈旧；
// 普通 CSS 选择器走 document.querySelector。完全自包含，由 inPageWithTarget 注入。
function resolveTargetInPage(a) {
  if (a.refId) {
    const snap = window.__qikaSnap;
    if (!snap || (a.gen && snap.gen !== a.gen)) {
      return { el: null, error: "快照元素 " + a.refId + " 已过期（页面已导航），请重新执行 snapshot" };
    }
    const raw = snap.refs && snap.refs.get(a.refId);
    const el = raw && typeof raw.deref === "function" ? raw.deref() : raw;
    if (!el || !el.isConnected) {
      return { el: null, error: "快照元素 " + a.refId + " 已失效（原节点已移除或被重渲染替换），请重新执行 snapshot" };
    }
    return { el };
  }
  const el = document.querySelector(a.selector);
  if (!el) return { el: null, error: "找不到元素: " + a.selector };
  return { el };
}

async function inPageWithTarget(tabId, fn, args) {
  const expression = `((resolveTarget, fn) => fn(resolveTarget, ${JSON.stringify(args)}))(${resolveTargetInPage.toString()}, ${fn.toString()})`;
  return evaluate(tabId, expression);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ================================================================
// 快照：给 AI 的「页面状态图」（核心差异点）
// ================================================================

// 快照注入函数：必须【完全自包含】——内层 buildSelector/isInteractive 等 helper
// 定义在函数体内，才能被 toString 序列化到页面执行（否则闭包变量在页面里是 undefined）。
const snapshotCode = function snapshotPage(a) {
    const title = document.title;
    const url = location.href;

    // 生成稳定的 CSS 选择器：id → data-testid → name → nth-of-type 兜底。
    // 返回前用 querySelectorAll 校验唯一性，确保能反查。
    function buildSelector(el) {
      if (!el || el.nodeType !== 1) return "";
      if (el.id && !/^\d/.test(el.id)) {
        const s = "#" + CSS.escape(el.id);
        if (document.querySelectorAll(s).length === 1) return s;
      }
      for (const attr of ["data-testid", "data-test", "data-qa", "data-cy", "data-test-id"]) {
        const v = el.getAttribute(attr);
        if (v) {
          const s = `[${attr}="${CSS.escape(v)}"]`;
          if (document.querySelectorAll(s).length === 1) return s;
        }
      }
      if (el.name && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA")) {
        const s = `${el.tagName.toLowerCase()}[name="${CSS.escape(String(el.name))}"]`;
        if (document.querySelectorAll(s).length === 1) return s;
      }
      let parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && cur !== document.documentElement && parts.length < 8) {
        if (cur.id && !/^\d/.test(cur.id)) { parts.unshift("#" + CSS.escape(cur.id)); break; }
        let sel = cur.tagName.toLowerCase();
        const parent = cur.parentElement;
        if (parent) {
          const same = [...parent.children].filter((c) => c.tagName === cur.tagName);
          if (same.length > 1) sel += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
        }
        parts.unshift(sel);
        cur = cur.parentElement;
      }
      return parts.join(" > ");
    }

    function isInteractive(el) {
      const t = el.tagName.toLowerCase();
      if (t === "button" || t === "a" || t === "select" || t === "textarea") return true;
      if (t === "input") return true;
      if (el.isContentEditable) return true;
      const role = el.getAttribute("role");
      if (role) return /button|link|checkbox|radio|tab|menuitem|switch|combobox|option|searchbox|textbox|listbox/.test(role);
      return false;
    }
    function roleOf(el) {
      const t = el.tagName.toLowerCase();
      if (t === "button") return "button";
      if (t === "a") return "link";
      if (t === "input") {
        const ty = (el.type || "text").toLowerCase();
        if (ty === "checkbox") return "checkbox";
        if (ty === "radio") return "radio";
        if (ty === "submit" || ty === "button" || ty === "reset") return "button";
        return "textbox";
      }
      if (t === "select") return "combobox";
      if (t === "textarea") return "textbox";
      if (el.isContentEditable) return "textbox";
      return el.getAttribute("role") || t;
    }
    function isVisible(el) {
      if (el.hidden) return false;
      if (el.closest('[hidden], [aria-hidden="true"]')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
      if (parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      return r;
    }
    function nameOf(el) {
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const parts = labelledBy.trim().split(/\s+/).map((id) => {
          const target = document.getElementById(id);
          return target ? (target.textContent || "").trim() : "";
        }).filter(Boolean);
        if (parts.length) return parts.join(" ").replace(/\s+/g, " ").slice(0, 80);
      }
      const ariaLabel = el.getAttribute("aria-label");
      if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim().replace(/\s+/g, " ").slice(0, 80);
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
        if (el.id) {
          const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lab) return (lab.innerText || lab.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
        }
        if (el.closest("label")) return (el.closest("label").innerText || "").trim().replace(/\s+/g, " ").slice(0, 80);
      }
      if (el.title && String(el.title).trim()) return String(el.title).trim().slice(0, 80);
      if (el.placeholder && String(el.placeholder).trim()) return String(el.placeholder).trim().slice(0, 80);
      return (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
    }

    // 编号记在元素身上：同一元素每次快照都是同一个号，新元素用新号，号不回收。
    // 以前每次从 e0 重排，页面多一个按钮后旧的 e1（编辑）会点中「删除」还报成功（2026-12-23 复现）。
    // gen 标识这份文档：导航后 window 换新，旧编号一律报过期。
    const prev = window.__qikaSnap && window.__qikaSnap.ids ? window.__qikaSnap : null;
    const ids = prev ? prev.ids : new WeakMap();
    const refs = prev ? prev.refs : new Map();
    let next = Math.max(prev ? prev.next : 0, (a && a.start) || 0);
    const gen = prev ? prev.gen : Date.now() + "-" + next;
    for (const [id, ref] of refs) if (typeof ref.deref === "function" && !ref.deref()) refs.delete(id);
    const out = [];
    const seen = new Set();
    const all = document.querySelectorAll("body *");
    for (const el of all) {
      if (seen.has(el)) continue;
      if (!isInteractive(el)) continue;
      const r = isVisible(el);
      if (!r) continue;
      seen.add(el);
      let id = ids.get(el);
      if (!id) {
        id = "e" + next++;
        ids.set(el, id);
        refs.set(id, typeof WeakRef === "function" ? new WeakRef(el) : el);
      }
      const tag = el.tagName.toLowerCase();
      const type = el.type ? String(el.type).toLowerCase() : undefined;
      const isPassword = tag === "input" && type === "password";
      out.push({
        id,
        role: roleOf(el),
        name: nameOf(el),
        tag,
        type,
        // 脱敏：绝不把密码框的明文值送入模型上下文
        value: !isPassword && el.value !== undefined ? String(el.value).slice(0, 80) : undefined,
        placeholder: el.placeholder || undefined,
        disabled: !!el.disabled,
        checked: el.checked !== undefined ? !!el.checked : undefined,
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        selector: buildSelector(el),
      });
    }
    try {
      Object.defineProperty(window, "__qikaSnap", {
        value: { gen, ids, refs, next },
        configurable: true,
        writable: true,
        enumerable: false,
      });
    } catch {
      window.__qikaSnap = { gen, ids, refs, next };
    }
    const bodyText = (document.body ? document.body.innerText : "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .slice(0, 6000);
    return { title, url, gen, next, elementCount: out.length, elements: out, bodyText };
};

async function snapshot(tabId) {
  const t = await resolveTabId(tabId);
  const s = await inPage(t, snapshotCode, { start: nextRefId.get(t) ?? 0 });
  if (typeof s.next === "number") nextRefId.set(t, s.next);
  const map = {};
  for (const e of s.elements || []) if (e.id && e.selector) map[e.id] = e.selector;
  snapshotCache.set(t, { gen: s.gen || null, map });
  return s;
}

// ================================================================
// 受信任操作（CDP Input —— 真实鼠标/键盘事件）
// ================================================================

// 定位元素中心点（先滚动到可视区中央），同时带回当前视口尺寸供最小化守卫判定。
const locateCode = () => function locate(resolveTarget, a) {
  const { el, error } = resolveTarget(a);
  if (!el) return { found: false, error };
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  return {
    found: true,
    x: r.x + r.width / 2,
    y: r.y + r.height / 2,
    w: r.width,
    h: r.height,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    tag: el.tagName,
    text: (el.innerText || "").slice(0, 60),
  };
};

async function click(tabId, selector, opts = {}, notices = []) {
  if (!selector) throw new Error("click 需要 selector");
  const double = !!opts.double;
  return withDebugger(tabId, (target) => reportEffects(target, notices, async () => {
    const t = target.tabId;
    const tgt = await resolveTarget(t, selector);
    if (!tgt.selector) throw new Error("click 需要 selector");
    const pt = await inPageWithTarget(t, locateCode(), tgt);
    if (!pt?.found) throw new Error(pt?.error || ("找不到元素: " + tgt.selector));
    // 窗口最小化时视口为 0×0，CDP Input.dispatchMouseEvent 会打在 (0,0) 静默落空：宁可报错，不假成功
    if (pt.innerWidth <= 0 || pt.innerHeight <= 0) {
      throw new Error(
        `窗口处于最小化状态（视口 ${pt.innerWidth}×${pt.innerHeight}），受信任 click 无法命中；` +
        "可改用 evaluate 执行 element.click()，或让用户还原窗口（不要自行还原/激活浏览器窗口）"
      );
    }
    if (pt.x <= 0 || pt.y <= 0 || pt.x >= pt.innerWidth || pt.y >= pt.innerHeight) {
      throw new Error(
        `目标元素中心点 (${Math.round(pt.x)}, ${Math.round(pt.y)}) 不在可视视口 (${pt.innerWidth}×${pt.innerHeight}) 内，` +
        "受信任 click 无法命中；请先 scroll 或改用 evaluate 执行 element.click()"
      );
    }
    const clickCount = double ? 2 : 1;
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount });
    return { x: Math.round(pt.x), y: Math.round(pt.y), tag: pt.tag, text: pt.text, double };
  }));
}

async function hover(tabId, selector) {
  if (!selector) throw new Error("hover 需要 selector");
  return withDebugger(tabId, async (target) => {
    const t = target.tabId;
    const tgt = await resolveTarget(t, selector);
    if (!tgt.selector) throw new Error("hover 需要 selector");
    const pt = await inPageWithTarget(t, locateCode(), tgt);
    if (!pt?.found) throw new Error(pt?.error || ("找不到元素: " + tgt.selector));
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
    return { x: Math.round(pt.x), y: Math.round(pt.y) };
  });
}

// 聚焦并清空（React 受控组件用 native setter，避免被覆盖）
const focusClearCode = () => function focusClear(resolveTarget, a) {
  const { el, error } = resolveTarget(a);
  if (!el) return { found: false, error };
  el.scrollIntoView({ block: "center" });
  el.focus();
  const tag = el.tagName.toLowerCase();
  const type = el.type ? el.type.toLowerCase() : "";
  if (tag === "input" || tag === "textarea") {
    const proto = tag === "textarea" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return { found: true, tag, type };
};

// fill：清空后用受信任键盘输入输入 value（React 安全）
async function fill(tabId, selector, value) {
  if (!selector) throw new Error("fill 需要 selector");
  return withDebugger(tabId, async (target) => {
    const t = target.tabId;
    const tgt = await resolveTarget(t, selector);
    if (!tgt.selector) throw new Error("fill 需要 selector");
    const info = await inPageWithTarget(t, focusClearCode(), tgt);
    if (!info?.found) throw new Error(info?.error || ("找不到元素: " + tgt.selector));
    if (info.type === "checkbox" || info.type === "radio") throw new Error("checkbox/radio 请用 click");
    if (info.tag === "select") {
      return inPageWithTarget(t, (resolveTarget, a) => {
        const { el, error } = resolveTarget(a);
        if (!el) return { ok: false, error };
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
        setter.call(el, a.value);
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { tag: el.tagName, value: el.value };
      }, { ...tgt, value: String(value) });
    }
    if (info.tag === "input" && info.type === "file") {
      throw new Error("file input 请用 evaluate 注入（原型暂不支持文件上传）");
    }
    await chrome.debugger.sendCommand(target, "Input.insertText", { text: String(value) });
    return { tag: info.tag, type: info.type, value: info.type === "password" ? "[redacted]" : String(value) };
  });
}

// type：不清空，直接在当前聚焦处追加输入（受信任键盘）
async function type(tabId, selector, value) {
  if (!selector) throw new Error("type 需要 selector");
  return withDebugger(tabId, async (target) => {
    const t = target.tabId;
    const tgt = await resolveTarget(t, selector);
    if (!tgt.selector) throw new Error("type 需要 selector");
    const info = await inPageWithTarget(t, (resolveTarget, a) => {
      const { el, error } = resolveTarget(a);
      if (!el) return { found: false, error };
      el.scrollIntoView({ block: "center" });
      el.focus();
      return { found: true, tag: el.tagName.toLowerCase(), type: el.type ? el.type.toLowerCase() : "" };
    }, tgt);
    if (!info?.found) throw new Error(info?.error || ("找不到元素: " + tgt.selector));
    if (info.tag === "select") throw new Error("select 请用 fill");
    await chrome.debugger.sendCommand(target, "Input.insertText", { text: String(value) });
    return { tag: info.tag, value: info.type === "password" ? "[redacted]" : String(value) };
  });
}

// 按键：特殊键用 CDP Input.dispatchKeyEvent，单字符用 insertText
const SPECIAL_KEYS = {
  enter: { key: "Enter", code: "Enter" }, return: { key: "Enter", code: "Enter" },
  tab: { key: "Tab", code: "Tab" },
  escape: { key: "Escape", code: "Escape" }, esc: { key: "Escape", code: "Escape" },
  backspace: { key: "Backspace", code: "Backspace" },
  delete: { key: "Delete", code: "Delete" }, del: { key: "Delete", code: "Delete" },
  arrowup: { key: "ArrowUp", code: "ArrowUp" },
  arrowdown: { key: "ArrowDown", code: "ArrowDown" }, arrowleft: { key: "ArrowLeft", code: "ArrowLeft" },
  arrowright: { key: "ArrowRight", code: "ArrowRight" }, home: { key: "Home", code: "Home" },
  end: { key: "End", code: "End" }, pageup: { key: "PageUp", code: "PageUp" },
  pagedown: { key: "PageDown", code: "PageDown" },
  space: { key: " ", code: "Space" }, spacebar: { key: " ", code: "Space" },
  f5: { key: "F5", code: "F5" }, f12: { key: "F12", code: "F12" },
};
const VK = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, F5: 116, F12: 123, " ": 32 };

async function pressKey(tabId, key, notices = []) {
  if (!key) throw new Error("pressKey 需要 key");
  const spec = SPECIAL_KEYS[String(key).toLowerCase()] || SPECIAL_KEYS[String(key)];
  if (spec) {
    await withDebugger(tabId, (target) => reportEffects(target, notices, async () => {
      const vk = VK[spec.key] ?? 0;
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { type: "keyDown", key: spec.key, code: spec.code, windowsVirtualKeyCode: vk });
      await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { type: "keyUp", key: spec.key, code: spec.code, windowsVirtualKeyCode: vk });
    }));
    return { key: spec.key };
  }
  if (String(key).length === 1) {
    await withDebugger(tabId, async (target) => {
      await chrome.debugger.sendCommand(target, "Input.insertText", { text: String(key) });
    });
    return { key: String(key), mode: "char" };
  }
  throw new Error("未知按键: " + key + "（特殊键见 help）");
}

// 滚动：selector 定位元素 / 或方向滚动窗口 / 或 to=top|bottom
async function scroll(tabId, opts = {}) {
  const tgt = opts.selector ? await resolveTarget(tabId, opts.selector) : { selector: null, refId: null, gen: null };
  return inPageWithTarget(tabId, (resolveTarget, a) => {
    if (a.selector || a.refId) {
      const { el, error } = resolveTarget(a);
      if (!el) return { ok: false, error };
      el.scrollIntoView({ block: a.to === "top" ? "start" : "center", inline: "center" });
      return { ok: true, tag: el.tagName, to: a.to || "center" };
    }
    if (a.to === "top") { window.scrollTo({ top: 0, behavior: "instant" }); return { ok: true, y: window.scrollY }; }
    if (a.to === "bottom") { window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }); return { ok: true, y: window.scrollY }; }
    const amount = (a.direction === "up" ? -1 : 1) * (a.amount || 400);
    window.scrollBy({ top: amount, behavior: "instant" });
    return { ok: true, y: window.scrollY };
  }, { ...tgt, direction: opts.direction, amount: opts.amount, to: opts.to });
}

// ================================================================
// 条件等待
// ================================================================

// waitFor: selector 出现/可见/隐藏/移除，或 fn(自定义 JS 条件，返回真值)
async function waitFor(tabId, opts = {}) {
  const { selector, fn, state = "visible", timeout = 10000 } = opts;
  if (!selector && !fn) throw new Error("waitFor 需要 selector 或 fn");
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = await inPage(tabId, (a) => {
      if (a.selector) {
        const el = document.querySelector(a.selector);
        if (!el) return a.state === "removed";
        if (a.state === "removed") return false;
        if (a.state === "hidden") {
          const cs = getComputedStyle(el);
          return cs.visibility === "hidden" || cs.display === "none" || el.offsetParent === null;
        }
        return true;
      }
      if (a.fn) { try { return !!eval("(" + a.fn + ")()"); } catch { return false; } }
      return true;
    }, { selector, fn, state });
    if (v) return { waited: Date.now() - start, satisfied: selector || fn };
    await sleep(100);
  }
  throw new Error("waitFor 超时(" + timeout + "ms): " + (selector || fn || "条件"));
}

// ================================================================
// 结构化提取
// ================================================================

async function getText(tabId, selector) {
  const tgt = await resolveTarget(tabId, selector);
  if (!tgt.selector) throw new Error("getText 需要 selector");
  const v = await inPageWithTarget(tabId, (resolveTarget, a) => {
    const { el, error } = resolveTarget(a);
    if (!el) return { found: false, error };
    const r = el.getBoundingClientRect();
    const isPassword = el.tagName === "INPUT" && String(el.type || "").toLowerCase() === "password";
    return {
      found: true,
      text: (el.innerText || el.textContent || "").trim().slice(0, 3000),
      value: !isPassword && el.value !== undefined ? String(el.value).slice(0, 300) : undefined,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    };
  }, tgt);
  if (!v?.found) throw new Error(v?.error || ("找不到元素: " + tgt.selector));
  return v;
}

// 只读 DOM → Markdown 提取（保留标题、链接、代码块、列表、引用、表格；跳过隐藏节点与密码值；支持分页）
const markdownCode = function extractMarkdownInPage(resolveTarget, a) {
  let root = document.body;
  if (a.selector || a.refId) {
    const got = resolveTarget(a);
    if (!got.el) return { ok: false, error: got.error };
    root = got.el;
  }
  if (!root) return { url: location.href, title: document.title, markdown: "", totalChars: 0, rangeStart: 0, rangeEnd: 0, truncated: false };

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "HEAD"]);
  const BLOCK_TAGS = new Set(["P", "DIV", "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "ASIDE", "NAV", "FORM", "FIELDSET", "FIGURE", "FIGCAPTION", "ADDRESS", "DETAILS", "SUMMARY", "DL", "DT", "DD"]);
  const MAX_DEPTH = 64;

  function isHiddenEl(el) {
    if (el.hidden) return true;
    if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return true;
    try {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return true;
    } catch {}
    return false;
  }

  function cleanInline(s) {
    return s.replace(/[ \t\r\n]+/g, " ");
  }

  function renderTable(tableEl, depth) {
    const rows = [];
    const trs = tableEl.querySelectorAll("tr");
    for (const tr of trs) {
      if (tr.closest("table") !== tableEl) continue;
      if (isHiddenEl(tr)) continue;
      const cells = [];
      for (const cell of tr.children) {
        if (cell.tagName !== "TH" && cell.tagName !== "TD") continue;
        const txt = walkChildren(cell, depth + 1, { inTableCell: true })
          .replace(/\s*\n+\s*/g, " ")
          .replace(/\|/g, "\\|")
          .trim();
        cells.push(txt);
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return "";
    const cols = Math.max(...rows.map((r) => r.length));
    const pad = (r) => Array.from({ length: cols }, (_, i) => r[i] ?? "");
    const header = pad(rows[0]);
    const sep = Array.from({ length: cols }, () => "---");
    const lines = [
      "| " + header.join(" | ") + " |",
      "| " + sep.join(" | ") + " |",
      ...rows.slice(1).map((r) => "| " + pad(r).join(" | ") + " |"),
    ];
    return "\n\n" + lines.join("\n") + "\n\n";
  }

  function walkChildren(el, depth, ctx) {
    let out = "";
    for (const child of el.childNodes) out += walk(child, depth, ctx);
    return out;
  }

  function walk(node, depth, ctx) {
    if (!node) return "";
    if (node.nodeType === 3) {
      const raw = node.nodeValue || "";
      return ctx.inPre ? raw : cleanInline(raw);
    }
    if (node.nodeType !== 1) return "";
    const tag = node.tagName;
    if (SKIP_TAGS.has(tag) || isHiddenEl(node)) return "";
    if (depth > MAX_DEPTH) return (node.innerText || node.textContent || "").trim();

    if (tag === "BR") return ctx.inTableCell ? " " : "  \n";
    if (tag === "HR") return "\n\n---\n\n";
    if (tag === "IMG") {
      const src = node.currentSrc || node.getAttribute("src") || "";
      if (!src || src.startsWith("data:")) return node.alt ? String(node.alt).trim() : "";
      const r = node.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.width <= 1 && r.height <= 1) return "";
      const alt = String(node.alt || "").replace(/[\[\]\r\n]/g, " ").trim();
      return `![${alt}](${node.src || src})`;
    }
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      const ty = String(node.type || "").toLowerCase();
      if (tag === "INPUT" && (ty === "password" || ty === "hidden")) return "";
      if (tag === "SELECT") {
        const opt = node.options && node.options[node.selectedIndex];
        return opt ? opt.text.trim() : "";
      }
      return "";
    }
    if (tag === "PRE") {
      const code = (node.textContent || "").replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
      if (!code) return "";
      const langEl = node.querySelector("code") || node;
      const m = langEl && /(?:language|lang)-([a-zA-Z0-9_+-]+)/.exec(String(langEl.className || ""));
      const fence = code.includes("```") ? "~~~~" : "```";
      return `\n\n${fence}${m ? m[1] : ""}\n${code}\n${fence}\n\n`;
    }
    if (tag === "CODE") {
      if (ctx.inPre) return node.textContent || "";
      const code = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!code) return "";
      const tick = code.includes("`") ? "``" : "`";
      return `${tick}${code}${tick}`;
    }
    if (/^H[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const txt = walkChildren(node, depth + 1, ctx).trim().replace(/\s*\n+\s*/g, " ");
      return txt ? `\n\n${"#".repeat(level)} ${txt}\n\n` : "";
    }
    if (tag === "A") {
      const inner = walkChildren(node, depth + 1, ctx).trim();
      const rawHref = node.getAttribute("href") || "";
      const href = node.href || rawHref;
      if (!href || /^javascript:/i.test(rawHref.trim())) return inner;
      if (!inner) return "";
      if (inner.startsWith("![")) return `[${inner}](${href})`;
      const safeLabel = inner.replace(/\s*\n+\s*/g, " ");
      return `[${safeLabel}](${href})`;
    }
    if (tag === "STRONG" || tag === "B") {
      const inner = walkChildren(node, depth + 1, ctx).trim();
      return inner ? `**${inner}**` : "";
    }
    if (tag === "EM" || tag === "I") {
      const inner = walkChildren(node, depth + 1, ctx).trim();
      return inner ? `*${inner}*` : "";
    }
    if (tag === "DEL" || tag === "S") {
      const inner = walkChildren(node, depth + 1, ctx).trim();
      return inner ? `~~${inner}~~` : "";
    }
    if (tag === "BLOCKQUOTE") {
      const inner = walkChildren(node, depth + 1, ctx).trim();
      if (!inner) return "";
      const quoted = inner.split("\n").map((ln) => (ln.trim() ? `> ${ln}` : ">")).join("\n");
      return `\n\n${quoted}\n\n`;
    }
    if (tag === "UL" || tag === "OL") {
      const indent = "  ".repeat(ctx.listDepth);
      let idx = Number(node.getAttribute("start")) || 1;
      const items = [];
      for (const child of node.children) {
        if (child.tagName !== "LI" || isHiddenEl(child)) continue;
        const bullet = tag === "OL" ? `${idx++}. ` : "- ";
        const body = walkChildren(child, depth + 1, { ...ctx, listDepth: ctx.listDepth + 1 }).trim();
        if (!body) continue;
        const lines = body.split("\n");
        const first = `${indent}${bullet}${lines[0]}`;
        const rest = lines.slice(1).map((ln) => (ln.trim() ? `${indent}  ${ln}` : "")).join("\n");
        items.push(rest ? `${first}\n${rest}` : first);
      }
      if (!items.length) return "";
      return ctx.listDepth === 0 ? `\n\n${items.join("\n")}\n\n` : `\n${items.join("\n")}`;
    }
    if (tag === "TABLE") return renderTable(node, depth);

    const inner = walkChildren(node, depth + 1, ctx);
    if (BLOCK_TAGS.has(tag)) {
      const trimmed = inner.trim();
      return trimmed ? `\n\n${trimmed}\n\n` : "";
    }
    return inner;
  }

  const raw = walk(root, 0, { inPre: false, inTableCell: false, listDepth: 0 });
  const normalized = raw
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+(?=\n)/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const totalChars = normalized.length;
  const offset = Math.min(totalChars, Math.max(0, Number(a.offset) || 0));
  const maxChars = Math.min(50000, Math.max(200, Number(a.maxChars) || 15000));
  const rangeEnd = Math.min(totalChars, offset + maxChars);
  return {
    url: location.href,
    title: document.title,
    markdown: normalized.slice(offset, rangeEnd),
    totalChars,
    rangeStart: offset,
    rangeEnd,
    truncated: rangeEnd < totalChars,
  };
};

async function extractMarkdown(tabId, opts = {}) {
  const t = await resolveTabId(tabId);
  const tgt = opts.selector ? await resolveTarget(t, opts.selector) : { selector: null, refId: null, gen: null };
  const res = await inPageWithTarget(t, markdownCode, {
    ...tgt,
    offset: opts.offset,
    maxChars: opts.maxChars,
  });
  if (res && res.ok === false) throw new Error(res.error || "markdown 提取失败");
  return res;
}

async function queryAll(tabId, selector, max = 50) {
  if (!selector) throw new Error("queryAll 需要 selector");
  return inPage(tabId, (a) => {
    const els = [...document.querySelectorAll(a.selector)].slice(0, a.max);
    return {
      count: els.length,
      truncated: els.length === a.max && document.querySelectorAll(a.selector).length > a.max,
      items: els.map((el, i) => ({
        index: i,
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120),
        href: el.tagName === "A" ? el.href : undefined,
        value: el.value !== undefined ? String(el.value).slice(0, 80) : undefined,
      })),
    };
  }, { selector, max: Number(max) || 50 });
}

async function pageInfo(tabId) {
  const expression = `({
    title: document.title,
    url: location.href,
    text: (document.body ? document.body.innerText : '').slice(0, 2000),
    links: [...document.querySelectorAll('a')].slice(0,20).map(a=>({t:a.innerText.trim().slice(0,30), href:a.href}))
  })`;
  const r = await evaluate(tabId, expression);
  return r;
}

// ================================================================
// 截图（视口 / 全页 / 元素级）
// ================================================================

const HIDDEN_CAPTURE_TIMEOUT_MS = 2500;
const VISIBLE_CAPTURE_TIMEOUT_MS = 15000;
// 给模型看的失败原因：说清是页面不可见，并堵住"把浏览器窗口拉到前台"这条歧路
// （曾有会话用 ShowWindow/SetForegroundWindow 脚本还原窗口来救截图，把用户正在用的前台抢走）。
const NOT_VISIBLE_HINT =
  "截图失败：页面当前不可见（浏览器窗口最小化或被完全遮挡时 Chromium 不渲染画面）。" +
  "不要去还原、激活或改动浏览器窗口——改用 snapshot/getText/evaluate 验证结果，或提醒用户把浏览器窗口露出一角后再截图。";

async function screenshot(tabId, opts = {}) {
  tabId = await resolveTabId(tabId);
  const { fullPage = false, selector } = opts;
  let clip;
  if (selector) {
    const tgt = await resolveTarget(tabId, selector);
    const r = await inPageWithTarget(tabId, (resolveTarget, a) => {
      const { el, error } = resolveTarget(a);
      if (!el) return { found: false, error };
      el.scrollIntoView({ block: "center", inline: "center" });
      const b = el.getBoundingClientRect();
      return { found: true, x: b.x, y: b.y, w: b.width, h: b.height };
    }, tgt);
    if (!r?.found) throw new Error(r?.error || ("找不到元素: " + tgt.selector));
    clip = { x: r.x, y: r.y, w: r.w, h: r.h };
  }
  // 后台标签的合成器不出帧，Page.captureScreenshot 可能失败或返回陈旧画面：
  // 受控标签不在前台（用户切回了控制台）时短暂切过去截完再切回。
  const tab = await chrome.tabs.get(tabId);
  let restoreTabId = null;
  if (!tab.active) {
    const [prev] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    if (prev && prev.id !== tabId) restoreTabId = prev.id;
    await chrome.tabs.update(tabId, { active: true });
    await sleep(150);
  }
  try {
    // 整个窗口不可见（最小化/被完全遮挡）时切标签也救不了：页面仍是 hidden、永远不出帧，
    // captureScreenshot 会无限挂起——不守卫就是 CLI 侧 20s 超时 + 一条把锅推给 bridge 的误报。
    // 先问页面自己的 visibilityState 定超时：hidden 只等一小段（帧可能正好在路上），visible 给足余量。
    const visibility = await evaluate(tabId, "document.visibilityState").catch(() => null);
    const timeoutMs = visibility === "hidden" ? HIDDEN_CAPTURE_TIMEOUT_MS : VISIBLE_CAPTURE_TIMEOUT_MS;
    return await withDebugger(tabId, async (target) => {
      const params = { format: "png", captureBeyondViewport: !!fullPage, fromSurface: true };
      if (clip) params.clip = { x: clip.x, y: clip.y, width: clip.w, height: clip.h, scale: 1 };
      const res = await withTimeout(
        chrome.debugger.sendCommand(target, "Page.captureScreenshot", params),
        timeoutMs,
        NOT_VISIBLE_HINT,
      );
      return { dataUrl: "data:image/png;base64," + res.data };
    });
  } finally {
    if (restoreTabId != null) await chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
  }
}
