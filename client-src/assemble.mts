/**
 * DSH 同步求值一个脚本，唯一外部包是宿主的 react。仓库的 tsc 按 .ts 一对一
 * 输出，不能链接模块。编辑 modules/*.mts 后先 node client-src/assemble.mts，
 * 再 npm run build:ts。入口与导出仍由 client.ts 管，生成区随仓提交供原构建使用。
 *
 * 只接受同名静态导入、声明和结尾的具名导出。TS 检查模块边界，入口的 tsc
 * 检查拼装后作用域。保留代码、字符串以及注释原文，禁止运行期加载或求值。
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

const root = import.meta.dirname
const dir = join(root, 'modules')
const target = join(root, 'client.ts')
// 保持初始化顺序。仅在函数体中使用的引用允许前向指向其它模块。
const order = [
  'runtime', 'requests', 'resources', 'format', 'styles', 'controls', 'target-picker', 'summary-ui',
  'usage', 'overview', 'setup', 'persona-editor', 'personas', 'memory', 'backup-download',
  'star-map', 'people', 'database', 'backup', 'mood', 'autotelic', 'awake', 'context',
  'policy', 'dialogs', 'wizard', 'tools', 'features', 'talk', 'permissions', 'group-chat',
  'channels', 'profile', 'channel-post', 'group-admin', 'accounts', 'settings-index',
  'support', 'workspace', 'voice', 'chat-media', 'model-settings', 'commands', 'configuration',
  'extension-info', 'market', 'extension-settings', 'extension-clients', 'gallery',
  'media-pool', 'plugin-filters', 'memes', 'expression', 'security', 'subscriptions',
  'about', 'dependencies', 'simulation', 'extensions', 'extension-ui', 'logs', 'governance',
  'preferences', 'search', 'navigation', 'personalize', 'panel',
]

function bodyOf(file: ts.SourceFile) {
  let start = 0
  let end = file.text.length
  const literalLines = new Set<number>()
  const line = (pos: number) => file.getLineAndCharacterOfPosition(pos).line
  function markLiteral(node: ts.Node) {
    if (ts.isTemplateLiteralToken(node) || ts.isStringLiteral(node)) {
      for (let n = line(node.getStart(file)) + 1; n <= line(node.end); n++) literalLines.add(n)
    }
    ts.forEachChild(node, markLiteral)
  }

  for (const s of file.statements) {
    if (ts.isImportDeclaration(s) && start === s.pos) {
      const bindings = s.importClause?.namedBindings
      const path = s.moduleSpecifier
      if (!s.importClause?.name && bindings && ts.isNamedImports(bindings)
          && bindings.elements.every(e => !e.propertyName)
          && ts.isStringLiteral(path) && order.some(id => path.text === './' + id + '.mjs')) {
        start = s.end
        continue
      }
    }
    if (ts.isExportDeclaration(s) && s === file.statements.at(-1) && !s.moduleSpecifier
        && s.exportClause && ts.isNamedExports(s.exportClause)
        && s.exportClause.elements.every(e => !e.propertyName)) {
      end = s.pos
      continue
    }
    if (ts.isVariableStatement(s) || ts.isFunctionDeclaration(s) || ts.isTypeAliasDeclaration(s)
        || ts.isInterfaceDeclaration(s) || ts.isClassDeclaration(s)) {
      if (!s.modifiers?.length || s.modifiers.every(m => m.kind === ts.SyntaxKind.AsyncKeyword)) {
        markLiteral(s)
        continue
      }
    }
    throw Error(file.fileName + ':' + (line(s.getStart(file)) + 1) + ' 不支持此顶层语句')
  }

  // 缩进到 factory 内部，但绝不改模板字符串里的空格（尤其是 CSS 和多行提示）。
  const first = line(start)
  return file.text.slice(start, end).split('\n')
    .map((s, i) => !s || literalLines.has(first + i) ? s : '    ' + s)
    .join('\n').replace(/^\n+|\n+$/g, '')
}

const files = order.map(id => id + '.mts')
if ([...files].sort().join() !== readdirSync(dir).filter(f => f.endsWith('.mts')).sort().join()) {
  throw Error('modules 目录与装配清单不一致')
}
const program = ts.createProgram([join(root, 'globals.d.ts'), ...files.map(f => join(dir, f))], {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, types: [],
  moduleResolution: ts.ModuleResolutionKind.Bundler, noEmit: true, skipLibCheck: true,
})
const diagnostics = ts.getPreEmitDiagnostics(program)
if (diagnostics.length) {
  throw Error(ts.formatDiagnostics(diagnostics, {
    getCurrentDirectory: () => root, getNewLine: () => '\n', getCanonicalFileName: p => p,
  }))
}
const source = readFileSync(target, 'utf8')
const begin = '    // <roost-modules>\n'
const finish = '    // </roost-modules>'
const head = source.indexOf(begin)
const tail = source.indexOf(finish)
if (head < 0 || tail <= head) throw Error('client.ts 缺少装配边界')
const modules = files.map(f => bodyOf(program.getSourceFile(join(dir, f))!))
const output = source.slice(0, head + begin.length) + modules.join('\n\n') + '\n' + source.slice(tail)
if (source !== output) {
  if (process.argv.includes('--check')) throw Error('请先 node client-src/assemble.mts 再 npm run build:ts')
  writeFileSync(target, output)
}
console.log('面板模块类型与装配检查通过：' + files.length + ' 个模块 → client.ts')
