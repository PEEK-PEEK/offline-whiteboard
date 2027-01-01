// 验证 v1.3.1 渲染与擦除引擎（瓦片 Canvas + 页面级擦除痕 dsh-erase）
// 所有测试在临时新建的白板里进行，结束时删除临时白板并恢复原白板列表/工具/视角，不碰用户内容。
const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
if (!page) { console.log('未找到白板页面'); process.exit(1) }
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
})
const send = (method, params = {}) => Promise.race([
  new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })) }),
  new Promise((res) => setTimeout(() => res({ timeout: true }), 12000)),
])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr, awaitPromise = true) {
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (m.timeout) return undefined
  if (m.result?.exceptionDetails) { console.log('⚠ 页面异常:', m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text); return undefined }
  return m.result?.result?.value
}
const evJson = async (expr, ap = true) => { try { const v = await ev(expr, ap); return JSON.parse(v) } catch { return undefined } }
async function focusPage() { await send('Page.bringToFront'); try { await send('Emulation.setFocusEmulationEnabled', { enabled: true }) } catch {} await sleep(180) }
async function mouse(type, x, y, buttons = 0) {
  await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 })
}
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

await send('Runtime.enable')
await focusPage()

// ---- 基线（不修改用户白板） ----
const baseBoardsRaw = await ev(`localStorage.getItem('dsh-boards-v1')`, false)
const baseBoards = JSON.parse(baseBoardsRaw)
const baseFirstBoardShapes = await ev(`window.__editor.getCurrentPageShapes().length`, false)

await ev(`(() => { if (!document.querySelector('[data-testid="dsh-board-panel"]')) window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'boards' })); return 'ok' })()`, false)
await sleep(250)
await ev(`document.querySelector('[data-testid="dsh-new-board"]').click(), 'ok'`, false)
await sleep(2600)
const tempBoard = JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`, false)).find((b) => !baseBoards.some((x) => x.id === b.id))
console.log('临时白板:', tempBoard?.id)

// 像素采样辅助
await ev(`(() => {
  window.__alphaAt = (px, py) => {
    const e = window.__editor
    const canv = document.querySelector('.dsh-ink-canvas')
    if (!canv) return 0
    const rect = canv.getBoundingClientRect()
    if (!rect.width || !rect.height) return 0
    const s = e.pageToScreen({ x: px, y: py })
    if (s.x < rect.left || s.x > rect.right || s.y < rect.top || s.y > rect.bottom) return 0
    const bx = Math.max(2, Math.min(canv.width - 3, Math.round((s.x - rect.left) * canv.width / rect.width)))
    const by = Math.max(2, Math.min(canv.height - 3, Math.round((s.y - rect.top) * canv.height / rect.height)))
    const ctx = canv.getContext('2d')
    const img = ctx.getImageData(bx - 2, by - 2, 5, 5).data
    let best = 0
    for (let i = 3; i < img.length; i += 4) if (img[i] > best) best = img[i]
    return best
  }
  return 'ok'
})()`, false)

const helpers = {
  info: `(() => { const e = window.__editor; const sh = e.getCurrentPageShapes(); const er = sh.filter(s => s.type === 'dsh-erase'); let strokeCount = 0; for (const x of er) { try { strokeCount += JSON.parse(x.props.data).strokes.length } catch {} } return JSON.stringify({ total: sh.length, draw: sh.filter(s => s.type === 'draw').length, erase: er.length, eraseStrokes: strokeCount, legacyMasks: sh.filter(s => s.meta && s.meta.dshMasks && s.meta.dshMasks.length).length, erasing: e.getErasingShapeIds().length }) })()`,
  alpha: (pts) => `JSON.stringify([${pts.map(([x, y]) => `window.__alphaAt(${x},${y})`).join(',')}])`,
}

let testIds = []
try {
  // 视角：页面 (150,80) 位于屏幕 (150,80) -> setCamera x=-150,y=-80,z=1
  await ev(`(() => { const e = window.__editor; e.setCurrentTool('select'); e.setCamera({ x: -150, y: -80, z: 1 }, { force: true, animation: { duration: 0 } }); e.clearHistory(); return 'ok' })()`, false)
  await sleep(200)

  // 创建两条长横线：y=180 (x 200..800)，y=420 (x 200..800)
  testIds = JSON.parse(await ev(`(() => { const e = window.__editor; const before = new Set(e.getCurrentPageShapes().map(s => s.id)); function mk() { return Array.from({ length: 41 }, (_, i) => ({ x: i * 15, y: Math.sin(i) * 1.2, z: 0.5 })) } e.createShapes([ { type: 'draw', x: 200, y: 180, props: { color: 'black', size: 'xl', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: mk() }] } }, { type: 'draw', x: 200, y: 420, props: { color: 'red', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: mk() }] } } ]); return JSON.stringify(e.getCurrentPageShapes().map(s => s.id).filter(id => !before.has(id))) })()`, false))
  await sleep(650)
  const initA = JSON.parse(await ev(helpers.alpha([[380, 180], [380, 420], [260, 180]]), false))
  expect('初始笔迹可见', initA.map((v) => v > 100).join(','), 'true,true,true')

  // ---- 1) 局部擦除：擦掉 x=380 一列 ----
  await ev(`(() => { window.__editor.setCurrentTool('eraser'); return 'ok' })()`, false)
  await sleep(350)
  await ev(`(() => { const b = document.querySelector('[data-testid="dsh-eraser-mode-partial"]'); if (b) b.click(); const s = document.querySelector('[data-testid="dsh-eraser-size-m"]'); if (s) s.click(); return 'ok' })()`, false)
  await sleep(150)
  await focusPage()
  const p1 = await evJson(`JSON.stringify(window.__editor.pageToScreen({ x: 380, y: 145 }))`, false)
  const p2 = await evJson(`JSON.stringify(window.__editor.pageToScreen({ x: 380, y: 450 }))`, false)
  await mouse('mouseMoved', p1.x, p1.y, 0); await mouse('mousePressed', p1.x, p1.y, 1)
  for (let i = 1; i <= 16; i++) { await mouse('mouseMoved', p1.x, p1.y + ((p2.y - p1.y) * i) / 16, 1); await sleep(12) }
  await mouse('mouseReleased', p2.x, p2.y, 0)
  await sleep(350)
  const s1 = await evJson(helpers.info, false)
  expect('局部擦除产生 1 个擦除痕形状、不产生 legacy meta', `${s1.erase}/${s1.legacyMasks}`, '1/0')
  expect('局部擦除后原笔迹未被切割或删除', s1.draw, 2)
  const a1 = JSON.parse(await ev(helpers.alpha([[380, 180], [380, 420], [260, 180], [700, 420], [500, 180]]), false))
  expect('擦除处像素清空', `${a1[0]}/${a1[1]}`, '0/0')
  expect('未擦处像素保留', `${a1[2] > 100}/${a1[3] > 100}/${a1[4] > 100}`, 'true/true/true')

  // 导出 SVG/PNG 应用擦除痕
  const ex = await evJson(`(async () => { const e = window.__editor; const id = ${JSON.stringify(testIds[0])}; const svg = await e.getSvgString([id]); const img = await e.toImage([id], { format: 'png', pixelRatio: 1, scale: 2, background: false }); const bmp = await createImageBitmap(img.blob); const c = new OffscreenCanvas(bmp.width, bmp.height); const ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0); const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data; let runs = 0, prev = false; for (let x = 0; x < bmp.width; x++) { let n = 0; for (let y = 0; y < bmp.height; y++) if (d[(y * bmp.width + x) * 4 + 3] > 50) n++; if (n > 0) { if (!prev) runs++; prev = true } else prev = false } return JSON.stringify({ mask: svg.svg.includes('<mask') && svg.svg.includes('url(#dsh-em-'), runs }) })()`, true)
  expect('导出 SVG 含遮罩、导出 PNG 断为两段', `${ex.mask}/${ex.runs}`, 'true/2')

  // 撤销/重做
  await ev(`window.__editor.undo(), 'ok'`, false); await sleep(350)
  const uA = JSON.parse(await ev(helpers.alpha([[380, 180], [380, 420]]), false))
  const uI = await evJson(helpers.info, false)
  expect('撤销移除擦除痕并恢复原像素', `${uI.erase}/${uA[0] > 100}/${uA[1] > 100}`, '0/true/true')
  await ev(`window.__editor.redo(), 'ok'`, false); await sleep(350)
  const rA = JSON.parse(await ev(helpers.alpha([[380, 180], [380, 420]]), false))
  expect('重做再次擦除', `${rA[0]}/${rA[1]}`, '0/0')

  // ---- 2) 两次按下擦除 = 两步撤销 ----
  const pressAt = async (x, y0, y1) => {
    const a = await evJson(`JSON.stringify(window.__editor.pageToScreen({ x: ${x}, y: ${y0} }))`, false)
    const b = await evJson(`JSON.stringify(window.__editor.pageToScreen({ x: ${x}, y: ${y1} }))`, false)
    await mouse('mouseMoved', a.x, a.y, 0); await mouse('mousePressed', a.x, a.y, 1)
    for (let i = 1; i <= 12; i++) { await mouse('mouseMoved', a.x, a.y + ((b.y - a.y) * i) / 12, 1); await sleep(12) }
    await mouse('mouseReleased', b.x, b.y, 0); await sleep(300)
  }
  await pressAt(560, 145, 450)
  const s2 = await evJson(helpers.info, false)
  expect('第二次按下擦除后共有 2 个独立擦除痕（一次按下=一步撤销）', s2.erase, 2)
  await ev(`window.__editor.undo(), 'ok'`, false); await sleep(350)
  const u2 = await evJson(helpers.info, false)
  const u2A = JSON.parse(await ev(helpers.alpha([[380, 180], [560, 180]]), false))
  expect('撤销一次只还原第二次擦除（第一次仍擦除）', `${u2.erase}/${u2A[0]}/${u2A[1] > 100}`, '1/0/true')
  await ev(`window.__editor.undo(), 'ok'`, false); await sleep(350)

  // ---- 3) 离开再回来擦（同一次按下）：中间未碰区域不能被弦线跨擦 ----
  // 使用短直线 (x 200..800, y=300) 便于测量
  const shortId = await ev(`(() => { const e = window.__editor; const id = 'shape:test-line-300'; e.createShapes([{ id, type: 'draw', x: 200, y: 300, props: { color: 'blue', size: 'm', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1, fill: 'none', segments: [{ type: 'free', points: Array.from({ length: 31 }, (_, i) => ({ x: i * 20, y: 0, z: 0.5 })) }] } }]); return id })()`, false)
  await sleep(400)
  const c1 = await evJson(`JSON.stringify(window.__editor.pageToScreen({ x: 240, y: 300 }))`, false)
  await mouse('mouseMoved', c1.x, c1.y, 0); await mouse('mousePressed', c1.x, c1.y, 1)
  // 左端擦一小段
  for (let i = 1; i <= 4; i++) { await mouse('mouseMoved', c1.x + i * 5, c1.y, 1); await sleep(12) }
  // 离开笔迹向上 100px，横向越过中间再回来
  for (let i = 1; i <= 4; i++) { await mouse('mouseMoved', c1.x + 20, c1.y - i * 25, 1); await sleep(8) }
  for (let i = 1; i <= 14; i++) { await mouse('mouseMoved', c1.x + 20 + i * 26, c1.y - 100, 1); await sleep(8) }
  for (let i = 1; i <= 4; i++) { await mouse('mouseMoved', c1.x + 384, c1.y - 100 + i * 25, 1); await sleep(8) }
  // 右端擦一小段
  for (let i = 1; i <= 4; i++) { await mouse('mouseMoved', c1.x + 384 + i * 5, c1.y, 1); await sleep(12) }
  await mouse('mouseReleased', c1.x + 404, c1.y, 0); await sleep(400)
  const chordA = JSON.parse(await ev(helpers.alpha([[250, 300], [400, 300], [520, 300], [624, 300]]), false))
  console.log('chord pixels [leftErased, mid1, mid2, rightErased]:', chordA)
  expect('离开再回来：两端被擦除', `${chordA[0]}/${chordA[3]}`, '0/0')
  expect('离开再回来：中间未擦区域保留（无弦线跨擦）', `${chordA[1] > 100}/${chordA[2] > 100}`, 'true/true')
  await ev(`window.__editor.undo(), 'ok'`, false); await sleep(300)
  await ev(`(() => { const e = window.__editor; const s = e.getShape(${JSON.stringify(shortId)}); if (s) e.deleteShapes([s.id]); return 'ok' })()`, false)

  // ---- 4) 整条擦光自动删除 ----
  const tinyId = await ev(`(() => { const e = window.__editor; const id = 'shape:test-tiny'; e.createShapes([{ id, type: 'draw', x: 300, y: 520, props: { color: 'green', size: 's', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1, fill: 'none', segments: [{ type: 'free', points: Array.from({ length: 9 }, (_, i) => ({ x: i * 5, y: 0, z: 0.5 })) }] } }]); return id })()`, false)
  await sleep(350)
  await ev(`(() => { const b = document.querySelector('[data-testid="dsh-eraser-size-xl"]'); if (b) b.click(); return 'ok' })()`, false)
  await sleep(120)
  await pressAt(320, 490, 550)
  await sleep(250)
  const tinyGone = await ev(`!!window.__editor.getShape(${JSON.stringify(tinyId)})`, false)
  expect('整条被擦光的小笔迹直接删除（不留隐藏形状）', tinyGone, false)
  await ev(`window.__editor.undo(), 'ok'`, false); await sleep(350)
  const tinyBack = await evJson(`(() => { const s = window.__editor.getShape(${JSON.stringify(tinyId)}); return JSON.stringify({ exists: !!s, meta: s && s.meta ? Object.keys(s.meta).length : -1 }) })()`, false)
  expect('撤销恢复被整条擦光的小笔迹（无遮罩 meta）', `${tinyBack.exists}/${tinyBack.meta}`, 'true/0')
  await ev(`window.__editor.redo(), 'ok'`, false); await sleep(200)
  await ev(`(() => { window.__editor.redo(); const e = window.__editor; const b = document.querySelector('[data-testid="dsh-eraser-size-m"]'); if (b) b.click(); return 'ok' })()`, false)

  // ---- 5) 移动笔迹：擦除痕留在页面原位（纸张语义） ----
  // 用一条专门的测试线，先单独擦一刀，再移动它：确认擦除痕是页面坐标（不随笔迹走）
  await ev(`(() => { const b = document.querySelector('[data-testid="dsh-eraser-size-m"]'); if (b) b.click(); return 'ok' })()`, false)
  await sleep(120)
  const mvId = await ev(`(() => { const e = window.__editor; const id = 'shape:test-move-line'; e.createShapes([{ id, type: 'draw', x: 200, y: 100, props: { color: 'black', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1.5, fill: 'none', segments: [{ type: 'free', points: Array.from({ length: 31 }, (_, i) => ({ x: i * 20, y: 0, z: 0.5 })) }] } }]); return id })()`, false)
  await sleep(300)
  await pressAt(440, 70, 130)
  await sleep(250)
  await ev(`(() => { const e = window.__editor; const s = e.getShape(${JSON.stringify(mvId)}); e.updateShape({ id: s.id, type: 'draw', y: s.y + 150 }); return 'ok' })()`, false)
  await sleep(500)
  const mvA = JSON.parse(await ev(helpers.alpha([[440, 250], [300, 250]]), false))
  expect('纸张语义：竖直移动笔迹后，页面擦除痕留在原位（新位置 x=440 有墨）', `${mvA[0] > 100}`, 'true')
  expect('移动笔迹后其他位置 x=300 也有墨（瓦片重绘正常）', `${mvA[1] > 100}`, 'true')

  // ---- 6) 鼠标书写实时可见与增量烘焙 ----
  await ev(`(() => { window.__editor.setCurrentTool('draw'); return 'ok' })()`, false)
  await sleep(250)
  await focusPage()
  const dA = await evJson(`JSON.stringify(window.__editor.pageToScreen({ x: 200, y: 600 }))`, false)
  await mouse('mouseMoved', dA.x, dA.y, 0); await mouse('mousePressed', dA.x, dA.y, 1)
  for (let i = 1; i <= 10; i++) { await mouse('mouseMoved', dA.x + i * 12, dA.y + Math.sin(i) * 4, 1); await sleep(15) }
  await sleep(120)
  const midAlpha = await ev(`window.__alphaAt(260, 600)`, false)
  await mouse('mouseReleased', dA.x + 120, dA.y, 0); await sleep(400)
  const endAlpha = await ev(`window.__alphaAt(260, 600)`, false)
  expect('鼠标书写中实时可见 + 松手后烘焙保留', `${midAlpha > 80}/${endAlpha > 80}`, 'true/true')
} catch (err) {
  console.log('测试异常:', err && err.stack || err)
  fail++
} finally {
  try {
    await ev(`(() => { const e = window.__editor; e.setCurrentTool('select'); const boards = JSON.parse(${JSON.stringify(baseBoardsRaw)}); localStorage.setItem('dsh-boards-v1', JSON.stringify(boards)); try { indexedDB.deleteDatabase('TLDRAW_DOCUMENT_v2offline-whiteboard-${tempBoard.id}') } catch {} if (indexedDB.databases) indexedDB.databases().then(l => l.forEach(d => { if (d.name && d.name.includes('${tempBoard.id}')) { try { indexedDB.deleteDatabase(d.name) } catch {} } })); location.reload(); return 'ok' })()`, false)
    await sleep(3500)
    const afterBoards = await ev(`localStorage.getItem('dsh-boards-v1')`, false)
    const afterShapes = await ev(`window.__editor && window.__editor.getCurrentPageShapes().length`, false)
    expect('临时白板已删除并恢复原白板列表', afterBoards, baseBoardsRaw)
    expect('用户原白板形状数未变', afterShapes, baseFirstBoardShapes)
  } catch (e) { console.log('清理异常', e) }
  ws.close()
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
  process.exit(fail > 0 ? 1 : 0)
}
