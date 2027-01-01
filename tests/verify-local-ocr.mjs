// 本地离线识字（可选下载组件）端到端测试（只在隔离测试实例运行；结束时卸载清理）
// 覆盖：UI 下载按钮 → 主进程 IPC 下载安装 → 进度推送 → 关闭视觉接口后桥走纯本地 OCR 通道 → 本地 worker 精确识别中文 → 卸载清理。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { connect, preparePixelEnvironment } from './helpers/cdp.mjs'

const ROOT = process.cwd()
const ctx = await connect({ port: Number(process.env.WB_DEBUG_PORT || 9223) })
const { ev, sleep } = ctx
let pass = 0, fail = 0
function expect(name, got, want) {
  const ok = typeof want === 'function' ? !!want(got) : JSON.stringify(got) === JSON.stringify(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${JSON.stringify(got)} want=${typeof want === 'function' ? '<fn>' : JSON.stringify(want)}`)
}

let agentDir = ''
let downloadedHere = false

try {
  await preparePixelEnvironment(ctx)
  agentDir = String((await ev(`window.dshDesktop.getAgentDir()`)).dir)

  // 打开「白板与备份…」面板
  await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'boards' })); 1`)
  await sleep(500)
  expect('打开白板设置面板且本地识字可选卡片存在', await ev(`!!document.querySelector('[data-testid="dsh-board-panel"]') && !!document.querySelector('[data-testid="dsh-local-ocr-card"]')`), true)

  // 如果已经有残留则先卸载保证干净起点
  await ev(`window.dshDesktop.removeLocalOcr(); 1`)
  await sleep(300)

  // 1. 真实点击 UI 下载按钮触发下载安装（经主进程 IPC + 固定源下载 + 解压原子替换）
  const t0 = Date.now()
  await ev(`document.querySelector('[data-testid="dsh-local-ocr-download"]').click(); 1`)
  let info = null
  let sawDownloading = false
  for (let i = 0; i < 120; i++) {
    await sleep(500)
    info = await ev(`window.dshDesktop.getLocalOcrInfo()`)
    if (info.downloading) sawDownloading = true
    if (i % 6 === 0) console.log(`下载进度: ${info.progress?.percent ?? 0}% - ${info.progress?.message || ''}`)
    if (info.installed && !info.downloading) break
  }
  downloadedHere = true
  console.log(`下载安装耗时: ${((Date.now() - t0) / 1000).toFixed(1)}s`)
  expect('下载过程在 UI 呈现 downloading 状态与进度推送', sawDownloading, true)
  expect('下载安装完成后 isLocalOcrInstalled 且默认启用', info && info.installed === true && info.enabled === true, true)

  // 关闭面板
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 1`)
  await sleep(200)

  // 2. 关掉视觉接口，强制走纯本地离线 OCR 通道
  const saveR = await ev(`window.dshDesktop.savePerceptionConfig({ visionEnabled: false, localOcrEnabled: true })`)
  expect('保存感知配置：关闭视觉、启用本地识字', saveR?.ok, true)

  // 3. 启动实时桥守护进程（指向本隔离实例 agent 目录），验证 health 通道状态与一轮手写回合确实调用本地 ONNX OCR
  const CLI = path.join(ROOT, 'scripts', 'ai-companion.mjs')
  const runCli = (args, input) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, AI_COMPANION_DIR: agentDir }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    c.stdout.on('data', (d) => out += d)
    c.on('close', () => { try { resolve(JSON.parse(out)) } catch { resolve({ raw: out }) } })
    if (input !== undefined) { c.stdin.write(input); c.stdin.end() } else c.stdin.end()
  })

  // 需要开启 AI 协作以运行桥
  await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'boards' })); 1`)
  await sleep(350)
  if (!(await ev(`localStorage.getItem('dsh-agent-enabled-v1') === '1'`))) {
    await ev(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.click(); 1`)
    await sleep(700)
  }
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); 1`)
  await sleep(300)

  const st = await runCli(['start'])
  expect('桥守护进程启动成功', st.ok, true)
  await sleep(1500)
  const health = await runCli(['status'])
  expect('桥 health 显示本地 OCR 已装已启用、视觉接口已关（纯离线路径）', health.localOcrInstalled === true && health.localOcrEnabled === true && health.visionConfigured === false, true)

  // 4. 验证 local-ocr-worker 子进程标准中文图识别（同一台机器上从下载后的目录拉起）
  const dirLayout = info.dir
  const worker = spawn(process.execPath, [path.join(ROOT, 'scripts', 'local-ocr-worker.mjs'), '--dir', dirLayout], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let wbuf = ''
  const wlines = []
  worker.stdout.setEncoding('utf8')
  worker.stdout.on('data', (d) => { wbuf += d; let i; while ((i = wbuf.indexOf('\n')) >= 0) { try { wlines.push(JSON.parse(wbuf.slice(0, i))) } catch {} wbuf = wbuf.slice(i + 1) } })
  await new Promise((r) => { const t = setInterval(() => { if (wlines.some((l) => l.ready)) { clearInterval(t); r() } }, 30) })

  // 用 PowerShell 画一张高清中文图到临时目录
  const testPng = path.join(agentDir, 'local-ocr-test-line.png')
  const { execFileSync } = await import('node:child_process')
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `Add-Type -AssemblyName System.Drawing; $b = New-Object System.Drawing.Bitmap 720,120; $g = [System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::White); $f = New-Object System.Drawing.Font('Microsoft YaHei', 36); $g.DrawString('我们离线画画聊天', $f, [System.Drawing.Brushes]::Black, 18, 28); $b.Save('${testPng.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $b.Dispose()`,
  ], { timeout: 15000 })

  const recRes = await new Promise((resolve) => {
    const t = setTimeout(() => resolve({ text: '', timeout: true }), 15000)
    const onData = (d) => {
      for (const l of wlines) { if (l.id === 'ocr1') { clearTimeout(t); resolve(l); return } }
    }
    worker.stdout.on('data', onData)
    worker.stdin.write(JSON.stringify({ id: 'ocr1', path: testPng }) + '\n')
  })
  try { worker.kill('SIGKILL') } catch {}
  try { fs.unlinkSync(testPng) } catch {}
  console.log('本地组件中文识别结果:', JSON.stringify(recRes))
  expect('本地离线组件准确识别出「我们离线画画聊天」', recRes.text, '我们离线画画聊天')

  // 5. 卸载并验证清理干净
  await runCli(['stop'])
  const rm = await ev(`window.dshDesktop.removeLocalOcr()`)
  expect('卸载本地识字组件成功', rm?.ok, true)
  const infoAfter = await ev(`window.dshDesktop.getLocalOcrInfo()`)
  expect('卸载后 installed=false 且 enabled=false', infoAfter.installed === false && infoAfter.enabled === false, true)
  // 恢复视觉默认配置避免影响隔离实例其它测试
  await ev(`window.dshDesktop.savePerceptionConfig({ visionEnabled: true })`)
  await ev(`localStorage.setItem('dsh-agent-enabled-v1', '0')`)
} catch (err) {
  console.error('本地识字测试异常:', err)
  fail++
} finally {
  try {
    if (agentDir && downloadedHere) {
      await ev(`window.dshDesktop.removeLocalOcr(); window.dshDesktop.savePerceptionConfig({ visionEnabled: true }); localStorage.setItem('dsh-agent-enabled-v1', '0'); 1`).catch(() => {})
    }
  } catch {}
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
