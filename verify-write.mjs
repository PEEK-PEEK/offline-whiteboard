// 端到端验证: MCP whiteboard_canvas action:"write" 写入便签/文字/图形/箭头 → 导出可见 → clear_agent 清理
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const server = spawn(process.execPath, [path.join(__dirname, 'agent', 'whiteboard-mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
let buf = ''
const pending = new Map()
let nextId = 1
server.stdout.on('data', (chunk) => {
  buf += chunk.toString()
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
  }
})
function rpc(method, params, isNotification = false) {
  if (isNotification) { server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); return }
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)) } }, 30000)
  })
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0, fail = 0
const expect = (name, got, want) => { const ok = got === want; ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}: got=${String(got).slice(0, 160)} want=${String(want).slice(0, 160)}`) }
const call = async (args) => {
  const r = await rpc('tools/call', { name: 'whiteboard_canvas', arguments: args })
  const text = (r.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n')
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { r, text, json }
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-write', version: '1.0' } })
await rpc('notifications/initialized', {}, true)
const tl = await rpc('tools/list', {})
const schema = tl.tools[0].inputSchema.properties
expect('工具含 action 参数', !!schema.action, true)
expect('工具含 items 参数', !!schema.items, true)

// 读取基准
const base = await call({ mode: 'summary' })
expect('读取基准摘要成功', !!base.json, true)
const baseline = base.json.summary
const vb = base.json.viewport?.visiblePageBounds || baseline.totalBounds || { x: 0, y: 0, w: 800, h: 600 }
const cx = Math.round(vb.x + vb.w / 2)
const cy = Math.round(vb.y + vb.h / 2)
console.log(`基准: shapes=${baseline.totalShapes} ink=${baseline.inkCount} texts=${baseline.textCount}; 写入中心点 (${cx}, ${cy})`)

// 写入 4 种形状
const writeRes = await call({
  action: 'write',
  items: [
    { op: 'note', text: 'AI 测试便签', x: cx, y: cy },
    { op: 'text', text: 'AI 标注文字', x: cx + 240, y: cy },
    { op: 'shape', shape: 'rectangle', x: cx + 240, y: cy + 60, w: 180, h: 80, text: '按钮' },
    { op: 'arrow', x1: cx + 200, y1: cy + 30, x2: cx + 240, y2: cy + 90, text: '指向按钮' },
  ],
})
expect('写入调用未报错(isError 不存在)', writeRes.r.isError, undefined)
expect('写入结果 ok=true', writeRes.json?.ok, true)
expect('创建了 4 个形状', writeRes.json?.createdShapeIds?.length, 4)
console.log('写入结果:', JSON.stringify({ created: writeRes.json?.createdShapeIds?.length, message: writeRes.json?.message }))
const createdIds = writeRes.json?.createdShapeIds || []

// 等待导出刷新(静默 1.5s + poll 0.7s + 渲染)
await sleep(3200)
const after = await call({})
expect('导出已包含新形状', after.json?.summary?.totalShapes, baseline.totalShapes + 4)
expect('新形状文本数增加 4', after.json?.summary?.textCount, baseline.textCount + 4)
const texts = (after.json?.shapes || []).map(s => s.text).filter(Boolean)
for (const t of ['AI 测试便签', 'AI 标注文字', '按钮', '指向按钮']) expect(`导出含文本「${t}」`, texts.includes(t), true)
const newShapes = (after.json?.shapes || []).filter(s => createdIds.includes(s.id))
expect('新形状在导出中可见(4个)', newShapes.length, 4)
const note = newShapes.find(s => s.type === 'note')
expect('便签类型正确', note?.type, 'note')
const geo = newShapes.find(s => s.type === 'geo')
expect('矩形标签正确', geo?.text, '按钮')
const arrow = newShapes.find(s => s.type === 'arrow')
expect('箭头起止坐标存在', Array.isArray(arrow?.start) && Array.isArray(arrow?.end), true)

// 校验 meta 标记(直接读导出文件拿不到 meta;用 CDP 检查 editor 形状 meta)
const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
if (page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let seq = 0
  const cdp = (method, params) => new Promise((res, rej) => { const i = ++seq; const on = (ev) => { const m = JSON.parse(ev.data); if (m.id === i) { ws.removeEventListener('message', on); m.error ? rej(new Error(m.error.message)) : res(m.result) } }; ws.addEventListener('message', on); ws.send(JSON.stringify({ id: i, method, params: params || {} })) })
  await cdp('Runtime.enable')
  const r = await cdp('Runtime.evaluate', { expression: `JSON.stringify(window.__editor.getCurrentPageShapes().filter(s => ${JSON.stringify(createdIds)}.includes(s.id)).map(s => ({ type: s.type, meta: s.meta })))`, returnByValue: true })
  const arr = JSON.parse(r.result.value)
  expect('4 个写入形状都带 meta.dshAgent 标记', arr.length === 4 && arr.every(s => s.meta && s.meta.dshAgent && s.meta.dshAgent.source === 'ai'), true)
  ws.close()
}

// clear_agent 清理
const clearRes = await call({ action: 'write', items: [{ op: 'clear_agent' }] })
expect('clear_agent ok=true', clearRes.json?.ok, true)
expect('clear_agent 删除 4 个 AI 形状', clearRes.json?.deletedShapeIds?.length, 4)
await sleep(3000)
const final = await call({ mode: 'summary' })
expect('清理后总形状数恢复基准', final.json?.summary?.totalShapes, baseline.totalShapes)
expect('清理后文字数恢复基准', final.json?.summary?.textCount, baseline.textCount)

// 非法写入应报错
const bad = await call({ action: 'write', items: [{ op: 'nope' }] })
expect('非法操作返回错误', bad.r.isError, true)

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
server.kill()
process.exit(fail > 0 ? 1 : 0)
