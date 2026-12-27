// 兼容旧命令。正式构建已内置装配，--check 额外复编并逐字核对脚本。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildClient, checkClient } from './build.mjs'
import { compileClient } from './compile.mjs'

if (process.argv.includes('--check')) {
  const root = join(import.meta.dirname, '..')
  if (checkClient() || compileClient(root) !== readFileSync(join(root, 'client/client.js'), 'utf8')) {
    throw Error('面板装配结果不同步，请执行 npm run build:ts')
  }
  console.log('面板模块类型、装配与单脚本产物一致')
} else {
  await buildClient()
}
