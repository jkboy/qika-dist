import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type KnowledgePage, parseKnowledgeIndex } from "./index-format.ts";

/**
 * knowledge-pointer —— KNOWLEDGE 层指针推送 + 埋点。
 *
 * 防止的已观察失败：KNOWLEDGE 层进入工作流全靠模型自觉读 index，而"模型不会
 * 主动查索引"已被 experience-retrieve 的埋点数据反复证实（claude 侧 hits.log
 * 715 条中主动 READ 仅 26 条）。经验层有 hook 推送兜底，知识层此前裸奔。
 *
 * 机制（刻意比 experience-retrieve 轻）：
 * - before_agent_start：用户 prompt 对 knowledge/index.md 的「触发词」列匹配，
 *   命中 → 注入指针行（路径 + 摘要），**不注全文**——读不读由模型判断，
 *   单次成本约百 token，注错的代价远低于经验库全文注入。
 * - 单触发词即命中。代价换约束：触发词列只收领域专名（compaction、rate limit、
 *   exit 49 这类），宽词（"文档""训练"）勿入——卫生规则写在 index.md 表头上方。
 * - 每会话每页面只注一次（session_start 清零）；主库始终可用，项目库仅在受信时读取。
 * - 埋点：knowledge/hits.log 的 POINTER 行；模型随后 Read 知识文件的 READ 行
 *   由 tool_result 钩子记录（`/knowledge/` 下的 .md + 索引登记在库外的页，extra 带 lib=）。
 *   只归因同会话、同路径、推送之后成功的读取。失败和未知分开记录。
 * - 校准参数：PI_KN_MAX_POINTERS（每次 prompt 最多指针数，默认 3）；准入卡见 README。
 * - 铁律同 experience-retrieve：handler 全程自兜底，绝不因自身异常影响会话。
 */

const extensionDir = dirname(fileURLToPath(import.meta.url));
const agentDir = resolve(extensionDir, "..", "..");
/** 主知识库目录：默认从扩展位置反推；PI_KN_DIR 可覆盖（测试 fixture 用） */
const PI_KN_DIR = process.env.PI_KN_DIR
	? resolve(process.env.PI_KN_DIR)
	: resolve(agentDir, "knowledge");
const HITS_LOG = resolve(PI_KN_DIR, "hits.log");

function envInt(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 每次 prompt 最多注入的指针数（校准参数，PI_KN_MAX_POINTERS 可配；与 experience-retrieve 的 PI_EXP_* 同约定） */
const MAX_POINTERS = envInt("PI_KN_MAX_POINTERS", 3);
// 索引解析口径在 index-format.ts（doctor 与测试共用同一份）；这里 re-export 保持既有 import 面不变
export { type KnowledgePage, parseKnowledgeIndex, PUSHABLE_STATUS } from "./index-format.ts";

/** ASCII 触发词按词边界匹配（防 pi 命中 npm/pip）；含 CJK 的去空白后子串匹配 */
export function keywordMatches(kw: string, textLower: string, textNoSpace: string): boolean {
	const k = kw.toLowerCase();
	if (/[^\x00-\x7f]/.test(k)) return textNoSpace.includes(k.replace(/\s+/g, ""));
	const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(textLower);
}

export function matchPages(
	pages: KnowledgePage[],
	promptLower: string,
	promptNoSpace: string,
	excluded: ReadonlySet<string>,
): { page: KnowledgePage; matched: string[] }[] {
	const hits: { page: KnowledgePage; matched: string[] }[] = [];
	for (const page of pages) {
		if (excluded.has(page.file)) continue;
		const matched = page.keywords.filter((k) => keywordMatches(k, promptLower, promptNoSpace));
		if (matched.length > 0) hits.push({ page, matched });
	}
	return hits;
}

function logHit(kind: string, file: string, extra: string, sid = ""): void {
	// 评测态（skill-trigger-eval 等 pi -p --no-session 批跑）只静音埋点，指针注入行为不变
	// （与 Claude 侧 knowledge-pointer.py 同约定；2026-09-23 实证：6 行无 sid POINTER 全来自评测批跑）
	if (process.env.FIVE_LAYER_EVAL) return;
	try {
		const d = new Date();
		const p = (x: number) => String(x).padStart(2, "0");
		const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
		if (/[\t\r\n]/.test(file + extra + sid)) return;
		appendFileSync(HITS_LOG, `${ts}\t${kind}\t${file}\t${extra}\tv=2\tsid=${sid}\n`, "utf8");
	} catch {
		// 埋点失败不影响主流程
	}
}

/** 会话标识:session 文件名去扩展名;拿不到时空串(统计脚本会跳过其配对) */
function sessionId(ctx: unknown): string {
	try {
		const f = (ctx as { sessionManager?: { getSessionFile?: () => string } })?.sessionManager?.getSessionFile?.();
		return f ? basename(f).replace(/\.[^.]+$/, "") : "";
	} catch {
		return "";
	}
}

const normPath = (p: string) => p.replace(/\\/g, "/").toLowerCase();

/**
 * 索引登记的全部页面路径（表格链接 / 反引号路径 / 列表式 `- \`文档/x.md\``），不论能否推送——READ 埋点用。
 * 项目库的登记路径可能相对项目根（如 `文档/*.md`、`.pi/knowledge/*.md`），故两个基准都收。
 */
export function registeredPaths(text: string, indexDir: string, projectRoot?: string): string[] {
	const out = new Set<string>();
	const bases = projectRoot ? [indexDir, projectRoot] : [indexDir];
	for (const line of text.split("\n")) {
		const s = line.trim();
		if (!s.startsWith("|") && !/^[-*]\s/.test(s)) continue;
		for (const m of s.matchAll(/\]\(([^)\s]+\.md)\)|`([^`\s]+\.md)`/g)) {
			const rel = m[1] ?? m[2];
			for (const base of bases) out.add(normPath(resolve(base, rel)));
		}
	}
	return [...out];
}

const registeredCache = new Map<string, { mtimeMs: number; paths: Set<string> }>();

/** read 目标所属知识库目录（规范化小写）：落在某 `/knowledge/` 目录下，或是主库/cwd 项目库索引登记的页；否则空串 */
export function readTargetLib(input: unknown, cwd: string | undefined, allowProject = false): string {
	const p = (input as { path?: unknown } | null)?.path;
	if (typeof p !== "string" || !p) return "";
	const abs = normPath(isAbsolute(p) || !cwd ? p : resolve(cwd, p));
	if (!abs.endsWith(".md")) return "";
	const k = abs.lastIndexOf("/knowledge/");
	if (k >= 0) return abs.slice(0, k + "/knowledge".length);
	const libs: { dir: string; root?: string }[] = [{ dir: PI_KN_DIR }];
	if (cwd && allowProject) libs.push({ dir: resolve(cwd, ".pi", "knowledge"), root: cwd });
	for (const lib of libs) {
		const indexFile = resolve(lib.dir, "index.md");
		try {
			const mtimeMs = statSync(indexFile).mtimeMs;
			let hit = registeredCache.get(indexFile);
			if (!hit || hit.mtimeMs !== mtimeMs) {
				hit = { mtimeMs, paths: new Set(registeredPaths(readFileSync(indexFile, "utf8"), lib.dir, lib.root)) };
				registeredCache.set(indexFile, hit);
			}
			if (hit.paths.has(abs)) return normPath(lib.dir);
		} catch {
			// 无索引：跳过该库
		}
	}
	return "";
}

function loadPages(cwd: string | undefined) {
	const pages: KnowledgePage[] = [];
	const mainIndex = resolve(PI_KN_DIR, "index.md");
	if (existsSync(mainIndex)) {
		pages.push(...parseKnowledgeIndex(readFileSync(mainIndex, "utf8"), PI_KN_DIR));
	}
	// 来源看索引，不看页面路径：项目也可以登记库外页。主库行始终排在项目行之前。
	const globalPages = new Set(pages);
	if (cwd) {
		const projDir = resolve(cwd, ".pi", "knowledge");
		const projIndex = resolve(projDir, "index.md");
		try {
			if (projDir !== PI_KN_DIR && existsSync(projIndex)) {
				pages.push(...parseKnowledgeIndex(readFileSync(projIndex, "utf8"), projDir));
			}
		} catch {
			// 项目索引不可读时，仍推送全局知识。
		}
	}
	return { pages, globalPages };
}

type PointerSource = { version: 1; projectCwd: string | null; globalFiles: string[]; projectFiles: string[] };
const HEADER = "【知识库指针】本次请求命中以下知识页（仅指针，未注正文）。若与任务相关，动手前先 read 对应文件：\n";

function pointerSource(value: unknown): PointerSource | undefined {
	const source = value as PointerSource | undefined;
	if (source?.version !== 1 || !Array.isArray(source.globalFiles) || !Array.isArray(source.projectFiles)) return;
	if (source.projectFiles.length ? typeof source.projectCwd !== "string" : source.projectCwd !== null) return;
	return source;
}

function trustedCwd(ctx: ExtensionContext): string | undefined {
	try {
		return ctx?.cwd && isAbsolute(ctx.cwd) && ctx.isProjectTrusted?.() === true ? ctx.cwd : undefined;
	} catch {
		return undefined;
	}
}

export default function knowledgePointer(pi: ExtensionAPI) {
	/** 本会话已注过指针的页面 */
	const pointed = new Set<string>();

	// 无门控资源的项目默认受信。会话中途出现知识目录，须重建后再按新决定读取。
	let boundCwd: string | undefined;
	const canReadProject = (ctx: ExtensionContext) => boundCwd !== undefined && trustedCwd(ctx) === boundCwd;
	pi.on("session_start", (_event, ctx) => {
		pointed.clear();
		boundCwd = undefined;
		const cwd = trustedCwd(ctx);
		try {
			if (cwd && statSync(resolve(cwd, ".pi", "knowledge")).isDirectory()) boundCwd = cwd;
		} catch {
			// 目录缺失或不可访问时仅保留全局库。
		}
		// 挂起重建也会触发 session_start。仅从当前分支恢复去重，不读取项目索引。
		try {
			for (const entry of ctx?.sessionManager?.getBranch?.() ?? []) {
				if (entry.type !== "custom_message" || entry.customType !== "knowledge-pointer") continue;
				const source = pointerSource(entry.details);
				if (!source) continue;
				for (const file of source.globalFiles) pointed.add(file);
				if (boundCwd && source.projectCwd === boundCwd) {
					for (const file of source.projectFiles) pointed.add(file);
				}
			}
		} catch {
			// 历史不可用不影响当前信任决定。
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		try {
			const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
			// 维护知识库自身的输入不做匹配，防自触发
			if (!prompt || prompt.replace(/\\/g, "/").includes("/knowledge")) return undefined;
			const { pages, globalPages } = loadPages(canReadProject(ctx) ? boundCwd : undefined);
			if (pages.length === 0) return undefined;
			const lower = prompt.toLowerCase();
			const noSpace = lower.replace(/\s+/g, "");
			const sid = sessionId(ctx);

			const lines: string[] = [];
			const details: PointerSource = { version: 1, projectCwd: null, globalFiles: [], projectFiles: [] };
			for (const { page, matched } of matchPages(pages, lower, noSpace, pointed)) {
				if (lines.length >= MAX_POINTERS) break;
				if (pointed.has(page.file)) continue;
				if (globalPages.has(page)) details.globalFiles.push(page.file);
				else if (boundCwd) {
					details.projectCwd = boundCwd;
					details.projectFiles.push(page.file);
				}
				pointed.add(page.file);
				const rel = page.file.replace(/\\/g, "/");
				logHit("POINTER", rel, `kw=${matched.join(",")}`, sid);
				lines.push(`- ${rel} — ${page.summary} [kw: ${matched.join(",")}]`);
			}
			if (lines.length === 0) return undefined;

			return {
				message: {
					customType: "knowledge-pointer",
					content: HEADER + lines.join("\n"),
					details,
					display: false,
				},
			};
		} catch {
			return undefined; // 绝不因自身异常影响会话启动
		}
	});

	// SDK 会回放历史指针。只过滤每次模型请求的副本，不改会话文件或其他消息。
	pi.on("context", (event, ctx) => {
		const cwd = canReadProject(ctx) ? boundCwd : undefined;
		const messages: typeof event.messages = [];
		let changed = false;
		for (const msg of event.messages) {
			if (msg.role !== "custom" || msg.customType !== "knowledge-pointer") {
				messages.push(msg);
				continue;
			}
			const source = pointerSource(msg.details);
			if (source && typeof msg.content === "string" && msg.content.startsWith(HEADER)) {
				const { projectCwd, globalFiles, projectFiles } = source;
				const lines = msg.content.slice(HEADER.length).split("\n");
				if (lines.length !== globalFiles.length + projectFiles.length) {
					changed = true;
					continue;
				}
				if (projectCwd === null || projectCwd === cwd) {
					messages.push(msg);
					continue;
				}
				if (globalFiles.length) {
					const content = HEADER + lines.slice(0, globalFiles.length).join("\n");
					messages.push({ ...msg, content, details: { ...source, projectCwd: null, projectFiles: [] } });
				}
			}
			changed = true; // 无可靠来源的旧指针不回放。
		}
		return changed ? { messages } : undefined;
	});

	// 模型主动读知识文件 → READ 埋点（与 POINTER 同库，可算指针→阅读转化率）。
	// 认两类：`/knowledge/` 目录下的 .md，以及索引登记在库外的页（2026-09-28 审计 M3：某项目库 15 条里 13 条指向
	// `文档/*.md`，10 个会话读了 30+ 次却零埋点，「READ≥2」的复审触发条件结构上永不可达）。
	// extra 带 lib=<库目录>：相对路径与库外页也能归到库（stats 可解析性表按它计主动 READ）。
	pi.on("tool_result", (event, ctx) => {
		try {
			if (event.toolName !== "read") return undefined;
			const path = (event.input as { path?: unknown })?.path;
			if (typeof path !== "string" || !/\.md$/i.test(path)) return undefined;
			const full = isAbsolute(path) ? resolve(path) : ctx?.cwd ? resolve(ctx.cwd, path) : "";
			const lib = readTargetLib(event.input, ctx?.cwd, canReadProject(ctx));
			if (lib || /[\\/]knowledge[\\/]/i.test(path)) {
				const kind = !full ? "READ_UNKNOWN" : event.isError === false ? "READ" : event.isError === true ? "READ_FAILED" : "READ_UNKNOWN";
				logHit(kind, (full || path).replace(/\\/g, "/"), lib ? `manual-read lib=${lib}` : "manual-read", sessionId(ctx));
			}
		} catch {
			// 埋点失败无影响
		}
		return undefined;
	});
}
