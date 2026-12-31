// Canvas 墨迹渲染层 (v1.3.0)
// 策略:
//  1. 直接复用 tldraw 3.15.6 自身的 freehand/path 生成模块(dist-esm 内部构建产物,
//     含 patch-tldraw.mjs 的 streamline 调优),把 tldraw 的 SVG path d 字符串转成 Path2D,
//     实现与 DOM/SVG 渲染几乎像素等价的墨迹(压感、dash、fill、dot 抖动完全一致)。
//  2. 在 .tl-html-layer.tl-shapes 内按 draw 形状的连续 z 段("band")插入 canvas 元素,
//     与便签/文字/图形等非 draw 形状保持严格 z-order 交错。
//  3. Path2D 按 shape.props 引用缓存;带 dshMasks 的笔迹绘制到形状局部坐标的离屏 canvas,
//     用 destination-out 描边擦除后缓存位图;平移/局部缩放时缓存命中,仅 drawImage。
//  4. store.listen 标脏 + rAF 单帧重绘,空闲零重绘。
//  5. toSvg/toImage 仍走 PartialDrawShapeUtil.toSvg,导出/撤销/备份完全不变。
// 归因: 内部模块算法来自 tldraw (Apache-2.0),本项目 NOTICE.md 已声明。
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

const ENABLED_KEY = 'dsh-ink-canvas-v1'
const CHANGE_EVENT = 'dsh-ink-canvas-change'
const MASK_KEY = 'dshMasks'

export function isInkCanvasEnabled(): boolean {
  // 默认关闭:benchmark 显示当前 144Hz 下 SVG 已接近刷新上限,Canvas 无净收益;
  // 保留 Canvas 作为实验开关,由 setInkCanvasEnabled(true) 显式开启。
  try { return localStorage.getItem(ENABLED_KEY) === '1' } catch { return false }
}

export function setInkCanvasEnabled(v: boolean): void {
  try { localStorage.setItem(ENABLED_KEY, v ? '1' : '0') } catch {}
  try { window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { enabled: v } })) } catch {}
}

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
  /** svgInk 生成闭合轮廓→fill;solid/dashed/dotted 生成中心线→stroke */
  inkMode: 'fill' | 'stroke'
  fill?: Path2D
  fillColor?: string
  inkColor: string
  strokeWidth: number
  lineDash: number[] | null
  isFilledDot: boolean
}

const pathCache = new WeakMap<object, Map<string, InkPaths>>()
const maskBitmapCache = new Map<string, MaskBitmap>()
let pathHits = 0
let pathMisses = 0

type MaskBitmap = {
  canvas: HTMLCanvasElement
  x: number
  y: number
  w: number
  h: number
  raster: number
  bytes: number
}

const MAX_BITMAP_BYTES = 72 * 1024 * 1024
let bitmapBytes = 0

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
  }
  if (!props?.segments?.length) return null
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
    result = { ink, inkMode: 'fill', fill, fillColor, inkColor, strokeWidth: sw, lineDash: null, isFilledDot: false }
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

function paintPaths(ctx: CanvasRenderingContext2D, p: InkPaths, alpha: number, erasing: boolean): void {
  ctx.globalAlpha = alpha
  if (p.fill && p.fillColor) {
    ctx.fillStyle = erasing ? '#8b8b8b' : p.fillColor
    ctx.fill(p.fill)
  }
  if (p.isFilledDot || p.inkMode === 'fill') {
    ctx.fillStyle = erasing ? '#8b8b8b' : p.inkColor
    ctx.fill(p.ink)
    return
  }
  ctx.strokeStyle = erasing ? '#8b8b8b' : p.inkColor
  ctx.lineWidth = p.strokeWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.setLineDash(p.lineDash || [])
  ctx.stroke(p.ink)
  ctx.setLineDash([])
}

/** 白名单: 不支持的形状/填充/裁剪回退给 DOM 渲染,避免重复绘制或失真 */
export function isCanvasInkSupported(shape: TLShape): boolean {
  if (shape.type !== 'draw') return false
  const p = shape.props as unknown as { fill?: string; dash?: string; opacity?: number }
  if (!p || !p.segments) return false
  if (p.fill === 'pattern') return false // SVG hash pattern defs 未在 Canvas 重现
  if (p.dash && !['draw', 'solid', 'dashed', 'dotted'].includes(p.dash)) return false
  return true
}

/** 供 PartialDrawShapeUtil.component 调用: Canvas 启用且形状被接管时隐藏 DOM draw 渲染 */
export function isCanvasShapeHidden(shape: TLShape): boolean {
  return isInkCanvasEnabled() && isCanvasInkSupported(shape)
}

function getShapeBoundsLocal(shape: TLShape): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const props = shape.props as unknown as { segments?: { points?: { x: number; y: number }[] }[]; size?: string; scale?: number }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const seg of props?.segments || []) {
    for (const pt of seg.points || []) {
      if (pt.x < minX) minX = pt.x
      if (pt.y < minY) minY = pt.y
      if (pt.x > maxX) maxX = pt.x
      if (pt.y > maxY) maxY = pt.y
    }
  }
  if (!Number.isFinite(minX)) return null
  const sw = ((STROKE_SIZES[props.size || 'm'] ?? 3.5) + 1) * (props.scale || 1)
  const pad = 0.6 * sw + Math.max(4, sw * 0.6)
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad }
}

/** 带遮罩笔迹的离屏缓存:局部坐标渲染 + destination-out 擦除 + LRU 内存上限 */
function getMaskedBitmap(
  shape: TLShape,
  paths: InkPaths,
  masks: MaskStroke[],
  raster: number,
  dark: boolean,
  cacheKey: string,
  alpha: number,
  erasing: boolean,
): MaskBitmap | null {
  const hit = maskBitmapCache.get(cacheKey)
  if (hit) {
    // 命中时刷新 LRU 顺序
    maskBitmapCache.delete(cacheKey)
    maskBitmapCache.set(cacheKey, hit)
    return hit
  }
  const bounds = getShapeBoundsLocal(shape)
  if (!bounds) return null
  let w = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) * raster))
  let h = Math.max(1, Math.ceil((bounds.maxY - bounds.minY) * raster))
  let r = raster
  // 限制单张离屏画布尺寸,避免超长笔迹分配过大位图
  const maxSide = 2048
  if (w > maxSide || h > maxSide) {
    r *= Math.min(maxSide / w, maxSide / h)
    w = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) * r))
    h = Math.max(1, Math.ceil((bounds.maxY - bounds.minY) * r))
  }
  const bytes = w * h * 4
  while (bitmapBytes + bytes > MAX_BITMAP_BYTES && maskBitmapCache.size) {
    const firstKey = maskBitmapCache.keys().next().value as string
    const old = maskBitmapCache.get(firstKey)
    if (old) bitmapBytes -= old.bytes
    maskBitmapCache.delete(firstKey)
  }
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.translate(-bounds.minX * r, -bounds.minY * r)
  ctx.scale(r, r)
  paintPaths(ctx, paths, alpha, erasing)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'destination-out'
  ctx.strokeStyle = '#000'
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const m of masks) {
    ctx.lineWidth = m.w
    ctx.beginPath()
    ctx.moveTo(m.pts[0], m.pts[1])
    for (let i = 2; i + 1 < m.pts.length; i += 2) ctx.lineTo(m.pts[i], m.pts[i + 1])
    ctx.stroke()
  }
  ctx.globalCompositeOperation = 'source-over'
  const bmp: MaskBitmap = { canvas, x: bounds.minX, y: bounds.minY, w: bounds.maxX - bounds.minX, h: bounds.maxY - bounds.minY, raster: r, bytes }
  maskBitmapCache.set(cacheKey, bmp)
  bitmapBytes += bytes
  return bmp
}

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
}

const stats: Stats = {
  enabled: false, frames: 0, dirtyRedraws: 0, avgRenderMs: 0, p95RenderMs: 0, lastRenderMs: 0,
  pathCacheHits: 0, pathCacheMisses: 0, bitmapCacheHits: 0, bitmapCacheMisses: 0,
  bitmapBytes: 0, bands: 0, drawnShapes: 0, culledShapes: 0, skippedFallback: 0,
}

function resetStats() {
  stats.frames = 0; stats.dirtyRedraws = 0; stats.avgRenderMs = 0; stats.p95RenderMs = 0
  stats.lastRenderMs = 0; pathHits = 0; pathMisses = 0
  stats.bitmapCacheHits = 0; stats.bitmapCacheMisses = 0
  stats.drawnShapes = 0; stats.culledShapes = 0; stats.skippedFallback = 0
}

export function getInkCanvasStats(): Stats {
  return { ...stats, pathCacheHits: pathHits, pathCacheMisses: pathMisses, bitmapBytes, enabled: isInkCanvasEnabled() }
}

export function mountInkCanvas(editor: Editor): () => void {
  let disposed = false
  let rafId = 0
  let dirty = true
  let enabled = isInkCanvasEnabled()
  let lastZoomState = ''
  const bands: HTMLCanvasElement[] = []
  const renderTimes: number[] = []
  let host: HTMLElement | null = null
  let resizeObs: ResizeObserver | null = null
  let mutationObs: MutationObserver | null = null

  const container = editor.getContainer()
  const findHost = (): HTMLElement | null =>
    (container.querySelector('.tl-html-layer.tl-shapes') as HTMLElement | null) ||
    (container.querySelector('.tl-canvas') as HTMLElement | null)

  const canvasWidth = () => {
    const c = container.querySelector('.tl-canvas') as HTMLElement | null
    return Math.max(1, Math.round((c || container).clientWidth))
  }
  const canvasHeight = () => {
    const c = container.querySelector('.tl-canvas') as HTMLElement | null
    return Math.max(1, Math.round((c || container).clientHeight))
  }

  function makeCanvas(): HTMLCanvasElement {
    const c = document.createElement('canvas')
    c.className = 'dsh-ink-canvas'
    c.setAttribute('data-testid', 'dsh-ink-canvas')
    c.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;'
    return c
  }

  // 画布位于 .tl-html-layer 内,继承 tldraw 的相机 transform,因此使用「页面坐标」而非屏幕坐标。
  // 只覆盖当前视口在页面坐标中的矩形,backing store 约等于 屏幕像素 × dpr。
  function syncCanvasSize(c: HTMLCanvasElement, vp: { x: number; y: number; w: number; h: number }, zoom: number, dpr: number, zIndex: number) {
    const pad = 16 / Math.max(0.05, zoom)
    const x = vp.x - pad, y = vp.y - pad, w = vp.w + pad * 2, h = vp.h + pad * 2
    const scale = Math.min(3, zoom * dpr)
    const pw = Math.max(1, Math.min(4096, Math.round(w * scale)))
    const ph = Math.max(1, Math.min(4096, Math.round(h * scale)))
    if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph }
    c.style.left = x + 'px'
    c.style.top = y + 'px'
    c.style.width = w + 'px'
    c.style.height = h + 'px'
    c.style.zIndex = String(zIndex)
    return { x, y, scaleX: pw / w, scaleY: ph / h }
  }

  function hideAll() {
    for (const c of bands) { c.style.display = 'none' }
  }

  function schedule() {
    dirty = true
    if (!rafId && !disposed) rafId = requestAnimationFrame(tick)
  }

  function tick() {
    rafId = 0
    if (disposed) return
    enabled = isInkCanvasEnabled()
    stats.enabled = enabled
    if (!enabled) {
      hideAll()
      dirty = false
      return
    }
    if (!dirty) return
    dirty = false
    try { drawFrame() } catch (err) {
      console.warn('[inkCanvas] draw error', err)
      // 出错时回退 SVG,保证不白屏
      setInkCanvasEnabled(false)
      hideAll()
    }
  }

  function ensureBands(count: number) {
    host = findHost()
    if (!host) return
    while (bands.length < count) {
      const c = makeCanvas()
      bands.push(c)
    }
    while (bands.length > count) {
      const c = bands.pop()!
      c.remove()
    }
    for (const c of bands) {
      if (c.parentNode !== host) host.appendChild(c)
      if (c.style.display === 'none') c.style.display = ''
    }
  }

  function drawFrame() {
    const t0 = performance.now()
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const zoom = editor.getZoomLevel()
    const isDark = editor.user.getIsDarkMode()
    const zoomKey = `${zoom < 0.5}|${zoom < 0.2}|${isDark}`
    if (zoomKey !== lastZoomState) {
      // 缩放档切换时释放旧位图缓存(Path2D 仍按 props+zoomKey 复用)
      if (lastZoomState) {
        for (const b of maskBitmapCache.values()) bitmapBytes -= b.bytes
        maskBitmapCache.clear()
      }
      lastZoomState = zoomKey
    }
    const shapes = editor.getCurrentPageRenderingShapesSorted()
    const erasing = new Set<TLShapeId>(editor.getErasingShapeIds())
    const vp = editor.getViewportPageBounds()
    const vpPad = 8 / Math.max(0.01, zoom)

    // 按 draw 连续段分 band,记录相邻的非 draw 形状(用于计算精确 CSS z-index)
    type BandShapes = { shapes: TLShape[]; afterId: TLShapeId | null; beforeId: TLShapeId | null; rank: number }
    const bandGroups: BandShapes[] = []
    let current: TLShape[] = []
    let bandStartRank = 0
    let prevNonDraw: TLShapeId | null = null
    for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i]
      if (isCanvasInkSupported(s)) {
        if (!current.length) bandStartRank = i
        current.push(s)
      } else if (current.length) {
        bandGroups.push({ shapes: current, afterId: prevNonDraw, beforeId: s.id, rank: bandStartRank })
        current = []
        prevNonDraw = s.id
      } else {
        prevNonDraw = s.id
      }
    }
    if (current.length) bandGroups.push({ shapes: current, afterId: prevNonDraw, beforeId: null, rank: bandStartRank })

    // canvas 继承 .tl-html-layer 的相机 transform,用 CSS z-index 与 DOM 形状严格交错
    host = findHost()
    if (!host) return
    ensureBands(bandGroups.length)
    const zById = new Map<TLShapeId, number>()
    for (const el of host.querySelectorAll('[data-shape-id]')) {
      const id = el.getAttribute('data-shape-id')
      if (id && !zById.has(id as TLShapeId)) {
        const z = Number.parseFloat((el as HTMLElement).style.zIndex)
        if (Number.isFinite(z)) zById.set(id as TLShapeId, z)
      }
    }
    const allZ = [...zById.values()]
    const minZ = allZ.length ? Math.min(...allZ) - 1 : 0
    const maxZ = allZ.length ? Math.max(...allZ) + 1 : 1000
    const zOf = (id: TLShapeId | null, fallback: number) =>
      (id ? zById.get(id) : undefined) ?? fallback

    for (let bi = 0; bi < bandGroups.length; bi++) {
      const bg = bandGroups[bi]
      const c = bands[bi]
      const zLo = zOf(bg.afterId, minZ)
      const zHi = zOf(bg.beforeId, maxZ)
      const bandZ = (zLo + zHi) / 2
      const geom = syncCanvasSize(c, vp, zoom, dpr, bandZ)
      const ctx = c.getContext('2d')
      if (!ctx) continue
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, c.width, c.height)

      // 页面坐标 → backing store(相机 transform 由父层 .tl-html-layer 完成)
      const baseA = geom.scaleX, baseB = geom.scaleY
      const baseE = -geom.x * geom.scaleX, baseF = -geom.y * geom.scaleY
      // raster bucket: 半倍频程(约 1.19x),平移与小幅缩放均命中离屏缓存
      const raster = Math.max(0.5, Math.min(2.5, Math.pow(2, Math.round(Math.log2(Math.max(0.05, zoom * dpr)) * 2) / 2)))
      let drawn = 0, culled = 0
      for (const s of bg.shapes) {
        const pb = editor.getShapePageBounds(s.id)
        if (!pb || pb.maxX < vp.minX - vpPad || pb.minX > vp.maxX + vpPad || pb.maxY < vp.minY - vpPad || pb.minY > vp.maxY + vpPad) {
          culled++
          continue
        }
        const p = s.props as unknown as { opacity?: number }
        const alpha = typeof p.opacity === 'number' ? p.opacity : 1
        const erasingShape = erasing.has(s.id)
        const drawAlpha = erasingShape ? alpha * 0.42 : alpha
        ctx.setTransform(baseA, 0, 0, baseB, baseE, baseF)
        const m = editor.getShapePageTransform(s.id)
        ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f)
        const paths = getInkPaths(s, zoom, isDark)
        if (!paths) { stats.skippedFallback++; continue }
        const masks = getMasksOf(s)
        if (masks.length) {
          // 缓存 key 含 props 引用 / meta 引用 / 缩放档 / 主题 / 擦除态 / 透明度
          const refKey = `${s.id}|${propsRefId(s.props)}|${metaRefId(s.meta)}|${zoomKey}|${raster}|${drawAlpha}|${erasingShape ? 1 : 0}`
          const bmp = getMaskedBitmap(s, paths, masks, raster, isDark, refKey, drawAlpha, erasingShape)
          if (maskBitmapCache.has(refKey)) stats.bitmapCacheHits++
          else stats.bitmapCacheMisses++
          if (bmp) {
            ctx.globalAlpha = 1
            ctx.drawImage(bmp.canvas, bmp.x, bmp.y, bmp.w, bmp.h)
          }
        } else {
          paintPaths(ctx, paths, drawAlpha, erasingShape)
        }
        drawn++
      }
      stats.drawnShapes += drawn
      stats.culledShapes += culled
    }
    stats.bands = bandGroups.length
    stats.dirtyRedraws++
    stats.frames++
    const ms = performance.now() - t0
    stats.lastRenderMs = ms
    renderTimes.push(ms)
    if (renderTimes.length > 120) renderTimes.shift()
    const sorted = [...renderTimes].sort((a, b) => a - b)
    stats.avgRenderMs = renderTimes.reduce((a, b) => a + b, 0) / renderTimes.length
    stats.p95RenderMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
    stats.bitmapBytes = bitmapBytes
  }

  // 对象引用 ID(引用变化即变,零成本高分辨)
  let nextRef = 1
  const refIds = new WeakMap<object, number>()
  function propsRefId(o: unknown): number {
    if (!o || typeof o !== 'object') return 0
    let id = refIds.get(o as object)
    if (!id) { id = nextRef++; refIds.set(o as object, id) }
    return id
  }
  function metaRefId(o: unknown): number { return propsRefId(o) }

  const onStoreChange = () => schedule()
  const unsubStore = editor.store.listen(onStoreChange, { scope: 'all', source: 'all' })
  const onResize = () => schedule()
  const onToggle = () => {
    enabled = isInkCanvasEnabled()
    if (enabled) {
      for (const b of maskBitmapCache.values()) bitmapBytes -= b.bytes
      maskBitmapCache.clear()
    }
    schedule()
  }
  const onVis = () => { if (!document.hidden) schedule() }
  window.addEventListener('resize', onResize)
  window.addEventListener(CHANGE_EVENT, onToggle)
  document.addEventListener('visibilitychange', onVis)

  // React 可能重排/重建 DOM 形状节点,监控 host 变动确保 band canvas 不被移除
  const initialHost = findHost()
  if (initialHost && typeof MutationObserver !== 'undefined') {
    mutationObs = new MutationObserver(() => { schedule() })
    mutationObs.observe(initialHost, { childList: true })
  }
  if (typeof ResizeObserver !== 'undefined') {
    const c = container.querySelector('.tl-canvas') as Element | null
    if (c) { resizeObs = new ResizeObserver(() => schedule()); resizeObs.observe(c) }
  }

  // 暴露统计给 benchmark
  ;(globalThis as Record<string, unknown>).__inkCanvasStats = getInkCanvasStats
  ;(globalThis as Record<string, unknown>).__inkCanvasResetStats = () => { resetStats(); renderTimes.length = 0 }
  ;(globalThis as Record<string, unknown>).__inkCanvasSetEnabled = setInkCanvasEnabled
  ;(globalThis as Record<string, unknown>).__inkCanvasIsEnabled = isInkCanvasEnabled
  schedule()

  return () => {
    disposed = true
    if (rafId) cancelAnimationFrame(rafId)
    unsubStore()
    window.removeEventListener('resize', onResize)
    window.removeEventListener(CHANGE_EVENT, onToggle)
    document.removeEventListener('visibilitychange', onVis)
    resizeObs?.disconnect()
    mutationObs?.disconnect()
    for (const c of bands) c.remove()
    bands.length = 0
    for (const b of maskBitmapCache.values()) bitmapBytes -= b.bytes
    maskBitmapCache.clear()
  }
}
