#!/usr/bin/env node
// 离线白板 MCP server (stdio, 零依赖, 面向 DSH agent)
// 读取 Electron 软件导出的 %APPDATA%/离线白板/agent/current.json 与 current.png
import readline from 'node:readline'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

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
const revisionStateFile = () => path.join(agentDir, 'mcp-revision.json')

function stableHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
}

// 为每个形状/笔迹生成不含易变字段(order)的指纹,用于计算"上次读之后"的增删改
function fingerprintMap(data) {
  const map = new Map()
  for (const s of Array.isArray(data.shapes) ? data.shapes : []) {
    if (!s || typeof s.id !== 'string') continue
    const { order: _order, ...rest } = s
    map.set(s.id, 's:' + stableHash(rest))
  }
  for (const s of Array.isArray(data.ink) ? data.ink : []) {
    if (!s || typeof s.id !== 'string') continue
    const { _type: _t, ...rest } = s
    map.set(s.id, 'i:' + stableHash(rest))
  }
  return map
}

function loadRevisionState() {
  try {
    const st = JSON.parse(fs.readFileSync(revisionStateFile(), 'utf8'))
    if (st && typeof st.revision === 'number' && typeof st.hash === 'string' && st.fingerprints && typeof st.fingerprints === 'object') {
      return st
    }
  } catch {}
  return null
}

function saveRevisionState(state) {
  try {
    const file = revisionStateFile()
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8')
    fs.renameSync(tmp, file)
  } catch {}
}

// 返回递增整数 revision 与相对上一次 read 的变更集合(同一份导出重复读不会递增)
function computeChanges(data) {
  const boardId = String(data.board?.id || '')
  const shapeEntries = Array.isArray(data.shapes) ? data.shapes.map((s) => {
    const { order: _order, ...rest } = s || {}
    return rest
  }) : []
  const hash = typeof data.revision === 'string' && data.revision.startsWith('rev-')
    ? data.revision
    : stableHash({ board: boardId, shapes: shapeEntries, ink: data.ink || [], connections: data.connections || [] })
  const fingerprints = fingerprintMap(data)
  const prev = loadRevisionState()
  const sameExport = prev && prev.hash === hash && prev.boardId === boardId
  if (sameExport) {
    return {
      revision: prev.revision,
      changesSinceLastRead: {
        previousRevision: prev.revision,
        deletedShapeIds: [],
        changedShapeIds: [],
        addedShapeIds: [],
        unchanged: true,
        since: prev.lastExportedAt || null,
      },
      hash,
      fingerprints,
      prev,
    }
  }
  const revision = (prev?.revision || 0) + 1
  const prevFp = prev && prev.boardId === boardId ? prev.fingerprints : null
  const deletedShapeIds = prevFp ? Object.keys(prevFp).filter((id) => !fingerprints.has(id)) : []
  const changedShapeIds = prevFp
    ? [...fingerprints].filter(([id, h]) => prevFp[id] && prevFp[id] !== h).map(([id]) => id)
    : []
  const addedShapeIds = prevFp
    ? [...fingerprints].filter(([id]) => !prevFp[id]).map(([id]) => id)
    : []
  const changesSinceLastRead = {
    previousRevision: prev?.revision || 0,
    deletedShapeIds,
    changedShapeIds,
    addedShapeIds,
    ...(prevFp ? {} : { bootstrap: true }),
    since: prev?.lastExportedAt || null,
  }
  const nextState = {
    revision,
    hash,
    boardId,
    exportedAt: data.exportedAt || null,
    lastExportedAt: data.exportedAt || null,
    fingerprints: Object.fromEntries(fingerprints),
    updatedAt: new Date().toISOString(),
  }
  saveRevisionState(nextState)
  return { revision, changesSinceLastRead, hash, fingerprints, prev }
}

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
    description: '读取或写入用户在「离线白板」桌面软件里的当前画布（一个工具搞定）。\n\n【读】action 省略/"read"：返回结构化 JSON（白板名、视口、所有形状/便签/文本/图形/图片/箭头的页面坐标包围盒、文字内容、颜色、箭头连线绑定、手绘笔迹简化路径、区域聚类、选中 id）以及可选的画布渲染图（PNG）。mode:"summary" 只取文字摘要；include_image:true 同时返回渲染图（视觉模型用）。\n变更感知：顶层 revision 是画布内容指纹（内容与视口变化才变）；_mcp.revision 是相对上次 read 递增的整数版本；_mcp.changesSinceLastRead 给出 {previousRevision, deletedShapeIds, changedShapeIds, addedShapeIds, unchanged?} —— 即用户在上次读之后删了/改了/新增了哪些形状（首次读标记 bootstrap:true）。同一份导出重复读不会递增 revision。\n当用户提到“看我的白板/画布/我画的图/我做的草图/这个界面长什么样”，或要基于白板内容分析、总结、复述时调用。\n\n【写】action:"write" + items 数组，把内容写到用户当前画布（与用户共用同一块画布，用户可随时继续画/编辑/删除，AI 写入可一步 Ctrl+Z 撤销；需先在白板面板底部开启「AI 协作」开关，默认关闭）。支持的操作 op：\n- "note": 便签 {text, x, y, color? , size?"s"|"m"|"l"|"xl"}\n- "text": 文字 {text, x, y, color?, size?}\n- "shape": 图形 {shape:"rectangle"|"ellipse"|"triangle"|"diamond"|"cloud"|"star"|..., x, y, w, h, text?(标签), color?, fill?:"none"|"semi"|"solid", size?}\n- "arrow": 箭头 {x1,y1,x2,y2, text?(标签), color?} 或 {from:[x,y], to:[x,y]}\n- "stroke": 任意自由笔迹/矢量绘制 {points: [[x,y]|[x,y,pressure]|{x,y,p?}], color?, size?("s"|"m"|"l"|"xl"), strokeScale?(默认1.5)} —— points 为页面坐标，含压力时开启真实压感变粗细；适合高质量手绘/插画/曲线\n- "update": 修改已有形状 {id, x?, y?, text?, color?, size?, w?, h?, fill?, dash?, rotation?, opacity?}；不改变归属标记，不删除\n- "brush_text": 用真实画笔手写书法/文字 {text, x, y, fontSize?(默认260), fontFamily?(默认华文行楷), color?(默认black), size?(默认xl), strokeScale?(默认1.5)} —— 字体骨架化 + 粗细压感 → 多条 freehand draw 笔迹（不是图片）\n- "art_text": 艺术字图片 {text, x, y, fontSize?, fontFamily?, color?} 渲染为透明 PNG 图像插入（一般用 brush_text 更自然）\n- "delete": 删除形状 {ids:[...]}\n- "clear_agent": 删除所有之前由 AI 写入的形状（所有 meta.dshAgent 形状，用户自己的笔迹/形状不受影响；谨慎使用）\n坐标用页面坐标（x 向右、y 向下，单位像素）。用户正在落笔时，写入会等到落笔间隙自动执行，不会打断笔画。想让 AI 给用户的草图加标注、便签、说明、箭头、画图或整理版式时调用。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write'], description: 'read(默认):读取画布; write:向画布写入(items 必填)。' },
        mode: { type: 'string', enum: ['full', 'summary'], description: 'full(默认):完整结构与笔迹; summary:仅白板名/文字清单/区域聚类/视口/选中。' },
        include_ink: { type: 'boolean', description: 'full 模式下是否包含笔迹简化路径(默认 true)；设 false 可减少输出体积。' },
        include_connections: { type: 'boolean', description: 'full 模式下是否包含箭头连线绑定关系(默认 true)。' },
        include_image: { type: 'boolean', description: '是否同时返回当前画布 PNG 渲染图(默认 false)。需要看图(手绘草图/UI 布局)时设 true。' },
        items: {
          type: 'array',
          description: 'action:"write" 时的操作列表，按顺序执行。每项须含 op 字段，字段见工具描述。',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['note', 'text', 'shape', 'arrow', 'stroke', 'update', 'art_text', 'brush_text', 'delete', 'clear_agent'] },
              text: { type: 'string' },
              id: { type: 'string' },
              points: { type: 'array', description: 'stroke 用: 页面坐标点数组，每点 [x,y] / [x,y,pressure] 或 {x,y,p?}' },
              x: { type: 'number' }, y: { type: 'number' },
              w: { type: 'number' }, h: { type: 'number' },
              rotation: { type: 'number' },
              opacity: { type: 'number' },
              dash: { type: 'string' },
              fontSize: { type: 'number' },
              fontFamily: { type: 'string' },
              strokeScale: { type: 'number' },
              shape: { type: 'string' },
              color: { type: 'string' },
              size: { type: 'string' },
              fill: { type: 'string' },
              label: { type: 'string' },
              x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' },
              from: { type: 'array', items: { type: 'number' } },
              to: { type: 'array', items: { type: 'number' } },
              ids: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        timeout_ms: { type: 'number', description: 'action:"write" 时等待软件执行的最长时间，默认 15000ms（2s~60s）。' },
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
  if (args.action === 'write') {
    if (!Array.isArray(args.items) || args.items.length === 0) {
      return textResult('action:"write" 需要非空 items 数组（操作列表，每项含 op 等字段）', true)
    }
    if (args.items.length > 100) return textResult('items 过多（最多 100 项）', true)
    const hbFile = path.join(agentDir, 'app-heartbeat.json')
    let hbAge = Infinity
    try {
      const hb = JSON.parse(fs.readFileSync(hbFile, 'utf8'))
      hbAge = Date.now() - new Date(hb.at).getTime()
    } catch {}
    if (!(hbAge < 15000)) {
      return textResult(`无法写入：离线白板软件未运行，或「AI 协作」开关未开启（心跳年龄 ${Number.isFinite(hbAge) ? Math.round(hbAge / 1000) + 's' : '无'}）。请先打开「离线白板」软件，在「▦ 我的白板」面板底部把「AI 协作」切到「开」后重试。`, true)
    }
    const commandsDir = path.join(agentDir, 'commands')
    const resultsDir = path.join(agentDir, 'results')
    try { fs.mkdirSync(commandsDir, { recursive: true }); fs.mkdirSync(resultsDir, { recursive: true }) } catch {}
    const id = 'cmd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    const cmdFile = path.join(commandsDir, id + '.json')
    const tmp = cmdFile + '.tmp'
    try {
      fs.writeFileSync(tmp, JSON.stringify({ id, createdAt: new Date().toISOString(), action: 'write', items: args.items }), 'utf8')
      fs.renameSync(tmp, cmdFile)
    } catch (err) {
      return textResult(`写入命令队列失败: ${String(err)}`, true)
    }
    const timeout = Math.max(2000, Math.min(60000, Number(args.timeout_ms) || 15000))
    const resultFile = path.join(resultsDir, id + '.json')
    const start = Date.now()
    while (Date.now() - start < timeout) {
      if (fs.existsSync(resultFile)) {
        try {
          const res = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
          try { fs.unlinkSync(resultFile) } catch {}
          res._note = '写入已提交到当前画布（与用户共用同一画布，用户可按 Ctrl+Z 撤销本次写入）。画布导出文件会在静默约 1.5 秒后更新；需要最新内容请再次调用 action:"read"。'
          return textResult(JSON.stringify(res, null, 1), res.ok === false)
        } catch (err) {
          return textResult(`读取写入结果失败: ${String(err)}`, true)
        }
      }
      await new Promise((r) => setTimeout(r, 120))
    }
    try { fs.unlinkSync(cmdFile) } catch {}
    return textResult(`等待离线白板响应超时（${timeout}ms）。命令已撤回；请确认软件窗口正常后重试。`, true)
  }
  const cur = readCurrent()
  if (!cur.ok) return textResult(cur.error, true)
  const data = cur.data
  const change = computeChanges(data)
  if (typeof data.revision !== 'string') data.revision = 'rev-' + change.hash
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
    revision: change.revision,
    changesSinceLastRead: change.changesSinceLastRead,
  }
  let payload
  if (mode === 'summary') {
    payload = {
      format: data.format,
      revision: data.revision,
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
      serverInfo: { name: 'offline-whiteboard', version: '1.1.0' },
      instructions: '离线白板画布读写服务：用户正在使用「离线白板」桌面软件时，用单工具 whiteboard_canvas 读取结构化画布/渲染图或写回便签、文字、图形、箭头与笔迹。写入需先在白板面板底部开启「AI 协作」开关（默认关）。_mcp.revision 与 changesSinceLastRead 反映上次读之后的增删改。数据由软件自动导出到本机 agent 目录，纯本地、不联网。',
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
