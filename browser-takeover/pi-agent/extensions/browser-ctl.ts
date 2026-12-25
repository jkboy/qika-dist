/**
 * browser-ctl —— 让 pi agent 能像 codex 一样操作浏览器
 *
 * 能力来源：`~/.pi/tools/browser-takeover/`（Chrome 扩展 + Native Messaging + CDP）。
 * 本 extension 只是把那条链路封装成一个 custom tool，供 LLM 调用：
 *
 *    LLM ── browser_ctl(action=...) ──▶ 本 tool ──TCP──▶ bridge:9204 ──▶ host ──▶ 扩展 ──CDP──▶ 页面
 *
 * 前置：bridge 常驻程序需在跑（`node native-host/bridge.js`），浏览器扩展需已加载。
 * 若 bridge 没起，工具会报"无法连接 bridge"，提示先启动。
 *
 * 用法（打开→快照→选目标→操作→验证 的 codex 式闭环）：
 *   browser_ctl(action=open, url=...)       → 复用已在该 URL 的标签页，否则新开；成为后续默认目标
 *   browser_ctl(action=snapshot)            → 拿可交互元素清单(e0/e1编号 + css选择器)
 *   browser_ctl(action=click, selector="e3")
 *   browser_ctl(action=fill, selector="e5", value="hello")
 *   browser_ctl(action=pressKey, key="Enter")
 *   browser_ctl(action=waitFor, options={selector:".result", state:"visible", timeout:8000})
 *   browser_ctl(action=getText, selector="#result")
 *   browser_ctl(action=screenshot)          → 返回图片给模型
 *
 * 后续步骤已知时一次发完（省掉每步一轮模型往返）：
 *   browser_ctl(action=steps, steps=[
 *     { action: "click", selector: "e3" },
 *     { action: "waitFor", options: { selector: ".result", timeout: 8000 } },
 *     { action: "getText", selector: "#result" },
 *   ])                                       → 顺序执行，任一步失败立即停，返回已完成步骤的结果 + 失败原因
 *
 * 标签页归属：每个会话只默认操作自己打开的那一个（见 ownTab）。扩展里的「受控标签页」是全局唯一的，
 * 多个会话同时用浏览器时会互相覆盖，所以这里总是显式带上 tabId，不依赖它。
 */

import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

const BRIDGE_HOST = process.env.BRIDGE_HOST || "127.0.0.1";
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT || 9204);

const SINGLE_ACTIONS = [
  // 观察
  "snapshot", "markdown", "getText", "queryAll", "pageInfo", "listTabs", "active",
  // 导航/标签
  "open", "navigate", "newTab", "closeTab",
  // 受信任操作
  "click", "hover", "fill", "type", "pressKey", "scroll",
  // 等待
  "waitFor",
  // 截图
  "screenshot",
  // 底层
  "evaluate",
] as const;

const ACTIONS = [...SINGLE_ACTIONS, "steps"] as const;

const MAX_STEPS = 20;
/** 无条件 waitFor（只给 timeout）在工具侧当纯延时，不放行过长的等待 */
const MAX_PLAIN_WAIT_MS = 20000;
/** snapshot 元素清单最大行数与共享字符预算（先给控件，余量给正文；正文保底 MIN_BODY_CHARS） */
const MAX_SNAPSHOT_LINES = 400;
const DEFAULT_SNAPSHOT_CHARS = 18000;
const MIN_BODY_CHARS = 1200;
/** 一次调用的文字总量超过这么多就存文件、只回头尾（markdown 单页上限 50000，留出页头的余量） */
const SPILL_CHARS = 51000;
const SPILL_HEAD_CHARS = 6000;
const SPILL_TAIL_CHARS = 2000;
/** 本工具配套的扩展版本，与 extension/manifest.json 一致（scripts/tests/browser-ctl-tool.test.mjs 守着） */
export const EXT_VERSION = "1.5.0";
const EXT_CHECK_INTERVAL_MS = 10 * 60_000;

// 扩展侧只认 getActiveTab；工具面沿用更短的 active
const CMD_ALIAS: Record<string, string> = { active: "getActiveTab" };
// 这些 action 的目标元素扩展侧只从 options.selector 读，顶层 selector 要提升进去
const SELECTOR_IN_OPTIONS = new Set(["waitFor", "scroll", "screenshot", "markdown"]);
// 不针对某个已有标签页的动作：不需要先有自己的标签页
const TABLESS_ACTIONS = new Set(["open", "newTab", "listTabs", "active"]);

const stepFields = {
  selector: Type.Optional(Type.String({ description: "css 选择器，或 snapshot 里的 e0/e1 编号（click/hover/fill/type/getText/scroll/screenshot/markdown 用；e 编号需先对该页 snapshot，导航或节点被重渲染替换后会自动失效报错）。queryAll 与 waitFor 只认 css 选择器——传 e 编号会找不到元素" })),
  url: Type.Optional(Type.String({ description: "目标 URL（open/navigate/newTab 用）" })),
  value: Type.Optional(Type.String({ description: "要输入的文本（fill/type 用）" })),
  key: Type.Optional(Type.String({ description: "按键名，如 Enter/Tab/Esc/ArrowUp/ArrowDown/Backspace/Delete（pressKey 用）" })),
  tabId: Type.Optional(Type.Number({ description: "目标标签页 id；缺省用本会话自己最近 open/newTab/navigate 的那个；本会话还没打开过就会报错，先 open" })),
  expression: Type.Optional(Type.String({ description: "任意 JS 表达式（evaluate 用）" })),
  max: Type.Optional(Type.Number({ description: "queryAll 最大返回条数，默认 50" })),
  options: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "按 action 取用的选项，直接平铺（不要再包一层 action 名）：waitFor→{selector 或 fn, state:visible|hidden|removed, timeout（默认 10000ms）}；scroll→{selector 或 direction:up|down, amount, to:top|bottom}；screenshot→{fullPage, selector}；markdown→{selector?, offset?, maxChars?（默认 15000）}；snapshot→{maxChars?（默认 18000）}。任何动作都可带 dialog:\"accept\"：页面弹确认框时点确定；不带则点取消并报错。每次调用（steps 里每一步各算一次）约 20s 未返回即判超时（screenshot 30s），要等更久就分多次调用" })),
};

const stepSchema = Type.Object({
  action: StringEnum(SINGLE_ACTIONS as unknown as string[]),
  ...stepFields,
});
type Step = Static<typeof stepSchema>;

const browserCtlTool = defineTool({
  name: "browser_ctl",
  label: "Browser Control",
  description: "像 codex 一样操作本机浏览器：open 打开目标页（复用已在该 URL 的标签页，否则新开一个，并成为后续动作的默认目标），snapshot 读取页面可交互元素清单(e0/e1编号+css选择器)，markdown 读取完整结构化正文（保留标题/链接/表格，支持分页），然后 click/fill/pressKey/waitFor/screenshot 等受信任事件操作并验证。后续步骤已知时用 action=steps 一次顺序执行多步（首败即停，返回每步结果），省去逐步往返。用于需要驱动真实浏览器(如填表单、点按钮、抓页面数据、截图)的场景。",
  promptSnippet: "操作本机浏览器（open / snapshot 看可交互元素 / markdown 读整页结构化正文 / click / fill / pressKey / waitFor / screenshot；steps 一次顺序执行多步）",
  promptGuidelines: [
    "Use browser_ctl when the user asks to operate a real browser or automate a web page.",
    "To reach a page, call browser_ctl(action=open, url=...) — it reuses a tab already showing that URL, otherwise opens a new tab, and that tab becomes the default target of later actions. Do not use navigate or newTab to reach the first page.",
    "navigate only moves the tab you opened; it never touches the tab the user is looking at. To inspect the user's own tab, call action=active and pass its tabId explicitly. Other sessions drive their own tabs in the same browser; never act on a tab you did not open unless the user asked for it.",
    "Always call browser_ctl(action=snapshot) first to get the interactive element list, then target elements by their e0/e1 id or css selector — do not guess selectors. To read long page content with links/tables intact, prefer action=markdown (supports options={selector, offset, maxChars}).",
    "When the next steps are already known (e.g. click → waitFor → getText/evaluate to verify), send them in ONE call: action=steps, steps=[{action, ...}, ...]. They run in order and stop at the first failure, returning every finished step's result and which step failed. Only split into separate calls when the next step depends on what the page shows.",
    "After an action, verify with getText/evaluate/screenshot before concluding — preferably as the last step of the same steps call.",
    "The browser window may stay minimized or behind other windows: snapshot/markdown/fill/evaluate work there, and screenshot briefly un-minimizes the window without stealing focus and re-minimizes it afterwards. Caveat: while the window is MINIMIZED the viewport is 0×0 and a trusted click throws an explicit viewport error (or in older extension builds lands at x/y ≤ 0) — fall back to evaluate with element.click(). Never restore, activate, resize or focus the browser window yourself (no ShowWindow/SetForegroundWindow scripts) — if screenshot reports the page is not visible, verify with snapshot/getText instead or tell the user.",
  ],
  parameters: Type.Object({
    action: StringEnum(ACTIONS as unknown as string[]),
    ...stepFields,
    steps: Type.Optional(Type.Array(stepSchema, { description: `action=steps 时必填：按顺序执行的动作列表（每项参数与单动作相同，最多 ${MAX_STEPS} 步）。任一步失败立即停止，返回已完成步骤的结果与失败原因。` })),
  }),

  async execute(_toolCallId, params, signal, _onUpdate, ctx) {
    if (params.action !== "steps" && !(SINGLE_ACTIONS as readonly string[]).includes(params.action)) throw new Error("未知 action: " + params.action);
    const out = params.action === "steps" ? await runSteps(params.steps, ctx, signal) : await runOne(params as Step, ctx, signal);
    spillLongText(out, ctx.cwd);
    const stale = await staleExtensionNote(ctx, signal);
    if (stale) out.content.push({ type: "text", text: stale });
    return out;
  },
});

type Ctx = Pick<ExtensionContext, "cwd" | "sessionManager">;

type StepOutput = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: Record<string, unknown> };

/** 执行一个动作：参数归一 → bridge → 结果格式化。失败一律 throw（含扩展侧 ok:false）。 */
async function runOne(p: Step, ctx: Ctx, signal?: AbortSignal): Promise<StepOutput> {
  let { cmd, body, options } = buildBody(p);

  // 只给 timeout 的 waitFor：模型要的是纯延时，扩展侧会报「需要 selector 或 fn」，在这里如实等一段
  if (p.action === "waitFor" && !options?.selector && !options?.fn) {
    const ms = Math.min(MAX_PLAIN_WAIT_MS, Math.max(0, Number(options?.timeout) || 1000));
    await sleep(ms, signal);
    return {
      content: [{ type: "text", text: `已纯延时 ${ms}ms（未给 selector/fn，没有等待任何页面条件）。要等元素出现请传 options={selector, state, timeout}。` }],
      details: { action: p.action, slept: ms },
    };
  }

  const own = ownTab(ctx);
  const useOwn = p.tabId === undefined && !TABLESS_ACTIONS.has(p.action);
  if (useOwn) {
    if (own !== null) body.tabId = own;
    else if (p.action === "navigate") body.cmd = cmd = "open"; // 还没有自己的标签页：等同 open
    else throw new Error(`browser_ctl ${p.action} 失败：本会话还没有打开过标签页，先 open(url)。要看用户正在看的标签页，用 action=active 拿到 id 再传 tabId`);
  }

  let msg = await request(cmd, body, signal);
  if (!msg.ok && useOwn && TAB_GONE_RE.test(msg.error ?? "")) {
    if (cmd !== "navigate") throw new Error(`browser_ctl ${p.action} 失败：本会话打开的标签页 ${own} 已经关闭，先 open(url) 重新打开`);
    const { tabId: _gone, ...rest } = body;
    msg = await request((cmd = "open"), { ...rest, cmd }, signal);
  }
  if (!msg.ok) throw new Error(`browser_ctl ${p.action} 失败：${msg.error || "扩展返回失败"}`);
  const r = msg.result as any;
  // 页内脚本用 {ok:false,error} 报错的形态（scroll 找不到元素等）
  if (r && typeof r === "object" && r.ok === false && typeof r.error === "string") throw new Error(`browser_ctl ${p.action} 失败：${r.error}`);

  // 命令期间页面上发生的意外（弹框、新标签、失败请求…），扩展 v1.4.0 起带回，没有就没有
  const notices = Array.isArray(msg.notices) ? msg.notices.map(String) : [];
  if ((cmd === "open" || cmd === "newTab" || cmd === "navigate") && typeof r?.tabId === "number") {
    if (r.reused && usedByAnotherSession(r.tabId, ctx)) notices.push("另一个会话也用过这个标签页，它可能还在操作；要互不影响就改用 newTab 单独开一个");
    sessionTabs.set(ctx.sessionManager.getSessionId(), r.tabId);
  }
  if (cmd === "listTabs" && Array.isArray(r)) for (const t of r) t.controlled = t.id === own;
  // 实际操作的标签页，scripts/browser-gap-stats.mjs 靠它判断有没有打到别的会话的页面
  const tabId = typeof r?.tabId === "number" ? r.tabId : body.tabId;
  const noticeText = notices.map((n) => `\n注意：${n}`).join("");

  // 截图：转成图片 content 给模型看
  if (p.action === "screenshot" && r?.dataUrl) {
    const base64 = String(r.dataUrl).replace(/^data:image\/png;base64,/, "");
    return {
      content: [
        { type: "text", text: "截图完成，见下方图片。" + noticeText },
        { type: "image", data: base64, mimeType: "image/png" },
      ],
      details: { action: p.action, tabId },
    };
  }

  return {
    content: [{ type: "text", text: formatResult(cmd, r, options) + noticeText }],
    details: { action: p.action, tabId, result: r },
  };
}

// ---- 会话自己的标签页 ----------------------------------------------------

/** 会话 id → 该会话最近 open/newTab/navigate 的标签页；null = 查过历史，确实没有 */
const sessionTabs = new Map<string, number | null>();
/** 标签页没了的几种报错：扩展 v1.4.0 的中文、更早版本 navigate 的中文、chrome 原文 */
const TAB_GONE_RE = /标签页 \d+ (?:已被关闭或不存在|不存在)|No tab with (?:given )?id/;
/** formatResult 给 open/newTab/navigate 写的开头，会话恢复时靠它从历史里找回标签页。只认段首：正文里可能有同样的字 */
const OPENED_RE = /^(?:已导航受控标签页|复用已打开的标签页|新开标签页) tabId=(\d+)/;

/** 本会话默认操作哪个标签页。进程重启后内存没了，从会话历史里最近一次打开的结果找回。 */
function ownTab(ctx: Ctx): number | null {
  const sid = ctx.sessionManager.getSessionId();
  if (!sessionTabs.has(sid)) sessionTabs.set(sid, tabFromHistory(ctx.sessionManager.getBranch()));
  return sessionTabs.get(sid) ?? null;
}

function tabFromHistory(entries: readonly unknown[]): number | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = (entries[i] as any)?.message;
    if (m?.role !== "toolResult" || m.toolName !== "browser_ctl" || !Array.isArray(m.content)) continue;
    const opened = m.content.map((c: any) => (c?.type === "text" ? OPENED_RE.exec(c.text)?.[1] : undefined)).filter(Boolean);
    if (opened.length) return Number(opened.at(-1));
  }
  return null;
}

function usedByAnotherSession(tabId: number, ctx: Ctx): boolean {
  const sid = ctx.sessionManager.getSessionId();
  return [...sessionTabs].some(([id, tab]) => id !== sid && tab === tabId);
}

// ---- 扩展版本 ------------------------------------------------------------

let extCheckedAt = 0;
let extRunning: string | null = null; // 落后时的版本描述；null = 没落后或没查到
const staleTold = new Set<string>();

/**
 * 浏览器里跑的扩展比工具旧、又不会自己换上时提醒一次（每会话一次）。
 * 扩展 v1.5.0 起装包后自己重载（回包 selfUpdating=true），那种情况不打扰用户；还要提醒的是更早的版本，
 * 和从别的目录加载的扩展。以前只写进 pi-web.log，2026-12-23 发现浏览器里还是 v1.3.0 之前的版本，没有人知道。
 */
async function staleExtensionNote(ctx: Ctx, signal?: AbortSignal): Promise<string | null> {
  const sid = ctx.sessionManager.getSessionId();
  if (staleTold.has(sid)) return null;
  if (Date.now() - extCheckedAt > EXT_CHECK_INTERVAL_MS) {
    const msg = await bridgeRequest("version", { cmd: "version" }, signal, 3000).catch(() => null);
    if (signal?.aborted) return null;
    extCheckedAt = Date.now();
    const r = msg?.result as { version?: string; selfUpdating?: boolean } | null;
    const v = r?.version;
    if (msg?.ok && v) extRunning = olderThan(v, EXT_VERSION) && !r.selfUpdating ? `v${v}` : null;
    else extRunning = /未知命令/.test(msg?.error ?? "") ? "v1.3.0 之前的版本" : null;
  }
  if (!extRunning) return null;
  staleTold.add(sid);
  return `提醒：浏览器里运行的 QikaCode 扩展是 ${extRunning}，落后于 v${EXT_VERSION}，弹框自动处理、稳定的元素编号等都用不上。请在回复里告诉用户：到 brave://extensions 或 chrome://extensions，在 QikaCode 上点「重新加载」。`;
}

function olderThan(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
}

// ---- 超长结果存文件 ------------------------------------------------------

/** 总量超过 SPILL_CHARS 时，从最长的一段开始存到项目 tmp/browser-ctl/，上下文里只留头尾和路径。 */
function spillLongText(out: StepOutput, cwd: string): void {
  const texts = out.content.filter((c): c is { type: "text"; text: string } => c.type === "text").sort((a, b) => b.text.length - a.text.length);
  let total = texts.reduce((n, t) => n + t.text.length, 0);
  for (const [i, t] of texts.entries()) {
    if (total <= SPILL_CHARS || t.text.length <= SPILL_HEAD_CHARS + SPILL_TAIL_CHARS) return;
    // evaluate 返回的长字符串是 JSON 转义过的一整行，存原文才好用 read/grep
    let full = t.text;
    if (full.startsWith('"')) try { full = String(JSON.parse(full)); } catch {}
    const file = join(cwd, "tmp", "browser-ctl", `${new Date().toISOString().replace(/[:.]/g, "-")}-${i}.txt`);
    try {
      mkdirSync(join(cwd, "tmp", "browser-ctl"), { recursive: true });
      writeFileSync(join(cwd, "tmp", "browser-ctl", ".gitignore"), "*\n"); // 目录自己忽略自己，不弄脏用户的 git 状态
      writeFileSync(file, full);
    } catch (e) {
      out.content.push({ type: "text", text: `（结果有 ${full.length} 字符，想存成文件但失败了：${e instanceof Error ? e.message : String(e)}。下次请缩小范围再取）` });
      return;
    }
    const before = t.text.length;
    t.text = `${full.slice(0, SPILL_HEAD_CHARS)}\n\n…（全文 ${full.length} 字符太长，已存到 ${file}；中间略去 ${full.length - SPILL_HEAD_CHARS - SPILL_TAIL_CHARS} 字符，需要时用 grep 或 read 分段取）…\n\n${full.slice(-SPILL_TAIL_CHARS)}`;
    total -= before - t.text.length;
    delete out.details.result; // details 也会写进会话文件，同一份内容不再存第二遍
  }
}

/** 顺序执行多步，首败即停；成功步骤的结果全部保留返回。 */
async function runSteps(steps: unknown, ctx: Ctx, signal?: AbortSignal): Promise<StepOutput> {
  if (!Array.isArray(steps) || steps.length === 0) throw new Error("action=steps 需要非空的 steps 数组");
  if (steps.length > MAX_STEPS) throw new Error(`steps 最多 ${MAX_STEPS} 步（收到 ${steps.length}）`);
  steps.forEach((s, i) => {
    const a = (s as Step | null)?.action;
    if (!a || !(SINGLE_ACTIONS as readonly string[]).includes(a)) throw new Error(`steps[${i}] 的 action 无效: ${String(a)}（不能嵌套 steps）`);
  });

  const list = steps as Step[];
  const content: StepOutput["content"] = [];
  const record: Array<{ action: string; ok: boolean; tabId?: unknown; error?: string }> = [];
  let failedAt: number | null = null;

  for (let i = 0; i < list.length; i++) {
    if (signal?.aborted) throw new Error("browser_ctl 已取消");
    const step = list[i];
    try {
      const out = await runOne(step, ctx, signal);
      record.push({ action: step.action, ok: true, tabId: out.details.tabId });
      content.push({ type: "text", text: `#${i + 1} ${describeStep(step)} ✓` });
      content.push(...out.content);
    } catch (e) {
      if (signal?.aborted) throw e;
      const err = e instanceof Error ? e.message : String(e);
      record.push({ action: step.action, ok: false, error: err });
      failedAt = i;
      const rest = list.slice(i + 1).map((s, k) => `#${i + 2 + k} ${describeStep(s)}`);
      content.push({ type: "text", text: `#${i + 1} ${describeStep(step)} ✗ ${err}` + (rest.length ? `\n未执行：${rest.join("；")}` : "") });
      break;
    }
  }

  const done = failedAt === null ? list.length : failedAt;
  const header = failedAt === null
    ? `steps 共 ${list.length} 步，全部完成。`
    : `steps 共 ${list.length} 步，前 ${done} 步完成，第 ${failedAt + 1} 步失败已停止。`;
  return {
    content: [{ type: "text", text: header }, ...content],
    details: { action: "steps", total: list.length, executed: done, failedAt: failedAt === null ? null : failedAt + 1, steps: record },
  };
}

/** 单动作参数 → bridge 命令体。顺带纠正模型常见的两种写法偏差。 */
function buildBody(p: Step): { cmd: string; body: Record<string, unknown>; options: Record<string, any> | undefined } {
  const cmd = CMD_ALIAS[p.action] ?? p.action;
  const body: Record<string, unknown> = { cmd };
  if (p.selector !== undefined) body.selector = p.selector;
  if (p.url !== undefined) body.url = p.url;
  if (p.value !== undefined) body.value = p.value;
  if (p.key !== undefined) body.key = p.key;
  if (p.tabId !== undefined) body.tabId = p.tabId;
  if (p.expression !== undefined) body.expression = p.expression;
  if (p.max !== undefined) body.max = p.max;

  let options: Record<string, any> | undefined = p.options && typeof p.options === "object" ? { ...p.options } : undefined;
  // schema 描述被照抄成 options={waitFor:{...}} 的嵌套：拆出来
  if (options && options[p.action] && typeof options[p.action] === "object") {
    const { [p.action]: inner, ...rest } = options;
    options = { ...inner, ...rest };
  }
  if (SELECTOR_IN_OPTIONS.has(p.action) && p.selector !== undefined && options?.selector === undefined) {
    options = { ...(options ?? {}), selector: p.selector };
  }
  if (options) body.options = options;
  return { cmd, body, options };
}

function describeStep(s: Step): string {
  const arg = s.action === "open" || s.action === "navigate" || s.action === "newTab" ? s.url
    : s.action === "pressKey" ? s.key
    : s.action === "evaluate" ? (s.expression ?? "").slice(0, 60) + ((s.expression ?? "").length > 60 ? "…" : "")
    : s.selector ?? s.options?.selector ?? s.options?.fn ?? (s.options?.timeout != null ? `${s.options.timeout}ms` : undefined);
  return arg !== undefined ? `${s.action}(${arg})` : s.action;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("browser_ctl 已取消"));
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new Error("browser_ctl 已取消")); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type Channel = "ok" | "dead" | "down";

/** 发命令；超时后当场用不碰页面的 listTabs 短探一次，分清是页面卡住还是整条通道没反应 */
async function request(cmd: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<BridgeReply> {
  // 截图多一段窗口可见性编排（bridge 侧不抢焦点地临时还原最小化窗口），超时给得更宽
  const timeoutMs = cmd === "screenshot" ? 30000 : 20000;
  try {
    return await bridgeRequest(cmd, body, signal, timeoutMs);
  } catch (e) {
    if ((e as { code?: string }).code !== "TIMEOUT") throw e;
    const channel = await bridgeRequest("listTabs", { cmd: "listTabs" }, signal, 3000).then(
      (m): Channel => (m.ok ? "ok" : "dead"),
      (err): Channel => (err?.code === "TIMEOUT" ? "dead" : "down"),
    );
    if (signal?.aborted) throw new Error("browser_ctl 已取消");
    throw new Error(`browser_ctl ${cmd} 超时：${timeoutHint(cmd, timeoutMs, channel)}`);
  }
}

/**
 * 单次调用超时的提示，channel 是超时后当场短探 listTabs 的结果。
 * 以前只凭「bridge 没起会立即报错」就断言 bridge 和扩展在线，但 listTabs/active 这种不碰页面的命令也超时过
 * 17 次（2026-08-19 至 12-23），那时坏的是通道，模型却被支去查页面。
 * 截图超时几乎都是页面不可见（窗口最小化/被遮挡不渲染），别让模型去还原浏览器窗口（会抢走用户正在用的前台）。
 */
export function timeoutHint(cmd: string, timeoutMs: number, channel: Channel): string {
  // evaluate 超时只代表没等到返回，脚本可能已在页面里部分执行（发帖/点击/提交类）：盲目重发会重复副作用
  const sideEffect = cmd === "evaluate" ? "。脚本可能已部分执行，有副作用的（发帖、点击提交等）先验证外部状态再重发" : "";
  if (channel === "down") return `bridge 中途断开了，等几秒再试；仍连不上就告诉用户重启 Qika Code${sideEffect}`;
  if (channel === "dead") {
    return `整条通道没有回应——不碰页面的 listTabs 也没回，是浏览器扩展或它的本地连接卡住了，与页面无关，换选择器没用。等几秒用 listTabs 再试；仍不行就请用户到 brave://extensions 或 chrome://extensions 重新加载 QikaCode 扩展${sideEffect}`;
  }
  if (cmd === "listTabs" || cmd === "getActiveTab") return "刚才那一次没有回应，随后核对时通道已经恢复，直接重试";
  if (cmd === "screenshot") {
    return "页面可能不可见（浏览器窗口最小化/被遮挡时不渲染）。不要去还原或激活浏览器窗口，改用 snapshot/getText 验证结果，或告知用户";
  }
  const why = cmd === "open" || cmd === "navigate" || cmd === "newTab"
    ? "页面加载太慢"
    : cmd === "waitFor"
      ? "等待条件一直没满足"
      : cmd === "evaluate"
        ? "脚本没有返回（死循环、等待永不 resolve 的 Promise，或页面主线程卡住）"
        : "页面没有响应";
  return `单次调用上限 ${timeoutMs / 1000}s，命令在浏览器里没跑完，多半是${why}。bridge 和扩展刚核对过，有回应，问题在这个页面。缩短等待、拆成多次调用；连 getText 也不回应时，navigate 到同一网址可以关掉卡住页面的弹框并重新加载（没保存的内容会丢）${sideEffect}`;
}

type BridgeReply = { ok: boolean; result?: unknown; error?: string; notices?: unknown };

// 通过 TCP 向 bridge 发一条命令，等待对应 id 的响应。
function bridgeRequest(cmd: string, body: Record<string, unknown>, signal: AbortSignal | undefined, timeoutMs: number): Promise<BridgeReply> {
  return new Promise((resolve, reject) => {
    const id = Date.now() + Math.floor(Math.random() * 1e6);
    let sock: ReturnType<typeof connect> | null = null;
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        sock?.destroy();
        reject(Object.assign(new Error(`browser_ctl ${cmd} 超时`), { code: "TIMEOUT" }));
      }
    }, timeoutMs);

    const onAbort = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        sock?.destroy();
        reject(new Error("browser_ctl 已取消"));
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    sock = connect({ host: BRIDGE_HOST, port: BRIDGE_PORT }, () => {
      sock!.write(JSON.stringify({ ...body, id }) + "\n");
    });

    sock.setEncoding("utf8"); // 按块直接 toString 会把切在块边界上的中文变成乱码（大结果必现）
    sock.on("data", (d) => {
      buf += d;
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (parsed && parsed.id === id) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            sock!.end();
            resolve(parsed);
          }
          return;
        }
      }
    });
    sock.on("error", (e) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`无法连接 bridge(${BRIDGE_HOST}:${BRIDGE_PORT}): ${e.message}。请先启动 bridge.js`));
      }
    });
  });
}

// 把结果格式化成文本。snapshot 采用共享字符预算（先控件清单，余量给正文，正文保底 MIN_BODY_CHARS）。
function formatResult(cmd: string, r: unknown, options?: Record<string, any>): string {
  if (r == null) return "(无返回值)";
  if ((cmd === "open" || cmd === "navigate" || cmd === "newTab") && r && typeof r === "object") {
    const t = r as { tabId?: number; url?: string; title?: string; reused?: boolean; loadStatus?: string };
    const how = cmd === "navigate" ? "已导航受控标签页" : t.reused ? "复用已打开的标签页" : "新开标签页";
    const load = t.loadStatus === "complete" ? "已加载完成" : `加载状态=${t.loadStatus ?? "unknown"}（元素未出现请用 waitFor）`;
    return `${how} tabId=${t.tabId}，${load}。\n页面: ${t.url}\n标题: ${t.title ?? ""}\n后续动作不传 tabId 即作用于该标签页。`;
  }
  if (cmd === "markdown" && r && typeof r === "object") {
    const m = r as { url?: string; title?: string; markdown?: string; totalChars?: number; rangeStart?: number; rangeEnd?: number; truncated?: boolean };
    const head = `页面: ${m.url ?? ""}\n标题: ${m.title ?? ""}`;
    const body = String(m.markdown ?? "");
    const tail = m.truncated
      ? `\n\n[Showing chars ${m.rangeStart ?? 0}-${m.rangeEnd ?? body.length} of ${m.totalChars ?? body.length} — pass options={offset: ${m.rangeEnd ?? body.length}} to continue]`
      : "";
    return `${head}\n\n${body}${tail}`;
  }
  if (cmd === "snapshot" && r && typeof r === "object") {
    const s = r as any;
    const els = Array.isArray(s.elements) ? s.elements : [];
    const totalBudget = Math.min(50000, Math.max(1000, Number(options?.maxChars) || DEFAULT_SNAPSHOT_CHARS));
    const lines = [
      `页面: ${s.url}`,
      `标题: ${s.title}（可交互元素 ${s.elementCount ?? els.length} 个）`,
    ];
    const bodyRaw = s.bodyText ? String(s.bodyText) : "";
    const reservedForBody = bodyRaw ? Math.min(bodyRaw.length, MIN_BODY_CHARS) : 0;
    const elemBudget = Math.max(400, totalBudget - reservedForBody);
    let usedElemChars = 0;
    let listed = 0;
    for (const e of els) {
      if (listed >= MAX_SNAPSHOT_LINES) break;
      const extra = [
        e.type && `type=${e.type}`,
        e.value != null && `value=${JSON.stringify(e.value)}`,
        e.placeholder && `ph=${JSON.stringify(e.placeholder)}`,
        e.disabled && "disabled",
        e.checked && "checked",
      ].filter(Boolean).join(" ");
      const line = `${e.id} [${e.role}] "${e.name}" ${e.tag}${extra ? ` (${extra})` : ""} css=${e.selector || "?"}`;
      if (listed > 0 && usedElemChars + line.length + 1 > elemBudget) break;
      lines.push(line);
      usedElemChars += line.length + 1;
      listed++;
    }
    const omitted = els.length - listed;
    if (omitted > 0) {
      lines.push(`…还有 ${omitted} 个元素未列出（编号照样可用）；找特定元素用 queryAll 加 css 选择器`);
    }
    if (bodyRaw) {
      const bodyBudget = Math.max(reservedForBody, totalBudget - usedElemChars);
      const cut = bodyRaw.slice(0, bodyBudget);
      const suffix = bodyRaw.length > bodyBudget ? `\n...（已截断，完整正文请用 action=markdown）` : "";
      lines.push(`\n正文:\n${cut}${suffix}`);
    }
    return lines.join("\n");
  }
  try { return JSON.stringify(r, null, 2); } catch { return String(r); }
}

export default function (pi: ExtensionAPI) {
  pi.registerTool(browserCtlTool);
}
