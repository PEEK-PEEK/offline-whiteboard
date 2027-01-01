# 更新记录

## v1.3.1（2026-01-01 · 性能重构与界面极简）

> 根据实测反馈重做：默认模板与 Markdown 整理不受欢迎全部撤掉，橡皮密集涂鸦掉帧问题从架构层面重构。所有改动以「用户体验不退步」为前提，像素级回归测试验证。

### 1. 密集涂鸦与快速擦除不再掉帧（核心）
- **根因复盘**：v1.3.0 在局部擦除时给每条被碰到的笔迹挂 `meta.dshMasks` 遮罩——几百条笔迹交织在一起时，擦一下就会有几百条笔迹各背几条遮罩，拖慢重绘；快速横扫时缩放笔宽还不断生成新遮罩段；擦完后那些遮罩永久留在每条笔迹上，所以「擦完也卡在低帧率」。
- **新架构：页面级擦除痕 (`dsh-erase`)**：
  - 局部擦除不再改动任何一条笔迹的数据（不挂 `meta.dshMasks`、不切段、不合并遮罩）；
  - 拖动橡皮时，只在瓦片位图上做实时 `destination-out` 擦除（直接打洞，零 store 写入、零 React 重渲染）；
  - 松手时整段手势提交为**一个**页面坐标的擦除痕形状（自带宽度与轨迹），按一次 `Ctrl+Z` 整次撤销；它是纸张上的擦除痕——竖直移动笔迹时擦痕留在纸面原位；
  - 整条笔迹确已被完全覆盖时照旧直接删除原形状（不留隐藏对象）；导出 PNG/SVG 时按笔迹变换实时把擦除痕换算成 `<mask>`，所见即所得；启动时自动把旧版 `meta.dshMasks` 迁移为擦除痕并移除 meta。
- **Canvas 瓦片渲染引擎 (`src/inkCanvas.ts` v2)**：取代原先的「每条 draw 笔迹一组 DOM/SVG 节点」，所有 `draw` 笔迹统一用 tldraw 同源 freehand/Path2D 绘制到半倍频程分辨率的 768px 瓦片缓存中：
  - 平移/缩放只贴视口内瓦片（不再逐条遍历几百个 DOM 节点与包围盒）；新增写完的笔迹增量烘焙进相交瓦片；只有未写完的那一笔直接叠加，写字跟手；
  - 不再提供 Canvas/SVG 开关（界面更干净），引擎统一走瓦片 Canvas（少数特殊填充如 `pattern` 自动回退 DOM）。
- **真实基准**（`bench-dense.mjs`，400 条随机游走交织笔迹 / 28,000 个采样点 / 1264×761 视口 / RTX 3050 144Hz 屏）：见 README 性能章节。对比旧版在同样密集涂鸦下擦除掉到 ~17fps、擦后稳态 2.7~5fps、快滑掉到 90fps 以下，新版慢擦/快擦期间帧间隔 p95 均为 **7.1ms**，擦后稳态回到 **144fps**。

### 2. 界面极简（去掉冗余）
- **移除默认模板与 Markdown 收尾整理**：内置 5 套模板、模板网格/命令、「≡ 收尾整理」Markdown 大纲面板全部撤掉。用户如需自己的模板，可用本地插件 `api.registerTemplate`（示例 `plugins-examples/my-template.js`，用 Ctrl+K 调用，一步撤销）。
- **自定义工具条只留 FPS**：左上角只保留一个 FPS 小按钮，其余全部收进 **tldraw 原生「三横杠」菜单气泡**（完整保留原生 Edit / View / Export / Preferences 等菜单项），在菜单底部新增一组：
  - 白板与备份…（多白板列表/新建/删除、画布体检、备份恢复、橡皮加速开关、AI 协作开关）
  - 插件管理…
  - 命令面板…（Ctrl+K，也可用快捷键直接唤起）
  - 专注模式（Ctrl+Shift+F）
  - 切换背景（点阵 / 网格 / 素白）
  - 帮助…
- **选中橡皮时仍只在右上角出现图标选项小面板**（局部/整笔、4 档大小、快速滑动放大），样式与 tldraw 面板一致。
- **修复**：菜单快捷键提示 `kbd` 改用小写格式（不再把 `Ctrl+K` 拆成 `C+T+R+L`）；「删除白板」现在会真正清理新版 tldraw 的 IndexedDB（旧逻辑库名少 `v2` 前缀导致残留）；命令面板 Esc 全局可关。
- **插件 API 精简**：移除 `core.ink-canvas-toggle` 与收尾整理内置插件；保留命令面板、插件管理器、专注模式、本地插件 `registerCommand` / `registerTemplate` 等接口。

### 验证
- `verify-eraser.mjs` **19/19**（在临时白板做像素级验证：局部擦除/未擦处保留、SVG/PNG 导出遮罩、撤销重做、两次按下两步撤销、离开再回来不跨擦、整条擦光删除与恢复、纸张语义、鼠标书写实时与烘焙；结束删除临时白板并核对用户白板形状数不变）。
- `verify-whole-eraser.mjs` **26/26**、`verify-plugins.mjs` **46/46**、`verify-ai-plugin.mjs` **84/84**（协议级）+ **35/35**（活体端到端）。

## v1.3.0（深度工程版，2026-01-01）

### 插件系统（v1.3.0，万物接插件）
- **插件运行时**（`src/plugins/runtime.ts`、`src/plugins/types.ts`、`src/commands.tsx`）：内置能力与本地插件走完全相同的 `registerPlugin` / `setup(api)` 管线；API 版本 `1.3.0`，页面暴露 `window.dshPlugins`、`definePlugin` / `registerPlugin`，提供命令、工具条按钮、模态面板、模板与事件（`shapesChange` / `boardChange` / `dispose` / `focusChange` / `inkCanvasChange` / `runtimeRefresh`）。
- **命令面板**：`Ctrl+K`（Mac `Cmd+K`）或左上工具条 `⌘` 按钮，检索并执行所有内置与插件命令、模板；支持 `↑↓` 选择、`Enter` 执行、`Esc` 关闭；在输入框/编辑形状时不拦截。
- **5 个内置模板**：空白草稿纸、头脑风暴（中心主题 + 6 张彩色便签）、对比决策（选项 A / 权衡 / 选项 B）、周计划（周一至周五五列）、复盘（做得好的 / 待改进 / 下一步）。新建的是独立白板，旧板不受影响；白板面板「从模板新建」与命令面板均可调用。
- **收尾整理**（工具条 `≡` / 命令 `outline.export`）：按空间位置（y 行分组、行内 x 排序、跨度大时另起「区域 N」）从当前页便签/文字/图形标签/箭头标签提取文本，生成确定性 Markdown 大纲；可编辑、复制 Markdown 或下载 `<白板名>-大纲.md`，**不修改画布**。
- **专注模式**（工具条 `◎` / `Ctrl+Shift+F` / 命令 `focus.toggle`）：隐藏 tldraw 与自定义界面只留画布；通过悬浮「◎ 退出专注模式」按钮、`Ctrl+Shift+F` 或 `Ctrl+K` 命令面板退出，`Esc` 关闭命令面板/大纲窗口。
- **插件管理器**（白板面板「⊞ 插件」/ 命令 `plugins.manager`）：查看内置与本地插件、启用/禁用（持久化在 `localStorage['dsh-plugins-disabled-v1']`）、打开 `%APPDATA%\离线白板\plugins\`、重新加载本地插件；Electron 主进程 `dsh:list-plugins` / `dsh:open-plugins` 读取目录内 `.js`（单文件 ≤2MB）。
- **本地 JS 插件**：示例 `plugins-examples/stamp-time.js`（视口中心贴当前时间便签）；开发文档 `docs/插件开发.md`。本地脚本由用户信任后在渲染进程内执行，加载失败仅 toast 提示、不影响主程序。
- **墨迹渲染 Canvas/SVG 开关**（白板面板「墨迹：SVG/Canvas」/ 命令 `core.ink-canvas-toggle`）：默认 SVG；Canvas 为实验路径（`src/inkCanvas.ts`，复用 tldraw freehand/path 算法与 `path2d` 缓存、带遮罩笔迹离屏缓存），状态持久化在 `localStorage['dsh-ink-canvas-v1']`。实测 800 条笔迹 / 144Hz 下 SVG 已达 138–144fps，Canvas 无净收益，保留供未来超大规模实验；导出/撤销/备份行为不变。

### 擦除命中与性能
- **整笔擦除所见即所得**：命中判定 margin 加入该笔迹墨迹半宽（覆盖 dash draw 压感笔、solid、不同 size/scale），圆环压住墨迹边缘即变灰提示，松手删除、一步撤销不变；`verify-whole-eraser.mjs` **26/26**。
- **橡皮手势级缓存**：手势开始一次缓存 shapes、页面 AABB、锁定状态与 transform，pointermove 不再逐形状重查；60 条临时笔迹 × 60 次 pointermove 的 `applySegment` 平均耗时 **0.447ms → 0.183ms**，整笔模式 **0.410ms → 0.203ms**；`verify-eraser.mjs` 仍 **41/41**。
- 画布体检、整条擦光删除形状不留遮罩、局部橡皮速度放大、启动压缩旧遮罩、鼠标 pen mode 自动退出等 v1.2.0 行为保持不变。

### AI / DSH 集成
- **MCP server 1.2.0 / bundle 1.2.0**：`tools/list` 仍只暴露 `whiteboard_canvas` 一个工具；新增只读 `mode:"outline"`（确定性 Markdown 大纲）、4 个中文工作流 prompts（`whiteboard_review` / `whiteboard_organize` / `whiteboard_outline` / `whiteboard_continue`，自动附精简画布上下文）与只读 resources（`whiteboard://current/summary|json|image`、`whiteboard://boards/index`、`whiteboard://board/{id}`）。
- 内容指纹 `revision`、递增 `_mcp.revision` 与 `_mcp.changesSinceLastRead`（added/changed/deletedShapeIds）持续保留；AI 协作仍**默认关闭**，关闭时零后台。
- 升级到 MCP 1.2.0 / bundle 1.2.0 后，**当前 DSH 会话需重启或新开会话**才会重新加载 MCP 子进程；`verify-ai-plugin.mjs` 协议级 **84/84**、`--live` 活体临时白板 **30/30**。

### 文档与验证
- README 重塑（v1.3.0 功能、快速开始、插件开发入口、AI 集成入口）；`docs/使用说明书.md` 对齐 v1.3.0 并新增插件/模板/收尾整理/专注模式/Canvas 开关章节；`docs/AI与DSH集成.md` 补齐 prompts/resources/outline 与重启说明；新增 `docs/插件开发.md`；`docs/发布清单.md` 升级为 v1.3.0 发布物料与 B 站文案。
- 新增 `verify-plugins.mjs`（插件系统端到端）与 `bench-render.mjs`（SVG vs Canvas 渲染基准），均需软件带 `--remote-debugging-port=9223` 启动；测试结束自动清理临时白板/插件并还原设置。

## v1.2.0（2026-01-01）

### 发布前收尾（v1.2.0）
- **整笔擦除所见即所得修复**：命中判定 margin 加入该笔迹墨迹半宽（覆盖 dash draw 压感笔、solid、不同 size/scale），圆环压住墨迹边缘即变灰提示，不再漏选；拖动中灰显、松手删除、一步撤销不变。新增 `verify-whole-eraser.mjs` **26/26**（边缘命中/单击/不误选/撤销/清理）。
- **擦除性能**：橡皮手势级缓存（手势开始一次缓存 shapes、页面 AABB、锁定状态、transform 等，pointermove 不再逐形状重查 `getCurrentPageShapes/getShapePageBounds`）；60 条临时笔迹 × 60 次 pointermove 的 `applySegment` 平均耗时 **0.447ms → 0.183ms**，整笔模式 **0.410ms → 0.203ms**。`verify-eraser.mjs` 仍 **41/41**。
- **AI/DSH 插件级集成 v1.1.0**：bundle 规范化（exports、中英 description/详情、reconnect）；MCP 增加内容指纹 `revision`、递增 `_mcp.revision` 与 `_mcp.changesSinceLastRead`（added/changed/deletedShapeIds）；AI 关闭时写回报错明确提示开启「AI 协作」；`verify-ai-plugin.mjs` 协议级 **36/36**、活体临时白板 **30/30**；SKILL 同步。
- **宣发短片升级**：暖纸+石墨+钴蓝编辑风、章节编号/页脚/产品 UI mockup/压感笔迹与橡皮扫过/便签虚线网络/镜头运动/暗色收尾；大肥鱼旁白做温和清理（80Hz 高通、轻量 afftdn、8kHz -2dB、deesser、轻压缩、+1.4dB 回补，原 WAV 备份在 assets/narration-orig）；51.3s / 1080p / -14 LUFS / 旁白可懂度 100% / verify 0 warning。
- **文档**：README 重写、使用说明书对齐、新增 `docs/AI与DSH集成.md` 与 `docs/发布清单.md`（GitHub Release 物料 + B 站投稿文案）；内嵌帮助面板更新。

### 用户端
- **非破坏性局部橡皮**（`src/partialEraser.tsx`）：只擦掉橡皮划过的墨迹，原始笔画数据（采样点/压感/线宽）完整保留；被擦区域以 SVG `<mask>` 记录在 `shape.meta.dshMasks`，渲染、导出 PNG/SVG、备份、复制粘贴、移动/旋转/缩放均自动生效。一次拖动 = 一步撤销，撤销只移除遮罩。
  - 便签/文字/图形/箭头/图片等非笔迹对象保持整块擦除，同样一步撤销。
  - 遮罩区域优化：默认笔迹使用 `objectBoundingBox` 紧凑区域（80 条带遮罩笔迹连续平移/缩放约 127fps，对比未加遮罩 143fps，RTX 3050 / 144Hz；固定大区域版本仅约 76fps）。
- AI 协作改为显式开关，**默认关闭**；关闭时零后台（不导出、不渲染 PNG、不写心跳、不轮询命令）。
- 自动备份避开用户落笔/拖拽/编辑文字；历史遮盖线清理轮询只在启动后前 8 秒运行。
- 版本号 1.2.0；`scripts/sync-software.mjs` 同步使用说明书、NOTICE、MIT 许可到软件目录。

### Agent 侧
- `whiteboard_canvas` 写回新增 `stroke`（自由笔迹，支持逐点压感）、`update`（修改/移动已有形状，不改变归属标记）；`brush_text` 按字形距离场赋压感。
- 导出 ink 增加 `masked` / `maskCount` 字段（提示该笔迹被用户局部擦过，原笔画数据仍完整）。

### 合规
- 新增 `NOTICE.md`：tldraw SDK 3.15.6 许可（保留 “Made with tldraw” 水印，3.x 默认条款允许商用；4.x 起需 license key，本项目未升级）、其他第三方组件、字体、宣发素材与示例内容注意事项。

### 发布物料
- `release/v1.2.0/`：Windows 绿色版 zip（约 110MB）、浏览器单文件版、`使用说明书.md`、`NOTICE.md`、`RELEASE_NOTES.md`、`SHA256SUMS.txt`。
- 宣发短片（1920×1080，约 50 秒，原创动态图形，无第三方角色/图片）：使用本机「大肥鱼」IndexTTS2 音色合成旁白（数据集 CC-BY-NC-4.0，**仅限非商业发布**；商业发布请替换为有商用授权的音色或 explainroo 自带 Kokoro 音色）。

### 验证
- **整条完全擦除后不再保留遮罩点**：局部擦除松手时对本次擦过的笔迹做保守覆盖校验（沿中心线每 1.5px 采样，用该笔迹最大墨迹半宽检查每个采样点是否被某段橡皮胶囊完整覆盖）。全部覆盖 → 删除整条笔迹（删除前把 meta 还原为本手势前的状态，所以一步 `Ctrl+Z` 恢复的是**无本次遮罩的原笔迹**）；仍有任何可见部分 → 照旧保留局部遮罩。软件启动压缩旧数据时也会清理历史上“整条已被遮罩盖住”的隐藏笔迹。实测：整条短笔迹用 XL 橡皮来回擦过后形状被删除（形状数回到基线），遮罩数不再包含它。
- **整笔擦除恢复原生灰色提示**：整笔模式下拖动经过形状时不再立即删除，而是登记到 tldraw 的 `erasingShapes`（形状变灰提示 + 橡皮轨迹），松手后统一删除（一步撤销），`Esc`/切工具取消。实测：拖动中 `getErasingShapeIds()` 包含测试笔迹且形状仍在（变灰），松手后消失，撤销一步恢复原样、无遮罩残留。
- **遮罩渲染缓存**：`getMasks` 按 meta 对象缓存校验结果、`maskToPathD` 按 pts 数组缓存 SVG path 字符串、`regionFor` 按 props 缓存区域；缩放/写字重绘时未变化的带遮罩笔迹不再重复校验上万点或重建 path。`verify-eraser.mjs` 41/41 仍通过。说明：遮罩点记录的是“被擦区域的形状”，是局部擦除在不重描笔画、保持像素级所见即所得与可撤销的前提；现在只保留笔迹附近的点并缓存渲染。
- **橡皮面板 UI 统一**：改为固定在**右上角**（与 tldraw 样式面板同规格：148px 宽、圆角卡片、主题变量 `--color-panel/--radius-3/--shadow-2`），全部为小图标/开关、无可见文字：第一行两个图标按钮（橡皮=局部擦除 / 垃圾桶=整笔擦除，选中蓝底白图标），第二行 4 个大小圆点，第三行闪电图标+滑动开关（快速滑动放大）；鼠标悬停通过 `title` 显示完整说明。已截图交由视觉代理验收，按建议把顶部间距调到 12px 并让未选中圆点颜色更轻。
- **橡皮工具选项（像画笔样式面板一样）**：选中橡皮时左侧弹出面板，可选择：
  - 擦除方式：**局部擦除**（SVG mask，只擦圆环划过的墨迹，原笔迹不丢）或 **整笔擦除**（原生效果：圆环碰到哪个形状即整块删除，拖动中实时删除，松手后一步撤销恢复）；
  - 橡皮大小：小 16px / 中 26px / 大 40px / 特大 58px（直径，屏幕常量，圆环与真实擦除同步）；速度快滑放大按当前档位等比放大（最多约 2.6 倍，仍与圆环一致）；
  - 快速滑动放大开/关（与白板面板底部开关共享同一状态，localStorage 持久化）。
  - 验证：整笔擦除实测拖动中形状立即消失，撤销一步恢复原样；`verify-eraser.mjs` 局部擦除 41/41 仍通过；面板 UI、大小/模式切换与持久化经真实点击验证。
- **修复“数位笔用过之后鼠标左键完全失效”**：tldraw 检测到笔输入会自动进入 `isPenMode`，pen mode 下会丢弃所有鼠标指针事件（自定义中键平移绕过 tldraw 所以仍可用）。现在在捕获阶段监听鼠标 `pointerdown/pointermove`，一旦检测到鼠标就自动退出 pen mode，同一事件立即恢复左键选择/涂鸦/点按；再次用笔时 tldraw 会照常重新开启防误触。另加「画布体检」：白板面板显示形状数、带局部擦除的笔迹数、遮罩点数；超过 800 个形状提示新建白板分流（多白板本就是草稿纸的天然分片，旧板保留不加载不耗性能）。
- **局部橡皮 v4（掉帧/蓝色残影/旧数据压缩）**：
  - 修复 hover 蓝色残影：带遮罩笔迹不再绘制基于原始未遮罩笔画的 indicator（选中框仍正常）。
  - 启动时等价压缩历史膨胀遮罩（不改变视觉效果、不进入撤销历史）：当前画布 11.4 万点 → 约 1.5 万点；新写入的遮罩本来就只记录笔迹附近，不再增长。
  - 说明：`verify-eraser.mjs` 速度开启/关闭、离开-绕回、导出、撤销等 41 项通过；鼠标左键涂鸦在最新构建中由真实事件验证可生成笔画（若仍被卡顿影响，请先重启加载压缩后的数据）。
- **局部橡皮 v3（速度感应 + 撤销粒度 + 性能）**：
  - 新增「橡皮加速扩大」开关（白板面板底部，默认开）：慢速半径 26px，随屏幕速度线性放大，最多约 2.6 倍，放慢自动收窄；每个手势点用当时真实半径生成独立遮罩段，圆环光标实时同尺寸，保持所见即所得。
  - 撤销粒度 = 每次按下→拖动→抬起（鼠标点击前后）一步；结束处显式建立历史断点，多个来回按压不会合并成一步。
  - 性能：拖动中的遮罩写入节流到约 20 次/秒（松手立即补齐最终状态）；已触及笔迹离开后不再追加绕行点，再回来另起遮罩条目，避免每条笔迹存整条手势导致遮罩点数膨胀（实测旧数据 216 条带遮罩 / 326 条目 / 11.4 万点仍可空闲 144fps；新数据不再增长）。
  - 验证：`verify-eraser.mjs` **41/41** 通过（含离开-绕回回归：两条独立遮罩、中间墨迹保留、一步撤销）。速度测试：慢→快手势遮罩宽度 26 → 37.5 → 43.2 → 48.8 → 54.3px，圆环光标 54.3px 同步。
- **局部橡皮所见即所得修复**：① 遮罩改为记录完整手势轨迹的每个点，修复“离开笔迹再回来擦”时 mask 弦线跨擦造成的扩散擦除；② 命中判定改为橡皮胶囊与形状包围盒的保守相交，避免漏擦；③ 新增与真实擦除直径一致的圆环光标（隐藏系统十字），擦多宽一目了然。`verify-eraser.mjs` 新增弦线回归用例，40/40 通过。
- `verify-eraser.mjs`：41/41（实时遮罩、原数据不变、SVG/PNG 导出遮罩像素验证、撤销/重做、二次擦除、离开-绕回回归、非笔迹整块擦除+撤销、用户内容指纹不变、清理还原）。
- `verify-agent-toggle.mjs`：9/9。
- `bench-mask.mjs`：遮罩渲染开销基准（需软件带 `--remote-debugging-port=9223` 启动）。
