import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildQqToolDefs } from '../src/qq-tools.js';
import { measurementOptions, readDefinitions } from '../scripts/context-cost-input.mjs';

const script = fileURLToPath(new URL('../scripts/measure-context-cost.mjs', import.meta.url));
const defs = buildQqToolDefs({}).filter(d => ['qq_send', 'qq_close'].includes(d.name))
  .map(({ name, description, parameters }) => ({ name, description, parameters }));

function run(t, input, count, mode = '--tools') {
  const dir = mkdtempSync(join(tmpdir(), 'context-cost-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'tools.json');
  writeFileSync(file, JSON.stringify(input));
  const args = [script, mode, file, '--expect-count', String(count)];
  return execFileSync(process.execPath, args, { encoding: 'utf8', stdio: 'pipe', timeout: 45000 });
}

test('工具输入兼容原生、function 和 MCP 格式，保留嵌套参数', () => {
  assert.equal(defs.length, 2);
  const wrapped = defs.map(def => ({ type: 'function', function: def }));
  const mcp = defs.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }));
  for (const input of [defs, { tools: wrapped }, mcp]) {
    assert.deepEqual(readDefinitions(JSON.stringify(input)), defs);
  }
});

test('拒绝空表、重复名、残缺定义与不明确的计量模式', () => {
  const [def] = defs;
  assert.throws(() => readDefinitions('bad json'), /必须为 JSON/);
  assert.throws(() => readDefinitions('[]'), /非空数组/);
  assert.throws(() => readDefinitions(JSON.stringify([def, def])), /工具名重复/);
  for (const change of [{ name: ' ' }, { description: '' }, { parameters: [] }, { parameters: null }]) {
    assert.throws(() => readDefinitions(JSON.stringify([{ ...def, ...change }])), /第 1 个工具/);
  }
  assert.throws(() => measurementOptions(['--tools', 'a', '--extra-tools', 'b']), /不能同时/);
  assert.throws(() => measurementOptions(['--extra-tools', 'a']), /expect-count/);
});

test('完整清单只计传入的定义，不叠加宿主工具，不回显说明或参数', t => {
  const raw = run(t, { tools: defs }, 2);
  const { toolInput, scenarios } = JSON.parse(raw);
  const group = scenarios['owner-group'];
  assert.equal(toolInput.mode, 'supplied-list');
  assert.equal(toolInput.inputCount, 2);
  assert.equal(group.toolCount, 2);
  assert.deepEqual(Object.keys(group.tools), ['qq_close', 'qq_send']);
  assert.equal(group.toolTotal.chars, [...JSON.stringify(defs)].length);
  assert.ok(!raw.includes(defs[0].description));
  assert.ok(!raw.includes(JSON.stringify(defs[0].parameters)));
});

test('工具数不符时拒绝输出，不能把小池当成 63 个工具', t => {
  assert.throws(() => run(t, defs, 63), /主人群聊工具数与预期不符/);
});

test('附加定义参与实际裁剪，其他工具和安全段不变', t => {
  // qq-bot-roost-plugins ad417bb，douyin 1.1.0 的 tools/list 只读工具。
  const extra = {
    name: 'mcp__douyin__recent',
    description: '查最近刷过的抖音视频及真实链接。有人问刚才刷了什么、要分享或评论刚看过的视频时先用；没有记录就如实说。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
  const baseline = execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 45000 });
  const group = JSON.parse(baseline).scenarios['owner-group'];
  const result = JSON.parse(run(t, [extra], group.toolCount + 1, '--extra-tools'));
  const owner = result.scenarios['owner-group'];
  assert.equal(result.toolInput.mode, 'mounted-with-extras');
  assert.equal(owner.guardSHA256, group.guardSHA256);
  const { [extra.name]: added, ...others } = owner.tools;
  assert.equal(added.description.chars, [...extra.description].length);
  assert.deepEqual(others, group.tools);
});

test('附加工具与宿主重名时拒绝计量', t => {
  assert.throws(() => run(t, defs, 63, '--extra-tools'), /附加工具与宿主工具名重复/);
});

test('只检出宿主代码而缺少默认人格时拒绝计量', t => {
  const dir = mkdtempSync(join(tmpdir(), 'context-cost-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'package.json'), '{}');
  assert.throws(() => measurementOptions(['--host-root', dir]), /缺少 personas\/default\.md/);
});
