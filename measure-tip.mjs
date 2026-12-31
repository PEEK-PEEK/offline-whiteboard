// 测笔尖滞后:画一条直线,比较指针最后位置 vs SVG 渲染笔画最右端
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TARGET = process.env.TARGET || 'file:///F:/DSH/%E5%B7%A5%E4%BD%9C%E5%8C%BA/%E5%B7%A5%E7%A8%8B%E5%8C%BA/offline-whiteboard/dist/index.html'
const PORT = 9225
const PROFILE = process.env.TEMP + '\\dsh-edge-cdp-profile-tip'
try { rmSync(PROFILE, { recursive: true, force: true }) } catch {}
const edge = spawn(EDGE, ['--headless=new','--remote-debugging-port=' + PORT,'--user-data-dir=' + PROFILE,'--window-size=1440,900','--no-first-run','--disable-extensions','--hide-crash-restore-bubble','about:blank'], { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitPort() { for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return } catch {}; await sleep(250) } throw new Error('CDP 端口未就绪') }
await waitPort()
const put = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(TARGET)}`, { method: 'PUT' })
const tab = await put.json()
await sleep(9000)
const ws = new WebSocket(tab.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
function send(method, params) { return new Promise((res, rej) => { const i = ++seq; const onMsg = (ev) => { const m = JSON.parse(ev.data); if (m.id === i) { ws.removeEventListener('message', onMsg); m.error ? rej(new Error(m.error.message)) : res(m.result) } }; ws.addEventListener('message', onMsg); ws.send(JSON.stringify({ id: i, method, params: params || {} })) }) }
await send('Runtime.enable')
await send('Page.enable')
const evalJs = async (expr, awaitPromise = false) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise }); if (r.exceptionDetails) console.log('⚠', (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 150)); return r.result.value }

// 新建一个空板环境:直接清空当前页(无头新 profile 本来就是空的)
await evalJs(`(window.__editor.setCurrentTool('draw'), 'ok')`)
await sleep(200)

// 画水平线:从 (400,300) 连续移动到 (700,300),每步 5px(~60步)
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 400, y: 300, button: 'left', buttons: 1, clickCount: 1 })
await sleep(20)
const lastX = 700
for (let x = 405; x <= lastX; x += 5) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y: 300, button: 'left', buttons: 1 })
  await sleep(6)
}
// 在抬起前测量此刻渲染的笔画(未完成状态)
await sleep(40)
const res = await evalJs(`(() => {
  const ed = window.__editor
  // 找当前正在画的 draw 形状(最后一个 shape)
  const shapeEls = [...document.querySelectorAll('.tl-shapes .tl-shape')]
  let best = null
  for (const el of shapeEls) {
    const svg = el.querySelector('svg')
    if (!svg) continue
    const b = svg.getBoundingClientRect()
    if (!best || b.right > best.right) best = { right: b.right, left: b.left, w: b.width, h: b.height }
  }
  const shapes = ed.getCurrentPageShapes()
  const last = shapes[shapes.length - 1]
  const segPts = last ? last.props.segments[0].points.length : 0
  const rawLast = last ? (() => { const pts = last.props.segments[0].points; const p = pts[pts.length-1]; return { x: last.x + p.x, y: last.y + p.y } })() : null
  return JSON.stringify({ pointerX: ${lastX}, pointerY: 300, renderedRight: best ? +best.right.toFixed(1) : null, renderedLeft: best ? +best.left.toFixed(1) : null, shapeCount: shapes.length, segPts, rawLast })
})()`)
console.log('结果:', res)
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: lastX, y: 300, button: 'left', buttons: 0, clickCount: 1 })
ws.close(); edge.kill(); process.exit(0)
