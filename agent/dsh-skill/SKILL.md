---
name: offline-whiteboard
description: "读取或写入本机「离线白板」桌面软件的当前画布。当用户提到白板/画布/我画的图/草图/我做的游戏 UI/界面布局/便签/白板内容，或说「跟我一起用这个画板」「一起用画板」「在白板上边写边聊」「实时白板对话」「一起画画」，或要求基于白板内容分析、总结、复述、加标注、贴便签、画箭头、写书法/文字、清理 AI 标注、整理成结构/大纲/接着想时使用。通过单工具 whiteboard_canvas 读写画布；当用户说「跟我一起用这个画板」时用内置 companion_start/next/reply/stop 动作实时手写聊天（本地自动识别手写为文字，用户 Agent 无需视觉模型、无需找脚本）。"
---

# 离线白板（offline-whiteboard）· Agent 使用手册

> ⚠️ **AI 协作开关默认关闭**：用户需先在白板面板「▦ 我的白板」底部点击 `AI 协作：关` 切到 `开`，agent 才能读写画布。如果工具返回“未找到画布导出文件”或“无法写入：离线白板软件未运行，或「AI 协作」开关未开启”，优先提醒用户打开软件并开启「AI 协作」开关，再重试。关闭时零后台导出/心跳/轮询。

「离线白板」是用户本机运行的桌面白板软件（Electron）。软件会把当前白板自动导出成结构化 JSON + 渲染图；agent 通过 **一个 MCP 工具 `whiteboard_canvas`** 读取画布，也可以把便签、文字、图形、箭头、手绘笔迹写回用户当前画布，与用户一起编辑同一块白板。

> 核心原则：
> 1. **先读后写**：写入前先调用一次 `whiteboard_canvas`（`action:"read"`）了解画布现状与可见区域。
> 2. **看图才能懂草图**：纯手绘内容没有语义标签，要理解“画的是什么”，读的时候加 `include_image:true`（视觉模型）。
> 3. **不要擅自写**：只有用户明确要求往白板添加/修改/清理时才写；纯提问/分析只读。
> 4. **以工具返回为准**：写入成功以返回的 `ok:true` 与 `createdShapeIds` 为准；超时不要盲目重试（先读画布确认是否已写入，避免重复贴）。
5. **先读增量再动手**：每次开始协作先 `read` 一次，比较 `_mcp.revision` 与 `_mcp.changesSinceLastRead`，就能知道用户在上次读之后删了/改了/新增了哪些形状，避免对着旧快照写回或复活已删除的内容。

---

## 0. 实时一起用画板（用户说「跟我一起用这个画板」时的标准玩法 · 首选）

当用户说出类似「跟我一起用这个画板」「我们在白板上边写边聊」「一起用画板」的话，直接调用同一个 MCP 工具 `whiteboard_canvas` 的 `companion_*` 动作，**无需知道任何本地脚本路径，也不需要你自己的模型支持视觉**：

1. **启动会话**：`whiteboard_canvas({ "action": "companion_start" })`
   - 若返回 `needUserToggle: true`：告诉用户「请在白板左上角三横杠 →「白板与备份…」底部把「AI 协作」切到「开」」，等用户开好后再调一次 `companion_start`（开关是用户的隐私控制，不要试图替用户打开）。
   - 成功后白板上会出现 P2P 风格的紫色「AI 伙伴」光标，本机实时桥与本地手写识别已在后台就绪。
2. **循环实时对话**（保持只挂**一个** `companion_next`，绝不并发多个）：
   - 调 `whiteboard_canvas({ "action": "companion_next", "timeout_ms": 120000 })` 长轮询等用户写完一句话（`quiet_ms` 默认 1400ms 停笔判定，可按用户书写习惯微调）。
   - 返回 `timeout: false` 时，直接读取返回的 **`text`**——**桥已经在本地帮你把用户手写识别成中文文字了**（图片 `[画：...]` 也会返回简短文字描述），你不需要看图、不需要视觉模型，直接理解这句话组织 2~4 句自然、口语化的回答。
   - 若 `text` 为空且 `imagePaths` 非空（极少数识别未命中或纯涂鸦）：如果你自己有视觉工具可以只读查看 `imagePaths[0]` 辨认，没有视觉模型就直接在画布上友好追问一句「这句我没太看清，能写大一点或换个说法吗？」。
   - 把回答发回画布：`whiteboard_canvas({ "action": "companion_reply", "text": "你的回答" })`（**不要传 x/y 坐标**，系统会自动选在用户刚写内容附近的屏幕可见处；想配简单手绘示意/下划线时可额外传 `strokes: [{ "points": [[x,y],...], "color": "red" }]`）。
   - `companion_reply` 发出后**立即**再次调用 `companion_next` 听下一轮：回答在画布上逐字打出的同时监听已经挂着了，用户一落笔 AI 会自动停嘴打断上轮打字。
   - 若返回 `timeout: true`：桥还在听，**立即再次调用 `companion_next` 继续等**（不要每次超时向用户刷屏，也**不要在两次调用之间做耗时思考或插入长任务**，否则用户刚写完的内容要等下一轮才被你看到）。默认 25s 长轮询是为了安全兼容 MCP 客户端 60s 默认超时；不要把 `timeout_ms` 调到 55000 以上，除非已确认调大了 DSH 的 `MCP_TOOL_TIMEOUT`。
3. **结束会话**：当用户在白板上写「停」或在对话里说不用了/结束共聊时，调 `whiteboard_canvas({ "action": "companion_stop" })` 隐藏 AI 光标、关闭后台桥并清理临时文件（只关闭本对话会话，不擅自改动用户画的笔迹）。

> 安全与边界：所有测试/演示绝不把用户未要求的假设内容写进用户白板；擦痕 `dsh-erase` 与空文本框不会触发回合；AI 光标在用户关闭「AI 协作」时会立刻消失。

---

## 1. 工具入口：`whiteboard_canvas`（唯一工具）

MCP server：`whiteboard`；工具名：`whiteboard_canvas`。所有读取与写入都通过它完成。

### 1.1 读：`action` 省略或 `"read"`

| 参数 | 默认 | 作用 |
|---|---|---|
| `mode` | `"full"` | `"full"` 完整结构化画布；`"summary"` 只返回白板名、形状计数、文字清单、区域聚类、视口、选中 id；`"outline"` 只读生成确定性 Markdown 大纲（按 y 行分组、行内 x 排序，返回 `{outline, shapeCount, textCount, inkCount, rowCount}`） |
| `include_ink` | `true` | full 模式下是否包含每条手绘笔迹的简化路径 `sampledPoints`；设 `false` 可减小输出体积 |
| `include_connections` | `true` | 是否包含箭头/连线绑定关系 |
| `include_image` | `false` | 设 `true` 时同一结果里附带当前画布 PNG 渲染图（image 内容块 + 本地路径） |

`mode:"outline"` 示例：

```json
{ "action": "read", "mode": "outline" }
```

返回的 `outline` 是 Markdown 文本，条目带形状 `id` 与页面坐标，便于后续 `update` 引用；`textCount:0` 时明确提示没有带文字的形状，此时改用 `include_image:true` 读图、不要编造手绘内容。

**变更感知字段（`mode:"full"` 与 `"summary"` 都有）**

| 字段 | 说明 |
|---|---|
| `revision` | 顶层内容指纹（`rev-...`），仅随画布内容变化，不随视口平移/缩放或 `exportedAt` 变化 |
| `_mcp.revision` | 相对上次 `read` 递增的整数版本；同一份导出重复读不会递增 |
| `_mcp.changesSinceLastRead` | `{ previousRevision, deletedShapeIds, changedShapeIds, addedShapeIds, since }`：上次读取后用户（或 AI）删掉、改动、新增的形状 id；`unchanged:true` 表示内容没变；首次读到某块白板时带 `bootstrap:true` 且差异数组为空 |

用法：跨轮协作或用户说“我刚删了/改了几个”时，先看 `_mcp.changesSinceLastRead.deletedShapeIds` / `changedShapeIds`，不要基于缓存里的旧 id 做 `update`/`delete`；切换白板会重置差异基线（自增 revision 但差异为空）。

**调用建议**

- 用户说“看看我白板上画了什么 / 我这个游戏 UI 怎么样 / 这个界面布局帮我看看”：
  `{ "action": "read", "include_image": true }`
- 只想快速看文字/结构（省 token）：`{ "action": "read", "mode": "summary" }`
- 只要坐标/形状/连线、不要笔迹路径：`{ "action": "read", "include_ink": false }`
- 需要看用户在画什么但又不想带图：`{}`（默认 full JSON）

### 1.2 写：`action:"write"` + `items` 数组

AI 写入的是用户当前画布上的**普通 tldraw 形状**（带 `meta.dshAgent` 标记），和用户自己的笔迹/形状在同一块画布里：用户可以继续画、选中、移动、改文字、删除；每次 AI 写入可被用户 **Ctrl+Z 一步撤销**。

| `op` | 字段 | 说明 |
|---|---|---|
| `note` | `text, x, y, color?, size?` | 便签（默认黄色） |
| `text` | `text, x, y, color?, size?` | 文字（默认蓝色） |
| `shape` | `shape, x, y, w, h, text?, color?, fill?, size?` | 图形；shape 支持 rectangle / ellipse / triangle / diamond / cloud / star / heart / pentagon / hexagon / octagon / oval / rhombus / trapezoid / check-box / x-box |
| `arrow` | `x1,y1,x2,y2` 或 `from:[x,y],to:[x,y]`，`text?, color?` | 箭头（可带标签；不自动绑定到形状） |
| `stroke` | `points, color?, size?, strokeScale?` | **任意自由笔迹 / 矢量绘制**（页面坐标）：`points` 每点 `[x,y]`、`[x,y,pressure]` 或 `{x,y,p?}`（pressure/p ∈0..1）；含压感时启用真实压感变粗细，否则模拟压感；超过 500 点自动拆成多条 draw 笔迹。高质量手绘、插画、曲线、示意图用这个 |
| `update` | `id, x?, y?, text?, color?, size?, w?, h?, fill?, dash?, rotation?, opacity?` | **修改/移动已有形状**（便签/文字/图形/箭头等）：改文本用 `text`、改位置用 `x/y`、改样式用 `color/size/...`；不改归属标记（不会把用户形状变成 AI 形状），可撤销 |
| `brush_text` | `text, x, y, fontSize?, fontFamily?, color?, size?, strokeScale?` | **用真实画笔笔迹写字/书法**：字体轮廓栅格化→骨架细化→按字形粗细距离场给每个骨架点赋压感 → 多条真实压感的 freehand `draw` 形状（不是图片）；默认华文行楷、fontSize 260、strokeScale 1.5 |
| `art_text` | `text, x, y, fontSize?, fontFamily?, color?` | 把文字渲染成透明 PNG 作为图片形状插入（装饰字/高保真字形用；一般笔迹请用 `brush_text`） |
| `delete` | `ids: string[]` | 删除指定形状（只删你创建过的，或用户明确点名要删的） |
| `clear_agent` | 无 | 删除所有 `meta.dshAgent` 标记的 AI 写入形状；**不会动用户自己的笔迹/形状** |

其他参数：

- `timeout_ms`：写回等待软件执行的最长时间，默认 15000ms（2s~60s）。
- 单次 `items` 最多 100 项；写入按顺序执行。
- 坐标是**页面坐标**：x 向右、y 向下，单位像素；`bounds` 为 `{x,y,w,h}`（左上角 x,y）。
- 颜色可用 tldraw 调色板：`black, grey, blue, light-blue, yellow, orange, green, light-green, red, light-red, violet, light-violet, white`；`size` 为 `s|m|l|xl`。

### 1.3 返回值与错误

- `action:"read"` 返回文本 JSON；`include_image:true` 时会多一个 `image` 内容块（PNG）和一个路径文本块。
- `action:"write"` 返回 JSON：`ok`、`createdShapeIds`、`updatedShapeIds`、`deletedShapeIds`、`errors?`、`message`、`_note`。
- 写入失败（软件未运行 / AI 协作未开启 / 心跳过期 / 超时 / 非法操作）会返回 `isError:true` 和中文错误信息。心跳文件是 `app-heartbeat.json`，只有开关开启时主进程每 2 秒写一次，超过 15 秒即拒绝写入。
- **超时后不要立即重试**：先 `action:"read"` 看画布上是否已出现你要写的内容；确认没有再用新的写入重试，避免重复。

### 1.4 MCP prompts 与 resources（v1.2.0 起）

除工具外，MCP 还暴露中文工作流 prompts 与只读 resources；它们都从本机当前导出读取，**不联网、不改动用户内容、也不会推进 `_mcp.revision`**。当前 DSH 会话若仍加载旧版 MCP 进程，需**重启 DSH 或新开会话**才能看到 prompts/resources 与 `mode:"outline"`。

**Prompts（4 个，自动附精简画布上下文：文字/便签、选中 id、区域数、视口与 `_mcp` 数据年龄；不携带大体积 `ink` 路径）**

| prompt | 适用场景 | 可选参数 |
|---|---|---|
| `whiteboard_review` | 帮我检查/挑毛病：指出遗漏、风险、矛盾与下一步 | `focus`, `max_items` |
| `whiteboard_organize` | 把便签/文字聚类，给出分组标题、关系与新布局建议 | `focus`, `max_items` |
| `whiteboard_outline` | 收尾成 Markdown 大纲 / 待办 / 决策清单（优先 `mode:"outline"`） | `focus`, `max_items` |
| `whiteboard_continue` | 接着想：提出 3 个新方向与待验证问题，建议少量便签/箭头写回 | `focus`, `max_items` |

- `focus`：按关键词过滤附带的文字条目；`max_items`：最多带多少条带文字形状（默认 24，上限 80）。
- 软件未运行或 AI 协作未开时，prompt 仍返回工作流步骤，但上下文会注明「未找到画布导出文件」并提醒开启开关；不会伪造画布内容。

**Resources（只读，DSH 中可作为 @ 上下文引用）**

| URI | 内容 |
|---|---|
| `whiteboard://current/summary` | 当前画布精简摘要（文字清单/区域/视口/选中/`_mcp`） |
| `whiteboard://current/json` | 当前画布结构化 JSON（过大时裁剪笔迹采样点并标注 trimmed） |
| `whiteboard://current/image` | 当前 PNG 渲染图（≤4MB，base64；附 `_mcp` 数据年龄文本；过大或缺失时明确报错） |
| `whiteboard://boards/index` | 白板列表 `boards-index.json` |
| `whiteboard://board/{id}` | 模板：读取 `boards/<id>.json` 只读副本（id 来自白板列表，防路径穿越） |

- 每个 resource 结果带 `_mcp`（`source`、`dataAgeMs`、`appAgentDir`、`revision`）；`dataAgeMs > 30000` 视为可能过时，先重读。
- 资源只反映**当前活跃白板**；要操作其他白板需请用户在软件中切换，写入绝不落到副本上。

---

## 2. 读懂的画布数据：字段速查

`action:"read"` 的 full JSON（`format: "dsh-whiteboard-canvas-v1"`）：

| 字段 | 内容 |
|---|---|
| `board` | `{ id, name }` 当前白板 |
| `exportedAt` | 导出时间 ISO；`_mcp.dataAgeMs` 是文件年龄（ms） |
| `revision` | 画布内容指纹（`rev-...`），内容不变则不变 |
| `units` | 坐标说明：页面坐标，原点在页面原点，x→右、y→下 |
| `viewport` | `camera {x,y,z}`、`screen {x,y,w,h}`、`visiblePageBounds {x,y,w,h}`（用户现在屏幕里能看到的区域） |
| `selectedShapeIds` | 用户当前选中的形状 id（用户说“这个/选中的”时优先看它） |
| `summary.totalShapes` / `counts` | 总数与按类型计数（draw / note / text / geo / arrow / image 等） |
| `summary.inkCount` / `textCount` | 手绘笔迹数 / 带文字形状数 |
| `summary.totalBounds` | 所有内容的总包围盒 |
| `summary.texts` | 所有有文字的形状及文字（便签、文本、图形标签、箭头标签） |
| `summary.regions` | 按邻近关系（包围盒扩展 16px 重叠）聚类的区域：`id, bounds, shapeIds, shapeCount, textCount` |
| `shapes[]` | 非笔迹形状：`id,type,order,bounds,rotation,color,opacity,locked,parentId,frame?,text?`；geo 另有 `geo,w,h,fill,dash,size`；arrow/line 有 `start/end` 页面坐标；image 有 `assetId, asset`；frame 有 `name,w,h` |
| `ink[]` | 每条手绘笔迹（draw）：`id, bounds, color, size, pointCount, sampledPoints`（最多 16 点简化折线，页面坐标）；若用户用局部橡皮擦过部分墨迹会带 `masked:true, maskCount:N`（原笔迹数据仍保留，`pointCount/sampledPoints` 是完整原笔画；实际可见效果以导出的 PNG/SVG 为准） |
| `connections[]` | 箭头/绑定：`id, type, fromId, toId, props`（`toId` 对应 `shapes[].id`） |
| `artifacts` | `image: {format,width,height,file}`、`svg: {format,file}` |

`action:"read", mode:"summary"` 只返回精简版：`format/revision/exportedAt/board/viewport/selectedShapeIds/summary/artifacts/_mcp`（没有 `shapes/ink/connections`）。

**读图与读 JSON 的分工**

- 看整体布局、手绘草图、UI 草图长什么样 → 一定要 `include_image:true`，用视觉理解 PNG。
- 拿准确文字、坐标、尺寸、分组、绑定关系 → 用 JSON 的 `shapes` / `summary.texts` / `connections` / `regions`。
- 只有 `ink` 手绘笔迹、没有 text 时：不要假装读懂了笔迹含义。文本模型可以如实说“画布上有 N 条手绘笔迹，分布在 M 个区域（列出各区域包围盒），但我无法从纯笔迹判断具体画的是什么”；建议用户用便签/文字标注或换用视觉模型。
- 判断空间位置：用 `viewport.visiblePageBounds` 找屏幕可见区域；用 `summary.totalBounds` 找内容整体范围；用 `regions` 找内容块。

---

## 3. 典型任务工作流

### 3.1 “看看我白板上画了什么 / 分析我的游戏 UI 布局”

1. 调 `whiteboard_canvas`：`{ "action": "read", "include_image": true }`（或先用 `mode:"summary"` 省 token）。
2. 若有 `include_image`：
   - 视觉模型：结合 PNG 描述整体布局，再用 `summary.texts` / `shapes` / `regions` 引用具体文字和坐标。
   - 文本模型/无图像输入：使用 `summary` / `shapes` / `regions` 做结构化描述，并说明看不到手绘细节。
3. 回答时引用具体元素：文字内容、类型、大致位置（如左上/右下，用页面坐标说明）、区域聚类、连线关系；不要把 `ink.sampledPoints` 的原始坐标直接背给用户，转化成自然语言布局描述。
4. 数据年龄 `_mcp.dataAgeMs` 过大（>30s）或文件缺失时：提醒用户先打开「离线白板」软件并确认画面，等 1~2 秒再重试；**不要直接断言白板为空**。

### 3.2 “帮我在白板上加便签 / 标注 / 说明 / 箭头”

1. 先读画布（至少 `mode:"summary"` 或默认 full），拿到：
   - 可见区域 `viewport.visiblePageBounds`（用户能立刻看到）；
   - 各形状 id、文字、`bounds`、`summary.totalBounds`；
   - 避免遮挡已有内容。
2. 选位置：在内容旁边/下方留白，或放在可见区域中心附近；x,y 用页面坐标。
3. 一次 `action:"write"` 写入所有 `items`（一个批次 = 用户一次 Ctrl+Z 撤销）。
   - 给某个形状加说明：便签/文字放它右边或下方，必要时加 `arrow` 指向它（箭头不绑定，靠坐标对齐）。
   - 位置不确定时先读回确认。
4. 告诉用户你写了什么、大概位置，以及可按 Ctrl+Z 撤销；如需清理可调用 `clear_agent`。

示例：

```json
{
  "action": "write",
  "items": [
    { "op": "note", "text": "这里是血条", "x": 300, "y": 500 },
    { "op": "note", "text": "这是设置按钮", "x": 760, "y": 640 },
    { "op": "arrow", "x1": 520, "y1": 540, "x2": 620, "y2": 600, "text": "点击区域" }
  ]
}
```

### 3.3 “在我下面写点书法 / 用笔写几个字”

1. 先读画布，取 `summary.totalBounds` 底边 `bottom = bounds.y + bounds.h`；取可见区域中心 x：
   `cx = viewport.visiblePageBounds.x + viewport.visiblePageBounds.w / 2`。
2. 估算宽高：`fontSize` 默认 260（每字约一个 fontSize 宽）；N 字约宽 `N * fontSize`，每行高约 `fontSize * 1.3`。
   放在内容下方：`x = cx - (N * fontSize) / 2`，`y = bottom + 120`；确保在 `visiblePageBounds` 内。
3. 调 `action:"write"`，`op:"brush_text"`：
   ```json
   { "op": "brush_text", "text": "江山如画", "x": -3000, "y": 2250, "fontSize": 260, "color": "black", "size": "xl", "strokeScale": 1.5 }
   ```
   多行用 `\n`（每行独立骨架化）。
4. 字体：默认 `"STXingkai"`（华文行楷）；可用 `fontFamily` 指定本机字体如 `"STKaiti"`（楷体）、`"STLiti"`（隶书）、`"FZShuTi"`（舒体）、`"STSong"`（宋体）。本机没有专门的瘦金体/宋金体字体。
5. `brush_text` 是真实 freehand 笔迹（draw 形状），不是图片；笔画数可能很多（8 字约 160 条笔迹）。当前已按字形距离场给骨架点赋压感（笔画粗细随原字变化），但仍是骨架化+有限栅格精度，不是逐笔轮廓级复刻，不要宣称书法级还原。
6. 若用户要的是“图片字”/保真字形，可用 `art_text`（透明 PNG 图片形状）；但这**不是用笔写**，若用户强调“用画笔写”就不要用 `art_text`。
7. 写完后简要告知写了什么、位置、用了什么字体；用户可 Ctrl+Z 撤销或让 AI `clear_agent`。

### 3.4 “把便签整理一下 / 归类 / 加分组标题”

- 读 full JSON，看 `summary.texts`、`shapes`（note/text/geo 的 `bounds`）、`summary.regions`。
- 可新增 `text`/`geo` 标题或框（`shape` 用 rectangle + `fill:"none"`）标注分组；可写 `note` 汇总；不要擅自删除用户原有便签。
- 需要移动/改已有便签：用 `update`（`id` + `x/y` + 可选 `text/color/size`）。例如把散落便签排成两列、改颜色分组、修正文字。
- 注意对齐与留白；先读 `bounds`，批量更新时计算好新坐标，尽量一次 `items` 完成。

### 3.5 “把 AI 写的东西清掉 / 撤销”

- 清理所有 AI 写入：`{ "action": "write", "items": [ { "op": "clear_agent" } ] }`（只删 `meta.dshAgent`，不动用户笔迹）。
- 只删指定内容：`delete` + `ids`（ids 取自之前写入返回的 `createdShapeIds`，或读画布确认）。
- 如果用户只是想撤销最近一次操作：提示用户按 **Ctrl+Z**（每次 AI 写入已合并为一步撤销），或由用户确认后再调用 `clear_agent`。

### 3.6 多白板场景

- 读工具/导出只针对**当前活跃白板**（用户正在看的那块）。
- `%APPDATA%\离线白板\agent\boards-index.json` 有白板列表，`agent\boards\<id>.json|png|svg` 有各白板副本；但 MCP 写回只作用于当前活跃白板。
- 如果用户要求对其他白板操作：请用户先在白板面板切换到那块白板，再调用工具。

### 3.7 高质量绘制 / 插画（`stroke` 自由笔迹）

`stroke` 是 agent 的“矢量画笔”：`points` 用**页面坐标**，可带每点压感 `p`（0..1）。用它画曲线、轮廓、阴影、排线、图标、地图示意、手绘 UI 线框等，和用户自己画的笔迹一样可被橡皮擦、移动、选择。

**作画流程建议**：

1. 先读画布（`action:"read", include_image:true`）确认可用空白区域与视口；确定目标区域中心与尺寸。
2. 把图形拆成多条平滑折线/曲线（参数方程、贝塞尔采样、点列），坐标映射到页面空白区。每个 `stroke` 的 `points` 最多 5000 点（超过 500 点自动拆成多条 draw 形状，仍是一个可撤销命令）。
3. 压感：给点 `[x, y, p]` 设压力（起笔 0.25 → 中段 0.7~0.95 → 收笔 0.3），画笔会真实变粗细（开启真实压感）；不给压力则模拟压感。
4. 粗细：`size` 选 `s|m|l|xl`，`strokeScale`（0.25~6，默认 1.5）控制整体线宽；线稿通常 `m + strokeScale 0.8~1.2`，粗笔/书法用 `xl + 1.2~2`。
5. 颜色：`black/grey/blue/light-blue/yellow/orange/green/light-green/red/light-red/violet/light-violet/white`。分层绘制（先浅色填充/排线，再深色轮廓，最后高光）。
6. 一次 `action:"write"` 放多个 `stroke`+`shape`+`text` items，保持同一坐标系；写完告知用户画了什么、在哪，可 Ctrl+Z 撤销整批。
7. 参考图/照片类内容：若用户提供图片，可请用户拖入画布；当前写回未直接支持 image 文件，`art_text` 可插入文字图片。

示例（画一条带压感的 S 曲线）：

```json
{
  "action": "write",
  "items": [
    { "op": "stroke", "color": "blue", "size": "m", "strokeScale": 1.2,
      "points": [[100,300,0.35],[140,260,0.7],[180,240,0.9],[220,260,0.75],[260,300,0.4]] }
  ]
}
```

### 3.8 与用户协作 · 知识整理工作流

- **先读再动**：读 `selectedShapeIds`（用户当前选中的是什么）、`summary.regions`（内容块）、`summary.texts`（便签文字）、`bounds`（位置）。
- **边画边改**：用户可能正在作画；写入会在用户落笔间隙执行，不打断。写入后绘制内容立即出现；导出文件约 1.5 秒后刷新，再读取即可看到更新。
- **知识整理示例**：
  1. 把散落便签用 `update` 排成列/网格：读取每个便签的 `bounds`，计算新 `x,y`，批量 `update`。
  2. 用 `note`/`text` 写标题/总结；用 `shape` rectangle 画分组框；用 `arrow` 画关系线。
  3. 用 `color` 给便签分组（如蓝=想法、绿=待办、橙=风险）；用 `update` 改颜色。
  4. 把 AI 自己写的便签用 `update` 改字/移动/改色，或用 `delete` 删自己创建的 id。
  5. 报告整理结果：列出改了什么、新建了什么、可 Ctrl+Z 撤销。
- **不要**修改/删除用户自己的内容，除非用户明确要求（如“把那个便签改一下/删掉”）；即便获准，`update` 不会把用户形状标成 `dshAgent`（安全），`delete` 要逐个确认 id。
- **批量原子性**：同一次 `items` 内的操作按顺序执行并合并为一个撤销单元；单条校验失败会返回 `ok:false` 与 `errors`（含 index），可按错误修正后重试。

---

### 3.9 思考搭子的 5 种高价值用法

以下用法都遵循「先读后写、不覆盖用户内容、默认关闭、可撤销/清理」：

1. **贴批注 / 对照点评**：`read`（`include_image:true` + `_mcp.changesSinceLastRead` 看用户刚改了哪里）→ 在目标区域旁留白处贴 `note` 或 `text`，必要时 `arrow` 指向具体形状；批注用统一颜色（如 `orange`），与用户内容分开。
2. **归类便签 / 分组框**：读 `summary.texts` 与 `regions` → 按语义给便签分类，用 `update` 改颜色分组、用 `shape` rectangle(`fill:"none"`) 画分组框、`text` 写组标题；不擅自删用户便签。
3. **从草图提炼大纲**：`read` 视觉图 + `shapes/summary.texts` → 在画布右侧或下方空白区写一份结构化大纲（`text` 标题 + 多条 `note` 要点），把画面里的想法变成可执行的清单；输出大纲文本给用户确认后再写回。
4. **补图例与标题**：读 `ink`/`shapes` 的颜色与区域 → 在角落补一个图例（颜色小方块 `shape` + `text` 说明）和整体标题，让草图可读、可分享。
5. **把乱标注整理成结构**：先 `read` 拿所有标注 id 与 `bounds` → 用 `update` 把散落便签排成列/网格、对齐基线，合并重复说明时用 `delete` 只删确认过的 AI 便签；一次 `items` 完成，用户一次 Ctrl+Z 即可回退。

### 3.10 用 prompts / resources 组织一次协作

1. 用户说「帮我挑挑这块白板的毛病」：先取 prompt `whiteboard_review`（必要时带 `focus:"UI 布局"`、`max_items:24`），它已附精简画布上下文；再按其中步骤调用 `whiteboard_canvas` `mode:"summary"`（必要时 `include_image:true`），核对 `_mcp.revision` / `_mcp.changesSinceLastRead`。
2. 用户说「把便签整理成结构 / 收尾成大纲 / 接着想」：分别取 `whiteboard_organize` / `whiteboard_outline` / `whiteboard_continue`；收尾大纲优先调用 `{ "action": "read", "mode": "outline" }` 得到确定性 Markdown，再按空间/主题整理成大纲 + 待办 + 决策清单。
3. 需要只读上下文又不想带大体积 JSON：在 DSH 中 @ 引用 `whiteboard://current/summary` 或 `whiteboard://boards/index`；要看指定白板副本用 `whiteboard://board/<id>`（只作参考，写回仍需用户切换到该活跃白板）。
4. 写回纪律不变：**先读后写、不删用户内容、只新增/`update`、一次 `items` 批次、保持精简、告知 Ctrl+Z 撤销方式**；`clear_agent` 会清掉所有 AI 形状，慎用。

## 4. 兜底与故障处理

### 4.1 MCP 工具不可用时的兜底

若当前会话没有 `whiteboard_canvas` 工具（MCP 未挂载/新安装未新开会话）：

- 直接读取本机导出文件（路径：`%APPDATA%\离线白板\agent\`）：
  - `current.json`（结构化画布，字段同上）
  - `current.png` / `current.svg`（渲染图；有视觉能力时用 read_image）
  - `boards-index.json` / `boards\<id>.*`
- 路径在本机为 `C:\Users\55056\AppData\Roaming\离线白板\agent\`；其他用户用 `$env:APPDATA\离线白板\agent\`。
- 兜底路径只能读，不能写；写入需 MCP 工具与软件运行。
- 新开会话后工具应出现（MCP server 名称 `whiteboard`）。

### 4.2 常见错误与处理

| 现象 | 原因/处理 |
|---|---|
| `未找到画布导出文件` | 软件未启动，或刚启动/刚开 AI 协作还没导出；请用户打开「离线白板」并开启「AI 协作」，等待 2 秒重试 |
| `无法写入：...「AI 协作」开关未开启` | 白板底部「AI 协作：关」→ 点成「开」；关闭时软件不写心跳也不轮询命令 |
| `dataAgeMs` 很大（>30s） | 用户可能刚改动画布还没导出（约 1.5s 防抖）；等待/重读；或确认软件窗口未最小化到后台无响应 |
| 写入返回心跳过期/软件未响应 | `app-heartbeat.json` 超过 15 秒（软件没开/卡住/开关关了）；请用户打开或恢复软件、确认开关为开后重试 |
| 写入超时（15000ms） | 可能命令已执行但回执丢失；**先 `read` 确认画布上是否已有目标内容**（并看 `_mcp.revision` 是否递增），不要盲目重试；确认没有再决定是否重试 |
| 返回 `ok:false` + `errors` | 查看 `errors` 里的 `index`/`error`；检查 op 字段与必填项（如 note/text 需要 text 与 x,y） |
| 没有 `whiteboard_canvas` 工具 / prompts / resources | 新开 DSH 会话；确认插件「离线白板画布」(`@local/offline-whiteboard-mcp` v1.2.0) 已启用；MCP 子进程在 DSH 启动时加载，升级后需**重启 DSH**（或新开会话若进程已更新） |
| 图片看不到 | 当前模型可能不支持图像输入；使用 JSON 的结构化信息并说明限制，不要编造草图内容 |
| resource 读取报错（未找到/过大/非法 id） | 以中文错误信息为准：先确认软件与「AI 协作」开关；PNG >4MB 时改用 `whiteboard_canvas` 的 `include_image` 或本地路径；`board/{id}` 只允许白板列表里的 id |

### 4.3 数据新鲜度

- 软件在画布内容/视口/选中变化静默约 **1.5 秒**后导出 `current.json/png/svg`；PNG 渲染稍慢。
- 每次读取返回 `_mcp.dataAgeMs`（文件年龄）；超过 30 秒视为可能过时，先重读或提醒用户。
- 写入成功后画布会立即更新，但导出文件要等约 1.5 秒后刷新；需要确认可稍等再 `read`。

---

## 5. 安全与边界

- **只读优先**：分析类请求不要写入；写入必须服务用户明确意图（“帮我加/标/写/整理”）。
- **不覆盖用户内容**：新增形状放在空白处/可见区域内，避免压住用户笔迹或覆盖已有便签；优先读 `viewport.visiblePageBounds` 和 `summary.totalBounds`。
- **`delete` 慎用**：仅删除自己确认由 AI 创建的形状（用 `createdShapeIds` 或先读画布确认 id）；不要删用户的笔迹/形状。
- **`clear_agent`**：一次性删除**所有** `meta.dshAgent` 标记的 AI 形状（含之前其他轮次/其他会话写的），用户内容不受影响；执行前最好确认用户意图，不要当成“清空画板”用。
- **只作用于当前活跃白板**：读/写都是用户当前正在看的那块；不写其他白板，切换白板后需重新读取。
- **不要虚报结果**：写回成功以工具返回为准；不要声称“已写入”但没调用工具或工具报错。
- **隐私**：所有数据在本机 `%APPDATA%\离线白板\`；MCP 服务不联网；不要把白板内容发送到外部服务（除非用户明确要求且平台允许）。
- **`brush_text` 局限**：已加入按字形粗细的压感，但仍是骨架化+有限栅格精度，不是原字体逐笔轮廓级还原；不要过度承诺书法级复刻。`art_text` 是图片形状，不是画笔笔迹。
- **当前写回支持**：新建形状、`update` 修改/移动已有形状、`stroke` 自由笔迹（压感）、`brush_text` 书法笔迹、`delete`、`clear_agent`。
- **当前写回不支持**：写回其他非活跃白板、自动绑定箭头到形状、直接插入本地图片文件（可用 `art_text` 图片字）；大画布/上千对象性能有限。
- **变更感知是相对“上次 MCP read”**：若同一 agent 目录被多个会话共用，差异基线是共享的；`_mcp.changesSinceLastRead` 反映自任何一次读取以来的累计变更，而非严格“本会话上次读取”。prompts / resources 为只读，**不会**推进 `_mcp.revision`。
- **先读后写 / 不删用户内容 / 超时不盲目重试**：每次协作前先读，写入只新增或 `update`；超时先 `read` 核对画布是否已经出现目标内容再决定是否重试；`clear_agent` 会清掉所有 AI 形状（含之前轮次），用前先确认。
- **默认关闭 / 其他白板需用户切换**：AI 协作默认关；prompt/resource/工具都只针对当前活跃白板，读取 `boards/<id>.json` 副本仅作参考，要写回请先请用户在软件中切换白板。

---

## 6. 快速参考卡

```
# 读（默认 full 结构化 + 可选图）
whiteboard_canvas { action:"read", include_image:true }
whiteboard_canvas { action:"read", mode:"summary" }
whiteboard_canvas { action:"read", mode:"outline" }
whiteboard_canvas { action:"read", include_ink:false, include_connections:false }

# MCP prompts（带精简画布上下文，可选 focus / max_items）
prompts/get: whiteboard_review | whiteboard_organize | whiteboard_outline | whiteboard_continue

# MCP resources（只读，带 _mcp 数据年龄）
whiteboard://current/summary | whiteboard://current/json | whiteboard://current/image
whiteboard://boards/index | whiteboard://board/{id}

# 写（一次调用 = 一次可撤销操作）
whiteboard_canvas { action:"write", items:[
  { op:"note", text:"说明", x:100, y:100 },
  { op:"text", text:"标题", x:100, y:260 },
  { op:"shape", shape:"rectangle", x:100, y:320, w:180, h:80, text:"按钮" },
  { op:"arrow", x1:280, y1:360, x2:380, y2:360, text:"指向" },
  { op:"stroke", color:"blue", size:"m", strokeScale:1.2, points:[[100,300,0.3],[140,260,0.9],[180,300,0.4]] },
  { op:"update", id:"shape:...", text:"改后的文字", x:120, y:130, color:"orange" },
  { op:"brush_text", text:"江山如画", x:-3000, y:2250, fontSize:260 },
  { op:"delete", ids:["shape:..."] },
  { op:"clear_agent" }
] }
```

**判断坐标的小贴士**

- `viewport.visiblePageBounds`：用户当前屏幕能看到的区域 → 优先把新内容放在这里面。
- `summary.totalBounds`：所有内容的总范围 → 放在 `y = totalBounds.y + totalBounds.h + 120` 就是“在内容下方”。
- 每个形状的 `bounds` 是页面坐标 `{x,y,w,h}`；`note` 默认约 200×200，`geo` 由你给 `w,h` 决定。
- 多个元素用同一基线/列对齐；留出 20~40px 间距；批量写用多个 `items` 一次完成。
