# 离线白板画布 MCP

让 DSH agent 读取本机「离线白板」桌面软件当前画布：

- `whiteboard_get_canvas` → 结构化 JSON（形状、文本、页面坐标包围盒、颜色、连线绑定、笔迹简化路径、区域聚类、选中状态）
- `whiteboard_get_summary` → 轻量文字摘要
- `whiteboard_get_image` → 当前画布 PNG 渲染图（或 SVG）

数据来自软件自动导出的 `%APPDATA%\离线白板\agent\current.json` / `current.png`，纯本机、不联网。

![离线白板 → Agent](preview.svg)
