// 双模式（Canvas 瓦片 / SVG 矢量）局部擦除 + 整笔擦除 GUI 像素级验证
// 直接通过真实鼠标事件 + Page.captureScreenshot 屏幕像素判定，在临时白板上进行，不碰用户白板。
import { decodePng, makeCounter } from './scripts/png-decode.mjs'

const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
let seq = 0; const pend = new Map()
const screencastFrames = []
let screencastOn = false
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.method === 'Page.screencastFrame') {
    if (screencastOn) screencastFrames.push({ data: m.params.data, ts: m.params.metadata?.timestamp || 0 })
    send('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {})
  }
  if (m.id != null && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) }
})
const send = (method, params = {}) => Promise.race([new Promise((r) => { const i = ++seq; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) }), new Promise((r) => setTimeout(() => r({ timeout: true, method }), 10000))])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr, ap = false) {
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: ap })
  if (m.result?.exceptionDetails) { console.log('PAGE EXC:', (m.result.exceptionDetails.exception?.description || '').slice(0, 240)); return undefined }
  return m.result?.result?.value
}
async function focusPage() { await send('Page.bringToFront'); try { await send('Emulation.setFocusEmulationEnabled', { enabled: true }) } catch {} await sleep(150) }
async function mouse(type, x, y, buttons = 0, pen = false) {
  await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: pen ? 'pen' : 'mouse', force: pen && buttons ? 0.55 : undefined })
}
async function shotClip(clip) {
  const r = await send('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: 1 } })
  return Buffer.from(r.result.data, 'base64')
}

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

await send('Runtime.enable'); await send('Page.enable'); await focusPage()
const saved = await ev(`JSON.stringify({ boards: localStorage.getItem('dsh-boards-v1'), mode: localStorage.getItem('dsh-render-mode-v1'), eMode: localStorage.getItem('dsh-eraser-mode-v1'), eSize: localStorage.getItem('dsh-eraser-size-v1'), eSpeed: localStorage.getItem('dsh-eraser-speed-v1') })`, false)
const origSaved = JSON.parse(saved)

// 创建临时白板
await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})),'ok'`, false); await sleep(250)
await ev(`document.querySelector('[data-testid="dsh-new-board"]').click()`, false); await sleep(2600)
const tempBoard = JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`, false)).find((b) => !JSON.parse(origSaved.boards).some((x) => x.id === b.id))
console.log('临时白板:', tempBoard.id)

const clip = { x: 0, y: 0, width: 1264, height: 761 }

async function runModeTests(mode) {
  console.log(`\n==================== 模式: ${mode.toUpperCase()} ====================`)
  // 清理白板并设置视角/模式
  await ev(`(() => {
    const e = window.__editor
    window.__setRenderMode(${JSON.stringify(mode)})
    e.setCurrentTool('select')
    const sh = e.getCurrentPageShapes()
    if (sh.length) e.run(() => e.deleteShapes(sh.map(s => s.id)), { history: 'ignore', ignoreShapeLock: true })
    e.clearHistory()
    e.setCamera({ x: -150, y: -80, z: 1 }, { force: true, animation: { duration: 0 } })
    return 'ok'
  })()`, false)
  await ev(`(() => { localStorage.setItem('dsh-eraser-speed-v1', '0'); let st = document.getElementById('dsh-test-plain-bg'); if (!st) { st = document.createElement('style'); st.id = 'dsh-test-plain-bg'; st.textContent = '.dsh-dots, .tl-grid { display: none !important; }'; document.head.appendChild(st); } window.__editor.updateInstanceState({ isGridMode: false }); return 'ok' })()`, false)
  await sleep(800)
  const actualMode = await ev(`window.__getRenderMode()`, false)
  expect(`[${mode}] 渲染引擎已切换`, actualMode, mode)

  // 画两条水平笔迹：y=180 (x 200..800) 和 y=420
  const ids = JSON.parse(await ev(`(() => { const e = window.__editor; function mk() { return Array.from({ length: 41 }, (_, i) => ({ x: i * 15, y: 0, z: 0.5 })) } e.createShapes([ { type: 'draw', x: 200, y: 180, props: { color: 'black', size: 'xl', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: mk() }] } }, { type: 'draw', x: 200, y: 420, props: { color: 'red', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: mk() }] } } ]); return JSON.stringify(e.getCurrentPageShapes().map(s => s.id)) })()`, false))
  await sleep(800)

  const probePts = async (pts) => {
    const scr = JSON.parse(await ev(`JSON.stringify([${pts.map(([x, y]) => `window.__editor.pageToScreen({ x: ${x }, y: ${y } })`).join(',')}])`, false))
    const png = await shotClip(clip)
    const f = makeCounter(png, clip.x, clip.y, clip.width, clip.height)
    return scr.map((s) => f(s.x, s.y, 2).dark)
  }

  const initDark = await probePts([[380, 180], [380, 420], [260, 180]])
  if (initDark.some(v => v <= 3)) {
    const fs = await import('node:fs')
    fs.writeFileSync('tmp-dbg-'+mode+'.png', await shotClip(clip))
    console.log('   init screen dbg:', await ev(`JSON.stringify({cam:window.__editor.getCamera(), bbox:window.__editor.getCurrentPageBounds(), shapes:window.__editor.getCurrentPageShapes().map(s=>({type:s.type,x:s.x,y:s.y}))})`, false))
  }
  expect(`[${mode}] 初始两条笔迹在屏幕可见`, initDark.map((v) => v > 3).join(','), 'true,true,true')

  // 擦除面板切到局部模式 + 中号
  await ev(`window.__editor.setCurrentTool('eraser')`, false); await sleep(400)
  await ev(`(() => { document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click(); document.querySelector('[data-testid="dsh-eraser-size-m"]')?.click(); return 'ok' })()`, false)
  await sleep(200)

  // 1) 局部擦除 x=380 竖列：先测试拖动中实时可见擦除，再松手
  const pa = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 380, y: 145 }))`, false))
  const pb = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 380, y: 450 }))`, false))
  await focusPage()
  await mouse('mouseMoved', pa.x, pa.y, 0); await mouse('mousePressed', pa.x, pa.y, 1)
  for (let i = 1; i <= 16; i++) { await mouse('mouseMoved', pa.x, pa.y + ((pb.y - pa.y) * i) / 16, 1); await sleep(12) }
  await sleep(180)
  const midDark = await probePts([[380, 180], [380, 420], [260, 180]])
  expect(`[${mode}] 局部擦除【拖动中实时预览】擦处已消失`, midDark.map((v, i) => i < 2 ? v < 3 : v > 3).join(','), 'true,true,true')
  await mouse('mouseReleased', pb.x, pb.y, 0)
  await sleep(400)
  const sAfter = JSON.parse(await ev(`(() => { const e = window.__editor; return JSON.stringify({ erase: e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').length, draws: e.getCurrentPageShapes().filter(s => s.type === 'draw').length }) })()`, false))
  const afterDark = await probePts([[380, 180], [380, 420], [260, 180]])
  expect(`[${mode}] 局部擦除松手：生成 1 个擦痕、原笔迹保留`, `${sAfter.erase}/${sAfter.draws}`, '1/2')
  expect(`[${mode}] 局部擦除松手后屏幕像素正确`, `${afterDark[0] < 3}/${afterDark[1] < 3}/${afterDark[2] > 3}`, 'true/true/true')

  // 撤销/重做
  await ev(`window.__editor.undo()`, false); await sleep(450)
  const uDark = await probePts([[380, 180], [380, 420]])
  expect(`[${mode}] 撤销局部擦除后墨迹恢复`, `${uDark[0] > 3}/${uDark[1] > 3}`, 'true/true')

  // 2) 空擦测试：远离所有笔迹擦两下 → 0 擦痕、包围盒不变
  const bBefore = JSON.parse(await ev(`(() => { const b = window.__editor.getCurrentPageBounds(); return JSON.stringify({ maxX: b.maxX, maxY: b.maxY }) })()`, false))
  const dragWorld = async (pts) => {
    // 模拟真实手的轨迹：相邻路点之间插值出平滑的多个点
    const dense = []
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1]
      for (let k = 0; k < 8; k++) dense.push([ax + (bx - ax) * k / 8, ay + (by - ay) * k / 8])
    }
    dense.push(pts[pts.length - 1])
    const scr = JSON.parse(await ev(`JSON.stringify([${dense.map(([x, y]) => `window.__editor.pageToScreen({ x: ${x.toFixed(2) }, y: ${y.toFixed(2) } })`).join(',')}])`, false))
    await mouse('mouseMoved', scr[0].x, scr[0].y, 0); await mouse('mousePressed', scr[0].x, scr[0].y, 1)
    for (let i = 1; i < scr.length; i++) { await mouse('mouseMoved', scr[i].x, scr[i].y, 1); await sleep(12) }
    await mouse('mouseReleased', scr[scr.length - 1].x, scr[scr.length - 1].y, 0)
    await sleep(350)
  }
  await dragWorld([[900, 200], [950, 240], [920, 280]])
  await dragWorld([[900, 330], [950, 360]])
  const airRes = JSON.parse(await ev(`(() => { const e = window.__editor; const b = e.getCurrentPageBounds(); return JSON.stringify({ erase: e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').length, maxX: b.maxX, maxY: b.maxY }) })()`, false))
  if (!(airRes.erase === 0 && airRes.maxX === bBefore.maxX && airRes.maxY === bBefore.maxY)) console.log('   bBefore:', JSON.stringify({ maxX: bBefore.maxX, maxY: bBefore.maxY }), 'airRes:', JSON.stringify(airRes))
  expect(`[${mode}] 空擦后 0 个擦痕、包围盒不扩张`, `${airRes.erase}/${airRes.maxX === bBefore.maxX && airRes.maxY === bBefore.maxY}`, '0/true')

  // 3) 分多次把一条笔迹擦光 → 小地图灰块消失（原形状被删除）
  // 擦 y=420 红色线，分 5 次擦 x=260..760 区间（每段覆盖一段宽度） -> 合并覆盖后整线消失被删除
  // 直接用一条短笔迹分两次擦光验证“合并历史擦痕”
  await ev(`(() => { const e = window.__editor; e.createShapes([{ id: 'shape:dual-short', type: 'draw', x: 250, y: 520, props: { color: 'blue', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1.2, fill: 'none', segments: [{ type: 'free', points: Array.from({ length: 25 }, (_, i) => ({ x: i * 4, y: 0, z: 0.5 })) }] } }]); return 'ok' })()`, false)
  await sleep(300)
  // 第一次擦左半 x=240..295
  await focusPage()
  await ev(`(() => { window.__editor.setCurrentTool('eraser'); return 'ok' })()`, false); await sleep(200)
  await dragWorld([[235, 520], [300, 520]])
  await ev(`(() => { const e = window.__editor; const s = e.getShape('shape:dual-short'); return e ? 'exists' : 'gone' })()`, false).then((r) => console.log('   第一次擦后存在性:', r))
  // 第二次擦右半 x=292..360
  await dragWorld([[288, 520], [368, 520]])
  await sleep(300)
  const shortGone = await ev(`!window.__editor.getShape('shape:dual-short')`, false)
  expect(`[${mode}] 分两次把笔迹擦光后，不可见的原形状被删除`, shortGone, true)

  // 4) 在新写的字上缩放 → 笔迹不消失
  // 现在线 1 (y=180) 有 x=380 擦痕，直接在线上擦痕处用 draw 工具画一笔穿过
  await ev(`window.__editor.setCurrentTool('draw')`, false); await sleep(350)
  await focusPage()
  await dragWorld([[380, 125], [380, 180], [380, 235]])
  await ev(`window.__editor.setCurrentTool('select')`, false); await sleep(200)
  // 切回局部模式或保持均可，缩放视野
  for (const z of [1.65, 0.6, 2.1, 1]) {
    await ev(`(() => { const e = window.__editor; const c = e.getCamera(); e.setCamera({ x: c.x, y: c.y, z: ${z} }, { force: true, animation: { duration: 0 } }); return 'ok' })()`, false)
    await sleep(350)
  }
  await ev(`window.__clearInkTiles && window.__clearInkTiles()`, false)
  await sleep(500)
  const crossDark = await probePts([[380, 160], [380, 180], [380, 200]])
  expect(`[${mode}] 画在老擦痕上的新笔迹缩放后仍可见`, crossDark.map((v) => v > 3).join(','), 'true,true,true')

  // 5) 整笔擦除：切到整笔模式，先灰显提示，松手删除，撤销恢复
  await ev(`window.__editor.setCurrentTool('eraser')`, false); await sleep(400)
  await ev(`(() => { document.querySelector('[data-testid="dsh-eraser-mode-whole"]')?.click(); document.querySelector('[data-testid="dsh-eraser-size-s"]')?.click(); return 'ok' })()`, false)
  await sleep(200)
  // 线 2 在 y=420，x 200..800
  const w0 = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 260, y: 395 }))`, false))
  const w1 = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 460, y: 445 }))`, false))
  await focusPage()
  await mouse('mouseMoved', w0.x, w0.y, 0); await mouse('mousePressed', w0.x, w0.y, 1)
  for (let i = 1; i <= 14; i++) { await mouse('mouseMoved', w0.x + (w1.x - w0.x) * i / 14, w0.y + (w1.y - w0.y) * i / 14, 1); await sleep(12) }
  await sleep(150)
  const midWhole = JSON.parse(await ev(`JSON.stringify({ erasing: window.__editor.getErasingShapeIds().length, exists: !!window.__editor.getShape(${JSON.stringify(ids[1])}) })`, false))
  expect(`[${mode}] 整笔擦除拖动中灰显提示且形状未删`, `${midWhole.erasing > 0}/${midWhole.exists}`, 'true/true')
  await mouse('mouseReleased', w1.x, w1.y, 0); await sleep(400)
  const goneWhole = await ev(`!window.__editor.getShape(${JSON.stringify(ids[1])})`, false)
  expect(`[${mode}] 整笔擦除松手后形状被删除`, goneWhole, true)
  await ev(`window.__editor.undo()`, false); await sleep(450)
  const backWhole = JSON.parse(await ev(`(() => { const s = window.__editor.getShape(${JSON.stringify(ids[1])}); return JSON.stringify({ exists: !!s, masks: s?.meta?.dshMasks ? s.meta.dshMasks.length : 0 }) })()`, false))
  expect(`[${mode}] 整笔擦除撤销恢复原形状且无遮罩`, `${backWhole.exists}/${backWhole.masks}`, 'true/0')
  await ev(`(() => { document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click(); return 'ok' })()`, false)
}

try {
  // 先用屏幕录像测“每写完一笔闪一下”（在 Canvas 模式下）
  await ev(`window.__setRenderMode('canvas')`, false)
  await sleep(700)
  await ev(`window.__editor.setCurrentTool('draw')`, false); await sleep(300)
  await focusPage()
  screencastFrames.length = 0
  screencastOn = true
  await send('Page.startScreencast', { format: 'png', maxWidth: 800, maxHeight: 600, everyNthFrame: 1 })
  await mouse('mousePressed', 250, 320, 1)
  for (let i = 1; i <= 30; i++) { await mouse('mouseMoved', 250 + i * 14, 320 + Math.sin(i / 3) * 22, 1); await sleep(14) }
  await mouse('mouseReleased', 670, 330, 0)
  await sleep(450)
  await send('Page.stopScreencast')
  screencastOn = false
  // 把 screencast 帧的 ink 区域暗像素数取出来（screencast maxWidth 800 缩放比）
  const scale = 800 / 1264
  const counts = screencastFrames.map((f) => {
    const img = decodePng(Buffer.from(f.data, 'base64'))
    let dark = 0
    // 笔画区域在屏幕 x 250..670, y 290..360 -> 按 scale 映射
    for (let y = Math.floor(285 * scale); y < Math.min(img.h, Math.ceil(365 * scale)); y++) {
      for (let x = Math.floor(245 * scale); x < Math.min(img.w, Math.ceil(680 * scale)); x++) {
        const i = (y * img.w + x) * 4
        if (img.data[i] < 160 && img.data[i + 1] < 160 && img.data[i + 2] < 160) dark++
      }
    }
    return dark
  })
  const minMid = counts.length > 4 ? Math.min(...counts.slice(2, -2)) : 0
  const maxEnd = Math.max(...counts.slice(-4), 0)
  console.log('screencast frames:', counts.length, 'dark counts tail:', counts.slice(-10), 'maxEarly:', Math.max(...counts))
  // 允许最后一两帧增加收尾笔尖，但不能在中途大幅消失再恢复（例如从 800 掉到 100 再回 800）
  let bigDrop = false
  for (let i = 1; i < counts.length; i++) {
    if (counts[i] < counts[i - 1] * 0.5 && counts[i - 1] > 200) bigDrop = true
  }
  expect('屏幕录像：书写/松笔过程中无笔画大面积消失闪烁', bigDrop, false)
  await ev(`(() => { const e = window.__editor; const sh = e.getCurrentPageShapes(); if (sh.length) e.run(() => e.deleteShapes(sh.map(s => s.id)), { history: 'ignore', ignoreShapeLock: true }); e.clearHistory(); return 'ok' })()`, false)

  await runModeTests('canvas')
  await runModeTests('svg')
} finally {
  try {
    await send('Page.stopScreencast').catch(() => {})
    await ev(`(() => {
      localStorage.setItem('dsh-boards-v1', ${JSON.stringify(origSaved.boards)});
      if (${JSON.stringify(origSaved.mode)} === null) localStorage.removeItem('dsh-render-mode-v1'); else localStorage.setItem('dsh-render-mode-v1', ${JSON.stringify(origSaved.mode)});
      localStorage.setItem('dsh-eraser-mode-v1', 'partial'); localStorage.setItem('dsh-eraser-size-v1', 'm'); localStorage.setItem('dsh-eraser-speed-v1', '1');
      if (indexedDB.databases) indexedDB.databases().then(l => l.forEach(d => { if (d.name && d.name.includes('${tempBoard.id}')) { try { indexedDB.deleteDatabase(d.name) } catch {} } }));
      location.reload(); return 'ok'
    })()`, false)
    await sleep(3500)
    expect('临时白板清理、原白板列表恢复', await ev(`localStorage.getItem('dsh-boards-v1')`, false), origSaved.boards)
  } catch (e) { console.log('清理异常', e) }
  ws.close()
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}
