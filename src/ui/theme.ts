// 全局主题偏好与状态同步辅助（与 tldraw 原生 ColorSchemeMenu 共用同一 userPreferences.colorScheme 数据源）
import { useValue, type Editor } from 'tldraw'

export type ColorSchemePref = 'light' | 'dark' | 'system'

export function getColorSchemePref(editor: Editor | null): ColorSchemePref {
  try {
    const c = editor?.user.getUserPreferences().colorScheme
    return c === 'light' || c === 'dark' ? c : 'system'
  } catch { return 'system' }
}

export function setColorSchemePref(editor: Editor | null, pref: ColorSchemePref): void {
  if (!editor) return
  try { editor.user.updateUserPreferences({ colorScheme: pref }) } catch {}
}

/** 基于 tldraw 信号系统精确订阅主题偏好与是否深色（原生菜单或本面板修改均即时响应） */
export function useEditorThemeSignals(editor: Editor | null): { pref: ColorSchemePref; isDark: boolean } {
  const pref = useValue(
    'wbColorSchemePref',
    () => (editor ? getColorSchemePref(editor) : 'system'),
    [editor],
  )
  const isDark = useValue(
    'wbIsDarkMode',
    () => (editor ? (() => { try { return !!editor.user.getIsDarkMode() } catch { return false } })() : false),
    [editor],
  )
  return { pref, isDark }
}
