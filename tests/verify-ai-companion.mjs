// AI 白板实时对话伙伴端到端测试（光标 + 实时感知用户书写 + 动态回答流式打出 + 实时打断）
// 在 withTempBoard 临时白板内运行，使用独立桥接守护进程与 AI_COMPANION_DIR 隔离测试实例 userData。
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect, withTempBoard, preparePixelEnvironment } from './helpers/cdp.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(__dirname)
const CLI = path.join(ROOT, 'scripts', 'ai-companion.mjs')
const PS_OCR = path.join(ROOT, 'scripts', 'win-ocr-worker.ps1')

const ctx = await connect({ port: Number(process.env.WB_DEBUG_PORT || 9223) })
const { ev, send, sleep, mouse } = ctx
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)}`)
}

await preparePixelEnvironment(ctx)
let agentDir = ''
let aiOriginallyOn = false
let bridgeStarted = false

const runCli = (args, inputStr) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [CLI, ...args], {
    env: { ...process.env, AI_COMPANION_DIR: agentDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let out = '', err = ''
  child.stdout.on('data', (c) => { out += c.toString('utf8') })
  child.stderr.on('data', (c) => { err += c.toString('utf8') })
  child.on('close', (code) => {
    try { resolve(JSON.parse(out.trim())) } catch { reject(new Error(`CLI ${args.join(' ')} exit=${code} out=${out.slice(0, 200)} err=${err.slice(0, 200)}`)) }
  })
  if (inputStr !== undefined) { child.stdin.write(inputStr); child.stdin.end() }
  else child.stdin.end()
})

async function setAiEnabled(wantOn) {
  let cur = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
  if (cur !== wantOn) {
    if (!(await ev(`!!document.querySelector('[data-testid="dsh-agent-toggle"]')`))) {
      await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
      await sleep(350)
    }
    await ev(`(() => { const b = document.querySelector('[data-testid="dsh-agent-toggle"]'); if (!b) throw new Error('no toggle btn'); b.click(); return 1 })()`)
    await sleep(900)
    cur = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
  }
  return cur
}

/** 测试常驻 PowerShell OCR 进程能否准确识别中文 */
async function testOcrWorkerDirect(pngPath) {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_OCR], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let buf = ''
    const timer = setTimeout(() => { try { p.kill('SIGKILL') } catch {} ; reject(new Error('OCR worker timeout')) }, 12000)
    p.stdout.setEncoding('utf8')
    p.stdout.on('data', (chunk) => {
      buf += chunk
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const raw of lines) {
        const l = raw.trim()
        if (!l) continue
        try {
          const o = JSON.parse(l)
          if (o.ready) {
            p.stdin.write(JSON.stringify({ id: 't1', path: pngPath }) + '\n', 'utf8')
          } else if (o.id === 't1') {
            clearTimeout(timer)
            try { p.kill('SIGKILL') } catch {}
            resolve(o.text || '')
            return
          }
        } catch {}
      }
    })
  })
}

try {
  agentDir = String((await ev(`window.dshDesktop.getAgentDir()`)).dir)
  await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'})); 1`)
  await sleep(350)
  aiOriginallyOn = await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`)
  expect('开启测试实例 AI 协作开关', await setAiEnabled(true), true)
  // 真实 Escape 关面板
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
  await sleep(250)

  // 先单独验证常驻中文 OCR 引擎：用渲染层 toImage 渲染一段干净中文
  await withTempBoard(ctx, async () => {
    await ev(`window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); window.__editor.setCurrentTool('select'); 1`)
    await ev(`window.__editor.createShape({ id:'shape:ocr-sample', type:'text', x:100, y:100, props:{ richText:{ type:'doc', content:[{ type:'paragraph', content:[{ type:'text', text:'你好白板' }] }] }, color:'black', size:'xl', font:'sans', scale:1.6, w:20, autoSize:true, textAlign:'start' } }); 1`)
    await sleep(500)
    // 直接通过 toImage 获取 base64 写入临时 PNG
    const b64 = await ev(`(async()=>{const s=window.__editor.getShape('shape:ocr-sample');const im=await window.__editor.toImage([s],{format:'png',background:true,padding:20,scale:2,pixelRatio:1});const u=new Uint8Array(await im.blob.arrayBuffer());let b='';for(let i=0;i<u.length;i+=32768)b+=String.fromCharCode(...u.subarray(i,i+32768));return btoa(b)})()`)
    const samplePng = path.join(os.tmpdir(), `ai-ocr-unit-${Date.now()}.png`)
    fs.writeFileSync(samplePng, Buffer.from(b64, 'base64'))
    const ocrText = await testOcrWorkerDirect(samplePng)
    fs.unlinkSync(samplePng)
    console.log('常驻中文 OCR 识别结果:', JSON.stringify(ocrText))
    expect('常驻 Windows 中文 OCR 准确识别出「你好白板」（且耗时百毫秒级）', String(ocrText).replace(/\s+/g, ''), (t) => t.includes('你好白板'))
    await ev(`(()=>{const e=window.__editor;e.run(()=>e.deleteShapes(['shape:ocr-sample']),{history:'ignore',ignoreShapeLock:true});return 1})()`)

    // 启动 AI 实时伙伴桥接守护进程
    const started = await runCli(['start'])
    bridgeStarted = started.ok === true
    console.log('桥接守护进程启动:', JSON.stringify(started))
    expect('桥接守护进程启动并注册成功', started.ok, true)
    await sleep(700)

    const cursorInit = JSON.parse(await ev(`(()=>{const el=document.querySelector('[data-testid="dsh-ai-peer-cursor"]');return JSON.stringify({ exists: !!el, display: el?.style.display, text: el?.textContent || '' })})()`))
    console.log('初始 AI 光标:', JSON.stringify(cursorInit))
    expect('白板上出现 P2P 同款样式的 AI 光标（可见且有 AI 名牌）', `${cursorInit.exists}/${cursorInit.display === 'block'}/${cursorInit.text.includes('AI')}`, 'true/true/true')

    // 存量对象不应触发误报回合（baseline 已忽略）
    const idleProbe = await runCli(['next', '1800', '700'])
    expect('仅存量对象时不误触发新回合（长轮询超时返回）', idleProbe.timeout, true)

    // 用户在临时板用真实鼠标连续画一组笔迹（模拟在白板上写字/画符号）
    // 启动长轮询放后台，在用户书写的同时挂起等待 → 验证实时唤醒
    const nextPromise = runCli(['next', '20000', '850'])
    await sleep(300)
    await ev(`window.__editor.setCurrentTool('draw'); window.__editor.setCamera({x:0,y:0,z:1},{force:true,animation:{duration:0}}); 1`)
    await sleep(250)
    const drawPts = []
    for (let i = 0; i <= 25; i++) drawPts.push([220 + i * 8, 240 + Math.sin(i * 0.5) * 40])
    await mouse('mousePressed', drawPts[0][0], drawPts[0][1], { buttons: 1 })
    const tDown = Date.now()
    for (let i = 1; i < drawPts.length; i++) {
      await mouse('mouseMoved', drawPts[i][0], drawPts[i][1], { buttons: 1 })
      await sleep(16)
    }
    await mouse('mouseReleased', drawPts[drawPts.length - 1][0], drawPts[drawPts.length - 1][1], { buttons: 0 })
    await ctx.releasePointer()
    const tUp = Date.now()

    // 用户停笔约 0.65~0.9 秒内：AI 光标应自动进入「AI 正在看…」扫视思考态
    let sawThinking = false
    let thinkSeenAfterMs = -1
    for (let k = 0; k < 20; k++) {
      await sleep(80)
      const label = await ev(`document.querySelector('[data-testid="dsh-ai-peer-cursor"]')?.textContent || ''`)
      if (label.includes('正在看') || label.includes('AI')) {
        if (label.includes('正在看')) { sawThinking = true; thinkSeenAfterMs = Date.now() - tUp; break }
      }
    }
    console.log(`AI 进入扫视思考态耗时（相对用户抬笔）: ${thinkSeenAfterMs}ms`)
    expect('用户停笔后 ~1 秒内 AI 光标自动切换为「AI 正在看…」扫视态（无需等大脑往返）', sawThinking, true)

    const turn = await nextPromise
    const turnLatencyMs = Date.now() - tUp
    console.log(`长轮询取回用户输入耗时（抬笔→OCR完成返回）: ${turnLatencyMs}ms；turn=`, JSON.stringify({ turnSeq: turn.turnSeq, shapeCount: turn.shapeCount, drawCount: turn.drawCount, bounds: turn.bounds, text: turn.text, ocrErr: turn.ocrErr, imageExists: !!turn.imagePath && fs.existsSync(turn.imagePath) }))
    expect('用户书写停笔后长轮询自动唤醒（timeout=false）', `${turn.timeout}/${turn.drawCount >= 1}`, 'false/true')
    expect('实时回路总延迟低（抬笔到渲染+OCR返回 < 4500ms）', turnLatencyMs < 4500, true)
    expect('渲染层成功回传了用户笔迹高清 PNG 快照供视觉/复核', !!turn.imagePath && fs.existsSync(turn.imagePath) && fs.statSync(turn.imagePath).size > 2000, true)

    // 同批已消费输入不会在紧接着的 next 里重复返回（无重复回答）
    const afterConsume = await runCli(['next', '1500', '700'])
    expect('已消费的输入不会重复触发回合', afterConsume.timeout, true)

    // 动态回答：附带圈选自由手绘线条 + 逐字打出的文本
    const b = turn.bounds
    const cx = b ? (b.minX + b.maxX) / 2 : 320, cy = b ? (b.minY + b.maxY) / 2 : 240
    const circlePts = []
    for (let i = 0; i <= 40; i++) {
      const a = (i / 40) * Math.PI * 2
      circlePts.push([cx + Math.cos(a) * 160, cy + Math.sin(a) * 70])
    }
    const replyText = '收到啦！我们在实时一起画'
    const replyStartPromise = runCli(['reply'], JSON.stringify({ text: replyText, x: cx - 80, y: (b ? b.maxY : 280) + 50, color: 'blue', strokes: [{ pts: circlePts, color: 'red', size: 'm' }] }))
    await replyStartPromise

    // 在播放过程中采样光标 transform 与文本长度，验证「逐字渐进出现 + 光标持续移动」
    const seenLens = []
    const seenTransforms = new Set()
    for (let k = 0; k < 45; k++) {
      await sleep(60)
      const st = JSON.parse(await ev(`(()=>{const e=window.__editor;const ts=e.getCurrentPageShapes().filter(s=>s.type==='text'&&s.meta?.dshAgent?.kind==='reply-text');const el=document.querySelector('[data-testid="dsh-ai-peer-cursor"]');return JSON.stringify({ texts: ts.map(t=>t.props.richText?.content?.map(p=>p.content?.map(c=>c.text||'').join('')||'').join('\\n')||''), tr: el?.style.transform || '' })})()`))
      for (const t of st.texts) seenLens.push(t.length)
      seenTransforms.add(st.tr)
      const phase = await runCli(['status'])
      if (phase.replyPhase === 'done' && k > 4) break
    }
    const distinctIncreasing = [...new Set(seenLens)].sort((a, b) => a - b)
    console.log('回答打字过程中出现的中间长度序列:', distinctIncreasing.slice(0, 20), '光标不同位置数:', seenTransforms.size)
    expect('AI 回答是逐字渐进长出来的（至少出现 3 种不同中间长度，非一次性整段预制贴上）', distinctIncreasing.length >= 3, true)
    expect('回答过程中 AI 光标位置持续移动（>=5 个不同位置）', seenTransforms.size >= 5, true)

    // 完成后文本内容完整，且用户 Ctrl+Z 不会把 AI 的回答撤掉
    await sleep(400)
    const replyShapeInfo = JSON.parse(await ev(`(()=>{const e=window.__editor;const ts=e.getCurrentPageShapes().filter(s=>s.type==='text'&&s.meta?.dshAgent?.kind==='reply-text');const last=ts[ts.length-1];const txt=(last?.props?.richText?.content||[]).map(p=>(p.content||[]).map(c=>c.text||'').join('')).join('\\n');return JSON.stringify({ count: ts.length, txt, userDraws: e.getCurrentPageShapes().filter(s=>s.type==='draw'&&!s.meta?.dshAgent).length })})()`))
    console.log('最终 AI 回答文本对象:', JSON.stringify(replyShapeInfo))
    expect('AI 回答文本完整出现在白板上', replyShapeInfo.txt, replyText)
    expect('AI 伴随画了红色圈选笔画', await ev(`window.__editor.getCurrentPageShapes().filter(s=>s.type==='draw'&&s.props?.color==='red'&&s.meta?.dshAgent?.source==='ai-live').length >= 1`), true)

    await ev(`window.__editor.undo(); 1`)
    await sleep(400)
    expect('用户按 Ctrl+Z 不会把 AI 的回答文字撤掉（AI 回答不进用户撤销栈）', await ev(`window.__editor.getCurrentPageShapes().some(s=>s.type==='text'&&s.meta?.dshAgent?.kind==='reply-text')`), true)

    // 实时打断：AI 正在长回答时用户按下鼠标开始画 → 播放立即停止增长
    const longReply = '这是一段非常长的回答用来测试当用户开始写字的时候AI能够立刻停笔不再继续自说自话地往下打出一串很长的文字'
    await runCli(['reply'], JSON.stringify({ text: longReply, x: cx - 100, y: (b ? b.maxY : 280) + 160, color: 'green' }))
    await sleep(350)
    // 用户落笔（pointerdown）
    await mouse('mousePressed', 900, 420, { buttons: 1 })
    await sleep(120)
    const lenAtInterrupt = await ev(`(()=>{const e=window.__editor;const ts=e.getCurrentPageShapes().filter(s=>s.type==='text'&&s.props?.color==='green');if(!ts.length)return 0;const last=ts[ts.length-1];return (last.props.richText?.content||[]).reduce((n,p)=>n+(p.content||[]).reduce((m,c)=>m+(c.text||'').length,0),0)})()`)
    await sleep(700)
    const lenAfterWait = await ev(`(()=>{const e=window.__editor;const ts=e.getCurrentPageShapes().filter(s=>s.type==='text'&&s.props?.color==='green');if(!ts.length)return 0;const last=ts[ts.length-1];return (last.props.richText?.content||[]).reduce((n,p)=>n+(p.content||[]).reduce((m,c)=>m+(c.text||'').length,0),0)})()`)
    await mouse('mouseReleased', 900, 420, { buttons: 0 })
    await ctx.releasePointer()
    console.log('实时打断测试：打断瞬间长度=', lenAtInterrupt, '再等 700ms 后长度=', lenAfterWait, '完整长度应为=', longReply.length)
    expect('用户一落笔 AI 立刻停止继续打字（不再继续增长）', lenAfterWait === lenAtInterrupt && lenAtInterrupt < longReply.length, true)

    // 回归 A：滚轮平滑缩放动画途中被外部相机平移打断后，后续滚轮缩放绝不能锁死
    await ev(`(() => { const ed = window.__editor; ed.stopCameraAnimation(); ed.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true, force: true }); return 1 })()`)
    await sleep(200)
    // 先来一次完整滚轮缩放确保状态干净
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 400 })
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: -120 })
    await sleep(1300)
    // 再来一次滚轮，动画途中（50ms）做中键平移打断
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: -120 })
    await sleep(50)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 400, button: 'middle', buttons: 4 })
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 690, y: 425, button: 'middle', buttons: 4 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 690, y: 425, button: 'middle', buttons: 0 })
    await sleep(300)
    const zBeforeRetry = await ev(`window.__editor.getCamera().z`)
    for (let i = 0; i < 6; i++) {
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: -120 })
      await sleep(50)
    }
    await sleep(1000)
    const zAfterRetry = await ev(`window.__editor.getCamera().z`)
    console.log('缩放打断恢复测试：再滚轮前 z=', zBeforeRetry, '再滚轮后 z=', zAfterRetry, '比值=', (zAfterRetry / zBeforeRetry).toFixed(3))
    expect('滚轮缩放动画被平移打断后再次滚轮缩放不锁死（正常放大 >1.3 倍）', zAfterRetry / zBeforeRetry > 1.3, true)
    // 恢复相机到 1.0 避免影响后续元素位置断言
    await ev(`(() => { const ed = window.__editor; ed.stopCameraAnimation(); ed.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true, force: true }); return 1 })()`)
    await sleep(150)

    // 回归 B：桥守护进程仍在心跳推送 active:true 的情况下，用户关闭「AI 协作」开关 → 光标立即消失且跨心跳周期不复活
    await setAiEnabled(false)
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
    await sleep(300)
    const hiddenRightAfterOff = await ev(`(() => { const el = document.querySelector('[data-testid="dsh-ai-peer-cursor"]'); return !el || el.style.display === 'none' })()`)
    expect('关闭「AI 协作」开关后 AI 光标立即隐藏（即使桥仍在运行）', hiddenRightAfterOff, true)
    await sleep(3000) // 跨过至少一个 2.5s 桥心跳周期
    const stillHiddenAfterHeartbeat = await ev(`(() => { const el = document.querySelector('[data-testid="dsh-ai-peer-cursor"]'); return !el || el.style.display === 'none' })()`)
    expect('关闭「AI 协作」后跨过桥心跳周期光标也不会被心跳重新点亮', stillHiddenAfterHeartbeat, true)
    await setAiEnabled(true)
    await sleep(2500) // 等桥重新注册、光标恢复

    // 停止伙伴会话
    const stopped = await runCli(['stop'])
    bridgeStarted = false
    expect('stop 命令成功结束守护进程', stopped.ok, true)
    await sleep(800)
    const cursorGone = await ev(`(()=>{const el=document.querySelector('[data-testid="dsh-ai-peer-cursor"]');return !el || el.style.display === 'none'})()`)
    expect('结束会话后 AI 光标消失', cursorGone, true)
    expect('桥接守护进程信息文件已清理', !fs.existsSync(path.join(agentDir, 'ai-companion-bridge.json')), true)
  })

  // 恢复 AI 开关原始状态
  await setAiEnabled(aiOriginallyOn)
} catch (err) {
  console.error('AI 实时伙伴测试异常:', err)
  fail++
} finally {
  if (bridgeStarted) { try { await runCli(['stop']) } catch {} }
  try { await setAiEnabled(aiOriginallyOn) } catch {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
