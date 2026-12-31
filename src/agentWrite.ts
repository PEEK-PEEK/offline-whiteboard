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
const DEFAULT_BRUSH_FONT = '"STXingkai", "STKaiti", "KaiTi", "FangSong", "Noto Serif SC", serif'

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
    } else if (op === 'art_text') {
      if (typeof it.text !== 'string' || it.text.trim() === '') return { ok: false, error: `items[${i}](art_text) 需要非空 text` }
      if (num(it.x) == null || num(it.y) == null) return { ok: false, error: `items[${i}](art_text) 需要数字 x, y` }
    } else if (op === 'brush_text') {
      if (typeof it.text !== 'string' || it.text.trim() === '') return { ok: false, error: `items[${i}](brush_text) 需要非空 text` }
      if (num(it.x) == null || num(it.y) == null) return { ok: false, error: `items[${i}](brush_text) 需要数字 x, y` }
    } else if (op === 'delete') {
      if (!Array.isArray(it.ids) || it.ids.length === 0 || !it.ids.every((id) => typeof id === 'string')) {
        return { ok: false, error: `items[${i}](delete) 需要 string[] ids` }
      }
    } else if (op === 'clear_agent') {
      // ok
    } else {
      return { ok: false, error: `items[${i}] 未知 op: ${op || '(空)'}；支持 note/text/shape/arrow/art_text/brush_text/delete/clear_agent` }
    }
  }
  return { ok: true, items: items as AgentItem[] }
}

/* ================= 真实画笔笔迹 brush_text:字体栅格 → Zhang-Suen 骨架 → 笔画折线 ================= */
function skeletonChainsFromLine(
  line: string,
  internalFontSize: number,
  fontFamily: string,
): { chains: { points: { x: number; y: number }[] }[]; pad: number; width: number; height: number } {
  const measure = document.createElement('canvas').getContext('2d')
  if (!measure) throw new Error('canvas unavailable')
  measure.font = `${internalFontSize}px ${fontFamily}`
  const tw = Math.ceil(measure.measureText(line).width)
  const pad = Math.round(internalFontSize * 0.3)
  const W = Math.min(2048, Math.max(8, tw + pad * 2))
  const H = Math.min(2048, Math.max(8, Math.ceil(internalFontSize * 1.35) + pad * 2))
  const cvs = document.createElement('canvas')
  cvs.width = W
  cvs.height = H
  const ctx = cvs.getContext('2d')
  if (!ctx) throw new Error('canvas 2d unavailable')
  ctx.clearRect(0, 0, W, H)
  ctx.font = `${internalFontSize}px ${fontFamily}`
  ctx.fillStyle = '#000'
  ctx.textBaseline = 'top'
  ctx.fillText(line, pad, pad)
  const data = ctx.getImageData(0, 0, W, H).data
  const g = new Uint8Array(W * H)
  for (let i = 0, n = W * H; i < n; i++) if (data[i * 4 + 3] > 100) g[i] = 1
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : g[y * W + x])
  const idxOf = (x: number, y: number) => y * W + x

  // Zhang-Suen 细化(8 邻域)
  let changed = true
  while (changed) {
    changed = false
    for (let pass = 0; pass < 2; pass++) {
      const del: number[] = []
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const i = idxOf(x, y)
          if (!g[i]) continue
          const p2 = at(x, y - 1), p3 = at(x + 1, y - 1), p4 = at(x + 1, y), p5 = at(x + 1, y + 1)
          const p6 = at(x, y + 1), p7 = at(x - 1, y + 1), p8 = at(x - 1, y), p9 = at(x - 1, y - 1)
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
          if (B < 2 || B > 6) continue
          const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2]
          let A = 0
          for (let k = 0; k < 8; k++) if (seq[k] === 0 && seq[k + 1] === 1) A++
          if (A !== 1) continue
          if (pass === 0) {
            if (p2 && p4 && p6) continue
            if (p4 && p6 && p8) continue
          } else {
            if (p2 && p4 && p8) continue
            if (p2 && p6 && p8) continue
          }
          del.push(i)
        }
      }
      if (del.length) {
        changed = true
        for (const i of del) g[i] = 0
      }
    }
  }

  // 构造骨架像素图并提取折线
  const dirs = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]]
  const neighbors = (i: number): number[] => {
    const x = i % W, y = (i / W) | 0
    const out: number[] = []
    for (const [dx, dy] of dirs) {
      const nx = x + dx, ny = y + dy
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
      if (g[ny * W + nx]) out.push(ny * W + nx)
    }
    return out
  }
  const deg = new Map<number, number>()
  for (let i = 0; i < W * H; i++) if (g[i]) deg.set(i, neighbors(i).length)
  const visited = new Set<string>()
  const edgeKey = (a: number, b: number) => (a < b ? a + ':' + b : b + ':' + a)
  const chains: number[][] = []
  const trace = (start: number) => {
    for (const first of neighbors(start)) {
      if (visited.has(edgeKey(start, first))) continue
      const chain = [start, first]
      visited.add(edgeKey(start, first))
      let prev = start
      let cur = first
      while (true) {
        if ((deg.get(cur) ?? 0) !== 2) break
        let next = -1
        for (const nb of neighbors(cur)) {
          if (nb === prev) continue
          if (visited.has(edgeKey(cur, nb))) continue
          next = nb
          break
        }
        if (next < 0) break
        visited.add(edgeKey(cur, next))
        chain.push(next)
        prev = cur
        cur = next
        if (cur === start) break
      }
      chains.push(chain)
    }
  }
  // 先处理端点/交叉点
  for (const [i, d] of deg) if (d !== 2) trace(i)
  // 再处理孤立环
  for (const [i, d] of deg) {
    if (d < 2) continue
    const nbs = neighbors(i)
    if (nbs.some((nb) => !visited.has(edgeKey(i, nb)))) trace(i)
  }

  const out: { points: { x: number; y: number }[] }[] = []
  for (const chain of chains) {
    if (chain.length < 5) continue
    const pts = chain.map((i) => ({ x: i % W, y: (i / W) | 0 }))
    // 简单滑动平均平滑
    for (let pass = 0; pass < 2; pass++) {
      for (let k = 1; k < pts.length - 1; k++) {
        pts[k] = {
          x: (pts[k - 1].x + pts[k].x * 2 + pts[k + 1].x) / 4,
          y: (pts[k - 1].y + pts[k].y * 2 + pts[k + 1].y) / 4,
        }
      }
    }
    out.push({ points: pts })
  }
  return { chains: out, pad, width: W, height: H }
}

function simplifyRDP(points: { x: number; y: number }[], eps: number): { x: number; y: number }[] {
  if (points.length <= 2) return points
  const keep = new Uint8Array(points.length)
  keep[0] = 1
  keep[points.length - 1] = 1
  const stack: [number, number][] = [[0, points.length - 1]]
  while (stack.length) {
    const [a, b] = stack.pop()!
    const ax = points[a].x, ay = points[a].y, bx = points[b].x, by = points[b].y
    const dx = bx - ax, dy = by - ay
    const len2 = dx * dx + dy * dy
    let maxD = -1, maxI = -1
    for (let i = a + 1; i < b; i++) {
      const px = points[i].x, py = points[i].y
      let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
      t = Math.max(0, Math.min(1, t))
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
      if (d > maxD) { maxD = d; maxI = i }
    }
    if (maxD > eps && maxI > 0) {
      keep[maxI] = 1
      stack.push([a, maxI], [maxI, b])
    }
  }
  const out: { x: number; y: number }[] = []
  for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i])
  return out
}

function brushTextStrokes(
  editor: Editor,
  item: AgentItem,
  meta: Record<string, unknown>,
): { count: number } {
  const text = str(item.text).replace(/\r\n/g, '\n')
  const lines = text.split('\n').filter((l) => l.length > 0)
  if (lines.length === 0) return { count: 0 }
  const fontSize = Math.max(60, Math.min(600, num(item.fontSize, 260) ?? 260))
  const fontFamily = str(item.fontFamily, DEFAULT_BRUSH_FONT)
  const color = colorOf(item.color, 'black')
  const size = sizeOf(item.size, 'xl')
  const strokeScale = Math.max(0.5, Math.min(4, num(item.strokeScale, 1.5) ?? 1.5))
  const x0 = num(item.x) ?? 0
  const y0 = num(item.y) ?? 0
  const internalFont = 160
  const pageScale = fontSize / internalFont
  const lineStep = fontSize * 1.32
  let count = 0
  for (let li = 0; li < lines.length; li++) {
    const { chains, pad } = skeletonChainsFromLine(lines[li], internalFont, fontFamily)
    const lineX = x0
    const lineY = y0 + li * lineStep
    for (const ch of chains) {
      const simp = simplifyRDP(ch.points, 1.0)
      if (simp.length < 2) continue
      const pagePts = simp.map((p) => ({ x: lineX + (p.x - pad) * pageScale, y: lineY + (p.y - pad) * pageScale }))
      // 每条笔画拆成最多 300 点的 draw 形状(长笔画)
      for (let s = 0; s < pagePts.length - 1; s += 299) {
        const seg = pagePts.slice(s, Math.min(pagePts.length, s + 300))
        if (seg.length < 2) continue
        let minX = Infinity, minY = Infinity
        for (const p of seg) { if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y }
        const local = seg.map((p) => ({ x: p.x - minX, y: p.y - minY, z: 0.5 }))
        editor.createShape({
          type: 'draw',
          x: minX,
          y: minY,
          props: {
            color,
            size,
            dash: 'draw',
            isPen: false,
            isComplete: true,
            scale: strokeScale,
            segments: [{ type: 'free', points: local }],
          },
          meta: { ...meta, dshAgent: { ...(meta.dshAgent as Record<string, unknown>), kind: 'brush_text' } },
        })
        count++
      }
    }
  }
  return { count }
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
        } else if (op === 'art_text') {
          // 书法/艺术字:用 canvas + 本机字体渲染透明 PNG,作为 image 形状插入
          const text = str(it.text).replace(/\r\n/g, '\n')
          const fontSize = Math.max(24, Math.min(600, num(it.fontSize, 180) ?? 180))
          const fontFamily = str(it.fontFamily, '"STXingkai", "STKaiti", "KaiTi", "FangSong", "Noto Serif SC", serif')
          const color = str(it.color, '#1a1a1a')
          const pad = Math.round(fontSize * 0.18)
          const lines = text.split('\n')
          const cvs = document.createElement('canvas')
          const ctx = cvs.getContext('2d')
          if (!ctx) throw new Error('canvas 2d context unavailable')
          const fontSpec = `600 ${fontSize}px ${fontFamily}`
          ctx.font = fontSpec
          const widths = lines.map((l) => ctx.measureText(l || ' ').width)
          const lineH = Math.round(fontSize * 1.25)
          const w = Math.max(2, Math.ceil(Math.max(...widths) + pad * 2))
          const h = Math.max(2, Math.ceil(lineH * lines.length + pad * 2))
          cvs.width = Math.min(4096, w)
          cvs.height = Math.min(4096, h)
          const c2 = cvs.getContext('2d')
          if (!c2) throw new Error('canvas 2d context unavailable')
          c2.font = fontSpec
          c2.textAlign = 'center'
          c2.textBaseline = 'middle'
          c2.fillStyle = color
          for (let li = 0; li < lines.length; li++) {
            c2.fillText(lines[li], cvs.width / 2, pad + lineH * li + lineH / 2)
          }
          const dataUrl = cvs.toDataURL('image/png')
          const assetId = 'asset:' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
          const anyEdAssets = editor as unknown as { createAssets?: (assets: unknown[]) => void }
          if (typeof anyEdAssets.createAssets !== 'function') throw new Error('editor.createAssets unavailable')
          anyEdAssets.createAssets([{
            id: assetId,
            typeName: 'asset',
            type: 'image',
            meta: {},
            props: {
              name: 'ai-art-text.png',
              src: dataUrl,
              w: cvs.width,
              h: cvs.height,
              mimeType: 'image/png',
              isAnimated: false,
              fileSize: dataUrl.length,
            },
          }])
          editor.createShape({
            type: 'image',
            x: num(it.x) ?? 0,
            y: num(it.y) ?? 0,
            props: { assetId, w: cvs.width, h: cvs.height, altText: text },
            meta: { ...meta },
          })
        } else if (op === 'brush_text') {
          brushTextStrokes(editor, it, meta)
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
