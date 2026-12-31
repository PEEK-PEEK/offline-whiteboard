// 收尾整理：从当前白板提取文字并生成确定性 Markdown 大纲（不改画布）
import type { Editor } from 'tldraw'

export type TextItem = {
  id: string
  text: string
  type: string
  x: number
  y: number
  cy: number
  color: string
}

type RichTextNode = {
  type?: string
  text?: string
  content?: RichTextNode[]
}

/** 从 tldraw richText 文档递归提取纯文本，保留换行 */
export function extractRichText(richText: unknown): string {
  if (!richText || typeof richText !== 'object') return ''
  const root = richText as RichTextNode
  if (typeof root.text === 'string') return root.text
  const parts: string[] = []
  const walk = (node: RichTextNode | undefined) => {
    if (!node) return
    if (typeof node.text === 'string') { parts.push(node.text); return }
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'blockquote') parts.push('\n')
    if (Array.isArray(node.content)) for (const c of node.content) walk(c)
  }
  walk(root)
  return parts.join('').replace(/\n+/g, '\n').trim()
}

function shapeText(shape: Record<string, unknown>): string {
  const props = (shape.props && typeof shape.props === 'object' ? shape.props : {}) as Record<string, unknown>
  const rich = extractRichText(props.richText)
  if (rich) return rich
  if (typeof props.text === 'string' && props.text.trim()) return props.text.trim()
  if (typeof props.label === 'string' && props.label.trim()) return props.label.trim()
  return ''
}

/** 收集当前页所有带文字的形状，按视觉行(y)再按 x 稳定排序 */
export function collectTextItems(editor: Editor): TextItem[] {
  const shapes = editor.getCurrentPageShapes() as unknown as Array<Record<string, unknown> & { id: string }>
  const items: TextItem[] = []
  for (const s of shapes) {
    const text = shapeText(s)
    if (!text) continue
    const x = typeof s.x === 'number' ? s.x : 0
    const y = typeof s.y === 'number' ? s.y : 0
    let cy = y
    try {
      const bounds = editor.getShapePageBounds(s.id as never)
      if (bounds) cy = bounds.y + bounds.h / 2
    } catch {}
    const props = (s.props && typeof s.props === 'object' ? s.props : {}) as Record<string, unknown>
    items.push({
      id: String(s.id),
      text,
      type: String(s.type || ''),
      x,
      y,
      cy,
      color: typeof props.color === 'string' ? props.color : '',
    })
  }
  items.sort((a, b) => (Math.abs(a.cy - b.cy) > 1 ? a.cy - b.cy : a.x - b.x) || a.id.localeCompare(b.id))
  return items
}

/** 生成 Markdown 大纲：按空间行分组，保留用户原文（多行以缩进续行呈现） */
export function buildOutline(editor: Editor, boardName = '我的白板'): { markdown: string; count: number; items: TextItem[] } {
  const items = collectTextItems(editor)
  if (items.length === 0) {
    return { markdown: '', count: 0, items }
  }
  const lines: string[] = [`# ${boardName} · 大纲`, '']
  // 按 y 中心分组为视觉行（容差 96px），行间跨度大时另起一节
  const rows: TextItem[][] = []
  for (const it of items) {
    const last = rows[rows.length - 1]
    if (last && Math.abs(it.cy - last[0].cy) <= 96) last.push(it)
    else rows.push([it])
  }
  let section = 0
  let prevCy: number | null = null
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x || a.id.localeCompare(b.id))
    if (prevCy != null && row[0].cy - prevCy > 200) {
      section++
      lines.push(`## 区域 ${section + 1}`, '')
    }
    for (const it of row) {
      const parts = it.text.replace(/\r\n/g, '\n').split('\n')
      lines.push(`- ${parts[0]}`)
      for (let i = 1; i < parts.length; i++) lines.push(`  ${parts[i]}`)
    }
    prevCy = row[0].cy
  }
  return { markdown: lines.join('\n').trim() + '\n', count: items.length, items }
}

export const OUTLINE_EMPTY_HINT = '画布上没有可整理的文字，先写几张便签吧'
