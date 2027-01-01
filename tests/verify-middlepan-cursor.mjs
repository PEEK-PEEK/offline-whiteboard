// 中键平移与橡皮光圈回归测试：橡皮工具下中键拖动应平移画布、隐藏光圈并显示抓取光标，松开后光圈在真实光标位置恢复（不再停在原地）。
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'

const ctx = await connect()
const { ev, sleep } = ctx
let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)}`)
}

try {
  await withTempBoard(ctx, async () => {
    await preparePixelEnvironment(ctx)
    await ev(`window.__setRenderMode('canvas'); window.__editor.setCurrentTool('eraser'); 1`)
    await sleep(400)
    const beforeShapeCount = await ev(`window.__editor.getCurrentPageShapes().length`)

    // 1) 橡皮工具：普通 pointermove → 光圈显示并跟随光标
    const r0 = JSON.parse(await ev(`JSON.stringify((() => { const r = window.__editor.getContainer().getBoundingClientRect(); return { x: r.left, y: r.top } })())`))
    const x0 = r0.x + 480, y0 = r0.y + 360
    await ev(`(() => { const c = window.__editor.getContainer(); c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: 1, clientX: ${x0}, clientY: ${y0}, buttons: 0, button: -1 })); return 1 })()`)
    await sleep(120)
    const ring1 = JSON.parse(await ev(`(() => { const el = document.querySelector('.dsh-eraser-cursor'); const r = el.getBoundingClientRect(); return JSON.stringify({ display: el.style.display, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }) })()`))
    expect('橡皮工具下光圈可见', ring1.display, 'block')
    expect('光圈中心跟随光标位置', { dx: Math.abs(ring1.cx - x0), dy: Math.abs(ring1.cy - y0) }, (o) => o.dx < 3 && o.dy < 3)

    // 2) 中键按下 + 拖动：相机平移、body 加抓取光标类、相圈隐藏
    const camBefore = JSON.parse(await ev(`JSON.stringify(window.__editor.getCamera())`))
    await ev(`(() => { const c = window.__editor.getContainer(); c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', pointerId: 7, button: 1, buttons: 4, clientX: ${x0}, clientY: ${y0} })); return 1 })()`)
    await sleep(100)
    expect('中键按下进入平移态（body.dsh-middle-panning）', await ev(`document.body.classList.contains('dsh-middle-panning')`), true)
    expect('中键平移期间橡皮光圈隐藏', await ev(`document.querySelector('.dsh-eraser-cursor').style.display`), 'none')

    await ev(`(() => { const c = window.__editor.getContainer(); c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: 7, button: 1, buttons: 4, clientX: ${x0 + 140}, clientY: ${y0 + 70} })); return 1 })()`)
    await sleep(150)
    const camMid = JSON.parse(await ev(`JSON.stringify(window.__editor.getCamera())`))
    expect('中键拖动使画布相机发生平移', { moved: camMid.x !== camBefore.x || camMid.y !== camBefore.y }, { moved: true })
    expect('中键平移中光圈仍未停在原地显示（保持隐藏）', await ev(`document.querySelector('.dsh-eraser-cursor').style.display`), 'none')

    // 3) 松开中键：恢复光圈并在真实光标位置（x0+140, y0+70）显示，而非旧位置
    await ev(`(() => { const c = window.__editor.getContainer(); c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', pointerId: 7, button: 1, buttons: 0, clientX: ${x0 + 140}, clientY: ${y0 + 70} })); return 1 })()`)
    await sleep(180)
    expect('松开中键退出平移态', await ev(`document.body.classList.contains('dsh-middle-panning')`), false)
    const ring2 = JSON.parse(await ev(`(() => { const el = document.querySelector('.dsh-eraser-cursor'); const r = el.getBoundingClientRect(); return JSON.stringify({ display: el.style.display, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }) })()`))
    expect('松开后橡皮光圈恢复显示', ring2.display, 'block')
    expect('松开后光圈中心在真实光标位置（不留在原处）', { dx: Math.abs(ring2.cx - (x0 + 140)), dy: Math.abs(ring2.cy - (y0 + 70)) }, (o) => o.dx < 4 && o.dy < 4)
    expect('中键平移不会在画布上产生擦除/绘制形状', await ev(`window.__editor.getCurrentPageShapes().length`), beforeShapeCount)

    // 4) 再普通移动一下仍能正常跟随
    await ev(`(() => { const c = window.__editor.getContainer(); c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: 1, clientX: ${x0 + 40}, clientY: ${y0 + 30}, buttons: 0, button: -1 })); return 1 })()`)
    await sleep(100)
    const ring3 = JSON.parse(await ev(`(() => { const el = document.querySelector('.dsh-eraser-cursor'); const r = el.getBoundingClientRect(); return JSON.stringify({ cx: r.left + r.width / 2, cy: r.top + r.height / 2 }) })()`))
    expect('退出平移后光圈继续跟随新光标位置', { dx: Math.abs(ring3.cx - (x0 + 40)), dy: Math.abs(ring3.cy - (y0 + 30)) }, (o) => o.dx < 3 && o.dy < 3)

    // 5) 松手惯性：快速拖动后松手沿原方向短暂滑行，随后自动停稳
    await ev(`window.__editor.setCurrentTool('select'); 1`)
    await sleep(700)
    const dragBurst = async (pointerId) => {
      await ev(`(() => { const c = window.__editor.getContainer(); c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', pointerId: ${pointerId}, button: 1, buttons: 4, clientX: ${x0}, clientY: ${y0} })); return 1 })()`)
      await sleep(30)
      for (let i = 1; i <= 6; i++) {
        await ev(`(() => { const c = window.__editor.getContainer(); c.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', pointerId: ${pointerId}, button: 1, buttons: 4, clientX: ${x0 + i * 12}, clientY: ${y0 + i * 5} })); return 1 })()`)
        await sleep(6)
      }
    }
    await dragBurst(11)
    const rel1 = JSON.parse(await ev(`JSON.stringify((() => {
      const ed = window.__editor
      const cam = ed.getCamera()
      const c = ed.getContainer()
      c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', pointerId: 11, button: 1, buttons: 0, clientX: ${x0 + 72}, clientY: ${y0 + 30} }))
      return { cam: { x: cam.x, y: cam.y }, flag: globalThis.__dshPanInertia === true }
    })())`))
    expect('快速拖动松手后进入短暂惯性', rel1.flag, true)
    await sleep(90)
    const camA = JSON.parse(await ev(`JSON.stringify(window.__editor.getCamera())`))
    expect('惯性沿原拖动方向继续滑行', { dx: camA.x - rel1.cam.x, dy: camA.y - rel1.cam.y }, (o) => o.dx > 1 && o.dy > 0.3)
    await sleep(700)
    const camB = JSON.parse(await ev(`JSON.stringify(window.__editor.getCamera())`))
    const flagAfter = await ev(`globalThis.__dshPanInertia === true`)
    await sleep(160)
    const camC = JSON.parse(await ev(`JSON.stringify(window.__editor.getCamera())`))
    expect('惯性短暂并在约 0.8s 内自动停稳', { flag: flagAfter, dx: Math.abs(camC.x - camB.x), dy: Math.abs(camC.y - camB.y) }, (o) => o.flag === false && o.dx < 0.01 && o.dy < 0.01)

    // 6) 滚轮缩放必须立即取消惯性（滚轮监听在 window 捕获阶段，先于容器内的缩放处理器）
    await dragBurst(12)
    const rel2 = JSON.parse(await ev(`JSON.stringify((() => {
      const ed = window.__editor
      const cam = ed.getCamera()
      const c = ed.getContainer()
      c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', pointerId: 12, button: 1, buttons: 0, clientX: ${x0 + 72}, clientY: ${y0 + 30} }))
      return { cam: { x: cam.x, y: cam.y }, flag: globalThis.__dshPanInertia === true }
    })())`))
    expect('第二次快速松手也进入惯性', rel2.flag, true)
    await ev(`(() => { const c = window.__editor.getContainer(); c.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -1, clientX: ${x0}, clientY: ${y0} })); return 1 })()`)
    await sleep(30)
    expect('滚轮缩放立即取消平移惯性', await ev(`globalThis.__dshPanInertia === true`), false)

    // 7) 任意按下（非中键）必须取消惯性
    await sleep(500)
    await dragBurst(13)
    const rel3 = JSON.parse(await ev(`JSON.stringify((() => {
      const ed = window.__editor
      const c = ed.getContainer()
      c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', pointerId: 13, button: 1, buttons: 0, clientX: ${x0 + 72}, clientY: ${y0 + 30} }))
      return { flag: globalThis.__dshPanInertia === true }
    })())`))
    expect('第三次快速松手进入惯性', rel3.flag, true)
    await ev(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', pointerId: 99, button: 0, buttons: 1, clientX: ${x0}, clientY: ${y0} })); 1`)
    await sleep(30)
    expect('非中键按下立即取消平移惯性', await ev(`globalThis.__dshPanInertia === true`), false)
    await ev(`document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', pointerId: 99, button: 0, buttons: 0, clientX: ${x0}, clientY: ${y0} })); 1`)
    expect('惯性/取消过程不产生任何擦除或绘制形状', await ev(`window.__editor.getCurrentPageShapes().length`), beforeShapeCount)
  })
} catch (err) {
  fail++
  console.error('测试异常:', err)
} finally {
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
