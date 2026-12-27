// CI 在安装 TypeScript 前执行 --check。这里仅用 Node 内置模块读取构建输入和单脚本。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const sourceDir = join(root, 'client-src')
const outputDir = join(root, 'client')
const script = join(outputDir, 'client.js')
const manifest = join(sourceDir, '.build-manifest.json')
const hash = data => createHash('sha256').update(data).digest('hex')

function inputs() {
  const files = readdirSync(sourceDir, { recursive: true })
    .filter(name => /\.(?:ts|mts|mjs)$/.test(name))
    .map(name => name.replaceAll('\\', '/')).sort()
  files.push('../tsconfig.client.json', '../scripts/build-ts.mjs')
  return Object.fromEntries(files.map(name => [name, hash(readFileSync(join(sourceDir, name)))]))
}

function differences(expected, actual) {
  const names = new Set([...Object.keys(expected), ...Object.keys(actual)])
  return [...names].filter(name => expected[name] !== actual[name])
}

function extraScripts() {
  if (!existsSync(outputDir)) return []
  return readdirSync(outputDir, { recursive: true })
    .filter(name => name !== 'client.js' && /\.[cm]?js$/.test(name))
}

export function checkClient() {
  if (!existsSync(manifest)) {
    console.error('[build-ts] 缺少 client-src/.build-manifest.json')
    return 1
  }
  const recorded = JSON.parse(readFileSync(manifest, 'utf8'))
  const changes = differences(recorded.sources ?? {}, inputs())
  if (!existsSync(script) || recorded.outputs?.['client.js'] !== hash(readFileSync(script))) {
    changes.push('client/client.js')
  }
  changes.push(...extraScripts().map(name => 'client/' + name))
  if (changes.length) console.error('[build-ts] 面板输入或产物不同步：' + changes.join(', '))
  else console.log('[build-ts] [client-src] 已核对 ' + Object.keys(recorded.sources).length + ' 份输入和单脚本哈希')
  return changes.length
}

export async function buildClient() {
  const { compileClient } = await import('./compile.mjs')
  const sources = inputs()
  const js = compileClient(root)
  const changed = differences(sources, inputs())
  if (changed.length) throw Error('编译期间面板源码发生变化：' + changed.join())
  const extra = extraScripts()
  if (extra.length) throw Error('面板目录含额外脚本：' + extra.join())
  const outputs = { 'client.js': hash(js) }
  mkdirSync(outputDir, { recursive: true })
  writeFileSync(script, js)
  writeFileSync(manifest, JSON.stringify({ sources, outputs }, null, 2) + '\n')
  console.log('[build-ts] [client-src] 已校验并装配 ' + Object.keys(sources).length + ' 份输入 → client/client.js')
}
