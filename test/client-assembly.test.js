import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

test('面板模块与装配后工厂类型正确，复编结果与宿主单脚本一致', () => {
  const base = new URL('../', import.meta.url)
  execFileSync(process.execPath, ['client-src/assemble.mts', '--check'], { cwd: fileURLToPath(base) })
  const out = new URL('client/', base)
  assert.deepEqual(readdirSync(out, { recursive: true }).filter(f => f.endsWith('.js')), ['client.js'])
  const source = readFileSync(new URL('client.js', out), 'utf8')
  const registrations = []
  new Function('window', source)({ __ModuleLoader__: { load: cfg => registrations.push(cfg) } })
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, 'dsh-roost')
  const loaded = []
  const panel = registrations[0].factory(name => {
    assert.equal(name, 'react')
    loaded.push(name)
    return {}
  })
  assert.deepEqual(loaded, ['react'])
  assert.deepEqual(panel.inject, ['slots'])
  for (const key of ['apply', 'RoostPage', 'OverviewTab', 'ConfigTab', 'LogsTab', 'Dropdown']) {
    assert.equal(typeof panel[key], 'function', key)
  }
  const another = registrations[0].factory(() => ({}))
  assert.notEqual(another.inject, panel.inject)
  assert.notEqual(another.RoostPage, panel.RoostPage)
  const entry = readFileSync(new URL('client-src/client.ts', base), 'utf8')
  const names = [...entry.matchAll(/^    exports\.(\w+) = \w+$/gm)].map(match => match[1])
  assert.deepEqual(Object.keys(panel), names)
  assert.ok(names.length >= 142)
  for (const key of names) assert.notEqual(panel[key], undefined, key)
})
