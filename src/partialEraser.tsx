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
  useValue,
  type TLDrawShape,
  type TLPointerEventInfo,
  type TLKeyboardEventInfo,
  type TLResizeInfo,
  type TLShapeId,
} from 'tldraw'
import { isCanvasShapeHidden, isInkCanvasActive, isInkCanvasEnabled, liveEraseBegin, liveEraseSegment, liveEraseEnd } from './inkCanvas'
import { eraseMasksForDrawShape, makeEraseShapeProps, applicableEraseShapesForDraw, isDrawFullyCoveredInPage, type EraseStroke } from './eraseShape'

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
    () => isInkCanvasActive() && isInkCanvasEnabled(),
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
  /** Canvas 接管(或带旧遮罩)的笔迹不画 hover 提示线：它按未遮罩的原笔迹绘制，会显示已擦掉部分的蓝色影子 */
  override indicator(shape: TLDrawShape) {
    // 先无条件调用 super.indicator（其内部含 useValue Hook），保持 <EvenInnererIndicator> 的 Hook 数量恒定
    const el = super.indicator(shape)
    if (isCanvasShapeHidden(shape) || getMasks(shape).length || eraseMasksForDrawShape(this.editor, shape).length) return null
    return el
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
    // 使用 useSyncExternalStore 订阅「Canvas 已挂载」事件：挂载后隐藏 DOM 版笔迹，避免双层绘制
    // React Hooks 铁律：所有 hook 与 super.component 必须在任何条件 return 之前无条件调用，
    // 否则在 Canvas（提前 return null）与 SVG 之间切换时 hook 数量不一致触发 React #300 崩溃/重挂载！
    const canvasActive = useCanvasMode()
    useValue(
      'dsh-erase-masks',
      () => {
        const ms = getMasks(shape).concat(eraseMasksForDrawShape(this.editor, shape))
        let sig = ''
        for (const m of ms) sig += `${m.w.toFixed(2)}:${m.pts.length}:${(m.pts[0] || 0).toFixed(1)}:${(m.pts[m.pts.length - 1] || 0).toFixed(1)};`
        return sig
      },
      [this.editor, shape],
    )
    const base = super.component(shape) as ReactElement<{ children?: ReactNode }>
    if (canvasActive && isCanvasShapeHidden(shape)) return null
    const masks = getMasks(shape).concat(eraseMasksForDrawShape(this.editor, shape))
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
    // 导出(SVG/PNG/复制图片)：旧遮罩 + 页面级擦除痕按当前形状变换换算出的遮罩，所见即所得
    const masks = getMasks(shape).concat(eraseMasksForDrawShape(this.editor, shape))
    if (!masks.length) return base
    const id = maskId(shape.id)
    const inner = base.props.children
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
/**
 * 纯欧氏「线段 AB 与折线各边的最小距离 <= r」判定（含点段 A==B 与线段相交）。
 * 不依赖 tldraw 的 hitTestLineSegment：tldraw 在线段分支传平方距离、点分支传非平方距离，两者量纲不一致。
 */
function pointSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const len2 = dx * dx + dy * dy
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
  if (t < 0) t = 0; else if (t > 1) t = 1
  const qx = ax + dx * t, qy = ay + dy * t
  return Math.hypot(px - qx, py - qy)
}

function segSegDist(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  // 快速外离检查（跨立实验判断相交）
  const cross = (x1: number, y1: number, x2: number, y2: number) => x1 * y2 - y1 * x2
  const ux = bx - ax, uy = by - ay, vx = dx - cx, vy = dy - cy
  const den = cross(ux, uy, vx, vy)
  if (den !== 0) {
    const wx = cx - ax, wy = cy - ay
    const t = cross(wx, wy, vx, vy) / den
    const s = cross(wx, wy, ux, uy) / den
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) return 0
  }
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy),
    pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by),
    pointSegDist(dx, dy, ax, ay, bx, by),
  )
}

function hitPolylineDistance(geometry: { vertices?: { x: number; y: number }[]; isClosed?: boolean }, A: { x: number; y: number }, B: { x: number; y: number }, r: number): boolean {
  const v = geometry?.vertices
  if (!v || v.length < 2) return false
  const ax = A.x, ay = A.y, bx = B.x, by = B.y
  const n = v.length - (geometry.isClosed ? 0 : 1)
  // 快筛：线段包围盒外扩 r 之外的边直接跳过
  const sx0 = Math.min(ax, bx) - r, sx1 = Math.max(ax, bx) + r
  const sy0 = Math.min(ay, by) - r, sy1 = Math.max(ay, by) + r
  for (let i = 0, j = 1; i < n; i++, j = (j + 1) % v.length) {
    const c = v[i], d = v[j]
    if (Math.max(c.x, d.x) < sx0 || Math.min(c.x, d.x) > sx1 || Math.max(c.y, d.y) < sy0 || Math.min(c.y, d.y) > sy1) continue
    if (segSegDist(ax, ay, bx, by, c.x, c.y, d.x, d.y) <= r) return true
  }
  return false
}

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
  /** 整笔擦除模式下, 本手势已命中的形状: 拖动中保持灰色提示, 松手后统一删除 */
  private wholeIds = new Set<TLShapeId>()
  /** 局部擦除时非笔迹对象(便签/图形等)的命中: 松手后整块删除（与旧行为一致） */
  private deleteIds = new Set<TLShapeId>()
  private lastX = 0
  private lastY = 0
  private lastTime = 0
  private speedSmooth = 0
  private currentRadiusScreen = ERASER_SCREEN_RADIUS
  private gesture: GestureEntry[] = []
  private liveStrokes: EraseStroke[] = []
  /** 局部擦除手势的每一段轨迹(页面坐标与当时擦除宽度), 松手时用于过滤掉没碰到墨迹的空擦段 */
  private hitSegs: { ax: number; ay: number; bx: number; by: number; w: number }[] = []
  /** SVG 渲染模式下的局部擦除实时预览（一个临时的 dsh-erase 形状，松手/取消时忽略历史删除） */
  private svgPreviewId: string | null = null
  private svgPreviewTimer: ReturnType<typeof setTimeout> | null = null
  private lastSvgPreviewAt = 0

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
    this.wholeIds.clear()
    this.deleteIds.clear()
    this.liveStrokes = []
    this.hitSegs = []
    this.gesture = this.buildGestureCache()
    try { ed.setErasingShapes([]) } catch {}
    try {
      const s = ed.scribbles.addScribble({ color: 'muted-1', size: 12 })
      this.scribbleId = s.id
      ed.scribbles.addPoint(this.scribbleId, p.x, p.y)
    } catch {
      this.scribbleId = ''
    }
    if (getEraserMode() === 'whole') {
      // 整笔擦除: 刚按下(未移动)就命中的形状也要立即变灰提示
      this.applyWholeSegment(p.x, p.y, p.x, p.y, this.currentRadiusScreen / Math.max(0.01, ed.getZoomLevel()))
    } else if (isInkCanvasEnabled()) {
      // Canvas 模式：进入实时瓦片打洞模式（不写 store）
      liveEraseBegin()
    } else {
      // SVG 模式：建一个不进历史的临时擦痕形状，拖动时更新它来实时预览 SVG <mask> 效果
      const pid = ('shape:dsh-live-preview-' + Math.random().toString(36).slice(2, 8)) as TLShapeId
      this.svgPreviewId = pid
      this.lastSvgPreviewAt = 0
      ed.run(() => {
        ed.createShapes([{ id: pid, type: 'dsh-erase', x: 0, y: 0, isLocked: false, props: makeEraseShapeProps([]) } as never])
      }, { history: 'ignore', ignoreShapeLock: true })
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
    const eraserR = this.currentRadiusScreen / zoom
    if (getEraserMode() === 'whole') {
      this.applyWholeSegment(ax, ay, p.x, p.y, eraserR)
    } else {
      // 1) 直接在当前瓦片上 destination-out 打洞（所见即所得；不写 store、不触发 React 重渲染、不重建瓦片）
      const wPage = eraserR * 2
      liveEraseSegment(ax, ay, p.x, p.y, wPage)
      // 2) 记录每一段轨迹用于松手时过滤空擦段；同时累积连续轨迹供覆盖判断
      this.hitSegs.push({ ax, ay, bx: p.x, by: p.y, w: wPage })
      let st = this.liveStrokes[this.liveStrokes.length - 1]
      if (!st || Math.abs(st.w - wPage) > Math.max(0.75, st.w * 0.08)) {
        const prevX = st && st.pts.length >= 2 ? st.pts[st.pts.length - 2] : ax
        const prevY = st && st.pts.length >= 2 ? st.pts[st.pts.length - 1] : ay
        st = { w: wPage, pts: [prevX, prevY, p.x, p.y] }
        this.liveStrokes.push(st)
      } else {
        st.pts.push(p.x, p.y)
      }
      // 3) SVG 模式：节流更新临时预览形状，实时显示被擦除的墨迹
      if (!isInkCanvasEnabled() && this.svgPreviewId) {
        const nowT = performance.now()
        if (nowT - this.lastSvgPreviewAt >= 45) this.flushSvgPreview()
        else if (!this.svgPreviewTimer) {
          this.svgPreviewTimer = setTimeout(() => {
            this.svgPreviewTimer = null
            if (this.active) this.flushSvgPreview()
          }, 48)
        }
      }
      // 4) 非笔迹对象(便签/图形/文字/图片等): 命中给灰色提示、松手整块删除
      this.collectNonDrawHits(ax, ay, p.x, p.y, eraserR)
    }
  }

  private flushSvgPreview() {
    if (!this.svgPreviewId) return
    this.lastSvgPreviewAt = performance.now()
    try {
      const ed = this.editor
      const pid = this.svgPreviewId
      const data = makeEraseShapeProps(this.liveStrokes)
      ed.run(() => {
        if (ed.getShape(pid)) ed.updateShape({ id: pid, type: 'dsh-erase', props: data } as never)
      }, { history: 'ignore', ignoreShapeLock: true })
    } catch {}
  }

  private cleanupSvgPreview() {
    if (this.svgPreviewTimer) { clearTimeout(this.svgPreviewTimer); this.svgPreviewTimer = null }
    const pid = this.svgPreviewId
    this.svgPreviewId = null
    if (!pid) return
    try {
      const ed = this.editor
      if (ed.getShape(pid)) ed.run(() => ed.deleteShapes([pid]), { history: 'ignore', ignoreShapeLock: true })
    } catch {}
  }

  /** 局部擦除模式下非笔迹对象的命中（draw 笔迹由瓦片擦除处理，不走这里） */
  private collectNonDrawHits(ax: number, ay: number, bx: number, by: number, eraserR: number) {
    const ed = this.editor
    let changed = false
    for (const entry of this.gesture) {
      if (entry.locked || entry.type === 'draw' || entry.type === 'dsh-erase') continue
      if (segAabbDistance(ax, ay, bx, by, entry.bounds) > eraserR) continue
      let outerId = entry.outerId
      if (outerId === undefined) {
        try {
          const outer = ed.getOutermostSelectableShape(entry.shape) as { id: TLShapeId } | undefined
          outerId = outer ? outer.id : entry.id
        } catch { outerId = entry.id }
        entry.outerId = outerId
      }
      if (!this.deleteIds.has(outerId)) { this.deleteIds.add(outerId); changed = true }
    }
    if (changed) {
      try { ed.setErasingShapes([...this.deleteIds].filter((id) => !!ed.getShape(id))) } catch {}
    }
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
      try { hit = hitPolylineDistance(ed.getShapeGeometry(entry.id) as never, A, B, localR) } catch { hit = false }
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
    if (added) {
      try { ed.setErasingShapes([...this.wholeIds].filter((id) => !!ed.getShape(id))) } catch {}
    }
  }

  /**
   * 本次手势是否已把某条笔迹完全盖住（按页面坐标擦除痕的胶囊覆盖校验，保守）：
   * 沿中心线每 1.5 局部单位采样，要求每个采样点都有某段擦除痕的胶囊完全覆盖该处的最大墨迹范围。
   * 全部盖住 → 直接删除整条笔迹，不留下"看不见但还占着"的对象。
   */
  /** 某一小段橡皮轨迹是否真实擦到指定 draw 笔迹的墨迹（margin 含墨迹半宽，与整笔命中同精度） */
  private segmentHitsInk(seg: { ax: number; ay: number; bx: number; by: number; w: number }, entry: GestureEntry): boolean {
    const eraserR = seg.w / 2
    if (segAabbDistance(seg.ax, seg.ay, seg.bx, seg.by, entry.bounds) > eraserR + entry.inkPad + 2) return false
    const ed = this.editor
    if (!this.ensureTransform(entry)) return false
    const inv = entry.inv!
    const A = inv.applyToPoint({ x: seg.ax, y: seg.ay })
    const B = inv.applyToPoint({ x: seg.bx, y: seg.by })
    const localR = eraserR / Math.max(0.0001, entry.localScale!) + entry.inkLocal
    try { return hitPolylineDistance(ed.getShapeGeometry(entry.id) as never, A, B, localR) } catch { return false }
  }

  private findFullyErased(strokes: EraseStroke[]): TLShapeId[] {
    if (!strokes.length) return []
    const ed = this.editor
    let gminX = Infinity, gminY = Infinity, gmaxX = -Infinity, gmaxY = -Infinity
    for (const s of strokes) {
      const r = s.w / 2
      for (let i = 0; i + 1 < s.pts.length; i += 2) {
        const x = s.pts[i], y = s.pts[i + 1]
        if (x - r < gminX) gminX = x - r
        if (y - r < gminY) gminY = y - r
        if (x + r > gmaxX) gmaxX = x + r
        if (y + r > gmaxY) gmaxY = y + r
      }
    }
    const out: TLShapeId[] = []
    for (const entry of this.gesture) {
      if (entry.locked || entry.type !== 'draw') continue
      if (entry.bounds.maxX < gminX || entry.bounds.minX > gmaxX || entry.bounds.maxY < gminY || entry.bounds.minY > gmaxY) continue
      const transform = ed.getShapePageTransform(entry.id)
      if (!transform) continue
      const det = Math.abs(transform.a * transform.d - transform.b * transform.c)
      const pageScale = Math.sqrt(det) || 1
      const inkRp = entry.inkLocal * pageScale
      const props = entry.shape.props as unknown as { segments?: { points?: { x: number; y: number }[] }[] }
      const points: { x: number; y: number }[] = []
      for (const seg of props.segments || []) for (const pt of seg.points || []) points.push(pt)
      if (!points.length) continue
      let allCovered = true
      outer: for (let i = 0; i < points.length - 1; i++) {
        const a = points[i], b = points[i + 1]
        const d = Math.hypot(b.x - a.x, b.y - a.y)
        const n = Math.max(1, Math.ceil(d / 1.5))
        for (let k = 0; k <= n; k++) {
          const lx = a.x + ((b.x - a.x) * k) / n
          const ly = a.y + ((b.y - a.y) * k) / n
          const q = transform.applyToPoint({ x: lx, y: ly })
          let covered = false
          for (const s of strokes) {
            const half = s.w / 2
            if (half < inkRp - 0.5) continue
            if (distPointToMask(q.x, q.y, s as MaskStroke) <= half - inkRp + 0.75) { covered = true; break }
          }
          if (!covered) { allCovered = false; break outer }
        }
      }
      if (allCovered) out.push(entry.id)
    }
    return out
  }

  private finish(cancelled: boolean) {
    if (!this.active) return
    const ed = this.editor
    const mode = getEraserMode()
    this.active = false
    this.cleanupSvgPreview()
    if (this.scribbleId) {
      try { ed.scribbles.stop(this.scribbleId) } catch {}
      this.scribbleId = ''
    }
    try {
      if (mode === 'whole') {
        try { ed.setErasingShapes([]) } catch {}
        if (cancelled) {
          ed.bailToMark(this.markId)
        } else {
          const ids = [...new Set([...this.wholeIds, ...this.deleteIds])].filter((id) => !!ed.getShape(id))
          if (ids.length) ed.deleteShapes(ids)
          ed.markHistoryStoppingPoint('partial erase end')
        }
      } else {
        // 局部擦除：空擦不留任何痕迹；只保留真正擦到存活笔迹墨迹的连续段生成擦除痕
        if (cancelled) {
          liveEraseEnd(false)
        } else if (!this.hitSegs.length) {
          liveEraseEnd(true)
          if (this.deleteIds.size) {
            const d = [...this.deleteIds].filter((id) => !!ed.getShape(id))
            if (d.length) ed.deleteShapes(d)
          }
          ed.markHistoryStoppingPoint('partial erase end')
        } else {
          const allStrokes = this.liveStrokes.map((s) => ({ w: s.w, pts: s.pts.slice() }))
          // 合并「作用于该笔迹的历史擦痕 + 本次擦除轨迹」判断是否已完全不可见：
          // 分多次擦光同一条线时也能在真正看不见的那一刻删除原形状（小地图灰块随之消失）
          const fullyArr: string[] = []
          for (const entry of this.gesture) {
            if (entry.locked || entry.type !== 'draw' || !ed.getShape(entry.id)) continue
            const sh = ed.getShape(entry.id) as never
            const combined: EraseStroke[] = []
            for (const ap of applicableEraseShapesForDraw(ed, sh)) for (const st of ap.strokes) combined.push(st)
            for (const st of allStrokes) combined.push(st)
            if (combined.length && isDrawFullyCoveredInPage(ed, sh, combined)) fullyArr.push(String(entry.id))
          }
          const fullySet = new Set<string>(fullyArr)
          // 找出本手势中被完全擦光的 draw 笔迹（稍后直接删除）；过滤段时跳过它们，
          // 因为它们已经被删除了，不需要再为它们保留擦痕。
          const drawEntries = this.gesture.filter((e) => !e.locked && e.type === 'draw' && !fullySet.has(String(e.id)) && !!ed.getShape(e.id))
          const eraseStrokes: EraseStroke[] = []
          let cur: EraseStroke | null = null
          for (const seg of this.hitSegs) {
            const dx = seg.bx - seg.ax
            const dy = seg.by - seg.ay
            const len = Math.hypot(dx, dy)
            // 把长段细分成约 1/4 橡皮宽的小段逐段判定：只保留真正贴住墨迹的部分，
            // 避免一条从空气连到笔迹的长斜线把整条空气段也留成擦痕
            const pieces = Math.max(1, Math.ceil(len / Math.max(3, seg.w * 0.25)))
            let prevX = seg.ax
            let prevY = seg.ay
            for (let k = 1; k <= pieces; k++) {
              const nx = seg.ax + (dx * k) / pieces
              const ny = seg.ay + (dy * k) / pieces
              const sub = { ax: prevX, ay: prevY, bx: nx, by: ny, w: seg.w }
              prevX = nx
              prevY = ny
              let hit = false
              for (const entry of drawEntries) {
                if (this.segmentHitsInk(sub, entry)) { hit = true; break }
              }
              if (!hit) {
                if (cur) { if (cur.pts.length >= 4) eraseStrokes.push(cur); cur = null }
                continue
              }
              if (!cur || Math.abs(cur.w - sub.w) > Math.max(0.75, cur.w * 0.08)) {
                if (cur && cur.pts.length >= 4) eraseStrokes.push(cur)
                cur = { w: sub.w, pts: [sub.ax, sub.ay, sub.bx, sub.by] }
              } else {
                cur.pts.push(sub.bx, sub.by)
              }
            }
          }
          if (cur && cur.pts.length >= 4) eraseStrokes.push(cur)
          const delIds = [...new Set([...this.deleteIds, ...[...fullySet].map((x) => x as TLShapeId)])].filter((id) => !!ed.getShape(id))

          if (!eraseStrokes.length) {
            // 没有擦到任何存活墨迹：恢复被打过洞的瓦片（不多建任何形状，小地图灰区不变）
            liveEraseEnd(false)
            if (delIds.length) ed.deleteShapes(delIds)
            ed.markHistoryStoppingPoint('partial erase end')
          } else {
            // 瓦片已经实时打好了洞，提交擦除痕时保持 liveActive 以免触发不必要的瓦片重建
            ed.run(() => {
              ed.createShapes([{ type: 'dsh-erase', x: 0, y: 0, isLocked: true, props: makeEraseShapeProps(eraseStrokes) } as never])
              if (delIds.length) ed.deleteShapes(delIds)
            })
            liveEraseEnd(true)
            ed.markHistoryStoppingPoint('partial erase end')
          }
        }
      }
    } catch (err) {
      console.warn('[partial-eraser] finish failed', err)
      try { liveEraseEnd(false) } catch {}
    }
    this.wholeIds.clear()
    this.deleteIds.clear()
    this.gesturePts = []
    this.liveStrokes = []
    this.hitSegs = []
    this.gesture = []
    this.currentRadiusScreen = getEraserBaseRadius()
    currentScreenRadius = getEraserBaseRadius()
  }
}
