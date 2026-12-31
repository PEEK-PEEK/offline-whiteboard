// 验证新写回能力: stroke(自由笔迹) + update(修改已有形状) + clear_agent 清理
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const server = spawn(process.execPath, [path.join(__dirname, 'agent', 'whiteboard-mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
let buf = ''
const pending = new Map()
let nextId = 1
server.stdout.on('data', (chunk) => {
  buf += chunk.toString()
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1)
    if (!line) continue
    try { const m = JSON.parse(line); if (m.id != null && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result) } } catch {}
  }
})
function rpc(method, params, isNotification = false) {
  if (isNotification) { server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); return }
  const id = nextId++
  return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)) } }, 30000) })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0, fail = 0
const expect = (name, got, want) => { const ok = String(got) === String(want); ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}: got=${got} want=${want}`) }
const call = async (args) => {
  const r = await rpc('tools/call', { name: 'whiteboard_canvas', arguments: args })
  const text = (r.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n')
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { r, text, json }
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-ops', version: '1' } })
await rpc('notifications/initialized', {}, true)
const tl = await rpc('tools/list', {})
const en = tl.tools[0].inputSchema.properties.items.items.properties.op.enum
expect('schema 含 stroke/update', en.includes('stroke') && en.includes('update'), true)

const base = await call({ mode: 'summary' })
const baseline = base.json.summary
// 统计基线里已有的 AI 形状(clear_agent 会把它们也清掉)
let baselineAgent = 0
try {
  const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
  if (page) {
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
    const r = await new Promise((resolve) => {
      ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id === 1) resolve(m.result) })
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: "window.__editor.getCurrentPageShapes().filter(s => s.meta && s.meta.dshAgent).length", returnByValue: true } }))
    })
    baselineAgent = r?.result?.value ?? 0
    ws.close()
  }
} catch {}
console.log('基线已有 AI 形状:', baselineAgent)
const vb = base.json.viewport.visiblePageBounds
const cx = Math.round(vb.x + vb.w / 2)
const cy = Math.round(vb.y + Math.ceil(vb.h * 0.35))
console.log(`基准 shapes=${baseline.totalShapes}, center=(${cx},${cy})`)

const res = await call({
  action: 'write',
  items: [
    { op: 'stroke', points: [[cx - 80, cy - 30], [cx - 40, cy - 60, 0.9], [cx, cy - 30], [cx + 40, cy - 60, 0.9], [cx + 80, cy - 30]], color: 'green', size: 'l', strokeScale: 1.5 },
    { op: 'note', text: '临时笔记', x: cx, y: cy + 80 },
  ],
})
expect('写入 stroke+note ok', res.json?.ok, true)
expect('创建 2 个形状(stroke+note)', res.json?.createdShapeIds?.length, 2)
const [strokeId, noteId] = res.json?.createdShapeIds || []
console.log('created:', strokeId, noteId)

// update note: text + position + color
const upd = await call({
  action: 'write',
  items: [{ op: 'update', id: noteId, text: '已更新笔记', x: cx + 20, y: cy + 120, color: 'orange' }],
})
expect('update ok', upd.json?.ok, true)
expect('updatedShapeIds 包含 note', upd.json?.updatedShapeIds?.includes(noteId), true)

await sleep(3200)
const after = await call({})
const newInk = (after.json?.ink || []).find(s => s.id === strokeId)
const updNote = (after.json?.shapes || []).find(s => s.id === noteId)
expect('stroke 出现在 ink 中', !!newInk, true)
expect('stroke 颜色 = green', newInk?.color, 'green')
expect('stroke 为 draw 形状', newInk?.pointCount >= 5, true)
expect('note 已更新文本', updNote?.text, '已更新笔记')
expect('note 已更新颜色', updNote?.color, 'orange')
expect('note 已移动(x)', Math.round(updNote?.bounds?.x ?? 0), cx + 20)
expect('note 已移动(y)', Math.round(updNote?.bounds?.y ?? 0), cy + 120)

const clear = await call({ action: 'write', items: [{ op: 'clear_agent' }] })
expect('clear_agent ok', clear.json?.ok, true)
expect('clear_agent 删除 新增2个 + 基线AI形状', clear.json?.deletedShapeIds?.length, baselineAgent + 2)
await sleep(2800)
const final = await call({ mode: 'summary' })
expect('清理后总形状 = 基准 - 基线AI形状', final.json?.summary?.totalShapes, baseline.totalShapes - baselineAgent)

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
server.kill()
process.exit(fail > 0 ? 1 : 0)
