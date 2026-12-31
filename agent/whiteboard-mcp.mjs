#!/usr/bin/env node
// 离线白板 MCP server (stdio, 零依赖, 面向 DSH agent)
// 读取 Electron 软件导出的 %APPDATA%/离线白板/agent/current.json 与 current.png
import readline from 'node:readline'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const APP_NAME = '离线白板'
function defaultAgentDir() {
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(base, APP_NAME, 'agent')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME, 'agent')
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, APP_NAME, 'agent')
}
let agentDir = defaultAgentDir()
{
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) { agentDir = argv[i + 1]; i++ }
  }
}

const currentJson = () => path.join(agentDir, 'current.json')
const currentPng = () => path.join(agentDir, 'current.png')
const currentSvg = () => path.join(agentDir, 'current.svg')

function readCurrent() {
  const file = currentJson()
  if (!fs.existsSync(file)) {
    return { ok: false, error: `未找到画布导出文件: ${file}\n请先打开「离线白板」软件，在白板上绘制或等待 2 秒让软件自动导出。` }
  }
  try {
    const stat = fs.statSync(file)
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      ok: true,
      data,
      file,
      dataAgeMs: Date.now() - stat.mtimeMs,
      imagePath: fs.existsSync(currentPng()) ? currentPng() : null,
      svgPath: fs.existsSync(currentSvg()) ? currentSvg() : null,
    }
  } catch (err) {
    return { ok: false, error: `读取画布导出失败: ${String(err)}` }
  }
}

const TOOLS = [
  {
    name: 'whiteboard_canvas',
    description: '读取用户在「离线白板」桌面软件里当前画布的全部信息（一个工具搞定）：结构化 JSON（白板名、视口、所有形状/便签/文本/图形/图片/箭头的页面坐标包围盒、文字内容、颜色、箭头连线绑定、手绘笔迹简化路径、区域聚类、选中 id）以及可选的画布渲染图（PNG）。当用户提到“看我的白板/画布/我画的图/我做的草图/这个界面长什么样”，或要基于白板内容分析、总结、复述、修改时调用。mode:"summary" 只取文字摘要；include_image:true 同时返回渲染图（视觉模型用）。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['full', 'summary'], description: 'full(默认):完整结构与笔迹; summary:仅白板名/文字清单/区域聚类/视口/选中。' },
        include_ink: { type: 'boolean', description: 'full 模式下是否包含笔迹简化路径(默认 true)；设 false 可减少输出体积。' },
        include_connections: { type: 'boolean', description: 'full 模式下是否包含箭头连线绑定关系(默认 true)。' },
        include_image: { type: 'boolean', description: '是否同时返回当前画布 PNG 渲染图(默认 false)。需要看图(手绘草图/UI 布局)时设 true。' },
      },
      additionalProperties: false,
    },
  },
]

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

async function callTool(name, args = {}) {
  if (name !== 'whiteboard_canvas') return textResult(`未知工具: ${name}`, true)
  const cur = readCurrent()
  if (!cur.ok) return textResult(cur.error, true)
  const data = cur.data
  const mode = args.mode === 'summary' ? 'summary' : 'full'
  if (mode === 'full' && args.include_ink === false) {
    const ink = Array.isArray(data.ink) ? data.ink.map((s) => ({ ...s, sampledPoints: undefined })) : []
    data.ink = ink
  }
  if (args.include_connections === false) data.connections = []
  data._mcp = {
    source: cur.file,
    dataAgeMs: cur.dataAgeMs,
    imagePath: cur.imagePath,
    svgPath: cur.svgPath,
    appAgentDir: agentDir,
  }
  let payload
  if (mode === 'summary') {
    payload = {
      format: data.format,
      exportedAt: data.exportedAt,
      board: data.board,
      viewport: data.viewport,
      selectedShapeIds: data.selectedShapeIds,
      summary: data.summary,
      artifacts: data.artifacts,
      _mcp: data._mcp,
    }
  } else {
    payload = data
  }
  const content = [{ type: 'text', text: JSON.stringify(payload, null, 1) }]
  if (args.include_image === true) {
    if (!cur.imagePath) {
      content.push({ type: 'text', text: `当前画布还没有 PNG 渲染图（可能画布为空或尚未导出完成）。数据文件: ${cur.file}` })
    } else {
      const buf = fs.readFileSync(cur.imagePath)
      const meta = data.artifacts?.image || {}
      content.push({
        type: 'text',
        text: `PNG 渲染图路径: ${cur.imagePath}\n画布: ${data.board?.name || ''}；导出尺寸 ${meta.width || '?'}×${meta.height || '?'}；数据年龄 ${cur.dataAgeMs}ms`,
      })
      content.push({ type: 'image', data: buf.toString('base64'), mimeType: 'image/png' })
    }
  }
  return { content }
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}
function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let msg
  try { msg = JSON.parse(text) } catch { return }
  if (!msg || typeof msg !== 'object') return
  const isNotification = msg.id === undefined || msg.id === null
  if (msg.method === 'initialize') {
    reply(msg.id, {
      protocolVersion: msg.params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'offline-whiteboard', version: '1.0.0' },
      instructions: '离线白板画布读取服务：用户正在使用离线白板桌面软件时，用 whiteboard_get_canvas 读取结构化画布内容，用 whiteboard_get_image 查看渲染图。数据由软件自动导出到本机 agent 目录，纯本地、不联网。',
    })
    return
  }
  if (isNotification) return
  if (msg.method === 'ping') { reply(msg.id, {}); return }
  if (msg.method === 'tools/list') { reply(msg.id, { tools: TOOLS }); return }
  if (msg.method === 'tools/call') {
    callTool(msg.params?.name, msg.params?.arguments || {})
      .then((result) => reply(msg.id, result))
      .catch((err) => reply(msg.id, textResult(`工具执行失败: ${String(err)}`, true)))
    return
  }
  if (msg.method === 'resources/list') { reply(msg.id, { resources: [] }); return }
  if (msg.method === 'prompts/list') { reply(msg.id, { prompts: [] }); return }
  replyError(msg.id, -32601, `Method not found: ${msg.method}`)
})
rl.on('close', () => process.exit(0))
