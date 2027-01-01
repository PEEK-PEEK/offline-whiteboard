// AI 实时共画笔迹播放器（与 P2P 协同相同的「远端笔友」思路，但走本机回环 IPC 直达渲染层）
//
// 特性：
// - AI 笔迹写入完全在 store.mergeRemoteChanges 内完成（source:'remote'）：
//   * 不进用户 Ctrl+Z 撤销栈（用户的撤销只针对用户自己的操作）；
//   * 不触发 tldraw TLLocalSyncClient 的逐点写盘，也不被 CollabManager 误当用户笔迹转发；
//   * 使用独立 shape id，与用户正在书写的 draw 笔迹并发存在于 store，互不抢占 Drawing 状态机。
// - 每笔结束（end）时把这一条完整 AI 笔迹用一次本地 history:'ignore' 的 store.put 持久化到 IndexedDB，
//   断电重开与切换白板后都保留。
// - 所有 AI 笔迹带 meta.dshAgent.source = 'ai-live'，方便 clear_agent / 按来源单独清理而不碰用户手绘。
import type { Editor, TLShape, TLShapeId } from 'tldraw'

type LiveState = {
  id: TLShapeId
  originX: number
  originY: number
  localPts: Array<{ x: number; y: number; z: number }>
}

const VALID_COLORS = new Set([
  'black', 'grey', 'blue', 'light-blue', 'yellow', 'orange', 'green', 'light-green', 'red', 'light-red', 'violet', 'light-violet', 'white',
])
const VALID_SIZES = new Set(['s', 'm', 'l', 'xl'])

function cleanToken(s: unknown, fallback: string): string {
  const t = typeof s === 'string' ? s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) : ''
  return t || fallback
}

export function mountAiLivePainter(editor: Editor): () => void {
  const bridge = (window as unknown as {
    dshDesktop?: {
      onAiLiveEvents?: (cb: (events: Array<Record<string, unknown>>) => void) => () => void
    }
  }).dshDesktop
  if (!bridge || typeof bridge.onAiLiveEvents !== 'function') return () => {}

  const nonce = Math.random().toString(36).slice(2, 8)
  const live = new Map<string, LiveState>()
  let disposed = false

  const putRemote = (fn: () => void) => {
    try {
      editor.store.mergeRemoteChanges(() => fn())
    } catch (err) {
      console.warn('[aiLive] merge failed', err)
    }
  }

  const persistShapeLocally = (shapeId: TLShapeId) => {
    try {
      const cur = editor.getShape(shapeId)
      if (!cur) return
      editor.run(() => {
        editor.store.put([cur] as never)
      }, { history: 'ignore', ignoreShapeLock: true })
      const client = (window as unknown as { tlsync?: { store: unknown; persistIfNeeded?: () => void } }).tlsync
      if (client && client.store === editor.store && typeof client.persistIfNeeded === 'function') client.persistIfNeeded()
    } catch (err) {
      console.warn('[aiLive] persist shape failed', err)
    }
  }

  const handleBegin = (ev: Record<string, unknown>) => {
    const key = cleanToken(ev.strokeId, Math.random().toString(36).slice(2, 8))
    if (live.has(key)) return
    if (live.size >= 64) return // 防止极端并发笔数耗尽资源
    const pts = Array.isArray(ev.pts) ? ev.pts as unknown[] : []
    const p0 = Array.isArray(pts[0]) ? pts[0] as number[] : [Number((pts[0] as { x?: number })?.x) || 0, Number((pts[0] as { y?: number })?.y) || 0]
    const ox = Number.isFinite(Number(p0[0])) ? Number(p0[0]) : 0
    const oy = Number.isFinite(Number(p0[1])) ? Number(p0[1]) : 0
    const z0 = pts[0] != null && Array.isArray(pts[0]) && pts[0].length > 2 && Number.isFinite(Number(pts[0][2])) ? Math.max(0.05, Math.min(1, Number(pts[0][2]))) : 0.5

    const colorRaw = String(ev.color || 'black')
    const sizeRaw = String(ev.size || 'm')
    const scaleRaw = Number(ev.scale)
    const color = VALID_COLORS.has(colorRaw) ? colorRaw : 'black'
    const size = VALID_SIZES.has(sizeRaw) ? sizeRaw : 'm'
    const scale = Number.isFinite(scaleRaw) ? Math.max(0.25, Math.min(6, scaleRaw)) : 1
    const shapeId = (`shape:ai-live-${nonce}-${key}`) as TLShapeId

    putRemote(() => {
      editor.createShape({
        id: shapeId,
        type: 'draw',
        x: ox,
        y: oy,
        isLocked: false,
        props: {
          color,
          size,
          dash: 'draw',
          isComplete: false,
          isClosed: false,
          isPen: true,
          scale,
          fill: 'none',
          segments: [{ type: 'free', points: [{ x: 0, y: 0, z: z0 }] }],
        },
        meta: { dshAgent: { source: 'ai-live', kind: 'stroke' } },
      } as never)
    })
    live.set(key, { id: shapeId, originX: ox, originY: oy, localPts: [{ x: 0, y: 0, z: z0 }] })
  }

  const handlePoints = (ev: Record<string, unknown>) => {
    const key = cleanToken(ev.strokeId, '')
    const st = live.get(key)
    if (!st) return
    const rawPts = Array.isArray(ev.pts) ? ev.pts as unknown[] : []
    if (!rawPts.length) return
    const nextPts = st.localPts.slice()
    for (const raw of rawPts) {
      if (nextPts.length >= 8000) break
      let px = 0, py = 0, pz = 0.5
      if (Array.isArray(raw)) {
        px = Number(raw[0]); py = Number(raw[1])
        if (raw.length > 2 && Number.isFinite(Number(raw[2]))) pz = Math.max(0.05, Math.min(1, Number(raw[2])))
      } else if (raw && typeof raw === 'object') {
        const o = raw as { x?: unknown; y?: unknown; p?: unknown; z?: unknown }
        px = Number(o.x); py = Number(o.y)
        const zp = o.p ?? o.z
        if (Number.isFinite(Number(zp))) pz = Math.max(0.05, Math.min(1, Number(zp)))
      } else continue
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue
      nextPts.push({ x: px - st.originX, y: py - st.originY, z: pz })
    }
    if (nextPts.length === st.localPts.length) return
    st.localPts = nextPts
    const id = st.id
    putRemote(() => {
      const cur = editor.getShape(id) as TLShape | undefined
      if (!cur || cur.type !== 'draw') return
      editor.store.put([{
        ...(cur as object),
        props: {
          ...(cur.props as Record<string, unknown>),
          isComplete: false,
          segments: [{ type: 'free', points: nextPts }],
        },
      }] as never)
    })
  }

  const handleEnd = (ev: Record<string, unknown>) => {
    const key = cleanToken(ev.strokeId, '')
    const st = live.get(key)
    if (!st) return
    live.delete(key)
    const id = st.id
    putRemote(() => {
      const cur = editor.getShape(id) as TLShape | undefined
      if (!cur || cur.type !== 'draw') return
      editor.store.put([{
        ...(cur as object),
        props: {
          ...(cur.props as Record<string, unknown>),
          isComplete: true,
        },
      }] as never)
    })
    persistShapeLocally(id)
  }

  const handleClearOwn = () => {
    try {
      const ids = editor.getCurrentPageShapes()
        .filter((s) => (s.meta as Record<string, unknown> | undefined)?.dshAgent && ((s.meta as { dshAgent?: { source?: string } }).dshAgent?.source === 'ai-live'))
        .map((s) => s.id)
      live.clear()
      if (ids.length) editor.run(() => editor.deleteShapes(ids), { history: 'ignore', ignoreShapeLock: true })
    } catch (err) {
      console.warn('[aiLive] clear own failed', err)
    }
  }

  const unsub = bridge.onAiLiveEvents((events) => {
    if (disposed || !Array.isArray(events)) return
    try {
      if (localStorage.getItem('dsh-agent-enabled-v1') !== '1') return
    } catch {}
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue
      const t = String(ev.type || ev.t || '')
      if (t === 'begin') handleBegin(ev)
      else if (t === 'points') handlePoints(ev)
      else if (t === 'end') handleEnd(ev)
      else if (t === 'clear_ai_live') handleClearOwn()
    }
  })

  return () => {
    disposed = true
    live.clear()
    try { unsub() } catch {}
  }
}
