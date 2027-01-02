#!/usr/bin/env node
// 可执行退出条件：扫描五层 KNOWLEDGE / EXPERIENCE 条目里的 exit_check / exit_expect，默认只执行全局检查，
// 报「退出条件已满足」的条目——把「满足了也没人执行」变成一条命令的输出（2026-09-28 五层审计 M2）。
//
// 条目写法（两种都认，同一文件取第一次出现）：
//   ① frontmatter：
//        exit_check: rg -c "getShellPath" "$APPDATA/npm/node_modules/pi-web/server/index.js"
//        exit_expect: ^[1-9]
//   ② 正文单独一行（EXPERIENCE 条目没有 frontmatter 时）：
//        - exit_check: `<命令>`
//        - exit_expect: `<正则>`
//   exit_check  一条 shell 命令（bash -c 执行；bash 取 settings.json 的 shellPath）。
//   exit_expect JS 正则（多行模式），匹配命令 stdout 即「已满足」。缺省 = 命令退出码 0 即满足。
//
// 只读约定：exit_check 只能是查询命令（rg/grep/cat/git log/node -p/版本号比对…），不得改文件、
// 发网络写请求、起进程常驻。本脚本不是沙箱。全局目录由调用者指定，只能指向自己的配置。
// 项目登记、--root、项目信任都不授权执行。项目命令及其调用的脚本须由用户逐次审阅。
//
// 扫描范围：<agentDir>/{knowledge,experience}/*.md（跳过 index.md / INDEX.md / README.md / templates/ /
// deprecated/）+ Qika 项目列表（<dataDir>/app-data.json 的 projects[].path）下 .pi/{knowledge,experience}/*.md
// + Claude Code 侧全局两库 <claudeDir>/{knowledge,experience}/**/*.md（递归：那边的条目按「坑的形态」放在分类
// 子目录里，带触发条件的复核项在 experience/review-items/；跳过 templates/ deprecated/ archive/ assets/ 与点目录）。
// Claude 侧 2026-11-14 加入：那边的退出条件与复核项此前全是散文，没有任何程序读（两条「日期 ≥ 11-05」的复核项
// 过期 9 天无人处理），而发版清单是两侧唯一由程序保证会跑的召回点。目录不存在即跳过（没装 Claude Code 的机器）。
// cwd：全局库 = agentDir；项目库 = 项目根；Claude 库 = claudeDir。单条超时 20s，串行执行。
//
// 用法：node exit-check.mjs [--json] [--agent-dir <dir>] [--claude-dir <dir>] [--data-dir <dir>] [--root <项目根>]...
//   --root 可重复，追加项目根（与 app-data 的项目列表合并）；测试用 --data-dir 指向空目录即只扫 --root，
//   --claude-dir 指向不存在的目录即不扫 Claude 侧（缺省 CLAUDE_CONFIG_DIR 或 ~/.claude）。
//   --run-project-check <指纹> 仅运行用户本次明确批准的一项；沿用扫描时的目录参数。
//   指纹校验真实来源与条目，不是授权凭据，也不覆盖命令引用的其他文件。没有持久授权。
// 默认退出 0；--fail-on-met 时有「已满足」退出 1；参数错误或指纹没有唯一匹配退出 2，不执行。
// 召回：pi-web README「发版」章节发版后一步；five-layer-governance 审计。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs as parseCli } from 'node:util';

const TIMEOUT_MS = 20_000;
const SKIP_FILES = new Set(['index.md', 'INDEX.md', 'README.md']);
const SKIP_DIRS = new Set(['templates', 'deprecated', 'archive', 'assets', 'node_modules']);

export function parseArgs(argv) {
  // 选择单项的参数写错时不能退回默认全量检查。
  const { values } = parseCli({ args: argv, options: {
    json: { type: 'boolean', default: false },
    'fail-on-met': { type: 'boolean', default: false },
    'agent-dir': { type: 'string' },
    'claude-dir': { type: 'string' },
    'data-dir': { type: 'string' },
    root: { type: 'string', multiple: true, default: [] },
    'run-project-check': { type: 'string', multiple: true },
  } });
  const selected = values['run-project-check'];
  if (selected && (selected.length !== 1 || !/^[a-f0-9]{64}$/.test(selected[0]))) {
    throw new Error('请仅指定一个完整的项目检查指纹');
  }
  return {
    json: values.json, failOnMet: values['fail-on-met'], roots: values.root, fingerprint: selected?.[0],
    agentDir: values['agent-dir'] ?? (process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent')),
    claudeDir: values['claude-dir'] ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')),
    dataDir: values['data-dir'] ?? (process.env.PI_WEB_DATA_DIR || path.join(os.homedir(), '.pi-web')),
  };
}

const unquote = (v) => {
  let s = v.trim();
  if ((s.startsWith('`') && s.endsWith('`')) || (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  return s.trim();
};

/** 取 exit_check / exit_expect；无 exit_check 返回 null */
export function parseExitFields(text) {
  const out = {};
  const lines = text.split(/\r?\n/);
  let i = 0;
  if (lines[0]?.trim() === '---') {
    for (i = 1; i < lines.length && lines[i].trim() !== '---'; i++) {
      const m = /^(exit_check|exit_expect)\s*:\s*(.+)$/.exec(lines[i]);
      if (m && out[m[1]] === undefined) out[m[1]] = unquote(m[2]);
    }
  }
  for (const line of lines) {
    const m = /^\s*(?:[-*]\s+)?`?(exit_check|exit_expect)`?\s*[:：]\s*(.+)$/.exec(line);
    if (m && out[m[1]] === undefined) out[m[1]] = unquote(m[2]);
  }
  return out.exit_check ? { check: out.exit_check, expect: out.exit_expect ?? null } : null;
}

export function projectRoots(dataDir, extra = []) {
  const roots = [];
  try {
    const app = JSON.parse(fs.readFileSync(path.join(dataDir, 'app-data.json'), 'utf8'));
    for (const p of Array.isArray(app.projects) ? app.projects : []) if (p && typeof p.path === 'string') roots.push(p.path);
  } catch {
    // 没有 Qika 数据目录：只扫全局 + --root
  }
  const seen = new Set();
  return [...roots, ...extra].filter((r) => {
    const k = path.resolve(r).toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** 一个库目录下的条目文件；recursive 时进子目录（跳过 SKIP_DIRS 与点目录） */
function listEntryFiles(dir, recursive) {
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of names) {
    if (e.isFile()) {
      if (e.name.endsWith('.md') && !SKIP_FILES.has(e.name)) out.push(path.join(dir, e.name));
    } else if (recursive && e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) {
      out.push(...listEntryFiles(path.join(dir, e.name), true));
    }
  }
  return out;
}

/** 来源由收集入口确定，不能从项目路径拼出的 lib 标签或 Markdown 推断。 */
export function collectEntries(agentDir, roots, claudeDir = null) {
  const out = [];
  function add(source, cwd) {
    const dir = source === 'project' ? path.join(cwd, '.pi') : cwd;
    for (const layer of ['knowledge', 'experience']) {
      const lib = `${source === 'project' ? cwd : source}:${layer}`;
      for (const file of listEntryFiles(path.join(dir, layer), source === 'claude')) {
        out.push({ file, lib, cwd, source });
      }
    }
  }
  if (agentDir) add('global', agentDir);
  for (const r of roots) add('project', r);
  if (claudeDir) add('claude', claudeDir);
  return out;
}

function readCheck(entry) {
  const project = entry.source === 'project';
  let file, cwd, bytes;
  try {
    file = project ? fs.realpathSync.native(entry.file) : entry.file;
    cwd = project ? fs.realpathSync.native(entry.cwd) : entry.cwd;
    bytes = fs.readFileSync(file);
  } catch {
    return null;
  }
  const fields = parseExitFields(bytes.toString('utf8'));
  if (!fields) return null;
  if (!project) return { ...entry, fields };
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([cwd, file, path.relative(entry.cwd, entry.file), fields.check, fields.expect]))
    .update(bytes).digest('hex');
  return { ...entry, fields, cwd, realFile: file, fingerprint };
}

export function shellPath(agentDir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
    if (typeof s.shellPath === 'string' && s.shellPath) return s.shellPath;
  } catch {
    // 无 settings：按平台找可用 bash
  }
  if (process.platform === 'win32') {
    // Windows 的 PATH 里 `bash` 常命中 System32\bash.exe 或 WindowsApps\bash.exe（未初始化/损坏的 WSL stub），
    // 没有 settings.json shellPath 时优先按 PATH 里的非 WSL bash、git.exe 兄弟目录与常见安装路径找 Git Bash
    const candidates = [
      process.env.GIT_BASH,
      process.env.CLAUDE_CODE_GIT_BASH_PATH,
    ].filter(Boolean);
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      const lower = dir.toLowerCase();
      if (!lower.includes('\\system32') && !lower.includes('\\windowsapps')) {
        candidates.push(path.join(dir, 'bash.exe'));
      }
      if (fs.existsSync(path.join(dir, 'git.exe'))) {
        candidates.push(
          path.join(dir, '..', 'bin', 'bash.exe'),
          path.join(dir, '..', 'usr', 'bin', 'bash.exe'),
        );
      }
    }
    candidates.push(
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    );
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe'));
    }
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
  }
  return 'bash';
}

/** 项目项在编译正则、启动 shell 之前拦下。 */
export function runCheck(entry, fields, shell, approvedFingerprint) {
  if (entry.source === 'project' && (!approvedFingerprint || approvedFingerprint !== entry.fingerprint)) {
    return { status: 'pending_approval', detail: '未经用户批准，未执行' };
  }
  let re = null;
  if (fields.expect !== null) {
    try {
      re = new RegExp(fields.expect, 'm');
    } catch (err) {
      return { status: 'error', detail: `exit_expect 不是合法正则：${err.message}` };
    }
  }
  const r = spawnSync(shell, ['-c', fields.check], { cwd: entry.cwd, encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true });
  if (r.error) return { status: 'error', detail: r.error.code === 'ETIMEDOUT' ? `超时 ${TIMEOUT_MS / 1000}s` : r.error.message };
  const stdout = (r.stdout ?? '').trim();
  const met = re ? re.test(stdout) : r.status === 0;
  // 已满足时打印真正命中的行：命令常输出多行，只给第一行会让人照着不相干的一行去处理
  const lines = stdout.split('\n').map((l) => l.trim());
  const hits = met && re ? lines.filter((l) => re.test(l)) : [];
  const shown = (hits.length ? hits.slice(0, 3) : lines.slice(0, 1)).map((l) => l.slice(0, 120)).join(' ⏎ ');
  return { status: met ? 'met' : 'unmet', detail: `exit ${r.status}${shown ? `，stdout: ${shown}` : ''}` };
}

export function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`参数错误（单项执行需指定一个指纹）：${err.message}`);
    return 2;
  }
  const target = args.fingerprint;
  const roots = projectRoots(args.dataDir, args.roots);
  const entries = collectEntries(target ? null : args.agentDir, roots, target ? null : args.claudeDir);
  let checks;
  if (target) {
    // 先确认唯一匹配，再重读，运行与复核指纹完全相同的命令快照。
    const matches = entries.filter(e => readCheck(e)?.fingerprint === target);
    const selected = matches.length === 1 ? readCheck(matches[0]) : null;
    if (selected?.fingerprint !== target) {
      console.error('项目检查指纹未唯一匹配或条目已变化，未执行。请重新扫描并确认。');
      return 2;
    }
    checks = [selected];
  } else {
    checks = entries.map(readCheck).filter(Boolean);
  }
  const shell = shellPath(args.agentDir);
  const results = checks.map(entry => {
    const { file, lib, fields, cwd, realFile, fingerprint } = entry;
    const result = runCheck(entry, fields, shell, target);
    return { file, lib, ...fields, ...(fingerprint && { cwd, realFile, fingerprint }), ...result };
  });
  const count = (s) => results.filter((r) => r.status === s).length;
  const summary = {
    scanned: entries.length, withExitCheck: results.length,
    met: count('met'), unmet: count('unmet'), error: count('error'), pending_approval: count('pending_approval'),
  };
  if (args.json) {
    process.stdout.write(JSON.stringify({ summary, results }, null, 2) + '\n');
  } else {
    const label = { met: '退出条件已满足', error: '执行失败', pending_approval: '待批准（未执行）', unmet: '未满足' };
    for (const [s, name] of Object.entries(label)) {
      for (const r of results.filter((x) => x.status === s)) {
        if (s === 'pending_approval') {
          console.log(`${name}：${JSON.stringify(r.realFile)}\n` +
            `    项目根：${JSON.stringify(r.cwd)}\n    命令：${JSON.stringify(r.check)}\n` +
            `    判断条件：${r.expect === null ? '退出码为 0' : JSON.stringify(r.expect)}\n    指纹：${r.fingerprint}`);
        } else {
          console.log(`${name}：${r.file}\n    ${r.detail}`);
        }
      }
    }
    const scope = target ? '仅检查指定的项目条目' : `扫描 ${summary.scanned} 个条目，${summary.withExitCheck} 个写了 exit_check`;
    console.log(`${scope}：已满足 ${summary.met} · 未满足 ${summary.unmet} · 执行失败 ${summary.error} · 待批准 ${summary.pending_approval}`);
    if (target && summary.met) console.log('仅批准了本次检查，条目中的后续动作未获授权。');
    if (!target && summary.met) console.log('已满足的按条目自带的退出动作处理（删除/退休/改写），并在对应库的 git 里提交。');
  }
  return args.failOnMet && summary.met > 0 ? 1 : 0;
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) process.exitCode = main(process.argv.slice(2));
