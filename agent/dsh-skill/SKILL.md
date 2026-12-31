---
name: offline-whiteboard
description: "读取本机「离线白板」桌面软件的当前画布：当用户提到白板/画布/我画的图/草图/我做的游戏 UI/界面布局/便签内容，或要基于白板上画的东西分析、总结、复述时使用。通过 whiteboard MCP 工具（或兜底读取 agent 导出文件）拿到结构化形状/文本/坐标/连线与渲染图。"
---

# 离线白板画布（offline-whiteboard）

用户有一个本机的「离线白板」桌面软件（Electron，独立窗口），画布内容会自动导出给 agent。

## 怎么读

优先使用 MCP 工具（server：`whiteboard`）：

- `whiteboard_get_summary` — 轻量摘要：白板名、形状计数、文字清单、区域聚类、选中 id、视口。先调它了解大概。
- `whiteboard_get_canvas` — 完整结构化 JSON：`shapes`（文本/便签/图形/图片/箭头，含 `bounds: {x,y,w,h}` 页面坐标、颜色、`text`、`start/end`、绑定等）、`ink`（每笔：`bounds`、`color`、`size`、`sampledPoints` 简化折线）、`connections`（箭头绑定 `fromId→toId`）、`summary.regions`（按邻近聚类的区域）、`selectedShapeIds`、`viewport`。参数 `include_ink:false` 可省掉笔迹路径。
- `whiteboard_get_image` — 当前画布的 PNG 渲染图（也支持 `format:"svg"`）。视觉模型可直接看图；图路径在返回文本里，图片数据为 base64。

如果当前会话没有 `whiteboard_*` 工具（例如 MCP 未挂载，或刚安装还没重开会话）：

1. 直接用 shell 读导出文件：`%APPDATA%\离线白板\agent\current.json`（本机为 `C:\Users\55056\AppData\Roaming\离线白板\agent\current.json`）与 `current.png` / `current.svg`；`boards-index.json` 是多白板索引。
2. `current.json` schema：`format: "dsh-whiteboard-canvas-v1"`；`board`、`viewport`、`summary`、`shapes`、`ink`、`connections`、`artifacts`。
3. 看图：用 read_image 读取 `current.png`（如果模型支持图像输入）。

## 读懂画布的建议

- **先看渲染图再看 JSON**：用户画的手绘草图/游戏 UI，用 PNG 理解整体布局；JSON 用来拿准确的文字、坐标、分组与关系。
- 坐标：页面坐标，原点在页面原点，x 向右、y 向下；`bounds` 是 `[x,y,w,h]`（x,y 为左上角）。`viewport.visiblePageBounds` 是当前屏幕可见区域。
- 文字：`summary.texts` / `shapes[].text` 是便签、文本、图形标签、箭头标签的文字。
- 连线：`connections[].fromId → toId` 是箭头/绑定关系，两端 id 对应 `shapes` 里的 id。
- 手绘笔迹：`ink[]` 每项的 `bounds` 是包围盒，`sampledPoints` 是简化折线（最多16点），`pointCount` 是原始点数；`summary.regions` 按邻近关系把笔迹/形状聚成区域。
- 选中：`selectedShapeIds` 是用户当前选中的形状；若用户说“这个/选中的”，优先看它。

## 数据新鲜度

导出由软件自动完成：画布内容/视口/选中变化后静默约 1.5 秒写盘（PNG 渲染略慢）。返回的 `_mcp.dataAgeMs` 是文件年龄。

- 如果文件不存在或年龄很大（>30s），先提醒用户打开「离线白板」软件、确认画面，再等 1~2 秒重试。
- 用户刚画完立刻问时，若数据看起来滞后，请等待重新调用，不要直接断定画布为空。
- 目前导出的是**当前白板**（用户正在看的那块）；多白板索引在 `boards-index.json`，单个白板副本在 `agent/boards/<id>.json|png|svg`。
- 读服务只读；若要修改画布内容，先给用户方案，不要假设能写入。
