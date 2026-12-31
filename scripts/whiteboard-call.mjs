#!/usr/bin/env node
// 调 whiteboard MCP 的一个命令行小助手:
//   node scripts/whiteboard-call.mjs <args.json 文件路径 | ->   (从文件或 stdin 读取 parameters 对象)
// 示例: echo '{"action":"read","mode":"summary"}' | node scripts/whiteboard-call.mjs -
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(__dirname)
const arg = process.argv[2]
let input
if (!arg || arg === '-') {
  input = fs.readFileSync(0, 'utf8')
} else {
  input = fs.readFileSync(arg, 'utf8')
}
let params
try {
  params = JSON.parse(input)
} catch (err) {
  console.error('参数不是合法 JSON:', String(err))
  process.exit(1)
}

const server = spawn(process.execPath, [path.join(root, 'agent', 'whiteboard-mcp.mjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
let buf = ''
let nextId = 1
const pending = new Map()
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
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
    }
  }
})
function rpc(method, params, isNotification = false) {
  if (isNotification) { server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); return }
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'whiteboard-call-cli', version: '1.0' } })
await rpc('notifications/initialized', {}, true)
const res = await rpc('tools/call', { name: 'whiteboard_canvas', arguments: params })
for (const c of res.content || []) {
  if (c.type === 'text') console.log(c.text)
  else if (c.type === 'image') console.log(`[image ${c.mimeType || ''} ${c.data ? c.data.length : 0} base64 chars]`)
}
if (res.isError) process.exitCode = 2
server.kill()
