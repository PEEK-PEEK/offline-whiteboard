// AI 实时共画与「AI 白板伙伴」实时交互层
//
// 两条入口共用本模块（通过主进程 onAiLiveEvents 转发的事件驱动）：
// 1. MCP action:"live_draw"：begin / points / end / clear_ai_live —— 批量流式画线。
// 2. AI 实时对话伙伴（companion_* / ai_state / reply_play / capture_for_bridge）：
//    - 在画布上显示 P2P 同款样式的 AI 光标（紫色箭头 +「AI 伙伴」名牌），60fps 平滑移动；
//    - 用户书写/绘画时实时向本机 bridge 发送遥测（仅 source:'user' 且无 dshAgent 的对象，AI 自己的笔迹绝不回流）；
//    - 收到 reply_play 后把 AI 现场生成的文本逐字写入 text 形状（光标紧跟刚打出的字）、把手绘线条逐点画出（光标跟笔尖走）；
//    - 用户在 AI 回答过程中一落笔（pointerdown）立即打断剩余播放，AI 光标转头看向用户新笔迹；
//    - 所有 AI 笔迹经 mergeRemoteChanges 写入，不进用户 Ctrl+Z，完成后单独持久化到 IndexedDB。
import type { Editor, TLShape, TLShapeId } from 'tldraw'
import { collabManager } from './collab/manager'

type LiveState = {
  id: TLShapeId
  originX: number
  originY: number
  localPts: Array<{ x: number; y: number; z: number }>
  lastTouchAt: number
}

type Box = { minX: number; minY: number; maxX: number; maxY: number }

const VALID_COLORS = new Set([
  'black', 'grey', 'blue', 'light-blue', 'yellow', 'orange', 'green', 'light-green', 'red', 'light-red', 'violet', 'light-violet', 'white',
])
const VALID_SIZES = new Set(['s', 'm', 'l', 'xl'])

function cleanToken(s: unknown, fallback: string): string {
  const t = typeof s === 'string' ? s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60) : ''
  return t || fallback
}

function richTextOf(text: string) {
  const lines = String(text).split('\n')
  return {
    type: 'doc',
    content: lines.map((line) => ({
      type: 'paragraph',
      ...(line ? { content: [{ type: 'text', text: line }] } : {}),
    })),
  }
}

function plainTextOfShape(s: TLShape): string {
  const rt = (s.props as { richText?: unknown; text?: unknown }).richText
  const walk = (n: unknown): string => {
    if (!n || typeof n !== 'object') return ''
    const o = n as { text?: unknown; content?: unknown[]; type?: string }
    let out = typeof o.text === 'string' ? o.text : ''
    if (Array.isArray(o.content)) {
      for (const c of o.content) {
        out += walk(c)
        if ((c as { type?: string })?.type === 'paragraph') out += '\n'
      }
    }
    return out
  }
  if (rt) return walk(rt).replace(/\n{3,}/g, '\n').trim()
  if (typeof (s.props as { text?: unknown }).text === 'string') return String((s.props as { text: string }).text)
  return ''
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export function mountAiLivePainter(editor: Editor, mountedBoardId = '', isBoardCurrent: () => boolean = () => true): () => void {
  const bridge = (window as unknown as {
    dshDesktop?: {
      onAiLiveEvents?: (cb: (events: Array<Record<string, unknown>>) => void) => () => void
    }
  }).dshDesktop
  if (!bridge || typeof bridge.onAiLiveEvents !== 'function') return () => {}

  const nonce = Math.random().toString(36).slice(2, 8)
  const live = new Map<string, LiveState>()
  let disposed = false

  /* ================= 基础远端写入原语 ================= */
  const putRemote = (fn: () => void) => {
    try { (window as unknown as { __dshAiLiveActiveAt?: number }).__dshAiLiveActiveAt = Date.now(); editor.store.mergeRemoteChanges(() => fn()) } catch (err) { console.warn('[aiLive] merge failed', err) }
  }

  const persistShapeLocally = (shapeId: TLShapeId) => {
    try {
      const cur = editor.getShape(shapeId)
      if (!cur) return
      // 持久化包在 runSuppressed 内，避免把 `source:'user'` 落盘副作用广播成半截 P2P 增量
      collabManager.runSuppressed(() => {
        editor.run(() => {
          editor.store.put([cur] as never)
        }, { history: 'ignore', ignoreShapeLock: true })
      })
      const client = (window as unknown as { tlsync?: { store: unknown; persistIfNeeded?: () => void } }).tlsync
      if (client && client.store === editor.store && typeof client.persistIfNeeded === 'function') client.persistIfNeeded()
    } catch (err) {
      console.warn('[aiLive] persist shape failed', err)
    }
  }

  const beginStrokeInternal = (keyRaw: string, p0Raw: unknown, opts: { color?: unknown; size?: unknown; scale?: unknown }) => {
    const key = cleanToken(keyRaw, Math.random().toString(36).slice(2, 8))
    sweepStaleLive()
    if (live.has(key)) return
    if (live.size >= 96) {
      try { (window as unknown as Record<string, unknown>).__dshAiLiveDiagWarn = 'live-cap-reached' } catch {}
      return
    }
    const p0 = Array.isArray(p0Raw)
      ? (p0Raw as number[])
      : [Number((p0Raw as { x?: unknown })?.x) || 0, Number((p0Raw as { y?: unknown })?.y) || 0]
    const ox = Number.isFinite(Number(p0[0])) ? Number(p0[0]) : 0
    const oy = Number.isFinite(Number(p0[1])) ? Number(p0[1]) : 0
    const z0 = Array.isArray(p0Raw) && p0Raw.length > 2 && Number.isFinite(Number(p0Raw[2]))
      ? Math.max(0.05, Math.min(1, Number(p0Raw[2]))) : 0.5
    const colorRaw = String(opts.color || 'black')
    const sizeRaw = String(opts.size || 'm')
    const scaleRaw = Number(opts.scale)
    const color = VALID_COLORS.has(colorRaw) ? colorRaw : 'black'
    const size = VALID_SIZES.has(sizeRaw) ? sizeRaw : 'm'
    const scale = Number.isFinite(scaleRaw) ? Math.max(0.25, Math.min(6, scaleRaw)) : 1
    const shapeId = (`shape:ai-live-${nonce}-${key}-${Math.random().toString(36).slice(2, 6)}`) as TLShapeId

    putRemote(() => {
      editor.createShape({
        id: shapeId,
        type: 'draw',
        x: ox,
        y: oy,
        isLocked: false,
        props: {
          color, size, dash: 'draw', isComplete: false, isClosed: false, isPen: true, scale, fill: 'none',
          segments: [{ type: 'free', points: [{ x: 0, y: 0, z: z0 }] }],
        },
        meta: { dshAgent: { source: 'ai-live', kind: 'stroke' } },
      } as never)
    })
    live.set(key, { id: shapeId, originX: ox, originY: oy, localPts: [{ x: 0, y: 0, z: z0 }], lastTouchAt: performance.now() })
  }

  const appendStrokeInternal = (keyRaw: string, rawPts: unknown[]) => {
    const key = cleanToken(keyRaw, '')
    const st = live.get(key)
    if (!st || !rawPts.length) return
    st.lastTouchAt = performance.now()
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
        props: { ...(cur.props as Record<string, unknown>), isComplete: false, segments: [{ type: 'free', points: nextPts }] },
      }] as never)
    })
  }

  const endStrokeInternal = (keyRaw: string) => {
    const key = cleanToken(keyRaw, '')
    const st = live.get(key)
    if (!st) return
    live.delete(key)
    const id = st.id
    putRemote(() => {
      const cur = editor.getShape(id) as TLShape | undefined
      if (!cur || cur.type !== 'draw') return
      editor.store.put([{ ...(cur as object), props: { ...(cur.props as Record<string, unknown>), isComplete: true } }] as never)
    })
    persistShapeLocally(id)
  }

  function sweepStaleLive(maxIdleMs = 45000): number {
    const now = performance.now()
    const staleKeys: string[] = []
    for (const [k, st] of live) { if (now - (st.lastTouchAt || 0) > maxIdleMs) staleKeys.push(k) }
    for (const k of staleKeys) { try { endStrokeInternal(k) } catch {} }
    return staleKeys.length
  }

  const handleClearOwn = () => {
    try {
      // 先把仍在流式中的笔按当前已有笔迹完整收尾，避免 points/end 打到空气造成半截悬空
      for (const key of [...live.keys()]) endStrokeInternal(key)
      const ids = editor.getCurrentPageShapes()
        .filter((s) => ((s.meta as { dshAgent?: { source?: string } } | undefined)?.dshAgent?.source) === 'ai-live')
        .map((s) => s.id)
      live.clear()
      if (ids.length) collabManager.runSuppressed(() => editor.run(() => editor.deleteShapes(ids), { history: 'ignore', ignoreShapeLock: true }))
    } catch (err) { console.warn('[aiLive] clear own failed', err) }
  }

  /* ================= AI 光标（P2P 同款视觉，DOM 直驱 60fps 平滑跟随） ================= */
  const aiEl = document.createElement('div')
  aiEl.className = 'dsh-peer-cursor dsh-ai-peer-cursor'
  aiEl.setAttribute('data-testid', 'dsh-ai-peer-cursor')
  aiEl.style.display = 'none'
  aiEl.style.zIndex = '1060'
  const arrowSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  arrowSvg.setAttribute('width', '20'); arrowSvg.setAttribute('height', '20'); arrowSvg.setAttribute('viewBox', '0 0 24 24')
  arrowSvg.style.cssText = 'filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))'
  const arrowPath = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  arrowPath.setAttribute('d', 'M4 3l7.5 17 2.6-7.2L21 10z')
  arrowPath.setAttribute('fill', '#7c3aed')
  arrowPath.setAttribute('stroke', '#fff'); arrowPath.setAttribute('stroke-width', '1.5'); arrowPath.setAttribute('stroke-linejoin', 'round')
  arrowSvg.appendChild(arrowPath)
  const tagEl = document.createElement('span')
  tagEl.className = 'dsh-peer-cursor-tag'
  tagEl.style.backgroundColor = '#7c3aed'
  tagEl.textContent = 'AI 伙伴'
  aiEl.append(arrowSvg, tagEl)
  document.body.appendChild(aiEl)

  const cursor = {
    active: false,
    mode: 'idle' as 'idle' | 'move' | 'draw' | 'think',
    label: 'AI 伙伴',
    x: 400, y: 300,
    tx: 400, ty: 300,
    focusBox: null as Box | null,
    thinkT0: 0,
    exactFollow: false,
  }
  let cursorRaf = 0
  let lastFrameAt = performance.now()

  let lastDomTransform = ''
  let lastDomDisplay = ''
  let lastDomBg = ''
  const tickCursor = () => {
    if (disposed) return
    const now = performance.now()
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameAt) / 1000))
    lastFrameAt = now
    try {
      if (cursor.active) {
        let targetX = cursor.tx, targetY = cursor.ty
        if (cursor.mode === 'think') {
          const el = (now - cursor.thinkT0) / 1000
          targetX += Math.sin(el * 2.2) * 10
          targetY += Math.cos(el * 2.8) * 7
        }
        const speed = cursor.exactFollow ? 24 : 11
        const lerp = 1 - Math.exp(-dt * speed)
        cursor.x += (targetX - cursor.x) * lerp
        cursor.y += (targetY - cursor.y) * lerp
        if (Math.abs(targetX - cursor.x) < 0.05) cursor.x = targetX
        if (Math.abs(targetY - cursor.y) < 0.05) cursor.y = targetY
        const sp = editor.pageToScreen({ x: cursor.x, y: cursor.y })
        const tf = `translate(${sp.x.toFixed(1)}px, ${sp.y.toFixed(1)}px)`
        if (tf !== lastDomTransform) { aiEl.style.transform = tf; lastDomTransform = tf }
        if (lastDomDisplay !== 'block') { aiEl.style.display = 'block'; lastDomDisplay = 'block' }
        const wantLabel = cursor.label || 'AI 伙伴'
        if (tagEl.textContent !== wantLabel) tagEl.textContent = wantLabel
        const bg = cursor.mode === 'think' ? '#6d28d9' : (cursor.mode === 'draw' ? '#5b21b6' : '#7c3aed')
        if (bg !== lastDomBg) { tagEl.style.backgroundColor = bg; lastDomBg = bg }
      } else if (lastDomDisplay !== 'none') {
        aiEl.style.display = 'none'
        lastDomDisplay = 'none'
      }
    } catch {}
    cursorRaf = requestAnimationFrame(tickCursor)
  }
  void lastFrameAt
  cursorRaf = requestAnimationFrame(tickCursor)

  /* ================= 伙伴遥测（用户实时笔迹 → 本机 bridge） ================= */
  let companionActive = false
  let bridgeUrl = ''
  let bridgeToken = ''
  let bridgeFailCount = 0
  let lastTelError = ''
  let lastBridgeAttemptAt = 0

  const postBridge = async (pathName: string, payload: unknown) => {
    if (!bridgeUrl) return
    const isTelemetry = pathName === '/telemetry'
    // 退避只作用于非关键遥测；/capture、/baseline、/diag 等回包绝不因退避被静默吞掉
    if (isTelemetry && bridgeFailCount > 10 && performance.now() - lastBridgeAttemptAt < 4000) return
    lastBridgeAttemptAt = performance.now()
    try {
      const res = await fetch(`${bridgeUrl}${pathName}?t=${encodeURIComponent(bridgeToken)}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      })
      if (!res.ok) { bridgeFailCount++; lastTelError = `http ${res.status}`; return }
      bridgeFailCount = 0
      lastTelError = ''
    } catch (e) {
      bridgeFailCount++
      lastTelError = String(e instanceof Error ? e.message : e)
    }
  }

  const shapesSummary = (list: TLShape[]) => list.map((s) => {
    const b = editor.getShapePageBounds(s.id)
    return {
      id: String(s.id),
      type: s.type,
      bounds: b ? { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY } : null,
      text: plainTextOfShape(s),
      points: s.type === 'draw'
        ? (() => {
            const out: number[] = []
            const segs = (s.props as { segments?: Array<{ points?: Array<{ x: number; y: number }> }> }).segments || []
            const all = segs.flatMap((g) => g.points || [])
            const step = Math.max(1, Math.floor(all.length / 60))
            for (let i = 0; i < all.length; i += step) out.push(Math.round(all[i].x * 10) / 10, Math.round(all[i].y * 10) / 10)
            return out.slice(0, 120)
          })()
        : undefined,
    }
  })

  let telTimer: ReturnType<typeof setTimeout> | null = null
  let userThinkTimer: ReturnType<typeof setTimeout> | null = null
  let thinkCalmTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleThinkCalm = (ms = 4200) => {
    if (thinkCalmTimer) clearTimeout(thinkCalmTimer)
    thinkCalmTimer = setTimeout(() => {
      thinkCalmTimer = null
      if (!companionActive || replyPlaying) return
      cursor.mode = 'idle'
      cursor.label = 'AI 伙伴'
    }, ms)
  }
  let recentUserBox: Box | null = null
  const unionBox = (a: Box | null, b: Box | null): Box | null => {
    if (!b) return a
    if (!a) return b
    return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY), maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) }
  }
  const noteUserShapeBounds = (s: TLShape) => {
    const b = editor.getShapePageBounds(s.id)
    if (!b) return
    recentUserBox = unionBox(recentUserBox, { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY })
    if (userThinkTimer) clearTimeout(userThinkTimer)
    userThinkTimer = setTimeout(() => {
      userThinkTimer = null
      if (!companionActive || replyPlaying) return
      cursor.mode = 'think'
      cursor.label = 'AI 正在看…'
      cursor.focusBox = recentUserBox
      cursor.tx = b.maxX + 36
      cursor.ty = b.minY + 20
      cursor.thinkT0 = performance.now()
      scheduleThinkCalm(4200)
    }, 650)
  }
  let dirtyTel = false
  let baselineReady = false
  const pendingTelShapes = new Map<string, TLShape>()
  const removedTelIds = new Set<string>()
  let lastKnownShapes = new Map<string, TLShape>()

  const flushTelemetry = () => {
    if (telTimer) { clearTimeout(telTimer); telTimer = null }
    if (!companionActive || !dirtyTel) return
    if (!baselineReady) { telTimer = setTimeout(flushTelemetry, 100); return } // 必须先于 baseline 到达桥之前不发送增量
    dirtyTel = false
    const changed = shapesSummary([...pendingTelShapes.values()])
    pendingTelShapes.clear()
    const rem = [...removedTelIds]
    removedTelIds.clear()
    void postBridge('/telemetry', { kind: 'shapes', boardId: mountedBoardId, changed, removed: rem, pointing: !!editor.inputs.isPointing, at: Date.now() })
  }

  let unsubTelStore: (() => void) | null = null
  const container = editor.getContainer()
  let lastPtrSentAt = 0
  let lastPtrPointing = false
  const sendPointerTelNow = () => {
    if (!companionActive) return
    const p = editor.inputs.currentPagePoint
    const isPointing = !!editor.inputs.isPointing
    lastPtrSentAt = Date.now()
    lastPtrPointing = isPointing
    void postBridge('/telemetry', { kind: 'pointer', x: p.x, y: p.y, pointing: isPointing, at: lastPtrSentAt })
  }
  const onPointerTelemetry = () => {
    if (!companionActive) return
    const now = Date.now()
    const isPointing = !!editor.inputs.isPointing
    if (isPointing !== lastPtrPointing || now - lastPtrSentAt >= 100) sendPointerTelNow()
  }
  const onPointerDownInterrupt = () => {
    if (!companionActive) return
    sendPointerTelNow()
    if (replyPlaying) interruptReply('user-pointerdown')
  }

  const isAgentSwitchOn = () => {
    try { return localStorage.getItem('dsh-agent-enabled-v1') === '1' } catch { return true }
  }
  const startCompanion = (url: string, token: string) => {
    // 「AI 协作」总开关关闭时绝不启动/重亮光标（即使残留桥的心跳发来 active:true 也拒绝）
    if (!isAgentSwitchOn()) { if (companionActive || cursor.active) stopCompanion(); return }
    if (companionActive && bridgeUrl === url && token === bridgeToken) {
      // 幂等心跳重连：已挂接且正常时不重置光标位置、不重新发 baseline（避免新画的笔迹被当成存量吞掉）
      cursor.active = true
      return
    }
    if (!isBoardCurrent()) return
    // 非幂等重入（如桥重启换端口/token）：先彻底清掉上一桥的遥测缓存与思考定时器，避免旧 pending 在 baseline 前漏出
    unsubTelStore?.(); unsubTelStore = null
    if (telTimer) { clearTimeout(telTimer); telTimer = null }
    if (userThinkTimer) { clearTimeout(userThinkTimer); userThinkTimer = null }
    pendingTelShapes.clear()
    removedTelIds.clear()
    dirtyTel = false
    recentUserBox = null
    baselineReady = false

    bridgeUrl = url
    bridgeToken = token
    bridgeFailCount = 0
    companionActive = true
    cursor.active = true
    cursor.mode = 'idle'
    cursor.label = 'AI 伙伴'
    { const vp0 = editor.getViewportPageBounds(); cursor.x = cursor.tx = vp0.maxX - 140; cursor.y = cursor.ty = vp0.minY + 110 }
    cursor.focusBox = null

    const seed = editor.getCurrentPageShapes().filter((s) => !(s.meta as { dshAgent?: unknown } | undefined)?.dshAgent)
    lastKnownShapes = new Map(seed.map((s) => [String(s.id), s]))
    unsubTelStore = editor.store.listen((entry) => {
      if (!companionActive) return
      const ch = entry?.changes as { added?: Record<string, TLShape>; updated?: Record<string, [TLShape, TLShape]>; removed?: Record<string, TLShape> } | undefined
      if (!ch) return
      const addedMap = ch.added || {}
      for (const id in addedMap) {
        const s = addedMap[id]
        if (!s || s.type === 'dsh-erase' || (s.meta as { dshAgent?: unknown } | undefined)?.dshAgent) continue
        if (s.type !== 'draw' && s.type !== 'note' && s.type !== 'text') { lastKnownShapes.set(id, s); continue }
        if (s.type !== 'draw' && !plainTextOfShape(s).trim()) { lastKnownShapes.set(id, s); continue }
        lastKnownShapes.set(id, s)
        pendingTelShapes.set(id, s)
        noteUserShapeBounds(s)
        dirtyTel = true
      }
      const updMap = ch.updated || {}
      for (const id in updMap) {
        const pair = updMap[id]
        if (!Array.isArray(pair)) continue
        const to = pair[1]
        if (!to || to.type === 'dsh-erase' || (to.meta as { dshAgent?: unknown } | undefined)?.dshAgent) continue
        lastKnownShapes.set(id, to)
        // 只有本回合已经登记的新笔画在继续生长，或用户正在编辑该对象时才上报；
        // 避免橡皮擦局部擦除修改老笔迹属性 / 后台自动维护属性更新被误判为用户新写了一句
        if (!pendingTelShapes.has(id) && editor.getEditingShapeId() !== id) continue
        if (to.type !== 'draw' && !plainTextOfShape(to).trim()) continue
        pendingTelShapes.set(id, to)
        noteUserShapeBounds(to)
        dirtyTel = true
      }
      for (const id in ch.removed || {}) {
        lastKnownShapes.delete(id)
        pendingTelShapes.delete(id)
        removedTelIds.add(id)
        dirtyTel = true
      }
      if (dirtyTel && !telTimer) telTimer = setTimeout(flushTelemetry, 90)
    }, { scope: 'document', source: 'user' })

    container.addEventListener('pointermove', onPointerTelemetry, { passive: true })
    container.addEventListener('pointerup', onPointerTelemetry, { passive: true })
    container.addEventListener('pointercancel', onPointerTelemetry, { passive: true })
    container.addEventListener('pointerdown', onPointerDownInterrupt, { passive: true, capture: true })
    // 先上报 baseline 再放开增量 flush（baselineReady 门控保证旧笔迹绝不先于基线到达桥）
    void postBridge('/baseline', { shapes: shapesSummary(seed), boardId: mountedBoardId }).finally(() => { baselineReady = true })
  }

  const stopCompanion = () => {
    companionActive = false
    cursor.active = false
    cursor.mode = 'idle'
    cursor.focusBox = null
    // 立即同步隐藏光标 DOM（不等下一帧 rAF）
    try { aiEl.style.display = 'none' } catch {}
    lastDomDisplay = 'none'
    unsubTelStore?.(); unsubTelStore = null
    if (telTimer) { clearTimeout(telTimer); telTimer = null }
    if (userThinkTimer) { clearTimeout(userThinkTimer); userThinkTimer = null }
    if (thinkCalmTimer) { clearTimeout(thinkCalmTimer); thinkCalmTimer = null }
    container.removeEventListener('pointermove', onPointerTelemetry)
    container.removeEventListener('pointerup', onPointerTelemetry)
    container.removeEventListener('pointercancel', onPointerTelemetry)
    container.removeEventListener('pointerdown', onPointerDownInterrupt, true)
    pendingTelShapes.clear()
    removedTelIds.clear()
    dirtyTel = false
    baselineReady = false
    recentUserBox = null
    bridgeUrl = ''
    bridgeToken = ''
    bridgeFailCount = 0
    interruptReply('companion-stopped')
  }

  /* ================= 动态回答播放（逐字打字 + 手绘线条 + 圈选框） ================= */
  let replyGen = 0
  let replyPlaying = false
  let currentReplyTextId: TLShapeId | null = null

  const interruptReply = (reason: string) => {
    if (!replyPlaying && replyGen === 0) return
    replyGen++
    const wasPlaying = replyPlaying
    replyPlaying = false
    if (currentReplyTextId) {
      persistShapeLocally(currentReplyTextId)
      currentReplyTextId = null
    }
    // 中断正在写入的流式 stroke
    for (const [key] of live) {
      if (key.startsWith('reply-')) endStrokeInternal(key)
    }
    cursor.mode = 'idle'
    cursor.label = 'AI 伙伴'
    cursor.thinkT0 = performance.now()
    if (wasPlaying) {
      void postBridge('/telemetry', { kind: 'reply_progress', phase: 'interrupted', reason, at: Date.now() })
    }
  }

  const playReply = async (ev: Record<string, unknown>) => {
    if (thinkCalmTimer) { clearTimeout(thinkCalmTimer); thinkCalmTimer = null }
    replyGen++
    const gen = replyGen
    replyPlaying = true
    const reqId = cleanToken(ev.reqId, String(Date.now()))
    const fullText = typeof ev.text === 'string' ? ev.text : ''
    const color = VALID_COLORS.has(String(ev.color)) ? String(ev.color) : 'blue'
    const zoom = Math.max(0.05, editor.getZoomLevel())
    // 让屏幕上的字号约 22px 左右，缩放视野后依然清晰
    const fontScale = Math.max(0.6, Math.min(2.2, 24 / (20 * zoom)))
    const x = Number.isFinite(Number(ev.x)) ? Number(ev.x) : editor.getViewportPageBounds().center.x
    const y = Number.isFinite(Number(ev.y)) ? Number(ev.y) : editor.getViewportPageBounds().center.y

    try {
      cursor.mode = 'draw'
      cursor.label = 'AI 回答中…'
      cursor.exactFollow = false
      cursor.tx = x; cursor.ty = y

      if (currentReplyTextId) persistShapeLocally(currentReplyTextId)
      currentReplyTextId = null

      void postBridge('/telemetry', { kind: 'reply_progress', phase: 'start', reqId, at: Date.now() })

      const drawStrokesAfter = async () => {
        const strokes = Array.isArray(ev.strokes) ? ev.strokes as Array<Record<string, unknown>> : []
          for (let si = 0; si < strokes.length; si++) {
            if (gen !== replyGen || disposed) return
            const st = strokes[si] || {}
            const rawPts = Array.isArray(st.pts) ? st.pts as unknown[] : (Array.isArray(st.points) ? st.points as unknown[] : [])
            if (rawPts.length < 2) continue
            const key = `reply-${reqId}-${si}`
            beginStrokeInternal(key, rawPts[0], { color: st.color || color, size: st.size || 'm', scale: st.scale ?? Math.max(0.6, fontScale * 0.35) })
            cursor.exactFollow = true
            // 按距离均匀步进绘制（每步 1~3 个点，~20ms 一批，流畅且像手在画）
            const stepDelay = Math.max(10, Math.min(50, Number(st.stepDelay) || 16))
            for (let i = 1; i < rawPts.length; i += 3) {
              if (gen !== replyGen || disposed) {
                endStrokeInternal(key)
                return
              }
              const chunk = rawPts.slice(i, i + 3)
              appendStrokeInternal(key, chunk)
              const lastP = chunk[chunk.length - 1]
              if (Array.isArray(lastP)) {
                cursor.tx = Number(lastP[0]); cursor.ty = Number(lastP[1])
              }
              await sleep(stepDelay)
            }
            endStrokeInternal(key)
          }
      }


      // 2) 逐字打出文本回答
      if (fullText.trim()) {
        const shapeId = (`shape:ai-reply-${nonce}-${reqId}-${Math.random().toString(36).slice(2, 5)}`) as TLShapeId
        currentReplyTextId = shapeId
        const makeRich = (txt: string) => richTextOf(txt)
        putRemote(() => {
          editor.createShape({
            id: shapeId,
            type: 'text',
            x, y,
            isLocked: false,
            props: {
              richText: makeRich(''),
              color,
              size: 'm',
              w: 400,
              font: 'sans',
              textAlign: 'start',
              autoSize: true,
              scale: fontScale,
            },
            meta: { dshAgent: { source: 'ai-live', kind: 'reply-text', reqId } },
          } as never)
        })
        const totalLen = fullText.length
        // 自适应速度：短句约 0.6~1.4s 打完，长句最多约 3s
        const totalDuration = Math.max(900, Math.min(1800, totalLen * 38))
        const steps = Math.max(1, Math.ceil(totalLen / 2)) // 每次出 1~2 个字（按字数取 chunk）
        const stepMs = Math.max(22, Math.min(120, totalDuration / steps))
        const charsPerStep = Math.max(1, Math.ceil(totalLen / Math.ceil(totalDuration / stepMs)))

        for (let i = charsPerStep; i < totalLen + charsPerStep; i += charsPerStep) {
          if (gen !== replyGen || disposed) {
            persistShapeLocally(shapeId)
            currentReplyTextId = null
            return
          }
          const partial = fullText.slice(0, Math.min(totalLen, i))
          putRemote(() => {
            const cur = editor.getShape(shapeId) as TLShape | undefined
            if (!cur || cur.type !== 'text') return
            editor.store.put([{ ...(cur as object), props: { ...(cur.props as Record<string, unknown>), richText: makeRich(partial) } }] as never)
          })
          try {
            const lines = partial.split('\n')
            const lastLineLen = lines[lines.length - 1].length
            const approxCharW = 18 * fontScale
            const lineH = 18 * fontScale * 1.35
            cursor.tx = x + lastLineLen * approxCharW + 14 * fontScale
            cursor.ty = y + (lines.length - 1) * lineH + 15 * fontScale
          } catch {}
          if (i < totalLen) await sleep(stepMs)
        }
        if (gen === replyGen) {
          persistShapeLocally(shapeId)
          currentReplyTextId = null
          // 写完后光标轻轻退到文本右下方，不挡字
          const b = editor.getShapePageBounds(shapeId)
          if (b) { cursor.tx = b.maxX + 36; cursor.ty = b.maxY + 32 }
        }
      }

      if (gen !== replyGen || disposed) return
      await drawStrokesAfter()
      if (gen !== replyGen || disposed) return
      replyPlaying = false
      cursor.exactFollow = false
      cursor.mode = 'idle'
      cursor.label = 'AI 伙伴'
      void postBridge('/telemetry', { kind: 'reply_progress', phase: 'done', reqId, at: Date.now() })
    } catch (err) {
      console.warn('[aiLive] playReply failed', err)
      void postBridge('/telemetry', { kind: 'reply_progress', phase: 'done', reqId, at: Date.now(), error: String(err) })
    } finally {
      if (gen === replyGen) {
        replyPlaying = false
        currentReplyTextId = null
        cursor.exactFollow = false
        cursor.mode = 'idle'
        cursor.label = 'AI 伙伴'
      }
    }
  }

  /* ================= 按需渲染截图供本地 OCR / 视觉理解 ================= */
  const handleCapture = async (ev: Record<string, unknown>) => {
    const reqId = cleanToken(ev.reqId, '')
    const ids = Array.isArray(ev.shapeIds) ? ev.shapeIds.map(String) : []
    const images: Array<{ pngBase64: string; bounds: Box }> = []
    let pngBase64 = ''
    let error = ''
    try {
      const items: Array<{ shape: TLShape; box: Box }> = []
      for (const id of ids) {
        const sh = editor.getShape(id as TLShapeId)
        if (!sh) continue
        const b = editor.getShapePageBounds(sh.id)
        if (!b) continue
        items.push({ shape: sh, box: { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY } })
      }
      // 按行（纵向重叠）聚类，再按每段最大宽度 1400 页面单位横向切分，保证每张图 <=2200px 原生清晰分辨率（不超 OCR 上限）
      const mainItems = items.filter((it) => (it.box.maxX - it.box.minX) >= 25 || (it.box.maxY - it.box.minY) >= 25)
      const specks = items.filter((it) => !mainItems.includes(it))
      mainItems.sort((a, b) => a.box.minY - b.box.minY || a.box.minX - b.box.minX)
      const lines: Array<{ items: typeof items; minY: number; maxY: number }> = []
      for (const it of mainItems) {
        const h = Math.max(1, it.box.maxY - it.box.minY)
        let placed: { items: typeof items; minY: number; maxY: number } | null = null
        for (const ln of lines) {
          const ov = Math.min(ln.maxY, it.box.maxY) - Math.max(ln.minY, it.box.minY)
          const lh = Math.max(1, ln.maxY - ln.minY)
          if (ov > Math.min(h, lh) * 0.3) {
            placed = ln
            break
          }
        }
        if (placed) {
          placed.items.push(it)
          placed.minY = Math.min(placed.minY, it.box.minY)
          placed.maxY = Math.max(placed.maxY, it.box.maxY)
        } else {
          lines.push({ items: [it], minY: it.box.minY, maxY: it.box.maxY })
        }
      }
      // 小墨点/标点归入纵向距离 140 内最近的行，不另起行
      for (const sp of specks) {
        let best: { items: typeof items; minY: number; maxY: number } | null = null
        let bestDist = 140
        for (const ln of lines) {
          const cy = (sp.box.minY + sp.box.maxY) / 2
          const d = cy < ln.minY ? ln.minY - cy : cy > ln.maxY ? cy - ln.maxY : 0
          if (d <= bestDist) { bestDist = d; best = ln }
        }
        if (best) best.items.push(sp)
      }
      lines.sort((a, b) => a.minY - b.minY)
      const chunks: Array<{ shapes: TLShape[]; bounds: Box }> = []
      for (const ln of lines) {
        ln.items.sort((a, b) => a.box.minX - b.box.minX)
        let curShapes: TLShape[] = []
        let cMinX = 0, cMinY = 1e9, cMaxX = -1e9, cMaxY = -1e9
        for (const it of ln.items) {
          if (curShapes.length && it.box.maxX - cMinX > 1400) {
            chunks.push({ shapes: curShapes, bounds: { minX: cMinX, minY: cMinY, maxX: cMaxX, maxY: cMaxY } })
            curShapes = []
          }
          if (!curShapes.length) { cMinX = it.box.minX; cMinY = it.box.minY; cMaxX = it.box.maxX; cMaxY = it.box.maxY }
          curShapes.push(it.shape)
          cMinX = Math.min(cMinX, it.box.minX); cMinY = Math.min(cMinY, it.box.minY)
          cMaxX = Math.max(cMaxX, it.box.maxX); cMaxY = Math.max(cMaxY, it.box.maxY)
        }
        if (curShapes.length) chunks.push({ shapes: curShapes, bounds: { minX: cMinX, minY: cMinY, maxX: cMaxX, maxY: cMaxY } })
      }
      for (const c of chunks) {
        const cw = (c.bounds.maxX - c.bounds.minX) + 48
        const ch = (c.bounds.maxY - c.bounds.minY) + 48
        const capScale = Math.max(0.25, Math.min(1.5, 2100 / Math.max(1, cw, ch)))
        const img = await Promise.race([
          editor.toImage(c.shapes, { format: 'png', background: true, padding: 24, scale: capScale, pixelRatio: 1 }),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('toImage timeout')), 6000)),
        ])
        const buf = new Uint8Array(await img.blob.arrayBuffer())
        let bin = ''
        for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
        images.push({ pngBase64: btoa(bin), bounds: c.bounds })
      }
      if (images.length) pngBase64 = images[0].pngBase64
      else error = 'no-shapes'
    } catch (e) {
      error = String(e instanceof Error ? e.message : e)
    }
    const vp = editor.getViewportPageBounds()
    await postBridge('/capture', { reqId, pngBase64, images, error, vp: { minX: vp.minX, minY: vp.minY, maxX: vp.maxX, maxY: vp.maxY }, at: Date.now() })
  }

  let captureQueue: Promise<void> = Promise.resolve()
  const enqueueCapture = (ev: Record<string, unknown>) => {
    captureQueue = captureQueue.then(() => handleCapture(ev)).catch((err) => {
      console.warn('[aiLive] capture task error', err)
      void postBridge('/capture', { reqId: cleanToken(ev.reqId, ''), pngBase64: '', images: [], error: String(err), at: Date.now() })
    })
  }


  /* ================= 事件总入口 ================= */
  const unsub = bridge.onAiLiveEvents((events) => {
    if (disposed || !Array.isArray(events)) return
    try {
      if (localStorage.getItem('dsh-agent-enabled-v1') !== '1') {
        if (companionActive) stopCompanion()
        return
      }
    } catch {}

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue
      // 板归属守卫：当前 editor 已不在前台板或事件指定了其他 boardId 时，跳过写入类事件且继续处理后续事件
      if (!isBoardCurrent()) continue
      if (ev.boardId && mountedBoardId && String(ev.boardId) !== mountedBoardId) continue
      const t = String(ev.type || ev.t || '')
      if (t === 'begin') beginStrokeInternal(String(ev.strokeId || ''), ev.pts ? (ev.pts as unknown[])[0] : undefined, ev)
      else if (t === 'points') appendStrokeInternal(String(ev.strokeId || ''), Array.isArray(ev.pts) ? ev.pts as unknown[] : [])
      else if (t === 'end') endStrokeInternal(String(ev.strokeId || ''))
      else if (t === 'clear_ai_live') handleClearOwn()
      else if (t === 'companion_config') {
        const active = ev.active === true
        if (active) startCompanion(String(ev.bridgeUrl || ''), String(ev.token || ''))
        else stopCompanion()
      } else if (t === 'ai_state') {
        if (!companionActive) continue
        const mode = String(ev.mode || 'idle')
        if (mode === 'think' || mode === 'reading') {
          cursor.mode = 'think'
          cursor.label = String(ev.label || 'AI 正在看…')
          cursor.focusBox = (ev.focusBox && typeof ev.focusBox === 'object') ? ev.focusBox as Box : cursor.focusBox
          if (ev.focusBox && typeof ev.focusBox === 'object') {
            const fb = ev.focusBox as Box
            cursor.tx = Math.min(fb.maxX + 36, fb.minX + (fb.maxX - fb.minX) * 0.5)
            cursor.ty = fb.minY + 20
          } else {
            cursor.tx = cursor.x
            cursor.ty = cursor.y
          }
          cursor.thinkT0 = performance.now()
          scheduleThinkCalm(5000)
        } else {
          cursor.mode = mode === 'draw' ? 'draw' : 'idle'
          cursor.label = String(ev.label || (mode === 'draw' ? 'AI 回答中…' : 'AI 伙伴'))
          cursor.focusBox = null
          if (ev.x !== undefined && ev.y !== undefined) { cursor.tx = Number(ev.x); cursor.ty = Number(ev.y) }
        }
      } else if (t === 'reply_play') {
        void playReply(ev)
      } else if (t === 'stop_reply') {
        interruptReply('stop-command')
      } else if (t === 'diag_ping') {
        sweepStaleLive()
        void postBridge('/diag', {
          reqId: String(ev.reqId || ''),
          boardId: mountedBoardId,
          liveSize: live.size,
          companionActive,
          cursorActive: cursor.active,
          label: cursor.label,
          cursorMode: cursor.mode,
          agentLS: (() => { try { return localStorage.getItem('dsh-agent-enabled-v1') } catch { return 'err' } })(),
          shapes: editor.getCurrentPageShapes().length,
          pendingTelCount: pendingTelShapes.size,
          lastKnownCount: lastKnownShapes.size,
          dirtyTel,
          telTimerActive: !!telTimer,
          bridgeFailCount,
          lastTelError,
          bridgeUrl,
        })
      } else if (t === 'capture_for_bridge') {
        enqueueCapture(ev)
      }
    }
  })

  const onAgentSwitchChanged = (ev: Event) => {
    const enabled = (ev as CustomEvent<{ enabled?: boolean }>)?.detail?.enabled
    if (enabled === false || !isAgentSwitchOn()) stopCompanion()
  }
  window.addEventListener('dsh-ai-collab-changed', onAgentSwitchChanged)
  // 双保险：每秒核对一次本地「AI 协作」总开关状态（关开关即停光标，防任何迟到心跳重开）
  const switchGuardTimer = setInterval(() => {
    if (!isAgentSwitchOn() && (companionActive || cursor.active)) stopCompanion()
  }, 1000)
  // 若启动时开关本来就是关的，但之前收到过残留配置，确保不亮
  if (!isAgentSwitchOn() && (companionActive || cursor.active)) stopCompanion()

  return () => {
    disposed = true
    window.removeEventListener('dsh-ai-collab-changed', onAgentSwitchChanged)
    clearInterval(switchGuardTimer)
    stopCompanion()
    interruptReply('dispose')
    if (cursorRaf) cancelAnimationFrame(cursorRaf)
    aiEl.remove()
    live.clear()
    unsub()
  }
}
