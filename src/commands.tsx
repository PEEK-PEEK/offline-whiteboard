// 命令面板与插件面板宿主（React + tldraw 风格 CSS 变量）
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DefaultMainMenu,
  DefaultMainMenuContent,
  TldrawUiMenuGroup,
  TldrawUiMenuItem,
  type TLUiMainMenuProps,
} from 'tldraw'
import { useEditor, useValue } from 'tldraw'
import { pluginRuntime } from './plugins/runtime'
import type { CommandDefinition } from './plugins/types'
import { getRenderMode, setRenderMode, type RenderMode } from './inkCanvas'

export type DshUiAction =
  | 'boards'
  | 'plugins'
  | 'command-palette'
  | 'focus-toggle'
  | 'bg-cycle'
  | 'help'
  | 'collab'

/** 从 tldraw 原生汉堡菜单气泡派发 UI 动作；App 监听后打开对应面板 */
export function dispatchUiAction(action: DshUiAction): void {
  window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: action }))
}

/** 自定义 tldraw MainMenu：完整保留原生菜单，再追加白板功能分组 */
export function DshMainMenu(props: TLUiMainMenuProps) {
  useRuntimeVersion()
  const editor = useEditor()
  const focusOn = useValue('menuFocusMode', () => editor.getInstanceState().isFocusMode, [editor])
  const isGridMode = useValue('menuIsGridMode', () => editor.getInstanceState().isGridMode, [editor])
  const [renderMode, setRenderModeState] = useState<RenderMode>(() => getRenderMode())
  const [bgMode, setBgModeState] = useState<string>(() => {
    try { return localStorage.getItem('dsh-bg-mode-v1') || 'dots' } catch { return 'dots' }
  })
  useEffect(() => {
    const sync = () => setRenderModeState(getRenderMode())
    window.addEventListener('dsh-ink-canvas-change', sync)
    return () => window.removeEventListener('dsh-ink-canvas-change', sync)
  }, [])
  useEffect(() => {
    const syncBg = (e: Event) => {
      const detail = (e as CustomEvent<string>)?.detail
      if (detail === 'dots' || detail === 'grid' || detail === 'plain') setBgModeState(detail)
    }
    window.addEventListener('dsh-bg-change', syncBg)
    return () => window.removeEventListener('dsh-bg-change', syncBg)
  }, [])
  const bgLabel = isGridMode ? '网格' : bgMode === 'grid' ? '素白' : bgMode === 'plain' ? '素白' : '点阵'
  const toggleRenderMode = () => {
    const next: RenderMode = getRenderMode() === 'canvas' ? 'svg' : 'canvas'
    setRenderMode(next)
    setRenderModeState(next)
  }
  return (
    <DefaultMainMenu {...props}>
      <DefaultMainMenuContent />
      <TldrawUiMenuGroup id="dsh">
        <TldrawUiMenuItem id="dsh-boards" label="白板与备份…" onSelect={() => dispatchUiAction('boards')} />
        <TldrawUiMenuItem id="dsh-plugins" label="插件管理…" onSelect={() => dispatchUiAction('plugins')} />
        <TldrawUiMenuItem
          id="dsh-command-palette"
          label="命令面板…"
          kbd="ctrl+k"
          onSelect={() => dispatchUiAction('command-palette')}
        />
        <TldrawUiMenuItem
          id="dsh-focus"
          label={focusOn ? '专注模式：开（点击退出）' : '专注模式：关（点击开启）'}
          kbd="ctrl+shift+f"
          onSelect={() => dispatchUiAction('focus-toggle')}
        />
        <TldrawUiMenuItem
          id="dsh-bg"
          label={`背景样式：${bgLabel}（点击切换）`}
          onSelect={() => dispatchUiAction('bg-cycle')}
        />
        <TldrawUiMenuItem
          id="dsh-render-mode"
          label={renderMode === 'canvas' ? '墨迹引擎：瓦片（点击切矢量）' : '墨迹引擎：矢量（点击切瓦片）'}
          onSelect={toggleRenderMode}
        />
        <TldrawUiMenuItem id="dsh-collab" label="多人协同…" onSelect={() => dispatchUiAction('collab')} />
        <TldrawUiMenuItem id="dsh-help" label="帮助…" onSelect={() => dispatchUiAction('help')} />
      </TldrawUiMenuGroup>
    </DefaultMainMenu>
  )
}

export function commandTitle(cmd: CommandDefinition): string {
  return typeof cmd.title === 'function' ? cmd.title() : cmd.title
}

export function useRuntimeVersion(): number {
  const [rev, setRev] = useState(0)
  useEffect(() => pluginRuntime.subscribe(() => setRev((v) => v + 1)), [])
  return rev
}

export function CommandPalette(props: {
  open: boolean
  initialQuery?: string
  onClose: () => void
}) {
  const { open, initialQuery = '', onClose } = props
  const rev = useRuntimeVersion()
  const [query, setQuery] = useState(initialQuery)
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (open) {
      setQuery(initialQuery)
      setActive(0)
      setTimeout(() => inputRef.current?.focus(), 10)
    }
  }, [open, initialQuery])

  const commands = useMemo(() => pluginRuntime.listCommands(), [rev])
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return commands
    return commands.filter((c) => {
      const hay = [commandTitle(c), c.description || '', c.id, c.category || '', ...(c.keywords || [])].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [commands, query])

  const grouped = useMemo(() => {
    const map = new Map<string, CommandDefinition[]>()
    for (const c of filtered) {
      const g = c.category || '其他'
      if (!map.has(g)) map.set(g, [])
      map.get(g)!.push(c)
    }
    return [...map.entries()]
  }, [filtered])

  useEffect(() => {
    if (active >= filtered.length) setActive(0)
  }, [filtered.length, active])

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-cmd-index="${active}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [active])

  if (!open) return null

  const run = (cmd: CommandDefinition) => {
    onClose()
    pluginRuntime.runCommand(cmd.id)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((i) => (filtered.length ? (i + 1) % filtered.length : 0))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0))
      return
    }
    if (e.key === 'Enter' && filtered[active]) {
      e.preventDefault()
      run(filtered[active])
    }
  }

  let flatIndex = -1
  return (
    <div className="dsh-cmd-mask" data-testid="dsh-command-mask" onMouseDown={onClose}>
      <div
        className="dsh-command"
        data-testid="dsh-command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <div className="dsh-cmd-search">
          <span className="dsh-cmd-search-icon" aria-hidden="true">⌕</span>
          <input
            ref={inputRef}
            className="dsh-cmd-input"
            data-testid="dsh-command-input"
            type="text"
            placeholder="搜索命令与插件…（↑↓ 选择 · Enter 执行 · Esc 关闭）"
            aria-label="搜索命令"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setActive(0) }}
          />
          <kbd className="dsh-cmd-kbd">Esc</kbd>
        </div>
        <div className="dsh-cmd-list" data-testid="dsh-command-list" ref={listRef}>
          {filtered.length === 0 ? (
            <div className="dsh-cmd-empty" data-testid="dsh-command-empty">没有匹配的命令</div>
          ) : (
            grouped.map(([group, list]) => (
              <div key={group} className="dsh-cmd-group">
                <div className="dsh-cmd-group-title">{group}</div>
                {list.map((cmd) => {
                  flatIndex++
                  const idx = flatIndex
                  return (
                    <button
                      key={cmd.id}
                      type="button"
                      data-cmd-index={idx}
                      data-testid="dsh-command-item"
                      data-command-id={cmd.id}
                      className={'dsh-cmd-item' + (idx === active ? ' active' : '')}
                      title={`${commandTitle(cmd)}${cmd.description ? ' — ' + cmd.description : ''}`}
                      onMouseEnter={() => setActive(idx)}
                      onClick={() => run(cmd)}
                    >
                      <span className="dsh-cmd-icon" aria-hidden="true">{cmd.icon || '•'}</span>
                      <span className="dsh-cmd-text">
                        <span className="dsh-cmd-title">{commandTitle(cmd)}</span>
                        {cmd.description && <span className="dsh-cmd-desc">{cmd.description}</span>}
                      </span>
                      <span className="dsh-cmd-right">
                        {cmd.keybinding && <kbd className="dsh-cmd-kbd">{cmd.keybinding}</kbd>}
                        <span className="dsh-cmd-id">{cmd.id}</span>
                      </span>
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>
        <div className="dsh-cmd-footer">
          <span>{filtered.length} 条命令 · Ctrl+K 打开</span>
          <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
        </div>
      </div>
    </div>
  )
}

export function PluginPanelHost() {
  useRuntimeVersion()
  const panelId = pluginRuntime.getActivePanelId()
  const panel = panelId ? pluginRuntime.getPanel(panelId) : null
  const bodyRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!panel || !bodyRef.current) return
    let cleanup: void | (() => void)
    try {
      cleanup = panel.render(bodyRef.current, pluginRuntime.getContext())
    } catch (err) {
      bodyRef.current.textContent = '面板渲染失败：' + String(err)
    }
    return () => {
      try { if (typeof cleanup === 'function') cleanup() } catch {}
    }
    // 面板 id 变化时重新渲染；命令/插件列表变化不重建已打开面板的 DOM
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel?.id])

  if (!panel) return null
  return (
    <div className="dsh-modal-mask" data-testid="dsh-modal-mask" onMouseDown={() => pluginRuntime.closePanel()}>
      <div
        className="dsh-modal"
        data-testid="dsh-plugin-panel"
        role="dialog"
        aria-modal="true"
        aria-label={panel.title}
        style={{ width: `min(${panel.width || 560}px, 92vw)` }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="dsh-modal-head">
          <span>{panel.title}</span>
          <button
            type="button"
            className="dsh-modal-close"
            data-testid="dsh-panel-close"
            title="关闭"
            aria-label="关闭弹窗"
            onClick={() => pluginRuntime.closePanel()}
          >×</button>
        </div>
        <div className="dsh-modal-body" ref={bodyRef} />
      </div>
    </div>
  )
}
