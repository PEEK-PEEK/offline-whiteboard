// 内置插件：插件管理器（列出 builtin / local，启用禁用持久化，打开目录与重载）
import { definePlugin, isPluginDisabled, setPluginDisabled, type PluginAPI, type PluginRecord } from '../runtime'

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
      const res = await api.reloadLocalPlugins()
      api.toast(`已加载 ${res.loaded} 个本地插件${res.errors ? `，${res.errors} 个失败` : ''}`)
      api.emit('runtimeRefresh')
      render()
    })
    bar.append(folder, reload)
    root.appendChild(bar)

    root.appendChild(el('div', 'dsh-pm-tip', '内置插件与本地 *.js 插件共用同一套 API。本地插件是您信任的 JS 代码，见 docs/插件开发.md。'))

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
      toggle.addEventListener('click', () => {
        const next = !enabled
        setPluginDisabled(key, !next)
        if (p.source === 'local') {
          api.reloadLocalPlugins()
        } else {
          api.setPluginEnabled(p.id, next)
        }
        api.emit('runtimeRefresh')
        render()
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
