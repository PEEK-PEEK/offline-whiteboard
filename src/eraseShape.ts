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
  const strokes = extraStrokes ?? getAllEraseStrokes(editor)
  if (!strokes.length || shape.type !== 'draw') return []
  const props = shape.props as unknown as { segments?: { points?: { x: number; y: number }[] }[]; scale?: number; size?: string }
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
  const out: { w: number; pts: number[] }[] = []
  for (const s of strokes) {
    const localW = s.w / Math.max(0.0001, localScale)
    const pad = localW / 2 + inkPad + 2
    const bx0 = minX - pad, by0 = minY - pad, bx1 = maxX + pad, by1 = maxY + pad
    // 先做粗筛：页面空间下擦除痕 AABB 是否与笔迹页面 AABB 相交
    const pageB = editor.getShapePageBounds(shape.id)
    if (pageB) {
      let sminX = Infinity, sminY = Infinity, smaxX = -Infinity, smaxY = -Infinity
      const r = s.w / 2
      for (let i = 0; i + 1 < s.pts.length; i += 2) {
        const x = s.pts[i], y = s.pts[i + 1]
        if (x - r < sminX) sminX = x - r
        if (y - r < sminY) sminY = y - r
        if (x + r > smaxX) smaxX = x + r
        if (y + r > smaxY) smaxY = y + r
      }
      if (smaxX < pageB.minX || sminX > pageB.maxX || smaxY < pageB.minY || sminY > pageB.maxY) continue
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
  }, { history: 'ignore' })
  return { shapes: changed.length, strokes: strokes.length }
}
