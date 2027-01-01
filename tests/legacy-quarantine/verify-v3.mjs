// v3 验证:遮盖式擦除 + 点阵 transform + 手势回归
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
  return r.result.value
}
// dispatch + 等提交窗口 + 读值
const pen = async (type, init) => {
  await evalJs(`(() => {
    const c = document.querySelector('.tl-container')
    c.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, Object.assign(
      { pointerType: 'pen', bubbles: true, clientX: 500, clientY: 350, isPrimary: true }, ${JSON.stringify(init)})))
    return 'ok'
  })()`)
  await sleep(150)
  return await evalJs(`window.__editor.getCurrentToolId()`)
}
const key = async (type, code) => {
  await evalJs(`(() => {
    window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { code: ${JSON.stringify(code)}, ctrlKey: true, altKey: true, bubbles: true }))
    return 'ok'
  })()`)
  await sleep(150)
  return await evalJs(`window.__editor.getCurrentToolId()`)
}
const pageSeq = async (expr) => evalJs(`(async () => { ${expr} })()`, true)

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

console.log('--- 点阵层 transform 化 ---')
const dotsT = await evalJs(`(() => {
  const d = document.querySelector('.dsh-dots')
  return d ? d.style.transform : 'MISSING'
})()`)
expect('点阵层使用 GPU transform', dotsT.includes('scale'), true)
console.log(`  transform: ${dotsT}`)

console.log('--- 遮盖式擦除 ---')
// 1. 创建测试笔画(一条横线,会被遮盖)
await pageSeq(`
  const pts = Array.from({ length: 10 }, (_, i) => ({ x: i * 30, y: 10 }))
  window.__editor.createShape({
    type: 'draw', x: 300, y: 290,
    props: { segments: [{ type: 'free', points: pts }] },
  })
  await new Promise(r => setTimeout(r, 200))
  window.__editor.setCurrentTool('eraser')
  await new Promise(r => setTimeout(r, 150))
  return 'ok'
`)
// 2. 模拟橡皮横穿笔画中部(遮盖线创建 + 追加)
const eraseRes = await pageSeq(`
  const c = document.querySelector('.tl-container')
  const rect = c.getBoundingClientRect()
  const cam = window.__editor.getCamera()
  const toClient = (px, py) => ({ x: (px + cam.x) * cam.z + rect.left, y: (py + cam.y) * cam.z + rect.top })
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  const p1 = toClient(360, 300), p2 = toClient(420, 300), p3 = toClient(480, 300)
  c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, buttons: 1, isPrimary: true, clientX: p1.x, clientY: p1.y }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', button: -1, buttons: 1, isPrimary: true, clientX: p2.x, clientY: p2.y }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', button: -1, buttons: 1, isPrimary: true, clientX: p3.x, clientY: p3.y }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, buttons: 0, isPrimary: true, clientX: p3.x, clientY: p3.y }))
  await w(400)
  const shapes = window.__editor.getCurrentPageShapes()
  const masks = shapes.filter(s => (s.meta || {}).dshMask)
  const strokes = shapes.filter(s => s.type === 'draw' && !(s.meta || {}).dshMask)
  return {
    total: shapes.length,
    masks: masks.length,
    maskColor: masks[0] ? masks[0].props.color : null,
    maskLocked: masks[0] ? masks[0].isLocked : null,
    maskPts: masks[0] ? masks[0].props.segments[0].points.length : 0,
    strokePts: strokes.map(s => s.props.segments[0].points.length),
    strokeCount: strokes.length,
  }
`)
expect('遮盖线已创建', eraseRes.masks, 1)
expect('遮盖线颜色 = white(随主题映射)', eraseRes.maskColor, 'white')
expect('遮盖线采样点 ≥ 2', (eraseRes.maskPts ?? 0) >= 2, true)
expect('笔画被分割:2 段(一变多)', eraseRes.strokePts && eraseRes.strokePts.length, 2)
console.log(`  (笔画各段点数: ${JSON.stringify(eraseRes.strokePts)}, 遮盖线点数: ${eraseRes.maskPts}, isLocked: ${eraseRes.maskLocked})`)

// 3. 撤销:一次应全部回退(遮盖+分割)
const undone = await pageSeq(`
  window.__editor.undo()
  await new Promise(r => setTimeout(r, 300))
  const shapes = window.__editor.getCurrentPageShapes()
  const masks = shapes.filter(s => (s.meta || {}).dshMask)
  const strokes = shapes.filter(s => s.type === 'draw' && !(s.meta || {}).dshMask)
  return JSON.stringify({ total: shapes.length, masks: masks.length, strokes: strokes.map(s => s.props.segments[0].points.length) })
`)
const u = JSON.parse(undone)
expect('撤销后遮盖线消失', u.masks, 0)
expect('撤销后笔画恢复为一条 10 点', u.strokes.length === 1 && u.strokes[0] === 10, true)

console.log('--- 手势回归(核心)---')
await pageSeq(`window.__editor.setCurrentTool('select'); await new Promise(r => setTimeout(r, 300)); return 'ok'`)
expect('键1 按住 → 画笔', await pen('pointermove', { buttons: 32, button: -1 }), 'draw')
expect('键1 松开 → 恢复', await pen('pointermove', { buttons: 0, button: -1 }), 'select')
expect('笔尾按下 → 橡皮', await pen('pointerdown', { buttons: 32, button: 5 }) && await pen('pointermove', { buttons: 32, button: 0 }), 'eraser')
expect('笔尾抬起 → 恢复', await pen('pointerup', { buttons: 0, button: 5 }) && await pen('pointermove', { buttons: 0, button: -1 }), 'select')
expect('Ctrl+Alt+1 按下 → 画笔', await key('keydown', 'Digit1'), 'draw')
expect('Ctrl+Alt+1 抬起 → 恢复', await key('keyup', 'Digit1'), 'select')
expect('两键同按 → 平移', await pen('pointermove', { buttons: 96, button: -1 }), 'hand')
expect('两键松开 → 恢复', await pen('pointermove', { buttons: 0, button: -1 }), 'select')

console.log('--- 缩放锚点 ---')
const zoom = await pageSeq(`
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
  const dots = document.querySelector('.dsh-dots')
  return { drift, zoomed: cam1.z > cam0.z * 2, dotsTransform: dots ? dots.style.transform.includes('scale') : false }
`)
expect('缩放后确实放大', zoom.zoomed, true)
expect('锚点漂移 < 1', zoom.drift < 1, true)
expect('点阵 transform 跟随缩放', zoom.dotsTransform, true)

const mem = await evalJs(`(() => {
  const m = performance.memory
  return m ? Math.round(m.usedJSHeapSize / 1048576) + 'MB' : 'n/a'
})()`)
console.log(`\nJS heap: ${mem}`)

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
ws.close()
edge.kill()
process.exit(fail > 0 ? 1 : 0)
