// 当前版代码的第二双击逐步调试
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

const SEQ = `
  const kd = () => window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit2', ctrlKey: true, altKey: true, bubbles: true }))
  const ku = () => window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Digit2', ctrlKey: true, altKey: true, bubbles: true }))
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  const snap = (tag) => { const s = window.__penDbg(); log.push(tag + ' tool=' + s.tool + ' eraserOn=' + s.eraserOn + ' prev=' + s.prevTool + ' saved=' + s.savedTool + ' kbLastTap=' + (s.kbLastTap > 0 ? 'set' : 0) + ' c2=' + s.ctrlAlt2Down) }
`
const log = 'const log = []'

await evalJs(`(async () => { ${log}; ${SEQ}
  window.__editor.setCurrentTool('draw'); await w(300); snap('after setTool draw')
  kd(); await w(40); ku(); await w(40); snap('dbl1-tap1-up')
  kd(); await w(40); ku(); await w(300); snap('dbl1-tap2-up(双击→eraser)')
  await w(300); snap('before dbl2')
  kd(); await w(40); ku(); await w(40); snap('dbl2-tap1-up')
  kd(); await w(40); ku(); await w(300); snap('dbl2-tap2-up(双击→回draw)')
  return { tool: window.__editor.getCurrentToolId(), log }
})()`, true).then((r) => {
  console.log('final tool:', r.tool)
  for (const line of r.log) console.log(line)
})

ws.close()
edge.kill()
process.exit(0)
