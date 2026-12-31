// 内置插件：核心命令（命令面板 / 白板切换 / 背景 / 墨迹渲染 / 复制 PNG / 插件管理器入口）
import { definePlugin, type PluginAPI } from '../types'
import { isInkCanvasEnabled, setInkCanvasEnabled } from '../../inkCanvas'
import { registerPluginsManagerPlugin } from './pluginsManager'

export function registerCorePlugins(api: PluginAPI): void {
  api.registerPlugin(definePlugin({
    id: 'builtin.core',
    name: '核心命令',
    version: '1.3.0',
    description: '命令面板、背景切换、多白板导航、墨迹渲染、画布截图',
    setup(api) {
      api.registerCommand({
        id: 'core.command-palette',
        title: '打开命令面板',
        description: '搜索并执行所有内置与插件命令（Ctrl+K）',
        icon: '⌘',
        category: '内置',
        keybinding: 'Ctrl+K',
        keywords: ['命令', '面板', '搜索', '快捷键', 'command'],
        run: (ctx) => ctx.openCommandPalette(),
      })
      api.registerCommand({
        id: 'core.new-board',
        title: '新建白板',
        description: '新建一块空白白板，旧板保留',
        icon: '+',
        category: '内置',
        keywords: ['新建', '白板', '空白'],
        run: (ctx) => ctx.createBoard(),
      })
      api.registerCommand({
        id: 'core.next-board',
        title: '切换到下一块白板',
        icon: '→',
        category: '多白板',
        keywords: ['切换', '下一块', '白板'],
        run: (ctx) => {
          const list = ctx.listBoards()
          if (list.length < 2) { ctx.toast('只有一块白板'); return }
          const i = list.findIndex((b) => b.id === ctx.board.id)
          ctx.switchBoard(list[(i + 1) % list.length].id)
        },
      })
      api.registerCommand({
        id: 'core.prev-board',
        title: '切换到上一块白板',
        icon: '←',
        category: '多白板',
        keywords: ['切换', '上一块', '白板'],
        run: (ctx) => {
          const list = ctx.listBoards()
          if (list.length < 2) { ctx.toast('只有一块白板'); return }
          const i = list.findIndex((b) => b.id === ctx.board.id)
          ctx.switchBoard(list[(i - 1 + list.length) % list.length].id)
        },
      })
      api.registerCommand({
        id: 'core.bg-cycle',
        title: '切换背景：点阵 / 网格 / 素白',
        icon: '∷',
        category: '内置',
        keywords: ['背景', '点阵', '网格', '素白'],
        run: () => {
          const bridge = api.getBridge()
          const invoke = (bridge as unknown as { cycleBg?: () => void } | null)?.cycleBg
          if (typeof invoke === 'function') invoke()
          else api.toast('请点击左上工具条的背景按钮切换')
        },
      })
      api.registerCommand({
        id: 'core.ink-canvas-toggle',
        title: () => (isInkCanvasEnabled() ? '墨迹渲染：关闭 Canvas（回 SVG）' : '墨迹渲染：开启 Canvas（实验）'),
        description: '手绘墨迹渲染实验开关：默认 SVG；Canvas 为可选实验路径，自动持久化',
        icon: '✎',
        category: '内置',
        keywords: ['墨迹', '渲染', 'canvas', 'svg', '性能'],
        run: () => {
          const next = !isInkCanvasEnabled()
          setInkCanvasEnabled(next)
          api.toast(next ? '已开启 Canvas 墨迹（实验）' : '已恢复 SVG 墨迹（默认）')
          api.emit('inkCanvasChange', { enabled: next })
          api.emit('runtimeRefresh')
        },
      })
      api.registerCommand({
        id: 'core.copy-png',
        title: '复制画布为 PNG',
        description: '把当前白板全部内容渲染为图片复制到剪贴板（失败时提示）',
        icon: '▣',
        category: '内置',
        keywords: ['复制', '图片', 'png', '截图', '导出'],
        run: async (ctx) => {
          const ed = ctx.editor
          if (!ed) return
          const shapes = ed.getCurrentPageShapes()
          if (!shapes.length) { ctx.toast('画布为空，没有可复制的内容'); return }
          try {
            const img = await ed.toImage(shapes, { format: 'png', background: true, padding: 16 })
            const blob = img.blob
            if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
              await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
              ctx.toast('画布 PNG 已复制到剪贴板')
            } else {
              const url = URL.createObjectURL(blob)
              const a = document.createElement('a')
              a.href = url
              a.download = `${ctx.board.name}.png`
              a.click()
              setTimeout(() => URL.revokeObjectURL(url), 1000)
              ctx.toast('当前环境不支持图片剪贴板，已下载 PNG')
            }
          } catch (err) {
            ctx.toast('复制画布失败：' + String(err))
          }
        },
      })
      api.registerCommand({
        id: 'core.help',
        title: '打开使用帮助',
        icon: '?',
        category: '内置',
        keywords: ['帮助', '快捷键', '说明'],
        run: () => {
          const bridge = api.getBridge() as unknown as { openHelp?: () => void } | null
          if (typeof bridge?.openHelp === 'function') bridge.openHelp()
          else document.querySelector<HTMLButtonElement>('[data-testid="dsh-help-btn"]')?.click()
        },
      })
    },
  }))

  registerPluginsManagerPlugin(api)
}
