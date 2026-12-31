import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Tldraw, type Editor } from 'tldraw'
import 'tldraw/tldraw.css'

const DOT_SPACING = 24 // 点阵逻辑间距(px,页面坐标)
const BOARDS_KEY = 'dsh-boards-v1'
const BG_KEY = 'dsh-bg-mode-v1'

type Board = { id: string; name: string }
type BgMode = 'dots' | 'grid' | 'plain'

function loadBoards(): Board[] {
  try {
    const raw = localStorage.getItem(BOARDS_KEY)
    if (raw) {
      const arr = JSON.parse(raw)
      if (Array.isArray(arr) && arr.length > 0) return arr
    }
  } catch {}
  // 迁移兼容:沿用旧版 persistenceKey,老数据无缝保留
  return [{ id: 'v1', name: '我的白板' }]
}

function loadBg(): BgMode {
  const raw = localStorage.getItem(BG_KEY) as BgMode | null
  return raw === 'grid' || raw === 'plain' ? raw : 'dots'
}

/* ================= 中键平移 ================= */
function setupMiddlePan(editor: Editor): () => void {
  const container = editor.getContainer()
  let panning = false
  let lastX = 0
  let lastY = 0

  const startPan = (e: PointerEvent) => {
    panning = true
    lastX = e.clientX
    lastY = e.clientY
    try { container.setPointerCapture(e.pointerId) } catch {}
  }
  const movePan = (e: PointerEvent) => {
    if (!panning) return
    e.preventDefault()
    e.stopImmediatePropagation()
    const dx = e.clientX - lastX
    const dy = e.clientY - lastY
    lastX = e.clientX
    lastY = e.clientY
    const cam = editor.getCamera()
    editor.setCamera(
      { x: cam.x + dx / cam.z, y: cam.y + dy / cam.z, z: cam.z },
      { immediate: true },
    )
  }
  const endPan = (e: PointerEvent) => {
    if (!panning) return
    e.preventDefault()
    e.stopImmediatePropagation()
    panning = false
    try { container.releasePointerCapture(e.pointerId) } catch {}
  }
  const onDown = (e: PointerEvent) => {
    if (e.button === 1 && (e.pointerType === 'mouse' || e.pointerType === 'pen')) {
      e.preventDefault()
      e.stopImmediatePropagation()
      startPan(e)
    }
  }
  const onMDown = (e: MouseEvent) => { if (e.button === 1) e.preventDefault() }
  const onAux = (e: MouseEvent) => {
    if (e.button === 1) { e.preventDefault(); e.stopImmediatePropagation() }
  }
  const onCancel = () => { panning = false }

  container.addEventListener('pointerdown', onDown, true)
  container.addEventListener('pointermove', movePan, true)
  container.addEventListener('pointerup', endPan, true)
  container.addEventListener('pointercancel', onCancel, true)
  container.addEventListener('mousedown', onMDown, true)
  container.addEventListener('auxclick', onAux, true)

  return () => {
    container.removeEventListener('pointerdown', onDown, true)
    container.removeEventListener('pointermove', movePan, true)
    container.removeEventListener('pointerup', endPan, true)
    container.removeEventListener('pointercancel', onCancel, true)
    container.removeEventListener('mousedown', onMDown, true)
    container.removeEventListener('auxclick', onAux, true)
  }
}

/* ================= 滚轮平滑缩放 ================= */
function setupWheelZoom(editor: Editor): () => void {
  const container = editor.getContainer()
  let targetZ: number | null = null
  let anchor: { x: number; y: number } | null = null
  let anchorPage: { x: number; y: number } | null = null
  let lastAnchor: { x: number; y: number } | null = null
  let raf = 0

  const tick = () => {
    raf = 0
    if (targetZ == null || !anchor || !anchorPage) return
    const cam = editor.getCamera()
    let z = cam.z + (targetZ - cam.z) * 0.14
    if (Math.abs(targetZ - z) < 0.0005) z = targetZ
    editor.setCamera(
      { x: anchor.x / z - anchorPage.x, y: anchor.y / z - anchorPage.y, z },
      { immediate: true },
    )
    if (z !== targetZ) raf = requestAnimationFrame(tick)
  }

  const onWheel = (e: WheelEvent) => {
    e.preventDefault()
    e.stopImmediatePropagation()
    const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY
    const cam = editor.getCamera()
    const rect = container.getBoundingClientRect()
    anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top }
    // 锚点 page 坐标仅在光标移动时重算;连续滚动期间保持固定,
    // 否则动画中途未收敛的相机状态会让锚点漂移,缩放路径抖动。
    if (
      !lastAnchor ||
      Math.abs(anchor.x - lastAnchor.x) > 0.5 ||
      Math.abs(anchor.y - lastAnchor.y) > 0.5
    ) {
      anchorPage = { x: anchor.x / cam.z - cam.x, y: anchor.y / cam.z - cam.y }
      lastAnchor = anchor
    }
    const factor = Math.exp(-delta * 0.0018)
    const current = targetZ ?? cam.z
    targetZ = Math.min(10, Math.max(0.05, current * factor))
    if (!raf) raf = requestAnimationFrame(tick)
  }

  container.addEventListener('wheel', onWheel, { capture: true, passive: false })
  return () => {
    container.removeEventListener('wheel', onWheel, true)
    if (raf) cancelAnimationFrame(raf)
  }
}

/* ================= 数位笔手势(双通道) ================= */
type PenTool = 'draw' | 'select' | 'hand' | 'eraser'

function setupPenButtons(editor: Editor): () => void {
  const container = editor.getContainer()
  let restingTool = 'select'
  let gestureActive = false
  let gestureTool: PenTool | null = null
  let penMod: PenTool | null = null
  let eraserHeld = false
  let penTipDown = false
  let lastPenAt = 0
  let ctrlAlt1Down = false
  let ctrlAlt2Down = false

  // 工具镜像:本模块设定时立即更新;外部变化(工具栏点击等)由轮询同步。
  // 不在手势激活时读 getCurrentToolId()——setCurrentTool 有异步提交窗口。
  let toolMirror = 'select'
  const pollTimer = setInterval(() => {
    toolMirror = editor.getCurrentToolId()
    if (gestureTool == null && !eraserHeld) restingTool = toolMirror
  }, 100)
  const setToolTracked = (t: string) => {
    toolMirror = t
    editor.setCurrentTool(t)
  }

  const keyModNow = (): PenTool | null =>
    ctrlAlt1Down && ctrlAlt2Down ? 'hand' : ctrlAlt1Down ? 'draw' : ctrlAlt2Down ? 'select' : null
  const modNow = (): PenTool | null => penMod ?? keyModNow()

  const applyGesture = () => {
    const m = modNow()
    if (m != null) {
      if (!gestureActive) {
        restingTool = toolMirror
        gestureActive = true
      }
      gestureTool = m
      setToolTracked(m)
    } else if (gestureActive) {
      gestureTool = null
      gestureActive = false
      setToolTracked(restingTool)
    }
  }

  const decide = (e: PointerEvent): PenTool | null => {
    if (eraserHeld) return 'eraser'
    const b = e.buttons
    if ((b & 32) && (b & 64)) return 'hand'
    if (b & 32) return 'draw'
    if (b & 64) return 'select'
    return null
  }

  const onPen = (e: PointerEvent) => {
    if (e.pointerType !== 'pen') return
    lastPenAt = performance.now()
    if (e.type === 'pointerdown' && e.button === 5) eraserHeld = true
    if ((e.type === 'pointerup' || e.type === 'pointercancel') && (e.button === 5 || e.buttons === 0)) {
      eraserHeld = false
    }
    if (e.type === 'pointerdown' && e.button === 0) penTipDown = true
    if ((e.type === 'pointerup' || e.type === 'pointercancel') && (e.button === 0 || e.buttons === 0)) {
      penTipDown = false
    }

    const next = decide(e)
    if (next !== penMod) {
      // 落笔绘画中忽略新的侧键手势,防止误碰打断当前笔画
      if (penMod == null && next != null && penTipDown) return
      penMod = next
      applyGesture()
    }
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.type === 'keydown') {
      if (e.repeat) return
      if (e.ctrlKey && e.altKey && e.code === 'Digit1') ctrlAlt1Down = true
      else if (e.ctrlKey && e.altKey && e.code === 'Digit2') ctrlAlt2Down = true
      if (ctrlAlt1Down || ctrlAlt2Down) applyGesture()
    } else if (e.type === 'keyup') {
      if (e.code === 'Digit1' && ctrlAlt1Down) {
        ctrlAlt1Down = false
        applyGesture()
      } else if (e.code === 'Digit2' && ctrlAlt2Down) {
        ctrlAlt2Down = false
        applyGesture()
      }
    }
  }

  // 屏蔽 pen 引发的右键菜单(长按笔尖 / 桶键映射右键);鼠标右键不受影响
  const onCtx = (e: MouseEvent) => {
    if (performance.now() - lastPenAt < 1500) {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
  }

  container.addEventListener('pointermove', onPen, true)
  container.addEventListener('pointerdown', onPen, true)
  container.addEventListener('pointerup', onPen, true)
  container.addEventListener('pointercancel', onPen, true)
  container.addEventListener('contextmenu', onCtx, true)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('keyup', onKey, true)

  return () => {
    container.removeEventListener('pointermove', onPen, true)
    container.removeEventListener('pointerdown', onPen, true)
    container.removeEventListener('pointerup', onPen, true)
    container.removeEventListener('pointercancel', onPen, true)
    container.removeEventListener('contextmenu', onCtx, true)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('keyup', onKey, true)
    clearInterval(pollTimer)
  }
}



/* ================= 点阵质感层 ================= */
function setupDots(editor: Editor): () => void {
  const container = editor.getContainer()
  const dots = document.createElement('div')
  dots.className = 'dsh-dots'
  container.insertBefore(dots, container.firstChild)

  let lastKey = ''
  let raf = 0
  const tick = () => {
    const cam = editor.getCamera()
    const key = `${cam.x},${cam.y},${cam.z}`
    if (key !== lastKey) {
      lastKey = key
      const origin = editor.pageToScreen({ x: 0, y: 0 })
      const unit = editor.pageToScreen({ x: 1, y: 0 })
      const scale = unit.x - origin.x
      const rect = container.getBoundingClientRect()
      const bg = DOT_SPACING * scale
      dots.style.backgroundSize = `${bg}px ${bg}px`
      dots.style.backgroundPosition = `${origin.x - rect.left}px ${origin.y - rect.top}px`
    }
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)

  return () => {
    if (raf) cancelAnimationFrame(raf)
    dots.remove()
  }
}

/* ================= 应用组件 ================= */
function App() {
  const [boards, setBoards] = useState<Board[]>(loadBoards)
  const [currentId, setCurrentId] = useState<string>(() => loadBoards()[0].id)
  const [panelOpen, setPanelOpen] = useState(false)
  const [renameId, setRenameId] = useState<string | null>(null)
  const [bg, setBg] = useState<BgMode>(loadBg)
  const [helpOpen, setHelpOpen] = useState(false)
  const editorRef = useRef<Editor | null>(null)
  const bgRef = useRef<BgMode>(bg)
  bgRef.current = bg

  const current = boards.find((b) => b.id === currentId) ?? boards[0]

  const persistBoards = (next: Board[]) => {
    setBoards(next)
    try { localStorage.setItem(BOARDS_KEY, JSON.stringify(next)) } catch {}
  }

  // 首次加载也落盘,保证列表可预测
  useEffect(() => {
    try {
      if (!localStorage.getItem(BOARDS_KEY)) localStorage.setItem(BOARDS_KEY, JSON.stringify(boards))
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const applyBg = (editor: Editor, mode: BgMode) => {
    try {
      editor.updateInstanceState({ isGridMode: mode === 'grid' })
      const dots = editor.getContainer().querySelector('.dsh-dots') as HTMLElement | null
      if (dots) dots.style.display = mode === 'dots' ? 'block' : 'none'
    } catch {}
  }

  const cycleBg = () => {
    const order: BgMode[] = ['dots', 'grid', 'plain']
    const next = order[(order.indexOf(bgRef.current) + 1) % order.length]
    setBg(next)
    try { localStorage.setItem(BG_KEY, next) } catch {}
    if (editorRef.current) applyBg(editorRef.current, next)
  }

  const createBoard = () => {
    const id = 'b' + Date.now().toString(36)
    const name = `白板 ${boards.length + 1}`
    persistBoards([...boards, { id, name }])
    setCurrentId(id)
    setPanelOpen(false)
  }

  const deleteBoard = (id: string) => {
    if (boards.length <= 1) return
    const b = boards.find((x) => x.id === id)
    if (!b) return
    if (!window.confirm(`删除白板「${b.name}」?其中所有内容将丢失,不可恢复。`)) return
    const next = boards.filter((x) => x.id !== id)
    persistBoards(next)
    if (currentId === id) setCurrentId(next[0].id)
    try { indexedDB.deleteDatabase('TLDRAW_DOCUMENT_offline-whiteboard-' + id) } catch {}
  }

  const renameBoard = (id: string, name: string) => {
    if (!name.trim()) return
    persistBoards(boards.map((b) => (b.id === id ? { ...b, name: name.trim() } : b)))
    setRenameId(null)
  }

  const handleMount = (editor: Editor) => {
    ;(globalThis as Record<string, unknown>).__editor = editor
    editorRef.current = editor
    applyBg(editor, bgRef.current)
    // 清理历史遗留的遮盖线(meta.dshMask 标记的背景色遮盖线):
    // tldraw 从 IndexedDB 异步加载数据,一次性清理会跑在加载之前删不到,
    // 所以改为持续轮询——遮盖线一出现立即删除
    const maskCleanupTimer = setInterval(() => {
      try {
        for (const sh of editor.getCurrentPageShapes()) {
          if ((sh.meta as Record<string, unknown> | undefined)?.dshMask) {
            // 遮盖线是锁定的(isLocked),先解锁再删
            try {
              editor.updateShape({ id: sh.id, type: sh.type, isLocked: false } as never)
            } catch (err) {
              console.warn('[cleanup] unlock failed', err)
            }
            try {
              editor.deleteShape(sh.id)
            } catch (err) {
              console.warn('[cleanup] delete failed', err)
            }
          }
        }
      } catch {}
    }, 400)
    const cleanups = [
      setupWheelZoom(editor),
      setupMiddlePan(editor),
      setupPenButtons(editor),
      setupDots(editor),
      () => clearInterval(maskCleanupTimer),
    ]
    return () => cleanups.forEach((c) => c())
  }

  // 背景模式 / 白板切换后应用
  useEffect(() => {
    if (editorRef.current) applyBg(editorRef.current, bg)
  }, [bg, currentId])

  const bgIcon = bg === 'dots' ? '∷' : bg === 'grid' ? '⊞' : '□'
  const bgTitle = bg === 'dots' ? '背景:点阵(点击切换)' : bg === 'grid' ? '背景:网格(点击切换)' : '背景:素白(点击切换)'

  return (
    <div className="dsh-app">
      <Tldraw
        key={currentId}
        persistenceKey={`offline-whiteboard-${currentId}`}
        inferDarkMode
        onMount={handleMount}
      />
      <div className="dsh-toolbar">
        <button
          className="dsh-tb-btn"
          data-testid="dsh-board-btn"
          onClick={() => setPanelOpen(!panelOpen)}
          title="白板列表"
        >
          ▦ {current.name}
        </button>
        <button
          className="dsh-tb-btn"
          data-testid="dsh-bg-btn"
          onClick={cycleBg}
          title={bgTitle}
        >
          {bgIcon}
        </button>
        <button
          className="dsh-tb-btn"
          data-testid="dsh-help-btn"
          onClick={() => setHelpOpen(!helpOpen)}
          title="帮助"
        >
          ?
        </button>
      </div>

      {panelOpen && (
        <div className="dsh-panel" data-testid="dsh-board-panel">
          <div className="dsh-panel-title">白板</div>
          {boards.map((b) => (
            <div key={b.id} className={'dsh-board-item' + (b.id === currentId ? ' dsh-current' : '')}>
              {renameId === b.id ? (
                <input
                  className="dsh-rename"
                  autoFocus
                  defaultValue={b.name}
                  onBlur={(e) => renameBoard(b.id, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') renameBoard(b.id, (e.target as HTMLInputElement).value)
                    if (e.key === 'Escape') setRenameId(null)
                  }}
                />
              ) : (
                <>
                  <span className="dsh-board-name" onClick={() => { setCurrentId(b.id); setPanelOpen(false) }}>
                    {b.name}
                  </span>
                  <span className="dsh-board-ops">
                    <button title="重命名" onClick={() => setRenameId(b.id)}>✎</button>
                    {boards.length > 1 && (
                      <button title="删除" data-testid="dsh-del-board" onClick={() => deleteBoard(b.id)}>🗑</button>
                    )}
                  </span>
                </>
              )}
            </div>
          ))}
          <button className="dsh-new-board" data-testid="dsh-new-board" onClick={createBoard}>
            + 新建白板
          </button>
        </div>
      )}

      {helpOpen && (
        <div className="dsh-help-mask" onClick={() => setHelpOpen(false)}>
          <div className="dsh-help" data-testid="dsh-help" onClick={(e) => e.stopPropagation()}>
            <div className="dsh-help-title">使用帮助 <button className="dsh-help-close" onClick={() => setHelpOpen(false)}>×</button></div>
            <div className="dsh-help-sec">鼠标</div>
            <div>中键拖拽 = 平移画布 · 滚轮 = 缩放 · 空格 + 拖拽 = 平移</div>
            <div className="dsh-help-sec">数位笔(需驱动配合,见 README)</div>
            <div>靠近笔尖键按住 = 画笔 · 靠后键按住 = 套索框选 · 两键同按 = 平移 · 笔尾 = 局部橡皮擦</div>
            <div className="dsh-help-sec">通用快捷键</div>
            <div>Ctrl+Z / Ctrl+Shift+Z = 撤销 / 重做 · Del = 删除选中 · Ctrl+D = 复制 · Esc = 取消选择</div>
            <div className="dsh-help-sec">其他</div>
            <div>地址后加 ?pdebug 可显示笔事件原始值(排查按键问题)</div>
          </div>
        </div>
      )}
    </div>
  )
}

/** 按键诊断覆盖层:地址后加 ?pdebug 打开,实时显示笔事件原始值 */
function setupPenDebug() {
  if (!location.search.includes('pdebug')) return
  const el = document.createElement('div')
  el.style.cssText = 'position:fixed;top:8px;left:8px;z-index:99999;background:rgba(0,0,0,.8);color:#0f0;font:12px monospace;padding:6px 10px;border-radius:6px;pointer-events:none;white-space:pre'
  document.body.appendChild(el)
  const show = (e: PointerEvent) => {
    el.textContent = `type=${e.pointerType} button=${e.button} buttons=${e.buttons}`
  }
  for (const t of ['pointerdown', 'pointermove', 'pointerup'] as const) {
    window.addEventListener(t, show, true)
  }
}

setupPenDebug()

createRoot(document.getElementById('root')!).render(<App />)
