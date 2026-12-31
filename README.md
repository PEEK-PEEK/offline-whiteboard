# 离线白板 Offline Whiteboard

一个完全离线的单文件白板,双击即用,无需网络、无需账号。基于 tldraw 引擎与 perfect-freehand 笔迹算法,针对数位板(高漫 / XP-Pen / Wacom 等)做了完整的手势适配。

![截图](docs/screenshot.png)

📖 **完整使用说明书：[docs/使用说明书.md](docs/使用说明书.md)**(启动方式、界面/操作、数位笔手势、多白板、备份恢复、Agent/DSH 集成、故障排查、构建与已知边界)

## 下载使用

打开 GitHub 的 [Releases](../../releases) 页面,下载最新 Release 里的 `index.html`,双击即可在浏览器中打开。

**桌面软件模式(推荐)**:`software/离线白板/离线白板.exe` 是打包好的绿色软件文件夹(Electron 壳,约 270MB),双击即可获得独立窗口体验,无需浏览器。数据独立存储在 `%APPDATA%\离线白板`。

**所有内容保存在浏览器本地(IndexedDB),关闭后重开自动恢复;清浏览器缓存会丢失,重要内容请用菜单 → Save file 导出 `.tldr` 备份。**

**桌面软件自动备份**:Electron 软件(离线白板.exe)每 8 秒检查一次,白板内容变化时自动把完整快照写入 `%APPDATA%\离线白板\backups\<白板id>.json`(保留上一版 `<白板id>.prev.json`,原子写入防损坏)。左上角「▦ 我的白板」面板底部可打开「备份文件夹」或点击「恢复最近备份」覆盖恢复当前白板。备份是纯本地文件,清浏览器缓存/重装软件都不会丢。

> 命令行/脚本启动说明:如果从 Electron 父进程的终端环境启动,请先清除 `ELECTRON_RUN_AS_NODE` 与 `CHROME_CRASHPAD_PIPE_NAME` 两个环境变量(例如 PowerShell 中 `Remove-Item Env:ELECTRON_RUN_AS_NODE; Remove-Item Env:CHROME_CRASHPAD_PIPE_NAME`)。用户双击启动不受影响。

## 功能

- 完全离线的单文件(~1.9MB),拷贝到任何电脑双击即用
- 压感笔迹、**非破坏性局部橡皮**(只擦掉橡皮划过的墨迹，原笔迹数据完整保留；便签/文字/图形/图片等非笔迹对象仍是整块擦除)、直线/箭头/矩形/椭圆/三角形、便签、文本、图片
- 无限画布,滚轮围绕光标平滑缩放(Figma 式指数插值,带滑动感),中键拖拽平移
- **性能优化**:点阵背景层使用 GPU transform 合成(不触发重绘、与笔画层同一相机变换严格对齐,格点相位误差 0.0000),缩放到 71% 以下自动切回重绘兜底;Electron 软件启用 GPU 硬件加速;工具栏 **FPS** 按钮显示实时帧率 / 平均帧耗时 / 最慢帧 / 当前缩放
- **高刷屏笔迹跟手**:构建时自动打补丁降低 tldraw 笔迹 `streamline`(0.62→0.28,笔尖拖后归零),并把 tldraw 内部 tick 节流目标从 60fps 提到 240fps(145Hz 屏上笔迹不再被限到 ~39Hz,每帧刷新)
- **多白板管理**:新建 / 切换 / 重命名 / 删除,每块白板独立保存
- **背景切换**:点阵 / 网格 / 素白,一键循环
- 多页管理、深色模式、导出 PNG / SVG / `.tldr` 工程文件
- 数位板手势全适配(见下)

## 数位笔手势(双通道,任一生效即可)

**通道A:Windows Ink 桶键**(驱动侧键保持默认):

| 笔上按键 | 按住时 |
|---|---|
| 侧键 1(靠近笔尖) | 切换为**画笔** |
| 侧键 2(靠后) | 切换为**套索框选** |
| 两键同时按住 | 切换为**平移画布** |
| 笔尾橡皮端(若有) | **橡皮擦** |

**通道B:驱动映射快捷键**(推荐,在驱动里把侧键映射为键盘组合键):

| 驱动侧键映射 | 按住时 |
|---|---|
| Ctrl+Alt+1(映射到靠近笔尖的键) | **画笔** |
| Ctrl+Alt+2(映射到靠后的键) | **套索框选** |
| 两键同时按住 | **平移画布** |

所有手势均为"按住临时生效,松开恢复手势前的工具";落笔绘画中误碰侧键不会打断笔画;已屏蔽"长按笔尖弹右键菜单"。

> 按键行为异常?地址后加 `?pdebug` 打开诊断层,查看笔事件原始值(type / button / buttons)。

## Agent 友好画布(DSH MCP)

> **AI 协作是可选开关，默认关闭**：在白板面板「▦ 我的白板」底部点击 `AI 协作：关` 切到 `开` 后，才启用画布导出/心跳/agent 读写；关闭时渲染层不导出、不轮询命令、主进程不写心跳——纯白板零额外后台开销。

桌面软件会把当前白板自动导出成 agent 可读的信息(画布静默约 1.5 秒后写盘,纯本地、不联网):

- `%APPDATA%\离线白板\agent\current.json` — 结构化画布:形状类型、页面坐标包围盒、文字(便签/文本/图形标签/箭头标签)、连线绑定关系、笔迹简化路径、区域聚类、选中形状 id、视口与摘要
- `current.png` / `current.svg` — 当前画布渲染图(最大边长 1600px,适合视觉模型)
- `boards-index.json` 与 `boards/<id>.json|png|svg` — 多白板索引与副本

### DSH MCP 服务

`agent/whiteboard-mcp.mjs` 是一个零依赖 stdio MCP server,只暴露**一个工具** `whiteboard_canvas`,读写都靠它:

**读**:`action` 省略或 `"read"`

| 参数 | 默认 | 作用 |
|---|---|---|
| `mode` | `"full"` | `"full"` 完整结构化 JSON;`"summary"` 仅白板名/文字清单/区域/视口/选中 |
| `include_ink` | `true` | 是否包含每笔的简化路径;`false` 可减小输出 |
| `include_connections` | `true` | 是否包含箭头连线绑定 |
| `include_image` | `false` | 设 `true` 时同一结果附带当前画布 PNG 渲染图 + 路径 |

**写**:`action:"write"` + `items` 数组,把内容写到用户当前画布(用户与 AI 共用同一画布;AI 写入是带 `meta.dshAgent` 的普通形状,可被用户编辑/移动/删除,Ctrl+Z 可一步撤销;用户正在落笔时会等落笔间隙再执行):

| `op` | 字段 |
|---|---|
| `note` | `text, x, y, color?, size?` |
| `text` | `text, x, y, color?, size?` |
| `shape` | `shape, x, y, w, h, text?, color?, fill?, size?` |
| `arrow` | `x1,y1,x2,y2`(或 `from`/`to`),`text?, color?` |
| `stroke` | `points, color?, size?, strokeScale?` — 任意自由笔迹/矢量绘制，points 支持每点压感 `[x,y,p]`/`{x,y,p}`，高精度绘制用 |
| `update` | `id, x?, y?, text?, color?, size?, w?, h?, fill?, dash?, rotation?, opacity?` — 修改/移动已有形状（不改归属标记） |
| `brush_text` | `text, x, y, fontSize?, fontFamily?, color?, size?, strokeScale?` — 用真实 freehand 画笔笔迹写书法/文字（字体骨架化并按粗细赋压感，多笔 draw，不是图片） |
| `art_text` | `text, x, y, fontSize?, fontFamily?, color?` — 渲染为透明 PNG 图片形状（一般用 `brush_text` 更自然） |
| `delete` | `ids:[...]` |
| `clear_agent` | 删除所有 AI 写入的形状(不动用户自己的笔迹) |

写入命令走 `agent/commands/*.json` 队列 → 渲染层轮询执行 → `agent/results/*.json` 回执;主进程每 2 秒写 `agent/app-heartbeat.json`,软件未运行时写入工具直接报错。

在 DSH 中安装 `dsh-bundle-whiteboard/`(当前主机已安装到 profile)后,新会话即可直接让 agent“看看我白板上画了什么”“在草图旁加便签标注”。也可以把 `agent/dsh-skill/SKILL.md` 复制到 `$DSH_HOME/skills/offline-whiteboard/SKILL.md` 作为使用说明与兜底读取路径。MCP server 无导出文件时会返回明确提示;数据年龄由返回的 `_mcp.dataAgeMs` 给出。

## 从源码构建

```bash
pnpm install
pnpm build
```

产物为 `dist/index.html` 单文件,包含全部引擎与字体。

## 许可证

本项目代码以 [MIT](LICENSE) 许可发布。

内嵌的 **tldraw SDK 3.15.6** 遵循 tldraw 自己的许可（tldraw license，非 MIT）。3.x 版本的默认条款允许在**保留 “Made with tldraw” 水印**的前提下用于商业和非商业项目，**不得移除或隐藏水印**；界面右下角的水印是许可要求，不是可关闭的 UI。tldraw SDK 4.0 起要求许可证密钥（license key），本项目**没有**升级到 4.x；若将来升级或想去除水印，需先向 tldraw 取得相应授权。详见 [NOTICE.md](NOTICE.md)。

其余第三方组件（Electron / Chromium、React、Vite 等）为 MIT/BSD 类许可，发布时请保留各自的许可与版权声明。

## 致谢

- [tldraw](https://github.com/tldraw/tldraw) — 无限画布引擎
- [perfect-freehand](https://github.com/steveruizok/perfect-freehand) — 压感笔迹算法
