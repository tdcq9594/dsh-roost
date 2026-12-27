import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assembleClient } from '../client-src/assembly.mjs'
import { compileClient } from '../client-src/compile.mjs'

const read = file => readFileSync(file, 'utf8')

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'roost-panel-build-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  return rel => join(root, rel)
}

function check(dir, status, reason) {
  const result = spawnSync(process.execPath, ['scripts/build-ts.mjs', '--check'], {
    cwd: dir('.'), encoding: 'utf8', timeout: 20000,
  })
  assert.equal(result.status, status, String(result.error || result.stderr || result.stdout))
  if (reason) assert.ok(result.stderr.includes(reason), result.stderr)
}

test('正式 --check 无需 TypeScript，能定位模块、配置、构建脚本和产物漂移且不回写', t => {
  const dir = workspace(t)
  // 复制真实面板和正式构建入口。宿主域空清单用于隔离面板检查，不复制 node_modules。
  for (const path of ['scripts/build-ts.mjs', 'client-src', 'client', 'tsconfig.client.json']) {
    cpSync(new URL('../' + path, import.meta.url), dir(path), { recursive: true })
  }
  mkdirSync(dir('ts-src'))
  writeFileSync(dir('ts-src/.build-manifest.json'), '{"sources":{}}')
  const manifest = dir('client-src/.build-manifest.json')
  const initial = read(manifest)
  check(dir, 0)
  for (const name of ['client-src/modules/runtime.mts', 'client-src/client.ts', 'client-src/assembly.mjs', 'client-src/compile.mjs',
    'client-src/globals.d.ts', 'tsconfig.client.json', 'scripts/build-ts.mjs', 'client/client.js']) {
    const path = dir(name)
    const before = read(path)
    writeFileSync(path, before + '\n')
    check(dir, 1, name.split('/').at(-1))
    assert.equal(read(path), before + '\n')
    writeFileSync(path, before)
  }
  const added = dir('client-src/modules/extra.mts')
  writeFileSync(added, 'export {}\n')
  check(dir, 1, 'modules/extra.mts')
  unlinkSync(added)
  writeFileSync(dir('client/extra.mjs'), '')
  check(dir, 1, 'client/extra.mjs')
  unlinkSync(dir('client/extra.mjs'))
  check(dir, 0)
  unlinkSync(dir('client-src/modules/runtime.mts'))
  check(dir, 1, 'modules/runtime.mts')
  assert.equal(read(manifest), initial)
})

function fixture(t) {
  const dir = workspace(t)
  mkdirSync(dir('client-src/modules'), { recursive: true })
  cpSync(new URL('../tsconfig.client.json', import.meta.url), dir('tsconfig.client.json'))
  const entry = dir('client-src/client.ts')
  const a = dir('client-src/modules/a.mts')
  const b = dir('client-src/modules/b.mts')
  writeFileSync(entry, [
    "import { value } from './modules/a.mjs'",
    "import './modules/b.mjs'",
    'function factory() {',
    '    // @roost-modules',
    '    return value',
    '}', '',
  ].join('\n'))
  writeFileSync(a, 'const value = 1\nexport { value }\n')
  writeFileSync(b, 'const other = 2\nexport { other }\n')
  return { dir, entry, a, b }
}

test('装配拒绝重名导入、遗漏或重复登记、非本地加载和重复装配位置', t => {
  const { entry, b } = fixture(t)
  const original = read(entry)
  const assemble = () => assembleClient(entry)
  writeFileSync(entry, original.replace('value }', 'value as v }'))
  assert.throws(assemble, /同名具名/)
  writeFileSync(entry, original.replace('./modules/a.mjs', 'other'))
  assert.throws(assemble, /本地面板模块/)
  writeFileSync(entry, original.replace("import './modules/b.mjs'", ''))
  assert.throws(assemble, /未登记：b.mts/)
  writeFileSync(entry, "import './modules/b.mjs'\n" + original)
  assert.throws(assemble, /重复或不存在：b.mts/)
  writeFileSync(entry, original + '    // @roost-modules\n')
  assert.throws(assemble, /唯一的装配位置/)
  writeFileSync(entry, original)
  writeFileSync(b, 'console.log(0)\nexport {}\n')
  assert.throws(assemble, /不支持此顶层语句/)
})

test('模块修改直接进入工厂且保留模板空格，独立类型错误与合并后作用域冲突均阻断编译', t => {
  const { dir, entry, a, b } = fixture(t)
  const original = read(entry)
  const compile = () => compileClient(dir('.'))
  const run = () => new Function(compile() + '\nreturn factory()')()
  assert.equal(run(), 1)
  writeFileSync(a, 'const value = `a  \n   b\n`\nexport { value }\n')
  assert.equal(run(), 'a  \n   b\n')
  writeFileSync(b, 'const other: number = "bad"\nexport { other }\n')
  assert.throws(compile, /b\.mts.*TS2322/)
  writeFileSync(b, 'const value = 2\nexport { value }\n')
  assert.throws(compile, /client\.ts.*TS2451/)
  assert.equal(read(entry), original)
})

test('装配区分入口登记与模块依赖，同时报告未登记、重复和缺失的模块', t => {
  const { entry, b } = fixture(t)
  const original = read(entry)
  const assemble = () => assembleClient(entry)
  writeFileSync(entry, original.replace("import './modules/b.mjs'", "import './modules/a.mjs'\nimport './modules/missing.mjs'"))
  assert.throws(assemble, /未登记：b\.mts，重复或不存在：a\.mts,missing\.mts/)
  writeFileSync(entry, original)
  writeFileSync(b, "import './a.mjs'\nexport {}\n")
  assert.throws(assemble, /同名具名/)
  writeFileSync(b, "import * as api from './a.mjs'\nexport { api }\n")
  assert.throws(assemble, /同名具名/)
  writeFileSync(b, "export { value } from './a.mjs'\n")
  assert.throws(assemble, /缺少末尾具名导出/)
  writeFileSync(b, 'const other = 2\nexport { other as alias }\n')
  assert.throws(assemble, /同名具名/)
})

test('编译仅接受单个字面量 react，嵌入模板表达式的加载也要检查', t => {
  const { dir, a } = fixture(t)
  // 专门让不同参数形态通过夹具的类型层，以检查实际生成的 JS。
  writeFileSync(dir('client-src/globals.d.ts'), 'declare function require(...args: unknown[]): unknown\n')
  const compile = expression => {
    writeFileSync(a, "const id = 'react'\nconst value = " + expression + "\nexport { value }\n")
    return compileClient(dir('.'))
  }
  assert.match(compile("require('react')"), /require\('react'\)/)
  for (const call of ["require('other')", "require('react', 1)", 'require()', '`x${require(id)}`']) {
    assert.throws(() => compile(call), /只允许加载宿主 react/, call)
  }
  assert.throws(() => compile('import(id)'), /禁止动态 import/)
})
