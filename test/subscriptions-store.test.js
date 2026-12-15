// 061 · 订阅中心 S2a 持久化存储（subscriptions-store）
//
// S1–S6：临时目录，不碰真实 dataDir。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SUB_ROUTES_FILE,
  SUB_DISPATCH_FILE,
  SUB_REPORTS_FILE,
  parseSubRoutes,
  parseSubDispatch,
  parseSubReports,
  createSubscriptionStore,
} from '../src/subscriptions-store.js';

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'roost-sub-store-'));
}

const sampleRoutes = {
  plans: {
    'bili:feed': {
      custom: true,
      routes: [{ mode: 'all', targets: ['["qq","b1","s1","group","g1"]'], chance: 100 }],
      bindings: { x: 'y' },
    },
  },
};
const sampleDispatch = {
  ledger: { k1: { done: true, ids: ['m1'], attempts: 1 } },
  one: { o1: { chosen: 'r1', expires: 123 } },
};
const sampleReports = [
  { at: 100, ids: ['m1'], room: 'r1', source: 'bili', feature: 'feed', name: '动态', ref: 'ref1', binding: '' },
];

test('S1 空目录 read() → 默认值，且不创建文件', () => {
  const dir = tmpDir();
  try {
    const store = createSubscriptionStore({ dirOf: () => dir });
    const got = store.read();
    assert.deepEqual(got, {
      routes: { plans: {} },
      dispatch: { ledger: {}, one: {} },
      reports: [],
    });
    assert.deepEqual(readdirSync(dir), [], '只读不写盘：目录里不该多出任何文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S2 write 三份文件写对名字、read() 往返相等', () => {
  const dir = tmpDir();
  try {
    const store = createSubscriptionStore({ dirOf: () => dir });
    assert.equal(store.write('routes', sampleRoutes), true);
    assert.equal(store.write('dispatch', sampleDispatch), true);
    assert.equal(store.write('reports', sampleReports), true);

    assert.equal(existsSync(join(dir, 'subscriptions.json')), true);
    assert.equal(existsSync(join(dir, 'subscription-dispatch.json')), true);
    assert.equal(existsSync(join(dir, 'subscription-reports.json')), true);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'subscriptions.json'), 'utf8')), sampleRoutes);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'subscription-dispatch.json'), 'utf8')), sampleDispatch);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'subscription-reports.json'), 'utf8')), sampleReports);

    assert.deepEqual(store.read(), {
      routes: sampleRoutes,
      dispatch: sampleDispatch,
      reports: sampleReports,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S3 坏 JSON → 默认值 + 日志，原文件字节不变', () => {
  const dir = tmpDir();
  try {
    for (const f of [SUB_ROUTES_FILE, SUB_DISPATCH_FILE, SUB_REPORTS_FILE]) {
      writeFileSync(join(dir, f), '{bad', 'utf8');
    }
    const before = {};
    for (const f of [SUB_ROUTES_FILE, SUB_DISPATCH_FILE, SUB_REPORTS_FILE]) {
      before[f] = readFileSync(join(dir, f));
    }
    const logs = [];
    const store = createSubscriptionStore({ dirOf: () => dir, log: (m) => logs.push(String(m)) });
    const got = store.read();
    assert.deepEqual(got, {
      routes: { plans: {} },
      dispatch: { ledger: {}, one: {} },
      reports: [],
    });
    assert.ok(logs.length >= 3, `三个坏文件都要记日志，实际 ${logs.length} 条`);
    assert.ok(logs.every((m) => m.includes('解析失败，按空库处理（原文件保留）')), logs.join('\n'));

    for (const f of [SUB_ROUTES_FILE, SUB_DISPATCH_FILE, SUB_REPORTS_FILE]) {
      assert.equal(existsSync(join(dir, f)), true, `${f} 不能被删除`);
      assert.deepEqual(readFileSync(join(dir, f)), before[f], `${f} 原文件字节必须不变`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S4 形状不对 → 默认值；plans 坏项丢弃、好项保留', () => {
  const dir = tmpDir();
  try {
    writeFileSync(join(dir, SUB_ROUTES_FILE), JSON.stringify({ plans: { s: 1, ok: sampleRoutes.plans['bili:feed'] } }), 'utf8');
    writeFileSync(join(dir, SUB_DISPATCH_FILE), JSON.stringify([]), 'utf8');
    writeFileSync(join(dir, SUB_REPORTS_FILE), JSON.stringify({ not: 'array' }), 'utf8');

    const store = createSubscriptionStore({ dirOf: () => dir });
    const got = store.read();
    assert.deepEqual(got.routes, { plans: { ok: sampleRoutes.plans['bili:feed'] } });
    assert.deepEqual(got.dispatch, { ledger: {}, one: {} });
    assert.deepEqual(got.reports, []);

    assert.deepEqual(parseSubRoutes([]), { plans: {} });
    assert.deepEqual(parseSubRoutes(null), { plans: {} });
    assert.deepEqual(parseSubRoutes({ plans: 5 }), { plans: {} });
    assert.deepEqual(parseSubRoutes({ plans: { s: 1, ok: { routes: [] } } }), { plans: { ok: { routes: [] } } });
    assert.deepEqual(parseSubDispatch({ ledger: 5, one: [] }), { ledger: {}, one: {} });
    assert.deepEqual(parseSubDispatch([]), { ledger: {}, one: {} });
    assert.deepEqual(parseSubReports('x'), []);
    assert.deepEqual(parseSubReports([null, 1, { at: 1 }]), [{ at: 1 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S5 write 失败返回 false、不抛（dirOf 抛错 / 目标是文件）', () => {
  const dir = tmpDir();
  try {
    const logs = [];
    const throwing = createSubscriptionStore({
      dirOf: () => { throw new Error('boom'); },
      log: (m) => logs.push(String(m)),
    });
    assert.equal(throwing.write('routes', sampleRoutes), false);
    assert.equal(throwing.write('dispatch', sampleDispatch), false);
    assert.equal(throwing.write('reports', sampleReports), false);
    assert.ok(logs.some((m) => m.includes('写入失败')));

    /** 父路径是文件 → mkdir/rename 必失败 */
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, 'x', 'utf8');
    const badDir = createSubscriptionStore({ dirOf: () => blocker });
    assert.equal(badDir.write('routes', sampleRoutes), false);
    assert.equal(existsSync(join(dir, SUB_ROUTES_FILE)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S6 三个文件名常量逐字断言', () => {
  assert.equal(SUB_ROUTES_FILE, 'subscriptions.json');
  assert.equal(SUB_DISPATCH_FILE, 'subscription-dispatch.json');
  assert.equal(SUB_REPORTS_FILE, 'subscription-reports.json');
});
