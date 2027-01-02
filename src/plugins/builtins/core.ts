// 内置插件：核心命令（命令面板 / 白板切换 / 背景 / 复制 PNG / 帮助 / 插件管理器入口）
import { definePlugin, type PluginAPI } from '../types'
import { registerPluginsManagerPlugin } from './pluginsManager'

export function registerCorePlugins(api: PluginAPI): void {
  api.registerPlugin(definePlugin({
    id: 'builtin.core',
    name: '核心命令',
    version: '1.3.0',
    description: '命令面板、背景切换、多白板导航、画布截图、帮助',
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
        id: 'core.new-page',
        title: '新建页面（当前白板）',
        description: '在当前白板内新建一个页面并切换过去',
        icon: '＋',
        category: '页面',
        keywords: ['新建', '页面', '新的一页', '分页', 'page'],
        run: (ctx) => {
          const ed = ctx.editor
          if (!ed) return
          const before = ed.getPages()
          const names = new Set(before.map((p) => p.name))
          let n = 1
          while (names.has(`页面 ${n}`)) n++
          ed.createPage({ name: `页面 ${n}` })
          const created = ed.getPages().find((p) => !before.some((b) => b.id === p.id))
          if (created) ed.setCurrentPage(created.id)
          ctx.toast('已新建页面')
        },
      })
      api.registerCommand({
        id: 'core.next-page',
        title: '切换到下一页',
        icon: '›',
        category: '页面',
        keywords: ['切换', '下一页', '页面', '翻页', 'page'],
        run: (ctx) => {
          const ed = ctx.editor
          if (!ed) return
          const pages = ed.getPages()
          if (pages.length < 2) { ctx.toast('当前白板只有一页'); return }
          const i = pages.findIndex((p) => p.id === ed.getCurrentPageId())
          ed.setCurrentPage(pages[(i + 1) % pages.length].id)
        },
      })
      api.registerCommand({
        id: 'core.prev-page',
        title: '切换到上一页',
        icon: '‹',
        category: '页面',
        keywords: ['切换', '上一页', '页面', '翻页', 'page'],
        run: (ctx) => {
          const ed = ctx.editor
          if (!ed) return
          const pages = ed.getPages()
          if (pages.length < 2) { ctx.toast('当前白板只有一页'); return }
          const i = pages.findIndex((p) => p.id === ed.getCurrentPageId())
          ed.setCurrentPage(pages[(i - 1 + pages.length) % pages.length].id)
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
          if (typeof bridge?.cycleBg === 'function') bridge.cycleBg()
          else api.toast('请通过左上角三横杠菜单切换背景')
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
          const bridge = api.getBridge()
          if (typeof bridge?.openHelp === 'function') bridge.openHelp()
          else window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'help' }))
        },
      })
    },
  }))

  registerPluginsManagerPlugin(api)
}
