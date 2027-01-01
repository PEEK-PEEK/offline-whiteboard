// 内置插件：插件管理器（列出 builtin / local，启用禁用持久化，打开目录与重载）
import { definePlugin, isPluginDisabled, setPluginDisabled } from '../runtime'
import type { PluginAPI, PluginRecord } from '../types'

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text != null) node.textContent = text
  return node
}

export function renderPluginManager(container: HTMLElement, api: PluginAPI): () => void {
  const root = el('div', 'dsh-pm')
  root.dataset.testid = 'dsh-plugin-manager'
  container.appendChild(root)

  const render = () => {
    root.replaceChildren()
    const bar = el('div', 'dsh-pm-bar')
    const folder = el('button', 'dsh-btn', '打开插件文件夹')
    folder.dataset.testid = 'dsh-plugins-folder'
    folder.title = '打开 %APPDATA%\\离线白板\\plugins'
    folder.addEventListener('click', () => api.openPluginsFolder())
    const reload = el('button', 'dsh-btn dsh-btn-primary', '重新加载插件')
    reload.dataset.testid = 'dsh-plugins-reload'
    reload.title = '重新扫描本地插件目录并刷新命令'
    reload.addEventListener('click', async () => {
      reload.disabled = true
      try {
        const res = await api.reloadLocalPlugins()
        api.toast(`已加载 ${res.loaded} 个本地插件${res.errors ? `，${res.errors} 个失败` : ''}`)
      } finally {
        reload.disabled = false
        // runtimeRefresh 会通知本面板的 render 订阅；只走这一处刷新，避免重复重绘
        api.emit('runtimeRefresh')
      }
    })
    bar.append(folder, reload)
    root.appendChild(bar)

    root.appendChild(el('div', 'dsh-pm-tip', '内置插件与本地 *.js 插件共用同一套 API。本地插件是您信任的 JS 代码，在主页面上下文执行；请勿运行来源不明或含死循环的脚本，详见 docs/插件开发.md。'))

    const list = el('div', 'dsh-pm-list')
    const plugins: PluginRecord[] = api.listPlugins()
    for (const p of plugins) {
      const key = api.getPluginDisableKey(p)
      const enabled = !isPluginDisabled(key) && p.enabled
      const row = el('div', 'dsh-pm-row')
      row.dataset.testid = `dsh-plugin-row-${p.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`

      const info = el('div', 'dsh-pm-info')
      const title = el('div', 'dsh-pm-name', `${p.name} `)
      title.appendChild(el('span', 'dsh-pm-ver', `v${p.version}`))
      title.appendChild(el('span', 'dsh-pm-src', p.source === 'builtin' ? '内置' : '本地'))
      info.appendChild(title)
      info.appendChild(el('div', 'dsh-pm-desc', p.error ? `⚠ 错误：${p.error}` : p.description || p.id))

      const toggle = el('button', 'dsh-pm-toggle' + (enabled ? ' on' : ''))
      toggle.dataset.testid = `dsh-plugin-toggle-${p.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
      toggle.title = enabled ? '禁用此插件' : '启用此插件'
      toggle.setAttribute('aria-label', `${enabled ? '禁用' : '启用'}插件 ${p.name}`)
      toggle.setAttribute('aria-pressed', String(enabled))
      toggle.appendChild(el('span', 'dsh-pm-knob'))
      toggle.addEventListener('click', async () => {
        toggle.disabled = true
        try {
          const next = !enabled
          if (p.source === 'local') {
            setPluginDisabled(key, !next)
            await api.reloadLocalPlugins()
          } else {
            api.setPluginEnabled(p.id, next)
          }
        } finally {
          toggle.disabled = false
          // 由 runtimeRefresh 的订阅统一重绘，确保本地插件 await 加载完成后列表状态已更新
          api.emit('runtimeRefresh')
        }
      })
      row.append(info, toggle)
      list.appendChild(row)
    }
    root.appendChild(list)
  }

  render()
  const unsub = api.on('runtimeRefresh', render)
  return () => unsub()
}

export function registerPluginsManagerPlugin(api: PluginAPI): void {
  api.registerPlugin(definePlugin({
    id: 'builtin.plugins',
    name: '插件管理器',
    version: '1.3.0',
    description: '管理内置与本地插件、打开插件文件夹、重载插件',
    setup(api) {
      api.registerCommand({
        id: 'plugins.manager',
        title: '打开插件管理器',
        description: '查看/启用/禁用已加载插件，打开本地插件文件夹并重新加载',
        icon: '⊞',
        category: '插件',
        keywords: ['插件', '管理', '加载', '目录', '禁用'],
        run: () => api.openPanel('builtin.plugin-manager'),
      })
      api.registerCommand({
        id: 'plugins.reload',
        title: '重新加载本地插件',
        icon: '↻',
        category: '插件',
        keywords: ['插件', '重载', '刷新'],
        run: () => {
          api.reloadLocalPlugins().then((res) => api.toast(`已加载 ${res.loaded} 个本地插件${res.errors ? `，${res.errors} 个失败` : ''}`))
        },
      })
      api.registerCommand({
        id: 'plugins.folder',
        title: '打开本地插件文件夹',
        icon: '📁',
        category: '插件',
        keywords: ['插件', '文件夹', '目录'],
        run: () => api.openPluginsFolder(),
      })
      api.registerPanel({
        id: 'builtin.plugin-manager',
        title: '插件管理器',
        width: 620,
        render: (container) => renderPluginManager(container, api),
      })
    },
  }))
}
