// 性能/手感优化验证:点阵 GPU transform 模式网格对齐 + 模式切换 + FPS 表 + 缩放锚点回归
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
await send('Page.enable')

const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (r.exceptionDetails) console.log('⚠ 页面异常:', (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 200))
  return r.result.value
}

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

// 在页面内设置相机并检查点阵对齐
const checkCam = async (cam) => evalJs(`(async () => {
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  window.__editor.setCamera(${JSON.stringify(cam)}, { immediate: true })
  await w(200)
  const dots = document.querySelector('.dsh-dots')
  const rect = dots.getBoundingClientRect()
  const z = window.__editor.getCamera().z
  const p12 = window.__editor.pageToScreen({ x: 12, y: 12 })
  const p0 = window.__editor.pageToScreen({ x: 0, y: 0 })
  const period = 24 * z
  const diffX = (rect.left + z * 12) - p12.x
  const diffY = (rect.top + z * 12) - p12.y
  return {
    transform: dots.style.transform,
    bgSize: dots.style.backgroundSize,
    bgPos: dots.style.backgroundPosition,
    rect: { left: rect.left, top: rect.top, w: rect.width, h: rect.height },
    period,
    latticeOffsetX: Math.abs(diffX / period - Math.round(diffX / period)),
    latticeOffsetY: Math.abs(diffY / period - Math.round(diffY / period)),
    coversLeft: rect.left <= 0.01,
    coversTop: rect.top <= 0.01,
    coversRight: rect.left + rect.width >= window.innerWidth - 0.01,
    coversBottom: rect.top + rect.height >= window.innerHeight - 0.01,
    z,
  }
})()`, true)

console.log('--- 点阵 GPU transform 模式对齐核验 ---')
// 初始 cam(0,0,1)
const r0 = await checkCam({ x: 0, y: 0, z: 1 })
expect('z=1 走 transform 模式', r0.transform.includes('scale'), true)
expect('格点与页面网格对齐(偏移为整周期)', r0.latticeOffsetX < 0.01 && r0.latticeOffsetY < 0.01, true)
expect('覆盖全屏', r0.coversLeft && r0.coversTop && r0.coversRight && r0.coversBottom, true)
console.log(`  transform: ${r0.transform}`)

// 放大+平移状态 cam(-123,-45,2.5)
const r1 = await checkCam({ x: -123, y: -45, z: 2.5 })
expect('z=2.5 cam(-123,-45) 仍走 transform 模式', r1.transform.includes('scale(2.5)'), true)
expect('放大平移后格点仍对齐页面网格', r1.latticeOffsetX < 0.01 && r1.latticeOffsetY < 0.01, true)
expect('放大后覆盖全屏', r1.coversLeft && r1.coversTop && r1.coversRight && r1.coversBottom, true)
console.log(`  transform: ${r1.transform} (latticeOffset=${r1.latticeOffsetX.toFixed(4)}/${r1.latticeOffsetY.toFixed(4)})`)

// 缩小 cam(80,-300,0.6):应切回 bg 模式
const r2 = await checkCam({ x: 80, y: -300, z: 0.6 })
expect('z=0.6 切回 bg 重绘模式(全屏覆盖兜底)', r2.transform === '', true)
expect('bg 模式 background-size = 24*z', r2.bgSize.startsWith('14.4'), true)
console.log(`  bgSize: ${r2.bgSize} bgPos: ${r2.bgPos}`)

// 极小缩放 cam(0,0,0.05)
const r3 = await checkCam({ x: 0, y: 0, z: 0.05 })
expect('z=0.05 仍走 bg 模式', r3.transform === '', true)

// 回到 z=1:再次进入 transform 模式
const r4 = await checkCam({ x: 0, y: 0, z: 1 })
expect('回到 z=1 恢复 transform 模式', r4.transform.includes('scale(1)'), true)
expect('再次进入后仍对齐', r4.latticeOffsetX < 0.01 && r4.latticeOffsetY < 0.01, true)

console.log('--- 滚轮缩放:锚点漂移 + 模式一致 ---')
const zoom = await evalJs(`(async () => {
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
  await w(700)
  const cam1 = window.__editor.getCamera()
  const page1 = { x: cx / cam1.z - cam1.x, y: cy / cam1.z - cam1.y }
  const drift = Math.hypot(page1.x - page0.x, page1.y - page0.y)
  const dots = document.querySelector('.dsh-dots')
  const r = dots.getBoundingClientRect()
  const z = cam1.z
  const p12 = window.__editor.pageToScreen({ x: 12, y: 12 })
  const period = 24 * z
  const dx = (r.left + z * 12) - p12.x
  const dy = (r.top + z * 12) - p12.y
  return { drift, zoomed: cam1.z > cam0.z * 2, transform: dots.style.transform, align: Math.abs(dx/period - Math.round(dx/period)) < 0.01 && Math.abs(dy/period - Math.round(dy/period)) < 0.01 }
})()`, true)
expect('滚轮放大有效', zoom.zoomed, true)
expect('缩放锚点漂移 < 1', zoom.drift < 1, true)
expect('缩放后点阵仍走 transform 并对齐', zoom.transform.includes('scale') && zoom.align, true)
console.log(`  (z→${zoom.zoomed ? '放大' : '?'} drift=${zoom.drift.toFixed(4)}, transform=${zoom.transform})`)

console.log('--- 中键拖拽:点阵与视域同步平移 ---')
const pan = await evalJs(`(async () => {
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  const dots = document.querySelector('.dsh-dots')
  const before = dots.getBoundingClientRect().left
  const camBefore = window.__editor.getCamera().x
  const c = document.querySelector('.tl-container')
  c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 1, buttons: 4, clientX: 700, clientY: 400 }))
  await w(30)
  c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', button: 1, buttons: 4, clientX: 800, clientY: 400 }))
  await w(60)
  c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 1, buttons: 0, clientX: 800, clientY: 400 }))
  await w(120)
  const after = dots.getBoundingClientRect().left
  const camAfter = window.__editor.getCamera().x
  const z = window.__editor.getCamera().z
  const period = 24 * z
  const dDots = after - before
  const dCam = (camAfter - camBefore) * z
  const mod = Math.abs(((dDots - dCam) / period) - Math.round((dDots - dCam) / period))
  return { dotsDelta: dDots, camDelta: dCam, mod }
})()`, true)
console.log(`  dotsDelta=${pan.dotsDelta.toFixed(1)} camDelta*z=${pan.camDelta.toFixed(1)}`)
expect('点阵随拖拽移动量与相机一致(同向,差为整周期)', pan.mod < 0.01, true)

console.log('--- FPS 表按钮 ---')
await sleep(500)
const fps = await evalJs(`(async () => {
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  const btn = document.querySelector('[data-testid="dsh-fps-btn"]')
  if (!btn) return { err: 'btn missing' }
  btn.click()
  await w(900)
  const el = document.querySelector('[data-testid="dsh-fps"]')
  const txt = el ? el.textContent : ''
  btn.click()
  await w(150)
  return { txt, hidden: !document.querySelector('[data-testid="dsh-fps"]') }
})()`, true)
expect('FPS 表显示帧率', /\d+ FPS · 平均 .*ms · 最慢 .*ms/.test(fps.txt || ''), true)
expect('再点按钮隐藏', fps.hidden, true)
console.log(`  "${fps.txt}"`)

// 内存
const mem = await evalJs(`(() => {
  const m = performance.memory
  return m ? Math.round(m.usedJSHeapSize / 1048576) + 'MB' : 'n/a'
})()`)
console.log(`\nJS heap: ${mem}`)
console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
ws.close()
edge.kill()
process.exit(fail > 0 ? 1 : 0)
