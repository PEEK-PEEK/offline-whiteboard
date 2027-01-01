// 离线白板插件系统类型定义 (v1.3.0)
import type { Editor } from 'tldraw'

export const PLUGINS_API_VERSION = '1.3.0'

export interface BoardInfo {
  id: string
  name: string
}

export interface PluginContext {
  editor: Editor | null
  board: BoardInfo
  boards: BoardInfo[]
  listBoards: () => BoardInfo[]
  createBoard: (name?: string, templateId?: string) => void
  switchBoard: (id: string) => void
  toast: (message: string) => void
  openPanel: (id: string) => void
  closePanel: () => void
  runCommand: (id: string) => void
  openCommandPalette: (query?: string) => void
  setFocusMode: (on: boolean) => void
  isFocusMode: () => boolean
}

export interface CommandDefinition {
  /** 约定 namespace.name，例如 core.bg-cycle */
  id: string
  title: string | (() => string)
  description?: string
  icon?: string
  category?: string
  keybinding?: string
  keywords?: string[]
  run: (ctx: PluginContext) => void | Promise<void>
}

/** @deprecated 当前版本未接入工具栏按钮渲染，保留仅为兼容旧插件注册不报错；如需工具入口请使用 registerCommand（Ctrl+K 命令面板） */
export interface ToolbarButtonDefinition {
  id: string
  title: string
  icon: string
  onClick: (ctx: PluginContext) => void | Promise<void>
}

export interface PanelDefinition {
  id: string
  title: string
  width?: number
  /** 渲染到模态内容区；可返回清理函数 */
  render: (container: HTMLElement, ctx: PluginContext) => void | (() => void)
}

export interface TemplateDefinition {
  id: string
  name: string
  description?: string
  icon?: string
  /** 一次性在当前白板创建初始结构（运行时自动包在 editor.run 内，并自动注册同名命令） */
  build: (editor: Editor, ctx: PluginContext) => void
}

export interface PluginDefinition {
  id: string
  name: string
  version: string
  description?: string
  /** 返回卸载清理函数 */
  setup: (api: PluginAPI) => void | (() => void)
}

/** 声明式插件定义辅助（与本地插件 api.registerPlugin 同一形状） */
export function definePlugin(def: PluginDefinition): PluginDefinition { return def }

export type PluginEvent = 'shapesChange' | 'boardChange' | 'dispose' | (string & {})
export type EventHandler = (payload?: unknown) => void

export interface PluginRecord {
  id: string
  name: string
  version: string
  description?: string
  source: 'builtin' | 'local'
  file?: string
  enabled: boolean
  error?: string
}

export interface PluginAPI {
  version: string
  registerPlugin: (plugin: PluginDefinition) => void
  registerCommand: (command: CommandDefinition) => void
  /** @deprecated 当前版本未接入工具栏按钮渲染，保留仅为兼容旧插件注册不报错；如需工具入口请使用 registerCommand（Ctrl+K 命令面板） */
  registerToolbarButton: (button: ToolbarButtonDefinition) => void
  registerPanel: (panel: PanelDefinition) => void
  registerTemplate: (template: TemplateDefinition) => void
  on: (event: PluginEvent, handler: EventHandler) => () => void
  emit: (event: string, payload?: unknown) => void
  getEditor: () => Editor | null
  /** 获取 App 能力桥（App 尚未挂载完成时返回 null） */
  getBridge: () => AppBridge | null
  getContext: () => PluginContext
  toast: (message: string) => void
  openPanel: (id: string) => void
  closePanel: () => void
  runCommand: (id: string) => void
  openCommandPalette: (query?: string) => void
  setFocusMode: (on: boolean) => void
  isFocusMode: () => boolean
  listCommands: () => CommandDefinition[]
  listPlugins: () => PluginRecord[]
  listTemplates: () => TemplateDefinition[]
  getPluginDisableKey: (p: PluginRecord) => string
  setPluginEnabled: (id: string, enabled: boolean) => void
  reloadLocalPlugins: () => Promise<{ loaded: number; errors: number }>
  openPluginsFolder: () => void
}

export interface AppBridge {
  getEditor: () => Editor | null
  getBoard: () => BoardInfo
  getBoards: () => BoardInfo[]
  createBoard: (name?: string, templateId?: string) => void
  switchBoard: (id: string) => void
  toast?: (message: string) => void
  openCommandPalette?: (query?: string) => void
  setFocusMode?: (on: boolean) => void
  isFocusMode?: () => boolean
  openPluginsFolder?: () => void
  reloadLocalPlugins?: () => Promise<{ loaded: number; errors: number }>
  cycleBg?: () => void
  openHelp?: () => void
}
