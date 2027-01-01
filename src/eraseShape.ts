// 页面级「擦除痕」形状 (dsh-erase)
// 擦除不再给每条笔迹挂遮罩，而是把手势本身存成一个页面坐标的擦除痕形状：
// - 渲染时 InkCanvas 的 tile 引擎在所有墨迹绘制完后统一用 destination-out 擦掉这些轨迹
// - 撤销 = 移除这个擦除痕形状；重做 = 重新加入
// - 导出 PNG/SVG 时由 PartialDrawShapeUtil.toSvg 按当前形状变换把擦除痕换算成遮罩
// - 旧数据里的 per-shape meta.dshMasks 会在启动时迁移成擦除痕形状
import { Rectangle2d, ShapeUtil, T, type Editor, type TLBaseShape, type TLShape, type TLShapeId } from 'tldraw'

export type EraseStroke = { w: number; pts: number[] } // 页面坐标, pts = [x0,y0,x1,y1,...], w = 页面宽度

export type TLEraseShape = TLBaseShape<'dsh-erase', { data: string }>

const parseCache = new WeakMap<object, EraseStroke[]>()

export function parseEraseStrokesFromData(data: unknown): EraseStroke[] {
  if (typeof data !== 'string' || !data) return []
  try {
    const obj = JSON.parse(data) as { strokes?: unknown }
    if (!obj || !Array.isArray(obj.strokes)) return []
    const out: EraseStroke[] = []
    for (const s of obj.strokes) {
      if (!s || typeof s !== 'object') continue
      const w = (s as { w?: unknown }).w
      const pts = (s as { pts?: unknown }).pts
      if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) continue
      if (!Array.isArray(pts) || pts.length < 4 || pts.length % 2 !== 0) continue
      let ok = true
      for (const v of pts) if (typeof v !== 'number' || !Number.isFinite(v)) { ok = false; break }
      if (ok) out.push({ w, pts: pts as number[] })
    }
    return out
  } catch { return [] }
}

/** 读取一个擦除痕形状里的轨迹（按 props.data 缓存解析结果） */
export function getEraseStrokes(shape: { props?: unknown }): EraseStroke[] {
  const props = shape.props as { data?: unknown } | undefined
  if (!props || typeof props !== 'object') return []
  const cached = parseCache.get(props as object)
  if (cached) return cached
  const out = parseEraseStrokesFromData(props.data)
  parseCache.set(props as object, out)
  return out
}

export function isEraseShape(shape: { type?: string }): boolean {
  return shape.type === 'dsh-erase'
}

/** 当前页所有擦除痕的页面坐标轨迹（顺序按形状 z 序，擦除痕之间顺序无关） */
export function getAllEraseStrokes(editor: Pick<Editor, 'getCurrentPageShapes'>): EraseStroke[] {
  const out: EraseStroke[] = []
  for (const s of editor.getCurrentPageShapes()) {
    if (s.type !== 'dsh-erase') continue
    for (const st of getEraseStrokes(s)) out.push(st)
  }
  return out
}


export function boundsOfEraseStrokes(strokes: EraseStroke[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const s of strokes) {
    const r = s.w / 2
    for (let i = 0; i + 1 < s.pts.length; i += 2) {
      const x = s.pts[i], y = s.pts[i + 1]
      if (x - r < minX) minX = x - r
      if (y - r < minY) minY = y - r
      if (x + r > maxX) maxX = x + r
      if (y + r > maxY) maxY = y + r
    }
  }
  return minX <= maxX ? { minX, minY, maxX, maxY } : null
}

function segDistPt(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const l2 = dx * dx + dy * dy
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t))
}

function cross2(x1: number, y1: number, x2: number, y2: number) { return x1 * y2 - y1 * x2 }

function segSegDistE(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  const den = cross2(bx - ax, by - ay, dx - cx, dy - cy)
  if (den !== 0) {
    const wx = cx - ax, wy = cy - ay
    const t = cross2(wx, wy, dx - cx, dy - cy) / den
    const s = cross2(wx, wy, bx - ax, by - ay) / den
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) return 0
  }
  return Math.min(segDistPt(ax, ay, cx, cy, dx, dy), segDistPt(bx, by, cx, cy, dx, dy), segDistPt(cx, cy, ax, ay, bx, by), segDistPt(dx, dy, ax, ay, bx, by))
}

/** 页面坐标下：擦除线段 (a→b, 半宽 r) 是否碰到 draw 笔迹在页面上(给定 pagePts)墨迹半径 inkR */
export function pageSegHitsStrokeInk(ax: number, ay: number, bx: number, by: number, r: number, pagePts: { x: number; y: number }[], inkR: number): boolean {
  if (pagePts.length < 2) return false
  const sx0 = Math.min(ax, bx) - r - inkR, sx1 = Math.max(ax, bx) + r + inkR
  const sy0 = Math.min(ay, by) - r - inkR, sy1 = Math.max(ay, by) + r + inkR
  for (let i = 0; i < pagePts.length - 1; i++) {
    const c = pagePts[i], d = pagePts[i + 1]
    if (Math.max(c.x, d.x) < sx0 || Math.min(c.x, d.x) > sx1 || Math.max(c.y, d.y) < sy0 || Math.min(c.y, d.y) > sy1) continue
    if (segSegDistE(ax, ay, bx, by, c.x, c.y, d.x, d.y) <= r + inkR) return true
  }
  return false
}

export function getShapeInkHalfWidthPage(shape: { props?: unknown }): number {
  const p = shape.props as { size?: string; scale?: number } | undefined
  const base = p?.size === 's' ? 2 : p?.size === 'l' ? 5 : p?.size === 'xl' ? 10 : 3.5
  const sw = (base + 1) * (p?.scale || 1)
  return 0.6 * sw + 1.5
}

export function getShapePagePolyline(editor: Editor, shape: any): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = []
  const tf = editor.getShapePageTransform(shape.id)
  if (!tf) return out
  for (const seg of shape.props?.segments || []) {
    for (const pt of seg.points || []) {
      const q = tf.applyToPoint({ x: pt.x, y: pt.y })
      out.push({ x: q.x, y: q.y })
    }
  }
  return out
}

/** 返回在渲染顺序上位于该笔迹之后（上方）的页面级擦除痕（只有后发生的擦除才能擦掉它） */
export function applicableEraseShapesForDraw(editor: Editor, drawShape: TLShape): { id: TLShapeId; strokes: EraseStroke[]; bounds: { minX: number; minY: number; maxX: number; maxY: number } }[] {
  const all = editor.getCurrentPageShapes()
  const sorted = editor.getCurrentPageRenderingShapesSorted()
  const order = new Map<string, number>()
  for (let i = 0; i < sorted.length; i++) order.set(sorted[i].id, i)
  const drawOrd = order.get(drawShape.id) ?? 0
  const b = editor.getShapePageBounds(drawShape.id)
  if (!b) return []
  const out: { id: TLShapeId; strokes: EraseStroke[]; bounds: { minX: number; minY: number; maxX: number; maxY: number } }[] = []
  for (const s of all) {
    if (s.type !== 'dsh-erase') continue
    if ((order.get(s.id) ?? -1) <= drawOrd) continue
    const strokes = getEraseStrokes(s)
    if (!strokes.length) continue
    const eb = boundsOfEraseStrokes(strokes)
    if (!eb) continue
    if (eb.maxX < b.minX || eb.minX > b.maxX || eb.maxY < b.minY || eb.minY > b.maxY) continue
    out.push({ id: s.id, strokes, bounds: eb })
  }
  return out
}

export function makeEraseShapeProps(strokes: EraseStroke[]): { data: string } {
  return { data: JSON.stringify({ strokes }) }
}

function strokeBounds(strokes: EraseStroke[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const s of strokes) {
    const r = s.w / 2
    for (let i = 0; i + 1 < s.pts.length; i += 2) {
      const x = s.pts[i], y = s.pts[i + 1]
      if (x - r < minX) minX = x - r
      if (y - r < minY) minY = y - r
      if (x + r > maxX) maxX = x + r
      if (y + r > maxY) maxY = y + r
    }
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 1, maxY: 1 }
  return { minX, minY, maxX, maxY }
}

/** 自定义形状：不参与 DOM 渲染（由 InkCanvas 渲染），不可选中/不吸附 */
export class EraseShapeUtil extends ShapeUtil<TLEraseShape> {
  static override type = 'dsh-erase' as const
  static override props = { data: T.string }

  override getDefaultProps(): TLEraseShape['props'] {
    return { data: '{"strokes":[]}' }
  }

  getGeometry(shape: TLEraseShape) {
    const b = strokeBounds(getEraseStrokes(shape))
    return new Rectangle2d({ x: b.minX, y: b.minY, width: Math.max(1, b.maxX - b.minX), height: Math.max(1, b.maxY - b.minY), isFilled: false })
  }

  override component() { return null }
  override indicator() { return null }
  override toSvg() { return null }
  override canSnap() { return false }
  override hideSelectionBoundsBg() { return true }
  override hideSelectionBoundsFg() { return true }
  override canResize() { return false }
  override canRotate() { return false }
  override canEdit() { return false }
}

/**
 * 为导出 (SVG/PNG) 计算某条 draw 笔迹应受哪些页面擦除痕影响：
 * 把擦除痕从页面坐标换算到该笔迹的局部坐标，并按笔迹局部包围盒裁剪（只保留穿过包围盒附近的段），
 * 避免每条笔迹的导出遮罩里都带整块页面的大路径。
 */
export function eraseMasksForDrawShape(editor: Editor, shape: TLShape, extraStrokes?: EraseStroke[]): { w: number; pts: number[] }[] {
  if (shape.type !== 'draw') return []
  let strokes: EraseStroke[]
  if (extraStrokes) {
    strokes = extraStrokes
  } else {
    // 只有位于这笔之上（之后创建）的擦除痕才会作用于它——之后新写的笔迹不被老擦痕擦掉
    const ap = applicableEraseShapesForDraw(editor, shape)
    if (!ap.length) return []
    strokes = []
    for (const item of ap) for (const st of item.strokes) strokes.push(st)
  }
  if (!strokes.length) return []
  const props = shape.props as unknown as { segments?: { points?: { x: number; y: number }[] }[]; scale?: number }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const seg of props.segments || []) for (const pt of seg.points || []) {
    if (pt.x < minX) minX = pt.x
    if (pt.y < minY) minY = pt.y
    if (pt.x > maxX) maxX = pt.x
    if (pt.y > maxY) maxY = pt.y
  }
  if (!Number.isFinite(minX)) return []
  const transform = editor.getShapePageTransform(shape.id)
  if (!transform) return []
  const inv = transform.clone().invert()
  const det = Math.abs(transform.a * transform.d - transform.b * transform.c)
  const localScale = Math.sqrt(det) || 1
  const inkPad = 40 * (props.scale || 1) + 4
  const pageB = editor.getShapePageBounds(shape.id)
  const out: { w: number; pts: number[] }[] = []
  for (const s of strokes) {
    const localW = s.w / Math.max(0.0001, localScale)
    const pad = localW / 2 + inkPad + 2
    const bx0 = minX - pad, by0 = minY - pad, bx1 = maxX + pad, by1 = maxY + pad
    if (pageB) {
      const eb = boundsOfEraseStrokes([s])!
      if (eb.maxX < pageB.minX || eb.minX > pageB.maxX || eb.maxY < pageB.minY || eb.minY > pageB.maxY) continue
    }
    const n = s.pts.length / 2
    const inside: boolean[] = new Array(n)
    const lx: number[] = new Array(n), ly: number[] = new Array(n)
    for (let i = 0; i < n; i++) {
      const q = inv.applyToPoint({ x: s.pts[i * 2], y: s.pts[i * 2 + 1] })
      lx[i] = q.x; ly[i] = q.y
      inside[i] = q.x >= bx0 && q.x <= bx1 && q.y >= by0 && q.y <= by1
    }
    let i = 0
    while (i < n) {
      while (i < n && !inside[i]) i++
      if (i >= n) break
      const start = Math.max(0, i - 1)
      let j = i
      while (j < n && inside[j]) j++
      const end = Math.min(n - 1, j)
      const pts: number[] = []
      for (let k = start; k <= end; k++) pts.push(lx[k], ly[k])
      if (pts.length >= 4) out.push({ w: localW, pts })
      i = j
    }
  }
  return out
}

/** 完全覆盖校验（页面坐标）：笔迹中心线采样点是否都被擦除轨迹胶囊完全覆盖 */
export function isDrawFullyCoveredInPage(editor: Editor, shape: any, pageStrokes: EraseStroke[]): boolean {
  if (!pageStrokes.length) return false
  const pts = getShapePagePolyline(editor, shape)
  if (pts.length < 2) return false
  const inkRp = getShapeInkHalfWidthPage(shape)
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1]
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    const n = Math.max(1, Math.ceil(d / 1.5))
    for (let k = 0; k <= n; k++) {
      const qx = a.x + ((b.x - a.x) * k) / n
      const qy = a.y + ((b.y - a.y) * k) / n
      let covered = false
      for (const s of pageStrokes) {
        const half = s.w / 2
        if (half < inkRp - 0.5) continue
        // point-to-polyline distance <= half - inkRp + 0.75
        let coveredByThis = false
        for (let m = 0; m + 3 < s.pts.length; m += 2) {
          if (segDistPt(qx, qy, s.pts[m], s.pts[m + 1], s.pts[m + 2], s.pts[m + 3]) <= half - inkRp + 0.75) { coveredByThis = true; break }
        }
        if (coveredByThis) { covered = true; break }
      }
      if (!covered) return false
    }
  }
  return true
}

/**
 * 启动清扫（不进撤销历史）：
 * - 删掉「已被历史擦痕完全覆盖、在画面上已经不可见」的原 draw 笔迹（否则小地图仍按原包围盒画灰块，怎么擦都擦不掉）
 * - 删掉不再覆盖任何存活 draw 笔迹的空擦除痕形状（含之前空擦留下的擦痕）
 * - 顺带把擦除痕里不碰任何笔迹的空段裁掉，让擦痕范围紧贴真实笔迹
 */
export function sweepInvisibleDrawsAndEraseMarks(editor: Editor): { removedDraws: number; removedEraseShapes: number; trimmedEraseShapes: number } {
  const drawShapes = editor.getCurrentPageShapes().filter((s: any) => s.type === 'draw') as any[]
  const eraseShapes = editor.getCurrentPageShapes().filter((s: any) => s.type === 'dsh-erase') as any[]
  // 先按顺序把擦痕分配给笔迹判断完全覆盖（局部擦除反复擦同一处，合起来盖住即不可见）
  const toDeleteDraws: TLShapeId[] = []
  const survivingDraws: { shape: any; pagePts: { x: number; y: number }[]; inkR: number }[] = []
  for (const ds of drawShapes) {
    const ap = applicableEraseShapesForDraw(editor, ds)
    const combined: EraseStroke[] = []
    for (const item of ap) for (const st of item.strokes) combined.push(st)
    if (combined.length && isDrawFullyCoveredInPage(editor, ds, combined)) {
      toDeleteDraws.push(ds.id)
    } else {
      const pagePts = getShapePagePolyline(editor, ds)
      survivingDraws.push({ shape: ds, pagePts, inkR: getShapeInkHalfWidthPage(ds) })
    }
  }

  // 擦痕段过滤：只保留真正压到存活笔迹的段（基于原轨迹折线段本身，保持简单不引入大量新点）
  const eraseUpdates: { id: TLShapeId; strokes: EraseStroke[] }[] = []
  let removedEraseShapes = 0
  let trimmedEraseShapes = 0
  const deletedSet = new Set<string>(toDeleteDraws as string[])
  // 注意：被删 draw 如果本身还有可见部分就不会进 toDeleteDraws；若整笔被历史擦痕完全盖住，则其位置已无可见墨迹，
  // 空段判断只针对其余存活笔迹——但若擦痕只是不覆盖“其他”笔迹而覆盖了已不可见笔迹，也可以清掉。
  for (const es of eraseShapes) {
    const strokes = getEraseStrokes(es)
    const kept = strokes.filter((st) => {
      const r = st.w / 2
      for (let i = 0; i + 3 < st.pts.length; i += 2) {
        const ax = st.pts[i], ay = st.pts[i + 1], bx = st.pts[i + 2], by = st.pts[i + 3]
        for (const sd of survivingDraws) {
          if (pageSegHitsStrokeInk(ax, ay, bx, by, r, sd.pagePts, sd.inkR)) return true
        }
      }
      return false
    })
    if (!kept.length) removedEraseShapes++
    else if (kept.length !== strokes.length) { eraseUpdates.push({ id: es.id, strokes: kept }); trimmedEraseShapes++ }
  }

  if (toDeleteDraws.length || removedEraseShapes || eraseUpdates.length) {
    editor.run(() => {
      if (toDeleteDraws.length) editor.deleteShapes(toDeleteDraws)
      for (const u of eraseUpdates) {
        const cur = editor.getShape(u.id) as any
        if (cur) editor.updateShape({ id: cur.id, type: 'dsh-erase', props: makeEraseShapeProps(u.strokes) } as never)
      }
      const deadIds = eraseShapes.filter((es) => !eraseUpdates.some((u) => u.id === es.id) && getEraseStrokes(es).filter((st) => {
        const r = st.w / 2
        for (let i = 0; i + 3 < st.pts.length; i += 2) {
          for (const sd of survivingDraws) {
            if (pageSegHitsStrokeInk(st.pts[i], st.pts[i + 1], st.pts[i + 2], st.pts[i + 3], r, sd.pagePts, sd.inkR)) return true
          }
        }
        return false
      }).length === 0).map((s: any) => s.id)
      if (deadIds.length) editor.deleteShapes(deadIds)
    }, { history: 'ignore', ignoreShapeLock: true })
  }
  void deletedSet
  return { removedDraws: toDeleteDraws.length, removedEraseShapes, trimmedEraseShapes }
}

/**
 * 旧数据迁移：把 draw 形状上的 meta.dshMasks 换算成页面坐标擦除痕形状，并移除 meta。
 * 结果视觉等价；用 ignore history 静默执行。
 */
export function convertLegacyMasksToEraseShapes(editor: Editor): { shapes: number; strokes: number } {
  const shapes = editor.getCurrentPageShapes()
  const strokes: EraseStroke[] = []
  const changed: { id: TLShapeId; meta: Record<string, unknown>; type: string }[] = []
  for (const shape of shapes) {
    if (shape.type !== 'draw') continue
    const meta = (shape.meta || {}) as Record<string, unknown>
    const arr = meta.dshMasks
    if (!Array.isArray(arr) || !arr.length) continue
    const transform = editor.getShapePageTransform(shape.id)
    if (!transform) continue
    const det = Math.abs(transform.a * transform.d - transform.b * transform.c)
    const pageScale = Math.sqrt(det) || 1
    for (const m of arr) {
      if (!m || typeof m !== 'object') continue
      const w = (m as { w?: unknown }).w, pts = (m as { pts?: unknown }).pts
      if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || !Array.isArray(pts) || pts.length < 4) continue
      const pagePts: number[] = []
      for (let i = 0; i + 1 < pts.length; i += 2) {
        const q = transform.applyToPoint({ x: pts[i] as number, y: pts[i + 1] as number })
        pagePts.push(q.x, q.y)
      }
      strokes.push({ w: w * pageScale, pts: pagePts })
    }
    const nextMeta = { ...meta }
    delete nextMeta.dshMasks
    changed.push({ id: shape.id, meta: nextMeta, type: shape.type })
  }
  if (!changed.length) return { shapes: 0, strokes: 0 }
  editor.run(() => {
    for (const c of changed) {
      const cur = editor.getShape(c.id) as TLShape | undefined
      // store.put 是整条记录替换（updateShape 会合并 meta，删不掉旧键）
      if (cur) editor.store.put([{ ...(cur as never), meta: c.meta } as never])
    }
    if (strokes.length) {
      editor.createShapes([{ type: 'dsh-erase', x: 0, y: 0, isLocked: true, props: makeEraseShapeProps(strokes) }] as never)
    }
  }, { history: 'ignore', ignoreShapeLock: true })
  return { shapes: changed.length, strokes: strokes.length }
}
