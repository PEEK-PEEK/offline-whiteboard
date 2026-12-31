// 内置插件：专注模式（仅切换 CSS 类，不改编辑器数据）
import { definePlugin, type PluginAPI } from '../types'

export function registerFocusPlugin(api: PluginAPI): void {
  api.registerPlugin(definePlugin({
    id: 'builtin.focus',
    name: '专注模式',
    version: '1.3.0',
    description: '隐藏所有工具栏与面板，只留画布；Ctrl+K 或悬浮按钮退出',
    setup(api) {
      const toggle = () => {
        const next = !api.isFocusMode()
        api.setFocusMode(next)
        api.toast(next ? '已进入专注模式 · Ctrl+K 或点右上角退出' : '已退出专注模式')
      }
      api.registerCommand({
        id: 'focus.toggle',
        title: '专注模式：开 / 关',
        description: '隐藏 tldraw 默认 UI 与自定义工具条，只保留画布与悬浮退出提示',
        icon: '◎',
        category: '专注',
        keybinding: 'Ctrl+Shift+F',
        keywords: ['专注', '沉浸', '隐藏', 'focus'],
        run: toggle,
      })
      api.registerToolbarButton({
        id: 'focus.toggle',
        title: '专注模式：隐藏所有界面，只留画布（Ctrl+K 退出）',
        icon: '◎',
        onClick: toggle,
      })
    },
  }))
}
