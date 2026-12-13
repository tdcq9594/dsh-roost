/**
 * 039 · 1.4 面板边界守护（纯源码结构断言，不碰渲染）。
 *
 * 1.4 要的「面板 ErrorBoundary」**早就实现了**（A11 第二轮对照）：
 *   · 每个页签各包一层（某个页签崩了不连累整页）；
 *   · 整页再包一层（连页签外壳崩了也还能显示一行错误）。
 *
 * 本任务只补这条守护：将来有人重排渲染结构、顺手把边界删了，
 * 这条用例要变红。断言前做**去空白归一**，格式调整不会误报。
 *
 * 跑法：node --test test/panel-boundary.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');
const squash = (s) => s.replace(/\s+/g, '');

test('T10 守护：面板两条 RenderBoundary 结构都在', () => {
  const s = squash(src);
  assert.ok(
    s.includes(squash("h(RenderBoundary, { key: 'tab:' + tab }")),
    '按页签的 RenderBoundary 不见了（某个页签崩了会连累整页）',
  );
  assert.ok(
    s.includes(squash('h(RenderBoundary, null, h(RoostPage))')),
    '整页的 RenderBoundary 不见了（连外壳崩了就没兜底）',
  );
});

test('T10b 守护：RenderBoundary 组件本身还在（不是只留了调用点）', () => {
  const s = squash(src);
  assert.ok(s.includes('classRenderBoundaryextendsReact.Component'), 'RenderBoundary 组件被删了');
});
