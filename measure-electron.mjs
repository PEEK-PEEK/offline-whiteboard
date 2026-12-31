// 在真实 Electron 上通过 CDP 测量 GPU/帧率/输入延迟基线
import { readFileSync } from 'node:fs'

const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
if (!page) { console.log('未找到页面', list.map(t => t.url)); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
function send(method, params) {
  return new Promise((res, rej) => {
    const i = ++seq
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id === i) { ws.removeEventListener('message', onMsg); m.error ? rej(new Error(m.error.message)) : res(m.result) }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id: i, method, params: params || {} }))
  })
}
await send('Runtime.enable')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (r.exceptionDetails) console.log('⚠', (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 200))
  return r.result.value
}

console.log('--- 环境 ---')
console.log(await evalJs(`(() => {
  const c = document.createElement('canvas')
  const gl = c.getContext('webgl') || c.getContext('experimental-webgl')
  let renderer = 'no-webgl', vendor = '?'
  if (gl) { const ext = gl.getExtension('WEBGL_debug_renderer_info'); if (ext) { renderer = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL); vendor = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) } }
  return JSON.stringify({ renderer, vendor, ua: navigator.userAgent.slice(0, 90), shapes: window.__editor.getCurrentPageShapes().length })
})()`))

// 开始记录 rAF 间隔 + 指针事件时间
await evalJs(`(() => {
  window.__rafLog = []
  window.__evLog = []
  let last = performance.now()
  const tick = (t) => { window.__rafLog.push([t, t - last]); last = t; if (window.__recording) requestAnimationFrame(tick) }
  window.__startRec = () => { window.__rafLog = []; window.__evLog = []; window.__recording = true; last = performance.now(); requestAnimationFrame(tick) }
  window.__stopRec = () => { window.__recording = false; return { raf: window.__rafLog, ev: window.__evLog } }
  window.addEventListener('pointermove', (e) => { if (window.__recording) window.__evLog.push({ ts: e.timeStamp, now: performance.now(), x: e.clientX }) }, true)
  return 'ok'
})()`)

const stats = (log) => {
  const dts = log.slice(2).map((p) => p[1])
  if (!dts.length) return { n: 0 }
  const sorted = [...dts].sort((a, b) => a - b)
  const avg = dts.reduce((s, v) => s + v, 0) / dts.length
  return { n: dts.length, fps: +(1000 / avg).toFixed(1), avg: +avg.toFixed(2), p95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(2), max: +sorted[sorted.length - 1].toFixed(2) }
}

console.log('--- 空闲 (2s) ---')
await evalJs(`(window.__startRec(), 'ok')`)
await sleep(2000)
console.log(JSON.stringify(stats((await evalJs(`window.__stopRec()`)).raf)))

console.log('--- 滚轮缩放 (2s, 20 次滚轮) ---')
await evalJs(`(window.__startRec(), 'ok')`)
for (let i = 0; i < 20; i++) {
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 400, deltaX: 0, deltaY: i < 10 ? -120 : 120 })
  await sleep(100)
}
await sleep(500)
const zres = await evalJs(`window.__stopRec()`)
console.log(JSON.stringify(stats(zres.raf)))

console.log('--- 模拟书写 (鼠标拖动画一笔, ~1.5s) ---')
const before = await evalJs(`JSON.stringify(window.__editor.getCurrentPageShapes().map(s => s.id))`)
await evalJs(`(window.__editor.setCurrentTool('draw'), window.__startRec(), 'ok')`)
await sleep(150)
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 350, y: 300, button: 'left', buttons: 1, clickCount: 1 })
const t0 = Date.now()
let px = 350, py = 300
for (let i = 0; i < 60; i++) {
  px += 6 + Math.sin(i / 4) * 3
  py += Math.cos(i / 6) * 4
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'left', buttons: 1 })
  await sleep(25)
}
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button: 'left', buttons: 0, clickCount: 1 })
await sleep(200)
const dres = await evalJs(`window.__stopRec()`)
console.log(JSON.stringify(stats(dres.raf)))
// 输入事件 → 下一次 rAF 间隔
const evGaps = []
for (let i = 0; i < dres.ev.length; i++) {
  const ev = dres.ev[i]
  const nextFrame = dres.raf.find((f) => f[0] >= ev.now)
  if (nextFrame) evGaps.push(nextFrame[0] - ev.ts)
}
if (evGaps.length) {
  const sorted = [...evGaps].sort((a, b) => a - b)
  console.log(`事件→下一帧: 平均 ${(evGaps.reduce((s, v) => s + v, 0) / evGaps.length).toFixed(2)}ms, p95 ${sorted[Math.floor(sorted.length * 0.95)].toFixed(2)}ms, max ${sorted[sorted.length - 1].toFixed(2)}ms, n=${evGaps.length}`)
}

// 清理测试笔画 + 恢复工具
await evalJs(`(() => {
  const before = ${before}
  const now = window.__editor.getCurrentPageShapes()
  const ids = now.filter(s => !before.includes(s.id)).map(s => s.id)
  if (ids.length) window.__editor.deleteShapes(ids)
  window.__editor.setCurrentTool('select')
  return JSON.stringify({ removed: ids.length, left: window.__editor.getCurrentPageShapes().length })
})()`).then((v) => console.log('清理:', v))

ws.close()
