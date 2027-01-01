// 三批代码质量审计整改回归（真实屏幕像素 + tldraw 导出 SVG 检查）
// 全程在 withTempBoard 新建的临时白板上执行，绝不触碰用户原白板；结束时由 helper 恢复白板列表与设置。
//
// 覆盖：
//   1. 局部橡皮单击（不移动直接松开）也能擦掉圆环下的墨迹，Ctrl+Z 恢复
//   2. 后画的新笔迹不再被老擦痕误擦（新擦痕 meta.dshTargets 只绑定当时真正擦到的目标）
//   3. 移动被擦笔迹时擦除洞跟着笔迹走（meta.dshTf 相对变换）
//   4. 视口外擦痕在导出 SVG 中仍然生效（不因视口裁剪漏擦；擦痕对象 toSvg 为 null 不输出自身）
//   5. 逻辑序号 dshSeq 不受 z 序调整影响：E 只擦 L4 不擦 L5
//   6. 整笔擦除命中实心填充形状内部（矩形中心单击）并被删除，Ctrl+Z 恢复
//   7. Ctrl+Z 恢复整笔擦除后无残留擦痕（shape 数与擦痕数复原）
//
// 运行：node tests/verify-audit-regressions.mjs（软件需以 --remote-debugging-port=9223 启动）
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'
import { makeCounter, decodePng } from './helpers/png-decode.mjs'

const ctx = await connect()
const { ev, sleep, mouse, send } = ctx

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = typeof want === 'function' ? !!want(got) : String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${typeof want === 'function' ? 'predicate' : want}`)
}
const group = (title) => console.log(`\n===== ${title} =====`)

/** 构造一条粗 draw 直线（页面坐标 x0,y0 → x1,y1），几何固定便于像素/导出判定 */
function mkLine(id, x0, y0, x1, y1, color = 'black') {
  const n = 40
  const pts = []
  for (let i = 0; i <= n; i++) pts.push({ x: +((x1 - x0) * i / n).toFixed(3), y: +((y1 - y0) * i / n).toFixed(3), z: 0.5 })
  return {
    id, type: 'draw', x: x0, y: y0,
    props: { color, size: 'xl', dash: 'solid', isPen: true, isComplete: true, isClosed: false, scale: 2, fill: 'none', segments: [{ type: 'free', points: pts }] },
  }
}

const sr = async (pagePoints) => JSON.parse(await ev(`JSON.stringify([${pagePoints.map(([x, y]) => `window.__editor.pageToScreen({ x: ${x}, y: ${y} })`).join(',')}])`))

let vpClip = null
async function rgbAtPage(px, py) {
  const scr = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: ${px}, y: ${py} }))`))
  const png = await ctx.screenshot(vpClip)
  const img = decodePng(png)
  const lx = Math.round(scr.x - vpClip.x), ly = Math.round(scr.y - vpClip.y)
  let r = 0, g = 0, b = 0, n = 0
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const k = ((ly + dy) * img.w + (lx + dx)) * 4
      if (k >= 0 && k + 2 < img.data.length) { r += img.data[k]; g += img.data[k + 1]; b += img.data[k + 2]; n++ }
    }
  }
  return n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : [255, 255, 255]
}
const sumRgb = (c) => c[0] + c[1] + c[2]

async function darkAt(pagePoints, rad = 2) {
  const scr = await sr(pagePoints)
  const png = await ctx.screenshot(vpClip)
  const f = makeCounter(png, vpClip.x, vpClip.y, vpClip.width, vpClip.height)
  return scr.map((s) => f(s.x, s.y, rad).dark)
}

async function resetBoard() {
  await ev(`(() => {
    const e = window.__editor
    try { e.setCurrentTool('select') } catch {}
    const ids = e.getCurrentPageShapes().map(s => s.id)
    if (ids.length) e.run(() => e.deleteShapes(ids), { history: 'ignore', ignoreShapeLock: true })
    e.clearHistory()
    e.setCamera({ x: 0, y: 0, z: 1 }, { force: true, animation: { duration: 0 } })
    return 'ok'
  })()`)
  await sleep(320)
  await ev(`window.__clearInkTiles && window.__clearInkTiles()`)
  await sleep(220)
  await preparePixelEnvironment(ctx)
}

/** 设置橡皮：模式 partial/whole，尺寸 s/m/l/xl；关闭速度放大以保证半径固定 */
async function setEraser(mode, size, { speedOff = true } = {}) {
  await ev(`window.__editor.setCurrentTool('eraser')`)
  await sleep(320)
  await ev(`(() => {
    document.querySelector('[data-testid="dsh-eraser-mode-${mode}"]')?.click()
    document.querySelector('[data-testid="dsh-eraser-size-${size}"]')?.click()
    if (${speedOff}) { const t = document.querySelector('[data-testid="dsh-eraser-speed-panel-toggle"]'); if (t && t.getAttribute('aria-pressed') === 'true') t.click() }
    return 'ok'
  })()`)
  await sleep(260)
}

/** 在页面上按真实鼠标轨迹拖动（页面坐标；转成屏幕坐标后派发） */
async function dragPage(pagePoints, { stepSleep = 14, release = true } = {}) {
  const scr = await sr(pagePoints)
  await mouse('mouseMoved', scr[0].x, scr[0].y, { buttons: 0 })
  await mouse('mousePressed', scr[0].x, scr[0].y, { buttons: 1 })
  for (let i = 1; i < scr.length; i++) {
    await mouse('mouseMoved', scr[i].x, scr[i].y, { buttons: 1 })
    if (stepSleep) await sleep(stepSleep)
  }
  await mouse('mouseReleased', scr[scr.length - 1].x, scr[scr.length - 1].y, { buttons: 0 })
  if (release) await ctx.releasePointer()
}

/** 竖直擦除一条水平线在 x 处的中段（返回密集轨迹） */
function verticalErasePath(x, yCenter, half = 34, step = 6) {
  const pts = []
  for (let y = yCenter - half; y <= yCenter + half; y += step) pts.push([x, y])
  return pts
}

/** 真实 Ctrl+Z 撤销（tldraw 默认快捷键 ctrl+z） */
async function ctrlZ() {
  await ev(`(() => { try { document.activeElement?.blur?.() } catch {} return 'ok' })()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 0 })
  await sleep(480)
}

/** 页面内执行导出 SVG 并返回掩码统计（避免大字符串跨 CDP 传输） */
async function svgMaskReport(extraNeedleExpr = `''`) {
  const raw = await ev(`(async () => {
    const e = window.__editor
    const shapes = e.getCurrentPageShapes()
    const r = await e.getSvgString(shapes, { background: true })
    const svg = r && r.svg ? r.svg : ''
    const refs = [...svg.matchAll(/mask="url\\(#([^)]+)\\)"/g)].map(m => m[1])
    const maskTags = (svg.match(/<mask\\b/g) || []).length
    const erases = shapes.filter(s => s.type === 'dsh-erase')
    return JSON.stringify({
      ok: !!svg, len: svg.length, maskTags, refs,
      eraseIds: erases.map(s => s.id),
      eraseIdsInSvg: erases.filter(s => svg.includes(s.id)).map(s => s.id),
      eraseTypeInSvg: svg.includes('dsh-erase'),
      extra: ${extraNeedleExpr},
    })
  })()`, { awaitPromise: true, timeoutMs: 30000 })
  if (!raw) throw new Error('getSvgString 报告为空（页面异常或超时）')
  return JSON.parse(raw)
}

const shapeMetaSummary = (id) => ev(`(() => {
  const s = window.__editor.getShape(${JSON.stringify(id)})
  if (!s) return JSON.stringify(null)
  const m = s.meta || {}
  return JSON.stringify({ targets: Array.isArray(m.dshTargets) ? m.dshTargets : null, seq: typeof m.dshSeq === 'number' ? m.dshSeq : null, tfKeys: m.dshTf && typeof m.dshTf === 'object' ? Object.keys(m.dshTf) : null, tf: m.dshTf || null })
})()`).then((r) => JSON.parse(r))

try {
  await withTempBoard(ctx, async ({ tempBoardId }) => {
    console.log('临时白板:', tempBoardId)
    const vp = JSON.parse(await ev(`JSON.stringify({ w: window.innerWidth, h: window.innerHeight })`))
    vpClip = { x: 0, y: 0, width: vp.w, height: vp.h }
    console.log(`视口: ${vp.w}x${vp.h}`)

    // 统一在 Canvas 瓦片模式（默认）下做像素回归；helper 结束时恢复原渲染模式
    await ev(`window.__setRenderMode('canvas')`)
    await sleep(600)
    await resetBoard()

    // ============================================================
    group('1) 局部橡皮单击（不移动直接松开）生效 + Ctrl+Z 恢复')
    {
      await resetBoard()
      await ev(`window.__editor.createShapes([${JSON.stringify(mkLine('shape:reg-l1', 200, 300, 600, 300))}])`)
      await sleep(600)
      const init = await darkAt([[400, 300], [260, 300], [540, 300]])
      expect('初始粗直线中点/两端屏幕有墨迹', init.map((v) => v > 3).join(','), 'true,true,true')

      await setEraser('partial', 'm')
      const c = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 400, y: 300 }))`))
      // 只派发一次 mousePressed + 一次 mouseReleased，中间不派发任何 mouseMoved
      await mouse('mouseMoved', c.x, c.y, { buttons: 0 })
      await mouse('mousePressed', c.x, c.y, { buttons: 1 })
      await sleep(70)
      await mouse('mouseReleased', c.x, c.y, { buttons: 0 })
      await ctx.releasePointer()
      await sleep(480)

      const after = await darkAt([[400, 300], [260, 300], [540, 300]])
      expect('局部橡皮单击（无移动）后圆环中心墨迹消失', after[0] < 3, true)
      expect('单击只擦圆环内，线两端墨迹保留', `${after[1] > 3}/${after[2] > 3}`, 'true/true')
      const counts = JSON.parse(await ev(`(() => { const e = window.__editor; return JSON.stringify({ erase: e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').length, draw: e.getCurrentPageShapes().filter(s => s.type === 'draw').length }) })()`))
      expect('单击生成 1 个 dsh-erase 且原 draw 保留（非破坏）', `${counts.erase}/${counts.draw}`, '1/1')

      await ctrlZ()
      const undoDark = await darkAt([[400, 300]])
      const undoCounts = JSON.parse(await ev(`(() => { const e = window.__editor; return JSON.stringify({ erase: e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').length, draw: e.getCurrentPageShapes().filter(s => s.type === 'draw').length }) })()`))
      expect('Ctrl+Z 后中点屏幕墨迹恢复', undoDark[0] > 3, true)
      expect('Ctrl+Z 后擦痕移除、原 draw 仍为 1', `${undoCounts.erase}/${undoCounts.draw}`, '0/1')
    }

    // ============================================================
    group('2) 后画的新笔迹不被老擦痕误擦 + 新擦痕目标绑定元数据')
    {
      await resetBoard()
      await ev(`window.__editor.createShapes([${JSON.stringify(mkLine('shape:reg-l1', 200, 300, 600, 300))}])`)
      await sleep(500)
      await setEraser('partial', 'm')
      await dragPage(verticalErasePath(400, 300))
      await sleep(520)

      const eraseInfo = JSON.parse(await ev(`(() => { const e = window.__editor; const es = e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase'); return JSON.stringify({ count: es.length, id: es[0] ? es[0].id : null }) })()`))
      expect('局部擦除生成 1 个 dsh-erase', eraseInfo.count, 1)
      const meta1 = eraseInfo.id ? await shapeMetaSummary(eraseInfo.id) : null
      expect('擦痕 meta.dshTargets 为数组且包含当时擦到的 L1', `${Array.isArray(meta1?.targets)}/${meta1?.targets?.includes('shape:reg-l1')}`, 'true/true')
      expect('擦痕 meta.dshTf 记录目标变换矩阵（6 元数组）', Array.isArray(meta1?.tf?.['shape:reg-l1']) && meta1.tf['shape:reg-l1'].length === 6 ? '6' : `bad:${JSON.stringify(meta1?.tf)}`, '6')
      expect('擦痕 meta.dshSeq 为数字（逻辑序号）', typeof meta1?.seq, 'number')

      // 后画 L2 垂直穿过老擦痕区域（x=400）
      await ev(`window.__editor.createShapes([${JSON.stringify(mkLine('shape:reg-l2', 400, 220, 400, 380))}])`)
      await sleep(650)
      const p = await darkAt([[400, 300], [400, 245], [260, 300], [560, 300]])
      expect('后画 L2 在交点 (400,300) 处屏幕有墨迹（未被老擦痕抹掉）', p[0] > 3, true)
      expect('后画 L2 上行/老 L1 两端均仍有墨迹', p.slice(1).map((v) => v > 3).join(','), 'true,true,true')
      const meta2 = await shapeMetaSummary(eraseInfo.id)
      expect('老擦痕的 dshTargets 不包含后画的 L2 id', meta2.targets?.includes('shape:reg-l2'), false)
      expect('擦痕数仍为 1、笔迹数为 2（老擦痕没有被重建/追加）', await ev(`(() => { const e = window.__editor; return e.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').length + '/' + e.getCurrentPageShapes().filter(s => s.type === 'draw').length })()`), '1/2')

      const rep = await svgMaskReport()
      expect('导出 SVG 只有被擦目标 L1 带遮罩（L2 无遮罩）', `${rep.maskTags}/${rep.refs.length}/${rep.refs.some((r) => r.includes('reg-l1'))}/${rep.refs.some((r) => r.includes('reg-l2'))}`, '1/1/true/false')
    }

    // ============================================================
    group('3) 移动被擦笔迹时擦除洞跟随笔迹（meta.dshTf）')
    {
      await resetBoard()
      await ev(`window.__editor.createShapes([${JSON.stringify(mkLine('shape:reg-l3', 200, 500, 700, 500))}])`)
      await sleep(550)
      await setEraser('partial', 'm')
      await dragPage(verticalErasePath(450, 500))
      await sleep(520)

      const before = await darkAt([[450, 500], [330, 500], [570, 500]])
      expect('擦除后原位置 (450,500) 无墨、两侧仍有墨', `${before[0] < 3}/${before[1] > 3}/${before[2] > 3}`, 'true/true/true')

      const moved = await ev(`(() => {
        const e = window.__editor
        const s = e.getShape('shape:reg-l3')
        const ox = s.x, oy = s.y
        e.run(() => e.updateShape({ id: 'shape:reg-l3', type: 'draw', x: ox + 300, y: oy + 120 }))
        return JSON.stringify({ ox, oy })
      })()`)
      console.log('   L3 原位置:', moved)
      await sleep(400)
      await ev(`window.__clearInkTiles && window.__clearInkTiles()`)
      await sleep(650)

      // 新位置：线 y=620，x 500..1000；擦洞中心 = (750,620)；旧位置 (330,500)/(570,500) 应为空
      const after = await darkAt([[750, 620], [540, 620], [690, 620], [820, 620], [950, 620], [330, 500], [570, 500]])
      expect('平移后新位置对应的擦洞中心 (750,620) 仍无墨（洞跟着笔迹走）', after[0] < 3, true)
      expect('平移后新线洞两侧/远端均有墨（洞大小与墨迹一起移动）', after.slice(1, 5).map((v) => v > 3).join(','), 'true,true,true,true')
      expect('平移后旧位置 (330,500)/(570,500) 已无墨（原位置整条移走）', `${after[5] < 3}/${after[6] < 3}`, 'true/true')
    }

    // ============================================================
    group('4) 视口外擦痕在导出 SVG 中仍然生效（不裁剪回归）')
    {
      await resetBoard()
      await ev(`window.__editor.createShapes([${JSON.stringify(mkLine('shape:reg-l4far', 200, 300, 600, 300))}])`)
      await sleep(550)
      await setEraser('partial', 'm')
      await dragPage(verticalErasePath(400, 300))
      await sleep(520)
      const pre = await darkAt([[400, 300]])
      expect('相机复位时擦洞已生效（(400,300) 无墨）', pre[0] < 3, true)
      const eraseId = await ev(`(() => { const es = window.__editor.getCurrentPageShapes().filter(s => s.type === 'dsh-erase'); return es[0] ? es[0].id : null })()`)
      expect('存在 1 个擦痕对象', !!eraseId, true)

      await ev(`window.__editor.setCamera({ x: 5000, y: 5000, z: 1 }, { force: true, animation: { duration: 0 } })`)
      await sleep(600)
      const cull = JSON.parse(await ev(`(() => {
        const e = window.__editor
        const all = e.getCurrentPageShapes()
        const rend = typeof e.getCurrentPageRenderingShapesSorted === 'function' ? e.getCurrentPageRenderingShapesSorted() : []
        const rids = new Set(rend.map(s => s.id))
        const dom = typeof e.getRenderingShapes === 'function' ? e.getRenderingShapes() : []
        const dids = new Set(dom.map(s => s.id))
        const isInk = typeof globalThis.__dshIsCanvasInkShape === 'function' ? globalThis.__dshIsCanvasInkShape : null
        const mode = typeof window.__getRenderMode === 'function' ? window.__getRenderMode() : 'canvas'
        return JSON.stringify({
          mode, all: all.length, rend: rend.length, dom: dom.length,
          drawCulled: !rids.has('shape:reg-l4far'),
          eraseCulled: !rids.has(${JSON.stringify(eraseId)}),
          drawInDom: dids.has('shape:reg-l4far'),
          inkDomCount: isInk ? dom.filter(s => s.shape && isInk(s.shape)).length : -1,
        })
      })()`))
      console.log('   视口外裁剪情况:', JSON.stringify(cull))
      if (cull.mode === 'canvas') {
        // Canvas 模式：笔迹由自定义瓦片引擎绘制，不进入 DOM 渲染列表（getRenderingShapes / getUnorderedRenderingShapes(true) 均跳过墨迹）；
        // 视口裁剪由 Canvas 引擎按瓦片完成，tldraw 的 notVisibleShapes 不再为墨迹计算裁剪集合（否则落笔每帧要为全部笔迹算包围盒）。
        expect('Canvas 模式：墨迹不进入 DOM 渲染列表（由 Canvas 引擎绘制）', `${cull.drawInDom}/${cull.inkDomCount}`, 'false/0')
        expect('非墨迹擦痕对象仍被视口裁剪（渲染列表不含擦痕）', cull.eraseCulled, true)
      } else {
        expect('笔迹与擦痕都已被视口裁剪（渲染列表不含它们）', `${cull.drawCulled}/${cull.eraseCulled}`, 'true/true')
      }
      expect('裁剪后渲染形状数少于页面全部形状数', cull.rend < cull.all, true)

      const rep = await svgMaskReport()
      console.log('   视口外导出 SVG:', JSON.stringify({ len: rep.len, maskTags: rep.maskTags, refs: rep.refs, eraseIdsInSvg: rep.eraseIdsInSvg }))
      expect('视口外导出 SVG 仍带针对被擦 draw 的 <mask>（擦痕未因裁剪丢失）', rep.maskTags >= 1 && rep.refs.some((r) => r.includes('reg-l4far')), true)
      expect('导出 SVG 不包含擦痕对象自身（dsh-erase toSvg 为 null）', `${rep.eraseIdsInSvg.length}/${rep.eraseTypeInSvg}`, '0/false')

      await ev(`window.__editor.setCamera({ x: 0, y: 0, z: 1 }, { force: true, animation: { duration: 0 } })`)
      await sleep(350)
    }

    // ============================================================
    group('5) 逻辑序号 dshSeq 不受 z 序调整影响：E 只擦 L4 不擦 L5')
    {
      await resetBoard()
      await ev(`window.__editor.createShapes([${JSON.stringify(mkLine('shape:reg-l4seq', 200, 300, 600, 300))}])`)
      await sleep(550)
      await setEraser('partial', 'm')
      // 擦 x=430（洞约 x∈[417,443]）；之后 L5 画在 x=400 竖直穿行，与洞相邻
      await dragPage(verticalErasePath(430, 300))
      await sleep(520)
      const eraseId = await ev(`(() => { const es = window.__editor.getCurrentPageShapes().filter(s => s.type === 'dsh-erase'); return es[0] ? es[0].id : null })()`)
      const metaSeq = eraseId ? await shapeMetaSummary(eraseId) : null
      expect('擦痕带 dshSeq 且 dshTargets 只有 L4', `${typeof metaSeq?.seq}/${metaSeq?.targets?.includes('shape:reg-l4seq')}/${metaSeq?.targets?.includes('shape:reg-l5seq')}`, 'number/true/false')

      // 后画 L5（竖直 x=400, y=240..360），位于擦洞 x=417..443 左侧，相距 17px
      await ev(`window.__editor.createShapes([${JSON.stringify(mkLine('shape:reg-l5seq', 400, 240, 400, 360))}])`)
      await sleep(550)

      const probe = async (label) => {
        const d = await darkAt([[400, 300], [430, 300], [480, 300]])
        expect(`[${label}] L5 在与 L4 相交处 (400,300) 有墨（不被 E 误擦）`, d[0] > 3, true)
        expect(`[${label}] L4 在擦洞处 (430,300) 仍无墨（E 仍只作用于 L4）`, d[1] < 3, true)
        expect(`[${label}] L4 远离擦洞处 (480,300) 仍有墨`, d[2] > 3, true)
      }
      await probe('初始 z 序')

      // 第一种 z 序调整：把 L4 置顶、L5 置底
      await ev(`(() => { const e = window.__editor; e.bringToFront(['shape:reg-l4seq']); e.sendToBack(['shape:reg-l5seq']); return 'ok' })()`)
      await sleep(400)
      await ev(`window.__clearInkTiles && window.__clearInkTiles()`)
      await sleep(500)
      await probe('L4 置顶 / L5 置底后')
      let rep = await svgMaskReport()
      expect('z 序调整后导出 SVG 仅 L4 带遮罩（1 个 mask，ref 含 l4seq 不含 l5seq）', `${rep.maskTags}/${rep.refs.length}/${rep.refs.some((r) => r.includes('reg-l4seq'))}/${rep.refs.some((r) => r.includes('reg-l5seq'))}`, '1/1/true/false')
      const metaA = await shapeMetaSummary(eraseId)
      expect('z 序调整后 E.meta.dshTargets 仍只有 L4', `${metaA.targets?.includes('shape:reg-l4seq')}/${metaA.targets?.includes('shape:reg-l5seq')}`, 'true/false')

      // 第二种 z 序调整（反向）：L4 置底、L5 置顶
      await ev(`(() => { const e = window.__editor; e.sendToBack(['shape:reg-l4seq']); e.bringToFront(['shape:reg-l5seq']); return 'ok' })()`)
      await sleep(400)
      await ev(`window.__clearInkTiles && window.__clearInkTiles()`)
      await sleep(500)
      await probe('L4 置底 / L5 置顶后')
      rep = await svgMaskReport()
      expect('反向 z 序调整后导出 SVG 仍仅 L4 带遮罩', `${rep.maskTags}/${rep.refs.length}/${rep.refs.some((r) => r.includes('reg-l4seq'))}/${rep.refs.some((r) => r.includes('reg-l5seq'))}`, '1/1/true/false')
    }

    // ============================================================
    group('6) 整笔擦除命中实心填充形状内部（矩形中心单击删除）+ Ctrl+Z 恢复')
    {
      await resetBoard()
      const bgRgb = await rgbAtPage(420, 340)
      await ev(`window.__editor.createShapes([{ id: 'shape:reg-rect', type: 'geo', x: 320, y: 280, props: { geo: 'rectangle', w: 200, h: 120, color: 'black', fill: 'solid', dash: 'solid', size: 'm' } }])`)
      await sleep(650)
      // tldraw fill:'solid' 默认是浅灰 #e8e8e8，不是纯黑：改为与创建前背景对比像素亮度差
      const initRgb = await rgbAtPage(420, 340)
      expect('实心填充矩形中心（离边缘 60px）可见填充色（与背景有明显亮度差）', Math.abs(sumRgb(initRgb) - sumRgb(bgRgb)) > 20, true)
      const beforeCount = await ev(`window.__editor.getCurrentPageShapes().length`)
      expect('临时板仅 1 个矩形形状', beforeCount, 1)

      await setEraser('whole', 'm')
      const c = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: 420, y: 340 }))`))
      await mouse('mouseMoved', c.x, c.y, { buttons: 0 })
      await mouse('mousePressed', c.x, c.y, { buttons: 1 })
      await sleep(120)
      const mid = JSON.parse(await ev(`JSON.stringify({ erasing: window.__editor.getErasingShapeIds().includes('shape:reg-rect'), exists: !!window.__editor.getShape('shape:reg-rect') })`))
      expect('整笔橡皮在矩形中心按下即灰显提示、形状尚未删除', `${mid.erasing}/${mid.exists}`, 'true/true')
      await mouse('mouseReleased', c.x, c.y, { buttons: 0 })
      await ctx.releasePointer()
      await sleep(520)
      const afterDelete = JSON.parse(await ev(`JSON.stringify({ exists: !!window.__editor.getShape('shape:reg-rect'), count: window.__editor.getCurrentPageShapes().length })`))
      expect('松手后矩形被整笔删除', `${afterDelete.exists}/${afterDelete.count}`, 'false/0')
      const delRgb = await rgbAtPage(420, 340)
      expect('删除后矩形中心像素回到背景色（填充确实消失）', Math.abs(sumRgb(delRgb) - sumRgb(bgRgb)) < 25, true)

      await ctrlZ()
      const restored = JSON.parse(await ev(`JSON.stringify({ exists: !!window.__editor.getShape('shape:reg-rect'), count: window.__editor.getCurrentPageShapes().length, types: window.__editor.getCurrentPageShapes().map(s => s.type), erase: window.__editor.getCurrentPageShapes().filter(s => s.type === 'dsh-erase').length })`))
      expect('Ctrl+Z 后矩形恢复（形状存在且总数回到 1）', `${restored.exists}/${restored.count}`, 'true/1')
      const restoreRgb = await rgbAtPage(420, 340)
      expect('Ctrl+Z 后矩形中心填充像素恢复到原填充色', Math.abs(sumRgb(restoreRgb) - sumRgb(initRgb)) < 25, true)

      // ============================================================
      group('7) Ctrl+Z 恢复整笔擦除后无残留擦痕')
      expect('恢复后形状类型只有 geo（无 dsh-erase 新增）', restored.types.join(','), 'geo')
      expect('恢复后擦痕数量为 0（无残留 dsh-erase）', restored.erase, 0)
      expect('恢复后形状数与整笔擦除前完全一致', restored.count, beforeCount)
    }

    await ev(`window.__editor.setCurrentTool('select')`)
  })
} catch (err) {
  fail++
  console.error('测试异常:', err)
} finally {
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
