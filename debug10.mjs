// 擦除换算链调试(z=3.655 场景)+ 日志捕获
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TARGET = 'file:///F:/DSH/%E5%B7%A5%E4%BD%9C%E5%8C%BA/%E5%B7%A5%E7%A8%8B%E5%8C%BA/offline-whiteboard/dist/index.html'
const PORT = 9223
const PROFILE = process.env.TEMP + '\\dsh-edge-cdp-profile'

try { rmSync(PROFILE, { recursive: true, force: true }) } catch {}

const edge = spawn(EDGE, ['--headless=new','--remote-debugging-port=' + PORT,'--user-data-dir=' + PROFILE,'--window-size=1440,900','--no-first-run','--disable-extensions','--hide-crash-restore-bubble','about:blank'], { stdio: 'ignore' })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitPort() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return } catch {}
    await sleep(250)
  }
  throw new Error('CDP 端口未就绪')
}

await waitPort()
const put = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(TARGET)}`, { method: 'PUT' })
const tab = await put.json()
await sleep(9000)

const ws = new WebSocket(tab.webSocketDebuggerUrl)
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
await send('Log.enable')
const logs = []
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'log') {
    logs.push(m.params.args.map(a => a.value ?? a.description ?? '').join(' '))
  }
})

const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  return r.result.value
}

await evalJs(`(async () => {
  const c = document.querySelector('.tl-container')
  const rect = c.getBoundingClientRect()
  const cam0 = window.__editor.getCamera()
  const log = (t) => console.log('[test] ' + t)
  const w = (ms) => new Promise(r => setTimeout(r, ms))

  // 1. 缩放序列(复现 z=3.655)
  for (let i = 0; i < 6; i++) {
    c.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 720, clientY: 450, deltaY: -120, deltaMode: 0 }))
    await w(90)
  }
  await w(600)
  const cam = window.__editor.getCamera()
  log('after zoom: cam=' + cam.x.toFixed(1) + ',' + cam.y.toFixed(1) + ' z=' + cam.z.toFixed(3))

  // 2. 创建笔画
  const pts = Array.from({ length: 20 }, (_, i) => ({ x: i * 20, y: 20 }))
  window.__editor.createShape({ type: 'draw', x: 200, y: 280, props: { segments: [{ type: 'free', points: pts }] } })
  await w(200)
  window.__editor.setCurrentTool('eraser')
  await w(150)

  // 3. 擦除序列:toClient(350,300) → dispatch → 内部 toPage 反算
  const a = toClient = (px, py) => ({ x: (px + cam.x) * cam.z + rect.left, y: (py + cam.y) * cam.z + rect.top })
  const ca = a(350, 300), cb = a(450, 300)
  log('client a=' + ca.x.toFixed(1) + ',' + ca.y.toFixed(1) + ' b=' + cb.x.toFixed(1) + ',' + cb.y.toFixed(1))
  // 反算验证
  const backA = { x: (ca.x - rect.left) / cam.z - cam.x, y: (ca.y - rect.top) / cam.z - cam.y }
  log('roundtrip a=' + backA.x.toFixed(2) + ',' + backA.y.toFixed(2))

  c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true, clientX: ca.x, clientY: ca.y }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', button: -1, buttons: 1, isPrimary: true, clientX: (ca.x + cb.x) / 2, clientY: (ca.y + cb.y) / 2 }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', button: -1, buttons: 1, isPrimary: true, clientX: cb.x, clientY: cb.y }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, buttons: 0, isPrimary: true, clientX: cb.x, clientY: cb.y }))
  await w(300)
  const shapes = window.__editor.getCurrentPageShapes()
  return JSON.stringify({ count: shapes.length, pts: shapes.map(s => s.props.segments[0].points.length) })
})()`, true).then((r) => console.log('结果:', r))

console.log('=== eraseSeg 日志 ===')
for (const l of logs) console.log(l)

ws.close()
edge.kill()
process.exit(0)
