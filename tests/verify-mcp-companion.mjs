// MCP 一站式实时白板对话（companion_* 动作）端到端测试
// 验证：任意 Agent（包括无视觉模型）只通过 whiteboard_canvas 一个工具即可完成
// 「打开开关提示 → 启动 AI 光标 → 用户手写被识别为 text → Agent 回复文字自动选位逐字打出 → 打字中继续监听 → 停止清理」。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(__dirname)
// 测试同步进软件 resources 目录的那份 MCP（与 DSH 实际加载的一致）
const MCP_PACKAGED = path.join(ROOT, 'software', '离线白板', 'resources', 'app', 'agent', 'whiteboard-mcp.mjs')
const MCP_FILE = fs.existsSync(MCP_PACKAGED) ? MCP_PACKAGED : path.join(ROOT, 'agent', 'whiteboard-mcp.mjs')

const ctx = await connect({ port: Number(process.env.WB_DEBUG_PORT || 9223) })
const { ev, send, sleep } = ctx
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got).slice(0, 300)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)}`)
}

await preparePixelEnvironment(ctx)

let agentDir = ''
let aiOriginallyOn = false
let mcpChild = null
let reqSeq = 1
const pendingRpc = new Map()
let mcpBuf = ''

function startMcp() {
  mcpChild = spawn(process.execPath, [MCP_FILE, '--dir', agentDir], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  mcpChild.stdout.on('data', (d) => {
    mcpBuf += d.toString('utf8')
    let idx
    while ((idx = mcpBuf.indexOf('\n')) >= 0) {
      const line = mcpBuf.slice(0, idx).trim()
      mcpBuf = mcpBuf.slice(idx + 1)
      if (!line) continue
      try {
        const msg = JSON.parse(line)
        if (msg.id !== undefined && pendingRpc.has(msg.id)) {
          const { resolve, timer } = pendingRpc.get(msg.id)
          pendingRpc.delete(msg.id)
          clearTimeout(timer)
          resolve(msg)
        }
      } catch {}
    }
  })
  rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mcp-companion-test', version: '1' } })
}

function rpc(method, params, timeoutMs = 40000) {
  return new Promise((resolve, reject) => {
    const id = reqSeq++
    const timer = setTimeout(() => { pendingRpc.delete(id); reject(new Error('MCP RPC timeout: ' + method)) }, timeoutMs)
    pendingRpc.set(id, { resolve, timer })
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}

function notify(method, params) {
  try { mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n') } catch {}
}

async function callTool(toolArgs, timeoutMs = 60000) {
  const r = await rpc('tools/call', { name: 'whiteboard_canvas', arguments: toolArgs }, timeoutMs)
  const txt = r?.result?.content?.find((c) => c.type === 'text')?.text || '{}'
  try { return JSON.parse(txt) } catch { return { raw: txt } }
}

const setAiEnabled = async (wantOn) => {
  let cur = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
  if (cur !== wantOn) {
    if (!(await ev(`!!document.querySelector('[data-testid="dsh-agent-toggle"]')`))) {
      await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
      await sleep(400)
    }
    await ev(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.click(); 1`)
    await sleep(900)
    cur = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
  }
  if (await ev(`!!document.querySelector('[data-testid="dsh-board-panel"]')`)) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await sleep(250)
  }
  return cur
}

try {
  agentDir = String((await ev(`window.dshDesktop.getAgentDir()`)).dir)
  aiOriginallyOn = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)

  startMcp()
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  notify('notifications/initialized', {})

  const list = await rpc('tools/list', {})
  const wbTool = (list?.result?.tools || []).find((t) => t.name === 'whiteboard_canvas')
  const enumVals = wbTool?.inputSchema?.properties?.action?.enum || []
  expect('MCP 工具 action 枚举包含全部 companion_* 动作',
    ['companion_start', 'companion_next', 'companion_reply', 'companion_stop', 'companion_status'].every((a) => enumVals.includes(a)), true)
  expect('MCP 工具描述包含「跟我一起用这个画板」触发说明', String(wbTool?.description || '').includes('跟我一起用这个画板'), true)

  // 1) AI 协作关闭时调 companion_start → 友好提示用户开开关，不擅自打开
  await setAiEnabled(false)
  const offStart = await callTool({ action: 'companion_start' })
  expect('AI 协作关闭时 companion_start 返回 needUserToggle 引导而非报错崩溃', offStart.ok === false && offStart.needUserToggle === true, true)
  expect('未擅自替用户开启 AI 协作开关', await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`), false)

  await withTempBoard(ctx, async () => {
    // 2) 开启 AI 协作后启动实时对话
    await setAiEnabled(true)
    const st = await callTool({ action: 'companion_start' }, 45000)
    expect('companion_start 启动成功并返回 loop 指南', st.ok === true && st.active === true, true)
    await sleep(1200)
    const cursorOn = await ev(`(() => { const el = document.querySelector('[data-testid="dsh-ai-peer-cursor"]'); return !!el && el.style.display !== 'none' })()`)
    expect('白板上出现 AI 伙伴光标', cursorOn, true)

    // 3) 模拟用户手写一段笔迹（鼠标真实落笔）并 companion_next 拿识别结果
    await ev(`window.__editor.setCurrentTool('draw'); 1`)
    const nextPromise = callTool({ action: 'companion_next', timeout_ms: 25000 }, 40000)
    await sleep(800)
    // 画一个简笔小太阳（圆 + 射线，让视觉模型容易描述成图）
    for (let s = 0; s < 6; s++) {
      const pts = []
      if (s === 0) {
        for (let i = 0; i <= 36; i++) { const a = (i / 36) * Math.PI * 2; pts.push([500 + Math.cos(a) * 45, 420 + Math.sin(a) * 45]) }
      } else {
        const a = (s / 5) * Math.PI * 2
        pts.push([500 + Math.cos(a) * 60, 420 + Math.sin(a) * 60], [500 + Math.cos(a) * 85, 420 + Math.sin(a) * 85])
      }
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pts[0][0], y: pts[0][1], button: 'left', clickCount: 1, buttons: 1 })
      for (let k = 1; k < pts.length; k++) {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pts[k][0], y: pts[k][1], button: 'left', buttons: 1 })
        await sleep(12)
      }
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pts[pts.length - 1][0], y: pts[pts.length - 1][1], button: 'left', clickCount: 1, buttons: 0 })
      await sleep(40)
    }
    const t0 = Date.now()
    const turn = await nextPromise
    console.log(`MCP companion_next 返回（从启动 next 算含用户手绘耗时 ${Date.now() - t0}ms）:`, JSON.stringify({ timeout: turn.timeout, text: turn.text, kind: turn.kind }))
    expect('用户写完停笔后 companion_next 自动唤醒且 timeout=false', turn.ok === true && turn.timeout === false, true)
    expect('companion_next 直接返回非空文字/描述（Agent 无需视觉模型即可接话）', typeof turn.text === 'string' && turn.text.length > 0, true)

    // 4) companion_reply 不传坐标自动选位写出回答
    const replyText = '收到啦！这是我们的实时对话测试回答。'
    const rep = await callTool({ action: 'companion_reply', text: replyText })
    expect('companion_reply 返回 ok=true 且无需传坐标', rep.ok === true, true)
    await sleep(2800)
    const checkReply = JSON.parse(await ev(`(() => {
      const ed = window.__editor
      const ts = ed.getCurrentPageShapes().filter(s => s.type === 'text' && s.meta?.dshAgent?.kind === 'reply-text')
      const hit = ts.find(s => (s.props.richText?.content || []).some(p => (p.content || []).map(c => c.text || '').join('').includes('实时对话测试回答')))
      const vp = ed.getViewportPageBounds()
      if (!hit) return JSON.stringify({ found: false, count: ts.length })
      const b = ed.getShapePageBounds(hit.id)
      return JSON.stringify({ found: true, intersectsVp: b.maxX > vp.minX && b.minX < vp.maxX && b.maxY > vp.minY && b.minY < vp.maxY, y: b.minY })
    })()`))
    expect('AI 回答完整出现在画布上且自动落在当前屏幕可视范围内', checkReply.found && checkReply.intersectsVp === true, true)

    // 5) 打字播放进行中立即调 companion_next（并发聆听不冲突）
    await callTool({ action: 'companion_reply', text: '第二轮回复用来验证打字期间后台能同时长轮询听用户说话而互不阻塞，长度足够打两秒。' })
    await sleep(150)
    const overlapNext = await callTool({ action: 'companion_next', timeout_ms: 2500 }, 10000)
    expect('AI 打字播放期间 companion_next 可同时等待用户输入不冲突', overlapNext.ok === true && typeof overlapNext.timeout === 'boolean', true)

    // 5b) 审查回归 C：客户端中途断开 companion_next（如 MCP 超时掐断）→ 孤儿轮询不得消费后续用户消息，新连接必须能收到
    const infoBridge = JSON.parse(fs.readFileSync(path.join(agentDir, 'ai-companion-bridge.json'), 'utf8'))
    const ac = new AbortController()
    const orphanFetch = fetch(`http://127.0.0.1:${infoBridge.port}/next-turn?t=${encodeURIComponent(infoBridge.token)}&timeoutMs=30000&quietMs=800`, { signal: ac.signal }).catch(() => null)
    await sleep(700)
    ac.abort() // 模拟 DSH MCP 客户端超时中止请求
    await sleep(600) // 等守护进程感知 res close 并退出循环

    await ev(`window.__editor.setCurrentTool('draw'); 1`)
    const strokePts = [[260, 560], [320, 610], [390, 555], [460, 605], [530, 560]]
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: strokePts[0][0], y: strokePts[0][1], button: 'left', clickCount: 1, buttons: 1 })
    for (let k = 1; k < strokePts.length; k++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: strokePts[k][0], y: strokePts[k][1], button: 'left', buttons: 1 })
      await sleep(35)
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: strokePts[strokePts.length - 1][0], y: strokePts[strokePts.length - 1][1], button: 'left', clickCount: 1, buttons: 0 })
    await orphanFetch

    // 5c) 单飞约束：一个 next 还在长轮询时并发第二个应快速返回 another-next-in-flight，不抢同一批消息
    const firstNext = callTool({ action: 'companion_next', timeout_ms: 15000 }, 30000)
    await sleep(500)
    const secondNext = await callTool({ action: 'companion_next', timeout_ms: 15000 }, 10000)
    expect('并发第二个 companion_next 返回明确的 another-next-in-flight 而不抢占队列',
      secondNext.ok === false && secondNext.error === 'another-next-in-flight', true)

    // 第一个挂着的 next 应当收到刚才断开期间写的那批（若被旧死请求吃了，这里就会 timeout:true）
    const afterAbortTurn = await firstNext
    console.log('断连后首轮回放结果:', JSON.stringify({ timeout: afterAbortTurn.timeout, text: afterAbortTurn.text, turnSeq: afterAbortTurn.turnSeq }))
    expect('客户端断开后用户写的消息不丢失（下一个活跃 next 能拿到）', afterAbortTurn.ok === true && afterAbortTurn.timeout === false, true)

    // 6) companion_stop 清理
    const stopR = await callTool({ action: 'companion_stop' })
    expect('companion_stop 返回成功', stopR.ok === true, true)
    await sleep(1000)
    const cursorGone = await ev(`(() => { const el = document.querySelector('[data-testid="dsh-ai-peer-cursor"]'); return !el || el.style.display === 'none' })()`)
    expect('companion_stop 后 AI 光标隐藏', cursorGone, true)
    expect('companion_stop 后桥信息文件已清理', !fs.existsSync(path.join(agentDir, 'ai-companion-bridge.json')), true)
  })

  await setAiEnabled(aiOriginallyOn)
} catch (err) {
  console.error('MCP companion 测试异常:', err)
  fail++
} finally {
  try { await callTool({ action: 'companion_stop' }, 10000) } catch {}
  try { if (mcpChild) mcpChild.kill('SIGKILL') } catch {}
  try { await setAiEnabled(aiOriginallyOn) } catch {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
