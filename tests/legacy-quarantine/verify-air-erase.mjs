// 验证用户报告的两个 bug 已修复：
// 1) 空擦不生成擦除痕、不扩大小地图/内容包围盒
// 2) 在空擦过/局部擦过的区域写字后，缩放触发瓦片重建，笔迹不消失（后写笔迹不被老擦痕吃掉）
const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
let seq = 0; const pend = new Map()
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id != null && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } })
const send = (method, params = {}) => Promise.race([new Promise((r) => { const i = ++seq; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) }), new Promise((r) => setTimeout(() => r({ timeout: true }), 12000))])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr, ap = true) {
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: ap })
  if (m.timeout || !m.result) { if (m.result?.exceptionDetails) console.log('PAGE EXC:', m.result.exceptionDetails.exception?.description); return undefined }
  if (m.result.exceptionDetails) { console.log('PAGE EXC:', m.result.exceptionDetails.exception?.description); return undefined }
  return m.result.result?.value
}
const J = async (e, a = true) => { try { return JSON.parse(await ev(e, a)) } catch { return undefined } }
async function focusPage() { await send('Page.bringToFront'); try { await send('Emulation.setFocusEmulationEnabled', { enabled: true }) } catch {} await sleep(150) }
async function mouse(type, x, y, buttons = 0) {
  await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 })
}
let pass = 0, fail = 0
const expect = (name, got, want) => { const ok = String(got) === String(want); ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`) }

await send('Runtime.enable'); await focusPage()
const baseBoardsRaw = await ev(`localStorage.getItem('dsh-boards-v1')`, false)
await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})),'ok'`, false); await sleep(250)
await ev(`document.querySelector('[data-testid="dsh-new-board"]').click(),'ok'`, false); await sleep(2600)
const temp = JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`, false)).find((b) => !JSON.parse(baseBoardsRaw).some((x) => x.id === b.id))

await ev(`(() => {
  window.__alphaAt = (px, py) => {
    const e = window.__editor; const canv = document.querySelector('.dsh-ink-canvas'); if (!canv) return 0
    const rect = canv.getBoundingClientRect(); if (!rect.width || !rect.height) return 0
    const s = e.pageToScreen({ x: px, y: py }); if (s.x < rect.left || s.x > rect.right || s.y < rect.top || s.y > rect.bottom) return 0
    const bx = Math.max(2, Math.min(canv.width - 3, Math.round((s.x - rect.left) * canv.width / rect.width)))
    const by = Math.max(2, Math.min(canv.height - 3, Math.round((s.y - rect.top) * canv.height / rect.height)))
    const img = canv.getContext('2d').getImageData(bx - 2, by - 2, 5, 5).data
    let m = 0; for (let i = 3; i < img.length; i += 4) if (img[i] > m) m = img[i]
    return m
  }
  return 'ok'
})()`, false)
const alpha = async (pts) => JSON.parse(await ev(`JSON.stringify([${pts.map(([x, y]) => `window.__alphaAt(${x},${y})`).join(',')}])`, false))

try {
  await ev(`(() => { const e = window.__editor; e.setCurrentTool('select'); e.setCamera({ x: -150, y: -80, z: 1 }, { force: true, animation: { duration: 0 } }); return 'ok' })()`, false)
  await sleep(200)
  // 一条已有笔迹 y=180, x=200..800
  await ev(`(() => { const e = window.__editor; e.createShapes([{ type: 'draw', x: 200, y: 180, props: { color: 'black', size: 'xl', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: Array.from({ length: 41 }, (_, i) => ({ x: i * 15, y: 0, z: 0.5 })) }] } }]); return 'ok' })()`, false)
  await sleep(600)
  const bounds0 = JSON.parse(await ev(`(() => { const b = window.__editor.getCurrentPageBounds(); return JSON.stringify({ x: +b.x.toFixed(1), y: +b.y.toFixed(1), maxX: +b.maxX.toFixed(1), maxY: +b.maxY.toFixed(1) }) })()`, false))

  // ---- Bug 1: 远离任何笔迹的空擦（x=1100..1250, y=550..680） ----
  await ev(`window.__editor.setCurrentTool('eraser'),'ok'`, false); await sleep(300)
  await ev(`(() => { const b = document.querySelector('[data-testid="dsh-eraser-mode-partial"]'); if (b) b.click(); const s = document.querySelector('[data-testid="dsh-eraser-size-m"]'); if (s) s.click(); return 'ok' })()`, false)
  await sleep(150)
  await focusPage()
  const dragErase = async (pts) => {
    const s0 = await evJsonP(pts[0]); await mouse('mouseMoved', s0.x, s0.y, 0); await mouse('mousePressed', s0.x, s0.y, 1)
    for (let i = 1; i < pts.length; i++) { const sp = await evJsonP(pts[i]); await mouse('mouseMoved', sp.x, sp.y, 1); await sleep(12) }
    const sl = await evJsonP(pts[pts.length - 1]); await mouse('mouseReleased', sl.x, sl.y, 0); await sleep(300)
  }
  async function evJsonP(p) { return JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: ${p[0]}, y: ${p[1]} }))`, false)) }
  await dragErase([[1120, 560], [1220, 580], [1160, 660], [1240, 680]])
  await dragErase([[1120, 620], [1230, 650]])
  const airInfo = JSON.parse(await ev(`(() => { const e = window.__editor; const b = e.getCurrentPageBounds(); const er = e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase'); return JSON.stringify({ eraseShapes: er.length, bounds: { x: +b.x.toFixed(1), y: +b.y.toFixed(1), maxX: +b.maxX.toFixed(1), maxY: +b.maxY.toFixed(1) } }) })()`, false))
  console.log('空擦后:', JSON.stringify(airInfo), '初始包围盒:', JSON.stringify(bounds0))
  expect('空擦不生成任何擦除痕形状', airInfo.eraseShapes, 0)
  expect('空擦后内容/小地图包围盒完全不变', JSON.stringify(airInfo.bounds), JSON.stringify(bounds0))

  // 再测「擦到一点但大部分是空擦」的手势：只应生成 1 个很小的擦痕且包围盒不超出原内容
  await focusPage()
  await dragErase([[1100, 560], [420, 180], [410, 180], [1110, 570]])
  const partialAir = JSON.parse(await ev(`(() => { const e = window.__editor; const b = e.getCurrentPageBounds(); const er = e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase'); let mx = -1e9; for (const x of er) { const d = JSON.parse(x.props.data); for (const s of d.strokes) for (let i = 0; i < s.pts.length; i += 2) mx = Math.max(mx, s.pts[i]) } return JSON.stringify({ eraseShapes: er.length, maxEraseX: mx, maxX: +b.maxX.toFixed(1) }) })()`, false))
  console.log('部分碰墨+部分空擦:', JSON.stringify(partialAir))
  expect('碰到墨的手势只保留贴墨段、不拖空气尾巴(maxEraseX < 850, 不含 1110 空气端点)', partialAir.eraseShapes >= 1 && partialAir.maxEraseX < 850, true)
  expect('内容包围盒没有因空擦段向右扩张', partialAir.maxX < bounds0.maxX + 40, true)
  // 清理上面这一小处测试擦痕，保持干净
  await ev(`window.__editor.undo(),'ok'`, false); await sleep(350)

  // ---- Bug 2: 在老擦痕上写字 + 空擦过的区域写字，缩放后笔迹不消失 ----
  // 先在 x=380 处擦一刀横线（留下真实擦除痕）
  await focusPage()
  await dragErase([[380, 140], [380, 225]])
  const holeA = await alpha([[380, 180], [260, 180]])
  expect('先在横线上擦出缺口', `${holeA[0]}/${holeA[1] > 100}`, '0/true')

  // 在缺口正中央画一条竖线穿过 (380,180)，并在之前空擦区域 (1150,600) 画一条横线
  await ev(`window.__editor.setCurrentTool('draw'),'ok'`, false); await sleep(250)
  await focusPage()
  const drawSeg = async (x0, y0, x1, y1) => {
    const a = await evJsonP([x0, y0]), b = await evJsonP([x1, y1])
    await mouse('mouseMoved', a.x, a.y, 0); await mouse('mousePressed', a.x, a.y, 1)
    for (let i = 1; i <= 12; i++) { await mouse('mouseMoved', a.x + (b.x - a.x) * i / 12, a.y + (b.y - a.y) * i / 12, 1); await sleep(14) }
    await mouse('mouseReleased', b.x, b.y, 0); await sleep(350)
  }
  await drawSeg(380, 130, 380, 230) // 穿过缺口
  await drawSeg(1090, 600, 1210, 600) // 空擦过的区域
  await ev(`window.__editor.setCurrentTool('select'),'ok'`, false)
  const beforeZoom = await alpha([[380, 165], [380, 180], [380, 195], [1140, 600], [1190, 600]])
  console.log('缩放前新笔迹像素:', beforeZoom)
  expect('刚写在老擦痕上的笔迹可见', beforeZoom.slice(0, 3).every((v) => v > 100), true)

  // 触发缩放（跨半倍频程 bucket）及瓦片强制失效重建
  for (const z of [1.7, 0.55, 2.4, 1]) {
    await ev(`(() => { const e = window.__editor; const c = e.getCamera(); e.setCamera({ x: c.x, y: c.y, z: ${z} }, { force: true, animation: { duration: 0 } }); return 'ok' })()`, false)
    await sleep(500)
  }
  await ev(`(() => { window.__clearInkTiles && window.__clearInkTiles(); return 'ok' })()`, false)
  await ev(`(() => { window.dispatchEvent(new CustomEvent('dsh-ink-canvas-change')); return 'ok' })()`, false)
  await sleep(600)
  const afterZoom = await alpha([[380, 165], [380, 180], [380, 195], [1140, 600], [1190, 600]])
  console.log('缩放+强制重建后像素:', afterZoom)
  expect('缩放/重建后：穿过老擦痕的新笔迹不消失（含交叉点）', `${afterZoom.slice(0, 3).map((v) => v > 100).join(',')}`, 'true,true,true')
  expect('缩放/重建后：原先空擦区域写的新笔迹不消失', `${afterZoom[3] > 100}/${afterZoom[4] > 100}`, 'true/true')
} catch (err) {
  console.log('异常:', err && err.stack || err); fail++
} finally {
  try {
    await ev(`(() => { const e = window.__editor; if (e) e.setCurrentTool('select'); localStorage.setItem('dsh-boards-v1', ${JSON.stringify(baseBoardsRaw)}); try { indexedDB.deleteDatabase('TLDRAW_DOCUMENT_v2offline-whiteboard-${temp.id}') } catch {} if (indexedDB.databases) indexedDB.databases().then(l => l.forEach(d => { if (d.name && d.name.includes('${temp.id}')) { try { indexedDB.deleteDatabase(d.name) } catch {} } })); location.reload(); return 'ok' })()`, false)
    await sleep(3500)
    const after = await ev(`localStorage.getItem('dsh-boards-v1')`, false)
    expect('清理临时白板后白板列表恢复原样', after, baseBoardsRaw)
  } catch (e) { console.log('cleanup err', e) }
  ws.close()
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}
