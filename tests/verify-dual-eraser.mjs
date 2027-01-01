// 双模式（Canvas 瓦片 / SVG 矢量）局部擦除 + 整笔擦除 GUI 像素级验证
// 直接通过真实鼠标事件 + Page.captureScreenshot 屏幕像素判定，全程在临时新建白板上进行，不碰用户白板。
// 通过 tests/helpers/cdp.mjs 连接调试端口（默认 9223 / WB_DEBUG_PORT），结束时切回原白板并清理临时板。
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'
import { decodePng, makeCounter } from './helpers/png-decode.mjs'

const ctx = await connect()
const { ev, send, sleep, mouse, screenshot, onEvent } = ctx

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = typeof want === 'function' ? !!want(got) : String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${typeof want === 'function' ? 'predicate' : want}`)
}

const screencastFrames = []
let screencastOn = false
const offScreencast = onEvent('Page.screencastFrame', (p) => {
  if (screencastOn) screencastFrames.push({ data: p.data, ts: p.metadata?.timestamp || 0 })
})

try {
  await withTempBoard(ctx, async ({ tempBoardId }) => {
    console.log('临时白板:', tempBoardId)
    await preparePixelEnvironment(ctx)
    const vp = JSON.parse(await ev(`JSON.stringify({ w: window.innerWidth, h: window.innerHeight })`))
    const clip = { x: 0, y: 0, width: vp.w, height: vp.h }
    console.log(`视口: ${vp.w}x${vp.h}`)

    const shotClip = () => screenshot(clip)

    async function runModeTests(mode) {
      console.log(`\n==================== 模式: ${mode.toUpperCase()} ====================`)
      // 清理临时白板并设置视角/模式
      await ev(`(() => {
        const e = window.__editor
        window.__setRenderMode(${JSON.stringify(mode)})
        e.setCurrentTool('select')
        const sh = e.getCurrentPageShapes()
        if (sh.length) e.run(() => e.deleteShapes(sh.map(s => s.id)), { history: 'ignore', ignoreShapeLock: true })
        e.clearHistory()
        e.setCamera({ x: -150, y: -80, z: 1 }, { force: true, animation: { duration: 0 } })
        return 'ok'
      })()`)
      await preparePixelEnvironment(ctx)
      await sleep(800)
      const actualMode = await ev(`window.__getRenderMode()`)
      expect(`[${mode}] 渲染引擎已切换`, actualMode, mode)

      // 画两条水平笔迹：y=180 (x 200..800) 和 y=420
      const ids = JSON.parse(await ev(`(() => { const e = window.__editor; function mk() { return Array.from({ length: 41 }, (_, i) => ({ x: i * 15, y: 0, z: 0.5 })) } e.createShapes([ { type: 'draw', x: 200, y: 180, props: { color: 'black', size: 'xl', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: mk() }] } }, { type: 'draw', x: 200, y: 420, props: { color: 'red', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: mk() }] } } ]); return JSON.stringify(e.getCurrentPageShapes().map(s => s.id)) })()`))
      await sleep(800)

      const probePts = async (pts) => {
        const scr = JSON.parse(await ev(`JSON.stringify([${pts.map(([x, y]) => `window.__editor.pageToScreen({ x: ${x}, y: ${y} })`).join(',')}])`))
        const png = await shotClip()
        const f = makeCounter(png, clip.x, clip.y, clip.width, clip.height)
        return scr.map((s) => f(s.x, s.y, 2).dark)
      }

      const initDark = await probePts([[380, 180], [380, 420], [260, 180]])
      if (initDark.some((v) => v <= 3)) {
        const fs = await import('node:fs')
        fs.writeFileSync('tmp-dbg-' + mode + '.png', await shotClip())
        console.log('   init screen dbg:', await ev(`JSON.stringify({ cam: window.__editor.getCamera(), bbox: window.__editor.getCurrentPageBounds(), shapes: window.__editor.getCurrentPageShapes().map(s => ({ type: s.type, x: s.x, y: s.y })) })`))
      }
      expect(`[${mode}] 初始两条笔迹在屏幕可见`, initDark.map((v) => v > 3).join(','), 'true,true,true')

      // 擦除面板切到局部模式 + 中号
      await ev(`window.__editor.setCurrentTool('eraser')`); await sleep(400)
      await ev(`(() => { document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click(); document.querySelector('[data-testid="dsh-eraser-size-m"]')?.click(); return 'ok' })()`)
      await sleep(200)

      // 1) 局部擦除 x=380 竖列：先测试拖动中实时可见擦除，再松手
      const pa = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 380, y: 145 }))`))
      const pb = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 380, y: 450 }))`))
      await mouse('mouseMoved', pa.x, pa.y, { buttons: 0 }); await mouse('mousePressed', pa.x, pa.y, { buttons: 1 })
      for (let i = 1; i <= 16; i++) { await mouse('mouseMoved', pa.x, pa.y + ((pb.y - pa.y) * i) / 16, { buttons: 1 }); await sleep(12) }
      await sleep(180)
      const midDark = await probePts([[380, 180], [380, 420], [260, 180]])
      expect(`[${mode}] 局部擦除【拖动中实时预览】擦处已消失`, midDark.map((v, i) => i < 2 ? v < 3 : v > 3).join(','), 'true,true,true')
      await mouse('mouseReleased', pb.x, pb.y, { buttons: 0 })
      await ctx.releasePointer()
      await sleep(400)
      const sAfter = JSON.parse(await ev(`(() => { const e = window.__editor; return JSON.stringify({ erase: e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').length, draws: e.getCurrentPageShapes().filter(s => s.type === 'draw').length }) })()`))
      const afterDark = await probePts([[380, 180], [380, 420], [260, 180]])
      expect(`[${mode}] 局部擦除松手：生成 1 个擦痕、原笔迹保留`, `${sAfter.erase}/${sAfter.draws}`, '1/2')
      expect(`[${mode}] 局部擦除松手后屏幕像素正确`, `${afterDark[0] < 3}/${afterDark[1] < 3}/${afterDark[2] > 3}`, 'true/true/true')

      // 撤销/重做
      await ev(`window.__editor.undo()`); await sleep(450)
      const uDark = await probePts([[380, 180], [380, 420]])
      expect(`[${mode}] 撤销局部擦除后墨迹恢复`, `${uDark[0] > 3}/${uDark[1] > 3}`, 'true/true')

      // 2) 空擦测试：远离所有笔迹擦两下 → 0 擦痕、包围盒不变
      const bBefore = JSON.parse(await ev(`(() => { const b = window.__editor.getCurrentPageBounds(); return JSON.stringify({ maxX: b.maxX, maxY: b.maxY }) })()`))
      const dragWorld = async (pts) => {
        // 模拟真实手的轨迹：相邻路点之间插值出平滑的多个点
        const dense = []
        for (let i = 0; i < pts.length - 1; i++) {
          const [ax, ay] = pts[i], [bx, by] = pts[i + 1]
          for (let k = 0; k < 8; k++) dense.push([ax + (bx - ax) * k / 8, ay + (by - ay) * k / 8])
        }
        dense.push(pts[pts.length - 1])
        const scr = JSON.parse(await ev(`JSON.stringify([${dense.map(([x, y]) => `window.__editor.pageToScreen({ x: ${x.toFixed(2)}, y: ${y.toFixed(2)} })`).join(',')}])`))
        await mouse('mouseMoved', scr[0].x, scr[0].y, { buttons: 0 }); await mouse('mousePressed', scr[0].x, scr[0].y, { buttons: 1 })
        for (let i = 1; i < scr.length; i++) { await mouse('mouseMoved', scr[i].x, scr[i].y, { buttons: 1 }); await sleep(12) }
        await mouse('mouseReleased', scr[scr.length - 1].x, scr[scr.length - 1].y, { buttons: 0 })
        await ctx.releasePointer()
        await sleep(350)
      }
      await dragWorld([[900, 200], [950, 240], [920, 280]])
      await dragWorld([[900, 330], [950, 360]])
      const airRes = JSON.parse(await ev(`(() => { const e = window.__editor; const b = e.getCurrentPageBounds(); return JSON.stringify({ erase: e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').length, maxX: b.maxX, maxY: b.maxY }) })()`))
      if (!(airRes.erase === 0 && airRes.maxX === bBefore.maxX && airRes.maxY === bBefore.maxY)) console.log('   bBefore:', JSON.stringify({ maxX: bBefore.maxX, maxY: bBefore.maxY }), 'airRes:', JSON.stringify(airRes))
      expect(`[${mode}] 空擦后 0 个擦痕、包围盒不扩张`, `${airRes.erase}/${airRes.maxX === bBefore.maxX && airRes.maxY === bBefore.maxY}`, '0/true')

      // 3) 分多次把一条笔迹擦光 → 小地图灰块消失（原形状被删除）
      await ev(`(() => { const e = window.__editor; e.createShapes([{ id: 'shape:dual-short', type: 'draw', x: 250, y: 520, props: { color: 'blue', size: 'l', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 1.2, fill: 'none', segments: [{ type: 'free', points: Array.from({ length: 25 }, (_, i) => ({ x: i * 4, y: 0, z: 0.5 })) }] } }]); return 'ok' })()`)
      await sleep(300)
      // 第一次擦左半 x=240..295
      await ev(`(() => { window.__editor.setCurrentTool('eraser'); return 'ok' })()`); await sleep(200)
      await dragWorld([[235, 520], [300, 520]])
      await ev(`(() => { const e = window.__editor; const s = e.getShape('shape:dual-short'); return e ? 'exists' : 'gone' })()`).then((r) => console.log('   第一次擦后存在性:', r))
      // 第二次擦右半 x=292..360
      await dragWorld([[288, 520], [368, 520]])
      await sleep(300)
      const shortGone = await ev(`!window.__editor.getShape('shape:dual-short')`)
      expect(`[${mode}] 分两次把笔迹擦光后，不可见的原形状被删除`, shortGone, true)

      // 4) 在新写的字上缩放 → 笔迹不消失
      // 现在线 1 (y=180) 有 x=380 擦痕，直接在线上擦痕处用 draw 工具画一笔穿过
      await ev(`window.__editor.setCurrentTool('draw')`); await sleep(350)
      await dragWorld([[380, 125], [380, 180], [380, 235]])
      await ev(`window.__editor.setCurrentTool('select')`); await sleep(200)
      // 缩放视野
      for (const z of [1.65, 0.6, 2.1, 1]) {
        await ev(`(() => { const e = window.__editor; const c = e.getCamera(); e.setCamera({ x: c.x, y: c.y, z: ${z} }, { force: true, animation: { duration: 0 } }); return 'ok' })()`)
        await sleep(350)
      }
      await ev(`window.__clearInkTiles && window.__clearInkTiles()`)
      await sleep(500)
      const crossDark = await probePts([[380, 160], [380, 180], [380, 200]])
      expect(`[${mode}] 画在老擦痕上的新笔迹缩放后仍可见`, crossDark.map((v) => v > 3).join(','), 'true,true,true')

      // 5) 整笔擦除：切到整笔模式，先灰显提示，松手删除，撤销恢复
      await ev(`window.__editor.setCurrentTool('eraser')`); await sleep(400)
      await ev(`(() => { document.querySelector('[data-testid="dsh-eraser-mode-whole"]')?.click(); document.querySelector('[data-testid="dsh-eraser-size-s"]')?.click(); return 'ok' })()`)
      await sleep(200)
      // 线 2 在 y=420，x 200..800
      const w0 = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 260, y: 395 }))`))
      const w1 = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 460, y: 445 }))`))
      await mouse('mouseMoved', w0.x, w0.y, { buttons: 0 }); await mouse('mousePressed', w0.x, w0.y, { buttons: 1 })
      for (let i = 1; i <= 14; i++) { await mouse('mouseMoved', w0.x + (w1.x - w0.x) * i / 14, w0.y + (w1.y - w0.y) * i / 14, { buttons: 1 }); await sleep(12) }
      await sleep(150)
      const midWhole = JSON.parse(await ev(`JSON.stringify({ erasing: window.__editor.getErasingShapeIds().length, exists: !!window.__editor.getShape(${JSON.stringify(ids[1])}) })`))
      expect(`[${mode}] 整笔擦除拖动中灰显提示且形状未删`, `${midWhole.erasing > 0}/${midWhole.exists}`, 'true/true')
      await mouse('mouseReleased', w1.x, w1.y, { buttons: 0 }); await ctx.releasePointer()
      await sleep(400)
      const goneWhole = await ev(`!window.__editor.getShape(${JSON.stringify(ids[1])})`)
      expect(`[${mode}] 整笔擦除松手后形状被删除`, goneWhole, true)
      await ev(`window.__editor.undo()`); await sleep(450)
      const backWhole = JSON.parse(await ev(`(() => { const s = window.__editor.getShape(${JSON.stringify(ids[1])}); return JSON.stringify({ exists: !!s, masks: s?.meta?.dshMasks ? s.meta.dshMasks.length : 0 }) })()`))
      expect(`[${mode}] 整笔擦除撤销恢复原形状且无遮罩`, `${backWhole.exists}/${backWhole.masks}`, 'true/0')
      await ev(`(() => { document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click(); return 'ok' })()`)
    }

    // 先用屏幕录像测“每写完一笔闪一下”（在 Canvas 模式下）
    await ev(`window.__setRenderMode('canvas')`)
    await sleep(700)
    await ev(`window.__editor.setCurrentTool('draw')`); await sleep(300)
    screencastFrames.length = 0
    screencastOn = true
    await send('Page.startScreencast', { format: 'png', maxWidth: 800, maxHeight: 600, everyNthFrame: 1 })
    await mouse('mousePressed', 250, 320, { buttons: 1 })
    for (let i = 1; i <= 30; i++) { await mouse('mouseMoved', 250 + i * 14, 320 + Math.sin(i / 3) * 22, { buttons: 1 }); await sleep(14) }
    await mouse('mouseReleased', 670, 330, { buttons: 0 }); await ctx.releasePointer()
    await sleep(450)
    await send('Page.stopScreencast')
    screencastOn = false
    // 把 screencast 帧的 ink 区域暗像素数取出来
    const counts = screencastFrames.map((f) => {
      const img = decodePng(Buffer.from(f.data, 'base64'))
      const scale = img.w / vp.w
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
    console.log('screencast frames:', counts.length, 'dark counts tail:', counts.slice(-10), 'maxEarly:', counts.length ? Math.max(...counts) : 0)
    // 允许最后一两帧增加收尾笔尖，但不能在中途大幅消失再恢复（例如从 800 掉到 100 再回 800）
    let bigDrop = false
    for (let i = 1; i < counts.length; i++) {
      if (counts[i] < counts[i - 1] * 0.5 && counts[i - 1] > 200) bigDrop = true
    }
    expect('屏幕录像：书写/松笔过程中无笔画大面积消失闪烁', bigDrop, false)
    await ev(`(() => { const e = window.__editor; const sh = e.getCurrentPageShapes(); if (sh.length) e.run(() => e.deleteShapes(sh.map(s => s.id)), { history: 'ignore', ignoreShapeLock: true }); e.clearHistory(); return 'ok' })()`)

    await runModeTests('canvas')
    await runModeTests('svg')
  })
} catch (err) {
  fail++
  console.error('测试异常:', err)
} finally {
  try { await send('Page.stopScreencast').catch(() => {}) } catch {}
  screencastOn = false
  try { offScreencast() } catch {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
