// Canvas 瓦片墨迹渲染引擎 v2 (v1.3.1)
//
// 设计目标（密集交织笔迹下的擦除与稳态性能）：
//  1. 所有 draw 笔迹统一由 Canvas 渲染（不再有 Canvas/SVG 切换开关；SVG 只作导出与回退）。
//  2. 瓦片缓存：按半倍频程 raster bucket 把页面切成 768px 瓦片，tile 内绘制该区域的全部墨迹
//     （复用 tldraw 同源 freehand/path 生成模块，含 patch-tldraw 的 streamline 调优）。
//     平移/缩放只重画视口内几块 tile → 空闲/平移/缩放与笔迹数量解耦。
//  3. 擦除不再给每条笔迹挂遮罩：橡皮手势在拖动中直接对 tile 位图做 destination-out，
//     完全不写 tldraw store、不触发 React 重渲染；松手时把手势提交为一个页面坐标的
//     「擦除痕」形状 (dsh-erase)，撤销/重做/导出/备份都由它完成。
//  4. 新增/完成一条笔迹时增量烘焙进相交 tile，不需要整块重建；删除/移动/撤销等才失效相关 tile。
//  5. 带旧版 meta.dshMasks 的笔迹在启动时迁移为擦除痕形状；未迁移前瓦片构建也能正确渲染。
// 归因: freehand/svg 生成逻辑来自 tldraw 3.15.6 内部 ESM 模块(与原先的实现一致)。

import { getDefaultColorTheme, rng, type Editor, type TLShape, type TLShapeId } from 'tldraw'
// @ts-ignore tldraw internal ESM build (same modules used by DrawShapeUtil)
import { getDrawShapeStrokeDashArray, getFreehandOptions, getPointsFromSegments } from '../node_modules/tldraw/dist-esm/lib/shapes/draw/getPath.mjs'
// @ts-ignore
import { svgInk } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/freehand/svgInk.mjs'
// @ts-ignore
import { getSvgPathFromStrokePoints } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/freehand/svg.mjs'
// @ts-ignore
import { getStrokePoints } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/freehand/getStrokePoints.mjs'
// @ts-ignore
import { STROKE_SIZES } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/default-shape-constants.mjs'
import { getEraseStrokes, isEraseShape, type EraseStroke } from './eraseShape'

const MASK_KEY = 'dshMasks'

const RENDER_MODE_KEY = 'dsh-render-mode-v1'
export type RenderMode = 'canvas' | 'svg'
export function getRenderMode(): RenderMode {
  // 默认 Canvas 瓦片（性能流畅）；刚完成的笔段由热矢量层保持原矢量绘制，避免切到瓦片位图时闪动
  try { return localStorage.getItem(RENDER_MODE_KEY) === 'svg' ? 'svg' : 'canvas' } catch { return 'canvas' }
}
export function isInkCanvasEnabled(): boolean { return getRenderMode() === 'canvas' }
export function setRenderMode(mode: RenderMode): void {
  try { localStorage.setItem(RENDER_MODE_KEY, mode === 'svg' ? 'svg' : 'canvas') } catch {}
  try { window.dispatchEvent(new CustomEvent('dsh-ink-canvas-change', { detail: { enabled: mode === 'canvas' } })) } catch {}
}
export function setInkCanvasEnabled(v: boolean): void { setRenderMode(v ? 'canvas' : 'svg') }

type MaskStroke = { w: number; pts: number[] }
const EMPTY_MASKS: MaskStroke[] = []
const maskArrCache = new WeakMap<object, MaskStroke[]>()

function getMasksOf(shape: TLShape): MaskStroke[] {
  const meta = shape.meta as Record<string, unknown> | undefined
  if (!meta || typeof meta !== 'object') return EMPTY_MASKS
  const cached = maskArrCache.get(meta)
  if (cached) return cached
  const arr = meta[MASK_KEY]
  if (!Array.isArray(arr)) { maskArrCache.set(meta, EMPTY_MASKS); return EMPTY_MASKS }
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
    if (ok) out.push({ w, pts: pts as number[] })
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
  alpha?: number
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

/** 与 DrawShapeSvg 等价地构建 Path2D (按 props 引用 + zoom 状态缓存) */
function getInkPaths(shape: TLShape, zoomLevel: number, dark: boolean): InkPaths | null {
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
    pattern?: unknown
  }
  if (!props?.segments?.length) return null
  // pattern 填充不参与瓦片缓存（回退 DOM，避免重复绘制）
  if (props.fill === 'pattern') return null
  const allPoints = getPointsFromSegments(props.segments)
  if (!allPoints.length) return null
  const showAsComplete = props.isComplete || props.segments[props.segments.length - 1]?.type === 'straight'
  let sw = ((STROKE_SIZES[props.size || 'm'] ?? 3.5) + 1) * (props.scale || 1)
  const forceSolid = zoomLevel < 0.5 && zoomLevel < 1.5 / sw
  const dotAdjustment = zoomLevel < 0.2 ? 0 : 0.1
  if (!forceSolid && !props.isPen && props.dash === 'draw' && allPoints.length === 1) {
    sw += rng(shape.id)() * (sw / 6)
  }
  const zoomKey = (forceSolid ? 1 : 0) | (dotAdjustment === 0 ? 2 : 0) | (dark ? 4 : 0) | (showAsComplete ? 8 : 0)
  const propKey = String(zoomKey) + ':' + String(sw)
  let propMap = pathCache.get(props as unknown as object)
  if (!propMap) { propMap = new Map(); pathCache.set(props as unknown as object, propMap) }
  const cached = propMap.get(propKey)
  if (cached) { pathHits++; return cached }
  pathMisses++

  const theme = getDefaultColorTheme({ isDarkMode: dark })
  const colorKey = (props.color || 'black') as keyof typeof theme
  const inkColor = theme[colorKey]?.solid ?? '#000'
  const options = getFreehandOptions(props, sw, showAsComplete, forceSolid)
  let result: InkPaths

  if (!forceSolid && props.dash === 'draw') {
    const ink = new Path2D(svgInk(allPoints, options))
    let fill: Path2D | undefined
    let fillColor: string | undefined
    if (props.isClosed && props.fill && props.fill !== 'none' && allPoints.length > 1) {
      fill = new Path2D(getSvgPathFromStrokePoints(getStrokePoints(allPoints, options), props.isClosed))
      fillColor = fillStyleFor(props.fill, colorKey, theme)
    }
    result = { ink, inkMode: 'fill', fill, fillColor, inkColor, strokeWidth: sw, lineDash: null, isFilledDot: false, alpha: (props as unknown as { opacity?: number }).opacity }
  } else {
    const strokePoints = getStrokePoints(allPoints, options)
    const isDot = strokePoints.length < 2
    const d = isDot ? getDot(allPoints[0], 0) : getSvgPathFromStrokePoints(strokePoints, props.isClosed)
    const path = new Path2D(d)
    const fillKind = isDot || props.isClosed ? props.fill || 'none' : 'none'
    const fillColor = fillKind === 'none' ? undefined : fillStyleFor(fillKind, colorKey, theme)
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
      alpha: (props as unknown as { opacity?: number }).opacity,
    }
  }
  propMap.set(propKey, result)
  return result
}

function fillStyleFor(fill: string, colorKey: keyof ReturnType<typeof getDefaultColorTheme>, theme: ReturnType<typeof getDefaultColorTheme>): string {
  const c = theme[colorKey]
  if (fill === 'solid') return c?.semi ?? '#000'
  if (fill === 'semi') return theme.solid ?? '#000'
  if (fill === 'fill') return c?.fill ?? '#000'
  return c?.semi ?? '#000'
}

function paintPaths(ctx: CanvasRenderingContext2D, p: InkPaths & { alpha?: number }, alpha: number, erasing: boolean): void {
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

/** 白名单: 不支持的形状/填充回退给 DOM 渲染,避免重复绘制或失真 */
export function isCanvasInkSupported(shape: TLShape): boolean {
  if (shape.type !== 'draw') return false
  const p = shape.props as unknown as { fill?: string; dash?: string; opacity?: number }
  if (!p || !p.segments) return false
  if (p.fill === 'pattern') return false
  if (p.dash && !['draw', 'solid', 'dashed', 'dotted'].includes(p.dash)) return false
  return true
}

/** 供 PartialDrawShapeUtil.component 调用: Canvas 引擎接管受支持的 draw 形状 */
export function isCanvasShapeHidden(shape: TLShape): boolean {
  return mounted && isInkCanvasEnabled() && isCanvasInkSupported(shape)
}
/** Canvas 引擎是否已挂载（用于 React 订阅：挂载后隐藏 DOM 版笔迹） */
export function isInkCanvasActive(): boolean { return mounted }

// ======================= 瓦片引擎 =======================

const TILE_PX = 768
const MAX_TILE_BYTES = 96 * 1024 * 1024
const BUCKETS = [0.125, 0.177, 0.25, 0.354, 0.5, 0.707, 1, 1.414, 2, 2.5]
const TILE_PAD = 12 // 页面坐标下的额外裁剪余量

function pickBucket(zoom: number, dpr: number): number {
  const want = Math.max(0.01, zoom * dpr)
  for (const b of BUCKETS) if (b >= want - 1e-6) return b
  return BUCKETS[BUCKETS.length - 1]
}

type Tile = {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  /** 这张瓦片位图里实际绘制了哪些 shape id（供 drawFrame 精确判定哪些笔迹已由瓦片呈现，避免监听时序差漏画一帧） */
  shapeIds: Set<string>
  key: string
  band: number
  tx: number
  ty: number
  tilePage: number
  bucket: number
  lastUsed: number
  bytes: number
}

type Bounds = { minX: number; minY: number; maxX: number; maxY: number }
type BandGroup = { shapes: TLShape[]; afterId: TLShapeId | null; beforeId: TLShapeId | null; rank: number }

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

export function getInkCanvasStats(): Stats {
  return { ...stats, pathCacheHits: pathHits, pathCacheMisses: pathMisses, tiles: active ? active.tileCount() : 0, bitmapBytes: active ? active.tileByteCount() : 0 }
}

let mounted = false
let active: InkEngine | null = null

export function liveEraseBegin(): void { if (isInkCanvasEnabled()) active?.liveEraseBegin() }
export function liveEraseSegment(ax: number, ay: number, bx: number, by: number, widthPage: number): void { if (isInkCanvasEnabled()) active?.liveEraseSegment(ax, ay, bx, by, widthPage) }
export function liveEraseEnd(commit: boolean): void { active?.liveEraseEnd(commit) }
export function clearInkTiles(): void { active?.clearTiles() }

function boundsOfStrokes(strokes: EraseStroke[]): Bounds | null {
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

class InkEngine {
  private editor: Editor
  private container: HTMLElement
  private tiles = new Map<string, Tile>()
  private tileBytes = 0
  private scratch: HTMLCanvasElement
  private scratchCtx: CanvasRenderingContext2D | null
  private boundsCache = new Map<string, Bounds | null>()
  private bands: BandGroup[] = []
  private bandOf = new Map<string, number>()
  private orderMap = new Map<string, number>()
  private eraseShapesList: { id: string; order: number; strokes: EraseStroke[] }[] = []
  private bucket = 1
  private dark = false
  private tilePage = TILE_PX / 1
  private eraseStrokes: EraseStroke[] = []
  // live erase (during a partial erase gesture)
  private liveActive = false
  private liveStrokes: EraseStroke[] = []
  private liveBounds: Bounds | null = null
  private visibleKeys = new Set<string>()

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
    this.tiles.clear()
    this.tileBytes = 0
    stats.tileHits = 0; stats.tileBuilds = 0
  }

  /** shapes 在页面坐标系中的 AABB；按 id 缓存，存储变化时由 diff 失效 */
  private getBounds(id: string): Bounds | null {
    if (this.boundsCache.has(id)) return this.boundsCache.get(id) ?? null
    const b = this.editor.getShapePageBounds(id as TLShapeId)
    const out = b ? { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY } : null
    this.boundsCache.set(id, out)
    return out
  }

  private computeBands(): BandGroup[] {
    const all = this.editor.getCurrentPageRenderingShapesSorted()
    const bands: BandGroup[] = []
    let cur: TLShape[] = []
    let prevNon: TLShapeId | null = null
    let startRank = 0
    for (let i = 0; i < all.length; i++) {
      const s = all[i]
      if (isEraseShape(s)) continue
      if (isCanvasInkSupported(s)) {
        if (!cur.length) startRank = i
        cur.push(s)
      } else {
        if (cur.length) {
          bands.push({ shapes: cur, afterId: prevNon, beforeId: s.id, rank: startRank })
          cur = []
        }
        prevNon = s.id
      }
    }
    if (cur.length) bands.push({ shapes: cur, afterId: prevNon, beforeId: null, rank: startRank })
    this.bands = bands
    this.bandOf.clear()
    for (let bi = 0; bi < bands.length; bi++) for (const s of bands[bi].shapes) this.bandOf.set(s.id, bi)
    // 记录所有形状(含 dsh-erase)在 tldraw 渲染序列中的顺序, 供瓦片按创建先后顺序交错重放「画/擦」
    this.orderMap.clear()
    for (let i = 0; i < all.length; i++) this.orderMap.set(all[i].id, i)
    const eraseList: { id: string; order: number; strokes: EraseStroke[] }[] = []
    for (const s of this.editor.getCurrentPageShapes()) {
      if (s.type !== 'dsh-erase') continue
      const strokes = getEraseStrokes(s)
      if (strokes.length) eraseList.push({ id: s.id, order: this.orderMap.get(s.id) ?? all.length, strokes })
    }
    this.eraseShapesList = eraseList
    return bands
  }

  private collectEraseStrokes(): EraseStroke[] {
    const out: EraseStroke[] = []
    for (const s of this.editor.getCurrentPageShapes()) {
      if (s.type === 'dsh-erase') {
        for (const st of getEraseStrokes(s)) out.push(st)
      }
    }
    if (this.liveActive) for (const st of this.liveStrokes) out.push(st)
    return out
  }

  private tileKey(band: number, tx: number, ty: number, bucket: number) {
    return band + '|' + tx + ',' + ty + '|' + bucket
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
    while (this.tileBytes > MAX_TILE_BYTES && this.tiles.size > 1) {
      // 淘汰最久未用的非当前可见 tile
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

  /** 把一个完整 draw 形状绘制到指定 tile（保持该形状当前样式/透明度；不处理旧版遮罩——那种情况调用方应改用重建） */
  private drawShapeIntoTile(t: Tile, shape: TLShape, zoom: number, dark: boolean, eraseStrokes: EraseStroke[][] | null) {
    const ctx = t.ctx
    const x0 = t.tx * t.tilePage, y0 = t.ty * t.tilePage
    const b = t.bucket
    const paths = getInkPaths(shape, zoom, dark)
    if (!paths) return
    const m = this.editor.getShapePageTransform(shape.id)
    if (!m) return
    const alpha = typeof paths.alpha === 'number' ? paths.alpha : 1
    const legacy = getMasksOf(shape)
    if (legacy.length && this.scratchCtx) {
      // 旧版 per-shape mask：先在 scratch 里绘制并擦除，再合成到 tile（仅在迁移前短暂使用）
      const sc = this.scratchCtx
      sc.setTransform(1, 0, 0, 1, 0, 0)
      sc.globalCompositeOperation = 'source-over'
      sc.globalAlpha = 1
      sc.clearRect(0, 0, TILE_PX, TILE_PX)
      sc.setTransform(b * m.a, b * m.b, b * m.c, b * m.d, -x0 * b + b * m.e, -y0 * b + b * m.f)
      paintPaths(sc, paths, alpha, false)
      sc.globalCompositeOperation = 'destination-out'
      sc.strokeStyle = '#000'
      sc.lineCap = 'round'
      sc.lineJoin = 'round'
      for (const mm of legacy) {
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
      return
    }
    ctx.setTransform(b * m.a, b * m.b, b * m.c, b * m.d, -x0 * b + b * m.e, -y0 * b + b * m.f)
    paintPaths(ctx, paths, alpha, false)
  }

  /** 将当前手势的实时擦除轨迹以 destination-out 打到指定瓦片上下文（用于新建瓦片补洞） */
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

  /** 在已设定好「页面→画布像素」变换的 ctx 上直接画一条笔迹（矢量热层用） */
  private drawShapeVectorOnBand(ctx: CanvasRenderingContext2D, shape: TLShape, zoom: number, dark: boolean, grey: boolean) {
    const m = this.editor.getShapePageTransform(shape.id)
    if (!m) return
    const paths = getInkPaths(shape, zoom, dark)
    if (!paths) return
    const alpha = typeof paths.alpha === 'number' ? paths.alpha : 1
    ctx.save()
    ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f)
    paintPaths(ctx, paths, grey ? 1 : alpha, grey)
    ctx.restore()
  }

  private buildTile(bandIdx: number, tx: number, ty: number, bucket: number, tilePage: number, zoom: number, dark: boolean): Tile {
    const key = this.tileKey(bandIdx, tx, ty, bucket)
    const existing = this.tiles.get(key)
    const now = performance.now()
    if (existing) {
      existing.lastUsed = now
      this.tiles.delete(key); this.tiles.set(key, existing)
      stats.tileHits++
      return existing
    }
    stats.tileBuilds++
    const canvas = document.createElement('canvas')
    canvas.width = TILE_PX
    canvas.height = TILE_PX
    const ctx = canvas.getContext('2d')!
    const tile: Tile = { canvas, ctx, key, band: bandIdx, tx, ty, tilePage, bucket, lastUsed: now, bytes: TILE_PX * TILE_PX * 4, shapeIds: new Set<string>() }
    const x0 = tx * tilePage, y0 = ty * tilePage, x1 = x0 + tilePage, y1 = y0 + tilePage
    const band = this.bands[bandIdx]
    if (band) {
      // 按创建先后顺序交错重放「画笔迹」与「擦除痕」，保证后写的笔迹画在老擦痕之上，不会被老擦痕抹掉
      type Ev =
        | { order: number; kind: 'draw'; shape: TLShape }
        | { order: number; kind: 'erase'; strokes: EraseStroke[] }
      const events: Ev[] = []
      for (const shape of band.shapes) {
        const props = shape.props as unknown as { isComplete?: boolean }
        if (props.isComplete === false || this.hotSet.has(shape.id)) continue // 书写中或近期热笔段由矢量热层直绘
        const bd = this.getBounds(shape.id)
        if (!bd) continue
        if (bd.maxX + TILE_PAD < x0 || bd.minX - TILE_PAD > x1 || bd.maxY + TILE_PAD < y0 || bd.minY - TILE_PAD > y1) continue
        events.push({ order: this.orderMap.get(shape.id) ?? 0, kind: 'draw', shape })
      }
      for (const es of this.eraseShapesList) {
        // 过滤出与该瓦片相交的擦除轨迹；一条擦除痕内部各段都按该擦除痕的 order 施加
        const inTile: EraseStroke[] = []
        for (const s of es.strokes) {
          const r = s.w / 2
          let sminX = Infinity, sminY = Infinity, smaxX = -Infinity, smaxY = -Infinity
          for (let i = 0; i + 1 < s.pts.length; i += 2) {
            const px = s.pts[i], py = s.pts[i + 1]
            if (px - r < sminX) sminX = px - r
            if (py - r < sminY) sminY = py - r
            if (px + r > smaxX) smaxX = px + r
            if (py + r > smaxY) smaxY = py + r
          }
          if (smaxX < x0 || sminX > x1 || smaxY < y0 || sminY > y1) continue
          inTile.push(s)
        }
        if (inTile.length) events.push({ order: es.order, kind: 'erase', strokes: inTile })
      }
      events.sort((a, b) => a.order - b.order)
      for (const ev of events) {
        if (ev.kind === 'draw') {
          this.drawShapeIntoTile(tile, ev.shape, zoom, dark, null)
          tile.shapeIds.add(ev.shape.id)
        } else {
          ctx.setTransform(bucket, 0, 0, bucket, -x0 * bucket, -y0 * bucket)
          ctx.globalAlpha = 1
          ctx.globalCompositeOperation = 'destination-out'
          ctx.strokeStyle = '#000'
          ctx.lineCap = 'round'
          ctx.lineJoin = 'round'
          for (const s of ev.strokes) {
            ctx.lineWidth = s.w
            ctx.beginPath()
            ctx.moveTo(s.pts[0], s.pts[1])
            for (let i = 2; i + 1 < s.pts.length; i += 2) ctx.lineTo(s.pts[i], s.pts[i + 1])
            ctx.stroke()
          }
          ctx.globalCompositeOperation = 'source-over'
          ctx.setTransform(1, 0, 0, 1, 0, 0)
        }
      }
    }
    if (this.liveActive && this.liveStrokes.length) this.applyLiveStrokesToCtx(ctx, x0, y0, bucket)
    this.tiles.set(key, tile)
    this.tileBytes += tile.bytes
    return tile
  }

  /** 增量烘焙：一条完整的新笔迹（无旧版 mask）直接叠加到已存在的相交 tile 上 */
  private bakeShapeIntoTiles(shape: TLShape, zoom: number, dark: boolean) {
    if (getMasksOf(shape).length) {
      const b = this.getBounds(shape.id)
      this.invalidateTilesInBounds(b)
      return
    }
    const bandIdx = this.bandOf.get(shape.id)
    if (bandIdx == null) return
    const b = this.getBounds(shape.id)
    if (!b) return
    for (const t of this.tiles.values()) {
      if (t.band !== bandIdx) continue
      const px0 = t.tx * t.tilePage, py0 = t.ty * t.tilePage
      if (px0 + t.tilePage < b.minX - TILE_PAD || px0 > b.maxX + TILE_PAD || py0 + t.tilePage < b.minY - TILE_PAD || py0 > b.maxY + TILE_PAD) continue
      this.drawShapeIntoTile(t, shape, zoom, dark, null)
    }
  }

  // ---------- store diff handling ----------
  private handleDiff(entry: { changes?: { added?: Record<string, TLShape>; updated?: Record<string, [TLShape, TLShape]>; removed?: Record<string, TLShape> } }) {
    const changes = entry?.changes as
      | { added?: Record<string, TLShape>; updated?: Record<string, [TLShape, TLShape]>; removed?: Record<string, TLShape> }
      | undefined
    if (!changes) return
    const ed = this.editor
    let structuralClear = false
    let needBands = false
    const invalidateBounds: (Bounds | null)[] = []

    const handleAdded = (s: TLShape) => {
      if (!s || s.typeName !== 'shape') return
      this.boundsCache.delete(s.id)
      if (isEraseShape(s)) {
        this.flushHotVec()
        needBands = true
        return
      }
      if (isCanvasInkSupported(s)) {
        needBands = true
        const p = s.props as unknown as { isComplete?: boolean }
        if (p.isComplete === false) return // 正在书写，直接绘制
        this.addHotVec(String(s.id))
      } else {
        structuralClear = true
      }
    }
    const handleRemoved = (s: TLShape) => {
      if (!s || s.typeName !== 'shape') return
      this.removeHotVec(String(s.id))
      const oldB = this.boundsCache.get(s.id)
      this.boundsCache.delete(s.id)
      if (isEraseShape(s)) {
        if (!this.liveActive) {
          this.flushHotVec()
          needBands = true
        }
        return
      }
      if (isCanvasInkSupported(s)) {
        needBands = true
        if (this.liveActive) return // 擦除手势中整条擦光删除：洞已在瓦片里
        // 旧边界取删除前缓存；没有缓存则保守清空瓦片
        invalidateBounds.push(oldB === undefined ? null : oldB)
      } else {
        structuralClear = true
      }
    }
    const handleUpdated = (from: TLShape, to: TLShape) => {
      if (!to || to.typeName !== 'shape') return
      const cachedOld: Bounds | null | undefined = this.boundsCache.get(to.id)
      this.boundsCache.delete(to.id)
      if (isEraseShape(to)) {
        if (!this.liveActive) this.flushHotVec()
        needBands = true
        return
      }
      if (isCanvasInkSupported(to)) {
        needBands = true
        const f = from?.props as unknown as { isComplete?: boolean } | undefined
        const t = to.props as unknown as { isComplete?: boolean } | undefined
        const wasComplete = f?.isComplete !== false
        const nowComplete = t?.isComplete !== false
        if (!wasComplete && nowComplete) {
          // 刚完成的笔段（含长笔被 tldraw 600 点上限切出的前半段）进入热矢量层直绘，不切瓦片位图
          this.addHotVec(String(to.id))
        } else if (wasComplete && nowComplete && !this.hotSet.has(String(to.id))) {
          // 已有形状的属性/几何/位置变化：失效旧+新范围
          // 旧边界优先取缓存（最后一次绘制时算过）；没有缓存则保守清空全部瓦片
          invalidateBounds.push(cachedOld === undefined ? null : cachedOld)
          const bp = this.editor.getShapePageBounds(to.id)
          if (bp) invalidateBounds.push({ minX: bp.minX, minY: bp.minY, maxX: bp.maxX, maxY: bp.maxY })
        }
        // incomplete -> incomplete: 只是新增采样点，直接绘制路径更新即可
      } else {
        structuralClear = true
      }
    }

    for (const id in changes.added || {}) handleAdded((changes.added as Record<string, TLShape>)[id])
    for (const id in changes.removed || {}) handleRemoved((changes.removed as Record<string, TLShape>)[id])
    for (const id in changes.updated || {}) {
      const pair = (changes.updated as Record<string, [TLShape, TLShape]>)[id]
      if (Array.isArray(pair)) handleUpdated(pair[0], pair[1])
    }
    if (structuralClear) {
      this.clearTiles()
      return
    }
    // 形状 z 顺序/类型变化时 bands 可能变化；重算 bands 映射
    const bandsChanged = needBands
    if (bandsChanged) this.computeBands()
    for (const b of invalidateBounds) {
      if (!b) { this.clearTiles(); break }
      this.invalidateTilesInBounds(b)
    }
  }

  // ---------- 热矢量笔段层（新完成的笔段暂不走瓦片，避免位图切换闪一下） ----------
  private hotVecIds: string[] = []
  private hotSet = new Set<string>()
  private readonly HOT_VEC_CAP = 40

  private addHotVec(id: string) {
    if (this.hotSet.has(id)) return
    this.hotSet.add(id)
    this.hotVecIds.push(id)
    while (this.hotVecIds.length > this.HOT_VEC_CAP) {
      const oldId = this.hotVecIds.shift()!
      this.hotSet.delete(oldId)
      // 先移出热集再失效相交瓦片，下一帧 rebuild 即把它烘进瓦片
      const b = this.getBounds(oldId)
      this.invalidateTilesInBounds(b || null)
    }
  }

  private removeHotVec(id: string) {
    if (!this.hotSet.delete(id)) return
    const i = this.hotVecIds.indexOf(id)
    if (i >= 0) this.hotVecIds.splice(i, 1)
  }

  /** 擦除开始或擦痕变更时：把热层笔迹交还瓦片并清空瓦片缓存重建 */
  private flushHotVec() {
    this.hotVecIds.length = 0
    this.hotSet.clear()
    this.clearTiles()
  }

  // ---------- live erase ----------
  liveEraseBegin() {
    // 先让热矢量笔段入瓦片再开始擦除，确保实时打洞作用在所有可见墨迹上
    this.flushHotVec()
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
    // 直接在当前瓦片上打洞（不写 store，不重建瓦片）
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

  liveEraseEnd(commit: boolean) {
    if (!this.liveActive) return
    this.liveActive = false
    this.liveStrokes = []
    const bounds = this.liveBounds
    this.liveBounds = null
    if (!commit) {
      // 取消：把打洞过的瓦片作废重建
      this.invalidateTilesInBounds(bounds)
    }
    // commit: 打洞保留；调用方随后创建擦除痕形状，瓦片与之一致
  }

  // ---------- drawing ----------
  private rafId = 0
  private dirty = true
  private bandCanvases: HTMLCanvasElement[] = []
  private renderTimes: number[] = []
  private lastFrameAt = 0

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
      // 极端情况下清空缓存，保证下一帧可恢复
      this.clearTiles()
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

  /** 同步 band 画布尺寸到整数瓦片网格：同一 bucket 内 backing 像素与 CSS 尺寸恒定，不随缩放取整抖动 */
  private syncBandGridCanvas(
    c: HTMLCanvasElement, bx0: number, by0: number, tilePage: number,
    txCount: number, tyCount: number, zIndex: number,
  ) {
    const pw = txCount * TILE_PX
    const ph = tyCount * TILE_PX
    const bwPage = txCount * tilePage
    const bhPage = tyCount * tilePage
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph }
    const sl = bx0 + 'px', st = by0 + 'px', sw = bwPage + 'px', sh = bhPage + 'px', sz = String(zIndex)
    if (c.style.left !== sl) c.style.left = sl
    if (c.style.top !== st) c.style.top = st
    if (c.style.width !== sw) c.style.width = sw
    if (c.style.height !== sh) c.style.height = sh
    if (c.style.zIndex !== sz) c.style.zIndex = sz
  }

  drawFrame() {
    const ed = this.editor
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const zoom = ed.getZoomLevel()
    const dark = ed.user.getIsDarkMode()
    const bucket = pickBucket(zoom, dpr)
    if (bucket !== this.bucket || dark !== this.dark) {
      this.clearTiles()
      this.bucket = bucket
      this.dark = dark
      this.tilePage = TILE_PX / bucket
    }
    this.eraseStrokes = this.collectEraseStrokes()
    const bands = this.computeBands()
    const vpB = ed.getViewportPageBounds()
    const tilePage = this.tilePage
    const host = this.ensureBands(bands.length)
    if (!host) return
    const zById = new Map<string, number>()
    for (const el of host.querySelectorAll('[data-shape-id]')) {
      const id = el.getAttribute('data-shape-id')
      if (id && !zById.has(id)) {
        const z = Number.parseFloat((el as HTMLElement).style.zIndex)
        if (Number.isFinite(z)) zById.set(id, z)
      }
    }
    const allZ = [...zById.values()]
    const minZ = allZ.length ? Math.min(...allZ) - 1 : 0
    const maxZ = allZ.length ? Math.max(...allZ) + 1 : 1000
    const zOf = (id: TLShapeId | null, fallback: number) => (id ? zById.get(id) : undefined) ?? fallback

    const erasing = new Set<string>(ed.getErasingShapeIds() as string[])
    // 画布原点对齐到瓦片整数网格，覆盖当前视口外扩约 1~2 瓦片
    const tx0 = Math.floor(vpB.minX / tilePage) - 1
    const ty0 = Math.floor(vpB.minY / tilePage) - 1
    const txCount = Math.max(1, Math.min(24, (Math.floor(vpB.maxX / tilePage) + 2) - tx0))
    const tyCount = Math.max(1, Math.min(24, (Math.floor(vpB.maxY / tilePage) + 2) - ty0))
    const bx0 = tx0 * tilePage, by0 = ty0 * tilePage
    const padPage = tilePage
    const visB = { minX: vpB.minX - padPage, minY: vpB.minY - padPage, maxX: vpB.maxX + padPage, maxY: vpB.maxY + padPage }
    this.visibleKeys.clear()

    let drawn = 0, culled = 0
    for (let bi = 0; bi < bands.length; bi++) {
      const bg = bands[bi]
      const c = this.bandCanvases[bi]
      const zLo = zOf(bg.afterId, minZ), zHi = zOf(bg.beforeId, maxZ)
      this.syncBandGridCanvas(c, bx0, by0, tilePage, txCount, tyCount, (zLo + zHi) / 2)
      const ctx = c.getContext('2d')
      if (!ctx) continue
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.globalAlpha = 1
      ctx.globalCompositeOperation = 'source-over'
      ctx.clearRect(0, 0, c.width, c.height)

      // 1) 瓦片：1:1 原图像素直贴到整数像素坐标（不带缩放参数 → 不做双线性插值重采样，彻底消除缩放抖动和拼接缝）
      const drawnInTiles = new Set<string>()
      for (let iy = 0; iy < tyCount; iy++) {
        for (let ix = 0; ix < txCount; ix++) {
          const tx = tx0 + ix, ty = ty0 + iy
          const key = this.tileKey(bi, tx, ty, bucket)
          this.visibleKeys.add(key)
          const tile = this.buildTile(bi, tx, ty, bucket, tilePage, zoom, dark)
          ctx.drawImage(tile.canvas, ix * TILE_PX, iy * TILE_PX)
          for (const id of tile.shapeIds) drawnInTiles.add(id)
        }
      }

      // 2) 矢量热层：正在书写的未完成笔迹 + 近期刚完成的热笔段，统一在同一画布同一像素变换下矢量直绘
      ctx.setTransform(bucket, 0, 0, bucket, -tx0 * TILE_PX, -ty0 * TILE_PX)
      for (const s of bg.shapes) {
        const p = s.props as unknown as { isComplete?: boolean }
        // 以本帧瓦片实际绘制的集合为准兜底：凡瓦片没画的笔迹（含刚变 complete 但异步 handleDiff 尚未执行的）都在此矢量补画，绝不漏一帧
        if (p.isComplete !== false && !this.hotSet.has(s.id) && drawnInTiles.has(s.id)) continue
        this.drawShapeVectorOnBand(ctx, s, zoom, dark, erasing.has(s.id))
      }

      // 3) 整笔擦除的灰色提示覆盖在彩色墨迹之上（不透明灰，完全遮住原墨迹轮廓）
      if (erasing.size) {
        for (const s of bg.shapes) {
          if (!erasing.has(s.id) || (s.props as unknown as { isComplete?: boolean }).isComplete === false || this.hotSet.has(s.id) || !drawnInTiles.has(s.id)) continue
          this.drawShapeVectorOnBand(ctx, s, zoom, dark, true)
        }
        // 非 draw 形状的灰色提示由 tldraw DOM 自己画（erasing 样式）
      }
      // 统计
      for (const s of bg.shapes) {
        const bd = this.getBounds(s.id)
        if (!bd || bd.maxX < visB.minX || bd.minX > visB.maxX || bd.maxY < visB.minY || bd.minY > visB.maxY) culled++
        else drawn++
      }
    }
    stats.bands = bands.length
    stats.drawnShapes = drawn
    stats.culledShapes = culled
    this.evictIfNeeded()
  }

  dispose() {
    if (this.rafId) cancelAnimationFrame(this.rafId)
    for (const c of this.bandCanvases) c.remove()
    this.bandCanvases.length = 0
    this.clearTiles()
  }
}

export function mountInkCanvas(editor: Editor): () => void {
  const engine = new InkEngine(editor)
  active = engine
  mounted = true

  // 初次挂载时让 draw 形状重新渲染以隐藏 DOM 版本
  try { window.dispatchEvent(new CustomEvent('dsh-ink-canvas-change', { detail: { enabled: true } })) } catch {}

  const unsubStore = editor.store.listen((entry) => {
    try { engine['handleDiff'](entry as never) } catch (err) { console.warn('[inkCanvas] diff error', err); engine.clearTiles() }
    engine.schedule()
  }, { scope: 'all', source: 'all' })

  let mutationObs: MutationObserver | null = null
  const host = engine['findHost']()
  if (host && typeof MutationObserver !== 'undefined') {
    // 只关心 host 的子节点变化（React 重排 DOM 后确保 canvas 仍挂载）
    mutationObs = new MutationObserver((records) => {
      if (!isInkCanvasEnabled()) return
      // 核心防线：若 React 在重排 .tl-shapes 时把我们的 band <canvas> 摘下，必须在浏览器绘制前的
      // 微任务里立即同步插回并重画——绝不等下一帧 rAF（否则中间会漏出一整帧空白 = 用户看到的闪一下）。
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

  ;(globalThis as Record<string, unknown>).__inkCanvasStats = getInkCanvasStats
  ;(globalThis as Record<string, unknown>).__inkCanvasResetStats = () => { resetStats(); engine['renderTimes'].length = 0 }
  ;(globalThis as Record<string, unknown>).__inkCanvasSetEnabled = setInkCanvasEnabled
  ;(globalThis as Record<string, unknown>).__inkCanvasIsEnabled = isInkCanvasEnabled
  ;(globalThis as Record<string, unknown>).__clearInkTiles = clearInkTiles
  ;(globalThis as Record<string, unknown>).__setRenderMode = setRenderMode
  ;(globalThis as Record<string, unknown>).__getRenderMode = getRenderMode
  ;(globalThis as Record<string, unknown>).__inkEngine = engine

  engine.schedule()
  return () => {
    mounted = false
    if (active === engine) active = null
    unsubStore()
    window.removeEventListener('resize', onResize)
    window.removeEventListener('dsh-ink-canvas-change', onResize as EventListener)
    document.removeEventListener('visibilitychange', onVis)
    mutationObs?.disconnect()
    engine.dispose()
    try { window.dispatchEvent(new CustomEvent('dsh-ink-canvas-change', { detail: { enabled: false } })) } catch {}
  }
}
