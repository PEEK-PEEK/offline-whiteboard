// 自定义小地图：不画 dsh-erase 擦痕形状本身；对每条 draw 只画「扣除适用擦痕后仍然可见的连续墨段」包围盒。
// 内容范围（含平移边界框）只按可见墨迹计算，避免被擦空区域或擦痕轨迹撑出大块灰区。
import * as React from 'react'
import { Box, useContainer, useEditor, useIsDarkMode, type Editor, type TLShape, type Vec } from 'tldraw'
// @ts-ignore 直接引用 tldraw 内部模块（MinimapManager 未在包入口导出）
import { MinimapManager } from '../node_modules/tldraw/dist-esm/lib/ui/components/Minimap/MinimapManager.mjs'
// @ts-ignore
import { rectangle } from '../node_modules/tldraw/dist-esm/lib/ui/components/Minimap/minimap-webgl-shapes.mjs'
import { applicableEraseShapesForDraw, getShapeInkHalfWidth } from './eraseShape'
import { objectRev, segSegDist } from './geometry'

type ESeg = { ax: number; ay: number; bx: number; by: number; r: number }
type Bounds = { minX: number; minY: number; maxX: number; maxY: number }
type VisibleEntry = { arr: Float32Array | null; bounds: Bounds | null }

/** 计算一条 draw 笔迹在减去作用在它上面的擦痕后仍可见的连续线段矩形集合 */
function computeDrawVisibleRects(editor: Editor, shape: TLShape): VisibleEntry {
  const props = shape.props as unknown as { segments?: { points?: { x: number; y: number }[] }[] }
  const segs = props.segments || []
  const tf = editor.getShapePageTransform(shape.id)
  if (!tf) return { arr: null, bounds: null }
  const pageScale = Math.sqrt(Math.abs(tf.a * tf.d - tf.b * tf.c)) || 1
  const inkHalf = getShapeInkHalfWidth(shape) * pageScale

  const eSegs: ESeg[] = []
  const ap = applicableEraseShapesForDraw(editor, shape)
  for (const a of ap) {
    for (const st of a.strokes) {
      const r = Math.max(1, st.w * 0.5 - inkHalf * 0.35)
      for (let i = 0; i + 3 < st.pts.length; i += 2) {
        eSegs.push({ ax: st.pts[i], ay: st.pts[i + 1], bx: st.pts[i + 2], by: st.pts[i + 3], r })
      }
    }
  }

  const floats: number[] = []
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity
  const emitRect = (x: number, y: number, w: number, h: number) => {
    const tmp = new Float32Array(12)
    rectangle(tmp, 0, x, y, w, h)
    for (let i = 0; i < 12; i++) floats.push(tmp[i])
    if (x < bx0) bx0 = x
    if (y < by0) by0 = y
    if (x + w > bx1) bx1 = x + w
    if (y + h > by1) by1 = y + h
  }

  const edgeErased = (p: { x: number; y: number }, q: { x: number; y: number }): boolean => {
    const minX = Math.min(p.x, q.x), maxX = Math.max(p.x, q.x)
    const minY = Math.min(p.y, q.y), maxY = Math.max(p.y, q.y)
    for (const e of eSegs) {
      if (Math.max(e.ax, e.bx) + e.r < minX || Math.min(e.ax, e.bx) - e.r > maxX) continue
      if (Math.max(e.ay, e.by) + e.r < minY || Math.min(e.ay, e.by) - e.r > maxY) continue
      if (segSegDist(p.x, p.y, q.x, q.y, e.ax, e.ay, e.bx, e.by) <= e.r) return true
    }
    return false
  }

  const pad = inkHalf * 0.7
  const pushBox = (pts: { x: number; y: number }[]) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const p of pts) {
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
    }
    if (minX <= maxX) emitRect(minX - pad, minY - pad, Math.max(2 * pad, maxX - minX + 2 * pad), Math.max(2 * pad, maxY - minY + 2 * pad))
  }

  for (const seg of segs) {
    const raw = seg.points || []
    if (!raw.length) continue
    const pts = raw.map((p) => tf.applyToPoint({ x: p.x, y: p.y }) as { x: number; y: number })
    if (!eSegs.length || pts.length === 1) { pushBox(pts); continue }
    let run: { x: number; y: number }[] = []
    for (let i = 0; i + 1 < pts.length; i++) {
      if (!edgeErased(pts[i], pts[i + 1])) {
        if (!run.length) run.push(pts[i])
        run.push(pts[i + 1])
      } else if (run.length) {
        pushBox(run)
        run = []
      }
    }
    if (run.length) pushBox(run)
  }

  return {
    arr: floats.length ? new Float32Array(floats) : null,
    bounds: bx0 <= bx1 ? { minX: bx0, minY: by0, maxX: bx1, maxY: by1 } : null,
  }
}

type CacheEntry = { shapeRef: TLShape; sig: string; entry: VisibleEntry }
// 以 editor 实例为 WeakMap 键：切换白板销毁旧 editor 后缓存自动被 GC，绝不跨板残留
const rectCaches = new WeakMap<Editor, Map<string, CacheEntry>>()
const globalSigCache = new WeakMap<Editor, { t: number; sig: string }>()

/** 全局擦痕签名每帧最多算一次（小地图一帧内遍历所有形状时摊薄为 O(S)，不会退化成 O(S²)） */
function globalEraseSig(editor: Editor): string {
  const now = performance.now()
  const prev = globalSigCache.get(editor)
  if (prev && now - prev.t < 12) return prev.sig
  let sig = ''
  for (const s of editor.getCurrentPageShapes()) {
    if (s.type !== 'dsh-erase') continue
    sig += String(objectRev(s)) + ','
  }
  globalSigCache.set(editor, { t: now, sig })
  return sig
}

function getVisibleEntry(editor: Editor, shapeId: string): VisibleEntry {
  const shape = editor.getShape(shapeId as TLShape['id'])
  if (!shape) return { arr: null, bounds: null }
  if (shape.type === 'dsh-erase') return { arr: null, bounds: null }

  if (shape.type === 'draw') {
    let map = rectCaches.get(editor)
    if (!map) { map = new Map(); rectCaches.set(editor, map) }
    const sig = globalEraseSig(editor)
    const cached = map.get(shapeId)
    if (cached && cached.shapeRef === shape && cached.sig === sig) return cached.entry
    const entry = computeDrawVisibleRects(editor, shape)
    if (map.size > 6000) map.clear() // 极端大板安全阀，避免无限增长
    map.set(shapeId, { shapeRef: shape, sig, entry })
    return entry
  }
  const b = editor.getShapeMaskedPageBounds(shape.id)
  if (!b) return { arr: null, bounds: null }
  const tmp = new Float32Array(12)
  rectangle(tmp, 0, b.x, b.y, b.w, b.h)
  return { arr: tmp, bounds: { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY } }
}

function computeContentBounds(editor: Editor): Box {
  const vp = editor.getViewportPageBounds()
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const shapes = editor.getCurrentPageShapesSorted()
  for (const s of shapes) {
    const { arr, bounds } = getVisibleEntry(editor, s.id)
    if (!arr || !bounds) continue
    if (bounds.minX < minX) minX = bounds.minX
    if (bounds.minY < minY) minY = bounds.minY
    if (bounds.maxX > maxX) maxX = bounds.maxX
    if (bounds.maxY > maxY) maxY = bounds.maxY
  }
  if (!(minX <= maxX)) return vp
  return Box.Expand(new Box(minX, minY, maxX - minX, maxY - minY), vp)
}

/** tldraw 内部 MinimapManager 的未公开成员形状（仅做类型声明，运行时沿用原实例属性） */
type MinimapInternals = {
  shapeGeometryCache: { get(id: string): Float32Array | null }
  getContentPageBounds: () => Box
  render: () => void
  close: () => void
  minimapScreenPointToPagePoint: (x: number, y: number, clamp: boolean, isCenter?: boolean) => Vec
  originPagePoint: Vec
  originPageCenter: Vec
  isInViewport: boolean
  getMinimapPagePoint: (x: number, y: number) => Vec
  updateColors: () => void
}

function asInternal(m: DshMinimapManager | null): MinimapInternals {
  return m as unknown as MinimapInternals
}

class DshMinimapManager extends MinimapManager {
  constructor(editor: Editor, elem: HTMLCanvasElement, container: HTMLElement) {
    super(editor, elem, container)
    const self = this as unknown as MinimapInternals
    self.shapeGeometryCache = { get: (id: string) => getVisibleEntry(editor, id).arr }
    self.getContentPageBounds = () => computeContentBounds(editor)
    self.render()
  }
}

export function DshMinimap() {
  const editor = useEditor()
  const container = useContainer()
  const rCanvas = React.useRef<HTMLCanvasElement | null>(null)
  const rPointing = React.useRef(false)
  const minimapRef = React.useRef<DshMinimapManager | null>(null)

  React.useEffect(() => {
    if (!rCanvas.current || !container) return
    try {
      const minimap = new DshMinimapManager(editor, rCanvas.current, container as HTMLElement)
      minimapRef.current = minimap
      return () => { asInternal(minimap).close(); minimapRef.current = null }
    } catch (e) {
      console.warn('[dshMinimap] init failed', e)
    }
  }, [editor, container])

  const onDoubleClick = React.useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    const mm = asInternal(minimapRef.current)
    if (!editor.getCurrentPageShapeIds().size || !mm) return
    const pt = mm.minimapScreenPointToPagePoint(e.clientX, e.clientY, false, false)
    const clamped = mm.minimapScreenPointToPagePoint(e.clientX, e.clientY, false, true)
    mm.originPagePoint.setTo(clamped)
    mm.originPageCenter.setTo(editor.getViewportPageBounds().center)
    editor.centerOnPoint(pt, { animation: { duration: editor.options.animationMediumMs } })
  }, [editor])

  const onPointerDown = React.useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const mm = asInternal(minimapRef.current)
    if (!mm || !editor.getCurrentPageShapeIds().size) return
    const elm = e.currentTarget
    elm.setPointerCapture(e.pointerId)
    rPointing.current = true
    mm.isInViewport = false
    const point = mm.minimapScreenPointToPagePoint(e.clientX, e.clientY, false, false)
    const vp = editor.getViewportPageBounds()
    const common = mm.getContentPageBounds()
    const allowed = new Box(common.x - vp.width / 2, common.y - vp.height / 2, common.width + vp.width, common.height + vp.height)
    if (allowed.containsPoint(point) && !vp.containsPoint(point)) {
      mm.isInViewport = vp.containsPoint(point)
      const delta = vp.center.clone().sub(vp.point)
      mm.originPagePoint.setTo(point.clone().add(delta))
      mm.originPageCenter.setTo(point)
      editor.centerOnPoint(point, { animation: { duration: editor.options.animationMediumMs } })
    } else {
      const clampedPoint = mm.minimapScreenPointToPagePoint(e.clientX, e.clientY, false, true)
      mm.isInViewport = vp.containsPoint(clampedPoint)
      mm.originPagePoint.setTo(clampedPoint)
      mm.originPageCenter.setTo(clampedPoint)
    }
    const release = (ev: PointerEvent) => {
      try { elm.releasePointerCapture(ev.pointerId) } catch {}
      rPointing.current = false
      window.removeEventListener('pointerup', release)
    }
    window.addEventListener('pointerup', release)
  }, [editor])

  const onPointerMove = React.useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const rawMm = minimapRef.current
    if (!rawMm) return
    // 正在画布上写字时掠过/按住小地图，不把鼠标位置派发给正在绘制的笔迹（防笔迹突然拐向小地图）
    if (editor.inputs.isPointing) return
    const mm = asInternal(rawMm)
    const point = mm.getMinimapPagePoint(e.clientX, e.clientY)
    if (rPointing.current) {
      if (mm.isInViewport) {
        const delta = point.clone().sub(mm.originPageCenter)
        const origin = (mm.originPagePoint as unknown as Vec)
        editor.centerOnPoint(origin.clone().sub(delta))
        return
      }
      editor.centerOnPoint(point)
      return
    }
    const screenPoint = editor.pageToScreen(point as { x: number; y: number })
    editor.dispatch({
      type: 'pointer', target: 'canvas', name: 'pointer_move', point: { x: screenPoint.x, y: screenPoint.y, z: 0.5 },
      shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, accelKey: e.metaKey || e.ctrlKey,
      pointerId: e.pointerId, button: e.button, isPen: e.pointerType === 'pen',
    } as never)
  }, [editor])

  const onWheel = React.useCallback((e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault()
    editor.dispatch({
      type: 'wheel', name: 'wheel',
      delta: { x: e.deltaX, y: e.deltaY, z: e.deltaZ || 1 },
      point: { x: e.clientX, y: e.clientY },
      shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
    } as never)
  }, [editor])

  const isDarkMode = useIsDarkMode()
  React.useEffect(() => {
    editor.timers.setTimeout(() => { const mm = asInternal(minimapRef.current); mm?.updateColors(); mm?.render() })
  }, [isDarkMode, editor])

  return React.createElement(
    'div',
    { className: 'tlui-minimap' },
    React.createElement('canvas', {
      ref: rCanvas,
      role: 'img',
      'aria-label': '小地图',
      className: 'tlui-minimap__canvas',
      onDoubleClick,
      onPointerMove,
      onPointerDown,
      onWheelCapture: onWheel,
    }),
  )
}
