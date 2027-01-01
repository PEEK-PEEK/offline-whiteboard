# 第三方组件与发布合规说明（NOTICE）

> 本文档是工程内的合规清单，不构成法律意见；正式商用发布前如对许可条款有疑问，建议向对应版权方确认。

## 1. 本项目

- 名称：离线白板（Offline Whiteboard）
- 代码许可：MIT（见 `LICENSE`）
- 不包含云端服务、账号系统或遥测；核心书写、擦除与备份完全离线。用户内容只保存在本机数据目录：Windows 便携版默认 `<exeDir>\data`（解压后即 `离线白板\data`，可在界面「白板与备份… → 数据存放位置」更改），浏览器单文件版保存在浏览器 IndexedDB。测试隔离时可用 `--user-data-dir` / `WB_USER_DATA_DIR` 指定独立目录，不会接触真实数据。
- 联网仅限于用户主动触发的两种操作：① 发起 P2P 多人协同握手时，向公共 STUN 服务器（Cloudflare / Google）查询公网网络地址用于 NAT 打洞，白板内容点对点加密直连、不经过任何中转服务器；② 在设置面板主动点击「下载本地识字组件」时，从固定公开镜像源下载可选组件。其余默认不发起联网请求。

## 2. tldraw SDK 3.15.6（重点）

- 引擎：[tldraw](https://github.com/tldraw/tldraw) 3.15.6（`pnpm-lock.yaml` 锁定）。
- 许可：**tldraw license**（source-available，**不是** MIT / Apache）。包内 `LICENSE.md` 指向 tldraw 的许可页面。
- 3.x 许可要点（[v3.0.0 发布说明](https://tldraw.dev/releases/v3.0.0)、[License 文档](https://tldraw.dev/community/license)）：
  - 显示 **“Made with tldraw” 水印**时，允许在商业与非商业项目中使用；
  - 去掉水印需要购买 Business License / 商业许可；
  - **不得移除、隐藏或以其他方式绕过水印**。
- 本项目的实现方式：`software/离线白板/resources/app/index.html` 是包含 tldraw 运行时的单文件构建，右下角保留水印（DOM 中为 `.tl-watermark_SEE-LICENSE`，title 为 `made with tldraw`）。水印属于许可要求，不应作为 UI 清理对象。
- 后续注意：
  - **tldraw SDK 4.0（2025-09）起要求生产环境提供 license key**（Trial / 商业 / 非商业 Hobby，见 [License key 文档](https://tldraw.dev/sdk-features/license-key)）。本项目**没有**升级到 4.x；不要在没有取得密钥/许可的情况下升级 tldraw 主版本。
  - 如果未来希望去掉水印或闭源商业化，需要先取得 tldraw 的商业许可。
- 对 tldraw 源码的构建期补丁（`scripts/patch-tldraw.mjs`：降低 `streamline`、调整内部刷新 tick、形状 z-index 间距、Canvas 模式跳过笔迹 DOM 渲染、可见性/悬停命中短路、小地图节流、桌面端跳过跨标签 BroadcastChannel 广播等）只修改本地运行时行为，不改变其许可归属；再分发时仍受 tldraw license 约束。水印与许可声明保持原样。

## 3. 其他第三方组件

| 组件 | 用途 | 许可 |
|---|---|---|
| Electron / Chromium | 桌面壳、运行时 | MIT 类 + Chromium 第三方声明（`software/离线白板/LICENSES.chromium.html` 随包保留） |
| React、React DOM | UI 运行时 | MIT |
| Vite、@vitejs/plugin-react、vite-plugin-singlefile | 构建工具 | MIT |
| perfect-freehand（经 tldraw 使用） | 压感笔迹算法 | MIT |

发布软件文件夹时请保留：`LICENSE`、`NOTICE.md`、`LICENSES.chromium.html` 以及软件目录内各包的许可声明。

## 4. 字体与生成内容

- `brush_text` / `art_text` 使用**用户 Windows 系统已安装的字体**（如华文行楷 `STXingkai`、楷体 `STKaiti` 等）栅格化后转成笔迹/位图。本项目**不打包、不再分发**这些字体文件。
- 用户在自己电脑上用系统字体生成文字输出，通常属于系统字体的正常使用范围；但不要把系统字体文件（`.ttf/.ttc`）随软件分发。
- 默认字体缺失时会回退到系统通用字体/浏览器回退字体，不保证特定字形效果。

## 5. 画布示例内容与宣发物料（发布前检查）

画布中可能出现的第三方受版权保护内容**不属于软件本体**，但若被截图/录屏用于商店页面、README 首页图、宣发视频，会构成对外展示：

- [ ] **不要**在截图/宣发中展示《CLANNAD》古河渚的描摹画、桌面壁纸或任何第三方动漫/游戏角色、商标、壁纸图。当前白板里的视觉子代理画作仅为能力测试留下的草稿，发布前请清理或改用独立“示例板”。
- [ ] 推荐示例素材：自绘的小橘猫、自己写的书法/笔迹（用系统字体生成的“江山如画 / 行云流水”）、原创草图/思维导图/便签布局。
- [ ] 宣发中对比 Microsoft Whiteboard 时只做**事实性、指名性比较**（例如“类似微软白板的局部擦除体验”），不要使用微软 Logo/截图/UI 素材，也不要暗示官方合作或背书。
- [ ] 视频配乐/音效使用 CC0 或已获授权素材，或使用无配乐字幕版；不要使用动漫原声、商业歌曲。
- [ ] “离线白板 / Offline Whiteboard”作为产品名发布前可再自行做一次商标近似检索；避免使用与现有制品过于接近的图标/名称。
- [ ] 软件安装包/压缩包中不包含用户自己的白板内容、备份文件、数据目录（默认 `<exeDir>\data`）或任何数据目录配置指针（`wb-data-config.json` / `.wb-data-origin.json`）。

## 6. 一句话结论

**只要（1）保留 tldraw 水印与许可声明、（2）不打包系统字体、（3）宣发和示例内容不使用第三方动漫角色/壁纸/商业音乐/微软素材，当前软件本体不存在明显的版权或商标冲突。** 最大的许可变量是 tldraw：3.15.6 + 水印可用；升级 4.x 或去水印前需取得授权。

## 7. 宣发短片（v1.2.0）素材说明

- 短片 `release/v1.2.0/离线白板-v1.2.0-宣发短片.mp4` 由本机 explainroo 生成（1920×1080，约 50 秒，原创动态图形 + 中文旁白 + 字幕）。
- 画面中的白板、便签、墨迹、橡皮擦除示意均为本片原创绘制，**不含** CLANNAD 角色、桌面壁纸、微软 UI 截图或第三方图片素材。
- 旁白使用本机 `D:\tools\dfy-voice` 中的「大肥鱼」IndexTTS2 音色合成。该音色数据集（`YinZilu/da-fei-yu-girl-voice-zh`）标注为 **CC-BY-NC-4.0（非商业）**，且音色涉及第三方角色/声音；因此本片**仅适用于非商业发布**。如需商业宣发，请替换为有明确商用授权的配音（或使用 explainroo 自带 Kokoro 免费音色重新生成），并确认音色权利。
- 背景音乐为 explainroo 内置免版税音乐（默认 `music: true`）。

## 8. 可选下载组件：本地离线识字（默认安装包不包含）

为满足不同网络与隐私偏好，本地离线识字**不随软件绿色包默认打包**（保持安装包体积零增加）。用户在设置面板主动点击「下载本地识字组件」后，软件从固定公开源将以下组件下载到用户数据目录（`<userData>/agent/local-ocr/`）：

- **PP-OCRv4 中文文字识别模型**（`ch_PP-OCRv4_rec_infer.onnx` 与 `ppocr_keys_v1.txt`）：来自 PaddlePaddle 开源 OCR 体系（PaddleOCR），许可 **Apache-2.0**（镜像源：HuggingFace `SWHL/RapidOCR` / `pitapo/rapidocr` 经 hf-mirror 分发）。
- **ONNX Runtime Web（`onnxruntime-web@1.17.3` 与 `onnxruntime-common@1.17.3`，WASM 运行时）**：来自 Microsoft，许可 **MIT**（经 npm 镜像 registry.npmmirror.com 分发）。
- 上述组件在用户点击下载后运行于本机独立子进程（WASM 推理），识别不上传任何内容，空闲 3 分钟自动回收进程释放内存；用户可随时在面板点击「卸载释放空间」删除。
