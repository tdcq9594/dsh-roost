// 065 · 订阅中心 S3：面板「系统 → 订阅」只读页签（源码切片断言，剥注释）。
//
// P1–P8 全部只读 client-src/client.ts 与 test/routes.test.js 的源码文本，
// 不启动浏览器、不打接口。每个锚点找不到都显性 fail，避免「改了别处测试照绿」。
import { readClientSource } from './client-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

/** 剥掉块注释与行注释（保留换行与字符串），跳过字符串与转义 */
function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++; continue;
    }
    if (state === 'line') {
      out += ch === '\n' ? '\n' : ' ';
      if (ch === '\n') state = 'code';
      i++; continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i++; continue;
    }
    if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
    if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code';
    out += ch; i++;
  }
  return out;
}

const clientRaw = readClientSource('client-src/client.ts');
const client = stripComments(clientRaw);

/** 取 `SubscriptionsTab` 组件整段：从函数声明到下一个同缩进顶层函数 */
function subscriptionsSlice() {
  const start = client.indexOf('function SubscriptionsTab(');
  assert.ok(start >= 0, 'client-src/client.ts 里找不到 function SubscriptionsTab(');
  const end = client.indexOf('\n    function ', start + 10);
  assert.ok(end > start, '找不到 SubscriptionsTab 之后的顶层函数锚点');
  return client.slice(start, end);
}

/* ---------------- P1 页签登记：TABS + 系统分组 ---------------- */

test('P1 client.ts 的 TABS 含 subscriptions/订阅，系统分组 tabs 数组含 subscriptions', () => {
  const tabsStart = client.indexOf('const TABS = [');
  assert.ok(tabsStart >= 0, '找不到 const TABS = [');
  const tabsEnd = client.indexOf('\n    ]', tabsStart);
  assert.ok(tabsEnd > tabsStart, '找不到 TABS 数组结尾');
  const tabsSlice = client.slice(tabsStart, tabsEnd);
  assert.match(tabsSlice, /\['subscriptions',\s*'订阅'\]/, 'TABS 必须登记 [subscriptions, 订阅]');

  const navStart = client.indexOf('const NAV_GROUPS = [');
  assert.ok(navStart >= 0, '找不到 const NAV_GROUPS = [');
  const navEnd = client.indexOf('\n    ]', navStart);
  assert.ok(navEnd > navStart, '找不到 NAV_GROUPS 数组结尾');
  const navSlice = client.slice(navStart, navEnd);
  const sys = navSlice.match(/id:\s*'system'[\s\S]*?tabs:\s*\[([^\]]*)\]/);
  assert.ok(sys, 'NAV_GROUPS 里找不到 id: system 分组');
  assert.ok(/'subscriptions'/.test(sys[1]), '系统分组 tabs 数组必须含 subscriptions');

  /** 渲染分发必须把 subscriptions 挂到 SubscriptionsTab，不能只是登记了页签没内容 */
  assert.match(client, /tab\s*===\s*'subscriptions'\s*\?\s*h\(SubscriptionsTab/, '页签渲染分发缺 subscriptions → SubscriptionsTab');
});

/* ---------------- P2 两个只读接口都消费 ---------------- */

test('P2 组件里请求了 /subscriptions/board 与 /subscriptions/targets', () => {
  const sub = subscriptionsSlice();
  assert.ok(sub.includes("'/subscriptions/board'"), '组件切片缺 /subscriptions/board 请求');
  assert.ok(sub.includes("'/subscriptions/targets'"), '组件切片缺 /subscriptions/targets 请求');
  assert.match(sub, /get\('\/subscriptions\/board'\)/, '/subscriptions/board 必须走既有 get() 助手');
  assert.match(sub, /get\('\/subscriptions\/targets'\)/, '/subscriptions/targets 必须走既有 get() 助手');
});

/* ---------------- P3 投递方式文案与 mode 分支 ---------------- */

test('P3 投递方式有「随机选一」「每次推送」，且按 mode === one 分支', () => {
  const sub = subscriptionsSlice();
  assert.ok(sub.includes('随机选一'), '缺「随机选一」文案');
  assert.ok(sub.includes('每次推送'), '缺「每次推送」文案');
  assert.match(sub, /mode\s*===\s*'one'/, '必须按 mode === \'one\' 分支');
  assert.match(sub, /mode\s*===\s*'one'\s*\?\s*'one'\s*:\s*'all'/, 'mode 归一化分支形状不对');
});

/* ---------------- P4 已暂停分支 ---------------- */

test('P4 有「已暂停」徽章与 paused 渲染分支', () => {
  const sub = subscriptionsSlice();
  assert.ok(sub.includes('已暂停'), '缺「已暂停」徽章文案');
  assert.match(sub, /paused/, '缺 paused 判断');
  assert.match(sub, /paused\s*\?\s*h\([^)]*'已暂停'/, 'paused 为真时要渲染「已暂停」徽章');
});

/* ---------------- P5 空态 / 错误态 / 加载态 / 刷新与重试 ---------------- */

test('P5 有空态、错误态渲染 + 重试/刷新按钮', () => {
  const sub = subscriptionsSlice();
  assert.ok(sub.includes('还没有来源接入'), '缺空态文案「还没有来源接入」');
  assert.match(sub, /error\s*\?/, '缺 error 条件渲染');
  assert.ok(sub.includes('读不到订阅看板'), '缺错误态文案');
  assert.ok(sub.includes('重试'), '缺重试按钮文案');
  assert.ok(sub.includes('刷新'), '缺刷新按钮文案');
  assert.ok(sub.includes('正在读订阅看板'), '缺加载中态文案');
  /** 刷新/重试都重新调 load()（重新拉两个接口） */
  assert.match(sub, /onClick:\s*\(\)\s*=>\s*load\(\)/, '刷新/重试按钮必须重新调用 load()');
});

/* ---------------- P6 targets 失败降级，不把整页置错 ---------------- */

test('P6 targets 请求失败降级为空映射，不把整页置错', () => {
  const sub = subscriptionsSlice();
  const idx = sub.indexOf("get('/subscriptions/targets')");
  assert.ok(idx >= 0, '找不到 targets 请求');
  const call = sub.slice(idx, idx + 80).match(/get\('\/subscriptions\/targets'\)\s*\.catch\(\s*\(\)\s*=>\s*null\s*\)/);
  assert.ok(call, 'targets 请求必须带 catch 降级');
  const seg = sub.slice(idx, idx + call[0].length);
  assert.equal(seg.includes('setError'), false, 'targets 失败路径里不许 setError（不把整页置错）');
  /** label 非空才进映射；空 label 回退 roomKey */
  assert.match(sub, /it\.label/, '必须读取 targets 的 label 字段');
  assert.match(sub, /targets\[key\]/, '必须按 roomKey 查 label 映射');
});

/* ---------------- P7 只读：组件切片内无写操作 ---------------- */

test('P7 只读：组件切片内无 POST/patch/remove 之类写操作调用', () => {
  const sub = subscriptionsSlice();
  const bad = [];
  const writeCall = /(?:^|[^A-Za-z0-9_$])(post|patch|put|delete|remove)\s*\(/;
  const m = sub.match(writeCall);
  if (m) bad.push(m[0].trim());
  const methodWrite = /method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)['"]/i;
  const m2 = sub.match(methodWrite);
  if (m2) bad.push(m2[0]);
  assert.deepEqual(bad, [], `订阅页签只读，不许出现写操作调用：${bad.join(' | ')}`);
});

/* ---------------- P8 routes.test.js 移除两项豁免 ---------------- */

test('P8 routes.test.js 的 NO_PANEL_ENTRY 不再含 /subscriptions/board 与 /subscriptions/targets', () => {
  const routesSrc = read('./routes.test.js');
  const start = routesSrc.indexOf('const NO_PANEL_ENTRY = [');
  assert.ok(start >= 0, 'routes.test.js 里找不到 NO_PANEL_ENTRY');
  const end = routesSrc.indexOf(']', start);
  assert.ok(end > start, '找不到 NO_PANEL_ENTRY 数组结尾');
  const list = routesSrc.slice(start, end);
  assert.ok(list.includes("'/channels'"), 'NO_PANEL_ENTRY 切片锚点不对（应仍含 /channels）');
  assert.equal(list.includes('/subscriptions/board'), false, 'NO_PANEL_ENTRY 不应再含 /subscriptions/board');
  assert.equal(list.includes('/subscriptions/targets'), false, 'NO_PANEL_ENTRY 不应再含 /subscriptions/targets');
  /** 豁免移除后，守卫要求的前端字面量必须真的在 client.ts 里 */
  assert.ok(client.includes("'/subscriptions/board"), 'client.ts 缺 /subscriptions/board 字面量，routes 守卫会红');
  assert.ok(client.includes("'/subscriptions/targets"), 'client.ts 缺 /subscriptions/targets 字面量，routes 守卫会红');
});
