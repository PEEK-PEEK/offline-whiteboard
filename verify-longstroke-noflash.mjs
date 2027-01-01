// 验证：1) 按住不放长笔画超过 maxPointsPerShape(600) 自动分段时，中途与松手均无某段笔迹闪失/跳变
//       2) 缩放时笔迹屏幕位置紧贴 pageToScreen 理论位置（无逐帧来回抖动）
import { decodePng } from './scripts/png-decode.mjs'

const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
let seq = 0; const pend = new Map()
let frames = []
let recording = false
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data)
  if (m.method === 'Page.screencastFrame') {
    if (recording) frames.push(m.params.data)
    send('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {})
  }
  if (m.id != null && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) }
})
const send = (method, params = {}) => Promise.race([new Promise((r) => { const i = ++seq; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) }), new Promise((r) => setTimeout(() => r({ timeout: true, method }), 10000))])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr, ap = false) {
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: ap })
  if (m.result?.exceptionDetails) console.log('EXC:', (m.result.exceptionDetails.exception?.description || '').slice(0, 250))
  return m.result?.result?.value
}
let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = typeof want === 'function' ? want(got) : JSON.stringify(got) === JSON.stringify(want)
  if (ok) { pass++; console.log(`✓ ${name}: ${JSON.stringify(got)}`) }
  else { fail++; console.log(`✗ ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? 'predicate' : JSON.stringify(want)}`) }
}

await send('Page.bringToFront'); await send('Emulation.setFocusEmulationEnabled', { enabled: true }); await sleep(300)
const saved = await ev(`JSON.stringify({ boards: localStorage.getItem('dsh-boards-v1'), mode: localStorage.getItem('dsh-render-mode-v1') })`)
const orig = JSON.parse(saved)
await ev(`localStorage.setItem('dsh-render-mode-v1','canvas');window.__setRenderMode('canvas');window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'}))`); await sleep(250)
await ev(`document.querySelector('[data-testid="dsh-new-board"]').click()`); await sleep(2200)
await ev(`(()=>{const p=document.querySelector('.dsh-panel');if(p)p.style.display='none';const st=document.createElement('style');st.textContent='.dsh-dots,.tl-grid{display:none!important}';document.head.appendChild(st);return 1})()`)

try {
  for (const mode of ['canvas', 'svg']) {
    await ev(`window.__setRenderMode('${mode}');window.__editor.setCurrentTool('draw');window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}})`); await sleep(300)
    // 清掉上一模式的形状
    await ev(`(()=>{const e=window.__editor;const ids=e.getCurrentPageShapes().map(s=>s.id);if(ids.length)e.run(()=>e.deleteShapes(ids),{history:'ignore',ignoreShapeLock:true});return 1})()`)
    await sleep(300)

    // 画一条往返蛇形长笔画，确保点数 > 900，且保持在固定区域便于统计像素
    const xStart = 250, yBase = 300
    frames = []
    await send('Page.startScreencast', { format: 'png', maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 })
    await sleep(120)
    recording = true
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: xStart, y: yBase, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen', force: 0.55 })
    const totalPts = 1250
    for (let i = 1; i <= totalPts; i++) {
      const x = xStart + (i * 2.2) % 700
      const y = yBase + Math.sin(i * 0.045) * 120
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 1, pointerType: 'pen', force: 0.4 + (i % 7) * 0.07 })
      if (i % 3 === 0) await sleep(3)
    }
    await sleep(120)
    const duringShapes = await ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw').length`)
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: xStart + (totalPts * 2.2) % 700, y: yBase, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen', force: 0 })
    await sleep(600)
    recording = false
    await send('Page.stopScreencast')
    const afterShapes = await ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw').length`)

    const imgs = frames.map((f) => decodePng(Buffer.from(f, 'base64')))
    // 固定统计蛇形笔迹主区域 x=240..980, y=170..430 内的墨迹像素（不含工具栏）
    const counts = imgs.map((img) => {
      let c = 0
      for (let y = 170; y < Math.min(img.h, 435); y += 2) {
        for (let x = 235; x < Math.min(img.w, 985); x += 2) {
          const k = (y * img.w + x) * 4
          if (img.data[k] + img.data[k + 1] + img.data[k + 2] < 520) c++
        }
      }
      return c
    })
    const drops = []
    for (let i = 1; i < counts.length; i++) {
      if (counts[i - 1] > 50 && counts[i] < counts[i - 1] * 0.9) drops.push({ i, prev: counts[i - 1], cur: counts[i] })
    }
    console.log(`[${mode}] long stroke frames=${counts.length}, duringShapes=${duringShapes}, afterShapes=${afterShapes}, maxCount=${Math.max(...counts)}, tail=${counts.slice(-5).join(',')}, drops=${drops.length}`)
    expect(`[${mode}] 长笔画确实触发了 tldraw 自动分段（超过 600 点切成多笔）`, duringShapes >= 2, true)
    expect(`[${mode}] 连画+松手全程 0 次大面积笔画闪失（区域墨点数无 >10% 突降）`, drops, [])

    // 缩放单调性/抖动测试：固定一条直线，逐帧缩放并比较「实测墨迹中心 y」与「理论 pageToScreen y」的偏差
    await ev(`(()=>{const e=window.__editor;e.setCurrentTool('select');const ids=e.getCurrentPageShapes().map(s=>s.id);if(ids.length)e.run(()=>e.deleteShapes(ids),{history:'ignore',ignoreShapeLock:true});const pts=[];for(let i=0;i<=40;i++)pts.push({x:i*12,y:0,z:0.5});e.createShapes([{type:'draw',x:200,y:400,props:{isPen:false,isComplete:true,size:'m',dash:'solid',color:'black',scale:1,segments:[{type:'free',points:pts}]}}]);e.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}});return 1})()`)
    await sleep(500)
    const offsets = []
    // 简化：直接设置 cam 使 page(400,400) 映射到固定屏幕点 —— 通过 e.pageToScreen 反推比例即可
    for (let i = 0; i < 24; i++) {
      const z = 1 + i * 0.045
      const scr = JSON.parse(await ev(`(()=>{const e=window.__editor;e.setCamera({x:0,y:0,z:${z}},{force:true,animation:{duration:0}});const p=e.pageToScreen?null:null;const s=e.pageToScreen({x:400,y:400});return JSON.stringify({sx:s.x,sy:s.y})})()`))
      // 上面 pageToScreen 是相对当前相机——直接用固定 cam={x:-200,y:-200} 转换理论屏幕位置（线性公式从 p(0,0) 推）
      const geom = JSON.parse(await ev(`(()=>{const e=window.__editor;e.setCamera({x:-200,y:-200,z:${z}},{force:true,animation:{duration:0}});const s1=e.pageToScreen({x:0,y:0});const s2=e.pageToScreen({x:100,y:100});return JSON.stringify({ox:s1.x,oy:s1.y,k:(s2.x-s1.x)/100})})()`))
      await sleep(50)
      const shot = await send('Page.captureScreenshot', { format: 'png' })
      const img = decodePng(Buffer.from(shot.result.data, 'base64'))
      // 在理论屏幕 x = geom.ox + 450*geom.k 处采样垂直截面墨迹中心
      const sx = Math.round(geom.ox + 450 * geom.k)
      let sumY = 0, cnt = 0
      if (sx >= 20 && sx < img.w - 20) {
        for (let y = Math.max(50, Math.floor(geom.oy + 330 * geom.k)); y < Math.min(img.h - 50, Math.ceil(geom.oy + 470 * geom.k)); y++) {
          for (let dx = -2; dx <= 2; dx++) {
            const k = (y * img.w + (sx + dx)) * 4
            if (img.data[k] + img.data[k + 1] + img.data[k + 2] < 500) { sumY += y; cnt++ }
          }
        }
      }
      const measuredY = cnt ? sumY / (cnt / 5 || 1) / 5 * 5 / Math.max(1, 1) : 0
      // sumY 是 5 列总和，平均 y = sumY / cnt（cnt 是像素总数）
      const avgY = cnt ? sumY / cnt : 0
      const expectY = geom.oy + 400 * geom.k
      offsets.push(+(avgY - expectY).toFixed(2))
    }
    // 计算相邻偏差的变化（抖动 = 偏差正负来回跳），稳态偏差只应缓慢平滑漂移
    let jitterCount = 0
    for (let i = 2; i < offsets.length; i++) {
      const d1 = offsets[i - 1] - offsets[i - 2], d2 = offsets[i] - offsets[i - 1]
      if (Math.abs(d1) > 0.35 && Math.abs(d2) > 0.35 && d1 * d2 < 0) jitterCount++
    }
    console.log(`[${mode}] zoom offset residuals (measuredY - theoreticalY):`, JSON.stringify(offsets), 'signReversals:', jitterCount)
    expect(`[${mode}] 缩放时笔迹相对理论位置无来回抖动（反向跳变 <= 3 次，SVG 与 Canvas 同等稳定）`, jitterCount <= 3, true)
  }
} catch (e) { console.error('测试异常', e) }
finally {
  await ev(`(()=>{localStorage.setItem('dsh-boards-v1',${JSON.stringify(orig.boards)});if(${JSON.stringify(orig.mode)})localStorage.setItem('dsh-render-mode-v1',${JSON.stringify(orig.mode)});location.reload()})()`)
  await sleep(3000)
  ws.close()
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}
