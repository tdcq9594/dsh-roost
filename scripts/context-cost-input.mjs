/** 离线测量只读 JSON。附加定义随宿主裁剪，实发清单按原有集合独立计量。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

function nonBlank(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function parametersOf(tool) {
  const parameters = tool.parameters ?? tool.input_schema ?? tool.inputSchema;
  if (!parameters || Array.isArray(parameters)) return;
  if (typeof parameters === 'object') return parameters;
}

function normalize(entry, index) {
  const tool = entry?.function ?? entry ?? {};
  const { name, description } = tool;
  const parameters = parametersOf(tool);
  const label = `第 ${index + 1} 个工具`;
  assert.ok(nonBlank(name) && name.trim() === name, label + '缺少有效名称');
  assert.ok(nonBlank(description), label + '缺少说明');
  assert.ok(parameters, label + '缺少参数对象');
  return { name, description, parameters };
}

export function readDefinitions(json) {
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    throw new Error('工具清单必须为 JSON');
  }
  const entries = Array.isArray(data) ? data : data?.tools;
  assert.ok(Array.isArray(entries) && entries.length, '工具清单须为非空数组');
  const definitions = entries.map(normalize);
  const names = new Set(definitions.map(d => d.name));
  assert.equal(names.size, entries.length, '清单内工具名重复');
  return definitions;
}

function toolInput(options) {
  const { tools, 'extra-tools': extra } = options;
  assert.ok(!(tools && extra), '实发清单与附加定义不能同时使用');
  const expected = Number(options['expect-count']);
  assert.ok(Number.isSafeInteger(expected) && expected > 0, '提供工具时请指定 --expect-count 正整数');
  const raw = readFileSync(tools ?? extra);
  const definitions = readDefinitions(raw.toString('utf8'));
  const metadata = {
    mode: tools ? 'supplied-list' : 'mounted-with-extras',
    inputCount: definitions.length,
    inputSHA256: createHash('sha256').update(raw).digest('hex'),
  };
  return { expected, metadata, supplied: tools ? definitions : undefined, extras: tools ? [] : definitions };
}

function hostEntry(root) {
  const host = root ? pathToFileURL(resolve(root, 'src/host.js')) : new URL('../src/host.js', import.meta.url);
  // 仅检出 src/ 会让宿主静默回退到空人格，导致两边稳定段不可比。
  for (const file of ['package.json', 'personas/default.md']) {
    assert.ok(existsSync(new URL('../' + file, host)), '宿主检出不完整，缺少 ' + file);
  }
  return host.href;
}

export function measurementOptions(args) {
  const { values } = parseArgs({ args, options: {
    'host-root': { type: 'string' },
    'extra-tools': { type: 'string' },
    tools: { type: 'string' },
    'expect-count': { type: 'string' },
  } });
  for (const key of Object.keys(values)) assert.ok(nonBlank(values[key]), '--' + key + ' 不能为空');
  const target = hostEntry(values['host-root']);
  if (values.tools || values['extra-tools']) return { target, input: toolInput(values) };
  assert.equal(values['expect-count'], undefined, '--expect-count 需配合 --tools 或 --extra-tools');
  return { target };
}
