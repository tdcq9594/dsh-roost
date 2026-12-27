/**
 * 顺序取自入口的静态 import。用 TypeScript 语法树剥离模块边界，
 * 保留源码和字面量供 tsc 与源码切片测试共用。每个宿主工厂实例有独立状态。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import ts from 'typescript'

const marker = '    // @roost-modules'

function invalid(node, reason) {
  const file = node.getSourceFile()
  const { line } = file.getLineAndCharacterOfPosition(node.getStart())
  throw Error(file.fileName + ':' + (line + 1) + ' ' + reason)
}

function checkBindings(node, bindings, kind) {
  if (bindings?.kind !== kind) invalid(node, '只支持同名具名导入或导出')
  if (bindings.elements.some(e => e.propertyName)) invalid(node, '只支持同名具名导入或导出，不允许别名')
}

function checkImport(node, entry) {
  const clause = node.importClause
  if (clause?.name || node.attributes) invalid(node, '不支持默认导入或导入属性')
  // 只有入口允许用无绑定导入登记初始化顺序。
  if (entry && !clause) return
  checkBindings(node, clause?.namedBindings, ts.SyntaxKind.NamedImports)
}

function importsOf(file, entry) {
  const pattern = entry ? /^\.\/modules\/([\w-]+)\.mjs$/ : /^\.\/([\w-]+)\.mjs$/
  let start = 0
  const names = []
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node)) break
    checkImport(node, entry)
    const path = node.moduleSpecifier.text
    const match = pattern.exec(path)
    if (!match) invalid(node, '必须引用本地面板模块：' + path)
    names.push(match[1] + '.mts')
    start = node.end
  }
  return { start, names }
}

function checkInventory(dir, names) {
  const files = readdirSync(dir, { recursive: true }).filter(name => /\.m?ts$/.test(name))
  const missing = new Set(files)
  const extra = []
  for (const name of names) {
    if (!missing.delete(name)) extra.push(name)
  }
  if (missing.size || extra.length) {
    throw Error('面板入口与模块目录不一致，未登记：' + [...missing].join() + '，重复或不存在：' + extra.join())
  }
}

const declarations = new Set([
  ts.SyntaxKind.VariableStatement, ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.InterfaceDeclaration, ts.SyntaxKind.TypeAliasDeclaration,
])

function checkDeclaration(node) {
  if (!declarations.has(node.kind) || node.modifiers?.some(m => m.kind !== ts.SyntaxKind.AsyncKeyword)) {
    invalid(node, '不支持此顶层语句')
  }
}

// 每个字面量只定位一次起止行。装配不能缩进下一行，输出也不能清理上一行的尾空格。
function recordBreaks(file, node, lines) {
  const first = file.getLineAndCharacterOfPosition(node.getStart(file)).line
  const last = file.getLineAndCharacterOfPosition(node.end).line
  for (let i = first; i < last; i++) lines.add(i)
}

export function literalBreaks(file, onCall) {
  const lines = new Set()
  function visit(node) {
    if (ts.isTemplateLiteralToken(node) || ts.isStringLiteral(node)) return recordBreaks(file, node, lines)
    if (ts.isCallExpression(node)) onCall?.(node)
    ts.forEachChild(node, visit)
  }
  visit(file)
  return lines
}

function moduleRange(file) {
  const { start, names } = importsOf(file, false)
  const last = file.statements.at(-1)
  if (last?.kind !== ts.SyntaxKind.ExportDeclaration || last.moduleSpecifier) invalid(file, '缺少末尾具名导出')
  checkBindings(last, last.exportClause, ts.SyntaxKind.NamedExports)
  file.statements.slice(names.length, -1).forEach(checkDeclaration)
  return { start, end: last.pos }
}

function bodyOf(file) {
  const { start, end } = moduleRange(file)
  const first = file.getLineAndCharacterOfPosition(start).line
  const literals = literalBreaks(file)
  return file.text.slice(start, end).split('\n')
    .map((text, i) => !text || literals.has(first + i - 1) ? text : '    ' + text)
    .join('\n').replace(/^\n+|\n+$/g, '')
}

function parse(path) {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true)
}

export function assembleClient(entry, sourceFile = parse) {
  const file = sourceFile(entry)
  const { start, names } = importsOf(file, true)
  const dir = join(dirname(entry), 'modules')
  checkInventory(dir, names)
  const parts = file.text.slice(start).trimStart().split('\n' + marker + '\n')
  if (parts.length !== 2) throw Error('client.ts 必须在工厂中有唯一的装配位置')
  const modules = names.map(name => bodyOf(sourceFile(join(dir, name))))
  return [parts[0], ...modules, parts[1]].join('\n\n')
}
