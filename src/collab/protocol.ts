// P2P 协同信令编码与消息协议工具（零外部依赖，使用浏览器原生 CompressionStream / WebRTC）
//
// 手动信令：把 RTCSessionDescription（含完成收集的 ICE candidates）压缩成 base64url 字符串：
//   邀请码：WBI1Z-<gzip+base64url>（offer）
//   应答码：WBA1Z-<gzip+base64url>（answer）
// 粘贴时自动忽略聊天软件换行/空格；兼容不支持 CompressionStream 时的 WBI1R-/WBA1R- 原文编码。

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
  // 提前防止 writeDone 在 write 异常时产生悬空未处理拒绝
  writeDone.catch(() => {})
  const reader = ds.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) { chunks.push(value); total += value.length }
      if (total > 4 * 1024 * 1024) throw new Error('信令解压后超过大小上限')
    }
    await writeDone
  } catch (err) {
    try { await reader.cancel(err) } catch {}
    try { await writer.abort(err) } catch {}
    throw err
  } finally {
    try { reader.releaseLock() } catch {}
    try { writer.releaseLock() } catch {}
  }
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
  // 先去掉全角空格与所有空白（含微信/QQ 自动折行换行、手动误插的空格），再从第一个 WBI1/WBA1 前缀起截取连续合法 base64 字符段
  const squashed = rawCode.replace(/[\s\u3000\uFEFF]+/g, '').replace(/－/g, '-')
  const m = squashed.match(/WB[IA]1[ZR]-/)
  if (!m || m.index === undefined) throw new Error('未找到以 WBI1 或 WBA1 开头的代码，请完整复制后重试')
  const tail = squashed.slice(m.index)
  const validMatch = tail.match(/^WB[IA]1[ZR]-[A-Za-z0-9+/=_-]+/)
  const compact = validMatch ? validMatch[0] : tail.slice(0, 6)
  const kindCh = compact.slice(2, 3)
  const codecCh = compact.slice(4, 5)
  const expectedKindCh = expectedType === 'offer' ? 'I' : 'A'
  if (kindCh !== expectedKindCh) {
    throw new Error(expectedType === 'offer' ? '这看起来不是「邀请码」（应以 WBI1 开头）' : '这看起来不是「应答码」（应以 WBA1 开头）')
  }
  if (codecCh !== 'Z' && codecCh !== 'R') throw new Error('代码格式版本不支持，请让对方重新复制完整代码')
  const payload = compact.slice(6)
  if (!payload || payload.length > 200000) throw new Error('代码内容为空或长度异常，请确认复制了完整代码')
  try {
    let jsonText: string
    if (codecCh === 'Z') jsonText = await gunzipBytes(base64UrlToBytes(payload))
    else jsonText = new TextDecoder().decode(base64UrlToBytes(payload))
    const obj = JSON.parse(jsonText) as { type?: unknown; sdp?: unknown }
    if (!obj || obj.type !== expectedType || typeof obj.sdp !== 'string' || !obj.sdp.includes('v=0')) {
      throw new Error('invalid-payload')
    }
    return { type: expectedType, sdp: obj.sdp }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes('大小上限')) throw new Error('代码解压后体积过大，可能内容已损坏，请让对方重新复制')
    throw new Error('代码不完整或含有非法字符，请让对方重新完整复制后再粘贴')
  }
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

const MAX_PART_BYTES = 16000 // 每个分片 p 的 UTF-8 字节上限（加 JSON 包装后 ~16.2KB，远低于 64KB/256KB SCTP maxMessageSize）
const MAX_WIRE_CHARS = 48000 // 单条线上消息字符串长度上限（含转义余量）
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024
const MAX_REASSEMBLY_CHARS = 32 * 1024 * 1024
const ASSEMBLY_TTL_MS = 20000
const MAX_PENDING_ASSEMBLIES = 8

/** 返回是否发送成功（调用方在关键消息如 init 失败时应中止并提示，不能静默继续） */
export function sendCollabJson(ch: RTCDataChannel, obj: unknown): boolean {
  if (ch.readyState !== 'open') return false
  try {
    const s = JSON.stringify(obj)
    const enc = new TextEncoder()
    const totalBytes = enc.encode(s).byteLength
    if (totalBytes <= MAX_PART_BYTES && s.length < MAX_PART_BYTES) {
      try { ch.send(s); return true } catch (e) { console.warn('[collab] send failed', e); return false }
    }
    if (totalBytes > MAX_MESSAGE_BYTES) {
      console.warn('[collab] message too large, skipped', totalBytes)
      return false
    }
    // 按 UTF-8 字节预算切分（避免 2.4 万汉字变成 72KB 击穿 64KB SCTP 限制），不切断 UTF-16 代理对
    const parts: string[] = []
    let pos = 0
    while (pos < s.length) {
      let end = Math.min(s.length, pos + 5500)
      // 二分收敛到 <= MAX_PART_BYTES
      let lo = pos + 1, hi = end
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (enc.encode(s.slice(pos, mid)).byteLength <= MAX_PART_BYTES) lo = mid
        else hi = mid - 1
      }
      end = Math.min(lo, s.length)
      if (end < s.length && end > pos) {
        const code = s.charCodeAt(end - 1)
        if (code >= 0xd800 && code <= 0xdbff) end--
      }
      if (end <= pos) end = Math.min(s.length, pos + 2)
      parts.push(s.slice(pos, end))
      pos = end
    }
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36)
    for (let i = 0; i < parts.length; i++) {
      if (ch.readyState !== 'open') return false
      try {
        ch.send(JSON.stringify({ t: '__chunk', id, i, n: parts.length, p: parts[i] }))
      } catch (e) {
        console.warn('[collab] chunk send failed at', i, e)
        return false
      }
    }
    return true
  } catch (e) {
    console.warn('[collab] serialize/send failed', e)
    return false
  }
}

export type CollabInboundMessage = Record<string, unknown> & { t: string }
export type InboundReceiver = ((raw: string) => void) & { dispose: () => void }

export function createInboundReassembler(onMessage: (m: CollabInboundMessage) => void): InboundReceiver {
  type Assembly = { parts: (string | undefined)[]; n: number; got: number; chars: number; timer: ReturnType<typeof setTimeout> }
  const pending = new Map<string, Assembly>()
  let pendingChars = 0

  const dropAssembly = (id: string, a: Assembly) => {
    if (pending.get(id) !== a) return
    clearTimeout(a.timer)
    pendingChars = Math.max(0, pendingChars - a.chars)
    pending.delete(id)
  }

  const safeEmit = (m: unknown) => {
    if (m && typeof m === 'object' && typeof (m as { t?: unknown }).t === 'string') {
      try { onMessage(m as CollabInboundMessage) } catch (e) { console.warn('[collab] inbound handler error', e) }
    }
  }

  const push = ((raw: string) => {
    if (typeof raw !== 'string' || raw.length > MAX_WIRE_CHARS) return
    let obj: unknown
    try { obj = JSON.parse(raw) } catch { return }
    if (!obj || typeof obj !== 'object') return
    const o = obj as Record<string, unknown>
    if (o.t !== '__chunk') {
      if (typeof o.t === 'string') safeEmit(o)
      return
    }
    const id = typeof o.id === 'string' ? o.id.slice(0, 80) : ''
    const n = typeof o.n === 'number' ? o.n : NaN
    const i = typeof o.i === 'number' ? o.i : NaN
    const p = typeof o.p === 'string' ? o.p : ''
    if (!id || !Number.isSafeInteger(n) || !Number.isSafeInteger(i) || !(n >= 2 && n <= 20000) || !(i >= 0 && i < n)) return
    if (p.length > MAX_WIRE_CHARS) return

    let a = pending.get(id)
    if (!a) {
      if (pending.size >= MAX_PENDING_ASSEMBLIES) {
        const oldestKey = pending.keys().next().value as string | undefined
        if (oldestKey !== undefined) { const old = pending.get(oldestKey); if (old) dropAssembly(oldestKey, old) }
      }
      const entry: Assembly = { parts: new Array<string | undefined>(n), n, got: 0, chars: 0, timer: setTimeout(() => dropAssembly(id, entry), ASSEMBLY_TTL_MS) }
      a = entry
      pending.set(id, a)
    }
    if (a.n !== n) return
    if (a.parts[i] === undefined) {
      a.parts[i] = p
      a.got++
      a.chars += p.length
      pendingChars += p.length
    }
    // 全局/单体预算超限立即释放
    if (a.chars > MAX_REASSEMBLY_CHARS || pendingChars > MAX_REASSEMBLY_CHARS * 2) {
      dropAssembly(id, a)
      return
    }
    if (a.got === a.n) {
      dropAssembly(id, a)
      const full = a.parts.join('')
      try {
        const m = JSON.parse(full) as CollabInboundMessage
        safeEmit(m)
      } catch (e) {
        console.warn('[collab] reassembled JSON parse failed', e)
      }
    }
  }) as InboundReceiver

  push.dispose = () => {
    for (const a of pending.values()) clearTimeout(a.timer)
    pending.clear()
    pendingChars = 0
  }
  return push
}
