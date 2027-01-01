// 页面级「擦除痕」形状 (dsh-erase)：非破坏性局部擦除的数据模型与查询
//
// 第三批治理后的模型约定：
// 1. 新创建的擦痕（meta.dshTargets 为数组）只作用于「本次手势真正擦到的目标笔迹」：
//    - 之后新画的笔迹即使穿过同一位置也绝不会被老擦痕误擦；
//    - meta.dshTf 记录各目标笔迹在擦除发生时的页面变换矩阵，之后移动/缩放/旋转笔迹时，
//      作用在它身上的擦除洞会随笔迹一起变换（笔迹移走擦洞跟随、在别的笔迹处不乱挖洞）；
//    - 每条笔迹的遮罩独立应用到自身（Canvas 瓦片在 scratch 中单独 destination-out），不会穿透下层其它笔迹。
// 2. meta.dshSeq 为单调递增的逻辑创建序号：撤销/重做、置顶/置底等 z 序调整不会改变擦除先后关系。
// 3. 兼容旧数据（无 meta.dshTargets 的 dsh-erase）：按逻辑序号（初始为非裁剪视口的页面排序）判定先后，
//    不使用 getCurrentPageRenderingShapesSorted（它会剔除视口外 culled 形状导致导出/清扫漏擦）。
import { Rectangle2d, ShapeUtil, T, type Editor, type TLBaseShape, type TLShape, type TLShapeId } from 'tldraw'
// @ts-ignore tldraw internal ESM build (与 DrawShapeUtil.getGeometry 同一平滑中心线算法)
import { getFreehandOptions, getPointsFromSegments } from '../node_modules/tldraw/dist-esm/lib/shapes/draw/getPath.mjs'
// @ts-ignore
import { getStrokePoints } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/freehand/getStrokePoints.mjs'
// @ts-ignore
import { STROKE_SIZES } from '../node_modules/tldraw/dist-esm/lib/shapes/shared/default-shape-constants.mjs'
import { applyTf, invertTf, multiplyTf, pointSegDist, segSegDist, scaleOfTf, unionBounds, type Aabb, type Tf6 } from './geometry'

export type EraseStroke = { w: number; pts: number[] } // 页面坐标（目标绑定擦痕为其创建时刻页面坐标）, pts = [x0,y0,x1,y1,...]
export type ApplicableErase = { id: TLShapeId; strokes: EraseStroke[]; bounds: Aabb }

export type TLEraseShape = TLBaseShape<'dsh-erase', { data: string }>

type EraseMeta = {
  dshSeq?: number
  dshTargets?: string[]
  dshTf?: Record<string, number[]>
}

const parseCache = new WeakMap<object, EraseStroke[]>()
const strokeBoundsCache = new WeakMap<object, Aabb | null>()
const singleStrokeBoundsCache = new WeakMap<object, Aabb | null>()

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

/** 读取一个擦除痕形状里的轨迹（按 props 引用缓存解析结果） */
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

export function boundsOfSingleStroke(s: EraseStroke): Aabb | null {
  const cached = singleStrokeBoundsCache.get(s)
  if (cached !== undefined) return cached
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  const r = s.w / 2
  for (let i = 0; i + 1 < s.pts.length; i += 2) {
    const x = s.pts[i], y = s.pts[i + 1]
    if (x - r < minX) minX = x - r
    if (y - r < minY) minY = y - r
    if (x + r > maxX) maxX = x + r
    if (y + r > maxY) maxY = y + r
  }
  const out = minX <= maxX ? { minX, minY, maxX, maxY } : null
  singleStrokeBoundsCache.set(s, out)
  return out
}

export function boundsOfEraseStrokes(strokes: EraseStroke[]): Aabb | null {
  const cached = strokeBoundsCache.get(strokes)
  if (cached !== undefined) return cached
  let out: Aabb | null = null
  for (const s of strokes) {
    const b = boundsOfSingleStroke(s)
    if (!b) continue
    out = unionBounds(out, b)
  }
  strokeBoundsCache.set(strokes, out)
  return out
}

/** 页面坐标下：擦除线段 (a→b, 半径 r) 是否碰到 draw 笔迹墨迹（给定 pagePts 与墨迹半宽 inkR） */
export function pageSegHitsStrokeInk(ax: number, ay: number, bx: number, by: number, r: number, pagePts: { x: number; y: number }[], inkR: number): boolean {
  if (pagePts.length === 1) {
    return pointSegDist(pagePts[0].x, pagePts[0].y, ax, ay, bx, by) <= r + inkR
  }
  if (pagePts.length < 2) return false
  const sx0 = Math.min(ax, bx) - r - inkR, sx1 = Math.max(ax, bx) + r + inkR
  const sy0 = Math.min(ay, by) - r - inkR, sy1 = Math.max(ay, by) + r + inkR
  for (let i = 0; i < pagePts.length - 1; i++) {
    const c = pagePts[i], d = pagePts[i + 1]
    if (Math.max(c.x, d.x) < sx0 || Math.min(c.x, d.x) > sx1 || Math.max(c.y, d.y) < sy0 || Math.min(c.y, d.y) > sy1) continue
    if (segSegDist(ax, ay, bx, by, c.x, c.y, d.x, d.y) <= r + inkR) return true
  }
  return false
}

/** draw 笔迹在局部坐标中的墨迹半宽估算（与渲染描边/填充实际宽度对应，留少量余量防误删可见墨） */
export function getShapeInkHalfWidth(shape: { props?: unknown }): number {
  const p = shape.props as { size?: string; scale?: number; dash?: string } | undefined
  const base = STROKE_SIZES[p?.size || 'm'] ?? 3.5
  const sw = (base + 1) * (p?.scale || 1)
  return p?.dash === 'draw' ? 0.6 * sw + 1.2 : 0.5 * sw + 1.0
}

export function getShapeInkHalfWidthPage(shape: { props?: unknown }): number {
  return getShapeInkHalfWidth(shape)
}

const localCenterlineCache = new WeakMap<object, { x: number; y: number }[]>()

/** 与 DrawShapeUtil.getGeometry 一致的平滑中心线点（形状局部坐标，按 props 引用缓存） */
export function getShapeLocalCenterline(shape: { props?: unknown }): { x: number; y: number }[] {
  const props = shape.props as {
    segments?: { type: string; points: { x: number; y: number; z?: number }[] }[]
    size?: string; scale?: number; isPen?: boolean; isComplete?: boolean; dash?: string
  } | undefined
  if (!props || !Array.isArray(props.segments) || !props.segments.length) return []
  const cached = localCenterlineCache.get(props as object)
  if (cached) return cached
  const pts = getPointsFromSegments(props.segments) as { x: number; y: number }[]
  let out: { x: number; y: number }[] = []
  if (pts.length) {
    const sw = ((STROKE_SIZES[props.size || 'm'] ?? 3.5) + 1) * (props.scale || 1)
    const showAsComplete = !!props.isComplete || props.segments[props.segments.length - 1]?.type === 'straight'
    const options = getFreehandOptions(props, sw, showAsComplete, false)
    const sp = getStrokePoints(pts, options)
    out = sp.map((p: { point: { x: number; y: number } }) => ({ x: p.point.x, y: p.point.y }))
  }
  localCenterlineCache.set(props as object, out)
  return out
}

/** 页面坐标下 draw 笔迹的平滑中心线（不再是未平滑的原始输入折线，避免急转弯处误判全盖删除） */
export function getShapePagePolyline(editor: Editor, shape: TLShape): { x: number; y: number }[] {
  const local = getShapeLocalCenterline(shape)
  if (!local.length) return []
  const tf = editor.getShapePageTransform(shape.id)
  if (!tf) return []
  const out = new Array(local.length)
  for (let i = 0; i < local.length; i++) {
    const q = tf.applyToPoint(local[i])
    out[i] = { x: q.x, y: q.y }
  }
  return out
}

/* ================= 逻辑时间序号（dshSeq） ================= */

type BoardSeqState = {
  map: Map<string, number>
  next: number
  initialized: boolean
  pending: Array<{ id: string; seq: number }>
  flush?: () => void
}

const boardSeqStates = new WeakMap<Editor, BoardSeqState>()

function getSeqState(editor: Editor): BoardSeqState {
  let st = boardSeqStates.get(editor)
  if (st) return st
  st = { map: new Map(), next: 1, initialized: false, pending: [] }
  boardSeqStates.set(editor, st)
  return st
}

/**
 * 初始化本编辑器页面的逻辑序号（每个编辑器实例一次）：
 * - 已有 dshSeq 的使用原值；没有的使用「不裁剪视口的页面顺序」依次赋初值（与旧版兼容）；
 * - 统一用一次 history:'ignore' 持久化回 meta.dshSeq（包括跳过正在书写的 isComplete===false 形状，留到完成后补打），
 *   之后重开软件也能保持精确先后关系；
 * - 订阅后续新增笔迹：新画出的笔迹立即在内存拿到 next++（大于所有历史擦痕），并异步落盘 meta.dshSeq。
 */
export function ensureBoardSeq(editor: Editor): BoardSeqState {
  const st = getSeqState(editor)
  if (st.initialized) return st
  st.initialized = true

  const pageIds = editor.getCurrentPageShapeIds() as Set<string>
  const sorted = editor.getCurrentPageShapesSorted()
  let maxSeq = 0
  for (const s of editor.getCurrentPageShapes()) {
    const v = (s.meta as EraseMeta | undefined)?.dshSeq
    if (typeof v === 'number' && Number.isFinite(v) && v > maxSeq) maxSeq = v
  }
  let next = maxSeq + 1
  // 只在内存里一次性分配序号（O(N) 纯计算，不做 store 写入），把 meta.dshSeq 的落盘拆成小块放到空闲时间执行；
  // 否则大板首次使用橡皮时（ensureBoardSeq 首次触发）会在松手瞬间同步更新全部形状并触发整批瓦片重建，
  // 实测 2400 笔大板会出现 ~300ms 的首次擦除卡顿尖峰。
  const toPersist: Array<{ id: string; seq: number }> = []
  for (const s of sorted) {
    if (!pageIds.has(s.id)) continue
    let seq = (s.meta as EraseMeta | undefined)?.dshSeq
    if (typeof seq !== 'number' || !Number.isFinite(seq)) {
      seq = next++
      st.map.set(s.id, seq)
      if ((s.props as { isComplete?: boolean } | undefined)?.isComplete !== false) {
        toPersist.push({ id: s.id, seq })
      }
    } else {
      st.map.set(s.id, seq)
    }
  }
  let maxAssigned = next
  for (const v of st.map.values()) if (v > maxAssigned) maxAssigned = v
  st.next = maxAssigned + 1

  // 待补写队列挂在 state 上；关窗/切板 flush 时可同步写完，避免「序号已分块补写一半就关闭 → 重载后
  // maxSeq 已包含新笔迹、缺失旧形状被排到更大序号」导致旧式无目标擦痕先后关系反转。
  st.pending = toPersist
  const writeItems = (chunk: Array<{ id: string; seq: number }>) => {
    try {
      const updates: TLShape[] = []
      for (const item of chunk) {
        const cur = editor.getShape(item.id as TLShapeId)
        if (!cur) continue
        if (typeof (cur.meta as EraseMeta | undefined)?.dshSeq === 'number') continue
        updates.push({ ...cur, meta: { ...(cur.meta as Record<string, unknown>), dshSeq: item.seq } } as TLShape)
      }
      if (updates.length) {
        editor.run(() => { editor.store.put(updates as never) }, { history: 'ignore', ignoreShapeLock: true })
      }
    } catch {}
  }
  st.flush = () => {
    if (!st.pending.length) return
    writeItems(st.pending.splice(0))
  }
  if (toPersist.length) {
    const persistChunk = () => {
      if (!st.pending.length) return
      const chunk = st.pending.splice(0, 150)
      writeItems(chunk)
      if (st.pending.length) schedulePersist()
    }
    const schedulePersist = () => {
      try {
        const ric = (globalThis as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number }).requestIdleCallback
        if (typeof ric === 'function') ric(persistChunk, { timeout: 600 })
        else setTimeout(persistChunk, 60)
      } catch { setTimeout(persistChunk, 60) }
    }
    schedulePersist()
  }

  // 后续新增 draw 笔迹：立即分配比所有已有擦痕都大的序号，并落盘（跳过正在书写的未完成笔迹，等完成时再补）
  try {
    const unsub = editor.store.listen((entry) => {
      const added = entry?.changes?.added as Record<string, TLShape> | undefined
      const updated = entry?.changes?.updated as Record<string, [TLShape, TLShape]> | undefined
      const pageSet = editor.getCurrentPageShapeIds() as Set<string>
      const stamp: Array<{ id: string; type: string; meta: Record<string, unknown> }> = []
      const consider = (s: TLShape | undefined) => {
        if (!s || s.type !== 'draw' || !pageSet.has(s.id)) return
        const ms = (s.meta as EraseMeta | undefined)?.dshSeq
        if (typeof ms === 'number' && Number.isFinite(ms)) { st.map.set(s.id, ms); return }
        if ((s.props as { isComplete?: boolean } | undefined)?.isComplete === false) return
        const existing = st.map.get(s.id)
        const seq = existing ?? st.next++
        st.map.set(s.id, seq)
        stamp.push({ id: s.id, type: s.type, meta: { ...(s.meta as Record<string, unknown>), dshSeq: seq } })
      }
      if (added) for (const k in added) consider(added[k])
      if (updated) for (const k in updated) {
        const pair = updated[k]
        if (Array.isArray(pair)) consider(pair[1])
      }
      // removed 形状的序号保留在 map 中：撤销恢复同 id 时仍保持原创建先后关系
      if (stamp.length) {
        queueMicrotask(() => {
          try {
            editor.run(() => {
              for (const item of stamp) {
                const cur = editor.getShape(item.id as TLShapeId)
                if (!cur || typeof (cur.meta as EraseMeta | undefined)?.dshSeq === 'number') continue
                editor.updateShape({ id: cur.id, type: cur.type, meta: { ...(cur.meta as Record<string, unknown>), dshSeq: item.meta.dshSeq } } as never)
              }
            }, { history: 'ignore', ignoreShapeLock: true })
          } catch {}
        })
      }
    }, { scope: 'document', source: 'user' })
    ;(editor as unknown as { disposables?: { add(d: () => void): void } }).disposables?.add(unsub)
  } catch {}

  return st
}

function getShapeSeq(editor: Editor, id: string): number {
  const st = ensureBoardSeq(editor)
  const v = st.map.get(id)
  if (typeof v === 'number') return v
  // 未完成笔迹等尚未打序号的对象：排在当前所有已排序号之后（新笔迹不被老擦痕误擦）
  return st.next + 0.5
}

/** 同步写完尚未落盘的 dshSeq 补写队列（关窗/切板前调用，保证序号持久化不丢块） */
export function flushBoardSeq(editor: Editor): void {
  const st = boardSeqStates.get(editor)
  try { st?.flush?.() } catch {}
}

/** 在 finish 中直接登记新创建擦痕/笔迹的序号（同步写入 map，无需等监听器） */
export function registerShapeSeq(editor: Editor, id: string, seq?: number): number {
  const st = ensureBoardSeq(editor)
  const s = seq ?? st.next++
  st.map.set(id, s)
  if (s >= st.next) st.next = s + 1
  return s
}

export function getNextSeq(editor: Editor): number {
  return ensureBoardSeq(editor).next
}

/* ================= 按目标适用的擦痕查询（核心） ================= */

type TargetCacheEntry = { id: TLShapeId; strokes: EraseStroke[]; bounds: Aabb; drawRef?: TLShape }
// 以 shape 记录对象为 WeakMap key（tldraw 记录不可变：meta/props/x/y 任一变化都会换对象），内层按 draw id 缓存
const perEraseTargetCache = new WeakMap<TLShape, Map<string, TargetCacheEntry | null>>()
const legacyApplicableCache = new WeakMap<TLShape, Map<string, TargetCacheEntry | null>>()

function tf6FromMat(m: { a: number; b: number; c: number; d: number; e: number; f: number }): Tf6 {
  return [m.a, m.b, m.c, m.d, m.e, m.f]
}

function transformStrokes(strokes: EraseStroke[], m: Tf6): EraseStroke[] {
  const ws = scaleOfTf(m)
  return strokes.map((s) => {
    const pts = new Array<number>(s.pts.length)
    for (let i = 0; i < s.pts.length; i += 2) {
      const [x, y] = applyTf(m, s.pts[i], s.pts[i + 1])
      pts[i] = x
      pts[i + 1] = y
    }
    return { w: s.w * ws, pts }
  })
}

/* ================= 擦痕查询索引缓存（性能：避免每条笔迹每次重绘都全页扫描找 dsh-erase） ================= */

type EraseLookupIndex = {
  version: number
  /** 目标绑定擦痕：drawId -> 作用在该 draw 上的擦痕形状列表（只含 strokes 非空的） */
  byTarget: Map<string, TLShape[]>
  /** 旧式无目标绑定擦痕（按 dshSeq 比较先后） */
  legacy: TLShape[]
}

const eraseLookupIndexes = new WeakMap<Editor, EraseLookupIndex>()

/** 读取 tldraw store 的同步变更版本号（store.history 每次记录变更自增；用它保证缓存与 store 严格同步） */
function readStoreHistoryVersion(editor: Editor): number {
  try {
    const h = (editor.store as unknown as { history?: { get?: () => number; __unsafe__getWithoutCapture?: () => number } }).history
    if (!h) return -1
    if (typeof h.__unsafe__getWithoutCapture === 'function') return h.__unsafe__getWithoutCapture()
    if (typeof h.get === 'function') return h.get()
  } catch {}
  return -1
}

function buildEraseLookupIndex(editor: Editor, version: number): EraseLookupIndex {
  const byTarget = new Map<string, TLShape[]>()
  const legacy: TLShape[] = []
  for (const s of editor.getCurrentPageShapes()) {
    if (s.type !== 'dsh-erase') continue
    const strokes = getEraseStrokes(s)
    if (!strokes.length) continue
    const meta = s.meta as EraseMeta | undefined
    if (Array.isArray(meta?.dshTargets)) {
      const seen = new Set<string>()
      for (const id of meta.dshTargets) {
        if (typeof id !== 'string' || seen.has(id)) continue
        seen.add(id)
        let arr = byTarget.get(id)
        if (!arr) { arr = []; byTarget.set(id, arr) }
        arr.push(s)
      }
    } else {
      legacy.push(s)
    }
  }
  return { version, byTarget, legacy }
}

function getEraseLookupIndex(editor: Editor): EraseLookupIndex {
  const version = readStoreHistoryVersion(editor)
  const cached = eraseLookupIndexes.get(editor)
  if (cached && version >= 0 && cached.version === version) return cached
  const idx = buildEraseLookupIndex(editor, version)
  if (version >= 0) eraseLookupIndexes.set(editor, idx)
  return idx
}

/** 笔迹局部点集包围盒缓存（按 props 引用；props 不可变，避免每次瓦片重绘重复遍历几十上百个点） */
const drawLocalBoundsCache = new WeakMap<object, { minX: number; minY: number; maxX: number; maxY: number } | null>()
function getDrawLocalBounds(shape: TLShape): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const props = shape.props as object
  if (drawLocalBoundsCache.has(props)) return drawLocalBoundsCache.get(props) ?? null
  const segments = (shape.props as { segments?: Array<{ points?: Array<{ x: number; y: number }> }> }).segments
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const seg of segments || []) for (const pt of seg.points || []) {
    if (pt.x < minX) minX = pt.x
    if (pt.y < minY) minY = pt.y
    if (pt.x > maxX) maxX = pt.x
    if (pt.y > maxY) maxY = pt.y
  }
  const out = Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null
  drawLocalBoundsCache.set(props, out)
  return out
}

/**
 * 返回作用在 drawShape 上的擦痕（已换算到当前页面坐标，且对目标绑定的擦痕做了随目标移动的相对变换）。
 * 不用 getCurrentPageRenderingShapesSorted（不剔除视口外/被裁剪形状），保证导出/清扫/小地图与屏幕一致。
 */
export function applicableEraseShapesForDraw(editor: Editor, drawShape: TLShape): ApplicableErase[] {
  if (drawShape.type !== 'draw') return []
  const b = editor.getShapePageBounds(drawShape.id)
  if (!b) return []
  const pageB: Aabb = { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY }
  const idx = getEraseLookupIndex(editor)

  const out: ApplicableErase[] = []

  // 目标绑定擦痕：只取明确作用于本 draw 的擦痕（O(1) 命中，不扫全页）
  const targetErases = idx.byTarget.get(drawShape.id)
  if (targetErases) {
    for (const s of targetErases) {
      const meta = s.meta as EraseMeta | undefined
      const strokes = getEraseStrokes(s)
      if (!strokes.length) continue
      let byTarget = perEraseTargetCache.get(s)
      if (!byTarget) { byTarget = new Map(); perEraseTargetCache.set(s, byTarget) }
      let cached = byTarget.get(drawShape.id)
      // 缓存必须核对当前 draw 记录引用（目标移动/缩放/改 props 后记录对象会换，必须重算相对矩阵）
      if (cached && cached.drawRef !== drawShape) cached = undefined
      let entry = cached
      if (entry === undefined) {
        const rawTf = meta?.dshTf?.[drawShape.id]
        const curTf = editor.getShapePageTransform(drawShape.id)
        let pageStrokes = strokes
        if (Array.isArray(rawTf) && rawTf.length === 6 && curTf) {
          const m = multiplyTf(tf6FromMat(curTf), invertTf(rawTf as Tf6))
          pageStrokes = transformStrokes(strokes, m)
        }
        const eb = boundsOfEraseStrokes(pageStrokes)
        entry = eb ? { id: s.id, strokes: pageStrokes, bounds: eb, drawRef: drawShape } : null
        byTarget.set(drawShape.id, entry)
      }
      if (!entry || !aabbHit(entry.bounds, pageB)) continue
      out.push(entry)
    }
  }

  // 兼容旧擦痕（无目标列表）：只遍历旧式擦痕；按逻辑序号，只有晚于该笔迹创建的擦痕作用于它
  for (const s of idx.legacy) {
    const strokes = getEraseStrokes(s)
    if (!strokes.length) continue
    let byDraw = legacyApplicableCache.get(s)
    if (!byDraw) { byDraw = new Map(); legacyApplicableCache.set(s, byDraw) }
    let cached = byDraw.get(drawShape.id)
    if (cached === undefined) {
      cached = null
      const eb = boundsOfEraseStrokes(strokes)
      if (eb) cached = { id: s.id, strokes, bounds: eb }
      byDraw.set(drawShape.id, cached)
    }
    if (!cached || !aabbHit(cached.bounds, pageB)) continue
    // 逻辑创建序号：不受置顶/置底或 Frame 嵌套展开影响，且与视口裁剪无关
    if (getShapeSeq(editor, s.id) <= getShapeSeq(editor, drawShape.id)) continue
    out.push(cached)
  }
  return out
}

function aabbHit(a: Aabb, b: Aabb): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY)
}

export function makeEraseShapeProps(strokes: EraseStroke[]): { data: string } {
  return { data: JSON.stringify({ strokes }) }
}

/** 自定义形状：不参与 DOM 渲染（由 InkCanvas / 各目标遮罩渲染），不可选中/不吸附 */
export class EraseShapeUtil extends ShapeUtil<TLEraseShape> {
  static override type = 'dsh-erase' as const
  static override props = { data: T.string }

  override getDefaultProps(): TLEraseShape['props'] {
    return { data: '{"strokes":[]}' }
  }

  getGeometry(shape: TLEraseShape) {
    const b = boundsOfEraseStrokes(getEraseStrokes(shape)) || { minX: 0, minY: 0, maxX: 1, maxY: 1 }
    return new Rectangle2d({ x: b.minX, y: b.minY, width: Math.max(1, b.maxX - b.minX), height: Math.max(1, b.maxY - b.minY), isFilled: false })
  }

  override component() { return null }
  override indicator() { return null }
  override toSvg() { return null }
  override canSnap() { return false }
  override hideSelectionBoundsBg() { return true }
  override hideSelectionBoundsFg() { return true }
  override canResize() { return false }
  override canEdit() { return false }
}

/**
 * 为 SVG 渲染/导出 (SVG/PNG/复制图片) 计算某条 draw 笔迹应受的遮罩：
 * 返回形状局部坐标下的 { w, pts } 列表（只保留穿过笔迹局部包围盒附近的连续段，避免遮罩路径过大）。
 */
export function eraseMasksForDrawShape(editor: Editor, shape: TLShape, extraStrokes?: EraseStroke[]): { w: number; pts: number[] }[] {
  if (shape.type !== 'draw') return []
  let strokes: EraseStroke[]
  if (extraStrokes) {
    strokes = extraStrokes
  } else {
    const ap = applicableEraseShapesForDraw(editor, shape)
    if (!ap.length) return []
    strokes = []
    for (const item of ap) for (const st of item.strokes) strokes.push(st)
  }
  if (!strokes.length) return []
  const props = shape.props as unknown as { scale?: number }
  const lb = getDrawLocalBounds(shape)
  if (!lb) return []
  const { minX, minY, maxX, maxY } = lb
  const transform = editor.getShapePageTransform(shape.id)
  if (!transform) return []
  const inv = transform.clone().invert()
  const det = Math.abs(transform.a * transform.d - transform.b * transform.c)
  const localScale = Math.sqrt(det) || 1
  const inkPad = 40 * (props.scale || 1) + 4
  const pageB = editor.getShapePageBounds(shape.id)
  const pageBounds: Aabb | null = pageB ? { minX: pageB.minX, minY: pageB.minY, maxX: pageB.maxX, maxY: pageB.maxY } : null
  const out: { w: number; pts: number[] }[] = []
  for (const s of strokes) {
    const localW = s.w / Math.max(0.0001, localScale)
    const pad = localW / 2 + inkPad + 2
    const bx0 = minX - pad, by0 = minY - pad, bx1 = maxX + pad, by1 = maxY + pad
    if (pageBounds) {
      const eb = boundsOfSingleStroke(s)
      if (eb && (eb.maxX < pageBounds.minX || eb.minX > pageBounds.maxX || eb.maxY < pageBounds.minY || eb.minY > pageBounds.maxY)) continue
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

/** 完全覆盖校验（页面坐标）：基于平滑中心线，采样点间距 ≤1.5px，要求每个采样点的最大墨迹半宽都在某段胶囊内 */
export function isDrawFullyCoveredInPage(editor: Editor, shape: TLShape, pageStrokes: EraseStroke[]): boolean {
  if (!pageStrokes.length) return false
  const pts = getShapePagePolyline(editor, shape)
  if (!pts.length) return false
  const tf = editor.getShapePageTransform(shape.id)
  const pageScale = tf ? Math.sqrt(Math.abs(tf.a * tf.d - tf.b * tf.c)) || 1 : 1
  const inkRp = getShapeInkHalfWidth(shape) * pageScale

  // 预筛有胶囊半径覆盖到的擦痕段，减少循环
  for (let i = 0; i < Math.max(1, pts.length - 1); i++) {
    const a = pts[i], b = pts[Math.min(pts.length - 1, i + 1)]
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    const n = Math.max(1, Math.ceil(d / 1.5))
    for (let k = 0; k <= n; k++) {
      const qx = a.x + ((b.x - a.x) * k) / n
      const qy = a.y + ((b.y - a.y) * k) / n
      let covered = false
      for (const s of pageStrokes) {
        const half = s.w / 2
        if (half < inkRp - 0.5) continue
        for (let m = 0; m + 3 < s.pts.length; m += 2) {
          if (pointSegDist(qx, qy, s.pts[m], s.pts[m + 1], s.pts[m + 2], s.pts[m + 3]) <= half - inkRp + 0.75) { covered = true; break }
        }
        if (covered) break
      }
      if (!covered) return false
    }
  }
  return true
}

/**
 * 安全的一次性启动维护（绝不删除 draw 原笔迹、绝不动正在落笔的手势与临时预览形状）：
 * - 把遗留 per-shape `meta.dshMasks` 按「每笔各自独立擦痕 + 绑定该目标笔迹」迁移为 dsh-erase（不再合并成一个全局擦痕误伤其它笔迹）；
 * - 清理历史 `meta.dshMask` 遮盖线形状；
 * - 仅清理「空轨迹」或「不再覆盖其任何目标笔迹」的 dsh-erase 空壳（ignore 历史，不进撤销栈，避免撤销栈复活空壳）。
 */
export function maintainEraseDataOnLoad(editor: Editor): { migratedMasks: number; removedEraseShapes: number; removedLegacyMarks: number } {
  if (editor.inputs.isPointing || editor.getPath().indexOf('draw.drawing') !== -1) {
    return { migratedMasks: 0, removedEraseShapes: 0, removedLegacyMarks: 0 }
  }
  let migratedMasks = 0
  let removedEraseShapes = 0
  let removedLegacyMarks = 0
  const shapes = editor.getCurrentPageShapes()

  const legacyShapes = shapes.filter((s) => s.type !== 'dsh-erase' && Array.isArray((s.meta as Record<string, unknown> | undefined)?.dshMasks) && ((s.meta as Record<string, unknown>).dshMasks as unknown[]).length > 0)
  const legacyMarkShapes = shapes.filter((s) => s.type !== 'dsh-erase' && !!(s.meta as Record<string, unknown> | undefined)?.dshMask)
  const eraseShapes = shapes.filter((s) => s.type === 'dsh-erase')

  // 预先计算空壳擦痕（只清真正无用的空擦痕，不碰任何 draw 笔迹）
  const emptyEraseIds: TLShapeId[] = []
  for (const es of eraseShapes) {
    const idStr = String(es.id)
    if (idStr.includes('dsh-live-preview-')) continue // 正在进行的预览对象绝不动
    const strokes = getEraseStrokes(es)
    if (!strokes.length) { emptyEraseIds.push(es.id); continue }
    const meta = es.meta as EraseMeta | undefined
    const targets = Array.isArray(meta?.dshTargets)
      ? meta.dshTargets.map((id) => editor.getShape(id as TLShapeId)).filter((s): s is TLShape => !!s && s.type === 'draw')
      : shapes.filter((s) => s.type === 'draw' && !s.isLocked)
    if (Array.isArray(meta?.dshTargets) && targets.length === 0) { emptyEraseIds.push(es.id); continue }
    // 只针对不带变换的常规位置做一次宽松相交检查，防止把只是暂时移开的笔迹的擦痕清掉：
    // 若该擦痕带 dshTf 目标绑定（目标移动后擦痕跟随目标），擦痕与当前目标位置总是绑定的，按目标位置重算可见段成本较高，
    // 这里保守起见不裁非空擦痕（保持视觉 100% 不变），只删空轨迹/无存活目标的壳。
  }

  if (!legacyShapes.length && !legacyMarkShapes.length && !emptyEraseIds.length) {
    return { migratedMasks: 0, removedEraseShapes: 0, removedLegacyMarks: 0 }
  }
  // 只在确有旧遮罩需要迁移时才初始化序号计数（纯手绘无擦痕白板零 meta 写入）
  let seqCursor = legacyShapes.length ? getNextSeq(editor) : 1

  try {
    editor.run(() => {
      for (const sh of legacyShapes) {
        const cur = editor.getShape(sh.id)
        if (!cur) continue
        const meta = { ...(cur.meta as Record<string, unknown>) }
        const arr = meta.dshMasks as Array<{ w?: unknown; pts?: unknown }>
        delete meta.dshMasks
        // store.put 整条替换（updateShape 会合并 meta，删不掉旧键）
        editor.store.put([{ ...(cur as object), meta } as never])
        const tf = editor.getShapePageTransform(cur.id)
        const strokes: EraseStroke[] = []
        if (tf) {
          const scale = Math.sqrt(Math.abs(tf.a * tf.d - tf.b * tf.c)) || 1
          for (const m of arr) {
            if (!m || typeof m !== 'object') continue
            const w = m.w, pts = m.pts
            if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || !Array.isArray(pts) || pts.length < 4) continue
            const pagePts: number[] = []
            for (let i = 0; i + 1 < pts.length; i += 2) {
              const q = tf.applyToPoint({ x: Number(pts[i]), y: Number(pts[i + 1]) })
              pagePts.push(q.x, q.y)
            }
            if (pagePts.length >= 4) strokes.push({ w: w * scale, pts: pagePts })
          }
        }
        if (strokes.length) {
          const seq = seqCursor++
          const tf6 = tf ? tf6FromMat(tf) : [1, 0, 0, 1, 0, 0]
          const id = editor.createShape({
            type: 'dsh-erase',
            x: 0,
            y: 0,
            isLocked: true,
            props: makeEraseShapeProps(strokes),
            meta: { dshSeq: seq, dshTargets: [cur.id], dshTf: { [cur.id]: tf6 } },
          } as never)
          registerShapeSeq(editor, String(id), seq)
          migratedMasks++
        }
      }
      for (const sh of legacyMarkShapes) {
        editor.deleteShapes([sh.id])
        removedLegacyMarks++
      }
      if (emptyEraseIds.length) {
        const exist = emptyEraseIds.filter((id) => !!editor.getShape(id))
        if (exist.length) { editor.deleteShapes(exist); removedEraseShapes = exist.length }
      }
    }, { history: 'ignore', ignoreShapeLock: true })
  } catch (err) {
    console.warn('[eraseShape] maintain failed', err)
  }
  return { migratedMasks, removedEraseShapes, removedLegacyMarks }
}
