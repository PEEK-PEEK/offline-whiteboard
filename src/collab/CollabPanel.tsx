// 多人协同面板（P2P 邀请码/应答码）与对端光标覆盖层
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { collabManager } from './manager'

async function copyText(text: string, fallbackEl?: HTMLTextAreaElement | null): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    if (fallbackEl) {
      fallbackEl.focus()
      fallbackEl.select()
      return document.execCommand('copy')
    }
  } catch {}
  return false
}

export function CollabPanel(props: { onClose: () => void }) {
  const { onClose } = props
  useSyncExternalStore(collabManager.subscribe, collabManager.getVersion)

  const m = collabManager
  const [answerInput, setAnswerInput] = useState('')
  const [inviteInput, setInviteInput] = useState('')
  const [busyHint, setBusyHint] = useState('')
  const [copiedTip, setCopiedTip] = useState('')
  const inviteTaRef = useRef<HTMLTextAreaElement | null>(null)
  const answerTaRef = useRef<HTMLTextAreaElement | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
    }
  }, [onClose])

  const showCopied = (ok: boolean) => {
    setCopiedTip(ok ? '已复制到剪贴板 ✓（也可手动 Ctrl+C 复制框内文字）' : '自动复制受限，请在框内 Ctrl+A 后 Ctrl+C 复制')
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopiedTip(''), 3500)
  }

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setBusyHint(label)
    try { await fn() } catch {} finally { setBusyHint('') }
  }

  const st = m.status
  const isConnected = st === 'connected'
  const canSaveCopy = !!(m.getEditor() && (isConnected || st === 'ended' || st === 'idle'))

  const statusBadgeCls = isConnected ? 'is-ok' : (st === 'error' ? 'is-err' : (m.isActive() ? 'is-busy' : ''))

  return (
    <div className="dsh-modal-mask" data-testid="dsh-collab-mask" onMouseDown={onClose}>
      <div
        className="dsh-modal dsh-collab-panel"
        data-testid="dsh-collab-panel"
        role="dialog"
        aria-modal="true"
        aria-label="多人协同画板"
        onMouseDown={(e) => e.stopPropagation()}
        style={{ width: 'min(560px, 94vw)' }}
      >
        <div className="dsh-modal-head">
          <span>多人协同（双人异地实时共画 · 零服务器）</span>
          <button type="button" className="dsh-modal-close" data-testid="dsh-collab-close" aria-label="关闭" onClick={onClose}>×</button>
        </div>
        <div className="dsh-modal-body">
          {/* 状态行 */}
          <div className="dsh-collab-status-row">
            <span className={'dsh-collab-badge ' + statusBadgeCls} data-testid="dsh-collab-status">{st}</span>
            <span className="dsh-collab-status-text" data-testid="dsh-collab-status-text">{m.statusText}</span>
          </div>
          {m.errorMsg && <div className="dsh-collab-error" data-testid="dsh-collab-error">{m.errorMsg}</div>}

          <div className="dsh-collab-row" style={{ marginTop: 10 }}>
            <label className="dsh-collab-label" htmlFor="dsh-collab-name">我的昵称</label>
            <input
              id="dsh-collab-name"
              className="dsh-collab-input"
              data-testid="dsh-collab-name"
              maxLength={24}
              defaultValue={m.localName}
              onBlur={(e) => { if (e.target.value.trim() && e.target.value.trim() !== m.localName) m.setLocalName(e.target.value) }}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
            />
            {isConnected && (
              <>
                <button type="button" className="dsh-btn" data-testid="dsh-collab-save-copy" disabled={!canSaveCopy} onClick={() => void runAction('正在另存副本…', async () => { await m.saveAsLocalCopy() })}>
                  另存为本地白板
                </button>
                <button type="button" className="dsh-btn dsh-collab-danger" data-testid="dsh-collab-leave" onClick={() => m.leave()}>
                  结束协同
                </button>
              </>
            )}
          </div>

          {isConnected && (
            <div className="dsh-collab-connected-info">
              <div>对方：<b>{m.peerName || '画友'}</b>（彩色光标{nameTag(m.peerName)}已显示在画布上）</div>
              <label className="dsh-collab-check">
                <input type="checkbox" data-testid="dsh-collab-cursors-toggle" checked={m.peerCursorsEnabled} onChange={(e) => m.setPeerCursorsEnabled(e.target.checked)} />
                显示对方彩色光标与昵称
              </label>
              <div className="dsh-collab-tip">提示：双方的笔迹、擦痕、便签实时互相同步；各自的 Ctrl+Z 只撤销自己画的操作。尽量不要同时拖动同一个图形。</div>
            </div>
          )}

          {(st === 'ended' || st === 'error') && (
            <div className="dsh-collab-row" style={{ marginTop: 10 }}>
              <button type="button" className="dsh-btn dsh-btn-primary" data-testid="dsh-collab-restart" onClick={() => m.resetSession()}>重新发起协同</button>
              {canSaveCopy && (
                <button type="button" className="dsh-btn" data-testid="dsh-collab-save-after" onClick={() => void runAction('正在另存副本…', async () => { await m.saveAsLocalCopy() })}>
                  把当前画面另存为新白板
                </button>
              )}
            </div>
          )}

          {!isConnected && st !== 'ended' && (
            <div className="dsh-collab-steps">
              <b>怎么连（全程无需服务器，把两段代码用微信/QQ 互发一下即可）：</b>
              <div>1. <b>房主</b>：点击「在当前白板创建邀请码」→ 把「邀请码」发给朋友。</div>
              <div>2. <b>朋友</b>：在右侧框粘贴邀请码 → 点「生成应答码」→ 把生成的「应答码」发回房主。</div>
              <div>3. <b>房主</b>：在左侧「应答码」框粘贴朋友回传的应答码 → 自动连上开始共画。</div>
            </div>
          )}

          {!isConnected && (
            <div className="dsh-collab-grid2">
              {/* 房主卡片 */}
              <div className="dsh-collab-card">
                <div className="dsh-collab-card-title">① 我是房主（以当前白板开局）</div>
                <div className="dsh-collab-card-tip">将共享你当前这块白板画面；开始前会自动给当前板做一份备份。</div>
                <button
                  type="button"
                  className="dsh-btn dsh-btn-primary"
                  style={{ width: '100%' }}
                  data-testid="dsh-collab-create"
                  disabled={st === 'creating-invite'}
                  onClick={() => void runAction('正在生成邀请码…', async () => { await m.createInvite() })}
                >
                  {st === 'creating-invite' ? '生成中…' : '在当前白板创建邀请码'}
                </button>

                <div className="dsh-collab-field-label">邀请码（复制发给对方）</div>
                <textarea
                  ref={inviteTaRef}
                  className="dsh-collab-code"
                  data-testid="dsh-collab-invite-code"
                  readOnly
                  value={m.inviteCode}
                  placeholder="点击上方按钮后自动生成邀请码"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button
                  type="button"
                  className="dsh-btn"
                  style={{ width: '100%' }}
                  data-testid="dsh-collab-copy-invite"
                  disabled={!m.inviteCode}
                  onClick={() => void copyText(m.inviteCode, inviteTaRef.current).then(showCopied)}
                >复制邀请码</button>

                <div className="dsh-collab-field-label" style={{ marginTop: 10 }}>粘贴对方回传的「应答码」</div>
                <textarea
                  className="dsh-collab-code"
                  data-testid="dsh-collab-answer-input"
                  value={answerInput}
                  placeholder="粘贴对方发来的 WBA1 开头代码"
                  onChange={(e) => setAnswerInput(e.target.value)}
                />
                <button
                  type="button"
                  className="dsh-btn dsh-btn-primary"
                  style={{ width: '100%' }}
                  data-testid="dsh-collab-connect"
                  disabled={!answerInput.trim() || st === 'creating-invite'}
                  onClick={() => void runAction('正在连接…', async () => { await m.acceptAnswer(answerInput); setAnswerInput('') })}
                >连接对方</button>
              </div>

              {/* 加入方卡片 */}
              <div className="dsh-collab-card">
                <div className="dsh-collab-card-title">② 我是朋友（加入房主）</div>
                <div className="dsh-collab-card-tip">会在你的白板列表里<b>新建一块独立的「协同」板</b>，不会覆盖你自己的白板。</div>
                <div className="dsh-collab-field-label">粘贴房主发来的「邀请码」</div>
                <textarea
                  className="dsh-collab-code"
                  data-testid="dsh-collab-join-input"
                  value={inviteInput}
                  placeholder="粘贴房主发来的 WBI1 开头邀请码"
                  onChange={(e) => setInviteInput(e.target.value)}
                />
                <button
                  type="button"
                  className="dsh-btn dsh-btn-primary"
                  style={{ width: '100%' }}
                  data-testid="dsh-collab-gen-answer"
                  disabled={!inviteInput.trim() || st === 'creating-answer'}
                  onClick={() => void runAction('正在生成应答码…', async () => { await m.createAnswer(inviteInput) })}
                >
                  {st === 'creating-answer' ? '生成中…' : '生成应答码'}
                </button>

                <div className="dsh-collab-field-label" style={{ marginTop: 10 }}>应答码（复制发回给房主）</div>
                <textarea
                  ref={answerTaRef}
                  className="dsh-collab-code"
                  data-testid="dsh-collab-answer-code"
                  readOnly
                  value={m.answerCode}
                  placeholder="生成后自动显示，复制发回房主即可"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button
                  type="button"
                  className="dsh-btn"
                  style={{ width: '100%' }}
                  data-testid="dsh-collab-copy-answer"
                  disabled={!m.answerCode}
                  onClick={() => void copyText(m.answerCode, answerTaRef.current).then(showCopied)}
                >复制应答码</button>
              </div>
            </div>
          )}

          {m.isActive() && !isConnected && (
            <div className="dsh-collab-row" style={{ marginTop: 10 }}>
              <button type="button" className="dsh-btn" data-testid="dsh-collab-cancel-wait" onClick={() => m.resetSession()}>取消本次连接</button>
            </div>
          )}

          {(busyHint || copiedTip) && (
            <div className="dsh-collab-tip-row">
              {busyHint && <span data-testid="dsh-collab-busy">{busyHint}</span>}
              {copiedTip && <span className="dsh-collab-copied">{copiedTip}</span>}
            </div>
          )}

          <div className="dsh-collab-footer-note">
            连接走 WebRTC P2P 点对点加密通道（打洞需借助公共 STUN：Cloudflare / Google；若遇严格校园网/企业 NAT 打洞失败，可重试或双方换手机热点）。关闭本面板不会断开协同，重新从菜单进入可查看状态或结束协同。
          </div>
        </div>
      </div>
    </div>
  )
}

function nameTag(n: string): string {
  return n ? `（${n}）` : ''
}

/** 对端彩色光标覆盖层：只订阅 presence 事件（不触发面板/App 重渲染），rAF 同步相机平移缩放 */
export function CollabPeerCursors() {
  const ref = useRef<HTMLDivElement | null>(null)
  const tagRef = useRef<HTMLSpanElement | null>(null)
  const arrowRef = useRef<SVGSVGElement | null>(null)

  useEffect(() => {
    let raf = 0
    let stopped = false
    const update = () => {
      if (stopped) return
      raf = 0
      const el = ref.current
      const c = collabManager.cursor
      const ed = collabManager.getEditor()
      const show = !!el && c.visible && collabManager.peerCursorsEnabled && (Date.now() - c.updatedAt < 20000) && !!ed
      if (!el) return
      if (!show || !ed) {
        el.style.display = 'none'
      } else {
        try {
          const s = ed.pageToScreen({ x: c.x, y: c.y })
          el.style.display = 'block'
          el.style.transform = `translate(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px)`
          el.style.opacity = (Date.now() - c.updatedAt > 6000) ? '0.45' : '1'
          if (tagRef.current) {
            tagRef.current.textContent = (collabManager.peerName || '画友') + (c.pointing ? ' ✏️' : '')
            tagRef.current.style.backgroundColor = collabManager.peerColor
          }
          if (arrowRef.current) {
            const paths = arrowRef.current.querySelectorAll('path')
            paths.forEach((p) => { p.style.fill = collabManager.peerColor })
          }
        } catch {
          el.style.display = 'none'
        }
      }
      // 有可见光标时持续轻量循环以跟随本机相机平移；不可见时停止循环
      if (collabManager.peerCursorsEnabled && collabManager.isActive() && Date.now() - c.updatedAt < 20000) {
        raf = requestAnimationFrame(update)
      }
    }
    const schedule = () => {
      if (!raf && !stopped) raf = requestAnimationFrame(update)
    }
    const unsubP = collabManager.subscribePresence(schedule)
    const unsubV = collabManager.subscribe(schedule)
    schedule()
    return () => {
      stopped = true
      unsubP()
      unsubV()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [])

  return (
    <div ref={ref} className="dsh-peer-cursor" data-testid="dsh-collab-peer-cursor" style={{ display: 'none' }} aria-hidden="true">
      <svg ref={arrowRef} width="20" height="20" viewBox="0 0 24 24" style={{ filter: 'drop-shadow(0 1px 2px rgba(0,0,0,.35))' }}>
        <path d="M4 3l7.5 17 2.6-7.2L21 10z" fill="#e5484d" stroke="#fff" strokeWidth="1.5" strokeLinejoin="round" />
      </svg>
      <span ref={tagRef} className="dsh-peer-cursor-tag">画友</span>
    </div>
  )
}
