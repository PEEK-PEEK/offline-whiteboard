// 把 tldraw 画布转换为 AI / agent 友好的结构化信息
// 输出:形状(带页面坐标包围盒、文本、样式、连线)、笔迹简化路径、区域聚类、视口与选中状态
import type { Editor, TLShape, TLShapeId } from 'tldraw'
import { eraseMasksForDrawShape } from './eraseShape'

type Bounds = { x: number; y: number; w: number; h: number }
type Pt = { x: number; y: number }
type RawShape = {
  id: TLShapeId
  type: string
  x: number
  y: number
  rotation: number
  isLocked: boolean
  opacity: number
  parentId: string
  meta?: Record<string, unknown>
  props: Record<string, unknown>
}

const r2 = (v: number) => Math.round(v * 100) / 100

// 内容指纹(与 exportedAt/视口无关):画布内容变化才变,便于 agent 判断"上次读之后有没有变化"
function contentRevision(parts: unknown): string {
  const text = JSON.stringify(parts)
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return 'rev-' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

function richTextToPlain(node: unknown): string {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (typeof node !== 'object') return ''
  const n = node as { type?: string; text?: string; content?: unknown[] }
  if (typeof n.text === 'string') return n.text
  if (!Array.isArray(n.content)) return ''
  let out = ''
  for (const c of n.content) {
    out += richTextToPlain(c)
    const t = (c as { type?: string } | null)?.type
    if (t === 'paragraph' || t === 'heading' || t === 'listItem') out += '\n'
  }
  return out
}

function plainTextOf(props: Record<string, unknown>): string {
  const candidates: unknown[] = [props.richText, props.text, props.name]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim()
    if (c && typeof c === 'object') {
      const text = richTextToPlain(c).replace(/\n{3,}/g, '\n\n').trim()
      if (text) return text
    }
  }
  return ''
}

function boxToBounds(b: unknown): Bounds | null {
  if (!b || typeof b !== 'object') return null
  const o = b as Record<string, number>
  const x = o.x ?? o.minX ?? 0
  const y = o.y ?? o.minY ?? 0
  const w = o.w ?? (o.maxX != null ? o.maxX - x : 0)
  const h = o.h ?? (o.maxY != null ? o.maxY - y : 0)
  return { x: r2(x), y: r2(y), w: r2(w), h: r2(h) }
}

function unionBounds(a: Bounds | null, b: Bounds | null): Bounds | null {
  if (!a) return b
  if (!b) return a
  const minX = Math.min(a.x, b.x)
  const minY = Math.min(a.y, b.y)
  const maxX = Math.max(a.x + a.w, b.x + b.w)
  const maxY = Math.max(a.y + a.h, b.y + b.h)
  return { x: r2(minX), y: r2(minY), w: r2(maxX - minX), h: r2(maxY - minY) }
}

function samplePoints(points: Pt[], maxPoints: number): Pt[] {
  if (points.length <= maxPoints) return points
  const out: Pt[] = []
  const n = points.length
  for (let i = 0; i < maxPoints; i++) {
    const idx = Math.round((i * (n - 1)) / (maxPoints - 1))
    out.push(points[idx])
  }
  return out
}

function distPointToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax
  const dy = by - ay
  const len2 = dx * dx + dy * dy
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

// 局部坐标点是否落在任一擦除遮罩胶囊内(点到折线最短距离 <= w/2)
function pointInEraseMasks(x: number, y: number, masks: { w: number; pts: number[] }[]): boolean {
  for (const m of masks) {
    const pts = m.pts
    if (!pts || pts.length < 2) continue
    const half = m.w / 2
    if (pts.length === 2) {
      if (Math.hypot(x - pts[0], y - pts[1]) <= half) return true
      continue
    }
    for (let k = 0; k + 3 < pts.length; k += 2) {
      if (distPointToSegment(x, y, pts[k], pts[k + 1], pts[k + 2], pts[k + 3]) <= half) return true
    }
  }
  return false
}

function visibleBoundsOf(points: Pt[]): Bounds | null {
  if (!points.length) return null
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const p of points) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  if (!Number.isFinite(minX)) return null
  return { x: r2(minX), y: r2(minY), w: r2(maxX - minX), h: r2(maxY - minY) }
}

function clusterRegions(items: { id: string; type: string; bounds: Bounds; text?: string }[], margin = 16) {
  const n = items.length
  if (n === 0 || n > 800) return []
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i] }
    return i
  }
  const union = (a: number, b: number) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[rb] = ra }
  const expanded = items.map((it) => ({
    x1: it.bounds.x - margin,
    y1: it.bounds.y - margin,
    x2: it.bounds.x + it.bounds.w + margin,
    y2: it.bounds.y + it.bounds.h + margin,
  }))
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = expanded[i], b = expanded[j]
      if (a.x1 <= b.x2 && a.x2 >= b.x1 && a.y1 <= b.y2 && a.y2 >= b.y1) union(i, j)
    }
  }
  const groups = new Map<number, { ids: string[]; bounds: Bounds | null; textCount: number }>()
  for (let i = 0; i < n; i++) {
    const g = find(i)
    const cur = groups.get(g) ?? { ids: [], bounds: null, textCount: 0 }
    cur.ids.push(items[i].id)
    cur.bounds = unionBounds(cur.bounds, items[i].bounds)
    if (items[i].text) cur.textCount++
    groups.set(g, cur)
  }
  const list = [...groups.values()].map((g, i) => ({
    id: `region-${i + 1}`,
    bounds: g.bounds,
    shapeIds: g.ids,
    shapeCount: g.ids.length,
    textCount: g.textCount,
  }))
  list.sort((a, b) => (a.bounds?.y ?? 0) - (b.bounds?.y ?? 0) || (a.bounds?.x ?? 0) - (b.bounds?.x ?? 0))
  return list.map((r, i) => ({ ...r, id: `region-${i + 1}` }))
}

export function buildCanvasExport(editor: Editor, opts: { boardId: string; boardName: string }) {
  const allShapes = editor.getCurrentPageShapesSorted() as unknown as RawShape[]
  // 局部擦痕形状(dsh-erase)不是可见内容:不计入 counts/totalShapes/totalBounds/shapes/texts/regions
  let eraseMarkCount = 0
  const shapes: RawShape[] = []
  for (const s of allShapes) {
    if (s.type === 'dsh-erase') eraseMarkCount++
    else shapes.push(s)
  }
  const snapshot = editor.store.getStoreSnapshot() as unknown as { store: Record<string, { typeName?: string; [k: string]: unknown }> }
  const records = Object.values(snapshot.store || {})
  const bindings = records.filter((r) => r.typeName === 'binding') as unknown as Array<{
    id: string; type?: string; fromId?: string; toId?: string; props?: Record<string, unknown>
  }>
  const assets = new Map<string, { type?: string; props?: Record<string, unknown> }>()
  for (const r of records) {
    if (r.typeName === 'asset') assets.set((r as { id: string }).id, r as { type?: string; props?: Record<string, unknown> })
  }
  const shapeIds = new Set<string>(shapes.map((s) => s.id))
  const frames = new Map<string, string>()
  for (const s of shapes) if (s.type === 'frame') frames.set(s.id, String(s.props.name || 'Frame'))

  const exportedShapes: Record<string, unknown>[] = []
  const ink: Record<string, unknown>[] = []
  const texts: { id: string; type: string; text: string; bounds: Bounds | null }[] = []
  const regionItems: { id: string; type: string; bounds: Bounds; text?: string }[] = []
  const counts: Record<string, number> = {}
  let totalBounds: Bounds | null = null
  let order = 0

  for (const shape of shapes) {
    const p = shape.props || {}
    const type = shape.type
    counts[type] = (counts[type] || 0) + 1
    order++

    if (type === 'draw') {
      const tf = editor.getShapePageTransform(shape.id)
      const segments = (p.segments as Array<{ points?: Array<{ x: number; y: number }> }> | undefined) ?? []
      // 当前生效的局部擦除遮罩(形状局部坐标,已按目标绑定与时间序过滤;不读旧的 meta.dshMasks)
      const masks = eraseMasksForDrawShape(editor, shape as unknown as TLShape)
      const pagePts: Pt[] = []
      const alivePagePts: Pt[] = []
      let pointCount = 0
      let coveredCount = 0
      for (const seg of segments) {
        const pts = seg.points || []
        pointCount += pts.length
        for (const pt of pts) {
          const covered = masks.length > 0 && pointInEraseMasks(pt.x, pt.y, masks)
          const q = tf.applyToPoint({ x: pt.x, y: pt.y })
          const pagePt = { x: r2(q.x), y: r2(q.y) }
          pagePts.push(pagePt)
          if (covered) coveredCount++
          else alivePagePts.push(pagePt)
        }
      }
      let b: Bounds | null
      let sampledPoints: number[][]
      let maskedInfo: Record<string, unknown> = {}
      let fullyErased = false
      if (masks.length > 0) {
        const erasedFraction = pointCount > 0 ? Math.round((coveredCount / pointCount) * 100) / 100 : 0
        fullyErased = pointCount > 0 && alivePagePts.length === 0
        maskedInfo = { masked: true, maskCount: masks.length, erasedFraction }
        if (fullyErased) {
          // 整笔采样点全部落在擦除遮罩内:没有可见墨迹
          b = null
          sampledPoints = []
        } else {
          b = visibleBoundsOf(alivePagePts)
          sampledPoints = samplePoints(alivePagePts, 16).map((pt) => [pt.x, pt.y])
        }
      } else {
        b = boxToBounds(editor.getShapePageBounds(shape.id))
        sampledPoints = samplePoints(pagePts, 16).map((pt) => [pt.x, pt.y])
      }
      totalBounds = unionBounds(totalBounds, b)
      const item = {
        id: shape.id,
        bounds: b,
        color: p.color ?? 'black',
        size: p.size ?? 'm',
        pointCount,
        sampledPoints, // 简化路径(最多16点,页面坐标);有擦除遮罩时只取未被擦掉的采样点
        ...maskedInfo,
        ...(fullyErased ? { fullyErased: true } : {}),
        ...(b ? { _type: type } : {}),
      }
      ink.push(item)
      if (b) regionItems.push({ id: shape.id, type, bounds: b })
      continue
    }

    const b = boxToBounds(editor.getShapePageBounds(shape.id))
    totalBounds = unionBounds(totalBounds, b)
    const text = plainTextOf(p)
    const info: Record<string, unknown> = {
      id: shape.id,
      type,
      order,
      bounds: b,
      rotation: r2(Number(shape.rotation || 0)),
      color: p.color ?? 'black',
      opacity: Number(shape.opacity ?? 1),
      locked: !!shape.isLocked,
      parentId: shape.parentId,
    }
    const frameName = shape.parentId && frames.has(shape.parentId) ? frames.get(shape.parentId) : undefined
    if (frameName) info.frame = { id: shape.parentId, name: frameName }
    if (text) info.text = text

    if (type === 'geo') {
      info.geo = p.geo
      info.w = typeof p.w === 'number' ? r2(p.w) : undefined
      info.h = typeof p.h === 'number' ? r2(p.h) : undefined
      info.fill = p.fill
      info.dash = p.dash
      info.size = p.size
    } else if (type === 'note') {
      info.size = p.size
      info.noteColor = p.color
    } else if (type === 'text') {
      info.size = p.size
      info.font = p.font
      info.textAlign = p.textAlign
    } else if (type === 'arrow' || type === 'line') {
      const tf = editor.getShapePageTransform(shape.id)
      const st = p.start as Pt | undefined
      const en = p.end as Pt | undefined
      if (st && en) {
        const a = tf.applyToPoint(st)
        const c = tf.applyToPoint(en)
        info.start = [r2(a.x), r2(a.y)]
        info.end = [r2(c.x), r2(c.y)]
      }
      info.dash = p.dash
      info.size = p.size
      info.arrowheadEnd = p.arrowheadEnd
      info.arrowheadStart = p.arrowheadStart
    } else if (type === 'frame') {
      info.name = p.name || 'Frame'
      info.w = typeof p.w === 'number' ? r2(p.w) : undefined
      info.h = typeof p.h === 'number' ? r2(p.h) : undefined
    } else if (type === 'image') {
      const assetId = String(p.assetId || '')
      const asset = assetId ? assets.get(assetId) : undefined
      info.assetId = assetId || undefined
      if (asset) {
        info.asset = {
          type: asset.type,
          name: asset.props?.name,
          mimeType: asset.props?.mimeType,
          width: asset.props?.w,
          height: asset.props?.h,
        }
      }
    } else if (type === 'highlight') {
      info.size = p.size
      info.color = p.color ?? 'yellow'
    }
    // 清理 undefined 字段
    for (const k of Object.keys(info)) if (info[k] === undefined) delete info[k]
    exportedShapes.push(info)
    if (text || type === 'note' || type === 'text' || type === 'geo' || type === 'arrow' || type === 'line') {
      texts.push({ id: shape.id, type, text, bounds: b })
    }
    if (b) regionItems.push({ id: shape.id, type, bounds: b, text: text || undefined })
  }

  const connections = bindings
    .filter((b) => b.fromId && b.toId && shapeIds.has(b.fromId) && shapeIds.has(b.toId))
    .map((b) => ({
      id: b.id,
      type: b.type || 'binding',
      fromId: b.fromId,
      toId: b.toId,
      props: b.props || {},
    }))

  const cam = editor.getCamera()
  const vp = boxToBounds(editor.getViewportScreenBounds()) ?? { x: 0, y: 0, w: 1280, h: 800 }
  const viewportPage = boxToBounds(editor.getViewportPageBounds())
  const selected = [...editor.getSelectedShapeIds()]

  const revision = contentRevision({
    board: opts.boardId,
    shapes: exportedShapes.map((s) => {
      const { order: _order, ...rest } = s as Record<string, unknown>
      return rest
    }),
    ink,
    connections,
  })

  return {
    format: 'dsh-whiteboard-canvas-v1',
    revision,
    exportedAt: new Date().toISOString(),
    board: { id: opts.boardId, name: opts.boardName },
    units: {
      coordinateSystem: 'page coordinates, origin at page origin, x→right, y→down; bounds are [x,y,w,h] AABB',
      note: 'shapes bounds are absolute page coordinates; ink.bounds is the visible-ink AABB (null with fullyErased:true when every sampled point is covered); ink.masked=true / maskCount / erasedFraction are computed from the currently effective local erase masks (not legacy meta); ink.sampledPoints only includes surviving (not erased) points in page coordinates; dsh-erase eraser-mark objects are excluded from totalShapes/counts/regions/bounds (eraseMarkCount reports how many exist)',
    },
    viewport: {
      camera: { x: r2(cam.x), y: r2(cam.y), z: r2(cam.z) },
      screen: vp,
      visiblePageBounds: viewportPage,
    },
    selectedShapeIds: selected,
    summary: {
      totalShapes: shapes.length,
      eraseMarkCount,
      counts,
      inkCount: ink.length,
      textCount: texts.filter((t) => t.text).length,
      totalBounds,
      texts: texts.filter((t) => t.text),
      regions: clusterRegions(regionItems),
    },
    shapes: exportedShapes,
    ink,
    connections,
    artifacts: {
      image: null as null | { format: string; width: number; height: number; file: string },
      svg: null as null | { format: string; file: string },
    },
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[])
  }
  return btoa(binary)
}

export async function renderCanvasArtifacts(editor: Editor) {
  // 渲染只传非擦痕形状(dsh-erase 不属于可见内容)
  const drawables = editor.getCurrentPageShapes().filter((s) => s.type !== 'dsh-erase')
  if (drawables.length === 0) return { pngBase64: null as string | null, svg: null as string | null, width: 0, height: 0 }
  // 包围盒只合并这些 drawables 的页面包围盒(不能用包含擦痕包围盒的 getCurrentPageBounds())
  let bounds: Bounds | null = null
  for (const s of drawables) bounds = unionBounds(bounds, boxToBounds(editor.getShapePageBounds(s)))
  const maxSide = bounds ? Math.max(bounds.w, bounds.h) : 0
  const MAX_DIM = 1600
  const scale = maxSide > MAX_DIM ? MAX_DIM / maxSide : 1
  let pngBase64: string | null = null
  let width = 0
  let height = 0
  try {
    const img = await editor.toImage(drawables, {
      format: 'png',
      background: true,
      padding: 16,
      scale,
      pixelRatio: 1,
    })
    const buf = await img.blob.arrayBuffer()
    pngBase64 = bytesToBase64(new Uint8Array(buf))
    width = img.width
    height = img.height
  } catch (err) {
    console.warn('[agent-export] PNG render failed:', err)
  }
  let svg: string | null = null
  try {
    const res = await editor.getSvgString(drawables, { background: true, padding: 16, scale: 1 })
    svg = res?.svg ?? null
  } catch (err) {
    console.warn('[agent-export] SVG render failed:', err)
  }
  return { pngBase64, svg, width, height }
}
