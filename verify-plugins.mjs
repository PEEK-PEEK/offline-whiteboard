// 验证精简版 UI 与插件系统（CDP 9223；自建/清理临时白板与临时本地插件，结束时复原）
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
const TEMP_STAMP = 'dsh-verify-stamp-time.js'
const TEMP_TEMPLATE = 'dsh-verify-my-template.js'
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
  const realClick = async (testid) => {
    const rect = await ev(`(() => { const el = document.querySelector('[data-testid="${testid}"]'); if (!el) return null; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) })()`)
    if (!rect) return 'MISSING'
    const { x, y } = JSON.parse(rect)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    return 'ok'
  }
  const openMenu = async () => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' })
    await sleep(120)
    await realClick('main-menu.button')
    await sleep(250)
  }
  const menuItem = async (id) => {
    await openMenu()
    const r = await realClick(`main-menu.${id}`)
    await sleep(180)
    return r
  }

  const savedBoards = await ev(`localStorage.getItem('dsh-boards-v1')`)
  const savedDisabled = await ev(`localStorage.getItem('dsh-plugins-disabled-v1')`)
  const savedBg = await ev(`localStorage.getItem('dsh-bg-mode-v1')`)
  const initialBoards = JSON.parse(savedBoards || '[{"id":"v1","name":"我的白板"}]')
  const stampPath = path.join(PLUGINS_DIR, TEMP_STAMP)
  const templatePath = path.join(PLUGINS_DIR, TEMP_TEMPLATE)
  const hadStamp = fs.existsSync(stampPath)
  const hadTemplate = fs.existsSync(templatePath)
  const originalShapes = await ev(`window.__editor ? window.__editor.getCurrentPageShapes().length : -1`)
  console.log('基线：', initialBoards.length, '块白板 ·', originalShapes, '个形状 · bg=', savedBg, '· disabled=', savedDisabled)

  const createdBoardIds = []
  try {
    // 1. 注册表与极简工具栏
    expect('window.dshPlugins 暴露', await ev(`!!window.dshPlugins`), true)
    const pluginIds = await ev(`window.dshPlugins.listPlugins().map(p => p.id)`)
    expect('内置插件 = core/focus/plugins', ['builtin.core', 'builtin.focus', 'builtin.plugins'].every((id) => pluginIds.includes(id)), true)
    expect('已移除模板与收尾内置插件', await ev(`['builtin.templates','builtin.outline'].some(id => window.dshPlugins.listPlugins().some(p => p.id === id))`), false)
    const cmdIds = await ev(`window.dshPlugins.listCommands().map(c => c.id)`)
    expect('核心命令齐全', ['core.command-palette', 'core.new-board', 'core.bg-cycle', 'core.copy-png', 'core.help', 'focus.toggle', 'plugins.manager', 'plugins.reload', 'plugins.folder'].every((id) => cmdIds.includes(id)), true)
    expect('无内置模板/收尾/墨迹切换命令', await ev(`window.dshPlugins.listCommands().some(c => /^(outline\\.|template\\.|core\\.ink-canvas-toggle)/.test(c.id))`), false)
    expect('工具条保留背景/专注/FPS 三个按钮', await ev(`[...document.querySelectorAll('.dsh-toolbar [data-testid]')].map(e => e.dataset.testid).join(',')`), 'dsh-bg-btn,dsh-focus-btn,dsh-fps-btn')
    expect('旧工具条按钮已移除', await ev(`['dsh-board-btn','dsh-help-btn','dsh-command-palette-btn','dsh-ink-canvas-toggle','dsh-plugins-manager-btn'].some(t => !!document.querySelector('[data-testid="'+t+'"]'))`), false)
    expect('无自定插件工具条按钮', await ev(`!!document.querySelector('[data-testid^="dsh-plugin-btn-"]')`), false)
    expect('tldraw 原生汉堡菜单存在', await ev(`!!document.querySelector('[data-testid="main-menu.button"]')`), true)

    // 2. 原生菜单分组：六项入口 + 原生菜单项
    await openMenu()
    expect('原生菜单内容保留（原生分组≥2）', await ev(`document.querySelectorAll('.tlui-menu .tlui-menu__group').length >= 2`), true)
    expect('自定义菜单分组存在（含白板项的分组）', await ev(`!!document.querySelector('[data-testid="main-menu.dsh-boards"]')?.closest('.tlui-menu__group')`), true)
    expect('菜单自定义入口齐全（含墨迹引擎切换）', await ev(`['dsh-boards','dsh-plugins','dsh-command-palette','dsh-focus','dsh-bg','dsh-render-mode','dsh-help'].every(id => !!document.querySelector('[data-testid="main-menu.'+id+'"]'))`), true)
    expect('菜单项中文标签生效', await ev(`document.querySelector('[data-testid="main-menu.dsh-boards"]')?.textContent`), /白板与备份/)
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
    await sleep(120)

    // 3. 菜单 → 白板与备份面板（无模板区、无墨迹切换、无插件按钮）
    await menuItem('dsh-boards')
    expect('白板面板打开', await ev(`!!document.querySelector('[data-testid="dsh-board-panel"]')`), true)
    expect('画布体检保留', await ev(`!!document.querySelector('[data-testid="dsh-canvas-health"]')`), true)
    expect('新建白板保留', await ev(`!!document.querySelector('[data-testid="dsh-new-board"]')`), true)
    expect('备份/恢复保留', await ev(`['dsh-open-backups','dsh-restore-backup','dsh-backup-status'].every(t => !!document.querySelector('[data-testid="'+t+'"]'))`), true)
    expect('面板无模板网格/墨迹切换/插件按钮', await ev(`!!document.querySelector('[data-testid^="dsh-template-"]') || !!document.querySelector('[data-testid="dsh-ink-canvas-toggle"]') || !!document.querySelector('[data-testid="dsh-plugins-manager-btn"]')`), false)
    if (await ev(`!!window.dshDesktop && typeof window.dshDesktop.saveAgentExport === 'function'`)) {
      expect('面板含 AI 协作开关/状态', await ev(`!!document.querySelector('[data-testid="dsh-agent-toggle"]') && !!document.querySelector('[data-testid="dsh-agent-status"]')`), true)
    }
    expect('面板含橡皮加速开关', await ev(`!!document.querySelector('[data-testid="dsh-eraser-speed-toggle"]')`), true)
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
    await sleep(120)
    expect('Esc 关闭白板面板', await ev(`!document.querySelector('[data-testid="dsh-board-panel"]')`), true)

    // 4. 自建临时白板并写入内容，验证不影响原板
    await menuItem('dsh-boards')
    const panelOk = await ev(`!!document.querySelector('[data-testid="dsh-board-panel"]')`)
    if (!panelOk) throw new Error('白板面板未打开，中止以免污染用户白板')
    const beforeCreateBoards = JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`))
    await click('dsh-new-board')
    await sleep(900)
    const afterCreateBoards = JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`))
    const tmpBoard = afterCreateBoards.find(b => !beforeCreateBoards.some(x => x.id === b.id))
    if (!tmpBoard) throw new Error('新建临时白板失败，中止')
    createdBoardIds.push(tmpBoard.id)
    expect('新建临时白板', tmpBoard.name, /^白板 \d+$/)
    const added = await ev(`(() => {
      const ed = window.__editor
      ed.run(() => { ed.createShape({ type: 'note', x: 0, y: 0, props: { richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '验证便签' }] }] }, color: 'yellow', size: 'm' } }); return true })
      return ed.getCurrentPageShapes().length
    })()`)
    expect('临时板写入 1 张便签', added, 1)
    await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(initialBoards[0].id)}), 'ok'`)
    await sleep(700)
    expect('原始白板形状数未变', await ev(`window.__editor.getCurrentPageShapes().length`), originalShapes)

    // 5. 菜单 → 插件管理器与开关持久化
    await menuItem('dsh-plugins')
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

    // 6. 菜单 → 命令面板与搜索过滤
    await menuItem('dsh-command-palette')
    expect('命令面板打开', await ev(`!!document.querySelector('[data-testid="dsh-command-palette"]')`), true)
    expect('命令项可见', await ev(`document.querySelectorAll('[data-testid="dsh-command-item"]').length`), (n) => Number(n) >= 11)
    await ev(`(() => { const i = document.querySelector('[data-testid="dsh-command-input"]'); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '专注'); i.dispatchEvent(new Event('input', { bubbles: true })); return 'ok' })()`)
    await sleep(120)
    expect('过滤专注命令', await ev(`document.querySelector('[data-testid="dsh-command-item"]')?.getAttribute('data-command-id')`), 'focus.toggle')
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
    await sleep(120)
    expect('Esc 关闭命令面板', await ev(`!document.querySelector('[data-testid="dsh-command-palette"]')`), true)

    // 7. 菜单 → 背景切换（结束后复原）
    const bgBefore = await ev(`localStorage.getItem('dsh-bg-mode-v1')`)
    await menuItem('dsh-bg')
    const bgAfter = await ev(`localStorage.getItem('dsh-bg-mode-v1')`)
    expect('菜单切换背景生效', bgAfter, () => bgAfter !== bgBefore && ['dots', 'grid', 'plain'].includes(bgAfter))
    if (bgBefore === null) await ev(`localStorage.removeItem('dsh-bg-mode-v1'), 'ok'`)
    else await ev(`localStorage.setItem('dsh-bg-mode-v1', ${JSON.stringify(bgBefore)}), 'ok'`)

    // 8. 菜单 → 帮助弹层（更新文案，不再提默认模板/收尾整理/墨迹切换）
    await menuItem('dsh-help')
    const helpText = await ev(`document.querySelector('[data-testid="dsh-help"]')?.textContent || ''`)
    expect('帮助弹层打开且指向三横杠菜单', helpText, /左上角三横杠菜单/)
    expect('帮助不再提旧功能', helpText, (t) => !/收尾整理|Markdown|Canvas\/SVG|从模板新建|▦ 我的白板/.test(t))
    await click('dsh-help-close')
    await sleep(120)

    // 9. 专注模式（Ctrl+Shift+F 与命令）
    await ev(`window.dshPlugins.runCommand('focus.toggle'), 'ok'`)
    await sleep(120)
    expect('专注模式 class 生效', await ev(`document.body.classList.contains('dsh-focus-mode')`), true)
    expect('退出提示可见', await ev(`!!document.querySelector('[data-testid="dsh-focus-exit"]')`), true)
    await click('dsh-focus-exit')
    await sleep(120)
    expect('退出专注恢复', await ev(`!document.body.classList.contains('dsh-focus-mode') && !document.querySelector('[data-testid="dsh-focus-exit"]')`), true)

    // 10. 本地插件示例：命令 + 用户自制模板
    fs.mkdirSync(PLUGINS_DIR, { recursive: true })
    fs.copyFileSync(path.join(process.cwd(), 'plugins-examples', 'stamp-time.js'), stampPath)
    fs.copyFileSync(path.join(process.cwd(), 'plugins-examples', 'my-template.js'), templatePath)
    const reloadRes = await ev(`window.dshPlugins.reloadLocalPlugins()`, true)
    await sleep(200)
    expect('本地示例插件重载成功', reloadRes && typeof reloadRes.loaded === 'number' && reloadRes.loaded >= 2, true)
    expect('两个示例插件已注册', await ev(`['example.stamp-time','example.my-template'].every(id => window.dshPlugins.listPlugins().some(p => p.id === id))`), true)
    expect('示例命令与模板命令出现在面板', await ev(`window.dshPlugins.listCommands().some(c => c.id === 'stamp.time') && window.dshPlugins.listTemplates().some(t => t.id === 'template.my-retro') && window.dshPlugins.listCommands().some(c => c.id === 'template.my-retro')`), true)
    await ev(`window.dshPlugins.runCommand('stamp.time'), 'ok'`)
    await sleep(150)
    expect('示例命令创建便签', await ev(`window.__editor.getCurrentPageShapes().some(s => s.meta && s.meta.dshPlugin === 'example.stamp-time')`), true)
    await ev(`window.__editor.undo(), 'ok'`)
    await ev(`window.dshPlugins.runCommand('template.my-retro'), 'ok'`)
    await sleep(150)
    const tplCount = await ev(`window.__editor.getCurrentPageShapes().filter(s => s.meta && s.meta.dshPlugin === 'example.my-template').length`)
    expect('自制模板一次性铺 9 个形状', tplCount, 9)
    await ev(`window.__editor.undo(), 'ok'`)
    expect('自制模板一步撤销', await ev(`window.__editor.getCurrentPageShapes().filter(s => s.meta && s.meta.dshPlugin === 'example.my-template').length`), 0)
  } finally {
    // 完整清理：只删除本脚本创建的白板/临时插件，复原 localStorage，不触碰其他数据
    try {
      await ev(`(() => {
        const ids = ${JSON.stringify(createdBoardIds)}
        if (${JSON.stringify(savedBoards)}) localStorage.setItem('dsh-boards-v1', ${JSON.stringify(savedBoards || '[]')})
        for (const id of ids) {
          try { indexedDB.deleteDatabase('TLDRAW_DOCUMENT_v2offline-whiteboard-' + id) } catch {}
          try { indexedDB.deleteDatabase('TLDRAW_DOCUMENT_offline-whiteboard-' + id) } catch {}
        }
        if (indexedDB.databases) {
          indexedDB.databases().then(list => { for (const d of list) { if (d.name && ids.some(id => d.name.endsWith('-' + id))) { try { indexedDB.deleteDatabase(d.name) } catch {} } } }).catch(() => {})
        }
        return 'ok'
      })()`)
      if (!hadStamp && fs.existsSync(stampPath)) fs.unlinkSync(stampPath)
      if (!hadTemplate && fs.existsSync(templatePath)) fs.unlinkSync(templatePath)
      await ev(`window.dshPlugins.reloadLocalPlugins()`, true)
      if (savedDisabled === null) await ev(`localStorage.removeItem('dsh-plugins-disabled-v1'), 'ok'`)
      else await ev(`localStorage.setItem('dsh-plugins-disabled-v1', ${JSON.stringify(savedDisabled)}), 'ok'`)
      if (savedBg === null) await ev(`localStorage.removeItem('dsh-bg-mode-v1'), 'ok'`)
      else await ev(`localStorage.setItem('dsh-bg-mode-v1', ${JSON.stringify(savedBg)}), 'ok'`)
      await ev(`location.reload(), 'ok'`)
      await sleep(3500)
    } catch (err) { console.warn('清理警告:', err) }
    ws.close()
  }
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
  if (fail > 0) process.exitCode = 1
}

main().catch((err) => { console.error('验证异常:', err); process.exitCode = 1 })
