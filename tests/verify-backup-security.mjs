// 备份与切板/恢复数据安全测试（全程临时白板 + 合成备份 id，绝不触碰用户白板或用户备份文件）
// 覆盖：
// 1. 自动备份 IPC「空快照拒绝覆盖非空备份」+ 三代轮转（latest / .prev / .prev2）与按代读取；
// 2. 快速连续绘制后「不等待节流时间立即切板」→ 切回后最后一笔已落盘 IndexedDB 不丢失（client.close 先 flush 再关库）；
// 3. 恢复最近备份与上一代备份：确认弹窗含对象数、恢复后清空撤销栈（Ctrl+Z 不会把旧 diff 重放到恢复后文档）。
import fs from 'node:fs'
import path from 'node:path'
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'

const ctx = await connect({ port: Number(process.env.WB_DEBUG_PORT || 9223) })
const { ev, sleep } = ctx
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`)
}

await preparePixelEnvironment(ctx)
const initialBoardsRaw = await ev(`localStorage.getItem('dsh-boards-v1')`)
const bkId = 'test-audit-bk-' + Math.random().toString(36).slice(2, 10)
let userDataDir = ''
let extraBoardId = null
let extraBoardName = ''

try {
  // 通过 getAgentDir 反推 userData 目录（.../离线白板/agent → .../离线白板）
  const agentDirRes = await ev(`window.dshDesktop.getAgentDir()`)
  userDataDir = path.dirname(String(agentDirRes.dir))
  const backupDir = path.join(userDataDir, 'backups')

  console.log('\n===== 1) 备份空快照保护 + 三代轮转（.json/.prev/.prev2） =====')
  const mkSnap = (n) => `(() => { const store = {}; for (let i = 0; i < ${n}; i++) store['shape:s' + i] = { id: 'shape:s' + i, typeName: 'shape', type: 'draw', x: i * 50, y: 0, rotation: 0, index: 'a' + i, parentId: 'page:p', isLocked: false, opacity: 1, props: { segments: [], color: 'black', fill: 'none', dash: 'draw', size: 'm', isComplete: true, isClosed: false, isPen: false, scale: 1 }, meta: {} }; store['shape:erase1'] = { id: 'shape:erase1', typeName: 'shape', type: 'dsh-erase', x: 0, y: 0, props: { data: '{"strokes":[]}' }, meta: {} }; return { store } })()`

  const b1 = await ev(`window.dshDesktop.backup({ format: 'dsh-whiteboard-backup-v1', savedAt: '2027-01-01T10:00:01.000Z', boardId: '${bkId}', boardName: '测试备份', boards: [], snapshot: ${mkSnap(2)} })`)
  expect('第一次非空备份写入成功', b1?.ok, true)

  // 空快照（只含 dsh-erase 擦痕，无 draw 内容）尝试覆盖非空备份 → 必须拒绝！
  const bEmpty = await ev(`window.dshDesktop.backup({ format: 'dsh-whiteboard-backup-v1', savedAt: '2027-01-01T10:00:02.000Z', boardId: '${bkId}', boardName: '测试备份', boards: [], snapshot: ${mkSnap(0)} })`)
  expect('空快照覆盖非空备份被拒绝并标记 skipped', `${bEmpty?.ok}/${bEmpty?.skipped}`, 'false/true')
  const afterEmpty = await ev(`window.dshDesktop.loadBackup('${bkId}', 'latest')`)
  const countOf = (p) => Object.values(p?.snapshot?.store || {}).filter((r) => r.typeName === 'shape' && r.type !== 'dsh-erase').length
  expect('拒绝空覆盖后 .json 仍是原来的 2 个形状（内容未丢）', countOf(afterEmpty?.payload), 2)

  // 连续写 B(5形状)、C(8形状)，验证三代轮转：latest=C, prev=B, prev2=A(2)
  await ev(`window.dshDesktop.backup({ format: 'dsh-whiteboard-backup-v1', savedAt: '2027-01-01T10:00:03.000Z', boardId: '${bkId}', boardName: '测试备份', boards: [], snapshot: ${mkSnap(5)} })`)
  await ev(`window.dshDesktop.backup({ format: 'dsh-whiteboard-backup-v1', savedAt: '2027-01-01T10:00:04.000Z', boardId: '${bkId}', boardName: '测试备份', boards: [], snapshot: ${mkSnap(8)} })`)
  const latest = await ev(`window.dshDesktop.loadBackup('${bkId}', 'latest')`)
  const prev = await ev(`window.dshDesktop.loadBackup('${bkId}', 'prev')`)
  const prev2 = await ev(`window.dshDesktop.loadBackup('${bkId}', 'prev2')`)
  expect('三代备份 latest=8, prev=5, prev2=2', `${countOf(latest?.payload)}/${countOf(prev?.payload)}/${countOf(prev2?.payload)}`, '8/5/2')

  console.log('\n===== 2) 备份/恢复真实按钮（恢复最近 + 恢复上一代，含 clearHistory） =====')
  await withTempBoard(ctx, async ({ tempBoardId }) => {
    // 构造当前板内容：1 条笔迹 A（并落一份手动备份 A 到当前板 {tempBoardId}.json 名下？注意不能污染真实备份！
    // 保护：备份到测试专属 boardId 名下，再用 synthetic 名？restoreBackup 按钮读的是 currentId 对应的备份文件——
    // 为测试 UI 恢复按钮，临时在 backups/ 目录创建 <tempBoardId>.json（临时板专属 id，测试结束删除），用户两块板备份绝不动。
    const tmpBackupFiles = [
      path.join(backupDir, `${tempBoardId}.json`),
      path.join(backupDir, `${tempBoardId}.prev.json`),
      path.join(backupDir, `${tempBoardId}.prev2.json`),
    ]
    try {
      // 先在临时板画一条真实笔迹作为快照 A
      await ev(`window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); window.__editor.setCurrentTool('draw'); 1`)
      await sleep(250)
      await ctx.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 300, y: 260, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen', force: 0.5 })
      for (let i = 1; i <= 20; i++) {
        await ctx.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 300 + i * 8, y: 260 + Math.sin(i * 0.3) * 15, button: 'none', buttons: 1, pointerType: 'pen', force: 0.5 })
        await sleep(6)
      }
      await ctx.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 460, y: 260, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen' })
      await ctx.releasePointer()
      await sleep(450)
      // 导出快照 A 与快照 B（A + 额外便签）
      const snapAJson = await ev(`JSON.stringify(window.__editor.store.getStoreSnapshot())`)
      await ev(`window.__editor.createShapes([{ type: 'note', x: 600, y: 260, props: { richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '额外便签B' }] }] }, color: 'yellow', size: 'm' } }]); 1`)
      await sleep(350)
      const snapBJson = await ev(`JSON.stringify(window.__editor.store.getStoreSnapshot())`)
      const countsBefore = await ev(`JSON.stringify({ draw: window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw').length, note: window.__editor.getCurrentPageShapes().filter(s=>s.type==='note').length })`)
      expect('恢复前临时板有 A 笔迹 + B 便签', JSON.parse(countsBefore), { draw: 1, note: 1 })

      // 写备份文件：先写 A（生成 latest=A），再写 B（自动把 A 轮转到 prev，latest=B）
      await ev(`window.dshDesktop.backup({ format: 'dsh-whiteboard-backup-v1', savedAt: '2027-01-01T10:10:00.000Z', boardId: '${tempBoardId}', boardName: '临时板', boards: [], snapshot: ${snapAJson} })`)
      await ev(`window.dshDesktop.backup({ format: 'dsh-whiteboard-backup-v1', savedAt: '2027-01-01T10:11:00.000Z', boardId: '${tempBoardId}', boardName: '临时板', boards: [], snapshot: ${snapBJson} })`)
      const chkPrev = await ev(`window.dshDesktop.loadBackup('${tempBoardId}', 'prev')`)
      const chkLat = await ev(`window.dshDesktop.loadBackup('${tempBoardId}', 'latest')`)
      const cntBk = (p) => Object.values(p?.snapshot?.store || {}).filter((r) => r.typeName === 'shape' && r.type !== 'dsh-erase').length
      expect('写入临时板备份后 prev=1(A), latest=2(B)', `${cntBk(chkPrev?.payload)}/${cntBk(chkLat?.payload)}`, '1/2')

      // 清空当前临时板内容并画一条杂笔 C（制造历史记录栈）
      await ev(`(()=>{const e=window.__editor;const ids=e.getCurrentPageShapes().map(s=>s.id);e.run(()=>e.deleteShapes(ids),{history:'ignore',ignoreShapeLock:true});e.clearHistory();e.createShape({type:'note',x:100,y:100,props:{richText:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'恢复前临时内容C'}]}]},color:'blue',size:'m'}});return 'ok'})()`)
      await sleep(350)
      expect('恢复前当前临时板只有 1 个蓝色便签 C', await ev(`window.__editor.getCurrentPageShapes().length`), 1)

      // 打开白板面板，覆盖 confirm 为 true，点击「上一份」恢复上一代（应恢复 A：1 条 draw、0 个便签）
      await ev(`window.__origConfirmForTest = window.confirm; window.confirm = () => true; window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
      await sleep(400)
      expect('面板显示上一代备份按钮', await ev(`!!document.querySelector('[data-testid="dsh-restore-prev-backup"]')`), true)
      await ev(`document.querySelector('[data-testid="dsh-restore-prev-backup"]').click(); 1`)
      await sleep(1200)
      const afterPrevRestore = JSON.parse(await ev(`JSON.stringify({ draw: window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw').length, note: window.__editor.getCurrentPageShapes().filter(s=>s.type==='note').length, total: window.__editor.getCurrentPageShapes().filter(s=>s.type!=='dsh-erase').length })`))
      expect('恢复上一代 (.prev) 后内容 = A（1 笔迹 0 便签）', afterPrevRestore, { draw: 1, note: 0, total: 1 })

      // Ctrl+Z 不得把恢复前的旧 diff 重放回来（clearHistory 验证）
      await ev(`window.__editor.undo(); 1`)
      await sleep(300)
      expect('恢复后按 Ctrl+Z 不会重放旧撤销栈（仍为 1 笔迹 0 便签）', JSON.parse(await ev(`JSON.stringify({ draw: window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw').length, note: window.__editor.getCurrentPageShapes().filter(s=>s.type==='note').length })`)), { draw: 1, note: 0 })

      // 显式重新写一份 latest=B（保证不被期间自动备份写 A 干扰），随后立即点「恢复最近备份」→ 恢复 B（1 笔迹 1 便签）
      await ev(`window.dshDesktop.backup({ format: 'dsh-whiteboard-backup-v1', savedAt: '2027-01-01T10:12:00.000Z', boardId: '${tempBoardId}', boardName: '临时板', boards: [], snapshot: ${snapBJson} })`)
      await sleep(120)
      await ev(`document.querySelector('[data-testid="dsh-restore-backup"]')?.click(); 1`)
      await sleep(1100)
      expect('恢复最近备份 (.json) 后内容 = B（1 笔迹 1 便签）', JSON.parse(await ev(`JSON.stringify({ draw: window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw').length, note: window.__editor.getCurrentPageShapes().filter(s=>s.type==='note').length })`)), { draw: 1, note: 1 })

      // Esc 关闭面板，恢复 confirm
      await ev(`window.confirm = window.__origConfirmForTest || window.confirm; delete window.__origConfirmForTest; window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})); 1`)
    } finally {
      // 删除为临时板创建的备份文件（绝不碰其他 id 备份）
      for (const f of tmpBackupFiles) { try { fs.unlinkSync(f) } catch {} }
    }
  })

  console.log('\n===== 3) 快速落笔后 <50ms 内立即切板：末笔不丢（IndexedDB flush 验证） =====')
  await withTempBoard(ctx, async ({ tempBoardId: t1, origBoardId, origList }) => {
    // 再建一块临时板 T2 用于来回切换（内部 finally 清理 T2）
    await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
    await sleep(250)
    await ev(`document.querySelector('[data-testid="dsh-new-board"]').click(); 1`)
    let t2 = null
    try {
      for (let i = 0; i < 30; i++) {
        await sleep(150)
        t2 = await ev(`(()=>{try{const list=JSON.parse(localStorage.getItem('dsh-boards-v1'));const origIds=${JSON.stringify(origList.map(b => b.id))};const other=list.find(b=>b.id!==${JSON.stringify(t1)} && !origIds.includes(b.id));return other?other.id:null}catch{return null}})()`)
        if (t2) break
      }
      if (!t2) throw new Error('未能创建第二块临时板 T2')
      extraBoardId = t2
      extraBoardName = await ev(`(JSON.parse(localStorage.getItem('dsh-boards-v1')).find(b=>b.id===${JSON.stringify(t2)})||{}).name || ''`)
      await sleep(1500)
      expect('T2 已就绪且 editor 已切换', await ev(`!!window.__editor && window.dshPlugins.getContext().board.id === ${JSON.stringify(t2)}`), true)

      // 在 T1 上快速画一笔，松手后【不 sleep】立刻切到 T2（<50ms 内触发 client.close）
      await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(t1)}); 1`)
      for (let i = 0; i < 40; i++) {
        await sleep(120)
        const cur = await ev(`window.dshPlugins.getContext().board.id`)
        const hasEd = await ev(`!!window.__editor && window.__editor.getCurrentPageShapes().length >= 0`)
        if (cur === t1 && hasEd) break
      }
      await ev(`window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); window.__editor.setCurrentTool('draw'); 1`)
      await sleep(250)

      await ctx.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 200, y: 200, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen', force: 0.5 })
      for (let i = 1; i <= 25; i++) {
        await ctx.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200 + i * 10, y: 200 + i * 2, button: 'none', buttons: 1, pointerType: 'pen', force: 0.5 })
      }
      await ctx.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 450, y: 250, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen' })
      // 立即切板（零等待），走真实 React unmount -> client.close 包装 flush 路径
      await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(t2)}); 1`)
      await sleep(1600)

      // 切回 T1 检查刚才 50ms 内那一笔是否完整落盘恢复
      await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(t1)}); 1`)
      for (let i = 0; i < 40; i++) {
        await sleep(120)
        const cur = await ev(`window.dshPlugins.getContext().board.id`)
        if (cur === t1) break
      }
      await sleep(1700)
      const persisted = JSON.parse(await ev(`(()=>{const d=window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw');return JSON.stringify(d.map(s=>({ complete: s.props.isComplete, pts: s.props.segments.reduce((n,g)=>n+(g.points||[]).length,0) })))})()`))
      console.log('   快速切板后 T1 恢复的笔迹:', JSON.stringify(persisted))
      expect('快速落笔后立即切板：笔迹仍在临时板 T1 且已标完成', persisted.length >= 1 && persisted.every((s) => s.complete === true), true)
      expect('快速落笔后立即切板：最后一笔采样点未丢失（>= 20 点）', persisted.reduce((n, s) => n + s.pts, 0) >= 20, true)
    } finally {
      // 切回原白板并删除 T2（UI 删除，确认框临时置 true）
      await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(origBoardId)}); 1`)
      await sleep(900)
      if (t2) {
        const nameEsc = JSON.stringify(extraBoardName || '')
        await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
        await sleep(300)
        await ev(`(() => {
          const rows = Array.from(document.querySelectorAll('.dsh-board-item'))
          const row = rows.find(r => { const n = r.querySelector('.dsh-board-name'); return n && n.textContent.trim() === (${nameEsc}) })
          if (!row) return 'not-found'
          const btn = row.querySelector('[data-testid="dsh-del-board"]')
          if (!btn) return 'no-btn'
          const oldC = window.confirm; window.confirm = () => true
          try { btn.click() } finally { setTimeout(() => { window.confirm = oldC }, 500) }
          return 'clicked'
        })()`)
        await sleep(700)
        await ev(`(async()=>{try{indexedDB.deleteDatabase('TLDRAW_DOCUMENT_v2offline-whiteboard-' + ${JSON.stringify(t2)})}catch{};return 1})()`)
      }
      extraBoardId = null
    }
  })

  // 恢复原状态：当前板 v1、渲染引擎 canvas
  await ev(`(()=>{try{window.dshPlugins.getContext().switchBoard('v1')}catch{};window.__setRenderMode('canvas');return 1})()`)
} catch (err) {
  console.error('备份/切板测试异常:', err)
  fail++
} finally {
  // 清理合成备份 id 的所有代文件（确保不残留在用户 backups 目录）
  if (userDataDir) {
    const bdir = path.join(userDataDir, 'backups')
    for (const suffix of ['.json', '.prev.json', '.prev2.json']) {
      try { fs.unlinkSync(path.join(bdir, bkId + suffix)) } catch {}
    }
    const left = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter((f) => f.startsWith(bkId)) : []
    expect('合成测试备份文件已 100% 清理无残留', left, [])
  }
  try {
    const checkBoards = await ev(`localStorage.getItem('dsh-boards-v1')`)
    expect('结束后白板列表与测试前完全一致（无任何临时板残留）', checkBoards, initialBoardsRaw)
  } catch {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close().catch(() => {})
  process.exit(fail ? 1 : 0)
}
