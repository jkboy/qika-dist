#!/usr/bin/env node
// 悬空 skill 引用扫描（跨层审计「悬空」项）：SKILL.md / CLAUDE.md 里点名的 skill，在引用方所在宿主里找不到。
// 与「孤岛」方向相反——孤岛是文件在、没人引用；悬空是引用在、目标不在，模型照着走会去找一个不存在的 skill。
// 起因：2026-11-29 Claude 侧 web-access 让深度调研「交给」一个 Claude Code 里从未有过的 skill，审计只查孤岛，没人发现。
//
// 用法：node ~/.pi/agent/skills/five-layer-governance/scripts/dangling-skill-refs.mjs
//   在项目根运行时顺带扫该项目的 SKILL.md / CLAUDE.md。退出码：0 = 无悬空，1 = 有（逐条列出 文件:行 -> 名字）。
//
// 按宿主分别解析（同一个名字在另一侧存在不算数——Claude Code 不读 ~/.agents/skills，pi 不读 .claude/skills）：
// - Claude 侧可见：~/.claude/skills（含指向别处的符号链接）、~/.claude/plugins 下的 skills/*、
//   当前目录与 ~/.claude.json 记下的每个项目的 .claude/skills
// - pi 侧可见：~/.pi/agent/skills、~/.agents/skills、~/.pi/agent/vendor 下的 skills/*、
//   当前目录与 Qika 项目列表（<dataDir>/app-data.json 的 projects[].path）的 .pi/skills 与 .agents/skills
// 全局 skill 引用某个项目级 skill（如只在几个游戏项目里有的 godot-docs）算存在：它在那些项目里是对的。
// 识别的写法：`→name` / `->name`（name 须带连字符，后面不接 . / 或反引号——那是域名、路径、命令）、
// `**name** skill`、`` `name` skill ``。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const listDirs = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => d.name);
  } catch {
    return [];
  }
};

/** 任意深度下名为 skills 的目录里的子目录名（plugins / vendor 用，深度封顶） */
function nestedSkillNames(dir, out, depth = 0) {
  if (depth > 6) return out;
  for (const n of listDirs(dir)) {
    const p = path.join(dir, n);
    if (n === 'skills') listDirs(p).forEach((s) => out.add(s));
    else nestedSkillNames(p, out, depth + 1);
  }
  return out;
}

const readJsonKeys = (file, pick) => {
  try {
    return pick(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
};

/** CLI 默认的项目清单：Claude 侧取 ~/.claude.json 的 projects 键，pi 侧取 Qika app-data.json 的 projects[].path */
export function defaultProjects(home, dataDir) {
  return {
    claude: readJsonKeys(path.join(home, '.claude.json'), (j) => Object.keys(j.projects ?? {})),
    pi: readJsonKeys(path.join(dataDir, 'app-data.json'), (j) =>
      (Array.isArray(j.projects) ? j.projects : []).map((p) => p?.path).filter((p) => typeof p === 'string'),
    ),
  };
}

const NAME = '([a-z][a-z0-9]*(?:-[a-z0-9]+)*)';
const PATTERN = new RegExp(`(?:→|->)\\s*${NAME}(?![\\w./\`-])|\\*\\*${NAME}\\*\\*\\s*skill\\b|\`${NAME}\`\\s*skill\\b`, 'g');

/** 一行里点名的 skill 名（箭头写法只认带连字符的，单个短词多是普通英文） */
export function refsInLine(line) {
  const out = [];
  for (const m of line.matchAll(PATTERN)) {
    const ref = m[1] ?? m[2] ?? m[3];
    if (m[1] && !ref.includes('-')) continue;
    out.push(ref);
  }
  return out;
}

/** 扫描两侧，返回悬空条目 [{ side, file, line, ref }] */
export function scan({ home, cwd, projects }) {
  const claude = new Set();
  const pi = new Set();
  const add = (set, root) => listDirs(root).forEach((n) => set.add(n));
  add(claude, path.join(home, '.claude', 'skills'));
  nestedSkillNames(path.join(home, '.claude', 'plugins'), claude);
  for (const p of [cwd, ...projects.claude]) add(claude, path.join(p, '.claude', 'skills'));
  add(pi, path.join(home, '.pi', 'agent', 'skills'));
  add(pi, path.join(home, '.agents', 'skills'));
  nestedSkillNames(path.join(home, '.pi', 'agent', 'vendor'), pi);
  for (const p of [cwd, ...projects.pi]) {
    add(pi, path.join(p, '.pi', 'skills'));
    add(pi, path.join(p, '.agents', 'skills'));
  }

  const targets = [
    ['claude', path.join(home, '.claude', 'CLAUDE.md')],
    ['claude', path.join(cwd, 'CLAUDE.md')],
    ...listDirs(path.join(home, '.claude', 'skills')).map((n) => ['claude', path.join(home, '.claude', 'skills', n, 'SKILL.md')]),
    ...listDirs(path.join(cwd, '.claude', 'skills')).map((n) => ['claude', path.join(cwd, '.claude', 'skills', n, 'SKILL.md')]),
    ...listDirs(path.join(home, '.pi', 'agent', 'skills')).map((n) => ['pi', path.join(home, '.pi', 'agent', 'skills', n, 'SKILL.md')]),
    ...listDirs(path.join(cwd, '.pi', 'skills')).map((n) => ['pi', path.join(cwd, '.pi', 'skills', n, 'SKILL.md')]),
  ];
  const seen = new Set();
  const hits = [];
  for (const [side, file] of targets) {
    const key = `${side}:${path.resolve(file)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const visible = side === 'claude' ? claude : pi;
    text.split(/\r?\n/).forEach((line, i) => {
      for (const ref of refsInLine(line)) if (!visible.has(ref)) hits.push({ side, file, line: i + 1, ref });
    });
  }
  return { hits, visible: { claude: claude.size, pi: pi.size } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = os.homedir();
  const dataDir = process.env.PI_WEB_DATA_DIR || path.join(home, '.pi-web');
  const { hits, visible } = scan({ home, cwd: process.cwd(), projects: defaultProjects(home, dataDir) });
  for (const h of hits) console.log(`[${h.side}] ${path.relative(home, h.file).replaceAll('\\', '/')}:${h.line} -> ${h.ref}`);
  const tail = `（可见 skill 名：Claude 侧 ${visible.claude} 个，pi 侧 ${visible.pi} 个）`;
  console.log(hits.length ? `悬空 ${hits.length} 处${tail}` : `无悬空${tail}`);
  process.exit(hits.length ? 1 : 0);
}
