// 验证 AI 协作开关默认关闭、开启后心跳/导出、关闭后停止
import fs from 'node:fs'
import path from 'node:path'
const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find(t => t.type === 'page' && t.url.includes('index.html'))
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
let id = 0
const evalJs = (expr, awaitPromise = false) => new Promise((resolve) => {
  const i = ++id
  const on = (ev) => { const m = JSON.parse(ev.data); if (m.id === i) { ws.removeEventListener('message', on); resolve(m.result?.result?.value) } }
  ws.addEventListener('message', on)
  ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise } }))
})
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const hbFile = path.join(process.env.APPDATA, '离线白板', 'agent', 'app-heartbeat.json')
const curFile = path.join(process.env.APPDATA, '离线白板', 'agent', 'current.json')
let pass = 0, fail = 0
const expect = (name, got, want) => { const ok = String(got) === String(want); ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`) }

// 从干净状态开始:清掉开关并刷新页面
await evalJs(`localStorage.removeItem('dsh-agent-enabled-v1'), 'ok'`)
await evalJs(`location.reload(), 'ok'`)
await sleep(5000)
await evalJs(`document.querySelector('[data-testid="dsh-board-btn"]').click(), 'ok'`)
await sleep(300)
const label0 = await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.textContent`)
expect('默认显示 AI 协作：关', label0, 'AI 协作：关')
expect('默认无心跳文件', fs.existsSync(hbFile), false)
const status0 = await evalJs(`document.querySelector('[data-testid="dsh-agent-status"]')?.textContent`)
console.log('  状态:', status0)
const curMtime0 = fs.existsSync(curFile) ? fs.statSync(curFile).mtimeMs : 0
await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]').click(), 'ok'`)
await sleep(4500)
const label1 = await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.textContent`)
expect('开启后显示 AI 协作：开', label1, 'AI 协作：开')
expect('开启后心跳文件存在', fs.existsSync(hbFile), true)
const curMtime1 = fs.existsSync(curFile) ? fs.statSync(curFile).mtimeMs : 0
expect('开启后自动导出刷新', curMtime1 > curMtime0, true)
const stored = await evalJs(`localStorage.getItem('dsh-agent-enabled-v1')`)
expect('开关持久化 localStorage', stored, '1')
await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]').click(), 'ok'`)
await sleep(1200)
await evalJs(`(() => { if (!document.querySelector('[data-testid="dsh-board-panel"]')) document.querySelector('[data-testid="dsh-board-btn"]').click(); return 'ok' })()`)
await sleep(200)
expect('关闭后显示 AI 协作：关', await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.textContent`), 'AI 协作：关')
expect('关闭后心跳文件删除', fs.existsSync(hbFile), false)
expect('关闭后 localStorage = 0', await evalJs(`localStorage.getItem('dsh-agent-enabled-v1')`), '0')
ws.close()
console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
