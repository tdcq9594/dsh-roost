/**
 * 162 · C2 per-bot 阶段 B2+B3：备份 SKIP/来源校验、面板向导卡、备份页文案与文档。
 *
 * 全部用临时目录（mkdtempSync），不碰真实 ~/.dsh；每个用例结束还原 activeBotId。
 */
import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as B from '../src/backup.js';
import { setActiveBotId } from '../src/config.js';

function temp(t, label = 'roost-bak-pb-') {
  const dir = mkdtempSync(join(tmpdir(), label));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* 系统回收 */ } });
  return dir;
}

function seedRoot(root) {
  writeFileSync(join(root, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  writeFileSync(join(root, 'memory.json'), '{"list":[]}', 'utf8');
  mkdirSync(join(root, 'personas'), { recursive: true });
  writeFileSync(join(root, 'personas', 'a.md'), '# 人格', 'utf8');
}

function withBot(t, id) {
  setActiveBotId(id || '');
  t.after(() => setActiveBotId(''));
}

/** 等长替换 zip 里的文件名（local + central 头各一份） */
function patchName(buf, from, to) {
  assert.equal(from.length, to.length, '测试辅助：替换必须等长');
  const a = Buffer.from(from, 'utf8');
  const b = Buffer.from(to, 'utf8');
  const out = Buffer.from(buf);
  let hits = 0;
  for (let i = 0; i + a.length <= out.length; i++) {
    if (out.subarray(i, i + a.length).equals(a)) { b.copy(out, i); hits += 1; }
  }
  assert.ok(hits >= 2, `测试辅助：应至少命中 local 与 central 两处，实际 ${hits}`);
  return out;
}

const FIXED = new Date('2026-12-19T01:00:00.000Z');

/* ---------------- 渲染替身（与 client-render.test.js 同口径） ---------------- */

function makeReact() {
  const hooks = [];
  let i = 0;
  return {
    reset() { i = 0; hooks.length = 0; },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
        return [hooks[k], (v) => { hooks[k] = v; }];
      },
      useEffect: () => { i++; },
      useCallback: (fn) => { i++; return fn; },
      useRef: (v) => { const k = i++; if (!(k in hooks)) hooks[k] = { current: v }; return hooks[k]; },
      Fragment: 'fragment',
    },
  };
}

function loadClient(react) {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

function expand(node, rt) {
  if (node == null || node === false || node === true) return null;
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map((n) => expand(n, rt));
  if (typeof node.type === 'function') {
    rt.reset();
    return expand(node.type(node.props || {}), rt);
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, rt) } };
}

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const kids = node.props?.children;
  return kids ? (Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids)) : '';
}

function buttonsOf(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((n) => buttonsOf(n, out)); return out; }
  if (node.type === 'button') out.push({ label: textOf(node), disabled: node.props?.disabled === true });
  buttonsOf(node.props?.children, out);
  return out;
}

/* ---------------- T15 ---------------- */

test('T15 SKIP：D4 共享资产/bots/media-cache 全部跳过，根模式备份不含共享资产且可 stageRestore', (t) => {
  for (const rel of [
    'bots', 'bots/x/config.json', 'bots/x/secrets/a.json', 'bots/x/memory.json',
    'media-cache', 'media-cache/index.json',
    'roost', 'roost/package.json', 'extensions', 'extensions/ext/x.js',
    'deps', 'deps/d.js', 'tts-models', 'tts-models/m.onnx',
    'tts-runtime', 'tts-runtime/x.node', 'tts-edge', 'tts-edge/x.node',
  ]) {
    assert.equal(B.shouldSkip(rel), true, `应跳过 ${rel}`);
  }
  for (const rel of ['memory.json', 'config.json', 'personas/roost.md', 'notes/extensions.txt', 'x/bots/a']) {
    assert.equal(B.shouldSkip(rel), false, `不应误伤 ${rel}`);
  }

  const src = temp(t);
  seedRoot(src);
  mkdirSync(join(src, 'bots', 'other', 'secrets'), { recursive: true });
  writeFileSync(join(src, 'bots', 'other', 'config.json'), '{"other":true}', 'utf8');
  writeFileSync(join(src, 'bots', 'other', 'secrets', 'a.json'), '{"token":"secret"}', 'utf8');
  mkdirSync(join(src, 'media-cache'), { recursive: true });
  writeFileSync(join(src, 'media-cache', 'idx.json'), '{}', 'utf8');
  for (const [dir, file] of [
    ['roost', 'package.json'], ['extensions/ext', 'x.js'], ['deps', 'd.js'],
    ['tts-models', 'm.onnx'], ['tts-runtime', 'r.node'], ['tts-edge', 'e.node'],
  ]) {
    mkdirSync(join(src, dir), { recursive: true });
    writeFileSync(join(src, dir, file), 'shared', 'utf8');
  }
  withBot(t, '');
  const out = temp(t, 'roost-bak-pb-out-');
  const exp = B.createBackup({ root: src, out, now: FIXED, version: '1.4.13' });
  assert.equal(exp.manifest.botId, '', '根模式 manifest.botId 为空串');
  assert.ok(existsSync(exp.file));

  const target = temp(t, 'roost-bak-pb-target-');
  const st = B.stageRestore({ zip: exp.file, root: target });
  assert.equal(st.ok, true);
  assert.equal(st.info.botId, '');
  assert.equal(st.info.legacy, false);
  assert.equal(st.legacy, false);
  const stage = join(target, '.restore');
  assert.equal(existsSync(join(stage, 'config.json')), true);
  assert.equal(existsSync(join(stage, 'memory.json')), true);
  assert.equal(existsSync(join(stage, 'personas', 'a.md')), true);
  for (const rel of ['bots', 'media-cache', 'roost', 'extensions', 'deps', 'tts-models', 'tts-runtime', 'tts-edge']) {
    assert.equal(existsSync(join(stage, rel)), false, `${rel} 不应进备份`);
  }
});

/* ---------------- T16 ---------------- */

test('T16 checkBackupForBot 四态 + forceBot：同鸟/异鸟/per-bot 到根/旧根包到 per-bot', () => {
  const same = B.checkBackupForBot({ botId: 'x' }, 'x');
  assert.equal(same.ok, true);
  assert.equal(same.legacy, false);

  const diff = B.checkBackupForBot({ botId: 'x' }, 'y');
  assert.equal(diff.ok, false);
  assert.equal(diff.reason, 'bot-mismatch');
  assert.match(diff.message, /DSH_ROOST_BOT/);
  assert.ok(diff.message.includes('x') && diff.message.includes('y'));

  const rootToPerBot = B.checkBackupForBot({ botId: 'x' }, '');
  assert.equal(rootToPerBot.ok, false);
  assert.equal(rootToPerBot.reason, 'per-bot-package-in-root');
  assert.ok(rootToPerBot.message.includes('DSH_ROOST_BOT=x'));
  assert.ok(rootToPerBot.message.includes('--force-bot'));

  const forced = B.checkBackupForBot({ botId: 'x' }, '', { forceBot: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.forced, true);

  const legacy = B.checkBackupForBot({}, 'x');
  assert.equal(legacy.ok, true);
  assert.equal(legacy.legacy, true);
  assert.ok(legacy.message.includes('根模式') && legacy.message.includes('x'));

  const legacyEmpty = B.checkBackupForBot({ botId: '' }, 'x');
  assert.equal(legacyEmpty.legacy, true);

  const rootRoot = B.checkBackupForBot({}, '');
  assert.equal(rootRoot.ok, true);
  assert.equal(rootRoot.legacy, false);
  const nullManifest = B.checkBackupForBot(null, '');
  assert.equal(nullManifest.ok, true);
});

/* ---------------- T17 ---------------- */

test('T17 manifest botId + stageRestore 接来源校验：同鸟过/异鸟拒/根拒/legacy 警告/forceBot', (t) => {
  const base = temp(t);
  const botDir = join(base, 'bots', 'x');
  mkdirSync(botDir, { recursive: true });
  seedRoot(botDir);
  withBot(t, 'x');
  const exp = B.createBackup({ root: botDir, out: temp(t, 'roost-bak-pb-x-'), now: FIXED, version: '1.4.13' });
  assert.equal(exp.manifest.botId, 'x', 'per-bot manifest 写入 botId');

  // 同鸟通过
  const sameTarget = temp(t, 'roost-bak-pb-same-');
  const ok = B.stageRestore({ zip: exp.file, root: sameTarget });
  assert.equal(ok.info.botId, 'x');
  assert.equal(ok.info.legacy, false);

  // 异鸟拒绝，且不留 .restore
  setActiveBotId('y');
  const otherTarget = temp(t, 'roost-bak-pb-other-');
  assert.throws(() => B.stageRestore({ zip: exp.file, root: otherTarget }), /跨机器人恢复已拒绝/);
  assert.equal(existsSync(join(otherTarget, '.restore')), false, '拒绝时不留暂存');

  // 根模式收到 per-bot 包：拒绝并提示 env / --force-bot
  setActiveBotId('');
  const rootTarget = temp(t, 'roost-bak-pb-root-');
  assert.throws(() => B.stageRestore({ zip: exp.file, root: rootTarget }), /DSH_ROOST_BOT=x/);
  const forced = B.stageRestore({ zip: exp.file, root: rootTarget, forceBot: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.info.botId, 'x');
  assert.equal(forced.info.legacy, false);

  // 旧根包（无 botId）到 per-bot：放行 + legacy 警告
  setActiveBotId('');
  const legacySrc = temp(t, 'roost-bak-pb-legacy-src-');
  seedRoot(legacySrc);
  const legacyZip = B.createBackup({ root: legacySrc, out: temp(t, 'roost-bak-pb-legacy-out-'), now: FIXED }).file;
  setActiveBotId('x');
  const legacyTarget = temp(t, 'roost-bak-pb-legacy-t-');
  const st = B.stageRestore({ zip: legacyZip, root: legacyTarget });
  assert.equal(st.ok, true);
  assert.equal(st.info.botId, '');
  assert.equal(st.info.legacy, true);
  assert.equal(st.legacy, true);
  assert.ok(st.info.warn.includes('旧版根模式备份'), 'legacy 警告文本要返回给面板');
  assert.ok(st.warn.length > 0);
});

/* ---------------- T18 ---------------- */

test('T18 stageRestore 拒绝包内夹带 data/bots/...（不放行也不留 .restore）', (t) => {
  const src = temp(t);
  seedRoot(src);
  // 18 字符文件名，与 bots/x/config.json 等长
  const filler = 'a'.repeat(18);
  writeFileSync(join(src, filler), 'evil', 'utf8');
  withBot(t, '');
  const exp = B.createBackup({ root: src, out: temp(t, 'roost-bak-pb-evil-out-'), now: FIXED });
  const patched = patchName(readFileSync(exp.file), `data/${filler}`, 'data/bots/x/config.json');
  const badZip = join(src, 'bad.zip');
  writeFileSync(badZip, patched);
  const target = temp(t, 'roost-bak-pb-evil-t-');
  assert.throws(() => B.stageRestore({ zip: badZip, root: target }), /不安全的路径/);
  assert.equal(existsSync(join(target, '.restore')), false);
});

/* ---------------- T19 ---------------- */

test('T19 per-bot 备份落点与清单隔离：bots/<id>/backups，根 backups 旧包互不可见', (t) => {
  const base = temp(t);
  const botDir = join(base, 'bots', 'x');
  mkdirSync(botDir, { recursive: true });
  seedRoot(botDir);
  const rootBk = join(base, 'backups');
  mkdirSync(rootBk, { recursive: true });
  writeFileSync(join(rootBk, 'dsh-roost-backup-20260101-0000.zip'), 'old-root', 'utf8');

  withBot(t, 'x');
  const exp = B.createBackup({ root: botDir, out: join(botDir, 'backups'), now: FIXED, version: '1.4.13' });
  assert.equal(dirname(exp.file), join(botDir, 'backups'));
  assert.equal(exp.manifest.botId, 'x');

  const botList = B.listBackups(botDir);
  assert.equal(botList.length, 1);
  assert.equal(botList[0].name, exp.name);
  assert.equal(botList.some((b) => b.name === 'dsh-roost-backup-20260101-0000.zip'), false,
    '根 backups 旧包不应出现在本鸟清单');

  const rootList = B.listBackups(base);
  assert.equal(rootList.some((b) => b.name === exp.name), false, '本鸟备份不混进根清单');
  assert.equal(rootList.some((b) => b.name === 'dsh-roost-backup-20260101-0000.zip'), true);
});

/* ---------------- T20 ---------------- */

test('T20 面板源码：向导身份/迁移/回滚卡 + confirm 二次确认 + 备份页 per-bot 文案', () => {
  const src = readClientSource('client-src/client.ts');
  for (const must of [
    "get('/per-bot/status')", "post(kind === 'migrate' ? '/per-bot/migrate' : '/per-bot/rollback'",
    'DSH_ROOST_BOT', 'MIGRATE', 'ROLLBACK', 'pbConfirmText',
    '本实例身份（per-bot）', '把现有数据迁给这只鸟', '回滚迁移',
    'bots/<id>/backups', '旧版根模式备份', 'legacy',
  ]) {
    assert.ok(src.includes(must), `面板缺少「${must}」`);
  }
  assert.ok(src.includes("const WIZ_STEPS = ['接入说明', '装好 Roost', '一键直连', '自测完成']"),
    'WIZ_STEPS 不得改动（仍是 4 步）');
  assert.ok(src.includes('pbConfirmText.trim() !== confirmWord'), 'confirm 不匹配时不得发 POST');
  assert.ok(src.includes("confirm: confirmWord"), 'POST 必须带 confirm 字段');
  assert.ok(src.includes('migratedBots'), 'D6 警告条需读取 /per-bot/status 的 migratedBots');
});

/* ---------------- T21 ---------------- */

test('T21 面板真实渲染：身份卡/迁移卡/回滚入口/D6 警告条按 /per-bot/status 状态出现', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const h = rt.React.createElement;
  const render = (perBot) => {
    rt.reset();
    return expand(h(mod.SetupWizard, {
      st: { wizard: { needed: true, upgraded: false } },
      toast: () => {}, onDone: () => {}, reload: () => {},
      initialStep: 0, initialPerBot: perBot,
    }), rt);
  };

  // ① 未设 env + bots/ 已有已迁移机器人 → D6 警告条 + 身份卡显示根模式
  const rootWarn = render({
    ok: true, botId: '', envSet: false, layout: 'root',
    rootHasState: false, botDirHasState: false, migrated: false, canMigrate: false,
    migratedBots: ['q1'], reason: 'no-bot-id',
  });
  const t1 = textOf(rootWarn);
  assert.ok(t1.includes('未设置 DSH_ROOST_BOT'), '根模式未设 env 要提示');
  assert.ok(t1.includes('DSH_ROOST_BOT=q1'), 'D6 警告条要给出已迁移 bot 的 env 示例');
  assert.ok(buttonsOf(rootWarn).some((b) => b.label.includes('下一步')));

  // ② 设了 env 且有旧根数据可迁移 → 显示迁移卡
  const can = render({
    ok: true, botId: 'q2', envSet: true, layout: 'per-bot',
    rootHasState: true, botDirHasState: false, migrated: false, canMigrate: true,
    migratedBots: [], reason: '',
  });
  const t2 = textOf(can);
  assert.ok(t2.includes('本实例身份（per-bot）'));
  assert.ok(t2.includes('q2'));
  assert.ok(t2.includes('把现有数据迁给这只鸟'));
  assert.ok(t2.includes('backups/pre-per-bot-*.zip'), '要提示先自动备份');
  assert.ok(t2.includes('重启 DSH 后生效'));
  assert.ok(buttonsOf(can).some((b) => b.label.includes('把现有数据迁给这只鸟')));

  // ③ 已迁移 → 显示回滚入口与已迁移状态
  const done = render({
    ok: true, botId: 'q2', envSet: true, layout: 'per-bot',
    rootHasState: false, botDirHasState: true, migrated: true, canMigrate: false,
    migratedBots: ['q2'], reason: 'already-done',
  });
  const t3 = textOf(done);
  assert.ok(t3.includes('已迁移到 per-bot 布局'));
  assert.ok(t3.includes('回滚迁移'));

  // ④ 已登记迁移请求 → 提示重启生效
  const pending = render({
    ok: true, botId: 'q2', envSet: true, layout: 'per-bot',
    rootHasState: true, botDirHasState: false, migrated: false, canMigrate: false,
    pendingRequest: { at: 1, botId: 'q2' }, migratedBots: [], reason: 'request-pending',
  });
  assert.ok(textOf(pending).includes('已登记'));
});

/* ---------------- T22 ---------------- */

test('T22 文档/脚本/ext-groups 收尾：DSH_ROOST_BOT、路由、备份口径、删未用导入', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const must of ['DSH_ROOST_BOT', '/per-bot/', 'bots/<id>', '共享']) {
    assert.ok(readme.includes(must), `README 缺少「${must}」`);
  }
  const manual = readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8');
  for (const must of [
    'DSH_ROOST_BOT', '/per-bot/status', '/per-bot/migrate', '/per-bot/rollback',
    'bots/<id>/backups', '显式', '重启', 'extensions/',
    'deps/', 'tts-models', 'tts-runtime', 'tts-edge', 'roost/',
    '跨机器人', '根模式', 'legacy', '未设',
  ]) {
    assert.ok(manual.includes(must), `USER-MANUAL 缺少「${must}」`);
  }
  const groups = readFileSync(new URL('../ts-src/ext-groups.ts', import.meta.url), 'utf8');
  assert.ok(groups.includes("import { sharedDir } from './config.js'"), 'ext-groups 仍导入 sharedDir');
  assert.equal(/\bdataDir\b/.test(groups), false, 'ext-groups 未用 dataDir 导入应删除');

  const script = readFileSync(new URL('../scripts/backup.mjs', import.meta.url), 'utf8');
  for (const must of ['DSH_ROOST_BOT', 'per-bot', 'bots/<id>/backups', '--force-bot', '共享']) {
    assert.ok(script.includes(must), `backup.mjs 缺少「${must}」`);
  }
});
