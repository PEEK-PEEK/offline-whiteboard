// 缩放分帧兜底不得让带擦除遮罩的笔迹走无遮罩矢量直绘（否则被擦掉的部分会在待建瓦片兜底期间闪回）。
// 通过测试钩子 window.__dshTileBudgetMs = -1 强制帧内瓦片预算耗尽，确定性地触发 pending 矢量兜底：
//  - 普通待建瓦片里的未擦笔迹 → 允许矢量兜底（probe.vecTotal > 0）
//  - 含带擦除遮罩笔迹的瓦片 → 必须强制同步整张构建，绝不调用 drawShapeVectorOnBand（probe.maskedVec === 0）
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'

const ctx = await connect()
const { ev, sleep, mouse } = ctx

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)}`)
}

function mkLine(id, x0, y0, x1, y1, color = 'black') {
  const n = 40
  const pts = []
  for (let i = 0; i <= n; i++) pts.push({ x: +((x1 - x0) * i / n).toFixed(3), y: +((y1 - y0) * i / n).toFixed(3), z: 0.5 })
  return {
    id, type: 'draw', x: x0, y: y0,
    props: { color, size: 'xl', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: pts }] },
  }
}

const camFor = async (px, py, z) => JSON.parse(await ev(`JSON.stringify({ x: innerWidth / 2 / ${z} - ${px}, y: innerHeight / 2 / ${z} - ${py}, z: ${z} })`))

async function dragPage(pagePoints, { stepSleep = 14 } = {}) {
  const scr = JSON.parse(await ev(`JSON.stringify(${JSON.stringify(pagePoints)}.map(([x, y]) => window.__editor.pageToScreen({ x, y })))`))
  await mouse('mouseMoved', scr[0].x, scr[0].y, { buttons: 0 })
  await mouse('mousePressed', scr[0].x, scr[0].y, { buttons: 1 })
  for (let i = 1; i < scr.length; i++) {
    await mouse('mouseMoved', scr[i].x, scr[i].y, { buttons: 1 })
    if (stepSleep) await sleep(stepSleep)
  }
  await mouse('mouseReleased', scr[scr.length - 1].x, scr[scr.length - 1].y, { buttons: 0 })
  await ctx.releasePointer()
}

try {
  await withTempBoard(ctx, async () => {
    await preparePixelEnvironment(ctx)
    await ev(`window.__setRenderMode('canvas')`)
    await sleep(500)

    // 1) 先把相机移到待擦笔迹处（页面 y=2450），创建 6 条笔迹并在中间一条上做局部擦除
    const camErase = await camFor(900, 2450, 0.6)
    await ev(`window.__editor.setCamera(${JSON.stringify(camErase)}, { immediate: true }); 1`)
    await sleep(600)
    const shapes = [
      mkLine('shape:zm-nw', -800, -500, -400, -500),      // 瓦片(-1,-1)：初始可见
      mkLine('shape:zm-ne', 400, -500, 900, -500),        // 瓦片(0,-1)：初始可见
      mkLine('shape:zm-sw', -800, 500, -400, 500),        // 瓦片(-1,0)：初始可见
      mkLine('shape:zm-erased', 650, 2450, 1150, 2450),   // 瓦片(0,1)：被部分擦除
      mkLine('shape:zm-pad-a', -500, 2450, -150, 2450),   // 瓦片(-1,1)：先建出的普通新瓦片
      mkLine('shape:zm-pad-b', 1750, 2450, 2150, 2450),   // 瓦片(1,1)：预算耗尽后交给矢量兜底的普通新瓦片
    ]
    await ev(`window.__editor.createShapes(${JSON.stringify(shapes)}); 1`)
    await sleep(600)

    await ev(`window.__editor.setCurrentTool('eraser')`)
    await sleep(350)
    await ev(`(() => { document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click(); document.querySelector('[data-testid="dsh-eraser-size-m"]')?.click(); return 1 })()`)
    await sleep(280)
    const erasePath = []
    for (let y = 2378; y <= 2522; y += 6) erasePath.push([900, y])
    await dragPage(erasePath)
    await sleep(600)
    const eraseInfo = JSON.parse(await ev(`JSON.stringify((() => {
      const ed = window.__editor
      return ed.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').map(s => ({ id: s.id, targets: Array.isArray(s.meta?.dshTargets) ? s.meta.dshTargets : [] }))
    })())`))
    const targets = [...new Set(eraseInfo.flatMap(e => e.targets || []))]
    expect('局部擦除已生成针对 zm-erased 的目标绑定擦痕', targets.includes('shape:zm-erased'), true)

    // 2) 回到中心视角 z=0.45（桶 0.5），等待换档重建稳定；此时页面 y=2450 处在视口 pad 之外，尚未建瓦片
    await ev(`window.__editor.setCurrentTool('select'); 1`)
    const camHome = await camFor(0, 0, 0.45)
    await ev(`window.__editor.setCamera(${JSON.stringify(camHome)}, { immediate: true }); 1`)
    await sleep(2600)
    const ready = JSON.parse(await ev(`JSON.stringify((() => { const s = window.__inkCanvasStats(); const c = window.__editor.getCamera(); return { z: c.z, tiles: s.tiles, bands: s.bands, drawn: s.drawnShapes } })())`))
    expect('中心视角已稳定（z=0.45、有瓦片）', `${Math.abs(ready.z - 0.45) < 0.001}/${ready.tiles > 0}`, 'true/true')

    // 3) 注入探针并压负瓦片预算（确定性地让新进入的普通瓦片落到矢量兜底）
    await ev(`(() => {
      const e = window.__inkEngine
      window.__zmMasked = new Set(${JSON.stringify(targets)})
      window.__zmProbe = { maskedVec: 0, vecTotal: 0, maskedIds: [], tileMasked: 0 }
      const ov = e.drawShapeVectorOnBand
      e.drawShapeVectorOnBand = function (ctx, shape, zoom, dark, grey) {
        if (window.__zmMasked.has(String(shape.id))) {
          window.__zmProbe.maskedVec++
          if (window.__zmProbe.maskedIds.length < 10) window.__zmProbe.maskedIds.push(String(shape.id))
        }
        window.__zmProbe.vecTotal++
        return ov.call(this, ctx, shape, zoom, dark, grey)
      }
      // 记录 buildTile 每次调用（tx,ty,bucket,是否成功建出）：用于断言预算耗尽时普通新瓦片被延后、带遮罩瓦片仍同步建出
      window.__zmBuildLog = []
      const ob = e.buildTile
      e.buildTile = function (band, grid, tx, ty, bucket, tilePage, zoom, dark, vectorOnly, budget) {
        const r = ob.call(this, band, grid, tx, ty, bucket, tilePage, zoom, dark, vectorOnly, budget)
        if (window.__zmBuildLog.length < 500) window.__zmBuildLog.push({ tx, ty, bucket, got: !!r, deferred: !!(budget && budget.deferred) })
        return r
      }
      window.__dshTileBudgetMs = -1
      return 1
    })()`)

    // 4) 单次滚轮缩小（0.45 → 约 0.369，仍处于桶 0.5）：视口 pad 扩大后 y=2450 所在的三格 ty=1 进入需要构建
    const burst = async (deltaY) => {
      await ev(`(() => {
        const c = window.__editor.getContainer()
        const r = c.getBoundingClientRect()
        c.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: ${deltaY}, deltaX: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, ctrlKey: false, metaKey: false, shiftKey: false }))
        return 1
      })()`)
    }
    await burst(110)
    await sleep(1400)
    const after = JSON.parse(await ev(`JSON.stringify({ z: window.__editor.getZoomLevel(), cam: window.__editor.getCamera(), probe: window.__zmProbe, stats: (() => { const s = window.__inkCanvasStats(); return { tiles: s.tiles, tb: s.tileBuilds, bands: s.bands } })() })`))
    console.log('   强制预算耗尽后的缩放探测:', JSON.stringify({ z: +after.z.toFixed(4), probe: after.probe, tiles: after.stats.tiles }))
    expect('滚轮缩小已发生且仍在 0.5 桶内', `${after.z < 0.44 && after.z > 0.354}`, 'true')
    const zlog = JSON.parse(await ev(`JSON.stringify(window.__zmBuildLog)`))
    const maskedCell = zlog.filter(e => e.bucket === 0.5 && e.tx === 0 && e.ty === 1)
    const padCell = zlog.filter(e => e.bucket === 0.5 && e.tx === 1 && e.ty === 1)
    console.log('   预算耗尽帧瓦片构建日志:', JSON.stringify({ maskedCell, padCell }))
    expect('含擦除遮罩的目标笔迹从未走无遮罩矢量直绘（不闪回）', `${after.probe.maskedVec}/${after.probe.maskedIds.join(',')}`, '0/')
    expect('预算耗尽时视口外普通新瓦片确实被延后（(1,1) 桶0.5 出现 deferred 的未建出调用）', padCell.some(e => !e.got && e.deferred), true)
    expect('视口外带遮罩瓦片可安全延后（不阻塞预算、也不会落入矢量兜底）', `${maskedCell.every(e => e.deferred || !e.got) || maskedCell.some(e => e.deferred)}/${after.probe.maskedVec}`, (v) => v.endsWith('/0'))

    // 5) 恢复真实预算后，再来回缩放几次，同样不得让带遮罩目标走无遮罩矢量直绘
    await ev(`delete window.__dshTileBudgetMs; window.__zmProbe.maskedVec = 0; window.__zmProbe.maskedIds = []; 1`)
    for (const dy of [-110, -110, 110, 110, 110]) { await burst(dy); await sleep(260) }
    await sleep(1200)
    const after2 = JSON.parse(await ev(`JSON.stringify({ z: window.__editor.getZoomLevel(), probe: window.__zmProbe })`))
    console.log('   真实预算下来回缩放探测:', JSON.stringify({ z: +after2.z.toFixed(4), probe: after2.probe }))
    expect('真实预算下来回缩放：带遮罩目标仍从未走无遮罩矢量直绘', `${after2.probe.maskedVec}/${after2.probe.maskedIds.join(',')}`, '0/')
  })

  // 第二部分：视口内带擦除遮罩的瓦片在预算耗尽时必须强制同步建出（不能交给无遮罩矢量兜底）
  await withTempBoard(ctx, async () => {
    await preparePixelEnvironment(ctx)
    await ev(`window.__setRenderMode('canvas')`)
    await sleep(500)
    const camHome = await camFor(0, 0, 0.36)
    await ev(`window.__editor.setCamera(${JSON.stringify(camHome)}, { immediate: true }); 1`)
    await sleep(600)
    const shapes = [
      mkLine('shape:zv-left', -800, 300, -500, 300),
      mkLine('shape:zv-erased', 300, 300, 800, 300),
      mkLine('shape:zv-right', 1600, 300, 1900, 300),
      // 保留一张缓存完好的瓦片（其他区域），确保失效三条笔迹瓦片后 tiles.size 仍 > 0（预算模式才启用，而非冷启动同步重建）
      mkLine('shape:zv-keep', -800, -800, -500, -800),
    ]
    await ev(`window.__editor.createShapes(${JSON.stringify(shapes)}); 1`)
    await sleep(600)
    await ev(`window.__editor.setCurrentTool('eraser')`)
    await sleep(350)
    await ev(`(() => { document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click(); document.querySelector('[data-testid="dsh-eraser-size-m"]')?.click(); return 1 })()`)
    await sleep(280)
    const path = []
    for (let y = 230; y <= 370; y += 6) path.push([550, y])
    await dragPage(path)
    await sleep(600)
    await ev(`window.__editor.setCurrentTool('select'); 1`)
    await ev(`window.__editor.setCamera(${JSON.stringify(camHome)}, { immediate: true }); 1`)
    await sleep(2600)
    const targets = JSON.parse(await ev(`JSON.stringify([...new Set(window.__editor.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').flatMap(s => Array.isArray(s.meta?.dshTargets) ? s.meta.dshTargets : []))])`))
    expect('可见遮罩场景：局部擦除已绑定 zv-erased', targets.includes('shape:zv-erased'), true)
    await ev(`(() => {
      const e = window.__inkEngine
      window.__zvMasked = new Set(${JSON.stringify(targets)})
      window.__zvProbe = { maskedVec: 0, vecTotal: 0, maskedIds: [], log: [] }
      const ov = e.drawShapeVectorOnBand
      const ob = e.buildTile
      e.drawShapeVectorOnBand = function (ctx, shape, zoom, dark, grey) {
        const id = String(shape.id)
        if (window.__zvMasked.has(id)) { window.__zvProbe.maskedVec++; if (window.__zvProbe.maskedIds.length < 10) window.__zvProbe.maskedIds.push(id) }
        window.__zvProbe.vecTotal++
        return ov.call(this, ctx, shape, zoom, dark, grey)
      }
      e.buildTile = function (band, grid, tx, ty, bucket, tilePage, zoom, dark, vectorOnly, budget, deferMaskedSafe) {
        const r = ob.call(this, band, grid, tx, ty, bucket, tilePage, zoom, dark, vectorOnly, budget, deferMaskedSafe)
        if (window.__zvProbe.log.length < 200) window.__zvProbe.log.push({ tx, ty, bucket, got: !!r, deferred: !!(budget && budget.deferred) })
        return r
      }
      window.__dshTileBudgetMs = -1
      return 1
    })()`)
    // 精确失效三条笔迹所在瓦片 + 微小相机变化（让 cameraRecently 为真、启用预算）。
    // 同帧行列顺序重建：左(-1,0) 先占用预算 → 中(0,0 带遮罩且视口内) 必须强制同步建出 → 右(1,0) 被延后走视口内矢量兜底
    await ev(`(() => {
      const ed = window.__editor
      const cam = ed.getCamera()
      window.__inkEngine.invalidateTilesInBounds({ minX: -900, minY: 200, maxX: 1950, maxY: 400 })
      ed.setCamera({ x: cam.x + 0.01, y: cam.y, z: cam.z }, { immediate: true })
      return 1
    })()`)
    await sleep(400)
    const res = JSON.parse(await ev(`JSON.stringify(window.__zvProbe)`))
    console.log('   可见遮罩强制同步探测:', JSON.stringify({ maskedVec: res.maskedVec, vecTotal: res.vecTotal, maskedIds: res.maskedIds, log: res.log.filter(e => e.bucket === 0.5) }))
    const mid = res.log.filter(e => e.bucket === 0.5 && e.tx === 0 && e.ty === 0)
    const right = res.log.filter(e => e.bucket === 0.5 && e.tx === 1 && e.ty === 0)
    expect('可见遮罩场景：视口内带遮罩瓦片被强制同步建出', mid.some(e => e.got), true)
    expect('可见遮罩场景：普通新瓦片被延后（预算确实耗尽）', right.some(e => !e.got && e.deferred), true)
    expect('可见遮罩场景：带遮罩目标从未走无遮罩矢量直绘', `${res.maskedVec}/${res.maskedIds.join(',')}`, '0/')
    expect('可见遮罩场景：被延后的普通瓦片笔迹走视口内矢量兜底', res.vecTotal > 0, true)
    await ev(`delete window.__dshTileBudgetMs; 1`)
  })
} catch (err) {
  fail++
  console.error('测试异常:', err)
} finally {
  try { await ev(`try { delete window.__dshTileBudgetMs } catch {}; 1`) } catch {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
