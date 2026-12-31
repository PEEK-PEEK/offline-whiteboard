// 离线白板本地插件示例：在当前视口中心贴一张「当前时间」便签
// 安装：复制到 %APPDATA%\离线白板\plugins\，然后在「插件管理器」点「重新加载插件」
// 安全提示：本地插件是您信任的 JS 代码，与 DSH 插件一样直接运行在白板页面内。
api.registerPlugin({
  id: 'example.stamp-time',
  name: '时间戳便签',
  version: '1.0.0',
  description: '一键在当前视口中心贴一张当前日期时间便签（可一步撤销）',
  setup(pluginApi) {
    const run = (ctx) => {
      const ed = ctx.editor
      if (!ed) { ctx.toast('画布尚未就绪'); return }
      const now = new Date()
      const text = `${now.toLocaleDateString('zh-CN')} ${now.toLocaleTimeString('zh-CN', { hour12: false })}`
      const vb = ed.getViewportPageBounds()
      const ox = (vb.minX ?? vb.x ?? 0) + (vb.w ?? 1280) / 2
      const oy = (vb.minY ?? vb.y ?? 0) + (vb.h ?? 720) / 2
      ed.run(() => {
        ed.createShape({
          type: 'note',
          x: ox - 100,
          y: oy - 100,
          props: {
            color: 'yellow',
            size: 'm',
            richText: {
              type: 'doc',
              content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
            },
          },
          meta: { dshPlugin: 'example.stamp-time' },
        })
      })
      ctx.toast('已贴时间便签：' + text)
    }
    pluginApi.registerCommand({
      id: 'stamp.time',
      title: '贴一张当前时间便签',
      description: '在当前视口中心插入日期与时间便签，可 Ctrl+Z 撤销',
      icon: '🕒',
      category: '插件',
      keywords: ['时间', '便签', '时间戳', 'stamp'],
      run,
    })
    pluginApi.registerToolbarButton({
      id: 'stamp.time',
      title: '贴一张当前时间便签（也可 Ctrl+K 搜索「时间」）',
      icon: '🕒',
      onClick: run,
    })
  },
})
