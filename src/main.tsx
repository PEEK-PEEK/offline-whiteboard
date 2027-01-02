import { useEffect, useRef, useState } from 'react'
import { DshMinimap } from './dshMinimap'
import { collabManager } from './collab/manager'
import { CollabPanel, CollabPeerCursors } from './collab/CollabPanel'
import { offlineAssetUrls } from './offlineAssetUrls'
import { createRoot } from 'react-dom/client'
import { Tldraw, useValue, type Editor } from 'tldraw'
import 'tldraw/tldraw.css'
import './ui/dsh-ui.css'
import { setColorSchemePref, useEditorThemeSignals } from './ui/theme'
import { buildCanvasExport, renderCanvasArtifacts } from './agentExport'
import { executeAgentCommand } from './agentWrite'
import { mountInkCanvas, getRenderMode } from './inkCanvas'
import { mountAiLivePainter } from './aiLivePainter'
import { EraseShapeUtil, maintainEraseDataOnLoad, flushBoardSeq } from './eraseShape'
import { pluginRuntime } from './plugins/runtime'
import type { AppBridge, PluginAPI } from './plugins/types'
import { registerBuiltinPlugins } from './plugins/builtins'
import { CommandPalette, DshMainMenu, DshPageSwitcher, PluginPanelHost, useRuntimeVersion } from './commands'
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

const HiddenPageMenu = () => null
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
    json?: string
    pngBase64?: string | null
    svg?: string | null
    boards: Board[]
    viewportPatch?: boolean
    viewport?: { camera: { x: number; y: number; z: number }; screen: unknown; visiblePageBounds: unknown }
    selectedShapeIds?: string[]
  }) => Promise<{ ok: boolean; error?: string; dir?: string; json?: string; png?: string | null; svg?: string | null; patched?: number }>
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

/* ================= 超大选区快速拖动 ================= */
// 全选/框选整板内容（所有 draw 均选中且数量很大）拖动时，tldraw MoveTool 每个 pointermove 都会逐条更新几千个形状记录，
// 触发 store 校验/历史/React/GC 与引擎整批瓦片重建（实测 2397 形状 p50 ~104ms/帧 ≈ 10fps）。
// 这里为这种极端选区提供快速通道：拖动期间完全不让 tldraw 更新形状，只用 CSS translate 平移
// band 墨迹画布 + 选中非墨迹 DOM 形状 + 选区叠加层（每帧只改几个 CSS 变量）；松手时一次性提交全部位移（单步撤销）。
function setupFastMassDrag(editor: Editor): () => void {
  const container = editor.getContainer()
  const MIN_SELECTED = 200
  const MOVE_THRESHOLD = 3
  type FastDrag = {
    pointerId: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    zoom: number
    selectedIds: string[]
    hitId: string
    moved: boolean
    started: boolean
    marked: HTMLElement[]
    captureEl: Element | null
    startCam: { x: number; y: number; z: number }
  }
  let drag: FastDrag | null = null
  const cssVars = ['--dsh-fd-x', '--dsh-fd-y', '--dsh-fd-sx', '--dsh-fd-sy']

  const clearVisual = (d: FastDrag | null) => {
    try { container.classList.remove('dsh-fast-drag') } catch {}
    try { document.body.classList.remove('dsh-fast-dragging') } catch {}
    for (const n of cssVars) { try { container.style.removeProperty(n) } catch {} }
    if (d) { for (const el of d.marked) { try { el.removeAttribute('data-dsh-fastsel') } catch {} } }
    for (const el of Array.from(container.querySelectorAll('.tl-shape[data-dsh-fastsel]'))) { try { el.removeAttribute('data-dsh-fastsel') } catch {} }
  }
  const removeListeners = () => {
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', onUp, true)
    window.removeEventListener('pointercancel', onCancel, true)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('blur', onCancel)
    window.removeEventListener('wheel', onWheel, true)
  }
  const finish = (commit: boolean) => {
    const d = drag
    if (!d) return
    drag = null
    removeListeners()
    try { (globalThis as Record<string, unknown>).__dshFastDragging = false } catch {}
    try { d.captureEl?.releasePointerCapture?.(d.pointerId) } catch {}
    clearVisual(d)
    if (!commit) return
    if (!d.moved || !d.started) {
      // 没有发生有效拖动：还原“点击已选中形状→只选中该形状”的默认语义
      try { editor.select(d.hitId as never) } catch {}
      return
    }
    const dxPage = (d.lastX - d.startX) / d.zoom
    const dyPage = (d.lastY - d.startY) / d.zoom
    const updates: Array<{ id: string; type: string; x: number; y: number }> = []
    for (const id of d.selectedIds) {
      const s = editor.getShape(id as never)
      if (!s) continue
      updates.push({ id: s.id, type: s.type, x: (s.x as number) + dxPage, y: (s.y as number) + dyPage })
    }
    if (!updates.length) return
    try {
      // 快速通道拦截了 pointerdown，tldraw MoveTool 不会自己打历史标记；必须先显式打点，
      // 否则这批位移会被并入上一次操作的历史条目（例如 Ctrl+Z 会把之前新建的形状整个撤掉）。
      // 一次 batch 提交全部位移：tldraw 历史只记一条（Ctrl+Z 一步还原），引擎走一次 massUpdate 统一重建瓦片。
      try { (editor as unknown as { markHistoryStoppingPoint: (name?: string) => string }).markHistoryStoppingPoint('fast-drag-move') } catch {}
      editor.run(() => { editor.updateShapes(updates as never) }, { history: 'record' })
    } catch (err) {
      console.warn('[fast-drag] commit failed', err)
    }
  }
  const onMove = (e: PointerEvent) => {
    const d = drag
    if (!d || e.pointerId !== d.pointerId) return
    e.preventDefault()
    e.stopImmediatePropagation()
    // 拖动期间若相机被键盘缩放/快捷键/协同等改变，起始 zoom 换算会错位：立即取消（不提交位移），交还用户重新操作
    const camNow = editor.getCamera()
    if (Math.abs(camNow.x - d.startCam.x) > 0.01 || Math.abs(camNow.y - d.startCam.y) > 0.01 || Math.abs(camNow.z - d.startCam.z) > 0.0001) {
      finish(false)
      return
    }
    d.lastX = e.clientX
    d.lastY = e.clientY
    const dxs = e.clientX - d.startX
    const dys = e.clientY - d.startY
    if (!d.moved && Math.hypot(dxs, dys) < MOVE_THRESHOLD) return
    if (!d.started) {
      d.started = true
      d.moved = true
      try { container.classList.add('dsh-fast-drag') } catch {}
      try { document.body.classList.add('dsh-fast-dragging') } catch {}
      // 有 DOM 包装的选中形状（line/arrow/未走 Canvas 的 draw 等）一起平移；Canvas 墨迹由 band 画布 translate 移动
      for (const id of d.selectedIds) {
        try {
          const esc = String(id).replace(/["\\]/g, '\\$&')
          const el = container.querySelector('.tl-shape[data-shape-id="' + esc + '"]') as HTMLElement | null
          if (el) { el.setAttribute('data-dsh-fastsel', '1'); d.marked.push(el) }
        } catch {}
      }
    } else {
      d.moved = true
    }
    const dxp = dxs / d.zoom
    const dyp = dys / d.zoom
    container.style.setProperty('--dsh-fd-x', dxp.toFixed(2) + 'px')
    container.style.setProperty('--dsh-fd-y', dyp.toFixed(2) + 'px')
    container.style.setProperty('--dsh-fd-sx', dxs.toFixed(2) + 'px')
    container.style.setProperty('--dsh-fd-sy', dys.toFixed(2) + 'px')
  }
  const onUp = (e: PointerEvent) => {
    const d = drag
    if (!d || e.pointerId !== d.pointerId) return
    e.preventDefault()
    e.stopImmediatePropagation()
    d.lastX = e.clientX
    d.lastY = e.clientY
    finish(true)
  }
  const onCancel = (e?: Event) => {
    const d = drag
    if (!d) return
    if (e && 'pointerId' in e && (e as PointerEvent).pointerId !== d.pointerId) return
    if (e && 'preventDefault' in e && e.type !== 'blur') { try { e.preventDefault(); e.stopImmediatePropagation() } catch {} }
    finish(false)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && drag) { e.preventDefault(); e.stopImmediatePropagation(); finish(false) }
  }
  const onWheel = () => { if (drag) finish(false) }
  const onDown = (e: PointerEvent) => {
    if (drag) return
    if (e.button !== 0 || (e.pointerType !== 'mouse' && e.pointerType !== 'pen')) return
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return
    if (getRenderMode() !== 'canvas') return
    // 相机正在缩放动画/中键平移中不接管：位移按拖动起始 zoom 换算，相机变化会导致视觉与提交不一致，交回 tldraw 正常移动
    if ((globalThis as Record<string, unknown>).__dshZooming === true || (globalThis as Record<string, unknown>).__dshMiddlePanning === true) return
    try {
      if (editor.getCurrentToolId() !== 'select' || editor.getIsReadonly() || editor.getEditingShapeId()) return
      const target = e.target as Element | null
      if (!target || !container.contains(target) || !target.closest('.tl-canvas')) return
      // 选区手柄交给 tldraw（缩放/旋转）
      if (target.closest('[data-testid^="selection."], .tl-resize-handle, .tl-rotate-corner, .tl-corner-handle')) return
      const selected = editor.getSelectedShapeIds() as unknown as string[]
      if (selected.length < MIN_SELECTED) return
      const pageId = editor.getCurrentPageId()
      const shapes = editor.getCurrentPageShapes()
      const selSet = new Set(selected)
      let totalDraw = 0
      let selDraw = 0
      for (const sh of shapes) {
        if (sh.type === 'draw') { totalDraw++; if (selSet.has(sh.id)) selDraw++ }
      }
      // 仅当页面所有 draw 都被选中（整板/全墨迹）才走快速平移；部分大选区仍交给 tldraw 正常逐条移动
      if (!totalDraw || selDraw !== totalDraw) return
      for (const id of selected) {
        const sh = editor.getShape(id as never)
        if (!sh) continue
        if (sh.parentId !== pageId) return // 嵌套形状的 page 增量换算较复杂，交回 tldraw
        if ((sh as { isLocked?: boolean }).isLocked) return // 锁定形状交回 tldraw（正常移动不会移动锁定形状）
        // 含子形状的容器（Frame/Group 等）：子形状不在选中集时不会带 data-dsh-fastsel，拖动预览会停在原地；交回 tldraw
        try { if (editor.getSortedChildIdsForParent(sh.id).length > 0) return } catch {}
        // 箭头绑定到选区外的目标：tldraw 正常拖动会重新定位端点/重绑，而快速通道只平移 x/y，会表现为箭头被拉长；交回 tldraw
        if (sh.type === 'arrow') {
          try {
            const binds = editor.getBindingsFromShape(sh.id as never, 'arrow' as never) as Array<{ toId?: string }>
            for (const b of binds) if (b && b.toId && !selSet.has(b.toId)) return
          } catch {}
        }
      }
      const page = editor.screenToPage({ x: e.clientX, y: e.clientY })
      const hitMargin = ((editor.options as unknown as { hitTestMargin?: number })?.hitTestMargin ?? 8) / editor.getZoomLevel()
      const hit = editor.getShapeAtPoint(page, { hitInside: true, hitLabels: false, margin: hitMargin })
      if (!hit || !selSet.has(hit.id)) return
      e.preventDefault()
      e.stopImmediatePropagation()
      const camStart = editor.getCamera()
      let captureEl: Element | null = null
      try {
        const targetEl = e.target as Element | null
        if (targetEl && typeof targetEl.setPointerCapture === 'function') { targetEl.setPointerCapture(e.pointerId); captureEl = targetEl }
      } catch {}
      drag = {
        pointerId: e.pointerId,
        startX: e.clientX, startY: e.clientY,
        lastX: e.clientX, lastY: e.clientY,
        zoom: editor.getZoomLevel(),
        selectedIds: selected.slice(),
        hitId: hit.id,
        moved: false,
        started: false,
        marked: [],
        captureEl,
        startCam: { x: camStart.x, y: camStart.y, z: camStart.z },
      }
      try { (globalThis as Record<string, unknown>).__dshFastDragging = true } catch {}
      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', onUp, true)
      window.addEventListener('pointercancel', onCancel, true)
      window.addEventListener('keydown', onKey, true)
      window.addEventListener('blur', onCancel)
      window.addEventListener('wheel', onWheel, { capture: true, passive: true })
    } catch {}
  }
  window.addEventListener('pointerdown', onDown, true)
  return () => {
    window.removeEventListener('pointerdown', onDown, true)
    if (drag) finish(false)
    removeListeners()
  }
}

/* ================= 中键平移 ================= */
function setupMiddlePan(editor: Editor): () => void {
  const container = editor.getContainer()
  let panning = false
  let activePointerId: number | null = null
  let lastX = 0
  let lastY = 0
  // 每帧只提交一次相机：真实鼠标一帧可能派发多个 pointermove，逐事件 setCamera 会触发多次 store 更新/React 重渲染，
  // 这是平移时偶发 low 帧与僵硬感的来源之一。
  let pendingDX = 0
  let pendingDY = 0
  let applyRaf = 0
  let inertiaRaf = 0
  let velX = 0 // px / ms
  let velY = 0
  let lastMoveT = 0
  const INERTIA_GAIN = 0.24 // 松手后的初速度比例（一丢丢惯性，快速拖动约多滑 40~50 像素）
  const INERTIA_TAU = 95 // ms，速度指数衰减时间常数
  const INERTIA_MIN_SPEED = 0.025 // px/ms，低于此速度停止惯性

  const applyDelta = (dx: number, dy: number) => {
    if (!dx && !dy) return
    const cam = editor.getCamera()
    editor.setCamera({ x: cam.x + dx / cam.z, y: cam.y + dy / cam.z, z: cam.z }, { immediate: true })
  }
  const flushPan = () => {
    applyRaf = 0
    const dx = pendingDX, dy = pendingDY
    pendingDX = 0
    pendingDY = 0
    applyDelta(dx, dy)
  }
  const schedulePan = () => { if (!applyRaf) applyRaf = requestAnimationFrame(flushPan) }
  const stopInertia = () => {
    if (inertiaRaf) { cancelAnimationFrame(inertiaRaf); inertiaRaf = 0 }
    ;(globalThis as Record<string, unknown>).__dshPanInertia = false
    velX = 0
    velY = 0
  }
  const startInertia = () => {
    // 注意：必须先按松手速度算出惯性初速度，再 stopInertia()（它会清零 velX/velY 并取消旧惯性 rAF）
    const ivx = velX * INERTIA_GAIN
    const ivy = velY * INERTIA_GAIN
    stopInertia()
    let vx = ivx
    let vy = ivy
    if (Math.hypot(vx, vy) < INERTIA_MIN_SPEED) return
    ;(globalThis as Record<string, unknown>).__dshPanInertia = true
    let prev = performance.now()
    const step = (now: number) => {
      inertiaRaf = 0
      const dt = Math.min(Math.max(now - prev, 1), 32)
      prev = now
      const decay = Math.exp(-dt / INERTIA_TAU)
      vx *= decay
      vy *= decay
      if (Math.hypot(vx, vy) < INERTIA_MIN_SPEED) {
        ;(globalThis as Record<string, unknown>).__dshPanInertia = false
        return
      }
      applyDelta(vx * dt, vy * dt)
      inertiaRaf = requestAnimationFrame(step)
    }
    inertiaRaf = requestAnimationFrame(step)
  }

  const startPan = (e: PointerEvent) => {
    stopInertia()
    panning = true
    activePointerId = e.pointerId
    lastX = e.clientX
    lastY = e.clientY
    pendingDX = 0
    pendingDY = 0
    velX = 0
    velY = 0
    lastMoveT = performance.now()
    try { container.setPointerCapture(e.pointerId) } catch {}
    try { document.body.classList.add('dsh-middle-panning') } catch {}
    try { window.dispatchEvent(new CustomEvent('dsh-middle-pan-state', { detail: true })) } catch {}
    // 平移期间跳过 tldraw 的悬停命中检测（updateHoveredShapeId 补丁读取此标记）；Canvas 模式下渲染列表含全部笔迹，
    // 每 32ms 一次的 getShapeAtPoint 会对大板做一次昂贵的几何/遮罩求值，是平移慢帧的主要来源之一。
    ;(globalThis as Record<string, unknown>).__dshMiddlePanning = true
    try { if (editor.getHoveredShapeId() != null) editor.setHoveredShape(null) } catch {}
  }
  const movePan = (e: PointerEvent) => {
    if (!panning || e.pointerId !== activePointerId) return
    e.preventDefault()
    e.stopImmediatePropagation()
    const dx = e.clientX - lastX
    const dy = e.clientY - lastY
    lastX = e.clientX
    lastY = e.clientY
    if (!dx && !dy) return
    pendingDX += dx
    pendingDY += dy
    // 速度估计（px/ms）：对稀疏事件降低权重，避免长时间停顿后的一次大跳被当成高速拖拽
    const now = performance.now()
    const dt = Math.max(1, now - lastMoveT)
    const capDt = Math.min(dt, 48)
    const k = dt > 100 ? 0.25 : 0.5
    velX = velX * (1 - k) + (dx / capDt) * k
    velY = velY * (1 - k) + (dy / capDt) * k
    lastMoveT = now
    schedulePan()
  }
  const endPan = (e?: PointerEvent) => {
    if (!panning) return
    if (e) {
      // 只处理启动平移的活动指针：平移期间笔悬停/其他手指的抬起不能提前结束平移（否则会误触发惯性并吞掉 tldraw 的 pointerup）
      if (activePointerId != null && e.pointerId !== activePointerId) return
      if (e.type === 'pointerup' && e.button !== 1) return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    panning = false
    if (e && activePointerId != null) {
      try { container.releasePointerCapture(activePointerId) } catch {}
    }
    activePointerId = null
    try { document.body.classList.remove('dsh-middle-panning') } catch {}
    try { window.dispatchEvent(new CustomEvent('dsh-middle-pan-state', { detail: false })) } catch {}
    ;(globalThis as Record<string, unknown>).__dshMiddlePanning = false
    // 先把本帧未提交的位移落完，再按松手瞬间的速度决定是否进入短暂惯性
    if (applyRaf) { cancelAnimationFrame(applyRaf); applyRaf = 0 }
    flushPan()
    const isRelease = !!e && e.type === 'pointerup' && performance.now() - lastMoveT < 80
    if (isRelease) startInertia()
    else stopInertia()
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
  const onBlur = () => { stopInertia(); if (panning) endPan() }
  const onVis = () => { if (document.hidden) { stopInertia(); if (panning) endPan() } }
  const onWheelCapture = () => { stopInertia() }
  const onAnyPointerDown = (e: PointerEvent) => { if (e.button !== 1) stopInertia() }

  container.addEventListener('pointerdown', onDown, true)
  container.addEventListener('pointermove', movePan, true)
  container.addEventListener('pointerup', endPan, true)
  container.addEventListener('pointercancel', endPan, true)
  container.addEventListener('mousedown', onMDown, true)
  container.addEventListener('auxclick', onAux, true)
  // 注意：滚轮缩放处理器在容器捕获阶段会 stopImmediatePropagation，必须挂在 window 捕获阶段先于它执行，才能可靠取消惯性
  window.addEventListener('wheel', onWheelCapture, { capture: true, passive: true })
  window.addEventListener('pointerdown', onAnyPointerDown, true)
  window.addEventListener('blur', onBlur)
  document.addEventListener('visibilitychange', onVis)

  return () => {
    container.removeEventListener('pointerdown', onDown, true)
    container.removeEventListener('pointermove', movePan, true)
    container.removeEventListener('pointerup', endPan, true)
    container.removeEventListener('pointercancel', endPan, true)
    container.removeEventListener('mousedown', onMDown, true)
    container.removeEventListener('auxclick', onAux, true)
    window.removeEventListener('wheel', onWheelCapture, true)
    window.removeEventListener('pointerdown', onAnyPointerDown, true)
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onVis)
    if (applyRaf) { cancelAnimationFrame(applyRaf); applyRaf = 0 }
    const wasPanning = panning
    const captureId = activePointerId
    panning = false
    activePointerId = null
    if (wasPanning || captureId != null) {
      try { if (captureId != null) container.releasePointerCapture(captureId) } catch {}
      try { document.body.classList.remove('dsh-middle-panning') } catch {}
      try { window.dispatchEvent(new CustomEvent('dsh-middle-pan-state', { detail: false })) } catch {}
    }
    stopInertia()
    ;(globalThis as Record<string, unknown>).__dshPanInertia = false
    ;(globalThis as Record<string, unknown>).__dshMiddlePanning = false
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
    ;(globalThis as Record<string, unknown>).__dshZooming = false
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
    // 缩放动画期间标记：updateHoveredShapeId 补丁据此短路全板悬停命中检测（缩放时 tldraw 仍会因 tick 触发
    // getShapeAtPoint，每次 ~5-10ms，实测对应一半以上的缩放慢帧），并清除旧悬停高亮。
    ;(globalThis as Record<string, unknown>).__dshZooming = true
    try { if (editor.getHoveredShapeId() != null) editor.setHoveredShape(null) } catch {}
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
  ;(globalThis as Record<string, unknown>).__dshZooming = false
  return () => {
    container.removeEventListener('wheel', onWheel, true)
    if (raf) cancelAnimationFrame(raf)
    ;(globalThis as Record<string, unknown>).__dshZooming = false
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
  // 笔尾/橡皮键（button === 5）由 tldraw 原生负责切换/恢复工具；这里只跟踪放行，避免双重切换冲突
  let nativeEraserHeld = false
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
      if (!gestureActive && penMod == null && !nativeEraserHeld && !ctrlAlt1Down && !ctrlAlt2Down) restingTool = id
    }
  }, { scope: 'session' })
  const setToolTracked = (t: string) => {
    toolMirror = t
    editor.setCurrentTool(t)
  }

  const strokeInProgress = () => {
    try {
      const path = String(editor.getPath())
      if (path.indexOf('.drawing') !== -1) return true
      // 仅当笔尖确实按下且正在指针交互时才算落笔：侧键/橡皮键 pointerdown 也会让 isPointing=true，
      // 不能拿 isPointing 单独当“正在写字”，否则松侧键的捕获阶段会被误判并延迟/吞掉手势。
      return penTipDown && editor.inputs.isPointing
    } catch { return false }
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
    if (e.type === 'pointerdown' && e.button === 5) nativeEraserHeld = true
    if ((e.type === 'pointerup' || e.type === 'pointercancel') && (e.button === 5 || e.buttons === 0)) nativeEraserHeld = false
    if (e.type === 'pointermove' && e.buttons === 0) nativeEraserHeld = false
    if (e.type === 'pointerdown' && e.button === 0) penTipDown = true
    if ((e.type === 'pointerup' || e.type === 'pointercancel') && (e.button === 0 || e.buttons === 0)) penTipDown = false
    // 笔尾/橡皮键（button 5）放行给 tldraw 原生逻辑：它会在按下时保存当前工具、切到 eraser，抬起时恢复；
    // 我们若再自己切一次，会把 tldraw 的 _restoreToolId 记成 eraser，导致松手后工具错乱/卡住/失灵。
    if (nativeEraserHeld || e.button === 5) {
      if (penMod != null) { penMod = null; later(applyGesture, 0) }
      return
    }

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
    nativeEraserHeld = false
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
  // 按当前背景模式初始化显隐：此前依赖后续 applyBg 查询 .dsh-dots，但挂载时 applyBg 先于本函数执行，
  // 找不到节点导致 grid/plain 模式下自定义点阵层残留可见，与 tldraw 自带网格叠成两份错位背景（切一次背景才恢复）。
  dots.style.display = loadBg() === 'dots' ? 'block' : 'none'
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
  let panning = false
  let raf = 0
  let clientX = 0
  let clientY = 0
  const update = () => {
    const active = editor.getCurrentToolId() === 'eraser' && inside && !panning
    ring.style.display = active ? 'block' : 'none'
    if (active) {
      const d = getEraserScreenRadius() * 2
      ring.style.width = d.toFixed(1) + 'px'
      ring.style.height = d.toFixed(1) + 'px'
      // 用原始 clientX/clientY 定位（position:fixed 光圈直接跟随真实鼠标），不依赖 tldraw 的 currentScreenPoint：
      // 中键平移期间自定义 pan 会拦截 pointer 事件，tldraw 的输入点不会更新，旧实现会让光圈停在原地。
      ring.style.transform = `translate(${(clientX - d / 2).toFixed(1)}px, ${(clientY - d / 2).toFixed(1)}px)`
    }
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; update() }) }
  const insideContainer = (ev: PointerEvent) => {
    const rect = container.getBoundingClientRect()
    return ev.clientX >= rect.left && ev.clientX <= rect.right && ev.clientY >= rect.top && ev.clientY <= rect.bottom
  }
  const onMove = (ev: PointerEvent) => {
    clientX = ev.clientX
    clientY = ev.clientY
    inside = insideContainer(ev)
    schedule()
  }
  const onUp = (ev: PointerEvent) => {
    clientX = ev.clientX
    clientY = ev.clientY
    schedule()
  }
  const onEnter = () => { inside = true; schedule() }
  const onLeave = () => { inside = false; schedule() }
  const onPanState = (ev: Event) => { panning = !!(ev as CustomEvent).detail; schedule() }
  container.addEventListener('pointerenter', onEnter)
  container.addEventListener('pointerleave', onLeave)
  // 窗口捕获阶段监听 pointermove：即使中键平移在 container 捕获阶段 stopImmediatePropagation，光圈坐标也始终是真实鼠标位置
  window.addEventListener('pointermove', onMove, { capture: true, passive: true })
  window.addEventListener('pointerup', onUp, { capture: true, passive: true })
  window.addEventListener('dsh-middle-pan-state', onPanState as EventListener)
  const unsub = editor.store.listen(() => schedule(), { scope: 'session' })
  schedule()
  return () => {
    if (raf) cancelAnimationFrame(raf)
    unsub()
    container.removeEventListener('pointerenter', onEnter)
    container.removeEventListener('pointerleave', onLeave)
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', onUp, true)
    window.removeEventListener('dsh-middle-pan-state', onPanState as EventListener)
    ring.remove()
  }
}

// 画笔十字准心：系统/浏览器在笔尖接触时会隐藏原生 CSS 光标，频繁落笔/抬笔就会看到准心一闪一闪。
// 改用自绘的固定 DOM 准心（细线、低对比），笔尖接触期间持续跟随真实指针坐标；只在 draw 工具且指针位于画布上时显示。
function setupDrawCrosshair(editor: Editor): () => void {
  const container = editor.getContainer()
  const cross = document.createElement('div')
  cross.className = 'dsh-draw-crosshair'
  cross.style.display = 'none'
  document.body.appendChild(cross)
  let x = 0
  let y = 0
  let inside = false
  let toolDraw = false
  let raf = 0
  let lastTarget: EventTarget | null = null
  const computeInside = () => {
    const el = lastTarget as HTMLElement | null
    inside = !!(toolDraw && el && typeof el.closest === 'function' && el.closest('.tl-canvas') && !el.closest('.tlui-layout'))
  }
  const update = () => {
    const active = toolDraw && inside
    if (active) {
      cross.style.display = 'block'
      cross.style.transform = `translate3d(${(x - 9).toFixed(1)}px, ${(y - 9).toFixed(1)}px, 0)`
    } else {
      cross.style.display = 'none'
    }
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; update() }) }
  // 只在 draw 工具下做命中判断（用事件目标而非 elementFromPoint，避免非画笔工具/大板下额外 DOM 命中开销）
  const onMove = (ev: PointerEvent) => {
    if (ev.pointerType === 'touch') { inside = false; schedule(); return }
    lastTarget = ev.target
    x = ev.clientX
    y = ev.clientY
    computeInside()
    schedule()
  }
  const onDown = (ev: PointerEvent) => {
    if (ev.pointerType === 'touch') return
    lastTarget = ev.target
    x = ev.clientX
    y = ev.clientY
    computeInside()
    schedule()
  }
  const onLeave = () => { inside = false; schedule() }
  const onBlur = () => { inside = false; schedule() }
  const syncTool = () => {
    toolDraw = editor.getCurrentToolId() === 'draw'
    document.body.classList.toggle('dsh-draw-cursor', toolDraw)
    computeInside()
    try {
      const dark = editor.user.getIsDarkMode()
      cross.style.setProperty('--dsh-cross', dark ? '#f3f2ee' : '#1b1d21')
      cross.style.setProperty('--dsh-cross-halo', dark ? 'rgba(0,0,0,0.75)' : 'rgba(255,255,255,0.95)')
    } catch {}
    schedule()
  }
  // window 捕获阶段：即使画布在 pointerdown 时 setPointerCapture，准心仍拿到真实坐标
  window.addEventListener('pointermove', onMove, { capture: true, passive: true })
  window.addEventListener('pointerdown', onDown, { capture: true, passive: true })
  container.addEventListener('pointerleave', onLeave)
  window.addEventListener('blur', onBlur)
  const unsub = editor.store.listen(syncTool, { scope: 'session' })
  syncTool()
  return () => {
    if (raf) cancelAnimationFrame(raf)
    unsub()
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerdown', onDown, true)
    container.removeEventListener('pointerleave', onLeave)
    window.removeEventListener('blur', onBlur)
    document.body.classList.remove('dsh-draw-cursor')
    cross.remove()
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
    try { flushBoardSeq(editor) } catch {}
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
    const ed = (globalThis as unknown as { __editor?: Editor }).__editor
    if (ed) { try { flushBoardSeq(ed) } catch {} }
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
/** 基于 tldraw 信号（useValue）做专注模式与网格背景的单源双向同步，保证原生偏好/菜单/胶囊/快捷键全部一致 */
// 切板时 tldraw 会异步加载该板上次保存的 session 快照（含 isGridMode），会覆盖全局背景；加载完成前暂停背景回写。
let bgHydrating = false

function BoardStateSync({ editor, applyBgFn }: { editor: Editor; applyBgFn: (ed: Editor, mode: BgMode) => void }) {
  const nativeFocus = useValue('wbNativeFocusMode', () => editor.getInstanceState().isFocusMode, [editor])
  const isGridMode = useValue('wbIsGridMode', () => editor.getInstanceState().isGridMode, [editor])
  const pluginFocus = useValue('wbPluginFocusMode', () => pluginRuntime.isFocusMode(), [])

  // 原生专注状态（如原生偏好菜单切换） → 同步插件状态
  useEffect(() => {
    if (nativeFocus !== pluginRuntime.isFocusMode()) pluginRuntime.setFocusMode(nativeFocus)
  }, [nativeFocus])

  // 插件专注状态（如左上胶囊/Ctrl+Shift+F/命令面板切换） → 同步原生 isFocusMode
  useEffect(() => {
    try {
      if (pluginFocus !== editor.getInstanceState().isFocusMode) editor.updateInstanceState({ isFocusMode: pluginFocus })
    } catch {}
  }, [pluginFocus, editor])

  // 网格 isGridMode 与自定义背景 bg（dots / grid / plain）同步：原生网格开关与菜单/胶囊背景状态永不脱节
  useEffect(() => {
    if (bgHydrating) return
    try {
      const curRaw = localStorage.getItem(BG_KEY)
      const curBg = curRaw === 'grid' || curRaw === 'plain' || curRaw === 'dots' ? curRaw : 'dots'
      if (isGridMode && curBg !== 'grid') {
        localStorage.setItem(BG_KEY, 'grid')
        applyBgFn(editor, 'grid')
        window.dispatchEvent(new CustomEvent('dsh-bg-change', { detail: 'grid' }))
        window.dispatchEvent(new CustomEvent('dsh-bg-sync-state'))
      } else if (!isGridMode && curBg === 'grid') {
        localStorage.setItem(BG_KEY, 'plain')
        applyBgFn(editor, 'plain')
        window.dispatchEvent(new CustomEvent('dsh-bg-change', { detail: 'plain' }))
        window.dispatchEvent(new CustomEvent('dsh-bg-sync-state'))
      }
    } catch {}
  }, [isGridMode, editor, applyBgFn])

  return null
}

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
  const lastDocChangeAtRef = useRef(0)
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
    bgRef.current = next
    setBg(next)
    try { localStorage.setItem(BG_KEY, next) } catch {}
    if (editorRef.current) applyBg(editorRef.current, next)
    try { window.dispatchEvent(new CustomEvent('dsh-bg-change', { detail: next })) } catch {}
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
      setFocusMode: (on: boolean) => pluginRuntime.setFocusMode(on),
      isFocusMode: () => pluginRuntime.isFocusMode(),
      openPluginsFolder: () => { window.dshDesktop?.openPlugins?.().catch(() => {}) },
      cycleBg: () => cycleBgRef.current?.(),
      openHelp: () => { setPanelOpen(false); setCollabOpen(false); setPaletteOpen(false); pluginRuntime.closePanel(); setHelpOpen(true) },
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
          // 使用官方 loadSnapshot（在单一外层 atomic 中恢复 document 并回填 instance/session 状态），
          // 避免 store.loadStoreSnapshot 直接 clear() 清空相机/页状态引发 getZoomLevel/getSelectedShapeIds 渲染崩溃卸载。
          editor.loadSnapshot(pendingLoad.snapshot as never)
          if (pendingLoad.pageId) {
            try { if (editor.getPage(pendingLoad.pageId as never)) editor.setCurrentPage(pendingLoad.pageId as never) } catch {}
          } else {
            // 快照未给当前页 id 时选快照中第一个 page 记录（兼容 .tldr 文件自带页 id）
            const firstPage = Object.values(snapObj?.store || {}).find((r) => (r as { typeName?: string })?.typeName === 'page') as { id?: string } | undefined
            if (firstPage?.id) {
              try { if (editor.getPage(firstPage.id as never)) editor.setCurrentPage(firstPage.id as never) } catch {}
            }
          }
          editor.clearHistory()
        })
        // 显式将合入记录持久化进本地 IndexedDB（确保合并后的记录全部落盘）
        const records = Object.values(snapObj?.store || {})
        if (records.length) {
          collabManager.runSuppressed(() => {
            editor.store.mergeRemoteChanges(() => {
              editor.store.put(records as never)
            })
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
    setLiveEditor(editor)
    docVersionRef.current++
    lastBackupVerRef.current = -1
    setToolId(editor.getCurrentToolId())

    const cleanups: Array<() => void> = []
    // 背景以全局 BG_KEY 为准：等 tldraw 本地会话快照加载完成后再应用，避免板的旧 isGridMode 覆盖全局背景并被反写
    bgHydrating = true
    const onTlLocalLoaded = () => { bgHydrating = false; try { applyBg(editor, bgRef.current) } catch {} }
    let bgHydrateTimer: ReturnType<typeof setTimeout> | null = null
    try {
      const tc = (window as unknown as { tlsync?: { __dshLocalLoaded?: boolean } }).tlsync
      if (tc && tc.__dshLocalLoaded) bgHydrating = false
      else window.addEventListener('dsh-tl-local-loaded', onTlLocalLoaded)
    } catch {}
    bgHydrateTimer = setTimeout(() => {
      if (bgHydrating) { bgHydrating = false; try { applyBg(editor, bgRef.current) } catch {} }
    }, 4000)
    cleanups.push(() => {
      window.removeEventListener('dsh-tl-local-loaded', onTlLocalLoaded)
      if (bgHydrateTimer) clearTimeout(bgHydrateTimer)
      bgHydrating = false
    })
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
        if (editor.inputs.isPointing || (globalThis as Record<string, unknown>).__dshFastDragging === true || editor.getPath().indexOf('draw.drawing') !== -1) {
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
    safeSetup('fastMassDrag', () => setupFastMassDrag(editor))
    safeSetup('dots', () => setupDots(editor))
    // 注意顺序：必须在 setupDots 之后调用，applyBg 才能查询到 .dsh-dots 并按当前背景设置显隐（grid/plain 时隐藏自定义点阵）
    safeSetup('applyBg', () => { applyBg(editor, bgRef.current) })
    safeSetup('eraserCursor', () => setupEraserCursor(editor))
    safeSetup('drawCrosshair', () => setupDrawCrosshair(editor))
    safeSetup('penModeRelease', () => setupPenModeRelease(editor))
    safeSetup('penGestureGuard', () => setupPenGestureGuard(editor))
    safeSetup('inkCanvas', () => mountInkCanvas(editor))
    safeSetup('aiLivePainter', () => mountAiLivePainter(editor, mountedBoardId, () => editorBoardIdRef.current === mountedBoardId))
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
      setLiveEditor((prev) => (prev === editor ? null : prev))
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
  // 当原生网格/外部事件修改背景时同步 React bg 状态与 localStorage（保持 React state 与 store 一致）
  useEffect(() => {
    const sync = () => setBg(loadBg())
    window.addEventListener('dsh-bg-change', sync)
    window.addEventListener('dsh-bg-sync-state', sync)
    return () => { window.removeEventListener('dsh-bg-change', sync); window.removeEventListener('dsh-bg-sync-state', sync) }
  }, [])

  // 统一互斥管理器：同一时刻最多只开一个面板/弹窗，打开任一前关闭其它全部
  const closeAllSurfaces = () => {
    setPanelOpen(false)
    setHelpOpen(false)
    setCollabOpen(false)
    setPaletteOpen(false)
    pluginRuntime.closePanel()
  }

  // 原生汉堡菜单动作总线：菜单点击后打开对应白板能力（互斥打开，杜绝面板叠压）
  useEffect(() => {
    const onAction = (e: Event) => {
      const action = (e as CustomEvent<string>).detail
      switch (action) {
        case 'boards':
          closeAllSurfaces()
          setPanelOpen(true)
          break
        case 'plugins':
          closeAllSurfaces()
          pluginRuntime.runCommand('plugins.manager')
          break
        case 'command-palette':
          closeAllSurfaces()
          setPaletteQuery('')
          setPaletteOpen(true)
          break
        case 'focus-toggle':
          closeAllSurfaces()
          pluginRuntime.runCommand('focus.toggle')
          break
        case 'bg-cycle':
          cycleBgRef.current?.()
          break
        case 'help':
          closeAllSurfaces()
          setHelpOpen(true)
          break
        case 'collab':
          closeAllSurfaces()
          setCollabOpen(true)
          break
      }
    }
    window.addEventListener('dsh-ui-action', onAction)
    return () => window.removeEventListener('dsh-ui-action', onAction)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 统一 Esc 关闭栈顶当前唯一面板（bubble 阶段；重命名输入框自己的 Esc 让行，不一次连环关多层）
  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const t = e.target as HTMLElement | null
      if (t && t.classList && t.classList.contains('dsh-rename')) return // 交给重命名 input 取消重命名
      if (paletteOpen) { setPaletteOpen(false); return }
      if (helpOpen) { setHelpOpen(false); return }
      if (collabOpen) { setCollabOpen(false); return }
      if (panelOpen) { setPanelOpen(false); return }
      if (pluginRuntime.getActivePanelId()) { pluginRuntime.closePanel(); return }
    }
    window.addEventListener('keydown', onEsc)
    return () => window.removeEventListener('keydown', onEsc)
  }, [paletteOpen, helpOpen, collabOpen, panelOpen])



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
    let seenVer = docVersionRef.current
    const activityTimer = setInterval(() => {
      if (docVersionRef.current !== seenVer) {
        seenVer = docVersionRef.current
        lastDocChangeAtRef.current = Date.now()
      }
    }, 500)
    const doBackup = async () => {
      if (cancelled || writing) return
      const ed = editorRef.current
      if (!ed || editorBoardIdRef.current !== currentId || currentIdRef.current !== currentId) return
      const boardsJson = JSON.stringify(boards)
      if (lastBackupVerRef.current === docVersionRef.current && lastBackupBoardsRef.current === boardsJson) return
      try {
        const inp = ed.inputs as unknown as { isPointing?: boolean; isDragging?: boolean; buttons?: Set<number> }
        if (inp.isPointing || inp.isDragging || (inp.buttons && inp.buttons.size > 0) || ed.getEditingShapeId()) return
        if ((globalThis as Record<string, unknown>).__dshFastDragging === true) return
      } catch {}
      const verAtStart = docVersionRef.current
      // AI 实时流式写入期间延后本轮全量备份，等收笔安静后再序列化（避免回答过程中 8s 周期性全量备份抖动）
      if (Date.now() - Number((window as unknown as { __dshAiLiveActiveAt?: number }).__dshAiLiveActiveAt || 0) < 2000) return
      // 交互后仍在活跃变更（刚停笔/还在连续操作）：本轮先跳过，等真正安静下来再做全量快照，避免备份克隆卡住正在进行的交互
      if (lastDocChangeAtRef.current && Date.now() - lastDocChangeAtRef.current < 1200) return
      writing = true
      try {
        // 把整板快照（结构化克隆所有记录）放到浏览器空闲时段执行，避免抢用户输入/绘制帧
        const snapshot = await new Promise<unknown>((resolve) => {
          let done = false
          const take = () => {
            if (done) return
            done = true
            try { resolve(ed.store.getStoreSnapshot()) } catch { resolve(null) }
          }
          try {
            const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number }).requestIdleCallback
            if (typeof ric === 'function') ric(take, { timeout: 2000 })
            else setTimeout(take, 32)
          } catch { take() }
        })
        if (!snapshot) { writing = false; return }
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
      clearInterval(activityTimer)
    }
  }, [boards, currentId, current.name])

  // Agent 画布导出：内容变化且静默满 1.5s 后整板导出一次（PNG/SVG/JSON）；纯相机/选择变化只发轻量 viewport 补丁，不重渲整板
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.dshDesktop : undefined
    if (!bridge || !agentEnabled || typeof bridge.saveAgentExport !== 'function') return
    let cancelled = false
    let lastSig = ''
    let lastViewSig = ''
    let lastViewSyncedSig = ''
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
      // 只有白板内容变化才触发整板 PNG/SVG 导出；相机移动/选择变化只用于延后导出（内容修改后若用户正在平移缩放，等停下来再导）。
      // 否则大板（2400+ 形状）每次平移/缩放/选择停稳 1.5s 后都要整板重渲一次（实测单次 95~361ms 卡顿）。
      const sig = `${currentId}|${docVersionRef.current}`
      const viewSig = `${cam.x.toFixed(1)},${cam.y.toFixed(1)},${cam.z.toFixed(3)}|${sel}`
      const now = Date.now()
      if (sig !== lastSig || viewSig !== lastViewSig) {
        lastSig = sig
        lastViewSig = viewSig
        dirtyAt = now
        return
      }
      if (!dirtyAt || now - dirtyAt < 1500) return
      if (sig === lastExportedSig) {
        // 内容未变、仅相机/选择变化且已静默 1.5s：只发轻量 viewport 补丁给主进程更新 JSON 元信息（不重渲 PNG/SVG、不卡帧）
        if (viewSig === lastViewSyncedSig) return
        dirtyAt = 0
        try {
          const camNow = ed.getCamera()
          const r2 = (n: number) => Math.round(n * 100) / 100
          const boxOf = (b: { x: number; y: number; w: number; h: number }) => ({ x: r2(b.x), y: r2(b.y), w: r2(b.w), h: r2(b.h) })
          const vpScreen = boxOf(ed.getViewportScreenBounds() as never)
          const vpPage = boxOf(ed.getViewportPageBounds() as never)
          const res = await bridge.saveAgentExport({
            boardId: currentId,
            boardName: current.name,
            boards,
            viewportPatch: true,
            viewport: { camera: { x: r2(camNow.x), y: r2(camNow.y), z: r2(camNow.z) }, screen: vpScreen, visiblePageBounds: vpPage },
            selectedShapeIds: [...(ed.getSelectedShapeIds() as unknown as string[])],
          }) as { ok?: boolean; patched?: number } | undefined
          if (res && res.ok && Number(res.patched) > 0) lastViewSyncedSig = viewSig
          else dirtyAt = Date.now()
        } catch { dirtyAt = Date.now() }
        return
      }
      dirtyAt = 0
      saving = true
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
        if (res && res.ok) {
          lastExportedSig = sig
          lastViewSyncedSig = viewSig
        } else {
          dirtyAt = Date.now() // 完整导出失败：保留旧签名，1.5s 后重试，避免之后补丁给旧内容“刷新鲜度”
        }
        if (!cancelled) {
          setAgentStatus(res && res.ok ? new Date().toLocaleTimeString('zh-CN', { hour12: false }) : '失败:' + ((res && res.error) || 'unknown'))
        }
      } catch (err) {
        dirtyAt = Date.now()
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
        if ((globalThis as Record<string, unknown>).__dshFastDragging === true) return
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
      ed.loadSnapshot(res.payload.snapshot as never)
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

  // 主题（与 tldraw 原生 colorScheme 同一数据源；.dsh-app 挂对应主题类使 tldraw 变量覆盖所有自定义 UI）
  const [liveEditor, setLiveEditor] = useState<Editor | null>(null)
  const { pref: colorSchemePref, isDark: themeIsDark } = useEditorThemeSignals(liveEditor)

  // 数据存放位置与旧白板导入状态
  type DataLocState = {
    currentDir: string
    defaultDir: string
    legacyDir: string
    isDefaultPortable: boolean
    migratedFrom: string | null
    fallbackReason: string | null
    legacyStillExists: boolean
    isPackaged: boolean
  }
  type ImportBoardInput = { name?: string; snapshot: unknown; pageId?: string | null }
  const [dataLoc, setDataLoc] = useState<DataLocState | null>(null)
  const [dataLocMsg, setDataLocMsg] = useState('')
  const [dataLocBusy, setDataLocBusy] = useState(false)
  const [importStatus, setImportStatus] = useState('')
  const [importBusy, setImportBusy] = useState(false)

  const refreshDataLocation = async () => {
    const br = window.dshDesktop as unknown as { getDataLocation?: () => Promise<DataLocState & { ok?: boolean }> } | undefined
    if (!br || typeof br.getDataLocation !== 'function') return
    try {
      const r = await br.getDataLocation()
      if (r && r.currentDir) setDataLoc(r)
    } catch {}
  }

  // 批量导入核心：严格串行 await 每块板挂载落盘完成后再导下一块（避免切走导致前一块 reject）
  // 只新建独立白板，绝不覆盖已有白板；与现有板名查重自动加（2）（3）。
  const runImportBoards = async (rawItems: ImportBoardInput[]): Promise<{ imported: string[]; failed: string[] }> => {
    const imported: string[] = []
    const failed: string[] = []
    const used = new Set(boardsRef.current.map((b) => b.name))
    const uniqName = (base: string) => {
      const clean = String(base || '').trim() || `导入的白板 ${imported.length + 1}`
      if (!used.has(clean)) { used.add(clean); return clean }
      for (let i = 2; i < 500; i++) {
        const c = `${clean}（${i}）`
        if (!used.has(c)) { used.add(c); return c }
      }
      return `${clean}-${Date.now()}`
    }
    for (let i = 0; i < rawItems.length; i++) {
      const it = rawItems[i]
      const name = uniqName(it.name || `导入的白板 ${i + 1}`)
      try {
        const resBoard = await createBoardWithSnapshot(name, it.snapshot, it.pageId ?? null)
        imported.push(name)
        // 立即写一份文件备份兜底，导入即有文件落盘
        try {
          const ed = editorRef.current
          if (ed && window.dshDesktop && editorBoardIdRef.current === resBoard.boardId) {
            window.dshDesktop.backup({
              format: 'dsh-whiteboard-backup-v1',
              savedAt: new Date().toISOString(),
              boardId: resBoard.boardId,
              boardName: name,
              boards: boardsRef.current,
              snapshot: ed.store.getStoreSnapshot(),
            }).catch(() => {})
          }
        } catch {}
      } catch (err) {
        failed.push(`${name}：${String((err as Error)?.message || err)}`)
        // 载入失败的残缺新板从列表移除并切回之前的白板，绝不让打不开的坏板留在用户列表里
        try {
          const leftover = boardsRef.current.find((b) => b.name === name)
          if (leftover && currentIdRef.current === leftover.id) {
            const rest = boardsRef.current.filter((b) => b.id !== leftover.id)
            persistBoards(rest.length ? rest : [{ id: 'v1', name: '我的白板' }])
            const fallbackId = rest[0]?.id || 'v1'
            currentIdRef.current = fallbackId
            setCurrentId(fallbackId)
          }
        } catch {}
      }
    }
    return { imported, failed }
  }
  // 供自动化测试在隔离实例直接调用导入器（不弹系统文件对话框）
  ;(window as unknown as { __dshImportBoards?: typeof runImportBoards }).__dshImportBoards = runImportBoards

  const onPickAndImportFiles = async () => {
    const br = window.dshDesktop as unknown as { pickImportFiles?: () => Promise<{ ok: boolean; canceled?: boolean; items?: ImportBoardInput[]; errors?: string[]; error?: string }> } | undefined
    if (!br || typeof br.pickImportFiles !== 'function' || importBusy) return
    setImportBusy(true)
    setImportStatus('正在读取所选文件…')
    try {
      const r = await br.pickImportFiles()
      if (r.canceled) { setImportStatus(''); return }
      if (!r.ok || !r.items?.length) {
        setImportStatus('未能导入：' + (r.error || (r.errors && r.errors.join('；')) || '文件中没有可识别的白板数据'))
        return
      }
      setImportStatus(`正在依次导入 ${r.items.length} 块白板，请稍候…`)
      const { imported, failed } = await runImportBoards(r.items)
      const fileErrs = r.errors && r.errors.length ? `；另有 ${r.errors.length} 个文件跳过（${r.errors.slice(0, 2).join('；')}）` : ''
      setImportStatus(`成功导入 ${imported.length} 块白板${imported.length ? '（' + imported.slice(0, 3).join('、') + (imported.length > 3 ? ' 等' : '') + '）' : ''}${failed.length ? '；失败 ' + failed.length + ' 块：' + failed[0] : ''}${fileErrs}。所有白板均新建导入，未覆盖任何原有白板。`)
    } catch (err) {
      setImportStatus('导入出错：' + String((err as Error)?.message || err))
    } finally {
      setImportBusy(false)
      setPanelOpen(true)
      void refreshDataLocation()
    }
  }

  const onOpenBrowserMigrate = async () => {
    const br = window.dshDesktop as unknown as { openBrowserMigratePage?: () => Promise<{ ok: boolean; error?: string }> } | undefined
    if (!br || typeof br.openBrowserMigratePage !== 'function') return
    setImportStatus('正在打开「旧版浏览器数据提取页」…')
    const r = await br.openBrowserMigratePage()
    if (r.ok) {
      setImportStatus('已在默认浏览器打开提取页：① 在网页里勾选以前的白板并点击「导出为一个 .json」 → ② 回到这里点「导入文件…」选中刚下载的 json 即可。')
    } else {
      setImportStatus('打开提取页失败：' + (r.error || '未知错误'))
    }
  }

  const onChangeDataDir = async (target: string) => {
    const br = window.dshDesktop as unknown as { changeDataLocation?: (t: string) => Promise<{ ok: boolean; canceled?: boolean; restarting?: boolean; error?: string }> } | undefined
    if (!br || typeof br.changeDataLocation !== 'function' || dataLocBusy) return
    setDataLocBusy(true)
    setDataLocMsg(target === '__pick__' ? '请在弹出的窗口中选择文件夹…' : '正在写入新目录并准备重启…')
    try {
      const r = await br.changeDataLocation(target)
      if (r.canceled) { setDataLocMsg(''); setDataLocBusy(false); return }
      if (!r.ok) { setDataLocMsg('无法更改：' + (r.error || '未知错误')); setDataLocBusy(false); return }
      setDataLocMsg('数据已复制到新目录（原目录文件保留未删）。软件正在正常退出并自动重新打开…')
    } catch {
      // relaunch 时 IPC 连接断开也属正常
      setDataLocMsg('软件正在自动重启到新数据目录…')
    }
  }

  // 本地离线识字与感知接口配置状态（仅在桌面 IPC 支持时启用）
  type LocalOcrInfoState = {
    installed: boolean
    enabled: boolean
    downloading: boolean
    sizeBytes: number
    config: { visionEnabled: boolean; baseUrl: string; model: string; hasApiKey: boolean; apiKeyMasked: string }
  }
  const [localOcrInfo, setLocalOcrInfo] = useState<LocalOcrInfoState | null>(null)
  const [localOcrPct, setLocalOcrPct] = useState(0)
  const [localOcrMsg, setLocalOcrMsg] = useState('')
  const [visBaseUrlInput, setVisBaseUrlInput] = useState('')
  const [visModelInput, setVisModelInput] = useState('')
  const [visApiKeyInput, setVisApiKeyInput] = useState('')
  const [visEnabledInput, setVisEnabledInput] = useState(true)
  const [percepMsg, setPercepMsg] = useState('')

  const refreshLocalOcrInfo = async () => {
    const br = window.dshDesktop as unknown as { getLocalOcrInfo?: () => Promise<LocalOcrInfoState & { progress?: { percent?: number; message?: string } }> } | undefined
    if (!br || typeof br.getLocalOcrInfo !== 'function') return
    try {
      const info = await br.getLocalOcrInfo()
      setLocalOcrInfo(info)
      setVisBaseUrlInput(info.config.baseUrl || '')
      setVisModelInput(info.config.model || '')
      setVisEnabledInput(info.config.visionEnabled !== false)
      if (info.progress) { setLocalOcrPct(info.progress.percent || 0); setLocalOcrMsg(info.progress.message || '') }
    } catch {}
  }

  useEffect(() => {
    if (!panelOpen) return
    void refreshLocalOcrInfo()
    void refreshDataLocation()
    const br = window.dshDesktop as unknown as { onLocalOcrProgress?: (cb: (p: { percent: number; message: string; phase: string }) => void) => () => void } | undefined
    const unsub = br && typeof br.onLocalOcrProgress === 'function' ? br.onLocalOcrProgress((p) => {
      setLocalOcrPct(p.percent || 0)
      setLocalOcrMsg(p.message || '')
      if (p.phase === 'done' || p.phase === 'error') void refreshLocalOcrInfo()
    }) : undefined
    return () => { try { unsub?.() } catch {} }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelOpen])

  const onDownloadLocalOcr = async () => {
    const br = window.dshDesktop as unknown as { downloadLocalOcr?: () => Promise<{ ok: boolean; error?: string }> } | undefined
    if (!br || typeof br.downloadLocalOcr !== 'function') return
    setLocalOcrPct(1)
    setLocalOcrMsg('准备下载本地离线识字组件…')
    const r = await br.downloadLocalOcr()
    if (!r?.ok) setLocalOcrMsg('下载未完成：' + (r?.error || '已取消或失败'))
    await refreshLocalOcrInfo()
  }

  const onRemoveLocalOcr = async () => {
    const br = window.dshDesktop as unknown as { removeLocalOcr?: () => Promise<{ ok: boolean }> } | undefined
    if (!br || typeof br.removeLocalOcr !== 'function') return
    await br.removeLocalOcr()
    await refreshLocalOcrInfo()
  }

  const onToggleLocalOcrEnabled = async (next: boolean) => {
    const br = window.dshDesktop as unknown as { savePerceptionConfig?: (p: Record<string, unknown>) => Promise<{ ok: boolean }> } | undefined
    if (!br || typeof br.savePerceptionConfig !== 'function') return
    await br.savePerceptionConfig({ localOcrEnabled: next })
    await refreshLocalOcrInfo()
  }

  const onSavePerception = async () => {
    const br = window.dshDesktop as unknown as { savePerceptionConfig?: (p: Record<string, unknown>) => Promise<{ ok: boolean; error?: string }> } | undefined
    if (!br || typeof br.savePerceptionConfig !== 'function') return
    const r = await br.savePerceptionConfig({
      visionEnabled: visEnabledInput,
      baseUrl: visBaseUrlInput.trim(),
      model: visModelInput.trim(),
      ...(visApiKeyInput.trim() ? { apiKey: visApiKeyInput.trim() } : {}),
    })
    if (r?.ok) {
      setVisApiKeyInput('')
      setPercepMsg('已保存，立即对后续手写识别生效')
      await refreshLocalOcrInfo()
    } else {
      setPercepMsg('保存失败：' + (r?.error || '未知错误'))
    }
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
    <div className={themeIsDark ? "dsh-app tl-theme__dark" : "dsh-app tl-theme__light"}>
      <Tldraw
        key={currentId}
        persistenceKey={`offline-whiteboard-${currentId}`}
        assetUrls={offlineAssetUrls}
        inferDarkMode
        shapeUtils={SHAPE_UTILS}
        tools={CUSTOM_TOOLS}
        onMount={handleMount}
        components={{ MainMenu: DshMainMenu, Minimap: DshMinimap, PageMenu: HiddenPageMenu }}
      />
      {liveEditor && <BoardStateSync editor={liveEditor} applyBgFn={applyBg} />}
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
      <div className="dsh-toolbar" role="toolbar" aria-label="画布快捷工具">
        <DshPageSwitcher editor={liveEditor} />
        <span className="dsh-tb-sep" aria-hidden="true" />
        <button
          className="dsh-tb-btn"
          data-testid="dsh-bg-btn"
          onClick={cycleBg}
          aria-label={`背景样式：${bg === 'dots' ? '点阵' : bg === 'grid' ? '网格' : '素白'}（点击切换）`}
          title={`背景样式：当前为${bg === 'dots' ? '点阵' : bg === 'grid' ? '网格' : '素白'}，点击依次切换（也可在三横杠菜单切换）`}
        >
          {bg === 'dots' ? (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="6" cy="6" r="1.8"/><circle cx="18" cy="6" r="1.8"/><circle cx="6" cy="18" r="1.8"/><circle cx="18" cy="18" r="1.8"/><circle cx="12" cy="12" r="1.8"/></svg>
          ) : bg === 'grid' ? (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="2"/><path d="M3.5 12h17M12 3.5v17"/></svg>
          ) : (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2.5"/></svg>
          )}
        </button>
        <button
          className={'dsh-tb-btn' + (focusOn ? ' active' : '')}
          data-testid="dsh-focus-btn"
          onClick={() => pluginRuntime.setFocusMode(!focusOn)}
          title="专注模式（Ctrl+Shift+F）：隐藏所有菜单与面板，只留画布"
          aria-label="专注模式"
          aria-pressed={focusOn}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/></svg>
        </button>
        <button
          className={'dsh-tb-btn' + (fpsOn ? ' active' : '')}
          data-testid="dsh-fps-btn"
          onClick={() => setFpsOn(!fpsOn)}
          title="显示 / 隐藏实时帧率"
          aria-label="帧率显示"
          aria-pressed={fpsOn}
        >
          FPS
        </button>
      </div>

      {fpsOn && <div className="dsh-fps" data-testid="dsh-fps" ref={fpsRef} />}

      {panelOpen && (
        <div className="dsh-modal-mask dsh-board-mask" data-testid="dsh-board-mask" onMouseDown={() => setPanelOpen(false)}>
          <div
            className="dsh-modal dsh-board-sheet"
            data-testid="dsh-board-panel"
            role="dialog"
            aria-modal="true"
            aria-label="白板与偏好设置"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="dsh-modal-head">
              <span>白板与偏好设置<span className="dsh-modal-sub">Esc 或点遮罩关闭</span></span>
              <button type="button" className="dsh-modal-close" data-testid="dsh-board-panel-close" aria-label="关闭面板" onClick={() => setPanelOpen(false)}>×</button>
            </div>
            <div className="dsh-modal-body">
              {/* 第 1 节：白板管理 */}
              <div className="dsh-sec">
                <div className="dsh-sec-title">白板列表</div>
                {editorRef.current && (() => {
                  let total = 0, draws = 0, erases = 0
                  try {
                    const shapes = editorRef.current.getCurrentPageShapes()
                    total = shapes.length
                    for (const s of shapes) { if (s.type === 'draw') draws++; else if (s.type === 'dsh-erase') erases++ }
                  } catch {}
                  const heavy = total > 800
                  return (
                    <div className="dsh-status-note" data-testid="dsh-canvas-health" style={{ marginTop: 0, marginBottom: 8 }}>
                      当前画布：{total} 个对象（手绘 {draws} 笔{erases ? ` · 局部擦痕 ${erases} 处` : ''}）{heavy ? ' · 画布较大，建议新建白板继续' : ''}
                    </div>
                  )
                })()}
                <div className="dsh-board-list">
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
                          <span className="dsh-board-name" onClick={() => switchBoard(b.id)} title={`切换到「${b.name}」`}>
                            {b.name}{b.id === currentId ? '（当前）' : ''}
                          </span>
                          <span className="dsh-board-ops">
                            <button type="button" title="重命名" aria-label="重命名白板" onClick={() => setRenameId(b.id)}>
                              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                            </button>
                            {boards.length > 1 && (
                              <button type="button" title="删除" aria-label="删除白板" data-testid="dsh-del-board" onClick={() => deleteBoard(b.id)}>
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 15h10l1-15"/></svg>
                              </button>
                            )}
                          </span>
                        </>
                      )}
                    </div>
                  ))}
                </div>
                <div className="dsh-backup-row" style={{ marginTop: 8 }}>
                  <button className="dsh-new-board" data-testid="dsh-new-board" style={{ marginTop: 0 }} onClick={() => createBoard()}>+ 新建白板</button>
                  {typeof window !== 'undefined' && window.dshDesktop && (
                    <button type="button" className="dsh-btn dsh-backup-btn" data-testid="dsh-import-boards" disabled={importBusy} onClick={() => { void onPickAndImportFiles() }}>
                      {importBusy ? '正在导入…' : '导入文件…'}
                    </button>
                  )}
                </div>
                {typeof window !== 'undefined' && window.dshDesktop && (
                  <>
                    <div className="dsh-status-note" style={{ marginTop: 6 }}>
                      支持本软件备份 .json、tldraw .tldr、纯画布快照，以及下方浏览器迁移导出的多板合并 .json（可多选，自动作为新白板导入、不覆盖现有白板）。
                    </div>
                    <button type="button" className="dsh-btn" data-testid="dsh-migrate-browser" style={{ marginTop: 8, width: '100%' }} onClick={() => { void onOpenBrowserMigrate() }}>
                      旧 HTML 版的数据还在浏览器里？一键提取迁移
                    </button>
                  </>
                )}
                {(importStatus || importBusy) && <div className="dsh-backup-status" data-testid="dsh-import-status" style={{ marginTop: 8, whiteSpace: 'pre-wrap' }}>{importStatus}</div>}
              </div>

              {/* 第 2 节：外观主题（唯一主题选择器，与 tldraw 原生偏好主题同源同步） */}
              <div className="dsh-sec">
                <div className="dsh-sec-title">主题外观</div>
                <div className="dsh-seg" role="group" aria-label="主题外观">
                  {([
                    { id: 'light', label: '浅色', testId: 'dsh-theme-light' },
                    { id: 'dark', label: '深色', testId: 'dsh-theme-dark' },
                    { id: 'system', label: '跟随系统', testId: 'dsh-theme-system' },
                  ] as const).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={'dsh-seg-btn' + (colorSchemePref === item.id ? ' active' : '')}
                      data-testid={item.testId}
                      aria-pressed={colorSchemePref === item.id}
                      onClick={() => setColorSchemePref(editorRef.current, item.id)}
                    >{item.label}</button>
                  ))}
                </div>
                <div className="dsh-status-note">浅色 / 深色 / 跟随系统即时切换，所有弹窗与画布同步，并与三横杠 → 偏好设置 → 主题保持一致。</div>
              </div>

              {/* 第 3 节：数据备份（已去重：移除原先重复在此处的「橡皮加速扩大」开关，橡皮属性只留在橡皮工具面板） */}
              {typeof window !== 'undefined' && window.dshDesktop && (
                <div className="dsh-sec">
                  <div className="dsh-sec-title">自动备份与恢复</div>
                  <div className="dsh-backup-box">
                    <div className="dsh-backup-row">
                      <button type="button" className="dsh-btn dsh-backup-btn" data-testid="dsh-open-backups" onClick={() => window.dshDesktop?.openBackups()} title="打开自动备份文件夹">备份文件夹</button>
                      <button type="button" className="dsh-btn dsh-backup-btn" data-testid="dsh-restore-backup" onClick={() => { void restoreBackup('latest') }} title="用最近一次自动备份恢复当前白板">恢复最近</button>
                      <button type="button" className="dsh-btn dsh-backup-btn" data-testid="dsh-restore-prev-backup" onClick={() => { void restoreBackup('prev') }} title="恢复上一代自动备份（最近备份异常时备用）">上一份</button>
                    </div>
                    <div className="dsh-backup-status" data-testid="dsh-backup-status">自动备份{backupStatus ? ' · 上次 ' + backupStatus : ' 每 8 秒在画布变化时自动进行'}</div>
                  </div>
                </div>
              )}

              {/* 数据存放位置（默认便携在软件目录 data 文件夹，支持自定义更改并自动迁移） */}
              {typeof window !== 'undefined' && window.dshDesktop && dataLoc && (
                <div className="dsh-sec" data-testid="dsh-data-loc-sec">
                  <div className="dsh-sec-title">数据存放位置</div>
                  <div className="dsh-backup-box">
                    <div className="dsh-status-note" style={{ marginBottom: 6 }}>
                      白板的 IndexedDB 数据库、设置、自动备份（backups）与插件全部存放在此文件夹：
                    </div>
                    <div className="dsh-mono-path" data-testid="dsh-data-loc-path" style={{ fontFamily: 'var(--wb-mono)', fontSize: 12, wordBreak: 'break-all', padding: '7px 9px', borderRadius: 6, background: 'var(--wb-bg-subtle)', border: '1px solid var(--wb-border)', userSelect: 'text' }}>
                      {dataLoc.currentDir}
                    </div>
                    <div className="dsh-status-note" style={{ marginTop: 6 }}>
                      {dataLoc.isDefaultPortable ? '当前为软件目录便携模式（数据跟随软件文件夹，不占 C 盘）。' : dataLoc.currentDir === dataLoc.defaultDir ? '当前使用软件目录存放。' : dataLoc.isPackaged ? '当前为自定义数据目录。' : '当前为开发/指定目录模式。'}
                    </div>
                    <div className="dsh-backup-row" style={{ marginTop: 8 }}>
                      <button type="button" className="dsh-btn dsh-backup-btn" data-testid="dsh-change-data-dir" disabled={dataLocBusy} onClick={() => { void onChangeDataDir('__pick__') }}>更改目录…</button>
                      <button type="button" className="dsh-btn dsh-backup-btn" data-testid="dsh-open-data-dir" onClick={() => { const b = window.dshDesktop as unknown as { openDataDir?: () => Promise<unknown> } | undefined; b?.openDataDir?.() }}>打开数据文件夹</button>
                      {!dataLoc.isDefaultPortable && dataLoc.isPackaged && (
                        <button type="button" className="dsh-btn dsh-backup-btn" data-testid="dsh-reset-data-dir" disabled={dataLocBusy} onClick={() => { void onChangeDataDir('') }}>恢复默认（软件目录）</button>
                      )}
                    </div>
                    {dataLoc.migratedFrom && dataLoc.legacyStillExists && (
                      <div className="dsh-status-note" style={{ marginTop: 8 }}>
                        已自动从旧目录迁入数据（<span style={{ wordBreak: 'break-all' }}>{dataLoc.migratedFrom}</span>），旧目录原文件<strong>完整保留未删除</strong>。确认新位置一切正常后，可点「打开旧目录」手动清理以释放 C 盘空间。
                        <div style={{ marginTop: 6 }}>
                          <button type="button" className="dsh-btn dsh-backup-btn" data-testid="dsh-open-legacy-dir" onClick={() => { const b = window.dshDesktop as unknown as { openLegacyDataDir?: () => Promise<unknown> } | undefined; b?.openLegacyDataDir?.() }}>打开旧目录</button>
                        </div>
                      </div>
                    )}
                    {(dataLoc.fallbackReason || dataLocMsg) && (
                      <div className="dsh-backup-status" data-testid="dsh-data-loc-msg" style={{ marginTop: 8, whiteSpace: 'pre-wrap' }}>{dataLocMsg || dataLoc.fallbackReason}</div>
                    )}
                  </div>
                </div>
              )}

              {/* 第 4 节：AI 协作与手写识字 */}
              {typeof window !== 'undefined' && window.dshDesktop && typeof window.dshDesktop.saveAgentExport === 'function' && (
                <div className="dsh-sec">
                  <div className="dsh-sec-title">AI 协作与实时对话</div>
                  <div className="dsh-setting-row">
                    <div className="dsh-setting-info">
                      <span className="dsh-setting-title">允许本机 AI 协作</span>
                      <span className="dsh-setting-desc">开启后允许 DSH 的 Agent 读取画布、实时共画或在白板上与你手写对话；关闭立即断开本地通道并隐藏 AI 光标。</span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={agentEnabled}
                      aria-label="AI 协作开关"
                      className={'dsh-switch' + (agentEnabled ? ' on' : '')}
                      data-testid="dsh-agent-toggle"
                      onClick={toggleAgent}
                      title="AI 协作（默认关闭）"
                    />
                  </div>
                  <div className="dsh-backup-status" data-testid="dsh-agent-status">
                    {agentEnabled ? `已开启${agentStatus ? ' · 上次同步 ' + agentStatus : ''} · 可对 DSH 说「跟我一起用这个画板」` : 'AI 协作已关闭（不导出画布、不执行 AI 写入指令、实时端口未开启）'}
                  </div>

                  {localOcrInfo && (
                    <div className="dsh-card" style={{ marginTop: 10 }} data-testid="dsh-local-ocr-card">
                      <div className="dsh-setting-row" style={{ padding: 0 }}>
                        <div className="dsh-setting-info">
                          <span className="dsh-setting-title">
                            本地离线识字（可选组件）
                            {localOcrInfo.installed ? (
                              <span className="dsh-status-pill ok" style={{ marginLeft: 6 }}>已安装</span>
                            ) : (
                              <span className="dsh-status-pill" style={{ marginLeft: 6 }}>未安装 · 0 占包</span>
                            )}
                          </span>
                          <span className="dsh-setting-desc">
                            {localOcrInfo.installed
                              ? '中文手写文字在本机离线识别，不上传；推理空闲 3 分钟自动释放内存（约 21MB 磁盘）。'
                              : '不装进绿色包以保持轻巧；需要纯离线认字时点下方按钮下载（约 30MB 下载量，装到用户数据目录）。'}
                          </span>
                        </div>
                        {localOcrInfo.installed && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={localOcrInfo.enabled}
                            aria-label="启用本地离线识字"
                            className={'dsh-switch' + (localOcrInfo.enabled ? ' on' : '')}
                            data-testid="dsh-local-ocr-toggle"
                            onClick={() => { void onToggleLocalOcrEnabled(!localOcrInfo.enabled) }}
                          />
                        )}
                      </div>
                      {(localOcrInfo.downloading || (localOcrPct > 0 && !localOcrInfo.installed)) && (
                        <div className="dsh-progress" aria-hidden="true"><div className="dsh-progress-bar" style={{ width: `${Math.max(2, Math.min(100, localOcrPct))}%` }} /></div>
                      )}
                      {(localOcrMsg || localOcrInfo.downloading) && (
                        <div className="dsh-status-note" data-testid="dsh-local-ocr-progress">{localOcrMsg}</div>
                      )}
                      <div className="dsh-backup-row" style={{ marginTop: 8 }}>
                        <button
                          type="button"
                          className="dsh-btn dsh-btn-sm"
                          data-testid="dsh-local-ocr-download"
                          disabled={localOcrInfo.downloading}
                          onClick={() => { void onDownloadLocalOcr() }}
                        >{localOcrInfo.downloading ? '下载安装中…' : localOcrInfo.installed ? '重新下载安装' : '下载本地识字组件'}</button>
                        {localOcrInfo.installed && (
                          <button type="button" className="dsh-btn dsh-btn-sm dsh-btn-ghost" data-testid="dsh-local-ocr-remove" onClick={() => { void onRemoveLocalOcr() }}>卸载释放空间</button>
                        )}
                      </div>

                      <details className="dsh-details">
                        <summary>手写/涂鸦视觉接口设置（可选，用于连笔字或画图理解）</summary>
                        <div className="dsh-status-note" style={{ marginTop: 4 }}>
                          支持任意 OpenAI 兼容接口（填 Base URL 与模型名即可；不填时默认尝试本机已运行的模型引擎）。你本人的 Agent 不需要有视觉模型，文字由本地桥识别后直接给它。
                        </div>
                        <div className="dsh-setting-row" style={{ padding: '4px 0' }}>
                          <span className="dsh-setting-title">启用视觉接口识别</span>
                          <button type="button" role="switch" aria-checked={visEnabledInput} className={'dsh-switch' + (visEnabledInput ? ' on' : '')} data-testid="dsh-vision-enabled" onClick={() => setVisEnabledInput(!visEnabledInput)} />
                        </div>
                        <label className="dsh-form-row">
                          <span className="dsh-form-label">Base URL（如 https://api.example.com/v1 或本地地址）</span>
                          <input className="dsh-input" data-testid="dsh-vision-baseurl" value={visBaseUrlInput} onChange={(e) => setVisBaseUrlInput(e.target.value)} placeholder="留空 = 自动探测本机模型引擎" />
                        </label>
                        <label className="dsh-form-row">
                          <span className="dsh-form-label">模型名称</span>
                          <input className="dsh-input" data-testid="dsh-vision-model" value={visModelInput} onChange={(e) => setVisModelInput(e.target.value)} placeholder="默认自动选择" />
                        </label>
                        <label className="dsh-form-row">
                          <span className="dsh-form-label">API Key{localOcrInfo.config.hasApiKey ? `（已保存 ${localOcrInfo.config.apiKeyMasked}，留空不修改）` : ''}</span>
                          <input className="dsh-input" type="password" data-testid="dsh-vision-apikey" value={visApiKeyInput} onChange={(e) => setVisApiKeyInput(e.target.value)} placeholder={localOcrInfo.config.hasApiKey ? '留空保持原 Key 不变' : '接口需要密钥时填写'} />
                        </label>
                        <div className="dsh-backup-row" style={{ marginTop: 10 }}>
                          <button type="button" className="dsh-btn dsh-btn-primary dsh-btn-sm" data-testid="dsh-vision-save" onClick={() => { void onSavePerception() }}>保存识别设置</button>
                        </div>
                        {percepMsg && <div className="dsh-status-note">{percepMsg}</div>}
                      </details>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {helpOpen && (
        <div className="dsh-modal-mask dsh-help-mask" onMouseDown={() => setHelpOpen(false)}>
          <div className="dsh-modal dsh-help-sheet" data-testid="dsh-help" role="dialog" aria-modal="true" aria-label="使用帮助" onMouseDown={(e) => e.stopPropagation()}>
            <div className="dsh-modal-head">
              <span>使用帮助<span className="dsh-modal-sub">快捷键与功能入口一览</span></span>
              <button type="button" className="dsh-modal-close" data-testid="dsh-help-close" aria-label="关闭帮助" onClick={() => setHelpOpen(false)}>×</button>
            </div>
            <div className="dsh-modal-body">
              <div className="dsh-help-sec">画笔、平移与缩放</div>
              <table className="dsh-kbd-table">
                <tbody>
                  <tr><td>左键 / 数位笔下笔</td><td>绘制当前工具（画笔、图形、橡皮等）</td></tr>
                  <tr><td>滚轮</td><td>围绕光标位置平滑缩放画布</td></tr>
                  <tr><td>中键拖拽 或 空格 + 拖拽</td><td>平移画布视野</td></tr>
                  <tr><td>Ctrl + Z / Ctrl + Shift + Z</td><td>撤销 / 重做（AI 实时写入的笔迹不占你的撤销栈）</td></tr>
                  <tr><td>Delete · Ctrl + D · Esc</td><td>删除选中 · 复制 · 取消选择或关闭当前弹窗</td></tr>
                </tbody>
              </table>

              <div className="dsh-help-sec">数位笔（Windows Ink）与钢笔模式</div>
              <div className="dsh-help-item">靠近笔尖按键按住 = 临时画笔；靠后键按住 = 套索框选；两键同按 = 平移；笔尾键 = 橡皮。</div>
              <div className="dsh-help-item">也支持在驱动里映射 Ctrl+Alt+1（画笔）/ Ctrl+Alt+2（框选）。鼠标与笔混用时防误触自动切换，落笔中不会误重画。</div>

              <div className="dsh-help-sec">橡皮工具（设置只在橡皮面板这一处）</div>
              <div className="dsh-help-item">选中橡皮工具后，右上角出现「橡皮选项」面板：局部擦除（只擦圆环划过的墨迹，新写的字不被老擦痕误擦）、整笔擦除（整块删除）、四档大小圆点、快速滑动放大开关。橡皮的所有开关只在这一处设置，其它面板不再重复。</div>

              <div className="dsh-help-sec">入口与主题外观</div>
              <div className="dsh-help-item">左上角三横杠菜单包含：白板与备份、插件管理、命令面板（Ctrl+K）、专注模式、背景样式、墨迹引擎、多人协同、帮助，以及 tldraw 原生编辑与偏好项。</div>
              <div className="dsh-help-item">左上胶囊按钮：背景点阵 / 网格 / 素白循环切换、专注模式（Ctrl+Shift+F 或右上角按钮退出）、实时帧率显示。切换背景与专注状态在菜单、胶囊和原生偏好中保持同步。</div>
              <div className="dsh-help-item">左上白色气泡栏的页面按钮（当前页名 + ▾）：切换、新建、重命名、删除当前白板内的页面；Ctrl+K 命令面板也可搜索「新建页面 / 下一页 / 上一页」。单页白板不会多出杂项，多页是可选的。</div>
              <div className="dsh-help-item">主题外观：打开「白板与备份…」里的「主题外观」可选 浅色 / 深色 / 跟随系统，所有弹窗与画布同步变色。</div>

              <div className="dsh-help-sec">白板列表、备份与数据安全</div>
              <div className="dsh-help-item">「白板与备份…」可新建、切换、重命名、删除白板（删除会连同该板的备份一起清理）。自动备份每 8 秒在画布变化时写入，保留最新三代（最新 / 上一代 / 上上一代）并带空快照保护，可一键恢复上一代。图片素材二进制保存在本地 IndexedDB，不含在 JSON 备份内。</div>

              <div className="dsh-help-sec">多人协同（双人异地 P2P 共画）</div>
              <div className="dsh-help-item">三横杠 →「多人协同…」：房主点「创建邀请码」发给朋友 → 朋友粘贴后生成「应答码」发回 → 房主粘贴应答码即连上。双方笔迹、便签、擦除实时同步，各自 Ctrl+Z 只撤自己的操作。朋友加入时自动新建一块独立「协同」板，绝不覆盖朋友原有的白板；结束后画面自动保存在本地，也可另存副本。</div>

              <div className="dsh-help-sec">AI 实时共画与「跟我一起用这个画板」</div>
              <div className="dsh-help-item">在「白板与备份…」打开「允许本机 AI 协作」后，对 DSH 里的 Agent 说一句「跟我一起用这个画板」，它就会在你的白板上显示紫色 AI 光标，直接读你写的字并逐字写出回答：你在白板上写字跟它聊天，写完停手约 1~2 秒它就会看过来回答；它回答时你直接落笔即可打断插话。</div>
              <div className="dsh-help-item">AI 也会流式实时共画（MCP whiteboard_canvas 的 live_draw 动作），与你同时落笔互不抢笔。关闭「AI 协作」开关后，实时本机端口立即关闭、AI 光标立即消失。你本人 Agent 的模型不需要支持视觉：手写识别在本地桥内完成；想认潦草连笔字或看懂涂鸦，可在设置里配一个视觉接口，或按需下载「本地离线识字」可选组件（纯离线识别中文文字，绿色包默认不带它、零膨胀）。</div>

              <div className="dsh-help-sec">命令面板、插件与自制模板</div>
              <div className="dsh-help-item">Ctrl+K 打开命令面板搜索核心命令、专注模式与插件命令。三横杠 →「插件管理…」可查看内置与本地插件、启停或重载；用户自制模板通过插件接口注册后在命令面板调用（写法见 docs/插件开发.md）。</div>
            </div>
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
