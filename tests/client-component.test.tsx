// @vitest-environment jsdom
import * as React from 'react'
import { afterEach, describe, expect, test, vi } from 'vite-plus/test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ModeToggle } from '../src/client/ModeToggle'
import { PanelApp, SettingsSection } from '../src/client/App'

Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true })

function jsonResponse(data: unknown, status = 200): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return { ok: status >= 200 && status < 300, status, json: async () => ({ ok: true, data }) }
}

function errorResponse(code: string, message: string, status = 500): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return { ok: false, status, json: async () => ({ ok: false, error: { code, message, hint: 'retry' } }) }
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

describe('ModeToggle (conversation.session.header.actions)', () => {
  test('无 sessionId 时不渲染也不发起请求', () => {
    const fetchMock = stubFetch(() => {
      throw new Error('should not fetch')
    })
    const { container } = render(<ModeToggle />)
    expect(container.firstChild).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('加载状态、切换 POST 契约（x-pstack-api/同源）与 aria-pressed 更新', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    stubFetch((url, init) => {
      calls.push({ url, init })
      if (url.includes('/workflow?session_id=s1')) {
        return jsonResponse({ available: true, sessionId: 's1', state: { mode: 'off', remindersUsed: 0 } })
      }
      if (url.endsWith('/mode')) return jsonResponse({ sessionId: 's1', mode: 'on' })
      throw new Error(`unexpected ${url}`)
    })
    render(<ModeToggle sessionId="s1" />)
    const button = screen.getByRole('button') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('aria-busy')).toBeNull()
    await waitFor(() => expect(button.disabled).toBe(false))
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(button.getAttribute('aria-label')).toBe('工作流：已关闭')
    expect(button.textContent).toContain('工作流')
    expect(button.textContent).toContain('已关闭')

    fireEvent.click(button)
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'))
    expect(button.textContent).toContain('已开启')
    expect(button.getAttribute('aria-label')).toBe('工作流：已开启')
    expect(button.getAttribute('aria-busy')).toBeNull()

    const post = calls.find((c) => c.url.endsWith('/api/pstack-plus/mode'))
    if (!post) throw new Error('missing POST /mode call')
    const init = post.init
    if (!init) throw new Error('missing POST init')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('same-origin')
    expect((init.headers as Record<string, string>)['x-pstack-api']).toBe('1')
    const body = init.body
    expect(typeof body).toBe('string')
    expect(JSON.parse(body as string)).toEqual({ sessionId: 's1', mode: 'on' })
  })

  test('workflow.enabled=false（available=false）时禁用且给出不可用提示', async () => {
    stubFetch(() => jsonResponse({ available: false, sessionId: 's1', state: { mode: 'off', remindersUsed: 0 } }))
    render(<ModeToggle sessionId="s1" />)
    const button = screen.getByRole('button') as HTMLButtonElement
    await waitFor(() => expect(button.textContent).toContain('已关闭'))
    expect(button.disabled).toBe(true)
    expect(button.title).toContain('工作流未启用')
  })

  test('GET 失败展示 role=alert 且按钮显示失败态并禁用', async () => {
    stubFetch(() => Promise.reject(new Error('network down')))
    render(<ModeToggle sessionId="s1" />)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('状态同步失败')
    expect(alert.getAttribute('title')).toContain('PSTACK_CATALOG_UNAVAILABLE')
    const button = screen.getByRole('button') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.textContent).toContain('状态同步失败')
    expect(button.getAttribute('aria-pressed')).toBeNull()
  })

  test('POST 失败展示可访问错误并在结束后恢复可重试状态', async () => {
    let posts = 0
    stubFetch((url) => {
      if (url.includes('/workflow?session_id=s1')) {
        return jsonResponse({ available: true, sessionId: 's1', state: { mode: 'off', remindersUsed: 0 } })
      }
      if (url.endsWith('/mode')) {
        posts += 1
        return errorResponse('PSTACK_STATE_IO', 'disk full', 503)
      }
      throw new Error(`unexpected ${url}`)
    })
    render(<ModeToggle sessionId="s1" />)
    const button = screen.getByRole('button') as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('状态同步失败')
    expect(alert.getAttribute('title')).toContain('disk full')
    await waitFor(() => expect(button.disabled).toBe(false))
    expect(button.textContent).toContain('状态同步失败')
    expect(button.getAttribute('aria-pressed')).toBe('false')
    expect(posts).toBe(1)
  })

  test('POST 在途防重入；会话切换中止旧请求并复位 busy，迟到响应不覆盖新会话', async () => {
    const posts: Array<{ sid: string; signal?: AbortSignal; resolve: (value: unknown) => void }> = []
    stubFetch((url, init) => {
      if (url.includes('/workflow?session_id=s1')) {
        return jsonResponse({ available: true, sessionId: 's1', state: { mode: 'off', remindersUsed: 0 } })
      }
      if (url.includes('/workflow?session_id=s2')) {
        return jsonResponse({ available: true, sessionId: 's2', state: { mode: 'on', remindersUsed: 1 } })
      }
      if (url.endsWith('/mode')) {
        const rawBody = init?.body
        if (typeof rawBody !== 'string') throw new Error('mode 请求体必须是 JSON 字符串')
        const body = JSON.parse(rawBody) as { sessionId: string; mode: string }
        return new Promise((resolve) => {
          posts.push({ sid: body.sessionId, signal: init?.signal ?? undefined, resolve })
        })
      }
      throw new Error(`unexpected ${url}`)
    })
    const button = () => screen.getByRole('button') as HTMLButtonElement
    const { rerender } = render(<ModeToggle sessionId="s1" />)
    await waitFor(() => expect(button().disabled).toBe(false))
    fireEvent.click(button())
    fireEvent.click(button())
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(button().getAttribute('aria-busy')).toBe('true')
    expect(posts[0].signal?.aborted).toBe(false)

    rerender(<ModeToggle sessionId="s2" />)
    expect(posts[0].signal?.aborted).toBe(true)
    await waitFor(() => expect(button().getAttribute('aria-pressed')).toBe('true'))
    await waitFor(() => expect(button().disabled).toBe(false))
    expect(button().getAttribute('aria-busy')).toBeNull()

    // A→B→A 后发起的新 POST，其 busy 不能被第一次 A 请求的迟到收尾错误复位。
    rerender(<ModeToggle sessionId="s1" />)
    await waitFor(() => expect(button().getAttribute('aria-pressed')).toBe('false'))
    await waitFor(() => expect(button().disabled).toBe(false))
    fireEvent.click(button())
    await waitFor(() => expect(posts).toHaveLength(2))
    expect(posts[1].sid).toBe('s1')
    expect(button().getAttribute('aria-busy')).toBe('true')

    posts[0].resolve(jsonResponse({ sessionId: 's1', mode: 'on' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(button().getAttribute('aria-busy')).toBe('true')
    expect(button().disabled).toBe(true)

    posts[1].resolve(jsonResponse({ sessionId: 's1', mode: 'on' }))
    await waitFor(() => expect(button().getAttribute('aria-pressed')).toBe('true'))
    await waitFor(() => expect(button().disabled).toBe(false))
    expect(button().textContent).toContain('已开启')
  })

  test('卸载时中止在途请求，避免资源泄漏与卸载后 setState', async () => {
    let captured: AbortSignal | undefined
    stubFetch((_url, init) => {
      captured = init?.signal ?? undefined
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    })
    const { unmount } = render(<ModeToggle sessionId="s1" />)
    await waitFor(() => expect(captured).toBeTruthy())
    expect(captured?.aborted).toBe(false)
    unmount()
    expect(captured?.aborted).toBe(true)
    await Promise.resolve()
  })

  test('sessionId 切换竞态：旧会话的迟到响应不覆盖新会话状态', async () => {
    let resolveOld: ((value: unknown) => void) | undefined
    const oldPromise = new Promise((resolve) => {
      resolveOld = resolve
    })
    stubFetch((url) => {
      if (url.includes('session_id=s1')) return oldPromise
      if (url.includes('session_id=s2')) {
        return jsonResponse({ available: true, sessionId: 's2', state: { mode: 'on', remindersUsed: 1 } })
      }
      throw new Error(`unexpected ${url}`)
    })
    const { rerender } = render(<ModeToggle sessionId="s1" />)
    await waitFor(() => expect(screen.getByRole('button')).toBeTruthy())
    rerender(<ModeToggle sessionId="s2" />)
    const button = screen.getByRole('button') as HTMLButtonElement
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'))
    resolveOld?.(jsonResponse({ available: true, sessionId: 's1', state: { mode: 'off', remindersUsed: 0 } }))
    await Promise.resolve()
    expect(button.getAttribute('aria-pressed')).toBe('true')
    expect(button.textContent).toContain('已开启')
  })

  test('GET A→B→A 竞态：已中止的旧 A 响应不得覆盖新 A 会话', async () => {
    const pending: Array<{ resolve: (value: unknown) => void; signal?: AbortSignal }> = []
    stubFetch((url, init) => {
      if (url.includes('session_id=s1')) {
        return new Promise((resolve) => {
          pending.push({ resolve, signal: init?.signal ?? undefined })
        })
      }
      if (url.includes('session_id=s2')) {
        return jsonResponse({ available: true, sessionId: 's2', state: { mode: 'off', remindersUsed: 0 } })
      }
      throw new Error(`unexpected ${url}`)
    })
    const { rerender } = render(<ModeToggle sessionId="s1" />)
    await waitFor(() => expect(pending).toHaveLength(1))
    rerender(<ModeToggle sessionId="s2" />)
    await waitFor(() => expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(false))
    rerender(<ModeToggle sessionId="s1" />)
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[0].signal?.aborted).toBe(true)
    pending[1].resolve(jsonResponse({ available: true, sessionId: 's1', state: { mode: 'on', remindersUsed: 0 } }))
    const button = screen.getByRole('button') as HTMLButtonElement
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'))
    pending[0].resolve(jsonResponse({ available: true, sessionId: 's1', state: { mode: 'off', remindersUsed: 0 } }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(button.getAttribute('aria-pressed')).toBe('true')
  })
})

describe('SettingsSection / PanelApp (settings.section)', () => {
  test('SettingsSection 透传 close 并提供可访问关闭按钮、GitHub 入口与五个标签', async () => {
    stubFetch(() => errorResponse('PSTACK_CATALOG_UNAVAILABLE', 'offline'))
    const onClose = vi.fn()
    render(<SettingsSection close={onClose} />)
    const closeButton = screen.getByRole('button', { name: '关闭设置分区' })
    fireEvent.click(closeButton)
    expect(onClose).toHaveBeenCalledTimes(1)
    const github = screen.getByRole('link', { name: '打开 GitHub 仓库' }) as HTMLAnchorElement
    expect(github.href).toBe('https://github.com/xuanyuanchumo/dsh-pstack-plus')
    expect(github.target).toBe('_blank')
    expect(github.rel).toBe('noopener noreferrer')
    expect(screen.getAllByRole('tab')).toHaveLength(5)
    const rolesTab = screen.getByRole('tab', { name: '角色模型' })
    fireEvent.click(rolesTab)
    expect(rolesTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel').id).toBe('psp-panel-roles')
    await waitFor(() => expect(screen.getAllByText(/offline/).length).toBeGreaterThan(0))
    const repoTab = screen.getByRole('tab', { name: '仓库' })
    fireEvent.click(repoTab)
    expect(screen.getByRole('tabpanel').id).toBe('psp-panel-repo')
    const links = screen.getAllByRole('link') as HTMLAnchorElement[]
    expect(links.some((a) => a.href === 'https://github.com/xuanyuanchumo/dsh-pstack-plus')).toBe(true)
    expect(links.some((a) => a.href === 'https://github.com/xuanyuanchumo/dsh-pstack-plus/releases')).toBe(true)
    expect(links.some((a) => a.href === 'https://github.com/xuanyuanchumo/dsh-pstack-plus/issues')).toBe(true)
    expect(links.some((a) => a.href === 'https://github.com/backnotprop/pstack')).toBe(true)
    expect(screen.getAllByText(/releases\/latest\/download\/dsh-pstack-plus\.tgz/).length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText(/dsh plugin --profile desktop add github:xuanyuanchumo\/dsh-pstack-plus#v/).length).toBe(1)
    expect(screen.getByText('更新与 GitHub 超时排障')).toBeTruthy()
    expect(screen.getByText(/githubConnectionTimeoutMs: 20000/)).toBeTruthy()
    expect(screen.getByText(/ssh:\/\/git@ssh\.github\.com:443\/xuanyuanchumo\/dsh-pstack-plus\.git/)).toBeTruthy()
    expect(screen.getByText(/github-update-doctor\.mjs --profile desktop/)).toBeTruthy()
    for (const a of links) {
      expect(a.target).toBe('_blank')
      expect(a.rel).toBe('noopener noreferrer')
    }
  })

  test('PanelApp 无 onClose 时不渲染关闭按钮（sidebar/main 入口）', async () => {
    stubFetch(() => errorResponse('PSTACK_CATALOG_UNAVAILABLE', 'offline'))
    render(<PanelApp />)
    expect(screen.queryByRole('button', { name: '关闭设置分区' })).toBeNull()
    expect(screen.getByRole('tablist').getAttribute('aria-label')).toBe('pstack-plus')
    await waitFor(() => expect(screen.getAllByText(/offline/).length).toBeGreaterThan(0))
  })
})
