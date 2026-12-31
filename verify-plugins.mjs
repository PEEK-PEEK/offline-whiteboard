// 验证 v1.3.0 插件系统（CDP 9223；会新建/删除临时白板与临时本地插件，结束时完整复原）
//
// 启动调试实例：
//   $env:ELECTRON_RUN_AS_NODE=""; $env:CHROME_CRASHPAD_PIPE_NAME=""
//   & "...\software\离线白板\离线白板.exe" --remote-debugging-port=9223
//   node verify-plugins.mjs
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const CDP_PORT = Number(process.env.WB_CDP_PORT || 9223)
const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
const PLUGINS_DIR = path.join(APPDATA, '离线白板', 'plugins')
const TEMP_PLUGIN = 'dsh-verify-stamp.js'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0, fail = 0
const expect = (name, got, want) => {
  let ok
  if (want instanceof RegExp) ok = want.test(String(got))
  else if (typeof want === 'function') ok = !!want(got)
  else ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: ${typeof got === 'string' ? got.slice(0, 180) : JSON.stringify(got)}`)
}

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && (t.url.includes('index.html') || t.url.includes('离线白板')))
  if (!page) throw new Error(`CDP ${CDP_PORT} 未找到白板页面`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let seq = 0
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id !== id) return
      ws.removeEventListener('message', onMsg)
      m.error ? reject(new Error(m.error.message)) : resolve(m.result)
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method, params }))
  })
  const ev = async (expression, awaitPromise = false) => {
    const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result?.value
  }
  const click = async (testid) => ev(`(() => { const el = document.querySelector('[data-testid="${testid}"]'); if (!el) return 'MISSING'; el.click(); return 'ok' })()`)

  const savedBoards = await ev(`localStorage.getItem('dsh-boards-v1')`)
  const savedDisabled = await ev(`localStorage.getItem('dsh-plugins-disabled-v1')`)
  const savedInk = await ev(`localStorage.getItem('dsh-ink-canvas-v1')`)
  const initialBoards = JSON.parse(savedBoards || '[{"id":"v1","name":"我的白板"}]')
  const initialCurrent = await ev(`(localStorage.getItem('dsh-current-board-v1') || '')`)
  const tempPluginPath = path.join(PLUGINS_DIR, TEMP_PLUGIN)
  const hadTempPlugin = fs.existsSync(tempPluginPath)
  const originalShapes = await ev(`window.__editor ? window.__editor.getCurrentPageShapes().length : -1`)
  console.log('基线：', initialBoards.length, '块白板 ·', originalShapes, '个形状 · ink=', savedInk, '· disabled=', savedDisabled)

  const createdBoardIds = []
  try {
    // 1. 注册表与调试 API
    expect('window.dshPlugins 暴露', await ev(`!!window.dshPlugins`), true)
    const pluginIds = await ev(`window.dshPlugins.listPlugins().map(p => p.id)`)
    expect('内置插件 ≥5', pluginIds.length >= 5, true)
    expect('包含模板/收尾/专注/插件管理器', ['builtin.templates', 'builtin.outline', 'builtin.focus', 'builtin.plugins', 'builtin.core'].every((id) => pluginIds.includes(id)), true)
    const cmdIds = await ev(`window.dshPlugins.listCommands().map(c => c.id)`)
    expect('命令注册 ≥18', cmdIds.length >= 18, true)
    expect('核心命令齐全', ['core.command-palette', 'outline.export', 'focus.toggle', 'template.brainstorm', 'plugins.manager', 'core.ink-canvas-toggle'].every((id) => cmdIds.includes(id)), true)
    expect('旧 testid 保留', await ev(`['dsh-board-btn','dsh-help-btn','dsh-fps-btn'].every(t => !!document.querySelector('[data-testid="'+t+'"]'))`), true)
    expect('新快捷入口保留', await ev(`['dsh-command-palette-btn','dsh-plugin-btn-outline_export','dsh-plugin-btn-focus_toggle'].every(t => !!document.querySelector('[data-testid="'+t+'"]'))`), true)

    // 2. 命令面板 Ctrl+K 与搜索过滤
    await ev(`document.querySelector('[data-testid="dsh-command-palette-btn"]').click(), 'ok'`)
    await sleep(180)
    expect('命令面板打开', await ev(`!!document.querySelector('[data-testid="dsh-command-palette"]')`), true)
    expect('命令项可见', await ev(`document.querySelectorAll('[data-testid="dsh-command-item"]').length`), (n) => Number(n) >= 18)
    await ev(`(() => { const i = document.querySelector('[data-testid="dsh-command-input"]'); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '收尾'); i.dispatchEvent(new Event('input', { bubbles: true })); return 'ok' })()`)
    await sleep(120)
    expect('过滤收尾命令', await ev(`document.querySelector('[data-testid="dsh-command-item"]')?.getAttribute('data-command-id')`), 'outline.export')
    await ev(`document.querySelector('[data-testid="dsh-command-item"]').click(), 'ok'`)
    await sleep(220)
    expect('执行收尾命令弹出大纲面板', await ev(`!!document.querySelector('[data-testid="dsh-outline-panel"]')`), true)
    expect('空画布提示', await ev(`document.querySelector('[data-testid="dsh-outline-empty"]')?.textContent`), /先写几张便签/)
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
    await sleep(120)
    expect('Esc 可关面板', await ev(`!document.querySelector('[data-testid="dsh-plugin-panel"]')`), true)

    // 3. 临时白板 + 收尾整理（确定性、保留原文）
    await click('dsh-board-btn')
    await sleep(120)
    expect('白板面板含橡皮开关', await ev(`!!document.querySelector('[data-testid="dsh-eraser-speed-toggle"]')`), true)
    expect('白板面板含 AI 开关/状态', await ev(`!!document.querySelector('[data-testid="dsh-agent-toggle"]') && !!document.querySelector('[data-testid="dsh-agent-status"]')`), true)
    expect('白板面板含备份状态', await ev(`!!document.querySelector('[data-testid="dsh-backup-status"]')`), true)
    expect('模板入口可见', await ev(`document.querySelectorAll('[data-testid^="dsh-template-"]').length`), 4)
    await click('dsh-new-board')
    await sleep(700)
    const tmpBoard = JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`)).at(-1)
    createdBoardIds.push(tmpBoard.id)
    expect('新建临时白板', tmpBoard.name, /^白板 \d+$/)
    const added = await ev(`(() => {
      const ed = window.__editor
      const mk = (text, x, y) => ed.createShape({ type: 'note', x, y, props: { richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }, color: 'yellow', size: 'm' } })
      ed.run(() => { mk('用户原文-第一行', 0, 0); mk('用户原文-第二行', 300, 60); return true })
      return ed.getCurrentPageShapes().length
    })()`)
    expect('临时板写入 2 张便签', added, 2)
    await ev(`window.dshPlugins.runCommand('outline.export'), 'ok'`)
    await sleep(220)
    const md = await ev(`document.querySelector('[data-testid="dsh-outline-text"]')?.value || ''`)
    expect('大纲保留原文 1', md.includes('用户原文-第一行'), true)
    expect('大纲保留原文 2', md.includes('用户原文-第二行'), true)
    expect('大纲 Markdown 列表格式', /^- 用户原文-第一行/m.test(md), true)
    expect('大纲不修改画布', await ev(`window.__editor.getCurrentPageShapes().length`), 2)
    expect('复制/下载/关闭按钮', await ev(`['dsh-outline-copy','dsh-outline-download','dsh-outline-close'].every(t => !!document.querySelector('[data-testid="'+t+'"]'))`), true)
    await click('dsh-outline-close')
    await sleep(120)

    // 4. 模板新建（不污染已有白板 + 一步撤销）
    await click('dsh-board-btn')
    await sleep(120)
    await click('dsh-template-template.brainstorm')
    await sleep(1200)
    const boardsAfterTpl = JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`))
    const tplBoard = boardsAfterTpl.at(-1)
    createdBoardIds.push(tplBoard.id)
    expect('模板创建独立新白板', tplBoard.name, '头脑风暴')
    const tplInfo = await ev(`(() => {
      const sh = window.__editor.getCurrentPageShapes()
      return { count: sh.length, tagged: sh.filter(s => s.meta && s.meta.dshTemplate === 'template.brainstorm').length, types: [...new Set(sh.map(s => s.type))].sort().join(',') }
    })()`)
    expect('头脑风暴形状数=8', tplInfo.count, 8)
    expect('全部带模板标记', tplInfo.tagged, 8)
    expect('包含 note/text', tplInfo.types, 'note,text')
    expect('模板可一步撤销', await ev(`(() => { window.__editor.undo(); return window.__editor.getCurrentPageShapes().length })()`), 0)
    expect('模板可一步重做', await ev(`(() => { window.__editor.redo(); return window.__editor.getCurrentPageShapes().length })()`), 8)
    // 旧板不受污染
    await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(initialBoards[0].id)}), 'ok'`)
    await sleep(700)
    expect('原始白板形状数未变', await ev(`window.__editor.getCurrentPageShapes().length`), originalShapes)

    // 5. 专注模式
    await ev(`window.dshPlugins.runCommand('focus.toggle'), 'ok'`)
    await sleep(120)
    expect('专注模式 class 生效', await ev(`document.body.classList.contains('dsh-focus-mode')`), true)
    expect('退出提示可见', await ev(`!!document.querySelector('[data-testid="dsh-focus-exit"]')`), true)
    await click('dsh-focus-exit')
    await sleep(120)
    expect('退出专注恢复', await ev(`!document.body.classList.contains('dsh-focus-mode') && !document.querySelector('[data-testid="dsh-focus-exit"]')`), true)

    // 6. 插件管理器与开关持久化
    await click('dsh-board-btn')
    await sleep(120)
    await click('dsh-plugins-manager-btn')
    await sleep(180)
    expect('插件管理器面板打开', await ev(`!!document.querySelector('[data-testid="dsh-plugin-manager"]')`), true)
    expect('管理器含打开目录/重载按钮', await ev(`['dsh-plugins-folder','dsh-plugins-reload'].every(t => !!document.querySelector('[data-testid="'+t+'"]'))`), true)
    expect('内置插件行可见', await ev(`!!document.querySelector('[data-testid="dsh-plugin-row-builtin_focus"]')`), true)
    const toggleSel = '[data-testid="dsh-plugin-toggle-builtin_focus"]'
    await ev(`document.querySelector(${JSON.stringify(toggleSel)}).click(), 'ok'`)
    await sleep(150)
    expect('禁用内置插件持久化', await ev(`(JSON.parse(localStorage.getItem('dsh-plugins-disabled-v1')||'[]')).includes('builtin.focus')`), true)
    expect('禁用后命令消失', await ev(`window.dshPlugins.listCommands().some(c => c.id === 'focus.toggle')`), false)
    await ev(`document.querySelector(${JSON.stringify(toggleSel)}).click(), 'ok'`)
    await sleep(150)
    expect('重新启用后命令恢复', await ev(`window.dshPlugins.listCommands().some(c => c.id === 'focus.toggle')`), true)
    await click('dsh-panel-close')
    await sleep(120)

    // 7. 墨迹渲染切换（尊重初始设置，结束后复原）
    const inkBefore = await ev(`localStorage.getItem('dsh-ink-canvas-v1')`)
    const labelBefore = await ev(`document.querySelector('[data-testid="dsh-ink-canvas-toggle"]')?.textContent || ''`)
    await click('dsh-ink-canvas-toggle')
    await sleep(150)
    // Canvas 为实验项：只有显式 '1' 才是 Canvas，其余（含 null/0）都是 SVG
    const wasCanvas = inkBefore === '1'
    expect('墨迹开关写入持久化', await ev(`localStorage.getItem('dsh-ink-canvas-v1')`), wasCanvas ? '0' : '1')
    expect('墨迹按钮文案更新', await ev(`document.querySelector('[data-testid="dsh-ink-canvas-toggle"]')?.textContent`), wasCanvas ? /SVG/ : /Canvas/)
    expect('切换前标签匹配 getter', labelBefore, wasCanvas ? /Canvas/ : /SVG/)
    if (inkBefore !== null) await ev(`localStorage.setItem('dsh-ink-canvas-v1', ${JSON.stringify(inkBefore)}), 'ok'`)
    else await ev(`localStorage.removeItem('dsh-ink-canvas-v1'), 'ok'`)

    // 8. 本地插件加载 / 执行 / 禁用 / 重载
    fs.mkdirSync(PLUGINS_DIR, { recursive: true })
    fs.copyFileSync(path.join(process.cwd(), 'plugins-examples', 'stamp-time.js'), tempPluginPath)
    const reloadRes = await ev(`window.dshPlugins.reloadLocalPlugins()`, true)
    await sleep(200)
    expect('本地插件重载成功', reloadRes.errors, 0)
    expect('示例插件已注册', await ev(`window.dshPlugins.listPlugins().some(p => p.id === 'example.stamp-time')`), true)
    expect('示例命令出现在面板', await ev(`window.dshPlugins.listCommands().some(c => c.id === 'stamp.time')`), true)
    expect('示例工具条按钮出现', await ev(`!!document.querySelector('[data-testid="dsh-plugin-btn-stamp_time"]')`), true)
    await ev(`window.dshPlugins.runCommand('stamp.time'), 'ok'`)
    await sleep(150)
    expect('示例命令创建便签', await ev(`window.__editor.getCurrentPageShapes().some(s => s.meta && s.meta.dshPlugin === 'example.stamp-time')`), true)
    await ev(`window.__editor.undo(), 'ok'`)
  } finally {
    // 完整清理：删除临时白板/临时插件/复原 localStorage 与当前白板
    try {
      await ev(`(() => {
        const ids = ${JSON.stringify(createdBoardIds)}
        const boards = (JSON.parse(localStorage.getItem('dsh-boards-v1') || '[]')).filter(b => !ids.includes(b.id))
        localStorage.setItem('dsh-boards-v1', JSON.stringify(boards.length ? boards : [{ id: 'v1', name: '我的白板' }]))
        for (const id of ids) { try { indexedDB.deleteDatabase('TLDRAW_DOCUMENT_offline-whiteboard-' + id) } catch {} }
        return 'ok'
      })()`)
      if (hadTempPlugin) { /* 原本已有同名文件则保留 */ }
      else if (fs.existsSync(tempPluginPath)) fs.unlinkSync(tempPluginPath)
      await ev(`window.dshPlugins.reloadLocalPlugins()`, true)
      if (savedDisabled === null) await ev(`localStorage.removeItem('dsh-plugins-disabled-v1'), 'ok'`)
      else await ev(`localStorage.setItem('dsh-plugins-disabled-v1', ${JSON.stringify(savedDisabled)}), 'ok'`)
      if (savedInk === null) await ev(`localStorage.removeItem('dsh-ink-canvas-v1'), 'ok'`)
      else await ev(`localStorage.setItem('dsh-ink-canvas-v1', ${JSON.stringify(savedInk)}), 'ok'`)
      const firstId = initialBoards[0]?.id || 'v1'
      await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(firstId)}), 'ok'`)
      await sleep(400)
      await ev(`location.reload(), 'ok'`)
      await sleep(2500)
    } catch (err) { console.warn('清理警告:', err) }
    ws.close()
  }
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
  if (fail > 0) process.exitCode = 1
}

main().catch((err) => { console.error('验证异常:', err); process.exitCode = 1 })
