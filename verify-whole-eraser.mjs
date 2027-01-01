// 整笔擦除「所见即所得」回归:
// 圆环压住可见墨迹边缘(中心线仍在圆环外)时,形状必须立即变灰(getErasingShapeIds)、松手删除、撤销恢复;
// 圆环没碰到墨迹的形状(含稍远的粗笔迹)不能被误选; 单击(未移动)也要命中。
// 测试只在空白区创建临时形状,结束全部删除并还原相机/工具/橡皮设置。
const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
if (!page) { console.log('未找到白板页面'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id != null && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.resolve(m) }
})
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq
  const timer = setTimeout(() => {
    if (pending.has(id)) {
      pending.delete(id)
      reject(new Error(`CDP 超时: ${method} ${JSON.stringify(params).slice(0, 140)}`))
    }
  }, 10000)
  pending.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m) } })
  ws.send(JSON.stringify({ id, method, params }))
})
await send('Page.bringToFront').catch(() => {})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr, awaitPromise = false) {
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (m.result?.exceptionDetails) { console.log('⚠ 页面异常:', JSON.stringify(m.result.exceptionDetails).slice(0, 400)); return undefined }
  return m.result?.result?.value
}
const evJson = async (expr, awaitPromise = false) => JSON.parse(await ev(expr, awaitPromise))
async function mouse(type, x, y, extra = {}) {
  await send('Input.dispatchMouseEvent', {
    type, x, y,
    button: type === 'mouseMoved' && extra.buttons ? 'left' : type === 'mouseMoved' ? 'none' : 'left',
    buttons: type === 'mousePressed' || (type === 'mouseMoved' && extra.buttons) ? 1 : 0,
    clickCount: type === 'mouseMoved' ? 0 : 1, ...extra,
  })
}
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

const STROKE_BASE = { s: 2, m: 3.5, l: 5, xl: 10 }
const inkHalf = (size, scale) => 0.6 * (STROKE_BASE[size] + 1) * scale + 1.5
const ERASER_R = 8 // 橡皮 s 档屏幕半径, zoom=1 时等于页面半径

const baseline = await evJson(`(() => {
  const e = window.__editor
  const shapes = e.getCurrentPageShapes()
  return JSON.stringify({
    count: shapes.length,
    camera: e.getCamera(),
    tool: e.getCurrentToolId(),
    mode: localStorage.getItem('dsh-eraser-mode-v1'),
    size: localStorage.getItem('dsh-eraser-size-v1'),
    speed: localStorage.getItem('dsh-eraser-speed-v1'),
    fingerprint: shapes.map(s => s.id + '|' + JSON.stringify(s.props) + '|' + JSON.stringify(s.meta || {})).join('\\\\n'),
  })
})()`)
console.log('基线形状数:', baseline.count, '| 工具:', baseline.tool, '| 设置:', baseline.mode, baseline.size, baseline.speed)

// 打开设置面板并关闭速度感应,保证半径可预测
await ev(`(() => { if (!document.querySelector('[data-testid="dsh-board-panel"]')) window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'boards' })); return 'ok' })()`)
await sleep(300)
if ((await ev(`document.querySelector('[data-testid="dsh-eraser-speed-toggle"]')?.textContent || ''`)).includes('开')) {
  await ev(`document.querySelector('[data-testid="dsh-eraser-speed-toggle"]').click(), 'ok'`)
  await sleep(150)
}
expect('关闭速度感应', await ev(`document.querySelector('[data-testid="dsh-eraser-speed-toggle"]')?.textContent`), '橡皮加速扩大：关')
await ev(`(() => { if (document.querySelector('[data-testid="dsh-board-panel"]')) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); return 'ok' })()`)
await sleep(150)
await ev(`window.__editor.clearHistory(), 'ok'`)

const started = await evJson(`(() => {
  const e = window.__editor
  const b = e.getCurrentPageBounds()
  const target = { x: (b ? b.maxX : 0) + 900, y: (b ? b.maxY : 0) + 900 }
  e.setCamera({ x: 0, y: 0, z: 1 }, { force: true, animation: { duration: 0 } })
  e.centerOnPoint(target, { force: true, animation: { duration: 0 } })
  const s = e.pageToScreen(target)
  const cv = e.getViewportScreenBounds()
  return JSON.stringify({ target, screen: s, vw: cv.w, vh: cv.h, zoom: e.getZoomLevel() })
})()`)
await sleep(150)
const { target, screen: ts, vw, vh, zoom } = started
console.log('空白区中心:', JSON.stringify(started))
if (ts.x < 220 || ts.y < 330 || ts.x > vw - 220 || ts.y > vh - 330 || zoom !== 1) {
  console.log('✗ 测试区域不在视口安全范围或 zoom≠1,中止'); ws.close(); process.exit(1)
}
const pageToScreen = (dx, dy) => ({ x: ts.x + dx, y: ts.y + dy })

const testIds = []
const makeStroke = async (label, dy, size, scale, dash, isPen) => {
  const res = await evJson(`(() => {
    const e = window.__editor
    const before = new Set(e.getCurrentPageShapes().map(s => s.id))
    const pts = []
    for (let i = 0; i <= 40; i++) pts.push({ x: i * 10, y: 0, z: 0.5 })
    e.createShapes([{ type: 'draw', x: ${target.x - 200}, y: ${target.y + dy},
      props: { color: 'red', size: ${JSON.stringify(size)}, dash: ${JSON.stringify(dash)},
        isPen: ${isPen}, isComplete: true, isClosed: false, scale: ${scale}, fill: 'none',
        segments: [{ type: 'free', points: pts }] } }])
    const id = e.getCurrentPageShapes().map(s => s.id).find(i => !before.has(i))
    const g = e.getShapeGeometry(id)
    return JSON.stringify({ id, geomMinY: +g.bounds.minY.toFixed(2), geomMaxY: +g.bounds.maxY.toFixed(2), shapeY: e.getShape(id).y })
  })()`)
  testIds.push(res.id)
  console.log(`创建 ${label}:`, JSON.stringify(res))
  return res
}
const screenOf = (dx, dy) => pageToScreen(dx, dy)

try {
  // 切到整笔模式 + 最小半径(8px)
  await ev(`window.__editor.setCurrentTool('eraser'), 'ok'`)
  for (let i = 0; i < 15; i++) { if (await ev(`!!document.querySelector('[data-testid="dsh-eraser-mode-whole"]')`)) break; await sleep(120) }
  await ev(`(() => {
    document.querySelector('[data-testid="dsh-eraser-mode-whole"]')?.click()
    document.querySelector('[data-testid="dsh-eraser-size-s"]')?.click()
    return 'ok'
  })()`)
  await sleep(150)
  expect('工具为橡皮', await ev(`window.__editor.getCurrentToolId()`), 'eraser')
  expect('整笔模式已开启(localStorage)', await ev(`localStorage.getItem('dsh-eraser-mode-v1')`), 'whole')
  expect('橡皮大小 s', await ev(`localStorage.getItem('dsh-eraser-size-v1')`), 's')

  const thinHalf = inkHalf('s', 1)
  const thickHalf = inkHalf('xl', 1.5)
  const solidHalf = inkHalf('l', 1.2)
  // 圆环只压住墨迹边缘 2~3px: 中心线距橡皮路径 > eraserR, 但 < eraserR + inkHalf
  const dThick = ERASER_R + thickHalf - 3       // 16.4 > 8, < 19.4
  const dThin = ERASER_R + thinHalf - 1.5       // 9.8 > 8, < 11.3
  const dSolid = ERASER_R + solidHalf - 2       // 11.82 > 8, < 13.82
  const dMiss = ERASER_R + thickHalf + 6        // 25.4: 圆环离墨迹边缘还有 6px

  // ---------- A: 粗压感笔(dash='draw', isPen=true, xl, scale=1.5) 边缘命中 ----------
  const A = await makeStroke('A 粗压感笔 xl*1.5', -260, 'xl', 1.5, 'draw', true)
  expect('A 中心线几何在 y≈0(水平直线)', Math.abs(A.geomMinY) < 1 && Math.abs(A.geomMaxY) < 1, true)
  // D: 紧邻 A 的另一条粗笔, 圆环与它墨迹相距 6px, 必须不被选中
  const D = await makeStroke('D 近旁未碰墨迹粗笔', -260 + dThick + dMiss, 'xl', 1.5, 'draw', true)
  // F: 远处的细笔, 必须不被选中
  const F = await makeStroke('F 远处细笔', 260, 's', 1, 'solid', false)

  const dragY = -260 + dThick
  const p0 = screenOf(-180, dragY)
  const p1 = screenOf(180, dragY)
  await mouse('mouseMoved', p0.x, p0.y)
  await mouse('mousePressed', p0.x, p0.y)
  let seenA = null
  for (let i = 1; i <= 20; i++) {
    await mouse('mouseMoved', p0.x + ((p1.x - p0.x) * i) / 20, p0.y, { buttons: 1 })
    await sleep(8)
    if (i === 10) {
      seenA = await evJson(`(() => JSON.stringify(window.__editor.getErasingShapeIds()))()`)
    }
  }
  console.log(`A 拖动(距中心线 ${dThick.toFixed(2)}px, 圆环半径 ${ERASER_R}, 墨迹半宽≈${thickHalf.toFixed(2)}): 灰色=`, seenA)
  expect('A 圆环压住粗压感笔墨迹边缘 → 拖动中变灰', seenA.includes(A.id), true)
  expect('D 圆环未碰墨迹(间距 6px) → 不被选中', seenA.includes(D.id), false)
  expect('F 远处形状 → 不被选中', seenA.includes(F.id), false)
  await mouse('mouseReleased', p1.x, p1.y)
  await sleep(150)
  const afterA = await evJson(`(() => { const e = window.__editor; return JSON.stringify({ a: !!e.getShape(${JSON.stringify(A.id)}), d: !!e.getShape(${JSON.stringify(D.id)}), f: !!e.getShape(${JSON.stringify(F.id)}), erasing: e.getErasingShapeIds().length }) })()`)
  console.log('A 松手后:', JSON.stringify(afterA))
  expect('A 松手后整块删除', afterA.a, false)
  expect('D 保留', afterA.d, true)
  expect('F 保留', afterA.f, true)
  expect('松手后灰色提示清空', afterA.erasing, 0)
  const undoA = await evJson(`(() => { const e = window.__editor; e.undo(); return JSON.stringify({ a: !!e.getShape(${JSON.stringify(A.id)}), pts: e.getShape(${JSON.stringify(A.id)})?.props?.segments?.[0]?.points?.length }) })()`)
  expect('A 撤销一步恢复原笔迹', undoA.a, true)
  expect('A 撤销后原始点数完整(41)', undoA.pts, 41)

  // ---------- B: 单击(未移动)压住 solid 笔墨迹边缘 ----------
  const B = await makeStroke('B solid 笔 l*1.2', 160, 'l', 1.2, 'solid', false)
  const cp = screenOf(0, 160 + dSolid)
  await mouse('mouseMoved', cp.x, cp.y)
  await mouse('mousePressed', cp.x, cp.y)
  await sleep(80)
  const clickSeen = await evJson(`(() => JSON.stringify(window.__editor.getErasingShapeIds()))()`)
  console.log(`B 单击(距中心线 ${dSolid.toFixed(2)}px, 半径 ${ERASER_R}, 墨迹半宽≈${solidHalf.toFixed(2)}): 灰色=`, clickSeen)
  expect('B pointerdown 未移动即灰度命中墨迹边缘', clickSeen.includes(B.id), true)
  await mouse('mouseReleased', cp.x, cp.y)
  await sleep(150)
  expect('B 松手后删除', await ev(`!!window.__editor.getShape(${JSON.stringify(B.id)})`), false)
  expect('B 撤销后恢复', await ev(`(() => { const e = window.__editor; e.undo(); return !!e.getShape(${JSON.stringify(B.id)}) })()`), true)

  // ---------- C: 细压感笔(dash='draw', s, scale=1) 边缘命中 ----------
  const C = await makeStroke('C 细压感笔 s', 40, 's', 1, 'draw', true)
  const c0 = screenOf(-180, 40 + dThin)
  const c1 = screenOf(180, 40 + dThin)
  await send('Page.bringToFront')
  await mouse('mouseMoved', c0.x, c0.y)
  await mouse('mousePressed', c0.x, c0.y)
  let seenC = null
  for (let i = 1; i <= 16; i++) {
    await mouse('mouseMoved', c0.x + ((c1.x - c0.x) * i) / 16, c0.y, { buttons: 1 })
    await sleep(8)
    if (i === 8) seenC = await evJson(`(() => JSON.stringify(window.__editor.getErasingShapeIds()))()`)
  }
  console.log(`C 拖动(距中心线 ${dThin.toFixed(2)}px, 半径 ${ERASER_R}, 墨迹半宽≈${thinHalf.toFixed(2)}): 灰色=`, seenC)
  expect('C 细压感笔墨迹边缘命中 → 变灰', seenC.includes(C.id), true)
  expect('C 拖动不误选远处 F', seenC.includes(F.id), false)
  await mouse('mouseReleased', c1.x, c1.y)
  await sleep(150)
  expect('C 松手后删除', await ev(`!!window.__editor.getShape(${JSON.stringify(C.id)})`), false)
  expect('C 撤销后恢复', await ev(`(() => { const e = window.__editor; e.undo(); return !!e.getShape(${JSON.stringify(C.id)}) })()`), true)

  // ---------- 用户原有内容指纹未变 ----------
  const finalFp = await evJson(`(() => {
    const e = window.__editor; const test = new Set(${JSON.stringify(testIds)})
    return JSON.stringify({ fp: e.getCurrentPageShapes().filter(s => !test.has(s.id)).map(s => s.id + '|' + JSON.stringify(s.props) + '|' + JSON.stringify(s.meta || {})).join('\\\\n') })
  })()`)
  expect('用户原有形状 props/meta 完全未变', finalFp.fp === baseline.fingerprint, true)
} catch (err) {
  console.log('✗ 测试异常:', err && err.stack || err)
  fail++
} finally {
  await ev(`(() => {
    const e = window.__editor
    document.querySelector('[data-testid="dsh-eraser-mode-${baseline.mode === 'whole' ? 'whole' : 'partial'}"]')?.click()
    document.querySelector('[data-testid="dsh-eraser-size-${baseline.size || 'm'}"]')?.click()
    const sp = document.querySelector('[data-testid="dsh-eraser-speed-toggle"]')
    if (sp && ${JSON.stringify(baseline.speed)} === '0' && sp.textContent.includes('开')) sp.click()
    if (sp && ${JSON.stringify(baseline.speed)} !== '0' && sp.textContent.includes('关')) sp.click()
    e.setCurrentTool('select')
    const ids = ${JSON.stringify(testIds)}.filter(id => e.getShape(id))
    if (ids.length) e.run(() => e.deleteShapes(ids), { history: 'ignore' })
    try {
      for (const [k, v] of [['dsh-eraser-mode-v1', ${JSON.stringify(baseline.mode)}], ['dsh-eraser-size-v1', ${JSON.stringify(baseline.size)}], ['dsh-eraser-speed-v1', ${JSON.stringify(baseline.speed)}]]) {
        if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v)
      }
    } catch {}
    e.clearHistory()
    return 'ok'
  })()`)
  await ev(`window.__editor.setCamera(${JSON.stringify(baseline.camera)}, { force: true, animation: { duration: 0 } }), 'ok'`)
  await sleep(200)
  const left = await evJson(`(() => { const e = window.__editor; return JSON.stringify({ count: e.getCurrentPageShapes().length, leftovers: ${JSON.stringify(testIds)}.filter(id => !!e.getShape(id)).length, tool: e.getCurrentToolId() }) })()`)
  console.log('清理后:', JSON.stringify(left))
  expect('清理后形状数恢复基线', left.count, baseline.count)
  expect('无测试形状残留', left.leftovers, 0)
  expect('工具还原为 select', left.tool, 'select')
  const camAfter = await evJson(`(() => { const c = window.__editor.getCamera(); return JSON.stringify({ x: c.x, y: c.y, z: c.z }) })()`)
  expect('相机还原', `${camAfter.x.toFixed(2)},${camAfter.y.toFixed(2)},${camAfter.z.toFixed(2)}`, `${baseline.camera.x.toFixed(2)},${baseline.camera.y.toFixed(2)},${baseline.camera.z.toFixed(2)}`)
  ws.close()
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
  process.exit(fail > 0 ? 1 : 0)
}
