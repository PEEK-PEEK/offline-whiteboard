---
name: offline-whiteboard
description: "读取本机「离线白板」桌面软件的当前画布：当用户提到白板/画布/我画的图/草图/我做的游戏 UI/界面布局/便签内容，或要基于白板上画的东西分析、总结、复述时使用。通过 whiteboard_canvas 单工具（或兜底读取 agent 导出文件）拿到结构化形状/文本/坐标/连线与渲染图。"
---

# 离线白板画布（offline-whiteboard）

用户有一个本机的「离线白板」桌面软件（Electron，独立窗口），画布内容会自动导出给 agent。

## 一个工具搞定：`whiteboard_canvas`

MCP server `whiteboard` 只暴露一个工具：

`whiteboard_canvas` 参数（都可省略，按需要对号入座）：

| 参数 | 默认 | 作用 |
|---|---|---|
| `mode` | `"full"` | `"full"` 返回完整结构化画布；`"summary"` 只返回白板名、形状计数、文字清单、区域聚类、视口、选中 id |
| `include_ink` | `true` | full 模式下是否包含每笔的简化路径 `sampledPoints`；设 `false` 可减小体积 |
| `include_connections` | `true` | 是否包含箭头连线绑定关系 |
| `include_image` | `false` | 设 `true` 时同一结果里附带当前画布 PNG 渲染图（image 内容块）+ 文件路径 |

**推荐调用方式**：

1. 用户说“看看我白板上画了什么 / 我做的游戏 UI 怎么样 / 这个界面长啥样” → 调 `whiteboard_canvas` 带 `{"include_image": true}`（若模型有视觉能力；模型不能看图时仍可用同一结果里的 JSON）。
2. 只想快速看文字/结构 → `{"mode": "summary"}`。
3. 需要详细几何/笔迹/连线 → 默认 `{}`（或 `{"include_ink": false}` 精简）。
4. 如果当前会话没有 `whiteboard_canvas` 工具（例如 MCP 未挂载或刚安装还没新开 session）→ 用兜底路径读文件。

## 兜底：直接读导出文件

- 目录：`%APPDATA%\离线白板\agent`（本机 `C:\Users\55056\AppData\Roaming\离线白板\agent`）
- `current.json` — 结构化画布，`format: "dsh-whiteboard-canvas-v1"`：`board`、`viewport`、`summary`、`shapes`、`ink`、`connections`、`artifacts`、`selectedShapeIds`
- `current.png` / `current.svg` — 当前画布渲染图（PNG 最长边最多 1600px）
- `boards-index.json` 与 `boards/<id>.json|png|svg` — 多白板索引与副本
- 有视觉时可用 read_image 读 `current.png`

## 读懂画布的建议

- **先看渲染图再看 JSON**：手绘草图 / 游戏 UI 用 PNG 理解整体布局；JSON 用来拿准确的文字、坐标、分组与关系。
- 坐标：页面坐标，x 向右、y 向下；`bounds` 是 `{x,y,w,h}`（x,y 左上角）。`viewport.visiblePageBounds` 是当前屏幕可见区域（取景框）。
- 文字：`summary.texts` / `shapes[].text` 是便签、文本、图形标签、箭头标签的文字。
- 连线：`connections[].fromId → toId` 是箭头/绑定关系，对应 `shapes` 里的 id。
- 手绘笔迹：`ink[]` 每项 `bounds` 是包围盒，`sampledPoints` 是简化折线（最多 16 点），`pointCount` 是原始点数；`summary.regions` 按邻近关系把笔迹/形状聚成区域。
- 选中：`selectedShapeIds` 是用户当前选中的形状；用户说“这个/选中的”优先看它。

## 数据新鲜度与边界

- 软件自动导出：内容/视口/选中变化后静默约 1.5 秒写盘（PNG 渲染稍慢）。返回的 `_mcp.dataAgeMs` 是文件年龄。
- 文件不存在或 `dataAgeMs` 很大（>30s）：先提醒用户打开「离线白板」软件、确认画面，再等 1~2 秒重试；不要直接断定画布为空。
- 导出的是**当前白板**（用户正在看的那块）；多白板索引在 `boards-index.json`，单板副本在 `agent/boards/`。
- 只读：若想让 agent 修改画布内容，先给用户方案，当前服务不写入画布。
