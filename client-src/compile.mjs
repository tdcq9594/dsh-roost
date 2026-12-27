import { join, resolve } from 'node:path'
import ts from 'typescript'
import { assembleClient, literalBreaks } from './assembly.mjs'

function assertClean(diagnostics) {
  if (diagnostics.length) throw Error(ts.formatDiagnostics(diagnostics, ts.createCompilerHost({})))
}

function readConfig(root) {
  const file = join(root, 'tsconfig.client.json')
  const config = ts.getParsedCommandLineOfConfigFile(file, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: error => assertClean([error]),
  })
  assertClean(config.errors)
  return config
}

// 读入口时使用装配源码，声明文件和标准库仍交给 tsc。读写使用同一套路径规则。
function factoryHost(options, entry, text) {
  const host = ts.createCompilerHost(options)
  const read = host.readFile
  const canonical = path => host.getCanonicalFileName(resolve(path))
  const key = canonical(entry)
  host.readFile = path => canonical(path) === key ? text : read(path)
  return { host, canonical }
}

// 在合并作用域内检查重名和初始化顺序。仅接收预期路径的单脚本，不回读磁盘旧产物。
function emitScript(config, entry, text) {
  const options = { ...config.options, noEmit: false, noEmitOnError: true }
  const { host, canonical } = factoryHost(options, entry, text)
  const types = config.fileNames.filter(path => path.endsWith('.d.ts'))
  const program = ts.createProgram([entry, ...types], options, host)
  const expected = canonical(join(options.outDir, 'client.js'))
  let script
  const result = program.emit(undefined, (name, js) => {
    if (canonical(name) !== expected) throw Error('面板应只生成 client/client.js，实际生成：' + name)
    script = js
  })
  assertClean(result.diagnostics)
  if (result.emitSkipped || !script) throw Error('面板未生成 client/client.js')
  return script
}

// tsc 在折行的参数列表里会留下行尾空格。只清理字面量外的空白。
function cleanScript(script) {
  const file = ts.createSourceFile('client.js', script, ts.ScriptTarget.ES2022)
  if (ts.isExternalModule(file)) throw Error('宿主面板不能加载 ES 模块')
  const protectedLines = literalBreaks(file, checkLoad)
  return script.split('\n').map((s, i) => protectedLines.has(i) ? s : s.trimEnd()).join('\n')
}

function literalModuleName(args) {
  if (args.length !== 1) return
  const [target] = args
  return ts.isStringLiteral(target) ? target.text : undefined
}

function checkLoad({ expression, arguments: args }) {
  if (expression.kind === ts.SyntaxKind.ImportKeyword) throw Error('面板禁止动态 import')
  if (!ts.isIdentifier(expression) || expression.text !== 'require') return
  if (literalModuleName(args) !== 'react') throw Error('面板只允许加载宿主 react')
}

export function compileClient(root) {
  const config = readConfig(root)
  const modules = ts.createProgram(config.fileNames, config.options)
  assertClean(ts.getPreEmitDiagnostics(modules))
  const entry = join(root, 'client-src', 'client.ts')
  const text = assembleClient(entry, path => modules.getSourceFile(path))
  return cleanScript(emitScript(config, entry, text))
}
