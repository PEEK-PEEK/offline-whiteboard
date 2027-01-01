# 历史验证脚本隔离区（legacy-quarantine）

⚠️ **警告：这里的脚本仅作历史参考归档，禁止在用户的真实环境随意运行，也不会被 `npm test` 执行。**

这些脚本来自早期开发阶段（v1.x 迭代过程），在编写时没有统一的临时白板隔离与指针释放保护。它们中的多数存在下列危险行为：

- **直接写入当前白板**：例如在「v1」或当前活跃板上创建 / 删除形状，且删除时未传 `ignoreShapeLock`，可能删掉用户的真实笔迹或锁定对象；
- **修改 localStorage / 白板列表（`dsh-boards-v1`）**：切换、新建或清理白板后不一定恢复原列表，可能让用户的白板列表残留测试板或丢失条目；
- **依赖已不存在的旧接口 / 旧构建产物**：部分脚本硬编码了 `dist/index.html` 的相对路径、旧版 `meta.dshMasks` 遮罩模型、旧面板 testid，甚至用固定端口自行拉起 Edge 调试实例；其中 `verify-mcp.mjs` / `verify-write.mjs` / `verify-ops.mjs` 通过相对路径 `agent/whiteboard-mcp.mjs` 启动 MCP（移动到这里后相对路径已失效），`verify-ai-plugin.mjs --live` 会操作运行中的白板与命令队列；
- **可能连接 9223 调试端口**：在用户正在运行白板软件时运行它们，会通过 CDP 派发真实鼠标/键盘事件、改相机、改模式，甚至触发 `location.reload()`。

## 现在的正确做法

真正需要回归验证时，请使用仓库的 `npm test`（入口 `tests/run-all.mjs`）或单独运行 `tests/verify-*.mjs`：

- 所有用例统一通过 `tests/helpers/cdp.mjs` 的 `connect()` 连接调试端口，并内建指针释放保护；
- 所有用例通过 `withTempBoard()` 在**临时新建白板**上操作，结束后切回原白板、恢复 localStorage、删除临时白板的 IndexedDB，并核对 `dsh-boards-v1` 与运行前完全一致；
- `tests/run-all.mjs` 会在全部测试前后各校验一次用户白板列表，不一致即报警并以非零码退出。

## 文件清单（原根目录 `verify-*.mjs`）

| 文件 | 早期用途 | 主要风险 |
|---|---|---|
| `verify-v2.mjs` | v2 缩放锚点 / 局部擦除分割 / 手势回归 | 自拉 Edge 调试实例，操作 dist 页面 |
| `verify-v3.mjs` | v3 遮盖式擦除 / 点阵 transform | 自拉 Edge，写当前白板 |
| `verify-ui.mjs` | 多白板管理 / 背景 / 帮助面板 | 自拉 Edge，改 localStorage 与白板列表 |
| `verify-perf.mjs` | 点阵与 FPS / 缩放锚点 | 自拉 Edge，依赖旧 FPS 界面 |
| `verify-eraser.mjs` | v1.3.1 瓦片 + 页面级擦除痕 | 连 9223，依赖旧遮罩/面板结构 |
| `verify-whole-eraser.mjs` | 整笔擦除命中判定 | 连 9223，在**当前板**创建并删除临时形状 |
| `verify-air-erase.mjs` | 空擦无痕 / 后写笔迹不消失 | 连 9223，可能操作当前板内容 |
| `verify-backup.mjs` | 自动备份 mock 验证 | 自拉 Edge，mock 桌面桥 |
| `verify-cleanup.mjs` | 遮盖线自动清理 | 自拉 Edge，依赖旧 `meta.dshMask` |
| `verify-agent-toggle.mjs` | AI 协作开关与心跳 | 连 9223，读/写 `%APPDATA%` 心跳与导出文件 |
| `verify-agent-export.mjs` | 渲染层结构化导出 | 自拉 Edge 9226，读用户导出目录 |
| `verify-ai-plugin.mjs` | MCP 协议级 + `--live` 端到端 | 默认模式在临时目录安全；`--live` 会操作运行中的白板与命令队列 |
| `verify-mcp.mjs` | 单工具 MCP summary/full | spawn `agent/whiteboard-mcp.mjs`（相对路径已失效），可能写命令队列 |
| `verify-write.mjs` | MCP 写入便签/图形/箭头 | 同上，会向当前白板写入并清理 AI 形状 |
| `verify-ops.mjs` | MCP stroke/update/clear_agent | 同上，会修改/删除当前白板形状 |

> 若确需参考这些脚本，请先把它们复制到仓库之外，改好路径与隔离逻辑，并确认当前白板为可丢弃的空白板后再运行。**不要直接将本目录的脚本指向用户正在使用的白板。**
