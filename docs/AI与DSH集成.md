# 离线白板 × DSH：AI 集成安装与使用

「离线白板」把当前画布导出到本机，并通过一个零依赖 MCP server（`agent/whiteboard-mcp.mjs`）供 DSH agent 读取与写回。所有数据留在 `%APPDATA%\离线白板\agent\`，**不联网、不上传、不写其他白板**。

> **默认关闭**：AI 协作开关默认关。只有你主动打开它，软件才会写心跳、导出 `current.json/png/svg` 并轮询 AI 命令；关闭时零后台开销，AI 写入会直接报错。

---

## 1. 安装（分步）

### 1.1 安装并运行「离线白板」

- 本机开发版：`software\离线白板\离线白板.exe`（或 `dist/index.html` 浏览器打开，但**浏览器模式没有桌面桥接，不支持 AI 写回**）。
- 确认能在「▦ 我的白板」面板看到你的白板列表。

### 1.2 在 DSH 安装本地插件 bundle

插件目录：`F:\DSH\工作区\工程区\offline-whiteboard\dsh-bundle-whiteboard\`（包名 `@local/offline-whiteboard-mcp`，serverName `whiteboard`）。

方式 A（推荐，DSH 界面）：**插件 / Plugins → 添加插件 / Add plugin → 选择本地目录** → 选 `dsh-bundle-whiteboard`。安装后在插件列表看到「离线白板画布」，确认已启用；可点开详情看说明与预览图。

方式 B（有 `plugin_manager` 工具时）：`install_bundle`，`target` 传上述目录的绝对路径。

> 本机 `desktop` profile 已安装并启用（link 到本地目录，源码改动即时可见）。若换机器或目录迁移，需修改 `dsh-bundle-whiteboard/cordis.patch.yml` 里的 `command`（Node 可执行文件路径）与 `args`（`whiteboard-mcp.mjs` 绝对路径），再重新安装。

### 1.3 打开 AI 协作开关

1. 点左上「▦ 我的白板」打开白板面板。
2. 拉到底部，点 `AI 协作：关` → 变成 `AI 协作：开`。
3. 等约 1.5~2 秒：软件开始每 2 秒写 `app-heartbeat.json`，画布静默 1.5 秒后导出 `current.json` / `current.png` / `current.svg`。
4. **新开一个 DSH 会话**，让 MCP 工具 `mcp__whiteboard__whiteboard_canvas` 挂载到当前会话（老会话可能看不到新加的 MCP 工具）。

### 1.4 验证成功

在 DSH 里说一句「看看我白板上画了什么」。agent 应调用 `whiteboard_canvas`（`action:"read"`），返回白板名、形状清单、文字、区域聚类与 `_mcp.dataAgeMs`。如果带图读取，会附当前画布 PNG。

Agent 使用手册在 `agent/dsh-skill/SKILL.md`，已同步安装到 `$DSH_HOME/skills/offline-whiteboard/SKILL.md`（随 `offline-whiteboard` skill 触发）。

---

## 2. 工具速查：一个工具 `whiteboard_canvas`

**读**（`action` 省略或 `"read"`）

| 参数 | 默认 | 作用 |
|---|---|---|
| `mode` | `"full"` | `"full"` 完整结构；`"summary"` 仅白板名、文字清单、区域聚类、视口、选中与 `_mcp` |
| `include_ink` | `true` | `false` 去掉笔迹简化路径，减小输出 |
| `include_connections` | `true` | `false` 去掉连线绑定 |
| `include_image` | `false` | `true` 附当前画布 PNG（视觉模型用） |

读回的变更感知字段（full / summary 都有）：

- `revision`：顶层内容指纹 `rev-...`，只随画布内容变化，不随视口平移或导出时间变化。
- `_mcp.revision`：相对上一次 MCP 读取递增的整数版本；同一份导出重复读不会递增。
- `_mcp.changesSinceLastRead`：`{ previousRevision, deletedShapeIds, changedShapeIds, addedShapeIds, since }` —— 你上次读之后被删掉、改动、新增的形状 id。`unchanged:true` = 内容没变；首次读某块白板带 `bootstrap:true` 且差异为空。切换白板会重置差异基线。

**写**（`action:"write"` + `items`）

| `op` | 用途 |
|---|---|
| `note` / `text` | 便签 / 文字（`text, x, y, color?, size?`） |
| `shape` / `arrow` | 图形 / 箭头（`x,y,w,h` 或 `x1,y1,x2,y2`） |
| `stroke` | 任意自由笔迹 / 压感矢量绘制（`points`） |
| `brush_text` | 用真实画笔笔迹写书法/汉字 |
| `art_text` | 透明 PNG 艺术字图片 |
| `update` | 修改/移动已有形状（`id` + 要改字段，不改归属标记） |
| `delete` | 按 `ids` 删除指定形状 |
| `clear_agent` | 删除**所有** `meta.dshAgent` AI 形状（不删用户笔迹） |

- 坐标是页面坐标（x 向右、y 向下，单位像素）；`bounds` 是 `{x,y,w,h}`。
- 每次 `action:"write"` 合并为**一步 Ctrl+Z 撤销**；用户正在落笔时自动顺延到落笔间隙。
- 写回只作用于**当前活跃白板**；命令走 `commands/*.json` → 渲染层执行 → `results/*.json` 回执，默认最多等 15 秒（`timeout_ms` 2s~60s）。

---

## 3. 五个真正好用的「思考搭子」用法

所有用法都遵循：**先读后写、不覆盖用户内容、默认关闭、可撤销/清理**。

| 用法 | 怎么说 | AI 会做什么 |
|---|---|---|
| **1. 批注与点评** | 「看看我这块 UI 草图，在旁边贴几条批注」 | 先 `read`（`include_image:true` + 看 `_mcp.changesSinceLastRead` 确认你刚改了哪里），在留白处贴 `note`、用 `arrow` 指向目标，不压住原笔迹 |
| **2. 归类便签** | 「把这些便签按想法/待办/风险分个类」 | 读 `summary.texts` 与 `regions`，用 `update` 改颜色分组，加 `shape` 分组框和 `text` 组标题；不擅自删用户便签 |
| **3. 从草图提炼大纲** | 「把我画的流程草图整理成一份大纲放到画布右边」 | 视觉读图 + 文字清单 → 在右侧空白区写结构化标题与要点（`text` + `note`），并在回复里给出同样的大纲 |
| **4. 补图例与标题** | 「给这张图补个标题和颜色图例」 | 读颜色/区域分布，在角落放标题 `text` 与颜色小方块 `shape` + 说明 `text`，方便分享 |
| **5. 整理乱标注** | 「把散落的标注排成整齐的两列」 | 读所有标注 id 与 `bounds`，批量 `update` 对齐坐标/间距，一次 `items` 完成，用户一次 Ctrl+Z 全撤回 |

写完后请让 AI 说明写了什么、放在哪个区域、如何撤销（`Ctrl+Z`）或清理（仅 AI 形状：`clear_agent`）。

---

## 4. 数据、边界与排错

### 4.1 数据位置

```
%APPDATA%\离线白板\agent\
  current.json / current.png / current.svg   # 当前活跃白板导出
  boards-index.json                          # 白板列表
  boards\<id>.json|png|svg                   # 各白板副本(只读参考)
  app-heartbeat.json                         # 仅 AI 协作开启时每 2s 写
  mcp-revision.json                          # MCP 上次读取的 revision 与形状指纹
  commands\*.json / results\*.json           # 写回命令队列与回执
```

### 4.2 常见问题

| 现象 | 原因与处理 |
|---|---|
| DSH 里没有 `whiteboard_canvas` 工具 | 确认插件「离线白板画布」已启用，然后**新开会话**；MCP 进程可能需要重启（重启 DSH 即可，无需重装） |
| `未找到画布导出文件` | 软件没开，或刚打开/刚开开关还没导出；打开软件并开启「AI 协作」后等 2 秒 |
| `无法写入：...「AI 协作」开关未开启` | 到「▦ 我的白板」底部把 `AI 协作：关` 点成 `开`；关闭时无心跳、无轮询 |
| 心跳过期 / 软件未响应 | `app-heartbeat.json` 超过 15 秒未更新（软件卡住/最小化无响应/开关被关）；恢复软件与开关后再试 |
| **写入超时** | 命令可能已执行但回执丢失：**先 `read` 确认画布上是否已有目标内容**（看 `_mcp.revision` 是否递增），**不要盲目重试**，避免重复贴 |
| `_mcp.dataAgeMs` 很大（>30s） | 导出防抖约 1.5 秒；稍等重读，或确认软件窗口正常 |
| 想清理 AI 写的内容 | 优先 `Ctrl+Z` 撤销最近一次；`clear_agent` 会**清掉所有 `meta.dshAgent` 形状**（包括之前轮次写的），不是「清空白板」，用前先确认 |
| 想操作另一块白板 | 工具只读写**当前活跃白板**；请先在白板面板切换到那块白板再让 AI 操作 |
| 纯手绘草图 AI 读不懂 | 手绘笔迹没有语义标签；请开启 `include_image` 让视觉模型看图，或加文字/便签标注 |
| 兜底只读 | 若 MCP 暂不可用，可直接读 `current.json` / `current.png`；该路径只读，写入仍需 MCP + 软件运行 |

### 4.3 安全边界

- 默认关闭，开关持久化在 `localStorage['dsh-agent-enabled-v1']`（`'1'`=开，`'0'`=关）。
- AI 写入的是普通形状（带 `meta.dshAgent`），用户可任意编辑、移动、删除；`update` 不会把用户形状改标成 AI 形状。
- 不写其他白板、不访问网络、不自动删除用户内容；涉及 `delete` / `clear_agent` 时应先向用户确认。
- 自动化回归测试脚本见 `verify-ai-plugin.mjs`（运行前提与隔离方式写在脚本头部，测试只使用临时白板/临时目录，不触碰用户真实画布）。
