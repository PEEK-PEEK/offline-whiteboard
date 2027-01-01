// 非破坏性局部擦除 + 整笔擦除工具（替代 tldraw 内置 eraser 工具 id）
//
// 模型说明（与 eraseShape.ts 一致）：
// - 局部擦除：拖动中在 Canvas 瓦片上直接 destination-out 实时打洞（SVG 模式用非锁定临时预览形状），不写正式文档；
//   松手一次事务内提交：创建一个绑定目标笔迹的 `dsh-erase`（meta.dshTargets + meta.dshTf + meta.dshSeq），
//   并删除已被完全擦光的 draw 原笔迹（同一 mark 内，一次 Ctrl+Z 完整恢复）。
// - 空擦不生成擦除痕；之后新画的笔迹不会被老擦痕误擦；移动被擦笔迹时擦痕跟随笔迹。
// - 整笔擦除：拖动命中形状灰色提示（圆环进入实心填充内部也算命中），松手统一删除，一步撤销。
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
  type TLShape,
  type TLShapeId,
} from 'tldraw'
import { isCanvasShapeHidden, isInkCanvasActive, isInkCanvasEnabled, liveEraseBegin, liveEraseSegment, liveEraseEnd } from './inkCanvas'
import {
  applicableEraseShapesForDraw,
  eraseMasksForDrawShape,
  getShapeInkHalfWidth,
  isDrawFullyCoveredInPage,
  makeEraseShapeProps,
  type EraseStroke,
} from './eraseShape'
import { getNextSeq, registerShapeSeq } from './eraseShape'
import { objectRev, pointInPolygonXY, pointSegDist, segAabbDistance, segSegDist, type Aabb } from './geometry'

type MaskStroke = { w: number; pts: number[] }

// 橡皮在屏幕上的半径(CSS 像素);换算到页面坐标时除以缩放(光标圆环用同一数值)
export const ERASER_SCREEN_RADIUS = 13
const MASK_REGION = 50000
const INK_CANVAS_CHANGE = 'dsh-ink-canvas-change'
const BBOX_MASK = { maskUnits: 'objectBoundingBox', x: -0.3, y: -0.3, width: 1.6, height: 1.6 } as const
const STROKE_BASE: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 }

type MaskRegion =
  | { units: 'bbox' }
  | { units: 'user'; x: number; y: number; w: number; h: number }

function useCanvasMode(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener(INK_CANVAS_CHANGE, onChange)
      return () => window.removeEventListener(INK_CANVAS_CHANGE, onChange)
    },
    // 必须同时反映「引擎已挂载」和「当前启用 Canvas 模式」：
    // 重载恢复的笔迹会在 mountInkCanvas 之前渲染一次；若快照只读 isInkCanvasEnabled()，
    // 挂载时广播事件后的快照值不变，React 会 bail out 不重渲染，导致 SVG DOM 永久残留在瓦片上重复渲染大板极卡。
    () => isInkCanvasActive() && isInkCanvasEnabled(),
    () => false,
  )
}

const EMPTY_MASKS: MaskStroke[] = []
const legacyMaskCache = new WeakMap<object, MaskStroke[]>()
/** 仅在迁移完成前短暂读取旧 meta.dshMasks（迁移后由 eraseMasksForDrawShape 统一提供） */
function getLegacyMetaMasks(shape: { meta?: unknown }): MaskStroke[] {
  const meta = shape.meta as Record<string, unknown> | undefined
  if (!meta || typeof meta !== 'object') return EMPTY_MASKS
  const cached = legacyMaskCache.get(meta)
  if (cached) return cached
  const arr = meta.dshMasks
  if (!Array.isArray(arr) || !arr.length) { legacyMaskCache.set(meta, EMPTY_MASKS); return EMPTY_MASKS }
  const out: MaskStroke[] = []
  for (const m of arr) {
    if (!m || typeof m !== 'object') continue
    const w = (m as { w?: unknown }).w, pts = (m as { pts?: unknown }).pts
    if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || !Array.isArray(pts) || pts.length < 4 || pts.length % 2 !== 0) continue
    if (pts.every((v) => typeof v === 'number' && Number.isFinite(v))) out.push({ w, pts: pts as number[] })
  }
  legacyMaskCache.set(meta, out.length ? out : EMPTY_MASKS)
  return out
}

const pathCache = new WeakMap<number[], string>()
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

function regionForShape(editor: { getShapeGeometry(id: TLShapeId): { bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number } } }, shape: TLDrawShape): MaskRegion {
  if (shape.props.dash === 'draw') return { units: 'bbox' }
  try {
    const b = editor.getShapeGeometry(shape.id).bounds
    const base = STROKE_BASE[shape.props.size] ?? 3.5
    const sw = (base + 1) * shape.props.scale
    const pad = Math.max(12, sw * 1.8 + 6)
    return { units: 'user', x: b.minX - pad, y: b.minY - pad, w: b.width + pad * 2, h: b.height + pad * 2 }
  } catch {
    return { units: 'bbox' }
  }
}

/** 仅在 SVG 模式下挂载的子组件：遮罩订阅与计算全部隔离在这里，Canvas 模式下绝不执行任何遮罩重算 */
function SvgMaskedDraw(props: { editor: DrawShapeUtil['editor']; shape: TLDrawShape; base: ReactElement<{ children?: ReactNode }>; includeLegacy: boolean }): ReactElement {
  const { editor, shape, base, includeLegacy } = props
  // 用廉价版本签名订阅 store 变化：只在 SVG 模式本组件挂载时运行
  useValue(
    'dsh-svg-erase-rev',
    () => {
      let rev = 0
      for (const s of editor.getCurrentPageShapes()) {
        if (s.type === 'dsh-erase') rev = (rev * 31 + objectRev(s.props)) % 2147483647
      }
      return rev
    },
    [editor],
  )
  const pageMasks = eraseMasksForDrawShape(editor, shape)
  const masks = includeLegacy ? getLegacyMetaMasks(shape).concat(pageMasks) : pageMasks
  if (!masks.length) return base
  const id = maskId(shape.id)
  const inner = base.props.children
  return cloneElement(base, {}, <MaskDefs id={id} masks={masks} region={regionForShape(editor, shape)} />, <g mask={`url(#${id})`}>{inner}</g>)
}

/** 替换 tldraw 内置 draw 形状工具 */
export class PartialDrawShapeUtil extends DrawShapeUtil {
  /** Canvas 接管或被擦除的笔迹不画 hover 提示线（避免画出未遮罩的蓝色残影） */
  override indicator(shape: TLDrawShape): ReactElement {
    // Hook 铁律：super.indicator 内部含 useValue，必须先无条件调用，再做条件返回
    const el = super.indicator(shape)
    if (isCanvasShapeHidden(shape) || getLegacyMetaMasks(shape).length || eraseMasksForDrawShape(this.editor, shape).length) {
      return <></>
    }
    return el
  }

  override component(shape: TLDrawShape): ReactElement {
    // Hook 铁律：只在顶层调用轻量的 useCanvasMode 与 super.component；遮罩 useValue 放在 <SvgMaskedDraw> 内
    const canvasActive = useCanvasMode()
    const base = super.component(shape) as ReactElement<{ children?: ReactNode }>
    if (canvasActive && isCanvasShapeHidden(shape)) return <></>
    if (canvasActive) {
      // Canvas 模式无需渲染遮罩 DOM（但上方 indicator 已处理提示线）
      return base
    }
    return <SvgMaskedDraw editor={this.editor} shape={shape} base={base} includeLegacy={true} />
  }

  override toSvg(shape: TLDrawShape, ctx: Parameters<DrawShapeUtil['toSvg']>[1]) {
    const base = super.toSvg(shape, ctx) as ReactElement<{ children?: ReactNode }>
    // 导出（SVG/PNG/复制图片）：使用不裁剪视口的目标绑定遮罩，平移到视口外也不会漏擦
    const masks = getLegacyMetaMasks(shape).concat(eraseMasksForDrawShape(this.editor, shape))
    if (!masks.length) return base
    const id = maskId(shape.id)
    return (
      <>
        <MaskDefs id={id} masks={masks} region={regionForShape(this.editor, shape)} />
        <g mask={`url(#${id})`}>{base}</g>
      </>
    ) as unknown as ReactElement
  }

  override onResize(shape: TLDrawShape, info: TLResizeInfo<TLDrawShape>) {
    // 旧 meta.dshMasks 缩放兼容（新目标绑定擦痕自动随目标变换矩阵跟随，无需在此处理）
    const res = super.onResize(shape, info)
    const legacy = getLegacyMetaMasks(shape)
    if (!legacy.length || !res) return res
    const { scaleX, scaleY } = info
    const sw = (Math.abs(scaleX) + Math.abs(scaleY)) / 2
    const scaled = legacy.map((m) => ({
      w: m.w * sw,
      pts: m.pts.map((v, i) => (i % 2 === 0 ? v * scaleX : v * scaleY)),
    }))
    return { ...res, meta: { ...shape.meta, dshMasks: scaled } } as ReturnType<DrawShapeUtil['onResize']>
  }
}

/* ================= 橡皮工具 ================= */

const ERASER_SPEED_KEY = 'dsh-eraser-speed-v1'
const ERASER_MODE_KEY = 'dsh-eraser-mode-v1'
const ERASER_SIZE_KEY = 'dsh-eraser-size-v1'
export type EraserMode = 'partial' | 'whole'
export type EraserSize = 's' | 'm' | 'l' | 'xl'
export const ERASER_BASE_RADII: Record<EraserSize, number> = { s: 8, m: 13, l: 20, xl: 29 }

let speedEnabled = true
let eraserMode: EraserMode = 'partial'
let eraserSize: EraserSize = 'm'
try { speedEnabled = localStorage.getItem(ERASER_SPEED_KEY) !== '0' } catch {}
try { const m = localStorage.getItem(ERASER_MODE_KEY); if (m === 'whole' || m === 'partial') eraserMode = m } catch {}
try { const z = localStorage.getItem(ERASER_SIZE_KEY); if (z === 's' || z === 'm' || z === 'l' || z === 'xl') eraserSize = z } catch {}

let currentScreenRadius = getEraserBaseRadius()

export function getEraserBaseRadius(): number { return ERASER_BASE_RADII[eraserSize] }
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
export function getEraserScreenRadius(): number { return currentScreenRadius }
export const ERASER_MAX_MULTIPLIER = 2.6
export const ERASER_SPEED_KNEE = 250
export const ERASER_SPEED_SLOPE = 1400

export function eraserRadiusForSpeed(speedPxPerSec: number): number {
  const base = getEraserBaseRadius()
  if (!speedEnabled) return base
  const f = 1 + Math.max(0, speedPxPerSec - ERASER_SPEED_KNEE) / ERASER_SPEED_SLOPE
  return base * Math.min(ERASER_MAX_MULTIPLIER, f)
}

type GeometryLike = { vertices?: { x: number; y: number }[]; isClosed?: boolean; isFilled?: boolean }

function hitPolylineDistance(geometry: GeometryLike, A: { x: number; y: number }, B: { x: number; y: number }, r: number): boolean {
  const v = geometry?.vertices
  if (!v || !v.length) return false
  const ax = A.x, ay = A.y, bx = B.x, by = B.y
  const sx0 = Math.min(ax, bx) - r, sx1 = Math.max(ax, bx) + r
  const sy0 = Math.min(ay, by) - r, sy1 = Math.max(ay, by) + r
  if (v.length === 1) return pointSegDist(v[0].x, v[0].y, ax, ay, bx, by) <= r
  const n = geometry.isClosed ? v.length : v.length - 1
  for (let i = 0, j = 1; i < n; i++, j = (j + 1) % v.length) {
    const c = v[i], d = v[j]
    if (Math.max(c.x, d.x) < sx0 || Math.min(c.x, d.x) > sx1 || Math.max(c.y, d.y) < sy0 || Math.min(c.y, d.y) > sy1) continue
    if (segSegDist(ax, ay, bx, by, c.x, c.y, d.x, d.y) <= r) return true
  }
  return false
}

/** 整笔/非笔迹命中：除了边缘折线距离，实心/闭合几何还要支持圆环点落在形状内部即命中 */
function hitShapeInteriorOrEdge(geom: GeometryLike, type: string, A: { x: number; y: number }, B: { x: number; y: number }, r: number): boolean {
  if (hitPolylineDistance(geom, A, B, r)) return true
  const v = geom.vertices
  if (!v || v.length < 3) return false
  const canFill = type !== 'draw' || !!geom.isFilled || !!geom.isClosed
  if (!canFill) return false
  return pointInPolygonXY(A.x, A.y, v) || (B.x !== A.x || B.y !== A.y ? pointInPolygonXY(B.x, B.y, v) : false)
}

type GestureEntry = {
  id: TLShapeId
  shape: TLShape
  type: string
  locked: boolean
  bounds: Aabb
  inkLocal: number
  inkPad: number
  inv?: { applyToPoint(p: { x: number; y: number }): { x: number; y: number } }
  localScale?: number
  outerId?: TLShapeId | null
  geom?: GeometryLike | null
}

export class PartialEraserTool extends StateNode {
  static override id = 'eraser'
  static override isLockable = false

  private active = false
  private markId = ''
  private scribbleId = ''
  private wholeIds = new Set<TLShapeId>()
  private deleteIds = new Set<TLShapeId>()
  private lastX = 0
  private lastY = 0
  private lastTime = 0
  private speedSmooth = 0
  private currentRadiusScreen = ERASER_SCREEN_RADIUS
  private gesture: GestureEntry[] = []
  private liveStrokes: EraseStroke[] = []
  private hitSegs: { ax: number; ay: number; bx: number; by: number; w: number }[] = []
  private gestureBounds: Aabb | null = null
  private maxEraserRadius = 0
  private svgPreviewId: TLShapeId | null = null
  private svgPreviewTimer: ReturnType<typeof setTimeout> | null = null
  private lastSvgPreviewAt = 0

  override onEnter() {
    this.editor.setCursor({ type: 'none', rotation: 0 })
  }

  override onExit() {
    if (this.active) this.finish(true)
    this.editor.setCursor({ type: 'default', rotation: 0 })
  }

  override onPointerDown(info: TLPointerEventInfo) {
    // 接受左键(0)、鼠标右键(2)、数位笔桶键/笔尾橡皮(5)启动橡皮手势
    if (info.button !== 0 && info.button !== 2 && info.button !== 5) return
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
    this.markId = ed.markHistoryStoppingPoint('partial erase')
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
    const eraserR = this.currentRadiusScreen / Math.max(0.01, ed.getZoomLevel())
    this.maxEraserRadius = eraserR
    this.gestureBounds = { minX: p.x - eraserR, minY: p.y - eraserR, maxX: p.x + eraserR, maxY: p.y + eraserR }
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
      this.applyWholeSegment(p.x, p.y, p.x, p.y, eraserR)
    } else {
      // 按下即记录一个点段：即使不移动只单击，也能擦掉圆环覆盖处
      this.recordPartialSegment(p.x, p.y, p.x, p.y, eraserR)
      if (isInkCanvasEnabled()) {
        liveEraseBegin()
        liveEraseSegment(p.x, p.y, p.x, p.y, eraserR * 2)
      } else {
        const pid = ('shape:dsh-live-preview-' + Math.random().toString(36).slice(2, 8)) as TLShapeId
        this.svgPreviewId = pid
        this.lastSvgPreviewAt = 0
        ed.run(() => {
          ed.createShapes([{ id: pid, type: 'dsh-erase', x: 0, y: 0, isLocked: false, props: makeEraseShapeProps(this.liveStrokes) } as never])
        }, { history: 'ignore', ignoreShapeLock: true })
        this.flushSvgPreview()
      }
    }
  }

  private extend() {
    const ed = this.editor
    const p = ed.inputs.currentPagePoint
    const zoom = Math.max(0.05, ed.getZoomLevel())
    const dx = p.x - this.lastX
    const dy = p.y - this.lastY
    const dist = Math.hypot(dx, dy)
    if (dist < 1.25 / zoom) return
    const ax = this.lastX
    const ay = this.lastY
    this.lastX = p.x
    this.lastY = p.y

    const now = performance.now()
    const dt = Math.max(4, Math.min(120, now - this.lastTime || 16))
    this.lastTime = now
    const inst = (dist * zoom) / (dt / 1000)
    this.speedSmooth += (inst - this.speedSmooth) * 0.35
    this.currentRadiusScreen = eraserRadiusForSpeed(this.speedSmooth)
    currentScreenRadius = this.currentRadiusScreen

    if (this.scribbleId) {
      try { ed.scribbles.addPoint(this.scribbleId, p.x, p.y) } catch {}
    }
    const eraserR = this.currentRadiusScreen / zoom
    if (eraserR > this.maxEraserRadius) this.maxEraserRadius = eraserR
    if (this.gestureBounds) {
      this.gestureBounds.minX = Math.min(this.gestureBounds.minX, p.x - eraserR)
      this.gestureBounds.minY = Math.min(this.gestureBounds.minY, p.y - eraserR)
      this.gestureBounds.maxX = Math.max(this.gestureBounds.maxX, p.x + eraserR)
      this.gestureBounds.maxY = Math.max(this.gestureBounds.maxY, p.y + eraserR)
    }
    if (getEraserMode() === 'whole') {
      this.applyWholeSegment(ax, ay, p.x, p.y, eraserR)
    } else {
      this.recordPartialSegment(ax, ay, p.x, p.y, eraserR)
      liveEraseSegment(ax, ay, p.x, p.y, eraserR * 2)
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
    }
  }

  /** 记录一段局部擦除轨迹（同时供实时预览与松手提交过滤使用） */
  private recordPartialSegment(ax: number, ay: number, bx: number, by: number, eraserR: number) {
    const wPage = eraserR * 2
    this.hitSegs.push({ ax, ay, bx, by, w: wPage })
    let st = this.liveStrokes[this.liveStrokes.length - 1]
    if (!st || Math.abs(st.w - wPage) > Math.max(0.75, st.w * 0.08)) {
      const prevX = st && st.pts.length >= 2 ? st.pts[st.pts.length - 2] : ax
      const prevY = st && st.pts.length >= 2 ? st.pts[st.pts.length - 1] : ay
      st = { w: wPage, pts: [prevX, prevY, bx, by] }
      this.liveStrokes.push(st)
    } else {
      st.pts.push(bx, by)
    }
    // 非笔迹对象（便签/文字/图形等）局部模式整块删除，点击也立即收集命中
    if (this.gesture.length) this.collectNonDrawHits(ax, ay, bx, by, eraserR)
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

  private resolveOuterId(entry: GestureEntry): TLShapeId {
    if (entry.outerId !== undefined) return entry.outerId ?? entry.id
    let outerId: TLShapeId = entry.id
    try {
      const outer = this.editor.getOutermostSelectableShape(entry.shape) as { id: TLShapeId } | undefined
      if (outer && outer.id) outerId = outer.id
    } catch { outerId = entry.id }
    entry.outerId = outerId
    return outerId
  }

  private collectNonDrawHits(ax: number, ay: number, bx: number, by: number, eraserR: number) {
    const ed = this.editor
    let changed = false
    for (const entry of this.gesture) {
      if (entry.locked || entry.type === 'draw' || entry.type === 'dsh-erase') continue
      if (segAabbDistance(ax, ay, bx, by, entry.bounds) > eraserR + 2) continue
      const outerId = this.resolveOuterId(entry)
      if (!this.deleteIds.has(outerId)) { this.deleteIds.add(outerId); changed = true }
    }
    if (changed) {
      try { ed.setErasingShapes([...this.deleteIds].filter((id) => !!ed.getShape(id))) } catch {}
    }
  }

  private buildGestureCache(): GestureEntry[] {
    const ed = this.editor
    const entries: GestureEntry[] = []
    for (const shape of ed.getCurrentPageShapes()) {
      const bounds = ed.getShapePageBounds(shape.id)
      if (!bounds) continue
      const inkLocal = shape.type === 'draw' ? getShapeInkHalfWidth(shape) : 0
      entries.push({
        id: shape.id,
        shape,
        type: shape.type,
        locked: ed.isShapeOrAncestorLocked(shape),
        bounds: { minX: bounds.minX, minY: bounds.minY, maxX: bounds.maxX, maxY: bounds.maxY },
        inkLocal,
        inkPad: inkLocal * 1.5 + 3,
      })
    }
    return entries
  }

  private ensureTransform(entry: GestureEntry): boolean {
    if (entry.inv) return true
    const transform = this.editor.getShapePageTransform(entry.id)
    if (!transform) return false
    const det = Math.abs(transform.a * transform.d - transform.b * transform.c)
    entry.localScale = Math.sqrt(det) || 1
    entry.inv = transform.clone().invert()
    return true
  }

  private getGeom(entry: GestureEntry): GeometryLike | null {
    if (entry.geom !== undefined) return entry.geom
    try { entry.geom = this.editor.getShapeGeometry(entry.id) as unknown as GeometryLike } catch { entry.geom = null }
    return entry.geom
  }

  private applyWholeSegment(ax: number, ay: number, bx: number, by: number, eraserR: number) {
    const ed = this.editor
    let added = false
    for (const entry of this.gesture) {
      if (entry.locked) continue
      if (segAabbDistance(ax, ay, bx, by, entry.bounds) > eraserR + entry.inkPad + 2) continue
      if (!this.ensureTransform(entry)) continue
      const inv = entry.inv!
      const A = inv.applyToPoint({ x: ax, y: ay })
      const B = inv.applyToPoint({ x: bx, y: by })
      const localR = eraserR / Math.max(0.0001, entry.localScale!) + entry.inkLocal
      const geom = this.getGeom(entry)
      if (!geom) continue
      let hit = false
      try { hit = hitShapeInteriorOrEdge(geom, entry.type, A, B, localR) } catch { hit = false }
      if (!hit) continue
      const outerId = this.resolveOuterId(entry)
      if (!this.wholeIds.has(outerId)) { this.wholeIds.add(outerId); added = true }
    }
    if (added) {
      try { ed.setErasingShapes([...this.wholeIds].filter((id) => !!ed.getShape(id))) } catch {}
    }
  }

  private segmentHitsInk(seg: { ax: number; ay: number; bx: number; by: number; w: number }, entry: GestureEntry): boolean {
    const eraserR = seg.w / 2
    if (segAabbDistance(seg.ax, seg.ay, seg.bx, seg.by, entry.bounds) > eraserR + entry.inkPad + 2) return false
    if (!this.ensureTransform(entry)) return false
    const inv = entry.inv!
    const A = inv.applyToPoint({ x: seg.ax, y: seg.ay })
    const B = inv.applyToPoint({ x: seg.bx, y: seg.by })
    const localR = eraserR / Math.max(0.0001, entry.localScale!) + entry.inkLocal
    const geom = this.getGeom(entry)
    if (!geom) return false
    try { return hitPolylineDistance(geom, A, B, localR) } catch { return false }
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
      } else if (cancelled || !this.hitSegs.length) {
        liveEraseEnd(false)
        try { ed.setErasingShapes([]) } catch {}
        if (!cancelled && this.deleteIds.size) {
          const d = [...this.deleteIds].filter((id) => !!ed.getShape(id))
          if (d.length) ed.deleteShapes(d)
          ed.markHistoryStoppingPoint('partial erase end')
        } else if (cancelled) {
          ed.bailToMark(this.markId)
        }
      } else {
        try { ed.setErasingShapes([]) } catch {}
        // 1) 只用本手势包围盒附近的候选 draw 参与判定，先剔除纯空气段再做细分（消除全页 D×E×P 爆炸）
        const gb = this.gestureBounds
        const drawCandidates = this.gesture.filter((e) => {
          if (e.locked || e.type !== 'draw' || !ed.getShape(e.id)) return false
          if (!gb) return false
          const pad = this.maxEraserRadius + e.inkPad + 4
          return !(e.bounds.maxX < gb.minX - pad || e.bounds.minX > gb.maxX + pad || e.bounds.maxY < gb.minY - pad || e.bounds.minY > gb.maxY + pad)
        })
        // 目标快照（创建时的页面变换，供擦痕跟随目标移动）
        const dshTf: Record<string, number[]> = {}
        for (const entry of drawCandidates) {
          const tf = ed.getShapePageTransform(entry.id)
          if (tf) dshTf[entry.id] = [tf.a, tf.b, tf.c, tf.d, tf.e, tf.f]
        }

        // 预过滤：只留下靠近任一候选笔迹 AABB 的原始段，细分成小段后逐段判定命中了哪些候选笔迹
        const activeSegs: Array<{ ax: number; ay: number; bx: number; by: number; w: number; hitIds: Set<string> }> = []
        for (const seg of this.hitSegs) {
          let near = false
          for (const entry of drawCandidates) {
            if (segAabbDistance(seg.ax, seg.ay, seg.bx, seg.by, entry.bounds) <= seg.w / 2 + entry.inkPad + 2) { near = true; break }
          }
          if (!near) continue
          const dx = seg.bx - seg.ax, dy = seg.by - seg.ay
          const len = Math.hypot(dx, dy)
          const pieces = Math.max(1, Math.ceil(len / Math.max(3, seg.w * 0.25)))
          let prevX = seg.ax, prevY = seg.ay
          for (let k = 1; k <= pieces; k++) {
            const nx = seg.ax + (dx * k) / pieces
            const ny = seg.ay + (dy * k) / pieces
            const sub = { ax: prevX, ay: prevY, bx: nx, by: ny, w: seg.w }
            prevX = nx; prevY = ny
            const hitIds = new Set<string>()
            for (const entry of drawCandidates) {
              if (this.segmentHitsInk(sub, entry)) hitIds.add(String(entry.id))
            }
            activeSegs.push({ ...sub, hitIds })
          }
        }

        // 找出任何一段都没擦到墨的纯空气段全部丢弃（activeSegs 里 hitIds 为空即没碰到任何笔迹）
        const hitSegsOnly = activeSegs.filter((s) => s.hitIds.size > 0)

        // 判断完全擦光的原笔迹（合并历史适用擦痕 + 本手势全部轨迹，用平滑中心线，安全保守）
        const fullyArr: TLShapeId[] = []
        if (this.liveStrokes.length) {
          for (const entry of drawCandidates) {
            if (!hitSegsOnly.some((s) => s.hitIds.has(String(entry.id)))) continue
            const sh = ed.getShape(entry.id)
            if (!sh) continue
            const combined: EraseStroke[] = []
            for (const ap of applicableEraseShapesForDraw(ed, sh)) for (const st of ap.strokes) combined.push(st)
            for (const st of this.liveStrokes) combined.push(st)
            if (combined.length && isDrawFullyCoveredInPage(ed, sh, combined)) fullyArr.push(entry.id)
          }
        }
        const fullySet = new Set<string>(fullyArr.map(String))

        // 合并命中连续段为擦痕折线（跳过已全删的目标笔迹，只保留命中其它存活笔迹的部分）
        const eraseStrokes: EraseStroke[] = []
        const targetSet = new Set<string>()
        let cur: EraseStroke | null = null
        for (const sub of activeSegs) {
          let liveHit = false
          for (const id of sub.hitIds) {
            if (!fullySet.has(id)) { liveHit = true; targetSet.add(id) }
          }
          if (!liveHit) {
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
        if (cur && cur.pts.length >= 4) eraseStrokes.push(cur)

        const delIds = [...new Set<TLShapeId>([...this.deleteIds, ...fullyArr])].filter((id) => !!ed.getShape(id))

        // 先提交正式 store 变更，再结束实时瓦片打洞并局部失效瓦片（无两次全库清空、无闪帧）
        ed.run(() => {
          if (eraseStrokes.length && targetSet.size) {
            const seq = getNextSeq(ed)
            const meta = {
              dshSeq: seq,
              dshTargets: [...targetSet],
              dshTf,
            }
            const createdId = ed.createShape({
              type: 'dsh-erase',
              x: 0,
              y: 0,
              isLocked: true,
              props: makeEraseShapeProps(eraseStrokes),
              meta,
            } as never)
            registerShapeSeq(ed, String(createdId), seq)
          }
          if (delIds.length) ed.deleteShapes(delIds)
        })
        liveEraseEnd(true)
        ed.markHistoryStoppingPoint('partial erase end')
      }
    } catch (err) {
      console.warn('[partial-eraser] finish failed', err)
      try { liveEraseEnd(false) } catch {}
    }
    this.wholeIds.clear()
    this.deleteIds.clear()
    this.liveStrokes = []
    this.hitSegs = []
    this.gesture = []
    this.gestureBounds = null
    this.currentRadiusScreen = getEraserBaseRadius()
    currentScreenRadius = getEraserBaseRadius()
  }
}
