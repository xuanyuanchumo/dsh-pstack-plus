import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

test('client bundle: 注册 sidebar/main/settings.section/conversation.session.header.actions 并统一清理', () => {
  const code = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')
  let loaded = null
  const window = {
    __ModuleLoader__: {
      load(spec) {
        loaded = spec
      },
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
    inject(name, fn) {
      injected.push(name)
      fn()
      return () => disposals.push(`inject:${name}`)
    },
    register(options) {
      registrations.push(options)
      return () => disposals.push(`slot:${options.name}`)
    },
  }
  const cleanup = client.apply({ slots })
  assert.deepEqual(injected, ['sidebar.panellist', 'main', 'settings.section', 'conversation.session.header.actions'])
  const byName = Object.fromEntries(registrations.map((r) => [r.name, r]))
  assert.equal(byName['sidebar.panellist'].id, 'pstack-plus')
  assert.equal(byName['main'].key, 'pstack-plus')
  assert.equal(byName['settings.section'].id, 'pstack-plus')
  assert.equal(byName['settings.section'].order, 80)
  assert.equal(typeof byName['settings.section'].label(), 'string')
  assert.equal(byName['conversation.session.header.actions'].id, 'pstack-mode')
  assert.equal(byName['conversation.session.header.actions'].order, 30)
  assert.equal(byName['conversation.input.left'], undefined)
  assert.equal(code.includes('conversation.input.left'), false, '模式开关不得再注册到会话输入框')
  cleanup()
  assert.equal(disposals.length, 8, '4 个 inject + 4 个 register disposer 全部清理')
  const cssText = loaded.meta().stylesheets['src/client/styles.css'].text()
  assert.equal(typeof cssText, 'string')
  assert.equal(cssText.includes('$vite$'), false, 'Vite 内部 CSS 占位标记不得泄漏到宿主样式表')
  const sourceCss = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.equal(cssText, sourceCss, 'Vite 提取的 CSS 应与源样式逐字节一致（cssMinify=false）')
})
