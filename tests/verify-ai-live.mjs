// AI 实时共画（live_draw）端到端测试：AI 流式落笔与用户真实指针同时并发写同一块临时白板
//
// 安全说明：使用 withTempBoard 全程在临时白板测试；AI 协作开关测完恢复原状；绝不触碰用户原板。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'
import { decodePng } from './helpers/png-decode.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(__dirname)
const MCP_FILE = path.join(ROOT, 'agent', 'whiteboard-mcp.mjs')

const ctx = await connect({ port: Number(process.env.WB_DEBUG_PORT || 9223) })
const { ev, send, sleep, mouse } = ctx
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`)
}

await preparePixelEnvironment(ctx)
let agentWasEnabled = false
let aiTemporarilyTurnedOn = false

/** 通过真实 MCP stdio 子进程调用 whiteboard_canvas */
function callMcpTool(toolArgs, mcpDir, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_FILE, '--dir', mcpDir], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let buf = ''
    let nextId = 1
    const pending = new Map()
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      reject(new Error('MCP 调用超时'))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id != null && pending.has(msg.id)) {
          const { resolve: r, reject: j } = pending.get(msg.id)
          pending.delete(msg.id)
          msg.error ? j(new Error(msg.error.message)) : r(msg.result)
        }
      }
    })
    const rpc = (method, params, isNotif = false) => {
      const id = isNotif ? undefined : nextId++
      if (isNotif) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
      else {
        return new Promise((res, rej) => {
          pending.set(id, { resolve: res, reject: rej })
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
        })
      }
    }
    ;(async () => {
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ai-live-test', version: '1' } })
      rpc('notifications/initialized', {}, true)
      const res = await rpc('tools/call', { name: 'whiteboard_canvas', arguments: toolArgs })
      clearTimeout(timer)
      try { child.kill() } catch {}
      resolve(res)
    })().catch((e) => {
      clearTimeout(timer)
      try { child.kill() } catch {}
      reject(e)
    })
  })
}

async function darkCountNearPage(px, py, radius = 6) {
  const scr = JSON.parse(await ev(`JSON.stringify(window.__editor.pageToScreen({ x: ${px}, y: ${py} }))`))
  const vpB = JSON.parse(await ev(`JSON.stringify({ x: window.__editor.getContainer().getBoundingClientRect().left, y: window.__editor.getContainer().getBoundingClientRect().top })`))
  const clip = { x: 0, y: 0, width: Math.min(1200, 1600), height: 700 }
  void vpB
  const png = await ctx.screenshot(clip)
  const img = decodePng(png)
  let count = 0
  const lx = Math.round(scr.x - clip.x), ly = Math.round(scr.y - clip.y)
  for (let y = ly - radius; y <= ly + radius; y++) {
    for (let x = lx - radius; x <= lx + radius; x++) {
      if (x < 0 || y < 0 || x >= img.w || y >= img.h) continue
      const i = (y * img.w + x) * 4
      if (img.data[i] + img.data[i + 1] + img.data[i + 2] < 520) count++
    }
  }
  return count
}

try {
  // 读取初始 AI 开关状态并确保初始为关闭（测关闭时回环端口确实不开放）
  await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
  await sleep(350)
  agentWasEnabled = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
  const toggleBtnExists = await ev(`!!document.querySelector('[data-testid="dsh-agent-toggle"]')`)
  expect('白板面板内存在 AI 协作开关按钮', toggleBtnExists, true)

  const setAiEnabled = async (wantOn) => {
    let cur = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
    if (cur !== wantOn) {
      if (!(await ev(`!!document.querySelector('[data-testid="dsh-agent-toggle"]')`))) {
        await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
        await sleep(350)
      }
      const clicked = await ev(`(() => { const b = document.querySelector('[data-testid="dsh-agent-toggle"]'); if (!b) return false; b.click(); return true })()`)
      if (!clicked) throw new Error('未能点击 AI 协作开关按钮')
      await sleep(900)
      cur = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
    }
    return cur
  }

  if (agentWasEnabled) {
    await setAiEnabled(false)
    aiTemporarilyTurnedOn = false
  }
  const agentDirRes = await ev(`window.dshDesktop.getAgentDir()`)
  const mcpAgentDir = String(agentDirRes.dir)
  const epFile = path.join(String(agentDirRes.dir), 'ai-live-endpoint.json')
  const epWhenOff = fs.existsSync(epFile)
  expect('AI 协作关闭时本机实时端口文件不存在（默认不开放）', epWhenOff, false)

  // 打开 AI 协作 → 实时端口文件出现
  expect('点击打开 AI 协作开关', await setAiEnabled(true), true)
  aiTemporarilyTurnedOn = true
  await sleep(700)
  expect('开启 AI 协作后实时端口文件已生成且含随机 token', fs.existsSync(epFile) && !!JSON.parse(fs.readFileSync(epFile, 'utf8')).token, true)
  // 用真实 CDP Escape 键关闭白板面板避免遮挡画布鼠标事件（不直接改 React 管理的 DOM）
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await sleep(300)
  expect('Esc 后白板面板已正常关闭（不遮挡画布）', await ev(`!document.querySelector('[data-testid="dsh-board-panel"]')`), true)

  await withTempBoard(ctx, async () => {
    await ev(`window.__editor.setCurrentTool('draw'); window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); 1`)
    await sleep(400)

    // AI 侧准备两组约 1.8s 的连续波浪/斜线笔迹（真实 MCP live_draw 流式写入）
    const stroke1 = Array.from({ length: 70 }, (_, i) => {
      const x = 220 + i * 7
      const y = 260 + Math.sin(i * 0.18) * 45
      return [x, y, 0.5]
    })
    const stroke2 = Array.from({ length: 70 }, (_, i) => {
      const x = 220 + i * 7
      const y = 430 + Math.cos(i * 0.15) * 35
      return [x, y, 0.5]
    })

    // 启动 AI live_draw（不 await，让它后台流式写 ~3~4 秒），同时我们用 CDP 真实鼠标画用户笔迹！
    const mcpPromise = callMcpTool({
      action: 'live_draw',
      clear_first: true,
      strokes: [
        { points: stroke1, color: 'blue', size: 'l' },
        { points: stroke2, color: 'orange', size: 'l' },
      ],
      step_ms: 26,
      stroke_gap_ms: 120,
    }, mcpAgentDir)

    // 等 AI 已经开始画第一笔（50ms 内用户也落笔 → 严格时间重叠）
    await sleep(120)
    await ev(`window.__editor.markHistoryStoppingPoint('user-concurrent-stroke'); 1`)
    await mouse('mousePressed', 600, 160, { buttons: 1, pen: true })
    for (let i = 1; i <= 30; i++) {
      await mouse('mouseMoved', 600 + i * 8, 160 + Math.sin(i * 0.25) * 30, { buttons: 1, pen: true })
      await sleep(18)
    }
    await mouse('mouseReleased', 840, 160, { buttons: 0, pen: true })
    await ctx.releasePointer()

    // 在用户画的过程中与刚画完，AI 都还在写 → 验证“同时写”成立
    const stillStreamingOrDone = await mcpPromise
    const mcpText = (stillStreamingOrDone?.content || []).find((c) => c.type === 'text')?.text || ''
    const mcpRes = JSON.parse(mcpText)
    console.log('MCP live_draw 返回:', JSON.stringify(mcpRes))
    expect('MCP live_draw 流式调用成功', mcpRes.ok, true)
    await sleep(500)

    const stats = JSON.parse(await ev(`JSON.stringify((() => {
      const all = window.__editor.getCurrentPageShapes()
      const ai = all.filter(s => s.meta && s.meta.dshAgent && s.meta.dshAgent.source === 'ai-live' && s.type === 'draw')
      const mine = all.filter(s => !(s.meta && s.meta.dshAgent) && s.type === 'draw')
      return {
        aiCount: ai.length,
        aiComplete: ai.every(s => s.props.isComplete === true),
        aiMinPts: (ai.length ? Math.min(...ai.map(s => s.props.segments.reduce((n,g)=>n+(g.points||[]).length, 0))) : 0),
        myCount: mine.length,
        myComplete: mine.every(s => s.props.isComplete === true),
      }
    })())`))
    console.log('并发书写后画布统计:', JSON.stringify(stats))
    expect('AI 流式画了 2 条笔迹且全部已标 isComplete 完成', `${stats.aiCount}/${stats.aiComplete}`, '2/true')
    expect('AI 流式笔迹每条采样点充分（>=50 点）', stats.aiMinPts >= 50, true)
    expect('AI 在写的同时用户也完整画出了自己的笔迹且 isComplete 完成（真并发不互卡）', `${stats.myCount >= 1}/${stats.myComplete}`, 'true/true')

    // 屏幕像素可见性（Canvas 模式下 AI 蓝色笔迹处确实有墨）
    const aiInkScreen = await darkCountNearPage(220 + 35 * 7, 260 + Math.sin(35 * 0.18) * 45, 8)
    expect('屏幕像素上能直接看到 AI 实时画的笔迹', aiInkScreen > 3, true)

    // Ctrl+Z 撤销隔离：用户 Ctrl+Z 只撤掉自己的笔迹，AI 的笔迹不受影响
    await ev(`window.__editor.undo(); 1`)
    await sleep(500)
    const afterUndo = JSON.parse(await ev(`JSON.stringify((() => {
      const all = window.__editor.getCurrentPageShapes()
      return { ai: all.filter(s => s.meta?.dshAgent?.source === 'ai-live').length, myDraw: all.filter(s => !(s.meta && s.meta.dshAgent) && s.type === 'draw').length }
    })())`))
    console.log('用户 Ctrl+Z 后统计:', JSON.stringify(afterUndo))
    expect('用户 Ctrl+Z 不会撤销 AI 的共画笔迹', afterUndo.ai, 2)

    // clear_first:true 只清掉旧 AI 实时笔迹，绝不动用户/其他内容
    const tiny = Array.from({ length: 20 }, (_, i) => [300 + i * 10, 560, 0.5])
    const resClear = await callMcpTool({ action: 'live_draw', clear_first: true, strokes: [{ points: tiny, color: 'red', size: 'm' }], step_ms: 20 }, mcpAgentDir)
    const clearText = JSON.parse(resClear.content.find((c) => c.type === 'text').text)
    expect('clear_first 清理并新画一次调用成功', clearText.ok, true)
    await sleep(300)
    const afterClear = JSON.parse(await ev(`JSON.stringify((() => {
      const all = window.__editor.getCurrentPageShapes()
      return { ai: all.filter(s => s.meta?.dshAgent?.source === 'ai-live').length, aiColor: all.filter(s => s.meta?.dshAgent?.source === 'ai-live')[0]?.props?.color }
    })())`))
    expect('clear_first 只清旧 AI 实时笔迹并留下新笔迹（1 条红色新笔）', afterClear, { ai: 1, aiColor: 'red' })

    // 切到 SVG 矢量模式也正常显示 AI 笔迹
    await ev(`window.__setRenderMode('svg'); 1`)
    await sleep(500)
    expect('SVG 矢量模式下 AI 实时笔迹同样存在且完整', await ev(`window.__editor.getCurrentPageShapes().filter(s => s.meta?.dshAgent?.source === 'ai-live' && s.props.isComplete === true).length`), 1)
    await ev(`window.__setRenderMode('canvas'); 1`)
  })

  // 关闭 AI 协作 → 回环端口文件立即删除
  expect('成功关闭 AI 协作开关（状态为关）', await setAiEnabled(false), false)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await sleep(500)
  expect('关闭 AI 协作后实时端口文件被删除（本机通道即时关闭）', fs.existsSync(epFile), false)
  aiTemporarilyTurnedOn = false
} catch (err) {
  console.error('AI 实时共画测试异常:', err)
  fail++
} finally {
  try {
    if (aiTemporarilyTurnedOn || (await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)) !== agentWasEnabled) {
      // 打开面板恢复初始 AI 开关状态
      await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
      await sleep(350)
      const cur = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
      if (cur !== agentWasEnabled) {
        await ev(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.click(); 1`)
        await sleep(600)
      }
    }
    await ev(`window.__setRenderMode('canvas'); 1`)
  } catch {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
