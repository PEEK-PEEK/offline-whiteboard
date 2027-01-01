// 背景叠层回归：切板/重进白板后，自定义点阵层 .dsh-dots 与 tldraw 自带网格必须互斥可见；
// 背景为 grid/plain 时 .dsh-dots 必须隐藏（否则两份背景错位叠在一起，手动切换背景才恢复）。
import { connect, withTempBoard } from './helpers/cdp.mjs'

const ctx = await connect()
const { ev, sleep } = ctx
let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)}`)
}
const layerState = async () => JSON.parse(await ev(`JSON.stringify((() => {
  const ed = window.__editor
  const dots = [...document.querySelectorAll('.dsh-dots')]
  return {
    bg: localStorage.getItem('dsh-bg-mode-v1'),
    isGridMode: ed.getInstanceState().isGridMode,
    dotsCount: dots.length,
    dotsDisplay: dots.map(d => getComputedStyle(d).display),
    inEditor: ed.getContainer().querySelectorAll('.dsh-dots').length,
  }
})())`))
const waitEditor = async () => {
  for (let i = 0; i < 80; i++) {
    if (await ev(`!!(window.__editor && typeof window.__editor.getCurrentPageShapes === 'function')`)) break
    await sleep(120)
  }
  await sleep(350)
}
/** 通过真实工具栏背景按钮切到指定模式（点阵→网格→素白循环） */
const setBg = async (target) => {
  for (let i = 0; i < 6; i++) {
    const cur = await ev(`localStorage.getItem('dsh-bg-mode-v1') || 'dots'`)
    if (cur === target) break
    await ev(`(() => { document.querySelector('[data-testid="dsh-bg-btn"]')?.click(); return 1 })()`)
    await sleep(260)
  }
  await sleep(250)
}

try {
  await withTempBoard(ctx, async ({ tempBoardId, origBoardId }) => {
    // 其他像素测试注入的 #wb-test-plain-bg 会用 !important 隐藏 .dsh-dots/.tl-grid；背景层测试要先移除它才能读到真实显隐
    await ev(`document.getElementById('wb-test-plain-bg')?.remove(); 1`)
    const origBg = await ev(`localStorage.getItem('dsh-bg-mode-v1') || 'dots'`)
    const otherBoard = origBoardId && origBoardId !== tempBoardId ? origBoardId : 'v1'

    // 1) grid 模式：仅 tldraw 网格可见，自定义点阵隐藏
    await setBg('grid')
    let st = await layerState()
    expect('grid 模式状态正确', `${st.bg}/${st.isGridMode}`, 'grid/true')
    expect('grid 模式自定义点阵层隐藏（不与 tldraw 网格叠层）', `${st.dotsCount}/${st.inEditor}/${st.dotsDisplay.join(',')}`, (s) => s === '1/1/none')

    // 2) 切到别的白板再重进（模拟重新进入「我的白板（2）」，触发 editor 重新挂载）
    await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(otherBoard)}); 1`)
    await sleep(2200); await waitEditor()
    st = await layerState()
    expect('切到其他白板（其旧 isGridMode 不同）后仍保持全局 grid 背景', `${st.bg}/${st.isGridMode}/${st.dotsDisplay.join(',')}`, (s) => s === 'grid/true/none')
    await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(tempBoardId)}); 1`)
    await sleep(2600); await waitEditor()
    st = await layerState()
    expect('重进白板后 grid 模式仍只有一份网格（点阵层保持隐藏）', `${st.bg}/${st.isGridMode}/${st.dotsDisplay.join(',')}`, (s) => s === 'grid/true/none')

    // 3) plain 模式：无网格、自定义点阵隐藏
    await setBg('plain')
    st = await layerState()
    expect('plain 模式自定义点阵层隐藏、无网格', `${st.bg}/${st.isGridMode}/${st.dotsDisplay.join(',')}`, (s) => s === 'plain/false/none')

    // 4) dots 模式：自定义点阵可见、无 tldraw 网格
    await setBg('dots')
    st = await layerState()
    expect('dots 模式仅自定义点阵可见、无网格', `${st.bg}/${st.isGridMode}/${st.dotsDisplay.join(',')}`, (s) => s === 'dots/false/block')
    await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(otherBoard)}); 1`)
    await sleep(2200); await waitEditor()
    st = await layerState()
    expect('切到其他白板（其旧 isGridMode 不同）后仍保持全局 dots 背景', `${st.bg}/${st.isGridMode}/${st.dotsDisplay.join(',')}`, (s) => s === 'dots/false/block')
    await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(tempBoardId)}); 1`)
    await sleep(2600); await waitEditor()
    st = await layerState()
    expect('重进白板后 dots 模式仍只有一份点阵', `${st.bg}/${st.isGridMode}/${st.dotsDisplay.join(',')}`, (s) => s === 'dots/false/block')

    // 复原原背景（以真实按钮循环，避免留下脏状态）
    await setBg(origBg)
  })
} catch (err) {
  fail++
  console.error('测试异常:', err)
} finally {
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
