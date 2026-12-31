// 验证 MCP server: initialize / tools/list / tools/call(get_summary,get_canvas,get_image)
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
server.on('exit', (code) => { if (pending.size) { console.log('server exited', code); process.exit(1) } })
function rpc(method, params, isNotification = false) {
  if (isNotification) { server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); return }
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)) } }, 15000)
  })
}
let pass = 0, fail = 0
const expect = (name, got, want) => { const ok = got === want; ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}: got=${String(got).slice(0, 120)} want=${String(want).slice(0, 120)}`) }

const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify', version: '1.0' } })
expect('initialize 返回 serverInfo.name', init.serverInfo?.name, 'offline-whiteboard')
expect('capabilities.tools 存在', typeof init.capabilities?.tools, 'object')
await rpc('notifications/initialized', {}, true)

const tl = await rpc('tools/list', {})
expect('tools/list 工具数 = 3', tl.tools?.length, 3)
console.log('  工具:', tl.tools.map(t => t.name).join(', '))

const summary = await rpc('tools/call', { name: 'whiteboard_get_summary', arguments: {} })
const sumText = summary.content?.[0]?.text || ''
let sumObj = null
try { sumObj = JSON.parse(sumText) } catch {}
expect('get_summary 返回 JSON', !!sumObj, true)
expect('摘要含 board.name', sumObj?.board?.name, '我的白板')
expect('摘要含 163 条笔迹计数', sumObj?.summary?.inkCount, 163)

const canvas = await rpc('tools/call', { name: 'whiteboard_get_canvas', arguments: { include_ink: true } })
const canText = canvas.content?.[0]?.text || ''
let canObj = null
try { canObj = JSON.parse(canText) } catch {}
expect('get_canvas 返回 JSON', !!canObj, true)
expect('get_canvas 含 ink 数组 163 项', canObj?.ink?.length, 163)
expect('get_canvas 首条 ink 有 sampledPoints', canObj?.ink?.[0]?.sampledPoints?.length > 0, true)
expect('get_canvas 含 _mcp.imagePath', typeof canObj?._mcp?.imagePath === 'string', true)

const canvasNoInk = await rpc('tools/call', { name: 'whiteboard_get_canvas', arguments: { include_ink: false } })
const can2 = JSON.parse(canvasNoInk.content?.[0]?.text || '{}')
expect('include_ink=false 去掉 sampledPoints', can2.ink?.[0]?.sampledPoints === undefined, true)

const img = await rpc('tools/call', { name: 'whiteboard_get_image', arguments: { format: 'png' } })
const imgBlock = (img.content || []).find(c => c.type === 'image')
expect('get_image 返回 image 内容块', !!imgBlock, true)
expect('image mimeType = image/png', imgBlock?.mimeType, 'image/png')
expect('image base64 长度 > 10000', (imgBlock?.data?.length || 0) > 10000, true)
console.log('  image 内容块数:', img.content?.length, ' base64 长度:', imgBlock?.data?.length)

// 错误路径:不存在的目录
const server2 = spawn(process.execPath, [path.join(__dirname, 'agent', 'whiteboard-mcp.mjs'), '--dir', path.join(__dirname, '.no-such-agent-dir')], { stdio: ['pipe', 'pipe', 'inherit'] })
let buf2 = ''
const res2 = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timeout')), 10000)
  server2.stdout.on('data', (c) => {
    buf2 += c.toString()
    if (buf2.includes('\n')) { clearTimeout(timer); try { resolve(JSON.parse(buf2.slice(0, buf2.indexOf('\n')))) } catch (e) { reject(e) } }
  })
  server2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whiteboard_get_canvas', arguments: {} } }) + '\n')
})
expect('无导出时返回错误提示', res2.result?.isError, true)
console.log('  错误提示:', (res2.result?.content?.[0]?.text || '').slice(0, 80))
server2.kill()

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
server.kill()
process.exit(fail > 0 ? 1 : 0)
