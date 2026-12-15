/**
 * 059 · readBody 中文跨包乱码修复（Buffer 拼接后再 UTF-8 解码）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { readJsonBody } from '../src/http-body.js';

/** 把字符串按 utf8 字节切成固定大小的 Buffer 分片（模拟 TCP 任意分包） */
function splitBytes(text, size) {
  const buf = Buffer.from(text, 'utf8');
  const chunks = [];
  for (let i = 0; i < buf.length; i += size) chunks.push(buf.subarray(i, i + size));
  return chunks;
}

async function* genOf(chunks) {
  for (const c of chunks) yield c;
}

test('T1 中文跨 chunk：逐字节切分后解析结果逐字正确', async () => {
  const obj = { t: '你好世界，中文不碎' };
  const chunks = splitBytes(JSON.stringify(obj), 1);
  const got = await readJsonBody(genOf(chunks));
  assert.deepEqual(got, obj);
});

test('T2 4 字节 emoji 跨 chunk：2+2 切分后解析结果逐字正确', async () => {
  const obj = { t: '😀🎉' };
  const chunks = splitBytes(JSON.stringify(obj), 2);
  const got = await readJsonBody(genOf(chunks));
  assert.deepEqual(got, obj);
});

test('T3 字符串 chunk 兜底：中间件预读转成 string 也能正确解析', async () => {
  const obj = { t: '中文分片' };
  const text = JSON.stringify(obj);
  async function* chars() {
    for (const ch of text) yield ch;
  }
  const got = await readJsonBody(chars());
  assert.deepEqual(got, obj);
});

test('T4 空体与坏体：空 / 坏 JSON / 读流中断都返回 {} 且不抛', async () => {
  assert.deepEqual(await readJsonBody(genOf([])), {});
  assert.deepEqual(await readJsonBody(genOf([Buffer.from('not json')])), {});

  async function* broken() {
    const full = Buffer.from(JSON.stringify({ t: '一半就断' }), 'utf8');
    yield full.subarray(0, 5);
    throw new Error('connection reset');
  }
  assert.deepEqual(await readJsonBody(broken()), {});
});

test('T5 对照组：旧写法 s += c 在同一组切法下确实碎（证明输入有鉴别力）', () => {
  const obj = { t: '你好世界，中文不碎' };
  const chunks = splitBytes(JSON.stringify(obj), 1);
  function oldDecode(list) {
    let s = '';
    for (const c of list) s += c;
    return s;
  }
  const oldText = oldDecode(chunks);
  const goodText = Buffer.concat(chunks).toString('utf8');
  assert.notEqual(oldText, goodText, '旧写法应把跨字节汉字解碎');
  assert.ok(oldText.includes('\uFFFD'), '旧写法应产生 U+FFFD 替换字符');

  let threw = false;
  let parsed;
  try {
    parsed = JSON.parse(oldText);
  } catch {
    threw = true;
  }
  assert.ok(threw || parsed?.t !== obj.t, '旧写法解析结果应不正确');
});

/** 剥掉 // 行注释与 /* 块注释（保留字符串字面量） */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let quote = null;
  while (i < n) {
    const ch = src[i];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < n) out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    out += ch;
    i++;
  }
  return out;
}

test('T6 源码切片断言：host.ts 的 readBody 已委托 http-body.ts，且无 s += c', () => {
  const hostSrc = stripComments(
    readFileSync(fileURLToPath(new URL('../ts-src/host.ts', import.meta.url)), 'utf8'),
  );
  const start = hostSrc.indexOf('const readBody = async (req)');
  assert.ok(start >= 0, '找不到 readBody 段');
  const end = hostSrc.indexOf('};', start);
  assert.ok(end >= 0, '找不到 readBody 段');
  const seg = hostSrc.slice(start, end);
  assert.ok(seg.includes('readJsonBody(req)'), 'readBody 段必须委托 readJsonBody(req)');
  assert.ok(!seg.includes('s += c'), 'readBody 段不许再有 s += c');

  const bodySrc = stripComments(
    readFileSync(fileURLToPath(new URL('../ts-src/http-body.ts', import.meta.url)), 'utf8'),
  );
  assert.ok(bodySrc.includes('Buffer.concat('), 'http-body.ts 必须用 Buffer.concat 收齐字节');
  assert.ok(bodySrc.includes("toString('utf8')"), 'http-body.ts 必须整体 UTF-8 解码');
  assert.ok(!bodySrc.includes('s += c'), 'http-body.ts 不许有 s += c');
});
