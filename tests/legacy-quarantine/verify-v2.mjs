// v2 完整验证:缩放锚点 + 局部擦除分割 + 手势回归 + 演化采样
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TARGET = 'file:///F:/DSH/%E5%B7%A5%E4%BD%9C%E5%8C%BA/%E5%B7%A5%E7%A8%8B%E5%8C%BA/offline-whiteboard/dist/index.html'
const PORT = 9223
const PROFILE = process.env.TEMP + '\\dsh-edge-cdp-profile'

try { rmSync(PROFILE, { recursive: true, force: true }) } catch {}

const edge = spawn(EDGE, [
  '--headless=new',
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + PROFILE,
  '--window-size=1440,900',
  '--no-first-run', '--disable-extensions', '--hide-crash-restore-bubble',
  'about:blank',
], { stdio: 'ignore' })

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
await send('Page.enable')

const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (r.exceptionDetails) {
    console.log('⚠ 页面异常:', (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 180))
  }
  return r.result.value
}
// 页面内执行时序化序列(setTimeout,无 CDP 往返抖动),返回值自动等待 150ms 提交窗口
const pen = async (type, init) => {
  const r = await evalJs(`(async () => {
    const c = document.querySelector('.tl-container')
    c.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, Object.assign(
      { pointerType: 'pen', bubbles: true, clientX: 500, clientY: 350, isPrimary: true }, ${JSON.stringify(init)})))
    await new Promise(r => setTimeout(r, 150))
    return window.__editor.getCurrentToolId()
  })()`, true)
  return r
}
const key = async (type, code) => {
  const r = await evalJs(`(async () => {
    window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { code: ${JSON.stringify(code)}, ctrlKey: true, altKey: true, bubbles: true }))
    await new Promise(r => setTimeout(r, 150))
    return window.__editor.getCurrentToolId()
  })()`, true)
  return r
}
// 页面内执行任意时序脚本
const pageSeq = async (expr) => evalJs(`(async () => { ${expr} })()`, true)

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

console.log('--- 缩放:锚点稳定性 ---')
const zoomSeq = await pageSeq(`
  const c = document.querySelector('.tl-container')
  const rect = c.getBoundingClientRect()
  const cx = 720 - rect.left, cy = 450 - rect.top
  const cam0 = window.__editor.getCamera()
  const page0 = { x: cx / cam0.z - cam0.x, y: cy / cam0.z - cam0.y }
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  for (let i = 0; i < 6; i++) {
    c.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 720, clientY: 450, deltaY: -120, deltaMode: 0 }))
    await w(90)
  }
  await w(600)
  const cam1 = window.__editor.getCamera()
  const page1 = { x: cx / cam1.z - cam1.x, y: cy / cam1.z - cam1.y }
  const drift = Math.hypot(page1.x - page0.x, page1.y - page0.y)
  return { z0: cam0.z, z1: cam1.z, drift, zoomed: cam1.z > cam0.z * 2 }
`)
expect('滚动后确实放大(z 翻倍以上)', zoomSeq.zoomed, true)
expect('光标下 page 点漂移 < 1 页面单位', zoomSeq.drift < 1, true)
console.log(`  (z: ${zoomSeq.z0.toFixed(3)} → ${zoomSeq.z1.toFixed(3)}, 漂移 ${zoomSeq.drift.toFixed(4)})`)

console.log('--- 二分探针A:缩放序列后手势正常 ---')
expect('A 键1 按住 → 画笔', await pen('pointermove', { buttons: 32, button: -1 }), 'draw')
expect('A 键1 松开 → 恢复', await pen('pointermove', { buttons: 0, button: -1 }), 'select')

console.log('--- 局部擦除:笔画分割 ---')
const created = await pageSeq(`
  const pts = Array.from({ length: 20 }, (_, i) => ({ x: i * 20, y: 20 }))
  window.__editor.createShape({
    type: 'draw',
    x: 200, y: 280,
    props: { segments: [{ type: 'free', points: pts }] },
  })
  await new Promise(r => setTimeout(r, 200))
  return window.__editor.getCurrentPageShapes().length
`)
expect('测试笔画已创建(当前页 1 个形状)', created, 1)

await pageSeq(`window.__editor.setCurrentTool('eraser'); await new Promise(r => setTimeout(r, 150)); return 'ok'`)
const eraseSeq = await pageSeq(`
  const c = document.querySelector('.tl-container')
  const rect = c.getBoundingClientRect()
  const cam = window.__editor.getCamera()
  const toClient = (px, py) => ({ x: (px + cam.x) * cam.z + rect.left, y: (py + cam.y) * cam.z + rect.top })
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  const ma = toClient(350, 300), mb = toClient(400, 300), mc = toClient(450, 300)
  c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true, clientX: ma.x, clientY: ma.y }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', button: -1, buttons: 1, isPrimary: true, clientX: mb.x, clientY: mb.y }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', button: -1, buttons: 1, isPrimary: true, clientX: mc.x, clientY: mc.y }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, buttons: 0, isPrimary: true, clientX: mc.x, clientY: mc.y }))
  await w(300)
  const shapes = window.__editor.getCurrentPageShapes()
  const detail = shapes.map(s => ({
    x: s.x, y: s.y,
    pts: s.props.segments[0].points.map(p => Math.round(s.x + p.x) + ',' + Math.round(s.y + p.y)).join(' | '),
  }))
  return {
    count: shapes.length,
    types: shapes.map(s => s.type),
    totalPts: shapes.filter(s => s.type === 'draw').map(s => s.props.segments[0].points.length),
    detail,
    log: window.__eraserLog,
  }
`)
expect('分割后形状数 = 2(一笔变两笔)', eraseSeq.count, 2)
expect('均为 draw 类型', JSON.stringify(eraseSeq.types), JSON.stringify(['draw', 'draw']))
const ptsOk = eraseSeq.totalPts && eraseSeq.totalPts.length === 2 && (() => {
  const sum = eraseSeq.totalPts[0] + eraseSeq.totalPts[1]
  return sum >= 12 && sum <= 14 // 橡皮边缘容差 ±1 点
})()
expect('两段点数合计 ≈ 13(擦除区被剔除)', ptsOk, true)
console.log(`  (各段点数: ${JSON.stringify(eraseSeq.totalPts)})`)
for (const d of eraseSeq.detail ?? []) console.log(`  shape(x=${d.x},y=${d.y}): ${d.pts}`)
for (const l of eraseSeq.log ?? []) console.log(`  [log] ${l}`)

const undone = await pageSeq(`
  window.__editor.undo()
  await new Promise(r => setTimeout(r, 300))
  return window.__editor.getCurrentPageShapes().length
`)
expect('撤销 → 恢复为 1 条完整笔画', undone, 1)

console.log('--- 手势回归(核心)+ 演化采样 ---')

await evalJs(`(window.__editor.setCurrentTool('select'), 'ok')`)
await sleep(300)

console.log('--- 手势断言(pen 通道)---')
expect('键1 按住 → 画笔', await pen('pointermove', { buttons: 32, button: -1 }), 'draw')
expect('键1 松开 → 恢复', await pen('pointermove', { buttons: 0, button: -1 }), 'select')
expect('笔尾按下 → 橡皮', await pen('pointerdown', { buttons: 32, button: 5 }) && await pen('pointermove', { buttons: 32, button: 0 }), 'eraser')
expect('笔尾抬起 → 恢复', await pen('pointerup', { buttons: 0, button: 5 }) && await pen('pointermove', { buttons: 0, button: -1 }), 'select')
expect('两键同按 → 平移', await pen('pointermove', { buttons: 96, button: -1 }), 'hand')
expect('两键松开 → 恢复', await pen('pointermove', { buttons: 0, button: -1 }), 'select')

// JS 内存
const mem = await evalJs(`(() => {
  const m = performance.memory
  return m ? Math.round(m.usedJSHeapSize / 1048576) + 'MB' : 'n/a'
})()`)
console.log(`\nJS heap: ${mem}`)

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
ws.close()
edge.kill()
process.exit(fail > 0 ? 1 : 0)
