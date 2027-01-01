// 离线白板 · 回归测试总入口（npm test / pnpm test / node tests/run-all.mjs）
//
// 行为：
//   1) 运行前连接调试端口（默认 9223，可用 WB_DEBUG_PORT 覆盖），打印白板列表 dsh-boards-v1
//      与当前板形状数作为基线；
//   2) 顺序 spawn 全部核心用例（每个硬超时 240s；超时先 SIGTERM 再 SIGKILL）；
//      默认 fail-fast：某套件非零退出或超时后执行父进程恢复清理并停止后续套件，防止单套失败污染后面套件
//      （确需继续跑完后面套件时可加 --continue）；
//   3) 每个用例结束后由父进程额外通过 CDP 补发一次 pen + mouse 的 mouseReleased 兜底
//      （Windows 上 child.kill 走 TerminateProcess，子进程的 SIGTERM 处理器不会被调用，
//       所以必须由父进程兜底抬笔，避免 Chromium 残留按下状态污染后续用例）；
//   4) 全部跑完后再连一次，校验 dsh-boards-v1 与运行前完全一致（JSON 字符串相等），
//      若不一致或原板形状数变化，醒目报警并以非零退出码结束。
//
// 参数：
//   --only <关键字>    只运行文件名包含该关键字的用例（不区分大小写；可多次传或逗号分隔）。
//                      例：node tests/run-all.mjs --only regressions
//
// 重要：本脚本连接的是用户正在运行的离线白板（带调试端口启动的那一份），不会启动软件、不会操作白板内容本身，
//       只做只读快照校验与调用 helper 的抬笔动作。
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect } from './helpers/cdp.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')
const PORT = Number(process.env.WB_DEBUG_PORT || 9223)
const HARD_TIMEOUT_MS = 240000

/** 核心套件（顺序固定：先 UI/擦除像素，后回归；插件用例会写临时插件文件但它自带恢复） */
const ALL_SUITES = [
  { file: 'verify-collab-protocol.mjs', label: 'P2P 协议层单测（换行容错/UTF-8分块/重组安全/diff合并）' },
  { file: 'verify-dual-eraser.mjs', label: '双模式局部+整笔擦除（真实屏幕像素）' },
  { file: 'verify-longstroke-noflash.mjs', label: '1250 点长笔分段无掉墨 + 缩放不抖' },
  { file: 'verify-pen-and-minimap.mjs', label: '数位笔钢笔模式/pointercancel + 小地图像素' },
  { file: 'verify-plugins.mjs', label: '界面按钮/菜单/插件管理/示例插件' },
  { file: 'verify-audit-regressions.mjs', label: '审计整改回归（单击擦/目标绑定/跟随移动/视口外导出/z序/整笔填充）' },
  { file: 'verify-backup-security.mjs', label: '备份空覆盖保护/三代轮转/恢复清撤销栈 + 快速切板不丢末笔' },
  { file: 'verify-collab.mjs', label: '双人 P2P 协同（双隔离实例端到端互画/光标/撤销隔离/另存）' },
  { file: 'verify-ai-live.mjs', label: 'AI 实时共画（live_draw 与用户真实手写同屏并发/撤销隔离）' },
  { file: 'verify-ai-companion.mjs', label: 'AI 实时白板伙伴（P2P式光标/扫视反应/ OCR 快通道/逐字回答/落笔打断/滚轮与开关回归）' },
  { file: 'verify-mcp-companion.mjs', label: 'MCP 一站式实时对话（companion_* 动作/无需视觉模型/自动选位/并发监听）' },
  { file: 'verify-import-data.mjs', label: '数据目录隔离与旧白板导入（多格式解析/串行去重/IndexedDB落盘）' },
  { file: 'verify-browser-migrate.mjs', label: '旧 HTML 浏览器数据提取辅助页（真实 IndexedDB 读取/中文名保留）' },
  { file: 'verify-band-zorder.mjs', label: '墨迹与形状 z 序（band 空间过滤/重叠合并与整数 z-index）' },
  { file: 'verify-middlepan-cursor.mjs', label: '中键平移与橡皮光圈（平移中隐藏、松开按真实光标位置恢复）' },
  { file: 'verify-zoom-erase-mask.mjs', label: '缩放分帧兜底：带擦除遮罩的笔迹不得走无遮罩矢量直绘' },
  { file: 'verify-board-bg.mjs', label: '背景叠层：切板/重进后点阵层与 tldraw 网格互斥可见' },
  { file: 'verify-mass-drag.mjs', label: '超大选区快速拖动：CSS 平移预览、松手一次性提交与单步撤销' },
]

function parseOnly(args) {
  const kws = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--only' && args[i + 1]) { kws.push(...args[++i].split(',')); continue }
    if (a.startsWith('--only=')) { kws.push(...a.slice('--only='.length).split(',')); continue }
    if (a === '--help' || a === '-h') { kws.push('__HELP__'); continue }
  }
  return kws.map((s) => s.trim().toLowerCase()).filter(Boolean)
}

function selectSuites(kws) {
  if (!kws.length) return ALL_SUITES
  return ALL_SUITES.filter((s) => kws.some((k) => s.file.toLowerCase().includes(k) || s.label.toLowerCase().includes(k)))
}

/** 连接页面并读取只读基线快照（不改任何东西，结束时 releasePointer 兜底 + 关闭连接） */
async function snapshot(label) {
  const ctx = await connect({ port: PORT, timeoutMs: 15000 })
  try {
    await ctx.sleep(500)
    const raw = await ctx.ev(`JSON.stringify((() => {
      const out = { boards: null, active: null, shapes: -1, mode: null }
      try { out.boards = localStorage.getItem('dsh-boards-v1') } catch {}
      try { out.active = window.dshPlugins?.getContext?.().board?.id ?? null } catch {}
      try { out.shapes = window.__editor ? window.__editor.getCurrentPageShapes().length : -1 } catch {}
      try { out.mode = typeof window.__getRenderMode === 'function' ? window.__getRenderMode() : null } catch {}
      return out
    })())`)
    if (!raw) throw new Error('页面快照读取失败（Runtime.evaluate 返回空）')
    const snap = JSON.parse(raw)
    console.log(`[${label}] dsh-boards-v1 = ${snap.boards === null ? '(null)' : snap.boards}`)
    console.log(`[${label}] 当前活跃白板 = ${snap.active} · 形状数 = ${snap.shapes} · 渲染模式 = ${snap.mode ?? '(默认)'}`)
    return snap
  } finally {
    try { await ctx.releasePointer() } catch {}
    try { await ctx.close() } catch {}
  }
}

/** 用例结束后父进程兜底抬笔（连上页面发两次 mouseReleased） */
async function sweepReleasePointer() {
  let ctx = null
  try {
    ctx = await connect({ port: PORT, timeoutMs: 8000 })
    await ctx.releasePointer()
  } catch (err) {
    console.warn('[run-all] 兜底抬笔连接失败（页面可能刚重载或已关闭）:', String(err?.message || err).slice(0, 200))
  } finally {
    try { await ctx?.close() } catch {}
  }
}

/** 套件失败/超时后的父进程恢复：抬笔 + Esc + 停掉残留实时桥 + 还原白板列表 + 重新加载画布到干净基线 */
async function recoverAfterFailure(before) {
  let ctx = null
  try {
    ctx = await connect({ port: PORT, timeoutMs: 8000 })
    try { await ctx.releasePointer() } catch {}
    for (let i = 0; i < 2; i++) {
      try {
        await ctx.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
        await ctx.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
      } catch {}
      await ctx.sleep(150)
    }
    // 停掉该实例可能残留的 companion 桥守护进程
    try {
      const dir = await ctx.ev(`(async()=>{ try { const r = await window.dshDesktop.getAgentDir(); return r.dir } catch { return '' } })()`)
      if (dir) {
        const fs = await import('node:fs')
        const pathMod = await import('node:path')
        const infoFile = pathMod.join(String(dir), 'ai-companion-bridge.json')
        if (fs.existsSync(infoFile)) {
          try {
            const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'))
            if (info?.port && info?.token) {
              await fetch(`http://127.0.0.1:${info.port}/stop?t=${encodeURIComponent(info.token)}`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(2500) })
            }
          } catch {}
        }
      }
    } catch {}
    // 恢复运行前白板列表并刷新页面回到干净基线（清掉中断遗留的临时板选中态/工具锁）
    if (before && before.boards != null) {
      // before.boards 本身已是 localStorage 的原始字符串，直接原样写回；再包一层 JSON.stringify 会双重编码，导致恢复后白板列表变成字符串
      await ctx.ev(`localStorage.setItem('dsh-boards-v1', ${JSON.stringify(before.boards)})`).catch(() => {})
    }
    await ctx.ev(`location.reload(); 1`).catch(() => {})
    try { await ctx.close() } catch {}
    ctx = null
    await new Promise((r) => setTimeout(r, 7000))
    await sweepReleasePointer()
    console.log('[run-all] 失败/超时后已执行父进程恢复（抬笔、停桥、还原白板列表并刷新基线）')
  } catch (err) {
    console.warn('[run-all] 父进程恢复清理异常:', String(err?.message || err).slice(0, 200))
  } finally {
    try { await ctx?.close() } catch {}
  }
}

function runSuite(suite) {
  return new Promise((resolve) => {
    const file = path.join(HERE, suite.file)
    const env = { ...process.env, WB_DEBUG_PORT: String(PORT) }
    const t0 = Date.now()
    console.log(`\n──────────── ▶ ${suite.file} · ${suite.label} ────────────`)
    let child
    try {
      child = spawn(process.execPath, [file], { cwd: PROJECT_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      console.error(`[run-all] 无法启动子进程 ${suite.file}:`, err)
      resolve({ code: 1, signal: null, timedOut: false, output: '' })
      return
    }
    let output = ''
    const onData = (buf) => {
      const s = buf.toString('utf8')
      output += s
      process.stdout.write(s)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    let timedOut = false
    let settled = false
    let killTimer = null
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve({ code: code ?? (signal ? 1 : 0), signal: signal || null, timedOut, output, ms: Date.now() - t0 })
    }
    const timer = setTimeout(() => {
      timedOut = true
      console.error(`\n⏱ [run-all] ${suite.file} 超过 ${HARD_TIMEOUT_MS / 1000}s 未结束 → SIGTERM 终止子进程（随后父进程会兜底抬笔）`)
      try { child.kill('SIGTERM') } catch {}
      // 留 4 秒让 POSIX 平台上的子进程执行 SIGTERM 处理器（releasePointer + 清理）；仍未退出则 SIGKILL
      killTimer = setTimeout(() => {
        console.error(`⏱ [run-all] ${suite.file} SIGTERM 后仍未退出 → SIGKILL`)
        try { child.kill('SIGKILL') } catch {}
      }, 4000)
    }, HARD_TIMEOUT_MS)
    child.on('error', (err) => {
      console.error(`[run-all] 子进程错误 ${suite.file}:`, err)
      finish(1, null)
    })
    child.on('exit', (code, signal) => finish(code, signal))
  })
}

function parseSuiteSummary(output) {
  // 抓取子进程最后一行「结果: X 通过, Y 失败」
  const lines = output.split(/\r?\n/).filter((l) => /结果:\s*\d+\s*通过/.test(l))
  return lines.length ? lines[lines.length - 1].trim() : null
}

async function main() {
  const args = process.argv.slice(2)
  const kws = parseOnly(args)
  if (kws.includes('__help__')) {
    console.log('用法: node tests/run-all.mjs [--only <文件名关键字>]')
    console.log('可用用例:')
    for (const s of ALL_SUITES) console.log(`  - ${s.file}  ${s.label}`)
    return 0
  }
  const suites = selectSuites(kws)
  if (!suites.length) {
    console.error(`[run-all] --only 未匹配到任何用例: ${kws.join(', ')}`)
    console.error('可用用例: ' + ALL_SUITES.map((s) => s.file).join(', '))
    return 2
  }

  console.log('=== 离线白板回归测试 ===')
  console.log(`调试端口: ${PORT} · 工作目录: ${PROJECT_ROOT}`)
  if (kws.length) console.log(`仅运行匹配「${kws.join(', ')}」的用例: ${suites.map((s) => s.file).join(', ')}`)

  // ---- 运行前基线 ----
  let before
  try {
    before = await snapshot('运行前')
  } catch (err) {
    console.error(`\n✗ 无法连接调试端口 ${PORT}：${err?.message || err}`)
    console.error('  请先以调试端口启动白板（例如：离线白板.exe --remote-debugging-port=' + PORT + '），再运行本测试。')
    console.error('  本脚本不会自动启动/重启软件，也不会在无法连接时执行任何用例。')
    return 1
  }

  const continueOnError = args.includes('--continue')
  const results = []
  for (const suite of suites) {
    const r = await runSuite(suite)
    await sweepReleasePointer()
    const summary = parseSuiteSummary(r.output)
    results.push({ suite, ...r, summary })
    console.log(`\n◀ ${suite.file}: exit=${r.code}${r.signal ? ' signal=' + r.signal : ''}${r.timedOut ? ' (超时)' : ''} · 用时 ${((r.ms || 0) / 1000).toFixed(1)}s${summary ? ' · ' + summary : ''}`)
    if ((r.code !== 0 || r.timedOut) && !continueOnError) {
      console.error(`\n✗ ${suite.file} 失败或超时：默认 fail-fast 停止后续套件以避免状态污染连锁（加 --continue 可强制继续）。`)
      await recoverAfterFailure(before)
      break
    } else if (r.code !== 0 || r.timedOut) {
      await recoverAfterFailure(before)
    }
  }

  // ---- 运行后核对 ----
  await new Promise((r) => setTimeout(r, 800))
  let after = null
  let snapErr = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { after = await snapshot(`运行后(第 ${attempt} 次)`); snapErr = null; break } catch (err) {
      snapErr = err
      console.warn(`[run-all] 运行后快照第 ${attempt} 次失败: ${String(err?.message || err).slice(0, 200)}`)
      await new Promise((r) => setTimeout(r, 1200))
    }
  }

  console.log('\n================ 测试汇总 ================')
  for (const r of results) {
    const flag = r.code === 0 && !r.timedOut ? '✓' : '✗'
    console.log(`${flag} ${r.suite.file}${r.timedOut ? ' （超时）' : ''} · exit=${r.code}${r.summary ? ' · ' + r.summary : ''}`)
  }

  let ok = results.every((r) => r.code === 0 && !r.timedOut)
  let pollution = false

  if (!after) {
    console.error('\n⚠ 无法在测试后重新连接页面核对白板列表：' + String(snapErr?.message || snapErr))
    ok = false
  } else {
    // 1) 用户白板列表必须与运行前完全一致（JSON 字符串相等）
    if ((before.boards ?? null) !== (after.boards ?? null)) {
      pollution = true
      console.error('\n' + '!'.repeat(72))
      console.error('⚠⚠⚠ 污染报警：测试后 localStorage[dsh-boards-v1] 与运行前不一致！')
      console.error('运行前:', before.boards)
      console.error('运行后:', after.boards)
      console.error('请检查是否有用例中途失败/超时未清理临时白板；用户白板列表可能需要手工恢复为运行前的值。')
      console.error('!'.repeat(72))
    } else {
      console.log(`\n✓ 白板列表核对通过：dsh-boards-v1 与运行前完全一致（${after.boards === null ? 'null' : 'JSON 字符串相等'}）`)
    }
    // 2) 若运行前当前活跃板为 v1（用户主白板），其形状数必须不变
    if (before.active === 'v1' && before.shapes >= 0) {
      if (after.shapes !== before.shapes) {
        pollution = true
        console.error('\n' + '!'.repeat(72))
        console.error(`⚠⚠⚠ 污染报警：v1 白板形状数在测试前后不一致（前=${before.shapes}，后=${after.shapes}）！`)
        console.error('!'.repeat(72))
      } else {
        console.log(`✓ v1 形状数核对通过：${after.shapes}（与运行前一致）`)
      }
    } else {
      console.log(`ℹ 运行前活跃板为 ${before.active}（非 v1），跳过 v1 形状数对比；当前板形状数 前=${before.shapes} 后=${after.shapes}`)
      if (before.shapes >= 0 && after.shapes !== before.shapes && before.active === after.active) {
        console.warn(`⚠ 当前活跃板 ${before.active} 的形状数发生变化：前=${before.shapes} 后=${after.shapes}`)
      }
    }
  }
  if (pollution) ok = false

  console.log(`\n最终结果: ${ok ? '全部通过 ✓' : '存在失败/污染 ✗'}（${results.length} 个用例）`)
  return ok ? 0 : 1
}

main().then((code) => { process.exitCode = code }).catch((err) => {
  console.error('[run-all] 未捕获异常:', err)
  process.exitCode = 1
})
