// 验证遮盖线自动清理逻辑(在 dist 上与软件内 index.html 一致)
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TARGET = 'file:///F:/DSH/%E5%B7%A5%E4%BD%9C%E5%8C%BA/%E5%B7%A5%E7%A8%8B%E5%8C%BA/offline-whiteboard/dist/index.html'
const PORT = 9223
const PROFILE = process.env.TEMP + '\\dsh-edge-cdp-profile'

try { rmSync(PROFILE, { recursive: true, force: true }) } catch {}

const edge = spawn(EDGE, ['--headless=new','--remote-debugging-port=' + PORT,'--user-data-dir=' + PROFILE,'--window-size=1440,900','--no-first-run','--disable-extensions','--hide-crash-restore-bubble','about:blank'], { stdio: 'ignore' })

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
const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  return r.result.value
}

let pass = 0, fail = 0
const expect = (name, got, want) => {
  const ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`)
}

// 在页面里创建一条遮盖线 + 一条普通笔画
const r = await evalJs(`(async () => {
  const ed = window.__editor
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  // 普通笔画
  ed.createShape({
    type: 'draw', x: 100, y: 100,
    props: { segments: [{ type: 'free', points: [{ x: 0, y: 0 }, { x: 60, y: 0 }] }] },
  })
  // 遮盖线(带 meta.dshMask)
  ed.createShape({
    type: 'draw', x: 300, y: 100, isLocked: true,
    props: { color: 'white', size: 'xl', segments: [{ type: 'free', points: [{ x: 0, y: 0 }, { x: 80, y: 0 }] }] },
    meta: { dshMask: true },
  })
  await w(200)
  const before = ed.getCurrentPageShapes().map(s => ({ type: s.type, mask: !!(s.meta || {}).dshMask }))
  await w(1200) // 等轮询清理(间隔 400ms)
  const after = ed.getCurrentPageShapes().map(s => ({ type: s.type, mask: !!(s.meta || {}).dshMask }))
  return { before, after }
})()`, true)
const beforeMasks = r.before.filter(s => s.mask).length
const afterMasks = r.after.filter(s => s.mask).length
const afterStrokes = r.after.filter(s => s.type === 'draw' && !s.mask).length
expect('创建后: 遮盖线 1 条', beforeMasks, 1)
expect('1.2s 后: 遮盖线已被自动清除', afterMasks, 0)
expect('普通笔画未被误删', afterStrokes, 1)

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
ws.close()
edge.kill()
process.exit(fail > 0 ? 1 : 0)
