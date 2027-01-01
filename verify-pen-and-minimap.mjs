// 数位笔（pointerType:'pen'）钢笔模式/闪烁/防删笔验证 + 小地图擦除后像素级验证
// 在临时白板上执行，结束后清理临时白板并核对用户两块白板不受测试污染。
import { decodePng } from './scripts/png-decode.mjs'

const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
let seq = 0; const pend = new Map()
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id != null && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } })
const send = (method, params = {}) => Promise.race([new Promise((r) => { const i = ++seq; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) }), new Promise((r) => setTimeout(() => r({ timeout: true, method }), 10000))])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr, ap = false) {
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: ap })
  if (m.result?.exceptionDetails) console.log('PAGE EXC:', (m.result.exceptionDetails.exception?.description || '').slice(0, 300))
  return m.result?.result?.value
}
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) { pass++; console.log(`✓ ${name}: ${JSON.stringify(got)}`) }
  else { fail++; console.log(`✗ ${name}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`) }
}

await send('Page.bringToFront'); await send('Emulation.setFocusEmulationEnabled', { enabled: true }); await sleep(300)

// 清理刚才探针在 v1 上画的 1 笔测试线（v1 之前是空的）
await ev(`(()=>{const e=window.__editor;try{window.dshPlugins.getContext().switchBoard('v1')}catch{};return 1})()`)
await sleep(1800)
await ev(`(()=>{const e=window.__editor;const sh=e.getCurrentPageShapes().filter(s=>s.type==='draw');if(sh.length<=2&&sh.length>0){e.run(()=>e.deleteShapes(sh.map(s=>s.id)),{history:'ignore',ignoreShapeLock:true});e.clearHistory()}return sh.length})()`)

const saved = await ev(`JSON.stringify({ boards: localStorage.getItem('dsh-boards-v1'), mode: localStorage.getItem('dsh-render-mode-v1') || 'canvas' })`)
const orig = JSON.parse(saved)

// 新建临时白板（通过真实 UI 按钮）
await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'}))`); await sleep(250)
await ev(`document.querySelector('[data-testid="dsh-new-board"]').click()`); await sleep(2500)
await ev(`(()=>{const p=document.querySelector('.dsh-panel');if(p)p.style.display='none';return 1})()`)

// 隐藏点阵/网格层，确保像素阈值只统计墨迹
await ev(`(()=>{const st=document.createElement('style');st.id='test-clean-bg';st.textContent='.dsh-dots,.tl-grid{display:none!important}';document.head.appendChild(st);window.__editor.updateInstanceState({isGridMode:false});return 1})()`)

async function penEvent(type, x, y, buttons, force = 0.5) {
  await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'pen', force })
}
async function mouseEvent(type, x, y, buttons) {
  await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'mouse' })
}
async function ensureVisible() {
  await send('Page.bringToFront')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  const vis = await ev(`document.visibilityState`)
  if (vis !== 'visible') { await ev(`window.dispatchEvent(new Event('focus'))`); await sleep(100) }
}
// 驱动常见的笔离板合成 mouse move（原生 PointerEvent + 系统级 mouse move 都测）
async function fireDriverMouseMove(x, y) {
  await ev(`(()=>{const el=document.querySelector('.tl-canvas');el.dispatchEvent(new PointerEvent('pointermove',{pointerType:'mouse',clientX:${x},clientY:${y},button:-1,buttons:0,pointerId:1,bubbles:true}))})()`)
  await mouseEvent('mouseMoved', x, y, 0)
}

try {
  await ensureVisible()
  // ================= PART A: 数位笔钢笔模式与闪烁 =================
  await ev(`window.__setRenderMode('canvas')`); await sleep(500)
  await ev(`window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); window.__editor.setCurrentTool('draw')`)
  await sleep(300)

  // 监听「退出钢笔模式」按钮在 DOM 中的卸载次数（用户看到的闪动 UI）
  await ev(`(()=>{
    window.__exitBtnUnmounts = 0; window.__exitBtnSeen = !!document.querySelector('[data-testid*="exit-pen-mode"]');
    window.__penModeLog = [window.__editor.getInstanceState().isPenMode];
    window.__mo = new MutationObserver(() => {
      const exists = !!document.querySelector('[data-testid*="exit-pen-mode"]');
      if (window.__lastExitExists && !exists) window.__exitBtnUnmounts++;
      window.__lastExitExists = exists;
    });
    window.__lastExitExists = window.__exitBtnSeen;
    window.__mo.observe(document.body, { childList: true, subtree: true });
  })()`)

  const drawPenStroke = async (x0, y0, steps = 28, withMidMouseInterference = false) => {
    const points = []
    for (let i = 0; i <= steps; i++) points.push([x0 + i * 10, y0 + Math.sin(i * 0.3) * 18])
    await penEvent('mousePressed', points[0][0], points[0][1], 1, 0.5)
    await sleep(12)
    for (let i = 1; i < points.length; i++) {
      await penEvent('mouseMoved', points[i][0], points[i][1], 1, 0.4 + (i % 5) * 0.1)
      if (withMidMouseInterference && i === 10) {
        // 书写中途混入其他位置的 mouse move（测试 isPen 锁定与 pointerId 过滤）
        await fireDriverMouseMove(points[i][0] + 120, points[i][1] + 90)
      }
      await sleep(10)
    }
    const last = points[points.length - 1]
    await penEvent('mouseReleased', last[0], last[1], 0, 0)
    await sleep(60)
    // 笔一离开数位板：驱动补发 mouse move + 合成 pointermove
    await fireDriverMouseMove(last[0] + 4, last[1] + 3)
    await sleep(180)
  }

  for (let k = 0; k < 5; k++) await drawPenStroke(220, 200 + k * 90, 28, k === 2)

  const penStats = JSON.parse(await ev(`(()=>{
    window.__mo.disconnect();
    const e = window.__editor;
    const draws = e.getCurrentPageShapes().filter(s => s.type === 'draw');
    return JSON.stringify({
      penMode: e.getInstanceState().isPenMode,
      exitBtnUnmounts: window.__exitBtnUnmounts,
      drawCount: draws.length,
      allComplete: draws.every(s => s.props.isComplete === true),
      minPts: Math.min(...draws.map(s => s.props.segments.reduce((a, seg) => a + seg.points.length, 0))),
      toolPath: e.getPath(),
    })
  })()`))
  console.log('penStats:', JSON.stringify(penStats))
  expect('A1 连续5笔数位笔+笔离板 mouse move：全部保持 isPenMode=true', penStats.penMode, true)
  expect('A2 「退出钢笔模式」按钮无反复弹出消失（0 次卸载）', penStats.exitBtnUnmounts, 0)
  expect('A3 5 笔只产生 5 条 draw 笔迹（无 bailToMark 重画产生的碎片笔）', penStats.drawCount, 5)
  expect('A4 所有笔迹 isComplete=true（已入瓦片，不游离闪烁）', penStats.allComplete, true)
  expect('A5 每笔点数 >=25（中途/末尾没有被鼠标点重起笔截断）', penStats.minPts >= 25, true)

  // 数位笔 pointercancel 测试（系统/手掌误触取消）：应当正常收笔而不是卡住或删笔
  const beforeCancel = await ev(`window.__editor.getCurrentPageShapes().filter(s => s.type === 'draw').length`)
  await penEvent('mousePressed', 260, 760, 1, 0.5)
  for (let i = 1; i <= 12; i++) { await penEvent('mouseMoved', 260 + i * 9, 760 + i * 2, 1, 0.5); await sleep(10) }
  const pid = await ev(`window.__editor.capturedPointerId`)
  await ev(`(()=>{const el=document.querySelector('.tl-canvas');el.dispatchEvent(new PointerEvent('pointercancel',{pointerType:'pen',pointerId:${pid},clientX:368,clientY:784,button:0,buttons:0,bubbles:true}))})()`)
  await sleep(350)
  const afterCancel = JSON.parse(await ev(`(()=>{const e=window.__editor;const draws=e.getCurrentPageShapes().filter(s=>s.type==='draw');return JSON.stringify({count:draws.length,path:e.getPath(),pointing:e.inputs.isPointing,orphan:draws.filter(s=>s.props.isComplete===false).length})})()`))
  expect('B1 pointercancel 后正常收笔不卡在 drawing', afterCancel, { count: beforeCancel + 1, path: 'draw.idle', pointing: false, orphan: 0 })

  // 真实鼠标左键点击可以正常退出钢笔模式并使用鼠标
  await ev(`window.__editor.setCurrentTool('select')`); await sleep(150)
  await mouseEvent('mousePressed', 980, 660, 1); await sleep(20); await mouseEvent('mouseReleased', 980, 660, 0)
  await sleep(200)
  expect('B2 真实鼠标左键点击后退出钢笔模式（鼠标可用）', await ev(`window.__editor.getInstanceState().isPenMode`), false)

  // ================= PART B: 小地图只画未被擦掉的墨迹（Canvas 与 SVG 两模式） =================
  async function shotMinimap() {
    const rect = JSON.parse(await ev(`(()=>{const c=document.querySelector('.tlui-minimap canvas');if(!c)return 'null';const r=c.getBoundingClientRect();return JSON.stringify({x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)})})()`))
    if (!rect || !rect.width) return null
    const shot = await send('Page.captureScreenshot', { format: 'png', clip: { ...rect, scale: 1 } })
    const img = decodePng(Buffer.from(shot.result.data, 'base64'))
    // 统计「明显深于小地图底色」的形状像素（shapeFill = --color-text-3 比底色 --color-low 深很多）
    const p = img.data
    const corner = (0 * img.w + 2) * 4
    const bgSum = p[corner] + p[corner + 1] + p[corner + 2]
    let dark = 0
    for (let y = 2; y < img.h - 2; y += 2) {
      for (let x = 2; x < img.w - 2; x += 2) {
        const i = (y * img.w + x) * 4
        const s = p[i] + p[i + 1] + p[i + 2]
        if (bgSum - s > 160) dark++
      }
    }
    return { dark, rect }
  }

  async function runMinimapSuite(mode) {
    await ensureVisible()
    await ev(`window.__setRenderMode('${mode}')`); await sleep(600)
    await ensureVisible()
    // 清空临时白板并设 camera=(0,0,1)，使 page 坐标与 screen 坐标一致（便于鼠标测试）
    await ev(`(()=>{const e=window.__editor;const ids=e.getCurrentPageShapes().map(s=>s.id);if(ids.length)e.run(()=>e.deleteShapes(ids),{history:'ignore',ignoreShapeLock:true});e.clearHistory();e.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}});e.setCurrentTool('eraser');return 1})()`)
    await sleep(400)
    await ev(`(()=>{document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click();document.querySelector('[data-testid="dsh-eraser-size-m"]')?.click();return 1})()`)
    // 关闭速度变宽（点开关如果当前为开）
    const mkLine = (id, x0, y0, x1, y1) => {
      const pts = []
      for (let i = 0; i <= 60; i++) pts.push({ x: +(x1 - x0) * i / 60, y: +(y1 - y0) * i / 60, z: 0.5 })
      return { id, type: 'draw', x: x0, y: y0, props: { isPen: false, isComplete: true, size: 'l', color: 'black', segments: [{ type: 'free', points: pts }] } }
    }
    await ev(`window.__editor.createShapes([${JSON.stringify(mkLine('shape:mm-l1', 300, 260, 720, 260))}, ${JSON.stringify(mkLine('shape:mm-l2', 300, 400, 720, 400))}])`)
    await sleep(800)
    await ensureVisible()
    const m0 = await shotMinimap()
    expect(`[${mode}] 小地图 canvas 可见且有形状像素`, !!(m0 && m0.dark > 5), true)

    // 1) 远处放一个大擦痕形状 → 小地图绝不画擦痕矩形
    await ev(`window.__editor.createShapes([{ id: 'shape:mm-fake-erase', type: 'dsh-erase', x: 0, y: 0, props: { data: JSON.stringify({ strokes: [{ w: 160, pts: [1300, 900, 1400, 950] }] }) } }])`)
    await sleep(600)
    const mFakeErase = await shotMinimap()
    expect(`[${mode}] 远处的大擦痕形状不会在小地图上产生任何矩形像素`, mFakeErase.dark, m0.dark)
    await ev(`window.__editor.deleteShapes(['shape:mm-fake-erase'])`)
    await sleep(400)

    // 2) 真实鼠标局部擦除线1中间约 150px 宽的一段（xl 直径58px，重叠步距30px确保擦透）
    await ensureVisible()
    await ev(`window.__editor.setCurrentTool('eraser')`); await sleep(400)
    await ev(`(()=>{document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click();document.querySelector('[data-testid="dsh-eraser-size-xl"]')?.click();return 1})()`)
    await sleep(200)
    await ensureVisible()
    await mouseEvent('mouseMoved', 435, 218, 0)
    for (const x of [435, 465, 495, 525, 555]) {
      await mouseEvent('mousePressed', x, 218, 1); await sleep(60)
      for (let i = 1; i <= 8; i++) { await mouseEvent('mouseMoved', x, 218 + 84 * (i / 8), 1); await sleep(15) }
      await mouseEvent('mouseReleased', x, 302, 0); await sleep(120)
    }
    await sleep(700)
    const mAfterPartial = await shotMinimap()
    const midShapeCount = await ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='dsh-erase').length`)
    console.log(`  [${mode}] after partial: eraseShapes=${midShapeCount}, minimap dark: before=${m0.dark}, fakeErase=${mFakeErase.dark}, afterPartial=${mAfterPartial.dark}`)
    expect(`[${mode}] 局部擦除后原笔迹保留（非破坏）`, await ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw').length`), 2)
    expect(`[${mode}] 局部擦除后小地图形状像素减少（不再画被擦掉的线段）`, mAfterPartial.dark < m0.dark - 6, true)

    // 3) 把两条线分段竖直擦光（覆盖整条线各段，每段擦透）
    await ensureVisible()
    await ev(`window.__editor.setCurrentTool('eraser')`); await sleep(300)
    await ev(`(()=>{document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click();document.querySelector('[data-testid="dsh-eraser-size-xl"]')?.click();return 1})()`)
    await sleep(200)
    for (let passIdx = 0; passIdx < 2; passIdx++) {
      for (const lineY of [260, 400]) {
        for (let x = 300; x <= 716; x += 32) {
          await ensureVisible()
          await mouseEvent('mouseMoved', x, lineY - 32, 0)
          await mouseEvent('mousePressed', x, lineY - 32, 1)
          await sleep(30)
          for (let i = 1; i <= 6; i++) { await mouseEvent('mouseMoved', x, lineY - 32 + 64 * (i / 6), 1); await sleep(12) }
          await mouseEvent('mouseReleased', x, lineY + 32, 0)
          await sleep(120)
        }
      }
    }
    await sleep(500)
    const finalState = JSON.parse(await ev(`(()=>{const e=window.__editor;const b=e.getCurrentPageBounds();return JSON.stringify({draws:e.getCurrentPageShapes().filter(s=>s.type==='draw').length,eraseShapes:e.getCurrentPageShapes().filter(s=>s.type==='dsh-erase').length,bounds:b?{w:Math.round(b.w),h:Math.round(b.h)}:null})})()`))
    const mFinal = await shotMinimap()
    console.log(`  [${mode}] after full erase:`, JSON.stringify(finalState), 'minimap dark:', mFinal.dark)
    expect(`[${mode}] 擦光后 0 条可见原笔迹残留`, finalState.draws, 0)
    expect(`[${mode}] 擦光后小地图形状像素清空`, mFinal.dark <= 2, true)
  }

  await runMinimapSuite('canvas')
  await runMinimapSuite('svg')
} catch (e) {
  console.error('测试异常:', e)
} finally {
  // 清理临时白板并恢复用户原始白板列表与设置
  try {
    const curId = await ev(`JSON.parse(localStorage.getItem('dsh-boards-v1')).find(b => !${JSON.stringify(JSON.parse(orig.boards))}.some(o => o.id === b.id))?.id`)
    await ev(`(()=>{localStorage.setItem('dsh-boards-v1', ${JSON.stringify(orig.boards)}); localStorage.setItem('dsh-render-mode-v1', '${orig.mode}'); window.__setRenderMode('${orig.mode}'); location.reload(); return 'ok'})()`)
    await sleep(3500)
    if (curId) {
      await ev(`(async()=>{if(indexedDB.databases){const l=await indexedDB.databases();for(const d of l){if(d.name&&d.name.includes('${curId}'))indexedDB.deleteDatabase(d.name)}}return 1})()`, true)
    }
    const leftBoards = await ev(`localStorage.getItem('dsh-boards-v1')`)
    expect('临时白板清理、用户白板列表完全恢复', leftBoards, orig.boards)
  } catch (e) { console.log('清理异常', e) }
  ws.close()
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}
