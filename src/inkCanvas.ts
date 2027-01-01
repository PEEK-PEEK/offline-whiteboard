// Canvas 瓦片墨迹渲染引擎（默认引擎；原生菜单可切换 SVG 矢量双模式）
//
// 核心不变量（改这里时务必保留）：
// 1. 本帧瓦片实际绘制的集合兜底：每张瓦片记录 tile.shapeIds；drawFrame 以「本帧瓦片里画了哪些 id」为准，
//    凡本帧没被瓦片画出的笔迹（正在写的、热矢量层、或刚改 isComplete 但异步 store.listen 尚未执行的）一律在矢量层补画。
//    绝不依赖异步 store.listen 与 rAF 的先后时序决定「画不画某笔」。
// 2. 热矢量层 hotSet 防抖：新完成笔段暂由矢量直绘（上限 HOT_VEC_CAP），buildTile 跳过 hotSet 成员；
//    热段出队或被 liveEraseBegin 收回瓦片时只精确失效其自身包围盒相交的瓦片并立即补齐位图。
// 3. band 画布整数瓦片网格对齐：同一 bucket 内 backing 像素与 CSS 尺寸恒定，瓦片 1:1 drawImage 直贴（不做二次插值），
//    矢量层共用同一变换矩阵——缩放不抖、拼接无白线。
// 4. 擦除按目标隔离：每条 draw 只被「作用于它的适用擦痕」擦除（在 scratch 里单独 destination-out 后合成），
//    绝不整张共享瓦片统一打洞穿透下层其它笔迹。
import { atom, getDefaultColorTheme, rng, type Editor, type TLShape, type TLShapeId } from 'tldraw'
// @ts-ignore tldraw internal ESM build (与 DrawShapeUtil 同源模块)
import { getDrawShapeStrokeDashArray, getFreehandOptions, getPointsFromSegments } from '../node_modules/tldraw/dist-esm/lib/shapes/draw/getPath.mjs'
// @ts-ignore
import { svgInk } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/freehand/svgInk.mjs'
// @ts-ignore
import { getSvgPathFromStrokePoints } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/freehand/svg.mjs'
// @ts-ignore
import { getStrokePoints } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/freehand/getStrokePoints.mjs'
// @ts-ignore
import { STROKE_SIZES } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/default-shape-constants.mjs'
import { boundsOfEraseStrokes, eraseMasksForDrawShape, getEraseStrokes, isEraseShape, type EraseStroke } from './eraseShape'
import { unionBounds, type Aabb } from './geometry'

type RenderModeInternal = 'canvas' | 'svg'
const RENDER_MODE_KEY = 'dsh-render-mode-v1'
export type RenderMode = RenderModeInternal

// 通知 tldraw 渲染层（经 patch-tldraw 的 DefaultCanvas/Editor 补丁）：当前是否由 Canvas 瓦片引擎接管 draw 形状。
// 为 true 时 tldraw 的 DOM 渲染列表跳过笔迹形状——不创建它们的 .tl-shape 包装层与逐形状 Reactor，
// 大幅降低大板平移/缩放/落笔时在 tldraw 渲染层上的遍历、culling 与 React 更新开销；SVG 模式 atom=false，
// 笔迹 DOM 立即恢复（导出/协同/AI/选择框等仍基于 store 与独立 overlay，不受影响）。
const canvasInkActiveAtom = atom('dsh canvas ink active', false)
;(globalThis as Record<string, unknown>).__dshCanvasModeAtom = canvasInkActiveAtom
;(globalThis as Record<string, unknown>).__dshIsCanvasInkShape = (shape: TLShape) => isCanvasInkSupported(shape)

export function getRenderMode(): RenderMode {
  try { return localStorage.getItem(RENDER_MODE_KEY) === 'svg' ? 'svg' : 'canvas' } catch { return 'canvas' }
}
export function isInkCanvasEnabled(): boolean { return getRenderMode() === 'canvas' }
export function setRenderMode(mode: RenderMode): void {
  try { localStorage.setItem(RENDER_MODE_KEY, mode === 'svg' ? 'svg' : 'canvas') } catch {}
  syncCanvasModeAtom()
  try { window.dispatchEvent(new CustomEvent('dsh-ink-canvas-change', { detail: { enabled: mode === 'canvas' } })) } catch {}
}
export function setInkCanvasEnabled(v: boolean): void { setRenderMode(v ? 'canvas' : 'svg') }

type MaskStroke = { w: number; pts: number[] }
const EMPTY_MASKS: MaskStroke[] = []
const maskArrCache = new WeakMap<object, MaskStroke[]>()

/** 迁移完成前极短暂使用的旧 meta.dshMasks 本地遮罩 */
function getLegacyMasksOf(shape: TLShape): MaskStroke[] {
  const meta = shape.meta as Record<string, unknown> | undefined
  if (!meta || typeof meta !== 'object') return EMPTY_MASKS
  const cached = maskArrCache.get(meta)
  if (cached) return cached
  const arr = meta.dshMasks
  if (!Array.isArray(arr)) { maskArrCache.set(meta, EMPTY_MASKS); return EMPTY_MASKS }
  const out: MaskStroke[] = []
  for (const m of arr) {
    if (!m || typeof m !== 'object') continue
    const w = (m as { w?: unknown }).w
    const pts = (m as { pts?: unknown }).pts
    if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) continue
    if (!Array.isArray(pts) || pts.length < 4 || pts.length % 2 !== 0) continue
    if (pts.every((v) => typeof v === 'number' && Number.isFinite(v))) out.push({ w, pts: pts as number[] })
  }
  maskArrCache.set(meta, out)
  return out
}

type InkPaths = {
  ink: Path2D
  inkMode: 'fill' | 'stroke'
  fill?: Path2D
  fillColor?: string
  inkColor: string
  strokeWidth: number
  lineDash: number[] | null
  isFilledDot: boolean
}

const pathCache = new WeakMap<object, Map<string, InkPaths>>()
let pathHits = 0
let pathMisses = 0

function parseDash(dash: string | undefined): number[] | null {
  if (!dash || dash === 'none') return null
  const nums = dash.split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n) && n >= 0)
  return nums.length ? nums : null
}

function getDot(point: { x: number; y: number }, sw: number): string {
  const r = (sw + 1) * 0.5
  return `M ${point.x} ${point.y} m -${r}, 0 a ${r},${r} 0 1,0 ${r * 2},0 a ${r},${r} 0 1,0 -${r * 2},0`
}

type ThemeColor = ReturnType<typeof getDefaultColorTheme>[keyof ReturnType<typeof getDefaultColorTheme>]
function themeColorPart(c: ThemeColor | string | undefined, key: 'solid' | 'semi' | 'fill', fallback: string): string {
  if (c && typeof c === 'object' && key in (c as unknown as Record<string, unknown>)) return String((c as unknown as Record<string, unknown>)[key])
  return fallback
}

/** 构建与 DrawShapeSvg 等价的 Path2D（按 props 引用 + zoom/dark 状态缓存） */
function getInkPaths(shape: TLShape, _zoomLevel: number, dark: boolean): InkPaths | null {
  const props = shape.props as unknown as {
    segments?: { type: string; points: { x: number; y: number; z?: number }[] }[]
    color?: string
    fill?: string
    dash?: string
    size?: string
    scale?: number
    isPen?: boolean
    isComplete?: boolean
    isClosed?: boolean
  }
  if (!props?.segments?.length) return null
  if (props.fill === 'pattern') return null
  const allPoints = getPointsFromSegments(props.segments)
  if (!allPoints.length) return null
  const showAsComplete = props.isComplete || props.segments[props.segments.length - 1]?.type === 'straight'
  let sw = ((STROKE_SIZES[props.size || 'm'] ?? 3.5) + 1) * (props.scale || 1)
  // 路径变体不再随缩放切换（原 tldraw 在 zoom<0.5 / <0.2 及 1.5/sw 阈值处切换 forceSolid 与 dotAdjustment）：
  // 那会让每次缩放跨阈值时整批笔迹重建 Path2D（实测一次 400~1100 个 miss，单帧 20~108ms）。
  // 这里始终使用完整自由笔迹路径，缓存只随 dark / 完成态 / 笔宽变化，缩放换档只重建栅格瓦片、不再重建路径。
  const forceSolid = false
  const dotAdjustment = 0.1
  if (!forceSolid && !props.isPen && props.dash === 'draw' && allPoints.length === 1) {
    sw += rng(shape.id)() * (sw / 6)
  }
  const zoomKey = (dark ? 4 : 0) | (showAsComplete ? 8 : 0)
  const propKey = String(zoomKey) + ':' + String(sw)
  let propMap = pathCache.get(props as unknown as object)
  if (!propMap) { propMap = new Map(); pathCache.set(props as unknown as object, propMap) }
  const cached = propMap.get(propKey)
  if (cached) { pathHits++; return cached }
  pathMisses++

  const theme = getDefaultColorTheme({ isDarkMode: dark })
  const colorKey = (props.color || 'black') as keyof typeof theme
  const themeCol = theme[colorKey]
  const inkColor = themeColorPart(themeCol, 'solid', '#000')
  const options = getFreehandOptions(props, sw, showAsComplete, forceSolid)
  let result: InkPaths

  if (!forceSolid && props.dash === 'draw') {
    const ink = new Path2D(svgInk(allPoints, options))
    let fill: Path2D | undefined
    let fillColor: string | undefined
    if (props.isClosed && props.fill && props.fill !== 'none' && allPoints.length > 1) {
      fill = new Path2D(getSvgPathFromStrokePoints(getStrokePoints(allPoints, options), props.isClosed))
      fillColor = fillStyleFor(props.fill, themeCol)
    }
    result = { ink, inkMode: 'fill', fill, fillColor, inkColor, strokeWidth: sw, lineDash: null, isFilledDot: false }
  } else {
    const strokePoints = getStrokePoints(allPoints, options)
    const isDot = strokePoints.length < 2
    const d = isDot ? getDot(allPoints[0], 0) : getSvgPathFromStrokePoints(strokePoints, props.isClosed)
    const path = new Path2D(d)
    const fillKind = isDot || props.isClosed ? props.fill || 'none' : 'none'
    const fillColor = fillKind === 'none' ? undefined : fillStyleFor(fillKind, themeCol)
    const dashStr = isDot ? 'none' : getDrawShapeStrokeDashArray(shape, sw, dotAdjustment)
    result = {
      ink: path,
      inkMode: isDot ? 'fill' : 'stroke',
      fill: fillColor ? path : undefined,
      fillColor,
      inkColor,
      strokeWidth: sw,
      lineDash: parseDash(dashStr),
      isFilledDot: isDot,
    }
  }
  propMap.set(propKey, result)
  return result
}

function fillStyleFor(fill: string, themeCol: ThemeColor | string | undefined): string {
  if (fill === 'solid') return themeColorPart(themeCol, 'semi', '#000')
  if (fill === 'semi') return themeColorPart(themeCol, 'solid', '#000')
  if (fill === 'fill') return themeColorPart(themeCol, 'fill', '#000')
  return themeColorPart(themeCol, 'semi', '#000')
}

function paintPaths(ctx: CanvasRenderingContext2D, p: InkPaths, alpha: number, erasing: boolean): void {
  ctx.globalAlpha = alpha
  if (p.fill && p.fillColor) {
    ctx.fillStyle = erasing ? '#8b8b8b' : p.fillColor
    ctx.fill(p.fill)
  }
  if (p.isFilledDot || p.inkMode === 'fill') {
    ctx.fillStyle = erasing ? '#8b8b8b' : p.inkColor
    ctx.fill(p.ink)
    ctx.globalAlpha = 1
    return
  }
  ctx.strokeStyle = erasing ? '#8b8b8b' : p.inkColor
  ctx.lineWidth = p.strokeWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.setLineDash(p.lineDash || [])
  ctx.stroke(p.ink)
  ctx.setLineDash([])
  ctx.globalAlpha = 1
}

/** 白名单：不支持的形状/填充回退给 DOM 渲染 */
export function isCanvasInkSupported(shape: TLShape): boolean {
  if (shape.type !== 'draw') return false
  const p = shape.props as unknown as { fill?: string; dash?: string; segments?: unknown }
  if (!p || !p.segments) return false
  if (p.fill === 'pattern') return false
  if (p.dash && !['draw', 'solid', 'dashed', 'dotted'].includes(p.dash)) return false
  return true
}

export function isCanvasShapeHidden(shape: TLShape): boolean {
  return mounted && isInkCanvasEnabled() && isCanvasInkSupported(shape)
}
export function isInkCanvasActive(): boolean { return mounted }

/* ================= 瓦片引擎 ================= */

const TILE_PX = 768
const MAX_TILE_BYTES = 128 * 1024 * 1024
const GRID_CELL = 512
const BUCKETS = [0.125, 0.177, 0.25, 0.354, 0.5, 0.707, 1, 1.414, 2, 2.5, 3, 4]
const TILE_PAD = 12

function pickBucket(zoom: number, dpr: number): number {
  const want = Math.max(0.01, zoom * dpr)
  for (const b of BUCKETS) if (b >= want - 1e-6) return b
  return BUCKETS[BUCKETS.length - 1]
}

type Tile = {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  shapeIds: Set<string>
  shapeProps: Map<string, object>
  key: string
  bandKey: string
  tx: number
  ty: number
  tilePage: number
  bucket: number
  lastUsed: number
  bytes: number
  version: number
}

type Bounds = Aabb
type BandGroup = { key: string; shapes: TLShape[]; afterId: TLShapeId | null; beforeId: TLShapeId | null }
type BandGrid = { cells: Map<string, TLShape[]>; oversized: TLShape[]; sourceRefs: TLShape[] }

type Stats = {
  enabled: boolean
  frames: number
  dirtyRedraws: number
  avgRenderMs: number
  p95RenderMs: number
  lastRenderMs: number
  pathCacheHits: number
  pathCacheMisses: number
  bitmapCacheHits: number
  bitmapCacheMisses: number
  bitmapBytes: number
  bands: number
  drawnShapes: number
  culledShapes: number
  skippedFallback: number
  tileHits: number
  tileBuilds: number
  tiles: number
}

const stats: Stats = {
  enabled: true, frames: 0, dirtyRedraws: 0, avgRenderMs: 0, p95RenderMs: 0, lastRenderMs: 0,
  pathCacheHits: 0, pathCacheMisses: 0, bitmapCacheHits: 0, bitmapCacheMisses: 0,
  bitmapBytes: 0, bands: 0, drawnShapes: 0, culledShapes: 0, skippedFallback: 0,
  tileHits: 0, tileBuilds: 0, tiles: 0,
}

function resetStats() {
  stats.frames = 0; stats.dirtyRedraws = 0; stats.avgRenderMs = 0; stats.p95RenderMs = 0
  stats.lastRenderMs = 0; pathHits = 0; pathMisses = 0
  stats.bitmapCacheHits = 0; stats.bitmapCacheMisses = 0
  stats.drawnShapes = 0; stats.culledShapes = 0; stats.skippedFallback = 0
  stats.tileHits = 0; stats.tileBuilds = 0
}

let mounted = false
let active: InkEngine | null = null

/** 同步通知 tldraw 渲染层是否隐藏笔迹 DOM 包装层（仅在引擎已挂载且 Canvas 启用时） */
function syncCanvasModeAtom(): void {
  try { canvasInkActiveAtom.set(mounted && isInkCanvasEnabled()) } catch {}
}

export function getInkCanvasStats(): Stats {
  return { ...stats, pathCacheHits: pathHits, pathCacheMisses: pathMisses, tiles: active ? active.tileCount() : 0, bitmapBytes: active ? active.tileByteCount() : 0 }
}

export function liveEraseBegin(): void { if (isInkCanvasEnabled()) active?.liveEraseBegin() }
export function liveEraseSegment(ax: number, ay: number, bx: number, by: number, widthPage: number): void { if (isInkCanvasEnabled()) active?.liveEraseSegment(ax, ay, bx, by, widthPage) }
export function liveEraseEnd(commit: boolean): void { active?.liveEraseEnd(commit) }
export function clearInkTiles(): void { active?.clearTiles() }

class InkEngine {
  private editor: Editor
  private container: HTMLElement
  private tiles = new Map<string, Tile>()
  private tileBytes = 0
  private scratch: HTMLCanvasElement
  private scratchCtx: CanvasRenderingContext2D | null
  private boundsCache = new Map<string, Bounds | null>()
  private bucket = 1
  private dark = false
  private tilePage = TILE_PX / 1

  private liveActive = false
  private liveStrokes: EraseStroke[] = []
  private liveBounds: Bounds | null = null
  private visibleKeys = new Set<string>()
  private bandGrids = new Map<string, BandGrid>()
  private bandInfoSource: TLShape[] | null = null
  private bandInfoRefs: TLShape[] = []
  private bandNonInkInfo = new Map<TLShape, { bounds: Bounds | null; overlap: boolean }>()
  private lastBandsVp: Bounds | null = null
  private lastBandsResult: BandGroup[] = []
  private bandInfoVersion = 0
  private lastBandsInfoVersion = -1
  private zCache = new Map<string, number>()
  private zDirty = true

  private hotVecIds: string[] = []
  private hotSet = new Set<string>()
  private readonly HOT_VEC_CAP = 40

  private rafId = 0
  private dirty = true
  private bandCanvases: HTMLCanvasElement[] = []
  private renderTimes: number[] = []
  private tileSeq = 0
  // 每个 band 上一次实际绘制时的布局签名 + 瓦片版本序列：纯平移/缩放且瓦片与 band 布局未变时跳过整幅清屏/重贴
  private bandDrawn = new Map<string, { sig: string; versions: number[]; drawn: number; culled: number }>()
  // 换缩放档过渡：旧桶瓦片保留作兜底（按新桶布局缩放绘制），新桶瓦片分帧构建，全部可见瓦片就绪后再切到新瓦片
  private retiredBucket = 0
  // 缩放进行中延迟换档：记录上次实际绘制时的缩放/DPR 与最近一次缩放变化时刻，手势停稳后再提交换档
  private lastDrawZoom = 1
  private lastDrawDpr = 1
  private lastZoomChangeAt = 0
  private bucketCheckTimer: ReturnType<typeof setTimeout> | null = null
  // 换档重建中：旧画布保持显示不重绘，新档瓦片后台按预算构建，就绪后一帧切换
  private rebuildPending = false
  // 缩放预算构建期间使用的「带擦除遮罩的笔迹 id」集合（null 表示需要逐笔询问 eraseMasksForDrawShape，例如旧式无目标擦痕）
  private currentMaskedIds: Set<string> | null = null
  // 预算构建仍有未完成瓦片时保持预算模式（即使相机早已停下），避免剩余瓦片突然同步建满产生尖峰
  private pendingBuildActive = false
  // 视口（页面坐标）上次绘制值：用于识别平移等相机变化，平移期也启用瓦片预算
  private lastViewMinX = NaN
  private lastViewMinY = NaN
  private lastViewMaxX = NaN
  private lastViewMaxY = NaN
  private lastCameraChangeAt = 0

  constructor(editor: Editor) {
    this.editor = editor
    this.container = editor.getContainer()
    this.scratch = document.createElement('canvas')
    this.scratch.width = TILE_PX
    this.scratch.height = TILE_PX
    this.scratchCtx = this.scratch.getContext('2d')
  }

  tileCount() { return this.tiles.size }
  tileByteCount() { return this.tileBytes }

  clearTiles() {
    // 注意：boundsCache 是页面坐标几何（与缩放/深浅色/视口无关），切换 scale bucket 或 resize 时保留它，
    // 否则 3000 笔大板每次跨档位缩放都要重算全部 shape 包围盒（实测是缩放峰值 ~200ms 的主要来源之一）。
    this.tiles.clear()
    this.tileBytes = 0
    this.bandDrawn.clear()
    this.retiredBucket = 0
    this.rebuildPending = false
    this.pendingBuildActive = false
    stats.tileHits = 0; stats.tileBuilds = 0
  }

  /** 整批丢弃瓦片缓存（保留 boundsCache/stats）；用于大量形状同时变换后的批量失效 */
  private dropAllTilesOnly() {
    this.tiles.clear()
    this.tileBytes = 0
    this.visibleKeys.clear()
    this.bandDrawn.clear()
    this.retiredBucket = 0
    this.rebuildPending = false
    this.pendingBuildActive = false
  }

  private getBounds(id: string): Bounds | null {
    if (this.boundsCache.has(id)) return this.boundsCache.get(id) ?? null
    const b = this.editor.getShapePageBounds(id as TLShapeId)
    const out = b ? { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY } : null
    this.boundsCache.set(id, out)
    return out
  }

  /**
   * 重建 band 边界判定所需的空间信息（仅在页内形状集合/记录变化时执行，纯平移/缩放不重建）：
   * - 墨迹形状（瓦片可绘制的 draw）包围盒建粗网格；
   * - 非墨迹形状（便签/文字/图片/图形等 DOM 形状）预先判断是否与任意墨迹空间重叠。
   */
  private rebuildBandBoundaryInfo(all: TLShape[]) {
    this.bandInfoSource = all
    this.bandInfoVersion++
    this.bandNonInkInfo.clear()
    this.bandInfoRefs = []
    const cells = new Map<string, Bounds[]>()
    const oversized: Bounds[] = []
    const inkBounds: Bounds[] = []
    const nonInk: TLShape[] = []
    const refs: TLShape[] = []
    const PAD = 8
    for (const s of all) {
      if (isEraseShape(s)) continue
      const inkSupported = isCanvasInkSupported(s)
      // 未完成笔画（正在书写、每帧 props 都变）不参与边界信息签名；其位置变化不需要重建非墨迹重叠判定。
      // 完成后（isComplete 变 true / 不再是未完成）记录引用序列会变化，下一帧立即重建并参与边界判定与遮挡检查。
      const incomplete = inkSupported && (s.props as { isComplete?: boolean } | undefined)?.isComplete === false
      if (!incomplete) refs.push(s)
      if (inkSupported) {
        const bd = this.getBounds(s.id)
        if (!bd) continue
        const eb = { minX: bd.minX - PAD, minY: bd.minY - PAD, maxX: bd.maxX + PAD, maxY: bd.maxY + PAD }
        inkBounds.push(eb)
        const cx0 = Math.floor(eb.minX / GRID_CELL), cy0 = Math.floor(eb.minY / GRID_CELL)
        const cx1 = Math.floor(eb.maxX / GRID_CELL), cy1 = Math.floor(eb.maxY / GRID_CELL)
        if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 64) { oversized.push(eb); continue }
        for (let cy = cy0; cy <= cy1; cy++) {
          for (let cx = cx0; cx <= cx1; cx++) {
            const k = cx + ',' + cy
            let arr = cells.get(k)
            if (!arr) { arr = []; cells.set(k, arr) }
            arr.push(eb)
          }
        }
      } else {
        nonInk.push(s)
      }
    }
    if (nonInk.length) {
      const hit = (a: Bounds, b: Bounds) => !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY)
      for (const s of nonInk) {
        const bd = this.getBounds(s.id)
        if (!bd) { this.bandNonInkInfo.set(s, { bounds: null, overlap: true }); continue }
        const eb = { minX: bd.minX - PAD, minY: bd.minY - PAD, maxX: bd.maxX + PAD, maxY: bd.maxY + PAD }
        let overlaps = false
        if (inkBounds.length) {
          const cx0 = Math.floor(eb.minX / GRID_CELL), cy0 = Math.floor(eb.minY / GRID_CELL)
          const cx1 = Math.floor(eb.maxX / GRID_CELL), cy1 = Math.floor(eb.maxY / GRID_CELL)
          if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 64) {
            // 大对象（超长箭头等）：直接扫全部墨迹包围盒
            for (const ib of inkBounds) { if (hit(ib, eb)) { overlaps = true; break } }
          } else {
            outer: for (let cy = cy0; cy <= cy1; cy++) {
              for (let cx = cx0; cx <= cx1; cx++) {
                const arr = cells.get(cx + ',' + cy)
                if (!arr) continue
                for (const ib of arr) { if (hit(ib, eb)) { overlaps = true; break outer } }
              }
            }
            if (!overlaps) {
              for (const ib of oversized) { if (hit(ib, eb)) { overlaps = true; break } }
            }
          }
        }
        this.bandNonInkInfo.set(s, { bounds: bd, overlap: overlaps })
      }
    }
    this.bandInfoRefs = refs
  }

  /** 记录引用序列是否与上次重建边界信息时一致（未完成笔画被跳过，不触发重建） */
  private bandInfoRefsMatch(all: TLShape[]): boolean {
    const refs = this.bandInfoRefs
    let idx = 0
    for (let i = 0; i < all.length; i++) {
      const s = all[i]
      if (isEraseShape(s)) continue
      if (isCanvasInkSupported(s) && (s.props as { isComplete?: boolean } | undefined)?.isComplete === false) continue
      if (idx >= refs.length || refs[idx] !== s) return false
      idx++
    }
    return idx === refs.length
  }

  /**
   * 计算本帧的 z 顺序 band：
   * 只有「当前视口附近且与墨迹空间重叠」的非墨迹形状才需要切分 band。
   * 不与任何墨迹重叠的便签/文字/图片（视觉上与墨迹互不遮挡）以及视口外的 DOM 形状直接忽略，
   * 避免几十上百个便签把墨迹切成一堆整屏 canvas（现实大板的头号卡顿源）。
   * 一旦便签被拖到墨迹上方/下方产生重叠，形状记录变化 → 本函数立即重新切分，z 顺序依然精确。
   */
  private getPageShapesInBandOrder(): TLShape[] {
    const ed = this.editor
    const shapes = ed.getCurrentPageShapes()
    if (shapes.length < 2) return shapes
    const pageId = ed.getCurrentPageId()
    let flat = true
    for (let i = 0; i < shapes.length; i++) {
      if (shapes[i].parentId !== pageId) { flat = false; break }
    }
    if (flat) {
      // 扁平页：IndexKey 是可直接字符串比较的 fractional index，等价于 tldraw sortByIndex；
      // 避免 getCurrentPageShapesSorted() 逐形状 getShape + 递归构造（2400 笔大板每帧省 ~1ms）。
      shapes.sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0))
      return shapes
    }
    return ed.getCurrentPageShapesSorted()
  }

  private computeBands(vpB: Bounds): BandGroup[] {
    const all = this.getPageShapesInBandOrder()
    if (all !== this.bandInfoSource) {
      if (!this.bandInfoRefsMatch(all)) this.rebuildBandBoundaryInfo(all)
      else this.bandInfoSource = all
    }
    // 正在书写的未完成笔迹不进入边界信息签名（props 每帧都变），但它的实时包围盒必须参与
    // 非墨迹重叠判断：否则在空白便签/图形上落笔期间 band 不会围绕该形状切分，笔迹 z 低于 DOM 形状，
    // 整段书写过程都会被便签/矩形遮住，直到抬笔才突然出现。
    let dynInk: Bounds[] | null = null
    for (let i = 0; i < all.length; i++) {
      const s = all[i]
      if (!isCanvasInkSupported(s)) continue
      if ((s.props as { isComplete?: boolean } | undefined)?.isComplete !== false) continue
      const bd = this.getBounds(s.id)
      if (!bd) continue
      if (!dynInk) dynInk = []
      dynInk.push({ minX: bd.minX - 8, minY: bd.minY - 8, maxX: bd.maxX + 8, maxY: bd.maxY + 8 })
    }
    const lv = this.lastBandsVp
    if (!dynInk && this.lastBandsInfoVersion === this.bandInfoVersion && lv &&
      lv.minX === vpB.minX && lv.minY === vpB.minY && lv.maxX === vpB.maxX && lv.maxY === vpB.maxY) {
      return this.lastBandsResult
    }
    const hitDyn = (a: Bounds, b: Bounds) => !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY)
    const MARGIN = 64
    const vx0 = vpB.minX - MARGIN, vy0 = vpB.minY - MARGIN, vx1 = vpB.maxX + MARGIN, vy1 = vpB.maxY + MARGIN
    const bands: BandGroup[] = []
    let cur: TLShape[] = []
    let prevKept: TLShapeId | null = null
    for (let i = 0; i < all.length; i++) {
      const s = all[i]
      if (isEraseShape(s)) continue // 擦痕不单独分层（按目标挖洞）
      if (isCanvasInkSupported(s)) { cur.push(s); continue }
      const info = this.bandNonInkInfo.get(s)
      const bd = info ? info.bounds : undefined
      const overlap = info ? info.overlap : true // 兜底：信息缺失时保守当作边界
      const visibleNear = bd ? !(bd.maxX < vx0 || bd.minX > vx1 || bd.maxY < vy0 || bd.minY > vy1) : true
      const dynOverlap = !!dynInk && !!bd && !overlap && dynInk.some((ib) => hitDyn(ib, bd))
      const keep = (overlap || dynOverlap) && visibleNear
      if (keep) {
        if (cur.length) {
          const key = (prevKept || 'start') + '>' + s.id
          bands.push({ key, shapes: cur, afterId: prevKept, beforeId: s.id })
          cur = []
        }
        prevKept = s.id
      }
    }
    if (cur.length) bands.push({ key: (prevKept || 'start') + '>end', shapes: cur, afterId: prevKept, beforeId: null })
    this.lastBandsVp = { minX: vpB.minX, minY: vpB.minY, maxX: vpB.maxX, maxY: vpB.maxY }
    this.lastBandsResult = bands
    this.lastBandsInfoVersion = this.bandInfoVersion
    return bands
  }

  private tileKey(bandKey: string, tx: number, ty: number, bucket: number): string {
    return bandKey + '|' + tx + ',' + ty + '|' + bucket
  }

  private invalidateTilesInBounds(b: Bounds | null) {
    if (!b) { this.clearTiles(); return }
    const x0 = b.minX, y0 = b.minY, x1 = b.maxX, y1 = b.maxY
    for (const [key, t] of this.tiles) {
      const px0 = t.tx * t.tilePage, py0 = t.ty * t.tilePage
      const px1 = px0 + t.tilePage, py1 = py0 + t.tilePage
      if (px1 >= x0 && px0 <= x1 && py1 >= y0 && py0 <= y1) {
        this.tileBytes -= t.bytes
        this.tiles.delete(key)
      }
    }
  }

  private evictIfNeeded() {
    if (this.tileBytes <= MAX_TILE_BYTES) return
    // 只淘汰当前帧不可见的旧瓦片；若可见瓦片总量本身就超过上限，宁可短暂超出也绝不在帧内把
    // 刚画好的可见瓦片丢掉再重建（那会形成每帧全量重建 + 疯狂分配 canvas 的 4fps 死循环）。
    while (this.tileBytes > MAX_TILE_BYTES && this.tiles.size > 0) {
      let victimKey: string | null = null
      let victim: Tile | null = null
      for (const [key, t] of this.tiles) {
        if (this.visibleKeys.has(key)) continue
        if (!victim || t.lastUsed < victim.lastUsed) { victim = t; victimKey = key }
      }
      if (!victim || !victimKey) break
      this.tileBytes -= victim.bytes
      this.tiles.delete(victimKey)
    }
  }

  /** 该笔迹在本帧是否只由矢量层绘制（未完成 / hot 热层） */
  private isVectorOnlyShape(shape: TLShape, vectorOnly: Set<string>): boolean {
    if (vectorOnly.has(shape.id)) return true
    const p = shape.props as unknown as { isComplete?: boolean } | undefined
    return p?.isComplete === false
  }

  /**
   * 构建/复用某 band 的空间网格。
   * 正确性铁律：不能依赖异步 store.listen / handleDiff 的时序（长笔自动分段那一帧可能先于监听回调到达，
   * 会让「刚完成的笔迹」既不在旧网格瓦片、又不在 hotSet 矢量层而整帧消失）。这里每帧同步比对
   * band.shapes 中可烘焙笔迹的记录引用序列（TL 记录不可变，任何 props/位置/完成状态变化都是新对象），
   * 一有变化当帧立即重建，既保住 O(1) 瓦片查询又绝不出现空窗帧。
   */
  private ensureBandGrid(band: BandGroup, vectorOnly: Set<string>): BandGrid {
    const existing = this.bandGrids.get(band.key)
    if (existing) {
      let idx = 0
      let same = true
      for (const s of band.shapes) {
        if (this.isVectorOnlyShape(s, vectorOnly)) continue
        if (idx >= existing.sourceRefs.length || existing.sourceRefs[idx] !== s) { same = false; break }
        idx++
      }
      if (same && idx === existing.sourceRefs.length) return existing
    }
    const cells = new Map<string, TLShape[]>()
    const oversized: TLShape[] = []
    const sourceRefs: TLShape[] = []
    for (const shape of band.shapes) {
      if (this.isVectorOnlyShape(shape, vectorOnly)) continue
      const bd = this.getBounds(shape.id)
      if (!bd) continue
      sourceRefs.push(shape)
      const x0 = bd.minX - TILE_PAD, y0 = bd.minY - TILE_PAD, x1 = bd.maxX + TILE_PAD, y1 = bd.maxY + TILE_PAD
      const cx0 = Math.floor(x0 / GRID_CELL), cy0 = Math.floor(y0 / GRID_CELL)
      const cx1 = Math.floor(x1 / GRID_CELL), cy1 = Math.floor(y1 / GRID_CELL)
      if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 64) { oversized.push(shape); continue }
      for (let cy = cy0; cy <= cy1; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const k = cx + ',' + cy
          let arr = cells.get(k)
          if (!arr) { arr = []; cells.set(k, arr) }
          arr.push(shape)
        }
      }
    }
    const g: BandGrid = { cells, oversized, sourceRefs }
    this.bandGrids.set(band.key, g)
    return g
  }

  /** 只返回可能与该瓦片相交的烘焙笔迹候选（网格已排除本帧矢量层笔迹） */
  private queryBandGrid(g: BandGrid, x0: number, y0: number, x1: number, y1: number): TLShape[] {
    const out: TLShape[] = []
    if (!g.cells.size && !g.oversized.length) return out
    const seen = new Set<TLShape>()
    const cx0 = Math.floor(x0 / GRID_CELL), cy0 = Math.floor(y0 / GRID_CELL)
    const cx1 = Math.floor(x1 / GRID_CELL), cy1 = Math.floor(y1 / GRID_CELL)
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const arr = g.cells.get(cx + ',' + cy)
        if (!arr) continue
        for (const sh of arr) {
          if (!seen.has(sh)) { seen.add(sh); out.push(sh) }
        }
      }
    }
    for (const sh of g.oversized) {
      if (!seen.has(sh)) { seen.add(sh); out.push(sh) }
    }
    return out
  }

  /** 绘制一条带擦除遮罩的笔迹到 scratch 再合成（只擦自身，不穿透其它笔迹）；无遮罩直接画到目标 ctx */
  private drawShapeWithOptionalMasks(ctx: CanvasRenderingContext2D, shape: TLShape, zoom: number, dark: boolean, tileX0: number, tileY0: number, bucket: number) {
    const paths = getInkPaths(shape, zoom, dark)
    if (!paths) return
    const m = this.editor.getShapePageTransform(shape.id)
    if (!m) return
    const alpha = typeof (shape as unknown as { opacity?: number }).opacity === 'number'
      ? (shape as unknown as { opacity: number }).opacity
      : 1

    const legacy = getLegacyMasksOf(shape)
    const pageMasksLocal = legacy.length ? [] : eraseMasksForDrawShape(this.editor, shape)
    const masks = legacy.length ? legacy : pageMasksLocal
    if (!masks.length) {
      ctx.setTransform(bucket * m.a, bucket * m.b, bucket * m.c, bucket * m.d, (m.e - tileX0) * bucket, (m.f - tileY0) * bucket)
      paintPaths(ctx, paths, alpha, false)
      return
    }
    if (!this.scratchCtx) return
    const sc = this.scratchCtx
    sc.setTransform(1, 0, 0, 1, 0, 0)
    sc.globalCompositeOperation = 'source-over'
    sc.globalAlpha = 1
    sc.clearRect(0, 0, TILE_PX, TILE_PX)
    sc.setTransform(bucket * m.a, bucket * m.b, bucket * m.c, bucket * m.d, (m.e - tileX0) * bucket, (m.f - tileY0) * bucket)
    paintPaths(sc, paths, alpha, false)
    sc.globalCompositeOperation = 'destination-out'
    sc.strokeStyle = '#000'
    sc.lineCap = 'round'
    sc.lineJoin = 'round'
    for (const mm of masks) {
      sc.lineWidth = mm.w
      sc.beginPath()
      sc.moveTo(mm.pts[0], mm.pts[1])
      for (let i = 2; i + 1 < mm.pts.length; i += 2) sc.lineTo(mm.pts[i], mm.pts[i + 1])
      sc.stroke()
    }
    sc.globalCompositeOperation = 'source-over'
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = 1
    ctx.drawImage(this.scratch, 0, 0)
    ctx.restore()
  }

  private drawShapeIntoTile(t: Tile, shape: TLShape, zoom: number, dark: boolean) {
    const x0 = t.tx * t.tilePage, y0 = t.ty * t.tilePage
    this.drawShapeWithOptionalMasks(t.ctx, shape, zoom, dark, x0, y0, t.bucket)
  }

  private applyLiveStrokesToCtx(ctx: CanvasRenderingContext2D, x0: number, y0: number, bt: number) {
    ctx.setTransform(bt, 0, 0, bt, -x0 * bt, -y0 * bt)
    ctx.globalCompositeOperation = 'destination-out'
    ctx.strokeStyle = '#000'
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.globalAlpha = 1
    for (const st of this.liveStrokes) {
      if (st.pts.length < 4) continue
      ctx.lineWidth = st.w
      ctx.beginPath()
      ctx.moveTo(st.pts[0], st.pts[1])
      for (let i = 2; i + 1 < st.pts.length; i += 2) ctx.lineTo(st.pts[i], st.pts[i + 1])
      ctx.stroke()
    }
    ctx.globalCompositeOperation = 'source-over'
    ctx.setTransform(1, 0, 0, 1, 0, 0)
  }

  private drawShapeVectorOnBand(ctx: CanvasRenderingContext2D, shape: TLShape, zoom: number, dark: boolean, grey: boolean) {
    const m = this.editor.getShapePageTransform(shape.id)
    if (!m) return
    const paths = getInkPaths(shape, zoom, dark)
    if (!paths) return
    const shapeAlpha = typeof (shape as unknown as { opacity?: number }).opacity === 'number'
      ? (shape as unknown as { opacity: number }).opacity
      : 1
    ctx.save()
    ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f)
    paintPaths(ctx, paths, grey ? 1 : shapeAlpha, grey)
    ctx.restore()
  }

  private buildTile(band: BandGroup, grid: BandGrid, tx: number, ty: number, bucket: number, tilePage: number, zoom: number, dark: boolean, vectorOnly: Set<string>, budget?: { deadline: number; built: number; deferred: boolean }, deferMaskedSafe?: boolean): Tile | null {
    const key = this.tileKey(band.key, tx, ty, bucket)
    const x0 = tx * tilePage, y0 = ty * tilePage, x1 = x0 + tilePage, y1 = y0 + tilePage
    const tileShapes: TLShape[] = []
    const candidates = this.queryBandGrid(grid, x0, y0, x1, y1)
    for (const shape of candidates) {
      if (vectorOnly.has(shape.id)) continue
      if (!shape.props || (shape.props as unknown as { isComplete?: boolean }).isComplete === false) continue
      const bd = this.getBounds(shape.id)
      if (!bd) continue
      if (bd.maxX + TILE_PAD < x0 || bd.minX - TILE_PAD > x1 || bd.maxY + TILE_PAD < y0 || bd.minY - TILE_PAD > y1) continue
      tileShapes.push(shape)
    }
    if (!tileShapes.length) {
      const stale = this.tiles.get(key)
      if (stale) { this.tileBytes -= stale.bytes; this.tiles.delete(key) }
      return null
    }

    const now = performance.now()
    const existing = this.tiles.get(key)
    if (existing) {
      let valid = existing.shapeProps.size === tileShapes.length
      if (valid) {
        for (const s of tileShapes) {
          if (existing.shapeProps.get(s.id) !== (s.props as object)) { valid = false; break }
        }
      }
      if (valid) {
        existing.lastUsed = now
        this.tiles.delete(key); this.tiles.set(key, existing)
        stats.tileHits++
        return existing
      }
      // 失效旧瓦片并释放字节计数，下面立即重建
      this.tileBytes -= existing.bytes
      this.tiles.delete(key)
    } else if (budget && budget.built > 0 && performance.now() > budget.deadline) {
      // 本帧预算已用完：通常留待下一帧构建（由矢量层兜底）；但视口内的瓦片里一旦含带擦除遮罩的笔迹，
      // 绝不能落到无遮罩的 drawShapeVectorOnBand（被擦掉的部分会在待建期间闪回），必须强制同步整张建出。
      // deferMaskedSafe=true 的情形可安全延后：换档重建预构建阶段（旧画布继续显示，不走矢量兜底），
      // 或瓦片完全在视口外（pending 矢量兜底只看视口内笔迹，这些带遮罩笔迹不可见）。
      if (!deferMaskedSafe && this.tileHasMaskedShape(tileShapes)) {
        // 继续走下面同步构建
      } else {
        budget.deferred = true
        return null
      }
    }

    stats.tileBuilds++
    if (budget) budget.built++
    const canvas = document.createElement('canvas')
    canvas.width = TILE_PX
    canvas.height = TILE_PX
    const ctx = canvas.getContext('2d')!
    const tile: Tile = {
      canvas, ctx, key, bandKey: band.key, tx, ty, tilePage, bucket,
      lastUsed: now, bytes: TILE_PX * TILE_PX * 4, shapeIds: new Set<string>(), shapeProps: new Map<string, object>(),
      version: ++this.tileSeq,
    }
    for (const shape of tileShapes) {
      this.drawShapeIntoTile(tile, shape, zoom, dark)
      tile.shapeIds.add(shape.id)
      tile.shapeProps.set(shape.id, shape.props as object)
    }
    if (this.liveActive && this.liveStrokes.length) this.applyLiveStrokesToCtx(ctx, x0, y0, bucket)
    this.tiles.set(key, tile)
    this.tileBytes += tile.bytes
    return tile
  }

  /** 失效某擦痕影响的笔迹瓦片（目标绑定只失效目标笔迹当前位置；旧擦痕退化为擦痕轨迹包围盒） */
  private invalidateEraseBounds(s: TLShape) {
    const meta = s.meta as { dshTargets?: unknown } | undefined
    const targets = Array.isArray(meta?.dshTargets) ? (meta!.dshTargets as string[]) : null
    let any = false
    if (targets) {
      for (const id of targets) {
        const b = this.editor.getShapePageBounds(id as TLShapeId)
        if (b) {
          any = true
          this.invalidateTilesInBounds({ minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY })
        }
      }
      if (any) return
      // 目标可能已被删除：退化按旧缓存/轨迹范围失效
    }
    const eb = boundsOfEraseStrokes(getEraseStrokes(s))
    this.invalidateTilesInBounds(eb)
  }

  /* ---------- store diff handling ---------- */
  private handleDiff(entry: { changes?: { added?: Record<string, TLShape>; updated?: Record<string, [TLShape, TLShape]>; removed?: Record<string, TLShape> } }) {
    const changes = entry?.changes
    if (!changes) return
    const invalidateBounds: Array<Bounds | null> = []
    const updatedEntries = changes.updated as Record<string, [TLShape, TLShape]> | undefined
    // 大量对象同时变换（框选全选拖动、整组缩放等）：逐形状查新旧 bounds + 逐形状遍历瓦片代价极高，
    // 且绝大多数可见瓦片本来就必须重建。超过阈值时整批丢弃瓦片缓存，下一帧按当前形状集合统一重建，
    // 避免每帧几千次 getShapePageBounds 与 O(形状数 × 瓦片数) 的失效扫描。
    let massUpdate = false
    let massDirty = false
    if (updatedEntries) {
      let n = 0
      for (const _k in updatedEntries) { n++; if (n > 128) { massUpdate = true; break } }
    }

    const handleAdded = (s: TLShape) => {
      if (!s || s.typeName !== 'shape') return
      this.boundsCache.delete(s.id)
      this.zDirty = true
      if (isEraseShape(s)) {
        this.invalidateEraseBounds(s)
        return
      }
      if (isCanvasInkSupported(s)) {
        const p = s.props as unknown as { isComplete?: boolean }
        if (p.isComplete === false) return
        this.addHotVec(String(s.id))
      }
      // 非笔迹新增由 drawFrame 实时 computeBands 自动换 band 锚点键，瓦片零清理
    }

    const handleRemoved = (s: TLShape) => {
      if (!s || s.typeName !== 'shape') return
      this.removeHotVec(String(s.id))
      const oldB = this.boundsCache.get(s.id)
      this.boundsCache.delete(s.id)
      this.zDirty = true
      if (isEraseShape(s)) {
        this.invalidateEraseBounds(s)
        return
      }
      if (isCanvasInkSupported(s)) {
        if (!massUpdate) invalidateBounds.push(oldB === undefined ? this.boundsOfRawShape(s) : oldB)
        else massDirty = true
      } else {
        // Frame/Group 删除可能改变后代笔迹 parentId → 仅清 boundsCache 并失效其原范围（不清全库）
        this.boundsCache.clear()
        if (oldB && !massUpdate) invalidateBounds.push(oldB)
        else if (massUpdate) massDirty = true
      }
    }

    const handleUpdated = (from: TLShape, to: TLShape) => {
      if (!to || to.typeName !== 'shape') return
      if (from && from.index !== to.index) this.zDirty = true
      if (isEraseShape(to)) {
        // 纯 meta 补写（典型：ensureBoardSeq 分块给旧形状补 dshSeq）不改变像素/目标/变换，直接忽略，
        // 避免几百条补写被当作批量更新整库清瓦片（加载/首次擦除期间的无谓尖峰）。
        if (from) {
          const fm = (from.meta || {}) as Record<string, unknown>
          const tm = (to.meta || {}) as Record<string, unknown>
          let metaOnlySeq = from.props === to.props && from.x === to.x && from.y === to.y &&
            from.rotation === to.rotation && from.parentId === to.parentId && from.index === to.index &&
            from.opacity === to.opacity
          if (metaOnlySeq) {
            for (const k of Object.keys(fm)) if (k !== 'dshSeq' && !Object.is(fm[k], tm[k])) { metaOnlySeq = false; break }
            if (metaOnlySeq) for (const k of Object.keys(tm)) if (k !== 'dshSeq' && !Object.is(fm[k], tm[k])) { metaOnlySeq = false; break }
          }
          if (metaOnlySeq) return
        }
        if (!massUpdate) this.invalidateEraseBounds(to)
        else massDirty = true
        return
      }
      const nowSupported = isCanvasInkSupported(to)
      const wasSupported = isCanvasInkSupported(from)
      if (nowSupported) {
        // 纯 meta 更新（例如后台补打 dshSeq）不改变像素也不改变 band：直接忽略，避免无谓重建
        if (wasSupported &&
          from.props === to.props && from.x === to.x && from.y === to.y &&
          from.rotation === to.rotation && from.parentId === to.parentId &&
          from.opacity === to.opacity && from.index === to.index
        ) return

        const cachedOld: Bounds | null | undefined = this.boundsCache.get(to.id)
        this.boundsCache.delete(to.id)
        const f = from.props as unknown as { isComplete?: boolean }
        const t = to.props as unknown as { isComplete?: boolean }
        const wasComplete = f?.isComplete !== false
        const nowComplete = t?.isComplete !== false
        if (!wasSupported || !wasComplete) {
          if (wasSupported && !wasComplete && nowComplete) {
            this.addHotVec(String(to.id))
          } else if (cachedOld && !massUpdate) {
            // 从 DOM 回退状态变为瓦片支持态：失效旧位置瓦片
            invalidateBounds.push(cachedOld)
          }
          return
        }
        if (wasComplete && nowComplete && !this.hotSet.has(String(to.id))) {
          // 已烘焙笔迹的位置/属性/擦除相关更新：只失效旧+新范围瓦片（大量并发更新时跳过，统一整批丢弃）
          if (!massUpdate) {
            invalidateBounds.push(cachedOld === undefined ? this.boundsOfRawShape(from) : cachedOld)
            const bp = this.editor.getShapePageBounds(to.id)
            if (bp) invalidateBounds.push({ minX: bp.minX, minY: bp.minY, maxX: bp.maxX, maxY: bp.maxY })
          } else {
            massDirty = true
          }
        }
        return
      }

      // 非 draw 非擦痕形状更新：拖动便签/打字绝不全清瓦片
      if (!wasSupported) {
        const geomChanged = from.props !== to.props || from.x !== to.x || from.y !== to.y || from.rotation !== to.rotation
        if (geomChanged) {
          // 非墨迹形状改尺寸/改字体/改样式时 x、y 可能不变：必须让 boundsCache 失效，
          // 否则 band 重叠判定继续使用旧包围盒（例如拖矩形右下角盖住墨迹时层级错误）。
          const oldB = this.boundsCache.get(to.id)
          this.boundsCache.delete(to.id)
          const hasDrawChildren = this.hasInkDescendant(to.id)
          if (hasDrawChildren) {
            this.boundsCache.clear()
            if (!massUpdate) {
              const nb = this.editor.getShapePageBounds(to.id)
              if (nb) {
                if (from.props !== to.props || from.rotation !== to.rotation) {
                  // 容器改尺寸/旋转会改变后代笔迹的页面变换：保守整批清瓦片
                  invalidateBounds.push(null)
                } else {
                  const dx = (from.x as number) - (to.x as number)
                  const dy = (from.y as number) - (to.y as number)
                  const ob = { minX: nb.minX + dx, minY: nb.minY + dy, maxX: nb.maxX + dx, maxY: nb.maxY + dy }
                  invalidateBounds.push(unionBounds(ob, { minX: nb.minX, minY: nb.minY, maxX: nb.maxX, maxY: nb.maxY }))
                }
              } else if (oldB && oldB !== undefined) {
                invalidateBounds.push(oldB)
              }
            } else {
              massDirty = true
            }
          }
        }
      }
    }

    for (const id in changes.added || {}) handleAdded((changes.added as Record<string, TLShape>)[id])
    for (const id in changes.removed || {}) handleRemoved((changes.removed as Record<string, TLShape>)[id])
    for (const id in changes.updated || {}) {
      const pair = (changes.updated as Record<string, [TLShape, TLShape]>)[id]
      if (Array.isArray(pair)) handleUpdated(pair[0], pair[1])
    }
    if (massUpdate) {
      // 仅当本轮大量更新里确实有影响瓦片像素的几何/完成状态变更时才整批清瓦片；
      // 纯 meta 更新（例如 ensureBoardSeq 分块补写 dshSeq）不应触发任何瓦片重建。
      if (massDirty) this.dropAllTilesOnly()
    } else {
      for (const b of invalidateBounds) {
        if (!b) { this.clearTiles(); break }
        this.invalidateTilesInBounds(b)
      }
    }
  }

  private boundsOfRawShape(s: TLShape): Bounds | null {
    const p = s.props as unknown as { segments?: Array<{ points?: Array<{ x: number; y: number }> }> }
    if (!p?.segments) return null
    const tf = this.editor.getShapePageTransform(s.id)
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const seg of p.segments) {
      for (const pt of seg.points || []) {
        const q = tf ? tf.applyToPoint(pt) : pt
        if (q.x < minX) minX = q.x
        if (q.y < minY) minY = q.y
        if (q.x > maxX) maxX = q.x
        if (q.y > maxY) maxY = q.y
      }
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null
  }

  private hasInkDescendant(id: TLShapeId): boolean {
    try {
      for (const childId of this.editor.getSortedChildIdsForParent(id)) {
        const c = this.editor.getShape(childId)
        if (!c) continue
        if (isCanvasInkSupported(c)) return true
        if (this.hasInkDescendant(childId)) return true
      }
    } catch {}
    return false
  }

  /* ---------- 热矢量笔段层 ---------- */
  private addHotVec(id: string) {
    if (this.hotSet.has(id)) return
    this.hotSet.add(id)
    this.hotVecIds.push(id)
    while (this.hotVecIds.length > this.HOT_VEC_CAP) {
      const oldId = this.hotVecIds.shift()!
      this.hotSet.delete(oldId)
      // 热层笔迹交还瓦片烘焙时必须刷新空间网格，否则新笔迹不在网格里会漏画
      const b = this.getBounds(oldId)
      this.invalidateTilesInBounds(b || null)
    }
  }

  private removeHotVec(id: string) {
    if (!this.hotSet.delete(id)) return
    const i = this.hotVecIds.indexOf(id)
    if (i >= 0) this.hotVecIds.splice(i, 1)
  }

  /** 把热层笔迹精确交还瓦片并立即补齐对应瓦片（不全库清瓦片） */
  private flushHotVecToTilesNow() {
    if (!this.hotVecIds.length) return
    const hotIds = this.hotVecIds.slice()
    this.hotVecIds.length = 0
    this.hotSet.clear()
    for (const id of hotIds) {
      const b = this.getBounds(id)
      this.invalidateTilesInBounds(b || null)
    }
    // 立即同步重画一帧确保瓦片已含全部热笔段（随后实时打洞才能正确打在已完成的墨迹上）
    this.drawFrame()
  }

  /* ---------- live erase ---------- */
  liveEraseBegin() {
    this.flushHotVecToTilesNow()
    this.liveActive = true
    this.liveStrokes = []
    this.liveBounds = null
    this.schedule()
  }

  liveEraseSegment(ax: number, ay: number, bx: number, by: number, wPage: number) {
    if (!this.liveActive || !(wPage > 0)) return
    let st = this.liveStrokes[this.liveStrokes.length - 1]
    if (!st || Math.abs(st.w - wPage) > Math.max(0.75, st.w * 0.08)) {
      const prevX = st && st.pts.length >= 2 ? st.pts[st.pts.length - 2] : ax
      const prevY = st && st.pts.length >= 2 ? st.pts[st.pts.length - 1] : ay
      st = { w: wPage, pts: [prevX, prevY, bx, by] }
      this.liveStrokes.push(st)
    } else {
      st.pts.push(bx, by)
    }
    const r = wPage / 2
    const b: Bounds = { minX: Math.min(ax, bx) - r, minY: Math.min(ay, by) - r, maxX: Math.max(ax, bx) + r, maxY: Math.max(ay, by) + r }
    if (!this.liveBounds) this.liveBounds = b
    else {
      this.liveBounds.minX = Math.min(this.liveBounds.minX, b.minX)
      this.liveBounds.minY = Math.min(this.liveBounds.minY, b.minY)
      this.liveBounds.maxX = Math.max(this.liveBounds.maxX, b.maxX)
      this.liveBounds.maxY = Math.max(this.liveBounds.maxY, b.maxY)
    }
    // 直接在已烘焙瓦片上打洞；热层若本帧有补画矢量，也在 band 矢量层用 liveStrokes 打洞保证实时视觉一致
    for (const t of this.tiles.values()) {
      const px0 = t.tx * t.tilePage, py0 = t.ty * t.tilePage
      if (px0 + t.tilePage < b.minX || px0 > b.maxX || py0 + t.tilePage < b.minY || py0 > b.maxY) continue
      const ctx = t.ctx
      const bt = t.bucket
      ctx.setTransform(bt, 0, 0, bt, -px0 * bt, -py0 * bt)
      ctx.globalCompositeOperation = 'destination-out'
      ctx.strokeStyle = '#000'
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.lineWidth = wPage
      ctx.globalAlpha = 1
      ctx.beginPath()
      ctx.moveTo(ax, ay)
      ctx.lineTo(bx, by)
      ctx.stroke()
      ctx.globalCompositeOperation = 'source-over'
      t.lastUsed = performance.now()
    }
    this.schedule()
  }

  liveEraseEnd(_commit: boolean) {
    if (!this.liveActive) return
    this.liveActive = false
    this.liveStrokes = []
    const bounds = this.liveBounds
    this.liveBounds = null
    // 统一作废打洞覆盖到的瓦片并按提交后的正式 store（已更新的 dsh-erase/删除笔迹）重建，
    // 使 live 预览洞与最终目标绑定遮罩精确对齐（只重建局部瓦片，不清全库）
    this.invalidateTilesInBounds(bounds)
    this.schedule()
  }

  /* ---------- drawing ---------- */
  schedule() {
    this.dirty = true
    if (!this.rafId) this.rafId = requestAnimationFrame(() => this.tick())
  }

  tick() {
    this.rafId = 0
    if (!isInkCanvasEnabled()) {
      this.liveActive = false
      this.liveStrokes = []
      for (const c of this.bandCanvases) c.style.display = 'none'
      this.dirty = false
      return
    }
    if (!this.dirty) return
    this.dirty = false
    const t0 = performance.now()
    try { this.drawFrame() } catch (err) {
      console.warn('[inkCanvas] draw error', err)
      this.clearTiles()
      this.boundsCache.clear()
    }
    const ms = performance.now() - t0
    stats.lastRenderMs = ms
    this.renderTimes.push(ms)
    if (this.renderTimes.length > 120) this.renderTimes.shift()
    const sorted = [...this.renderTimes].sort((a, b) => a - b)
    stats.avgRenderMs = this.renderTimes.reduce((a, b) => a + b, 0) / this.renderTimes.length
    stats.p95RenderMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
    stats.dirtyRedraws++
    stats.frames++
    stats.bitmapBytes = this.tileBytes
  }

  private findHost(): HTMLElement | null {
    return (this.container.querySelector('.tl-html-layer.tl-shapes') as HTMLElement | null) ||
      (this.container.querySelector('.tl-canvas') as HTMLElement | null)
  }

  private makeCanvas(): HTMLCanvasElement {
    const c = document.createElement('canvas')
    c.className = 'dsh-ink-canvas'
    c.setAttribute('data-testid', 'dsh-ink-canvas')
    c.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;'
    return c
  }

  private ensureBands(count: number) {
    const host = this.findHost()
    if (!host) return null
    while (this.bandCanvases.length < count) {
      const c = this.makeCanvas()
      this.bandCanvases.push(c)
      host.appendChild(c)
    }
    while (this.bandCanvases.length > count) {
      const c = this.bandCanvases.pop()!
      c.remove()
    }
    for (const c of this.bandCanvases) {
      if (c.parentNode !== host) host.appendChild(c)
      if (c.style.display === 'none') c.style.display = ''
    }
    return host
  }

  private syncBandTileCanvas(
    c: HTMLCanvasElement, tx0: number, ty0: number, tilePage: number,
    txCount: number, tyCount: number, zIndex: number,
  ) {
    const pw = txCount * TILE_PX
    const ph = tyCount * TILE_PX
    const bwPage = txCount * tilePage
    const bhPage = tyCount * tilePage
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph }
    const sl = (tx0 * tilePage) + 'px', st = (ty0 * tilePage) + 'px', sw = bwPage + 'px', sh = bhPage + 'px', sz = String(zIndex)
    if (c.style.left !== sl) c.style.left = sl
    if (c.style.top !== st) c.style.top = st
    if (c.style.width !== sw) c.style.width = sw
    if (c.style.height !== sh) c.style.height = sh
    if (c.style.zIndex !== sz) c.style.zIndex = sz
  }

  /** 按需查询并缓存形状 DOM 的 z-index（只为 band 边界对象查询，不再每帧扫全页 4000+ DOM 节点） */
  private lookupShapeZ(host: HTMLElement, id: string): number | undefined {
    if (this.zCache.has(id)) return this.zCache.get(id)
    try {
      const esc = id.replace(/["\\]/g, '\\$&')
      const el = host.querySelector('[data-shape-id="' + esc + '"]') as HTMLElement | null
      if (el) {
        const z = Number.parseFloat(el.style.zIndex)
        if (Number.isFinite(z)) { this.zCache.set(id, z); return z }
      }
    } catch {}
    return undefined
  }

  /**
   * 收集当前页中带擦除遮罩的笔迹 id：dsh-erase.meta.dshTargets 的目标 + 遗留 meta.dshMasks 的宿主。
   * 返回 null 表示存在无 dshTargets 的旧式擦痕（作用范围非按目标绑定），调用方需逐笔用 eraseMasksForDrawShape 判定。
   */
  private collectMaskedIds(): Set<string> | null {
    const ed = this.editor
    const shapes = ed.getCurrentPageShapes()
    const ids = new Set<string>()
    for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i]
      if (s.type === 'dsh-erase') {
        const meta = s.meta as { dshTargets?: unknown } | undefined
        if (!Array.isArray(meta?.dshTargets)) return null
        for (const t of meta!.dshTargets as unknown[]) ids.add(String(t))
      } else {
        const meta = s.meta as { dshMasks?: unknown } | undefined
        if (Array.isArray(meta?.dshMasks) && meta!.dshMasks.length) ids.add(String(s.id))
      }
    }
    return ids
  }

  /** 瓦片里是否含有带擦除遮罩的笔迹（这类瓦片不能交给无遮罩的矢量兜底，必须同步整张建出） */
  private tileHasMaskedShape(tileShapes: TLShape[]): boolean {
    const masked = this.currentMaskedIds
    if (masked !== null) {
      if (!masked.size) return false
      for (let i = 0; i < tileShapes.length; i++) if (masked.has(String(tileShapes[i].id))) return true
      return false
    }
    for (let i = 0; i < tileShapes.length; i++) {
      const sh = tileShapes[i]
      if (getLegacyMasksOf(sh).length) return true
      try { if (eraseMasksForDrawShape(this.editor, sh).length) return true } catch {}
    }
    return false
  }

  /** 计算某 band 在视口附近实际有墨迹的瓦片范围（返回 null 表示无可见墨迹） */
  private computeBandRange(bg: BandGroup, visB: Bounds, tilePage: number, txGrid0: number, tyGrid0: number, txGrid1: number, tyGrid1: number): { bx0: number; by0: number; bTxCount: number; bTyCount: number } | null {
    let bMinTx = Infinity, bMinTy = Infinity, bMaxTx = -Infinity, bMaxTy = -Infinity
    let hasNullBounds = false
    for (const s of bg.shapes) {
      const bd = this.getBounds(s.id)
      if (!bd) { hasNullBounds = true; continue }
      if (bd.maxX + TILE_PAD < visB.minX || bd.minX - TILE_PAD > visB.maxX || bd.maxY + TILE_PAD < visB.minY || bd.minY - TILE_PAD > visB.maxY) continue
      const sx0 = Math.max(bd.minX - TILE_PAD, visB.minX)
      const sy0 = Math.max(bd.minY - TILE_PAD, visB.minY)
      const sx1 = Math.min(bd.maxX + TILE_PAD, visB.maxX)
      const sy1 = Math.min(bd.maxY + TILE_PAD, visB.maxY)
      const txA = Math.max(txGrid0, Math.floor(sx0 / tilePage))
      const txB = Math.min(txGrid1, Math.floor(sx1 / tilePage))
      const tyA = Math.max(tyGrid0, Math.floor(sy0 / tilePage))
      const tyB = Math.min(tyGrid1, Math.floor(sy1 / tilePage))
      if (txA > txB || tyA > tyB) continue
      if (txA < bMinTx) bMinTx = txA
      if (txB > bMaxTx) bMaxTx = txB
      if (tyA < bMinTy) bMinTy = tyA
      if (tyB > bMaxTy) bMaxTy = tyB
    }
    if (hasNullBounds) {
      // 极少数无包围盒的形状兜底：退回整屏网格，保证不漏画
      bMinTx = txGrid0; bMinTy = tyGrid0; bMaxTx = txGrid1; bMaxTy = tyGrid1
    }
    if (bMinTx === Infinity || bMinTx > bMaxTx || bMinTy > bMaxTy) return null
    return { bx0: bMinTx, by0: bMinTy, bTxCount: bMaxTx - bMinTx + 1, bTyCount: bMaxTy - bMinTy + 1 }
  }

  drawFrame() {
    const ed = this.editor
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const zoom = ed.getZoomLevel()
    const dark = ed.user.getIsDarkMode()
    const wantBucket = pickBucket(zoom, dpr)
    const nowMs = performance.now()
    if (zoom !== this.lastDrawZoom || dpr !== this.lastDrawDpr) {
      this.lastDrawZoom = zoom
      this.lastDrawDpr = dpr
      this.lastZoomChangeAt = nowMs
    }
    if (dark !== this.dark) {
      // 深浅色切换整批重渲：旧色瓦片不能作兜底
      this.dropAllTilesOnly()
      this.dark = dark
      this.bucket = wantBucket
      this.tilePage = TILE_PX / wantBucket
      this.bandDrawn.clear()
    } else if (wantBucket !== this.bucket) {
      const idleFor = nowMs - this.lastZoomChangeAt
      const hasAnyTiles = this.tiles.size > 0
      const ratio = wantBucket / this.bucket
      // 跨档即尽快换档（约 1.45× 阈值 / 停稳 70ms），缩短旧档栅格被拉伸的模糊时间；重建本身仍在后台分帧完成，不阻塞缩放动画
      const extreme = ratio >= 1.45 || ratio <= 0.689
      if (this.rebuildPending && wantBucket === this.retiredBucket) {
        // 换档重建尚未完成就缩回原档：取消重建并直接复用旧档瓦片（不能把旧档瓦片删空后再同步全量重建）
        for (const [k, t] of this.tiles) {
          if (t.bucket !== this.retiredBucket) { this.tileBytes -= t.bytes; this.tiles.delete(k) }
        }
        this.retiredBucket = 0
        this.rebuildPending = false
        this.bucket = wantBucket
        this.tilePage = TILE_PX / wantBucket
        this.bandDrawn.clear()
      } else if (this.rebuildPending) {
        // 重建进行中目标档位又变化：更新目标，保留旧档显示瓦片与目标档已建瓦片，其余丢弃
        for (const [k, t] of this.tiles) {
          if (t.bucket !== this.retiredBucket && t.bucket !== wantBucket) { this.tileBytes -= t.bytes; this.tiles.delete(k) }
        }
        this.bucket = wantBucket
        this.tilePage = TILE_PX / wantBucket
        this.bandDrawn.clear()
      } else if (!hasAnyTiles) {
        // 冷启动/清空后首次绘制：直接切换并同步建满
        this.retiredBucket = 0
        this.bucket = wantBucket
        this.tilePage = TILE_PX / wantBucket
        this.bandDrawn.clear()
      } else if (idleFor >= 70 || extreme) {
        // 开始换档重建：旧档瓦片保留且旧画布维持原样显示（浏览器随相机缩放，帧内几乎零重绘）；
        // 新档瓦片分帧后台构建（预算 ~5ms/帧、视口内瓦片优先），视口内瓦片全部就绪即一帧切换到清晰的新档画面，
        // 视口外边缘瓦片由随后各帧预算补齐（不阻塞清晰化）。
        const oldBucket = this.bucket
        for (const [k, t] of this.tiles) {
          if (t.bucket !== oldBucket) { this.tileBytes -= t.bytes; this.tiles.delete(k) }
        }
        this.retiredBucket = oldBucket
        this.bucket = wantBucket
        this.tilePage = TILE_PX / wantBucket
        this.bandDrawn.clear()
        this.rebuildPending = true
      } else if (this.bucketCheckTimer == null) {
        // 仍在缩放中：保持旧档位继续绘制，并预约手势停稳后的换档检查（相机停止后不会再有 store 事件驱动）
        this.bucketCheckTimer = setTimeout(() => {
          this.bucketCheckTimer = null
          this.schedule()
        }, Math.max(25, 90 - idleFor))
      }
    }
    const bucket = this.bucket
    const zoomingRecently = nowMs - this.lastZoomChangeAt < 350
    // 仅缩放/换档相关帧需要判断哪些笔迹带擦除遮罩；普通绘制帧不扫描全页
    this.currentMaskedIds = (this.rebuildPending || zoomingRecently || this.pendingBuildActive) ? this.collectMaskedIds() : null
    // 空间网格由 ensureBandGrid 每帧按记录引用序列同步校验，不依赖 handleDiff 的异步时序
    if (this.zDirty) { this.zCache.clear(); this.zDirty = false }
    // 每次真正绘制帧同步读取 store 计算当前 bands（与 drawFrame 处于同一 store 时刻，增删笔迹/重排绝不落后一帧）
    const vpB = ed.getViewportPageBounds()
    const bands = this.computeBands(vpB)
    const tilePage = this.tilePage

    const txGrid0 = Math.floor(vpB.minX / tilePage) - 1
    const tyGrid0 = Math.floor(vpB.minY / tilePage) - 1
    const txCountGrid = Math.max(1, Math.min(20, (Math.floor(vpB.maxX / tilePage) + 2) - txGrid0))
    const tyCountGrid = Math.max(1, Math.min(20, (Math.floor(vpB.maxY / tilePage) + 2) - tyGrid0))
    const txGrid1 = txGrid0 + txCountGrid - 1
    const tyGrid1 = tyGrid0 + tyCountGrid - 1
    const padPage = tilePage
    const visB = { minX: vpB.minX - padPage, minY: vpB.minY - padPage, maxX: vpB.maxX + padPage, maxY: vpB.maxY + padPage }
    // 相机（含平移）变化跟踪：平移期间新进入视口的瓦片同样走每帧预算 + 视口内矢量兜底，避免同步建多张瓦片造成 low 帧
    if (vpB.minX !== this.lastViewMinX || vpB.minY !== this.lastViewMinY || vpB.maxX !== this.lastViewMaxX || vpB.maxY !== this.lastViewMaxY) {
      this.lastViewMinX = vpB.minX
      this.lastViewMinY = vpB.minY
      this.lastViewMaxX = vpB.maxX
      this.lastViewMaxY = vpB.maxY
      this.lastCameraChangeAt = nowMs
    }
    const cameraRecently = nowMs - this.lastCameraChangeAt < 350

    // 换档重建期：只按预算构建新档瓦片，不改动画布；旧画布继续显示旧档栅格（随相机 CSS 缩放）。
    // 先建与当前视口相交的瓦片，视口内全部就绪立刻切换（清晰化不等视口外 pad 区域）；视口外瓦片随后分帧补齐。
    if (this.rebuildPending) {
      const budget = { deadline: performance.now() + 5.0, built: 0, deferred: false }
      let viewportPending = false
      const padCells: Array<{ bg: BandGroup; grid: BandGrid; tx: number; ty: number; vectorOnly: Set<string> }> = []
      for (const bg of bands) {
        const vectorOnly = new Set<string>()
        for (const s of bg.shapes) if (this.isVectorOnlyShape(s, vectorOnly)) vectorOnly.add(s.id)
        const grid = this.ensureBandGrid(bg, vectorOnly)
        const range = this.computeBandRange(bg, visB, tilePage, txGrid0, tyGrid0, txGrid1, tyGrid1)
        if (!range) continue
        for (let iy = 0; iy < range.bTyCount; iy++) {
          for (let ix = 0; ix < range.bTxCount; ix++) {
            const tx = range.bx0 + ix, ty = range.by0 + iy
            const cx0 = tx * tilePage, cy0 = ty * tilePage
            const cx1 = cx0 + tilePage, cy1 = cy0 + tilePage
            const inViewport = cx0 < vpB.maxX && cx1 > vpB.minX && cy0 < vpB.maxY && cy1 > vpB.minY
            if (!inViewport) { padCells.push({ bg, grid, tx, ty, vectorOnly }); continue }
            if (viewportPending) continue // 本帧预算已用完，视口内仍有待建，不再继续尝试
            budget.deferred = false
            const tile = this.buildTile(bg, grid, tx, ty, bucket, tilePage, zoom, dark, vectorOnly, budget, true)
            if (!tile && budget.deferred) viewportPending = true
          }
        }
      }
      if (viewportPending) { this.schedule(); return }
      // 视口内瓦片全部就绪：丢弃旧档瓦片（旧画布马上会被新瓦片覆盖），退出重建态并在同一帧走正常绘制。
      // 视口外的 pad 瓦片若尚未建出，由主循环按预算在后续帧补齐（不可见区域不阻塞清晰化）。
      for (const [k, t] of this.tiles) {
        if (t.bucket === this.retiredBucket) { this.tileBytes -= t.bytes; this.tiles.delete(k) }
      }
      this.retiredBucket = 0
      this.rebuildPending = false
      this.bandDrawn.clear()
    }

    const host = this.ensureBands(bands.length)
    if (!host) return

    // 只为 band 边界（非笔迹）对象按需读取并缓存 z-index
    let minZ = Infinity, maxZ = -Infinity
    for (const bg of bands) {
      for (const anchor of [bg.afterId, bg.beforeId]) {
        if (!anchor) continue
        const z = this.lookupShapeZ(host, String(anchor))
        if (z !== undefined) {
          if (z < minZ) minZ = z
          if (z > maxZ) maxZ = z
        }
      }
    }
    // 形状 z-index 已由 patch-tldraw 乘以 4（相邻差 4），这里上下各让 4，确保任意 band 取中点后仍是整数
    if (Number.isFinite(minZ)) { minZ -= 4; maxZ += 4 } else { minZ = 0; maxZ = 1000 }
    const zOf = (id: TLShapeId | null, fallback: number) => {
      if (!id) return fallback
      const z = this.zCache.get(String(id))
      return z !== undefined ? z : fallback
    }

    const erasing = new Set<string>(ed.getErasingShapeIds() as string[])
    this.visibleKeys.clear()

    // 缩放进行中（延迟换档期间视口变化让新瓦片进入）启用每帧 ~3.2ms 的瓦片构建预算，待建瓦片的笔迹用矢量兜底；
    // 纯平移/编辑/冷启动则同步建满（不产生逐帧矢量兜底开销）。
    const rawTileBudget = (globalThis as Record<string, unknown>).__dshTileBudgetMs
    const tileBudgetMs = typeof rawTileBudget === 'number' ? rawTileBudget : 3.2
    const buildBudget = ((zoomingRecently || cameraRecently || this.pendingBuildActive) && this.tiles.size > 0)
      ? { deadline: performance.now() + tileBudgetMs, built: 0, deferred: false }
      : undefined
    let anyPending = false

    let drawn = 0, culled = 0
    for (let bi = 0; bi < bands.length; bi++) {
      const bg = bands[bi]
      const c = this.bandCanvases[bi]

      // 本 band 本帧由矢量层直绘的笔段集合（未完成 + 热层）；瓦片严格不画它们，二者互补无交集
      const vectorOnly = new Set<string>()
      for (const s of bg.shapes) {
        if (this.isVectorOnlyShape(s, vectorOnly)) vectorOnly.add(s.id)
      }
      // 同步校验/重建本 band 的空间网格（仅含本帧要烘焙进瓦片的完整非热笔迹）
      const grid = this.ensureBandGrid(bg, vectorOnly)
      // 计算该 band 在本帧视口内实际有墨迹的瓦片范围：画布只覆盖这些瓦片，不再每个 band 铺满整屏网格
      const range = this.computeBandRange(bg, visB, tilePage, txGrid0, tyGrid0, txGrid1, tyGrid1)
      if (!range) {
        c.style.display = 'none'
        continue
      }
      const { bx0, by0, bTxCount, bTyCount } = range
      const zLo = zOf(bg.afterId, minZ), zHi = zOf(bg.beforeId, maxZ)
      const zIndex = Math.floor((zLo + zHi) / 2)

      // 1) 先校验/构建本 band 可见瓦片（命中仅比较记录引用 O(1)）；缩放期间受每帧预算限制，未建出的格记 pending
      const tiles: (Tile | null)[] = []
      let bandPending = false
      const pendingShapeIds = new Set<string>()
      for (let iy = 0; iy < bTyCount; iy++) {
        for (let ix = 0; ix < bTxCount; ix++) {
          const tx = bx0 + ix, ty = by0 + iy
          const key = this.tileKey(bg.key, tx, ty, bucket)
          this.visibleKeys.add(key)
          if (buildBudget) buildBudget.deferred = false
          // 仅视口内瓦片里的带遮罩笔迹才强制同步构建；视口外 pad 瓦片可安全延后（不会被矢量兜底画出）
          const cellInView = tx * tilePage < vpB.maxX && (tx + 1) * tilePage > vpB.minX && ty * tilePage < vpB.maxY && (ty + 1) * tilePage > vpB.minY
          const tile = this.buildTile(bg, grid, tx, ty, bucket, tilePage, zoom, dark, vectorOnly, buildBudget, !cellInView)
          if (!tile && buildBudget && buildBudget.deferred) {
            bandPending = true
            // 只有视口内的待建瓦片才需要矢量兜底；视口外 pad 瓦片的笔迹不记入，
            // 否则完全在视口内、但紧贴瓦片分界的带遮罩笔迹会因相邻 pad 瓦片待建而被无遮罩兜底重绘（擦除部分闪回）。
            if (!cellInView) continue
            // 记录这张待建瓦片覆盖的完整笔迹（本帧用矢量兜底补画，绝不整 band 矢量重绘）
            const cx0 = tx * tilePage, cy0 = ty * tilePage, cx1 = cx0 + tilePage, cy1 = cy0 + tilePage
            const cand = this.queryBandGrid(grid, cx0, cy0, cx1, cy1)
            for (const sh of cand) {
              if (vectorOnly.has(sh.id)) continue
              const bd = this.getBounds(sh.id)
              if (!bd || bd.maxX + TILE_PAD < cx0 || bd.minX - TILE_PAD > cx1 || bd.maxY + TILE_PAD < cy0 || bd.minY - TILE_PAD > cy1) continue
              pendingShapeIds.add(sh.id)
            }
          }
          tiles.push(tile)
        }
      }
      const skippable = !bandPending && vectorOnly.size === 0 && erasing.size === 0 && !this.liveActive
      // 纯平移/缩放且瓦片与 band 布局（位置/尺寸/z 序/桶/深浅色/画布序号）全部未变时，画布像素与上一帧完全一致，
      // 直接跳过清屏 + 全幅 drawImage（原先每帧重贴数十 MB 位图），把引擎每帧开销从 ~1.3ms 降到接近 0。
      const sig = bi + '|' + bg.key + '|' + bucket + '|' + (dark ? 1 : 0) + '|' + bx0 + ',' + by0 + ',' + bTxCount + ',' + bTyCount + '|' + zIndex
      const prevDrawn = this.bandDrawn.get(bg.key)
      if (skippable && prevDrawn && prevDrawn.sig === sig && prevDrawn.versions.length === tiles.length) {
        let same = true
        for (let i = 0; i < tiles.length; i++) {
          const v = tiles[i] ? tiles[i]!.version : 0
          if (v !== prevDrawn.versions[i]) { same = false; break }
        }
        if (same) {
          drawn += prevDrawn.drawn
          culled += prevDrawn.culled
          continue
        }
      }

      // CSS z-index 只接受整数：用向下取整保证 band 画布始终获得合法 z-index（在放大×4的间距内必落在两边界之间）
      this.syncBandTileCanvas(c, bx0, by0, tilePage, bTxCount, bTyCount, zIndex)
      const ctx = c.getContext('2d')
      if (!ctx) continue
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
      ctx.clearRect(0, 0, c.width, c.height)
      if (bandPending) anyPending = true

      // 2) 瓦片 1:1 原图像素直贴（无二次插值）；buildTile 会逐张校验缓存内容与本帧应烘焙集合完全一致
      let ti = 0
      for (let iy = 0; iy < bTyCount; iy++) {
        for (let ix = 0; ix < bTxCount; ix++) {
          const tile = tiles[ti++]
          if (tile) ctx.drawImage(tile.canvas, ix * TILE_PX, iy * TILE_PX)
        }
      }

      // 3) 矢量层：vectorOnly 笔段始终矢量绘制；缩放待建瓦片里的笔迹（本帧未被瓦片覆盖）也矢量兜底
      let bandDrawnCount = 0, bandCulledCount = 0
      ctx.setTransform(bucket, 0, 0, bucket, -bx0 * TILE_PX, -by0 * TILE_PX)
      for (const s of bg.shapes) {
        const bd = this.getBounds(s.id)
        const outside = bd && (bd.maxX < visB.minX || bd.minX > visB.maxX || bd.maxY < visB.minY || bd.minY > visB.maxY)
        if (outside) { bandCulledCount++; continue }
        bandDrawnCount++
        if (!vectorOnly.has(s.id)) {
          if (!bandPending || !pendingShapeIds.has(s.id)) continue
          // 视口外（仅位于 pad 预取带内）的待建瓦片无需矢量兜底：不可见，逐帧画它只会浪费主线程
          if (bd && (bd.maxX < vpB.minX || bd.minX > vpB.maxX || bd.maxY < vpB.minY || bd.minY > vpB.maxY)) continue
          // 双保险：带擦除遮罩的笔迹绝不走无遮罩矢量兜底
          const maskedIds = this.currentMaskedIds
          if (maskedIds ? maskedIds.has(String(s.id)) : this.tileHasMaskedShape([s])) continue
          // 半透明笔迹若已有同形状的瓦片被画出，整笔再兜底叠一次会明显变深；仅当所有相交瓦片都待建时才兜底
          const shapeOpacity = (s as unknown as { opacity?: number }).opacity
          if (bd && typeof shapeOpacity === 'number' && shapeOpacity < 1) {
            let hasBuiltCover = false
            for (let fy = 0; fy < bTyCount && !hasBuiltCover; fy++) {
              for (let fx = 0; fx < bTxCount; fx++) {
                const ft = tiles[fy * bTxCount + fx]
                if (!ft) continue
                const tx0 = (bx0 + fx) * tilePage, ty0 = (by0 + fy) * tilePage
                if (tx0 < bd.maxX + TILE_PAD && tx0 + tilePage > bd.minX - TILE_PAD && ty0 < bd.maxY + TILE_PAD && ty0 + tilePage > bd.minY - TILE_PAD) { hasBuiltCover = true; break }
              }
            }
            if (hasBuiltCover) continue
          }
        }
        this.drawShapeVectorOnBand(ctx, s, zoom, dark, erasing.has(s.id))
      }
      drawn += bandDrawnCount
      culled += bandCulledCount

      // 4) 整笔擦除的灰色提示覆盖在彩色墨迹之上（瓦片已画的笔迹）
      if (erasing.size) {
        for (const s of bg.shapes) {
          if (!erasing.has(s.id) || vectorOnly.has(s.id)) continue
          this.drawShapeVectorOnBand(ctx, s, zoom, dark, true)
        }
      }
      if (skippable) {
        const versions = new Array(tiles.length)
        for (let i = 0; i < tiles.length; i++) versions[i] = tiles[i] ? tiles[i]!.version : 0
        this.bandDrawn.set(bg.key, { sig, versions, drawn: bandDrawnCount, culled: bandCulledCount })
      } else {
        this.bandDrawn.delete(bg.key)
      }
    }
    // 清理已不存在的 band 网格/绘制缓存，避免增删便签后无限增长
    if (this.bandGrids.size > bands.length * 2 + 8) {
      const liveKeys = new Set(bands.map((b) => b.key))
      for (const key of [...this.bandGrids.keys()]) if (!liveKeys.has(key)) this.bandGrids.delete(key)
    }
    if (this.bandDrawn.size) {
      const liveKeys = new Set(bands.map((b) => b.key))
      for (const key of [...this.bandDrawn.keys()]) if (!liveKeys.has(key)) this.bandDrawn.delete(key)
    }
    this.pendingBuildActive = anyPending
    if (anyPending) this.schedule() // 继续分帧构建剩余瓦片（相机静止时也要推进）
    stats.bands = bands.length
    stats.drawnShapes = drawn
    stats.culledShapes = culled
    this.evictIfNeeded()
  }

  dispose() {
    if (this.rafId) cancelAnimationFrame(this.rafId)
    if (this.bucketCheckTimer != null) { clearTimeout(this.bucketCheckTimer); this.bucketCheckTimer = null }
    for (const c of this.bandCanvases) c.remove()
    this.bandCanvases.length = 0
    this.bandGrids.clear()
    this.bandNonInkInfo.clear()
    this.bandDrawn.clear()
    this.zCache.clear()
    this.clearTiles()
  }
}

export function mountInkCanvas(editor: Editor): () => void {
  const engine = new InkEngine(editor)
  active = engine
  mounted = true
  syncCanvasModeAtom()

  try { window.dispatchEvent(new CustomEvent('dsh-ink-canvas-change', { detail: { enabled: true } })) } catch {}

  const unsubStore = editor.store.listen((entry) => {
    try { engine['handleDiff'](entry as never) } catch (err) { console.warn('[inkCanvas] diff error', err); engine.clearTiles() }
    engine.schedule()
  }, { scope: 'all', source: 'all' })

  let mutationObs: MutationObserver | null = null
  const host = engine['findHost']()
  if (host && typeof MutationObserver !== 'undefined') {
    mutationObs = new MutationObserver((records) => {
      if (!isInkCanvasEnabled()) return
      // 若 React 重排 DOM 把我们的 band <canvas> 摘下，在浏览器绘制前的微任务里立即插回并重画
      let detached = false
      const curHost = engine['findHost']()
      for (const c of engine['bandCanvases']) {
        if (!c.isConnected || !curHost || c.parentNode !== curHost) { detached = true; break }
      }
      if (detached) {
        try { engine.drawFrame() } catch { engine.schedule() }
        return
      }
      let relevant = false
      for (const r of records) {
        for (const n of Array.from(r.addedNodes)) if (!(n as HTMLElement).classList?.contains('dsh-ink-canvas')) { relevant = true; break }
        if (relevant) break
        for (const n of Array.from(r.removedNodes)) if (!(n as HTMLElement).classList?.contains('dsh-ink-canvas')) { relevant = true; break }
        if (relevant) break
      }
      if (relevant) engine.schedule()
    })
    mutationObs.observe(editor.getContainer(), { childList: true, subtree: true })
  }
  const onResize = () => { engine.clearTiles(); engine.schedule() }
  const onVis = () => { if (!document.hidden) engine.schedule() }
  window.addEventListener('resize', onResize)
  window.addEventListener('dsh-ink-canvas-change', onResize as EventListener)
  document.addEventListener('visibilitychange', onVis)

  const g = globalThis as Record<string, unknown>
  g.__inkCanvasStats = getInkCanvasStats
  g.__inkCanvasResetStats = () => { resetStats(); engine['renderTimes'].length = 0 }
  g.__inkCanvasSetEnabled = setInkCanvasEnabled
  g.__inkCanvasIsEnabled = isInkCanvasEnabled
  g.__clearInkTiles = clearInkTiles
  g.__setRenderMode = setRenderMode
  g.__getRenderMode = getRenderMode
  g.__inkEngine = engine

  engine.schedule()
  return () => {
    mounted = false
    syncCanvasModeAtom()
    if (active === engine) active = null
    unsubStore()
    window.removeEventListener('resize', onResize)
    window.removeEventListener('dsh-ink-canvas-change', onResize as EventListener)
    document.removeEventListener('visibilitychange', onVis)
    mutationObs?.disconnect()
    engine.dispose()
    // 卸载时清理调试引用（避免旧 engine/editor 被全局闭包持有无法 GC）
    for (const k of ['__inkCanvasResetStats', '__inkEngine']) {
      try { if (g[k]) delete g[k] } catch {}
    }
    try { window.dispatchEvent(new CustomEvent('dsh-ink-canvas-change', { detail: { enabled: false } })) } catch {}
  }
}
