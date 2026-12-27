/**
 * U41 批 B · `persona_view_reference_images` 工具与静态短提示测试。
 *
 * 覆盖 T1–T8 + H4：
 *   T1 未注入 personaRefs 不挂工具（既有清单不变）
 *   T2 schema 仅 limit（整数 1–5），无 path/url/id/persona 参数
 *   T3 limit 缺省 3、夹取 1–5
 *   T4 先 text 后 image blocks；空态 ok:true,count:0
 *   T5 非 owner/admin（member/helper 等）被拒
 *   T6 每轮最多 1 次（空态也计次），换轮可再调
 *   T7 坏图/缺失/失败跳过；全坏 ok:false 不抛
 *   T8 文案不含路径/URL/文件名；经 truncateToolContent(4096) 不丢图片块
 *   H4 模型不能收图 → 拒且不带 blocks；能收图 → 经 admitPromptContent 注入附件块；
 *      有图才注入静态短提示（≤120 字，含工具名与禁普通聊天），无图不注入
 */
import { readClientSource } from './client-source.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as toolsMod from '../src/tools.js';
import { truncateToolContent } from '../src/ext-usage.js';

const { buildToolDefs, registerMemoryTools, PERSONA_REFS_HINT } = toolsMod;

const PNG_MIME = 'image/png';
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngBuf = (tag = 'a') => Buffer.concat([PNG_HEAD, Buffer.from(`IHDR-${tag}`, 'utf8')]);
const blockOf = (id) => ({ type: 'image', attachment: { attachmentId: `att-${id}`, mime: PNG_MIME } });

function mkRig(opts = {}) {
  const calls = [];
  const logs = [];
  let bucket = opts.bucket ?? 'owner';
  let turnKey = opts.turnKey ?? 'turn-1';
  let sees = opts.seesImage ?? true;
  let refs = opts.refs ?? [{ id: 'a', mime: PNG_MIME, buffer: pngBuf('a') }];
  const adapter = {
    readRefs(limit) {
      calls.push(['readRefs', limit]);
      if (typeof refs === 'function') return refs(limit);
      return Array.isArray(refs) ? refs.slice(0, limit) : [];
    },
    modelSeesImage: async () => {
      calls.push(['modelSeesImage']);
      return sees;
    },
    shrinkImage: async (buf, mime) => {
      calls.push(['shrinkImage', buf.length, mime]);
      return opts.shrink ? opts.shrink(buf, mime) : null;
    },
    admitPromptContent: async (items) => {
      calls.push(['admitPromptContent', items]);
      if (opts.admit) return opts.admit(items);
      return items.map((_it, i) => blockOf(`${calls.length}-${i}`));
    },
    turnKeyOf: () => turnKey,
    personaIdOf: () => 'p1',
    log: (m) => logs.push(String(m)),
    ...(opts.over || {}),
  };
  const base = {
    journal: {},
    graphOf: () => ({}),
    callerOf: () => ({ bucket, chatId: 'c1', kind: 'group' }),
    cfgOf: () => ({ memory: { tools: true }, chat: { tools: true } }),
  };
  const defs = buildToolDefs(opts.inject === false ? base : { ...base, personaRefs: adapter });
  const tool = defs.find((d) => d.name === 'persona_view_reference_images');
  return {
    base,
    adapter,
    defs,
    tool,
    calls,
    logs,
    setBucket: (b) => { bucket = b; },
    setTurnKey: (k) => { turnKey = k; },
    setSees: (v) => { sees = v; },
    setRefs: (v) => { refs = v; },
  };
}

test('T1 未注入 personaRefs 不挂工具，既有工具清单不变', async () => {
  const plain = buildToolDefs({
    journal: {},
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'c1' }),
    cfgOf: () => ({ memory: { tools: true }, chat: { tools: true } }),
  });
  const names = plain.map((d) => d.name);
  assert.equal(names.includes('persona_view_reference_images'), false, '未注入时不应出现该工具');

  const r = mkRig();
  assert.ok(r.tool, '注入 personaRefs 后应挂上工具');
  const withNames = r.defs.map((d) => d.name);
  assert.deepEqual(
    withNames.filter((n) => n !== 'persona_view_reference_images'),
    names,
    '除新增工具外既有工具清单不变',
  );

  /** registerMemoryTools 必须把可选 personaRefs 透传进去 */
  const rightMake = () => ({
    ctx: {
      tools: {
        register: () => () => {},
        schemas: () => [],
      },
    },
  });
  const noReg = await registerMemoryTools({
    agent: rightMake(),
    journal: {},
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'c1' }),
    cfgOf: () => ({ memory: { tools: true }, chat: { tools: true } }),
  });
  assert.equal(noReg.ok, true);
  assert.equal(noReg.names.includes('persona_view_reference_images'), false);

  const yesReg = await registerMemoryTools({
    agent: rightMake(),
    journal: {},
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'c1' }),
    cfgOf: () => ({ memory: { tools: true }, chat: { tools: true } }),
    personaRefs: r.adapter,
  });
  assert.equal(yesReg.ok, true);
  assert.equal(yesReg.names.includes('persona_view_reference_images'), true);
});

test('T2 schema 只有 limit（整数 1–5），无 path/url/id/persona 参数', () => {
  const { tool } = mkRig();
  assert.deepEqual(Object.keys(tool.parameters), ['limit']);
  const lim = tool.parameters.limit;
  assert.equal(lim.type, 'integer');
  assert.equal(Object.hasOwn(lim, 'minimum'), false, 'DSH value-schema DSL 不支持 minimum');
  assert.equal(Object.hasOwn(lim, 'maximum'), false, 'DSH value-schema DSL 不支持 maximum');
  assert.match(lim.description, /1–5/);
  assert.match(lim.description, /默认 3/);
  assert.equal(Object.hasOwn(lim, 'required'), false);
  for (const forbidden of ['path', 'url', 'id', 'imageId', 'persona', 'personaId', 'seq', 'file']) {
    assert.equal(Object.hasOwn(tool.parameters, forbidden), false, `不得接收 ${forbidden}`);
  }
  assert.match(tool.description, /人设参考图/);
  assert.match(tool.description, /立绘|三视图/);
  assert.match(tool.description, /普通聊天/);
  assert.match(tool.description, /禁止调用/);
  assert.equal(typeof tool.output?.render, 'function');
});

test('T3 limit 缺省 3、夹取 1–5', async () => {
  const refs = Array.from({ length: 5 }, (_, i) => ({ id: 'x' + i, mime: PNG_MIME, buffer: pngBuf('x' + i) }));
  const r = mkRig({ refs });
  await r.tool.execute({});
  r.setTurnKey('turn-2');
  await r.tool.execute({ limit: 9 });
  r.setTurnKey('turn-3');
  await r.tool.execute({ limit: 2 });
  r.setTurnKey('turn-4');
  await r.tool.execute({ limit: 0 });
  r.setTurnKey('turn-5');
  await r.tool.execute({ limit: -3 });
  r.setTurnKey('turn-6');
  await r.tool.execute({ limit: '4' });
  const got = r.calls.filter((c) => c[0] === 'readRefs').map((c) => c[1]);
  assert.deepEqual(got, [3, 5, 2, 1, 1, 4]);
});

test('T4 先 text 后 image blocks；空态 ok:true,count:0', async () => {
  const r = mkRig({
    refs: [
      { id: 'a', mime: PNG_MIME, buffer: pngBuf('a') },
      { id: 'b', mime: PNG_MIME, buffer: pngBuf('b') },
    ],
  });
  const res = await r.tool.execute({ limit: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.count, 2);
  assert.equal(Array.isArray(res.blocks) && res.blocks.length, 2);
  assert.deepEqual(res.labels, ['persona-ref-1', 'persona-ref-2']);
  const rendered = r.tool.output.render({}, res);
  assert.equal(rendered.length, 3);
  assert.equal(rendered[0].type, 'text');
  assert.equal(rendered[0].text, res.text);
  assert.equal(rendered[1].type, 'image');
  assert.equal(rendered[2].type, 'image');
  assert.ok(rendered[1].attachment?.attachmentId);
  assert.ok(rendered[2].attachment?.attachmentId);

  const e = mkRig({ refs: [] });
  const empty = await e.tool.execute({});
  assert.equal(empty.ok, true);
  assert.equal(empty.count, 0);
  assert.equal(empty.text, '当前人格未配置可用的人设参考图。');
  assert.equal(Object.hasOwn(empty, 'blocks'), false);
  assert.deepEqual(e.tool.output.render({}, empty), [{ type: 'text', text: empty.text }]);
  assert.equal(e.calls.some((c) => c[0] === 'admitPromptContent'), false);
});

test('T5 非 owner/admin（member/helper 等）被拒；owner/admin 放行', async () => {
  for (const b of ['member', 'helper', 'chat', 'guest', '']) {
    const r = mkRig({ bucket: b });
    const res = await r.tool.execute({});
    assert.equal(res.ok, false);
    assert.equal(res.message, '读取参考图只对主人和管理员开放');
    assert.equal(Object.hasOwn(res, 'blocks'), false);
    assert.equal(r.calls.length, 0, '被拒时不应调用任何适配器');
  }
  for (const b of ['owner', 'admin']) {
    const r = mkRig({ bucket: b });
    const res = await r.tool.execute({});
    assert.equal(res.ok, true);
    assert.equal(res.count, 1);
  }
});

test('T6 每轮最多 1 次（空态也计次），换轮后可再调', async () => {
  const r = mkRig();
  assert.equal((await r.tool.execute({})).ok, true);
  const second = await r.tool.execute({});
  assert.equal(second.ok, false);
  assert.match(second.message, /这一轮已经/);
  assert.equal(r.calls.filter((c) => c[0] === 'readRefs').length, 1);
  r.setTurnKey('turn-2');
  assert.equal((await r.tool.execute({})).ok, true);

  const e = mkRig({ refs: [] });
  assert.equal((await e.tool.execute({})).ok, true);
  const again = await e.tool.execute({});
  assert.equal(again.ok, false);
  assert.equal(e.calls.filter((c) => c[0] === 'readRefs').length, 1);
});

test('T7 坏图/缺失/失败跳过；全坏 ok:false 不抛', async () => {
  const good = pngBuf('good');
  const throwBuf = pngBuf('throw');
  const refs = [
    { id: 'bad1', mime: PNG_MIME, buffer: null },
    { id: 'bad2', mime: 'image/gif', buffer: pngBuf('gif') },
    { id: 'bad3', mime: PNG_MIME, buffer: Buffer.alloc(0) },
    { id: 'good', mime: PNG_MIME, buffer: good },
    { id: 'throw', mime: PNG_MIME, buffer: throwBuf },
  ];
  const r = mkRig({
    refs,
    admit: (items) => {
      if (items[0].data === throwBuf.toString('base64')) throw new Error('登记炸了');
      return [blockOf('good')];
    },
  });
  const res = await r.tool.execute({ limit: 5 });
  assert.equal(res.ok, true);
  assert.equal(res.count, 1);
  assert.equal(res.blocks.length, 1);
  assert.equal(r.calls.filter((c) => c[0] === 'admitPromptContent').length, 2, '只对合法图尝试登记');

  const allBad = mkRig({
    refs: [{ id: 'bad', mime: PNG_MIME, buffer: null }],
    admit: () => [],
  });
  const bad = await allBad.tool.execute({});
  assert.equal(bad.ok, false);
  assert.match(bad.text || '', /读取人设参考图失败/);
  assert.equal(Object.hasOwn(bad, 'blocks'), false);

  const throwRead = mkRig({ over: { readRefs: () => { throw new Error('磁盘坏了'); } } });
  const tr = await throwRead.tool.execute({});
  assert.equal(tr.ok, false);
  assert.match(tr.text || '', /读取人设参考图失败/);
  assert.doesNotMatch(JSON.stringify(tr), /磁盘坏了/);

  const big = Buffer.alloc(1024 * 1024 + 64, 7);
  const shrinkFail = mkRig({ refs: [{ id: 'big', mime: PNG_MIME, buffer: big }], shrink: () => null });
  const sr = await shrinkFail.tool.execute({});
  assert.equal(sr.ok, false);
  assert.equal(shrinkFail.calls.some((c) => c[0] === 'shrinkImage'), true);
  assert.equal(shrinkFail.calls.some((c) => c[0] === 'admitPromptContent'), false);
});

test('T8 文案不含路径/URL/文件名；经 truncateToolContent(4096) 不丢图片块', async () => {
  const refs = Array.from({ length: 5 }, (_, i) => ({
    id: 'r' + i,
    note: `备注${i}`,
    mime: PNG_MIME,
    buffer: pngBuf('r' + i),
  }));
  const r = mkRig({ refs });
  const res = await r.tool.execute({ limit: 5 });
  assert.equal(res.ok, true);
  assert.equal(res.count, 5);
  const rendered = r.tool.output.render({}, res);
  const leak = /[A-Za-z]:[\\/]|\/personas\/|\.png\b|\.jpg\b|\.webp\b|https?:\/\//i;
  assert.doesNotMatch(rendered[0].text, leak);
  assert.doesNotMatch(JSON.stringify({ ...res, blocks: undefined }), leak);
  const cut = truncateToolContent(rendered, 4096);
  assert.equal(cut.truncated, false);
  assert.equal(cut.content.length, 6);
  assert.equal(cut.content.filter((b) => b.type === 'image').length, 5);
  assert.deepEqual(cut.content, rendered);
});

test('H4a 模型不能收图 → 拒且不带 blocks；能收图 → 经 admitPromptContent 注入（>1MB 先 shrinkImage）', async () => {
  const no = mkRig({ seesImage: false });
  const r1 = await no.tool.execute({});
  assert.equal(r1.ok, false);
  assert.equal(r1.message, '当前模型不支持图片输入，看不了人设参考图');
  assert.equal(Object.hasOwn(r1, 'blocks'), false);
  assert.equal(no.calls.some((c) => c[0] === 'admitPromptContent'), false);
  assert.equal(no.calls.some((c) => c[0] === 'readRefs'), false);
  const renderedNo = no.tool.output.render({}, r1);
  assert.deepEqual(renderedNo, [{ type: 'text', text: r1.message }]);

  const yes = mkRig();
  const r2 = await yes.tool.execute({});
  assert.equal(r2.ok, true);
  const admit = yes.calls.find((c) => c[0] === 'admitPromptContent');
  assert.ok(admit, '应经 adapters.admitPromptContent 登记');
  assert.deepEqual(admit[1], [{
    type: 'image',
    data: pngBuf('a').toString('base64'),
    mediaType: PNG_MIME,
  }]);
  const renderedYes = yes.tool.output.render({}, r2);
  assert.equal(renderedYes[1].attachment.attachmentId, r2.blocks[0].attachment.attachmentId);

  const big = Buffer.alloc(1024 * 1024 + 64, 7);
  const shrunk = pngBuf('small');
  const s = mkRig({
    refs: [{ id: 'big', mime: PNG_MIME, buffer: big }],
    shrink: () => ({ buf: shrunk, mediaType: 'image/jpeg' }),
  });
  const r3 = await s.tool.execute({});
  assert.equal(r3.ok, true);
  const sh = s.calls.find((c) => c[0] === 'shrinkImage');
  assert.ok(sh, '原图 >1MB 应先压缩');
  assert.equal(sh[1], big.length);
  assert.equal(sh[2], PNG_MIME);
  const sadm = s.calls.find((c) => c[0] === 'admitPromptContent');
  assert.deepEqual(sadm[1], [{
    type: 'image',
    data: shrunk.toString('base64'),
    mediaType: 'image/jpeg',
  }]);
});

test('H4b 有图才注入静态短提示（≤120 字，含工具名与禁普通聊天），无图不注入', () => {
  assert.equal(typeof PERSONA_REFS_HINT, 'string');
  assert.ok([...PERSONA_REFS_HINT].length <= 120, `短提示应 ≤120 字，实际 ${[...PERSONA_REFS_HINT].length}`);
  assert.match(PERSONA_REFS_HINT, /persona_view_reference_images/);
  assert.match(PERSONA_REFS_HINT, /普通闲聊|普通聊天/);
  assert.match(PERSONA_REFS_HINT, /表情包/);
  assert.match(PERSONA_REFS_HINT, /严禁/);
  assert.doesNotMatch(PERSONA_REFS_HINT, /[A-Za-z]:[\\/]|\/personas\/|\.png|https?:\/\//);
  assert.doesNotMatch(PERSONA_REFS_HINT, /\d+\s*张|\$\{/);

  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(host, /import \{[^}]*PERSONA_REFS_HINT[^}]*\} from '\.\/tools\.js';/);
  assert.match(host, /personaRefs:\s*\{/);
  assert.match(host, /readRefs:\s*\(limit\)\s*=>/);
  assert.match(host, /personaRefs\.readRefsForTool/);
  assert.match(host, /modelSeesImage:\s*\(\)\s*=>\s*galleryModelSeesImage\(\)/);
  assert.match(host, /shrinkImage:\s*async/);
  assert.match(host, /admitPromptContent/);
  assert.match(host, /turnKeyOf:\s*\(\)\s*=>\s*qqTurn\.get/);

  const iSees = host.indexOf('const galleryModelSeesImage = async () =>');
  const iReg = host.indexOf('registerMemoryTools({');
  assert.ok(iSees > 0 && iReg > 0 && iSees < iReg, 'galleryModelSeesImage 应在 registerMemoryTools 之前声明（真复用）');
  assert.match(host, /r\.names\.includes\('persona_view_reference_images'\)\)\s*personaRefsToolOn = true/);

  const start = host.indexOf("name: 'roost-persona-refs'");
  assert.ok(start > 0, '应有 roost-persona-refs 提示 context');
  const slice = host.slice(start, start + 900);
  assert.match(slice, /PERSONA_REFS_HINT/);
  assert.match(slice, /personaRefsToolOn/);
  assert.match(slice, /personaRefs\.list\(/);
  assert.match(slice, /reference !== false/);
  assert.match(slice, /return ''/);
  assert.match(slice, /\? PERSONA_REFS_HINT : ''/);

  const client = readClientSource('client-src/client.ts');
  assert.match(client, /persona_view_reference_images/);
  assert.match(client, /tools: null/);
});
