![Agent 读取离线白板结构化画布并写回便签与标注](preview.svg)

## 插件级 DSH 集成（v1.2.0）

- **单工具 `whiteboard_canvas`**：`mode:"full" | "summary" | "outline"`（outline 只读生成按空间排序的 Markdown 大纲）；写回便签、文字、图形、箭头、自由笔迹、书法与删除；`_mcp.revision` / `_mcp.changesSinceLastRead` 感知用户改动。
- **4 个中文工作流 prompts**（自动附本机精简画布上下文，不携带大体积笔迹）：`whiteboard_review`（挑毛病）、`whiteboard_organize`（聚类整理）、`whiteboard_outline`（收尾大纲）、`whiteboard_continue`（接着想）。可选参数 `focus` / `max_items`。
- **只读 resources**：`whiteboard://current/summary`、`whiteboard://current/json`、`whiteboard://current/image`（≤4MB PNG base64）、`whiteboard://boards/index`，以及模板 `whiteboard://board/{id}` 读取各白板副本，均带 `_mcp` 数据年龄与中文错误处理。
- **安全边界**：AI 协作开关默认关，需用户在「左上角三横杠 → 白板与备份…」面板底部手动开启；数据纯本机、不联网；先读后写；`update`/`delete` 默认只能操作 AI 自建（`meta.dshAgent`）形状，用户形状需先征得用户明确同意并在该项传 `allowUserShapes:true`，锁定形状一律禁动；每次写入可 Ctrl+Z 撤销；写入绑定入队时的活跃白板 id（切换白板后返回 `BOARD_MISMATCH`），超时命令通过 `cancelled/<id>` 撤回标记撤回。
