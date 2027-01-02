// 命令面板与插件面板宿主（React + tldraw 风格 CSS 变量）
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DefaultMainMenu,
  DefaultMainMenuContent,
  TldrawUiMenuGroup,
  TldrawUiMenuItem,
  type TLUiMainMenuProps,
} from 'tldraw'
import { useEditor, useValue, type Editor } from 'tldraw'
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

/**
 * 页面切换器：放在左上白色气泡栏（背景/专注/FPS 那一栏）里，替掉 tldraw 原生 PageMenu，避免重复入口。
 * 显示「页面 + 当前页名」，点开即可切页、新建、重命名、两步删除；App 直接把 liveEditor 传进来，不依赖 tldraw 菜单上下文。
 */
export function DshPageSwitcher({ editor }: { editor: Editor | null }) {
  const [pages, setPages] = useState<{ id: string; name: string }[]>([])
  const [currentPageId, setCurrentPageId] = useState('')
  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const cancelEditRef = useRef(false)
  const currentPage = pages.find((p) => p.id === currentPageId)

  useEffect(() => {
    if (!editor) { setPages([]); setCurrentPageId(''); return }
    const sync = () => {
      const nextPages = editor.getPages().map((p) => ({ id: String(p.id), name: p.name }))
      setPages((prev) => prev.length === nextPages.length && prev.every((p, i) => p.id === nextPages[i].id && p.name === nextPages[i].name) ? prev : nextPages)
      const cur = String(editor.getCurrentPageId())
      setCurrentPageId((prev) => (prev === cur ? prev : cur))
    }
    sync()
    const unsub = editor.store.listen(sync, { scope: 'all', source: 'all' })
    return () => { try { unsub() } catch {} }
  }, [editor])

  useEffect(() => {
    if (open) return
    setEditingId(null)
    setPendingDeleteId(null)
  }, [open])

  useEffect(() => {
    if (!editingId) return
    const raf = requestAnimationFrame(() => {
      try { inputRef.current?.focus(); inputRef.current?.select() } catch {}
    })
    return () => cancelAnimationFrame(raf)
  }, [editingId])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (editingId) {
        cancelEditRef.current = true
        setEditingId(null)
        return
      }
      if (pendingDeleteId) { setPendingDeleteId(null); return }
      setOpen(false)
      try { btnRef.current?.focus() } catch {}
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [open, editingId, pendingDeleteId])

  const startRename = (id: string, name: string) => {
    cancelEditRef.current = false
    setPendingDeleteId(null)
    setEditName(name)
    setEditingId(id)
  }
  const finishRename = () => {
    if (cancelEditRef.current) { cancelEditRef.current = false; return }
    if (!editingId || !editor) return
    const name = editName.trim()
    const page = editor.getPages().find((p) => String(p.id) === editingId)
    if (name && page && page.name !== name) editor.renamePage(page.id, name)
    setEditingId(null)
  }
  const createPage = () => {
    if (!editor) return
    const before = editor.getPages()
    const names = new Set(before.map((p) => p.name))
    let n = 1
    while (names.has(`页面 ${n}`)) n++
    editor.createPage({ name: `页面 ${n}` })
    const created = editor.getPages().find((p) => !before.some((b) => b.id === p.id))
    if (created) editor.setCurrentPage(created.id)
    setOpen(false)
  }
  const confirmDelete = (id: string) => {
    if (!editor || editor.getPages().length <= 1) return
    const page = editor.getPages().find((p) => String(p.id) === id)
    if (page) editor.deletePage(page.id)
    setPendingDeleteId(null)
  }
  const pickPage = (id: string) => {
    if (!editor) return
    const page = editor.getPages().find((p) => String(p.id) === id)
    if (page) editor.setCurrentPage(page.id)
    setOpen(false)
  }

  if (!editor) return null
  return (
    <div className="dsh-page-wrap" ref={rootRef}>
      <button
        ref={btnRef}
        type="button"
        className={'dsh-page-btn' + (open ? ' open' : '')}
        data-testid="page-menu.button"
        title={`当前页面：${currentPage?.name || '页面'}（点击切换 / 管理页面）`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <svg className="dsh-page-btn-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2.5h6l3 3v8h-9z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/><path d="M9.5 2.5v3h3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"/></svg>
        <span className="dsh-page-btn-name">{currentPage?.name || 'Page 1'}</span>
        <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
      </button>
      {open && (
        <div className="dsh-page-pop" role="menu" data-testid="dsh-page-pop">
          <div className="dsh-page-head">
            <div className="dsh-page-head-title">
              <span className="dsh-page-title">页面</span>
              <span className="dsh-page-count">{pages.length} 页</span>
            </div>
            <button type="button" className="dsh-btn dsh-btn-primary dsh-btn-sm" data-testid="dsh-page-new" onClick={createPage}>＋ 新建页面</button>
          </div>
          <div className="dsh-page-list">
            {pages.map((p, idx) => {
              const active = p.id === currentPageId
              return (
                <div key={p.id} className={'dsh-page-row' + (active ? ' active' : '')} data-testid="dsh-page-row">
                  {editingId === p.id ? (
                    <input
                      ref={inputRef}
                      className="dsh-page-input"
                      value={editName}
                      maxLength={40}
                      aria-label="页面名称"
                      onChange={(e) => setEditName(e.target.value)}
                      onBlur={finishRename}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() } }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="dsh-page-pick"
                      onClick={() => pickPage(p.id)}
                      title={`切换到「${p.name}」`}
                    >
                      <span className="dsh-page-idx">{idx + 1}</span>
                      <span className="dsh-page-name">{p.name}</span>
                      {active && <span className="dsh-page-check">当前</span>}
                    </button>
                  )}
                  {pendingDeleteId === p.id ? (
                    <span className="dsh-page-confirm">
                      <button type="button" className="dsh-page-confirm-del" onClick={() => confirmDelete(p.id)}>确认删除</button>
                      <button type="button" className="dsh-page-confirm-cancel" onClick={() => setPendingDeleteId(null)}>取消</button>
                    </span>
                  ) : (
                    <span className="dsh-page-actions">
                      <button type="button" className="dsh-page-act" title="重命名" aria-label={`重命名 ${p.name}`} onClick={() => startRename(p.id, p.name)}>✎</button>
                      {pages.length > 1 && (
                        <button type="button" className="dsh-page-act dsh-page-del" title="删除页面" aria-label={`删除 ${p.name}`} onClick={() => { setEditingId(null); setPendingDeleteId(p.id) }}>✕</button>
                      )}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
          <div className="dsh-page-foot">点击页面即可切换；删除页面会同时删除该页内容</div>
        </div>
      )}
    </div>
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
