// 离线白板 · 测试公共 CDP helper（纯 ESM，Node 24+ 原生 fetch / WebSocket，零第三方依赖）
//
// 铁律（写进 helper，测试脚本无法绕过）：
//   1) connect() 后立即 Page.bringToFront + Emulation.setFocusEmulationEnabled
//   2) 所有 CDP send 带超时 reject（默认 15s），绝不让脚本无限挂起
//   3) 进程被 SIGINT/SIGTERM/未捕获异常/进程退出时，自动向 Chromium 补发 pen 与 mouse 两次
//      `mouseReleased`（坐标 600,400），避免测试中途被杀后 Chromium 一直记着按下未松开，
//      污染后续所有鼠标/数位笔测试。测试每次拖动完也应主动调用 ctx.releasePointer()。
//   4) withTempBoard(ctx, fn) 只在【临时新建白板】里跑用例；结束时切回原白板、恢复 localStorage、
//      删除临时白板的 IndexedDB，并校验用户白板列表与进入前完全一致。绝不触碰用户原白板形状。
//
// 说明（供主代理运行时排错）：
//   - ctx.send(method, params, callTimeoutMs=15000)  resolve 的是 CDP 的 `result` 字段
//     （所以 `const r = await send('Page.captureScreenshot', ...)` 后取 `r.data`）。
//     协议级 error / 超时都会 reject（Error 消息以 `CDP 错误` / `CDP 超时` 开头）。
//   - ctx.ev(expr, opts?) 第二参数支持布尔（旧写法 = awaitPromise）或对象
//     `{ awaitPromise?, returnByValue?=true, timeoutMs? }`；页面异常时打印 `PAGE EXC:` 并返回 undefined。
//   - ctx.mouse(type, x, y, opts?)  opts: `{ buttons?=0, pen?=false, force?, button?, clickCount?, pointerType? }`；
//     也兼容旧写法第 4 参数直接传 buttons 数字。mouseMoved 默认 button 'none'（按住时 'left'）、clickCount 0；
//     pen 且按住时默认 force 0.55。
//   - ctx.screenshot(clip?) 返回 PNG Buffer（clip 必填 width/height，自动补 scale:1）。
//   - ctx.onEvent(method, handler) 订阅 CDP 事件（如 'Page.screencastFrame'），helper 会自动回
//     `Page.screencastFrameAck`；返回取消订阅函数。
//   - ctx.key(key, opts?) 派发 keyDown+keyUp；另有 keyDown / keyUp。
//   - ctx.close() 先 releasePointer 再关闭 WebSocket 并移除进程监听。
import { setTimeout as delay } from 'node:timers/promises'

/** localStorage 中会被测试改动、需要在退出时精确复原的键（除 dsh-boards-v1 外） */
export const TRACKED_LS_KEYS = [
  'dsh-render-mode-v1',
  'dsh-eraser-mode-v1',
  'dsh-eraser-size-v1',
  'dsh-eraser-speed-v1',
  'dsh-bg-mode-v1',
]

const RELEASE_X = 600
const RELEASE_Y = 400

const releaseParams = (pointerType) => ({
  type: 'mouseReleased',
  x: RELEASE_X,
  y: RELEASE_Y,
  button: 'left',
  buttons: 0,
  clickCount: 1,
  pointerType,
})

const KEY_CODES = {
  Escape: 'Escape', Enter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', Tab: 'Tab',
  ' ': 'Space', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Shift: 'ShiftLeft', Control: 'ControlLeft',
  Alt: 'AltLeft', Meta: 'MetaLeft',
}

function inferCode(key) {
  if (KEY_CODES[key]) return KEY_CODES[key]
  if (typeof key === 'string' && key.length === 1) {
    const c = key.toUpperCase()
    if (c >= 'A' && c <= 'Z') return 'Key' + c
    if (c >= '0' && c <= '9') return 'Digit' + c
  }
  return key
}

/**
 * 连接运行中的离线白板调试页面。
 * @param {{ port?: number, timeoutMs?: number }} [options]
 */
export async function connect({ port = Number(process.env.WB_DEBUG_PORT || 9223), timeoutMs = 15000 } = {}) {
  const sleep = (ms) => delay(ms)
  let page = null
  let lastErr = null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      page = list.find((t) => t && t.type === 'page' && typeof t.url === 'string' && t.url.includes('index.html'))
        // 兜底：个别打包版本页面 URL 可能不含 index.html（例如以 file:// 指向软件目录）
        || list.find((t) => t && t.type === 'page' && typeof t.url === 'string' && t.url.includes('离线白板'))
      if (page && page.webSocketDebuggerUrl) break
      page = null
    } catch (err) { lastErr = err }
    await sleep(250)
  }
  if (!page) {
    throw new Error(`无法连接离线白板 CDP：端口 ${port} 上未找到白板页面（请确认软件以 --remote-debugging-port=${port} 启动）${lastErr ? ' · ' + lastErr.message : ''}`)
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`CDP WebSocket 连接超时（${timeoutMs}ms）`)), timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(t); resolve() }, { once: true })
    ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error('CDP WebSocket 连接失败: ' + (e?.message || 'error'))) }, { once: true })
  })

  let seq = 0
  const pend = new Map()
  const listeners = new Map()

  const send = (method, params = {}, callTimeoutMs = 15000) => new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) { reject(new Error(`CDP 连接已关闭，无法发送 ${method}`)); return }
    const id = ++seq
    const timer = setTimeout(() => {
      pend.delete(id)
      reject(new Error(`CDP 超时 ${callTimeoutMs}ms: ${method}`))
    }, callTimeoutMs)
    pend.set(id, { resolve, reject, timer, method })
    try {
      ws.send(JSON.stringify({ id, method, params }))
    } catch (err) {
      clearTimeout(timer)
      pend.delete(id)
      reject(err)
    }
  })

  ws.addEventListener('message', (e) => {
    let m
    try { m = JSON.parse(e.data) } catch { return }
    if (m.id != null && pend.has(m.id)) {
      const p = pend.get(m.id)
      pend.delete(m.id)
      clearTimeout(p.timer)
      if (m.error) p.reject(new Error(`CDP 错误 ${p.method}: ${m.error.message || JSON.stringify(m.error)}`))
      else p.resolve(m.result)
      return
    }
    if (m.method) {
      if (m.method === 'Page.screencastFrame' && m.params && m.params.sessionId != null && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ id: ++seq, method: 'Page.screencastFrameAck', params: { sessionId: m.params.sessionId } })) } catch {}
      }
      const hs = listeners.get(m.method)
      if (hs) for (const h of Array.from(hs)) { try { h(m.params) } catch (err) { console.warn(`[cdp] 事件处理异常 ${m.method}:`, err?.message || err) } }
    }
  })

  ws.addEventListener('close', () => {
    for (const p of pend.values()) { clearTimeout(p.timer); p.reject(new Error(`CDP 连接已关闭（${p.method}）`)) }
    pend.clear()
  })

  async function ev(expression, opts = {}) {
    if (typeof opts === 'boolean') opts = { awaitPromise: opts }
    const { timeoutMs: callTimeoutMs = 15000 } = opts || {}
    // 用全局间接 eval 按语句块语义执行（兼容多语句分号、末尾分号、const 声明），并在页面内一次执行完成归一序列化
    const strLit = JSON.stringify(String(expression))
    const packFn = 'function __dshPack(v){ if (v === undefined || v === null) return v; const t = typeof v; if (t === "number" || t === "string" || t === "boolean") return v; if (t === "object") { try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) } } return String(v) }'
    const wrapped = `${packFn};(async () => { try { const __r = await (0, eval)(${strLit}); return __dshPack(__r) } catch (e) { return { __dshEvError: String(e && e.stack || e) } } })()`
    try {
      const r = await send('Runtime.evaluate', { expression: wrapped, returnByValue: true, awaitPromise: true }, callTimeoutMs)
      if (r && r.exceptionDetails) {
        const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'unknown'
        console.error('PAGE EXC:', String(desc).slice(0, 300))
        return undefined
      }
      const val = r?.result?.value
      if (val && typeof val === 'object' && typeof val.__dshEvError === 'string') {
        console.error('PAGE EXC:', val.__dshEvError.slice(0, 300))
        return undefined
      }
      return val
    } catch (err) {
      console.error('PAGE EVAL FAIL:', String(err?.message || err).slice(0, 300))
      return undefined
    }
  }

  async function releasePointer() {
    if (!ws || ws.readyState !== 1) return
    const one = (pointerType) => new Promise((resolve) => {
      // 直接走 send，避免与其它并发 send 抢 id；超时/错误一律吞掉（清理路径不抛）
      send('Input.dispatchMouseEvent', releaseParams(pointerType), 1500).then(() => resolve(), () => resolve())
    })
    await Promise.all([one('pen'), one('mouse')])
  }

  async function mouse(type, x, y, opts = {}) {
    if (typeof opts === 'number') opts = { buttons: opts }
    const { buttons = 0, pen = false, force, pointerType } = opts
    const button = opts.button ?? (type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left')
    const params = {
      type, x, y, button, buttons,
      clickCount: opts.clickCount ?? (type === 'mouseMoved' ? 0 : 1),
      pointerType: pointerType ?? (pen ? 'pen' : 'mouse'),
    }
    const f = force ?? (pen && buttons ? 0.55 : undefined)
    if (f !== undefined) params.force = f
    await send('Input.dispatchMouseEvent', params)
  }

  async function keyDown(key, opts = {}) {
    const code = opts.code || inferCode(key)
    const params = { type: opts.type || 'keyDown', key, code }
    if (opts.modifiers != null) params.modifiers = opts.modifiers // 1 Alt, 2 Ctrl, 4 Meta, 8 Shift
    if (opts.text != null) params.text = opts.text
    await send('Input.dispatchKeyEvent', params)
  }
  async function keyUp(key, opts = {}) {
    const code = opts.code || inferCode(key)
    const params = { type: 'keyUp', key, code }
    if (opts.modifiers != null) params.modifiers = opts.modifiers
    await send('Input.dispatchKeyEvent', params)
  }
  async function key(keyName, opts = {}) {
    await keyDown(keyName, opts)
    await keyUp(keyName, opts)
  }

  async function screenshot(clip) {
    const params = { format: 'png', fromSurface: true }
    if (clip) params.clip = { scale: 1, ...clip }
    const r = await send('Page.captureScreenshot', params)
    return Buffer.from(r.data, 'base64')
  }

  function onEvent(method, handler) {
    if (!listeners.has(method)) listeners.set(method, new Set())
    listeners.get(method).add(handler)
    return () => { listeners.get(method)?.delete(handler) }
  }

  // ---- 进程退出保护：先释放指针再退出 ----
  let exiting = false
  function terminate(code) {
    if (exiting) return
    exiting = true
    const finish = () => process.exit(code)
    const hard = setTimeout(finish, 400)
    releasePointer().catch(() => {}).finally(() => { clearTimeout(hard); finish() })
  }
  const onSigint = () => terminate(130)
  const onSigterm = () => terminate(143)
  const onFatal = (err) => { console.error('未捕获异常，先释放指针再退出:', err); terminate(1) }
  const onExit = () => {
    // 最后防线（同步）：尽力把两次 mouseReleased 写进 socket buffer
    try {
      if (ws && ws.readyState === 1) {
        for (const pt of ['pen', 'mouse']) {
          ws.send(JSON.stringify({ id: ++seq, method: 'Input.dispatchMouseEvent', params: releaseParams(pt) }))
        }
      }
    } catch {}
  }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  process.on('uncaughtException', onFatal)
  process.on('unhandledRejection', onFatal)
  process.on('exit', onExit)

  let closed = false
  async function close() {
    if (closed) return
    closed = true
    try { await releasePointer() } catch {}
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    process.off('uncaughtException', onFatal)
    process.off('unhandledRejection', onFatal)
    process.off('exit', onExit)
    try { ws.close() } catch {}
  }

  // 连接后立即置前 + 焦点仿真（CDP 事件在后台窗口里可能被 Chromium 节流/忽略）
  try { await send('Page.bringToFront') } catch (err) { console.warn('[cdp] Page.bringToFront 失败:', err.message) }
  try { await send('Emulation.setFocusEmulationEnabled', { enabled: true }) } catch {}
  try { await send('Runtime.enable', {}, 5000) } catch {}

  const ctx = {
    port, page, ws, send, ev, sleep, mouse, key, keyDown, keyUp, screenshot, onEvent,
    releasePointer, close, terminate,
    withTempBoard: (fn) => withTempBoard(ctx, fn),
  }
  return ctx
}

/** 在测试临时白板中隐藏点阵/网格背景，避免像素判定被背景干扰（只改临时 DOM，不写持久数据） */
export async function preparePixelEnvironment(ctx) {
  const { ev } = ctx
  await ev(`(() => {
    try {
      let st = document.getElementById('wb-test-plain-bg')
      if (!st) {
        st = document.createElement('style'); st.id = 'wb-test-plain-bg'
        st.textContent = '.dsh-dots, .tl-grid { display: none !important; }'
        document.head.appendChild(st)
      }
      window.__editor?.updateInstanceState?.({ isGridMode: false })
    } catch {}
    return 'ok'
  })()`)
}

/**
 * 在临时新建的白板里执行 fn，结束后完整清理并校验用户白板列表恢复。
 * fn 参数：{ tempBoardId, origBoardId, origBoards, origList, origMode, origShapes, ctx }
 */
export async function withTempBoard(ctx, fn) {
  const { ev, sleep, releasePointer } = ctx
  try { await ctx.send('Page.bringToFront') } catch {}
  await releasePointer()
  await sleep(120)

  // ---- 1) 进入前快照 ----
  const snapRaw = await ev(`JSON.stringify((() => {
    const keys = ${JSON.stringify(TRACKED_LS_KEYS)}
    const out = { boards: localStorage.getItem('dsh-boards-v1'), ls: {} }
    for (const k of keys) out.ls[k] = localStorage.getItem(k)
    try { out.boardId = window.dshPlugins?.getContext?.().board?.id ?? null } catch { out.boardId = null }
    try { out.boardName = window.dshPlugins?.getContext?.().board?.name ?? null } catch { out.boardName = null }
    let shapes = -1
    try { shapes = window.__editor ? window.__editor.getCurrentPageShapes().length : -1 } catch {}
    out.shapes = shapes
    let mode = null
    try { mode = typeof window.__getRenderMode === 'function' ? window.__getRenderMode() : null } catch {}
    out.mode = mode || localStorage.getItem('dsh-render-mode-v1') || 'canvas'
    return out
  })())`)
  if (!snapRaw) throw new Error('withTempBoard: 无法读取页面初始快照（页面未就绪？）')
  const snap = JSON.parse(snapRaw)
  const origBoards = snap.boards
  const origList = origBoards ? JSON.parse(origBoards) : []
  const origBoardId = snap.boardId
  const origMode = snap.mode
  const origShapes = snap.shapes

  // ---- 2) 通过真实 UI 新建临时白板 ----
  await ev(`window.__wbPrevEditorForTest = window.__editor, 'ok'`)
  await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'boards' })), 'ok'`)
  await sleep(250)
  const clicked = await ev(`(() => { const b = document.querySelector('[data-testid="dsh-new-board"]'); if (!b) return 'MISSING'; b.click(); return 'ok' })()`)
  if (clicked !== 'ok') throw new Error('withTempBoard: 找不到「新建白板」按钮 [data-testid="dsh-new-board"]，已中止（未改动任何白板）')

  let tempBoardId = null
  let tempBoardName = null
  const t0 = Date.now()
  while (Date.now() - t0 < 8000) {
    await sleep(150)
    const raw = await ev(`localStorage.getItem('dsh-boards-v1')`)
    if (!raw) continue
    try {
      const list = JSON.parse(raw)
      const found = list.find((b) => b && !origList.some((o) => o.id === b.id))
      if (found) { tempBoardId = found.id; tempBoardName = found.name; break }
    } catch {}
  }
  if (!tempBoardId) throw new Error('withTempBoard: 新白板 id 未出现在 dsh-boards-v1 中，已中止')

  // 等新 editor 实例挂载并就绪（Tldraw key={currentId} 会重建 editor）
  let editorReady = false
  const t1 = Date.now()
  while (Date.now() - t1 < 10000) {
    const ready = await ev(`(() => { const e = window.__editor; return !!(e && e !== window.__wbPrevEditorForTest && typeof e.getCurrentPageShapes === 'function' && Array.isArray(e.getCurrentPageShapes())) })()`)
    if (ready) { editorReady = true; break }
    await sleep(150)
  }
  await sleep(1800)
  if (!editorReady) {
    // 即使没检测到换实例也继续（可能实现保留了 editor），只是记录警告
    console.warn('[withTempBoard] 警告：未检测到新的 window.__editor 实例，仍继续在临时板执行')
  }
  await ev(`window.__wbTempEditorForTest = window.__editor, 'ok'`)
  try { await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`) } catch {}
  await sleep(150)

  const ctxInfo = {
    tempBoardId,
    tempBoardName,
    origBoardId,
    origBoards,
    origList,
    origMode,
    origShapes,
    ctx,
  }

  // ---- 3) 执行用例 ----
  let fnErr = null
  let result
  try {
    result = await fn(ctxInfo)
  } catch (err) {
    fnErr = err
    throw err
  } finally {
    // ---- 4) 清理（无论成功失败） ----
    const problems = []
    try {
      await releasePointer()
      await ev(`(() => { try { window.__editor?.setCurrentTool?.('select') } catch {} return 'ok' })()`)
      await sleep(120)
      await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
      await sleep(120)

      // 切回原白板
      let switched = 'ok'
      if (origBoardId) {
        switched = await ev(`(() => { try { const c = window.dshPlugins?.getContext?.(); if (!c || typeof c.switchBoard !== 'function') return 'no-ctx'; c.switchBoard(${JSON.stringify(origBoardId)}); return 'ok' } catch (e) { return 'err:' + String(e) } })()`)
        const t2 = Date.now()
        let back = false
        while (Date.now() - t2 < 10000) {
          back = await ev(`(() => { const e = window.__editor; return !!(e && e !== window.__wbTempEditorForTest && typeof e.getCurrentPageShapes === 'function') })()`)
          if (back) break
          await sleep(150)
        }
        await sleep(900)
        if (!back) problems.push('切回原白板后未检测到新 editor 实例')
      } else {
        problems.push('读取原白板 id 失败（window.dshPlugins.getContext().board.id 为空）')
      }

      // 恢复渲染模式：优先走运行时接口，再精确写回所有 tracked localStorage 键
      await ev(`(() => { try { if (typeof window.__setRenderMode === 'function') window.__setRenderMode(${JSON.stringify(origMode)}) } catch {} return 'ok' })()`)
      await sleep(120)
      await ev(`(() => { const restore = ${JSON.stringify(snap.ls)}; for (const k of Object.keys(restore)) { const v = restore[k]; try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v) } catch {} } return 'ok' })()`)

      // 清理临时白板：优先走 UI 删除（保持 React 状态一致），失败则兜底直接写回 localStorage 并删 IndexedDB
      let uiDeleted = false
      if (switched === 'ok') {
        await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'boards' })), 'ok'`)
        await sleep(260)
        const delRes = await ev(`(() => {
          const rows = [...document.querySelectorAll('.dsh-board-item')]
          const last = rows[rows.length - 1]
          if (!last) return 'NO_ROWS'
          const name = last.querySelector('.dsh-board-name')?.textContent ?? ''
          if (name !== ${JSON.stringify(tempBoardName || '')}) return 'NAME_MISMATCH:' + name
          const btn = last.querySelector('[data-testid="dsh-del-board"]')
          if (!btn) return 'NO_BUTTON'
          const prev = window.confirm
          window.confirm = () => true
          try { btn.click(); return 'ok' } catch (e) { return 'err:' + String(e) } finally { window.confirm = prev }
        })()`)
        await sleep(500)
        await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
        await sleep(150)
        uiDeleted = delRes === 'ok'
        if (!uiDeleted) console.warn('[withTempBoard] UI 删除临时白板未成功（' + delRes + '），改走 localStorage 写回 + IndexedDB 清理')
        else await ev(`(() => { try { window.dshPlugins?.getContext?.().switchBoard?.(${JSON.stringify(origBoardId)}) } catch {} return 'ok' })()`)
      }

      // IndexedDB 清理 + 兜底写回白板列表（要求与进入前完全一致）
      const cleanupInfo = await ev(`(async () => {
        const orig = ${JSON.stringify(origBoards)}
        try {
          if (orig === null) localStorage.removeItem('dsh-boards-v1')
          else localStorage.setItem('dsh-boards-v1', orig)
        } catch {}
        const tempId = ${JSON.stringify(tempBoardId)}
        const names = new Set([
          'TLDRAW_DOCUMENT_v2offline-whiteboard-' + tempId,
          'TLDRAW_DOCUMENT_offline-whiteboard-' + tempId,
        ])
        try {
          try { if (window.dshDesktop && window.dshDesktop.deleteBoardBackups) await window.dshDesktop.deleteBoardBackups(tempId) } catch {}
          if (typeof indexedDB.databases === 'function') {
            const list = await indexedDB.databases()
            for (const d of list) {
              if (d && d.name && d.name.includes(tempId) && d.name.includes('TLDRAW_DOCUMENT')) names.add(d.name)
            }
          }
        } catch {}
        const deleted = []
        for (const n of names) {
          const ok = await new Promise((resolve) => {
            let done = false
            const fin = (v) => { if (!done) { done = true; resolve(v) } }
            try {
              const req = indexedDB.deleteDatabase(n)
              req.onsuccess = () => fin(true)
              req.onerror = () => fin(false)
              req.onblocked = () => fin('blocked')
              setTimeout(() => fin('timeout'), 1500)
            } catch { fin(false) }
          })
          deleted.push(n + ':' + ok)
        }
        return JSON.stringify({ deleted, boardsNow: localStorage.getItem('dsh-boards-v1') })
      })()`, { awaitPromise: true, timeoutMs: 12000 })

      let boardsNow = null
      let deletedInfo = ''
      try { const ci = JSON.parse(cleanupInfo); boardsNow = ci.boardsNow; deletedInfo = ci.deleted.join(', ') } catch {}
      if (boardsNow !== origBoards) {
        // 强制写回最后一次，并记录问题
        await ev(`(() => { const orig = ${JSON.stringify(origBoards)}; if (orig === null) localStorage.removeItem('dsh-boards-v1'); else localStorage.setItem('dsh-boards-v1', orig); return 'ok' })()`)
        boardsNow = await ev(`localStorage.getItem('dsh-boards-v1')`)
        if (boardsNow !== origBoards) problems.push('dsh-boards-v1 未能恢复为进入前的值')
      }

      // 原白板形状数核对（只读、仅提示）
      try {
        if (origShapes >= 0) {
          await sleep(200)
          const shapesAfter = await ev(`(() => { try { return window.__editor.getCurrentPageShapes().length } catch { return -2 } })()`)
          if (shapesAfter !== origShapes) console.warn(`[withTempBoard] ⚠ 原白板形状数变化: 进入前=${origShapes} 结束后=${shapesAfter}（请确认原板未被测试触碰）`)
          else console.log(`[withTempBoard] 原白板形状数未变: ${shapesAfter}`)
        }
      } catch {}

      console.log(`[withTempBoard] 清理完成: 临时板=${tempBoardId} (uiDeleted=${uiDeleted}, db=${deletedInfo || 'n/a'}), 白板列表与进入前一致=${boardsNow === origBoards}`)
    } catch (err) {
      problems.push('清理路径异常: ' + String(err?.message || err))
      console.error('[withTempBoard] 清理异常:', err)
      try {
        await ev(`(() => { const orig = ${JSON.stringify(origBoards)}; try { if (orig === null) localStorage.removeItem('dsh-boards-v1'); else localStorage.setItem('dsh-boards-v1', orig) } catch {} return 'ok' })()`)
        await ev(`(() => { try { window.dshPlugins?.getContext?.().switchBoard?.(${JSON.stringify(origBoardId)}) } catch {} return 'ok' })()`)
      } catch {}
    }
    if (problems.length) {
      if (fnErr) console.error('[withTempBoard] 清理告警（用例本身已抛错）:', problems.join('；'))
      else throw new Error('[withTempBoard] 清理未完全成功: ' + problems.join('；'))
    }
  }
  return result
}
