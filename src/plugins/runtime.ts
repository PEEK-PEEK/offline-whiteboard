// 离线白板插件运行时：万物接插件（builtin 与本地插件共用同一套 API）
import type { Editor } from 'tldraw'
import {
  PLUGINS_API_VERSION,
  type AppBridge,
  type CommandDefinition,
  type EventHandler,
  type PanelDefinition,
  type PluginAPI,
  type PluginContext,
  type PluginDefinition,
  type PluginEvent,
  type PluginRecord,
  type TemplateDefinition,
  type ToolbarButtonDefinition,
} from './types'
export type { AppBridge, PluginAPI } from './types'

const DISABLED_KEY = 'dsh-plugins-disabled-v1'
const LOAD_WATCHDOG_KEY = 'dsh-plugin-load-watchdog-v1'

type InternalRecord = PluginRecord & {
  def?: PluginDefinition
  cleanup?: () => void
}

type Owned<T> = {
  def: T
  scope: Scope
  pluginId: string
}

class Scope {
  key: string
  source: 'builtin' | 'local'
  file?: string
  implicitPluginId: string | null = null
  currentPluginId: string | null = null
  hasDeclared = false
  pluginIds = new Set<string>()
  constructor(key: string, source: 'builtin' | 'local', file?: string) {
    this.key = key
    this.source = source
    this.file = file
  }
}

function readDisabled(): Set<string> {
  try {
    const raw = localStorage.getItem(DISABLED_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(arr) ? arr.map(String) : [])
  } catch {
    return new Set()
  }
}

function writeDisabled(set: Set<string>) {
  try { localStorage.setItem(DISABLED_KEY, JSON.stringify([...set])) } catch {}
}

function writeLoadWatchdog(files: string[]): void {
  try { localStorage.setItem(LOAD_WATCHDOG_KEY, JSON.stringify({ startedAt: Date.now(), files })) } catch {}
}

function clearLoadWatchdog(): void {
  try { localStorage.removeItem(LOAD_WATCHDOG_KEY) } catch {}
}

function readLoadWatchdog(): string | null {
  try { return localStorage.getItem(LOAD_WATCHDOG_KEY) } catch { return null }
}

export function isPluginDisabled(key: string): boolean {
  return readDisabled().has(key)
}

export function setPluginDisabled(key: string, disabled: boolean): void {
  const set = readDisabled()
  if (disabled) set.add(key)
  else set.delete(key)
  writeDisabled(set)
  pluginRuntime.notify()
}

function showToast(message: string): void {
  const text = String(message ?? '')
  if (!text) return
  try {
    let host = document.getElementById('dsh-toast-host')
    if (!host) {
      host = document.createElement('div')
      host.id = 'dsh-toast-host'
      host.className = 'dsh-toast-host'
      document.body.appendChild(host)
    }
    const el = document.createElement('div')
    el.className = 'dsh-toast'
    el.setAttribute('data-testid', 'dsh-toast')
    el.setAttribute('role', 'status')
    el.textContent = text
    host.appendChild(el)
    setTimeout(() => {
      el.classList.add('is-out')
      setTimeout(() => el.remove(), 240)
    }, 2800)
  } catch {}
}

export class PluginRuntime {
  private scopes = new Map<string, Scope>()
  private plugins = new Map<string, InternalRecord>()
  private commands = new Map<string, Owned<CommandDefinition>>()
  private buttons = new Map<string, Owned<ToolbarButtonDefinition>>()
  private panels = new Map<string, Owned<PanelDefinition>>()
  private templates = new Map<string, Owned<TemplateDefinition>>()
  private listeners: Array<{ event: string; handler: EventHandler; scope: Scope; pluginId: string }> = []
  private subscribers = new Set<() => void>()
  private builtinDefs = new Map<string, PluginDefinition>()
  private bridge: AppBridge | null = null
  private activePanelId: string | null = null
  private focusMode = false
  private reloadChain: Promise<unknown> = Promise.resolve()
  localErrors: Record<string, string> = {}

  /* ---------- 订阅/通知（供 React 轻量刷新） ---------- */
  subscribe(fn: () => void): () => void {
    this.subscribers.add(fn)
    return () => this.subscribers.delete(fn)
  }
  notify(): void {
    for (const fn of this.subscribers) {
      try { fn() } catch {}
    }
  }

  setBridge(bridge: AppBridge): void {
    this.bridge = bridge
    this.notify()
  }
  getBridge(): AppBridge | null { return this.bridge }
  clearBridge(): void { this.bridge = null }

  /* ---------- 上下文 ---------- */
  getContext(): PluginContext {
    const b = this.bridge
    const board = b?.getBoard() ?? { id: 'v1', name: '我的白板' }
    const boards = b?.getBoards() ?? [board]
    return {
      editor: b?.getEditor() ?? null,
      board,
      boards,
      listBoards: () => b?.getBoards() ?? [board],
      createBoard: (name, templateId) => b?.createBoard(name, templateId),
      switchBoard: (id) => b?.switchBoard(id),
      toast: showToast,
      openPanel: (id) => this.openPanel(id),
      closePanel: () => this.closePanel(),
      runCommand: (id) => this.runCommand(id),
      openCommandPalette: (query) => b?.openCommandPalette?.(query) ?? this.openCommandPaletteFallback(query),
      setFocusMode: (on) => this.setFocusMode(on),
      isFocusMode: () => this.isFocusMode(),
    }
  }

  private openCommandPaletteFallback(_query?: string) {
    showToast('请按 Ctrl+K 打开命令面板')
  }

  getEditor(): Editor | null { return this.bridge?.getEditor() ?? null }
  toast = showToast

  /* ---------- 作用域与 API ---------- */
  private ensureScope(key: string, source: 'builtin' | 'local', file?: string): Scope {
    let scope = this.scopes.get(key)
    if (!scope) {
      scope = new Scope(key, source, file)
      this.scopes.set(key, scope)
    }
    return scope
  }

  apiForScope(scope: Scope): PluginAPI {
    const activePluginId = () =>
      scope.currentPluginId ?? scope.implicitPluginId ?? scope.key
    const rejectConflict = (existing: { scope: Scope }, id: string) => {
      const msg = existing.scope.source === 'builtin'
        ? '注册被拒绝：id 已被内置功能占用 ' + id
        : '注册被拒绝：id 已被其他插件占用 ' + id
      console.warn('[plugins] ' + msg, { id, existingScope: existing.scope.key, incomingScope: scope.key })
      showToast(msg)
    }
    const attach = <T,>(map: Map<string, Owned<T>>, def: T & { id: string }): boolean => {
      if (!def || typeof def.id !== 'string' || !def.id) throw new Error('缺少 id')
      const existing = map.get(def.id)
      // 跨作用域不允许覆盖：内置功能与其它插件已占用的 id 受保护；同一作用域内重复注册允许更新
      if (existing && existing.scope !== scope) {
        rejectConflict(existing, def.id)
        return false
      }
      const pluginId = activePluginId()
      map.set(def.id, { def, scope, pluginId })
      this.notify()
      return true
    }
    return {
      version: PLUGINS_API_VERSION,
      registerPlugin: (def) => this.registerPlugin(def, scope),
      registerCommand: (def) => { attach(this.commands, def) },
      registerToolbarButton: (def) => { attach(this.buttons, def) },
      registerPanel: (def) => { attach(this.panels, def) },
      registerTemplate: (def) => {
        if (!def || typeof def.id !== 'string' || !def.id) throw new Error('缺少 id')
        // 模板会自动注册同名命令：先检查命令 id 是否已被其它作用域占用（含内置命令）
        const existingCmd = this.commands.get(def.id)
        if (existingCmd && existingCmd.scope !== scope) {
          rejectConflict(existingCmd, def.id)
          return
        }
        if (!attach(this.templates, def)) return
        // 用户自制模板自动进入命令面板（category「我的模板」），无需再手写一条命令
        if (!this.commands.has(def.id)) {
          attach(this.commands, {
            id: def.id,
            title: `模板：${def.name}`,
            description: def.description
              ? `在当前白板应用「${def.name}」模板（${def.description}）`
              : `在当前白板应用「${def.name}」模板（一步撤销）`,
            icon: def.icon || '✦',
            category: '我的模板',
            keywords: ['模板', def.name, def.id],
            run: (ctx) => {
              const ed = ctx.editor
              if (!ed) { showToast('画布尚未就绪'); return }
              try {
                ed.run(() => def.build(ed, ctx))
                ctx.toast(`已应用模板「${def.name}」`)
              } catch (err) {
                showToast('模板应用失败：' + String(err))
              }
            },
          })
        }
      },
      on: (event, handler) => this.on(event, handler, scope, activePluginId()),
      emit: (event, payload) => this.emit(event, payload),
      getEditor: () => this.getEditor(),
      getBridge: () => this.getBridge(),
      getContext: () => this.getContext(),
      toast: showToast,
      openPanel: (id) => this.openPanel(id),
      closePanel: () => this.closePanel(),
      runCommand: (id) => this.runCommand(id),
      openCommandPalette: (query) => this.getContext().openCommandPalette(query),
      setFocusMode: (on) => this.setFocusMode(on),
      isFocusMode: () => this.isFocusMode(),
      listCommands: () => this.listCommands(),
      listPlugins: () => this.listPlugins(),
      listTemplates: () => this.listTemplates(),
      getPluginDisableKey: (p) => this.getPluginDisableKey(p),
      setPluginEnabled: (id, enabled) => this.setPluginEnabled(id, enabled),
      reloadLocalPlugins: () => this.reloadLocalPlugins(),
      openPluginsFolder: () => {
        const bridge = this.bridge
        if (typeof bridge?.openPluginsFolder === 'function') bridge.openPluginsFolder()
        else showToast('仅在桌面版可用')
      },
    }
  }

  /** 全局 API（暴露为 window.dshPlugins，供调试/用户脚本调用） */
  get publicAPI(): PluginAPI {
    const scope = this.ensureScope('global', 'builtin')
    return this.apiForScope(scope)
  }

  registerPlugin(def: PluginDefinition, scope: Scope = this.ensureScope(`builtin:${def?.id || 'anon'}`, 'builtin')): void {
    if (!def || typeof def.id !== 'string' || !def.id || typeof def.setup !== 'function') {
      throw new Error('插件需要 id 与 setup(api)')
    }
    // 通过全局 API（publicAPI / window.dshPlugins）注册的插件归入独立的 builtin:<id> 作用域，
    // 不再占用共享的 'global' 作用域（全局 API 直接注册的命令等仍归 'global'）。
    if (scope.key === 'global') scope = this.ensureScope(`builtin:${def.id}`, 'builtin')

    const existingScope = [...this.scopes.values()].find((s) => s.pluginIds.has(def.id) || s.implicitPluginId === def.id)
    if (existingScope && existingScope !== scope) {
      const msg = '注册被拒绝：插件 id 已被占用 ' + def.id
      console.warn('[plugins] ' + msg, { existingScope: existingScope.key, incomingScope: scope.key })
      showToast(msg)
      return
    }
    // 即使该内置插件本次因被禁用而跳过加载，也要缓存定义，保证之后能重新启用
    if (scope.source === 'builtin') this.builtinDefs.set(def.id, def)
    if (isPluginDisabled(def.id) || isPluginDisabled(scope.key)) return
    if (this.plugins.has(def.id)) {
      this.unregisterPlugin(def.id, false)
      // unregisterPlugin 在插件是作用域内唯一成员时会移除该作用域；重新挂回原对象保持注册连续
      if (scope.key !== 'global' && this.scopes.get(scope.key) !== scope) this.scopes.set(scope.key, scope)
    }

    // 本地脚本先直接调用 registerCommand 再调用 registerPlugin 时，把先前注册归到正式插件名下
    if (!scope.hasDeclared && scope.implicitPluginId && this.plugins.has(scope.implicitPluginId)) {
      const implicit = scope.implicitPluginId
      for (const v of this.commands.values()) if (v.scope === scope && v.pluginId === implicit) v.pluginId = def.id
      for (const v of this.buttons.values()) if (v.scope === scope && v.pluginId === implicit) v.pluginId = def.id
      for (const v of this.panels.values()) if (v.scope === scope && v.pluginId === implicit) v.pluginId = def.id
      for (const v of this.templates.values()) if (v.scope === scope && v.pluginId === implicit) v.pluginId = def.id
      for (const l of this.listeners) if (l.scope === scope && l.pluginId === implicit) l.pluginId = def.id
      this.plugins.delete(implicit)
    }
    scope.hasDeclared = true
    scope.pluginIds.add(def.id)

    const rec: InternalRecord = {
      id: def.id,
      name: def.name || def.id,
      version: def.version || '0.0.0',
      description: def.description,
      source: scope.source,
      file: scope.file,
      enabled: true,
      def,
    }
    this.plugins.set(def.id, rec)
    const prevPluginId = scope.currentPluginId
    scope.currentPluginId = def.id
    try {
      const cleanup = def.setup(this.apiForScope(scope))
      if (typeof cleanup === 'function') rec.cleanup = cleanup
    } catch (err) {
      rec.error = String(err)
      showToast(`插件「${rec.name}」初始化失败：${rec.error}`)
    } finally {
      // setup 期间注册的命令/面板/模板/监听器按调用时刻归属 def.id；返回后恢复作用域原状态
      scope.currentPluginId = prevPluginId
    }
    this.notify()
  }

  unregisterPlugin(id: string, disabled = false): void {
    const rec = this.plugins.get(id)
    if (!rec) return
    const affectedScopes = [...this.scopes.values()].filter((s) => s.pluginIds.has(id) || s.implicitPluginId === id)
    if (disabled) setPluginDisabled(id, true)
    try { rec.cleanup?.() } catch {}
    for (const l of this.listeners.slice()) {
      if (l.pluginId === id && l.event === 'dispose') {
        try { l.handler({ pluginId: id, reason: disabled ? 'disabled' : 'unloaded' }) } catch {}
      }
    }
    this.removeByPluginId(id)
    for (const scope of affectedScopes) {
      scope.pluginIds.delete(id)
      // 共享的 'global' 作用域永不删除；非共享作用域在最后一个插件卸载后清理并移除
      if (scope.key !== 'global' && scope.pluginIds.size === 0) {
        this.removeByScope(scope)
        if (scope.implicitPluginId) this.plugins.delete(scope.implicitPluginId)
        this.scopes.delete(scope.key)
      }
    }
    this.plugins.delete(id)
    this.notify()
  }

  setPluginEnabled(id: string, enabled: boolean): void {
    const rec = this.plugins.get(id)
    if (!enabled) {
      setPluginDisabled(id, true)
      if (rec) this.unregisterPlugin(id, false)
      this.notify()
      return
    }
    setPluginDisabled(id, false)
    if (rec) {
      // 已经加载的插件无需重复 setup
      this.notify()
      return
    }
    if (id.startsWith('local:')) {
      void this.loadLocalPluginFromBridge(id.slice(6))
    } else {
      const def = this.builtinDefs.get(id)
      // 内置插件重新启用：固定回到它最初的 builtin:<id> 作用域
      if (def) this.registerPlugin(def, this.ensureScope(`builtin:${def.id}`, 'builtin'))
    }
    this.notify()
  }

  private removeByPluginId(pluginId: string): void {
    for (const map of [this.commands, this.buttons, this.panels, this.templates]) {
      for (const [k, v] of map) if (v.pluginId === pluginId) map.delete(k)
    }
    this.listeners = this.listeners.filter((l) => l.pluginId !== pluginId)
  }

  private removeByScope(scope: Scope): void {
    for (const map of [this.commands, this.buttons, this.panels, this.templates]) {
      for (const [k, v] of map) if (v.scope === scope) map.delete(k)
    }
    this.listeners = this.listeners.filter((l) => l.scope !== scope)
  }

  disposeScope(scope: Scope): void {
    // 通知本作用域插件释放资源（快照遍历：dispose 回调里调用 off 修改监听器也安全）
    for (const l of this.listeners.slice()) {
      if (l.scope === scope && l.event === 'dispose') {
        try { l.handler({ reason: 'unload' }) } catch {}
      }
    }
    for (const id of [...scope.pluginIds]) {
      try { this.plugins.get(id)?.cleanup?.() } catch {}
      this.plugins.delete(id)
    }
    if (scope.implicitPluginId) this.plugins.delete(scope.implicitPluginId)
    this.removeByScope(scope)
    scope.pluginIds.clear()
    // 共享的 'global' 作用域永不删除
    if (scope.key !== 'global') this.scopes.delete(scope.key)
    this.notify()
  }

  /* ---------- 事件 ---------- */
  on(event: PluginEvent, handler: EventHandler, scope?: Scope, pluginId?: string): () => void {
    const s = scope ?? this.ensureScope('global', 'builtin')
    const pid = pluginId ?? s.currentPluginId ?? s.implicitPluginId ?? s.key
    this.listeners.push({ event, handler, scope: s, pluginId: pid })
    return () => {
      this.listeners = this.listeners.filter((l) => !(l.scope === s && l.handler === handler))
    }
  }

  emit(event: string, payload?: unknown): void {
    for (const l of this.listeners.slice()) {
      if (l.event !== event) continue
      try { l.handler(payload) } catch (err) {
        const rec = this.plugins.get(l.pluginId)
        if (rec) rec.error = String(err)
      }
    }
    // 仅注册表刷新事件通知 React 订阅者；shapesChange 等高频画布事件不再触发顶层 App 重渲染
    if (event === 'runtimeRefresh') this.notify()
  }

  /* ---------- 查询 ---------- */
  listCommands(): CommandDefinition[] { return [...this.commands.values()].map((x) => x.def) }
  listToolbarButtons(): ToolbarButtonDefinition[] { return [...this.buttons.values()].map((x) => x.def) }
  listPanels(): PanelDefinition[] { return [...this.panels.values()].map((x) => x.def) }
  listTemplates(): TemplateDefinition[] { return [...this.templates.values()].map((x) => x.def) }
  listPlugins(): PluginRecord[] {
    const disabled = readDisabled()
    const localFileKeys = new Set<string>()
    const result: PluginRecord[] = []
    for (const rec of this.plugins.values()) {
      if (rec.source === 'local' && rec.file) localFileKeys.add(`local:${rec.file}`)
      result.push({ ...rec, enabled: !disabled.has(rec.id) && !(rec.file && disabled.has(`local:${rec.file}`)) })
    }
    // 被禁用的内置插件不在 plugins 表中，也从记忆中列出以便重新启用
    for (const key of disabled) {
      if (key.startsWith('builtin:') || !key.includes('.')) continue
      if (result.some((r) => r.id === key)) continue
      result.push({ id: key, name: key, version: '—', description: '已禁用（启用后重新加载）', source: 'builtin', enabled: false })
    }
    // 本地禁用但未声明插件的文件
    for (const key of disabled) {
      if (!key.startsWith('local:') || localFileKeys.has(key)) continue
      const file = key.slice(6)
      result.push({ id: key, name: file.replace(/\.js$/i, ''), version: '—', description: '本地插件（已禁用）', source: 'local', file, enabled: false })
    }
    return result.sort((a, b) => (a.source === b.source ? a.name.localeCompare(b.name) : a.source === 'builtin' ? -1 : 1))
  }
  getPluginDisableKey(p: PluginRecord): string {
    return p.source === 'local' && p.file ? `local:${p.file}` : p.id
  }

  runCommand(id: string): void {
    const cmd = this.commands.get(id)
    if (!cmd) {
      showToast(`未找到命令：${id}`)
      return
    }
    const panelBefore = this.activePanelId
    try {
      const r = cmd.def.run(this.getContext())
      if (r && typeof (r as Promise<unknown>).catch === 'function') {
        (r as Promise<unknown>).catch((err) => showToast(`命令执行失败：${String(err)}`))
      }
    } catch (err) {
      showToast(`命令执行失败：${String(err)}`)
    }
    // 普通命令不再无条件触发顶层重渲染；只有打开了/关闭了面板才需要刷新
    if (this.activePanelId !== panelBefore) this.notify()
  }

  /* ---------- 面板 / 专注模式 ---------- */
  openPanel(id: string): void {
    if (!this.panels.has(id)) { showToast(`未找到面板：${id}`); return }
    this.activePanelId = id
    this.notify()
  }
  closePanel(): void {
    if (this.activePanelId == null) return
    this.activePanelId = null
    this.notify()
  }
  getActivePanelId(): string | null { return this.activePanelId }
  getPanel(id: string): PanelDefinition | null { return this.panels.get(id)?.def ?? null }

  setFocusMode(on: boolean): void {
    this.focusMode = !!on
    try { document.body.classList.toggle('dsh-focus-mode', this.focusMode) } catch {}
    if (this.focusMode) this.closePanel()
    this.emit('focusChange', { enabled: this.focusMode })
    this.notify()
  }
  isFocusMode(): boolean { return this.focusMode }

  /* ---------- 本地插件加载 ---------- */
  private getLocalBridge(): LocalPluginBridge | undefined {
    return typeof window !== 'undefined' ? (window as unknown as { dshDesktop?: LocalPluginBridge }).dshDesktop : undefined
  }

  private async loadLocalPluginFromBridge(file: string): Promise<boolean> {
    const bridge = this.getLocalBridge()
    if (!bridge || typeof bridge.listPlugins !== 'function') {
      showToast('仅在桌面版可用')
      return false
    }
    try {
      const res = await bridge.listPlugins()
      const item = res && res.ok && Array.isArray(res.plugins)
        ? res.plugins.find((p) => p && p.file === file)
        : undefined
      if (!item) {
        showToast(`未找到本地插件：${file}`)
        this.notify()
        return false
      }
      const ok = this.loadLocalPlugin(file, item.source, true)
      this.notify()
      return ok
    } catch (err) {
      showToast('加载本地插件失败：' + String(err))
      this.notify()
      return false
    }
  }

  private makeLocalScope(file: string): Scope {
    const key = `local:${file}`
    const scope = this.ensureScope(key, 'local', file)
    scope.implicitPluginId = key
    const rec: InternalRecord = {
      id: key,
      name: file.replace(/\.js$/i, ''),
      version: '—',
      description: `本地脚本 · ${file}`,
      source: 'local',
      file,
      enabled: true,
    }
    this.plugins.set(key, rec)
    return scope
  }

  loadLocalPlugin(file: string, source?: string, replace = false): boolean {
    const key = `local:${file}`
    if (isPluginDisabled(key)) return false
    if (replace || this.scopes.has(key)) this.disposeScope(this.ensureScope(key, 'local', file))
    const scope = this.makeLocalScope(file)
    const api = this.apiForScope(scope)
    const dshWhiteboard = {
      version: PLUGINS_API_VERSION,
      getEditor: () => api.getEditor(),
      getContext: () => api.getContext(),
      getBoard: () => api.getContext().board,
      listBoards: () => api.getContext().listBoards(),
      createBoard: (name?: string, templateId?: string) => api.getContext().createBoard(name, templateId),
      switchBoard: (id: string) => api.getContext().switchBoard(id),
      runCommand: (id: string) => api.runCommand(id),
      toast: api.toast,
      on: api.on,
      openPanel: (id: string) => api.openPanel(id),
    }
    try {
      if (typeof source !== 'string') {
        const err = '插件源码为空'
        this.localErrors[file] = err
        this.plugins.get(key)!.error = err
        showToast(`插件「${file}」加载失败：${err}`)
        return false
      }
      // 本地插件是用户信任的 JS 代码；与 DSH 插件一致，直接授予 api / dshWhiteboard
      const fn = new Function('api', 'dshWhiteboard', `"use strict";\n${source}\n//# sourceURL=dsh-plugin-${file}`)
      fn(api, dshWhiteboard)
      delete this.localErrors[file]
      this.notify()
      return true
    } catch (err) {
      const msg = String(err)
      this.localErrors[file] = msg
      const rec = this.plugins.get(key)
      if (rec) rec.error = msg
      // 执行失败也保留已成功注册的命令/按钮，清理隐式空壳避免脏数据
      this.notify()
      showToast(`插件「${file}」加载失败：${msg}`)
      return false
    }
  }

  /**
   * 重新扫描并加载本地插件。多次调用会排队串行执行，避免并发 dispose/load 交错打乱作用域。
   * 手动重载不受看门狗拦截（用于异常中断后的恢复）；启动自动加载请用 autoLoadLocalPlugins()。
   */
  reloadLocalPlugins(_initial = false): Promise<{ loaded: number; errors: number }> {
    const runReload = () => this.doReloadLocalPlugins()
    const next = this.reloadChain.then(runReload, runReload)
    this.reloadChain = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * 启动时的本地插件自动加载入口：
   * 若上次加载批处理留下的看门狗标记仍在（说明上次执行中断/卡死），跳过本次自动加载并清除标记，
   * 让用户仍能进入白板；需要时可在插件管理器中手动「重新加载插件」。
   */
  async autoLoadLocalPlugins(): Promise<{ loaded: number; errors: number }> {
    const marker = readLoadWatchdog()
    if (marker !== null) {
      clearLoadWatchdog()
      let detail: unknown = marker
      try { detail = JSON.parse(marker) } catch {}
      console.warn('[plugins] 检测到上次加载本地插件未正常结束，已跳过本次自动加载', detail)
      showToast('检测到上次加载本地插件后异常中断，本次已暂停自动加载；如需启用请在插件管理中手动点击「重新加载插件」')
      return { loaded: 0, errors: 0 }
    }
    return this.reloadLocalPlugins()
  }

  private async doReloadLocalPlugins(): Promise<{ loaded: number; errors: number }> {
    for (const scope of [...this.scopes.values()]) {
      if (scope.source === 'local') this.disposeScope(scope)
    }
    this.localErrors = {}
    const bridge = this.getLocalBridge()
    if (!bridge || typeof bridge.listPlugins !== 'function') {
      this.notify()
      return { loaded: 0, errors: 0 }
    }
    try {
      const res = await bridge.listPlugins()
      if (!res || !res.ok || !Array.isArray(res.plugins)) {
        showToast('读取本地插件目录失败：' + (res?.error || 'unknown'))
        this.notify()
        return { loaded: 0, errors: 1 }
      }
      let loaded = 0, errors = 0
      const files = res.plugins.filter((p) => p && p.file).map((p) => p.file)
      // 启动看门狗：批处理开始前写入，正常结束（含单文件抛错被捕获）后清除；
      // 若某个脚本死循环把渲染进程卡死/被杀，标记会残留到下次启动。
      writeLoadWatchdog(files)
      try {
        for (const p of res.plugins) {
          if (!p || !p.file) continue
          // 被禁用的本地文件直接跳过，不计入失败
          if (isPluginDisabled(`local:${p.file}`)) continue
          const ok = this.loadLocalPlugin(p.file, p.source)
          ok ? loaded++ : errors++
        }
      } finally {
        clearLoadWatchdog()
      }
      this.notify()
      return { loaded, errors }
    } catch (err) {
      showToast('加载本地插件失败：' + String(err))
      this.notify()
      return { loaded: 0, errors: 1 }
    }
  }
}

export const pluginRuntime = new PluginRuntime()

/* ---------- 对外便捷函数（definePlugin / registerPlugin 同名覆盖） ---------- */
export function definePlugin(def: PluginDefinition): PluginDefinition { return def }
export function registerPlugin(def: PluginDefinition): void { pluginRuntime.registerPlugin(def) }

/* ---------- 本地插件 IPC 类型 ---------- */
export type LocalPluginBridge = {
  listPlugins: () => Promise<{
    ok: boolean
    dir?: string
    plugins?: Array<{ id: string; file: string; source: string }>
    error?: string
  }>
  openPlugins: () => Promise<{ ok: boolean; dir?: string; error?: string }>
}
