import * as React from 'react'
import { Box, useContainer, useEditor, useIsDarkMode, type Editor, type TLShape } from 'tldraw'
// @ts-ignore 直接引用 tldraw 内部模块（与 inkCanvas.ts 一致的方式，绕开 package exports 限制）
import { MinimapManager } from '../node_modules/tldraw/dist-esm/lib/ui/components/Minimap/MinimapManager.mjs'
// @ts-ignore
import { appendVertices } from '../node_modules/tldraw/dist-esm/lib/ui/components/Minimap/minimap-webgl-setup.mjs'
// @ts-ignore
import { rectangle } from '../node_modules/tldraw/dist-esm/lib/ui/components/Minimap/minimap-webgl-shapes.mjs'
import { applicableEraseShapesForDraw, getShapeInkHalfWidthPage, isEraseShape } from './eraseShape'

type ESeg = { ax: number; ay: number; bx: number; by: number; r: number }
type Bounds = { minX: number; minY: number; maxX: number; maxY: number }

/** 纯欧氏：线段 AB 到线段 CD 的最短距离（与 partialEraser 同一套精确几何） */
function pSegD(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const l2 = dx * dx + dy * dy
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t))
}
function cross(x1: number, y1: number, x2: number, y2: number) { return x1 * y2 - y1 * x2 }
function segD(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  const den = cross(bx - ax, by - ay, dx - cx, dy - cy)
  if (den !== 0) {
    const wx = cx - ax, wy = cy - ay
    const t = cross(wx, wy, dx - cx, dy - cy) / den
    const s = cross(wx, wy, bx - ax, by - ay) / den
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) return 0
  }
  return Math.min(pSegD(ax, ay, cx, cy, dx, dy), pSegD(bx, by, cx, cy, dx, dy), pSegD(cx, cy, ax, ay, bx, by), pSegD(dx, dy, ax, ay, bx, by))
}

/**
 * 计算一条 draw 笔迹在减去所有作用在它上面的擦痕后，「仍然可见的连续线段」的包围盒矩形集合。
 * 每个矩形 12 个浮点数（2 个三角形 6 个顶点），多个矩形拼成一个 Float32Array 交给原小地图渲染。
 */
function computeDrawVisibleRects(editor: Editor, shape: TLShape): { arr: Float32Array | null; bounds: Bounds | null } {
  const props = shape.props as unknown as { segments?: { points?: { x: number; y: number }[] }[] }
  const segs = props.segments || []
  const tf = editor.getShapePageTransform(shape.id)
  if (!tf) return { arr: null, bounds: null }
  const inkHalf = getShapeInkHalfWidthPage(shape)

  // 把适用的擦痕展开成带有效半径的子线段（半径略收紧，避免小地图把边缘仍可看见的部分提前隐藏）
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
      if (segD(p.x, p.y, q.x, q.y, e.ax, e.ay, e.bx, e.by) <= e.r) return true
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

const rectCache = new Map<string, { shapeRef: unknown; sig: string; arr: Float32Array | null; bounds: Bounds | null }>()

function getVisibleEntry(editor: Editor, shapeId: string): { arr: Float32Array | null; bounds: Bounds | null } {
  const shape = editor.getShape(shapeId as never)
  if (!shape) return { arr: null, bounds: null }
  if (isEraseShape(shape)) return { arr: null, bounds: null } // 擦痕本身绝不画到小地图

  if (shape.type === 'draw') {
    // 签名：包含当前页所有擦痕的 id + 笔画数据长度，任何擦痕新增/撤销/裁剪都会改变签名（同时让 react 订阅到变化）
    const shapes = editor.getCurrentPageShapes()
    let sig = ''
    for (const s of shapes) {
      if (s.type === 'dsh-erase') sig += `${s.id}:${(s.props as { data?: string })?.data?.length || 0};`
    }
    const cached = rectCache.get(shapeId)
    if (cached && cached.shapeRef === shape && cached.sig === sig) return cached
    const entry = computeDrawVisibleRects(editor, shape)
    rectCache.set(shapeId, { shapeRef: shape, sig, ...entry })
    return entry
  }
  const b = editor.getShapeMaskedPageBounds(shape.id)
  if (!b) return { arr: null, bounds: null }
  const tmp = new Float32Array(12)
  rectangle(tmp, 0, b.x, b.y, b.w, b.h)
  return { arr: tmp, bounds: { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY } }
}

/** 内容范围只取「仍然可见的墨迹/形状」的包围盒 + 当前视口（不含擦痕形状和被擦光笔迹的原始包围盒） */
function computeContentBounds(editor: Editor): Box {
  const vp = editor.getViewportPageBounds()
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const ids = editor.getCurrentPageShapeIdsSorted()
  for (const id of ids) {
    const { arr, bounds } = getVisibleEntry(editor, id)
    if (!arr || !bounds) continue
    if (bounds.minX < minX) minX = bounds.minX
    if (bounds.minY < minY) minY = bounds.minY
    if (bounds.maxX > maxX) maxX = bounds.maxX
    if (bounds.maxY > maxY) maxY = bounds.maxY
  }
  if (!(minX <= maxX)) return vp
  const common = new Box(minX, minY, maxX - minX, maxY - minY)
  return Box.Expand(common, vp)
}

class DshMinimapManager extends MinimapManager {
  constructor(editor: Editor, elem: HTMLCanvasElement, container: HTMLElement) {
    super(editor, elem, container)
    // 基类 render() 动态读取 this.shapeGeometryCache 与 this.getContentPageBounds()，直接替换实例属性即可接管绘制内容
    this.shapeGeometryCache = { get: (id: string) => getVisibleEntry(editor, id).arr }
    this.getContentPageBounds = () => computeContentBounds(editor)
    this.render()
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
      return () => { minimap.close(); minimapRef.current = null }
    } catch (e) {
      editor.annotateError(e, { origin: 'minimap', willCrashApp: false })
    }
  }, [editor, container])

  const onDoubleClick = React.useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!editor.getCurrentPageShapeIds().size || !minimapRef.current) return
    const pt = minimapRef.current.minimapScreenPointToPagePoint(e.clientX, e.clientY, false, false)
    const clamped = minimapRef.current.minimapScreenPointToPagePoint(e.clientX, e.clientY, false, true)
    minimapRef.current.originPagePoint.setTo(clamped)
    minimapRef.current.originPageCenter.setTo(editor.getViewportPageBounds().center)
    editor.centerOnPoint(pt, { animation: { duration: editor.options.animationMediumMs } })
  }, [editor])

  const onPointerDown = React.useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!minimapRef.current || !editor.getCurrentPageShapeIds().size) return
    const elm = e.currentTarget
    elm.setPointerCapture(e.pointerId)
    rPointing.current = true
    minimapRef.current.isInViewport = false
    const point = minimapRef.current.minimapScreenPointToPagePoint(e.clientX, e.clientY, false, false)
    const vp = editor.getViewportPageBounds()
    const common = minimapRef.current.getContentPageBounds()
    const allowed = new Box(common.x - vp.width / 2, common.y - vp.height / 2, common.width + vp.width, common.height + vp.height)
    if (allowed.containsPoint(point) && !vp.containsPoint(point)) {
      minimapRef.current.isInViewport = vp.containsPoint(point)
      const delta = vp.center.clone().sub(vp.point)
      minimapRef.current.originPagePoint.setTo(point.clone().add(delta))
      minimapRef.current.originPageCenter.setTo(point)
      editor.centerOnPoint(point, { animation: { duration: editor.options.animationMediumMs } })
    } else {
      const clampedPoint = minimapRef.current.minimapScreenPointToPagePoint(e.clientX, e.clientY, false, true)
      minimapRef.current.isInViewport = vp.containsPoint(clampedPoint)
      minimapRef.current.originPagePoint.setTo(clampedPoint)
      minimapRef.current.originPageCenter.setTo(clampedPoint)
    }
    const release = (ev: PointerEvent) => {
      try { elm.releasePointerCapture(ev.pointerId) } catch {}
      rPointing.current = false
      window.removeEventListener('pointerup', release)
    }
    window.addEventListener('pointerup', release)
  }, [editor])

  const onPointerMove = React.useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const mm = minimapRef.current
    if (!mm) return
    // 正在画布上写字时掠过/按住小地图，不把鼠标位置派发给正在绘制的笔迹（防笔迹突然拐向小地图）
    if (editor.inputs.isPointing) return
    const point = mm.getMinimapPagePoint(e.clientX, e.clientY)
    if (rPointing.current) {
      if (mm.isInViewport) {
        const delta = point.clone().sub(mm.originPageCenter)
        editor.centerOnPoint(mm.originPagePoint.clone().sub(delta))
        return
      }
      editor.centerOnPoint(point)
      return
    }
    const screenPoint = editor.pageToScreen(point)
    editor.dispatch({
      type: 'pointer', target: 'canvas', name: 'pointer_move', point: { x: screenPoint.x, y: screenPoint.y, z: 0.5 },
      shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.metaKey || e.ctrlKey, metaKey: e.metaKey, accelKey: e.metaKey || e.ctrlKey,
      pointerId: e.pointerId, button: e.button, isPen: e.pointerType === 'pen',
    } as never)
  }, [editor])

  const onWheel = React.useCallback((e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault()
    editor.dispatch({
      type: 'wheel', name: 'wheel',
      delta: { x: e.deltaX, y: e.deltaY, z: e.deltaZ || 1 },
      point: { x: e.clientX, y: e.clientY },
      shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.metaKey || e.ctrlKey, metaKey: e.metaKey,
    } as never)
  }, [editor])

  const isDarkMode = useIsDarkMode()
  React.useEffect(() => {
    editor.timers.setTimeout(() => { minimapRef.current?.updateColors(); minimapRef.current?.render() })
  }, [isDarkMode, editor])

  // 保持与原生 DefaultMinimap 完全相同的 className，专注模式等样式行为不变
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
