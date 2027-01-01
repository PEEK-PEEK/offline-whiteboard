// P2P 协同信令编码与消息协议工具（零外部依赖，使用浏览器原生 CompressionStream / WebRTC）
//
// 手动信令：把 RTCSessionDescription（含完成收集的 ICE candidates）压缩成 base64url 字符串：
//   邀请码：WB1Z-<gzip+base64url>（offer）
//   应答码：WA1Z-<gzip+base64url>（answer）
// 粘贴时自动忽略聊天软件换行/空格；兼容不支持 CompressionStream 时的 WB1R- 原文编码。

export type SignalKind = 'offer' | 'answer'

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : ''
  const bin = atob(b64 + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function gzipBytes(text: string): Promise<Uint8Array | null> {
  if (typeof CompressionStream !== 'function') return null
  try {
    const cs = new CompressionStream('gzip')
    const writer = cs.writable.getWriter()
    const writeDone = (async () => {
      await writer.write(new TextEncoder().encode(text))
      await writer.close()
    })()
    const reader = cs.readable.getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) chunks.push(value)
    }
    await writeDone
    let len = 0
    for (const c of chunks) len += c.length
    const out = new Uint8Array(len)
    let o = 0
    for (const c of chunks) { out.set(c, o); o += c.length }
    return out
  } catch {
    return null
  }
}

async function gunzipBytes(data: Uint8Array): Promise<string> {
  if (typeof DecompressionStream !== 'function') throw new Error('当前环境不支持解压邀请码')
  const ds = new DecompressionStream('gzip')
  const writer = ds.writable.getWriter()
  const writeDone = (async () => {
    await writer.write(data as unknown as BufferSource)
    await writer.close()
  })()
  const reader = ds.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    if (value) { chunks.push(value); total += value.length }
    if (total > 4 * 1024 * 1024) throw new Error('信令数据过大')
  }
  await writeDone
  const merged = new Uint8Array(total)
  let o = 0
  for (const c of chunks) { merged.set(c, o); o += c.length }
  return new TextDecoder().decode(merged)
}

export async function encodeSignal(desc: { type: SignalKind; sdp: string }): Promise<string> {
  const json = JSON.stringify({ v: 1, type: desc.type, sdp: desc.sdp })
  const gz = await gzipBytes(json)
  if (gz && gz.length < json.length) return `WB${desc.type === 'offer' ? 'I' : 'A'}1Z-` + bytesToBase64Url(gz)
  return `WB${desc.type === 'offer' ? 'I' : 'A'}1R-` + bytesToBase64Url(new TextEncoder().encode(json))
}

export async function decodeSignal(rawCode: string, expectedType: SignalKind): Promise<{ type: SignalKind; sdp: string }> {
  if (typeof rawCode !== 'string' || !rawCode.trim()) throw new Error('请先粘贴代码')
  // 兼容整段文字里包含代码的情况（提取 WB… 开头的连续非空白段）以及直接整段粘贴（含换行）
  const trimmed = rawCode.trim()
  const match = trimmed.match(/WB[IA]1[ZR]-[A-Za-z0-9+/=_-]+/)
  const compact = match ? match[0] : trimmed.replace(/\s+/g, '')
  const kindCh = compact.slice(2, 3)
  const codecCh = compact.slice(4, 5)
  const expectedKindCh = expectedType === 'offer' ? 'I' : 'A'
  if (kindCh !== expectedKindCh) {
    throw new Error(expectedType === 'offer' ? '这看起来不是「邀请码」（应以 WBI1 开头）' : '这看起来不是「应答码」（应以 WBA1 开头）')
  }
  if (codecCh !== 'Z' && codecCh !== 'R') throw new Error('代码格式版本不支持，请让对方重新复制完整代码')
  const payload = compact.slice(6)
  if (!payload || payload.length > 200000) throw new Error('代码内容为空或长度异常')
  let jsonText: string
  if (codecCh === 'Z') jsonText = await gunzipBytes(base64UrlToBytes(payload))
  else jsonText = new TextDecoder().decode(base64UrlToBytes(payload))
  const obj = JSON.parse(jsonText) as { type?: unknown; sdp?: unknown }
  if (!obj || obj.type !== expectedType || typeof obj.sdp !== 'string' || !obj.sdp.includes('v=0')) {
    throw new Error('代码内容不完整，请确认复制了完整的代码')
  }
  return { type: expectedType, sdp: obj.sdp }
}

/** 等待 ICE 候选收集完成（超时兜底返回已收集到的候选，绝不无限等待） */
export function waitForIceComplete(pc: RTCPeerConnection, timeoutMs = 6000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      try { pc.removeEventListener('icegatheringstatechange', onState) } catch {}
      try { pc.removeEventListener('icecandidate', onCand) } catch {}
      clearTimeout(timer)
      resolve()
    }
    const onState = () => { if (pc.iceGatheringState === 'complete') finish() }
    const onCand = (e: RTCPeerConnectionIceEvent) => { if (!e.candidate) finish() }
    const timer = setTimeout(finish, timeoutMs)
    pc.addEventListener('icegatheringstatechange', onState)
    pc.addEventListener('icecandidate', onCand)
  })
}

/* ================= 增量 diff 合并（用于按帧合并本地连续变更） ================= */

export type LooseDiff = {
  added?: Record<string, unknown>
  updated?: Record<string, unknown[]>
  removed?: Record<string, unknown>
}

export function isEmptyDiff(d: LooseDiff | null | undefined): boolean {
  if (!d) return true
  return !Object.keys(d.added || {}).length && !Object.keys(d.updated || {}).length && !Object.keys(d.removed || {}).length
}

/** 将 diff b 合并到已累计的 diff acc 之后，返回等价的一次性 diff（保持最早 before、最新 after） */
export function mergeLooseDiffs(acc: LooseDiff, next: LooseDiff): LooseDiff {
  const added: Record<string, unknown> = { ...(acc.added || {}) }
  const updated: Record<string, unknown[]> = {}
  for (const k of Object.keys(acc.updated || {})) {
    const pair = acc.updated![k]
    updated[k] = Array.isArray(pair) ? [pair[0], pair[1]] : (pair as unknown as unknown[])
  }
  const removed: Record<string, unknown> = { ...(acc.removed || {}) }

  for (const [id, rec] of Object.entries(next.added || {})) {
    if (removed[id]) delete removed[id]
    delete updated[id]
    added[id] = rec
  }
  for (const [id, pair] of Object.entries(next.updated || {})) {
    if (!Array.isArray(pair) || pair.length < 2) continue
    const to = pair[1]
    if (removed[id]) continue
    if (added[id]) {
      added[id] = to
    } else {
      const before = updated[id] && updated[id].length >= 1 ? updated[id][0] : pair[0]
      updated[id] = [before, to]
    }
  }
  for (const [id, rec] of Object.entries(next.removed || {})) {
    delete added[id]
    delete updated[id]
    removed[id] = rec
  }
  return { added, updated, removed }
}

/* ================= 消息分块收发（防 RTCDataChannel 单消息大小上限） ================= */

const MAX_CHUNK_STR = 24000 // 每个消息字符串片段最大字符数（远小于 SCTP 256KB 限制）
const MAX_REASSEMBLY_CHARS = 48 * 1024 * 1024

export function sendCollabJson(ch: RTCDataChannel, obj: unknown): void {
  if (ch.readyState !== 'open') return
  const s = JSON.stringify(obj)
  if (s.length <= MAX_CHUNK_STR * 0.8) {
    try { ch.send(s) } catch (e) { console.warn('[collab] send failed', e) }
    return
  }
  if (s.length > MAX_REASSEMBLY_CHARS) {
    console.warn('[collab] message too large, skipped', s.length)
    return
  }
  // 按字符切分时避免切断 UTF-16 代理对
  const parts: string[] = []
  let pos = 0
  while (pos < s.length) {
    let end = Math.min(s.length, pos + MAX_CHUNK_STR)
    if (end < s.length) {
      const code = s.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end--
    }
    if (end <= pos) end = Math.min(s.length, pos + 2)
    parts.push(s.slice(pos, end))
    pos = end
  }
  const id = Math.random().toString(36).slice(2) + Date.now().toString(36)
  for (let i = 0; i < parts.length; i++) {
    ch.send(JSON.stringify({ t: '__chunk', id, i, n: parts.length, p: parts[i] }))
  }
}

export type CollabInboundMessage = Record<string, unknown> & { t: string }

export function createInboundReassembler(onMessage: (m: CollabInboundMessage) => void): (raw: string) => void {
  type Assembly = { parts: (string | undefined)[]; n: number; got: number; chars: number; createdAt: number }
  const pending = new Map<string, Assembly>()
  return (raw: string) => {
    if (typeof raw !== 'string' || raw.length > MAX_CHUNK_STR * 2) return
    let obj: unknown
    try { obj = JSON.parse(raw) } catch { return }
    if (!obj || typeof obj !== 'object') return
    const o = obj as Record<string, unknown>
    if (o.t !== '__chunk') {
      if (typeof o.t === 'string') onMessage(o as CollabInboundMessage)
      return
    }
    const id = String(o.id || '')
    const n = Number(o.n)
    const i = Number(o.i)
    const p = String(o.p ?? '')
    if (!id || !(n >= 2 && n <= 20000) || !(i >= 0 && i < n)) return
    let a = pending.get(id)
    if (!a) {
      a = { parts: new Array<string | undefined>(n), n, got: 0, chars: 0, createdAt: Date.now() }
      pending.set(id, a)
    }
    if (a.n !== n) return
    if (a.parts[i] === undefined) {
      a.parts[i] = p
      a.got++
      a.chars += p.length
    }
    if (a.chars > MAX_REASSEMBLY_CHARS) { pending.delete(id); return }
    if (a.got === a.n) {
      pending.delete(id)
      const full = a.parts.join('')
      try {
        const m = JSON.parse(full) as CollabInboundMessage
        if (m && typeof m === 'object' && typeof m.t === 'string') onMessage(m)
      } catch (e) {
        console.warn('[collab] reassembled JSON parse failed', e)
      }
    }
    // 顺手清理超时未完成的残片（防内存泄漏）
    if (pending.size > 16) {
      const now = Date.now()
      for (const [k, v] of pending) if (now - v.createdAt > 30000) pending.delete(k)
    }
  }
}
