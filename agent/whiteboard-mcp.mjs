#!/usr/bin/env node
// 离线白板 MCP server (stdio, 零依赖, 面向 DSH agent)
// 读取 Electron 软件导出的 %APPDATA%/离线白板/agent/current.json 与 current.png
import readline from 'node:readline'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SERVER_VERSION = '1.3.0'
const APP_NAME = '离线白板'
const MAX_PROMPT_ITEMS = 80
const MAX_TEXT_CHARS = 180
const MAX_RESOURCE_JSON_CHARS = 512 * 1024
const MAX_IMAGE_RESOURCE_BYTES = 4 * 1024 * 1024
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
const boardsIndexFile = () => path.join(agentDir, 'boards-index.json')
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
    const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8')
    fs.renameSync(tmp, file)
  } catch {}
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {}
}

// best-effort 文件锁:多个 MCP 进程同时 computeChanges 时串行化 revision 状态读写;
// 重试最多 3 次(每次 40ms),拿不到锁也继续执行,不阻塞死锁
function withRevisionLock(fn) {
  const lock = path.join(agentDir, 'mcp-revision.lock')
  let fd = null
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fd = fs.openSync(lock, 'wx')
      break
    } catch {
      if (attempt < 3) sleepSync(40)
    }
  }
  try {
    return fn()
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
      try { fs.unlinkSync(lock) } catch {}
    }
  }
}

// 返回递增整数 revision 与相对上一次 read 的变更集合(同一份导出重复读不会递增)
function computeChangesUnlocked(data) {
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

function computeChanges(data) {
  return withRevisionLock(() => computeChangesUnlocked(data))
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

// ---------- 只读文本提取 / 大纲 / 上下文裁剪 ----------
function extractText(raw) {
  if (typeof raw === 'string') return raw.trim().replace(/\s*\r?\n\s*/g, ' / ')
  if (raw && typeof raw === 'object') {
    // 兼容富文本 doc 形态
    const parts = []
    const walk = (node) => {
      if (!node || typeof node !== 'object') return
      if (typeof node.text === 'string') parts.push(node.text)
      if (Array.isArray(node.content)) node.content.forEach(walk)
    }
    walk(raw.richText || raw)
    return parts.join(' ').trim().replace(/\s*\r?\n\s*/g, ' / ')
  }
  return ''
}

function cmpStr(a, b) {
  const x = String(a || ''), y = String(b || '')
  return x < y ? -1 : x > y ? 1 : 0
}

// 按 y 行分组(容差 64px)、行内按 x 排序,生成确定性 Markdown 大纲
function buildOutline(data) {
  const shapes = Array.isArray(data.shapes) ? data.shapes : []
  const inkCount = Array.isArray(data.ink) ? data.ink.length : 0
  const items = []
  for (const s of shapes) {
    if (!s || typeof s !== 'object') continue
    const text = extractText(s.text)
    if (!text) continue
    const b = s.bounds || {}
    items.push({
      id: String(s.id || ''),
      type: String(s.type || 'shape'),
      text: text.length > 300 ? text.slice(0, 300) + '…' : text,
      x: Math.round(Number(b.x) || 0),
      y: Math.round(Number(b.y) || 0),
    })
  }
  items.sort((a, b) => a.y - b.y || a.x - b.x || cmpStr(a.id, b.id))
  const rows = []
  const ROW_TOLERANCE = 64
  for (const it of items) {
    let row = rows.length ? rows[rows.length - 1] : null
    if (!row || it.y - row.startY > ROW_TOLERANCE) {
      row = { startY: it.y, items: [] }
      rows.push(row)
    }
    row.items.push(it)
  }
  for (const row of rows) row.items.sort((a, b) => a.x - b.x || cmpStr(a.id, b.id))
  const boardName = data.board?.name || '未命名白板'
  const lines = [`# ${boardName} · 画布大纲`, '']
  if (!items.length) {
    lines.push(
      `当前画布没有带文字的形状（共 ${shapes.length} 个形状、${inkCount} 条手绘笔迹），无法生成文字大纲。`,
      '',
      '建议调用 whiteboard_canvas { action:"read", include_image:true } 用视觉看图，或先给用户内容补上便签/文字标注。',
    )
  } else {
    lines.push(`> 共 ${shapes.length} 个形状、${inkCount} 条手绘笔迹、${items.length} 条带文字内容（按 y 行分组、行内 x 排序）。`, '')
    rows.forEach((row, i) => {
      lines.push(`## 第 ${i + 1} 行（y≈${Math.round(row.startY)}）`)
      for (const it of row.items) {
        lines.push(`- ${it.text}（${it.type} · ${it.id} · ${it.x},${it.y}）`)
      }
      lines.push('')
    })
  }
  return {
    outline: lines.join('\n').trim(),
    shapeCount: shapes.length,
    textCount: items.length,
    inkCount,
    rowCount: rows.length,
  }
}

// prompts 使用的精简画布上下文:只带文字/便签/选中/区域,绝不携带大体积 ink 路径
function buildPromptContext(cur, opts = {}) {
  const focus = String(opts.focus || '').trim().slice(0, 100)
  const rawLimit = Number(opts.maxItems)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(MAX_PROMPT_ITEMS, Math.floor(rawLimit)) : 24
  if (!cur.ok) {
    return { contextAvailable: false, notice: cur.error, focus: focus || null, items: [] }
  }
  const data = cur.data
  const prev = loadRevisionState()
  const shapes = Array.isArray(data.shapes) ? data.shapes : []
  const texts = []
  for (const s of shapes) {
    if (!s || typeof s !== 'object') continue
    const text = extractText(s.text)
    if (!text) continue
    const b = s.bounds || {}
    texts.push({
      id: String(s.id || ''),
      type: String(s.type || 'shape'),
      text: text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) + '…' : text,
      x: Math.round(Number(b.x) || 0),
      y: Math.round(Number(b.y) || 0),
    })
  }
  texts.sort((a, b) => a.y - b.y || a.x - b.x || cmpStr(a.id, b.id))
  const needle = focus.toLowerCase()
  const filtered = needle
    ? texts.filter((t) => (t.text + ' ' + t.type + ' ' + t.id).toLowerCase().includes(needle))
    : texts
  const items = filtered.slice(0, limit)
  return {
    contextAvailable: true,
    source: '本机导出文件（只读，不联网）',
    board: data.board || null,
    revision: typeof data.revision === 'string' ? data.revision : null,
    mcpRevision: prev?.revision || 0,
    dataAgeMs: cur.dataAgeMs,
    exportedAt: data.exportedAt || null,
    totalShapes: shapes.length,
    inkCount: Array.isArray(data.ink) ? data.ink.length : 0,
    textCount: texts.length,
    shownItems: items.length,
    truncatedItems: Math.max(0, filtered.length - items.length),
    selectedShapeIds: Array.isArray(data.selectedShapeIds) ? data.selectedShapeIds.slice(0, 40) : [],
    regionCount: Array.isArray(data.summary?.regions) ? data.summary.regions.length : 0,
    visiblePageBounds: data.viewport?.visiblePageBounds || null,
    focus: needle || null,
    items,
    freshnessHint: cur.dataAgeMs > 30000 ? '数据年龄超过 30s，请先重新读取确认画布最新状态' : null,
  }
}

function mcpMeta(cur, extra = {}) {
  const prev = loadRevisionState()
  return {
    source: cur.file,
    dataAgeMs: cur.dataAgeMs,
    appAgentDir: agentDir,
    revision: prev?.revision || 0,
    note: '只读资源，读取不会推进 _mcp.revision',
    ...extra,
  }
}

function readBoardIndex() {
  const file = boardsIndexFile()
  if (!fs.existsSync(file)) return { ok: false, error: `未找到白板列表文件: ${file}\n请先打开「离线白板」软件并开启「AI 协作」开关。` }
  try {
    const stat = fs.statSync(file)
    return { ok: true, file, data: JSON.parse(fs.readFileSync(file, 'utf8')), dataAgeMs: Date.now() - stat.mtimeMs }
  } catch (err) {
    return { ok: false, error: `读取白板列表失败: ${String(err)}` }
  }
}

const TOOLS = [
  {
    name: 'whiteboard_canvas',
    description: '读取或写入用户在「离线白板」桌面软件里的当前画布（一个工具搞定）。\n\n【读】action 省略/"read"：返回结构化 JSON（白板名、视口、所有形状/便签/文本/图形/图片/箭头的页面坐标包围盒、文字内容、颜色、箭头连线绑定、手绘笔迹简化路径、区域聚类、选中 id）以及可选的画布渲染图（PNG）。mode:"summary" 只取文字摘要；mode:"outline" 只按空间位置（y 行分组、行内 x 排序）生成确定性 Markdown 大纲并返回 {outline, shapeCount, textCount}；include_image:true 同时返回渲染图（视觉模型用）。\n变更感知：顶层 revision 是画布内容指纹（内容与视口变化才变）；_mcp.revision 是相对上次 read 递增的整数版本；_mcp.changesSinceLastRead 给出 {previousRevision, deletedShapeIds, changedShapeIds, addedShapeIds, unchanged?} —— 即用户在上次读之后删了/改了/新增了哪些形状（首次读标记 bootstrap:true）。同一份导出重复读不会递增 revision。\n当用户提到“看我的白板/画布/我画的图/我做的草图/这个界面长什么样”，或要基于白板内容分析、总结、复述时调用。\n\n【写】action:"write" + items 数组，把内容写到用户当前画布（与用户共用同一块画布，用户可随时继续画/编辑/删除，AI 写入可一步 Ctrl+Z 撤销；需先在「左上角三横杠 → 白板与备份…」面板底部开启「AI 协作」开关，默认关闭）。支持的操作 op：\n- "note": 便签 {text, x, y, color? , size?"s"|"m"|"l"|"xl"}\n- "text": 文字 {text, x, y, color?, size?}\n- "shape": 图形 {shape:"rectangle"|"ellipse"|"triangle"|"diamond"|"cloud"|"star"|..., x, y, w, h, text?(标签), color?, fill?:"none"|"semi"|"solid", size?}\n- "arrow": 箭头 {x1,y1,x2,y2, text?(标签), color?} 或 {from:[x,y], to:[x,y]}\n- "stroke": 任意自由笔迹/矢量绘制 {points: [[x,y]|[x,y,pressure]|{x,y,p?}], color?, size?("s"|"m"|"l"|"xl"), strokeScale?(默认1.5)} —— points 为页面坐标，含压力时开启真实压感变粗细；适合高质量手绘/插画/曲线\n- "update": 修改已有形状 {id, x?, y?, text?, color?, size?, w?, h?, fill?, dash?, rotation?, opacity?, allowUserShapes?}；默认只允许修改 AI 自建（meta.dshAgent）的形状，锁定形状一律拒绝；确需修改用户形状时必须先征得用户明确同意并在该项传 allowUserShapes:true；不改变归属标记，不删除\n- "brush_text": 用真实画笔手写书法/文字 {text, x, y, fontSize?(默认260), fontFamily?(默认华文行楷), color?(默认black), size?(默认xl), strokeScale?(默认1.5)} —— 字体骨架化 + 粗细压感 → 多条 freehand draw 笔迹（不是图片）\n- "art_text": 艺术字图片 {text, x, y, fontSize?, fontFamily?, color?} 渲染为透明 PNG 图像插入（一般用 brush_text 更自然）\n- "delete": 删除形状 {ids:[...], allowUserShapes?}；默认只允许删除 AI 自建（meta.dshAgent）的形状，锁定形状一律拒绝；确需删除用户形状时必须先征得用户明确同意并在该项传 allowUserShapes:true\n- "clear_agent": 删除所有之前由 AI 写入的形状（所有 meta.dshAgent 形状，用户自己的笔迹/形状不受影响；谨慎使用）\n写入会绑定入队时的当前白板 id（或显式 boardId），执行时若用户已切到别的白板会拒绝执行并返回 BOARD_MISMATCH。坐标用页面坐标（x 向右、y 向下，单位像素）。用户正在落笔时，写入会等到落笔间隙自动执行，不会打断笔画。想让 AI 给用户的草图加标注、便签、说明、箭头、画图或整理版式时调用。\n【AI 实时共画 action:"live_draw"】开启「AI 协作」后，用 strokes:[{points:[[x,y]...],color?,size?}] 通过本机 127.0.0.1 实时通道流式写出笔迹——用户正在画画时 AI 也能同时落笔，互不等待；AI 实时笔迹不进用户 Ctrl+Z，clear_first:true 只清 AI 实时笔迹。\n【实时一起用画板 action:"companion_start"】当用户说「跟我一起用这个画板」「我们边写边聊」时：①调 companion_start 启动（会提示用户开「AI 协作」则转告用户开一下即可）；②循环调 companion_next 长轮询拿用户手写内容（返回的 text 已帮你识别好，直接据此想回答，不需要你有视觉模型）；③调 companion_reply 传 text 把回答逐字写到画布上（不用传坐标，会自动选在用户附近可见处；回答播放期间可立刻继续调 companion_next 听下一轮，用户一落笔会自动打断你上轮打字）；④用户说「停」或不用了时调 companion_stop 收掉光标和后台桥。全程用这一个工具即可。\n另见 MCP prompts（whiteboard_review / whiteboard_organize / whiteboard_outline / whiteboard_continue）与 resources（whiteboard://current/summary 等），可在 DSH 中作为工作流模板与只读上下文使用。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'write', 'live_draw', 'companion_start', 'companion_next', 'companion_reply', 'companion_stop', 'companion_status'], description: 'read(默认):读取画布; write:队列写入; live_draw:实时流式共画; companion_start/next/reply/stop/status:实时白板手写对话（用户在白板上写字，你直接回，带 AI 光标，用户自己的 Agent 无需视觉模型也能用）。' },
        boardId: { type: 'string', description: '可选（write）：指定目标白板 id。默认取软件当前活跃白板 id；若指定且与当前活跃白板不同，写入会被拒绝（请先切换到目标白板）' },
        mode: { type: 'string', enum: ['full', 'summary', 'outline'], description: 'full(默认):完整结构与笔迹; summary:仅白板名/文字清单/区域聚类/视口/选中; outline:确定性 Markdown 大纲，返回 {outline, shapeCount, textCount}。' },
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
              allowUserShapes: { type: 'boolean', description: '仅 update/delete 用：默认只允许修改/删除 AI 自己创建（meta.dshAgent）的形状；确需改动用户形状时必须先征得用户同意并传 true' },
            },
          },
        },
        timeout_ms: { type: 'number', description: 'write 时等待软件执行的最长时间(默认 15000ms)；companion_next 时长轮询等待毫秒(默认 25000ms，上限 55000ms，安全兼容 MCP 客户端 60s 默认超时)。' },
        strokes: {
          type: 'array',
          description: '仅 action:"live_draw"：实时书写的笔画数组（每条含 points 页面坐标数组，元素 [x,y] 或 [x,y,压感0~1]，可选 color/size/scale）',
          items: {
            type: 'object',
            properties: {
              points: { type: 'array' },
              color: { type: 'string' },
              size: { type: 'string' },
              scale: { type: 'number' },
            },
            required: ['points'],
          },
        },
        pace_ms: { type: 'number', description: '仅 live_draw：每笔书写的目标时长毫秒（默认按点数自动，范围 200~20000）' },
        step_ms: { type: 'number', description: '仅 live_draw：点组推送间隔毫秒（默认 28，范围 8~150）' },
        stroke_gap_ms: { type: 'number', description: '仅 live_draw：顺序书写时两笔之间的间隔毫秒（默认 100）' },
        parallel: { type: 'boolean', description: '仅 live_draw：true 时多笔同时并发落笔，默认 false 一笔接一笔像手写' },
        clear_first: { type: 'boolean', description: '仅 live_draw：开始前先清除之前由 live_draw 画的 AI 笔迹（绝不动用户笔迹）' },
        text: { type: 'string', description: '仅 action:"companion_reply"：要写到白板上的回答文本（会逐字实时打出，光标跟随）' },
        quiet_ms: { type: 'number', description: '仅 companion_next：用户停笔多久算写完一轮（默认 1400ms，范围 350~3000）' },
      },
      additionalProperties: false,
    },
  },
]

// ---------- MCP prompts:中文工作流模板(自动附精简画布上下文) ----------
const PROMPTS = [
  {
    name: 'whiteboard_review',
    title: '白板挑毛病 / 检查',
    description: '帮我检查/挑毛病：读当前画布，指出遗漏、风险、矛盾与下一步。默认只读，批注需先读后写、只新增、不删用户内容。',
    arguments: [
      { name: 'focus', description: '可选：聚焦的主题或关键词（如「登录流程」「UI 布局」）', required: false },
      { name: 'max_items', description: '可选：上下文最多带多少条带文字形状（默认 24，上限 80）', required: false },
    ],
    steps: [
      '1. 先调用 mcp__whiteboard__whiteboard_canvas：{ "action": "read", "mode": "summary" }；纯手绘草图需要理解画面时再调用 { "action": "read", "include_image": true }。核对 _mcp.revision 与 _mcp.changesSinceLastRead，避免基于旧快照点评。',
      '2. 指出：遗漏（缺失环节/要素）、风险（易错/冲突/不可行）、自相矛盾或重复、以及最值得先做的 2~3 个下一步。引用具体文字与大致位置；读不懂的手绘笔迹如实说明，不要编造。',
      '3. 默认只读。仅当用户明确要求写回批注时，一次 action:"write" 批次只新增 note / text / arrow（不 delete、不 clear_agent，不覆盖用户内容），放留白处，并告知位置与 Ctrl+Z 撤销方式。',
      '4. 全部数据在本机，不联网、不上传。',
    ],
    goal: '帮我检查/挑毛病：读当前画布，指出遗漏、风险、矛盾与下一步。',
  },
  {
    name: 'whiteboard_organize',
    title: '把画布整理成结构',
    description: '把便签/文字聚类，给出分组标题、关系和建议的新布局；先读后写、只新增/ update、不删用户内容。',
    arguments: [
      { name: 'focus', description: '可选：只整理含该关键词的便签/文字', required: false },
      { name: 'max_items', description: '可选：上下文最多带多少条带文字形状（默认 24，上限 80）', required: false },
    ],
    steps: [
      '1. 先调用 mcp__whiteboard__whiteboard_canvas：{ "action": "read", "mode": "summary" }（必要时 { "action": "read", "include_image": true, "include_ink": false }），核对 _mcp.revision 与 _mcp.changesSinceLastRead。',
      '2. 把便签/文字按主题聚类，给出每组标题、组内形状 id 与文字、组间关系，以及建议的新布局（页面坐标）；遵守「先读后写、只新增/update、不删用户内容」。',
      '3. 用户同意写回后，一次 action:"write" 批次新增 shape(rectangle, fill:"none") 分组框与 text 组标题，必要时用 update 移动/改色；不 delete、不 clear_agent；写完说明改了什么与 Ctrl+Z 撤销。update/delete 默认只能操作 AI 自建（meta.dshAgent）形状；如确需改用户形状必须先征得用户明确同意并在该项传 allowUserShapes:true。',
      '4. 全部数据在本机，不联网、不上传。',
    ],
    goal: '把便签/文字聚类，给出分组标题、关系和建议的新布局。',
  },
  {
    name: 'whiteboard_outline',
    title: '收尾成大纲',
    description: '按空间/主题把画布整理成 Markdown 大纲 / 待办 / 决策清单；优先使用只读 outline 模式。',
    arguments: [
      { name: 'focus', description: '可选：聚焦的主题或关键词（仅过滤附加上下文，不影响 outline 全量结果）', required: false },
      { name: 'max_items', description: '可选：上下文最多带多少条带文字形状（默认 24，上限 80）', required: false },
    ],
    steps: [
      '1. 先调用 mcp__whiteboard__whiteboard_canvas：{ "action": "read", "mode": "outline" }，得到按 y 行分组、行内 x 排序的确定性 Markdown 大纲（outline / shapeCount / textCount）；必要时补 { "action": "read", "mode": "summary" } 看区域与选中项。',
      '2. 若 textCount 为 0，改用 { "action": "read", "include_image": true } 读图并如实说明手绘内容无法确定性转文字，不要编造。',
      '3. 按空间/主题整理成 Markdown 大纲 + 待办清单（- [ ]）+ 决策清单，保留可追溯的形状 id，标出含糊或冲突处。',
      '4. 仅当用户要求写回画布时，一次 action:"write" 批次在留白处新增 text / note；不删用户内容，并告知 Ctrl+Z 撤销方式。',
    ],
    goal: '按空间/主题把画布收尾成 Markdown 大纲 / 待办 / 决策清单。',
  },
  {
    name: 'whiteboard_continue',
    title: '接着想 / 发散下一步',
    description: '基于当前草稿提出 3 个新方向/待验证问题，建议用少量便签/箭头写回，保持精简、一次批次、可撤销。',
    arguments: [
      { name: 'focus', description: '可选：围绕某个主题继续发散', required: false },
      { name: 'max_items', description: '可选：上下文最多带多少条带文字形状（默认 24，上限 80）', required: false },
    ],
    steps: [
      '1. 先调用 mcp__whiteboard__whiteboard_canvas：{ "action": "read", "mode": "summary" } 或 { "action": "read", "mode": "outline" }，核对 _mcp.revision 与 _mcp.changesSinceLastRead，确认草稿现状。',
      '2. 提出 3 个新方向（各说明依据与预期收益）和 3 个待验证问题，避免与画布已有条目重复。',
      '3. 若用户同意写回，只建议 2~5 项少量便签/箭头（note / arrow），一次 action:"write" 批次放在留白处，不删用户内容；告知位置、Ctrl+Z 撤销与 clear_agent（会清所有 AI 形状，慎用）。',
      '4. 全部数据在本机，不联网、不上传。',
    ],
    goal: '基于当前草稿提出 3 个新方向/待验证问题，并建议少量写回。',
  },
]

function getPrompt(name, args = {}) {
  const spec = PROMPTS.find((p) => p.name === name)
  if (!spec) return null
  const cur = readCurrent()
  const ctx = buildPromptContext(cur, args)
  const focusLine = ctx.focus ? `\n本次聚焦：${ctx.focus}\n` : '\n'
  const contextNote = ctx.contextAvailable
    ? `【当前画布上下文（本机只读摘要，已裁剪，未改动）】\n${JSON.stringify(ctx)}`
    : `【当前画布上下文暂不可用】\n${ctx.notice}\n请提醒用户打开「离线白板」软件并开启「AI 协作」开关（默认关闭），然后先调用 whiteboard_canvas 读取画布。`
  const text = [
    `工作流：${spec.title}（${spec.name}）`,
    `目标：${spec.goal}`,
    focusLine.trimEnd(),
    '执行步骤（保持精简、一次批次写回、可撤销、不删除用户内容）：',
    '权限提醒：update/delete 默认只能操作 AI 自建（meta.dshAgent）形状；如确需改用户形状必须先征得用户明确同意并在该项传 allowUserShapes:true。',
    ...spec.steps,
    '',
    contextNote,
  ].join('\n')
  return {
    description: spec.description,
    messages: [{ role: 'user', content: { type: 'text', text } }],
  }
}

// ---------- MCP resources ----------
const RESOURCES = [
  { uri: 'whiteboard://current/summary', name: '当前画布摘要', description: '当前活跃白板的精简摘要（白板名、文字清单、区域、视口、选中 id 与 _mcp 数据年龄）；不携带大体积笔迹路径。', mimeType: 'application/json' },
  { uri: 'whiteboard://current/json', name: '当前画布结构化 JSON', description: '当前活跃白板的完整结构化导出（过大时裁剪笔迹采样点并标注 trimmed）；带 _mcp 数据年龄。', mimeType: 'application/json' },
  { uri: 'whiteboard://current/image', name: '当前画布 PNG 渲染图', description: '当前活跃白板的 PNG 渲染图（≤4MB，base64 blob；附 _mcp 数据年龄文本）。', mimeType: 'image/png' },
  { uri: 'whiteboard://boards/index', name: '白板列表', description: '本机白板索引 boards-index.json（id 与名称），带 _mcp 数据年龄。', mimeType: 'application/json' },
]
const RESOURCE_TEMPLATES = [
  { uriTemplate: 'whiteboard://board/{id}', name: '指定白板副本 JSON', description: '读取 boards/<id>.json 只读副本（id 来自白板列表；写回仅作用于当前活跃白板）。', mimeType: 'application/json' },
]

function listResources() {
  const resources = [...RESOURCES]
  const idx = readBoardIndex()
  if (idx.ok && Array.isArray(idx.data?.boards)) {
    for (const b of idx.data.boards) {
      if (!b || !/^[A-Za-z0-9_-]{1,80}$/.test(String(b.id || ''))) continue
      resources.push({
        uri: `whiteboard://board/${b.id}`,
        name: `白板副本：${b.name || b.id}`,
        description: `只读副本 boards/${b.id}.json（来自白板列表）；若需在白板上写回，请先在软件中切换到该白板。`,
        mimeType: 'application/json',
      })
    }
  }
  return resources
}

// 返回 { ok, contents } 或 { ok:false, code, error }
function readResource(uri) {
  try {
    if (uri === 'whiteboard://current/summary' || uri === 'whiteboard://current/json') {
      const cur = readCurrent()
      if (!cur.ok) return { ok: false, code: -32002, error: cur.error }
      const data = cur.data
      const meta = mcpMeta(cur)
      if (uri.endsWith('/summary')) {
        const texts = Array.isArray(data.summary?.texts) ? data.summary.texts : []
        const summary = data.summary ? { ...data.summary } : { totalShapes: Array.isArray(data.shapes) ? data.shapes.length : 0 }
        if (texts.length > 60) {
          summary.texts = texts.slice(0, 60)
          summary.truncatedTexts = texts.length - 60
        }
        const payload = {
          format: data.format,
          revision: data.revision || null,
          exportedAt: data.exportedAt,
          board: data.board,
          viewport: data.viewport,
          selectedShapeIds: data.selectedShapeIds,
          summary,
          artifacts: data.artifacts,
          _mcp: meta,
        }
        return { ok: true, contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 1) }] }
      }
      const payload = { ...data, _mcp: meta }
      let text = JSON.stringify(payload, null, 1)
      if (text.length > MAX_RESOURCE_JSON_CHARS) {
        payload.ink = Array.isArray(payload.ink) ? payload.ink.map((s) => ({ ...s, sampledPoints: undefined })) : []
        text = JSON.stringify(payload, null, 1)
      }
      if (text.length > MAX_RESOURCE_JSON_CHARS) {
        payload.shapes = Array.isArray(payload.shapes) ? payload.shapes.slice(0, 600) : []
        payload.ink = Array.isArray(payload.ink) ? payload.ink.slice(0, 200) : []
        payload.connections = Array.isArray(payload.connections) ? payload.connections.slice(0, 600) : []
        payload._mcp = mcpMeta(cur, { trimmed: true, note: '资源体积过大，已裁剪笔迹路径与部分数组；完整内容请用 whiteboard_canvas 读取' })
        text = JSON.stringify(payload, null, 1)
      }
      return { ok: true, contents: [{ uri, mimeType: 'application/json', text }] }
    }
    if (uri === 'whiteboard://current/image') {
      const cur = readCurrent()
      if (!cur.ok) return { ok: false, code: -32002, error: cur.error }
      if (!cur.imagePath) {
        return { ok: false, code: -32002, error: `当前画布还没有 PNG 渲染图（可能画布为空或尚未导出完成）。请先打开「离线白板」并开启「AI 协作」等待约 2 秒。数据文件: ${cur.file}` }
      }
      let buf
      try { buf = fs.readFileSync(cur.imagePath) } catch (err) { return { ok: false, code: -32000, error: `读取 PNG 渲染图失败: ${String(err)}` } }
      if (buf.length > MAX_IMAGE_RESOURCE_BYTES) {
        return { ok: false, code: -32000, error: `PNG 渲染图过大（${buf.length} 字节 > ${MAX_IMAGE_RESOURCE_BYTES}），已跳过以节省上下文；请用 whiteboard_canvas 的 include_image 或直接读取本地路径 ${cur.imagePath}` }
      }
      return {
        ok: true,
        contents: [
          { uri, mimeType: 'image/png', blob: buf.toString('base64') },
          { uri, mimeType: 'application/json', text: JSON.stringify(mcpMeta(cur, { imagePath: cur.imagePath, bytes: buf.length }), null, 1) },
        ],
      }
    }
    if (uri === 'whiteboard://boards/index') {
      const idx = readBoardIndex()
      if (!idx.ok) return { ok: false, code: -32002, error: idx.error }
      const payload = {
        ...idx.data,
        _mcp: {
          source: idx.file,
          dataAgeMs: idx.dataAgeMs,
          appAgentDir: agentDir,
          revision: loadRevisionState()?.revision || 0,
          note: '只读资源，读取不会推进 _mcp.revision',
        },
      }
      return { ok: true, contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 1) }] }
    }
    if (uri.startsWith('whiteboard://board/')) {
      let id
      try { id = decodeURIComponent(uri.slice('whiteboard://board/'.length)) } catch { id = '' }
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
        return { ok: false, code: -32002, error: `非法的白板 id: ${id}（只允许字母、数字、_、-）` }
      }
      const file = path.join(agentDir, 'boards', id + '.json')
      if (!fs.existsSync(file)) {
        return { ok: false, code: -32002, error: `未找到白板副本: ${file}\n请先打开「离线白板」软件并开启「AI 协作」等待导出。` }
      }
      try {
        const stat = fs.statSync(file)
        const data = JSON.parse(fs.readFileSync(file, 'utf8'))
        const payload = {
          ...data,
          _mcp: {
            source: file,
            dataAgeMs: Date.now() - stat.mtimeMs,
            appAgentDir: agentDir,
            revision: loadRevisionState()?.revision || 0,
            note: '只读副本，读取不会推进 _mcp.revision；写回仅作用于当前活跃白板',
          },
        }
        return { ok: true, contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(payload, null, 1) }] }
      } catch (err) {
        return { ok: false, code: -32000, error: `读取白板副本失败: ${String(err)}` }
      }
    }
    return { ok: false, code: -32002, error: `未知资源 URI: ${uri}` }
  } catch (err) {
    return { ok: false, code: -32000, error: `读取资源失败: ${String(err)}` }
  }
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

const MAX_WRITE_ITEM_TEXT = 10000
// MCP 侧入队前输入尺寸校验:超限直接返回错误,不发请求
function validateWriteItems(items) {
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (!it || typeof it !== 'object' || Array.isArray(it)) return `参数错误：items[${i}] 不是对象`
    if (typeof it.text === 'string' && it.text.length > MAX_WRITE_ITEM_TEXT) {
      return `参数错误：items[${i}] text 过长（最多 ${MAX_WRITE_ITEM_TEXT} 字符）`
    }
    if (typeof it.label === 'string' && it.label.length > MAX_WRITE_ITEM_TEXT) {
      return `参数错误：items[${i}] label 过长（最多 ${MAX_WRITE_ITEM_TEXT} 字符）`
    }
    if (typeof it.fontFamily === 'string' && it.fontFamily.length > 120) {
      return `参数错误：items[${i}] fontFamily 过长（最多 120 字符）`
    }
    for (const k of ['w', 'h']) {
      const raw = it[k]
      if (raw === undefined || raw === null || raw === '') continue
      const v = Number(raw)
      if (!Number.isFinite(v) || v < 1 || v > 20000) return `参数错误：items[${i}] ${k} 超出范围（1~20000）`
    }
    if (it.fontSize !== undefined && it.fontSize !== null && it.fontSize !== '') {
      const v = Number(it.fontSize)
      if (!Number.isFinite(v) || v < 12 || v > 600) return `参数错误：items[${i}] fontSize 超出范围（12~600）`
    }
    if (Array.isArray(it.ids) && it.ids.length > 200) return `参数错误：items[${i}] ids 过多（最多 200 个）`
    if (Array.isArray(it.points) && it.points.length > 5000) return `参数错误：items[${i}] points 过多（最多 5000）`
  }
  return null
}

// ---------- AI 实时流式共画（loopback HTTP 直达渲染层） ----------
function readAiLiveEndpoint() {
  try {
    const f = path.join(agentDir, 'ai-live-endpoint.json')
    const o = JSON.parse(fs.readFileSync(f, 'utf8'))
    if (o && Number.isInteger(o.port) && o.port > 0 && typeof o.token === 'string' && o.token.length >= 16) return o
  } catch {}
  return null
}

async function aiLiveRequest(ep, isPing, bodyObj) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 6000)
  try {
    const res = await fetch(`http://127.0.0.1:${ep.port}/ai-live${isPing ? '/ping' : ''}`, {
      method: isPing ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-ai-token': ep.token },
      ...(bodyObj ? { body: JSON.stringify(bodyObj) } : {}),
      signal: ctrl.signal,
    })
    const j = await res.json().catch(() => null)
    return { status: res.status, body: j }
  } finally {
    clearTimeout(timer)
  }
}

function normalizeLivePoint(pt) {
  if (Array.isArray(pt)) {
    const x = Number(pt[0]), y = Number(pt[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    const p = pt.length > 2 && Number.isFinite(Number(pt[2])) ? Math.max(0.05, Math.min(1, Number(pt[2]))) : undefined
    return p !== undefined ? [x, y, p] : [x, y]
  }
  if (pt && typeof pt === 'object') {
    const x = Number(pt.x), y = Number(pt.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    const rawP = pt.p ?? pt.z
    return Number.isFinite(Number(rawP)) ? [x, y, Math.max(0.05, Math.min(1, Number(rawP)))] : [x, y]
  }
  return null
}

async function callLiveDraw(args) {
  const ep = readAiLiveEndpoint()
  if (!ep) {
    return textResult('AI 实时共画通道未开启（未找到本机实时端口文件）：请先打开「离线白板」，在左上角三横杠 →「白板与备份…」面板底部把「AI 协作」切到「开」，然后再试。AI 协作关闭时本通道不开放。', true)
  }
  try {
    const ping = await aiLiveRequest(ep, true)
    if (!ping || ping.status !== 200 || !ping.body?.ok) {
      return textResult('AI 实时共画端口未响应（软件可能已退出或刚关闭 AI 协作），请确认软件正在运行且「AI 协作」为「开」后重试。', true)
    }
  } catch {
    return textResult('AI 实时共画通道连接失败，请确认软件正在运行且「AI 协作」为「开」。', true)
  }

  if (!Array.isArray(args.strokes) || args.strokes.length === 0) {
    return textResult('action:"live_draw" 需要非空 strokes 数组（每项 { points: [[x,y] 或 [x,y,p], ...], color?, size?, scale? }）。', true)
  }
  if (args.strokes.length > 40) return textResult('单次 live_draw 最多 40 笔（避免一次调用过长），请分批调用。', true)

  const strokes = []
  for (let i = 0; i < args.strokes.length; i++) {
    const s = args.strokes[i]
    if (!s || !Array.isArray(s.points) || s.points.length < 2) {
      return textResult(`strokes[${i}] 需要至少 2 个点的 points 数组`, true)
    }
    if (s.points.length > 5000) return textResult(`strokes[${i}] 点数过多（最多 5000）`, true)
    const pts = []
    for (const p of s.points) {
      const np = normalizeLivePoint(p)
      if (!np) return textResult(`strokes[${i}].points 含非法坐标点（需有限数字）`, true)
      pts.push(np)
    }
    strokes.push({
      points: pts,
      ...(s.color ? { color: String(s.color).slice(0, 24) } : {}),
      ...(s.size ? { size: String(s.size).slice(0, 8) } : {}),
      ...(s.scale != null ? { scale: Math.max(0.25, Math.min(6, Number(s.scale) || 1)) } : {}),
    })
  }

  const basePaceMs = Number(args.pace_ms)
  const baseStepMs = Number(args.step_ms)
  const stepMs = Number.isFinite(baseStepMs) ? Math.max(8, Math.min(150, baseStepMs)) : 28
  const gapMs = Number.isFinite(Number(args.stroke_gap_ms)) ? Math.max(0, Math.min(3000, Number(args.stroke_gap_ms))) : 100
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  try {
    if (args.clear_first === true) {
      await aiLiveRequest(ep, false, { events: [{ type: 'clear_ai_live' }] })
      await sleep(80)
    }

    let totalPoints = 0
    const runStroke = async (st, idx) => {
      const strokeId = `mcp-${Date.now().toString(36)}-${idx}-${Math.random().toString(36).slice(2, 6)}`
      const n = st.points.length
      const defaultPace = Math.max(250, Math.min(6000, n * 15))
      const paceMs = Number.isFinite(basePaceMs) ? Math.max(200, Math.min(20000, basePaceMs)) : defaultPace
      const batches = Math.max(1, Math.min(200, Math.round(paceMs / stepMs)))
      const perBatch = Math.max(1, Math.ceil((n - 1) / batches))
      const delayPerBatch = (n - 1) / perBatch >= 1 ? paceMs / Math.ceil((n - 1) / perBatch) : paceMs

      const first = await aiLiveRequest(ep, false, {
        events: [{ type: 'begin', strokeId, pts: [st.points[0]], color: st.color, size: st.size, scale: st.scale }],
      })
      if (first.status !== 200 || !first.body?.ok) throw new Error('实时通道拒绝了开始事件（可能 AI 协作刚被关闭）')

      for (let start = 1; start < n; start += perBatch) {
        const chunk = st.points.slice(start, start + perBatch)
        await aiLiveRequest(ep, false, { events: [{ type: 'points', strokeId, pts: chunk }] })
        if (start + perBatch < n) await sleep(delayPerBatch)
      }
      await aiLiveRequest(ep, false, { events: [{ type: 'end', strokeId }] })
      totalPoints += n
    }

    if (args.parallel === true) {
      await Promise.all(strokes.map((st, idx) => runStroke(st, idx)))
    } else {
      for (let i = 0; i < strokes.length; i++) {
        await runStroke(strokes[i], i)
        if (i < strokes.length - 1 && gapMs > 0) await sleep(gapMs)
      }
    }

    return textResult(JSON.stringify({
      ok: true,
      action: 'live_draw',
      strokesDrawn: strokes.length,
      totalPoints,
      note: '已通过本机实时通道与用户并发落笔完成（AI 笔迹不进入用户 Ctrl+Z，带 meta.dshAgent 标记；clear_first:true 可只清除 AI 实时笔迹不动用户笔迹）。',
    }, null, 2))
  } catch (err) {
    return textResult('实时共画过程中断：' + String(err?.message || err) + '（已写入的笔迹已保留在画布上，可重试剩余部分）。', true)
  }
}

// ---------- 实时白板手写对话（companion_*）：把桥守护进程封装成标准 MCP 动作，任何 Agent 开箱即用 ----------
const MCP_SELF_DIR = path.dirname(fileURLToPath(import.meta.url))

function findCompanionDaemonScript() {
  const candidates = [
    process.env.WB_COMPANION_SCRIPT || '',
    path.join(MCP_SELF_DIR, '..', 'scripts', 'ai-companion-daemon.mjs'),
    path.join(MCP_SELF_DIR, '..', '..', '..', 'scripts', 'ai-companion-daemon.mjs'),
  ].filter(Boolean)
  for (const p of candidates) { if (fs.existsSync(p)) return path.resolve(p) }
  return ''
}

async function bridgeHttp(method, endpoint, bodyObj, timeoutMs = 10000) {
  const infoFile = path.join(agentDir, 'ai-companion-bridge.json')
  let info = null
  try { info = JSON.parse(fs.readFileSync(infoFile, 'utf8')) } catch {}
  if (!info || !info.port || !info.token) throw new Error('bridge-not-running')
  const sep = endpoint.includes('?') ? '&' : '?'
  const res = await fetch(`http://127.0.0.1:${info.port}${endpoint}${sep}t=${encodeURIComponent(info.token)}`, {
    method,
    headers: bodyObj !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const j = await res.json().catch(() => ({}))
  return { status: res.status, body: j }
}

function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function getHealthyBridgeForThisInstance() {
  try {
    const { body } = await bridgeHttp('GET', '/health', undefined, 1800)
    if (!body || !body.ok) return null
    const expectedEp = path.resolve(agentDir, 'ai-live-endpoint.json')
    if (body.appEndpointFile && path.resolve(String(body.appEndpointFile)) !== expectedEp) return null
    if (!body.appEndpointFile) return null // 旧版本桥不支持自检归属，重启为新版本
    return body
  } catch { return null }
}

async function callCompanion(args) {
  const action = String(args.action || '')
  const infoFile = path.join(agentDir, 'ai-companion-bridge.json')
  const epFile = path.join(agentDir, 'ai-live-endpoint.json')

  const doRegister = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { body } = await bridgeHttp('POST', '/register', {}, 8000)
        if (body && body.ok) return true
      } catch {}
      if (attempt === 0) await sleepMs(600)
    }
    return false
  }

  const startBridge = async () => {
    const ep = readAiLiveEndpoint()
    if (!ep) {
      return { errorJson: { ok: false, needUserToggle: true, message: '实时一起用画板需要「AI 协作」开启：请告诉用户在白板左上角三横杠 →「白板与备份…」底部把「AI 协作」切到「开」，切好后你再调用一次 companion_start 就行。' } }
    }
    try { await aiLiveRequest(ep, true) } catch {
      return { errorJson: { ok: false, needUserToggle: true, message: '离线白板实时端口暂时没响应（软件可能刚退出或刚关了「AI 协作」）。请确认软件正在运行且「AI 协作」为「开」，然后重试 companion_start。' } }
    }

    let health = await getHealthyBridgeForThisInstance()
    if (health) {
      if (await doRegister()) return { health }
      // 复用桥 register 失败时停掉旧桥走全新拉起
      try { await bridgeHttp('POST', '/stop', {}, 1500) } catch {}
      await sleepMs(300)
    }

    // 有残留旧桥信息文件时先温和通知其停止，避免两个守护进程抢同一块画布
    if (fs.existsSync(infoFile)) {
      try { await bridgeHttp('POST', '/stop', {}, 1500) } catch {}
      await sleepMs(300)
    }

    const script = findCompanionDaemonScript()
    if (!script) return { errorJson: { ok: false, message: '未找到实时桥组件 scripts/ai-companion-daemon.mjs（软件安装不完整或版本过旧）' } }
    const child = spawn(process.execPath, [script, '--app-endpoint', epFile, '--info-file', infoFile], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: path.dirname(script),
    })
    child.unref()

    const t0 = Date.now()
    health = null
    while (Date.now() - t0 < 15000) {
      await sleepMs(250)
      health = await getHealthyBridgeForThisInstance()
      if (health) break
    }
    if (!health) return { errorJson: { ok: false, message: '实时桥守护进程启动超时，请确认「AI 协作」仍为开启状态后重试。' } }
    if (!(await doRegister())) {
      return { errorJson: { ok: false, registerFailed: true, message: '桥已启动，但 AI 光标/实时通道注册未成功（白板实时端口可能瞬断），请重试一次 companion_start。' } }
    }
    return { health }
  }

  if (action === 'companion_start') {
    const r = await startBridge()
    if (r.errorJson) return textResult(JSON.stringify(r.errorJson))
    const h = r.health || {}
    return textResult(JSON.stringify({
      ok: true,
      active: true,
      perception: {
        fastLocalVision: !!h.visionConfigured,
        localOcr: !!h.ocrReady,
        note: '文字识别在桥内自动完成（有可用视觉接口走亚秒级视觉识别，否则走本地 OCR + 直接文本框读取）；你的 Agent 本身不需要有视觉模型。',
      },
      workflow: '按以下循环与用户实时聊天：1) 调 whiteboard_canvas({ action: "companion_next", timeout_ms: 25000 }) 拿用户刚写的话（返回的 text 就是识别好的内容）；若返回 timeout:true 立即再次调用 companion_next 继续听（25s 一轮兼容 MCP 客户端 60s 默认超时，两次调用之间不要做耗时思考或长任务，也不要把 timeout_ms 调到 55000 以上）；2) 根据 text 现场组织 2~4 句自然简短的中文回答，调 whiteboard_canvas({ action: "companion_reply", text: "你的回答" })（无需坐标，自动放到用户附近的可见位置；也可选传 strokes 画简单示意/圈选）；3) companion_reply 返回后【立即】再次调 companion_next 等下一轮（回答还在逐字打的同时你就可以开始等用户了；用户一落笔会自动打断你上轮打字）。用户说「停」或不想玩了就调 action:"companion_stop"。注意同一时间只保留一个 companion_next，不要并发开多个。',
    }))
  }

  if (action === 'companion_status') {
    const h = await getHealthyBridgeForThisInstance()
    return textResult(JSON.stringify({ ok: true, active: !!h, bridge: h ? { turnSeq: h.turnSeq, pendingCount: h.pendingCount, replyPhase: h.replyPhase, visionConfigured: h.visionConfigured } : null }))
  }

  if (action === 'companion_stop') {
    try {
      await bridgeHttp('POST', '/stop', {}, 4000)
      await sleepMs(300)
    } catch {}
    try { if (fs.existsSync(infoFile)) fs.unlinkSync(infoFile) } catch {}
    // 双保险：直接给渲染层发关闭光标指令（即使桥已退出但光标残留时也能立刻清掉）
    try {
      const ep = readAiLiveEndpoint()
      if (ep) await aiLiveRequest(ep, false, { events: [{ type: 'companion_config', active: false }] })
    } catch {}
    return textResult(JSON.stringify({ ok: true, stopped: true, message: '已结束实时白板对话，AI 光标已隐藏，后台桥与临时文件已清理。' }))
  }

  if (action === 'companion_next') {
    const timeoutMs = Math.max(1000, Math.min(55000, Number(args.timeout_ms) || 25000))
    const quietMs = Math.max(350, Math.min(3000, Number(args.quiet_ms) || 1400))
    let h = await getHealthyBridgeForThisInstance()
    if (!h) {
      const sr = await startBridge()
      if (sr.errorJson) return textResult(JSON.stringify(sr.errorJson))
    }
    try {
      const { status, body: j } = await bridgeHttp('GET', `/next-turn?timeoutMs=${timeoutMs}&quietMs=${quietMs}`, undefined, timeoutMs + 8000)
      if (!j || !j.ok) return textResult(JSON.stringify({ ok: false, status, error: j?.error || 'next-turn failed', message: j?.message || '' }))
      const text = String(j.text || '').trim()
      const payload = {
        ok: true,
        timeout: !!j.timeout,
        turnSeq: j.turnSeq || 0,
        text,
        kind: text.startsWith('[画：') ? 'drawing' : 'text',
        bounds: j.bounds || null,
        viewportBounds: j.viewportBounds || null,
        ...(text ? {} : { imagePaths: Array.isArray(j.imagePaths) ? j.imagePaths : [] }),
      }
      return textResult(JSON.stringify(payload))
    } catch (e) {
      return textResult(JSON.stringify({ ok: false, timeout: false, error: String(e?.message || e).slice(0, 200), hint: '如桥异常退出，可直接再次调用 companion_next 或 companion_start 自动拉起。' }))
    }
  }

  if (action === 'companion_reply') {
    const text = typeof args.text === 'string' ? args.text : ''
    const strokes = Array.isArray(args.strokes) ? args.strokes : []
    if (!text.trim() && !strokes.length) return textResult(JSON.stringify({ ok: false, message: 'companion_reply 需要非空 text 或 strokes 数组' }))
    const h = await getHealthyBridgeForThisInstance()
    if (!h) return textResult(JSON.stringify({ ok: false, notActive: true, message: '实时对话尚未启动，请先调 action:"companion_start"。' }))
    const body = {
      ...(text.trim() ? { text } : {}),
      ...(strokes.length ? { strokes: strokes.slice(0, 20).map((s) => ({ pts: s.points || s.pts || [], ...(s.color ? { color: s.color } : {}), ...(s.size ? { size: s.size } : {}), ...(s.stepDelay ? { stepDelay: s.stepDelay } : {}) })) } : {}),
      ...(args.x !== undefined ? { x: Number(args.x) } : {}),
      ...(args.y !== undefined ? { y: Number(args.y) } : {}),
      ...(args.color ? { color: String(args.color) } : {}),
    }
    try {
      const { body: j } = await bridgeHttp('POST', '/reply', body, 15000)
      return textResult(JSON.stringify({ ok: !!j.ok, reqId: j.reqId || null, phase: j.phase || 'writing' }))
    } catch (e) {
      return textResult(JSON.stringify({ ok: false, error: String(e?.message || e).slice(0, 160) }))
    }
  }

  return textResult(JSON.stringify({ ok: false, message: '未知 companion 动作: ' + action }))
}

async function callTool(name, args = {}) {
  if (name !== 'whiteboard_canvas') return textResult(`未知工具: ${name}`, true)
  if (args.action === 'live_draw') return await callLiveDraw(args)
  if (String(args.action || '').startsWith('companion_')) return await callCompanion(args)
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
      return textResult(`无法写入：离线白板软件未运行，或「AI 协作」开关未开启（心跳年龄 ${Number.isFinite(hbAge) ? Math.round(hbAge / 1000) + 's' : '无'}）。请先打开「离线白板」软件，在「左上角三横杠 → 白板与备份…」面板底部把「AI 协作」切到「开」后重试。`, true)
    }
    const validationError = validateWriteItems(args.items)
    if (validationError) return textResult(validationError, true)
    // 绑定目标白板:显式 boardId 优先,否则取软件当前活跃白板 id(未导出过 current.json 时为空)
    const curForBoard = readCurrent()
    const activeBoardId = curForBoard.ok ? String(curForBoard.data?.board?.id || '') : ''
    let targetBoardId = activeBoardId
    if (args.boardId !== undefined && args.boardId !== null && args.boardId !== '') {
      if (typeof args.boardId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(args.boardId)) {
        return textResult('参数错误：boardId 不合法（只允许字母、数字、_、-，长度 1~64）', true)
      }
      targetBoardId = args.boardId
    }
    if (!targetBoardId) {
      return textResult('无法确定目标白板：请先打开软件开启 AI 协作等待导出后再写，或显式指定 boardId', true)
    }
    const commandsDir = path.join(agentDir, 'commands')
    const resultsDir = path.join(agentDir, 'results')
    const cancelledDir = path.join(agentDir, 'cancelled')
    try {
      fs.mkdirSync(commandsDir, { recursive: true })
      fs.mkdirSync(resultsDir, { recursive: true })
      fs.mkdirSync(cancelledDir, { recursive: true })
    } catch {}
    const id = 'cmd-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    const cmdFile = path.join(commandsDir, id + '.json')
    const tmp = cmdFile + '.' + process.pid + '.tmp'
    try {
      fs.writeFileSync(tmp, JSON.stringify({ id, createdAt: new Date().toISOString(), boardId: targetBoardId, action: 'write', items: args.items }), 'utf8')
      fs.renameSync(tmp, cmdFile)
    } catch (err) {
      try { fs.unlinkSync(tmp) } catch {}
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
    // 超时:先发送撤回标记(已认领但尚未开始的命令在执行前会检查 cancelled/<id> 并放弃),再尝试撤回仍在队列中的命令
    try {
      fs.mkdirSync(cancelledDir, { recursive: true })
      const markerFile = path.join(cancelledDir, id)
      const markerTmp = markerFile + '.' + process.pid + '.tmp'
      fs.writeFileSync(markerTmp, new Date().toISOString(), 'utf8')
      fs.renameSync(markerTmp, markerFile)
    } catch {}
    try { fs.unlinkSync(cmdFile) } catch {}
    return textResult(`等待离线白板响应超时（${timeout}ms）。已发送撤回标记并撤回队列命令；若命令已恰好在执行中，软件内写入支持一步 Ctrl+Z 撤销。请确认窗口状态后重试。`, true)
  }
  const cur = readCurrent()
  if (!cur.ok) return textResult(cur.error, true)
  const data = cur.data
  const change = computeChanges(data)
  if (typeof data.revision !== 'string') data.revision = 'rev-' + change.hash
  const mode = args.mode === 'summary' ? 'summary' : args.mode === 'outline' ? 'outline' : 'full'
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
  if (mode === 'outline') {
    const o = buildOutline(data)
    payload = {
      format: 'whiteboard-outline-v1',
      board: data.board,
      revision: data.revision,
      exportedAt: data.exportedAt,
      selectedShapeIds: data.selectedShapeIds,
      outline: o.outline,
      shapeCount: o.shapeCount,
      textCount: o.textCount,
      inkCount: o.inkCount,
      rowCount: o.rowCount,
      _mcp: data._mcp,
    }
  } else if (mode === 'summary') {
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
      capabilities: { tools: {}, prompts: {}, resources: {} },
      serverInfo: { name: 'offline-whiteboard', version: SERVER_VERSION },
      instructions: '离线白板画布读写服务：用户正在使用「离线白板」桌面软件时，用单工具 whiteboard_canvas 读取结构化画布/渲染图/Markdown 大纲(mode:"outline")或写回便签、文字、图形、箭头与笔迹；另提供 4 个中文工作流 prompts（whiteboard_review / whiteboard_organize / whiteboard_outline / whiteboard_continue，自动附精简画布上下文）与只读 resources（whiteboard://current/summary、whiteboard://current/json、whiteboard://current/image、whiteboard://boards/index、whiteboard://board/{id}）。写入需先在「左上角三横杠 → 白板与备份…」面板底部开启「AI 协作」开关（默认关）；写入会绑定目标白板 id，切换白板后旧命令会被拒绝（BOARD_MISMATCH）。_mcp.revision 与 changesSinceLastRead 反映上次读之后的增删改。数据由软件自动导出到本机 agent 目录，纯本地、不联网。',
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
  if (msg.method === 'prompts/list') { reply(msg.id, { prompts: PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args })) }); return }
  if (msg.method === 'prompts/get') {
    const name = msg.params?.name
    const prompt = typeof name === 'string' ? getPrompt(name, msg.params?.arguments || {}) : null
    if (!prompt) { replyError(msg.id, -32602, `Unknown prompt: ${name}`); return }
    reply(msg.id, prompt)
    return
  }
  if (msg.method === 'resources/list') { reply(msg.id, { resources: listResources() }); return }
  if (msg.method === 'resources/templates/list') { reply(msg.id, { resourceTemplates: RESOURCE_TEMPLATES }); return }
  if (msg.method === 'resources/read') {
    const uri = msg.params?.uri
    const res = typeof uri === 'string' ? readResource(uri) : { ok: false, code: -32602, error: `Invalid resource URI: ${uri}` }
    if (!res.ok) { replyError(msg.id, res.code || -32002, res.error); return }
    reply(msg.id, { contents: res.contents })
    return
  }
  replyError(msg.id, -32601, `Method not found: ${msg.method}`)
})
rl.on('close', () => process.exit(0))
