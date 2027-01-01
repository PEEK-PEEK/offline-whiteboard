// 验证:渲染层结构化导出(便签/文本/图形/箭头 文本、坐标、绑定与渲染图)
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TARGET = 'file:///F:/DSH/%E5%B7%A5%E4%BD%9C%E5%8C%BA/%E5%B7%A5%E7%A8%8B%E5%8C%BA/offline-whiteboard/dist/index.html'
const PORT = 9226
const PROFILE = process.env.TEMP + '\\dsh-edge-cdp-profile-ae'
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
  window.__agentExports = []
  window.dshDesktop = {
    backup: async () => ({ ok: true }),
    listBackups: async () => ({ ok: true, backups: [] }),
    loadBackup: async () => ({ ok: false }),
    openBackups: async () => ({ ok: true }),
    saveAgentExport: async (p) => { window.__agentExports.push(p); return { ok: true, dir: 'mock' } },
    getAgentDir: async () => ({ ok: true, dir: 'mock' }),
  }
` })
await send('Page.navigate', { url: TARGET })
await sleep(9000)
const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (r.exceptionDetails) console.log('⚠', (r.exceptionDetails.exception?.description || r.exceptionDetails.text || '').slice(0, 300))
  return r.result.value
}
let pass = 0, fail = 0
const expect = (name, got, want) => { const ok = String(got) === String(want); ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`) }

const initialExports = await evalJs(`window.__agentExports.length`)
console.log('创建前已有导出次数:', initialExports)
const created = await evalJs(`(async () => {
  const ed = window.__editor
  const w = (ms) => new Promise(r => setTimeout(r, ms))
  const rt = (text) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
  ed.createShape({ type: 'note', x: 100, y: 100, props: { richText: rt('开始游戏按钮') } })
  ed.createShape({ type: 'geo', x: 100, y: 300, props: { geo: 'rectangle', w: 180, h: 40, richText: rt('血条') } })
  ed.createShape({ type: 'text', x: 400, y: 100, props: { richText: rt('游戏 UI 草图') } })
  ed.createShape({ type: 'arrow', x: 400, y: 300, props: { text: '指向设置' } })
  await w(300)
  return JSON.stringify(ed.getCurrentPageShapes().map(s => ({ type: s.type, text: s.props.richText ? 'rt' : s.props.text })))
})()`, true)
console.log('创建的形状:', created)
// 等待防抖导出(1.5s quiet + 0.7s poll + render)
let exports = []
for (let i = 0; i < 15; i++) {
  await sleep(800)
  const n = await evalJs(`window.__agentExports.length`)
  if (n > initialExports) {
    exports = JSON.parse(await evalJs(`JSON.stringify(window.__agentExports.slice(${initialExports}).map(p => ({ boardId: p.boardId, jsonLen: p.json.length, pngLen: p.pngBase64 ? p.pngBase64.length : 0, svgLen: p.svg ? p.svg.length : 0, json: p.json })))`))
    break
  }
}
expect('已触发 Agent 导出', exports.length > 0, true)
const exp = exports.length ? JSON.parse(exports[exports.length - 1].json) : null
expect('export format', exp?.format, 'dsh-whiteboard-canvas-v1')
expect('totalShapes = 4', exp?.summary?.totalShapes, 4)
expect('textCount = 4(便签/图形/文本/箭头均有文字)', exp?.summary?.textCount, 4)
const texts = (exp?.shapes || []).map(s => s.text).filter(Boolean)
console.log('导出文本:', JSON.stringify(texts))
expect('提取便签文本', texts.includes('开始游戏按钮'), true)
expect('提取图形标签文本', texts.includes('血条'), true)
expect('提取文本形状文本', texts.includes('游戏 UI 草图'), true)
expect('提取箭头文本', texts.includes('指向设置'), true)
const arrow = (exp?.shapes || []).find(s => s.type === 'arrow')
expect('箭头有 start/end 页面坐标', Array.isArray(arrow?.start) && Array.isArray(arrow?.end), true)
const geo = (exp?.shapes || []).find(s => s.type === 'geo')
expect('矩形有 geo 类型与包围盒', geo?.geo === 'rectangle' && !!geo?.bounds, true)
expect('导出含 PNG base64', exports[0].pngLen > 1000, true)
expect('导出含 SVG', exports[0].svgLen > 100, true)
expect('artifacts.image 元信息', exp?.artifacts?.image?.format, 'png')

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
ws.close(); edge.kill(); process.exit(fail > 0 ? 1 : 0)
