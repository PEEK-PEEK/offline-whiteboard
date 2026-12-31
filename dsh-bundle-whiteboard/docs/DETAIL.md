# 离线白板画布 MCP

让 DSH agent 读取本机「离线白板」桌面软件当前画布：

单工具 `whiteboard_canvas`：
- 默认 → 完整结构化 JSON（形状、文本、页面坐标包围盒、颜色、连线绑定、笔迹简化路径、区域聚类、选中状态）
- `mode:"summary"` → 轻量文字摘要
- `include_image:true` → 同一结果附带当前画布 PNG 渲染图
- `include_ink:false` / `include_connections:false` → 精简输出

数据来自软件自动导出的 `%APPDATA%\离线白板\agent\current.json` / `current.png`，纯本机、不联网。

![离线白板 → Agent](preview.svg)
