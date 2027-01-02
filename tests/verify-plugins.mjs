// 验证精简版 UI 与插件系统（CDP；自建临时白板与临时本地插件，结束时复原，不残留示例插件、不碰用户白板）
//
// 运行：npm test（或 node tests/verify-plugins.mjs，需软件以 --remote-debugging-port=9223 启动）
//
// 本地插件目录安全策略（本文件内建）：
//   - 只写入本脚本专属命名的临时示例文件（dsh-verify-stamp-<pid>.js / dsh-verify-template-<pid>.js）；
//   - 写入前若发现同名文件已存在，先把原内容读入内存备份，结束后原样写回；原本不存在则结束后删除；
//   - 无论断言成功与否，finally 都会清理临时文件并调用 window.dshPlugins.reloadLocalPlugins()，
//     确保 example.stamp-time / example.my-template / stamp.time / template.my-retro 不会残留或干扰用户环境。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { connect, withTempBoard } from './helpers/cdp.mjs'

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
let PLUGINS_DIR = path.join(APPDATA, '离线白板', 'plugins')
const TEMP_STAMP = `dsh-verify-stamp-${process.pid}.js`
const TEMP_TEMPLATE = `dsh-verify-template-${process.pid}.js`
const EXAMPLE_DIR = fileURLToPath(new URL('../plugins-examples/', import.meta.url))

const ctx = await connect()
const { ev, sleep, mouse, key } = ctx
const dirRes = await ev(`window.dshDesktop && window.dshDesktop.getPluginsDir ? window.dshDesktop.getPluginsDir() : null`)
if (dirRes && dirRes.ok && dirRes.dir) PLUGINS_DIR = dirRes.dir
console.log('测试使用目标实例插件目录:', PLUGINS_DIR)

let pass = 0, fail = 0
const expect = (name, got, want) => {
  let ok
  if (want instanceof RegExp) ok = want.test(String(got))
  else if (typeof want === 'function') ok = !!want(got)
  else ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: ${typeof got === 'string' ? got.slice(0, 180) : JSON.stringify(got)}`)
}

const click = async (testid) => ev(`(() => { const el = document.querySelector('[data-testid="${testid}"]'); if (!el) return 'MISSING'; el.click(); return 'ok' })()`)
const realClick = async (testid) => {
  const rect = await ev(`(() => { const el = document.querySelector('[data-testid="${testid}"]'); if (!el) return null; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) })()`)
  if (!rect) return 'MISSING'
  const { x, y } = JSON.parse(rect)
  await mouse('mouseMoved', x, y, { buttons: 0 })
  await mouse('mousePressed', x, y, { buttons: 1 })
  await mouse('mouseReleased', x, y, { buttons: 0 })
  return 'ok'
}
const openMenu = async () => {
  await key('Escape')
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
const waitEditorSwap = async (prevExprName, timeoutMs = 10000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const ok = await ev(`(() => { const e = window.__editor; return !!(e && e !== window.${prevExprName} && typeof e.getCurrentPageShapes === 'function') })()`)
    if (ok) return true
    await sleep(150)
  }
  return false
}

try {
  await withTempBoard(ctx, async ({ tempBoardId, origBoardId, origShapes, origBoards, origList }) => {
    console.log('临时白板:', tempBoardId, '· 原白板:', origBoardId, '· 原板形状数:', origShapes)

    // 仅本脚本需要复原的额外键（dsh-boards-v1 / render-mode / bg / eraser* 由 withTempBoard 统一恢复）
    const savedDisabled = await ev(`localStorage.getItem('dsh-plugins-disabled-v1')`)
    const savedBg = await ev(`localStorage.getItem('dsh-bg-mode-v1')`)
    const stampPath = path.join(PLUGINS_DIR, TEMP_STAMP)
    const templatePath = path.join(PLUGINS_DIR, TEMP_TEMPLATE)
    const backups = new Map() // 路径 → 原始内容（Buffer）；null 表示原本不存在

    // 1. 注册表与极简工具栏
    expect('window.dshPlugins 暴露', await ev(`!!window.dshPlugins`), true)
    const pluginIds = await ev(`window.dshPlugins.listPlugins().map(p => p.id)`)
    expect('内置插件 = core/focus/plugins', ['builtin.core', 'builtin.focus', 'builtin.plugins'].every((id) => pluginIds.includes(id)), true)
    expect('已移除模板与收尾内置插件', await ev(`['builtin.templates','builtin.outline'].some(id => window.dshPlugins.listPlugins().some(p => p.id === id))`), false)
    const cmdIds = await ev(`window.dshPlugins.listCommands().map(c => c.id)`)
    expect('核心命令齐全', ['core.command-palette', 'core.new-board', 'core.bg-cycle', 'core.copy-png', 'core.help', 'focus.toggle', 'plugins.manager', 'plugins.reload', 'plugins.folder'].every((id) => cmdIds.includes(id)), true)
    expect('无内置模板/收尾/墨迹切换命令', await ev(`window.dshPlugins.listCommands().some(c => /^(outline\\.|template\\.|core\\.ink-canvas-toggle)/.test(c.id))`), false)
    expect('工具条含页面入口 + 背景/专注/FPS 三个按钮', await ev(`[...document.querySelectorAll('.dsh-toolbar [data-testid]')].map(e => e.dataset.testid).join(',')`), 'page-menu.button,dsh-bg-btn,dsh-focus-btn,dsh-fps-btn')
    expect('页面命令齐全且原生页面菜单已隐藏（页面入口已并入气泡栏、不重复）', await ev(`['core.new-page','core.next-page','core.prev-page'].every(id => window.dshPlugins.listCommands().some(c => c.id === id)) && !document.querySelector('.tlui-page-menu__trigger')`), true)
    expect('旧工具条按钮已移除', await ev(`['dsh-board-btn','dsh-help-btn','dsh-command-palette-btn','dsh-ink-canvas-toggle','dsh-plugins-manager-btn'].some(t => !!document.querySelector('[data-testid="'+t+'"]'))`), false)
    expect('无自定插件工具条按钮', await ev(`!!document.querySelector('[data-testid^="dsh-plugin-btn-"]')`), false)
    expect('tldraw 原生汉堡菜单存在', await ev(`!!document.querySelector('[data-testid="main-menu.button"]')`), true)

    // 2. 原生菜单分组：自定义八项入口 + 原生菜单项
    await openMenu()
    expect('原生菜单内容保留（原生分组≥2）', await ev(`document.querySelectorAll('.tlui-menu .tlui-menu__group').length >= 2`), true)
    expect('自定义菜单分组存在（含白板项的分组）', await ev(`!!document.querySelector('[data-testid="main-menu.dsh-boards"]')?.closest('.tlui-menu__group')`), true)
    expect('菜单自定义入口齐全（八项，含多人协同与墨迹引擎切换）', await ev(`['dsh-boards','dsh-plugins','dsh-command-palette','dsh-focus','dsh-bg','dsh-render-mode','dsh-collab','dsh-help'].every(id => !!document.querySelector('[data-testid="main-menu.'+id+'"]'))`), true)
    expect('菜单项中文标签生效', await ev(`document.querySelector('[data-testid="main-menu.dsh-boards"]')?.textContent`), /白板与备份/)
    expect('墨迹引擎菜单标签不再写「SVG 矢量·默认」', await ev(`document.querySelector('[data-testid="main-menu.dsh-render-mode"]')?.textContent || ''`), (t) => t.includes('墨迹引擎：') && !t.includes('默认'))
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
    await sleep(120)

    // 3. 菜单 → 白板与备份面板（无模板区、无墨迹切换、无插件按钮）
    await menuItem('dsh-boards')
    expect('白板面板打开', await ev(`!!document.querySelector('[data-testid="dsh-board-panel"]')`), true)
    expect('画布体检保留', await ev(`!!document.querySelector('[data-testid="dsh-canvas-health"]')`), true)
    expect('新建白板保留', await ev(`!!document.querySelector('[data-testid="dsh-new-board"]')`), true)
    expect('备份/恢复保留', await ev(`['dsh-open-backups','dsh-restore-backup','dsh-backup-status'].every(t => !!document.querySelector('[data-testid="'+t+'"]'))`), true)
    expect('面板含「恢复上一代备份」按钮', await ev(`!!document.querySelector('[data-testid="dsh-restore-prev-backup"]')`), true)
    expect('面板无模板网格/墨迹切换/插件按钮', await ev(`!!document.querySelector('[data-testid^="dsh-template-"]') || !!document.querySelector('[data-testid="dsh-ink-canvas-toggle"]') || !!document.querySelector('[data-testid="dsh-plugins-manager-btn"]')`), false)
    if (await ev(`!!window.dshDesktop && typeof window.dshDesktop.saveAgentExport === 'function'`)) {
      expect('面板含 AI 协作开关/状态', await ev(`!!document.querySelector('[data-testid="dsh-agent-toggle"]') && !!document.querySelector('[data-testid="dsh-agent-status"]')`), true)
    }
    expect('去重：设置面板已移除重复的橡皮加速开关（唯一开关留在橡皮工具面板）', await ev(`!!document.querySelector('[data-testid="dsh-eraser-speed-toggle"]')`), false)
    expect('设置面板含主题三态选择器（浅色/深色/跟随系统）', await ev(`['dsh-theme-light','dsh-theme-dark','dsh-theme-system'].every(id => !!document.querySelector('[data-testid="'+id+'"]'))`), true)
    expect('AI 协作开关采用统一 switch 语义', await ev(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.getAttribute('role')`), 'switch')

    // 3b. 双主题与原生偏好同源同步测试（切完恢复原偏好）
    const prevColorScheme = await ev(`window.__editor.user.getUserPreferences().colorScheme || 'system'`)
    await ev(`document.querySelector('[data-testid="dsh-theme-dark"]').click(); 1`)
    await sleep(200)
    const darkOk = await ev(`(() => {
      const app = document.querySelector('.dsh-app')
      const modal = document.querySelector('[data-testid="dsh-board-panel"]')
      const bg = modal ? getComputedStyle(modal).backgroundColor : ''
      return app?.classList.contains('tl-theme__dark') && bg !== 'rgb(255, 255, 255)' && bg !== 'rgb(252, 252, 252)' && window.__editor.user.getIsDarkMode() === true
    })()`)
    expect('切深色后 .dsh-app 与弹窗同步深色（不再是白底补丁失效）', darkOk, true)
    await ev(`document.querySelector('[data-testid="dsh-theme-light"]').click(); 1`)
    await sleep(150)
    expect('切回浅色后 .dsh-app 同步浅色且画布偏好为 light', await ev(`document.querySelector('.dsh-app')?.classList.contains('tl-theme__light') && window.__editor.user.getUserPreferences().colorScheme === 'light'`), true)
    await ev(`window.__editor.user.updateUserPreferences({ colorScheme: ${JSON.stringify(prevColorScheme)} }); 1`)
    await sleep(200)

    // 3c. 弹窗互斥：开着白板面板时打开帮助，旧面板自动关闭，Esc 一次只关当前这一个
    await ev(`window.dispatchEvent(new CustomEvent('dsh-ui-action', { detail: 'help' })); 1`)
    await sleep(150)
    expect('互斥：打开帮助后白板设置面板自动关闭（不叠层）', `${await ev(`!!document.querySelector('[data-testid="dsh-board-panel"]')`)}/${await ev(`!!document.querySelector('[data-testid="dsh-help"]')`)}`, 'false/true')
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
    await sleep(120)
    expect('互斥后 Esc 关闭当前帮助且不残留其它面板', await ev(`!document.querySelector('[data-testid="dsh-help"]') && !document.querySelector('[data-testid="dsh-board-panel"]')`), true)
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'ok'`)
    await sleep(120)
    expect('Esc 关闭白板面板', await ev(`!document.querySelector('[data-testid="dsh-board-panel"]')`), true)

    // 4. 在临时白板写入内容（原白板不动），稍后切回原板核对形状数
    const beforeShapes = await ev(`window.__editor.getCurrentPageShapes().length`)
    await ev(`(() => {
      const ed = window.__editor
      ed.run(() => { ed.createShape({ type: 'note', x: 0, y: 0, props: { richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '验证便签' }] }] }, color: 'yellow', size: 'm' } }); return true })
      return ed.getCurrentPageShapes().length
    })()`)
    expect('临时板写入 1 张便签', await ev(`window.__editor.getCurrentPageShapes().length - ${beforeShapes}`), 1)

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

    // 8. 菜单 → 帮助弹层（不再提默认模板/收尾整理/墨迹切换旧话）
    await menuItem('dsh-help')
    const helpText = await ev(`document.querySelector('[data-testid="dsh-help"]')?.textContent || ''`)
    expect('帮助弹层打开且指向三横杠菜单', helpText, /左上角三横杠菜单/)
    expect('帮助不再提旧功能', helpText, (t) => !/收尾整理|Markdown|Canvas\/SVG|从模板新建|▦ 我的白板/.test(t))
    await click('dsh-help-close')
    await sleep(120)

    // 9. 专注模式（命令与退出按钮）
    await ev(`window.dshPlugins.runCommand('focus.toggle'), 'ok'`)
    await sleep(120)
    expect('专注模式 class 生效', await ev(`document.body.classList.contains('dsh-focus-mode')`), true)
    expect('退出提示可见', await ev(`!!document.querySelector('[data-testid="dsh-focus-exit"]')`), true)
    await click('dsh-focus-exit')
    await sleep(120)
    expect('退出专注恢复', await ev(`!document.body.classList.contains('dsh-focus-mode') && !document.querySelector('[data-testid="dsh-focus-exit"]')`), true)
    // 原生专注模式与自定义专注状态双向同步验证
    await ev(`window.__editor.updateInstanceState({ isFocusMode: true }); 1`)
    await sleep(200)
    expect('原生偏好切专注时插件专注状态同步进入', await ev(`document.body.classList.contains('dsh-focus-mode') && !!document.querySelector('[data-testid="dsh-focus-exit"]')`), true)
    await ev(`window.__editor.updateInstanceState({ isFocusMode: false }); 1`)
    await sleep(200)
    expect('原生偏好退出专注时插件状态同步退出', await ev(`!document.body.classList.contains('dsh-focus-mode')`), true)
    // 原生网格开关与背景状态同步验证（结束后恢复原背景）
    await ev(`window.__testSavedBg = localStorage.getItem('dsh-bg-mode-v1'); window.__editor.updateInstanceState({ isGridMode: false }); 1`)
    await sleep(120)
    await ev(`window.__editor.updateInstanceState({ isGridMode: true }); 1`)
    await sleep(150)
    expect('原生切网格开启时背景状态同步为 grid', await ev(`localStorage.getItem('dsh-bg-mode-v1') === 'grid'`), true)
    await ev(`window.__editor.updateInstanceState({ isGridMode: false }); 1`)
    await sleep(150)
    expect('原生切网格关闭时背景状态同步为 plain', await ev(`localStorage.getItem('dsh-bg-mode-v1') === 'plain'`), true)
    await ev(`(() => { localStorage.setItem('dsh-bg-mode-v1', window.__testSavedBg || 'dots'); window.__editor.updateInstanceState({ isGridMode: localStorage.getItem('dsh-bg-mode-v1') === 'grid' }); return 1 })()`)

    // 10. 本地插件示例：命令 + 用户自制模板（写入专属临时文件，结束后恢复/删除并重载）
    try {
      fs.mkdirSync(PLUGINS_DIR, { recursive: true })
      for (const [dest, srcName] of [[stampPath, 'stamp-time.js'], [templatePath, 'my-template.js']]) {
        // 关键安全步骤：同名文件若已存在（用户自己的文件），先备份原内容到内存；否则标记为原本不存在（结束后删除）
        if (fs.existsSync(dest)) backups.set(dest, fs.readFileSync(dest))
        else backups.set(dest, null)
        fs.copyFileSync(path.join(EXAMPLE_DIR, srcName), dest)
      }
      const reloadRes = await ev(`window.dshPlugins.reloadLocalPlugins()`, { awaitPromise: true, timeoutMs: 15000 })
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
      await sleep(100)
      expect('自制模板一步撤销', await ev(`window.__editor.getCurrentPageShapes().filter(s => s.meta && s.meta.dshPlugin === 'example.my-template').length`), 0)
    } finally {
      // 10.1 恢复/删除临时插件文件
      for (const [dest, original] of backups) {
        try {
          if (original === null) { if (fs.existsSync(dest)) fs.unlinkSync(dest) }
          else fs.writeFileSync(dest, original)
        } catch (err) { console.warn('临时插件文件恢复失败:', dest, err?.message || err) }
      }
      // 10.2 恢复插件禁用状态 + 背景设置，然后重载插件把测试命令彻底清掉
      try {
        if (savedDisabled === null) await ev(`localStorage.removeItem('dsh-plugins-disabled-v1'), 'ok'`)
        else await ev(`localStorage.setItem('dsh-plugins-disabled-v1', ${JSON.stringify(savedDisabled)}), 'ok'`)
        if (savedBg === null) await ev(`localStorage.removeItem('dsh-bg-mode-v1'), 'ok'`)
        else await ev(`localStorage.setItem('dsh-bg-mode-v1', ${JSON.stringify(savedBg)}), 'ok'`)
        await ev(`window.dshPlugins.reloadLocalPlugins()`, { awaitPromise: true, timeoutMs: 15000 })
        await sleep(250)
        expect('临时示例插件清理后无残留插件记录', await ev(`window.dshPlugins.listPlugins().filter(p => p.source === 'local' && (p.file === ${JSON.stringify(TEMP_STAMP)} || p.file === ${JSON.stringify(TEMP_TEMPLATE)})).length`), 0)
      } catch (err) { console.warn('插件清理警告:', err?.message || err) }

      // 10.3 切回原白板核对原板形状数未变（随后由 withTempBoard 负责恢复白板列表与删除临时板）
      try {
        await ev(`window.__wbPrevForOrigCheck = window.__editor, 'ok'`)
        await ev(`window.dshPlugins.getContext().switchBoard(${JSON.stringify(origBoardId)}), 'ok'`)
        const okBack = await waitEditorSwap('__wbPrevForOrigCheck')
        await sleep(900)
        if (origShapes >= 0) {
          expect('切回原白板后形状数未变（测试未触碰用户内容）', await ev(`window.__editor.getCurrentPageShapes().length`), origShapes)
        }
        if (!okBack) console.warn('切回原白板时未检测到 editor 实例切换（可能未重建）')
      } catch (err) { console.warn('切回原白板核对异常:', err?.message || err) }
    }
  })
} catch (err) {
  fail++
  console.error('验证异常:', err)
} finally {
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  await ctx.close()
  process.exit(fail ? 1 : 0)
}
