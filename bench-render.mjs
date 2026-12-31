// Canvas 墨迹渲染层 benchmark (v1.3.0)
// 对比 SVG 模式 vs Canvas 模式:
//  - 800 条临时笔迹(其中 240 条带 1~2 个局部遮罩)连续平移/缩放 2.5s 的 rAF fps
//  - 模拟书写(持续更新一条长笔迹,每帧追加点)
//  - 局部擦除拖动(每帧更新 mask meta)
//  - Canvas 单帧渲染耗时 / dirty 重绘次数 / 缓存命中
// 用法: 软件需带 --remote-debugging-port=9223 启动; node bench-render.mjs
// 所有测试形状建在空白区,结束后删除并还原相机/工具/设置/历史。
import { writeFileSync } from 'node:fs'

const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
if (!page) { console.log('未找到白板页面'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let id = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id != null && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
})
const cdp = (method, params = {}) => new Promise((resolve) => {
  const i = ++id
  pending.set(i, (m) => resolve(m.result || {}))
  ws.send(JSON.stringify({ id: i, method, params }))
})
const ev = (expression, awaitPromise = false) => new Promise((resolve) => {
  const i = ++id
  pending.set(i, (m) => resolve(m.result?.exceptionDetails
    ? 'EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 600)
    : m.result?.result?.value))
  ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise } }))
})
const evJson = async (expression, awaitPromise = false) => {
  const r = await ev(expression, awaitPromise)
  if (typeof r === 'string' && r.startsWith('EXC:')) throw new Error(r)
  return JSON.parse(r)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

await cdp('Page.bringToFront')
await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
await sleep(300)

const baseline = await evJson(`(() => {
  const e = window.__editor; const b = e.getCurrentPageBounds()
  return JSON.stringify({
    camera: e.getCamera(),
    count: e.getCurrentPageShapes().length,
    tool: e.getCurrentToolId(),
    inkEnabled: localStorage.getItem('dsh-ink-canvas-v1'),
    hasMount: typeof window.__inkCanvasStats === 'function',
    target: { x: b.maxX + 2200, y: b.maxY + 2200 },
  })
})()`)
console.log('基线:', JSON.stringify({ ...baseline, target: undefined }))
if (!baseline.hasMount) {
  console.error('mountInkCanvas 未挂载 (window.__inkCanvasStats 不存在),中止')
  ws.close(); process.exit(1)
}

const SHAPES = 800
const MASKED = 240
const created = await evJson(`(() => {
  const e = window.__editor
  const tx = ${baseline.target.x}, ty = ${baseline.target.y}
  e.clearHistory()
  e.setCamera({ x: 0, y: 0, z: 1 }, { force: true, animation: { duration: 0 } })
  e.centerOnPoint({ x: tx, y: ty }, { force: true, animation: { duration: 0 } })
  const before = new Set(e.getCurrentPageShapes().map(s => s.id))
  const shapes = []
  for (let i = 0; i < ${SHAPES}; i++) {
    const r = Math.floor(i / 40), c = i % 40
    const pts = []
    const len = 20 + (i % 8)
    for (let k = 0; k < len; k++) {
      pts.push({ x: k * 5, y: 18 + Math.sin(k / 2.5 + i) * 14 + (k % 3), z: 0.5 })
    }
    const masked = i < ${MASKED}
    shapes.push({
      type: 'draw',
      x: tx - 1400 + c * 72,
      y: ty - 700 + r * 68,
      props: {
        color: ['black', 'blue', 'red', 'green'][i % 4],
        size: ['s', 'm', 'l'][i % 3],
        dash: i % 5 === 0 ? 'solid' : 'draw',
        isPen: i % 3 === 0,
        isComplete: true,
        isClosed: false,
        scale: 1,
        fill: 'none',
        segments: [{ type: 'free', points: pts }],
      },
      meta: masked ? { dshMasks: i % 3 === 0
        ? [{ w: 22, pts: [25, -8, 40, 45] }, { w: 18, pts: [62, 2, 70, 42] }]
        : [{ w: 20, pts: [30, -8, 48, 46] }] } : {},
    })
  }
  e.createShapes(shapes)
  const ids = e.getCurrentPageShapes().map(s => s.id).filter(i => !before.has(i))
  return JSON.stringify({ ids, count: ids.length, masked: shapes.filter(s => s.meta?.dshMasks?.length).length })
})()`)
console.log('创建测试笔迹:', created.count, '带遮罩:', created.masked)

// 通用 rAF 采样器:每帧按 kind 驱动,记录帧间隔(ms)
const measureFn = `(kind, arg, durationMs) => new Promise((resolve) => {
  const e = window.__editor
  const cam0 = e.getCamera()
  const t0 = performance.now()
  let last = t0
  const gaps = []
  function tick(t) {
    gaps.push(t - last); last = t
    const dt = t - t0
    if (kind === 'pan') {
      e.setCamera({ x: cam0.x + Math.sin(dt / 320) * 160, y: cam0.y + Math.cos(dt / 410) * 60, z: cam0.z }, { immediate: true })
    } else if (kind === 'zoom') {
      e.setCamera({ x: cam0.x, y: cam0.y, z: cam0.z * (1 + 0.14 * Math.sin(dt / 300)) }, { immediate: true })
    } else if (kind === 'write') {
      const sh = e.getShape(arg); if (sh) {
        const pts = sh.props.segments[0].points
        const n = pts.length
        const x = (n * 7) % 600, y = 50 + Math.sin(n / 5) * 90
        pts.push({ x, y, z: 0.5 }, { x: x + 3, y: y + 2, z: 0.5 })
        e.updateShape({ id: arg, type: 'draw', props: { ...sh.props, segments: [{ type: 'free', points: pts }] } })
      }
    } else if (kind === 'erase') {
      const sh = e.getShape(arg); if (sh) {
        const old = (sh.meta && sh.meta.dshMasks) || []
        const pts = old.length ? old[0].pts.slice() : [0, 0]
        pts.push(10 + dt * 0.02, 20 + Math.sin(dt / 80) * 25)
        e.updateShape({ id: arg, type: 'draw', meta: { ...(sh.meta || {}), dshMasks: [{ w: 24, pts }] } })
      }
    }
    if (dt < durationMs) requestAnimationFrame(tick)
    else {
      e.setCamera(cam0, { immediate: true })
      gaps.shift()
      gaps.sort((a, b) => a - b)
      const sum = gaps.reduce((s, v) => s + v, 0)
      resolve(JSON.stringify({
        frames: gaps.length,
        fps: +(1000 * gaps.length / sum).toFixed(1),
        avgMs: +(sum / gaps.length).toFixed(2),
        p95Ms: +gaps[Math.floor(gaps.length * 0.95)].toFixed(2),
        maxMs: +gaps[gaps.length - 1].toFixed(2),
      }))
    }
  }
  requestAnimationFrame(tick)
})`

const results = {}
try {
  await sleep(700)
  for (const mode of ['svg', 'canvas']) {
    await ev(`(window.__inkCanvasSetEnabled ? window.__inkCanvasSetEnabled(${mode === 'canvas'}) : (localStorage.setItem('dsh-ink-canvas-v1', '${mode === 'canvas' ? '1' : '0'}'), window.dispatchEvent(new Event('dsh-ink-canvas-change')))), 'ok'`)
    await sleep(700)
    const r = {}
    await cdp('Page.bringToFront')
    if (mode === 'canvas') await ev(`window.__inkCanvasResetStats && window.__inkCanvasResetStats(), 'ok'`)
    r.pan = await evJson(`(${measureFn})('pan', null, 2500)`, true)
    await sleep(200)
    if (mode === 'canvas') await ev(`window.__inkCanvasResetStats && window.__inkCanvasResetStats(), 'ok'`)
    r.zoom = await evJson(`(${measureFn})('zoom', null, 2500)`, true)
    await sleep(200)
    if (mode === 'canvas') await ev(`window.__inkCanvasResetStats && window.__inkCanvasResetStats(), 'ok'`)
    // 模拟书写:持续更新一条长笔迹(每帧追加 2 个采样点,模拟跟手书写)
    const writeSetup = await evJson(`(() => {
      const e = window.__editor
      const before = new Set(e.getCurrentPageShapes().map(x => x.id))
      e.createShapes([{ type: 'draw', x: ${baseline.target.x} - 100, y: ${baseline.target.y} - 100, props: { color: 'black', size: 'm', dash: 'draw', isPen: true, isComplete: false, isClosed: false, scale: 1, fill: 'none', segments: [{ type: 'free', points: [{ x: 0, y: 0, z: 0.5 }] }] } }])
      const id = e.getCurrentPageShapes().map(x => x.id).find(i => !before.has(i))
      e.setCamera({ x: 0, y: 0, z: 1 }, { force: true, animation: { duration: 0 } })
      e.centerOnPoint({ x: ${baseline.target.x}, y: ${baseline.target.y} }, { force: true, animation: { duration: 0 } })
      return JSON.stringify({ id })
    })()`)
    r.writing = await evJson(`(${measureFn})('write', ${JSON.stringify(writeSetup.id)}, 2000)`, true)
    await ev(`(() => { const id = ${JSON.stringify(writeSetup.id)}; const e = window.__editor; if (e.getShape(id)) e.deleteShapes([id]) })(), 'ok'`)
    await sleep(200)
    // 局部擦除拖动:每帧给一条带遮罩笔迹追加 mask 点
    r.partialErase = await evJson(`(${measureFn})('erase', ${JSON.stringify(created.ids[0])}, 2000)`, true)
    if (mode === 'canvas') {
      r.canvasStats = await evJson(`JSON.stringify(typeof window.__inkCanvasStats === 'function' ? window.__inkCanvasStats() : {})`)
    }
    results[mode] = r
    console.log(mode.toUpperCase(), JSON.stringify(r, null, 2))
  }
} finally {
  const cleanup = await evJson(`(() => {
    const e = window.__editor
    const ids = ${JSON.stringify(created.ids)}.filter(i => e.getShape(i))
    if (ids.length) e.run(() => e.deleteShapes(ids), { history: 'ignore' })
    e.clearHistory()
    e.setCamera(${JSON.stringify(baseline.camera)}, { force: true, animation: { duration: 0 } })
    try { e.setCurrentTool(${JSON.stringify(baseline.tool)}) } catch {}
    if (${JSON.stringify(baseline.inkEnabled)} === null) localStorage.removeItem('dsh-ink-canvas-v1')
    else localStorage.setItem('dsh-ink-canvas-v1', ${JSON.stringify(baseline.inkEnabled)})
    window.dispatchEvent(new Event('dsh-ink-canvas-change'))
    return JSON.stringify({ shapes: e.getCurrentPageShapes().length, leftovers: ids.length })
  })()`)
  console.log('清理:', JSON.stringify(cleanup))
  try { writeFileSync('bench-render-results.json', JSON.stringify({ baseline: { ...baseline, target: undefined }, shapes: SHAPES, masked: MASKED, results }, null, 2)) } catch {}
  ws.close()
  setTimeout(() => process.exit(0), 120)
}
