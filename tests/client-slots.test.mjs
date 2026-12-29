import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

test('client bundle: 注册 sidebar/main/settings.section/conversation.input.left 并统一清理', () => {
  const code = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')
  let loaded = null
  const window = {
    __ModuleLoader__: {
      load(spec) { loaded = spec },
    },
  }
  window.window = window
  vm.runInNewContext(code, { window, console })
  assert.ok(loaded, 'bundle called ModuleLoader.load')
  assert.equal(loaded.id, 'dsh-pstack-plus')
  const fakeReact = {
    createElement: () => null,
    Fragment: 'Fragment',
    useState: (v) => [v, () => {}],
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
  }
  const client = loaded.factory((name) => {
    assert.equal(name, 'react')
    return fakeReact
  })
  assert.deepEqual(Array.from(client.inject), ['slots'])

  const registrations = []
  const injected = []
  const disposals = []
  const slots = {
    inject(name, fn) { injected.push(name); fn(); return () => disposals.push(`inject:${name}`) },
    register(options) { registrations.push(options); return () => disposals.push(`slot:${options.name}`) },
  }
  const cleanup = client.apply({ slots })
  assert.deepEqual(injected, ['sidebar.panellist', 'main', 'settings.section', 'conversation.input.left'])
  const byName = Object.fromEntries(registrations.map((r) => [r.name, r]))
  assert.equal(byName['sidebar.panellist'].id, 'pstack-plus')
  assert.equal(byName['main'].key, 'pstack-plus')
  assert.equal(byName['settings.section'].id, 'pstack-plus')
  assert.equal(byName['settings.section'].order, 80)
  assert.equal(typeof byName['settings.section'].label(), 'string')
  assert.equal(byName['conversation.input.left'].id, 'pstack-mode')
  assert.equal(byName['conversation.input.left'].order, 30)
  cleanup()
  assert.equal(disposals.length, 8, '4 个 inject + 4 个 register disposer 全部清理')
  assert.equal(typeof loaded.meta().stylesheets['src/client/styles.css'].text(), 'string')
})