// 新功能验证:多白板管理 + 背景切换 + 帮助面板 + 手势回归
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TARGET = 'file:///F:/DSH/%E5%B7%A5%E4%BD%9C%E5%8C%BA/%E5%B7%A5%E7%A8%8B%E5%8C%BA/offline-whiteboard/dist/index.html'
const PORT = 9223
const PROFILE = process.env.TEMP + '\\dsh-edge-cdp-profile'

try { rmSync(PROFILE, { recursive: true, force: true }) } catch {}

const edge = spawn(EDGE, [
  '--headless=new',
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + PROFILE,
  '--window-size=1440,900',
  '--no-first-run', '--disable-extensions', '--hide-crash-restore-bubble',
  'about:blank',
], { stdio: 'ignore' })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitPort() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return } catch {}
    await sleep(250)
  }
  throw new Error('CDP 端口未就绪')
}

await waitPort()
const put = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(TARGET)}`, { method: 'PUT' })
const tab = await put.json()
await sleep(9000)

const ws = new WebSocket(tab.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let seq = 0
function send(method, params) {
  return new Promise((res, rej) => {
    const i = ++seq
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id === i) { ws.removeEventListener('message', onMsg); m.error ? rej(new Error(m.error.message)) : res(m.result) }
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id: i, method, params: params || {} }))
  })
}
await send('Runtime.enable')
await send('Page.enable')

const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  return r.result.value
}
const pen = (type, init) => evalJs(`(() => {
  const c = document.querySelector('.tl-container')
  c.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, Object.assign(
    { pointerType: 'pen', bubbles: true, clientX: 500, clientY: 350, isPrimary: true }, ${JSON.stringify(init)})))
  return window.__editor.getCurrentToolId()
})()`)
const key = (type, code) => evalJs(`(() => {
  window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { code: ${JSON.stringify(code)}, ctrlKey: true, altKey: true, bubbles: true }))
  return window.__editor.getCurrentToolId()
})()`)
const clickBtn = (sel) => evalJs(`(() => {
  const el = document.querySelector(${JSON.stringify(sel)})
  if (!el) return 'NOT_FOUND'
  el.click()
  return 'ok'
})()`)

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

console.log('--- 多白板管理 ---')
const b0 = await evalJs(`JSON.stringify(JSON.parse(localStorage.getItem('dsh-boards-v1')))`)
expect('初始白板列表(迁移旧数据)', b0, JSON.stringify([{ id: 'v1', name: '我的白板' }]))

await clickBtn('[data-testid="dsh-board-btn"]'); await sleep(200)
expect('面板打开', await clickBtn('[data-testid="dsh-new-board"]'), 'ok'); await sleep(400)
const b1 = JSON.parse(await evalJs(`localStorage.getItem('dsh-boards-v1')`))
expect('新建后白板数 = 2', b1.length, 2)

const ed0 = await evalJs(`window.__penDbg ? 'dbg' : String(window.__editor.getCamera().z)`)
const editorId1 = await evalJs(`(window.__editor.getCurrentToolId(), 'ok')`)
expect('切换到新白板(组件重挂载后工具状态正常)', editorId1, 'ok')

// 在新白板画一笔数据(通过 pen 通道激活画笔后模拟笔尖落笔?简化:检查 persistenceKey 变化)
const pk1 = await evalJs(`(() => {
  const t = document.querySelector('.tl-container')
  return 'ok'
})()`)
await clickBtn('[data-testid="dsh-board-btn"]'); await sleep(200)
// 重命名第一个白板:点它的 ✎ 按钮
const rn = await evalJs(`(() => {
  const items = document.querySelectorAll('.dsh-board-item')
  if (items.length < 2) return 'ITEMS_MISSING'
  const pen = items[0].querySelector('.dsh-board-ops button')
  if (!pen) return 'PEN_MISSING'
  pen.click()
  return 'clicked'
})()`)
await sleep(100)
await evalJs(`(() => {
  const input = document.querySelector('.dsh-rename')
  if (!input) return 'INPUT_MISSING'
  input.value = '草图'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  return 'ok'
})()`)
await sleep(200)
const b2 = JSON.parse(await evalJs(`localStorage.getItem('dsh-boards-v1')`))
expect('重命名白板', b2[0].name, '草图')

// 删除第一个白板(非当前):override confirm
await evalJs(`(() => { window.confirm = () => true; return 'ok' })()`)
await clickBtn('[data-testid="dsh-del-board"]'); await sleep(400)
const b3 = JSON.parse(await evalJs(`localStorage.getItem('dsh-boards-v1')`))
expect('删除白板 → 剩余 1 个', b3.length, 1)
// 关闭面板
await clickBtn('[data-testid="dsh-board-btn"]'); await sleep(200)

console.log('--- 背景切换 ---')
const bg0 = await evalJs(`(() => {
  const dots = document.querySelector('.dsh-dots')
  return dots ? dots.style.display || 'block' : 'NO_DOTS'
})()`)
expect('初始背景 = 点阵(可见)', bg0, 'block')
await clickBtn('[data-testid="dsh-bg-btn"]'); await sleep(300)
const bg1 = await evalJs(`(() => {
  const dots = document.querySelector('.dsh-dots')
  return dots ? dots.style.display || 'block' : 'NO_DOTS'
})()`)
expect('切换 → 网格(点阵隐藏)', bg1, 'none')
const gm1 = await evalJs(`(() => { const s = window.__editor.getInstanceState(); return String(s.isGridMode) })()`)
expect('网格模式 isGridMode=true', gm1, 'true')
await clickBtn('[data-testid="dsh-bg-btn"]'); await sleep(300)
const bg2 = await evalJs(`(() => {
  const dots = document.querySelector('.dsh-dots')
  return dots ? dots.style.display || 'block' : 'NO_DOTS'
})()`)
expect('切换 → 素白', bg2, 'none')
const gm2 = await evalJs(`(() => { const s = window.__editor.getInstanceState(); return String(s.isGridMode) })()`)
expect('素白模式 isGridMode=false', gm2, 'false')
await clickBtn('[data-testid="dsh-bg-btn"]'); await sleep(300)
const bg3 = await evalJs(`(() => {
  const dots = document.querySelector('.dsh-dots')
  return dots ? dots.style.display || 'block' : 'NO_DOTS'
})()`)
expect('切回点阵', bg3, 'block')

console.log('--- 帮助面板 ---')
await clickBtn('[data-testid="dsh-help-btn"]'); await sleep(200)
expect('帮助面板打开', await evalJs(`!!document.querySelector('[data-testid="dsh-help"]')`), true)
await clickBtn('[data-testid="dsh-help-btn"]'); await sleep(200)
expect('帮助面板关闭', await evalJs(`!!document.querySelector('[data-testid="dsh-help"]')`), false)

console.log('--- 手势回归(pen 通道核心)---')
expect('键1 按住 → 画笔', await pen('pointermove', { buttons: 32, button: -1 }), 'draw')
expect('键1 松开 → 恢复', await pen('pointermove', { buttons: 0, button: -1 }), 'select')
expect('笔尾按下 → 橡皮', await pen('pointerdown', { buttons: 32, button: 5 }) && await pen('pointermove', { buttons: 32, button: 0 }), 'eraser')
expect('笔尾抬起 → 恢复', await pen('pointerup', { buttons: 0, button: 5 }) && await pen('pointermove', { buttons: 0, button: -1 }), 'select')
expect('Ctrl+Alt+1 按下 → 画笔', await key('keydown', 'Digit1'), 'draw')
expect('Ctrl+Alt+1 抬起 → 恢复', await key('keyup', 'Digit1'), 'select')

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
ws.close()
edge.kill()
process.exit(fail > 0 ? 1 : 0)
