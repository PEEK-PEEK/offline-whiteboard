---
name: offline-whiteboard
description: "读取或写入本机「离线白板」桌面软件的当前画布：当用户提到白板/画布/我画的图/草图/我做的游戏 UI/界面布局/便签内容，或要基于白板上画的东西分析、总结、复述、添加标注/便签/说明时使用。通过单工具 whiteboard_canvas 读写画布（结构化形状/文本/坐标/连线 + 渲染图；写回支持便签/文字/图形/箭头/删除）。"
---

# 离线白板画布（offline-whiteboard）

用户有一个本机的「离线白板」桌面软件（Electron，独立窗口），画布内容会自动导出给 agent；agent 也可以通过该软件写回画布，与用户一起编辑同一块白板。

## 一个工具搞定：`whiteboard_canvas`

MCP server `whiteboard` 只暴露一个工具 `whiteboard_canvas`，分为**读**和**写**：

### 读：`action` 省略或 `"read"`

| 参数 | 默认 | 作用 |
|---|---|---|
| `mode` | `"full"` | `"full"` 完整结构化画布；`"summary"` 只返回白板名、形状计数、文字清单、区域聚类、视口、选中 id |
| `include_ink` | `true` | full 模式下是否包含每笔的简化路径 `sampledPoints`；设 `false` 减小体积 |
| `include_connections` | `true` | 是否包含箭头连线绑定关系 |
| `include_image` | `false` | 设 `true` 时同结果附带当前画布 PNG 渲染图 + 文件路径 |

推荐：
- “看看我白板上画了什么 / 游戏 UI 怎么样” → `{action:"read", include_image:true}`（视觉模型看图；文本模型看同结果的 JSON）
- 只要文字概览 → `{mode:"summary"}`
- 详细几何/笔迹/连线 → `{}` 或 `{include_ink:false}`

### 写：`action:"write"` + `items` 数组

AI 写入是画布上的**普通 tldraw 形状**（默认黄色便签 / 蓝色文字图形，`meta.dshAgent` 标记），用户可随时继续画、移动、编辑、删除；AI 一次写入会在用户落笔间隙执行，不打断笔画；用户可按 **Ctrl+Z** 撤销本次 AI 写入。

| `op` | 字段 | 说明 |
|---|---|---|
| `note` | `text, x, y, color?, size?` | 便签（text 必填） |
| `text` | `text, x, y, color?, size?` | 纯文字（text 必填） |
| `shape` | `shape, x, y, w, h, text?, color?, fill?, size?` | 图形：rectangle / ellipse / triangle / diamond / cloud / star / heart / pentagon / hexagon / octagon / oval / rhombus / trapezoid / check-box / x-box |
| `arrow` | `x1, y1, x2, y2` 或 `from:[x,y], to:[x,y]`，`text?, color?` | 箭头（可选标签） |
| `brush_text` | `text, x, y, fontSize?, fontFamily?, color?, size?, strokeScale?` | **真实画笔手写**：字体栅格化→骨架细化→生成多条 freehand draw 笔迹（不是图片）；默认华文行楷 fontSize 260，可写书法/标题 |
| `art_text` | `text, x, y, fontSize?, fontFamily?, color?` | 艺术字图片（一般用 brush_text 更自然） |
| `delete` | `ids: string[]` | 删除指定形状（通常是之前的 AI 形状或用户点名要删的） |
| `clear_agent` | 无 | 删除**所有由 AI 写入**的形状，用户自己的笔迹/形状不受影响 |

- 坐标用**页面坐标**（x 向右、y 向下，单位像素）。写入前先读一次 `whiteboard_canvas`，选在没有遮挡的位置放标注；可用 `viewport.visiblePageBounds` 保证写的内容在当前屏幕内可见。
- 单次最多 100 个操作；`timeout_ms` 默认 15000ms；软件未运行时写入会明确报错。
- 用户说“帮我标一下/给这个草图加说明/加个便签/把要点贴到白板上”时，先读画布，再用 `{action:"write", items:[...]}`；写完后简短说明写了哪些东西及位置，并告知可 Ctrl+Z 撤销。
- 只是想让 AI 分析时**不要擅自写入**；写入应服务用户明确意图。

## 兜底：直接读导出文件

- 目录：`%APPDATA%\离线白板\agent`（本机 `C:\Users\55056\AppData\Roaming\离线白板\agent`）
- `current.json` — 结构化画布，`format: "dsh-whiteboard-canvas-v1"`：`board`、`viewport`、`summary`、`shapes`、`ink`、`connections`、`artifacts`、`selectedShapeIds`
- `current.png` / `current.svg` — 当前画布渲染图（PNG 最长边最多 1600px）
- `boards-index.json` 与 `boards/<id>.json|png|svg` — 多白板索引与副本
- 有视觉时可用 read_image 读 `current.png`

## 读懂画布的建议

- **先看渲染图再看 JSON**：手绘草图 / 游戏 UI 用 PNG 理解整体布局；JSON 拿准确的文字、坐标、分组与关系。
- 坐标：页面坐标，x 向右、y 向下；`bounds` 是 `{x,y,w,h}`（x,y 左上角）。`viewport.visiblePageBounds` 是当前屏幕可见区域。
- 文字：`summary.texts` / `shapes[].text` 是便签、文本、图形标签、箭头标签的文字。
- 连线：`connections[].fromId → toId` 是箭头/绑定关系，对应 `shapes` 的 id。
- 手绘笔迹：`ink[]` 每项 `bounds` 是包围盒，`sampledPoints` 是简化折线（最多 16 点），`pointCount` 是原始点数；`summary.regions` 按邻近关系把笔迹/形状聚成区域。
- 选中：`selectedShapeIds` 是用户当前选中的形状；用户说“这个/选中的”优先看它。

## 数据新鲜度与边界

- 软件自动导出：内容/视口/选中变化后静默约 1.5 秒写盘（PNG 渲染稍慢）。返回的 `_mcp.dataAgeMs` 是文件年龄。
- 文件不存在或 `dataAgeMs` 很大（>30s）：先提醒用户打开「离线白板」软件、确认画面，再等 1~2 秒重试；不要直接断定画布为空。
- 导出的是**当前白板**（用户正在看的那块）；多白板索引在 `boards-index.json`，单板副本在 `agent/boards/`。
- 写入命令走 `agent/commands` → 渲染层执行 → `agent/results`；软件未运行（心跳 `app-heartbeat.json` 过期）时写入工具会直接报错，不会凭空成功。
- `clear_agent` 只删 `meta.dshAgent` 标记的形状；`delete` 按 id 删除，谨慎使用。
