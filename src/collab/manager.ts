// 双人 P2P 协同会话管理器（零服务器：WebRTC DataChannel + 手动邀请码/应答码）
//
// 同步原则：
// 1. 房主当前板为开局文档：DataChannel 打开后房主发送完整 store 快照给加入方；
//    加入方自动新建一块独立的「协同 · …」本地白板加载快照（绝不覆盖加入方原有的任何白板）。
// 2. 实时增量同步：监听本地 `store.listen({ scope:'document', source:'user' })`，按 rAF 合并连续采样点 diff 后发送；
//    收到远端 diff 在 `mergeRemoteChanges` 内 `applyDiff`（不进本地 Ctrl+Z 栈），并用 suppressCount 双重防回声。
// 3. 数据持久：远端合入的变更 tldraw 默认不写 IndexedDB，因此会话正常结束时把镜像板完整快照用本地 store.put
//    持久化进该板的 IndexedDB，同时写一份文件备份到 backups/，再加入方可正常离线保存/编辑该板。
import type { Editor } from 'tldraw'
import {
  createInboundReassembler,
  decodeSignal,
  encodeSignal,
  isEmptyDiff,
  mergeLooseDiffs,
  sendCollabJson,
  waitForIceComplete,
  type CollabInboundMessage,
  type LooseDiff,
} from './protocol'

export type CollabRole = 'host' | 'guest' | null
export type CollabStatus = 'idle' | 'creating-invite' | 'waiting-answer' | 'creating-answer' | 'connecting' | 'syncing' | 'connected' | 'ended' | 'error'

export type PeerCursorState = {
  x: number
  y: number
  visible: boolean
  pointing: boolean
  tool: string
  updatedAt: number
}

export type CollabBridge = {
  getEditor: () => Editor | null
  getCurrentBoardId: () => string
  getBoardName: () => string
  /** 新建一块本地白板并载入给定快照（持久化到该板 IndexedDB），返回 { editor, boardId } */
  createBoardWithSnapshot: (name: string, snapshot: unknown, pageId?: string | null) => Promise<{ editor: Editor; boardId: string }>
  /** 把某板当前内容先写一份自动备份文件（用于开局保护/结束备份） */
  backupBoard: (boardId: string) => void
}

const NAME_KEY = 'dsh-collab-name-v1'
const ENABLED_CURSOR_KEY = 'dsh-collab-cursors-v1'

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:stun.l.google.com:19302' },
  ],
  iceCandidatePoolSize: 2,
}

const CURSOR_COLORS = ['#2f6fed', '#e5484d', '#12a150', '#9333ea', '#d97706', '#0ea5e9']

function hashColor(str: string): string {
  let h = 0
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0
  return CURSOR_COLORS[h % CURSOR_COLORS.length]
}

function randomId(prefix: string): string {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
}

function snapshotDocRecords(snapshot: unknown): unknown[] {
  const store = (snapshot as { store?: Record<string, unknown> } | null)?.store
  if (!store || typeof store !== 'object') return []
  return Object.values(store)
}

export class CollabManager {
  private bridge: CollabBridge | null = null

  // React 面板订阅（低频：状态/代码/对端名称变化）
  private listeners = new Set<() => void>()
  version = 0
  // 对端光标订阅（中频：15~20Hz 只更新光标覆盖层）
  private presenceListeners = new Set<() => void>()

  status: CollabStatus = 'idle'
  role: CollabRole = null
  statusText = '未连接'
  errorMsg = ''
  inviteCode = ''
  answerCode = ''
  localName = '画友'
  peerName = ''
  peerColor = '#e5484d'
  localColor = '#2f6fed'
  peerCursorsEnabled = true
  connectedAt = 0
  sessionId = ''

  cursor: PeerCursorState = { x: 0, y: 0, visible: false, pointing: false, tool: '', updatedAt: 0 }

  private peerId = randomId('peer')
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private editor: Editor | null = null
  private boundBoardId: string | null = null
  private unsubStore: (() => void) | null = null
  private unsubDomMove: (() => void) | null = null
  private suppressCount = 0
  private pendingDiff: LooseDiff | null = null
  private flushRaf = 0
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null
  private connectTimeout: ReturnType<typeof setTimeout> | null = null
  private lastPresenceSent = 0
  private intentionalClose = false
  private initHandled = false
  private sessionGen = 0
  private bufferingInitialDiffs = false
  private pendingInboundDiffs: LooseDiff[] = []
  private disposeInbound: (() => void) | null = null

  constructor() {
    try {
      const saved = localStorage.getItem(NAME_KEY)
      this.localName = saved && saved.trim() ? saved.trim().slice(0, 24) : ('画友' + Math.floor(Math.random() * 90 + 10))
      this.peerCursorsEnabled = localStorage.getItem(ENABLED_CURSOR_KEY) !== '0'
    } catch {}
    this.localColor = hashColor(this.peerId)
  }

  /* ---------- 订阅 ---------- */
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }
  getVersion = (): number => this.version
  subscribePresence = (fn: () => void): (() => void) => {
    this.presenceListeners.add(fn)
    return () => { this.presenceListeners.delete(fn) }
  }
  private notify(): void {
    this.version++
    for (const f of Array.from(this.listeners)) { try { f() } catch {} }
  }
  private notifyPresence(): void {
    for (const f of Array.from(this.presenceListeners)) { try { f() } catch {} }
  }

  getEditor(): Editor | null { return (this.isActive() ? this.editor : null) || this.bridge?.getEditor() || null }
  reportError(msg: string): void { this.setError(msg) }

  setBridge(b: CollabBridge): void { this.bridge = b }
  clearBridge(b: CollabBridge): void { if (this.bridge === b) this.bridge = null }

  setLocalName(name: string): void {
    const clean = String(name || '').trim().slice(0, 24) || '画友'
    this.localName = clean
    try { localStorage.setItem(NAME_KEY, clean) } catch {}
    this.notify()
    this.sendPresenceNow()
  }

  setPeerCursorsEnabled(on: boolean): void {
    this.peerCursorsEnabled = !!on
    try { localStorage.setItem(ENABLED_CURSOR_KEY, on ? '1' : '0') } catch {}
    if (!on) { this.cursor.visible = false; this.notifyPresence() }
    this.notify()
  }

  runSuppressed<T>(fn: () => T): T {
    this.suppressCount++
    try { return fn() } finally { this.suppressCount-- }
  }

  isActive(): boolean {
    return this.status === 'creating-invite' || this.status === 'waiting-answer' || this.status === 'creating-answer' ||
      this.status === 'connecting' || this.status === 'syncing' || this.status === 'connected'
  }

  /** 供 App 在 handleMount 清理时调用：若卸载的正是当前协同绑定的 editor 且会话仍在进行，则结束协同 */
  onEditorUnmount(editor: Editor): void {
    if (this.editor === editor && this.isActive()) {
      this.leave('画布已关闭，协同会话已结束')
    }
  }

  /** 供 App 检查：协同进行中用户手动切到了别的白板时保护性结束协同（不丢当前画布） */
  onActiveBoardChanged(newBoardId: string): void {
    if (!this.isActive()) return
    // 邀请等待阶段还未发送/接收画面，切板只是断开邀请；已进入会话的切板则提示并结束同步绑定
    if (this.boundBoardId && newBoardId !== this.boundBoardId) {
      this.leave('已切换到其它白板，协同会话已结束（当前画布已保留）')
    }
  }

  private makePeerConnection(): RTCPeerConnection {
    this.closePeerConnection()
    this.intentionalClose = false
    const pc = new RTCPeerConnection(RTC_CONFIG)
    this.pc = pc
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return
      const st = pc.connectionState
      if (st === 'failed' || st === 'disconnected') {
        // disconnected 可能短暂自愈，延迟确认；failed 直接结束
        if (st === 'failed') this.handleSessionEnded('点对点连接中断（网络 NAT 超时），当前画面已保留')
        else setTimeout(() => {
          if (this.pc === pc && pc.connectionState === 'disconnected' && this.isActive()) {
            this.handleSessionEnded('点对点连接中断，当前画面已保留')
          }
        }, 5000)
      } else if (st === 'closed') {
        if (!this.intentionalClose) this.handleSessionEnded('连接已关闭，当前画面已保留')
      }
    }
    return pc
  }

  private closePeerConnection(): void {
    this.intentionalClose = true
    try { this.disposeInbound?.() } catch {}
    this.disposeInbound = null
    try { this.dc?.close() } catch {}
    try { this.pc?.close() } catch {}
    this.dc = null
    this.pc = null
  }

  private wireChannel(dc: RTCDataChannel): void {
    this.dc = dc
    dc.binaryType = 'arraybuffer'
    const receive = createInboundReassembler((m) => this.onMessage(m))
    this.disposeInbound = () => { try { receive.dispose() } catch {} }
    dc.onmessage = (e: MessageEvent) => {
      if (typeof e.data === 'string') receive(e.data)
    }
    dc.onopen = () => {
      if (this.dc !== dc) return
      this.clearConnectTimeout()
      this.statusText = this.role === 'host' ? '通道已建立，正在把当前画面发给对方…' : '通道已建立，正在载入对方画面…'
      this.notify()
      if (this.role === 'host') {
        let snap: unknown = null
        try { snap = this.editor?.store.getStoreSnapshot() ?? null } catch {}
        const ok = sendCollabJson(dc, {
          t: 'init',
          sessionId: this.sessionId,
          hostName: this.localName,
          hostColor: this.localColor,
          peerId: this.peerId,
          boardName: this.bridge?.getBoardName() || '白板',
          pageId: this.editor?.getCurrentPageId() ?? null,
          snapshot: snap,
        })
        if (!ok || this.dc !== dc) {
          this.handleSessionEnded('初始画面过大或发送失败，未建立同步（未改动任何白板）')
          return
        }
        this.status = 'syncing'
        this.statusText = '已把初始画面发给对方，等待对方载入完成…'
        this.attachEditorListeners()
        this.notify()
      }
      this.sendPresenceNow()
    }
    dc.onclose = () => {
      if (this.dc === dc && !this.intentionalClose) {
        this.handleSessionEnded('数据通道已断开，当前画面已保留')
      }
    }
  }

  private clearConnectTimeout(): void {
    if (this.connectTimeout) { clearTimeout(this.connectTimeout); this.connectTimeout = null }
  }

  private armConnectTimeout(): void {
    this.clearConnectTimeout()
    this.connectTimeout = setTimeout(() => {
      if (this.isActive() && this.status !== 'connected' && this.status !== 'waiting-answer' && this.status !== 'creating-invite') {
        this.handleSessionEnded('连接超时：双方网络可能较难打洞（如对称型 NAT），请重新生成邀请码再试一次，或换手机热点试试')
      }
    }, 45000)
  }

  /* ================= 房主：生成邀请码 ================= */
  async createInvite(): Promise<void> {
    const ed = this.bridge?.getEditor()
    if (!ed) { this.setError('画布尚未就绪，请稍后再试'); return }
    if (this.editor || this.isActive()) this.leave()
    this.teardownInternal()
    this.role = 'host'
    this.status = 'creating-invite'
    this.statusText = '正在收集网络候选并生成邀请码（最多约 6 秒）…'
    this.errorMsg = ''
    this.inviteCode = ''
    this.answerCode = ''
    this.peerName = ''
    this.sessionId = randomId('sess')
    this.editor = ed
    this.boundBoardId = this.bridge!.getCurrentBoardId()
    // 开局前给房主白板留一份自动备份兜底
    try { this.bridge?.backupBoard(this.boundBoardId) } catch {}
    this.notify()

    const gen = this.sessionGen
    try {
      const pc = this.makePeerConnection()
      const dc = pc.createDataChannel('dsh-whiteboard', { ordered: true })
      this.wireChannel(dc)
      const offer = await pc.createOffer()
      if (this.sessionGen !== gen || this.pc !== pc) return
      await pc.setLocalDescription(offer)
      await waitForIceComplete(pc, 5500)
      if (this.sessionGen !== gen || this.pc !== pc) return
      const sdp = pc.localDescription?.sdp || offer.sdp || ""
      const code = await encodeSignal({ type: 'offer', sdp })
      if (this.sessionGen !== gen || this.pc !== pc) return
      this.inviteCode = code
      this.status = 'waiting-answer'
      this.statusText = '邀请码已就绪：复制发给对方，再把对方回传的「应答码」粘贴到下方'
      this.notify()
      this.armConnectTimeout()
    } catch (e) {
      if (this.sessionGen === gen) this.setError('生成邀请码失败：' + String(e instanceof Error ? e.message : e))
    }
  }

  /* ================= 房主：粘贴应答码并连接 ================= */
  async acceptAnswer(answerText: string): Promise<void> {
    if (this.role !== 'host' || !this.pc) { this.setError('请先在房主侧创建邀请码'); return }
    if (this.status !== 'waiting-answer') return // 重复点击/已在连接中直接忽略，不污染状态
    const pc = this.pc
    const gen = this.sessionGen
    try {
      const answer = await decodeSignal(answerText, 'answer')
      if (this.sessionGen !== gen || this.pc !== pc || this.status !== 'waiting-answer') return
      await pc.setRemoteDescription(answer)
      if (this.sessionGen !== gen || this.pc !== pc) return
      this.status = 'connecting'
      this.statusText = '应答码已接收，正在建立点对点连接（通常几秒内）…'
      this.errorMsg = ''
      this.notify()
    } catch (e) {
      if (this.sessionGen === gen && this.pc === pc) {
        this.setError('应答码无效或连接设置失败：' + String(e instanceof Error ? e.message : e))
        throw e
      }
    }
  }

  /* ================= 加入方：粘贴邀请码生成应答码 ================= */
  async createAnswer(inviteText: string): Promise<void> {
    // 先解码校验邀请码本身，格式错不动现有状态
    let offer: Awaited<ReturnType<typeof decodeSignal>>
    try { offer = await decodeSignal(inviteText, 'offer') } catch (e) {
      this.setError('邀请码无效：' + String(e instanceof Error ? e.message : e))
      return
    }
    if (!this.bridge?.getEditor()) { this.setError('画布尚未就绪，请稍后再试'); return }
    if (this.editor || this.isActive()) this.leave()
    this.teardownInternal()
    this.role = 'guest'
    this.status = 'creating-answer'
    this.statusText = '正在解析邀请码并生成应答码（最多约 6 秒）…'
    this.errorMsg = ''
    this.inviteCode = inviteText.trim()
    this.answerCode = ''
    this.peerName = ''
    this.peerColor = hashColor('host:' + offer.sdp.slice(0, 40))
    this.notify()

    const gen = this.sessionGen
    try {
      const pc = this.makePeerConnection()
      pc.ondatachannel = (ev: RTCDataChannelEvent) => {
        if (this.sessionGen === gen && this.pc === pc && ev.channel && ev.channel.label === 'dsh-whiteboard') this.wireChannel(ev.channel)
      }
      await pc.setRemoteDescription(offer)
      if (this.sessionGen !== gen || this.pc !== pc) return
      const answer = await pc.createAnswer()
      if (this.sessionGen !== gen || this.pc !== pc) return
      await pc.setLocalDescription(answer)
      await waitForIceComplete(pc, 5500)
      if (this.sessionGen !== gen || this.pc !== pc) return
      const sdp = pc.localDescription?.sdp || answer.sdp || ""
      const code = await encodeSignal({ type: 'answer', sdp })
      if (this.sessionGen !== gen || this.pc !== pc) return
      this.answerCode = code
      this.status = 'connecting'
      this.statusText = '应答码已就绪：复制发回给房主，对方粘贴后双方会自动连上…'
      this.notify()
      this.armConnectTimeout()
    } catch (e) {
      if (this.sessionGen === gen) this.setError('生成应答码失败：' + String(e instanceof Error ? e.message : e))
    }
  }

  private setError(msg: string): void {
    this.status = 'error'
    this.errorMsg = msg
    this.statusText = '出错'
    this.notify()
  }

  /* ================= 消息处理 ================= */
  private onMessage(m: CollabInboundMessage): void {
    try {
      if (m.t === 'init') {
        if (this.role !== 'guest' || this.initHandled) return
        if (m.snapshot && typeof m.snapshot === 'object') {
          const store = (m.snapshot as { store?: Record<string, unknown> }).store
          if (store && typeof store === 'object' && Object.keys(store).length > 150000) {
            this.setError('房主初始画面过大（对象数超限），无法安全载入')
            return
          }
        }
        this.initHandled = true
        this.sessionId = String(m.sessionId || this.sessionId)
        this.peerName = String(m.hostName || '房主')
        this.peerColor = String(m.hostColor || '#2f6fed')
        this.status = 'syncing'
        this.statusText = '正在新建本地协同白板并载入房主画面…'
        this.bufferingInitialDiffs = true
        this.pendingInboundDiffs = []
        this.notify()
        void this.handleInitSnapshot(m)
      } else if (m.t === 'init-ack') {
        if (this.role !== 'host') return
        this.peerName = String(m.name || '画友')
        this.peerColor = String(m.color || '#e5484d')
        this.status = 'connected'
        this.statusText = `已连接 · 与「${this.peerName}」实时共画中`
        this.connectedAt = Date.now()
        this.errorMsg = ''
        this.notify()
        this.startHeartbeat()
        this.sendPresenceNow()
      } else if (m.t === 'diff') {
        if (m.sessionId !== this.sessionId) return
        if (this.status !== 'connected' && this.status !== 'syncing') return
        const diff = m.diff as LooseDiff
        if (!diff || typeof diff !== 'object' || isEmptyDiff(diff)) return
        // 体积/记录数保护：畸形超大 diff 不进入 applyDiff
        const recCount = Object.keys(diff.added || {}).length + Object.keys(diff.updated || {}).length + Object.keys(diff.removed || {}).length
        if (recCount > 20000) { console.warn('[collab] diff records too many, dropped'); return }
        if (this.bufferingInitialDiffs || !this.editor) {
          // 快照载入窗口内暂存房主实时 diff（不再静默丢弃），载入完成后按序回放
          if (this.pendingInboundDiffs.length >= 800) {
            this.handleSessionEnded('初始同步数据积压过多，为保护数据安全已结束本次连接，请重新生成邀请码再试')
            return
          }
          this.pendingInboundDiffs.push(diff)
          return
        }
        this.applyInboundDiff(this.editor, diff)
      } else if (m.t === 'presence') {
        const x = Number(m.x), y = Number(m.y)
        if (!Number.isFinite(x) || !Number.isFinite(y)) return
        if (m.name && !this.peerName) { this.peerName = String(m.name); this.notify() }
        this.cursor = {
          x, y,
          visible: this.peerCursorsEnabled,
          pointing: !!m.pointing,
          tool: String(m.tool || ''),
          updatedAt: Date.now(),
        }
        this.notifyPresence()
      } else if (m.t === 'bye') {
        this.handleSessionEnded('对方已结束协同，当前画面已为你保留并保存到本地')
      } else if (m.t === 'ping') {
        // 轻量存活探测，无需回包风暴
      }
    } catch (err) {
      console.warn('[collab] onMessage error', m.t, err)
    }
  }

  private applyInboundDiff(ed: Editor, diff: LooseDiff): void {
    try {
      this.runSuppressed(() => {
        ed.store.mergeRemoteChanges(() => {
          ed.store.applyDiff(diff as never)
        })
      })
    } catch (err) {
      console.warn('[collab] applyDiff failed, diff skipped', err)
    }
  }

  private async handleInitSnapshot(m: CollabInboundMessage): Promise<void> {
    if (!this.bridge) return
    const bridge = this.bridge
    const pc = this.pc
    const gen = this.sessionGen
    try {
      if (!m.snapshot || typeof m.snapshot !== 'object') throw new Error('房主发来的初始快照为空')
      try { bridge.backupBoard(bridge.getCurrentBoardId()) } catch {}
      const title = `协同 · ${String(m.boardName || '房主白板').slice(0, 30)}`
      const { editor, boardId } = await bridge.createBoardWithSnapshot(title, m.snapshot, (m.pageId as string | null) ?? null)
      // 会话代次守卫：载入期间用户点取消/重开/断线时绝不复活旧 editor、不启动残留心跳
      if (this.sessionGen !== gen || this.pc !== pc || !this.isActive()) {
        this.pendingInboundDiffs = []
        this.bufferingInitialDiffs = false
        return
      }
      this.editor = editor
      this.boundBoardId = boardId
      this.attachEditorListeners()
      // 回放快照载入窗口内暂存的房主增量，保证开局到可写之间不丢笔迹
      this.bufferingInitialDiffs = false
      const queued = this.pendingInboundDiffs.splice(0)
      for (const d of queued) this.applyInboundDiff(editor, d)
      if (this.status === 'syncing') {
        this.status = 'connected'
        this.statusText = `已连接 · 与「${this.peerName}」实时共画中`
        this.connectedAt = Date.now()
        this.errorMsg = ''
        this.notify()
        this.sendCollabJsonIfOpen({ t: 'init-ack', name: this.localName, color: this.localColor, peerId: this.peerId })
        this.startHeartbeat()
        this.sendPresenceNow()
      }
    } catch (e) {
      this.bufferingInitialDiffs = false
      this.pendingInboundDiffs = []
      if (this.sessionGen !== gen || this.pc !== pc) return
      this.initHandled = false
      this.setError('载入房主画面失败：' + String(e instanceof Error ? e.message : e))
    }
  }

  private sendCollabJsonIfOpen(obj: unknown): void {
    if (this.dc && this.dc.readyState === 'open') sendCollabJson(this.dc, obj)
  }

  /* ================= 本地 store 监听与 diff 广播 ================= */
  private attachEditorListeners(): void {
    this.detachEditorListeners()
    const ed = this.editor
    if (!ed) return
    this.unsubStore = ed.store.listen((entry) => {
      if (this.suppressCount > 0) return
      if (this.status !== 'connected' && this.status !== 'syncing') return
      const ch = entry?.changes as LooseDiff | undefined
      if (!ch || isEmptyDiff(ch)) return
      this.pendingDiff = this.pendingDiff ? mergeLooseDiffs(this.pendingDiff, ch) : ch
      if (!this.flushRaf) this.flushRaf = requestAnimationFrame(() => { this.flushRaf = 0; this.flushDiffNow() })
      if (!this.flushTimer) this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flushDiffNow() }, 40)
    }, { scope: 'document', source: 'user' })

    const container = ed.getContainer()
    const onMove = (e: Event) => {
      const now = performance.now()
      if (now - this.lastPresenceSent < 55) return
      this.lastPresenceSent = now
      void e
      this.sendPresenceNow()
    }
    container.addEventListener('pointermove', onMove, { passive: true })
    container.addEventListener('pointerdown', onMove, { passive: true })
    container.addEventListener('pointerup', onMove, { passive: true })
    this.unsubDomMove = () => {
      container.removeEventListener('pointermove', onMove)
      container.removeEventListener('pointerdown', onMove)
      container.removeEventListener('pointerup', onMove)
    }
  }

  private detachEditorListeners(): void {
    if (this.unsubStore) { try { this.unsubStore() } catch {} ; this.unsubStore = null }
    if (this.unsubDomMove) { try { this.unsubDomMove() } catch {} ; this.unsubDomMove = null }
    if (this.flushRaf) { cancelAnimationFrame(this.flushRaf); this.flushRaf = 0 }
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null }
    this.pendingDiff = null
  }

  private flushDiffNow(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null }
    const diff = this.pendingDiff
    this.pendingDiff = null
    if (!diff || isEmptyDiff(diff)) return
    this.sendCollabJsonIfOpen({ t: 'diff', sessionId: this.sessionId, diff })
  }

  private sendPresenceNow(): void {
    const ed = this.editor
    if (!ed || !this.dc || this.dc.readyState !== 'open' || !this.peerCursorsEnabled) return
    try {
      const p = ed.inputs.currentPagePoint
      sendCollabJson(this.dc, {
        t: 'presence',
        name: this.localName,
        color: this.localColor,
        peerId: this.peerId,
        x: p.x,
        y: p.y,
        pointing: !!ed.inputs.isPointing,
        tool: ed.getCurrentToolId(),
      })
    } catch {}
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = setInterval(() => {
      if (this.status !== 'connected') return
      this.sendPresenceNow()
      this.sendCollabJsonIfOpen({ t: 'ping' })
    }, 2000)
  }

  /* ================= 会话结束 / 离开 / 本地保存 ================= */

  /** 对方离开或连接异常中断：保留当前画布并自动落盘 */
  private handleSessionEnded(message: string): void {
    if (this.status === 'ended' || this.status === 'idle') return
    this.status = 'ended'
    this.statusText = message
    this.cursor.visible = false
    this.detachEditorListeners()
    this.clearTimers()
    this.closePeerConnection()
    this.notifyPresence()
    const edBefore = this.editor
    const boundBefore = this.boundBoardId
    this.persistEditorLocally(edBefore)
    try { if (boundBefore) this.bridge?.backupBoard(boundBefore) } catch {}
    // 清空失效 editor 引用（保留 status='ended' 供面板展示与另存副本，另存时走 bridge.getEditor() 当前画布）
    this.editor = null
    this.boundBoardId = null
    this.pendingInboundDiffs = []
    this.bufferingInitialDiffs = false
    this.notify()
  }

  /** 主动结束协同（用户点击「结束协同」） */
  leave(message = '协同已结束，当前画面已保存到本地'): void {
    const wasActive = this.isActive() || this.status === 'ended'
    const edBefore = this.editor
    const boundBefore = this.boundBoardId
    // 先 flush 未发完的本地 diff 给对方，发 bye 再关闭
    this.flushDiffNow()
    this.sendCollabJsonIfOpen({ t: 'bye' })
    this.teardownInternal()
    this.status = wasActive ? 'ended' : 'idle'
    this.statusText = wasActive ? message : '未连接'
    this.cursor.visible = false
    this.notifyPresence()
    try { if (boundBefore) this.bridge?.backupBoard(boundBefore) } catch {}
    this.persistEditorLocally(edBefore)
    this.notify()
  }

  /** 重置会话到未连接状态（用于生成新邀请前清理） */
  resetSession(): void {
    this.teardownInternal()
    this.status = 'idle'
    this.statusText = '未连接'
    this.errorMsg = ''
    this.inviteCode = ''
    this.answerCode = ''
    this.peerName = ''
    this.cursor.visible = false
    this.notifyPresence()
    this.notify()
  }

  private teardownInternal(): void {
    this.sessionGen++
    this.clearTimers()
    this.detachEditorListeners()
    this.closePeerConnection()
    this.editor = null
    this.boundBoardId = null
    this.initHandled = false
    this.pendingDiff = null
    this.pendingInboundDiffs = []
    this.bufferingInitialDiffs = false
  }

  private clearTimers(): void {
    this.clearConnectTimeout()
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
  }

  /** 把指定编辑器的内容真正写入本地 IndexedDB（远端 mergeRemoteChanges 默认不落盘，这里补齐） */
  persistEditorLocally(ed: Editor | null): void {
    if (!ed) return
    try {
      const snap = ed.store.getStoreSnapshot() as { store?: Record<string, unknown> }
      const records = snapshotDocRecords(snap)
      if (!records.length) return
      this.runSuppressed(() => {
        ed.run(() => {
          ed.store.put(records as never)
        }, { history: 'ignore', ignoreShapeLock: true })
        ed.clearHistory()
      })
      const client = (window as unknown as { tlsync?: { store: unknown; persistIfNeeded?: () => void } }).tlsync
      if (client && client.store === ed.store && typeof client.persistIfNeeded === 'function') client.persistIfNeeded()
    } catch (err) {
      console.warn('[collab] persist local failed', err)
    }
  }

  /**
   * 另存为一块全新的独立本地白板（载入当前画布快照并持久化到该新板的 IndexedDB）。
   * 若当前协同仍在进行，会先干净地结束协同（当前画面已落盘保留），再新建并切换到副本板。
   */
  async saveAsLocalCopy(): Promise<string> {
    const bridge = this.bridge
    const srcEd = (this.isActive() ? this.editor : null) || bridge?.getEditor() || this.editor
    if (!bridge || !srcEd) throw new Error('画布尚未就绪')
    const snapshot = srcEd.store.getStoreSnapshot()
    const pageId = srcEd.getCurrentPageId()
    if (this.isActive()) this.leave('已结束协同并另存副本')
    const now = new Date()
    const name = `协同副本 ${now.getMonth() + 1}-${now.getDate()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    const { boardId } = await bridge.createBoardWithSnapshot(name, snapshot, pageId)
    return boardId
  }

  // 供测试断言使用：当前绑定板 ID 与同步计数
  getDebugInfo() {
    return {
      status: this.status,
      role: this.role,
      sessionId: this.sessionId,
      boundBoardId: this.boundBoardId,
      peerName: this.peerName,
      localName: this.localName,
      channelOpen: this.dc?.readyState === 'open',
    }
  }
}

export const collabManager = new CollabManager()
