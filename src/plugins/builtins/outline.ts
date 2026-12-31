// 内置插件：收尾整理（便签/文字 → Markdown 大纲，只读不改画布）
import { definePlugin, type PluginAPI } from '../types'
import { OUTLINE_EMPTY_HINT, buildOutline } from '../outline'

function button(label: string, testid: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'dsh-btn'
  b.textContent = label
  b.dataset.testid = testid
  b.title = title
  b.setAttribute('aria-label', title)
  b.addEventListener('click', onClick)
  return b
}

export function registerOutlinePlugin(api: PluginAPI): void {
  api.registerPlugin(definePlugin({
    id: 'builtin.outline',
    name: '收尾整理',
    version: '1.3.0',
    description: '把便签与文字按空间位置整理为 Markdown 大纲，可复制/下载',
    setup(api) {
      api.registerCommand({
        id: 'outline.export',
        title: '收尾整理：便签/文字 → Markdown 大纲',
        description: '按位置提取所有文字，生成可复制、可下载的 .md 大纲；不修改画布',
        icon: '≡',
        category: '收尾',
        keywords: ['收尾', '整理', '大纲', 'markdown', '导出', '便签', '文字'],
        run: (ctx) => api.openPanel('builtin.outline'),
      })
      api.registerToolbarButton({
        id: 'outline.export',
        title: '收尾整理：便签/文字 → Markdown 大纲',
        icon: '≡',
        onClick: () => api.openPanel('builtin.outline'),
      })
      api.registerPanel({
        id: 'builtin.outline',
        title: '收尾整理 · Markdown 大纲',
        width: 640,
        render(container, ctx) {
          const ed = api.getEditor()
          const result = ed ? buildOutline(ed, ctx.board.name) : { markdown: '', count: 0, items: [] }
          const wrap = document.createElement('div')
          wrap.className = 'dsh-outline'
          wrap.dataset.testid = 'dsh-outline-panel'

          if (!result.count) {
            const empty = document.createElement('div')
            empty.className = 'dsh-outline-empty'
            empty.dataset.testid = 'dsh-outline-empty'
            empty.textContent = OUTLINE_EMPTY_HINT
            wrap.appendChild(empty)
          } else {
            const meta = document.createElement('div')
            meta.className = 'dsh-outline-meta'
            meta.textContent = `共 ${result.count} 处文字 · 按空间位置排序 · 可直接编辑`
            wrap.appendChild(meta)
            const ta = document.createElement('textarea')
            ta.className = 'dsh-outline-text'
            ta.dataset.testid = 'dsh-outline-text'
            ta.value = result.markdown
            ta.spellCheck = false
            ta.setAttribute('aria-label', 'Markdown 大纲内容')
            wrap.appendChild(ta)

            const copy = async () => {
              try {
                await navigator.clipboard.writeText(ta.value)
                api.toast('已复制 Markdown 到剪贴板')
              } catch {
                ta.focus()
                ta.select()
                try {
                  document.execCommand('copy')
                  api.toast('已复制 Markdown 到剪贴板')
                } catch {
                  api.toast('复制失败，请手动选择文本复制')
                }
              }
            }
            const download = () => {
              try {
                const blob = new Blob(['\ufeff' + ta.value], { type: 'text/markdown;charset=utf-8' })
                const url = URL.createObjectURL(blob)
                const a = document.createElement('a')
                a.href = url
                a.download = `${(ctx.board.name || '白板').replace(/[\\/:*?"<>|]/g, '_')}-大纲.md`
                document.body.appendChild(a)
                a.click()
                a.remove()
                setTimeout(() => URL.revokeObjectURL(url), 1000)
                api.toast('已下载 .md 大纲')
              } catch (err) {
                api.toast('下载失败：' + String(err))
              }
            }
            const foot = document.createElement('div')
            foot.className = 'dsh-modal-foot'
            foot.appendChild(button('复制 Markdown', 'dsh-outline-copy', '复制全部 Markdown 文本', copy))
            foot.appendChild(button('下载 .md', 'dsh-outline-download', '下载为 Markdown 文件', download))
            foot.appendChild(button('关闭', 'dsh-outline-close', '关闭大纲窗口', () => api.closePanel()))
            wrap.appendChild(foot)
          }
          container.appendChild(wrap)
        },
      })
    },
  }))
}
