// 离线白板用户自制模板示例：注册「我的复盘」模板
// 安装：复制到 %APPDATA%\离线白板\plugins\，然后在左上角三横杠 →「插件管理…」点「重新加载插件」
// 使用：Ctrl+K 搜索「我的复盘」并回车，在当前白板一次性铺好结构（一步撤销）
// 安全提示：本地插件是您信任的 JS 代码，与 DSH 插件一样直接运行在白板页面内。
api.registerPlugin({
  id: 'example.my-template',
  name: '我的复盘模板',
  version: '1.0.0',
  description: '用户自制模板：三列复盘结构，在命令面板调用',
  setup(pluginApi) {
    const richText = (text) => ({
      type: 'doc',
      content: String(text).split('\n').map((line) => ({
        type: 'paragraph',
        ...(line ? { content: [{ type: 'text', text: line }] } : {}),
      })),
    })
    // registerTemplate 会自动在命令面板生成一条「模板：我的复盘」命令（category：我的模板），
    // build(editor, ctx) 由运行时包在 editor.run 内提交，可一步撤销。
    pluginApi.registerTemplate({
      id: 'template.my-retro',
      name: '我的复盘',
      description: '做得好的 / 待改进 / 下一步，一次铺好可撤销',
      icon: '✦',
      build(editor, ctx) {
        const vb = editor.getViewportPageBounds()
        const ox = (vb.minX ?? vb.x ?? 0) + (vb.w ?? 1280) / 2
        const oy = (vb.minY ?? vb.y ?? 0) + (vb.h ?? 720) / 2
        const cols = [
          { x: ox - 480, color: 'green', title: '做得好的' },
          { x: ox - 150, color: 'orange', title: '待改进' },
          { x: ox + 180, color: 'blue', title: '下一步' },
        ]
        for (const c of cols) {
          editor.createShape({
            type: 'text',
            x: c.x + 55,
            y: oy - 235,
            props: { richText: richText(c.title), color: c.color, size: 'm' },
            meta: { dshPlugin: 'example.my-template' },
          })
          editor.createShape({
            type: 'geo',
            x: c.x,
            y: oy - 190,
            props: { geo: 'rectangle', w: 290, h: 380, color: c.color, fill: 'semi', dash: 'draw', size: 'm' },
            meta: { dshPlugin: 'example.my-template' },
          })
          editor.createShape({
            type: 'note',
            x: c.x + 45,
            y: oy - 145,
            props: { color: 'yellow', size: 'm' },
            meta: { dshPlugin: 'example.my-template' },
          })
        }
      },
    })
  },
})
