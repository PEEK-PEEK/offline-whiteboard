// 白板文件解析器（纯函数 CommonJS 模块，供 Electron main.js 与 Node 测试共用）
// 支持 4 类输入：
//  1) 本软件单块备份 JSON：{ format: 'dsh-whiteboard-backup-v1', boardName, snapshot: { store, schema }, pageId }
//  2) tldraw 纯快照：{ store: { [id]: rec }, schema }
//  3) tldraw .tldr 文件：{ records: [...], schema }（也可能带 { tldrawFileFormatVersion, records, schema }）
//  4) 多块合并迁移包：{ format: 'dsh-whiteboard-multi-export-v1', items: [{ name, snapshot|records, pageId }] }
'use strict'
const path = require('path')

function recordsToStore(records) {
  const store = {}
  for (const r of records) {
    if (r && typeof r === 'object' && typeof r.id === 'string') store[r.id] = r
  }
  return store
}

function normalizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.snapshot && typeof raw.snapshot === 'object') {
    const inner = normalizeSnapshot(raw.snapshot)
    if (inner) return inner
  }
  if (raw.store && typeof raw.store === 'object' && !Array.isArray(raw.store)) {
    const store = {}
    for (const [k, v] of Object.entries(raw.store)) if (v && typeof v === 'object') store[k] = v
    if (!Object.keys(store).length) return null
    return { store, schema: raw.schema || undefined }
  }
  if (Array.isArray(raw.records) && raw.records.length) {
    const store = recordsToStore(raw.records)
    if (!Object.keys(store).length) return null
    return { store, schema: raw.schema || undefined }
  }
  return null
}

function baseNameNoExt(fileName) {
  const b = path.basename(String(fileName || '导入的白板'))
  return b.replace(/\.(json|tldr)$/i, '') || '导入的白板'
}

function dedupeName(name, used) {
  const base = String(name || '导入的白板').trim() || '导入的白板'
  if (!used.has(base)) { used.add(base); return base }
  for (let i = 2; i < 1000; i++) {
    const cand = `${base}（${i}）`
    if (!used.has(cand)) { used.add(cand); return cand }
  }
  const fallback = `${base}-${Date.now()}`
  used.add(fallback)
  return fallback
}

/**
 * 解析单个文件内容字符串，返回 items 数组（{ name, snapshot, pageId }）
 * 解析失败抛出 Error（由调用方汇总 errors，不阻塞其它文件）。
 */
function parseWhiteboardJsonText(text, fileName) {
  const data = JSON.parse(String(text || ''))
  if (!data || typeof data !== 'object') throw new Error('不是有效的白板 JSON 对象')

  // 多块迁移包（含浏览器迁移辅助页导出的包）
  if (data.format === 'dsh-whiteboard-multi-export-v1' || Array.isArray(data.items)) {
    if (!Array.isArray(data.items) || !data.items.length) throw new Error('迁移包内 items 为空')
    const out = []
    data.items.forEach((it, idx) => {
      const snap = normalizeSnapshot(it?.snapshot || it)
      if (!snap) throw new Error(`迁移包第 ${idx + 1} 块白板数据格式无法识别`)
      out.push({ name: String(it?.name || `${baseNameNoExt(fileName)} ${idx + 1}`), snapshot: snap, pageId: it?.pageId || snap.pageId || null })
    })
    return out
  }

  // 单块备份或单块快照
  const snapshot = normalizeSnapshot(data)
  if (!snapshot) throw new Error('文件里找不到可识别的画布 store / records 数据')
  const pageId = data.pageId || data.currentPageId || snapshot.pageId || null
  const name = String(data.boardName || data.name || baseNameNoExt(fileName))
  return [{ name, snapshot, pageId }]
}

module.exports = { parseWhiteboardJsonText, normalizeSnapshot, dedupeName, baseNameNoExt }
