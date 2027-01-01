import { useEffect, useRef, useState } from 'react'
import { DshMinimap } from './dshMinimap'
import { collabManager } from './collab/manager'
import { CollabPanel, CollabPeerCursors } from './collab/CollabPanel'
import { offlineAssetUrls } from './offlineAssetUrls'
import { createRoot } from 'react-dom/client'
import { Tldraw, type Editor } from 'tldraw'
import 'tldraw/tldraw.css'
import { buildCanvasExport, renderCanvasArtifacts } from './agentExport'
import { executeAgentCommand } from './agentWrite'
import { mountInkCanvas } from './inkCanvas'
import { mountAiLivePainter } from './aiLivePainter'
import { EraseShapeUtil, maintainEraseDataOnLoad } from './eraseShape'
import { pluginRuntime } from './plugins/runtime'
import type { AppBridge, PluginAPI } from './plugins/types'
import { registerBuiltinPlugins } from './plugins/builtins'
import { CommandPalette, DshMainMenu, PluginPanelHost, useRuntimeVersion } from './commands'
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
  backup: (payload: BackupPayload) => Promise<{ ok: boolean; skipped?: boolean; error?: string; savedAt?: string; file?: string }>
  listBackups: () => Promise<{ ok: boolean; backups: { file: string; mtime: number; size: number }[]; dir?: string }>
  loadBackup: (boardId: string, which?: 'latest' | 'prev' | 'prev2') => Promise<{ ok: boolean; payload?: BackupPayload; error?: string; mtime?: number }>
  openBackups: () => Promise<{ ok: boolean; dir?: string }>
  deleteBoardBackups?: (boardId: string) => Promise<{ ok: boolean; error?: string }>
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
    commands: Array<{ id: string; boardId?: string | null; items?: unknown; createdAt?: string }>
  }>
  isAgentCommandCancelled?: (id: string) => Promise<{ ok: boolean; cancelled?: boolean }>
  finishAgentCommand: (id: string, result: unknown) => Promise<{ ok: boolean; error?: string }>
  setAgentEnabled?: (enabled: boolean) => Promise<{ ok: boolean; enabled?: boolean; error?: string }>
  listPlugins?: () => Promise<{ ok: boolean; dir?: string; plugins?: Array<{ id: string; file: string; source: string }>; error?: string }>
  openPlugins?: () => Promise<{ ok: boolean; dir?: string; error?: string }>
  getPluginsDir?: () => Promise<{ ok: boolean; dir?: string; error?: string }>
  onAiLiveEvents?: (cb: (events: Array<Record<string, unknown>>) => void) => () => void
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
;(globalThis as Record<string, unknown>).__dshCollab = collabManager

function loadBoards(): Board[] {
  try {
    const raw = localStorage.getItem(BOARDS_KEY)
    if (raw) {
      const arr = JSON.parse(raw)
      if (Array.isArray(arr) && arr.length > 0) {
        const seen = new Set<string>()
        const clean: Board[] = []
        for (const b of arr) {
          if (!b || typeof b.id !== 'string' || !b.id || typeof b.name !== 'string' || seen.has(b.id)) continue
          seen.add(b.id)
          clean.push({ id: b.id, name: b.name })
        }
        if (clean.length) return clean
      }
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
  let activePointerId: number | null = null
  let lastX = 0
  let lastY = 0

  const startPan = (e: PointerEvent) => {
    panning = true
    activePointerId = e.pointerId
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
    editor.setCamera({ x: cam.x + dx / cam.z, y: cam.y + dy / cam.z, z: cam.z }, { immediate: true })
  }
  const endPan = (e?: PointerEvent) => {
    if (!panning) return
    if (e) {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    panning = false
    if (e && activePointerId != null) {
      try { container.releasePointerCapture(activePointerId) } catch {}
    }
    activePointerId = null
  }
  const onDown = (e: PointerEvent) => {
    if (e.button === 1 && (e.pointerType === 'mouse' || e.pointerType === 'pen')) {
      e.preventDefault()
      e.stopImmediatePropagation()
      startPan(e)
    }
  }
  const onMDown = (e: MouseEvent) => { if (e.button === 1) e.preventDefault() }
  const onAux = (e: MouseEvent) => { if (e.button === 1) { e.preventDefault(); e.stopImmediatePropagation() } }
  const onBlur = () => { endPan() }

  container.addEventListener('pointerdown', onDown, true)
  container.addEventListener('pointermove', movePan, true)
  container.addEventListener('pointerup', endPan, true)
  container.addEventListener('pointercancel', endPan, true)
  container.addEventListener('mousedown', onMDown, true)
  container.addEventListener('auxclick', onAux, true)
  window.addEventListener('blur', onBlur)

  return () => {
    container.removeEventListener('pointerdown', onDown, true)
    container.removeEventListener('pointermove', movePan, true)
    container.removeEventListener('pointerup', endPan, true)
    container.removeEventListener('pointercancel', endPan, true)
    container.removeEventListener('mousedown', onMDown, true)
    container.removeEventListener('auxclick', onAux, true)
    window.removeEventListener('blur', onBlur)
  }
}

/* ================= 滚轮平滑缩放 ================= */
function setupWheelZoom(editor: Editor): () => void {
  const container = editor.getContainer()
  let targetZ: number | null = null
  let anchor: { x: number; y: number } | null = null
  let anchorPage: { x: number; y: number } | null = null
  let lastAnchor: { x: number; y: number } | null = null
  let lastApplied: { x: number; y: number; z: number } | null = null
  let raf = 0

  const resetAnim = () => {
    targetZ = null
    anchor = null
    anchorPage = null
    lastAnchor = null
    // 关键：必须同时清 lastApplied！否则外部相机变化打断缩放后，旧的 lastApplied 永久残留，
    // 导致后续每次滚轮缩放第一帧都被误判为“外部打断”而立刻取消（滚轮缩放死锁失灵）。
    lastApplied = null
  }

  const tick = () => {
    raf = 0
    if (targetZ == null || !anchor || !anchorPage) return
    const cam = editor.getCamera()
    // 外部相机操作（中键平移/快捷键缩放）打断了缩放动画 → 放弃旧锚点
    if (lastApplied && (Math.abs(cam.z - lastApplied.z) > 0.005 || Math.abs(cam.x - lastApplied.x) > 0.5 || Math.abs(cam.y - lastApplied.y) > 0.5)) {
      resetAnim()
      return
    }
    let z = cam.z + (targetZ - cam.z) * 0.14
    if (Math.abs(targetZ - z) < 0.0005) z = targetZ
    const nextCam = { x: anchor.x / z - anchorPage.x, y: anchor.y / z - anchorPage.y, z }
    editor.setCamera(nextCam, { immediate: true })
    lastApplied = nextCam
    if (z !== targetZ) {
      raf = requestAnimationFrame(tick)
    } else {
      // 收敛后立即清空锚点状态：之后中键平移再滚轮绝不会被拉回旧锚点
      resetAnim()
      lastApplied = null
    }
  }

  const onWheel = (e: WheelEvent) => {
    e.preventDefault()
    e.stopImmediatePropagation()
    const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY
    const cam = editor.getCamera()
    const rect = container.getBoundingClientRect()
    anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top }
    if (
      !lastAnchor ||
      !anchorPage ||
      Math.abs(anchor.x - lastAnchor.x) > 0.5 ||
      Math.abs(anchor.y - lastAnchor.y) > 0.5
    ) {
      anchorPage = { x: anchor.x / cam.z - cam.x, y: anchor.y / cam.z - cam.y }
      lastAnchor = { ...anchor }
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

/* ================= 数位笔手势 ================= */
type PenTool = 'draw' | 'select' | 'hand' | 'eraser'

function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null
  return !!(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || el.closest?.('[contenteditable="true"]')))
}

function setupPenButtons(editor: Editor): () => void {
  const container = editor.getContainer()
  let restingTool = editor.getCurrentToolId()
  let gestureActive = false
  let penMod: PenTool | null = null
  let eraserHeld = false
  let penTipDown = false
  let lastPenContactAt = 0
  let lastMouseRightDownAt = 0
  let ctrlAlt1Down = false
  let ctrlAlt2Down = false
  let disposed = false
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => { timers.delete(t); if (!disposed) fn() }, ms)
    timers.add(t)
  }

  let toolMirror = restingTool
  // 用 session store 监听替代 100ms 常驻轮询：只在实例状态（含当前工具）变化时同步镜像
  const unsubTool = editor.store.listen(() => {
    const id = editor.getCurrentToolId()
    if (id !== toolMirror) {
      toolMirror = id
      if (!gestureActive && penMod == null && !eraserHeld && !ctrlAlt1Down && !ctrlAlt2Down) restingTool = id
    }
  }, { scope: 'session' })
  const setToolTracked = (t: string) => {
    toolMirror = t
    editor.setCurrentTool(t)
  }

  const strokeInProgress = () => {
    try { return editor.inputs.isPointing || editor.getPath().indexOf('draw.drawing') !== -1 } catch { return false }
  }

  const keyModNow = (): PenTool | null =>
    ctrlAlt1Down && ctrlAlt2Down ? 'hand' : ctrlAlt1Down ? 'draw' : ctrlAlt2Down ? 'select' : null
  const modNow = (): PenTool | null => penMod ?? keyModNow()

  const applyGesture = () => {
    if (disposed) return
    // 落笔中绝不切换工具（防止松侧键立即打断当前笔画）；由收笔后的定时回调再调用本函数
    if (strokeInProgress()) return
    const m = modNow()
    if (m != null) {
      if (!gestureActive) {
        restingTool = toolMirror
        gestureActive = true
      }
      setToolTracked(m)
    } else if (gestureActive) {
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
    if (e.pointerType === 'mouse') {
      if (e.type === 'pointerdown' && e.button === 2) lastMouseRightDownAt = performance.now()
      return
    }
    if (e.pointerType !== 'pen') return
    if (e.type === 'pointerdown' || (e.type === 'pointermove' && e.buttons !== 0)) lastPenContactAt = performance.now()
    if (e.type === 'pointerdown' && e.button === 5) eraserHeld = true
    if ((e.type === 'pointerup' || e.type === 'pointercancel') && (e.button === 5 || e.buttons === 0)) eraserHeld = false
    if (e.type === 'pointerdown' && e.button === 0) penTipDown = true
    if ((e.type === 'pointerup' || e.type === 'pointercancel') && (e.button === 0 || e.buttons === 0)) penTipDown = false

    const next = decide(e)
    if (next !== penMod) {
      // 落笔中忽略新按下的侧键；松侧键也推迟到收笔后再切回原工具
      if (penMod == null && next != null && (penTipDown || strokeInProgress())) return
      penMod = next
      if (strokeInProgress()) later(applyGesture, 0)
      else applyGesture()
    } else if (e.type === 'pointerup' || e.type === 'pointercancel') {
      // 收笔完成后把延迟的手势状态补齐应用
      later(applyGesture, 0)
    }
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.getModifierState && e.getModifierState('AltGraph')) return // AltGr 不等同 Ctrl+Alt
    if (e.type === 'keydown') {
      if (e.repeat || isEditableTarget(e.target)) return
      if (e.ctrlKey && e.altKey && e.code === 'Digit1') ctrlAlt1Down = true
      else if (e.ctrlKey && e.altKey && e.code === 'Digit2') ctrlAlt2Down = true
      if (ctrlAlt1Down || ctrlAlt2Down) applyGesture()
    } else if (e.type === 'keyup') {
      // keyup 无论焦点在哪都释放标志，杜绝卡键
      if (e.code === 'Digit1' && ctrlAlt1Down) { ctrlAlt1Down = false; applyGesture() }
      else if (e.code === 'Digit2' && ctrlAlt2Down) { ctrlAlt2Down = false; applyGesture() }
    }
  }

  const resetModifiers = () => {
    ctrlAlt1Down = false
    ctrlAlt2Down = false
    eraserHeld = false
    penTipDown = false
    penMod = null
    later(applyGesture, 50)
  }

  // 只屏蔽数位笔真实接触/按压后极短时间内的右键菜单；刚用完笔后鼠标右键立即正常
  const onCtx = (e: MouseEvent) => {
    const now = performance.now()
    if (now - lastMouseRightDownAt < 300) return
    if (now - lastPenContactAt < 900) {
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
  window.addEventListener('blur', resetModifiers)

  return () => {
    disposed = true
    for (const t of timers) clearTimeout(t)
    timers.clear()
    unsubTool()
    container.removeEventListener('pointermove', onPen, true)
    container.removeEventListener('pointerdown', onPen, true)
    container.removeEventListener('pointerup', onPen, true)
    container.removeEventListener('pointercancel', onPen, true)
    container.removeEventListener('contextmenu', onCtx, true)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('keyup', onKey, true)
    window.removeEventListener('blur', resetModifiers)
  }
}

/* ================= 点阵质感层（事件驱动，无空闲 rAF） ================= */
function setupDots(editor: Editor): () => void {
  const container = editor.getContainer()
  const dots = document.createElement('div')
  dots.className = 'dsh-dots'
  container.insertBefore(dots, container.firstChild)

  const PAD = 300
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
    const W = rect.width, H = rect.height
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
    const A = cam.x - PERIOD * Math.ceil(cam.x / PERIOD)
    const B = cam.y - PERIOD * Math.ceil(cam.y / PERIOD)
    dots.style.transform = `translate(${(PAD + z * A).toFixed(2)}px, ${(PAD + z * B).toFixed(2)}px) scale(${z})`
  }

  const update = () => {
    const cam = editor.getCamera()
    const key = `${cam.x},${cam.y},${cam.z},${dots.style.display}`
    if (key === lastKey) return
    lastKey = key
    const rect = container.getBoundingClientRect()
    const z = cam.z
    const minZ = Math.max(rect.width / (rect.width + 2 * PAD - PERIOD), rect.height / (rect.height + 2 * PAD - PERIOD))
    if (z >= minZ) applyTransformMode(rect, cam)
    else applyBgMode(rect, z)
  }
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; update() })
  }

  const unsub = editor.store.listen(() => schedule(), { scope: 'session' })
  const onResize = () => { lastKey = ''; schedule() }
  window.addEventListener('resize', onResize)
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { lastKey = ''; schedule() }) : null
  ro?.observe(container)
  schedule()

  return () => {
    if (raf) cancelAnimationFrame(raf)
    unsub()
    window.removeEventListener('resize', onResize)
    ro?.disconnect()
    dots.remove()
  }
}

// 橡皮圆环光标：pointer 事件 + session store 驱动，空闲不跑 rAF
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
  const update = () => {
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
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; update() }) }
  const onEnter = () => { inside = true; schedule() }
  const onLeave = () => { inside = false; schedule() }
  const onMove = () => { schedule() }
  container.addEventListener('pointerenter', onEnter)
  container.addEventListener('pointerleave', onLeave)
  container.addEventListener('pointermove', onMove, { passive: true })
  const unsub = editor.store.listen(() => schedule(), { scope: 'session' })
  schedule()
  return () => {
    if (raf) cancelAnimationFrame(raf)
    unsub()
    container.removeEventListener('pointerenter', onEnter)
    container.removeEventListener('pointerleave', onLeave)
    container.removeEventListener('pointermove', onMove)
    ring.remove()
  }
}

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

// 数位笔手势完整性守护 + 指针取消/失焦后的按钮状态兜底
function setupPenGestureGuard(editor: Editor): () => void {
  const origBound = editor.dispatch.bind(editor)
  const origProp = editor.dispatch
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
    return origBound(info)
  }) as Editor['dispatch']
  editor.dispatch = guarded

  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => { timers.delete(t); fn() }, ms)
    timers.add(t)
  }

  const clearStaleButtons = () => {
    try {
      if (!editor.inputs.isPointing) {
        const b = (editor.inputs as unknown as { buttons?: Set<number> }).buttons
        if (b && b.size > 0) b.clear()
      }
    } catch {}
  }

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
      if (editor.inputs.isPointing) {
        const captured = (editor as unknown as { capturedPointerId?: number | null }).capturedPointerId
        if (captured == null || e.pointerId === captured) {
          // 保留真实 button（不能写死 0，否则笔桶键 5 会残留在 inputs.buttons 卡死备份与 AI 轮询）
          origBound({
            type: 'pointer', target: 'canvas', name: 'pointer_up',
            point: { x: e.clientX, y: e.clientY, z: e.pointerType === 'pen' ? (e.pressure || 0.5) : 0.5 },
            shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.metaKey || e.ctrlKey, metaKey: e.metaKey,
            accelKey: e.metaKey || e.ctrlKey, pointerId: e.pointerId,
            button: e.button >= 0 ? e.button : 0, isPen: e.pointerType === 'pen',
          } as never)
        }
      }
    } catch {}
    clearStaleButtons()
    later(finalizeOrphanIncomplete, 0)
  }
  const onPointerUpOrBlur = (e?: Event) => {
    const pe = e as PointerEvent | undefined
    if (pe && pe.buttons === 0) clearStaleButtons()
    later(() => { clearStaleButtons(); finalizeOrphanIncomplete() }, 0)
  }

  container.addEventListener('pointercancel', onPointerCancel, true)
  window.addEventListener('pointerup', onPointerUpOrBlur)
  window.addEventListener('blur', onPointerUpOrBlur)

  return () => {
    try { if (editor.dispatch === guarded) delete (editor as unknown as Record<string, unknown>).dispatch } catch {
      try { if (editor.dispatch === guarded) editor.dispatch = origProp } catch {}
    }
    for (const t of timers) clearTimeout(t)
    timers.clear()
    container.removeEventListener('pointercancel', onPointerCancel, true)
    window.removeEventListener('pointerup', onPointerUpOrBlur)
    window.removeEventListener('blur', onPointerUpOrBlur)
  }
}

/* ================= 切板/关窗前落盘 tldraw 节流队列（防丢最后 350ms） ================= */
type SyncDiff = {
  added?: Record<string, { id: string }>
  updated?: Record<string, [{ id: string }, { id: string }]>
  removed?: Record<string, { id: string }>
}
type LocalSyncClientLike = {
  store: Editor['store']
  didDispose?: boolean
  shouldDoFullDBWrite?: boolean
  diffQueue?: unknown[]
  scheduledPersistTimeout?: ReturnType<typeof setTimeout> | null
  sessionId?: string
  $sessionStateSnapshot?: { get(): unknown }
  schema?: unknown
  db?: {
    storeChanges(a: { changes: unknown; schema: unknown; sessionId?: string; sessionStateSnapshot: unknown }): Promise<unknown>
    storeSnapshot(a: { snapshot: unknown; schema: unknown; sessionId?: string; sessionStateSnapshot: unknown }): Promise<unknown>
  }
  close: () => void
}

function squashSyncDiffs(list: SyncDiff[]) {
  const added: Record<string, { id: string }> = {}
  const updated: Record<string, [{ id: string }, { id: string }]> = {}
  const removed: Record<string, { id: string }> = {}
  for (const d of list) {
    if (!d || typeof d !== 'object') continue
    for (const [id, rec] of Object.entries(d.added || {})) {
      if (removed[id]) delete removed[id]
      added[id] = rec
    }
    for (const [id, pair] of Object.entries(d.updated || {})) {
      if (!Array.isArray(pair) || pair.length < 2) continue
      if (removed[id]) continue
      if (added[id]) added[id] = pair[1]
      else updated[id] = [updated[id] ? updated[id][0] : pair[0], pair[1]]
    }
    for (const [id, rec] of Object.entries(d.removed || {})) {
      delete added[id]
      delete updated[id]
      removed[id] = rec
    }
  }
  return { added, updated, removed }
}

async function flushClientPersist(client: LocalSyncClientLike): Promise<void> {
  if (!client || client.didDispose || !client.db || !client.store) return
  if (client.scheduledPersistTimeout) {
    clearTimeout(client.scheduledPersistTimeout)
    client.scheduledPersistTimeout = null
  }
  const rawQueue = Array.isArray(client.diffQueue) ? client.diffQueue : []
  const diffs: SyncDiff[] = []
  for (const d of rawQueue) if (d && typeof d === 'object') diffs.push(d as SyncDiff)
  if (!diffs.length && !client.shouldDoFullDBWrite) return
  const st = client.store as unknown as { isPossiblyCorrupted?: () => boolean; serialize(): unknown; schema: unknown }
  try { if (st.isPossiblyCorrupted && st.isPossiblyCorrupted()) return } catch {}
  const changes = squashSyncDiffs(diffs)
  client.diffQueue = []
  const snap = client.$sessionStateSnapshot ? client.$sessionStateSnapshot.get() : undefined
  if (client.shouldDoFullDBWrite) {
    client.shouldDoFullDBWrite = false
    await client.db.storeSnapshot({ snapshot: st.serialize(), schema: st.schema, sessionId: client.sessionId, sessionStateSnapshot: snap })
  } else if (Object.keys(changes.added).length || Object.keys(changes.updated).length || Object.keys(changes.removed).length) {
    await client.db.storeChanges({ changes, schema: st.schema, sessionId: client.sessionId, sessionStateSnapshot: snap })
  }
}

/** 包装 TLLocalSyncClient 实例的 close：先把 pending diff 写入 IndexedDB 完成后再关闭连接（防 close 立即 abort 事务） */
function wrapClientCloseForFlush(editor: Editor): () => void {
  const client = (window as unknown as { tlsync?: LocalSyncClientLike }).tlsync
  if (!client || client.store !== editor.store) return () => {}
  const flag = client as LocalSyncClientLike & { __dshCloseWrapped?: boolean; __dshOrigClose?: () => void }
  if (flag.__dshCloseWrapped) return () => {}
  const origClose = client.close.bind(client)
  flag.__dshCloseWrapped = true
  flag.__dshOrigClose = origClose
  client.close = () => {
    if (client.didDispose) return
    Promise.race([
      flushClientPersist(client).catch(() => {}),
      new Promise<void>((r) => setTimeout(r, 180)),
    ]).then(() => { try { origClose() } catch {} }, () => { try { origClose() } catch {} })
  }
  // 注意：本编辑器卸载时不能把 close 还原成原版——子组件 effect cleanup 先于父组件 useLocalStore 的 cleanup 执行，
  // 必须保留包装后的 close 让 useLocalStore 稍后调用 client.close() 时先完成 flush。
  return () => {}
}

if (typeof window !== 'undefined') {
  ;(window as unknown as { __dshFlushBeforeQuit?: () => Promise<void> }).__dshFlushBeforeQuit = async () => {
    const client = (window as unknown as { tlsync?: LocalSyncClientLike }).tlsync
    if (client && !client.didDispose) await flushClientPersist(client)
  }
}

type PendingCollabLoad = {
  snapshot: unknown
  pageId: string | null
  resolve: (v: { editor: Editor; boardId: string }) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}
const pendingCollabLoads = new Map<string, PendingCollabLoad>()

/* ================= 应用组件 ================= */
function App() {
  const [boards, setBoards] = useState<Board[]>(loadBoards)
  const [currentId, setCurrentId] = useState<string>(() => loadBoards()[0].id)
  const [panelOpen, setPanelOpen] = useState(false)
  const [renameId, setRenameId] = useState<string | null>(null)
  const [bg, setBg] = useState<BgMode>(loadBg)
  const [helpOpen, setHelpOpen] = useState(false)
  const [collabOpen, setCollabOpen] = useState(false)
  const [fpsOn, setFpsOn] = useState(() => typeof location !== 'undefined' && location.search.includes('fps'))
  const fpsRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const editorBoardIdRef = useRef<string | null>(null)
  const docVersionRef = useRef<number>(0)
  const lastBackupVerRef = useRef<number>(-1)
  const lastBackupBoardsRef = useRef<string>('')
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
    const id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
    collabManager.onActiveBoardChanged(id)
    const finalName = name && name.trim() ? name.trim() : `白板 ${boardsRef.current.length + 1}`
    editorRef.current = null
    editorBoardIdRef.current = null
    persistBoards([...boardsRef.current, { id, name: finalName }])
    setCurrentId(id)
    currentIdRef.current = id
    setPanelOpen(false)
  }

  const switchBoard = (id: string) => {
    if (!boardsRef.current.some((b) => b.id === id)) return
    collabManager.onActiveBoardChanged(id)
    if (id === currentIdRef.current) { setPanelOpen(false); return }
    // 切板期间立即清空 editorRef 并绑定目标 boardId：新板未挂载前任何备份/AI 导出/命令轮询都不得拿旧板数据写新板
    editorRef.current = null
    editorBoardIdRef.current = null
    setCurrentId(id)
    currentIdRef.current = id
    setPanelOpen(false)
  }

  // 为协同加入/另存副本创建一块新白板并载入快照（挂载后由 handleMount 消费 pendingCollabLoads）
  const createBoardWithSnapshot = (name: string, snapshot: unknown, pageId: string | null = null): Promise<{ editor: Editor; boardId: string }> => {
    return new Promise((resolve, reject) => {
      const id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
      const timer = setTimeout(() => {
        if (pendingCollabLoads.delete(id)) reject(new Error('载入协同白板超时，未完成挂载'))
      }, 15000)
      pendingCollabLoads.set(id, { snapshot, pageId, resolve, reject, timer })
      const finalName = name && name.trim() ? name.trim() : `协同白板 ${boardsRef.current.length + 1}`
      editorRef.current = null
      editorBoardIdRef.current = null
      persistBoards([...boardsRef.current, { id, name: finalName }])
      setCurrentId(id)
      currentIdRef.current = id
      setPanelOpen(false)
    })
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
    const collabBridge = {
      getEditor: () => editorRef.current,
      getCurrentBoardId: () => currentIdRef.current,
      getBoardName: () => boardsRef.current.find((b) => b.id === currentIdRef.current)?.name || '白板',
      switchBoard: (id: string) => switchBoard(id),
      createBoardWithSnapshot: (name: string, snapshot: unknown, pageId?: string | null) => createBoardWithSnapshot(name, snapshot, pageId ?? null),
      backupBoard: (boardId: string) => {
        const ed = editorRef.current
        const br = window.dshDesktop
        if (!ed || !br || editorBoardIdRef.current !== boardId) return
        if (!ed.getCurrentPageShapes().some((sh) => sh.type !== 'dsh-erase')) return
        br.backup({
          format: 'dsh-whiteboard-backup-v1',
          savedAt: new Date().toISOString(),
          boardId,
          boardName: boardsRef.current.find((b) => b.id === boardId)?.name || '协同白板',
          boards: boardsRef.current,
          snapshot: ed.store.getStoreSnapshot(),
        }).catch(() => {})
      },
    }
    collabManager.setBridge(collabBridge)
    // 启动后异步读取本地插件，单个脚本出错仅 toast，不影响主程序
    void pluginRuntime.autoLoadLocalPlugins()
    return () => { pluginRuntime.clearBridge(); collabManager.clearBridge(collabBridge) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const deleteBoard = (id: string) => {
    if (boards.length <= 1) return
    const b = boards.find((x) => x.id === id)
    if (!b) return
    if (!window.confirm(`删除白板「${b.name}」?其中所有内容将丢失,不可恢复。`)) return
    const next = boards.filter((x) => x.id !== id)
    persistBoards(next)
    if (currentId === id) {
      editorRef.current = null
      editorBoardIdRef.current = null
      setCurrentId(next[0].id)
      currentIdRef.current = next[0].id
    }
    try { window.dshDesktop?.deleteBoardBackups?.(id)?.catch(() => {}) } catch {}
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
    const mountedBoardId = currentId
    // 若是协同管理器创建的待载入板，在协同监听绑定前先把快照载入并持久化进本地 IndexedDB
    let unmountedBeforeLoadResolve = false
    const pendingLoad = pendingCollabLoads.get(mountedBoardId)
    if (pendingLoad) {
      pendingCollabLoads.delete(mountedBoardId)
      clearTimeout(pendingLoad.timer)
      try {
        const snapObj = pendingLoad.snapshot as { store?: Record<string, unknown> }
        collabManager.runSuppressed(() => {
          editor.store.loadStoreSnapshot(pendingLoad.snapshot as never)
          editor.clearHistory()
        })
        if (pendingLoad.pageId) {
          try {
            if (editor.getPage(pendingLoad.pageId as never)) editor.setCurrentPage(pendingLoad.pageId as never)
          } catch {}
        }
        const records = Object.values(snapObj?.store || {})
        if (records.length) {
          collabManager.runSuppressed(() => {
            editor.run(() => { editor.store.put(records as never) }, { history: 'ignore', ignoreShapeLock: true })
            editor.clearHistory()
          })
        }
        const client = (window as unknown as { tlsync?: { store: unknown; persistIfNeeded?: () => void } }).tlsync
        if (client && client.store === editor.store && typeof client.persistIfNeeded === 'function') client.persistIfNeeded()
        setTimeout(() => {
          if (unmountedBeforeLoadResolve) pendingLoad.reject(new Error('协同白板载入后被切走，已中止绑定'))
          else pendingLoad.resolve({ editor, boardId: mountedBoardId })
        }, 100)
      } catch (err) {
        console.warn('[collab] load snapshot into new board failed', err)
        pendingLoad.reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
    editorRef.current = editor
    editorBoardIdRef.current = mountedBoardId
    docVersionRef.current++
    lastBackupVerRef.current = -1
    setToolId(editor.getCurrentToolId())

    const cleanups: Array<() => void> = []
    const safeSetup = (label: string, fn: () => void | (() => void)) => {
      try {
        const c = fn()
        if (typeof c === 'function') cleanups.push(c)
      } catch (err) {
        console.warn(`[dsh] setup failed: ${label}`, err)
      }
    }

    const g = globalThis as Record<string, unknown>
    g.__editor = editor
    g.__dshMigrateLegacyMasks = () => maintainEraseDataOnLoad(editor)
    cleanups.push(() => {
      try { if (g.__editor === editor) delete g.__editor } catch {}
      try { delete g.__dshMigrateLegacyMasks } catch {}
    })

    safeSetup('applyBg', () => { applyBg(editor, bgRef.current) })
    // 包装 tldraw 本地同步客户端 close：关板/切板卸载时先落盘最后 350ms 节流队列再关闭 IndexedDB 连接
    safeSetup('wrapClientClose', () => wrapClientCloseForFlush(editor))

    // 一次性安全启动维护（仅迁移遗留 meta.dshMasks 为按目标绑定的擦痕、清理空擦痕壳；绝不删 draw 原笔迹）
    // 若触发时用户正在落笔则稍后重试（最多 4 次），无任何常驻 interval。
    let maintainTry = 0
    const maintainTimerRef: { t: ReturnType<typeof setTimeout> | null } = { t: null }
    // 只处理「本次挂载瞬间就已经存在 isComplete:false 的本地遗留笔迹」；绝不碰挂载后 P2P 对端/AI 新流入的在画笔迹或 AI 实时笔迹
    const mountOrphanIds = new Set(
      editor.getCurrentPageShapes()
        .filter((sh) => (sh.type === 'draw' || sh.type === 'highlight')
          && (sh.props as { isComplete?: boolean })?.isComplete === false
          && !(sh.meta as { dshAgent?: unknown } | undefined)?.dshAgent)
        .map((sh) => sh.id),
    )
    const runMaintain = () => {
      if (maintainTimerRef.t) { clearTimeout(maintainTimerRef.t); maintainTimerRef.t = null }
      try {
        if (editor.inputs.isPointing || editor.getPath().indexOf('draw.drawing') !== -1) {
          if (maintainTry++ < 4) maintainTimerRef.t = setTimeout(runMaintain, 2500)
          return
        }
        // 修复因极速切板/异常关闭留下 isComplete:false 的孤儿未完成笔迹（点已全部落盘，标完成即可正常烘焙进瓦片）
        if (!editor.inputs.isPointing && mountOrphanIds.size && !collabManager.isActive()) {
          const orphans = editor.getCurrentPageShapes().filter((sh) => mountOrphanIds.has(sh.id)
            && (sh.props as { isComplete?: boolean })?.isComplete === false
            && !(sh.meta as { dshAgent?: unknown } | undefined)?.dshAgent)
          if (orphans.length) {
            editor.run(() => {
              editor.updateShapes(orphans.map((sh) => ({ id: sh.id, type: sh.type, props: { isComplete: true } })) as never)
            }, { history: 'ignore' })
            docVersionRef.current++
          }
        }
        const r = maintainEraseDataOnLoad(editor)
        if (r.migratedMasks || r.removedEraseShapes || r.removedLegacyMarks) {
          console.info(`[eraser] legacy maintenance migrated=${r.migratedMasks} removedEmptyErase=${r.removedEraseShapes}`)
          // 迁移写入了擦痕形状，重启备份周期落盘新备份
          docVersionRef.current++
        }
      } catch (err) { console.warn('[eraser] maintain failed', err) }
    }
    maintainTimerRef.t = setTimeout(runMaintain, 650)
    cleanups.push(() => { if (maintainTimerRef.t) clearTimeout(maintainTimerRef.t) })

    safeSetup('wheelZoom', () => setupWheelZoom(editor))
    safeSetup('middlePan', () => setupMiddlePan(editor))
    safeSetup('penButtons', () => setupPenButtons(editor))
    safeSetup('dots', () => setupDots(editor))
    safeSetup('eraserCursor', () => setupEraserCursor(editor))
    safeSetup('penModeRelease', () => setupPenModeRelease(editor))
    safeSetup('penGestureGuard', () => setupPenGestureGuard(editor))
    safeSetup('inkCanvas', () => mountInkCanvas(editor))
    safeSetup('aiLivePainter', () => mountAiLivePainter(editor, mountedBoardId, () => editorBoardIdRef.current === mountedBoardId))

    // 插件事件 + 工具 id / 文档版本号同步（只监听真实 document 变化，空闲零开销）
    safeSetup('storeListeners', () => {
      const unsubDoc = editor.store.listen(() => {
        docVersionRef.current++
        pluginRuntime.emit('shapesChange', { editor })
      }, { source: 'all', scope: 'document' })
      const unsubSession = editor.store.listen(() => {
        const id = editor.getCurrentToolId()
        setToolId((prev) => (prev === id ? prev : id))
      }, { scope: 'session' })
      return () => { unsubDoc(); unsubSession() }
    })

    return () => {
      unmountedBeforeLoadResolve = true
      try { collabManager.onEditorUnmount(editor) } catch {}
      if (editorRef.current === editor) { editorRef.current = null; editorBoardIdRef.current = null }
      for (let i = cleanups.length - 1; i >= 0; i--) {
        try { cleanups[i]() } catch {}
      }
    }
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
        case 'collab':
          setPanelOpen(false)
          setPaletteOpen(false)
          pluginRuntime.closePanel()
          setHelpOpen(false)
          setCollabOpen(true)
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

  // Electron 自动备份：监听 document 变更版本号（空闲时不做全库 JSON.stringify），仅在有变化且空闲时写盘
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    if (!bridge) return
    let cancelled = false
    let writing = false
    const doBackup = async () => {
      if (cancelled || writing) return
      const ed = editorRef.current
      if (!ed || editorBoardIdRef.current !== currentId || currentIdRef.current !== currentId) return
      const boardsJson = JSON.stringify(boards)
      if (lastBackupVerRef.current === docVersionRef.current && lastBackupBoardsRef.current === boardsJson) return
      try {
        const inp = ed.inputs as unknown as { isPointing?: boolean; isDragging?: boolean; buttons?: Set<number> }
        if (inp.isPointing || inp.isDragging || (inp.buttons && inp.buttons.size > 0) || ed.getEditingShapeId()) return
      } catch {}
      const verAtStart = docVersionRef.current
      // AI 实时流式写入期间延后本轮全量备份，等收笔安静后再序列化（避免回答过程中 8s 周期性全量备份抖动）
      if (Date.now() - Number((window as unknown as { __dshAiLiveActiveAt?: number }).__dshAiLiveActiveAt || 0) < 2000) return
      writing = true
      try {
        const snapshot = ed.store.getStoreSnapshot()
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
          lastBackupVerRef.current = verAtStart
          lastBackupBoardsRef.current = boardsJson
          setBackupStatus(new Date().toLocaleTimeString('zh-CN', { hour12: false }))
        } else if (res && res.skipped) {
          setBackupStatus('已启用空快照保护（未覆盖原备份）')
        } else {
          setBackupStatus('失败:' + ((res && res.error) || 'unknown'))
        }
      } catch (err) {
        if (!cancelled) setBackupStatus('失败:' + String(err))
      } finally {
        writing = false
      }
    }
    const first = setTimeout(doBackup, 5000)
    const timer = setInterval(doBackup, 8000)
    return () => {
      cancelled = true
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [boards, currentId, current.name])

  // Agent 画布导出：仅在内容/相机有变化且静默满 1.5s 后导出一次（不再每 700ms 全库序列化做 key）
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    if (!bridge || !agentEnabled || typeof bridge.saveAgentExport !== 'function') return
    let cancelled = false
    let lastSig = ''
    let dirtyAt = 0
    let lastExportedSig = ''
    let saving = false
    const tick = async () => {
      if (cancelled || saving) return
      const ed = editorRef.current
      if (!ed || editorBoardIdRef.current !== currentId || currentIdRef.current !== currentId) return
      try { if (ed.inputs.isPointing) return } catch {}
      const cam = ed.getCamera()
      const sel = ed.getSelectedShapeIds().join(',')
      const sig = `${currentId}|${docVersionRef.current}|${cam.x.toFixed(1)},${cam.y.toFixed(1)},${cam.z.toFixed(3)}|${sel}`
      const now = Date.now()
      if (sig !== lastSig) {
        lastSig = sig
        dirtyAt = now
        return
      }
      if (!dirtyAt || now - dirtyAt < 1500 || sig === lastExportedSig) return
      dirtyAt = 0
      saving = true
      lastExportedSig = sig
      try {
        const exp = buildCanvasExport(ed, { boardId: currentId, boardName: current.name })
        const art = await renderCanvasArtifacts(ed)
        if (cancelled || editorRef.current !== ed || currentIdRef.current !== currentId) return
        if (art.pngBase64) exp.artifacts.image = { format: 'png', width: art.width, height: art.height, file: 'current.png' }
        if (art.svg) exp.artifacts.svg = { format: 'svg', file: 'current.svg' }
        const res = await bridge.saveAgentExport({
          boardId: currentId,
          boardName: current.name,
          json: JSON.stringify(exp),
          pngBase64: art.pngBase64 ?? undefined,
          svg: art.svg ?? undefined,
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

  // Agent 写回：仅处理认领的命令；严格绑定 boardId 与当前 editor，切板后立即停止对旧 ed 的写入
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    if (!bridge || !agentEnabled || typeof bridge.pollAgentCommands !== 'function') return
    let cancelled = false
    let busy = false
    const tick = async () => {
      if (cancelled || busy) return
      const ed = editorRef.current
      if (!ed || editorBoardIdRef.current !== currentId || currentIdRef.current !== currentId) return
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
          if (editorRef.current !== ed || currentIdRef.current !== currentId) break
          // 已认领但尚未执行前检查 MCP 超时撤回标记：若已撤回，主进程已顺手清理 processing 文件，直接跳过且不写晚到结果
          if (typeof bridge.isAgentCommandCancelled === 'function') {
            try {
              const chk = await bridge.isAgentCommandCancelled(cmd.id)
              if (chk && chk.cancelled) continue
            } catch {}
          }
          if (editorRef.current !== ed || currentIdRef.current !== currentId) break
          let result: unknown
          try {
            if (typeof cmd.boardId === 'string' && cmd.boardId && cmd.boardId !== currentId) {
              result = {
                ok: false,
                error: `BOARD_MISMATCH: 命令目标白板(${cmd.boardId})与当前活跃白板(${currentId})不一致，已拒绝写入`,
                code: 'BOARD_MISMATCH',
                targetBoardId: cmd.boardId,
                activeBoardId: currentId,
              }
            } else {
              result = executeAgentCommand(ed, cmd, {
                isStillCurrent: () => !cancelled && editorRef.current === ed && currentIdRef.current === currentId,
              })
            }
          } catch (err) {
            result = { ok: false, error: String(err) }
          }
          try { await bridge.finishAgentCommand(cmd.id, result) } catch {}
          if (!cancelled && editorRef.current === ed && (result as { ok?: boolean } | null)?.ok) {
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

  // 手动恢复当前白板备份（'latest' 最近一份 / 'prev' 上一代）：先校验格式与对象数、保护当前内容备份、恢复后清空撤销栈
  const restoreBackup = async (which: 'latest' | 'prev' = 'latest') => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    const ed = editorRef.current
    if (!bridge || !ed || editorBoardIdRef.current !== currentId) return
    const res = await bridge.loadBackup(currentId, which)
    if (!res || !res.ok || !res.payload) {
      window.alert(`没有找到白板「${current.name}」的${which === 'prev' ? '上一代（.prev）' : '最近'}备份`)
      return
    }
    const snap = res.payload.snapshot as { store?: Record<string, { typeName?: string; type?: string }> } | undefined
    if (!snap || typeof snap !== 'object' || !snap.store || typeof snap.store !== 'object') {
      window.alert('备份文件格式不完整（缺少 snapshot.store），已取消恢复')
      return
    }
    if (res.payload.boardId && res.payload.boardId !== currentId) {
      window.alert(`该备份属于白板「${res.payload.boardId}」，不属于当前白板「${currentId}」，已拒绝跨板覆盖`)
      return
    }
    const shapeCount = Object.values(snap.store).filter((r) => r && r.typeName === 'shape' && r.type !== 'dsh-erase').length
    const savedAt = res.payload.savedAt ? new Date(res.payload.savedAt).toLocaleString() : '未知时间'
    if (!window.confirm(`将用${which === 'prev' ? '上一代' : '最近'}备份覆盖白板「${current.name}」当前内容。
备份保存时间：${savedAt}
备份包含对象数：${shapeCount} 个
（覆盖前会把当前内容自动另存一份保护备份，恢复后不可再按 Ctrl+Z 回到恢复前）
继续?`)) return
    try {
      // 覆盖前先把当前内容落一份安全备份（会轮转到 .prev/.prev2，方便后悔时找回当前状态）
      const curSnap = ed.store.getStoreSnapshot()
      const curNonEmpty = ed.getCurrentPageShapes().some((s) => s.type !== 'dsh-erase')
      if (curNonEmpty) {
        try {
          await bridge.backup({ format: 'dsh-whiteboard-backup-v1', savedAt: new Date().toISOString(), boardId: currentId, boardName: current.name, boards, snapshot: curSnap })
        } catch {}
      }
      ed.store.loadStoreSnapshot(res.payload.snapshot as never)
      ed.clearHistory()
      docVersionRef.current++
      lastBackupVerRef.current = -1
      try { ed.zoomToFit({ animation: { duration: 200 } }) } catch {}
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
    // 立即广播给 aiLivePainter 等渲染层组件（关开关即隐藏 AI 光标并停止遥测/定时器）
    try { window.dispatchEvent(new CustomEvent('dsh-ai-collab-changed', { detail: { enabled: next } })) } catch {}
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
        assetUrls={offlineAssetUrls}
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
              title="局部擦除：只擦圆环划过的墨迹；新写的字不会被老擦痕误擦，笔迹移动时擦痕跟随，可撤销恢复"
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
                  onClick={() => { void restoreBackup('latest') }}
                  title="用最近一次自动备份恢复当前白板"
                >
                  恢复最近备份
                </button>
                <button
                  className="dsh-backup-btn"
                  data-testid="dsh-restore-prev-backup"
                  onClick={() => { void restoreBackup('prev') }}
                  title="恢复上一代自动备份（.prev），最近备份出问题时备用"
                >
                  上一份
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
                      title="开启后允许本机 DSH agent 读取当前白板导出并写回画布（写入仅限 AI 自建形状，除非你明确授权）；关闭时不导出、不接收 AI 指令"
                    >
                      AI 协作：{agentEnabled ? '开' : '关'}
                    </button>
                  </div>
                  <div className="dsh-backup-status" data-testid="dsh-agent-status">
                    {agentEnabled ? `Agent 视图${agentStatus ? ' · 上次 ' + agentStatus : ' …'}` : 'AI 协作已关闭（不导出画布、不执行 AI 写入指令）'}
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
            <div>工具栏 = 选择 / 画笔 / 橡皮 / 图形 / 箭头 / 文字 / 便签 / 图片。选中橡皮后右上角出现图标面板：橡皮图标=局部擦除（只擦划过的墨迹，新写的字不被老擦痕误擦）、垃圾桶图标=整笔擦除（碰到先变灰提示，松手整笔删除）、4 个圆点=橡皮大小 小(16px)/中(26px)/大(40px)/特大(58px)、闪电+开关=快速滑动放大；悬停图标可看说明。一次按下→拖动→抬起 = 一步撤销；整条被擦光会自动删除整条笔迹，不留遮罩</div>
            <div className="dsh-help-sec">数位笔(Windows Ink)</div>
            <div>靠近笔尖键按住 = 画笔 · 靠后键按住 = 套索框选 · 两键同按 = 平移 · 笔尾 = 橡皮</div>
            <div>也可在驱动里映射 Ctrl+Alt+1(画笔) / Ctrl+Alt+2(框选);落笔中误触不会打断。鼠标和数位笔可混用：鼠标移动/按下会自动退出防误触的 pen mode，左键选择/涂鸦/点击正常；再落笔时防误触自动恢复</div>
            <div className="dsh-help-sec">入口</div>
            <div>左上角三横杠菜单：白板与备份、多人协同（双人异地 P2P 共画）、插件管理、命令面板、专注模式、切换背景、墨迹引擎切换、帮助；左上工具条为背景/专注/FPS 按钮</div>
            <div>画布用久了：新白板记一个新草稿，旧板留在列表里不占运行性能；单板超过 800 个形状会在画布体检里提示分板。局部擦除会自动删除被完全擦光的笔迹原对象（一步撤销可恢复），空擦不留痕迹</div>
            <div className="dsh-help-sec">通用快捷键</div>
            <div>Ctrl+Z / Ctrl+Shift+Z = 撤销 / 重做 · Del = 删除选中 · Ctrl+D = 复制 · Esc = 取消选择</div>
            <div className="dsh-help-sec">命令面板 / 插件 / 自制模板</div>
            <div>Ctrl+K = 命令面板（核心命令、专注模式、插件命令与用户自制模板）；Ctrl+Shift+F = 专注模式。左上方三横杠 →「插件管理…」可打开插件文件夹与重载。用户模板写法见 docs/插件开发.md 与 plugins-examples/my-template.js，装好后用 Ctrl+K 搜索模板名调用</div>
            <div className="dsh-help-sec">Agent / DSH</div>
            <div>AI 协作默认关闭（关闭时不导出画布、不执行 AI 写入指令）。在「白板与备份…」底部打开「AI 协作：开」后，软件会导出当前画布 current.json/png/svg 并心跳，DSH 通过 MCP 工具 whiteboard_canvas 读写同一块白板：读结构/图片，写便签、文字、图形、箭头、自由笔迹，update/delete 默认只能改删 AI 自己写入的形状（用户已锁定形状绝不动），clear_agent 清理全部 AI 写入内容；写入绑定当前白板并支持一步 Ctrl+Z 撤销</div>
            <div className="dsh-help-sec">AI 实时共画（AI 跟你同时写）</div>
            <div>打开「白板与备份…」底部的「AI 协作」开关后，DSH 的 AI 可通过 MCP whiteboard_canvas 的 action:"live_draw" 以流式笔迹与你同时落笔（走 127.0.0.1 本机加密令牌通道，不经文件队列、不等落笔间隙）：AI 画自己的独立笔迹，你照常画你的，互不抢笔，AI 实时笔迹不进你的 Ctrl+Z；关掉「AI 协作」即关闭本机实时端口</div>
            <div className="dsh-help-sec">多人协同（双人异地共画）</div>
            <div>三横杠菜单 →「多人协同…」：房主点「在当前白板创建邀请码」发给朋友 → 朋友粘贴邀请码生成「应答码」发回 → 房主粘贴应答码自动连接。对方的笔迹、擦痕、便签实时同步并显示彩色光标；各自 Ctrl+Z 只撤自己的操作。朋友加入时会自动新建一块独立的「协同」板，不碰朋友原有的白板；关闭面板或断开连接都会保留并自动保存到本地，也可「另存为本地白板」。纯 P2P 点对点连接不经过服务器，公共 STUN 仅用于网络打洞；少数严格 NAT 网络打洞失败时重试或换手机热点即可</div>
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
      <CollabPeerCursors />
      {collabOpen && <CollabPanel onClose={() => setCollabOpen(false)} />}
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
