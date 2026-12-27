import test from 'node:test';
import assert from 'node:assert/strict';
import * as usage from '../src/ext-usage.js';

function session(enabled = () => true) {
  const logs = [];
  let listener;
  const off = usage.mountInstructionBudget({
    on(event, fn) {
      assert.equal(event, 'system-prompt/assemble');
      listener = fn;
      return () => { listener = null; };
    },
  }, { enabled, log: { warn: s => logs.push(s) } });
  const assemble = (result) => listener ? listener({}, {}, async () => result) : result;
  return { off, logs, assemble };
}

test('运行时 MCP 每条 4 KiB、合计 8 KiB，按码点裁剪，不改 tools、原始对象和其它段', async () => {
  const s = session();
  const persona = { name: 'persona', text: '原样保留'.repeat(900) };
  const raw = { sections: [
    { name: 'mcp:first', text: '私密🦜'.repeat(1024), order: 20 },
    persona,
    { name: 'mcp:second', text: 'a'.repeat(4096) },
    { name: 'mcp:third', text: 'z'.repeat(4096) },
  ], tools: [{}], contexts: [], meta: 42 };
  const out = await s.assemble(raw);
  const mcp = out.sections.filter(x => x !== persona);
  const bytes = mcp.map(x => Buffer.byteLength(x.text));
  assert.ok(bytes[0] <= 4096 && bytes[0] >= 4092);
  assert.equal(bytes[1], 4096);
  assert.ok(bytes.reduce((a, b) => a + b) <= 8192);
  assert.ok(mcp[0].text.isWellFormed());
  assert.equal(mcp[0].order, 20);
  assert.equal(out.sections[1], persona);
  assert.equal(out.tools, raw.tools);
  assert.equal(out.contexts, raw.contexts);
  assert.equal(out.meta, 42);
  assert.ok(raw.sections[0].text.length > mcp[0].text.length);
  await s.assemble(raw);
  assert.equal(s.logs.length, 1);
  assert.doesNotMatch(s.logs[0], /私密|first/);
  assert.match(s.logs[0], /10240|18432/);
});

test('会话间独立，关闭扩展说明时抑制指令；释放后恢复，非 MCP 内容不受影响', async () => {
  let enabled = false;
  const a = session(() => enabled);
  const b = session();
  const local = { name: 'ext:ok:usage', text: '说明' };
  const raw = { sections: [local, { name: 'mcp:ok', text: '小段' }] };
  assert.deepEqual((await a.assemble(raw)).sections, [local]);
  assert.equal(await b.assemble(raw), raw);
  enabled = true;
  assert.equal(await a.assemble(raw), raw);
  enabled = false;
  await a.off();
  assert.equal(await a.assemble(raw), raw);
  assert.equal(await b.assemble(null), null);
});

test('非法 MCP 段不执行延迟函数，空段不挤占预算，缺失 sections 原样放行', async () => {
  const s = session();
  const raw = { sections: [
    { name: 'mcp:bad', text: () => assert.fail('不可执行') },
    { name: 'mcp:empty', text: '' }, { name: 'mcp:ok', text: 'a'.repeat(4096) },
  ] };
  assert.deepEqual((await s.assemble(raw)).sections, raw.sections.slice(1));
  const legacy = { tools: [] };
  assert.equal(await s.assemble(legacy), legacy);
});

test('只扣实际保留的 UTF-8 字节，下一段可用余量，预算和重复告警随组装重置', async () => {
  const s = session();
  const first = { name: 'mcp:a', text: 'x'.repeat(4096) };
  const second = { name: 'mcp:b', text: 'y'.repeat(4095) + '𠮷' };
  const last = { name: 'mcp:c', text: 'z' };
  const raw = { sections: [first, second, last, { name: 'mcp:d', text: 'x' }] };
  const clipped = await s.assemble(raw);
  assert.deepEqual(clipped.sections, [first, { ...second, text: 'y'.repeat(4095) }, last]);
  assert.equal(clipped.sections[0], first);
  assert.equal(clipped.sections[2], last);
  const summary = 'MCP instructions：8197 → 8192 字节，移除 1 段';
  assert.deepEqual(s.logs, [summary]);
  const exact = { sections: [first, first] };
  assert.equal(await s.assemble(exact), exact);
  assert.deepEqual(await s.assemble(raw), clipped);
  assert.deepEqual(s.logs, [summary, summary]);
});
