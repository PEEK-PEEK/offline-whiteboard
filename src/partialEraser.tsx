// 非破坏性局部擦除(微软白板式):
// - 原始 draw 笔迹数据(segments)完全保留,不切段、不重建
// - 橡皮划过的轨迹作为 mask 路径存进 shape.meta.dshMasks(形状局部坐标)
// - 自定义 draw 形状工具在渲染/导出时用 SVG <mask> 隐藏被覆盖的区域
// - 撤销 = 移除 mask 更新;笔迹原样恢复,未被擦到的区域像素级不变
import { cloneElement, type ReactElement, type ReactNode } from 'react'
import { useSyncExternalStore } from 'react'
import {
  DrawShapeUtil,
  StateNode,
  type TLDrawShape,
  type TLPointerEventInfo,
  type TLKeyboardEventInfo,
  type TLResizeInfo,
  type TLShapeId,
} from 'tldraw'
import { isCanvasShapeHidden } from './inkCanvas'

export type MaskStroke = { w: number; pts: number[] }

const MASK_KEY = 'dshMasks'
// 渲染缓存: meta / pts 数组未变时不再重复校验全部点、不再重建 SVG path 字符串
// (缩放/写字时所有带遮罩笔迹都会重渲染, 这是之前每帧重复做的大量工作)
const masksCache = new WeakMap<object, MaskStroke[]>()
const pathCache = new WeakMap<number[], string>()
const EMPTY_MASKS: MaskStroke[] = []
// 橡皮在屏幕上的半径(CSS 像素);换算到页面坐标时除以缩放(光标圆环用同一数值)
export const ERASER_SCREEN_RADIUS = 13
// mask 内容白底的覆盖范围(形状局部坐标);足够覆盖任意笔迹,未覆盖处按 SVG 规则不绘制
const MASK_REGION = 50000
const INK_CANVAS_CHANGE = 'dsh-ink-canvas-change'

/** Canvas/SVG 切换时让所有 draw DOM 组件重新渲染 (切换无需刷新页面) */
function useCanvasMode(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener(INK_CANVAS_CHANGE, onChange)
      return () => window.removeEventListener(INK_CANVAS_CHANGE, onChange)
    },
    () => {
      try { return localStorage.getItem('dsh-ink-canvas-v1') === '1' } catch { return false }
    },
    () => false,
  )
}
// objectBoundingBox 区域:相对形状自身包围盒外扩 30%,只光栅化形状附近的小块区域
// (实测 80 条带遮罩笔迹连续平移: 固定 10 万像素区域 ~76fps → objectBoundingBox ~138fps)
const BBOX_MASK = { maskUnits: 'objectBoundingBox', x: -0.3, y: -0.3, width: 1.6, height: 1.6 } as const

type MaskRegion =
  | { units: 'bbox' }
  | { units: 'user'; x: number; y: number; w: number; h: number }

// 与 tldraw 的 STROKE_SIZES 对应(s=2,m=3.5,l=5,xl=10),用于估算描边外扩范围
const STROKE_BASE: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 }

/** draw 笔迹在形状局部坐标中的墨迹半宽估算(覆盖压感笔/solid/模拟压感/scale 变化) */
function strokeInkHalfWidth(props: { size?: string; scale?: number } | undefined): number {
  const base = STROKE_BASE[props?.size || 'm'] ?? 3.5
  const sw = (base + 1) * (props?.scale || 1)
  // 压感笔 realPressureSettings.size = 1 + 1.2*sw → 最大半径 0.6*sw+0.5;
  // solid/模拟压感 size = sw → 半径 ≤ 0.5*sw; 再留 1.5px 平滑/渲染余量
  return 0.6 * sw + 1.5
}

/** 读取并校验一个形状上的擦除遮罩(坏数据直接忽略,避免 NaN 路径破坏渲染) */
export function getMasks(shape: { meta?: unknown }): MaskStroke[] {
  const meta = shape.meta as Record<string, unknown> | undefined
  if (!meta || typeof meta !== 'object') return EMPTY_MASKS
  const cached = masksCache.get(meta)
  if (cached) return cached
  const arr = meta?.[MASK_KEY]
  if (!Array.isArray(arr)) { masksCache.set(meta, EMPTY_MASKS); return EMPTY_MASKS }
  const out: MaskStroke[] = []
  for (const m of arr) {
    if (!m || typeof m !== 'object') continue
    const w = (m as { w?: unknown }).w
    const pts = (m as { pts?: unknown }).pts
    if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) continue
    if (!Array.isArray(pts) || pts.length < 4 || pts.length % 2 !== 0) continue
    let ok = true
    for (let i = 0; i < pts.length; i++) {
      const v = pts[i]
      if (typeof v !== 'number' || !Number.isFinite(v)) { ok = false; break }
    }
    if (!ok) continue
    out.push({ w, pts: pts as number[] })
  }
  masksCache.set(meta, out)
  return out
}

function maskToPathD(pts: number[]): string {
  const cached = pathCache.get(pts)
  if (cached !== undefined) return cached
  let d = ''
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = Math.round(pts[i] * 100) / 100
    const y = Math.round(pts[i + 1] * 100) / 100
    d += (i === 0 ? 'M' : 'L') + x + ' ' + y
  }
  pathCache.set(pts, d)
  return d
}

function maskId(shapeId: string): string {
  return 'dsh-em-' + shapeId.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/** 沿笔迹中心线按 step(局部坐标 px) 采样, 用于判断是否整条都被遮罩覆盖 */
function sampleStrokePoints(points: { x: number; y: number }[], step = 1.5): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = []
  if (!points.length) return out
  out.push({ x: points[0].x, y: points[0].y })
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    const n = Math.max(1, Math.ceil(d / step))
    for (let k = 1; k <= n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n })
  }
  return out
}

function distPointToMask(px: number, py: number, m: MaskStroke): number {
  const pts = m.pts
  const n = pts.length / 2
  if (n === 1) return Math.hypot(px - pts[0], py - pts[1])
  let best = Infinity
  for (let i = 0; i < n - 1; i++) {
    const ax = pts[i * 2], ay = pts[i * 2 + 1], bx = pts[i * 2 + 2], by = pts[i * 2 + 3]
    const dx = bx - ax, dy = by - ay
    const len2 = dx * dx + dy * dy
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
    t = t < 0 ? 0 : t > 1 ? 1 : t
    const qx = ax + dx * t, qy = ay + dy * t
    const d2 = (px - qx) * (px - qx) + (py - qy) * (py - qy)
    if (d2 < best) best = d2
  }
  return Math.sqrt(best)
}

/**
 * 保守判断一条 draw 笔迹是否已被 mask 完全覆盖(没有任何可见墨迹):
 * 沿中心线每 ≤1.5px 采样, 用该笔迹可能的最大墨迹半宽 inkR 检查每个采样点是否落在某段
 * 足够宽的橡皮胶囊内(距离 + inkR ≤ w/2)。全部满足才返回 true; 有一处不确定就返回 false(继续保留遮罩)。
 */
export function isStrokeFullyErased(shape: { props?: unknown }, masks: MaskStroke[]): boolean {
  if (!masks.length) return false
  const p = shape.props as { segments?: { points?: { x: number; y: number }[] }[]; size?: string; scale?: number } | undefined
  const points: { x: number; y: number }[] = []
  for (const seg of p?.segments || []) for (const pt of seg.points || []) points.push(pt)
  if (!points.length) return false
  const inkR = strokeInkHalfWidth(p)
  for (const s of sampleStrokePoints(points, 1.5)) {
    let covered = false
    for (const m of masks) {
      const half = m.w / 2
      if (half < inkR) continue
      if (distPointToMask(s.x, s.y, m) <= half - inkR + 0.75) { covered = true; break }
    }
    if (!covered) return false
  }
  return true
}

function MaskDefs({ id, masks, region }: { id: string; masks: MaskStroke[]; region: MaskRegion }) {
  const user = region.units === 'user'
  const maskProps = user
    ? { maskUnits: 'userSpaceOnUse' as const, x: region.x, y: region.y, width: region.w, height: region.h }
    : BBOX_MASK
  const bg = user
    ? { x: region.x, y: region.y, width: region.w, height: region.h }
    : { x: -MASK_REGION, y: -MASK_REGION, width: MASK_REGION * 2, height: MASK_REGION * 2 }
  return (
    <defs>
      <mask id={id} {...maskProps}>
        {/* 白 = 保留,黑 = 擦掉;与底层背景(点阵/网格/照片)无关,不会留下背景色残痕 */}
        <rect {...bg} fill="#fff" />
        {masks.map((m, i) => (
          <path
            key={i}
            d={maskToPathD(m.pts)}
            fill="none"
            stroke="#000"
            strokeWidth={m.w}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </mask>
    </defs>
  )
}

/** 替换 tldraw 内置 draw 形状工具:有 mask 时给笔迹包一层 SVG mask;无 mask 时完全走原渲染 */
export class PartialDrawShapeUtil extends DrawShapeUtil {
  private regionCache = new WeakMap<object, MaskRegion>()
  /** 带遮罩的笔迹不画 hover/选中提示线(它按未遮罩的原笔迹绘制,会显示已擦除部分的蓝色影子) */
  override indicator(shape: TLDrawShape) {
    if (getMasks(shape).length) return null
    return super.indicator(shape)
  }

  /**
   * 遮罩区域策略:
   * - 默认笔迹(dash='draw')渲染的是填充墨迹路径,元素包围盒已包含全部墨迹,用 objectBoundingBox 最快;
   * - dash='solid' 等描边路径的几何包围盒可能不含线宽(水平直线高度甚至为 0),用按几何+线宽算出的紧凑
   *   userSpaceOnUse 区域兜底,避免整条墨迹被错误裁掉。
   */
  private regionFor(shape: TLDrawShape): MaskRegion {
    if (shape.props.dash === 'draw') return { units: 'bbox' }
    const cached = this.regionCache.get(shape.props as unknown as object)
    if (cached) return cached
    try {
      const b = this.getGeometry(shape).bounds
      const base = STROKE_BASE[shape.props.size] ?? 3.5
      const sw = (base + 1) * shape.props.scale
      const pad = Math.max(12, sw * 1.8 + 6)
      const r: MaskRegion = { units: 'user', x: b.minX - pad, y: b.minY - pad, w: b.width + pad * 2, h: b.height + pad * 2 }
      this.regionCache.set(shape.props as unknown as object, r)
      return r
    } catch {
      return { units: 'bbox' }
    }
  }

  override component(shape: TLDrawShape) {
    // Canvas 模式接管受支持的 draw 形状:不渲染 DOM/SVG 笔迹与 mask,避免双层绘制
    const canvasMode = useCanvasMode()
    if (canvasMode && isCanvasShapeHidden(shape)) return null
    const base = super.component(shape) as ReactElement<{ children?: ReactNode }>
    const masks = getMasks(shape)
    if (!masks.length) return base
    const id = maskId(shape.id)
    const inner = base.props.children
    return cloneElement(
      base,
      {},
      <MaskDefs id={id} masks={masks} region={this.regionFor(shape)} />,
      <g mask={`url(#${id})`}>{inner}</g>,
    )
  }

  override toSvg(shape: TLDrawShape, ctx: Parameters<DrawShapeUtil['toSvg']>[1]) {
    const base = super.toSvg(shape, ctx) as ReactElement<{ children?: ReactNode }>
    const masks = getMasks(shape)
    if (!masks.length) return base
    const id = maskId(shape.id)
    const inner = base.props.children
    // 导出(SVG/PNG/复制图片)走同一套 mask,保证所见即所得
    return cloneElement(base, { mask: `url(#${id})` }, <MaskDefs id={id} masks={masks} region={this.regionFor(shape)} />, inner)
  }

  override onResize(shape: TLDrawShape, info: TLResizeInfo<TLDrawShape>) {
    const res = super.onResize(shape, info)
    const masks = getMasks(shape)
    if (!masks.length || !res) return res
    const { scaleX, scaleY } = info
    const sw = (Math.abs(scaleX) + Math.abs(scaleY)) / 2
    const scaled = masks.map((m) => ({
      w: m.w * sw,
      pts: m.pts.map((v, i) => (i % 2 === 0 ? v * scaleX : v * scaleY)),
    }))
    // 形状缩放时 mask 跟着缩放,保持擦除位置对齐
    return { ...res, meta: { ...shape.meta, [MASK_KEY]: scaled } } as ReturnType<DrawShapeUtil['onResize']>
  }
}

/**
 * 等价压缩旧版本遗留的膨胀遮罩(纯视觉等价, 不改变任何画出来的效果):
 * 旧逻辑在橡皮碰过某条笔迹后,把手势的整条剩余轨迹都写进它的 mask; 很多点远在笔迹之外,
 * 对画面毫无影响却会在每次缩放/写字重绘时被重新解析成 SVG path, 拖慢到 20~30fps。
 * 这里对每条 mask 折线只保留「进入笔迹局部包围盒(按该段橡皮宽度外扩)」附近的点,
 * 远处的点直接丢弃; 折线离开再进入时自动拆成多条 mask, 效果不变。
 */
export function compactAllMasks(editor: {
  getCurrentPageShapes(): TLDrawShape[]
  getShape(id: TLShapeId): TLDrawShape | undefined
  run(fn: () => void, opts?: { history?: 'ignore' | 'record' | 'skip' }): unknown
  updateShape(shape: never): unknown
  deleteShapes(ids: TLShapeId[]): unknown
}): { shapes: number; before: number; after: number; deleted: number } {
  const shapes = editor.getCurrentPageShapes()
  let before = 0
  let after = 0
  const changes: { id: TLShapeId; masks: MaskStroke[] }[] = []
  const eraseIds: TLShapeId[] = []
  for (const shape of shapes) {
    if (shape.type !== 'draw') continue
    const masks = getMasks(shape)
    if (!masks.length) continue
    const props = shape.props as unknown as {
      segments?: { points?: { x: number; y: number }[] }[]
      scale?: number
    }
    // 笔迹在形状局部坐标中的包围盒
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const seg of props.segments || []) {
      for (const pt of seg.points || []) {
        if (pt.x < minX) minX = pt.x
        if (pt.y < minY) minY = pt.y
        if (pt.x > maxX) maxX = pt.x
        if (pt.y > maxY) maxY = pt.y
      }
    }
    if (!Number.isFinite(minX)) continue
    // 墨迹可能超出采样点多少: 保守用 40*scale(覆盖 xl 笔宽与压感)
    const inkPad = 40 * (props.scale || 1) + 4
    const out: MaskStroke[] = []
    let shapeBefore = 0
    for (const m of masks) {
      const n = m.pts.length / 2
      shapeBefore += n
      const pad = m.w / 2 + inkPad + 2
      const bx0 = minX - pad, by0 = minY - pad, bx1 = maxX + pad, by1 = maxY + pad
      const inside: boolean[] = new Array(n)
      for (let i = 0; i < n; i++) {
        const x = m.pts[i * 2], y = m.pts[i * 2 + 1]
        inside[i] = x >= bx0 && x <= bx1 && y >= by0 && y <= by1
      }
      // 找出 [enter, leave] 的连续段, 并在两端各带一个外点(保留穿过边界的那一小段)
      let i = 0
      while (i < n) {
        while (i < n && !inside[i]) i++
        if (i >= n) break
        const start = Math.max(0, i - 1)
        let j = i
        while (j < n && inside[j]) j++
        const end = Math.min(n - 1, j)
        const pts: number[] = []
        for (let k = start; k <= end; k++) pts.push(m.pts[k * 2], m.pts[k * 2 + 1])
        if (pts.length >= 4) out.push({ w: m.w, pts })
        i = j
      }
    }
    before += shapeBefore
    // 旧数据里可能已经有“整条都被遮罩盖住”的笔迹(看不见但仍存着遮罩): 直接删除, 不再保留遮罩点
    if (out.length && isStrokeFullyErased(shape, out)) { eraseIds.push(shape.id); continue }
    after += out.reduce((s, m) => s + m.pts.length / 2, 0)
    if (out.length !== masks.length || out.some((m, idx) => m.pts.length !== masks[idx].pts.length)) {
      changes.push({ id: shape.id, masks: out })
    }
  }
  if (changes.length) {
    editor.run(() => {
      for (const ch of changes) {
        const cur = editor.getShape(ch.id)
        if (!cur) continue
        editor.updateShape({ id: ch.id, type: 'draw', meta: { ...(cur.meta || {}), [MASK_KEY]: ch.masks } } as never)
      }
    }, { history: 'ignore' })
  }
  if (eraseIds.length) {
    editor.run(() => { editor.deleteShapes(eraseIds) }, { history: 'ignore' })
  }
  return { shapes: changes.length, before, after, deleted: eraseIds.length }
}

type MaskEntry = { w: number; pts: number[] }

type HitWork = {
  original: MaskStroke[]
  /** 本手势的 mask 条目(每次橡皮半径变化会开一条新条目,实现速度感应变宽) */
  entries: MaskEntry[]
  /** 当前是否紧贴该形状: 贴住时每个手势点都追加; 离开后停止记录, 再回来时另起一条 mask 条目(不画跨区域的连接弦线) */
  active: boolean
  inv: { applyToPoint(p: { x: number; y: number }): { x: number; y: number } }
  localScale: number
}

/** 一次手势期间 shapes 与页面 AABB 不变, 按下时缓存一次, 避免每个 pointermove 重算几何/包围盒 */
type GestureEntry = {
  id: TLShapeId
  shape: TLDrawShape
  type: string
  locked: boolean
  bounds: Aabb
  /** 形状局部坐标下的墨迹半宽(draw 笔迹); 命中 margin = eraserR/localScale + inkLocal */
  inkLocal: number
  /** 页面坐标下的预筛外扩(比 inkLocal 略宽以覆盖父级缩放); 只用来过滤候选, 不作为命中判定 */
  inkPad: number
  /** 命中后惰性计算: 变换逆矩阵与局部尺度 */
  inv?: { applyToPoint(p: { x: number; y: number }): { x: number; y: number } }
  localScale?: number
  /** 惰性计算: 最外层可选形状 id(null 表示不可单独整块删除) */
  outerId?: TLShapeId | null
}

// ---- 橡皮工具选项: 模式(局部/整笔)、大小档位、速度感应(全部持久化) ----
const ERASER_SPEED_KEY = 'dsh-eraser-speed-v1'
const ERASER_MODE_KEY = 'dsh-eraser-mode-v1'
const ERASER_SIZE_KEY = 'dsh-eraser-size-v1'
export type EraserMode = 'partial' | 'whole'
export type EraserSize = 's' | 'm' | 'l' | 'xl'
/** 各档位的基础屏幕半径(px); 光标圆环与真实擦除共用 */
export const ERASER_BASE_RADII: Record<EraserSize, number> = { s: 8, m: 13, l: 20, xl: 29 }
let speedEnabled = true
let eraserMode: EraserMode = 'partial'
let eraserSize: EraserSize = 'm'
try { speedEnabled = localStorage.getItem(ERASER_SPEED_KEY) !== '0' } catch {}
try { const m = localStorage.getItem(ERASER_MODE_KEY); if (m === 'whole' || m === 'partial') eraserMode = m } catch {}
try { const z = localStorage.getItem(ERASER_SIZE_KEY); if (z === 's' || z === 'm' || z === 'l' || z === 'xl') eraserSize = z } catch {}

export function getEraserBaseRadius(): number { return ERASER_BASE_RADII[eraserSize] }
let currentScreenRadius = getEraserBaseRadius()

export function getEraserSpeedEnabled(): boolean { return speedEnabled }
export function setEraserSpeedEnabled(v: boolean): void {
  speedEnabled = !!v
  try { localStorage.setItem(ERASER_SPEED_KEY, v ? '1' : '0') } catch {}
  currentScreenRadius = getEraserBaseRadius()
}
export function getEraserMode(): EraserMode { return eraserMode }
export function setEraserMode(v: EraserMode): void {
  eraserMode = v === 'whole' ? 'whole' : 'partial'
  try { localStorage.setItem(ERASER_MODE_KEY, eraserMode) } catch {}
}
export function getEraserSize(): EraserSize { return eraserSize }
export function setEraserSize(v: EraserSize): void {
  eraserSize = ERASER_BASE_RADII[v] ? v : 'm'
  try { localStorage.setItem(ERASER_SIZE_KEY, eraserSize) } catch {}
  currentScreenRadius = getEraserBaseRadius()
}
/** 当前应显示的橡皮屏幕半径(px): 光标圆环每帧读取它与真实擦除保持一致 */
export function getEraserScreenRadius(): number { return currentScreenRadius }
export const ERASER_MAX_MULTIPLIER = 2.6
export const ERASER_SPEED_KNEE = 250
export const ERASER_SPEED_SLOPE = 1400
/** 指针屏幕速度(px/s) → 橡皮屏幕半径: 慢速=当前档位基础半径, 超过 knee 后线性放大, 封顶 2.6 倍 */
export function eraserRadiusForSpeed(speedPxPerSec: number): number {
  const base = getEraserBaseRadius()
  if (!speedEnabled) return base
  const f = 1 + Math.max(0, speedPxPerSec - ERASER_SPEED_KNEE) / ERASER_SPEED_SLOPE
  return base * Math.min(ERASER_MAX_MULTIPLIER, f)
}

type Aabb = { minX: number; minY: number; maxX: number; maxY: number }

/** 线段到轴对齐矩形的最短距离(相交为 0);橡皮命中判定用它,避免粗笔迹/几何近似造成漏擦 */
function segAabbDistance(ax: number, ay: number, bx: number, by: number, b: Aabb): number {
  const dx = bx - ax
  const dy = by - ay
  // Liang-Barsky: 线段与矩形是否相交(无闭包/数组分配)
  let t0 = 0
  let t1 = 1
  let ok = true
  if (dx === 0) {
    if (ax < b.minX || ax > b.maxX) ok = false
  } else {
    let r0 = (b.minX - ax) / dx
    let r1 = (b.maxX - ax) / dx
    if (r0 > r1) { const tmp = r0; r0 = r1; r1 = tmp }
    if (r0 > t0) t0 = r0
    if (r1 < t1) t1 = r1
    if (t0 > t1) ok = false
  }
  if (ok) {
    if (dy === 0) {
      if (ay < b.minY || ay > b.maxY) ok = false
    } else {
      let r0 = (b.minY - ay) / dy
      let r1 = (b.maxY - ay) / dy
      if (r0 > r1) { const tmp = r0; r0 = r1; r1 = tmp }
      if (r0 > t0) t0 = r0
      if (r1 < t1) t1 = r1
      if (t0 > t1) ok = false
    }
  }
  if (ok) return 0
  // 不相交时:最近点要么在端点-矩形之间,要么在矩形角点-线段之间
  const len2 = dx * dx + dy * dy
  let best = pointRectDist2(ax, ay, b)
  const dEnd = pointRectDist2(bx, by, b)
  if (dEnd < best) best = dEnd
  let d = pointSegDist2(b.minX, b.minY, ax, ay, dx, dy, len2); if (d < best) best = d
  d = pointSegDist2(b.maxX, b.minY, ax, ay, dx, dy, len2); if (d < best) best = d
  d = pointSegDist2(b.maxX, b.maxY, ax, ay, dx, dy, len2); if (d < best) best = d
  d = pointSegDist2(b.minX, b.maxY, ax, ay, dx, dy, len2); if (d < best) best = d
  return Math.sqrt(best)
}

function pointRectDist2(px: number, py: number, b: Aabb): number {
  const ex = px < b.minX ? b.minX - px : px > b.maxX ? px - b.maxX : 0
  const ey = py < b.minY ? b.minY - py : py > b.maxY ? py - b.maxY : 0
  return ex * ex + ey * ey
}

function pointSegDist2(px: number, py: number, ax: number, ay: number, dx: number, dy: number, len2: number): number {
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const ex = px - (ax + dx * t)
  const ey = py - (ay + dy * t)
  return ex * ex + ey * ey
}

/**
 * 替换内置橡皮(仍用工具 id 'eraser',工具栏橡皮按钮/E 键直接生效):
 * - 对 draw 笔迹做局部遮罩擦除(实时预览、松手即完成)
 * - 每次按下→拖动→抬起 = 一步撤销(鼠标点击前后)
 * - 橡皮半径可随指针速度扩大(设置项,默认开;圆环光标实时反映真实半径)
 * - 对便签/文字/图形/图片/箭头等非笔迹形状,保持整块擦除
 */
export class PartialEraserTool extends StateNode {
  static override id = 'eraser'
  static override isLockable = false

  private active = false
  private markId = ''
  private scribbleId = ''
  private gesturePts: number[] = []
  private work = new Map<TLShapeId, HitWork>()
  private deleteIds = new Set<TLShapeId>()
  /** 整笔擦除模式下, 本手势已命中的形状: 拖动中保持灰色提示, 松手后统一删除 */
  private wholeIds = new Set<TLShapeId>()
  private lastX = 0
  private lastY = 0
  private lastTime = 0
  private speedSmooth = 0
  private currentRadiusScreen = ERASER_SCREEN_RADIUS
  private pendingFlush = new Set<TLShapeId>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private lastFlushAt = 0
  private gesture: GestureEntry[] = []

  override onEnter() {
    // 自定义圆环光标显示真实擦除半径,隐藏系统十字光标
    this.editor.setCursor({ type: 'none', rotation: 0 })
  }

  override onExit() {
    if (this.active) this.finish(true)
    this.editor.setCursor({ type: 'default', rotation: 0 })
  }

  override onPointerDown(info: TLPointerEventInfo) {
    if (info.button !== 0) return
    // 上一笔若因失焦/捕获丢失没收到 pointerup,先回滚半成品,再开始新手势
    if (this.active) this.finish(true)
    this.begin()
  }

  override onPointerMove() {
    if (this.active) this.extend()
  }

  override onPointerUp() {
    if (this.active) this.finish(false)
  }

  override onCancel() {
    if (this.active) this.finish(true)
  }

  override onInterrupt() {
    if (this.active) this.finish(true)
  }

  override onKeyDown(info: TLKeyboardEventInfo) {
    if (info.key === 'Escape' && this.active) this.finish(true)
  }

  private begin() {
    const ed = this.editor
    const p = ed.inputs.currentPagePoint
    this.active = true
    // 每次按下都建立独立的历史断点 → 一次按下/拖动/抬起 = 一步 Ctrl+Z
    this.markId = ed.markHistoryStoppingPoint('partial erase')
    this.gesturePts = [p.x, p.y]
    this.lastX = p.x
    this.lastY = p.y
    this.lastTime = performance.now()
    this.speedSmooth = 0
    this.currentRadiusScreen = getEraserBaseRadius()
    currentScreenRadius = this.currentRadiusScreen
    this.lastFlushAt = 0
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null }
    this.pendingFlush.clear()
    this.work.clear()
    this.deleteIds.clear()
    this.wholeIds.clear()
    this.gesture = this.buildGestureCache()
    try { ed.setErasingShapes([]) } catch {}
    try {
      const s = ed.scribbles.addScribble({ color: 'muted-1', size: 12 })
      this.scribbleId = s.id
      ed.scribbles.addPoint(this.scribbleId, p.x, p.y)
    } catch {
      this.scribbleId = ''
    }
    // 整笔擦除: 刚按下(未移动)就命中的形状也要立即变灰提示
    if (getEraserMode() === 'whole') {
      this.applyWholeSegment(p.x, p.y, p.x, p.y, this.currentRadiusScreen / Math.max(0.01, ed.getZoomLevel()))
    }
  }

  private extend() {
    const ed = this.editor
    const p = ed.inputs.currentPagePoint
    const zoom = Math.max(0.05, ed.getZoomLevel())
    const minStep = 1.25 / zoom
    const dx = p.x - this.lastX
    const dy = p.y - this.lastY
    const dist = Math.hypot(dx, dy)
    if (dist < minStep) return
    const ax = this.lastX
    const ay = this.lastY
    this.lastX = p.x
    this.lastY = p.y

    // 速度感应: 屏幕像素/秒, 低通平滑(加速时变宽, 放慢自动收窄)
    const now = performance.now()
    const dt = Math.max(4, Math.min(120, now - this.lastTime || 16))
    this.lastTime = now
    const inst = (dist * zoom) / (dt / 1000)
    this.speedSmooth += (inst - this.speedSmooth) * 0.35
    this.currentRadiusScreen = eraserRadiusForSpeed(this.speedSmooth)
    currentScreenRadius = this.currentRadiusScreen

    this.gesturePts.push(p.x, p.y)
    if (this.scribbleId) {
      try { ed.scribbles.addPoint(this.scribbleId, p.x, p.y) } catch {}
    }
    if (getEraserMode() === 'whole') this.applyWholeSegment(ax, ay, p.x, p.y, this.currentRadiusScreen / zoom)
    else this.applySegment(ax, ay, p.x, p.y)
  }

  /**
   * 按下时一次性缓存当前页所有形状及其页面 AABB(手势期间不变), 之后每帧只遍历这份缓存。
   */
  private buildGestureCache(): GestureEntry[] {
    const ed = this.editor
    const entries: GestureEntry[] = []
    for (const shape of ed.getCurrentPageShapes()) {
      const bounds = ed.getShapePageBounds(shape.id)
      if (!bounds) continue
      const inkLocal = shape.type === 'draw' ? strokeInkHalfWidth(shape.props as { size?: string; scale?: number }) : 0
      entries.push({
        id: shape.id,
        shape,
        type: shape.type,
        locked: ed.isShapeOrAncestorLocked(shape),
        bounds: bounds as unknown as Aabb,
        inkLocal,
        inkPad: inkLocal * 1.5 + 3,
      })
    }
    return entries
  }

  /** 惰性计算变换: 只有候选 AABB 靠近橡皮时才取 pageTransform */
  private ensureTransform(entry: GestureEntry): boolean {
    if (entry.inv) return true
    const transform = this.editor.getShapePageTransform(entry.id)
    if (!transform) return false
    const det = Math.abs(transform.a * transform.d - transform.b * transform.c)
    entry.localScale = Math.sqrt(det) || 1
    entry.inv = transform.clone().invert()
    return true
  }

  /**
   * 整笔原生擦除模式: 橡皮半径扫过哪个形状, 就整块删除它(笔迹/便签/图形/文字/图片/箭头都适用),
   * 拖动中实时变灰、松手后一步撤销恢复。行为对齐 tldraw 原生橡皮, 但半径跟随当前档位与速度感应。
   */
  private applyWholeSegment(ax: number, ay: number, bx: number, by: number, eraserR: number) {
    const ed = this.editor
    let added = false
    for (const entry of this.gesture) {
      if (entry.locked) continue
      // 预筛: 包含橡皮半径 + 墨迹半宽(粗笔迹的可见墨迹可能超出中心线 AABB)
      if (segAabbDistance(ax, ay, bx, by, entry.bounds) > eraserR + entry.inkPad + 2) continue
      if (!this.ensureTransform(entry)) continue
      const inv = entry.inv!
      const A = inv.applyToPoint({ x: ax, y: ay })
      const B = inv.applyToPoint({ x: bx, y: by })
      // geometry 是中心线几何; 命中 margin 必须加上墨迹半宽, 否则圆环压住墨迹边缘却不命中
      const localR = eraserR / Math.max(0.0001, entry.localScale!) + entry.inkLocal
      let hit = false
      try { hit = ed.getShapeGeometry(entry.id).hitTestLineSegment(A, B, localR) } catch { hit = false }
      if (!hit) continue
      let outerId = entry.outerId
      if (outerId === undefined) {
        try {
          const outer = ed.getOutermostSelectableShape(entry.shape) as { id: TLShapeId } | undefined
          outerId = outer ? outer.id : entry.id
        } catch { outerId = entry.id }
        entry.outerId = outerId
      }
      if (!this.wholeIds.has(outerId)) { this.wholeIds.add(outerId); added = true }
    }
    // 不立即删除: 先登记到 erasingShapes, tldraw 会把它们显示成灰色(原生整笔橡皮的提示效果),
    // 这样按钮选项面板也还能操作、松手前可反悔; 真正删除在 finish() 统一执行(并记录为一步撤销)。
    // 仅在集合变化时更新,避免每帧通知编辑器重绘灰色提示。
    if (added) {
      try { ed.setErasingShapes([...this.wholeIds].filter((id) => !!ed.getShape(id))) } catch {}
    }
  }

  private applySegment(ax: number, ay: number, bx: number, by: number) {
    const ed = this.editor
    const zoom = Math.max(0.01, ed.getZoomLevel())
    const eraserR = this.currentRadiusScreen / zoom

    for (const entry of this.gesture) {
      if (entry.locked) continue
      const isDraw = entry.type === 'draw'
      if (!isDraw && (entry.type === 'group' || entry.type === 'frame')) continue

      const distToBox = segAabbDistance(ax, ay, bx, by, entry.bounds)
      // 橡皮胶囊(路径 + 半径)是否够到该形状的页面包围盒。墨迹一定在包围盒内:
      // 够到就必须处理; 若实际没压到墨迹, mask 几何不会改变画面(不会误擦)。
      const near = distToBox <= eraserR + entry.inkPad + 2

      if (isDraw) {
        let wk = this.work.get(entry.id)
        if (!wk) {
          if (!near) continue
          if (!this.ensureTransform(entry)) continue
          wk = {
            original: getMasks(entry.shape),
            entries: [],
            active: false,
            inv: entry.inv!,
            localScale: entry.localScale!,
          }
          this.work.set(entry.id, wk)
        }
        if (near) {
          this.appendSegment(entry.id, wk, zoom, ax, ay, bx, by)
        } else {
          // 离开该形状附近: 只记录"不活跃", 不再把手势绕行点灌进它的 mask
          // (之前每个被碰过的笔迹都存下整条手势轨迹, 容易积累上万点拖慢重绘)
          wk.active = false
        }
      } else if (distToBox <= eraserR) {
        // 非笔迹对象保持原生橡皮: 命中即整块擦除
        let outerId = entry.outerId
        if (outerId === undefined) {
          try {
            const outer = ed.getOutermostSelectableShape(entry.shape) as { id: TLShapeId; type: string } | undefined
            outerId = outer && outer.type !== 'group' && outer.type !== 'frame' ? outer.id : null
          } catch { outerId = null }
          entry.outerId = outerId
        }
        if (outerId) this.deleteIds.add(outerId)
      }
    }
    this.scheduleFlush()
  }

  /**
   * 把「当前手势线段 A→B」追加进某个笔迹的遮罩:
   * - 紧贴形状期间: 每个线段只追加端点 B(连续轨迹);
   * - 首次碰到 / 离开后再回来: 新开一条 mask 条目, 从线段起点 A 画到 B。
   *   新条目与旧条目互不连接, 所以不会出现从旧点到新点的"弦线跨擦", 也不会丢掉触发命中的那一段。
   * - 速度感应导致半径变化时也新开条目(首尾相接), 让每个点的擦除宽度都与当时圆环一致。
   */
  private appendSegment(id: TLShapeId, wk: HitWork, zoom: number, ax: number, ay: number, bx: number, by: number) {
    const A = wk.inv.applyToPoint({ x: ax, y: ay })
    const B = wk.inv.applyToPoint({ x: bx, y: by })
    const w = (this.currentRadiusScreen * 2) / zoom / Math.max(0.0001, wk.localScale)
    if (!wk.active) {
      wk.entries.push({ w, pts: [A.x, A.y, B.x, B.y] })
      wk.active = true
      this.pendingFlush.add(id)
      return
    }
    let ent = wk.entries[wk.entries.length - 1]
    if (!ent || Math.abs(ent.w - w) > Math.max(0.75 / Math.max(0.0001, wk.localScale), ent.w * 0.08)) {
      // 半径变化: 新条目从上一个点(=A 附近)开始, 保证连续无断口
      const startX = ent && ent.pts.length >= 2 ? ent.pts[ent.pts.length - 2] : A.x
      const startY = ent && ent.pts.length >= 2 ? ent.pts[ent.pts.length - 1] : A.y
      ent = { w, pts: [startX, startY, B.x, B.y] }
      wk.entries.push(ent)
    } else {
      ent.pts.push(B.x, B.y)
    }
    this.pendingFlush.add(id)
  }

  /** 拖动中最多约 20 次/秒写入 store(避免一次扫过几十条笔迹时每帧重渲染导致掉帧); 松手立即补齐 */
  private scheduleFlush() {
    if (!this.pendingFlush.size) return
    const now = performance.now()
    if (now - this.lastFlushAt >= 45) { this.flushMasks(); return }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        if (this.active) this.flushMasks()
      }, 48)
    }
  }

  private flushMasks() {
    if (!this.pendingFlush.size) return
    const ed = this.editor
    const ids = this.pendingFlush
    this.pendingFlush = new Set()
    this.lastFlushAt = performance.now()
    try {
      ed.run(() => {
        for (const id of ids) {
          const wk = this.work.get(id)
          if (!wk) continue
          const cur = ed.getShape(id)
          if (!cur) continue
          const entries = wk.entries.filter((e) => e.pts.length >= 4).map((e) => ({ w: e.w, pts: e.pts.slice() }))
          const masks = wk.original.concat(entries)
          ed.updateShape({ id, type: 'draw', meta: { ...(cur.meta || {}), [MASK_KEY]: masks } } as never)
        }
      })
    } catch (err) {
      console.warn('[partial-eraser] flush failed', err)
    }
  }

  private finish(cancelled: boolean) {
    if (!this.active) return
    const ed = this.editor
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null }
    // 擦完后若某条笔迹已被遮罩完全盖住(没有任何可见墨迹), 直接删除整条笔迹, 不再保留它的遮罩点。
    // 删除前先把该笔迹的 meta 还原为本次手势之前的状态(不含本次遮罩), 这样 tldraw 撤销时
    // 恢复的是擦除前可见的原笔迹, 而不是“已被遮罩全擦掉但仍残留遮罩点”的隐藏形状。
    const fullyErasedIds: TLShapeId[] = []
    if (!cancelled) {
      const fullySet = new Set<TLShapeId>()
      for (const [id, wk] of this.work) {
        const s = ed.getShape(id)
        if (!s) continue
        const entries = wk.entries.filter((e) => e.pts.length >= 4).map((e) => ({ w: e.w, pts: e.pts }))
        try {
          if (isStrokeFullyErased(s as unknown as { props?: unknown }, wk.original.concat(entries))) fullySet.add(id)
        } catch {}
      }
      if (fullySet.size) {
        try {
          ed.run(() => {
            for (const id of fullySet) {
              const s = ed.getShape(id)
              const wk = this.work.get(id)
              if (!s || !wk) continue
              const meta: Record<string, unknown> = { ...(s.meta || {}) }
              if (wk.original.length) meta[MASK_KEY] = wk.original
              else delete meta[MASK_KEY]
              ed.updateShape({ id, type: 'draw', meta } as never)
            }
          })
        } catch (err) { console.warn('[partial-eraser] reset fully-erased meta failed', err) }
        for (const id of fullySet) { this.pendingFlush.delete(id); fullyErasedIds.push(id) }
      }
      try { this.flushMasks() } catch {}
    }
    this.active = false
    if (this.scribbleId) {
      try { ed.scribbles.stop(this.scribbleId) } catch {}
      this.scribbleId = ''
    }
    try {
      try { ed.setErasingShapes([]) } catch {}
      if (cancelled) ed.bailToMark(this.markId)
      else {
        if (this.wholeIds.size) {
          const ids = [...this.wholeIds].filter((id) => !!ed.getShape(id))
          if (ids.length) ed.deleteShapes(ids)
        }
        const delIds = [...new Set([...this.deleteIds, ...fullyErasedIds])].filter((id) => !!ed.getShape(id))
        if (delIds.length) ed.deleteShapes(delIds)
        // 显式结束断点: 松手后的任何改动都不会和本次擦除合并撤销
        ed.markHistoryStoppingPoint('partial erase end')
      }
    } catch (err) {
      console.warn('[partial-eraser] finish failed', err)
    }
    this.work.clear()
    this.deleteIds.clear()
    this.wholeIds.clear()
    this.gesture = []
    this.gesturePts = []
    this.pendingFlush.clear()
    this.currentRadiusScreen = getEraserBaseRadius()
    currentScreenRadius = getEraserBaseRadius()
  }
}
