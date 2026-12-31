# 离线白板 · Offline Whiteboard

> **一块完全离线、双击即用的「即兴运思草稿纸」**：为数位笔手写与局部擦除打磨，不联网、不登录；v1.3.0 起内置插件系统，AI 协作可选且默认关闭。

v1.3.0「深度工程版」 · Windows x64 · 代码 MIT · 基于 [tldraw](https://github.com/tldraw/tldraw) 3.15.6（保留 “Made with tldraw” 水印）

![界面截图（早期版本，仅示意，待更新）](docs/screenshot.png)

*上图为早期版本界面截图，待更新；当前版本左上角工具条含「▦ 我的白板 / ∷ 背景 / ? / FPS / ⌘ 命令面板 / ≡ 收尾整理 / ◎ 专注模式」，选中橡皮后右上角出现纯图标选项面板，白板面板顶部显示「画布体检」。*

📖 **完整使用说明书：[docs/使用说明书.md](docs/使用说明书.md)**（启动方式、界面与操作、橡皮、数位笔手势、插件与命令面板、模板、收尾整理、专注模式、画布体检、多白板、备份恢复、AI/DSH 集成、排错、构建与已知边界）

## 为什么是它

想记下一闪而过的念头时，打开软件不该比想法还慢。离线白板把「铺开一张草稿纸」做到最轻：双击即用、离线优先、压感跟手、写错只擦划过的地方；写满一张就新建一张，旧板留在列表里归档。想进一步按模板起头、整理成大纲、专注书写或加自己的小功能，用命令面板 `Ctrl+K` 和本地插件即可；需要 AI 帮忙读草图或贴标注时，再手动打开本机协作开关。

## 功能亮点

- **完全离线、零账号**：无云端、无遥测、无联网请求；内容只保存在本机（Electron IndexedDB + 本地自动备份）。
- **即兴草稿纸式多白板与模板**：新建 / 切换 / 重命名 / 删除，每块白板独立保存，旧板保留不加载、不占运行性能；内置 5 个模板（空白草稿纸 / 头脑风暴 / 对比决策 / 周计划 / 复盘）新建独立白板。面板顶部「画布体检」显示形状数、带局部擦除的笔迹数、遮罩点数，单板超过 800 个形状会提示分板。
- **数位笔友好**：perfect-freehand 压感笔迹；Windows Ink 桶键与驱动快捷键双通道手势（侧键 1 = 画笔、侧键 2 = 套索框选、两键同按 = 平移、笔尾 = 橡皮）；鼠标与数位笔可混用（鼠标事件自动退出 tldraw 防误触 pen mode，再落笔自动恢复）。
- **非破坏性局部橡皮**（v1.2.0 起，v1.3.0 增强命中与性能）：选中橡皮后**右上角**出现 tldraw 风格纯图标小面板（悬停显示 `title` 说明）——第一行切换「局部擦除 / 整笔擦除」，第二行 4 档大小（16 / 26 / 40 / 58px 直径），第三行「快速滑动放大」开关（默认开，最多约 2.6 倍，圆环光标与真实擦除一致）。
  - 局部擦除只擦掉橡皮划过的墨迹，原笔画采样点 / 压感 / 线宽完整保留，以 SVG `<mask>` 记录，PNG/SVG 导出与备份均生效；一次按下→拖动→抬起 = 一步撤销；离开再回来另起遮罩不跨擦；整条笔迹被完全擦光则直接删除、不留遮罩点，一步 `Ctrl+Z` 恢复原笔迹。
  - 整笔擦除为原生效果：命中判定计入墨迹半宽，圆环压住墨迹边缘即先变灰提示，松手后统一删除，一步撤销，`Esc` / 切工具可取消；手势级缓存让 `applySegment` 平均耗时从 0.447ms 降到 0.183ms。
  - 橡皮模式、大小、快速滑动放大均本地持久化；启动时自动压缩历史膨胀遮罩并清理全盖隐藏形状，带遮罩笔迹有渲染缓存。
- **插件系统（v1.3.0，万物接插件）**：内置能力与本地插件走同一套 `registerPlugin` / `setup(api)` 管线；`Ctrl+K`（或工具条 `⌘`）命令面板检索命令与模板；工具条 `≡`「收尾整理」按空间位置把便签/文字整理成确定性 Markdown 大纲（可编辑/复制/下载 `.md`，不改画布）；`◎` / `Ctrl+Shift+F` 专注模式隐藏所有界面；「⊞ 插件」管理器可启用/禁用内置与本地插件、打开插件目录并重载。白板面板「墨迹：SVG/Canvas」为实验开关，**默认 SVG**（800 条 144Hz 实测 SVG 已达 138–144fps，Canvas 无净收益，保留供未来实验）。
- **跟手的画布**：无限画布、滚轮围绕光标平滑缩放（指数插值）、中键拖拽 / 空格+拖拽平移、点阵 / 网格 / 素白背景切换、多页、深色模式、导出 PNG / SVG / `.tldr`。构建期自动打补丁优化高刷屏笔迹（`streamline` 0.62→0.28、内部 tick 目标 60→240fps），工具栏 `FPS` 按钮可看实时帧率。
- **自动本地备份**：桌面软件每 8 秒检查一次，内容变化且避开落笔/拖拽/编辑后原子写入 `%APPDATA%\离线白板\backups\`，保留上一版 `.prev.json`；面板底部可打开备份文件夹或一键恢复最近备份。
- **可选 AI / DSH 协作**：默认关闭（关闭时零后台开销）；打开后本机 DSH agent 可通过单工具 `whiteboard_canvas`（MCP 1.2.0）读结构化画布 / 渲染图 / 只读 `mode:"outline"` 大纲，配合 4 个中文工作流 prompts 与只读 resources，写回便签 / 文字 / 图形 / 箭头 / 自由笔迹 / 书法字，并支持修改已有形状与一键清理 AI 标注。

## 下载与快速开始

### 方式一：Windows 绿色版（推荐）

从 [GitHub Releases](https://github.com/PEEK-PEEK/offline-whiteboard/releases) 下载 v1.3.0（或使用仓库 `release/v1.3.0/` 中的发布包；最终附件名以 Release 页面为准）：

1. 解压 `offline-whiteboard-v1.3.0-win-x64.zip`（约 110MB，解压后约 271MB）。
2. 双击 `离线白板\离线白板.exe`，即可获得独立桌面窗口，无需安装。
3. 数据保存在 `%APPDATA%\离线白板\`；白板面板底部可打开备份文件夹，本地插件放在 `%APPDATA%\离线白板\plugins\`。

> 若从 Electron 父进程的终端环境启动，请先清除 `ELECTRON_RUN_AS_NODE` 与 `CHROME_CRASHPAD_PIPE_NAME` 两个环境变量（例如 PowerShell：`Remove-Item Env:ELECTRON_RUN_AS_NODE; Remove-Item Env:CHROME_CRASHPAD_PIPE_NAME`）。用户双击启动不受影响。

### 方式二：浏览器单文件版

双击 `offline-whiteboard-v1.3.0-browser.html`（约 1.9MB，Chrome / Edge），拷贝到任何电脑都能打开。仓库根目录另有 `打开白板.cmd` 与 `白板-应用模式.cmd`（Edge 无边框窗口）便于本地开发启动。

> 浏览器版的数据存在浏览器 IndexedDB 中，**与桌面软件不是同一份数据**，且没有自动磁盘备份、没有 AI 协作导出；重要内容请用菜单 → Save file 导出 `.tldr`。

### 发布包目录

| 文件 | 用途 |
|---|---|
| `offline-whiteboard-v1.3.0-win-x64.zip` | Windows 绿色版；内含 `离线白板.exe`、`LICENSE`、`LICENSE-离线白板.txt`、`LICENSES.chromium.html`、`NOTICE.md`、`使用说明书.md` 与 `resources/app/`（含 `agent/whiteboard-mcp.mjs`） |
| `offline-whiteboard-v1.3.0-browser.html` | 浏览器单文件版 |
| `offline-whiteboard-v1.3.0-promo.mp4` / `.srt` / `-promo-cover.jpg` | 宣发短片与字幕、封面（**旁白仅限非商业发布**，见 [NOTICE.md](NOTICE.md) 第 7 节） |
| `NOTICE.md` / `RELEASE_NOTES.md` / `SHA256SUMS.txt` | 第三方许可与合规说明、版本说明、校验和 |

完整发布与投稿物料见 [docs/发布清单.md](docs/发布清单.md)。

## 插件开发入口

默认操作路径保持极简，插件是可选增强：

- **安装**：把单个 `.js` 文件复制到 `%APPDATA%\离线白板\plugins\`（插件管理器可一键打开该目录），再在「⊞ 插件」管理器点「重新加载插件」或命令面板执行「重新加载本地插件」。示例见 [plugins-examples/stamp-time.js](plugins-examples/stamp-time.js)。
- **API**：`window.dshPlugins` / `definePlugin`，支持 `registerPlugin`、`registerCommand`、`registerToolbarButton`、`registerPanel`、`registerTemplate`、`on`/`emit` 与 `getEditor`/`getContext`/`runCommand`/`setFocusMode` 等；支持在 `editor.run()` 中一次提交多步画布修改。完整参考见 **[docs/插件开发.md](docs/插件开发.md)**。
- **安全边界**：本地插件是用户自己信任的 JS 代码，由渲染进程直接执行（可读写画布与 localStorage），只安装来源可信的脚本；启用/禁用状态持久化在 `localStorage['dsh-plugins-disabled-v1']`，加载失败只会 toast 提示，不影响白板主程序。

## API / AI 集成入口

桌面软件内置零依赖 stdio MCP server `agent/whiteboard-mcp.mjs`（MCP 1.2.0，serverName `whiteboard`），`tools/list` 只暴露一个工具 `whiteboard_canvas`：

- **读**：`action` 省略或 `"read"`，`mode: "full" | "summary" | "outline"`（`outline` 只读生成按空间排序的确定性 Markdown 大纲）、`include_ink`、`include_connections`、`include_image`；返回结构化 JSON（内容指纹 `revision`、形状、文字、页面坐标包围盒、笔迹简化路径、区域聚类、连线绑定、视口与选中 id）与可选 PNG 渲染图。`_mcp.revision` 递增、`_mcp.changesSinceLastRead` 给出相对上次读取的 `deletedShapeIds` / `changedShapeIds` / `addedShapeIds`，让 AI 知道你刚删了/改了什么。另提供 4 个中文工作流 prompts 与只读 resources（`whiteboard://current/summary` 等），自动附精简画布上下文、纯本机不联网。
- **写**：`action: "write"` + `items`，支持 `note`、`text`、`shape`、`arrow`、`stroke`、`update`、`brush_text`、`art_text`、`delete`、`clear_agent`；写入的是当前画布上的普通形状，用户可继续编辑、可 `Ctrl+Z` 撤销；用户正在落笔时自动顺延到落笔间隙。
- **工作流与上下文**：4 个中文 prompts（`whiteboard_review` / `whiteboard_organize` / `whiteboard_outline` / `whiteboard_continue`）自动附精简画布上下文；只读 resources 包括 `whiteboard://current/summary|json|image`、`whiteboard://boards/index`、`whiteboard://board/{id}`。
- **开关**：左上「▦ 我的白板」面板底部 `AI 协作：开/关`，**默认关闭**；关闭时不导出、不渲染 PNG、不写心跳、不轮询命令；此时写入会明确报错提示开启开关。
- **数据与回执**：`%APPDATA%\离线白板\agent\current.json|png|svg`、`boards-index.json`、`boards/<id>.*`、`app-heartbeat.json`、`mcp-revision.json`、`commands/*.json`、`results/*.json`；软件未运行或开关未开时写入会明确报错。

DSH 侧用 `dsh-bundle-whiteboard/`（`@local/offline-whiteboard-mcp` 1.2.0，serverName `whiteboard`）挂载 MCP，skill 见 `agent/dsh-skill/SKILL.md`（另安装到 `F:\DSH\数据\skills\offline-whiteboard\SKILL.md`，保持同步）。**升级 MCP / bundle 后，当前 DSH 会话需重启或新开会话**才会加载新的 MCP 子进程。面向用户的分步安装、典型用法（批注 / 归类便签 / 从草图提炼大纲 / 补图例标题 / 整理乱标注）与排错见 [docs/AI与DSH集成.md](docs/AI与DSH集成.md)；插件集成的最终配置以 `dsh-bundle-whiteboard/` 与当前版本为准。

## 从源码构建

```bash
pnpm install
pnpm build
```

`pnpm build` 依次执行 `scripts/patch-tldraw.mjs`（优化 streamline / tick）→ `vite build`（产出 `dist/index.html` 单文件，约 1.9MB）→ `scripts/sync-software.mjs`（同步到本机 `software/离线白板/resources/app`，并把使用说明书、NOTICE、LICENSE 同步到软件目录；目录不存在则跳过）。平台现状：Windows x64 优先；macOS/Linux 需另行构建并适配驱动手势。

## 许可证与合规

- 本项目代码以 [MIT](LICENSE) 发布。
- 内嵌 **tldraw SDK 3.15.6** 遵循 tldraw 自己的许可（**非 MIT**）。3.x 默认条款允许在**保留 “Made with tldraw” 水印**的前提下商用与非商用；**不得移除、隐藏或绕过水印**（右下角水印是许可要求，不是可关闭的 UI）。tldraw 4.x 起需 license key，本项目未升级；如需去水印或升级，请先取得相应授权。
- `brush_text` / `art_text` 使用用户 Windows 系统已安装字体，**不打包、不再分发字体文件**。
- 宣发短片使用「大肥鱼」IndexTTS2 音色（数据集 CC-BY-NC-4.0），**仅限非商业发布**；示例内容与画面不得使用第三方动漫角色、壁纸或商业音乐。完整清单见 [NOTICE.md](NOTICE.md)。

## 致谢

- [tldraw](https://github.com/tldraw/tldraw) — 无限画布引擎（保留 “Made with tldraw” 水印）
- [perfect-freehand](https://github.com/steveruizok/perfect-freehand) — 压感笔迹算法
- Electron / Chromium、React、Vite 等开源组件（许可声明随绿色版保留）
