#!/usr/bin/env node
/**
 * 本地受影响选测 + 受控并行入口（任务 012；结论来源：008 报告 §5.6.3）。
 *
 * 定位与边界：
 *  - 只服务**本地开发/验收**，不改 CI、不改运行时、不改变任何既有测试语义；
 *  - 选测是**保守超集**：git diff + 测试文件的静态 import/require/路径字面量映射
 *    （ts-src↔src、client-src↔client 视为同一逻辑单元）+ 独立文件名兜底 + 固定 smoke；
 *    静态分析与 smoke 兜底**不是全覆盖**，漏网风险由 smoke 与「未知改动回退全量」兜底；
 *  - 合并前 / CI 仍跑全量（`npm test` / `npm run test:parallel`），不要用选测替代全量门禁；
 *  - 零第三方依赖，只用 Node 内置模块。
 *
 * 用法：
 *   node scripts/test-affected.mjs [--base <ref>] [--files <a,b,...>] [--list]
 *                                  [--full] [--smoke] [--jobs <n>] [--timeout <ms>]
 * 说明：
 *   --base <ref>     基准（默认 origin/main → main，均不存在时回退全量并在摘要注明）
 *   --files <a,b>    直接指定变更集（可重复；跳过 git，调试/单测用；不能为空值）
 *   --list           只打印摘要与选中的测试文件（每行一个），不执行
 *   --full           直接全量（仍走本脚本，默认 4 路；显式 --base 仍校验）
 *   --smoke          只跑固定 smoke 清单（调试用）
 *   --jobs <n>       --test-concurrency，默认 4
 *   --timeout <ms>   --test-timeout，默认 120000
 *
 * 健壮性约定（026）：
 *   - 取值参数缺失、空串或以 `-` 开头（吞下一个 flag）一律报错 exit 2；
 *   - 显式 --base（含 --full --base）不存在时报错 exit 2；
 *   - 默认基准缺失或 git diff / ls-files 查询失败时回退全量（summary + stderr 写明原因），
 *     绝不带着残缺变更集跑 affected；
 *   - git diff 使用 --no-renames，重命名的新旧路径都会进入变更集；
 *   - 静态导入扫描支持转义引号、无长度截断、分段路径拼接，动态插值/拼接按目录或文件名保守超集匹配，
 *     无法界定范围的动态导入回退全量，读盘路径不明确时包含该测试。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_JOBS = 4;
export const DEFAULT_TIMEOUT = 120000;

/** 固定 smoke：覆盖面板 / 配置 / 路由 / 打包 / 文档五条主链路，4 路并行实测约 53s。 */
export const DEFAULT_SMOKE = Object.freeze([
  'test/client-render.test.js',
  'test/config.test.js',
  'test/config-compat.test.js',
  'test/config-toggle.test.js',
  'test/routes.test.js',
  'test/sandbox.test.js',
  'test/sandbox-dsh.test.js',
  'test/b27-docs-audit.test.js',
  'test/ext-docs.test.js',
]);

/** 文档审计测试：docs/README 类改动只选这些 + smoke，不回退全量。 */
export const DOC_AUDIT_TESTS = Object.freeze([
  'test/b27-docs-audit.test.js',
  'test/ext-docs.test.js',
]);

/**
 * 通用文件名黑名单：basename 兜底只认「独立文件名字面量」，
 * 且这些过于通用的名字不参与兜底（避免明显无关的测试被大面积误选）。
 * 显式路径引用（`../src/x.js` / `src/x.js` / `ts-src/x.ts`）不受黑名单影响。
 */
export const GENERIC_BASENAMES = Object.freeze(new Set([
  'index.js', 'index.ts',
  'main.js', 'main.ts',
  'types.js', 'types.ts',
  'utils.js', 'utils.ts',
  'common.js', 'common.ts',
  'constants.js', 'constants.ts',
  'helpers.js', 'helpers.ts',
]));

/** 规范化仓库相对路径：去控制字符（含换行，保证摘要单行）、反斜杠转正斜杠、去前导 `./`。 */
export function normalizeRel(file) {
  return String(file ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\.\//, '');
}

/** 变更集去重 + 排序（稳定、可复现）。 */
export function normalizeChangedFiles(files) {
  const out = new Set();
  for (const f of files || []) {
    const n = normalizeRel(f);
    if (n) out.add(n);
  }
  return [...out].sort();
}

/** 逗号分隔的 --files 值拆成数组（去空白、去空项）。 */
export function splitFiles(value) {
  return String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

function nonFlagValue(raw, flag) {
  const s = String(raw ?? '');
  const t = s.trim();
  if (!t) throw new Error(`${flag} 参数值不能为空`);
  if (t.startsWith('-')) throw new Error(`${flag} 的参数值不能是另一个参数（以 - 开头）：${t}`);
  return t;
}

function parsePositiveInt(raw, flag) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s) || Number(s) <= 0) throw new Error(`${flag} 需要正整数，收到：${raw}`);
  return Number(s);
}

const VALUE_FLAGS = new Set(['--base', '--files', '--jobs', '--timeout']);
const BOOL_FLAGS = new Set(['--list', '--full', '--smoke']);

/** 把 --flag=value 规范展开为 ['--flag', value]，供统一取值校验处理。 */
function expandEqualsArgs(argv) {
  const out = [];
  for (const item of argv) {
    const a = String(item);
    const eq = a.indexOf('=');
    if (eq > 0 && VALUE_FLAGS.has(a.slice(0, eq))) out.push(a.slice(0, eq), a.slice(eq + 1));
    else out.push(a);
  }
  return out;
}

function applyArgToken(out, argv, i) {
  const a = argv[i];
  if (a === '--') return i;
  if (BOOL_FLAGS.has(a)) { out[a.slice(2)] = true; return i; }
  if (a === '--help' || a === '-h') { out.help = true; return i; }
  if (!VALUE_FLAGS.has(a)) throw new Error(`未知参数：${a}（--help 查看用法）`);
  if (i + 1 >= argv.length) throw new Error(`${a} 缺少参数值`);
  applyValueFlag(out, a, nonFlagValue(argv[i + 1], a));
  return i + 1;
}

/** 解析命令行参数（纯函数；未知参数/非法值抛错）。 */
export function parseArgs(rawArgv = []) {
  const argv = expandEqualsArgs(rawArgv.map(String));
  const out = {
    base: null, files: [], filesProvided: false,
    list: false, full: false, smoke: false,
    jobs: DEFAULT_JOBS, timeout: DEFAULT_TIMEOUT, help: false,
  };
  for (let i = 0; i < argv.length; i++) i = applyArgToken(out, argv, i);
  out.files = normalizeChangedFiles(out.files);
  return out;
}

function applyValueFlag(out, flag, v) {
  if (flag === '--base') out.base = v;
  else if (flag === '--jobs') out.jobs = parsePositiveInt(v, flag);
  else if (flag === '--timeout') out.timeout = parsePositiveInt(v, flag);
  else if (flag === '--files') {
    const parts = splitFiles(v);
    if (!parts.length) throw new Error('--files 不能为空（需要至少一个文件路径）');
    out.filesProvided = true;
    out.files.push(...parts);
  }
}

/**
 * 变更文件分类：
 *  - test：`test/**\/*.test.js` 自身；
 *  - source：`ts-src/*.ts`、`src/*.js`、`client-src/*.ts`、`client/*.js`；
 *  - doc：README.md / CONTRIBUTING.md / THIRD-PARTY-NOTICES.md / LICENSE / docs/**；
 *  - unknown：其余一律回退全量（scripts/**、package.json、tsconfig*、.github/**、
 *    cordis.patch.yml、personas/**、test 下非测试辅助文件、未知入口等）。
 */
export function classifyChange(file) {
  const f = normalizeRel(file);
  if (!f) return 'unknown';
  if (/^test\/.*\.test\.js$/.test(f)) return 'test';
  if (/^test\//.test(f)) return 'unknown';
  if (/^ts-src\/.+\.ts$/.test(f)) return 'source';
  if (/^src\/.+\.js$/.test(f)) return 'source';
  if (/^client-src\/.+\.ts$/.test(f)) return 'source';
  if (/^client\/.+\.js$/.test(f)) return 'source';
  if (f === 'README.md' || f === 'CONTRIBUTING.md' || f === 'THIRD-PARTY-NOTICES.md' || f === 'LICENSE') return 'doc';
  if (/^docs\//.test(f)) return 'doc';
  return 'unknown';
}

/**
 * 逻辑单元：`ts-src/x.ts` ↔ `src/x.js`、`client-src/x.ts` ↔ `client/x.js` 视为同一单元。
 * `.d.ts` 只有自身、不映射到不存在的 .js 产物。
 * 非 source 文件返回 null。
 */
export function logicalUnit(file) {
  const f = normalizeRel(file);
  if (f.endsWith('.d.ts')) {
    return { paths: [f], basenames: [path.posix.basename(f)] };
  }
  let m = f.match(/^(ts-src|src|client-src|client)\/(.+)\.(ts|js)$/);
  if (!m) return null;
  const [, dir, stem, ext] = m;
  const isClient = dir === 'client-src' || dir === 'client';
  const relStem = stem;
  const tsPath = isClient ? `client-src/${relStem}.ts` : `ts-src/${relStem}.ts`;
  const jsPath = isClient ? `client/${relStem}.js` : `src/${relStem}.js`;
  const base = path.posix.basename(relStem);
  return {
    paths: [tsPath, jsPath],
    basenames: [`${base}.ts`, `${base}.js`],
  };
}

function unescapeJsChar(ch) {
  if (ch === 'n') return '\n';
  if (ch === 'r') return '\r';
  if (ch === 't') return '\t';
  if (ch === '\n') return '';
  return ch;
}

/** 读取单/双引号字符串，支持反斜杠转义；返回闭合后的偏移与去转义值。 */
function readSimpleString(text, start) {
  const quote = text[start];
  let value = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] !== undefined) value += unescapeJsChar(text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === quote) return { end: i + 1, value };
    if (ch === '\n') break;
    value += ch;
    i++;
  }
  return { end: i, value };
}

const isCommentStart = (text, i) => text.startsWith('//', i) || text.startsWith('/*', i);

function skipComment(text, i) {
  if (text.startsWith('//', i)) {
    const nl = text.indexOf('\n', i + 2);
    return nl === -1 ? text.length : nl;
  }
  const end = text.indexOf('*/', i + 2);
  return end === -1 ? text.length : end + 2;
}

function skipRegexFlags(text, i) {
  let pos = i;
  while (pos < text.length && /[a-z]/i.test(text[pos])) pos++;
  return pos;
}

function skipRegexLiteral(text, start) {
  let inClass = false;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '\n') return start + 1;
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return skipRegexFlags(text, i + 1);
    i++;
  }
  return start + 1;
}

/** 跳过模板 `${...}` 插值（i 指向 `{`），返回闭合 `}` 之后的偏移。 */
function skipTemplateInterpolation(text, i) {
  let depth = 0;
  let pos = i;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === "'" || ch === '"') { pos = readSimpleString(text, pos).end; continue; }
    if (ch === '`') { pos = readTemplateToken(text, pos).end; continue; }
    if (isCommentStart(text, pos)) { pos = skipComment(text, pos); continue; }
    if (ch === '{' || ch === '}') depth += ch === '{' ? 1 : -1;
    if (ch === '}' && depth === 0) return pos + 1;
    pos++;
  }
  return pos;
}

/** 读取模板字面量，记录各段静态文本 quasis（quasis.length > 1 表示含插值）。 */
function readTemplateToken(text, start) {
  const quasis = [];
  let buf = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] !== undefined) buf += unescapeJsChar(text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '`') { quasis.push(buf); return { end: i + 1, kind: 'tpl', quasis }; }
    if (ch === '$' && text[i + 1] === '{') {
      quasis.push(buf);
      buf = '';
      i = skipTemplateInterpolation(text, i + 1);
      continue;
    }
    buf += ch;
    i++;
  }
  quasis.push(buf);
  return { end: i, kind: 'tpl', quasis };
}

const REGEX_PRECEDERS = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '+', '-', '*', '%', '<', '>', '~', '^']);
const QUOTE_CHARS = new Set(["'", '"', '`']);

function readLiteralAt(src, i) {
  if (src[i] === "'" || src[i] === '"') {
    const r = readSimpleString(src, i);
    return { end: r.end, token: { kind: 'str', start: i, end: r.end, value: r.value } };
  }
  const r = readTemplateToken(src, i);
  return { end: r.end, token: { start: i, end: r.end, kind: 'tpl', quasis: r.quasis } };
}

/** 词法提取字符串/模板字面量（跳过注释与常见正则字面量，避免正则内引号干扰后续 import）。 */
export function extractLiterals(text) {
  const src = String(text ?? '');
  const tokens = [];
  let prevSignificant = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (isCommentStart(src, i)) { i = skipComment(src, i); continue; }
    if (QUOTE_CHARS.has(ch)) {
      const r = readLiteralAt(src, i);
      tokens.push(r.token);
      i = r.end;
      prevSignificant = 'x';
      continue;
    }
    if (ch === '/' && REGEX_PRECEDERS.has(prevSignificant)) {
      const end = skipRegexLiteral(src, i);
      if (end > i + 1) { i = end; prevSignificant = 'x'; continue; }
    }
    prevSignificant = ch;
    i++;
  }
  return tokens;
}

function cleanPathString(raw) {
  const s = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!s || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return '';
  return s.replace(/[?#].*$/, '');
}

function addIdsTo(out, ids) {
  if (ids) for (const id of ids) out.add(id);
}

function pathCandidates(s, dir) {
  if (s.startsWith('./') || s.startsWith('../')) {
    const cands = [path.posix.normalize(path.posix.join(dir, s))];
    if (s.startsWith('./')) cands.push(path.posix.normalize(s.slice(2)));
    return cands;
  }
  if (/^(ts-src|src|client-src|client)\//.test(s)) return [path.posix.normalize(s)];
  return [];
}

function matchBareBasename(s, basenameIndex, out) {
  if (s.includes('/')) return;
  const b = path.posix.basename(s);
  if (b && !GENERIC_BASENAMES.has(b)) addIdsTo(out, basenameIndex.get(b));
}

/** 对单个静态路径/文件名字符串做精确路径、长路径后缀与 basename 匹配。 */
function matchStaticString(raw, ctx, out) {
  const s = cleanPathString(raw);
  if (!s) return;
  const keys = pathCandidates(s, ctx.dir).flatMap((cand) => [cand, `${cand}.js`, `${cand}.ts`, `${cand}/index.js`]);
  for (const key of keys) addIdsTo(out, ctx.pathIndex.get(key));
  for (const [key, ids] of ctx.pathIndex) if (s === key || s.endsWith(`/${key}`)) addIdsTo(out, ids);
  matchBareBasename(s, ctx.basenameIndex, out);
}

function sourceDirPrefix(head, dir) {
  let dp = '';
  if (head.startsWith('./') || head.startsWith('../')) {
    dp = path.posix.normalize(path.posix.join(dir, head));
    if (!dp.endsWith('/')) dp += '/';
  } else if (/^(ts-src|src|client-src|client)\//.test(head)) {
    dp = head;
  }
  return /^(ts-src|src|client-src|client)\//.test(dp) ? dp : '';
}

function matchTailBasename(lastRaw, basenameIndex, out) {
  const tail = cleanPathString(lastRaw);
  const seg = tail.split('/').filter(Boolean).pop() || '';
  if (/^[^\s]+\.(?:js|ts)$/.test(seg)) addIdsTo(out, basenameIndex.get(seg));
}

/** 模板插值 / 拼接等动态引用：保守超集匹配；返回 false 表示无法界定范围。 */
function matchDynamicRef(headRaw, lastRaw, ctx, out) {
  const local = new Set();
  const head = cleanPathString(headRaw);
  matchStaticString(head, ctx, local);
  const dp = head.endsWith('/') ? sourceDirPrefix(head, ctx.dir) : '';
  if (dp) for (const [key, ids] of ctx.pathIndex) if (key.startsWith(dp)) addIdsTo(local, ids);
  // 静态前缀已是完整文件名（插值仅在 query 里）或已锁定源码目录 → 目标范围确定
  const bounded = Boolean(dp) || /\.(js|ts)$/.test(head);
  if (!bounded && local.size === 0) matchTailBasename(lastRaw, ctx.basenameIndex, local);
  for (const id of local) out.add(id);
  return local.size > 0 || bounded;
}

const looksPathLike = (s) => /^(?:\.\.?\/|(?:ts-src|src|client-src|client)\/)/.test(String(s || '').trim());

function commaStringRuns(tokens, text) {
  const runs = [];
  let run = [];
  const flush = () => { if (run.length) runs.push(run); run = []; };
  for (const t of tokens) {
    if (t.kind !== 'str') { flush(); continue; }
    if (run.length && !/^\s*,\s*$/.test(text.slice(run[run.length - 1].end, t.start))) flush();
    run.push(t);
  }
  flush();
  return runs;
}

function runWindowStrings(run) {
  const out = [];
  for (let i = 0; i < run.length; i++) {
    let acc = run[i].value;
    for (let j = i + 1; j < Math.min(run.length, i + 4); j++) {
      acc = `${acc}/${run[j].value}`;
      out.push(acc);
    }
  }
  return out;
}

/** 提取分段路径（如 join(ROOT, 'src', 'utils.js')）的连续字面量组合。 */
function collectSegmentStrings(tokens, text) {
  return commaStringRuns(tokens, text).flatMap(runWindowStrings);
}

function analyzeStringToken(value, { next, gapAfter }, ctx, out) {
  matchStaticString(value, ctx, out.hits);
  if (!/^\s*\+/.test(gapAfter) || !looksPathLike(value)) return;
  const tail = next?.kind === 'str' ? next.value : '';
  if (!matchDynamicRef(value, tail, ctx, out.hits)) out.conservative = true;
}

function analyzeOneToken(t, pos, ctx, out) {
  if (t.kind === 'str') return analyzeStringToken(t.value, pos, ctx, out);
  const [head] = t.quasis;
  if (t.quasis.length === 1) return matchStaticString(head, ctx, out.hits);
  const last = t.quasis.at(-1);
  if (matchDynamicRef(head, last, ctx, out.hits)) return;
  if (looksPathLike(head) || looksPathLike(last)) out.conservative = true;
}

/** 跳过空白与注释，返回下一个有效字符下标。 */
function skipTrivia(text, start) {
  let pos = start;
  while (pos < text.length) {
    if (/\s/.test(text[pos])) { pos++; continue; }
    if (isCommentStart(text, pos)) { pos = skipComment(text, pos); continue; }
    break;
  }
  return pos;
}

/** 跳过字符串/模板/正则字面量（不跳空白与注释）；不是这些返回 -1。 */
function skipLiteral(text, i, prev) {
  const ch = text[i];
  if (ch === "'" || ch === '"') return readSimpleString(text, i).end;
  if (ch === '`') return readTemplateToken(text, i).end;
  if (ch === '/' && REGEX_PRECEDERS.has(prev)) {
    const end = skipRegexLiteral(text, i);
    if (end > i + 1) return end;
  }
  return -1;
}

/** 读一个标识符（字母/_/$ 开头）；不是标识符返回 null。 */
function readIdent(text, i) {
  if (!/[A-Za-z_$]/.test(text[i] || '')) return null;
  let j = i + 1;
  while (j < text.length && /[\w$]/.test(text[j])) j++;
  return { text: text.slice(i, j), end: j };
}

const OPEN_BRACKETS = new Set(['(', '[', '{']);
const CLOSE_BRACKETS = new Set([')', ']', '}']);

/** 括号闭合处理：depth 归零返回闭合位置，否则继续扫描。 */
function stepArgClose(ch, i, st) {
  if (st.depth === 1) return { next: i + 1, close: i };
  st.depth--;
  st.prev = ch;
  return { next: i + 1, close: -1 };
}

/** 推进一个参数扫描字符：返回下一位置与（若已闭合）闭合位置。 */
function stepArgScan(text, i, st) {
  if (isCommentStart(text, i)) return { next: skipComment(text, i), close: -1 };
  const skipped = skipLiteral(text, i, st.prev);
  if (skipped >= 0) { st.prev = 'x'; return { next: skipped, close: -1 }; }
  const ch = text[i];
  if (OPEN_BRACKETS.has(ch)) { st.depth++; st.prev = ch; return { next: i + 1, close: -1 }; }
  if (CLOSE_BRACKETS.has(ch)) return stepArgClose(ch, i, st);
  if (ch === ',' && st.depth === 1) st.argEnd = st.argEnd < 0 ? i : st.argEnd;
  if (!/\s/.test(ch)) st.prev = ch;
  return { next: i + 1, close: -1 };
}

/** 取动态 import(...) 的第一个参数区间（顶层逗号前；括号/字符串/模板/注释都跳过）。 */
function readImportArgRange(text, openParen) {
  const st = { depth: 0, argEnd: -1, prev: '(' };
  let i = openParen;
  while (i < text.length) {
    const step = stepArgScan(text, i, st);
    if (step.close >= 0) {
      return { start: openParen + 1, end: st.argEnd < 0 ? step.close : st.argEnd, close: step.close + 1 };
    }
    i = step.next;
  }
  return { start: openParen + 1, end: st.argEnd < 0 ? text.length : st.argEnd, close: text.length };
}

/** 识别 import(...) 调用：返回参数原文、参数区间与调用后的下标；不是调用返回 null。 */
function readImportCall(src, afterWord) {
  const open = skipTrivia(src, afterWord);
  if (src[open] !== '(') return null;
  const range = readImportArgRange(src, open);
  return {
    arg: src.slice(range.start, range.end),
    start: range.start,
    end: range.end,
    next: range.close,
  };
}

function pathCall(src, ident, prev, offset) {
  const read = ident.text === 'readFile' || ident.text === 'readFileSync';
  const dynamic = ident.text === 'import' && prev !== '.';
  if (!read && !dynamic) return null;
  const call = readImportCall(src, ident.end);
  return call && { ...call, offset, read };
}

// 读盘参数内还可能嵌套动态导入，必须继续扫描。
function pathStep(src, i, prev, args) {
  const skipped = skipLiteral(src, i, prev);
  if (skipped >= 0) return { next: skipped, prev: 'x' };
  const ident = readIdent(src, i);
  if (!ident) return { next: i + 1, prev: src[i] };
  const call = pathCall(src, ident, prev, i);
  if (call) args.push(call);
  return { next: call && !call.read ? call.next : ident.end, prev: 'x' };
}

/** 扫描动态 import 与 readFile(Sync) 的首参，跳过注释、字符串、模板与正则。 */
function findPathArgs(src) {
  const args = [];
  let state = { next: 0, prev: '' };
  for (;;) {
    const i = skipTrivia(src, state.next);
    if (i >= src.length) return args;
    state = pathStep(src, i, state.prev, args);
  }
}

function clipArg(arg) {
  return String(arg ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

const MAX_EXPR_DEPTH = 12;
const MAX_EXPR_LEN = 4096;
const MAX_CONST_LEN = 4096;

const isQuoteChar = (ch) => ch === "'" || ch === '"';

function skipLiteralOrComment(text, pos) {
  const ch = text[pos];
  if (isQuoteChar(ch)) return readSimpleString(text, pos).end;
  if (ch === '`') return readTemplateToken(text, pos).end;
  if (isCommentStart(text, pos)) return skipComment(text, pos);
  return -1;
}

/** 从 start 起按 openCh/closeCh 找配对闭合位置（跳过字符串/模板/注释）；找不到返回 -1。 */
function scanBalancedClose(text, start, openCh, closeCh) {
  let depth = 1;
  let pos = start;
  while (pos < text.length) {
    const skipped = skipLiteralOrComment(text, pos);
    if (skipped >= 0) { pos = skipped; continue; }
    const ch = text[pos];
    if (ch === openCh) depth++;
    if (ch === closeCh) depth--;
    if (depth === 0) return pos;
    pos++;
  }
  return -1;
}

function isInterpStart(text, i) {
  if (text[i] !== '$') return false;
  return text[i + 1] === '{';
}

/** 读取模板字面量的完整分段（text / expr），保留插值表达式原文供常量折叠。 */
function readTemplateParts(text, start) {
  const segments = [];
  let buf = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] !== undefined) buf += unescapeJsChar(text[i + 1]);
      i += 2;
      continue;
    }
    if (ch === '`') {
      segments.push({ kind: 'text', value: buf });
      return { end: i + 1, segments };
    }
    if (!isInterpStart(text, i)) {
      buf += ch;
      i++;
      continue;
    }
    segments.push({ kind: 'text', value: buf });
    buf = '';
    const close = scanBalancedClose(text, i + 2, '{', '}');
    if (close < 0) return null;
    segments.push({ kind: 'expr', text: text.slice(i + 2, close) });
    i = close + 1;
  }
  return null;
}

function skipTriviaState(st) {
  st.pos = skipTrivia(st.src, st.pos);
}

function evalQuoted(st) {
  const quote = st.src[st.pos];
  const r = readSimpleString(st.src, st.pos);
  if (r.end <= st.pos + 1 || st.src[r.end - 1] !== quote) return null;
  st.pos = r.end;
  return r.value;
}

function evalParenExpr(st) {
  if (st.depth >= MAX_EXPR_DEPTH) return null;
  st.pos++;
  st.depth++;
  const v = evalSumExpr(st);
  st.depth--;
  if (v === null) return null;
  skipTriviaState(st);
  if (st.src[st.pos] !== ')') return null;
  st.pos++;
  return v;
}

function evalTemplateExpr(st) {
  const parts = readTemplateParts(st.src, st.pos);
  if (!parts) return null;
  st.pos = parts.end;
  let out = '';
  for (const seg of parts.segments) {
    if (seg.kind === 'text') { out += seg.value; continue; }
    const v = evalConstString(seg.text, st.depth + 1);
    if (v === null) return null;
    out += v;
    if (out.length > MAX_CONST_LEN) return null;
  }
  return out;
}

function evalPrimary(st) {
  skipTriviaState(st);
  const ch = st.src[st.pos];
  if (isQuoteChar(ch)) return evalQuoted(st);
  if (ch === '`') return evalTemplateExpr(st);
  if (ch === '(') return evalParenExpr(st);
  return null;
}

function evalSumExpr(st) {
  let left = evalPrimary(st);
  if (left === null) return null;
  for (;;) {
    skipTriviaState(st);
    if (st.src[st.pos] !== '+') return left;
    st.pos++;
    const right = evalPrimary(st);
    if (right === null) return null;
    left += right;
    if (left.length > MAX_CONST_LEN) return null;
  }
}

/** 常量字符串表达式求值：字符串/无插值模板/可折叠模板/`+` 链/简单括号；失败返回 null。 */
function evalConstString(src, depth = 0) {
  if (depth > MAX_EXPR_DEPTH || src.length > MAX_EXPR_LEN) return null;
  const st = { src, pos: 0, depth };
  const value = evalSumExpr(st);
  if (value === null) return null;
  skipTriviaState(st);
  return st.pos >= src.length ? value : null;
}

/** 去掉包裹整个表达式的多余括号（只处理成对包住全串的简单括号）。 */
function isWholeParenPair(t) {
  if (!t.startsWith('(')) return false;
  if (!t.endsWith(')')) return false;
  return scanBalancedClose(t, 1, '(', ')') === t.length - 1;
}

function unwrapParens(s) {
  let t = s.trim();
  while (isWholeParenPair(t)) t = t.slice(1, -1).trim();
  return t;
}

/** 静态前缀已经是完整文件名（插值只可能落在 query 等尾部）→ 可界定范围。 */
function isCompleteFilenameHead(head) {
  return /\.(js|ts)$/.test(cleanPathString(head));
}

/** 插值表达式是否为简单标识符/成员访问（复杂表达式无法确定时需回退全量）。 */
function isSimpleInterpExpr(expr) {
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(String(expr).trim());
}

function pushArgUnresolvable(out, arg) {
  out.unresolvable.push(`动态 import 参数无法静态确定：${clipArg(arg)}`);
}

function pushTemplateUnresolvable(out, head) {
  out.unresolvable.push(`动态 import 模板插值无法静态确定：${clipArg(head)}\${…}`);
}

function analyzeDynamicTemplate(inner, arg, ctx, out) {
  const parts = readTemplateParts(inner, 0);
  if (!parts) { pushArgUnresolvable(out, arg); return; }
  if (skipTrivia(inner, parts.end) < inner.length) { pushArgUnresolvable(out, arg); return; }
  const segments = parts.segments;
  const head = segments[0].kind === 'text' ? segments[0].value : '';
  const lastSeg = segments[segments.length - 1];
  const tail = lastSeg.kind === 'text' ? lastSeg.value : '';
  const exprs = segments.filter((s) => s.kind === 'expr').map((s) => s.text);
  if (!matchDynamicRef(head, tail, ctx, out.hits)) { pushTemplateUnresolvable(out, head); return; }
  if (exprs.every(isSimpleInterpExpr)) return;
  if (isCompleteFilenameHead(head)) return;
  pushTemplateUnresolvable(out, head);
}

function matchLeadingStringHits(inner, ctx, out) {
  const lit = readSimpleString(inner, 0);
  if (lit.end > 1) matchDynamicRef(lit.value, '', ctx, out.hits);
}

function analyzeDynamicImportArg(arg, ctx, out) {
  const inner = unwrapParens(arg);
  if (inner[0] === '`') { analyzeDynamicTemplate(inner, arg, ctx, out); return; }
  if (isQuoteChar(inner[0])) matchLeadingStringHits(inner, ctx, out);
  pushArgUnresolvable(out, arg);
}

/**
 * 分析一个动态 import 参数：
 *  - 常量表达式（字面量/无插值模板/可折叠模板与 `+` 链/括号）→ 求值后按静态路径计入依赖；
 *  - 非恒定模板插值：能保守界定范围（目录前缀或完整文件名）沿用 037 超集匹配；
 *    嵌套复杂插值（条件/拼接等）无法确定时记入 unresolvable；
 *  - 非恒定拼接/变量/调用等无法静态确定路径 → 记入 unresolvable，由 selectTests 回退全量。
 */
function analyzeImportArg(rawArg, ctx, out) {
  const raw = String(rawArg ?? '');
  const arg = raw.slice(skipTrivia(raw, 0)).trim();
  if (!arg) { out.unresolvable.push('动态 import 缺参数'); return; }
  if (arg.length > MAX_EXPR_LEN) { pushArgUnresolvable(out, arg); return; }
  const folded = evalConstString(arg);
  if (folded !== null) { matchStaticString(folded, ctx, out.hits); return; }
  // 只允许完整文件名之后的查询串拼接，变量拼接文件名继续回退。
  const query = arg.match(/^(['"])([^'"\\]+\.(?:js|ts)[?#][^'"\\]*)\1\s*\+\s*\(?Date\.now\(\)(?:\s*\+\s*\d+)?\)?$/);
  if (query) return matchStaticString(query[2], ctx, out.hits);
  analyzeDynamicImportArg(arg, ctx, out);
}

// 只认紧邻 import 的 const URL 绑定和可选的 searchParams.set。
// 只要中间可能改过 pathname，仍按未解析的 import 处理。
function cacheBustedPath(src, { arg, offset }) {
  const ref = arg.trim().match(/^(\w+)\.href$/);
  if (!ref) return null;
  const before = src.slice(Math.max(0, offset - 512), offset);
  const binding = before.match(/\bconst\s+(\w+)\s*=\s*new\s+URL\(\s*(['"])([^'"\\]+)\2\s*,\s*import\.meta\.url\s*\);\s*(?:\1\.searchParams\.set\([^;]*?\);\s*)?(?:(?:const\s+\w+\s*=\s*)?(?:await\s+)?|return\s+)$/);
  return binding && binding[1] === ref[1] ? binding[3] : null;
}

function analyzeRead(arg, ctx, out) {
  const url = arg.match(/^\s*new\s+URL\((.*),\s*import\.meta\.url\s*\)\s*$/s);
  const value = evalConstString(url ? url[1] : arg);
  if (value !== null) return matchStaticString(value, ctx, out.hits);
  const join = arg.match(/^\s*(?:path\.)?(?:join|resolve)\(\s*(?:(?:ROOT|__dirname|import\.meta\.dirname)\s*,\s*)?(['"][^'"\\]+['"](?:\s*,\s*['"][^'"\\]+['"])*\s*,?\s*)\)\s*$/);
  if (join) {
    const segments = extractLiterals(join[1]).map(t => t.value);
    return matchStaticString(path.posix.join(...segments), ctx, out.hits);
  }
  // 未知的数据路径只影响本测试，源码变更时总选该消费者。
  out.conservative = true;
}

function analyzePathArg(src, call, ctx, out) {
  if (call.read) return analyzeRead(call.arg, ctx, out);
  const bound = cacheBustedPath(src, call);
  if (bound !== null) return matchStaticString(bound, ctx, out.hits);
  analyzeImportArg(call.arg, ctx, out);
}

function analyzeLiterals(src, pathArgs, ctx, out) {
  const inPathArg = t => pathArgs.some(r => t.start >= r.start && t.end <= r.end);
  const tokens = extractLiterals(src).filter(t => !inPathArg(t));
  tokens.forEach((t, i) => {
    const next = tokens[i + 1];
    analyzeOneToken(t, { next, gapAfter: src.slice(t.end, next?.start) }, ctx, out);
  });
  for (const s of collectSegmentStrings(tokens, src)) matchStaticString(s, ctx, out.hits);
}

/** 分析测试文本对变更源码的引用：返回命中集合与无法界定范围的动态路径引用。 */
export function analyzeTestRefs(testFile, text, pathIndex, basenameIndex) {
  const src = String(text || '');
  const ctx = { dir: path.posix.dirname(normalizeRel(testFile)), pathIndex, basenameIndex };
  const out = { hits: new Set(), unresolvable: [] };
  const pathArgs = findPathArgs(src);
  analyzeLiterals(src, pathArgs, ctx, out);
  for (const call of pathArgs) analyzePathArg(src, call, ctx, out);
  return out;
}

/** 从测试文本中提取可能指向源码的路径命中（纯函数，供单测）。 */
export function matchTestText(testFile, text, pathIndex, basenameIndex) {
  return analyzeTestRefs(testFile, text, pathIndex, basenameIndex).hits;
}

function addIndex(index, key, id) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(id);
}

function buildSourceIndexes(sourceFiles) {
  const pathIndex = new Map();
  const basenameIndex = new Map();
  for (const f of sourceFiles) {
    const unit = logicalUnit(f);
    if (!unit) continue;
    const id = unit.paths[0];
    for (const p of unit.paths) addIndex(pathIndex, p, id);
    for (const b of unit.basenames) addIndex(basenameIndex, b, id);
  }
  return { pathIndex, basenameIndex };
}

function dynamicFallback(files) {
  if (!files.length) return '';
  const more = files.length > 3 ? ` 等 ${files.length} 个测试` : '';
  return `full fallback: unresolvable dynamic path ref in ${files.slice(0, 3).join(', ')}${more}`;
}

function matchSourceTestSet(sourceFiles, universe, read) {
  const { pathIndex, basenameIndex } = buildSourceIndexes(sourceFiles);
  const matched = new Set();
  const dynamic = [];
  let direct = 0;
  for (const t of universe) {
    const refs = analyzeTestRefs(t, read(t), pathIndex, basenameIndex);
    if (refs.unresolvable.length) dynamic.push(`${t}(${refs.unresolvable[0]})`);
    if (refs.hits.size) direct++;
    if (refs.hits.size || refs.conservative) matched.add(t);
  }
  const reason = `source: ${sourceFiles.join(', ')} -> ${matched.size} referencing test(s)`;
  return { matched, reason, fallbackReason: dynamicFallback(dynamic), direct };
}

function selectSources(files, universe, read, expand) {
  if (!files.length) return { matched: [] };
  try {
    const refs = matchSourceTestSet(expand ? expand(files) : files, universe, read);
    if (refs.fallbackReason || refs.direct || !expand) return refs;
    return { fallbackReason: 'full fallback: no direct or transitive source references' };
  } catch (error) {
    return { fallbackReason: 'full fallback: source scan failed (' + error.message + ')' };
  }
}

function existing(files, universe) {
  return [...new Set(files.map(normalizeRel))].filter(file => universe.has(file)).sort();
}

function selectionReasons(groups, sources, smoke) {
  return [
    groups.test.length && `tests: ${groups.test.join(', ')}`,
    groups.doc.length && `docs: ${groups.doc.join(', ')} -> docs audit + smoke`,
    sources.reason,
    `smoke: ${smoke.length}`,
  ].filter(Boolean);
}

/**
 * 选测核心（纯函数）：输入变更集与测试全集，返回选中集合与原因。
 *
 * @param {object} opts
 * @param {string[]} opts.changedFiles 变更文件（仓库相对路径）
 * @param {string[]} opts.tests 测试全集（仓库相对路径，如 test/x.test.js）
 * @param {(testPath: string) => string} [opts.readText] 读取测试文本（CLI 传 fs 实现；单测传 map）
 * @param {string[]} [opts.smoke] 固定 smoke 清单
 * @param {string[]} [opts.docAuditTests] 文档审计测试清单
 * @param {string|null} [opts.base] 基准名（仅回显）
 * @param {(files: string[]) => string[]} [opts.expandSources] 追加间接依赖方
 * @returns {{base: string|null, mode: 'affected'|'full', full: boolean, changed: string[],
 *   selected: string[], total: number, reasons: string[], reason: string, smoke: string[]}}
 */
export function selectTests({
  changedFiles = [],
  tests = [],
  readText,
  smoke = DEFAULT_SMOKE,
  docAuditTests = DOC_AUDIT_TESTS,
  base = null,
  expandSources,
} = {}) {
  const changed = normalizeChangedFiles(changedFiles);
  const universe = [...new Set((tests || []).map(normalizeRel).filter(Boolean))].sort();
  const available = new Set(universe);
  const fixed = existing(smoke || [], available);
  const full = reason => ({ ...buildFullResult(base, universe, changed, reason), smoke: fixed });
  if (!changed.length) return full('full fallback: empty changed set');

  const groups = { test: [], doc: [], source: [], unknown: [] };
  for (const file of changed) groups[classifyChange(file)].push(file);
  if (groups.unknown.length) return full('full fallback: unmapped change ' + groups.unknown.join(', '));

  const read = typeof readText === 'function' ? readText : () => '';
  const sources = selectSources(groups.source, universe, read, expandSources);
  if (sources.fallbackReason) return full(sources.fallbackReason);
  const audit = groups.doc.length ? docAuditTests : [];
  const selected = existing([...groups.test, ...audit, ...sources.matched, ...fixed], available);
  const reasons = selectionReasons(groups, sources, fixed);
  return {
    base, mode: 'affected', full: false, changed, selected, total: universe.length,
    reasons, reason: reasons.join('; '), smoke: fixed,
  };
}

/** 摘要首行（可 grep）。 */
export function formatSummary({
  base = null,
  changedCount = 0,
  selectedCount = 0,
  totalCount = 0,
  mode = 'affected',
  reason = '',
} = {}) {
  const cleanReason = String(reason || '').replace(/[\u0000-\u001f\u007f]+/g, ' ');
  const cleanBase = String(base ?? '(auto)').replace(/[\u0000-\u001f\u007f]+/g, '');
  const tail = cleanReason ? ` reason=${cleanReason}` : '';
  return `[test:affected] base=${cleanBase} changed=${changedCount} selected=${selectedCount}/${totalCount} mode=${mode}${tail}`;
}

function planSummary(result, { base = null, extraReason = '' } = {}) {
  const reason = [result.reason, extraReason].filter(Boolean).join('; ');
  return formatSummary({
    base: base ?? result.base,
    changedCount: result.changed.length,
    selectedCount: result.selected.length,
    totalCount: result.total,
    mode: result.mode,
    reason,
  });
}

/** --list 输出（摘要 + 每个选中文件一行；不执行）。 */
export function formatList(result, options) {
  return [planSummary(result, options), ...result.selected].join('\n');
}

/** 递归收集 test/**\/*.test.js（仓库相对 posix 路径，排序稳定）。 */
export function listTests(root) {
  const out = [];
  const walk = (relDir) => {
    const abs = path.join(root, relDir);
    const entries = fs.readdirSync(abs, { withFileTypes: true });
    for (const ent of entries) {
      const rel = `${relDir}/${ent.name}`;
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules') continue;
        walk(rel);
      } else if (ent.isFile() && /\.test\.js$/.test(ent.name)) {
        out.push(rel);
      }
    }
  };
  walk('test');
  return out.sort();
}

function git(root, args) {
  const r = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/** 解析基准：显式 --base 必须存在；默认只取 origin/main → main（不再静默退 HEAD~1）。 */
export function resolveBaseRef(root, requested) {
  if (requested) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `${requested}^{commit}`]) === null) {
      throw new Error(`基准不存在：${requested}`);
    }
    return { base: requested, fallback: false };
  }
  for (const cand of ['origin/main', 'main']) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `${cand}^{commit}`]) !== null) {
      return { base: cand, fallback: cand !== 'origin/main' };
    }
  }
  throw new Error('无法确定默认基准（origin/main、main 均不存在），请用 --base 指定');
}

function gitStrict(root, args, label) {
  const r = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) {
    const detail = String(r.stderr || r.error?.message || '').split(/\r?\n/)[0].trim();
    throw new Error(`${label} 查询失败（exit ${r.status ?? 'error'}）${detail ? `：${detail}` : ''}`);
  }
  return r.stdout;
}

/** 变更集 = git diff --no-renames <base>（新旧双路径）+ 未跟踪文件；git 失败抛错，不吞错。 */
export function listChangedFiles(root, base) {
  const diff = gitStrict(root, ['diff', '--name-only', '--no-renames', '-z', base], 'git diff');
  const untracked = gitStrict(root, ['ls-files', '--others', '--exclude-standard', '-z'], 'git ls-files');
  return normalizeChangedFiles([...diff.split('\0'), ...untracked.split('\0')]);
}

function buildFullResult(base, tests, changed, reason) {
  return {
    base,
    mode: 'full',
    full: true,
    changed,
    selected: [...tests],
    total: tests.length,
    reasons: [reason],
    reason,
    smoke: [],
  };
}

/** 解析默认基准 origin/main → main；失败返回 null（不抛）。 */
function tryAutoBase(root) {
  try { return resolveBaseRef(root, null); } catch { return null; }
}

function planFullRun(repoRoot, args, tests) {
  if (args.base) resolveBaseRef(repoRoot, args.base); // 显式坏 ref → 抛错 exit 2
  const auto = args.base ? null : tryAutoBase(repoRoot);
  const base = args.base ?? auto?.base ?? '(full)';
  const baseNote = auto?.fallback ? `base fallback: origin/main missing -> ${base}` : '';
  let changed = [];
  try {
    changed = listChangedFiles(repoRoot, base);
  } catch (e) {
    console.error(`[test:affected] ${e.message}（--full 模式仍执行全量）`);
  }
  return { base, extraReason: baseNote, result: buildFullResult(base, tests, changed, '--full') };
}

function indexConsumers(consumers, file, body) {
  const dir = path.posix.dirname(file);
  for (const token of extractLiterals(body)) {
    const ref = token.value ?? token.quasis?.[0];
    if (ref?.startsWith('.')) addIndex(consumers, path.posix.join(dir, cleanPathString(ref)), file);
  }
}

function indexDirectory(root, dir, consumers) {
  const base = path.join(root, dir);
  if (!fs.existsSync(base)) return;
  for (const name of fs.readdirSync(base, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const body = fs.readFileSync(path.join(base, name), 'utf8');
    indexConsumers(consumers, normalizeRel(path.join(dir, name)), body);
  }
}

// 从引用方反查，删除的模块仍可作为起点。Set 在迭代期间接收新节点并消除环。
function expandConsumers(root, files) {
  const consumers = new Map();
  for (const dir of ['src', 'client']) indexDirectory(root, dir, consumers);
  const affected = new Set(files);
  for (const file of affected) {
    for (const target of logicalUnit(file).paths) addIdsTo(affected, consumers.get(target));
  }
  return [...affected];
}

function planAffectedRun(repoRoot, args, tests, readText) {
  if (args.base) {
    resolveBaseRef(repoRoot, args.base); // 显式坏 ref → 抛错 exit 2
    return affectedWithGitChanges({ repoRoot, base: args.base, tests, readText, baseNote: '' });
  }
  const auto = tryAutoBase(repoRoot);
  if (!auto) {
    const reason = 'full fallback: default base missing (origin/main, main 均不存在)';
    console.error('[test:affected] 默认基准 origin/main、main 均不存在，回退全量');
    return { base: '(auto)', extraReason: '', result: buildFullResult('(auto)', tests, [], reason) };
  }
  const baseNote = auto.fallback ? `base fallback: origin/main missing -> ${auto.base}` : '';
  return affectedWithGitChanges({ repoRoot, base: auto.base, tests, readText, baseNote });
}

function affectedWithGitChanges({ repoRoot, base, tests, readText, baseNote }) {
  try {
    const changed = listChangedFiles(repoRoot, base);
    return { base, extraReason: baseNote, result: selectTests({ changedFiles: changed, tests, readText, base, expandSources: files => expandConsumers(repoRoot, files) }) };
  } catch (e) {
    const msg = String(e.message || e).split(/\r?\n/)[0];
    console.error(`[test:affected] Git 变更查询失败，回退全量：${msg}`);
    return { base, extraReason: baseNote, result: buildFullResult(base, tests, [], `full fallback: git query failed (${msg})`) };
  }
}

function planRun(repoRoot, args, tests, readText) {
  if (args.smoke) {
    const base = args.base ?? '(smoke)';
    const smoke = DEFAULT_SMOKE.map(normalizeRel).filter((f) => tests.includes(f)).sort();
    const reason = '--smoke (smoke only)';
    return {
      base,
      extraReason: '',
      result: { base, mode: 'affected', full: false, changed: [], selected: smoke, total: tests.length, reasons: [reason], reason, smoke },
    };
  }
  if (args.full) return planFullRun(repoRoot, args, tests);
  if (args.filesProvided) {
    const changed = normalizeChangedFiles(args.files);
    const base = args.base ?? '(files)';
    return { base, extraReason: '', result: selectTests({ changedFiles: changed, tests, readText, base, expandSources: files => expandConsumers(repoRoot, files) }) };
  }
  return planAffectedRun(repoRoot, args, tests, readText);
}

function printHelp() {
  console.log(`用法：node scripts/test-affected.mjs [选项]

  --base <ref>      基准（默认 origin/main → main，均不存在则回退全量并说明；坏 ref exit 2）
  --files <a,b,...> 直接指定变更集（可重复；跳过 git；不能为空值或下一个 flag）
  --list            只打印摘要与选中的测试文件，不执行
  --full            直接全量（仍走本脚本，默认 4 路；显式 --base 仍校验）
  --smoke           只跑固定 smoke 清单（调试用）
  --jobs <n>        并行度（--test-concurrency），默认 ${DEFAULT_JOBS}
  --timeout <ms>    单测超时（--test-timeout），默认 ${DEFAULT_TIMEOUT}
  -h, --help        显示本帮助`);
}

function runSelected(repoRoot, args, result) {
  const nodeArgs = [
    '--test',
    `--test-concurrency=${args.jobs}`,
    `--test-timeout=${args.timeout}`,
    ...(result.mode === 'full' ? ['test/**/*.test.js'] : result.selected),
  ];
  const child = spawnSync(process.execPath, nodeArgs, { cwd: repoRoot, stdio: 'inherit' });
  if (child.error) console.error(`[test:affected] 启动 node --test 失败：${child.error.message}`);
  const signals = { SIGINT: 130, SIGTERM: 143 };
  return signals[child.signal] ?? child.status ?? 1;
}

function runMain() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return printHelp();
  const tests = listTests(repoRoot);
  if (!tests.length) throw Error('测试全集为空，拒绝执行');
  const readText = t => fs.readFileSync(path.join(repoRoot, t), 'utf8');
  const { base, extraReason, result } = planRun(repoRoot, args, tests, readText);
  if (!result.selected.length) throw Error('选测结果为空，拒绝执行');
  if (args.list) return console.log(formatList(result, { base, extraReason }));
  console.log(planSummary(result, { base, extraReason }));
  process.exitCode = runSelected(repoRoot, args, result);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMain) {
  try {
    runMain();
  } catch (error) {
    console.error(`[test:affected] ${error.message}`);
    process.exitCode = 2;
  }
}
