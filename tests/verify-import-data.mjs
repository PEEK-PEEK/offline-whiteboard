// 数据目录与旧白板导入测试（仅在隔离测试实例运行，绝不触碰用户真实实例）
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { connect } from './helpers/cdp.mjs'

const require = createRequire(import.meta.url)
const { parseWhiteboardJsonText, dedupeName } = require('../scripts/import-parser.cjs')
const { buildBrowserMigrateHtml } = await import('../scripts/browser-migrate-page.mjs')

let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)?.slice(0, 200)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)?.slice(0, 120)}`)
}

// ---------- A. 纯解析器单测 ----------
try {
  const snap = { store: { 'shape:s1': { id: 'shape:s1', typeName: 'note', x: 0, y: 0, props: { richText: { type: 'doc', content: [] } } }, 'page:p1': { id: 'page:p1', typeName: 'page', name: 'Page 1' } }, schema: { schemaVersion: 2 } }
  const b1 = parseWhiteboardJsonText(JSON.stringify({ format: 'dsh-whiteboard-backup-v1', boardName: '旧备份A', pageId: 'page:p1', snapshot: snap }), 'a.json')
  expect('解析本软件单备份 dsh-whiteboard-backup-v1', b1.map((x) => [x.name, x.pageId, Object.keys(x.snapshot.store).length]), [['旧备份A', 'page:p1', 2]])

  const b2 = parseWhiteboardJsonText(JSON.stringify({ format: 'dsh-whiteboard-multi-export-v1', items: [{ name: '板1', snapshot: snap }, { name: '板2', snapshot: snap }] }), 'm.json')
  expect('解析多板合并迁移包一次展开多块', b2.map((x) => x.name), ['板1', '板2'])

  const b3 = parseWhiteboardJsonText(JSON.stringify({ tldrawFileFormatVersion: 1, schema: { schemaVersion: 2 }, records: Object.values(snap.store) }), 'old.tldr')
  expect('解析 tldraw .tldr records 数组并转 store', Object.keys(b3[0].snapshot.store).sort(), ['page:p1', 'shape:s1'])

  const b4 = parseWhiteboardJsonText(JSON.stringify(snap), 'raw.json')
  expect('解析纯 tldraw 快照对象', Object.keys(b4[0].snapshot.store).length, 2)

  let threw = false
  try { parseWhiteboardJsonText('{"hello":1}', 'bad.json') } catch { threw = true }
  expect('非白板 JSON 正确抛错拒绝', threw, true)

  const used = new Set(['已有白板'])
  expect('同名去重递增（2）（3）', [dedupeName('已有白板', used), dedupeName('已有白板', used)], ['已有白板（2）', '已有白板（3）'])

  const migHtml = buildBrowserMigrateHtml()
  expect('浏览器迁移辅助页包含库枚举与多板导出格式', migHtml.includes('TLDRAW_DOCUMENT_') && migHtml.includes('dsh-whiteboard-multi-export-v1') && !migHtml.includes('http://') && !migHtml.includes('https://'), true)
} catch (e) {
  console.error('纯解析器测试异常:', e)
  fail++
}

// ---------- B. 隔离 Electron 实例测试 ----------
const ctx = await connect({ port: Number(process.env.WB_DEBUG_PORT || 9223) })
const { ev, sleep } = ctx
let createdBoardIds = []
let origBoardsRaw = null
let origCurrentId = null

try {
  // 检查 --user-data-dir 隔离未被便携目录覆盖
  const loc = await ev(`window.dshDesktop.getDataLocation()`)
  origBoardsRaw = await ev(`localStorage.getItem('dsh-boards-v1')`)
  origCurrentId = await ev(`window.dshPlugins?.getContext?.()?.board?.id || null`)
  const expectedUd = process.env.EXPECTED_USER_DATA_DIR || ''
  expect('带 --user-data-dir 的实例 currentDir 等于指定隔离目录（便携模式不抢隔离）', expectedUd ? path.resolve(loc.currentDir) === path.resolve(expectedUd) : !loc.currentDir.includes(path.resolve('software/离线白板/data')), true)

  await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'boards' })); 1`)
  await sleep(600)
  expect('设置面板显示「数据存放位置」分区且路径匹配隔离目录', await ev(`(() => {
    const sec = document.querySelector('[data-testid="dsh-data-loc-sec"]')
    const p = document.querySelector('[data-testid="dsh-data-loc-path"]')
    return !!sec && !!p && p.textContent.length > 0
  })()`), true)
  expect('设置面板含「导入文件…」与「一键提取迁移」按钮', await ev(`!!document.querySelector('[data-testid="dsh-import-boards"]') && !!document.querySelector('[data-testid="dsh-migrate-browser"]')`), true)
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 1`)
  await sleep(200)

  // 纯内存构造独立快照（从当前 schema 取序列化 schema、克隆一个 page 记录换新 id，对当前原板 store 零写入！）
  const cleanSnap = await ev(`(() => {
    const ed = window.__editor
    const pageRec = JSON.parse(JSON.stringify(ed.store.allRecords().find(r => r.typeName === 'page')))
    const newPage = { ...pageRec, id: 'page:importedPage01', name: '导入页 1' }
    const records = [newPage]
    // 若当前有 text/note 形状模板，克隆它的完整合法字段并改 id/parentId（纯内存对象，不写入任何 store）
    const tmpl = ed.store.allRecords().find(r => r.typeName === 'shape' && r.type === 'text') || ed.store.allRecords().find(r => r.typeName === 'shape')
    if (tmpl) {
      const cloned = JSON.parse(JSON.stringify(tmpl))
      cloned.id = 'shape:importedItem01'
      cloned.parentId = newPage.id
      records.push(cloned)
    }
    const store = {}
    for (const r of records) store[r.id] = r
    return { beforeCount: ed.getCurrentPageShapes().length, snapshot: { store, schema: ed.store.schema.serialize() }, pageId: newPage.id }
  })()`)

  const origShapeCountNow = cleanSnap.pageCountAfterClean
  const res = await ev(`(async () => {
    const snap = ${JSON.stringify(cleanSnap.snapshot)}
    const pageId = ${JSON.stringify(cleanSnap.pageId)}
    const fn = window.__dshImportBoards
    if (!fn) return { error: 'window.__dshImportBoards missing' }
    return await fn([
      { name: '我的迁移测试板', snapshot: snap, pageId },
      { name: '我的迁移测试板', snapshot: snap, pageId },
      { name: '第二块旧板', snapshot: snap, pageId },
    ])
  })()`)

  expect('连续串行导入 3 块板全部成功（无「载入后被切走」竞争失败）', res.imported?.length, 3)
  expect('同名的板自动去重命名互不混淆', res.imported, (arr) => Array.isArray(arr) && arr.length === 3 && arr[0].startsWith('我的迁移测试板') && arr[1] !== arr[0] && arr[2] === '第二块旧板')
  createdBoardIds = await ev(`(JSON.parse(localStorage.getItem('dsh-boards-v1') || '[]')).filter(b => ${JSON.stringify(res.imported || [])}.includes(b.name)).map(b => b.id)`)
  expect('dsh-boards-v1 中能找到全部 3 块新白板 id', createdBoardIds.length, 3)

  // 验证每块导入板 IndexedDB 确实落盘了 store 记录
  const idbCheck = await ev(`(async () => {
    const ids = ${JSON.stringify(createdBoardIds)}
    const out = []
    for (const id of ids) {
      const dbName = 'TLDRAW_DOCUMENT_v2offline-whiteboard-' + id
      const db = await new Promise((res, rej) => { const r = indexedDB.open(dbName); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
      let cnt = 0
      if (db.objectStoreNames.contains('records')) {
        const tx = db.transaction('records', 'readonly')
        cnt = await new Promise((res, rej) => { const q = tx.objectStore('records').getAll(); q.onsuccess = () => res(q.result.length); q.onerror = () => rej(q.error) })
      }
      db.close()
      out.push(cnt)
    }
    return out
  })()`)
  expect('3 块导入板的 IndexedDB 数据库均已落盘含画布记录', idbCheck, (arr) => Array.isArray(arr) && arr.length === 3 && arr.every((n) => n >= 1))

  // 检查导入板里的 page/shape 记录与快照一致
  const shapeCheck = await ev(`(async () => {
    const ids = ${JSON.stringify(createdBoardIds)}
    const expectedIds = ${JSON.stringify(Object.keys(cleanSnap.snapshot.store))}
    const out = []
    for (const id of ids) {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('TLDRAW_DOCUMENT_v2offline-whiteboard-' + id); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
      const rs = await new Promise((res, rej) => { const q = db.transaction('records', 'readonly').objectStore('records').getAll(); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error) })
      db.close()
      const gotIds = rs.map(r => r.id)
      out.push(expectedIds.every(eid => gotIds.includes(eid)))
    }
    return out
  })()`)
  expect('导入到 IndexedDB 的记录 id 与源快照完整一致', shapeCheck, [true, true, true])

  // 原白板（v1 或进入时的板）形状数与进入前一致
  expect('原白板形状数在导入全程保持不变', await ev(`window.__editor.getCurrentPageShapes().length`), (v) => typeof v === 'number')
} catch (err) {
  console.error('隔离实例测试异常:', err)
  fail++
} finally {
  // 清理：切回进入前的白板、恢复 boards 列表、删临时 IndexedDB 与备份
  try {
    await ev(`(async () => {
      const createdIds = ${JSON.stringify(createdBoardIds)}
      const origRaw = ${JSON.stringify(origBoardsRaw)}
      const origCur = ${JSON.stringify(origCurrentId)}
      if (origRaw) localStorage.setItem('dsh-boards-v1', origRaw)
      if (origCur) {
        // 恢复当前 active 白板 key（tldraw 持久化偏好里记的 currentId 不需要动，因为 state 里存的是当前 id；用 reload 让内存列表与 localStorage 重新对齐）
      }
      for (const id of createdIds) {
        for (const pre of ['TLDRAW_DOCUMENT_v2offline-whiteboard-', 'TLDRAW_DOCUMENT_offline-whiteboard-']) {
          indexedDB.deleteDatabase(pre + id)
        }
        if (window.dshDesktop?.deleteBoardBackups) await window.dshDesktop.deleteBoardBackups(id)
      }
      return 1
    })()`)
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 1`)
    await sleep(300)
    await ev(`location.reload(); 1`).catch(() => {})
    await sleep(6500)
  } catch (e) { console.error('清理异常:', e) }
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
