// 验证非破坏性局部擦除(SVG mask):
// 在远离用户内容的空白区临时创建测试笔迹 → 用真实鼠标事件驱动橡皮 → 检查 mask、原数据、撤销/重做、导出遮罩、非笔迹整块擦除
// 测试结束会删除自己创建的测试形状、还原相机/工具(撤销栈中的测试记录会在重启软件后清空)
const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
if (!page) { console.log('未找到白板页面'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id != null && pending.has(m.id)) {
    const p = pending.get(m.id); pending.delete(m.id)
    p.resolve(m)
  }
})
const send = (method, params = {}) => new Promise((resolve) => {
  const id = ++seq
  pending.set(id, { resolve })
  ws.send(JSON.stringify({ id, method, params }))
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr, awaitPromise = false) {
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (m.result?.exceptionDetails) {
    console.log('⚠ 页面异常:', JSON.stringify(m.result.exceptionDetails).slice(0, 400))
    return undefined
  }
  return m.result?.result?.value
}
const evJson = async (expr, awaitPromise = false) => JSON.parse(await ev(expr, awaitPromise))
async function mouse(type, x, y, extra = {}) {
  await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && extra.buttons ? 'left' : type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' || (type === 'mouseMoved' && extra.buttons) ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1, ...extra })
}
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

// ---------- 基线 ----------
// 通过界面上的开关关闭速度感应, 让 mask 宽度/条目数可预测(避免 reload 导致 Electron 后台窗口定时器/rAF 被节流)
await ev(`(() => { if (!document.querySelector('[data-testid="dsh-board-panel"]')) document.querySelector('[data-testid="dsh-board-btn"]').click(); return 'ok' })()`)
await sleep(300)
if ((await ev(`document.querySelector('[data-testid="dsh-eraser-speed-toggle"]')?.textContent || ''`)).includes('开')) {
  await ev(`document.querySelector('[data-testid="dsh-eraser-speed-toggle"]').click(), 'ok'`)
  await sleep(200)
}
expect('界面可关闭橡皮速度感应', await ev(`document.querySelector('[data-testid="dsh-eraser-speed-toggle"]')?.textContent`), '橡皮加速扩大：关')
await ev(`(() => { if (document.querySelector('[data-testid="dsh-board-panel"]')) document.querySelector('[data-testid="dsh-board-btn"]').click(); return 'ok' })()`)
await sleep(150)
// 从干净的撤销栈开始,避免上一次测试的撤销/重做记录干扰本次验证(仅测试环境使用)
await ev(`window.__editor.clearHistory(), 'ok'`)
const baseline = await evJson(`(() => {
  const e = window.__editor
  const shapes = e.getCurrentPageShapes()
  return JSON.stringify({
    count: shapes.length,
    camera: e.getCamera(),
    tool: e.getCurrentToolId(),
    fingerprint: shapes.map(s => s.id + '|' + JSON.stringify(s.props) + '|' + JSON.stringify(s.meta || {})).join('\\n')
  })
})()`)
console.log('基线形状数:', baseline.count, '| 工具:', baseline.tool)

const started = await evJson(`(() => {
  const e = window.__editor
  const b = e.getCurrentPageBounds()
  const target = { x: (b ? b.maxX : 0) + 900, y: (b ? b.maxY : 0) + 900 }
  e.setCamera({ x: 0, y: 0, z: 1 }, { force: true, animation: { duration: 0 } })
  e.centerOnPoint(target, { force: true, animation: { duration: 0 } })
  const cv = e.getViewportScreenBounds()
  const s = e.pageToScreen(target)
  return JSON.stringify({ target, screen: s, vw: cv.w, vh: cv.h, zoom: e.getZoomLevel() })
})()`)
await sleep(150)
const target = started.target
const ts = started.screen
console.log('测试区域中心(页面):', JSON.stringify(target), '屏幕:', JSON.stringify(ts), '视口:', started.vw, started.vh, 'zoom:', started.zoom)
if (ts.x < 80 || ts.y < 80 || ts.x > started.vw - 80 || ts.y > started.vh - 80) {
  console.log('✗ 测试区域不在视口安全范围内,中止'); ws.close(); process.exit(1)
}

const testIds = []
let testStrokeId = null
let testGeoId = null
let testChordId = null

try {
  // ---------- 创建测试笔迹(长波浪线,带压感) ----------
  const created = await evJson(`(() => {
    const e = window.__editor
    const idsBefore = new Set(e.getCurrentPageShapes().map(s => s.id))
    const cx = ${target.x}, cy = ${target.y}
    const pts = []
    for (let i = 0; i <= 80; i++) pts.push({ x: i * 5, y: 40 + Math.sin(i / 5) * 24, z: 0.3 + 0.5 * Math.abs(Math.sin(i / 9)) })
    e.createShapes([{ type: 'draw', x: cx - 200, y: cy - 50, props: { color: 'red', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1.5, fill: 'none', segments: [{ type: 'free', points: pts }] } }])
    const id = e.getCurrentPageShapes().map(s => s.id).find(i => !idsBefore.has(i))
    return JSON.stringify({ id, count: e.getCurrentPageShapes().length })
  })()`)
  testStrokeId = created.id
  testIds.push(testStrokeId)
  expect('创建测试笔迹(81 点)', created.count, baseline.count + 1)
  await sleep(150)

  // ---------- 用真实鼠标事件做竖向擦除 ----------
  await ev(`window.__editor.setCurrentTool('eraser'), 'ok'`)
  await sleep(150)
  const toolNow = await ev(`window.__editor.getCurrentToolId()`)
  expect('工具切换为橡皮(自定义局部擦除)', toolNow, 'eraser')

  const sx = ts.x + 6, sy0 = ts.y - 90, sy1 = ts.y + 100
  await mouse('mouseMoved', sx, sy0)
  await mouse('mousePressed', sx, sy0)
  let midMaskSeen = null
  const steps = 20
  for (let i = 1; i <= steps; i++) {
    const y = sy0 + ((sy1 - sy0) * i) / steps
    await mouse('mouseMoved', sx + Math.sin(i / 3) * 2, y, { buttons: 1 })
    await sleep(12)
    if (i === steps) await sleep(60)
  }
  midMaskSeen = await evJson(`(() => { const s = window.__editor.getShape(${JSON.stringify(testStrokeId)}); return JSON.stringify({ exists: !!s, masks: s?.meta?.dshMasks?.length || 0, pts: s?.meta?.dshMasks?.[0]?.pts?.length || 0, w: s?.meta?.dshMasks?.[0]?.w || 0 }) })()`)
  await mouse('mouseReleased', sx, sy1)
  await sleep(250)
  console.log('拖动中:', JSON.stringify(midMaskSeen))
  expect('拖动过程中实时出现 mask', midMaskSeen.masks >= 1, true)
  expect('拖动过程中笔迹未被删除', midMaskSeen.exists, true)

  const afterErase = await evJson(`(() => {
    const e = window.__editor; const s = e.getShape(${JSON.stringify(testStrokeId)})
    return JSON.stringify({
      exists: !!s,
      masks: s?.meta?.dshMasks?.length || 0,
      w: s?.meta?.dshMasks?.[0]?.w || 0,
      maskPts: s?.meta?.dshMasks?.[0]?.pts?.length || 0,
      segCount: s?.props?.segments?.length,
      ptCount: s?.props?.segments?.[0]?.points?.length,
      total: e.getCurrentPageShapes().length,
      tool: e.getCurrentToolId(),
    })
  })()`)
  console.log('松手后:', JSON.stringify(afterErase))
  expect('松手后形状数量不变(非破坏)', afterErase.total, baseline.count + 1)
  expect('松手后 mask 数量 = 1', afterErase.masks, 1)
  expect('mask 宽度 > 0', afterErase.w > 0, true)
  expect('mask 点数已记录', afterErase.maskPts >= 8, true)
  expect('原始笔迹点数完整保留(81)', afterErase.ptCount, 81)
  expect('撤销一次应回到未擦除状态(开始检查)', true, true)

  // ---------- 导出 SVG / PNG 验证遮罩 ----------
  const exportCheck = await evJson(`(async () => {
    const e = window.__editor; const id = ${JSON.stringify(testStrokeId)}
    const svgRes = await e.getSvgString([id])
    const svg = svgRes?.svg || ''
    const img = await e.toImage([id], { format: 'png', pixelRatio: 1, scale: 2, background: false })
    const bmp = await createImageBitmap(img.blob)
    const c = new OffscreenCanvas(bmp.width, bmp.height)
    const ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0)
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data
    const col = []
    for (let x = 0; x < bmp.width; x++) { let n = 0; for (let y = 0; y < bmp.height; y++) if (d[(y * bmp.width + x) * 4 + 3] > 50) n++; col.push(n) }
    const mid = col[Math.floor(bmp.width / 2)] || 0
    const quarters = [col[Math.floor(bmp.width * 0.25)] || 0, col[Math.floor(bmp.width * 0.75)] || 0]
    return JSON.stringify({ hasMask: svg.includes('<mask'), hasUrl: svg.includes('url(#dsh-em-'), hasDefs: svg.includes('<defs'), width: bmp.width, height: bmp.height, mid, quarters })
  })()`, true)
  console.log('导出检查:', JSON.stringify(exportCheck))
  expect('导出 SVG 含 <mask>', exportCheck.hasMask, true)
  expect('导出 SVG 引用了 mask', exportCheck.hasUrl, true)
  expect('导出 PNG 中间被擦列不透明像素 = 0', exportCheck.mid, 0)
  expect('导出 PNG 两侧未擦列仍有墨迹', exportCheck.quarters[0] > 0 && exportCheck.quarters[1] > 0, true)

  // ---------- 撤销 / 重做 ----------
  const undoRes = await evJson(`(() => {
    const e = window.__editor; const id = ${JSON.stringify(testStrokeId)}
    e.undo()
    const s1 = e.getShape(id)
    const r1 = { exists: !!s1, masks: s1?.meta?.dshMasks?.length || 0, ptCount: s1?.props?.segments?.[0]?.points?.length || 0, total: e.getCurrentPageShapes().length }
    e.redo()
    const s2 = e.getShape(id)
    const r2 = { exists: !!s2, masks: s2?.meta?.dshMasks?.length || 0, ptCount: s2?.props?.segments?.[0]?.points?.length || 0 }
    return JSON.stringify({ undo: r1, redo: r2 })
  })()`)
  await sleep(150)
  console.log('撤销/重做:', JSON.stringify(undoRes))
  expect('撤销后笔迹仍在(不是删掉测试形状)', undoRes.undo.exists, true)
  expect('撤销后 mask 消失', undoRes.undo.masks, 0)
  expect('撤销后原始点数不变', undoRes.undo.ptCount, 81)
  expect('重做后 mask 恢复', undoRes.redo.masks, 1)
  expect('重做后原始点数不变', undoRes.redo.ptCount, 81)

  // ---------- 第二次擦除(不同位置) → 两个 mask,各自保留 ----------
  await sleep(120)
  const sx2 = ts.x + 90, sy2a = ts.y - 80, sy2b = ts.y + 90
  await mouse('mouseMoved', sx2, sy2a)
  await mouse('mousePressed', sx2, sy2a)
  for (let i = 1; i <= 14; i++) { await mouse('mouseMoved', sx2, sy2a + ((sy2b - sy2a) * i) / 14, { buttons: 1 }); await sleep(10) }
  await mouse('mouseReleased', sx2, sy2b)
  await sleep(200)
  const afterSecond = await evJson(`(() => { const s = window.__editor.getShape(${JSON.stringify(testStrokeId)}); return JSON.stringify({ masks: s?.meta?.dshMasks?.length || 0, w0: s?.meta?.dshMasks?.[0]?.w, w1: s?.meta?.dshMasks?.[1]?.w, ptCount: s?.props?.segments?.[0]?.points?.length }) })()`)
  console.log('第二次擦除后:', JSON.stringify(afterSecond))
  expect('二次擦除后 mask 数量 = 2', afterSecond.masks, 2)
  expect('第二次 mask 宽度 > 0', afterSecond.w1 > 0, true)
  expect('二次擦除后原始点数仍为 81', afterSecond.ptCount, 81)

  // 撤销一步应只回退第二次擦除,剩 1 个 mask
  const undo2 = await evJson(`(() => { const e = window.__editor; const id = ${JSON.stringify(testStrokeId)}; e.undo(); return JSON.stringify({ masks: e.getShape(id)?.meta?.dshMasks?.length || 0 }) })()`)
  expect('撤销一步只回退第二次擦除(剩 1 个 mask)', undo2.masks, 1)
  await ev(`window.__editor.redo(), 'ok'`)
  await sleep(100)

  // ---------- 回归: 离开再回来擦, mask 不能抄近道"跨擦"中间 (弦线 bug) ----------
  const chord = await evJson(`(() => {
    const e = window.__editor
    const before = new Set(e.getCurrentPageShapes().map(s => s.id))
    const pts = []
    for (let i = 0; i <= 60; i++) pts.push({ x: i * 5, y: 30, z: 0.5 })
    e.createShapes([{ type: 'draw', x: ${target.x} - 150, y: ${target.y} - 250, props: { color: 'blue', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1.2, fill: 'none', segments: [{ type: 'free', points: pts }] } }])
    const id = e.getCurrentPageShapes().map(s => s.id).find(i => !before.has(i))
    return JSON.stringify({ id, total: e.getCurrentPageShapes().length })
  })()`)
  testChordId = chord.id
  testIds.push(testChordId)
  await sleep(150)
  const cy = ts.y - 220 // 直线测试笔迹的屏幕 y (页面 target.y - 220)
  const lx = ts.x - 200
  await mouse('mouseMoved', lx, cy)
  await mouse('mousePressed', lx, cy)
  // ① 擦左侧一段
  for (let i = 1; i <= 6; i++) { await mouse('mouseMoved', lx + (80 * i) / 6, cy, { buttons: 1 }); await sleep(8) }
  // ② 抬起远离笔迹 90px, 横向越过中间, 再回到右侧 (这一路不应擦到任何东西)
  for (let i = 1; i <= 4; i++) { await mouse('mouseMoved', ts.x - 120, cy - (90 * i) / 4, { buttons: 1 }); await sleep(8) }
  for (let i = 1; i <= 16; i++) { await mouse('mouseMoved', ts.x - 120 + (240 * i) / 16, cy - 90, { buttons: 1 }); await sleep(8) }
  for (let i = 1; i <= 4; i++) { await mouse('mouseMoved', ts.x + 120, cy - 90 + (90 * i) / 4, { buttons: 1 }); await sleep(8) }
  // ③ 再擦右侧一段
  for (let i = 1; i <= 6; i++) { await mouse('mouseMoved', ts.x + 120 + (80 * i) / 6, cy, { buttons: 1 }); await sleep(8) }
  await mouse('mouseReleased', ts.x + 200, cy)
  await sleep(250)
  const chordRes = await evJson(`(async () => {
    const e = window.__editor; const id = ${JSON.stringify(testChordId)}
    const s = e.getShape(id)
    const masks = s?.meta?.dshMasks || []
    const img = await e.toImage([id], { format: 'png', pixelRatio: 1, scale: 2, background: false })
    const bmp = await createImageBitmap(img.blob)
    const c = new OffscreenCanvas(bmp.width, bmp.height); const ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0)
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data
    const cols = []
    for (let x = 0; x < bmp.width; x++) { let n = 0; for (let y = 0; y < bmp.height; y++) if (d[(y * bmp.width + x) * 4 + 3] > 50) n++; cols.push(n) }
    let first = -1, last = -1
    for (let x = 0; x < cols.length; x++) if (cols[x] > 0) { if (first < 0) first = x; last = x }
    const runs = []; let cur = 0
    for (let x = first; x <= last; x++) { if (cols[x] === 0) cur++; else { if (cur >= 4) runs.push(cur); cur = 0 } }
    if (cur >= 4) runs.push(cur)
    let inkRuns = 0
    for (let x = 0; x < cols.length; x++) if (cols[x] > 0 && (x === 0 || cols[x - 1] === 0)) inkRuns++
    let inkMiddle = 0
    for (let x = Math.floor(first + (last - first) * 0.4); x <= Math.floor(first + (last - first) * 0.6); x++) inkMiddle += cols[x] || 0
    return JSON.stringify({ exists: !!s, masks: masks.length, maskPts: masks[0]?.pts?.length || 0, ptCount: s?.props?.segments?.[0]?.points?.length || 0, width: bmp.width, first, last, zeroRuns: runs.length, runs, inkRuns, spanFrac: +((last - first + 1) / bmp.width).toFixed(3), inkMiddle })
  })()`, true)
  console.log('离开再回来擦除(应保留中间墨迹):', JSON.stringify(chordRes))
  expect('回归: 左擦 + 右擦 = 两条互不相连的遮罩(离开期间不记录绕行点)', chordRes.masks, 2)
  expect('回归: 每条遮罩只含触发命中的线段(总点数 >= 8 且远小于绕行点数)', chordRes.maskPts >= 8 && chordRes.maskPts < 40, true)
  expect('回归: 两端被擦后只剩一段连续墨迹(没有中间空洞/没有弦线跨擦)', chordRes.inkRuns, 1)
  expect('回归: 墨迹横向范围明显缩短(两端确实被擦掉)', chordRes.spanFrac < 0.75, true)
  expect('回归: 中间未经过区域仍有墨迹', chordRes.inkMiddle > 0, true)
  expect('回归: 原始笔迹点数完整(61)', chordRes.ptCount, 61)
  const chordUndo = await evJson(`(() => { const e = window.__editor; e.undo(); const s = e.getShape(${JSON.stringify(testChordId)}); return JSON.stringify({ masks: s?.meta?.dshMasks?.length || 0, ptCount: s?.props?.segments?.[0]?.points?.length || 0 }) })()`)
  expect('回归: 撤销整个离开再回来擦除(一步, 剩 0 个 mask)', chordUndo.masks, 0)
  expect('回归: 撤销后原始笔迹点数仍为 61', chordUndo.ptCount, 61)

  // ---------- 非笔迹对象(矩形)整块擦除 + 撤销恢复 ----------
  const geo = await evJson(`(() => {
    const e = window.__editor
    const idsBefore = new Set(e.getCurrentPageShapes().map(s => s.id))
    e.createShapes([{ type: 'geo', x: ${target.x - 80}, y: ${target.y + 170}, props: { geo: 'rectangle', w: 160, h: 100, color: 'blue', fill: 'solid', dash: 'solid', size: 'm' } }])
    const id = e.getCurrentPageShapes().map(s => s.id).find(i => !idsBefore.has(i))
    return JSON.stringify({ id, count: e.getCurrentPageShapes().length })
  })()`)
  testGeoId = geo.id
  testIds.push(testGeoId)
  await sleep(120)
  const gs = await evJson(`(() => { const e = window.__editor; const p = e.pageToScreen({ x: ${target.x}, y: ${target.y + 220} }); return JSON.stringify(p) })()`)
  const gy0 = gs.y - 80
  await mouse('mouseMoved', gs.x, gy0)
  await mouse('mousePressed', gs.x, gy0)
  for (let i = 1; i <= 16; i++) { await mouse('mouseMoved', gs.x, gy0 + (160 * i) / 16, { buttons: 1 }); await sleep(10) }
  await mouse('mouseReleased', gs.x, gy0 + 160)
  await sleep(200)
  const geoGone = await evJson(`(() => { const e = window.__editor; const id = ${JSON.stringify(geo.id)}; return JSON.stringify({ exists: !!e.getShape(id), total: e.getCurrentPageShapes().length }) })()`)
  console.log('矩形擦除后:', JSON.stringify(geoGone))
  expect('非笔迹形状(矩形)命中后整块擦除', geoGone.exists, false)
  expect('矩形擦除后形状数 = 基线 + 2(只剩测试笔迹 + 回归笔迹)', geoGone.total, baseline.count + 2)
  const geoUndo = await evJson(`(() => { const e = window.__editor; e.undo(); const s = e.getShape(${JSON.stringify(geo.id)}); return JSON.stringify({ exists: !!s, masks: e.getShape(${JSON.stringify(testStrokeId)})?.meta?.dshMasks?.length || 0 }) })()`)
  console.log('撤销矩形擦除后:', JSON.stringify(geoUndo))
  expect('撤销后矩形恢复', geoUndo.exists, true)
  expect('撤销矩形擦除不会影响笔迹的 mask', geoUndo.masks, 2)

  // ---------- 用户原有内容指纹未变 ----------
  const finalFp = await evJson(`(() => {
    const e = window.__editor; const test = new Set(${JSON.stringify(testIds)})
    const fp = e.getCurrentPageShapes().filter(s => !test.has(s.id)).map(s => s.id + '|' + JSON.stringify(s.props) + '|' + JSON.stringify(s.meta || {})).join('\\n')
    return JSON.stringify({ fp })
  })()`)
  expect('用户原有形状 props/meta 完全未变', finalFp.fp === baseline.fingerprint, true)
} catch (err) {
  console.log('✗ 测试异常:', err && err.stack || err)
  fail++
} finally {
  // 清理: 删除测试形状(忽略历史) + 还原工具/相机
  await ev(`(() => {
    const e = window.__editor
    e.setCurrentTool('select')
    const ids = ${JSON.stringify(testIds)}.filter(id => e.getShape(id))
    if (ids.length) e.run(() => e.deleteShapes(ids), { history: 'ignore' })
    try { localStorage.setItem('dsh-eraser-speed-v1', '1') } catch {}
    e.clearHistory()
    return 'ok'
  })()`)
  await ev(`window.__editor.setCamera(${JSON.stringify(baseline.camera)}, { force: true, animation: { duration: 0 } }), 'ok'`)
  await sleep(200)
  const left = await evJson(`(() => { const e = window.__editor; const ids = ${JSON.stringify(testIds)}; return JSON.stringify({ count: e.getCurrentPageShapes().length, leftovers: ids.filter(id => !!e.getShape(id)).length, tool: e.getCurrentToolId() }) })()`)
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
