// 超大选区（整板全墨迹选中）快速拖动回归：
//  - 拖动期间不进 tldraw 逐条形状更新，仅 CSS translate 平移墨迹 band 画布/选中 DOM 形状/选区叠加层
//  - 松手一次性提交全部位移、引擎重绘正确落点、Ctrl+Z 单步撤销
//  - 小选区拖动仍走 tldraw 正常路径
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'
import { decodePng } from './helpers/png-decode.mjs'

const ctx = await connect()
const { ev, sleep, mouse, send, screenshot } = ctx
let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)}`)
}
function mkLine(id, x0, y0, x1, y1) {
  const n = 6
  const pts = []
  for (let i = 0; i <= n; i++) pts.push({ x: +((x1 - x0) * i / n).toFixed(3), y: +((y1 - y0) * i / n).toFixed(3), z: 0.5 })
  return {
    id, type: 'draw', x: x0, y: y0,
    props: { color: 'black', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1, fill: 'none', segments: [{ type: 'free', points: pts }] },
  }
}
const ctrlZ = async () => {
  await ev(`document.activeElement?.blur?.(); 1`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 0 })
  await sleep(650)
}
const darkAtPage = async (px, py) => {
  const scr = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: ${px}, y: ${py} }))`))
  const w = await ev(`innerWidth`), h = await ev(`innerHeight`)
  const img = decodePng(await screenshot({ x: 0, y: 0, width: w, height: h }))
  const lx = Math.round(scr.x), ly = Math.round(scr.y)
  let sum = 0, n = 0
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const k = ((ly + dy) * img.w + (lx + dx)) * 4
    if (k >= 0 && k + 2 < img.data.length) { sum += img.data[k] + img.data[k + 1] + img.data[k + 2]; n++ }
  }
  return n ? sum / n / 3 : 255
}

try {
  await withTempBoard(ctx, async () => {
    await preparePixelEnvironment(ctx)
    await ev(`window.__setRenderMode('canvas'); window.__editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true }); 1`)
    await sleep(450)
    const shapes = []
    let n = 0
    for (let row = 0; row < 10; row++) {
      for (let col = 0; col < 24; col++) {
        const x = 80 + col * 45, y = 90 + row * 55
        shapes.push(mkLine(`shape:md-${n++}`, x, y, x + 26, y))
      }
    }
    await ev(`window.__editor.createShapes(${JSON.stringify(shapes)}); 1`)
    await ev(`(() => { try { window.__editor.createShape({ id: 'shape:md-geo', type: 'geo', x: 100, y: 685, props: { geo: 'rectangle', w: 80, h: 44, color: 'red', fill: 'solid' } }); window.__mdGeoOk = true } catch (e) { window.__mdGeoOk = String(e) } return 1 })()`)
    await sleep(750)
    const geoOk = await ev(`window.__mdGeoOk === true`)
    console.log('   geo DOM 形状创建:', await ev(`JSON.stringify(window.__mdGeoOk)`))
    expect('测试白板：240 条墨迹 + 1 个 DOM 图形', `${await ev(`window.__editor.getCurrentPageShapes().length`)}/${geoOk}`, geoOk ? '241/true' : (v) => v.startsWith('240/'))
    await ev(`window.__editor.setCurrentTool('select'); window.__editor.selectAll(); 1`)
    await sleep(350)
    const selCount = await ev(`window.__editor.getSelectedShapeIds().length`)
    const totalShapes = await ev(`window.__editor.getCurrentPageShapes().length`)
    expect('全选后所有 draw 与 DOM 图形均被选中', `${selCount}/${totalShapes}`, `${totalShapes}/${totalShapes}`)
    // 找一个可命中已选中笔迹的屏幕点
    const pick = JSON.parse(await ev(`(() => {
      const ed = window.__editor; const sel = new Set(ed.getSelectedShapeIds())
      for (let gy = 80; gy < innerHeight - 80; gy += 18) for (let gx = 80; gx < innerWidth - 80; gx += 18) {
        // 避开选区缩放手柄/旋转角（这些透明手柄命中时按设计交回 tldraw 处理缩放/旋转）
        const el = document.elementFromPoint(gx, gy)
        if (el && el.closest('[data-testid^="selection."], .tl-resize-handle, .tl-rotate-corner, .tl-corner-handle')) continue
        const hit = ed.getShapeAtPoint(ed.screenToPage({ x: gx, y: gy }), { hitInside: true, hitLabels: false, margin: 4 })
        if (hit && sel.has(hit.id) && hit.type === 'draw') return JSON.stringify({ x: gx, y: gy, id: hit.id })
      }
      return 'null'
    })()`))
    expect('找到已选中笔迹上的拖动起点', !!pick, true)
    const orig = JSON.parse(await ev(`JSON.stringify(Object.fromEntries(window.__editor.getSelectedShapeIds().map(id => { const s = window.__editor.getShape(id); return [id, { x: s.x, y: s.y }] })))`))
    await ev(`(() => {
      const ed = window.__editor
      window.__mdUpdates = 0
      if (!ed.__mdWrapped) {
        ed.__mdWrapped = true
        const o = ed.updateShapes.bind(ed)
        ed.updateShapes = function (...a) { window.__mdUpdates++; return o(...a) }
      }
      window.__mdFrames0 = window.__inkCanvasStats().frames
      return 1
    })()`)

    // 1) 快速拖动：按下 + 8 次移动，每次 (+6,+3) 屏幕像素（zoom=1 → 页面 +48,+24）
    await mouse('mouseMoved', pick.x, pick.y, { buttons: 0 })
    await mouse('mousePressed', pick.x, pick.y, { buttons: 1 })
    await sleep(25)
    for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', pick.x + i * 6, pick.y + i * 3, { buttons: 1 }); await sleep(12) }
    const geoId = geoOk ? 'shape:md-geo' : null
    const mid = JSON.parse(await ev(`JSON.stringify((() => {
      const ed = window.__editor, cont = ed.getContainer()
      const band = cont.querySelector('.dsh-ink-canvas')
      const geo = ${JSON.stringify(geoId)} ? cont.querySelector('.tl-shape[data-shape-id="shape:md-geo"]') : null
      const ov = cont.querySelector('.tl-overlays > .tl-html-layer')
      const first = ed.getShape(${JSON.stringify(pick.id)})
      return {
        cls: cont.classList.contains('dsh-fast-drag'),
        unchanged: first.x === ${orig[pick.id].x} && first.y === ${orig[pick.id].y},
        varX: cont.style.getPropertyValue('--dsh-fd-x'),
        bandT: band ? getComputedStyle(band).translate : null,
        geoT: geo ? getComputedStyle(geo).translate : null,
        geoMarked: geo ? geo.getAttribute('data-dsh-fastsel') : 'no-geo',
        ovT: ov ? getComputedStyle(ov).translate : null,
        updates: window.__mdUpdates,
        bodyCls: document.body.classList.contains('dsh-fast-dragging'),
      }
    })())`))
    console.log('  拖动中状态:', JSON.stringify(mid))
    expect('拖动中进入快速通道：样式类/抓取光标/选区', `${mid.cls}/${mid.bodyCls}/${mid.varX}`, (s) => s.startsWith('true/true/') && s.length > 10)
    expect('快速拖动期间不逐条更新形状位置（store 位置保持原位）', `${mid.unchanged}/${mid.updates}`, 'true/0')
    expect('墨迹 band 画布随拖动平移（CSS translate 非 none）', mid.bandT, (t) => !!t && t !== 'none' && t.includes('48'))
    expect('选区叠加层同步平移', mid.ovT, (t) => !!t && t !== 'none')
    if (geoOk) expect('选中的 DOM 图形随拖动平移且带快速标记', `${mid.geoMarked}/${mid.geoT}`, (s) => s.startsWith('1/') && s.includes('48'))

    // 2) 松手：一次性提交全部位移（页面 +48,+24）
    await mouse('mouseReleased', pick.x + 48, pick.y + 24, { buttons: 0 })
    await sleep(700)
    const after = JSON.parse(await ev(`JSON.stringify((() => {
      const ed = window.__editor, cont = ed.getContainer()
      let moved = 0, bad = 0
      for (const [id, o] of Object.entries(${JSON.stringify(orig)})) {
        const s = ed.getShape(id)
        if (!s) { bad++; continue }
        if (Math.abs(s.x - (o.x + 48)) < 0.01 && Math.abs(s.y - (o.y + 24)) < 0.01) moved++; else bad++
      }
      const s0 = window.__inkCanvasStats()
      return {
        moved, bad,
        cls: cont.classList.contains('dsh-fast-drag'),
        markedLeft: cont.querySelectorAll('[data-dsh-fastsel]').length,
        frames: s0.frames - window.__mdFrames0, tiles: s0.tiles,
        sel: ed.getSelectedShapeIds().length,
        updates: window.__mdUpdates,
      }
    })())`))
    console.log('  松手提交后:', JSON.stringify(after))
    expect('松手后一次性提交全部形状位移（+48,+24）', `${after.moved}/${after.bad}`, `${totalShapes}/0`)
    expect('提交为单次 updateShapes 批量调用且清理快速拖动样式', `${after.updates}/${after.cls}/${after.markedLeft}/${after.sel}`, `1/false/0/${totalShapes}`)
    expect('提交后墨迹引擎已重绘瓦片', `${after.frames > 0}/${after.tiles > 0}`, 'true/true')

    // 像素：第一条线 md-0 从 (80,90)-(106,90) 移到 (128,114)-(154,114)，新位置有墨、旧位置恢复背景
    const newDark = await darkAtPage(141, 114)
    const oldDark = await darkAtPage(93, 90)
    expect('像素落点：墨迹已绘制在新位置', newDark, (v) => v < 160)
    expect('像素落点：旧位置不再有墨迹', oldDark, (v) => v > 170)

    // 3) 单步撤销：Ctrl+Z 一次恢复全部形状
    await ctrlZ()
    const undo = JSON.parse(await ev(`JSON.stringify((() => {
      const ed = window.__editor
      let restored = 0, bad = 0
      for (const [id, o] of Object.entries(${JSON.stringify(orig)})) {
        const s = ed.getShape(id)
        if (s && Math.abs(s.x - o.x) < 0.01 && Math.abs(s.y - o.y) < 0.01) restored++; else bad++
      }
      return { restored, bad, count: ed.getCurrentPageShapes().length, canUndo: ed.getCanUndo?.(), canRedo: ed.getCanRedo?.() }
    })())`))
    console.log('  撤销后状态:', JSON.stringify(undo))
    expect('Ctrl+Z 单步撤销恢复全部形状位置', `${undo.restored}/${undo.bad}`, `${totalShapes}/0`)

    // 4) 小选区拖动仍走 tldraw 正常路径（拖动中就更新形状；不走快速通道样式）
    await ev(`(() => { const ed = window.__editor; ed.select('shape:md-1', 'shape:md-2'); return 1 })()`)
    await sleep(250)
    const smallPick = JSON.parse(await ev(`(() => {
      const ed = window.__editor; const b = ed.getShapePageBounds('shape:md-1'); const scr = ed.pageToScreen({ x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 }); return JSON.stringify({ x: scr.x, y: scr.y })
    })()`))
    const s1Before = JSON.parse(await ev(`JSON.stringify({ x: window.__editor.getShape('shape:md-1').x, y: window.__editor.getShape('shape:md-1').y })`))
    await mouse('mouseMoved', smallPick.x, smallPick.y, { buttons: 0 })
    await mouse('mousePressed', smallPick.x, smallPick.y, { buttons: 1 })
    await sleep(25)
    for (let i = 1; i <= 5; i++) { await mouse('mouseMoved', smallPick.x + i * 6, smallPick.y + i * 2, { buttons: 1 }); await sleep(14) }
    const smallMid = JSON.parse(await ev(`JSON.stringify({ x: window.__editor.getShape('shape:md-1').x, y: window.__editor.getShape('shape:md-1').y, cls: window.__editor.getContainer().classList.contains('dsh-fast-drag') })`))
    await mouse('mouseReleased', smallPick.x + 30, smallPick.y + 10, { buttons: 0 })
    await sleep(350)
    const smallAfter = JSON.parse(await ev(`JSON.stringify({ x: window.__editor.getShape('shape:md-1').x, y: window.__editor.getShape('shape:md-1').y })`))
    expect('小选区仍走 tldraw 正常移动（拖动中已更新形状、无快速通道样式）', `${Math.abs(smallMid.x - (s1Before.x + 30)) < 1 && Math.abs(smallMid.y - (s1Before.y + 10)) < 1}/${smallMid.cls}`, 'true/false')
    expect('小选区松手后位置保持正确', `${Math.abs(smallAfter.x - (s1Before.x + 30)) < 0.01}/${Math.abs(smallAfter.y - (s1Before.y + 10)) < 0.01}`, 'true/true')
  })
} catch (err) {
  fail++
  console.error('测试异常:', err)
} finally {
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
