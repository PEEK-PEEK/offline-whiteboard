// 遮罩渲染开销基准: 在空白区临时创建 80 条笔迹, 分别测量「无遮罩 / 每条带 1 个局部擦除遮罩」时
// 连续平移、连续缩放时的 rAF 帧率, 结束后删除测试笔迹并还原相机。
// 用法: 软件需带 --remote-debugging-port=9223 启动; node bench-mask.mjs
const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
if (!page) { console.log('未找到白板页面'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let id = 0
const pending = new Map()
ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } })
const ev = (expr, awaitPromise = false) => new Promise((resolve) => {
  const i = ++id
  pending.set(i, (m) => resolve(m.result?.exceptionDetails ? 'EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 400) : m.result?.result?.value))
  ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise } }))
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const base = JSON.parse(await ev(`(() => { const e = window.__editor; const b = e.getCurrentPageBounds(); return JSON.stringify({ camera: e.getCamera(), count: e.getCurrentPageShapes().length, target: { x: b.maxX + 1400, y: b.maxY + 1400 } }) })()`))
console.log('基线形状数:', base.count)
const created = JSON.parse(await ev(`(() => {
  const e = window.__editor; e.clearHistory(); e.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); e.centerOnPoint({x:${base.target.x},y:${base.target.y}},{force:true,animation:{duration:0}})
  const before = new Set(e.getCurrentPageShapes().map(s => s.id)); const shapes = []
  for (let r = 0; r < 8; r++) for (let c = 0; c < 10; c++) {
    const pts = []; for (let i = 0; i <= 30; i++) pts.push({ x: i * 4, y: 30 + Math.sin(i / 3 + c) * 18, z: 0.5 })
    shapes.push({ type: 'draw', x: ${base.target.x} - 600 + c * 120, y: ${base.target.y} - 280 + r * 70, props: { color: (c + r) % 2 ? 'blue' : 'black', size: 's', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1.2, fill: 'none', segments: [{ type: 'free', points: pts }] } })
  }
  e.createShapes(shapes); const ids = e.getCurrentPageShapes().map(s => s.id).filter(i => !before.has(i)); return JSON.stringify({ ids, count: ids.length })
})()`))
console.log('创建测试笔迹:', created.count)
const measureFn = `(mode) => new Promise((resolve) => {
  const e = window.__editor; const cam0 = e.getCamera(); const t0 = performance.now(); let last = t0; const gaps = []
  function tick(t) {
    gaps.push(t - last); last = t; const dt = t - t0
    if (mode === 'pan') e.setCamera({ x: cam0.x + Math.sin(dt / 280) * 140, y: cam0.y, z: cam0.z }, { immediate: true })
    else e.setCamera({ x: cam0.x, y: cam0.y, z: cam0.z * (1 + 0.12 * Math.sin(dt / 260)) }, { immediate: true })
    if (dt < 2600) requestAnimationFrame(tick)
    else { e.setCamera(cam0, { immediate: true }); gaps.shift(); gaps.sort((a, b) => a - b); const sum = gaps.reduce((s, v) => s + v, 0); resolve(JSON.stringify({ frames: gaps.length, fps: +(1000 * gaps.length / sum).toFixed(1), avg: +(sum / gaps.length).toFixed(2), p95: +gaps[Math.floor(gaps.length * 0.95)].toFixed(2), max: +gaps[gaps.length - 1].toFixed(2) })) }
  }
  requestAnimationFrame(tick)
})`
try {
  await sleep(600)
  const results = {}
  results.unmaskedPan = JSON.parse(await ev(`(${measureFn})('pan')`, true))
  await sleep(300)
  results.unmaskedZoom = JSON.parse(await ev(`(${measureFn})('zoom')`, true))
  const masked = JSON.parse(await ev(`(() => {
    const e = window.__editor
    e.run(() => { for (const id of ${JSON.stringify(created.ids)}) { const s = e.getShape(id); if (!s) continue; e.updateShape({ id, type: 'draw', meta: { ...(s.meta || {}), dshMasks: [{ w: 26, pts: [60, -10, 68, 75] }] } }) } })
    return JSON.stringify({ masked: e.getCurrentPageShapes().filter(s => s.meta?.dshMasks?.length).length })
  })()`))
  await sleep(500)
  results.maskedPan = JSON.parse(await ev(`(${measureFn})('pan')`, true))
  await sleep(300)
  results.maskedZoom = JSON.parse(await ev(`(${measureFn})('zoom')`, true))
  console.log('带遮罩笔迹数:', masked.masked)
  console.log(JSON.stringify(results, null, 2))
} finally {
  const cleanup = JSON.parse(await ev(`(() => {
    const e = window.__editor
    const ids = ${JSON.stringify(created.ids)}.filter(i => e.getShape(i))
    if (ids.length) e.run(() => e.deleteShapes(ids), { history: 'ignore' })
    e.clearHistory()
    e.setCamera(${JSON.stringify(base.camera)}, { force: true, animation: { duration: 0 } })
    return JSON.stringify({ count: e.getCurrentPageShapes().length, leftovers: ${JSON.stringify(created.ids)}.filter(i => !!e.getShape(i)).length })
  })()`))
  console.log('清理:', JSON.stringify(cleanup))
  ws.close(); setTimeout(() => process.exit(0), 120)
}
