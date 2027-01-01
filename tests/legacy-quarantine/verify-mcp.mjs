// 验证单工具 MCP server: one tool "whiteboard_canvas" (summary/full/image options)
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
const call = (args) => rpc('tools/call', { name: 'whiteboard_canvas', arguments: args || {} })

const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify', version: '1.0' } })
expect('initialize 返回 serverInfo.name', init.serverInfo?.name, 'offline-whiteboard')
await rpc('notifications/initialized', {}, true)

const tl = await rpc('tools/list', {})
expect('tools/list 工具数 = 1', tl.tools?.length, 1)
expect('唯一工具名 = whiteboard_canvas', tl.tools?.[0]?.name, 'whiteboard_canvas')
const propKeys = Object.keys(tl.tools?.[0]?.inputSchema?.properties || {}).sort().join(',')
expect('工具参数 action/items/mode/include_ink/include_connections/include_image', propKeys, 'action,include_connections,include_image,include_ink,items,mode,timeout_ms')

const summary = await call({ mode: 'summary' })
const sumText = summary.content?.[0]?.text || ''
let sumObj = null
try { sumObj = JSON.parse(sumText) } catch {}
expect('summary 模式返回 JSON', !!sumObj, true)
expect('summary 含 board.name', sumObj?.board?.name, '我的白板')
expect('summary 含 inkCount 163', sumObj?.summary?.inkCount, 163)
expect('summary 不包含 shapes/ink 详细数组', sumObj?.shapes === undefined && sumObj?.ink === undefined, true)

const full = await call({})
const fullObj = JSON.parse(full.content?.[0]?.text || '{}')
expect('默认 full 返回 ink 数组 163 项', fullObj?.ink?.length, 163)
expect('full 含 sampledPoints', fullObj?.ink?.[0]?.sampledPoints?.length > 0, true)
expect('full 含 _mcp.imagePath', typeof fullObj?._mcp?.imagePath === 'string', true)
expect('默认不附带 image 内容块', (full.content || []).every(c => c.type !== 'image'), true)

const noInk = await call({ include_ink: false })
const noInkObj = JSON.parse(noInk.content?.[0]?.text || '{}')
expect('include_ink=false 去掉 sampledPoints', noInkObj.ink?.[0]?.sampledPoints === undefined, true)

const withImg = await call({ include_image: true })
const imgBlock = (withImg.content || []).find(c => c.type === 'image')
expect('include_image=true 返回 image 内容块', !!imgBlock, true)
expect('image mimeType = image/png', imgBlock?.mimeType, 'image/png')
expect('image base64 长度 > 10000', (imgBlock?.data?.length || 0) > 10000, true)
expect('image 内容块同时带 JSON 文本', (withImg.content || []).some(c => c.type === 'text' && c.text.includes('dsh-whiteboard-canvas-v1')), true)
console.log('  content 块数:', withImg.content?.length, ' base64 长度:', imgBlock?.data?.length)

const server2 = spawn(process.execPath, [path.join(__dirname, 'agent', 'whiteboard-mcp.mjs'), '--dir', path.join(__dirname, '.no-such-agent-dir')], { stdio: ['pipe', 'pipe', 'inherit'] })
let buf2 = ''
const res2 = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timeout')), 10000)
  server2.stdout.on('data', (c) => {
    buf2 += c.toString()
    if (buf2.includes('\n')) { clearTimeout(timer); try { resolve(JSON.parse(buf2.slice(0, buf2.indexOf('\n')))) } catch (e) { reject(e) } }
  })
  server2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whiteboard_canvas', arguments: {} } }) + '\n')
})
expect('无导出时返回错误提示', res2.result?.isError, true)
console.log('  错误提示:', (res2.result?.content?.[0]?.text || '').slice(0, 80))
server2.kill()

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
server.kill()
process.exit(fail > 0 ? 1 : 0)
