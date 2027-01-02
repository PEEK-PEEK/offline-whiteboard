// 数位笔（pointerType:'pen'）钢笔模式/闪烁/防删笔验证 + 小地图擦除后像素级验证
// 全程在临时新建白板上执行（不再触碰 v1/用户白板），结束时自动切回原白板、清理临时白板并核对白板列表。
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'
import { decodePng } from './helpers/png-decode.mjs'

const ctx = await connect()
const { ev, send, sleep, mouse, screenshot } = ctx

let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  if (ok) { pass++; console.log(`✓ ${name}: ${JSON.stringify(got)}`) }
  else { fail++; console.log(`✗ ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? 'predicate' : JSON.stringify(want)}`) }
}

async function ensureVisible() {
  try { await send('Page.bringToFront') } catch {}
  try { await send('Emulation.setFocusEmulationEnabled', { enabled: true }) } catch {}
  const vis = await ev(`document.visibilityState`)
  if (vis !== 'visible') { await ev(`window.dispatchEvent(new Event('focus'))`); await sleep(100) }
}

async function penEvent(type, x, y, buttons, force = 0.5) {
  await mouse(type, x, y, { buttons, pen: true, force, button: 'left' })
}
async function mouseEvent(type, x, y, buttons) {
  await mouse(type, x, y, { buttons })
}
// 驱动常见的笔离板合成 mouse move（原生 PointerEvent + 系统级 mouse move 都测）
async function fireDriverMouseMove(x, y) {
  await ev(`(()=>{const el=document.querySelector('.tl-canvas');el.dispatchEvent(new PointerEvent('pointermove',{pointerType:'mouse',clientX:${x},clientY:${y},button:-1,buttons:0,pointerId:1,bubbles:true}))})()`)
  await mouseEvent('mouseMoved', x, y, 0)
}

try {
  await withTempBoard(ctx, async ({ tempBoardId }) => {
    console.log('临时白板:', tempBoardId)
    await preparePixelEnvironment(ctx)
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
        minPts: draws.length ? Math.min(...draws.map(s => s.props.segments.reduce((a, seg) => a + seg.points.length, 0))) : 0,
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
    await ctx.releasePointer()

    // 真实鼠标左键点击可以正常退出钢笔模式并使用鼠标
    await ev(`window.__editor.setCurrentTool('select')`); await sleep(150)
    await mouseEvent('mousePressed', 980, 660, 1); await sleep(20); await mouseEvent('mouseReleased', 980, 660, 0)
    await ctx.releasePointer()
    await sleep(200)
    expect('B2 真实鼠标左键点击后退出钢笔模式（鼠标可用）', await ev(`window.__editor.getInstanceState().isPenMode`), false)

    // ================= PART A2: 笔尾/侧键切换与画笔十字准心 =================
    await ev(`window.__editor.setCurrentTool('draw')`); await sleep(200)
    const keySwitch = JSON.parse(await ev(`(async () => {
      const ed = window.__editor
      const origSet = Element.prototype.setPointerCapture, origRel = Element.prototype.releasePointerCapture
      Element.prototype.setPointerCapture = function(){}; Element.prototype.releasePointerCapture = function(){}
      const el = document.querySelector('.tl-canvas') || document.querySelector('.tl-container')
      const fire = (type, init) => el.dispatchEvent(new PointerEvent(type, Object.assign({ pointerType:'pen', bubbles:true, cancelable:true, clientX:500, clientY:350, isPrimary:true, pointerId:11 }, init)))
      const log = []
      fire('pointerdown', { buttons:32, button:5, pressure:0.4 }); await new Promise(r=>setTimeout(r,80)); log.push(ed.getCurrentToolId())
      fire('pointermove', { buttons:32, button:-1, pressure:0.4 }); await new Promise(r=>setTimeout(r,80)); log.push(ed.getCurrentToolId())
      fire('pointerup', { buttons:0, button:5, pressure:0 }); await new Promise(r=>setTimeout(r,80)); log.push(ed.getCurrentToolId())
      Element.prototype.setPointerCapture = origSet; Element.prototype.releasePointerCapture = origRel
      ed.setCurrentTool('draw'); await new Promise(r=>setTimeout(r,60))
      fire('pointermove', { buttons:64, button:-1 }); await new Promise(r=>setTimeout(r,60)); const afterSelectKey = ed.getCurrentToolId()
      fire('pointermove', { buttons:0, button:-1 }); await new Promise(r=>setTimeout(r,60)); const released = ed.getCurrentToolId()
      ed.setCurrentTool('draw')
      return JSON.stringify({ log, afterSelectKey, released })
    })()`))
    expect('B3 笔尾/橡皮键按下切 eraser、抬起恢复 draw（无双切/卡住）', keySwitch.log, ['eraser','eraser','draw'])
    expect('B4 侧键2(buttons64)按住切 select、松开恢复 draw', [keySwitch.afterSelectKey, keySwitch.released], ['select','draw'])
    await sleep(150)
    await mouse('mouseMoved', 520, 360, { pen: true }); await sleep(200)
    const hoverCross = JSON.parse(await ev(`(()=>{const c=document.querySelector('.dsh-draw-crosshair'); const cv=document.querySelector('.tl-canvas'); return JSON.stringify({ display: c?getComputedStyle(c).display:null, cls: document.body.classList.contains('dsh-draw-cursor'), cursor: cv?getComputedStyle(cv).cursor:null })})()`))
    expect('B5 画笔工具悬停：自绘十字准心显示且原生十字光标隐藏', hoverCross, { display: 'block', cls: true, cursor: 'none' })
    await mouse('mousePressed', 520, 360, { pen: true, force: 0.4 }); await sleep(20)
    await mouse('mouseMoved', 560, 370, { buttons: 1, pen: true, force: 0.4 }); await sleep(40)
    const drawCross = JSON.parse(await ev(`(()=>{const c=document.querySelector('.dsh-draw-crosshair'); return JSON.stringify({ display: c?getComputedStyle(c).display:null, tool: window.__editor.getCurrentToolId() })})()`))
    await mouse('mouseReleased', 560, 370, { pen: true, force: 0.05, buttons: 0 }); await sleep(120)
    const liftCross = await ev(`getComputedStyle(document.querySelector('.dsh-draw-crosshair')).display`)
    expect('B6 落笔与抬笔期间自绘准心持续显示（不闪隐）', [drawCross.display, liftCross, drawCross.tool], ['block','block','draw'])
    await ev(`window.__editor.setCurrentTool('select')`); await sleep(160)
    const selCross = JSON.parse(await ev(`(()=>{const c=document.querySelector('.dsh-draw-crosshair'); const cv=document.querySelector('.tl-canvas'); return JSON.stringify({ display: c?getComputedStyle(c).display:null, cls: document.body.classList.contains('dsh-draw-cursor'), cursor: cv?getComputedStyle(cv).cursor?.slice(0,4):null })})()`))
    expect('B7 切回选择工具：准心隐藏、原生光标恢复', selCross, { display:'none', cls:false, cursor:'url(' })

    // ================= PART B: 小地图只画未被擦掉的墨迹（Canvas 与 SVG 两模式） =================
    async function shotMinimap() {
      const rect = JSON.parse(await ev(`(()=>{const c=document.querySelector('.tlui-minimap canvas');if(!c)return 'null';const r=c.getBoundingClientRect();return JSON.stringify({x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)})})()`))
      if (!rect || !rect.width) return null
      const img = decodePng(await screenshot(rect))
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
      await preparePixelEnvironment(ctx)
      await ensureVisible()
      // 清空临时白板并设 camera=(0,0,1)，使 page 坐标与 screen 坐标一致（便于鼠标测试）
      await ev(`(()=>{const e=window.__editor;const ids=e.getCurrentPageShapes().map(s=>s.id);if(ids.length)e.run(()=>e.deleteShapes(ids),{history:'ignore',ignoreShapeLock:true});e.clearHistory();e.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}});e.setCurrentTool('eraser');return 1})()`)
      await sleep(400)
      await ev(`(()=>{document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click();document.querySelector('[data-testid="dsh-eraser-size-m"]')?.click();return 1})()`)
      // 关闭速度变宽（点开关如果当前为开）
      await ev(`(()=>{const t=document.querySelector('[data-testid="dsh-eraser-speed-panel-toggle"]');if(t&&t.getAttribute('aria-pressed')==='true')t.click();return 1})()`)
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
      expect(`[${mode}] 远处的大擦痕形状不会在小地图上产生任何矩形像素`, mFakeErase ? mFakeErase.dark : -1, m0.dark)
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
        await mouseEvent('mouseReleased', x, 302, 0); await ctx.releasePointer(); await sleep(120)
      }
      await sleep(700)
      const mAfterPartial = await shotMinimap()
      const midShapeCount = await ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='dsh-erase').length`)
      console.log(`  [${mode}] after partial: eraseShapes=${midShapeCount}, minimap dark: before=${m0?.dark}, fakeErase=${mFakeErase?.dark}, afterPartial=${mAfterPartial?.dark}`)
      expect(`[${mode}] 局部擦除后原笔迹保留（非破坏）`, await ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw').length`), 2)
      expect(`[${mode}] 局部擦除后小地图形状像素减少（不再画被擦掉的线段）`, !!(mAfterPartial && m0 && mAfterPartial.dark < m0.dark - 6), true)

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
            await mouseEvent('mouseReleased', x, lineY + 32, 0); await ctx.releasePointer()
            await sleep(120)
          }
        }
      }
      await sleep(500)
      const finalState = JSON.parse(await ev(`(()=>{const e=window.__editor;const b=e.getCurrentPageBounds();return JSON.stringify({draws:e.getCurrentPageShapes().filter(s=>s.type==='draw').length,eraseShapes:e.getCurrentPageShapes().filter(s=>s.type==='dsh-erase').length,bounds:b?{w:Math.round(b.w),h:Math.round(b.h)}:null})})()`))
      const mFinal = await shotMinimap()
      console.log(`  [${mode}] after full erase:`, JSON.stringify(finalState), 'minimap dark:', mFinal?.dark)
      expect(`[${mode}] 擦光后 0 条可见原笔迹残留`, finalState.draws, 0)
      expect(`[${mode}] 擦光后小地图形状像素清空`, !!mFinal && mFinal.dark <= 2, true)
    }

    // 全新环境默认小地图收起：先确保小地图展开（临时板上的实例状态，切回原板不影响用户原设置）
    await ev(`(()=>{ if(!document.querySelector('.tlui-minimap canvas')) document.querySelector('[data-testid="minimap.toggle-button"]')?.click(); return 1 })()`)
    await sleep(800)
    await runMinimapSuite('canvas')
    await runMinimapSuite('svg')
  })
} catch (err) {
  fail++
  console.error('测试异常:', err)
} finally {
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
