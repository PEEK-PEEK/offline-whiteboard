# 离线白板 · 项目铁律与维护约定（给所有维护者 / Agent）

## 发布铁律（最高优先级）
1. **未经用户本地体验并明确同意，禁止执行任何发布动作**：
   - 不得 `git push`（默认连 push 也等用户点头）；
   - 不得创建、更新、覆盖 GitHub Release / tag，也不得打 tag 或上传 Release 附件。
2. 本地迭代完成后只做：
   - `pnpm build`（包含 `patch-tldraw.mjs` → `tsc --noEmit` → `vite build` → `sync-software.mjs`，同步到 `software/离线白板/resources/app/`）；
   - 正常模式重启本地软件（无 `--remote-debugging-port`），告诉用户改了什么、让他亲手试用；
   - 用户确认满意并明确说“发布”后，再打包 zip / 生成校验和 / 推送 / 发 Release。
3. 用户反馈优先于架构执念：**内置默认模板 UI、用户侧 Markdown 整理 UI、自定义工具条按钮均已被用户否掉——不要在没有用户明确要求时加回去**。（`src/plugins/runtime.ts` 的 `registerTemplate` 只是用户自制插件可选调用的 API（命令面板「我的模板」），不是默认 UI；MCP `mode:"outline"` 是给 DSH 的只读参数，均不属于用户侧模板/整理 UI。）

## 工程化铁律
- 项目已配 `tsconfig.json` 与 `typescript`（`pnpm typecheck` / `tsc --noEmit`）。`pnpm build` 强制先过 `tsc --noEmit`，**任何构建错误都必须先修类型再打包**，不得删 `tsc` 或绕过。
- `package.json` 中 `tldraw` **精确锁定 `3.15.6`**（禁止写 `^`/`~`），因为 `inkCanvas.ts` / `eraseShape.ts` / `dshMinimap.tsx` 引用了 tldraw 内部未导出 ESM 模块（`getPath.mjs`、`freehand/*`、`MinimapManager.mjs` 等）。升级 tldraw 必须人工核对内部路径并同步修正 `scripts/patch-tldraw.mjs`（该脚本补丁后会断言生效，失败会直接让 build 失败）。
- 共享几何计算一律用 `src/geometry.ts` 的**纯欧氏线段距离函数**（不要退回 tldraw `geometry.hitTestLineSegment`——后者平方/非平方距离量纲不一致会误判）。

## 当前架构要点（审计三批整改后）
- **双渲染模式**：Canvas 瓦片（**默认**，localStorage `dsh-render-mode-v1='canvas'`）与 SVG 矢量（`'svg'`）双模式，原生三横杠菜单项 `id="dsh-render-mode"` 切换，无需刷新页面。
  - Canvas 模式：支持的 `draw` 笔迹由 `src/inkCanvas.ts` 瓦片引擎绘制（DOM 中 `PartialDrawShapeUtil.component` 返回空 Fragment）；`fill='pattern'` 等不支持样式回退 DOM。
  - SVG 模式：走 `PartialDrawShapeUtil` 原生渲染 + `<SvgMaskedDraw>` 内 `<mask>` 遮罩。**`<SvgMaskedDraw>` 只在 SVG 模式挂载**，保证 Canvas 模式下绝不做遮罩重算；组件内所有 Hook（`useCanvasMode`、`super.component`、`super.indicator`）必须在任何条件 return 之前无条件调用。
- **非破坏局部擦除模型（`dsh-erase`，`src/eraseShape.ts`）**：
  - 新擦痕带 `meta.dshTargets`（只擦本手势实际擦到的目标 draw id 列表）与 `meta.dshTf`（各目标在擦除时的页面变换矩阵）以及 `meta.dshSeq`（单调逻辑时间序号）。
    - 目标笔迹之后移动/缩放/旋转时，作用在它身上的擦痕按相对矩阵跟随；**新写的笔迹不在任何老擦痕的 `dshTargets` 里，永不被老擦痕误擦**。
    - Canvas 瓦片绘制每条笔迹时，若它有适用遮罩，在共享 scratch 画布上单独绘制 + `destination-out` 再合成回瓦片，**绝不整张瓦片统一打洞穿透下层其它笔迹**。
  - 兼容无 `dshTargets` 的旧擦痕（含测试手工创建的裸 `dsh-erase`）：按 `dshSeq`（初始化时按**不裁剪视口**的 `getCurrentPageShapesSorted()` 赋初值）比较先后——**禁用 `getCurrentPageRenderingShapesSorted` 来推擦除顺序**（它剔除视口外 culled 形状，会导致导出 PNG/SVG、小地图漏擦）。
  - 局部擦除松手提交时：先一次 `editor.run` 创建擦痕（仅保留真正命中存活墨迹的连续段）并在同一事务内删除被完全擦光的原 draw（一步 Ctrl+Z 同时恢复两者），随后 `liveEraseEnd` 局部失效瓦片重建——`liveEraseBegin` 会先把热层笔段精确并入瓦片。完全覆盖判断用**平滑中心线**（`getShapeLocalCenterline` / `getStrokePoints`），不要用未平滑的原始 `seg.points` 连线误判。
  - **后台定时器绝不删除 draw 原笔迹**：启动维护 `maintainEraseDataOnLoad` 只在空闲时按目标独立迁移旧 `meta.dshMasks`、清理空擦痕壳与旧 `meta.dshMask` 标记形状（`history:'ignore'`），跳过正在落笔手势与 `dsh-live-preview-` 临时预览形状。
  - 局部橡皮**单击（不移动松开）也能擦**；非笔迹对象局部模式整块删除、整笔模式整块删除（支持圆环落在实心填充内部命中），锁定形状不擦。
- **瓦片引擎防闪与防抖三条不变量（改 `inkCanvas.ts` 时绝不可回退）**：
  1. **逐瓦片精确烘焙校验 + 互补矢量层（exact-once）**：`drawFrame` 每次真正绘制时同步用非裁剪列表 `computeBands()` 算出 `vectorOnly`（`isComplete===false` 或 `hotSet` 成员）——矢量层只画 `vectorOnly`，瓦片严格不画它们。每张瓦片记录 `tile.shapeProps`（实际画进去的 `props` 引用），`buildTile` 命中缓存前逐张校验：当前瓦片里形状集合与 `props` 引用必须与本帧应烘焙的 `tileShapes` **完全一致**（数量相等且每个 `shapeProps.get(id) === props`），不一致立即重建该瓦片——从机制上保证同一 band 中绝不会出现「部分旧瓦片没画 A、新瓦片画了 A」而矢量层跳过 A 的空窗帧，也绝不双份叠墨，完全不依赖异步 `store.listen` 与 rAF 时序。
  2. 热矢量层 `hotSet`（`HOT_VEC_CAP=40`）里的笔段由矢量直绘，`buildTile` 跳过它们；热段出队或 `liveEraseBegin` 收回时只失效其包围盒内瓦片并立即补齐位图。
  3. band 画布按整数瓦片网格对齐（同一 bucket 内 backing 与 CSS 尺寸恒定），瓦片以 `drawImage(tile.canvas, ix*TILE_PX, iy*TILE_PX)` **1:1 原图直贴**；矢量层共用同一像素变换。
  - 非笔迹 DOM 形状（便签/文字/图形等）拖动/打字**绝不 `clearTiles()`**；band 内瓦片键含 band 锚点 `band.key`，增删非笔迹形状只改变受影响 band 的键。`shape.opacity` 是形状顶层字段（不是 `props.opacity`）。
- **数位笔与钢笔模式铁律**：禁止在 `pointermove`/`pointerleave` 上因 `pointerType==='mouse'` 退出 `isPenMode`（笔离板驱动会补发 mouse move，导致 `Drawing` `bailToMark` 删笔重画）；只能在鼠标左键 `pointerdown` 且无进行中手势时退出。`editor.dispatch` 由 `setupPenGestureGuard` 包裹保护手势中 `isPen` 与 pointerId（cleanup 只在自己仍是当前 wrapper 时通过 `delete` 删除实例 own 属性恢复原型方法）。`pointercancel` 合成抬笔必须传**真实 `e.button`** 并在 `e.buttons===0` 时清空 `inputs.buttons`，避免残留按钮号卡死备份/AI 轮询。笔侧键手势在落笔中不切换工具，推迟到收笔后应用。
- **离线资源**：tldraw 图标/字体/`zh-cn` 翻译已内联在 `src/offlineAssetUrls.ts`（由 `scripts/build-offline-assets.mjs` 生成），通过 `<Tldraw assetUrls={offlineAssetUrls}>` 传入，禁止改回在线 CDN。
- **小地图**：使用自定义 `DshMinimap`（`src/dshMinimap.tsx`）——只画可见墨段矩形、不画 `dsh-erase`，内容包围盒只按可见墨迹计算；缓存以 `editor` 为 WeakMap 键随切板 GC。
- **Electron / 数据安全 / AI**：
  - `main.js` 有单实例锁、`setWindowOpenHandler`（外部 http(s) 一律交给系统默认浏览器、拒绝新窗口）、`will-navigate` 拦截、全部 IPC `senderFrame` 主框架校验、唯一 `.tmp` 名原子写、退出时删除 `app-heartbeat.json`、关窗前触发 `window.__dshFlushBeforeQuit` 落盘 IndexedDB；`index.html` 有 CSP。
  - 切板 / 新建 / 删当前板时立即把 `editorRef.current` 置 null，并在 `handleMount` 用闭包 `mountedBoardId` 绑定 `editorBoardIdRef`；备份、AI 导出、AI 命令轮询都必须校验 `editorBoardIdRef.current === currentId`（AI 命令还校验 `cmd.boardId` 一致与 `isStillCurrent`）。切板后 `client.close` 被包装为先 flush 完 pending diff 再关库（防 `LocalIndexedDb.close` 立即 abort 事务）。
  - 自动备份有主进程**空快照保护**（原备份非空、新快照 0 内容时拒绝覆盖 `.json`）与三代保留（`.json`、`.prev.json`、`.prev2.json`）；面板支持恢复最近备份和上一代备份（`dsh-restore-prev-backup`），恢复前校验格式/boardId/对象数、先另存当前内容保护备份、恢复后 `clearHistory()`；用户删除白板会同时调 `dsh:delete-board-backups` 清理该板三代备份文件；挂载维护会把孤儿 `isComplete:false` 笔迹标完成（空闲时、`history:'ignore'`）。
  - AI 写入 `update`/`delete` 默认只能作用于带 `meta.dshAgent` 的 AI 自建形状；用户形状需调用方显式传 `allowUserShapes: true`；锁定形状 AI 一律禁动。MCP 命令入队带 `boardId`，主进程两阶段认领（`commands/` → `processing/`），撤回写 `cancelled/<id>` 标记。图片素材二进制存于 IndexedDB、不在 JSON 备份内（文档已如实说明）。
  - 插件运行时在本地插件上次加载异常退出时有启动看门狗（`autoLoadLocalPlugins`）；本地插件与内置插件跨 scope 抢占同 id 会被拒绝；`emit('shapesChange')` 不再触发 `notify()` 全局 React 重渲染。

## 多人协同（P2P）架构铁律（src/collab/）
- **纯 P2P 零服务器**：只用浏览器原生 `RTCPeerConnection` DataChannel（`ordered: true`），邀请码 `WBI1Z-` / 应答码 `WBA1Z-` 走 gzip+base64url 编码 SDP（非 trickle：等待 ICE 收集完成，上限约 5.5s 超时兜底）。禁止把白板内容上传到任何第三方服务器；STUN 仅用于获取打洞候选地址。大快照用 `sendCollabJson` 自动分块与 `createInboundReassembler` 重组。
- **开局与目标板隔离**：房主共享当前板（开局前自动写一份文件备份），加入方由 `bridge.createBoardWithSnapshot` **新建一块独立「协同 · …」板**并消费 `main.tsx` 的 `pendingCollabLoads`（`loadStoreSnapshot` + `store.put` 持久化到本地 IndexedDB + `clearHistory`），绝不把朋友原有板覆盖成房主内容。
- **同步防回声与撤销隔离**：本地发送只监听 `{ scope:'document', source:'user' }` 并在 rAF 用 `mergeLooseDiffs` 合并发送；远端合入必须在 `mergeRemoteChanges` 内 `applyDiff` 且包在 `runSuppressed` 中（防重广播），这样远端操作不进本地 `Ctrl+Z` 栈。关闭面板不结束协同；房主手动切到别的白板或卸载绑定 editor 时通过 `onActiveBoardChanged`/`onEditorUnmount` 保护性结束会话。
- **落盘一致性**：`mergeRemoteChanges` 合入的记录默认不进 `TLLocalSyncClient` 的 `source:'user'` 持久化队列，因此会话结束（`leave`/`bye`/掉线）必须调用 `persistEditorLocally(edBefore)` 在 `runSuppressed` 内用本地 `store.put` 补齐 IndexedDB 落盘并写文件备份（注意先保存 `edBefore` 再清引用，顺序不能反）。对端光标更新走独立的 `presenceListeners`（只让 `CollabPeerCursors` 做 DOM 变换），不得触发面板或 App 重渲染。

## AI 实时共画（live_draw）通道铁律（src/aiLivePainter.ts）
- 入口：MCP `whiteboard_canvas` `action:"live_draw"`（`strokes:[{points,color?,size?,scale?}]` + `pace_ms`/`step_ms`/`parallel`/`clear_first`），或直接向 `<userData>/agent/ai-live-endpoint.json` 里记录的 `127.0.0.1:<port>/ai-live` POST（带 `x-dsh-ai-token` 头）。
- **安全边界**：HTTP 服务只绑 `127.0.0.1`，只在「AI 协作」开关开启时由 `startAgentHeartbeat` 启动，关闭开关或退出时 `stopAgentHeartbeat` → `stopAiLiveServer` 关端口并删 `ai-live-endpoint.json`；所有请求必须校验随机 token。测试隔离环境调用 MCP 必须传 `--dir <该实例的 agent 目录>`。
- **并发与撤销隔离**：`aiLivePainter` 所有 begin/points/end 写入都在 `store.mergeRemoteChanges` 内（`source:'remote'`），所以 AI 流式笔迹与用户正在书写的笔并发互不干扰，且不进用户 Ctrl+Z；每笔 `end` 时仅对该条形状单独做一次本地 `history:'ignore'` 的 `store.put` 持久化到 IndexedDB。AI 实时笔迹带 `meta.dshAgent.source='ai-live'`，`clear_ai_live` / `clear_first` 只能删带该标记的笔迹，绝不能删用户手绘。

- **AI 实时白板伙伴（对话式）**：由 `scripts/ai-companion.mjs`（CLI 客户端）/ `scripts/ai-companion-daemon.mjs`（本机回环守护进程）/ `scripts/win-ocr-worker.ps1`（常驻 PowerShell 5.1 `zh-Hans-CN` OCR）协作实现。大脑由 DSH 中的主 Agent（我）担任，经 `ai-companion.mjs next` 长轮询（用户停笔 `quietMs` 默认 850ms 后渲染层回传该批笔迹的高清白底 PNG → 常驻 OCR ~100ms 识别，回路总延迟约 1.1~1.5s）拿到用户输入；用户画图/OCR 为空时大脑用视觉模型读取返回的 `imagePath`。回答经 `reply` 下发 `reply_play` 由渲染层逐字更新单个 `text` 形状（`meta.dshAgent.source='ai-live', kind='reply-text'`）并用 P2P 同款光标样式（紫色 `#7c3aed` 箭头 + 名牌）实时跟笔；用户书写时渲染层本地 650ms 自动进入 `think` 扫视态；用户 `pointerdown` 立即打断剩余回答。关闭 AI 协作或 stop 必须隐藏 AI 光标并清理守护进程与临时截图。

## 滚轮缩放与 AI 开关铁律（用户反馈修复）
- `src/main.tsx` `setupWheelZoom` 的 `resetAnim()` **必须同时重置 `lastApplied = null`**：外部相机变化（平移/快捷键/zoomToFit）打断缩放动画时会调用 `resetAnim()`，若 `lastApplied` 残留旧相机值，后续每次滚轮缩放第一帧都会被 `cam !== lastApplied` 检测误判而取消，形成永久滚轮缩放死锁（由 `tests/verify-ai-companion.mjs` 回归覆盖）。
- 「AI 协作」总开关（`localStorage['dsh-agent-enabled-v1']`）关闭时，`aiLivePainter` 必须**立即隐藏 AI 光标并停止遥测/思考定时器**，且 `startCompanion` 必须检查该开关为 `'1'` 才启动，防止残留桥守护进程每 2.5s 心跳 `companion_config {active:true}` 把光标重新点亮。`main.tsx` `toggleAgent` 通过 `window` 自定义事件 `dsh-ai-collab-changed` 广播即时通知。

- **MCP 一站式实时对话（companion_*）**：`agent/whiteboard-mcp.mjs` 的 `whiteboard_canvas` 新增 `companion_start` / `companion_next` / `companion_reply` / `companion_stop` / `companion_status` 动作，供任意 Agent（含无视觉模型的文本 Agent）通过单一 MCP 工具直接实现「跟我一起用这个画板」。桥守护进程与 OCR 脚本由 `scripts/sync-software.mjs` 同步到 `software/离线白板/resources/app/scripts/`；MCP 内按目标 `agentDir` 校验 `appEndpointFile` 归属，不跨实例误连；`companion_reply` 不传坐标时由桥根据最近用户笔迹 bounds 与实时 viewport 自动选可见位置。Skill 入口为 `agent/dsh-skill/SKILL.md`（与 DSH 数据目录 `skills/offline-whiteboard/SKILL.md` 同步维护）。

## P2P / AI 实时安全与健壮性不变量（多代理审查整改）
- **P2P 会话代次与缓冲**：`collabManager` 所有 `await` 后必须校验 `sessionGen` 与 `pc` 代次一致才继续改状态/绑定 editor（防取消后旧异步复活 editor 与心跳）。加入方 `bufferingInitialDiffs` 期间暂存房主 `diff` 到 `pendingInboundDiffs`（上限 800），快照载入绑定后按序回放，绝不丢弃开局窗口内增量。`handleSessionEnded`/`leave` 结束后必须清空 `this.editor`/`this.boundBoardId`（另存副本走 `bridge.getEditor()` 当前挂载板），`leave` 先保存 `boundBoardId` 再 `teardownInternal`。
- **P2P 分块与协议**：分块按 UTF-8 字节 ≤16KB 切分，`sendCollabJson` 返回 boolean（失败时房主不得进入 syncing）；重组器校验 `Number.isSafeInteger`、单组装 20s 超时、上限与 `dispose()`。邀请码解码先整体去空白再提取前缀段，异常统一中文提示。`createBoardWithSnapshot` 带 15s 超时与失败 `reject`。`runMaintain` 孤儿笔只处理**挂载瞬间已存在**的非 `dshAgent` 未完成笔迹，绝不把协同/AI 在画笔迹标完成。
- **主进程 ai-live 与桥**：`/ai-live` 用 Buffer 聚合解码 UTF-8，超限先回 413 再断开；启动时清理上次崩溃残留的 `ai-live-endpoint.json` 与 `app-heartbeat.json`；`stopAiLiveServer` 主动向所有窗口广播 `companion_config {active:false}`。桥 `/next-turn` 带断连守卫（`res.on('close')` 后绝不消费 `pendingShapes`）、未认领回合缓存回放（90s）与单飞保护（并发第二个返回 409 `another-next-in-flight`）；token 与 Host 校验在读取 body 之前。
- **MCP `companion_next` 超时安全**：MCP `companion_next` 默认 `timeout_ms: 25000`、上限 `55000`（兼容官方 MCP SDK 默认 60s 请求超时），`bridgeHttp` 超时 `timeoutMs + 8000`；CLI/直连守护进程仍支持更长 timeoutMs。`aiLivePainter` 写入类事件校验板归属（`mountedBoardId` + `isBoardCurrent()`），`startCompanion` 重入先清旧遥测 pending 且 `baselineReady` 后再 flush 增量；`persistShapeLocally` 包在 `collabManager.runSuppressed` 内防止半截文本触发 P2P 广播；AI 活跃 2s 内延后全量备份 tick。

## UI 去重、弹窗互斥与双主题铁律（发布前 UI 整改）
- **工具属性唯一归属**：橡皮模式 / 橡皮大小 / 快速滑动放大只出现在选中橡皮工具时的 `dsh-eraser-panel` 悬浮面板（开关 `data-testid="dsh-eraser-speed-panel-toggle"`）；**严禁**再把橡皮属性开关加进「白板与备份」等设置面板（测试已断言 `dsh-eraser-speed-toggle` 不存在）。勿加回被否掉的自定义工具条按钮、默认模板或 Markdown 整理 UI。
- **状态单源（用 tldraw `useValue` 信号同步，不用 store.listen 历史队列做 UI 状态同步）**：专注模式以 `editor.getInstanceState().isFocusMode` 与 `pluginRuntime` 双向同步（隐藏原生 `.tlui-focus-button`，只保留唯一 `dsh-focus-exit` 退出按钮）；画布背景 `bg` 与原生 `isGridMode` 同步（`grid` = `isGridMode:true + .dsh-dots 隐藏`），菜单/胶囊反映同一状态；主题 `colorScheme`（`light|dark|system`）调 `editor.user.updateUserPreferences({ colorScheme })`，与原生 `ColorSchemeMenu` 同源。
- **双主题变量作用域**：tldraw 的 `--color-*` 变量与 `tl-theme__dark` 原本只挂在画布内层 `.tl-container` 上（自定义面板挂在 `.dsh-app` 下，拿不到变量）——`.dsh-app` 根节点必须同步挂 `tl-theme__light` / `tl-theme__dark`（由 `useEditorThemeSignals` 驱动），自定义组件样式统一放 `src/ui/dsh-ui.css` 并只用 `--wb-*` 令牌，禁止写死白底或引用不存在的 `--color-text-2` / `--color-low-hover`。保留 tldraw 水印不动。
- **弹窗统一语言与互斥**：白板设置（`dsh-board-panel`）、帮助（`dsh-help`）、协同、插件、命令面板统一用 `.dsh-modal` / `.dsh-cmd-mask` 视觉体系（z-index 统一 1200 层）；打开任何面板前走 `closeAllSurfaces()` 互斥关闭其它面板；Esc 由 `main.tsx` 单一监听统一关闭当前面板（协同/插件/命令面板不得各自再挂 window Esc 抢焦点）。
- **本地离线识字（可选下载，默认零包体膨胀）**：`scripts/local-ocr-installer.mjs` 从固定白名单源（npmmirror `onnxruntime-web@1.17.3` / `onnxruntime-common@1.17.3`、hf-mirror PP-OCRv4 rec ONNX 与字典）下载约 30MB 并事务式原子安装到 `<userData>/agent/local-ocr/`；桥守护进程用 `scripts/local-ocr-worker.mjs`（纯 Node + WASM 子进程）按需识别中文文字，空闲 3 分钟自动回收释放内存。识别配置持久化在 `<userData>/agent/companion-perception.json`（`visionEnabled`/`localOcrEnabled`/`visionBaseUrl`/`visionApiKey`/`visionModel`），桥按 mtime 自动重读；`turn.text` 优先级为 `typedText`（纯文本免 OCR 直接出）> `visionText` > `localOcrText` > Windows OCR。下载/配置走主进程 `handleTrusted` IPC，URL 白名单写死主进程防 SSRF。端到端测试为 `tests/verify-local-ocr.mjs`（联网下载约 20~30s，独立运行，不入默认无网回归）。

## 测试安全铁律（务必严格遵守）
- 所有正式测试位于 `tests/`（入口 `pnpm test` / `node tests/run-all.mjs`）。**绝不修改根目录之外用户正在用的白板内容**：
  - 只在 `withTempBoard` 新建的临时白板上创建/擦除形状；删除形状一律带 `ignoreShapeLock: true`；
  - 测试结束 `finally` 里先发 `mouseReleased`（释放笔/鼠标捕获），切回原白板 id、原样恢复 `localStorage['dsh-boards-v1']` 及相关设置键、删除临时白板的 IndexedDB（`TLDRAW_DOCUMENT_v2offline-whiteboard-<boardId>`）；
  - 不要中途杀死后留下鼠标未松开（公共 `cdp.mjs` 已注册 SIGTERM/SIGINT 自动抬笔钩子），避免测试轮内随意 `location.reload()`；
  - `tests/legacy-quarantine/` 是历史归档的危险旧脚本，**不要运行**。

## 数据存放目录（便携默认）与旧白板导入铁律
- **打包版默认便携目录**：`app.isPackaged` 且未显式传 `--user-data-dir` / `WB_USER_DATA_DIR` 时，`main.js` 在 `requestSingleInstanceLock()` 和 `app.whenReady()` **之前**执行 `app.setPath('userData', '<exeDir>/data')` 与 `sessionData`。白板本体（IndexedDB）、白板列表（LocalStorage）、`backups/`、`agent/`、`plugins/` 全部落在该目录，不再默认写入 `%APPDATA%`。
- **测试隔离最高优先级**：只要命令行含 `--user-data-dir` 或环境变量 `WB_USER_DATA_DIR` 非空，便携重定向**必须跳过**，绝不覆盖隔离实例目录（`tests/verify-import-data.mjs` 断言此项）。开发未打包（`!app.isPackaged`）也不自动重定向。
- **目录引导指针与自动迁移（只复制不删除）**：自定义目录配置写 `<exeDir>/wb-data-config.json`（不可写时退到 `<ORIGINAL_USER_DATA_DIR>/wb-data-config.json`），内容 `{ customDataDir: '绝对路径或相对 exeDir 的路径' }`，`customDataDir` 为空串/`null` 表示使用默认便携目录。启动或 `dsh:change-data-location` 迁移时只复制 `IndexedDB / Local Storage / Session Storage / backups / agent / plugins / blob_storage`（过滤 `LOCK`、`Singleton*` 与 `.lock`），**绝不删除或移动旧目录原文件**；写 `.wb-data-origin.json` 标记来源供 UI 展示「打开旧目录」。重启生效必须 `app.relaunch(); app.quit()`（走 `before-quit` 与 `__dshFlushBeforeQuit` 落盘），严禁 `app.exit(0)`。目录不可写时回退原 `userData` 并在 `fallbackReason` 如实告知。
- **打包 zip 铁律**：**必须排除**软件目录下的 `data/`、`wb-data-config.json` 和任何用户生成的备份/缓存，绝不能把本机已迁入的用户数据或自定义目录指针打进 Release 包！
- **快照导入必须用官方 `editor.loadSnapshot` 而非裸 `store.loadStoreSnapshot`**：后者内部 `this.clear()` 清空整个 store（含 `instance` / `camera` / `instance_page_state` 会话记录），在非原子外层恢复时触发 `getZoomLevel`/`getSelectedShapeIds` 读取 undefined 崩溃，被 tldraw `<Crash>` 错误边界卸载 `<Tldraw>`，导致 `handleMount` 的 `pendingLoad` 以「载入后被切走」reject！`editor.loadSnapshot`（对应 `loadSnapshot` 工具函数）在外层单一 `atomic` 中恢复 document 并回填 `pluckPreservingValues` 保存的 instance/session 状态，安全无竞态。
- **批量导入旧白板**：`parseWhiteboardJsonText`（`scripts/import-parser.cjs`）统一解析本软件备份 JSON、tldraw 快照、`.tldr` 与多板迁移包 `dsh-whiteboard-multi-export-v1`；渲染层 `runImportBoards`（挂到 `window.__dshImportBoards` 供隔离测试）**严格串行 `await createBoardWithSnapshot`**，板名与现有列表查重加 `（2）`，只新建白板绝不覆盖现有板，失败板自动从列表剔除。浏览器残留数据通过「一键提取迁移」生成 `<userData>/agent/browser-migrate.html`（`scripts/browser-migrate-page.mjs`）用默认浏览器打开，导出多板合并 `.json` 再导入。

## 大板性能铁律（瓦片引擎 / 渲染时序）
- **`useCanvasMode` 快照必须同时反映「引擎已挂载」与「Canvas 启用」**：`src/partialEraser.tsx` 中必须写成 `() => isInkCanvasActive() && isInkCanvasEnabled()`（旧版曾正确使用 `isInkCanvasActive()`，被误改成只读 `isInkCanvasEnabled()`）。原因：重载恢复的白板笔迹会在 `mountInkCanvas` 之前先渲染一次 SVG DOM，快照若只看 localStorage 配置就一直是 `true`，挂载广播 `dsh-ink-canvas-change` 后 React 因快照值不变 bail out，导致几千条笔迹的 SVG DOM 永久残留在瓦片画布上重复渲染（实测 1000 笔 svgPaths 从 7 变 1008，帧耗时翻倍）。`isCanvasShapeHidden` 也必须同时检查 `mounted && isInkCanvasEnabled()`。
- **瓦片画布按 band 实际可见墨迹范围分配**（`syncBandTileCanvas`）：`drawFrame` 先遍历 band 内笔迹包围盒，仅覆盖与 `visB` 相交的瓦片网格（裁剪到视口 ±1 tile 的全局网格），**空 band 直接 `display:none` 跳过**；不得再每个 band 都分配整屏 `txCount×tyCount` 画布。背景：1000 笔 + 20 个交错便签 = 20 band，整屏网格需要 ~400 张 768² 瓦片（~940MB）远超缓存上限，会陷入每帧淘汰重建的死循环（实测从 4fps 修到 120fps+）。
- **空白瓦片不分配 canvas**：`buildTile` 在 `tileShapes.length===0` 时删除旧缓存并返回 `null`，`drawFrame` 跳过 `drawImage`；禁止为空区域创建 `<canvas>` / `getContext('2d')`。
- **空间网格缓存不可依赖异步 `handleDiff` 失效（关键时序坑）**：`ensureBandGrid` 必须每帧同步比对 `band.shapes` 中「本帧可烘焙（非 vectorOnly 且 complete）笔迹」的**记录引用序列**（TL 记录不可变，任何 props/位置/完成状态变化都是新引用）。若只在 `handleDiff` 里 `spatialDirty` 清缓存，长笔在 600 点自动分段那一帧可能先于 store 监听回调进入 `drawFrame`：旧网格不含刚完成的笔迹、`hotSet` 又还没加上它 → 既不画瓦片也不画矢量层，整帧墨迹消失（`verify-longstroke-noflash` 的 7358→26 闪帧）。网格只索引可烘焙笔迹；矢量层笔迹（`isComplete===false` 或 `hotSet`）不进网格。
- **z-index 按需查询缓存**：`drawFrame` 只对 band 的 `afterId/beforeId` 边界对象用 `lookupShapeZ` 查询并缓存 DOM `style.zIndex`（`zCache`），在 shape 增删或 `index` 变化时 `zDirty=true` 清空；**禁止**每帧 `host.querySelectorAll('[data-shape-id]')` 扫描全页几千节点（旧实现每帧对 4000 个 DOM 节点做 getAttribute/parseFloat 造成大量 GC）。
- **缓存淘汰不得丢当帧可见瓦片**：`evictIfNeeded` 只淘汰 `visibleKeys` 之外的旧瓦片；可见瓦片本身超过 `MAX_TILE_BYTES`（现 128MB）时宁可短暂保留也绝不在帧内清掉刚画好的可见瓦片再重建（那会 4fps 死循环）。
- **验证口径**：大板压测必须覆盖「纯墨迹 / 带擦痕 / 交错便签多 band」三类场景，且必须用**重载后的页面**检测 `.tl-shape svg path` 数量（Canvas 模式下不得残存笔迹 SVG DOM）。性能基线（隔离 1440×900，3000 笔 + 20 便签 / 1000 笔场景）：重载后 1000 笔 ≥100fps、3000 笔纯墨迹 ≥70fps、3000 笔+300 擦痕 ≥70fps、交错便签多 band ≥100fps（128MB 缓存，瓦片数按需裁剪）。任何改动后必须跑 `verify-longstroke-noflash`（分段无闪帧）与 `verify-dual-eraser` / `verify-audit-regressions`（像素正确性）。

## 引擎级高频操作与长时使用铁律（二轮性能优化）
- **墨迹与形状的 z-index 必须为整数（关键正确性）**：CSS `z-index` 只接受整数。tldraw 原本给相邻形状分配连续整数（8000、8001…），band 画布取中点 `8000.5` 会被浏览器丢弃导致 z-index 为空、墨迹与便签/图形层级错乱。现由 `scripts/patch-tldraw.mjs` 第三项补丁把 `@tldraw/editor` `Editor.mjs` 的 `getUnorderedRenderingShapes` 中 `index/backgroundIndex` 统一 **×4**（`index: nextIndex * 4` / `backgroundIndex: nextBackgroundIndex * 4`），留出整数空档；`inkCanvas.ts` 的 `minZ/maxZ` 兜底各让 4，band 画布 z 用 `Math.floor((zLo + zHi) / 2)`。`tests/verify-band-zorder.mjs`（像素级：矩形在墨迹上/下/交错/动态移入移出）为回归保护；改动 z-index 或补丁脚本后必须跑它。禁止把 band 画布 z 改回小数/未取整。
- **擦痕查询必须走索引缓存**：`applicableEraseShapesForDraw` 禁止每次 `editor.getCurrentPageShapes()` 全页扫描；必须用 `getEraseLookupIndex(editor)`（以 tldraw `store.history` 的同步版本号做缓存键，`byTarget` 按 drawId 分桶 + `legacy` 旧擦痕列表）。`eraseMasksForDrawShape` 的局部包围盒走 `getDrawLocalBounds`（按 props WeakMap 缓存），不可每次遍历笔迹点集。`store.history` 在相机等会话更新时也会自增，重建 O(N) 一次可接受，但不得退化为每条绘制笔迹 × 每张瓦片各扫一次全页。
- **band 边界只保留「视口附近且与墨迹空间重叠」的非墨迹形状**：`rebuildBandBoundaryInfo` 把可瓦片绘制的 draw 包围盒（外扩 PAD=8）建粗网格，对每个非墨迹 DOM 形状判断是否与任意墨迹重叠；`computeBands(vpB)` 仅在 `overlap === true && 形状包围盒与视口(±64px)相交` 时才把它作为 band 切割边界，否则直接忽略（与墨迹不重叠的便签/文字/图片视觉上不受墨迹层影响，合并后 z 顺序结果不变）。便签被拖入/拖出墨迹覆盖区时记录会变化，下一帧重新切分；`verify-band-zorder.mjs` 覆盖动态移入/移出。该过滤把「40 个空白区便签拆成 41 个 band」降为 1 个 band。**不可**把「重叠判断」改成只看卡片类型或无条件合并；若与墨迹重叠必须保留边界。
- **band 边界信息缓存按记录引用签名**（`bandInfoRefs` / `bandInfoRefsMatch`）：只有非墨迹形状或已完成的墨迹形状记录发生变化才重建 `bandNonInkInfo`/墨迹网格；正在书写中的 `isComplete===false` 笔迹不进入签名，避免每笔 pointermove 都重建整板空间信息拖慢跟手。笔迹完成后进入签名 → 自动重建并参与遮挡检查。
- **`clearTiles()` 不得清 `boundsCache`**：`boundsCache` 是页面坐标几何（与 scale bucket / 深色 / resize 无关）；切换缩放档位时清掉它会让几千笔大板重算全部 shape 包围盒（实测缩放峰值 ~200ms）。只在 `drawFrame` 异常 catch 等真正可疑场景清 `boundsCache`。
- **大量更新的批量失效必须区分是否真有渲染变化**：`handleDiff` 中 `updated` 条目 >128 时进入 massUpdate 模式，跳过逐形状 `getShapePageBounds` 与逐形状遍历瓦片，但要通过 `massDirty` 标记判断本轮是否真的包含几何/完成状态/擦痕变化；**纯 meta 更新（例如 ensureBoardSeq 分块补写 `dshSeq`）绝不能触发 `dropAllTilesOnly()`**，否则空闲分块落盘会反复清空瓦片造成抖动。有真实变化时才 `dropAllTilesOnly()` 整批重建。
- **首次擦除不得同步落盘全板 `dshSeq`**：`ensureBoardSeq` 初始化只做 O(N) 内存分配（`st.map`），把 `meta.dshSeq` 持久化拆成每批 150 条、通过 `requestIdleCallback`（不支持则 `setTimeout(60)`）分块 `editor.run(() => editor.store.put(updates), {history:'ignore', ignoreShapeLock:true})`；禁止一次性 `editor.run` 更新几千个形状（实测 2400 笔大板首次局部擦除会因此出现 ~300ms 尖峰，分块后最大帧降到 ~34-46ms）。
- **自动备份不得抢占高频交互**：渲染层自动备份在 `lastDocChangeAtRef` 距今 <1200ms 时跳过本轮（交互活跃期不克隆整板），`getStoreSnapshot()` 放到 `requestIdleCallback`（timeout 2000）里执行；仍然遵循原来的空快照保护、AI 活跃期延迟与 `writing` 单飞守卫。
- **验证口径（引擎轮）**：任何渲染引擎改动后必须跑 `verify-dual-eraser`、`verify-longstroke-noflash`（连续两次更稳）、`verify-audit-regressions`、`verify-band-zorder` 与全量 `tests/run-all.mjs`（现 16 套）。性能基准应至少覆盖：2400~3000 笔大板上的落笔平均/95 分位帧耗时、局部擦除（含首次擦除）帧耗时、广角/中距平移、跨档位缩放、以及备份快照耗时；避免只看「单次操作平均」而漏掉首次擦除/跨档位尖峰。

## tldraw 渲染层攻坚铁律（Canvas 模式跳过笔迹 DOM 包装）
- **Canvas 模式下笔迹不渲染 `.tl-shape` DOM 包装层**：`src/inkCanvas.ts` 用 tldraw `atom` 暴露 `globalThis.__dshCanvasModeAtom`（= `mounted && isInkCanvasEnabled()`，在 `mountInkCanvas`、cleanup、`setRenderMode` 时同步）与 `__dshIsCanvasInkShape(shape)`。`patch-tldraw.mjs` 在 `Editor.mjs` 的 `getUnorderedRenderingShapes(useEditorState)` 中：只有 `useEditorState === true`（DOM 渲染）且 atom=true 时，跳过 `__dshIsCanvasInkShape` 形状（不创建 Shape 包装层、不触发它们的逐形状 Reactor/culling）；`useEditorState === false`（`getSvgJsx` 导出）保持原逻辑，SVG 模式 atom=false 立即恢复笔迹 DOM。该过滤是幂等的（依据 `dshCanvasMode` 标记）。
- **扁平页 DOM 渲染快速路径**：同一函数内当 `dshCanvasMode` 且页面所有形状 `parentId === currentPageId`（无 Frame/Group 嵌套）时，直接遍历 `getCurrentPageShapes()`、过滤非墨迹形状、只对非墨迹形状 `sortByIndex` 生成渲染项（保持 index/backgroundIndex ×4 语义、opacity、erasing 0.32）；有嵌套时回退原递归逻辑。禁止在此路径再调用 `getCurrentPageShapesSorted()`（会逐形状 `getShape` + 构造全量数组）。
- **可见性 culling 与 BackToContent 短路**：`notVisibleShapes.mjs` 在 atom=true 时只对非墨迹 DOM 形状做可见性计算（大板纯墨迹时直接空 Set）；因此 Canvas 模式下 tldraw 的 `getCurrentPageRenderingShapesSorted()` 会包含全部墨迹（不按视口裁剪），视口裁剪由 Canvas 瓦片引擎负责，DOM 渲染列表（`getRenderingShapes()` / `getUnorderedRenderingShapes(true)`）中不含墨迹。`verify-audit-regressions` 第 4 组按渲染模式校验该语义（Canvas：墨迹不进 DOM 列表 + 擦痕仍被裁剪；SVG：二者均被裁剪）。`BackToContent.mjs` 的快速 Reactor 在 atom=true 时立即返回 false 并不订阅形状/camera（避免每次落笔/平移 O(N) 遍历；Canvas 模式下「回到内容」辅助菜单不显示，SVG 模式恢复）。**教训**：向 computed 注入分支时不能在其依赖的 `const xxx = new Set()` 声明之前引用它（曾因 `dshCanvasActive` 分支引用尚未初始化的 `notVisibleShapes2` 触发 TDZ「Cannot access 's' before initialization」，表现为 ~50% 概率首屏崩溃）；用注入块内部的独立局部变量（`const dshNotVisible = new Set()`）并做真实启动 4/4 检查。
- **测试运行器恢复基线**：`tests/run-all.mjs` 的 `recoverAfterFailure` 中 `before.boards` 已是 localStorage 原始字符串，写回时只能 `JSON.stringify` 一次（曾二次编码成字符串导致失败后「污染报警」与临时板列表损坏）。
- **小地图 80~120ms 节流 + 落笔期间延后**：`patch-tldraw.mjs` 修改 tldraw `MinimapManager.mjs` 的 `react("minimap render", this.render)`：只订阅 `this.editor.store.history.get()` 单信号，变化后 120ms 定时渲染（定时器内非响应式上下文，不订阅全部形状记录）；若 `this.editor.inputs.isPointing` 为真（正落笔/擦除）则每 150ms 再延后，松手后刷新一次。禁止把 MinimapManager 的响应式 effect 直接 dispose 再自行管理生命周期（曾导致首屏 React 崩溃）。小地图像素测试（`verify-pen-and-minimap`）等待 ≥400ms，兼容 120ms 节流。
- **`computeBands` 禁止每帧调用 `getCurrentPageShapesSorted()`**：`getPageShapesInBandOrder()` 对扁平页用 `getCurrentPageShapes()` + 按 `index` 字符串排序（等价 tldraw `sortByIndex`），仅含 Frame/Group 时回退。避免 2400 笔大板每帧 2400 次 `getShape`（实测落笔时占 ~1.1ms/帧）。
- **中键平移与橡皮光圈的单一交互语义**：中键按下（任意工具，含橡皮）统一进入画布平移：`body.dsh-middle-panning`（全局 grabbing 光标）+ 广播 `dsh-middle-pan-state(boolean)`；平移期间橡皮光圈隐藏；松开/取消/失焦时移除类与广播 false，光圈立即在**真实光标位置**恢复。`setupEraserCursor` 用 window 捕获阶段的 `pointermove/pointerup` 原始 `clientX/clientY`（position:fixed 光圈）定位，禁止再用 tldraw `editor.inputs.currentScreenPoint`（中键平移会在捕获阶段 stopImmediatePropagation，tldraw 输入点不会更新，光圈会停在原地）。回归测试 `tests/verify-middlepan-cursor.mjs`（11 项）。
- **平移期跳过悬停命中检测**：`patch-tldraw.mjs` 在 tldraw `tools/selection-logic/updateHoveredShapeId.mjs` 的 `_updateHoveredShapeId` 开头检查 `globalThis.__dshMiddlePanning === true` 立即返回（有悬停时清空）；`main.tsx` 的 `setupMiddlePan` 在 startPan/endPan/cleanup 维护该标记并清除旧悬停。原因：Canvas 模式渲染列表含全部笔迹，中键拖动时 tldraw 仍会收到 pointermove，32ms 节流的 `getShapeAtPoint(renderingOnly:true)` 每次对全板几何/遮罩求值（2434 形状实测 120 帧触发 29 次），是平移低帧主因之一。
- **`notVisibleShapes` 非墨迹列表缓存**：Canvas 分支按 `editor.getCurrentPageShapeIds()` 的 Set 实例（相机变化时同一实例、增删形状时换新实例）在 `globalThis.__dshNotVisibleNonInk` WeakMap 缓存非墨迹形状列表，避免每次相机变化重建 2400+ 形状数组；缓存陈旧只可能影响极少数切换 fill 类型的 draw 是否被 DOM culling（行为仍正确）。
- **band 画布重绘跳过**：`inkCanvas.ts` 给每个 `Tile` 递增 `version`；`drawFrame` 用 `bandDrawn` 记录每个 band 上次绘制的布局签名（`bi|bandKey|bucket|dark|网格范围|zIndex`）+ 瓦片版本序列。无矢量/擦除/热层且签名与版本序列均未变时直接跳过 `syncBandTileCanvas`/`clearRect`/全幅 `drawImage` 与矢量遍历（复用上次 drawn/culled 统计）。纯平移在瓦片布局不变期间引擎耗时接近 0（此前每帧重贴 12 张 768² 瓦片 ≈1.3ms + 大量 GPU 上传）。
- **缩放路径缓存与缩放无关**：`getInkPaths` 的 `zoomKey` 不再包含 `forceSolid`/`dotAdjustment`（恒为 `false`/`0.1`），路径只随 dark/完成态/笔宽缓存；彻底消除跨 0.5、0.2、1.5/sw 阈值时整批重建 Path2D（实测一次 400~1100 个 miss、单帧 20~108ms）。代价：低缩放也绘制完整自由笔迹路径（无简化实线变体），栅格瓦片仍在换档时重建。
- **缩放延迟换档 + 后台分帧构建**：`drawFrame` 检测 `wantBucket !== bucket` 时：缩放变化 140ms 内保持旧档位继续绘制（由浏览器相机变换缩放显示旧栅格）；停稳 140ms（或比例 ≥2.01 / ≤0.499 的极端缩放）才开始换档——保留旧档瓦片与旧画布显示不动（重建期间不碰画布，零清屏/零兜底重绘），设 `rebuildPending`，随后每帧用约 3ms 预算分帧构建新档瓦片；全部可见瓦片就绪后一帧丢弃旧档瓦片并切到正常绘制。`bucketCheckTimer` 负责相机停稳后触发换档检查，`dispose`/`clearTiles` 清理。缩放进行中视口变化让新瓦片进入时，预算构建 + 只对待建瓦片覆盖的笔迹做矢量兜底（`pendingShapeIds`），绝不整 band 矢量重绘。
- **带擦除遮罩的笔迹绝不可走无遮罩矢量兜底**：`drawShapeVectorOnBand` 只绘制纯墨迹路径，不应用 `destination-out` 擦除遮罩；它只能用于未完成/热层笔迹以及「不含任何带遮罩笔迹」的待建瓦片兜底。`buildTile` 在帧预算耗尽时用 `tileHasMaskedShape` 检查（缩放帧由 `collectMaskedIds()` 从 `dsh-erase.meta.dshTargets` + 遗留 `meta.dshMasks` 收集；含无目标旧式擦痕时回退逐笔 `eraseMasksForDrawShape`），含遮罩笔迹的瓦片必须强制同步整张建出。回归测试 `tests/verify-zoom-erase-mask.mjs`（用测试钩子 `window.__dshTileBudgetMs = -1` 强制耗尽预算，断言 maskedVec=0 且 vecTotal>0）。曾因 pending 矢量兜底画出未遮罩的目标笔迹，导致用户真实白板来回缩放时被擦掉的部分周期性闪回。
- **验证口径（渲染层轮）**：任何 tldraw 内部补丁改动后必须：`node scripts/patch-tldraw.mjs` 全部断言通过（幂等）、`pnpm build`、真实隔离实例启动 4/4 稳定（排除首屏 TDZ/竞态）、全量 `tests/run-all.mjs`（现 16 套）。性能基准至少验证 2400~3000 笔大板落笔/平移/缩放帧耗时与 `getShape`/`getRenderingShapes`/`getCulledShapes` 方法级计时（落笔目标 ≤ 144Hz 帧预算 6.9ms 或接近）。真实大板（2434 形状/9.3 万点）副本实测：平移 p90 13.2→8.4ms、p95 14.9→8.7ms、>10ms 帧 64/345→3/305；放大 0.305→8 峰值 63→32.5ms、p95 20.1→16.8ms；缩小方向与改动前基本持平（低缩放单瓦片首次栅格化仍偏重）。
