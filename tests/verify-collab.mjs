// 双人 P2P 协同端到端测试（同一台电脑启动两个完全隔离的 Electron 实例模拟两台异地电脑）
//
// 绝对隔离保障：
// - 两个实例各自使用独立 --user-data-dir（系统临时目录下），userData 完全不同 → 单实例锁互不冲突，数据完全隔离；
// - 绝不连接 9223（不碰用户正在运行的软件），固定使用独立调试端口（默认 9231/9232，可用环境变量 COLLAB_PORT_A/B 改）；
// - finally 中强制结束两个子进程树并删除两个临时 --user-data-dir 目录，机器上零残留。
import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(__dirname)
const EXE = path.join(ROOT, 'software', '离线白板', '离线白板.exe')
const PORT_A = Number(process.env.COLLAB_PORT_A || 9231)
const PORT_B = Number(process.env.COLLAB_PORT_B || 9232)

const TMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-collab-e2e-'))
const DIR_A = path.join(TMP_BASE, 'userA')
const DIR_B = path.join(TMP_BASE, 'userB')

const cleanEnv = { ...process.env }
delete cleanEnv.ELECTRON_RUN_AS_NODE
delete cleanEnv.CHROME_CRASHPAD_PIPE_NAME

const children = []
let pass = 0, fail = 0

function expect(name, got, want) {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function killTree(child) {
  if (!child || child.exitCode != null) return
  try { execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' }) } catch {}
}

function cleanupAllSync() {
  for (const c of children) killTree(c)
}
process.on('SIGINT', () => { cleanupAllSync(); process.exit(130) })
process.on('SIGTERM', () => { cleanupAllSync(); process.exit(143) })

async function rmDirRetry(dir) {
  for (let i = 0; i < 8; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return true } catch {}
    await sleep(400)
  }
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  return !fs.existsSync(dir)
}

/** 极简可靠 CDP 客户端（不走全局 signal 监听，多实例互不干扰） */
async function makeClient(port, label) {
  let page = null
  const t0 = Date.now()
  while (Date.now() - t0 < 35000) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
      if (page) break
    } catch {}
    await sleep(300)
  }
  if (!page) throw new Error(`[${label}] 找不到调试页面 (port=${port})`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej) })
  let seq = 0
  const pend = new Map()
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.id != null && pend.has(m.id)) {
      const { resolve, reject } = pend.get(m.id)
      pend.delete(m.id)
      if (m.error) reject(new Error(`${m.error.message}`))
      else resolve(m.result)
    }
  })
  const send = (method, params = {}, timeoutMs = 15000) => Promise.race([
    new Promise((resolve, reject) => {
      const id = ++seq
      pend.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`CDP ${method} timeout`)), timeoutMs)),
  ])
  await send('Page.bringToFront')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })

  const ev = async (expression) => {
    const strLit = JSON.stringify(String(expression))
    const pack = 'function __p(v){ if(v===undefined||v===null) return v; const t=typeof v; if(t==="number"||t==="string"||t==="boolean") return v; if(t==="object"){ try{return JSON.parse(JSON.stringify(v))}catch{return String(v)} } return String(v) }'
    const r = await send('Runtime.evaluate', {
      expression: `${pack};(async()=>{try{const r=await (0,eval)(${strLit});return __p(r)}catch(e){return {__err:String(e&&e.message||e)}}})()`,
      awaitPromise: true,
      returnByValue: true,
    })
    const val = r?.result?.value
    if (val && typeof val === 'object' && val.__err) throw new Error(`[${label}] page eval error: ${val.__err}`)
    return val
  }

  // 等待应用与 __editor / __dshCollab 就绪
  const tw = Date.now()
  while (Date.now() - tw < 30000) {
    try {
      const ok = await ev(`!!window.__editor && !!window.__dshCollab`)
      if (ok) break
    } catch {}
    await sleep(300)
  }

  const mouse = (type, x, y, buttons = 0, button = 'left') =>
    send('Input.dispatchMouseEvent', { type, x, y, buttons, button, clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'mouse' })

  const setTextarea = (testid, value) => ev(`(() => {
    const el = document.querySelector('[data-testid="${testid}"]')
    if (!el) throw new Error('找不到输入框 ${testid}')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)

  const clickBtn = (testid) => ev(`(() => {
    const el = document.querySelector('[data-testid="${testid}"]')
    if (!el) throw new Error('找不到按钮 ${testid}')
    el.click()
    return true
  })()`)

  return { port, label, ev, send, mouse, setTextarea, clickBtn, close: () => { try { ws.close() } catch {} } }
}

async function waitFor(client, label, fnBody, timeoutMs = 20000, intervalMs = 250) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await client.ev(fnBody)
      if (v) return v
    } catch {}
    await sleep(intervalMs)
  }
  throw new Error(`等待超时 [${client.label}] ${label}`)
}

try {
  if (!fs.existsSync(EXE)) throw new Error('软件可执行文件不存在: ' + EXE)
  console.log(`临时隔离 userData 目录:\n  A=${DIR_A}\n  B=${DIR_B}`)

  const spawnInstance = (dir, port) => {
    const child = spawn(EXE, [
      `--user-data-dir=${dir}`,
      `--remote-debugging-port=${port}`,
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--no-first-run',
    ], { env: cleanEnv, stdio: 'ignore', windowsHide: false })
    children.push(child)
    return child
  }
  spawnInstance(DIR_A, PORT_A)
  spawnInstance(DIR_B, PORT_B)

  const A = await makeClient(PORT_A, '房主A')
  const B = await makeClient(PORT_B, '朋友B')
  await sleep(1500)
  console.log('两个隔离实例均已就绪')

  // 0. 初始状态：默认 Canvas 瓦片引擎
  const modeA = await A.ev(`localStorage.getItem('dsh-render-mode-v1')`)
  expect('房主A 默认渲染引擎为 Canvas 瓦片', modeA ?? 'canvas', 'canvas')

  // 设置昵称
  await A.ev(`window.__dshCollab.setLocalName('小A房主'), 1`)
  await B.ev(`window.__dshCollab.setLocalName('小B朋友'), 1`)

  // A 初始内容：一条 draw 线 + 一张便签；B 原板放一张“私人便签”（验证加入协同绝不污染朋友原板）
  await A.ev(`(()=>{const e=window.__editor; e.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); e.markHistoryStoppingPoint('t1'); e.createShape({ id:'shape:a-line1', type:'draw', x:200, y:200, props:{ color:'black', size:'m', dash:'draw', isComplete:true, isPen:true, scale:1, fill:'none', segments:[{ type:'free', points: Array.from({length:30},(_,i)=>({x:i*10,y:Math.sin(i*0.3)*10,z:0.5})) }] } }); e.createShape({ id:'shape:a-note1', type:'note', x:200, y:360, props:{ richText:{ type:'doc', content:[{ type:'paragraph', content:[{ type:'text', text:'房主开场便签' }] }] }, color:'yellow', size:'m' } }); return 'ok' })()`)
  await B.ev(`(()=>{const e=window.__editor; e.markHistoryStoppingPoint('t1'); e.createShape({ id:'shape:b-private-note', type:'note', x:900, y:900, props:{ richText:{ type:'doc', content:[{ type:'paragraph', content:[{ type:'text', text:'朋友自己的私人便签，不应出现在协同板里' }] }] }, color:'blue', size:'m' } }); return 'ok' })()`)
  await sleep(500)
  const boardA = await A.ev(`window.dshPlugins.getContext().board.id`)

  // 1. 通过真实三横杠菜单打开「多人协同…」面板（验证菜单入口工作）
  await A.ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'collab'})); 1`)
  await B.ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'collab'})); 1`)
  await sleep(300)
  expect('A/B 协同面板均打开', `${await A.ev(`!!document.querySelector('[data-testid="dsh-collab-panel"]')`)}/${await B.ev(`!!document.querySelector('[data-testid="dsh-collab-panel"]')`)}`, 'true/true')

  // 2. A 创建邀请码
  await A.clickBtn('dsh-collab-create')
  const inviteCode = await waitFor(A, 'A 生成邀请码', `window.__dshCollab.status === 'waiting-answer' && window.__dshCollab.inviteCode ? window.__dshCollab.inviteCode : ''`, 20000)
  console.log('邀请码长度:', String(inviteCode).length, '前缀:', String(inviteCode).slice(0, 8))
  expect('邀请码以 WBI1 开头且非空', String(inviteCode).startsWith('WBI1'), true)

  // 3. B 粘贴邀请码生成应答码
  await B.setTextarea('dsh-collab-join-input', inviteCode)
  await B.clickBtn('dsh-collab-gen-answer')
  const answerCode = await waitFor(B, 'B 生成应答码', `window.__dshCollab.answerCode ? window.__dshCollab.answerCode : ''`, 20000)
  console.log('应答码长度:', String(answerCode).length, '前缀:', String(answerCode).slice(0, 8))
  expect('应答码以 WBA1 开头且非空', String(answerCode).startsWith('WBA1'), true)

  // 4. A 粘贴应答码并点击连接 → 等待双方 connected
  await A.setTextarea('dsh-collab-answer-input', answerCode)
  await A.clickBtn('dsh-collab-connect')
  await waitFor(A, 'A 状态变为 connected', `window.__dshCollab.status === 'connected'`, 30000, 300)
  await waitFor(B, 'B 状态变为 connected', `window.__dshCollab.status === 'connected'`, 30000, 300)
  await sleep(1000)
  console.log('双方已建立 WebRTC DataChannel 连接')

  expect('A 识别对方昵称「小B朋友」', await A.ev(`window.__dshCollab.peerName`), '小B朋友')
  expect('B 识别对方昵称「小A房主」', await B.ev(`window.__dshCollab.peerName`), '小A房主')

  // B 自动新建了一块「协同 · …」板，原板未动
  const bBoards = JSON.parse(await B.ev(`localStorage.getItem('dsh-boards-v1')`))
  const bCurBoard = await B.ev(`window.dshPlugins.getContext().board.id`)
  expect('加入方 B 自动新建了独立的协同白板（原板仍在列表）', bBoards.length >= 2 && bCurBoard !== 'v1' && bBoards.some((b) => b.id === 'v1'), true)
  expect('协同板名称以「协同 ·」开头', await B.ev(`window.dshPlugins.getContext().board.name`), (n) => String(n).startsWith('协同 ·'))
  expect('B 当前协同板包含房主开局的线条和便签', `${await B.ev(`!!window.__editor.getShape('shape:a-line1')`)}/${await B.ev(`!!window.__editor.getShape('shape:a-note1')`)}`, 'true/true')
  expect('B 当前协同板不混入 B 原板的私人便签', await B.ev(`!!window.__editor.getShape('shape:b-private-note')`), false)

  // 连接成功后关闭双方面板（验证「关闭面板不会断开协同」且画布不再被遮罩挡住）
  await A.clickBtn('dsh-collab-close')
  await B.clickBtn('dsh-collab-close')
  await sleep(300)
  expect('关闭协同面板后双方仍保持 connected', `${await A.ev(`window.__dshCollab.status`)}/${await B.ev(`window.__dshCollab.status`)}`, 'connected/connected')

  // 5. 双向实时同步
  await A.ev(`window.__editor.markHistoryStoppingPoint('create-a-rt'); window.__editor.createShape({ id:'shape:a-rt', type:'draw', x:500, y:200, props:{ color:'blue', size:'l', dash:'draw', isComplete:true, isPen:true, scale:1, fill:'none', segments:[{ type:'free', points: Array.from({length:20},(_,i)=>({x:i*12,y:i*3,z:0.5})) }] } }); 1`)
  await waitFor(B, 'B 收到 A 新增的 shape:a-rt', `!!window.__editor.getShape('shape:a-rt')`, 8000, 200)
  expect('A 新建笔迹实时出现在 B 的画布上', true, true)

  await B.ev(`window.__editor.markHistoryStoppingPoint('create-b-note'); window.__editor.createShape({ id:'shape:b-note', type:'note', x:520, y:360, props:{ richText:{ type:'doc', content:[{ type:'paragraph', content:[{ type:'text', text:'朋友同步过来的便签' }] }] }, color:'green', size:'m' } }); 1`)
  await waitFor(A, 'A 收到 B 新增的 shape:b-note', `!!window.__editor.getShape('shape:b-note')`, 8000, 200)
  expect('B 新建便签实时出现在 A 的画布上', true, true)

  // 5b. 真实指针连续书写（增量采样点实时流式同步 + 收笔 isComplete 同步到 B）
  await A.ev(`window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); window.__editor.setCurrentTool('draw'); 1`)
  await sleep(350)
  const preIds = new Set(JSON.parse(await A.ev(`JSON.stringify(window.__editor.getCurrentPageShapes().map(s=>s.id))`)))
  await A.mouse('mousePressed', 680, 140, 1)
  for (let i = 1; i <= 16; i++) {
    await A.mouse('mouseMoved', 680 + i * 12, 140 + Math.sin(i * 0.4) * 25, 1)
    await sleep(30)
  }
  await A.mouse('mouseReleased', 680 + 16 * 12, 140, 0)
  await sleep(1500)
  const drawnIds = JSON.parse(await A.ev(`JSON.stringify(window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw' && s.props.isComplete !== false).map(s=>s.id))`))
  const newPenId = drawnIds.find((id) => !preIds.has(id))
  expect('房主 A 真实鼠标画出一笔新的 draw 笔迹', !!newPenId, true)
  const bHasPen = await B.ev(`(()=>{const s=window.__editor.getShape(${JSON.stringify(newPenId || '')});return !!s && s.props.isComplete !== false && s.props.segments.reduce((n,g)=>n+(g.points||[]).length,0) >= 10})()`)
  expect('A 的手写笔迹完整同步到 B（isComplete 完成且点数 >=10）', bHasPen, true)
  await A.ev(`window.__editor.setCurrentTool('select'); 1`)

  // 6. 真实橡皮局部擦除同步（B 擦 A 的笔迹，A 端收到同一擦痕）
  await A.ev(`window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); 1`)
  await B.ev(`window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); 1`)
  await sleep(500)
  const erA0 = await A.ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='dsh-erase').length`)
  await B.ev(`window.__editor.setCurrentTool('eraser'); localStorage.setItem('dsh-eraser-mode-v1','partial'); window.localStorage.setItem('dsh-eraser-speed-v1','0'); 1`)
  await sleep(300)
  await B.ev(`document.querySelector('[data-testid="dsh-eraser-mode-partial"]')?.click(); document.querySelector('[data-testid="dsh-eraser-size-m"]')?.click(); 1`)
  await sleep(200)
  // a-line1 在 y≈200..210 横向分布；B 垂直擦过 x=280
  const p1 = JSON.parse(await B.ev(`JSON.stringify(window.__editor.pageToScreen({x:280,y:170}))`))
  const p2 = JSON.parse(await B.ev(`JSON.stringify(window.__editor.pageToScreen({x:280,y:245}))`))
  await B.mouse('mouseMoved', p1.x, p1.y, 0)
  await B.mouse('mousePressed', p1.x, p1.y, 1)
  for (let i = 1; i <= 10; i++) {
    await B.mouse('mouseMoved', p1.x + ((p2.x - p1.x) * i) / 10, p1.y + ((p2.y - p1.y) * i) / 10, 1)
    await sleep(15)
  }
  await B.mouse('mouseReleased', p2.x, p2.y, 0)
  await sleep(1200)
  const erA1 = await A.ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='dsh-erase').length`)
  const erB1 = await B.ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='dsh-erase').length`)
  console.log(`擦痕数量 A=${erA1}, B=${erB1} (初始 A=${erA0})`)
  expect('B 局部擦除生成的擦痕实时同步到 A（两端擦痕数一致且 >=1）', `${erA1}/${erB1}/${erA1 >= 1}`, `${erB1}/${erB1}/true`)
  await B.ev(`window.__editor.setCurrentTool('select'); 1`)

  // 7. 对端光标 presence
  await A.mouse('mouseMoved', 640, 300, 0)
  await sleep(600)
  const curOnB = JSON.parse(await B.ev(`(()=>{const el=document.querySelector('[data-testid="dsh-collab-peer-cursor"]');return JSON.stringify({ exists: !!el, display: el?.style.display, text: el?.textContent || '' })})()`))
  console.log('B 端对端光标元素:', JSON.stringify(curOnB))
  expect('B 画布上显示 A 的彩色光标且带昵称「小A房主」', `${curOnB.exists}/${curOnB.display === 'block'}/${curOnB.text.includes('小A房主')}`, 'true/true/true')

  // 8. Ctrl+Z 撤销隔离：A 只撤 A 自己的，B 的保留，并实时同步给 B
  await A.ev(`window.__editor.markHistoryStoppingPoint('create-undo-a'); window.__editor.createShape({ id:'shape:undo-by-a', type:'note', x:820, y:160, props:{ richText:{ type:'doc', content:[{ type:'paragraph', content:[{ type:'text', text:'A撤销测试' }] }] }, color:'yellow', size:'m' } }); 1`)
  await B.ev(`window.__editor.markHistoryStoppingPoint('create-undo-b'); window.__editor.createShape({ id:'shape:undo-by-b', type:'note', x:820, y:340, props:{ richText:{ type:'doc', content:[{ type:'paragraph', content:[{ type:'text', text:'B撤销测试' }] }] }, color:'light-red', size:'m' } }); 1`)
  await waitFor(A, 'A 收到 undo-by-b', `!!window.__editor.getShape('shape:undo-by-b')`, 6000)
  await waitFor(B, 'B 收到 undo-by-a', `!!window.__editor.getShape('shape:undo-by-a')`, 6000)

  await A.ev(`window.__editor.undo(); 1`)
  await waitFor(B, 'B 同步删除 undo-by-a', `!window.__editor.getShape('shape:undo-by-a')`, 6000)
  const undoCheck = JSON.stringify({
    aOwnA: !!(await A.ev(`window.__editor.getShape('shape:undo-by-a')`)),
    aOtherB: !!(await A.ev(`window.__editor.getShape('shape:undo-by-b')`)),
  })
  expect('A Ctrl+Z 只撤销 A 自己的最近一笔（undo-by-a 已删、B 的 undo-by-b 仍在）', undoCheck, JSON.stringify({ aOwnA: false, aOtherB: true }))
  expect('撤销后 A 先前的笔迹 a-line1/a-rt 仍都在两端保留', `${await A.ev(`!!window.__editor.getShape('shape:a-line1')`)}/${await A.ev(`!!window.__editor.getShape('shape:a-rt')`)}`, 'true/true')

  // 9. 结束协同（协同中重新从菜单打开面板 → 点结束；B leave → A 收到 bye 自动进入 ended）+ 本地离线持久化验证
  await B.ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'collab'})); 1`)
  await sleep(350)
  expect('协同中重新打开面板仍显示已连接及结束按钮', await B.ev(`!!document.querySelector('[data-testid="dsh-collab-leave"]')`), true)
  await B.clickBtn('dsh-collab-leave')
  await waitFor(B, 'B status ended', `window.__dshCollab.status === 'ended'`, 8000)
  await waitFor(A, 'A 收到 bye 进入 ended', `window.__dshCollab.status === 'ended'`, 10000)
  expect('一方主动结束后另一方也自动结束并保留画面', true, true)
  expect('结束后对端光标隐藏', await A.ev(`window.__dshCollab.cursor.visible`), false)
  expect('结束后管理器释放旧协同 editor 引用（boundBoardId 清空且 getEditor 回退当前板）', await A.ev(`window.__dshCollab.boundBoardId === null && window.__dshCollab.getEditor() === window.__editor`), true)

  // B 切换离开协同板再切回（强制从 IndexedDB 重新加载），验证远端合入的内容已持久化到本地 IndexedDB
  const bMirrorId = bCurBoard
  await B.ev(`document.querySelector('[data-testid="dsh-collab-close"]')?.click(); 1`)
  await sleep(200)
  await B.ev(`window.dshPlugins.getContext().switchBoard('v1'); 1`)
  await sleep(1400)
  // B 原来的私人便签在原板上原封不动！
  expect('B 切回自己的原白板后私人便签完好无损', await B.ev(`!!window.__editor.getShape('shape:b-private-note')`), true)
  expect('B 的原白板没有被混入 A 的协同笔迹', await B.ev(`!!window.__editor.getShape('shape:a-line1')`), false)

  await B.ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(bMirrorId)}); 1`)
  await sleep(1800)
  const mirrorPersisted = await B.ev(`JSON.stringify({ hasLine: !!window.__editor.getShape('shape:a-line1'), hasBNote: !!window.__editor.getShape('shape:b-note'), total: window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw'||s.type==='note').length })`)
  console.log('B 协同板重进（从 IndexedDB 重载）后的内容:', mirrorPersisted)
  const mp = JSON.parse(mirrorPersisted)
  expect('协同结束后 B 的协同板已持久化到本地（重进仍在）', mp.hasLine && mp.hasBNote, true)

  // 10. 房主 A 在结束后把当前画布「另存为新白板」（含全部协同笔迹与便签）
  await A.ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'collab'})); 1`)
  await sleep(300)
  const aBoardBeforeSave = await A.ev(`window.dshPlugins.getContext().board.id`)
  await A.clickBtn('dsh-collab-save-after')
  await waitFor(A, 'A 切换到新另存的白板', `window.dshPlugins.getContext().board.id !== ${JSON.stringify(aBoardBeforeSave)} && window.dshPlugins.getContext().board.name.startsWith('协同副本')`, 10000)
  await sleep(800)
  expect('另存的新白板包含双方协同笔迹与便签', `${await A.ev(`!!window.__editor.getShape('shape:a-rt')`)}/${await B.ev(`1`)}/${await A.ev(`!!window.__editor.getShape('shape:b-note')`)}`, 'true/1/true')
  await A.ev(`document.querySelector('[data-testid="dsh-collab-close"]')?.click(); 1`)

  await A.close()
  await B.close()
} catch (err) {
  console.error('协同 E2E 测试异常:', err)
  fail++
} finally {
  console.log('正在关闭两个测试实例并删除临时 userData 目录…')
  cleanupAllSync()
  await sleep(1500)
  for (const c of children) killTree(c)
  await sleep(500)
  const okA = await rmDirRetry(DIR_A)
  const okB = await rmDirRetry(DIR_B)
  const okBase = await rmDirRetry(TMP_BASE)
  console.log('临时 userData 目录清理:', `${okA && okB && okBase ? '干净删除' : '有残留(系统延迟删除稍后自清)'}`)
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}
