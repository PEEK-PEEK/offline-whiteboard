# 离线白板画布 MCP

让 DSH agent 读取本机「离线白板」桌面软件当前画布：

单工具 `whiteboard_canvas`（读写合一）：
- **读**（`action` 省略或 `"read"`）：默认 → 完整结构化 JSON（形状、文本、页面坐标包围盒、颜色、连线绑定、笔迹简化路径、区域聚类、选中状态）；`mode:"summary"` 轻量摘要；`include_image:true` 附带当前画布 PNG；`include_ink:false` / `include_connections:false` 精简输出
- **写**（`action:"write"` + `items`）：`note` / `text` / `shape` / `arrow` / `brush_text`（真实手绘笔迹书法）/ `art_text` / `delete` / `clear_agent`。用户与 AI 共用同一画布；AI 写入是普通形状（`meta.dshAgent` 标记），用户可继续编辑/删除，Ctrl+Z 可一步撤销；用户正在落笔时等间隙执行，不打断笔画

数据来自软件自动导出的 `%APPDATA%\离线白板\agent\current.json` / `current.png`，纯本机、不联网。

![离线白板 → Agent](preview.svg)
