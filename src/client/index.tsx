/** 客户端入口：注册左侧边栏入口与主面板；CSS 经 Vite 构建提取后由宿主 ModuleLoader stylesheets 承载（随热更新替换）。 */
import './styles.css'
import { PanelApp, SettingsSection, SidebarIcon } from './App'
import { ModeToggle } from './ModeToggle'
import { detectLocale } from './i18n'
import { installRemoteTransport } from './remote-transport'

export const PANEL_ID = 'pstack-plus'

export function createClient(): { inject: string[]; apply(ctx: unknown): () => void } {
  return {
    inject: ['slots'],
    apply(ctx: unknown): () => void {
      const disposers: Array<() => void> = []
      // 0) 原生 Remote 数据通道（可选；失败自动回退本地 HTTP）
      try {
        disposers.push(installRemoteTransport(ctx))
      } catch (e) {
        console.warn('[pstack-plus] remote transport unavailable', e)
      }
      const c = ctx as {
        slots?: {
          register?: (options: Record<string, unknown>, component: unknown) => unknown
          inject?: (name: string, fn: () => void) => unknown
        }
      }
      const slots = c?.slots
      let disposed = false
      const cleanup = (): void => {
        if (disposed) return
        disposed = true
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          try {
            disposers[i]()
          } catch {
            /* 单个清理失败不影响其余 */
          }
        }
        disposers.length = 0
      }
      // 宿主未提供 slots 时也必须释放已安装的 Remote 传输/注入清理器，避免生命周期泄漏。
      if (!slots || typeof slots.register !== 'function') return cleanup
      const registerWith = (slotName: string, build: () => [Record<string, unknown>, unknown]): void => {
        const doRegister = (): void => {
          if (disposed) return
          try {
            const [options, Component] = build()
            if (disposed) return
            const off = slots.register!(options, Component)
            if (typeof off === 'function') {
              if (disposed) (off as () => void)()
              else disposers.push(off as () => void)
            }
          } catch (e) {
            console.warn(`[pstack-plus] register slot ${slotName} failed`, e)
          }
        }
        try {
          const injected = typeof slots.inject === 'function' ? slots.inject(slotName, doRegister) : doRegister()
          if (typeof injected === 'function') {
            if (disposed) (injected as () => void)()
            else disposers.push(injected as () => void)
          }
        } catch (e) {
          console.warn(`[pstack-plus] inject slot ${slotName} failed`, e)
        }
      }
      registerWith('sidebar.panellist', () => [
        { name: 'sidebar.panellist', id: PANEL_ID, label: () => (detectLocale() === 'en' ? 'pstack+' : 'pstack+'), order: 63 },
        SidebarIcon,
      ])
      registerWith('main', () => [{ name: 'main', key: PANEL_ID }, PanelApp])
      // 真实宿主设置页分区（插件管理页按包关联入口）
      registerWith('settings.section', () => [
        {
          name: 'settings.section',
          id: PANEL_ID,
          order: 80,
          label: () => (detectLocale() === 'en' ? 'pStack+' : 'pstack+'),
        },
        SettingsSection,
      ])
      // 会话视图标题栏工作流模式开关（session scope，标准 props 含 sessionId）
      registerWith('conversation.session.header.actions', () => [
        { name: 'conversation.session.header.actions', id: 'pstack-mode', order: 30 },
        ModeToggle,
      ])
      return cleanup
    },
  }
}
