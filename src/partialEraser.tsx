// 非破坏性局部擦除(微软白板式):
// - 原始 draw 笔迹数据(segments)完全保留,不切段、不重建
// - 橡皮划过的轨迹作为 mask 路径存进 shape.meta.dshMasks(形状局部坐标)
// - 自定义 draw 形状工具在渲染/导出时用 SVG <mask> 隐藏被覆盖的区域
// - 撤销 = 移除 mask 更新;笔迹原样恢复,未被擦到的区域像素级不变
import { cloneElement, type ReactElement, type ReactNode } from 'react'
import {
  DrawShapeUtil,
  StateNode,
  type TLDrawShape,
  type TLPointerEventInfo,
  type TLKeyboardEventInfo,
  type TLResizeInfo,
  type TLShapeId,
} from 'tldraw'

export type MaskStroke = { w: number; pts: number[] }

const MASK_KEY = 'dshMasks'
// 橡皮在屏幕上的半径(CSS 像素);换算到页面坐标时除以缩放
const ERASER_SCREEN_RADIUS = 13
// mask 内容白底的覆盖范围(形状局部坐标);足够覆盖任意笔迹,未覆盖处按 SVG 规则不绘制
const MASK_REGION = 50000
// objectBoundingBox 区域:相对形状自身包围盒外扩 30%,只光栅化形状附近的小块区域
// (实测 80 条带遮罩笔迹连续平移: 固定 10 万像素区域 ~76fps → objectBoundingBox ~138fps)
const BBOX_MASK = { maskUnits: 'objectBoundingBox', x: -0.3, y: -0.3, width: 1.6, height: 1.6 } as const

type MaskRegion =
  | { units: 'bbox' }
  | { units: 'user'; x: number; y: number; w: number; h: number }

// 与 tldraw 的 STROKE_SIZES 对应(s=2,m=3.5,l=5,xl=10),用于估算描边外扩范围
const STROKE_BASE: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 }

/** 读取并校验一个形状上的擦除遮罩(坏数据直接忽略,避免 NaN 路径破坏渲染) */
export function getMasks(shape: { meta?: unknown }): MaskStroke[] {
  const meta = shape.meta as Record<string, unknown> | undefined
  const arr = meta?.[MASK_KEY]
  if (!Array.isArray(arr)) return []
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
  return out
}

function maskToPathD(pts: number[]): string {
  let d = ''
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = Math.round(pts[i] * 100) / 100
    const y = Math.round(pts[i + 1] * 100) / 100
    d += (i === 0 ? 'M' : 'L') + x + ' ' + y
  }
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
  /**
   * 遮罩区域策略:
   * - 默认笔迹(dash='draw')渲染的是填充墨迹路径,元素包围盒已包含全部墨迹,用 objectBoundingBox 最快;
   * - dash='solid' 等描边路径的几何包围盒可能不含线宽(水平直线高度甚至为 0),用按几何+线宽算出的紧凑
   *   userSpaceOnUse 区域兜底,避免整条墨迹被错误裁掉。
   */
  private regionFor(shape: TLDrawShape): MaskRegion {
    if (shape.props.dash === 'draw') return { units: 'bbox' }
    try {
      const b = this.getGeometry(shape).bounds
      const base = STROKE_BASE[shape.props.size] ?? 3.5
      const sw = (base + 1) * shape.props.scale
      const pad = Math.max(12, sw * 1.8 + 6)
      return { units: 'user', x: b.minX - pad, y: b.minY - pad, w: b.width + pad * 2, h: b.height + pad * 2 }
    } catch {
      return { units: 'bbox' }
    }
  }

  override component(shape: TLDrawShape) {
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

type HitWork = { original: MaskStroke[]; w: number; pts: number[] }

/**
 * 替换内置橡皮(仍用工具 id 'eraser',工具栏橡皮按钮/E 键直接生效):
 * - 对 draw 笔迹做局部遮罩擦除(实时预览、松手即完成、Ctrl+Z 一步撤销)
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
  private lastX = 0
  private lastY = 0

  override onEnter() {
    this.editor.setCursor({ type: 'cross', rotation: 0 })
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
    this.markId = ed.markHistoryStoppingPoint('partial erase')
    this.gesturePts = [p.x, p.y]
    this.lastX = p.x
    this.lastY = p.y
    this.work.clear()
    this.deleteIds.clear()
    try {
      const s = ed.scribbles.addScribble({ color: 'muted-1', size: 12 })
      this.scribbleId = s.id
      ed.scribbles.addPoint(this.scribbleId, p.x, p.y)
    } catch {
      this.scribbleId = ''
    }
  }

  private extend() {
    const ed = this.editor
    const p = ed.inputs.currentPagePoint
    const minStep = 1.25 / Math.max(0.05, ed.getZoomLevel())
    if (Math.hypot(p.x - this.lastX, p.y - this.lastY) < minStep) return
    const ax = this.lastX
    const ay = this.lastY
    this.lastX = p.x
    this.lastY = p.y
    this.gesturePts.push(p.x, p.y)
    if (this.scribbleId) {
      try { ed.scribbles.addPoint(this.scribbleId, p.x, p.y) } catch {}
    }
    this.applySegment(ax, ay, p.x, p.y)
  }

  private applySegment(ax: number, ay: number, bx: number, by: number) {
    const ed = this.editor
    const zoom = Math.max(0.01, ed.getZoomLevel())
    const eraserR = ERASER_SCREEN_RADIUS / zoom
    const shapes = ed.getCurrentPageShapes()
    const dirty: TLShapeId[] = []

    for (const shape of shapes) {
      if (ed.isShapeOrAncestorLocked(shape)) continue
      const isDraw = shape.type === 'draw'
      if (!isDraw && (shape.type === 'group' || shape.type === 'frame')) continue

      const bounds = ed.getShapePageBounds(shape.id)
      if (!bounds) continue
      const pad = eraserR + 24
      if (
        Math.min(ax, bx) - pad > bounds.maxX ||
        Math.max(ax, bx) + pad < bounds.minX ||
        Math.min(ay, by) - pad > bounds.maxY ||
        Math.max(ay, by) + pad < bounds.minY
      ) continue

      const transform = ed.getShapePageTransform(shape.id)
      if (!transform) continue
      const inv = transform.clone().invert()
      const A = inv.applyToPoint({ x: ax, y: ay })
      const B = inv.applyToPoint({ x: bx, y: by })
      const geometry = ed.getShapeGeometry(shape)
      if (!geometry) continue
      const det = Math.abs(transform.a * transform.d - transform.b * transform.c)
      const localScale = Math.sqrt(det) || 1
      const localR = eraserR / Math.max(0.0001, localScale)

      if (isDraw) {
        const draw = shape as TLDrawShape
        // 以“橡皮半径 + 笔画半宽”为 margin 做线段-折线命中测试
        let hit = false
        try { hit = geometry.hitTestLineSegment(A, B, localR + 10 * draw.props.scale) } catch { hit = false }
        if (!hit) continue

        let wk = this.work.get(shape.id)
        if (!wk) {
          wk = { original: getMasks(shape), w: localR * 2, pts: [] }
          // 这个形状第一次被擦到:把本次手势从起点到现在的整条轨迹都记录下来,
          // 这样之前滑过但当时没命中的部分在后续也保持一致
          for (let i = 0; i + 1 < this.gesturePts.length; i += 2) {
            const q = inv.applyToPoint({ x: this.gesturePts[i], y: this.gesturePts[i + 1] })
            wk.pts.push(q.x, q.y)
          }
          this.work.set(shape.id, wk)
        } else {
          const q = inv.applyToPoint({ x: bx, y: by })
          wk.pts.push(q.x, q.y)
        }
        dirty.push(shape.id)
      } else {
        // 非笔迹对象保持原生橡皮的行为:命中即整块擦除(squash 进同一次撤销)
        let hit = false
        try { hit = geometry.hitTestLineSegment(A, B, localR) } catch { hit = false }
        if (!hit) continue
        try {
          const outer = ed.getOutermostSelectableShape(shape) as { id: TLShapeId; type: string } | undefined
          if (outer && outer.type !== 'group' && outer.type !== 'frame') this.deleteIds.add(outer.id)
        } catch {}
      }
    }

    if (dirty.length) {
      ed.run(() => {
        for (const id of dirty) {
          const wk = this.work.get(id)
          if (!wk) continue
          const cur = ed.getShape(id)
          if (!cur) continue
          const masks = wk.original.concat([{ w: wk.w, pts: wk.pts.slice() }])
          ed.updateShape({ id, type: 'draw', meta: { ...(cur.meta || {}), [MASK_KEY]: masks } } as never)
        }
      })
    }
  }

  private finish(cancelled: boolean) {
    if (!this.active) return
    this.active = false
    const ed = this.editor
    if (this.scribbleId) {
      try { ed.scribbles.stop(this.scribbleId) } catch {}
      this.scribbleId = ''
    }
    try {
      if (cancelled) ed.bailToMark(this.markId)
      else if (this.deleteIds.size) ed.deleteShapes([...this.deleteIds])
    } catch (err) {
      console.warn('[partial-eraser] finish failed', err)
    }
    this.work.clear()
    this.deleteIds.clear()
    this.gesturePts = []
  }
}
