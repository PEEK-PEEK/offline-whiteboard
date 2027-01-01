# 离线白板 · Offline Whiteboard

> **一块离线的草稿纸**：随手写、随手擦，不登录、不上传。Windows 桌面绿色版 + 浏览器单文件版。
>
> 这是一个完全 **vibecoding** 项目：代码、文档与维护由 AI（DeepSeek Harness）完成，由 PEEK-PEEK 分享出来。不做市场，也不为出名；如果它对你有用，拿去用或者改就好。

**v1.4.2** · Windows x64 · 代码 MIT · 基于 [tldraw](https://github.com/tldraw/tldraw) 3.15.6（保留 “Made with tldraw” 水印）

![界面截图（早期版本，仅示意）](docs/screenshot.png)

*上图为早期版本截图（仅作示意）。当前界面：左上角 tldraw 原生三横杠菜单 + 背景 / 专注 / FPS 三个小按钮；三横杠菜单内含白板与备份…、插件管理…、命令面板…（Ctrl+K）、专注模式、切换背景、墨迹引擎切换、多人协同…、帮助…；选中橡皮后右上角出现纯图标橡皮面板。*

📖 **完整使用说明书：[docs/使用说明书.md](docs/使用说明书.md)**（启动方式、界面与操作、橡皮、数位笔手势、插件与命令面板、专注模式、多白板、备份恢复、P2P 协同、AI/DSH 集成、排错、构建与已知边界）

## v1.4.2 热修复（2027-01-02）

- **修复 v1.4.1 缩放回归**：把墨迹渲染引擎 `src/inkCanvas.ts` 恢复为发布前检验之前、你已验收的 `0391054` 版本；修复缩放时整幅内容像被复制/闪动、随光标偏移、清晰化变慢/朦胧感、变清晰瞬间闪频、未渲染区域延迟补出，以及空白区域框选仍能选中的问题。其余 v1.4.1 功能与修复全部保留。
- **说明**：为恢复已验收的渲染表现，本版撤回了发布前检验对 `inkCanvas.ts` 的部分加固（空白便签/矩形上未完成笔迹的临时层级、非墨迹改尺寸时的 boundsCache 清理、旧擦痕纯 `dshSeq` meta 更新的快速忽略等）；这些不在此热修复范围，后续会逐项在真实大白板上验证后再考虑恢复。

## v1.4.1 更新要点

- **整板全选拖动快速通道**：全选/框选整板内容拖动时，不再逐帧改写几千个形状记录，改为轻量视觉平移（墨迹瓦片画布 + 选中 DOM 形状 + 选区叠加层），松手一次性提交（Ctrl+Z 单步还原）。真实白板 2397 个选中形状拖动实测 p50 7.0ms / p95 7.6ms（≈143fps，此前 p50 104~124ms）。
- **缩放/平移手感优化**：缩放换档提前且视口内瓦片优先构建后就绪切换（字迹更快变清晰）；平移每帧合并相机更新、加入短惯性（可在松手后轻滑约 40~50px，滚轮/按下/失焦立即取消）；平移进入新区域也采用分帧瓦片预算。
- **修复体验问题**：重进白板后背景出现两份错位点阵（自定义点阵层未隐藏叠在 tldraw 网格上）；缩放时被部分擦除的墨迹偶发闪回；中键平移时橡皮光圈停在原地；缩放动画期间仍在做全板悬停命中检测；Agent 画布导出在每次平移/缩放/选择停稳后整板重渲 PNG/SVG 造成的 0.1~0.3 秒卡顿（现在仅内容变化整板导出，纯相机/选择变化由主进程轻量更新 viewport/选中项）。
- **性能基础**：Canvas 模式跳过笔迹 DOM 包装层、小地图 120ms 节流且落笔期间延后、band 画布重绘跳过、擦痕索引缓存、首次擦除分块落盘、自动备份延后到空闲、桌面端跳过跨标签 BroadcastChannel 广播（保留 IndexedDB 持久化）。
- 延续 v1.4.0 功能：**P2P 多人协同（零服务器）**、**AI 实时共画 `live_draw` 与手写对话**、**可选本地离线识字组件**、**便携数据目录与旧白板导入迁移**、**双主题界面**、**局部/整笔擦除** 等。

## 核心特性

- **离线优先、零账号**：无云端、无遥测、不上传白板内容；核心书写/擦除/备份完全离线，仅用户主动发起 P2P 协同时访问公共 STUN 查询地址（不传画布），或主动下载可选本地识字组件时联网。内容只保存在本机数据目录（便携版默认 `<exeDir>\data`，可在界面更改）或浏览器 IndexedDB。
- **数位笔与鼠标友好**：perfect-freehand 压感笔迹；Windows Ink 桶键/驱动快捷键手势（侧键 1 = 画笔、侧键 2 = 套索框选、两键同按 = 平移、笔尾 = 橡皮）；鼠标与数位笔混用不误退钢笔模式。
- **非破坏性局部橡皮 + 目标绑定擦痕**：局部擦除保留原笔迹，擦痕绑定目标 `dshTargets` 与相对变换 `dshTf`——移动/缩放被擦笔迹时擦除洞跟随、新笔迹不被老擦痕误擦；整笔擦除先灰显再删除，实心形状内部可命中；单击也能擦，一步撤销；4 档橡皮大小与快速滑动放大开关。
- **双渲染模式**：默认 Canvas 瓦片墨迹引擎（`src/inkCanvas.ts`，自研瓦片/band 画布/擦痕遮罩），三横杠菜单「墨迹引擎」可一键切换 SVG 矢量（无需刷新）；导出 PNG / SVG / `.tldr`。
- **多白板与本地备份**：新建/切换/重命名/删除白板；自动备份三代保留（`.json` / `.prev.json` / `.prev2.json`）带空快照保护与恢复上一代；切板/关窗前 flush 持久化队列。JSON 备份不含图片素材二进制（素材在 IndexedDB）。
- **P2P 多人协同（零服务器）**：三横杠菜单 →「多人协同…」，用邀请码/应答码通过 WebRTC DataChannel 点对点同步；白板内容不经任何中转服务器；各自 `Ctrl+Z` 只撤销自己的操作；朋友加入自动新建独立协同板，不覆盖原白板。
- **AI 实时共画与手写对话（默认关闭）**：开启「AI 协作」后，本机 DSH agent 可通过 MCP 单工具 `whiteboard_canvas` 读写画布、流式共画 `live_draw`、与白板手写实时对话（`companion_start/next/reply/stop`）；关闭时不导出画布、不开放本机实时通道。AI `update`/`delete` 默认只动 AI 自建（`meta.dshAgent`）形状，动用户形状需显式 `allowUserShapes: true`，锁定形状禁动。
- **可选本地离线识字**：设置面板内一键下载 PP-OCRv4 + ONNX Runtime WASM（下载约 30MB、安装后约 21MB，装到数据目录），纯离线识别中文手写；绿色包默认不含模型文件；空闲自动退出释内存，可卸载。
- **本地插件**：`Ctrl+K` 命令面板、专注模式、本地 JS 插件（`registerCommand` / `registerTemplate` / `registerPanel` 等，见 [docs/插件开发.md](docs/插件开发.md)）；不内置默认模板 UI、不加用户侧 Markdown 整理 UI、不加自定义工具条按钮。

## 下载与快速开始

从 [GitHub Releases](https://github.com/PEEK-PEEK/offline-whiteboard/releases) 下载 v1.4.2：

### Windows 绿色版（推荐）
1. 解压 `offline-whiteboard-v1.4.2-win-x64.zip`（约 111 MB，解压后约 272 MB）。
2. 双击 `离线白板\离线白板.exe`，无需安装。
3. 数据默认保存在 `离线白板\data\`：白板数据库（IndexedDB）、自动备份 `data\backups\`、插件 `data\plugins\`、Agent 导出 `data\agent\`。可在「白板与备份… → 数据存放位置」更改。
4. 首次启动新版时，如果旧版数据在 `%APPDATA%\离线白板\`，软件会**自动非破坏性复制**到 `data\`，旧文件保留不删。

> 若从 Electron 父进程的终端环境启动，请先清除 `ELECTRON_RUN_AS_NODE` 与 `CHROME_CRASHPAD_PIPE_NAME` 两个环境变量；双击启动不受影响。

### 浏览器单文件版
双击 `offline-whiteboard-v1.4.2-browser.html`（约 4.1MB，Chrome / Edge），全部资源内联、离线可用。数据保存在浏览器 IndexedDB，与桌面版互不影响；浏览器版保留多标签同步，不含自动磁盘备份与 AI 协作导出。

### 发布包内容
| 文件 | 用途 |
|---|---|
| `offline-whiteboard-v1.4.2-win-x64.zip` | Windows 绿色版；内含 `离线白板.exe`、`LICENSE`、`LICENSE-离线白板.txt`、`LICENSES.chromium.html`、`NOTICE.md`、`使用说明书.md` 与 `resources/app/` |
| `offline-whiteboard-v1.4.2-browser.html` | 浏览器单文件版 |
| `NOTICE.md` / `RELEASE_NOTES.md` / `SHA256SUMS.txt` | 第三方许可与合规说明、版本说明、校验和 |

## 从源码构建与测试

```bash
pnpm install
pnpm build
```

`pnpm build` 依次执行 `scripts/patch-tldraw.mjs`（对本地 tldraw 3.15.6 打构建期补丁并做生效断言）→ `tsc --noEmit` → `vite build`（产出单文件 `dist/index.html`）→ `scripts/sync-software.mjs`（同步到 `software/离线白板/resources/app`，并同步说明书、NOTICE、LICENSE）。`tldraw` 精确锁定 `3.15.6`。

回归测试：`node tests/run-all.mjs`（默认调试端口 9223，可用 `WB_DEBUG_PORT` 覆盖；**必须使用隔离实例** `--user-data-dir=<临时目录> --remote-debugging-port=9223` 启动，注意 Windows 保留端口段勿用；测试只在临时新建白板上操作并在结束后恢复白板列表/删除临时板）。当前 **18 套 350 项断言**，覆盖双模式像素级擦除、z 序、长笔防闪、小地图/数位笔、插件/UI、备份安全、P2P 协同、AI 实时共画/手写对话、数据导入/浏览器迁移、中键平移惯性、缩放闪回、背景叠层、整板快速拖动等。`tests/legacy-quarantine/` 为旧危险脚本归档，不运行。

## 许可证与合规

- 本项目代码以 [MIT](LICENSE) 发布。
- 内嵌 **tldraw SDK 3.15.6** 遵循 tldraw 自己的许可（非 MIT）。3.x 默认条款允许在**保留 “Made with tldraw” 水印**的前提下商用与非商用；**不得移除、隐藏或绕过水印**；tldraw 4.x 起需 license key，本项目未升级。
- `brush_text` / `art_text` 使用用户 Windows 系统已安装字体，**不打包、不再分发字体文件**。
- 本版不附宣发短片；完整合规清单见 [NOTICE.md](NOTICE.md)。

## 已知边界

- 极低缩放（约 0.05~0.2×）时偶有 20~35ms 尖峰（单张密集瓦片首次栅格化 + 首次生成路径），日常缩放手感已流畅。
- 整板快速拖动仅对「选择工具、无修饰键、Canvas 模式、选中 ≥200 且所有 draw 均选中、顶层、非缩放手柄」生效，且选区中不能含带子形状的容器或绑定到选区外目标的箭头；松手提交帧约 0.1 秒（一次性写入几千形状并重建瓦片）；部分大选区仍走 tldraw 正常移动。接管期间点击只做单选，若想双击进入编辑需从第二次点击起由 tldraw 识别（先点一下再双击即可）。
- 请勿在软件运行时直接删除 `data\` 目录；自动备份 JSON 不含图片素材二进制；不提供 PDF 导入/导出。
