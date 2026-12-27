/**
 * 批21 · 229（226 残余）：回滚后授权清理告警收尾。
 *
 * 基线（ebfbfaf）问题：
 *   · `applyPendingRollback` 告警段 `warnings[0]` 已截到 200，但 `log.warn` 行是
 *     `'[roost] ' + msg` 原样输出，长错误可 >200；
 *   · 既有测试全部注入 `sanitizeAuth` 抛错，默认 `sanitizeRestoredAuth` 自身抛错
 *     路径未构造。
 *
 * 本组覆盖：
 *   1) 默认路径真实抛错：回滚前把 `<data>/.restore-auth-reset.json` 建成目录，
 *      `sanitizeRestoredAuth` 末尾 `writeAuthReset` 原子 rename 到目录失败
 *      （Windows EPERM / POSIX EISDIR），不注入 `sanitizeAuth` 进入告警段；
 *   2) 长消息：`warnings[0]` 与日志行都 ≤200，日志以 `[roost] ` 开头并带 `...`；
 *   3) 短消息：日志行逐字不变（`[roost] ` + 完整文案）；
 *   4) 边界长度：msg 恰 200 / 201+ 时两处均 ≤200；
 *   5) 成功路径：无 `warnings` 字段、不记 warn；
 *   6) 默认 console.warn 路径同样限长；
 *   7) 多行/超长空白压缩后限长且单行。
 *
 * 跑法：node --test test/b21-snapshot-warn-polish.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as snapMod from '../src/snapshot.js';

const {
  applyPendingRollback, createSnapshot, pendingRollback, scheduleRollback,
} = snapMod;
const safeAuthWarnText = snapMod.safeAuthWarnText;

const PREFIX = '回滚后授权清理失败（';
const SUFFIX = '），请检查 ownerAliases/permissions/scopes';
const OVERHEAD = PREFIX.length + SUFFIX.length;
const IS_WIN = process.platform === 'win32';

function temp(t) {
  const d = mkdtempSync(join(tmpdir(), 'roost-snap-polish-'));
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return d;
}

function makeData(data, files = {}) {
  const base = { 'config.json': JSON.stringify({ server: { port: 17321 } }) };
  for (const [rel, content] of Object.entries({ ...base, ...files })) {
    const p = join(data, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
}

async function prepare(t, files = { 'a.txt': 'SNAP-A' }, data = temp(t)) {
  makeData(data, files);
  const snap = await createSnapshot({ root: data, now: new Date('2026-12-20T03:00:00.000Z'), prune: false });
  writeFileSync(join(data, 'a.txt'), 'CUR-A');
  scheduleRollback(data, snap.id);
  return { data, snap };
}

/** 注入 sanitizeAuth 抛错，返回 warnings[0] 与 warn 日志（用于非默认路径的长度/脱敏断言）。 */
async function rollbackInjected(t, message, now = 1700000200000) {
  const { data } = await prepare(t);
  const warns = [];
  const r = applyPendingRollback({
    root: data,
    now,
    sanitizeAuth: () => { throw new Error(message); },
    log: { warn: (...a) => warns.push(a.join(' ')) },
  });
  assert.equal(r.applied, true, '授权清理失败不得阻断回滚');
  assert.ok(Array.isArray(r.warnings) && r.warnings.length === 1, `warnings 应有 1 条：${JSON.stringify(r.warnings)}`);
  assert.equal(warns.length, 1, '应记一条 warn 日志');
  return { r, w: r.warnings[0], warn: warns[0], data };
}

test('默认路径真实抛错：.restore-auth-reset.json 为目录 → writeAuthReset 失败 → applied:true、warnings 1 条已脱敏、日志 ≤200', async (t) => {
  const { data } = await prepare(t);
  const markerDir = join(data, '.restore-auth-reset.json');
  mkdirSync(markerDir);
  const warns = [];
  const r = applyPendingRollback({
    root: data,
    now: 1700000200000,
    /** 不注入 sanitizeAuth：走默认 sanitizeRestoredAuth → writeAuthReset 真实抛错 */
    log: { warn: (...a) => warns.push(a.join(' ')) },
  });
  assert.equal(r.applied, true, '授权清理失败不得阻断回滚');
  assert.equal(readFileSync(join(data, 'a.txt'), 'utf8'), 'SNAP-A', '业务文件应已回滚为快照内容');
  assert.ok(Array.isArray(r.warnings) && r.warnings.length === 1, `warnings 应有 1 条：${JSON.stringify(r.warnings)}`);
  const w = r.warnings[0];
  assert.ok(w.includes('回滚后授权清理失败'), `warnings 缺关键信息：${w}`);
  assert.ok(w.includes('请检查 ownerAliases/permissions/scopes'), `warnings 缺固定尾句：${w}`);
  assert.ok(w.length <= 200, `warnings 超长：${w.length}`);
  assert.equal(warns.length, 1, '应记一条 warn 日志');
  const line = warns[0];
  assert.ok(line.startsWith('[roost] '), `日志缺前缀：${line}`);
  assert.ok(line.length <= 200, `日志行超长：${line.length}`);
  assert.equal(line, `[roost] ${w}`, '短消息日志应为 [roost] + 完整 warnings 文案');
  /** 真实 OS 错误码（Windows EPERM/EACCES，POSIX EISDIR）进入告警 */
  assert.match(w, /E(?:PERM|ACCES|ISDIR)/, `应带真实错误码：${w}`);
  if (IS_WIN) {
    /** Windows 上盘符路径（临时目录含用户名/随机名）必须脱敏为 <路径> */
    assert.ok(w.includes('<路径>'), `路径应脱敏为 <路径>：${w}`);
    assert.ok(!w.includes(data) && !w.includes('roost-snap-polish-'), `临时目录路径泄漏：${w}`);
    assert.ok(!/[A-Za-z]:[\\/]/.test(w), `盘符路径泄漏：${w}`);
    assert.ok(!line.includes(data) && !line.includes('roost-snap-polish-'), `日志路径泄漏：${line}`);
  } else {
    /** POSIX（Linux CI）：rename 的 '/tmp/...' 引号路径同样必须脱敏，否则尾句会被 200 截断 */
    assert.ok(w.includes('<路径>'), `POSIX 引号路径应脱敏为 <路径>：${w}`);
    assert.ok(!w.includes('roost-snap-polish-'), `POSIX 临时目录路径泄漏：${w}`);
    assert.ok(!line.includes('roost-snap-polish-'), `POSIX 日志路径泄漏：${line}`);
  }
  assert.equal(statSync(markerDir).isDirectory(), true, '.restore-auth-reset.json 目录应仍在（未被删/替换）');
});

test('默认路径真实抛错后收尾照做：清 journal/stage/pending、归档生成、二次调用 applied:false', async (t) => {
  const { data } = await prepare(t);
  mkdirSync(join(data, '.restore-auth-reset.json'));
  const warns = [];
  const r = applyPendingRollback({
    root: data,
    now: 1700000201000,
    log: { warn: (...a) => warns.push(a.join(' ')) },
  });
  assert.equal(r.applied, true);
  assert.equal(pendingRollback(data), null, 'pending 应清除');
  assert.equal(existsSync(join(data, '.rollback-journal.json')), false, 'journal 应清除');
  assert.equal(existsSync(join(data, '.rollback-stage')), false, 'stage 应清除');
  assert.ok(r.archiveId, '回滚前归档仍生成');
  assert.equal(existsSync(join(data, ...String(r.archive).split('/'))), true, '归档目录应存在');
  assert.equal(warns.length, 1);
  const again = applyPendingRollback({ root: data, now: 1700000201001, log: { warn: () => {} } });
  assert.deepEqual(again, { applied: false }, 'pending 已清，二次调用不重跑');
});

test('长消息：warnings[0] 与日志行都 ≤200，日志以 [roost] 开头、带 ...、脱敏仍生效', async (t) => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const msgIn = `上游拒绝 https://bot:s3cret@api.example.com/x?token=abc123&key=K999 `
    + `Authorization: Bearer ${token} 路径 C:\\Users\\alice\\secret\\config.json ${'z'.repeat(400)}`;
  const { w, warn } = await rollbackInjected(t, msgIn);
  const expected = `${PREFIX}${safeAuthWarnText(new Error(msgIn))}${SUFFIX}`;
  assert.ok(expected.length > 200, `构造应使 msg >200：${expected.length}`);
  assert.ok(w.length <= 200, `warnings 超长：${w.length}`);
  assert.ok(warn.length <= 200, `日志行超长：${warn.length}`);
  assert.equal(warn.length, 200, '长消息日志行应截到恰 200');
  assert.ok(warn.startsWith('[roost] 回滚后授权清理失败'), `日志缺前缀/关键信息：${warn}`);
  assert.ok(warn.endsWith('...'), `日志截断应带省略号：${warn}`);
  assert.equal(w, expected.slice(0, 200), 'warnings 应保持原截断方式（slice(0,200)）');
  assert.equal(warn, `${`[roost] ${expected}`.slice(0, 197)}...`, '日志截断格式不符');
  for (const secret of ['s3cret', 'abc123', 'K999', token, 'alice']) {
    assert.ok(!w.includes(secret), `warnings 泄漏 ${secret}：${w}`);
    assert.ok(!warn.includes(secret), `日志泄漏 ${secret}：${warn}`);
  }
  assert.ok(w.includes('<凭据>') && w.includes('token=***') && w.includes('Bearer ***'), `脱敏占位丢失：${w}`);
  assert.ok(w.includes('<路径>'), `路径应脱敏：${w}`);
  assert.ok(!w.includes('z'.repeat(200)), '超长尾部不应原样出现');
});

test('空格和单引号目录的真实 rename 失败：两条路径整体隐藏，固定尾句和日志保留', async (t) => {
  const folder = "team space O'Brien 私有目录";
  const { data } = await prepare(t, undefined, join(temp(t), folder));
  mkdirSync(join(data, '.restore-auth-reset.json'));
  const lines = [];
  const result = applyPendingRollback({
    root: data, now: 1700000200000, log: { warn: line => lines.push(line) },
  });
  assert.equal(result.applied, true);
  assert.equal(readFileSync(join(data, 'a.txt'), 'utf8'), 'SNAP-A');
  assert.equal(result.warnings.length, 1);
  const [message] = result.warnings;
  assert.match(message, /E(?:PERM|ACCES|ISDIR)/);
  assert.equal(message.split('<路径>').length, 3);
  assert.doesNotMatch(message, /team space|O'Brien|私有目录|restore-auth-reset|roost-snap-polish-/);
  assert.ok(message.endsWith(SUFFIX));
  assert.deepEqual(lines, ['[roost] ' + message]);
  assert.ok(lines[0].length <= 200);
});

test('单纯错误文本的引号路径支持空格、UNC、POSIX 和主目录，保留 URL 及相邻文字', () => {
  for (const path of ['C:\\Program Files\\work\\data', 'D:/团队 AI/file', '\\\\server\\shared docs\\log',
    '/var/roost dir/test', '~/sample user/log']) {
    for (const quote of ["'", '"']) {
      const error = new Error('open ' + quote + path + quote + ' failed');
      assert.equal(safeAuthWarnText(error), 'open ' + quote + '<路径>' + quote + ' failed');
    }
  }
  const ordinary = 'see "https://example.com/page" and "plain text"';
  assert.equal(safeAuthWarnText(new Error(ordinary)), ordinary);
});

test('短消息逐字不改写：日志行 === [roost] + 完整文案，warnings 同文案', async (t) => {
  const { w, warn } = await rollbackInjected(t, 'boom');
  const expected = `${PREFIX}boom${SUFFIX}`;
  assert.equal(w, expected, 'warnings 短消息应逐字不变');
  assert.equal(warn, `[roost] ${expected}`, '日志短消息应逐字不变');
  assert.ok(w.length <= 200 && warn.length <= 200);
  assert.ok(!warn.includes('...'), '短消息不应带省略号');
});

test('边界长度：msg 恰 200 时 warnings 完整保留、日志截到 200 带 ...；msg 201+ 两处都 ≤200', async (t) => {
  /** 恰 200：text 长度 = 200 - 固定前后缀 */
  const text200 = 'a'.repeat(200 - OVERHEAD);
  const { w: w200, warn: warn200 } = await rollbackInjected(t, text200);
  const msg200 = `${PREFIX}${text200}${SUFFIX}`;
  assert.equal(msg200.length, 200, '构造应恰为 200');
  assert.equal(w200, msg200, 'warnings 恰 200 不应截断');
  assert.equal(w200.length, 200);
  assert.equal(warn200.length, 200, '日志行（8 前缀）应截到 200');
  assert.equal(warn200, `${`[roost] ${msg200}`.slice(0, 197)}...`);
  assert.ok(warn200.endsWith('...') && warn200.startsWith('[roost] 回滚后授权清理失败'));

  /** 201：warnings slice(0,200)，日志仍 200 带 ... */
  const text201 = 'b'.repeat(201 - OVERHEAD);
  const { w: w201, warn: warn201 } = await rollbackInjected(t, text201);
  const msg201 = `${PREFIX}${text201}${SUFFIX}`;
  assert.equal(msg201.length, 201, '构造应恰为 201');
  assert.equal(w201, msg201.slice(0, 200), 'warnings 201 应 slice(0,200)');
  assert.ok(w201.length <= 200);
  assert.equal(warn201.length, 200);
  assert.ok(warn201.endsWith('...'));
  assert.equal(warn201, `${`[roost] ${msg201}`.slice(0, 197)}...`);
});

test('成功路径（默认 sanitizeRestoredAuth、无失败）：无 warnings 字段、不记 warn、通知标记落盘为文件', async (t) => {
  const { data } = await prepare(t);
  const warns = [];
  const r = applyPendingRollback({
    root: data,
    now: 1700000202000,
    log: { warn: (...a) => warns.push(a.join(' ')) },
  });
  assert.equal(r.applied, true);
  assert.equal('warnings' in r, false, '成功时不带 warnings 字段');
  assert.deepEqual(warns, [], '成功时不应记 warn');
  assert.equal(readFileSync(join(data, 'a.txt'), 'utf8'), 'SNAP-A');
  const marker = join(data, '.restore-auth-reset.json');
  assert.equal(existsSync(marker), true, '成功时授权清理通知应落盘');
  assert.equal(statSync(marker).isFile(), true, '应为普通文件（非目录）');
});

test('未注入 log：默认 console.warn 长消息同样 ≤200 且带 [roost] 前缀', async (t) => {
  const { data } = await prepare(t);
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
  try {
    const r = applyPendingRollback({
      root: data,
      now: 1700000203000,
      sanitizeAuth: () => { throw new Error(`EACCES: C:\\Users\\alice\\x.json ${'q'.repeat(400)}`); },
    });
    assert.equal(r.applied, true);
    assert.equal(r.warnings.length, 1);
    const lines = warns.filter((x) => /授权清理失败/.test(x));
    assert.equal(lines.length, 1, '应经 console.warn 留痕一条');
    assert.ok(lines[0].startsWith('[roost] '), `缺前缀：${lines[0]}`);
    assert.ok(lines[0].length <= 200, `console 日志行超长：${lines[0].length}`);
    assert.ok(lines[0].endsWith('...'));
    assert.ok(!lines[0].includes('alice'), `日志泄漏路径：${lines[0]}`);
  } finally {
    console.warn = orig;
  }
});

test('多行/大量空白超长错误：空白压缩后限长、日志单行无换行', async (t) => {
  const { w, warn } = await rollbackInjected(t, `第一行\n\t第二行   第三行 ${'k'.repeat(400)}`);
  assert.ok(w.length <= 200 && warn.length <= 200);
  assert.ok(!/\s{2,}/.test(w), `warnings 空白应压缩：${JSON.stringify(w)}`);
  assert.ok(!/[\r\n\t]/.test(w), `warnings 不应含换行/制表：${JSON.stringify(w)}`);
  assert.ok(!/[\r\n\t]/.test(warn), `日志不应含换行/制表：${JSON.stringify(warn)}`);
  assert.ok(warn.startsWith('[roost] 回滚后授权清理失败'));
  assert.ok(warn.endsWith('...'));
  assert.ok(!w.includes('k'.repeat(200)) && !warn.includes('k'.repeat(200)));
});

test('POSIX 引号路径脱敏（跨平台字符串）：/tmp 引号/等号/括号均遮，URL 不被误吞', () => {
  const r = safeAuthWarnText(new Error("EISDIR: illegal operation on a directory, rename '/tmp/roost-x/a.tmp' -> '/tmp/roost-x/a'"));
  assert.ok(r.includes('<路径>'), `引号 POSIX 路径应脱敏：${r}`);
  assert.ok(!r.includes('/tmp/roost-x'), `POSIX 路径泄漏：${r}`);
  assert.equal((r.match(/<路径>/g) || []).length, 2, `两个路径都应脱敏：${r}`);
  assert.ok(r.includes(' -> '), '错误结构应保留');

  const r2 = safeAuthWarnText(new Error('open "/var/log/x.log" failed, path=/home/u/.env'));
  assert.ok(!r2.includes('/var/log') && !r2.includes('/home/u'), `双引号/等号后路径泄漏：${r2}`);

  const r3 = safeAuthWarnText(new Error('request https://example.com/v1/items failed'));
  assert.ok(r3.includes('https://example.com'), `URL 主机不应被当成路径吞掉：${r3}`);
  assert.ok(!r3.startsWith('https:<路径>'), `URL scheme 后内容不应被吞：${r3}`);
});
