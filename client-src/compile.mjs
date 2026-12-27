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

// 第二次编译只看工厂内的实际作用域，能抓到跨模块重名、初始化顺序和入口接线错误。
// 不写中间 TS，失败时也不允许旧 JS 冒充本轮产物。
function emitScript(config, entry, text) {
  const options = { ...config.options, noEmit: false, noEmitOnError: true }
  const host = ts.createCompilerHost(options)
  const read = host.readFile
  const canonical = path => host.getCanonicalFileName(resolve(path))
  const key = canonical(entry)
  host.readFile = path => canonical(path) === key ? text : read(path)
  const types = config.fileNames.filter(path => path.endsWith('.d.ts'))
  const program = ts.createProgram([entry, ...types], options, host)
  const outputs = new Map()
  const result = program.emit(undefined, (name, js) => outputs.set(canonical(name), js))
  assertClean(result.diagnostics)
  const script = outputs.get(canonical(join(options.outDir, 'client.js')))
  if (result.emitSkipped || outputs.size !== 1 || !script) {
    throw Error('面板应只生成 client/client.js，实际生成：' + [...outputs.keys()].join())
  }
  return script
}

// tsc 在折行的参数列表里会留下行尾空格。只清理字面量外的空白。
function cleanScript(script) {
  const file = ts.createSourceFile('client.js', script, ts.ScriptTarget.ES2022)
  if (ts.isExternalModule(file)) throw Error('宿主面板不能加载 ES 模块')
  const protectedLines = literalBreaks(file, checkLoad)
  return script.split('\n').map((s, i) => protectedLines.has(i) ? s : s.trimEnd()).join('\n')
}

function checkLoad({ expression, arguments: args }) {
  if (expression.kind === ts.SyntaxKind.ImportKeyword) throw Error('面板禁止动态 import')
  if (!ts.isIdentifier(expression) || expression.text !== 'require') return
  if (args.length !== 1 || !ts.isStringLiteral(args[0]) || args[0].text !== 'react') {
    throw Error('面板只允许加载宿主 react')
  }
}

export function compileClient(root) {
  const config = readConfig(root)
  const modules = ts.createProgram(config.fileNames, config.options)
  assertClean(ts.getPreEmitDiagnostics(modules))
  const entry = join(root, 'client-src', 'client.ts')
  const text = assembleClient(entry, path => modules.getSourceFile(path))
  return cleanScript(emitScript(config, entry, text))
}
