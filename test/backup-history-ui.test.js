// 128 · U12 批 3 面板：备份页第 06 节「历史回滚」、授权重置提示、结构自检告警与 04 节校对。
//
// 只做源码切片与离线渲染（不起真服务、不写真实 dataDir）；后端路由由 116/119 的测试覆盖。

import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CLIENT_TS = readClientSource('client-src/client.ts');
const CLIENT_JS = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
const HOST_TS = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
const MANUAL = readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8');

const start = CLIENT_TS.indexOf('function BackupTab(');
const end = CLIENT_TS.indexOf('function MoodTab(', start);
const TAB = CLIENT_TS.slice(start, end);

/** 够用的 React 替身：只给 BackupTab 做一次离线渲染 */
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
      useRef: (v) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = { current: v };
        return hooks[k];
      },
      Fragment: 'fragment',
    },
  };
}

function loadClient(react) {
  const src = CLIENT_JS;
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => {
        mod = cfg.factory((name) => (name === 'react' ? react : {}));
      },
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
    const out = expand(node.type(node.props || {}), rt);
    return out;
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

function sectionsOf(node) {
  const out = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (String(n.props?.className || '').includes('roost-sec')) {
      const h = n.props?.children;
      const head = Array.isArray(h)
        ? h.find((c) => String(c?.props?.className || '').includes('roost-sec-h'))
        : null;
      const kids = Array.isArray(head?.props?.children) ? head.props.children : [];
      const num = kids.find((c) => String(c?.props?.className || '').includes('roost-sec-n'));
      const title = kids.find((c) => String(c?.props?.className || '').includes('roost-sec-t'));
      out.push({ n: textOf(num), title: textOf(title) });
      return;
    }
    walk(n.props?.children);
  })(node);
  return out;
}

function buttonsOf(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((n) => buttonsOf(n, out));
    return out;
  }
  if (node.type === 'button') out.push({ label: textOf(node), disabled: node.props?.disabled === true });
  buttonsOf(node.props?.children, out);
  return out;
}

function renderBackup(props = {}) {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const base = {
    mem: { backups: [], restorePending: null },
    toast: () => {}, reload: () => {}, quick: async () => ({ ok: true }),
    busy: false, setTab: () => {},
  };
  rt.reset();
  return expand(mod.BackupTab({ ...base, ...props }), rt);
}

test('128-T1 源码：BackupTab 有第 06 节「历史回滚」，01–06 连号', () => {
  assert.ok(start > 0 && end > start, '找不到 BackupTab 切片');
  assert.ok(TAB.includes("n: '06', title: '历史回滚'"), 'BackupTab 缺第 06 节「历史回滚」');
  assert.ok(CLIENT_JS.includes('历史回滚'), 'client/client.js 产物未同步（要跑 npm run build:ts）');
});

test('128-T2 源码：06 节有快照列表字段、立即完整备份、回滚二次确认与取消回滚', () => {
  const i06 = TAB.indexOf("title: '历史回滚'");
  assert.ok(i06 > 0, '缺 06 节');
  const s06 = TAB.slice(i06);
  for (const must of [
    '刷新', '立即完整备份', '回滚到此快照', '取消回滚', '读取历史快照',
    '还没有历史快照', '下次启动生效', '备份中…',
    's.id', 's.kind', 's.label', 's.createdAt', 's.files', 's.bytes', 's.version',
  ]) {
    assert.ok(s06.includes(must), `06 节缺少「${must}」`);
  }
  for (const must of [
    'post(`/backup/snapshot`, {})',
    'post(`/backup/rollback`, { snapshotId })',
    'post(`/backup/rollback`, { cancel: true })',
    'get(`/backup/snapshots`)',
  ]) {
    assert.ok(TAB.includes(must), `BackupTab 缺少调用「${must}」`);
  }

  const iAsk = TAB.indexOf('const askRollbackTo = (s) =>');
  const iRb = TAB.indexOf('const rollbackToSnapshot = async');
  assert.ok(iAsk > 0 && iRb > iAsk, '缺回滚二次确认函数');
  const askBlock = TAB.slice(iAsk, iRb);
  assert.ok(askBlock.includes('window.confirm('), '回滚必须二次确认');
  assert.ok(askBlock.includes('先自动备份当前'), '确认文案必须含「先自动备份当前」');
  assert.ok(askBlock.includes('原快照不会删除/修改'), '确认文案必须含「原快照不会删除/修改」');
  assert.ok(askBlock.includes('rollbackToSnapshot(s.id)'), '确认后要按快照 id 预约回滚');
});

test('128-T3 源码：authReset 提示条 + 「知道了」调用 ack-auth-reset 后重拉 status', () => {
  assert.ok(TAB.includes('setAuthReset(r.authReset || null)'), '要从 /backup/status 读 authReset');
  assert.match(TAB, /authReset\s*\?\s*h\(/, 'authReset 非空时要渲染提示条');
  assert.ok(TAB.includes('恢复后已重置授权'), '提示文案要含「恢复后已重置授权」');
  assert.ok(TAB.includes('主人别名') && TAB.includes('权限档') && TAB.includes('能力策略')
    && TAB.includes('扩展授权范围') && TAB.includes('人格归属'), '提示要列出重置各项');
  assert.ok(TAB.includes('知道了'), '要有「知道了」按钮');
  assert.ok(TAB.includes('post(`/backup/ack-auth-reset`, {})'), '「知道了」要调 /backup/ack-auth-reset');
  const iAck = TAB.indexOf('const ackAuthResetNotice = async');
  const iNext = TAB.indexOf('/** 4.3/4.4', iAck);
  const ackBlock = TAB.slice(iAck, iNext);
  assert.match(ackBlock, /refreshStatus\(\)/, '清标记后要重拉 /backup/status');
});

test('128-T4 源码：schemaHealth 非空且非 OK 时只读告警、无按钮', () => {
  assert.ok(TAB.includes('setSchemaHealth(r.schemaHealth || null)'), '要从 /backup/status 读 schemaHealth');
  const iCond = TAB.indexOf('schemaHealth && schemaHealth.ok === false');
  assert.ok(iCond > 0, '条件应为 schemaHealth 非空且 ok === false');
  const block = TAB.slice(iCond, TAB.indexOf(': null,', iCond));
  for (const must of ['恢复后的数据库结构需要检查', 'schemaHealth.dbs', '缺表/损坏', '不会自动重建空库']) {
    assert.ok(block.includes(must), `schemaHealth 告警缺少「${must}」`);
  }
  assert.ok(!/h\('button'|知道了|onClick/.test(block), '结构自检告警只读展示，不能带按钮');
});

test('128-T5 源码：busy/pending/rollbackPending 时按钮禁用，lastFailure 旧逻辑保留', () => {
  assert.ok(TAB.includes('disabled: busy || snapBusy || !!pending || !!rollbackPending || !!snapshotJob'),
    '立即完整备份按钮要在 busy/pending/rollbackPending/快照进行中禁用');
  assert.ok(TAB.includes('disabled: busy || !!pending || !!rollbackPending || rollbackBusy || !!snapshotJob'),
    '回滚到此快照按钮要在 busy/pending/rollbackPending/回滚中禁用');
  assert.ok(TAB.includes('disabled: busy || rollbackBusy'), '取消回滚要在 busy/回滚中禁用');
  assert.ok(TAB.includes('const [lastFailure, setLastFailure] = useState(null)'), 'lastFailure 状态保留');
  assert.ok(TAB.includes('setLastFailure(r.lastFailure || null)'), '仍从 /backup/status 读 lastFailure');
  assert.ok(TAB.includes('上次恢复失败'), 'lastFailure 旧提示文案保留');
  assert.ok(TAB.includes('（重新导入成功后这条提示会自动消失。）'), 'lastFailure 旧说明保留');
  assert.ok(TAB.includes('setSnapshotJob(r.snapshotJob || null)'), '要读 status.snapshotJob');
});

test('128-T6 04 节校对：快照范围与现行 SKIP / VACUUM INTO 一致', () => {
  const i04 = TAB.indexOf("n: '04'");
  const i05 = TAB.indexOf("n: '05'");
  assert.ok(i04 > 0 && i05 > i04, '找不到 04/05 节切片');
  const s04 = TAB.slice(i04, i05);
  for (const must of [
    'backups/snapshots/', '.restore-*', '.rollback-*',
    'onnx-runtime/', 'onnx-models/', '.market-tmp/', 'node_modules/',
    'secrets/', '扩展长期令牌明文', '符号链接',
    '只覆盖当前数据目录', 'extensions/', 'deps/', 'tts-*',
    'VACUUM INTO', '-wal / -shm', 'zip 炸弹',
  ]) {
    assert.ok(s04.includes(must), `04 节缺少「${must}」`);
  }
});

test('128-T7 路由：BackupTab 只调用 116/119 已注册的 5 条备份路由，且不踩 routes 单引号对齐', () => {
  const hostRegistered = new Set(
    [...HOST_TS.matchAll(/route\(['"`](\/backup\/[a-z-]+)['"`]/g)].map((m) => m[1]),
  );
  for (const p of ['/backup/status', '/backup/ack-auth-reset', '/backup/snapshot', '/backup/snapshots', '/backup/rollback']) {
    assert.ok(hostRegistered.has(p), `host.ts 缺已注册路由 ${p}`);
  }
  const clientCalled = new Set(
    [...TAB.matchAll(/(?:get|post)\(\s*['"`](\/backup\/[a-z-]+)/g)].map((m) => m[1]),
  );
  assert.deepEqual([...clientCalled].sort(), [
    '/backup/ack-auth-reset', '/backup/rollback', '/backup/run-now',
    '/backup/snapshot', '/backup/snapshots', '/backup/status',
  ], 'BackupTab 调用了未注册/多余的 /backup/* 路由');
  for (const p of [...clientCalled]) {
    assert.ok(hostRegistered.has(p), `前端调了后端不存在的接口：${p}`);
  }
  // 模拟 routes.test 的「前端单引号路径 ⊆ 后端单引号路径」：新增四条必须用模板字面量
  const hostSingle = new Set(
    [...HOST_TS.matchAll(/(?:route|regAuthor|regSupport)\('(\/[a-z/-]+)'/g)].map((m) => m[1]),
  );
  const clientSingle = [...TAB.matchAll(/(?:get|post)\('(\/[a-z/-]+)/g)].map((m) => m[1]);
  assert.deepEqual(clientSingle.filter((p) => !hostSingle.has(p)), [],
    'BackupTab 的单引号路径会触发 routes.test 前后端对齐失败');
});

test('128-T8 渲染：BackupTab 离线渲染 01–06 连号、06 节控件与 busy 禁用', () => {
  const tree = renderBackup();
  const secs = sectionsOf(tree);
  assert.deepEqual(secs.map((s) => s.n), ['01', '02', '03', '04', '05', '06'], '分节编号应 01–06 连续');
  assert.equal(secs[5].title, '历史回滚');
  const txt = textOf(tree);
  for (const must of ['立即完整备份', '读取历史快照', '先自动备份当前', '原快照不会删除/修改',
    'VACUUM INTO', '只覆盖当前数据目录', '不会带过去的']) {
    assert.ok(txt.includes(must), `渲染结果缺少「${must}」`);
  }
  const btns = buttonsOf(tree);
  const createBtn = btns.find((b) => b.label === '立即完整备份');
  assert.ok(createBtn, '缺「立即完整备份」按钮');
  assert.equal(createBtn.disabled, false, '非 busy 时应可点');

  const busyTree = renderBackup({ busy: true });
  const busyBtn = buttonsOf(busyTree).find((b) => b.label === '立即完整备份');
  assert.ok(busyBtn && busyBtn.disabled === true, 'busy 时「立即完整备份」应禁用');
});

test('128-T9 文档：USER-MANUAL 备份章节补历史回滚 / 快照 / 结构自检说明', () => {
  for (const must of [
    '历史回滚', '立即完整', '回滚到此快照', '原快照不会删除/修改',
    'VACUUM INTO', '取消回滚', '恢复后已重置授权', '知道了', '结构自检',
    '不会自动重建空库',
  ]) {
    assert.ok(MANUAL.includes(must), `用户手册缺少「${must}」`);
  }
});
