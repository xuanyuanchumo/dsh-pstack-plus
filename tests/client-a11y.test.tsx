// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, describe, expect, test, vi } from 'vite-plus/test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PanelApp } from '../src/client/App'
import { RolesTab } from '../src/client/tabs/RolesTab'
import { SkillsTab } from '../src/client/tabs/SkillsTab'
import { RoleEntryRow } from '../src/client/roles/RoleEditor'
import { createUiKit } from '../src/client/ui'
import { makeT } from '../src/client/i18n'

Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true })
const t = makeT('zh')
const ui = createUiKit(React as unknown as typeof import('react'))

function jsonResponse(data: unknown, status = 200): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return { ok: status >= 200 && status < 300, status, json: async () => ({ ok: true, data }) }
}
function errorResponse(code: string, message: string): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return { ok: false, status: 503, json: async () => ({ ok: false, error: { code, message, hint: 'retry' } }) }
}
function stubFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const mock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return Promise.resolve(handler(url, init))
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('a11y / UX hardening', () => {
  test('标签栏支持 APG 键盘导航：roving tabindex、左右循环、Home/End 同步焦点与选中', async () => {
    stubFetch(() => errorResponse('PSTACK_CATALOG_UNAVAILABLE', 'offline'))
    render(<PanelApp />)
    const tabs = screen.getAllByRole('tab') as HTMLButtonElement[]
    expect(tabs).toHaveLength(5)
    expect(tabs[0].tabIndex).toBe(0)
    expect(tabs[1].tabIndex).toBe(-1)

    tabs[1].focus()
    fireEvent.keyDown(tabs[1], { key: 'ArrowRight' })
    await waitFor(() => expect(tabs[2].getAttribute('aria-selected')).toBe('true'))
    expect(document.activeElement).toBe(tabs[2])
    expect(tabs[2].tabIndex).toBe(0)
    expect(tabs[1].tabIndex).toBe(-1)

    fireEvent.keyDown(tabs[2], { key: 'End' })
    await waitFor(() => expect(tabs[4].getAttribute('aria-selected')).toBe('true'))
    expect(document.activeElement).toBe(tabs[4])
    fireEvent.keyDown(tabs[4], { key: 'ArrowRight' })
    await waitFor(() => expect(tabs[0].getAttribute('aria-selected')).toBe('true'))
    expect(document.activeElement).toBe(tabs[0])
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' })
    await waitFor(() => expect(tabs[4].getAttribute('aria-selected')).toBe('true'))
    fireEvent.keyDown(tabs[4], { key: 'Home' })
    await waitFor(() => expect(tabs[0].getAttribute('aria-selected')).toBe('true'))
    expect(document.activeElement).toBe(tabs[0])
  })

  test('RoleEntryRow：当前路由始终在候选中（不受 200 条上限/临时策略不可用影响），effort 可编辑', () => {
    const routes = Array.from({ length: 205 }, (_, i) => ({
      provider: 'p',
      providerName: 'P',
      model: `m${i}`,
      efforts: i === 0 ? ['low', 'high'] : [],
      effortsKnown: true,
      policyAllowed: i > 0,
      isDefault: false,
    }))
    render(
      <RoleEntryRow
        entry={{ provider: 'p', model: 'm0', effort: 'low' }}
        index={0}
        routes={routes}
        canRemove={false}
        t={t}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    )
    const routeSel = document.querySelector('.psp-entry__route') as HTMLSelectElement
    expect(routeSel.value).toBe('p/m0')
    expect(routeSel.selectedOptions[0].textContent).not.toContain('不可用')
    const effortSel = document.querySelector('.psp-entry__effort') as HTMLSelectElement
    expect(effortSel.disabled).toBe(false)
    expect(Array.from(effortSel.options).map((o) => o.value)).toEqual(['', 'low', 'high'])
  })

  test('SkillsTab：慢响应不覆盖后选技能，关闭恢复触发按钮焦点，结果数有常驻 live region', async () => {
    const pending = new Map<string, (v: unknown) => void>()
    stubFetch((url) => {
      if (url.endsWith('/api/pstack-plus/skills')) {
        return jsonResponse({
          skills: [
            {
              name: 'skill-a',
              description: 'A desc',
              category: 'x',
              modelInvocable: false,
              userInvocable: true,
              playbookCount: 0,
              hasScripts: false,
              available: true,
            },
            {
              name: 'skill-b',
              description: 'B desc',
              category: 'x',
              modelInvocable: false,
              userInvocable: true,
              playbookCount: 0,
              hasScripts: false,
              available: true,
            },
          ],
          error: null,
          compiledHash: 'abcdef0123456789',
          enabled: true,
        })
      }
      if (url.includes('/skills/skill-')) {
        const name = url.endsWith('skill-a') ? 'a' : 'b'
        return new Promise((resolve) => {
          pending.set(name, resolve)
        })
      }
      throw new Error(`unexpected ${url}`)
    })
    render(<SkillsTab locale="zh" ui={ui} />)
    const skillA = await screen.findByRole('button', { name: /skill-a/ })
    const skillB = screen.getByRole('button', { name: /skill-b/ })
    expect(document.querySelector('.psp-sr-only')?.textContent).toBe('2/2')

    fireEvent.click(skillA)
    await waitFor(() => expect(pending.has('a')).toBe(true))
    fireEvent.click(skillB)
    await waitFor(() => expect(pending.has('b')).toBe(true))
    pending.get('b')!(jsonResponse({ name: 'skill-b', description: 'B', content: 'BBB-CONTENT' }))
    await screen.findByText('BBB-CONTENT')
    pending.get('a')!(jsonResponse({ name: 'skill-a', description: 'A', content: 'AAA-CONTENT' }))
    await new Promise((r) => setTimeout(r, 10))
    expect(screen.queryByText('AAA-CONTENT')).toBeNull()
    expect(screen.getByText('BBB-CONTENT')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: t('close') }))
    fireEvent.click(screen.getByRole('button', { name: t('close') }))
    await waitFor(() => expect(document.activeElement).toBe(skillB))

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'skill-a' } })
    await waitFor(() => expect(document.querySelector('.psp-sr-only')?.textContent).toBe('1/2'))
  })

  test('RolesTab：切换预算保留未保存草稿（不静默丢弃编辑），toast 关闭按钮本地化', async () => {
    const rolesPayload = {
      revision: 'rev-1',
      doc: {
        schemaVersion: 2,
        budget: 'large',
        roles: { 'bug-fix': { entries: [{ provider: 'p', model: 'm', effort: 'high' }] } },
      },
      readOnly: false,
      source: 'file',
      exists: true,
      backupAvailable: false,
      resolved: {
        budget: 'large',
        policyMode: 'unrestricted',
        catalogOk: true,
        roles: [
          {
            role: 'bug-fix',
            id: 'bug-fix',
            panel: false,
            configured: true,
            configuredText: 'p/m @high',
            budget: 'large',
            via: 'file',
            degraded: false,
            effective: ['p/m @high'],
            selectedIndex: 0,
            problems: [],
          },
        ],
      },
      schema: {
        roleDefs: [{ key: 'bug-fix', id: 'bug-fix', panel: false, zh: 'Bug 修复' }],
        budgets: ['large', 'medium', 'small'],
        panelMax: 5,
        singleMax: 1,
      },
    }
    const catalogPayload = {
      generatedAt: 1,
      ok: true,
      degraded: false,
      policyMode: 'unrestricted',
      routes: [
        {
          provider: 'p',
          providerName: 'P',
          model: 'm',
          efforts: ['low', 'high'],
          defaultEffort: 'high',
          effortsKnown: true,
          policyAllowed: true,
          isDefault: true,
        },
      ],
      errors: [],
    }
    let budgetBody: Record<string, unknown> | null = null
    stubFetch((url, init) => {
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/pstack-plus/roles') && method === 'GET') return jsonResponse(rolesPayload)
      if (url.endsWith('/api/pstack-plus/catalog')) return jsonResponse(catalogPayload)
      if (url.endsWith('/api/pstack-plus/roles/budget')) {
        // jsdom 的 fetch stub 中 body 始终为字符串；显式收窄避免 no-base-to-string
        const raw = typeof init?.body === 'string' ? init.body : '{}'
        budgetBody = JSON.parse(raw)
        return jsonResponse({ ...rolesPayload, revision: 'rev-2', doc: { ...rolesPayload.doc, budget: budgetBody?.budget } })
      }
      throw new Error(`unexpected ${method} ${url}`)
    })
    render(<RolesTab locale="zh" ui={ui} />)
    await waitFor(() => expect(document.querySelector('.psp-entry__mode')).toBeTruthy())
    const modeSel = document.querySelector('.psp-entry__mode') as HTMLSelectElement
    fireEvent.change(modeSel, { target: { value: 'inherit' } })
    expect(screen.getByText(t('draftUnsaved'))).toBeTruthy()

    const mediumBtn = screen.getByRole('button', { name: t('medium') }) as HTMLButtonElement
    fireEvent.click(mediumBtn)
    await waitFor(() => expect(budgetBody?.budget).toBe('medium'))
    await waitFor(() => expect((screen.getByRole('button', { name: t('medium') }) as HTMLButtonElement).disabled).toBe(true))
    expect((document.querySelector('.psp-entry__mode') as HTMLSelectElement).value).toBe('inherit')
    expect(screen.getByText(t('draftUnsaved'))).toBeTruthy()
    expect(screen.getByRole('button', { name: t('close') })).toBeTruthy()
  })
})
