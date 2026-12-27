import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

test('面板模块各自类型正确，装配快照已同步，仍可用宿主单脚本加载', () => {
  const base = new URL('../', import.meta.url)
  execFileSync(process.execPath, ['client-src/assemble.mts', '--check'], { cwd: fileURLToPath(base) })
  const out = new URL('client/', base)
  assert.deepEqual(readdirSync(out, { recursive: true }).filter(f => f.endsWith('.js')), ['client.js'])
  const source = readFileSync(new URL('client.js', out), 'utf8')
  const registrations = []
  new Function('window', source)({ __ModuleLoader__: { load: cfg => registrations.push(cfg) } })
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, 'dsh-roost')
  const panel = registrations[0].factory(name => {
    assert.equal(name, 'react')
    return {}
  })
  assert.deepEqual(panel.inject, ['slots'])
  for (const key of ['apply', 'RoostPage', 'OverviewTab', 'ConfigTab', 'LogsTab', 'Dropdown']) {
    assert.equal(typeof panel[key], 'function', key)
  }
})
