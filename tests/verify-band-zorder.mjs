// Canvas 瓦片引擎 band 空间过滤 / 重叠合并的像素级 z 序回归测试：
// 验证非墨迹对象（几何图形/便签等）与墨迹在「之上 / 之下 / 交错顺序 / 从空白区移入移出」时都保持精确的图层顺序。
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'
import { decodePng } from './helpers/png-decode.mjs'

const ctx = await connect()
const { ev, sleep, screenshot } = ctx
let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = typeof want === 'function' ? want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)}`)
}

async function pixelAt(pageX, pageY) {
  const p = JSON.parse(await ev(`(() => { const ed = window.__editor; const s = ed.pageToScreen({ x: ${pageX}, y: ${pageY} }); return JSON.stringify({ x: s.x, y: s.y, vw: window.innerWidth, vh: window.innerHeight }) })()`))
  const img = decodePng(await screenshot())
  const kx = img.w / p.vw, ky = img.h / p.vh
  const sx = Math.max(0, Math.min(img.w - 1, Math.round(p.x * kx)))
  const sy = Math.max(0, Math.min(img.h - 1, Math.round(p.y * ky)))
  const k = (sy * img.w + sx) * 4
  const px = { r: img.data[k], g: img.data[k + 1], b: img.data[k + 2] }
  // tldraw geo 的 red fill='solid' 渲染为浅红底色（约 rgb(244,218,219)）；blue 墨迹为深蓝
  return { ...px, dark: px.r + px.g + px.b < 330, red: px.r > 200 && px.r > px.g + 12 && px.r > px.b + 12, blue: px.b > px.r + 30 && px.b > px.g + 10 }
}


async function reset(setup) {
  await ev(`(() => { const ed = window.__editor; const ids = ed.getCurrentPageShapes().map(s => s.id); if (ids.length) ed.run(() => ed.deleteShapes(ids), { history: 'ignore', ignoreShapeLock: true }); ed.clearHistory(); ed.selectNone(); ed.setCurrentTool('select'); ed.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true }); ${setup}; return 1 })()`)
  await sleep(500)
}

try {
  await withTempBoard(ctx, async () => {
    await preparePixelEnvironment(ctx)
    await ev(`window.__setRenderMode('canvas'); 1`)
    await sleep(200)

    // 1) 矩形在墨迹之上：draw 先创建、rect 后创建（z 更高）→ 重叠处应看到红色矩形
    await reset(`ed.run(() => { ed.createShapes([{ id: 'shape:bz-d1', type: 'draw', x: 300, y: 250, props: { color: 'black', size: 'xl', dash: 'solid', fill: 'none', scale: 1, isPen: false, isComplete: true, isClosed: false, segments: [{ type: 'free', points: [{ x: 0, y: 30 }, { x: 160, y: 30 }] }] } }]); ed.createShapes([{ id: 'shape:bz-r1', type: 'geo', x: 360, y: 240, props: { geo: 'rectangle', w: 120, h: 100, color: 'red', fill: 'solid', dash: 'solid', size: 'm' } }]) }, { history: 'ignore' })`)
    const p1 = await pixelAt(410, 280)
    expect('矩形在墨迹之上：重叠处像素为矩形红色（不是墨色）', { red: p1.red, dark: p1.dark }, { red: true, dark: false })
    const p1out = await pixelAt(460, 260)
    expect('矩形在墨迹之上：矩形非重叠区仍为红色', p1out.red, true)

    // 2) 矩形在墨迹之下：rect 先创建、draw 后创建 → 重叠处应看到黑色墨迹压在红色矩形上
    await reset(`ed.run(() => { ed.createShapes([{ id: 'shape:bz-r2', type: 'geo', x: 360, y: 240, props: { geo: 'rectangle', w: 120, h: 100, color: 'red', fill: 'solid', dash: 'solid', size: 'm' } }]); ed.createShapes([{ id: 'shape:bz-d2', type: 'draw', x: 300, y: 250, props: { color: 'black', size: 'xl', dash: 'solid', fill: 'none', scale: 1, isPen: false, isComplete: true, isClosed: false, segments: [{ type: 'free', points: [{ x: 0, y: 30 }, { x: 160, y: 30 }] }] } }]) }, { history: 'ignore' })`)
    const p2 = await pixelAt(410, 280)
    expect('矩形在墨迹之下：重叠处像素为墨色（墨迹盖住矩形）', { dark: p2.dark, red: p2.red }, { dark: true, red: false })

    // 3) 交错顺序：draw1(黑) → rect(红) → draw2(蓝)，同区域重叠
    //    → 在 draw1 的线位置（rect 内、draw2 线外）应看到红色（rect 盖住 draw1）
    //    → 在 draw2 的线位置应看到蓝色（draw2 盖住 rect）
    await reset(`ed.run(() => {
      ed.createShapes([{ id: 'shape:bz-d3a', type: 'draw', x: 300, y: 250, props: { color: 'black', size: 'xl', dash: 'solid', fill: 'none', scale: 1, isPen: false, isComplete: true, isClosed: false, segments: [{ type: 'free', points: [{ x: 0, y: 30 }, { x: 160, y: 30 }] }] } }]);
      ed.createShapes([{ id: 'shape:bz-r3', type: 'geo', x: 360, y: 240, props: { geo: 'rectangle', w: 120, h: 100, color: 'red', fill: 'solid', dash: 'solid', size: 'm' } }]);
      ed.createShapes([{ id: 'shape:bz-d3b', type: 'draw', x: 300, y: 290, props: { color: 'blue', size: 'xl', dash: 'solid', fill: 'none', scale: 1, isPen: false, isComplete: true, isClosed: false, segments: [{ type: 'free', points: [{ x: 0, y: 30 }, { x: 160, y: 30 }] }] } }]);
    }, { history: 'ignore' })`)
    const p3a = await pixelAt(410, 280)
    const p3b = await pixelAt(410, 320)
    expect('交错 z 序：中间矩形盖住下方墨迹（红线位置显示红色）', { red: p3a.red, dark: p3a.dark }, { red: true, dark: false })
    expect('交错 z 序：上方墨迹盖住矩形（蓝线位置显示蓝色）', { blue: p3b.blue }, { blue: true })
    expect('交错 z 序生成 2 个 band（墨迹被矩形切成上下两段）', await ev(`window.__inkCanvasStats().bands`), 2)

    // 4) 动态重排：rect 初始远离墨迹（不与墨迹重叠，会被 band 合并忽略）→ 移到墨迹上（rect 创建较晚所以在墨迹之上）→ 再移走
    await reset(`ed.run(() => {
      ed.createShapes([{ id: 'shape:bz-d4', type: 'draw', x: 300, y: 250, props: { color: 'black', size: 'xl', dash: 'solid', fill: 'none', scale: 1, isPen: false, isComplete: true, isClosed: false, segments: [{ type: 'free', points: [{ x: 0, y: 30 }, { x: 160, y: 30 }] }] } }]);
      ed.createShapes([{ id: 'shape:bz-r4', type: 'geo', x: 900, y: 240, props: { geo: 'rectangle', w: 120, h: 100, color: 'red', fill: 'solid', dash: 'solid', size: 'm' } }]);
    }, { history: 'ignore' })`)
    const p4a = await pixelAt(410, 280)
    expect('矩形远离墨迹时：墨迹正常显示（黑色）', p4a.dark, true)
    await ev(`(() => { const ed = window.__editor; ed.run(() => ed.updateShapes([{ id: 'shape:bz-r4', type: 'geo', x: 360, y: 240 }]), { history: 'ignore' }); return 1 })()`)
    await sleep(600)
    const p4b = await pixelAt(410, 280)
    expect('矩形移入墨迹上方后：立即按正确 z 序覆盖墨迹（红色）', { red: p4b.red, dark: p4b.dark }, { red: true, dark: false })
    await ev(`(() => { const ed = window.__editor; ed.run(() => ed.updateShapes([{ id: 'shape:bz-r4', type: 'geo', x: 900, y: 240 }]), { history: 'ignore' }); return 1 })()`)
    await sleep(600)
    const p4c = await pixelAt(410, 280)
    expect('矩形移走后：墨迹重新显示（黑色）', p4c.dark, true)
    await ev(`(() => { const ed = window.__editor; ed.setCamera({ x: 0, y: 0, z: 0.4 }, { immediate: true }); return 1 })()`)
    await sleep(500)
    const p4d = await pixelAt(410, 280)
    expect('缩小到广角后墨迹仍准确渲染（黑色）', p4d.dark, true)

    // 5) 在空白矩形上落笔：正在书写的未完成笔迹（isComplete:false）也必须临时参与 band 重叠判定，
    //    否则新笔迹 z 低于较晚创建的矩形，整段书写期间会被矩形遮住，直到抬笔才出现。
    await reset(`ed.run(() => {
      ed.createShapes([{ id: 'shape:bz-r5', type: 'geo', x: 300, y: 220, props: { geo: 'rectangle', w: 220, h: 140, color: 'red', fill: 'solid', dash: 'solid', size: 'm' } }]);
      ed.createShapes([{ id: 'shape:bz-d5', type: 'draw', x: 320, y: 280, props: { color: 'black', size: 'xl', dash: 'solid', fill: 'none', scale: 1, isPen: false, isComplete: false, isClosed: false, segments: [{ type: 'free', points: [{ x: 0, y: 0 }, { x: 80, y: 0 }, { x: 160, y: 0 }] }] } }]);
    }, { history: 'ignore' })`)
    await sleep(500)
    const p5a = await pixelAt(400, 280)
    expect('空白矩形上手写中（未完成笔迹）：墨迹即显示在矩形之上（不被遮住）', { dark: p5a.dark, red: p5a.red }, { dark: true, red: false })
    await ev(`(() => { const ed = window.__editor; ed.run(() => ed.updateShapes([{ id: 'shape:bz-d5', type: 'draw', x: 320, y: 280, props: { color: 'black', size: 'xl', dash: 'solid', fill: 'none', scale: 1, isPen: false, isComplete: true, isClosed: false, segments: [{ type: 'free', points: [{ x: 0, y: 0 }, { x: 80, y: 0 }, { x: 160, y: 0 }] }] } }]), { history: 'ignore' }); return 1 })()`)
    await sleep(500)
    const p5b = await pixelAt(400, 280)
    expect('未完成笔迹抬笔完成后：墨迹仍正确显示在矩形之上', { dark: p5b.dark, red: p5b.red }, { dark: true, red: false })

    // 6) 非墨迹形状只改尺寸（x/y 不变）：bounding box 缓存必须失效，否则 band 仍按旧包围盒判定不重叠，层级错误。
    await reset(`ed.run(() => {
      ed.createShapes([{ id: 'shape:bz-d6', type: 'draw', x: 300, y: 250, props: { color: 'black', size: 'xl', dash: 'solid', fill: 'none', scale: 1, isPen: false, isComplete: true, isClosed: false, segments: [{ type: 'free', points: [{ x: 0, y: 30 }, { x: 160, y: 30 }] }] } }]);
      ed.createShapes([{ id: 'shape:bz-r6', type: 'geo', x: 360, y: 100, props: { geo: 'rectangle', w: 120, h: 20, color: 'red', fill: 'solid', dash: 'solid', size: 'm' } }]);
    }, { history: 'ignore' })`)
    const p6a = await pixelAt(410, 280)
    expect('矩形尚未盖住墨迹：墨迹显示为黑色', p6a.dark, true)
    await ev(`(() => { const ed = window.__editor; ed.run(() => ed.updateShapes([{ id: 'shape:bz-r6', type: 'geo', x: 360, y: 100, props: { geo: 'rectangle', w: 120, h: 260, color: 'red', fill: 'solid', dash: 'solid', size: 'm' } }]), { history: 'ignore' }); return 1 })()`)
    await sleep(600)
    const p6b = await pixelAt(410, 280)
    expect('矩形仅改高度（x/y 不变）盖住墨迹后：立即显示矩形红色在上', { red: p6b.red, dark: p6b.dark }, { red: true, dark: false })
  })
} catch (err) {
  fail++
  console.error('测试异常:', err)
} finally {
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
