// 验证:渲染层自动备份逻辑(mock 桌面桥)+ 面板按钮显示
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TARGET = 'file:///F:/DSH/%E5%B7%A5%E4%BD%9C%E5%8C%BA/%E5%B7%A5%E7%A8%8B%E5%8C%BA/offline-whiteboard/dist/index.html'
const PORT = 9224
const PROFILE = process.env.TEMP + '\\dsh-edge-cdp-profile-bk'
try { rmSync(PROFILE, { recursive: true, force: true }) } catch {}

const edge = spawn(EDGE, ['--headless=new','--remote-debugging-port=' + PORT,'--user-data-dir=' + PROFILE,'--window-size=1440,900','--no-first-run','--disable-extensions','--hide-crash-restore-bubble','about:blank'], { stdio: 'ignore' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitPort() { for (let i = 0; i < 60; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return } catch {}; await sleep(250) } throw new Error('CDP 端口未就绪') }
await waitPort()
const put = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })
const tab = await put.json()
const ws = new WebSocket(tab.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
function send(method, params) { return new Promise((res, rej) => { const i = ++seq; const onMsg = (ev) => { const m = JSON.parse(ev.data); if (m.id === i) { ws.removeEventListener('message', onMsg); m.error ? rej(new Error(m.error.message)) : res(m.result) } }; ws.addEventListener('message', onMsg); ws.send(JSON.stringify({ id: i, method, params: params || {} })) }) }
await send('Runtime.enable')
await send('Page.enable')
await send('Page.addScriptToEvaluateOnNewDocument', { source: `
  window.__backups = []
  window.__restored = 0
  window.dshDesktop = {
    backup: async (p) => { window.__backups.push(p); return { ok: true, savedAt: p.savedAt } },
    listBackups: async () => ({ ok: true, backups: [] }),
    loadBackup: async (id) => ({ ok: false, error: 'mock none' }),
    openBackups: async () => ({ ok: true }),
  }
` })
await send('Page.navigate', { url: TARGET })
await sleep(9500)
const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (r.exceptionDetails) console.log('⚠ 页面异常:', (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 200))
  return r.result.value
}
let pass = 0, fail = 0
const expect = (name, got, want) => { const ok = String(got) === String(want); ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`) }

const b1 = JSON.parse(await evalJs(`JSON.stringify({ n: window.__backups.length, last: window.__backups[window.__backups.length-1] ? { format: window.__backups[window.__backups.length-1].format, boardId: window.__backups[window.__backups.length-1].boardId, boardName: window.__backups[window.__backups.length-1].boardName, hasSnapshot: !!window.__backups[window.__backups.length-1].snapshot, boards: window.__backups[window.__backups.length-1].boards } : null })`))
expect('启动后首次自动备份已发生(≥1 次)', b1.n >= 1, true)
expect('备份格式正确', b1.last?.format, 'dsh-whiteboard-backup-v1')
expect('包含快照与白板列表', b1.last?.hasSnapshot, true)

// 修改内容 → 应触发新的备份
await evalJs(`(async () => {
  const ed = window.__editor
  ed.createShape({ type: 'geo', x: 200, y: 200, props: { geo: 'rectangle' } })
  await new Promise(r => setTimeout(r, 500))
  return 'ok'
})()`, true)
let waited = 0
while (waited < 14000) {
  await sleep(1000); waited += 1000
  const n = await evalJs(`window.__backups.length`)
  if (n >= b1.n + 1) break
}
const n2 = await evalJs(`window.__backups.length`)
expect('画布修改后触发新备份', n2 > b1.n, true)
// 无变化期间不应重复写入
await sleep(9000)
const n3 = await evalJs(`window.__backups.length`)
expect('内容无变化不重复写盘', n3, n2)

// 面板中备份 UI 显示
const ui = await evalJs(`(async () => {
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  const btn = document.querySelector('[data-testid="dsh-board-btn"]')
  btn.click()
  await w(200)
  const a = !!document.querySelector('[data-testid="dsh-open-backups"]')
  const b = !!document.querySelector('[data-testid="dsh-restore-backup"]')
  const txt = (document.querySelector('[data-testid="dsh-backup-status"]') || {}).textContent || ''
  btn.click()
  return { a, b, txt }
})()`, true)
expect('面板显示“备份文件夹”按钮', ui.a, true)
expect('面板显示“恢复最近备份”按钮', ui.b, true)
console.log(`  状态文本: ${ui.txt}`)

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
ws.close(); edge.kill(); process.exit(fail > 0 ? 1 : 0)
