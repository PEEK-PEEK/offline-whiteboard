// 探测 tldraw 颜色枚举、XL 线宽、遮盖色可行性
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
  for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return } catch {}; await sleep(250) }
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
    const onMsg = (ev) => { const m = JSON.parse(ev.data); if (m.id === i) { ws.removeEventListener('message', onMsg); m.error ? rej(new Error(m.error.message)) : res(m.result) } }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id: i, method, params: params || {} }))
  })
}
await send('Runtime.enable')
const r = await send('Runtime.evaluate', { expression: `(() => {
  const out = {}
  // 1. 试创建各种颜色的擦除线
  const tryColor = (color, size) => {
    try {
      window.__editor.createShape({
        type: 'draw', x: 100, y: 100,
        props: { color, size, segments: [{ type: 'free', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] }] },
        meta: { probe: true },
      })
      return 'ok'
    } catch (e) { return String(e).slice(0, 80) }
  }
  out.white = tryColor('white', 'xl')
  out.black = tryColor('black', 'xl')
  // 2. 读渲染的 stroke 值(SVG path)
  const shapes = window.__editor.getCurrentPageShapes()
  const svgs = [...document.querySelectorAll('.tl-shapes svg path')]
  out.svgStrokes = svgs.slice(0, 4).map(p => p.getAttribute('stroke') || p.style.stroke || '?')
  out.svgStrokeWidths = svgs.slice(0, 4).map(p => p.getAttribute('stroke-width') || p.style.strokeWidth || '?')
  // 3. 背景色(CSS 变量)
  out.bgLight = getComputedStyle(document.querySelector('.tl-container')).getPropertyValue('--color-background') || getComputedStyle(document.documentElement).getPropertyValue('--color-background')
  // 4. 清理探针形状
  for (const s of shapes) if (s.meta && s.meta.probe) window.__editor.deleteShape(s.id)
  return JSON.stringify(out, null, 1)
})()`, returnByValue: true })
console.log(r.result.value)
ws.close(); edge.kill(); process.exit(0)
