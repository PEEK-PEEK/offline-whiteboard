// 执行 agent 写入命令:在白板上添加/删除形状,一步可撤销,不打断用户当前笔画
import type { Editor } from 'tldraw'

type AgentItem = Record<string, unknown>

const VALID_COLORS = new Set([
  'black', 'grey', 'blue', 'light-blue', 'yellow', 'orange', 'green', 'light-green', 'red', 'light-red', 'violet', 'light-violet', 'white',
])
const VALID_GEO = new Set([
  'rectangle', 'ellipse', 'triangle', 'diamond', 'cloud', 'star', 'heart', 'pentagon', 'hexagon', 'octagon', 'oval', 'rhombus', 'rhombus-2', 'trapezoid', 'check-box', 'x-box',
])
const VALID_FILL = new Set(['none', 'semi', 'solid', 'pattern'])
const VALID_SIZE = new Set(['s', 'm', 'l', 'xl'])

const num = (v: unknown, fallback?: number): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return fallback ?? null
}
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)
const colorOf = (v: unknown, fallback: string) => {
  const c = str(v, fallback)
  return VALID_COLORS.has(c) ? c : fallback
}
const sizeOf = (v: unknown, fallback: string) => {
  const s = str(v, fallback)
  return VALID_SIZE.has(s) ? s : fallback
}

export function richTextDoc(text: string) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n')
  return {
    type: 'doc',
    content: lines.map((line) => ({
      type: 'paragraph',
      ...(line ? { content: [{ type: 'text', text: line }] } : {}),
    })),
  }
}

function validateItems(items: unknown): { ok: true; items: AgentItem[] } | { ok: false; error: string } {
  if (!Array.isArray(items) || items.length === 0) return { ok: false, error: 'items 必须是非空数组' }
  if (items.length > 100) return { ok: false, error: '单次最多 100 个操作' }
  for (let i = 0; i < items.length; i++) {
    const it = items[i] as AgentItem | null
    if (!it || typeof it !== 'object') return { ok: false, error: `items[${i}] 不是对象` }
    const op = str(it.op)
    if (op === 'note' || op === 'text') {
      if (typeof it.text !== 'string' || it.text.trim() === '') return { ok: false, error: `items[${i}](${op}) 需要非空 text` }
      if (num(it.x) == null || num(it.y) == null) return { ok: false, error: `items[${i}](${op}) 需要数字 x, y` }
    } else if (op === 'shape') {
      if (num(it.x) == null || num(it.y) == null) return { ok: false, error: `items[${i}](shape) 需要数字 x, y` }
      const w = num(it.w, 160), h = num(it.h, 90)
      if (!(w! > 0) || !(h! > 0)) return { ok: false, error: `items[${i}](shape) w,h 必须大于 0` }
    } else if (op === 'arrow') {
      const x1 = num(it.x1 ?? (Array.isArray(it.from) ? it.from[0] : null))
      const y1 = num(it.y1 ?? (Array.isArray(it.from) ? it.from[1] : null))
      const x2 = num(it.x2 ?? (Array.isArray(it.to) ? it.to[0] : null))
      const y2 = num(it.y2 ?? (Array.isArray(it.to) ? it.to[1] : null))
      if (x1 == null || y1 == null || x2 == null || y2 == null) return { ok: false, error: `items[${i}](arrow) 需要 x1,y1,x2,y2 或 from:[x,y],to:[x,y]` }
    } else if (op === 'delete') {
      if (!Array.isArray(it.ids) || it.ids.length === 0 || !it.ids.every((id) => typeof id === 'string')) {
        return { ok: false, error: `items[${i}](delete) 需要 string[] ids` }
      }
    } else if (op === 'clear_agent') {
      // ok
    } else {
      return { ok: false, error: `items[${i}] 未知 op: ${op || '(空)'}；支持 note/text/shape/arrow/delete/clear_agent` }
    }
  }
  return { ok: true, items: items as AgentItem[] }
}

export function executeAgentCommand(editor: Editor, command: { id?: string; items?: unknown }) {
  const checked = validateItems(command.items)
  if (!checked.ok) return { ok: false, error: checked.error }
  const items = checked.items
  const cmdId = str(command.id, 'cmd')
  const meta = { dshAgent: { source: 'ai', at: new Date().toISOString(), commandId: cmdId } }

  const beforeIds = new Set(editor.getCurrentPageShapes().map((s) => s.id))
  const createdIds: string[] = []
  const deletedIds: string[] = []
  const errors: { index: number; error: string }[] = []

  const anyEd = editor as unknown as { mark?: () => string; history?: { squashToMark?: (id: string) => void } }
  let markId: string | null = null
  try {
    if (typeof anyEd.mark === 'function') markId = anyEd.mark()
  } catch { markId = null }

  const snapshotBefore = new Set(beforeIds)
  try {
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      const op = str(it.op)
      try {
        if (op === 'note') {
          const text = str(it.text).trim()
          const color = colorOf(it.color, 'yellow')
          const size = sizeOf(it.size, 'm')
          editor.createShape({
            type: 'note',
            x: num(it.x) ?? 0,
            y: num(it.y) ?? 0,
            props: { richText: richTextDoc(text), color, size },
            meta: { ...meta },
          })
        } else if (op === 'text') {
          const text = str(it.text).trim()
          const color = colorOf(it.color, 'blue')
          const size = sizeOf(it.size, 'm')
          editor.createShape({
            type: 'text',
            x: num(it.x) ?? 0,
            y: num(it.y) ?? 0,
            props: { richText: richTextDoc(text), color, size },
            meta: { ...meta },
          })
        } else if (op === 'shape') {
          const geoRaw = str(it.shape ?? it.geo, 'rectangle')
          const geo = VALID_GEO.has(geoRaw) ? geoRaw : 'rectangle'
          const w = num(it.w, 160) ?? 160
          const h = num(it.h, 90) ?? 90
          const color = colorOf(it.color, 'blue')
          const fill = VALID_FILL.has(str(it.fill)) ? str(it.fill) : 'none'
          const size = sizeOf(it.size, 'm')
          const dash = str(it.dash, 'draw')
          const label = str(it.text ?? it.label).trim()
          editor.createShape({
            type: 'geo',
            x: num(it.x) ?? 0,
            y: num(it.y) ?? 0,
            props: {
              geo,
              w,
              h,
              color,
              fill,
              size,
              dash,
              ...(label ? { richText: richTextDoc(label) } : {}),
            },
            meta: { ...meta },
          })
        } else if (op === 'arrow') {
          const x1 = num(it.x1 ?? (Array.isArray(it.from) ? it.from[0] : null)) ?? 0
          const y1 = num(it.y1 ?? (Array.isArray(it.from) ? it.from[1] : null)) ?? 0
          const x2 = num(it.x2 ?? (Array.isArray(it.to) ? it.to[0] : null)) ?? x1 + 120
          const y2 = num(it.y2 ?? (Array.isArray(it.to) ? it.to[1] : null)) ?? y1
          const color = colorOf(it.color, 'blue')
          const label = str(it.text ?? it.label).trim()
          editor.createShape({
            type: 'arrow',
            x: x1,
            y: y1,
            props: {
              start: { x: 0, y: 0 },
              end: { x: x2 - x1, y: y2 - y1 },
              color,
              ...(label ? { text: label } : {}),
            },
            meta: { ...meta },
          })
        } else if (op === 'delete') {
          const ids = (it.ids as string[])
          const existing = ids.filter((id) => !!editor.getShape(id))
          if (existing.length) { editor.deleteShapes(existing); deletedIds.push(...existing) }
        } else if (op === 'clear_agent') {
          const agentIds = editor
            .getCurrentPageShapes()
            .filter((s) => !!(s.meta as Record<string, unknown> | undefined)?.dshAgent)
            .map((s) => s.id)
          if (agentIds.length) { editor.deleteShapes(agentIds); deletedIds.push(...agentIds) }
        }
      } catch (err) {
        errors.push({ index: i, error: String(err) })
      }
    }
    // 统计新创建的 id(尚未存在过的形状)
    const after = editor.getCurrentPageShapes()
    for (const s of after) {
      if (!snapshotBefore.has(s.id) && !createdIds.includes(s.id)) createdIds.push(s.id)
    }
    if (createdIds.length === 0 && errors.length > 0) throw new Error(errors.map((e) => `#${e.index}: ${e.error}`).join('; '))
  } finally {
    try {
      if (markId && typeof anyEd.history?.squashToMark === 'function') anyEd.history.squashToMark(markId)
    } catch {}
  }
  return {
    ok: errors.length === 0,
    createdShapeIds: createdIds,
    deletedShapeIds: deletedIds,
    ...(errors.length ? { errors } : {}),
    message: errors.length
      ? `部分操作失败: ${errors.map((e) => `#${e.index} ${e.error}`).join('; ')}`
      : `已写入 ${createdIds.length} 个形状${deletedIds.length ? `，删除 ${deletedIds.length} 个` : ''}（用户可按 Ctrl+Z 撤销本次写入）`,
  }
}
