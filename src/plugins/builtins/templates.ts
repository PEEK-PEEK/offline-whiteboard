// 内置插件：白板模板（新建白板时一次性创建初始结构，一步撤销）
import type { Editor } from 'tldraw'
import { definePlugin, type PluginAPI, type PluginContext, type TemplateDefinition } from '../types'

function richText(text: string) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n')
  return {
    type: 'doc',
    content: lines.map((line) => ({
      type: 'paragraph',
      ...(line ? { content: [{ type: 'text', text: line }] } : {}),
    })),
  }
}

type ShapeSpec = {
  type: 'note' | 'text' | 'geo' | 'arrow'
  x: number
  y: number
  props: Record<string, unknown>
}

function originOf(editor: Editor): { x: number; y: number } {
  try {
    const vb = editor.getViewportPageBounds() as unknown as Record<string, number>
    const x = vb.minX ?? vb.x ?? 0
    const y = vb.minY ?? vb.y ?? 0
    const w = vb.w ?? (vb.maxX != null ? vb.maxX - x : 1280)
    const h = vb.h ?? (vb.maxY != null ? vb.maxY - y : 720)
    return { x: x + w / 2, y: y + h / 2 }
  } catch {
    return { x: 0, y: 0 }
  }
}

function textShape(x: number, y: number, text: string, color = 'blue', size = 'm'): ShapeSpec {
  return { type: 'text', x, y, props: { richText: richText(text), color, size } }
}
function note(x: number, y: number, color: string, label = ''): ShapeSpec {
  return { type: 'note', x, y, props: { color, size: 'm', ...(label ? { richText: richText(label) } : {}) } }
}
function box(x: number, y: number, w: number, h: number, color: string, label = ''): ShapeSpec {
  return {
    type: 'geo',
    x,
    y,
    props: {
      geo: 'rectangle',
      w,
      h,
      color,
      fill: 'semi',
      dash: 'draw',
      size: 'm',
      ...(label ? { richText: richText(label) } : {}),
    },
  }
}

function brainstorm(ox: number, oy: number): ShapeSpec[] {
  const out: ShapeSpec[] = [
    textShape(ox - 100, oy - 380, '头脑风暴', 'blue', 'l'),
    note(ox - 100, oy - 100, 'yellow', '中心主题'),
  ]
  const colors = ['blue', 'light-blue', 'green', 'light-green', 'orange', 'violet']
  for (let i = 0; i < 6; i++) {
    const a = (-90 + i * 60) * (Math.PI / 180)
    const x = ox + Math.cos(a) * 340 - 100
    const y = oy + Math.sin(a) * 280 - 100
    out.push(note(x, y, colors[i]))
  }
  return out
}

function decision(ox: number, oy: number): ShapeSpec[] {
  const out: ShapeSpec[] = [textShape(ox - 120, oy - 360, '对比决策', 'blue', 'l')]
  const cols = [
    { x: ox - 510, color: 'blue', title: '选项 A' },
    { x: ox - 140, color: 'orange', title: '权衡' },
    { x: ox + 230, color: 'green', title: '选项 B' },
  ]
  for (const c of cols) {
    out.push(textShape(c.x + 70, oy - 245, c.title, c.color, 'm'))
    out.push(box(c.x, oy - 200, 280, 420, c.color))
    out.push(note(c.x + 40, oy - 150, c.color === 'blue' ? 'light-blue' : c.color === 'orange' ? 'yellow' : 'light-green'))
    out.push(note(c.x + 40, oy + 90, c.color === 'blue' ? 'light-blue' : c.color === 'orange' ? 'yellow' : 'light-green'))
  }
  return out
}

function weekly(ox: number, oy: number): ShapeSpec[] {
  const out: ShapeSpec[] = [textShape(ox - 100, oy - 340, '本周计划', 'blue', 'l')]
  const days = ['周一', '周二', '周三', '周四', '周五']
  const colors = ['blue', 'light-blue', 'green', 'orange', 'violet']
  const w = 190, gap = 20
  const startX = ox - (days.length * w + (days.length - 1) * gap) / 2
  days.forEach((day, i) => {
    const x = startX + i * (w + gap)
    out.push(textShape(x + 55, oy - 235, day, colors[i], 'm'))
    out.push(box(x, oy - 190, w, 370, colors[i]))
    out.push(note(x + 15, oy - 150, 'yellow'))
    out.push(note(x + 15, oy + 60, 'light-blue'))
  })
  return out
}

function retro(ox: number, oy: number): ShapeSpec[] {
  const out: ShapeSpec[] = [textShape(ox - 80, oy - 340, '复盘', 'blue', 'l')]
  const cols = [
    { x: ox - 480, color: 'green', title: '做得好的' },
    { x: ox - 150, color: 'orange', title: '待改进' },
    { x: ox + 180, color: 'blue', title: '下一步' },
  ]
  for (const c of cols) {
    out.push(textShape(c.x + 55, oy - 235, c.title, c.color, 'm'))
    out.push(box(c.x, oy - 190, 290, 380, c.color))
    out.push(note(c.x + 45, oy - 145, 'yellow'))
    out.push(note(c.x + 45, oy + 65, 'light-blue'))
  }
  return out
}

const BUILDERS: Record<string, (ox: number, oy: number) => ShapeSpec[]> = {
  'template.brainstorm': brainstorm,
  'template.decision': decision,
  'template.weekly': weekly,
  'template.retro': retro,
}

/** 在当前视口中心一次性创建模板结构（已包在 editor.run 中，可一步撤销） */
export function buildTemplateShapes(editor: Editor, templateId: string): number {
  const fn = BUILDERS[templateId]
  if (!fn) return 0
  const { x: ox, y: oy } = originOf(editor)
  const specs = fn(ox, oy)
  for (const spec of specs) {
    editor.createShape({
      type: spec.type,
      x: spec.x,
      y: spec.y,
      props: spec.props as never,
      meta: { dshTemplate: templateId },
    } as never)
  }
  return specs.length
}

/** 供外部（含 pending template 机制）调用：一次 run + 自动 zoomToFit */
export function applyTemplate(editor: Editor, templateId: string): number {
  if (templateId === 'template.blank') return 0
  if (!BUILDERS[templateId]) return 0
  const count = editor.run(() => buildTemplateShapes(editor, templateId))
  try { editor.zoomToFit({ animation: { duration: 180 } } as never) } catch {}
  return count
}

const TEMPLATES: TemplateDefinition[] = [
  { id: 'template.blank', name: '空白草稿纸', description: '干净画布，自由发挥', icon: '□' },
  { id: 'template.brainstorm', name: '头脑风暴', description: '中心主题 + 6 张彩色便签', icon: '✳' },
  { id: 'template.decision', name: '对比决策', description: '选项 A / 权衡 / 选项 B', icon: '⚖' },
  { id: 'template.weekly', name: '周计划', description: '周一至周五五列', icon: '▦' },
  { id: 'template.retro', name: '复盘', description: '做得好的 / 待改进 / 下一步', icon: '↺' },
]

export function registerTemplatesPlugin(api: PluginAPI): void {
  api.registerPlugin(definePlugin({
    id: 'builtin.templates',
    name: '白板模板',
    version: '1.3.0',
    description: '新建白板时一键铺好结构，旧板不受影响',
    setup(api) {
      for (const t of TEMPLATES) {
        api.registerTemplate(t)
        api.registerCommand({
          id: t.id,
          title: `模板：${t.name}`,
          description: `新建一块「${t.name}」白板（${t.description || '空白'}）`,
          icon: t.icon,
          category: '模板',
          keywords: ['模板', '新建', t.name, t.id],
          run: (ctx: PluginContext) => {
            ctx.createBoard(t.name === '空白草稿纸' ? undefined : t.name, t.id)
            ctx.toast(t.id === 'template.blank' ? '已新建空白白板' : `已新建「${t.name}」白板`)
          },
        })
      }
    },
  }))
}
