import { fileURLToPath } from 'node:url'
import { assembleClient } from '../client-src/assembly.mjs'

// 一个测试进程内只读取一次。调用处保留仓库相对路径，供 test:affected 跟踪入口依赖。
const sources = new Map()
export function readClientSource(entry) {
  const path = fileURLToPath(new URL('../' + entry, import.meta.url))
  if (!sources.has(path)) sources.set(path, assembleClient(path))
  return sources.get(path)
}
