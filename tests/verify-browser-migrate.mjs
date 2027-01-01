// 浏览器迁移辅助页真实 IndexedDB 读取测试（在隔离实例内用 srcdoc 同源 iframe 测试，不弹外部浏览器、不碰外网）
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { connect } from './helpers/cdp.mjs'
import { buildBrowserMigrateHtml } from '../scripts/browser-migrate-page.mjs'

const require = createRequire(import.meta.url)
const { parseWhiteboardJsonText } = require('../scripts/import-parser.cjs')

const migrateHtml = buildBrowserMigrateHtml()
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)?.slice(0, 180)} want=${JSON.stringify(want)?.slice(0, 180)}`)
}

// 静态检查：辅助页内联脚本可被正常编译，且无任何外链资源
try {
  const code = migrateHtml.slice(migrateHtml.indexOf('<script>') + 8, migrateHtml.lastIndexOf('</script>'))
  new vm.Script(code)
  expect('辅助页内联 JS 语法编译通过且无 http(s) 外链', !/src=["']https?:/i.test(migrateHtml), true)
} catch (e) {
  expect('辅助页内联 JS 语法编译通过（报错：' + e.message + '）', false, true)
}

const seedHtml = `<!doctype html><meta charset="utf-8"><script>
(async () => {
  localStorage.setItem('dsh-boards-v1', JSON.stringify([{ id: 'oldabc', name: '我以前的数学草稿' }]));
  const req = indexedDB.open('TLDRAW_DOCUMENT_v2offline-whiteboard-oldabc', 4);
  req.onupgradeneeded = () => {
    const db = req.result;
    for (const t of ['records', 'schema', 'session_state', 'assets']) if (!db.objectStoreNames.contains(t)) db.createObjectStore(t);
  };
  const db = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error) });
  const tx = db.transaction(['records', 'schema', 'session_state'], 'readwrite');
  tx.objectStore('schema').put({ schemaVersion: 2, sequences: {} }, 'schema');
  tx.objectStore('session_state').put({ sessionId: 's1', updatedAt: 100, snapshot: { currentPageId: 'page:page' } }, 's1');
  tx.objectStore('records').put({ id: 'page:page', typeName: 'page', name: 'Page 1', index: 'a1', meta: {} }, 'page:page');
  tx.objectStore('records').put({ id: 'shape:draw1', typeName: 'shape', type: 'draw', parentId: 'page:page', x: 10, y: 10, rotation: 0, index: 'a1', props: {}, meta: {} }, 'shape:draw1');
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error) });
  db.close();
  parent.postMessage('SEEDED_OK', '*');
})().catch(e => parent.postMessage('SEED_ERR:' + e.message, '*'));
</script>`

const ctx = await connect({ port: Number(process.env.WB_DEBUG_PORT || 9223) })
const { ev } = ctx

try {
  const result = await ev(`(async () => {
    const seedDoc = ${JSON.stringify(seedHtml).replace(/\\u2028/g, '\\u2028')}
    const migDoc = ${JSON.stringify(migrateHtml)}
    window.__migSavedBoards = localStorage.getItem('dsh-boards-v1')
    // 用 DOM innerHTML/srcdoc 属性安全赋值（用无换行转义的 base64 传输更稳）
    const toDoc = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)))
    void seedDoc; void migDoc
    return null
  })()`).catch(() => null)
  void result

  // 用 base64 传入两段 HTML，彻底避免 JSON 转义嵌套带来的换行转义歧义
  const seedB64 = Buffer.from(seedHtml, 'utf8').toString('base64')
  const migB64 = Buffer.from(migrateHtml, 'utf8').toString('base64')
  const out = await ev(`(async () => {
    const decode = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)))
    await new Promise((res, rej) => {
      const f = document.createElement('iframe')
      f.style.display = 'none'
      const onMsg = (e) => {
        if (e.source !== f.contentWindow) return
        if (String(e.data).startsWith('SEED_ERR')) { cleanup(); rej(new Error(e.data)) }
        else if (e.data === 'SEEDED_OK') { cleanup(); res() }
      }
      const cleanup = () => { window.removeEventListener('message', onMsg); f.remove() }
      window.addEventListener('message', onMsg)
      f.srcdoc = decode('${seedB64}')
      document.body.appendChild(f)
      setTimeout(() => { cleanup(); rej(new Error('seed timeout')) }, 8000)
    })
    return await new Promise((res, rej) => {
      const f = document.createElement('iframe')
      document.body.appendChild(f)
      f.srcdoc = decode('${migB64}')
      const poll = setInterval(() => {
        try {
          const w = f.contentWindow
          const st = w.document.getElementById('status')?.textContent || ''
          if (w && w.__items && (w.__items.length > 0 || st.includes('没有找到'))) {
            clearInterval(poll)
            const items = w.__items.map(it => ({ name: it.name, shapeCount: it.shapeCount, totalRecords: it.totalRecords, pageId: it.snapshot.pageId, schema: it.snapshot.schema, keys: Object.keys(it.snapshot.store) }))
            // 提取完毕立即清理种子 IndexedDB 与临时 localStorage
            const idxDb = w.indexedDB.deleteDatabase('TLDRAW_DOCUMENT_v2offline-whiteboard-oldabc')
            const done = () => { try { f.remove() } catch {} ; res({ items }) }
            idxDb.onsuccess = done
            idxDb.onerror = done
            setTimeout(done, 1200)
          }
        } catch (e) {}
      }, 150)
      setTimeout(() => { clearInterval(poll); f.remove(); rej(new Error('migrate scan timeout')) }, 10000)
    })
  })()`)

  expect('辅助页在真实浏览器环境枚举并读出 IndexedDB 旧白板', out.items.length, 1)
  expect('辅助页从 localStorage 保留了原中文板名', out.items[0]?.name, '我以前的数学草稿')
  expect('辅助页提取到正确的形状数、schema 与当前页 ID', [out.items[0]?.shapeCount, out.items[0]?.pageId, out.items[0]?.schema?.schemaVersion], [1, 'page:page', 2])

  const exportItems = out.items.map((it) => {
    const store = {}
    for (const k of it.keys) store[k] = { id: k, typeName: k.startsWith('shape') ? 'shape' : 'page' }
    return { name: it.name, pageId: it.pageId, snapshot: { store, schema: it.schema } }
  })
  const parsed = parseWhiteboardJsonText(JSON.stringify({ format: 'dsh-whiteboard-multi-export-v1', items: exportItems }), 'm.json')
  expect('辅助页导出的数据格式能被桌面端解析器无缝读取', parsed[0]?.name, '我以前的数学草稿')
} catch (e) {
  console.error('迁移页测试异常:', e)
  fail++
} finally {
  try {
    await ev(`(async () => {
      if (window.__migSavedBoards != null) localStorage.setItem('dsh-boards-v1', window.__migSavedBoards)
      return new Promise(res => { const r = indexedDB.deleteDatabase('TLDRAW_DOCUMENT_v2offline-whiteboard-oldabc'); r.onsuccess = () => res(1); r.onerror = () => res(0); r.onblocked = () => res(0) })
    })()`)
  } catch {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
