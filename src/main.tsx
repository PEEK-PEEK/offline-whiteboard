import { useEffect, useRef, useState } from 'react'
import { DshMinimap } from './dshMinimap'
import { createRoot } from 'react-dom/client'
import { Tldraw, type Editor } from 'tldraw'
import 'tldraw/tldraw.css'
import { buildCanvasExport, renderCanvasArtifacts } from './agentExport'
import { executeAgentCommand } from './agentWrite'
import { mountInkCanvas } from './inkCanvas'
import { EraseShapeUtil, convertLegacyMasksToEraseShapes, sweepInvisibleDrawsAndEraseMarks } from './eraseShape'
import { pluginRuntime, type AppBridge, type PluginAPI } from './plugins/runtime'
import { registerBuiltinPlugins } from './plugins/builtins'
import { CommandPalette, DshMainMenu, dispatchUiAction, PluginPanelHost, useRuntimeVersion } from './commands'
import {
  ERASER_BASE_RADII,
  PartialDrawShapeUtil,
  PartialEraserTool,
  getEraserMode,
  getEraserScreenRadius,
  getEraserSize,
  getEraserSpeedEnabled,
  setEraserMode,
  setEraserSize,
  setEraserSpeedEnabled,
  type EraserMode,
  type EraserSize,
} from './partialEraser'

const DOT_SPACING = 24 // 点阵逻辑间距(px,页面坐标)
const BOARDS_KEY = 'dsh-boards-v1'
const BG_KEY = 'dsh-bg-mode-v1'
const AGENT_ENABLED_KEY = 'dsh-agent-enabled-v1' // AI 协作开关,默认关
// 自定义 tldraw 扩展(模块级常量:保持引用稳定,避免重复注册)
const SHAPE_UTILS = [PartialDrawShapeUtil, EraseShapeUtil]
const CUSTOM_TOOLS = [PartialEraserTool]

type Board = { id: string; name: string }
type BgMode = 'dots' | 'grid' | 'plain'

// Electron preload 暴露的桌面能力(浏览器模式不存在,自动跳过)
type BackupPayload = {
  format: string
  savedAt: string
  boardId: string
  boardName: string
  boards: Board[]
  snapshot: unknown
}
type DesktopBridge = {
  backup: (payload: BackupPayload) => Promise<{ ok: boolean; error?: string; savedAt?: string; file?: string }>
  listBackups: () => Promise<{ ok: boolean; backups: { file: string; mtime: number; size: number }[]; dir?: string }>
  loadBackup: (boardId: string) => Promise<{ ok: boolean; payload?: BackupPayload; error?: string; mtime?: number }>
  openBackups: () => Promise<{ ok: boolean; dir?: string }>
  saveAgentExport: (payload: {
    boardId: string
    boardName: string
    json: string
    pngBase64?: string | null
    svg?: string | null
    boards: Board[]
  }) => Promise<{ ok: boolean; error?: string; dir?: string; json?: string; png?: string | null; svg?: string | null }>
  getAgentDir?: () => Promise<{ ok: boolean; dir?: string; error?: string }>
  pollAgentCommands: () => Promise<{
    ok: boolean
    error?: string
    commands: Array<{ id: string; items?: unknown; createdAt?: string }>
  }>
  finishAgentCommand: (id: string, result: unknown) => Promise<{ ok: boolean; error?: string }>
  setAgentEnabled?: (enabled: boolean) => Promise<{ ok: boolean; enabled?: boolean; error?: string }>
  listPlugins?: () => Promise<{ ok: boolean; dir?: string; plugins?: Array<{ id: string; file: string; source: string }>; error?: string }>
  openPlugins?: () => Promise<{ ok: boolean; dir?: string; error?: string }>
}
declare global {
  interface Window {
    dshDesktop?: DesktopBridge
    dshPlugins?: PluginAPI
  }
}

// 注册内置插件（与本地插件共用同一 setup(api) 管线）并暴露调试 API
registerBuiltinPlugins()
try { window.dshPlugins = pluginRuntime.publicAPI } catch {}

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
// 两种模式自动切换:
// 1) GPU transform 模式(常用缩放级别):点阵层只更新 CSS transform(translate+scale),
//    由合成器直接完成,不触发重绘;相位用 modulo 24 对齐到 tldraw 页面网格。
//    pageToScreen = (page + cam) * z,点阵中心落在 z*(cam + 12 + 24k),与笔画层严格同步。
// 2) 重绘模式(缩放到很小,transform 模式覆盖不全屏时兜底):保持 v1.1 的
//    background-size/position 更新方式,任意缩放级别都保证全屏覆盖。
function setupDots(editor: Editor): () => void {
  const container = editor.getContainer()
  const dots = document.createElement('div')
  dots.className = 'dsh-dots'
  container.insertBefore(dots, container.firstChild)

  const PAD = 300 // transform 模式下的覆盖余量(px,局部坐标)
  const PERIOD = DOT_SPACING
  let lastKey = ''
  let mode: 'transform' | 'bg' | '' = ''
  let raf = 0

  const applyBgMode = (rect: DOMRect, z: number) => {
    if (mode !== 'bg') {
      mode = 'bg'
      dots.style.left = '0'
      dots.style.top = '0'
      dots.style.right = '0'
      dots.style.bottom = '0'
      dots.style.width = 'auto'
      dots.style.height = 'auto'
      dots.style.transform = ''
    }
    const origin = editor.pageToScreen({ x: 0, y: 0 })
    const bg = PERIOD * z
    dots.style.backgroundSize = `${bg}px ${bg}px`
    dots.style.backgroundPosition = `${origin.x - rect.left}px ${origin.y - rect.top}px`
  }

  const applyTransformMode = (rect: DOMRect, cam: { x: number; y: number; z: number }) => {
    const W = rect.width
    const H = rect.height
    if (mode !== 'transform') {
      mode = 'transform'
      dots.style.left = `${-PAD}px`
      dots.style.top = `${-PAD}px`
      dots.style.right = 'auto'
      dots.style.bottom = 'auto'
      dots.style.width = `${W + PAD * 2}px`
      dots.style.height = `${H + PAD * 2}px`
      dots.style.backgroundSize = `${PERIOD}px ${PERIOD}px`
      dots.style.backgroundPosition = '0 0'
    }
    const z = cam.z
    // A ∈ (-24, 0]:只吸收整数个 24 周期,格点不变(相位等价),但保证左/上边缘覆盖到 0
    const A = cam.x - PERIOD * Math.ceil(cam.x / PERIOD)
    const B = cam.y - PERIOD * Math.ceil(cam.y / PERIOD)
    // 元素左上角在容器 (-PAD,-PAD);transform-origin 0 0;
    // 局部点 p 的容器坐标 = -PAD + z*p + t;取 t = PAD + z*A 使格点落在 z*(cam+12+24k)
    dots.style.transform = `translate(${(PAD + z * A).toFixed(2)}px, ${(PAD + z * B).toFixed(2)}px) scale(${z})`
  }

  const tick = () => {
    const cam = editor.getCamera()
    const key = `${cam.x},${cam.y},${cam.z}`
    if (key !== lastKey) {
      lastKey = key
      const rect = container.getBoundingClientRect()
      const W = rect.width
      const H = rect.height
      const z = cam.z
      // transform 模式覆盖条件:z*(W+2PAD-24) >= W 且 z*(H+2PAD-24) >= H
      const minZ = Math.max(W / (W + 2 * PAD - PERIOD), H / (H + 2 * PAD - PERIOD))
      if (z >= minZ) applyTransformMode(rect, cam)
      else applyBgMode(rect, z)
    }
    raf = requestAnimationFrame(tick)
  }
  raf = requestAnimationFrame(tick)

  // 窗口缩放后下一次 tick 重算尺寸
  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => { lastKey = '' })
    : null
  ro?.observe(container)

  return () => {
    if (raf) cancelAnimationFrame(raf)
    ro?.disconnect()
    dots.remove()
  }
}

// 局部橡皮的“所见即所得”圆环光标: 直径与真实擦除直径一致(屏幕常量), 仅在橡皮工具激活且指针在画布内时显示
function setupEraserCursor(editor: Editor): () => void {
  const container = editor.getContainer()
  const ring = document.createElement('div')
  ring.className = 'dsh-eraser-cursor'
  ring.style.width = '26px'
  ring.style.height = '26px'
  ring.style.left = '0px'
  ring.style.top = '0px'
  ring.style.display = 'none'
  document.body.appendChild(ring)
  let inside = false
  let raf = 0
  const onEnter = () => { inside = true }
  const onLeave = () => { inside = false }
  const tick = () => {
    const active = editor.getCurrentToolId() === 'eraser' && inside
    ring.style.display = active ? 'block' : 'none'
    if (active) {
      const rect = container.getBoundingClientRect()
      const p = editor.inputs.currentScreenPoint
      const d = getEraserScreenRadius() * 2
      ring.style.width = d.toFixed(1) + 'px'
      ring.style.height = d.toFixed(1) + 'px'
      ring.style.transform = `translate(${(rect.left + p.x - d / 2).toFixed(1)}px, ${(rect.top + p.y - d / 2).toFixed(1)}px)`
    }
    raf = requestAnimationFrame(tick)
  }
  container.addEventListener('pointerenter', onEnter)
  container.addEventListener('pointerleave', onLeave)
  raf = requestAnimationFrame(tick)
  return () => {
    cancelAnimationFrame(raf)
    container.removeEventListener('pointerenter', onEnter)
    container.removeEventListener('pointerleave', onLeave)
    ring.remove()
  }
}

// tldraw 在检测到数位笔按下后会自动打开 isPenMode（防手掌误触，并显示「退出钢笔模式」按钮）。
// 铁律：绝不能在 pointermove 上退出 isPenMode！数位笔抬起/悬停离开数位板瞬间，Windows/数位板驱动
// 会补发 pointerType === 'mouse' 的移动事件。如果此时把 isPenMode 改成 false，tldraw 不再丢弃该 mouse move，
// Drawing 状态机里 `this.isPen && !inputs.isPen` 成立 → bailToMark(把刚写的笔迹删掉) + startShape(用鼠标点重起一笔)
// ——这就是“写完一笔闪一下/笔一离开数位板就退出钢笔模式/偶尔少一笔”的真正根因。
// 正确做法：只在真正的鼠标左键按下（且当前没有正在书写的手势）时退出 isPenMode，鼠标第一次点击即可正常使用。
function setupPenModeRelease(editor: Editor): () => void {
  const release = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return
    try {
      if (editor.inputs.isPointing) return
      if (editor.getInstanceState().isPenMode) editor.updateInstanceState({ isPenMode: false })
    } catch {}
  }
  window.addEventListener('pointerdown', release, true)
  return () => { window.removeEventListener('pointerdown', release, true) }
}

// 数位笔手势完整性守护：
// 1) 手势进行中，过滤掉非起手 pointerId 的 move/up（触控第二指、手掌误触或驱动合成鼠标事件不得打断当前笔迹）；
// 2) 手势进行中锁定 info.isPen 与起手一致，杜绝 Drawing 因输入源误判切换而 bailToMark 重画；
// 3) tldraw useCanvasEvents 原生没有监听 pointercancel：数位笔被系统/驱动 cancel 时补发标准 pointer_up 正常收笔，
//    避免卡在 draw.drawing 与 isComplete=false（后者会让笔迹永远游离在瓦片之外，缩放/重绘时闪烁或消失）；
// 4) 兜底把任何不在 draw.drawing 状态下的 isComplete===false 残留笔迹标为完成并烘焙进瓦片（不进撤销历史）。
function setupPenGestureGuard(editor: Editor): () => void {
  const orig = editor.dispatch.bind(editor)
  const guarded = ((info: any) => {
    try {
      if (info && info.type === 'pointer' && editor.inputs.isPointing) {
        const captured = (editor as unknown as { capturedPointerId?: number | null }).capturedPointerId
        const pid = info.pointerId as number | undefined
        if (captured != null && pid != null && pid !== captured) {
          if (info.name === 'pointer_move' || info.name === 'pointer_up' || info.name === 'pointer_cancel') return editor
        }
        if ((info.name === 'pointer_move' || info.name === 'pointer_up') && info.isPen !== editor.inputs.isPen) {
          info = { ...info, isPen: editor.inputs.isPen }
        }
      }
    } catch {}
    return orig(info)
  }) as Editor['dispatch']
  editor.dispatch = guarded

  const finalizeOrphanIncomplete = () => {
    try {
      if (editor.inputs.isPointing || editor.getPath().indexOf('draw.drawing') !== -1) return
      const stale = editor.getCurrentPageShapes().filter(
        (s) => (s.type === 'draw' || s.type === 'highlight') && (s.props as { isComplete?: boolean })?.isComplete === false,
      )
      if (stale.length) {
        editor.run(() => {
          editor.updateShapes(stale.map((s) => ({ id: s.id, type: s.type, props: { isComplete: true } })) as never)
        }, { history: 'ignore' })
      }
    } catch {}
  }

  const container = editor.getContainer()
  const onPointerCancel = (e: PointerEvent) => {
    try {
      if (!editor.inputs.isPointing) return
      const captured = (editor as unknown as { capturedPointerId?: number | null }).capturedPointerId
      if (captured != null && e.pointerId !== captured) return
      orig({
        type: 'pointer', target: 'canvas', name: 'pointer_up',
        point: { x: e.clientX, y: e.clientY, z: e.pressure || 0.5 },
        shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.metaKey || e.ctrlKey, metaKey: e.metaKey,
        accelKey: e.metaKey || e.ctrlKey, pointerId: e.pointerId, button: 0, isPen: e.pointerType === 'pen',
      } as never)
    } catch {}
    setTimeout(finalizeOrphanIncomplete, 0)
  }
  const onPointerUpOrBlur = () => { setTimeout(finalizeOrphanIncomplete, 0) }
  const onBlur = () => { setTimeout(finalizeOrphanIncomplete, 80) }

  container.addEventListener('pointercancel', onPointerCancel, true)
  window.addEventListener('pointerup', onPointerUpOrBlur)
  window.addEventListener('blur', onBlur)

  return () => {
    try { editor.dispatch = orig } catch {}
    container.removeEventListener('pointercancel', onPointerCancel, true)
    window.removeEventListener('pointerup', onPointerUpOrBlur)
    window.removeEventListener('blur', onBlur)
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
  const [fpsOn, setFpsOn] = useState(() => typeof location !== 'undefined' && location.search.includes('fps'))
  const fpsRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const lastBackupRef = useRef<string>('')
  const [backupStatus, setBackupStatus] = useState<string>('')
  const [agentStatus, setAgentStatus] = useState<string>('')
  const [agentEnabled, setAgentEnabled] = useState<boolean>(() => {
    try { return localStorage.getItem(AGENT_ENABLED_KEY) === '1' } catch { return false }
  })
  const [eraserSpeed, setEraserSpeed] = useState<boolean>(() => getEraserSpeedEnabled())
  const [eraserMode, setEraserModeState] = useState<EraserMode>(() => getEraserMode())
  const [eraserSize, setEraserSizeState] = useState<EraserSize>(() => getEraserSize())
  const [toolId, setToolId] = useState<string>('select')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [paletteQuery, setPaletteQuery] = useState('')
  const [focusOn, setFocusOn] = useState<boolean>(() => pluginRuntime.isFocusMode())
  useRuntimeVersion() // 订阅插件注册表变化（命令/模板/插件列表）
  const bgRef = useRef<BgMode>(bg)
  bgRef.current = bg
  const boardsRef = useRef<Board[]>(boards)
  boardsRef.current = boards
  const currentIdRef = useRef<string>(currentId)
  currentIdRef.current = currentId
  const cycleBgRef = useRef<(() => void) | null>(null)

  const current = boards.find((b) => b.id === currentId) ?? boards[0]

  const persistBoards = (next: Board[]) => {
    boardsRef.current = next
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
  cycleBgRef.current = cycleBg

  const createBoard = (name?: string) => {
    const id = 'b' + Date.now().toString(36)
    const finalName = name && name.trim() ? name.trim() : `白板 ${boardsRef.current.length + 1}`
    persistBoards([...boardsRef.current, { id, name: finalName }])
    setCurrentId(id)
    currentIdRef.current = id
    setPanelOpen(false)
  }

  const switchBoard = (id: string) => {
    if (!boardsRef.current.some((b) => b.id === id)) return
    setCurrentId(id)
    currentIdRef.current = id
    setPanelOpen(false)
  }

  // 把 App 能力桥接给插件运行时（所有内置/本地插件共享同一 AppBridge）
  useEffect(() => {
    const bridge: AppBridge & Record<string, unknown> = {
      getEditor: () => editorRef.current,
      getBoard: () => boardsRef.current.find((b) => b.id === currentIdRef.current) ?? boardsRef.current[0],
      getBoards: () => boardsRef.current,
      createBoard,
      switchBoard,
      openCommandPalette: (q?: string) => {
        setPaletteQuery(q || '')
        setPaletteOpen(true)
        setPanelOpen(false)
      },
      setFocusMode: (on: boolean) => setFocusOn(on),
      isFocusMode: () => pluginRuntime.isFocusMode(),
      openPluginsFolder: () => { window.dshDesktop?.openPlugins?.().catch(() => {}) },
      cycleBg: () => cycleBgRef.current?.(),
      openHelp: () => setHelpOpen(true),
      reloadLocalPlugins: () => pluginRuntime.reloadLocalPlugins(),
    }
    pluginRuntime.setBridge(bridge)
    // 启动后异步读取本地插件，单个脚本出错仅 toast，不影响主程序
    pluginRuntime.reloadLocalPlugins()
    return () => pluginRuntime.clearBridge()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const deleteBoard = (id: string) => {
    if (boards.length <= 1) return
    const b = boards.find((x) => x.id === id)
    if (!b) return
    if (!window.confirm(`删除白板「${b.name}」?其中所有内容将丢失,不可恢复。`)) return
    const next = boards.filter((x) => x.id !== id)
    persistBoards(next)
    if (currentId === id) setCurrentId(next[0].id)
    try {
      // tldraw 3.x 实际库名为 TLDRAW_DOCUMENT_v2<persistenceKey>；同时兼容旧前缀清理
      const known = ['TLDRAW_DOCUMENT_v2offline-whiteboard-' + id, 'TLDRAW_DOCUMENT_offline-whiteboard-' + id]
      for (const n of known) { try { indexedDB.deleteDatabase(n) } catch {} }
      if (typeof indexedDB.databases === 'function') {
        indexedDB.databases().then((list) => {
          for (const d of list) {
            if (d.name && (d.name.includes('offline-whiteboard-' + id) || d.name.endsWith('-' + id)) && d.name.includes('TLDRAW_DOCUMENT')) {
              try { indexedDB.deleteDatabase(d.name) } catch {}
            }
          }
        }).catch(() => {})
      }
    } catch {}
  }

  const renameBoard = (id: string, name: string) => {
    if (!name.trim()) return
    persistBoards(boards.map((b) => (b.id === id ? { ...b, name: name.trim() } : b)))
    setRenameId(null)
  }

  const handleMount = (editor: Editor) => {
    ;(globalThis as Record<string, unknown>).__editor = editor
    ;(globalThis as Record<string, unknown>).__dshMigrateLegacyMasks = () => convertLegacyMasksToEraseShapes(editor)
    editorRef.current = editor
    applyBg(editor, bgRef.current)
    // 启动后把旧版 per-shape 遮罩 (meta.dshMasks) 迁移为页面坐标的擦除痕形状（视觉等价、不进撤销历史）。
    // tldraw 从 IndexedDB 异步加载，分几次兜底。
    const compactNow = () => {
      try {
        const r = convertLegacyMasksToEraseShapes(editor)
        if (r.shapes > 0) console.info(`[eraser] migrated legacy masks: ${r.shapes} shapes → ${r.strokes} erase strokes`)
        const sw = sweepInvisibleDrawsAndEraseMarks(editor)
        if (sw.removedDraws || sw.removedEraseShapes || sw.trimmedEraseShapes) {
          console.info(`[eraser] swept invisible draws=${sw.removedDraws} empty eraseMarks=${sw.removedEraseShapes} trimmed=${sw.trimmedEraseShapes}`)
        }
      } catch (err) { console.warn('[eraser] compact failed', err) }
    }
    // IndexedDB 异步加载时长不固定：前 15 秒每 1.5 秒幂等执行一次迁移+清扫（幂等，无遗留时开销极小）
    const compactTimer1 = setInterval(compactNow, 1500)
    const compactTimer2 = setTimeout(() => clearInterval(compactTimer1), 15000)
    const compactTimer3 = setTimeout(compactNow, 20000)
    // 清理历史遗留的遮盖线(meta.dshMask):tldraw 从 IndexedDB 异步加载,
    // 挂载后前 8 秒轮询检查即可,之后停止,避免长期后台扫描
    let maskCleanupTicks = 0
    const maskCleanupTimer = setInterval(() => {
      maskCleanupTicks++
      if (maskCleanupTicks > 20) { clearInterval(maskCleanupTimer); return }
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
      setupEraserCursor(editor),
      setupPenModeRelease(editor),
      setupPenGestureGuard(editor),
      mountInkCanvas(editor),
      () => { clearInterval(compactTimer1); clearTimeout(compactTimer2); clearTimeout(compactTimer3) },
      () => clearInterval(maskCleanupTimer),
    ]
    // 插件事件：形状变化（事件驱动，无常驻轮询）
    try {
      const unsub = editor.store.listen(
        () => pluginRuntime.emit('shapesChange', { editor }),
        { source: 'user', scope: 'document' },
      )
      cleanups.push(() => unsub())
    } catch {}
    return () => cleanups.forEach((c) => c())
  }

  // 白板切换/列表变化 → 插件事件
  useEffect(() => {
    pluginRuntime.emit('boardChange', { board: current, boards })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentId, boards])

  // 专注模式、插件注册表订阅
  useEffect(() => pluginRuntime.subscribe(() => setFocusOn(pluginRuntime.isFocusMode())), [])

  // 原生汉堡菜单动作总线：菜单点击后打开对应白板能力
  useEffect(() => {
    const onAction = (e: Event) => {
      const action = (e as CustomEvent<string>).detail
      switch (action) {
        case 'boards':
          setHelpOpen(false)
          setPaletteOpen(false)
          pluginRuntime.closePanel()
          setPanelOpen(true)
          break
        case 'plugins':
          setPanelOpen(false)
          setHelpOpen(false)
          setPaletteOpen(false)
          pluginRuntime.runCommand('plugins.manager')
          break
        case 'command-palette':
          setPanelOpen(false)
          setHelpOpen(false)
          pluginRuntime.closePanel()
          setPaletteQuery('')
          setPaletteOpen(true)
          break
        case 'focus-toggle':
          pluginRuntime.runCommand('focus.toggle')
          break
        case 'bg-cycle':
          cycleBgRef.current?.()
          break
        case 'help':
          setPanelOpen(false)
          setPaletteOpen(false)
          pluginRuntime.closePanel()
          setHelpOpen(true)
          break
      }
    }
    window.addEventListener('dsh-ui-action', onAction)
    return () => window.removeEventListener('dsh-ui-action', onAction)
  }, [])

  // 白板面板 Esc 关闭
  useEffect(() => {
    if (!panelOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setPanelOpen(false) }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [panelOpen])

  // 全局快捷键：Ctrl/Cmd+K 命令面板；命令声明的 Ctrl+Shift+F 专注模式
  // 在用户编辑文字/输入框时不拦截（命令面板自身的输入框除外）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const inInput = !!(
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable || target.closest?.('[contenteditable="true"]'))
      )
      let editingShape = false
      try { editingShape = !!editorRef.current?.getEditingShapeId() } catch {}
      const mod = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()
      if (mod && !e.altKey && key === 'k' && !editingShape) {
        const inPalette = !!target?.closest?.('[data-testid="dsh-command-palette"]')
        if (!inInput || inPalette) {
          e.preventDefault()
          e.stopImmediatePropagation()
          setPaletteQuery('')
          setPaletteOpen((v) => !v)
          setPanelOpen(false)
          pluginRuntime.closePanel()
        }
        return
      }
      if (inInput || editingShape || paletteOpen || !mod || !e.shiftKey) return
      if (key === 'f') {
        e.preventDefault()
        e.stopImmediatePropagation()
        pluginRuntime.runCommand('focus.toggle')
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [paletteOpen])

  // 背景模式 / 白板切换后应用
  useEffect(() => {
    if (editorRef.current) applyBg(editorRef.current, bg)
  }, [bg, currentId])

  // AI 协作开关同步到主进程(控制心跳);关闭时不启动任何 agent 后台
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    if (!bridge || typeof bridge.setAgentEnabled !== 'function') return
    bridge.setAgentEnabled(agentEnabled).catch(() => {})
  }, [agentEnabled])

  // Electron 自动备份:每 8 秒检查一次,白板内容/白板列表有变化才写盘
  // (首次延迟 4 秒,避开白板切换后 tldraw 异步加载 IndexedDB 的空窗口)
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    if (!bridge) return
    let cancelled = false
    const doBackup = async () => {
      const ed = editorRef.current
      if (!ed || cancelled) return
      // 用户正在落笔/拖拽/编辑文字时不做快照序列化,避免写入卡顿;下个周期再备份
      try {
        const inp = ed.inputs as unknown as { isPointing?: boolean; isDragging?: boolean; buttons?: Set<number> }
        if (inp.isPointing || inp.isDragging || (inp.buttons && inp.buttons.size > 0) || ed.getEditingShapeId()) return
      } catch {}
      try {
        const snapshot = ed.store.getStoreSnapshot()
        const snapJson = JSON.stringify(snapshot)
        const boardsJson = JSON.stringify(boards)
        const key = currentId + '|' + snapJson + '|' + boardsJson
        if (key === lastBackupRef.current) return
        const res = await bridge.backup({
          format: 'dsh-whiteboard-backup-v1',
          savedAt: new Date().toISOString(),
          boardId: currentId,
          boardName: current.name,
          boards,
          snapshot,
        })
        if (cancelled) return
        if (res && res.ok) {
          lastBackupRef.current = key
          setBackupStatus(new Date().toLocaleTimeString('zh-CN', { hour12: false }))
        } else {
          setBackupStatus('失败:' + ((res && res.error) || 'unknown'))
        }
      } catch (err) {
        if (!cancelled) setBackupStatus('失败:' + String(err))
      }
    }
    const first = setTimeout(doBackup, 4000)
    const timer = setInterval(doBackup, 8000)
    return () => {
      cancelled = true
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [boards, currentId, current.name])

  // Agent 友好导出:静默 1.5 秒后写 current.json / current.png / current.svg
  // (给本机 DSH agent / MCP 读取画布内容与渲染图,不打扰绘制过程)
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    if (!bridge || !agentEnabled || typeof bridge.saveAgentExport !== 'function') return
    let cancelled = false
    let lastKey = ''
    let dirtyAt = 0
    let saving = false
    const tick = async () => {
      if (cancelled || saving) return
      const ed = editorRef.current
      if (!ed) return
      let key = ''
      try {
        const cam = ed.getCamera()
        const sel = ed.getSelectedShapeIds().join(',')
        key =
          currentId +
          '|' +
          JSON.stringify(ed.store.getStoreSnapshot()) +
          '|' +
          `${cam.x.toFixed(2)},${cam.y.toFixed(2)},${cam.z.toFixed(4)}` +
          '|' +
          sel
      } catch {
        return
      }
      const now = Date.now()
      if (key !== lastKey) {
        lastKey = key
        dirtyAt = now
        return
      }
      if (!dirtyAt || now - dirtyAt < 1500) return
      dirtyAt = 0
      saving = true
      try {
        const exp = buildCanvasExport(ed, { boardId: currentId, boardName: current.name })
        const art = await renderCanvasArtifacts(ed)
        if (art.pngBase64) exp.artifacts.image = { format: 'png', width: art.width, height: art.height, file: 'current.png' }
        if (art.svg) exp.artifacts.svg = { format: 'svg', file: 'current.svg' }
        const res = await bridge.saveAgentExport({
          boardId: currentId,
          boardName: current.name,
          json: JSON.stringify(exp),
          pngBase64: art.pngBase64,
          svg: art.svg,
          boards,
        })
        if (!cancelled) {
          setAgentStatus(res && res.ok ? new Date().toLocaleTimeString('zh-CN', { hour12: false }) : '失败:' + ((res && res.error) || 'unknown'))
        }
      } catch (err) {
        if (!cancelled) setAgentStatus('失败:' + String(err))
      } finally {
        saving = false
      }
    }
    const timer = setInterval(tick, 700)
    const first = setTimeout(tick, 1200)
    return () => {
      cancelled = true
      clearInterval(timer)
      clearTimeout(first)
    }
  }, [boards, currentId, current.name, agentEnabled])

  // Agent 写回:轮询命令队列,在用户未落笔时执行(与用户共用同一画布,一步可撤销)
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    if (!bridge || !agentEnabled || typeof bridge.pollAgentCommands !== 'function') return
    let cancelled = false
    let busy = false
    const tick = async () => {
      if (cancelled || busy) return
      const ed = editorRef.current
      if (!ed) return
      try {
        const inp = ed.inputs as unknown as { isPointing?: boolean; isDragging?: boolean; buttons?: Set<number> }
        if (inp.isPointing || inp.isDragging || (inp.buttons && inp.buttons.size > 0)) return
      } catch {}
      busy = true
      try {
        const res = await bridge.pollAgentCommands()
        if (cancelled || !res || !res.ok || !Array.isArray(res.commands) || res.commands.length === 0) return
        for (const cmd of res.commands) {
          if (!cmd || !cmd.id) continue
          let result: unknown
          try {
            result = executeAgentCommand(ed, cmd)
          } catch (err) {
            result = { ok: false, error: String(err) }
          }
          try { await bridge.finishAgentCommand(cmd.id, result) } catch {}
          if (!cancelled && (result as { ok?: boolean } | null)?.ok) {
            setAgentStatus('收到 AI 写入 · ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }))
          }
        }
      } catch {}
      finally {
        busy = false
      }
    }
    const timer = setInterval(tick, 350)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [currentId, agentEnabled])

  // 手动恢复当前白板的最近备份(确认后覆盖当前内容)
  const restoreBackup = async () => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    const ed = editorRef.current
    if (!bridge || !ed) return
    const res = await bridge.loadBackup(currentId)
    if (!res || !res.ok || !res.payload) {
      window.alert(`没有找到白板「${current.name}」的备份`)
      return
    }
    const savedAt = res.payload.savedAt ? new Date(res.payload.savedAt).toLocaleString() : '未知时间'
    if (!window.confirm(`将用备份(保存于 ${savedAt})覆盖白板「${current.name}」的当前内容,继续?`)) return
    try {
      ed.store.loadStoreSnapshot(res.payload.snapshot as never)
      lastBackupRef.current = ''
      setBackupStatus('已恢复 ' + savedAt)
    } catch (err) {
      window.alert('恢复失败: ' + String(err))
    }
  }

  // AI 协作开关:默认关闭;关闭后渲染层不做 Agent 导出/命令轮询,主进程停心跳
  const toggleAgent = () => {
    const next = !agentEnabled
    setAgentEnabled(next)
    try { localStorage.setItem(AGENT_ENABLED_KEY, next ? '1' : '0') } catch {}
    if (!next) setAgentStatus('')
  }
  // 橡皮速度感应开关(默认开): 快速划过时按速度放大擦除半径, 放慢自动收窄; 圆环光标同步显示实际半径
  const toggleEraserSpeed = () => {
    const next = !eraserSpeed
    setEraserSpeedEnabled(next)
    setEraserSpeed(next)
  }
  const changeEraserMode = (m: EraserMode) => {
    setEraserMode(m)
    setEraserModeState(m)
  }
  const changeEraserSize = (z: EraserSize) => {
    setEraserSize(z)
    setEraserSizeState(z)
  }
  // 轮询当前工具, 用于在激活橡皮时弹出工具选项面板(像画笔的样式面板一样)
  useEffect(() => {
    const t = setInterval(() => {
      try {
        const id = editorRef.current?.getCurrentToolId() || 'select'
        setToolId((prev) => (prev === id ? prev : id))
      } catch {}
    }, 120)
    return () => clearInterval(t)
  }, [])

  // FPS 性能表(?fps 或工具栏 FPS 按钮):统计 rAF 帧率、平均帧间隔、最慢帧
  useEffect(() => {
    if (!fpsOn) return
    let raf = 0
    let last = performance.now()
    let frames = 0
    let acc = 0
    let worst = 0
    let lastReport = last
    const update = (t: number) => {
      const dt = t - last
      last = t
      frames++
      acc += dt
      if (dt > worst) worst = dt
      if (t - lastReport >= 500) {
        const el = fpsRef.current
        if (el) {
          const fps = Math.round((frames * 1000) / (t - lastReport))
          const avg = (acc / frames).toFixed(1)
          let zoomTxt = ''
          try {
            if (editorRef.current) zoomTxt = ` · ${Math.round(editorRef.current.getCamera().z * 100)}%`
          } catch {}
          el.textContent = `${fps} FPS · 平均 ${avg}ms · 最慢 ${worst.toFixed(1)}ms${zoomTxt}`
        }
        frames = 0
        acc = 0
        worst = 0
        lastReport = t
      }
      raf = requestAnimationFrame(update)
    }
    raf = requestAnimationFrame(update)
    return () => cancelAnimationFrame(raf)
  }, [fpsOn])

  return (
    <div className="dsh-app">
      <Tldraw
        key={currentId}
        persistenceKey={`offline-whiteboard-${currentId}`}
        inferDarkMode
        shapeUtils={SHAPE_UTILS}
        tools={CUSTOM_TOOLS}
        onMount={handleMount}
        components={{ MainMenu: DshMainMenu, Minimap: DshMinimap }}
      />
      {toolId === 'eraser' && (
        <div className="dsh-eraser-panel" data-testid="dsh-eraser-panel" role="toolbar" aria-label="橡皮选项">
          <div className="dsh-er-section dsh-er-grid2">
            <button
              className={'dsh-er-btn' + (eraserMode === 'partial' ? ' active' : '')}
              data-testid="dsh-eraser-mode-partial"
              aria-label="局部擦除"
              aria-pressed={eraserMode === 'partial'}
              title="局部擦除：只擦圆环划过的墨迹，原笔迹不丢，可撤销恢复"
              onClick={() => changeEraserMode('partial')}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
                <path d="M22 21H7" />
                <path d="m5 11 9 9" />
              </svg>
            </button>
            <button
              className={'dsh-er-btn' + (eraserMode === 'whole' ? ' active' : '')}
              data-testid="dsh-eraser-mode-whole"
              aria-label="整笔擦除"
              aria-pressed={eraserMode === 'whole'}
              title="整笔擦除（原生效果）：圆环碰到哪个形状就整块删除，松手后一步撤销恢复"
              onClick={() => changeEraserMode('whole')}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 6h18" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
                <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                <line x1="10" x2="10" y1="11" y2="17" />
                <line x1="14" x2="14" y1="11" y2="17" />
              </svg>
            </button>
          </div>
          <div className="dsh-er-section dsh-er-grid4">
            {(['s', 'm', 'l', 'xl'] as EraserSize[]).map((z, zi) => (
              <button
                key={z}
                className={'dsh-er-btn' + (eraserSize === z ? ' active' : '')}
                data-testid={`dsh-eraser-size-${z}`}
                aria-label={`橡皮大小：${{ s: '小', m: '中', l: '大', xl: '特大' }[z]}`}
                aria-pressed={eraserSize === z}
                title={`橡皮大小：${{ s: '小', m: '中', l: '大', xl: '特大' }[z]}（直径 ${ERASER_BASE_RADII[z] * 2}px${eraserSpeed ? '；快速滑动时临时放大' : ''}）`}
                onClick={() => changeEraserSize(z)}
              >
                <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="12" cy="12" r={[3, 4.5, 6, 7.5][zi]} fill="currentColor" />
                </svg>
              </button>
            ))}
          </div>
          <div className="dsh-er-section">
            <button
              className={'dsh-er-btn dsh-er-speed' + (eraserSpeed ? ' on' : '')}
              data-testid="dsh-eraser-speed-panel-toggle"
              aria-label="快速滑动放大"
              aria-pressed={eraserSpeed}
              title={`快速滑动放大：${eraserSpeed ? '开' : '关'}。开启后快速划过时橡皮半径随速度放大（最多约 2.6 倍），放慢自动收窄；与当前橡皮大小等比`}
              onClick={toggleEraserSpeed}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
              </svg>
              <span className="dsh-er-switch" aria-hidden="true"><span className="dsh-er-knob" /></span>
            </button>
          </div>
        </div>
      )}
      <div className="dsh-toolbar">
        <button
          className="dsh-tb-btn"
          data-testid="dsh-bg-btn"
          onClick={cycleBg}
          title={`切换背景（当前：${bg === 'dots' ? '点阵' : bg === 'grid' ? '网格' : '素白'}，点击切换）`}
        >
          {bg === 'dots' ? '∷' : bg === 'grid' ? '⊞' : '□'}
        </button>
        <button
          className={'dsh-tb-btn' + (focusOn ? ' active' : '')}
          data-testid="dsh-focus-btn"
          onClick={() => pluginRuntime.setFocusMode(!focusOn)}
          title="专注模式（Ctrl+Shift+F）：隐藏所有菜单和按钮，只留画布"
          aria-pressed={focusOn}
        >
          ◎
        </button>
        <button
          className="dsh-tb-btn"
          data-testid="dsh-fps-btn"
          onClick={() => setFpsOn(!fpsOn)}
          title="帧率性能表"
        >
          FPS
        </button>
      </div>

      {fpsOn && <div className="dsh-fps" data-testid="dsh-fps" ref={fpsRef} />}

      {panelOpen && (
        <div className="dsh-panel" data-testid="dsh-board-panel">
          <div className="dsh-panel-title">白板与备份</div>
          {editorRef.current && (() => {
            // 画布体检: 用久了有没有膨胀(形状数/局部擦除遮罩点数), 超过 800 个形状时建议拆新板
            let total = 0
            let draws = 0
            let erases = 0
            try {
              const shapes = editorRef.current.getCurrentPageShapes()
              total = shapes.length
              for (const s of shapes) {
                if (s.type === 'draw') draws++
                else if (s.type === 'dsh-erase') erases++
              }
            } catch {}
            const heavy = total > 800
            return (
              <div className="dsh-backup-status" data-testid="dsh-canvas-health" style={{ marginBottom: 6 }}>
                画布体检：{total} 个对象（手绘 {draws} 笔{erases ? ` · 局部擦除 ${erases} 处` : ''}）
                {heavy ? ' · 画布较大，建议新建白板继续（旧板保留）' : ''}
              </div>
            )
          })()}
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
                  <span className="dsh-board-name" onClick={() => switchBoard(b.id)}>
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
          <button className="dsh-new-board" data-testid="dsh-new-board" onClick={() => createBoard()}>
            + 新建白板
          </button>
          <div className="dsh-panel-sep" />
          {typeof window !== 'undefined' && window.dshDesktop && (
            <div className="dsh-backup-box">
              <div className="dsh-backup-row">
                <button
                  className="dsh-backup-btn"
                  data-testid="dsh-open-backups"
                  onClick={() => window.dshDesktop?.openBackups()}
                  title="打开自动备份文件夹"
                >
                  备份文件夹
                </button>
                <button
                  className="dsh-backup-btn"
                  data-testid="dsh-restore-backup"
                  onClick={restoreBackup}
                  title="用最近一次自动备份恢复当前白板"
                >
                  恢复最近备份
                </button>
              </div>
              <div className="dsh-backup-status" data-testid="dsh-backup-status">
                自动备份{backupStatus ? ' · 上次 ' + backupStatus : ' …'}
              </div>
              <div className="dsh-backup-row" style={{ marginTop: '6px' }}>
                <button
                  className="dsh-backup-btn"
                  data-testid="dsh-eraser-speed-toggle"
                  onClick={toggleEraserSpeed}
                  title="开启后：快速划过时橡皮自动扩大（最多 2.6 倍），放慢自动收窄；圆环光标显示真实擦除范围"
                >
                  橡皮加速扩大：{eraserSpeed ? '开' : '关'}
                </button>
              </div>
              {typeof window !== 'undefined' && window.dshDesktop && typeof window.dshDesktop.saveAgentExport === 'function' && (
                <>
                  <div className="dsh-backup-row" style={{ marginTop: '6px' }}>
                    <button
                      className="dsh-backup-btn"
                      data-testid="dsh-agent-toggle"
                      onClick={toggleAgent}
                      title="开启后允许本机 DSH agent 读取/写回画布；关闭时零后台开销"
                    >
                      AI 协作：{agentEnabled ? '开' : '关'}
                    </button>
                  </div>
                  <div className="dsh-backup-status" data-testid="dsh-agent-status">
                    {agentEnabled ? `Agent 视图${agentStatus ? ' · 上次 ' + agentStatus : ' …'}` : 'AI 协作已关闭（纯用户模式，零后台开销）'}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {helpOpen && (
        <div className="dsh-help-mask" onClick={() => setHelpOpen(false)}>
          <div className="dsh-help" data-testid="dsh-help" onClick={(e) => e.stopPropagation()}>
            <div className="dsh-help-title">使用帮助 <button className="dsh-help-close" data-testid="dsh-help-close" onClick={() => setHelpOpen(false)}>×</button></div>
            <div className="dsh-help-sec">鼠标 / 画布</div>
            <div>中键拖拽 = 平移画布 · 滚轮 = 围绕光标平滑缩放 · 空格 + 拖拽 = 平移</div>
            <div>工具栏 = 选择 / 画笔 / 橡皮 / 图形 / 箭头 / 文字 / 便签 / 图片。选中橡皮后右上角出现图标面板：橡皮图标=局部擦除（只擦划过的地方，原笔迹不丢）、垃圾桶图标=整笔擦除（碰到先变灰提示，松手整笔删除）、4 个圆点=橡皮大小 小(16px)/中(26px)/大(40px)/特大(58px)、闪电+开关=快速滑动放大；悬停图标可看说明。一次按下→拖动→抬起 = 一步撤销；整条被擦光会自动删除整条笔迹，不留遮罩</div>
            <div className="dsh-help-sec">数位笔(Windows Ink)</div>
            <div>靠近笔尖键按住 = 画笔 · 靠后键按住 = 套索框选 · 两键同按 = 平移 · 笔尾 = 橡皮</div>
            <div>也可在驱动里映射 Ctrl+Alt+1(画笔) / Ctrl+Alt+2(框选);落笔中误触不会打断。鼠标和数位笔可混用：鼠标移动/按下会自动退出防误触的 pen mode，左键选择/涂鸦/点击正常；再落笔时防误触自动恢复</div>
            <div className="dsh-help-sec">入口</div>
            <div>左上角三横杠菜单：白板与备份、插件管理、命令面板、专注模式、切换背景、帮助；FPS 按钮在左上</div>
            <div>画布用久了：新白板记一个新草稿，旧板留在列表里不占运行性能；单板超过 800 个形状会在画布体检里提示分板。启动时会自动压缩旧遮罩数据、清理“整条已擦光”的残留形状</div>
            <div className="dsh-help-sec">通用快捷键</div>
            <div>Ctrl+Z / Ctrl+Shift+Z = 撤销 / 重做 · Del = 删除选中 · Ctrl+D = 复制 · Esc = 取消选择</div>
            <div className="dsh-help-sec">命令面板 / 插件 / 自制模板</div>
            <div>Ctrl+K = 命令面板（核心命令、专注模式、插件命令与用户自制模板）；Ctrl+Shift+F = 专注模式。左上方三横杠 →「插件管理…」可打开插件文件夹与重载。用户模板写法见 docs/插件开发.md 与 plugins-examples/my-template.js，装好后用 Ctrl+K 搜索模板名调用</div>
            <div className="dsh-help-sec">Agent / DSH</div>
            <div>AI 协作默认关闭（零后台）。在「白板与备份…」底部打开「AI 协作：开」后，软件会导出当前画布 current.json/png/svg 并心跳，DSH 通过 MCP 工具 whiteboard_canvas 读写同一块白板：读结构/图片，写便签、文字、图形、箭头、自由笔迹，update 改已有便签，delete/clear_agent 清理 AI 自己写的内容；写入可 Ctrl+Z 撤销</div>
            <div className="dsh-help-sec">其他</div>
            <div>完整说明书: docs/使用说明书.md · 浏览器版地址后加 ?pdebug 可显示笔事件原始值</div>
          </div>
        </div>
      )}
      {focusOn && (
        <button
          className="dsh-focus-exit"
          data-testid="dsh-focus-exit"
          title="退出专注模式（Ctrl+K 打开命令面板）"
          aria-label="退出专注模式"
          onClick={() => pluginRuntime.setFocusMode(false)}
        >
          ◎ 退出专注模式
        </button>
      )}
      <CommandPalette open={paletteOpen} initialQuery={paletteQuery} onClose={() => setPaletteOpen(false)} />
      <PluginPanelHost />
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
