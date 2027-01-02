# 更新记录

## v1.5.1（2027-01-02）· 热修复：数位笔侧键/笔尾橡皮键切换与画笔十字准心

- **数位笔侧键/笔尾橡皮键切换修复**：移除 `setupPenButtons` 中对笔尾/橡皮键（button 5）的自定义切 eraser 逻辑，改为完全放行给 tldraw 原生「按下切 eraser、松手恢复原工具」；此前双重处理会让 tldraw 的 `_restoreToolId` 被记成 eraser，导致松手后工具错乱（变 select/卡住/频繁失灵）。`strokeInProgress()` 改为只认实际绘制路径（`.drawing`）或笔尖按下状态，不再被侧键 pointerdown 置起的 `inputs.isPointing` 误判而延迟/吞掉手势。侧键 `buttons 32/64/96` 手势保持 1~2ms 同步切换与恢复。
- **画笔十字准心**：新增自绘 DOM 准心 `.dsh-draw-crosshair`（细 1.3px 十字、低对比、window 捕获 pointermove + rAF 跟随，仅 draw 工具且指针在 `.tl-canvas` 上显示），draw 工具下隐藏 `.tl-canvas` 原生 cursor；解决系统/浏览器在笔尖接触时隐藏原生 CSS cursor 导致落笔/抬笔准心闪隐的问题。切到其它工具自动隐藏准心并恢复原生光标。
- **回归与验证**：`tests/verify-pen-and-minimap.mjs` 新增 B3–B7（橡皮键按下/抬起恢复、侧键恢复、准心显示/落笔抬笔持续/切工具隐藏），由 19 项增至 24 项；全量回归 **18 套 356 项**通过（隔离空目录、零状态污染）。真实白板 2 副本（2405 形状）边写 rAF p95 7.1ms；侧键切换同步耗时约 1–10ms。
- **保留**：v1.5.0 的全部改动（自研墨迹引擎优化、抗噪笔锋与所见即所得、白色气泡栏页面切换器）及更早版本功能。

## v1.5.0（2027-01-02）· 手感大升级：抗噪笔锋、引擎提速与页面切换

- **自研墨迹引擎再优化**（真实白板 2 副本：2405 形状 / 1440×900）：
  - 空闲时用 requestIdleCallback 每次 2ms 分帧预热完整 Path2D 与 LOD 路径（首次给 2395 条笔迹建路径约 70ms 的集中开销被摊平）；极低缩放档（bucket ≤0.125）用缓存中心折线 LOD 描边替代完整轮廓填充（极密瓦片首次栅格化约 16.7ms→5ms，≥0.177 档不变）。
  - `getInkPaths` 缓存命中不再展开全部点；带擦除遮罩笔迹 id 集合按 store 变化惰性缓存，未命中直接跳过逐笔擦除查询；整个 `drawFrame` 共享一份瓦片预算，重瓦片只在当帧首个新构建放行（独立成帧），避免首次栅格化尖峰叠加；落笔时排序缓存 + bands 复用（仅未完成笔迹 props 变化时原地更新记录），矢量层按 id 取当前 store 记录。
  - 实测：落笔引擎绘制 p50 2.0→1.0ms、p95 2.8→1.7ms（rAF p95 7.0ms，>10ms 1/411）；缩小 0.2526→0.05 rAF max 20.8→13.9ms；高倍缩放段 >10ms 帧 12→3；中键平移引擎 p95 1.1ms；真实副本缩放录屏 182 帧无闪空/跳变。
- **数位笔笔锋与跟手重调**：真实压感笔 `thinning 0.80`、压感 ×1.4、`pressureRate 0.6`、轻压下限 `pressureFloor 0.16`、起笔收锋 0.45×笔宽、收笔收锋 2.4×笔宽；单点与极短笔画按实际压力套起收锋、尖端最小半径 0.35px——按下的小点与拖出笔画起点一致，不再“按下有黑点、一拖就缩没”，同时保留起收笔锋与轻压厚度；鼠标模拟压感不变。
- **页面切换入口**：新增左上白色气泡栏（背景/专注/FPS 那一栏）的页面切换器（当前页名 + ▾），支持切换、新建、重命名、两步确认删除；隐藏 tldraw 原生 PageMenu 去重；命令面板新增「新建页面 / 下一页 / 上一页」；多页能力保留，单页白板不受影响。
- **回归与验证**：全量 18 套 **351 项**通过（隔离空目录、零状态污染）；`verify-plugins` 更新为 59 项（工具条含页面入口 + 页面命令 + 原生 PageMenu 已隐藏）；其余套件数量不变。
- **保留**：v1.4.2 热修复（`src/inkCanvas.ts` 基于已验收的 `0391054` 渲染表现）以及 v1.4.1/v1.4.0 的全部功能与修复。


## v1.4.2（2027-01-02）· 热修复：恢复已验收的缩放渲染（回退发布前检验对 inkCanvas 的改动）
- **修复 v1.4.1 发布后的缩放回归**：缩放时整幅内容像被复制/闪动并随光标偏移、清晰化变慢/朦胧感、变清晰瞬间闪频、未渲染区域延迟补出、空白处框选仍命中。根因为发布前检验对 `src/inkCanvas.ts` 的改动；现将该文件整体恢复为 `0391054`（用户验收“差不多了”时的版本），其余 v1.4.1 改动保留。
- **撤销的检验改动**（此热修复范围外，后续逐项验证后再考虑恢复）：未完成笔迹实时包围盒参与 band 重叠（空白便签/矩形上落笔层级）、非墨迹 props/尺寸变化清理 `boundsCache`、旧擦痕纯 `dshSeq` meta 更新忽略、`pendingShapeIds` 仅视口内、带遮罩/半透明兜底过滤、换档回原档取消重建、`bandDrawn` 去掉 `hotSet.size===0` 条件、`computeBands` 版本缓存。
- **不保留的临时方案**：band 画布双缓冲预渲染（用户实测闪屏更重、空白处可框选）与滚轮缩放期冻结 band 画布（用户实测朦胧感回归、清晰变慢、变清晰闪频、未渲染延迟），均已完整回退。
- **验证**：真实白板 2 临时副本录屏连续多次高倍跨档缩放无闪空/跳变；`verify-band-zorder` 同步回退为 10 项；全量回归 18 套 **350 项**通过（隔离实例、零状态污染）。

## v1.4.1（2027-01-02）· 第七轮：整板全选拖动快速通道（7fps → ≈140fps）
- **超大选区快速拖动**：全选/框选整板内容（页面所有 draw 均选中且选中数 ≥200）拖动时，tldraw MoveTool 原先每个 pointermove 都会逐条更新 2397 个形状记录（store 校验/历史/React/GC + 引擎每帧整批重建瓦片），实测 p50 104~124ms/帧 ≈ 7~10fps。新增 `setupFastMassDrag`：拖动期间拦截指针事件、完全不让 tldraw 改写形状，只用 CSS 变量平移 band 墨迹画布 + 选中 DOM 形状（line/arrow）+ 选区叠加层；松手时 `markHistoryStoppingPoint` + 一次批量 `updateShapes` 提交全部位移（Ctrl+Z 单步还原），引擎只重建一次瓦片。实测真实白板（2397 选中形状）拖动 195 帧：p50 **7.0ms**、p90 7.4ms、p95 7.6ms（≈143fps，原 p50 104~124ms），拖动期引擎平均 0.01ms；仅松手提交帧约 110ms（一次性）。不满足条件（部分选区、小选区、命中选区手柄、SVG 模式等）仍走 tldraw 正常移动。
- **桌面端跳过跨标签 BroadcastChannel 广播**：补丁 `@tldraw/editor` `TLLocalSyncClient.mjs`，仅在无 `window.dshDesktop`（浏览器单文件版）时对 diff 执行 `BroadcastChannel.postMessage`；桌面单窗口没有接收方，而整板拖动时每帧结构化克隆 2397 个形状 diff 实测 ~615ms/3s + GC。保留 diffQueue 与 IndexedDB 持久化；仅这一项即使对部分大选区也有约 17% 拖动提速（p50 124→104ms）。
- **回归**：新增 `tests/verify-mass-drag.mjs`（16 项：拖动期间 store 不更新、band 画布/DOM 图形/选区叠加层平移、松手一次性提交 +48/+24 全部命中、像素新位置有墨旧位置干净、Ctrl+Z 单步还原、小选区仍走 tldraw 正常路径）。全量回归扩至 18 套 354 项。
- **发布前加固（检验组审计后修复）**：
  - 快速拖动：相机动画/中键平移期间不接管；含子形状容器、绑定选区外目标的箭头、锁定形状交回 tldraw；指针捕获防拖出窗口丢事件；拖动期间相机变化自动取消；`__dshFastDragging` 期间暂缓 AI 写回/孤儿笔迹维护/自动备份。中键平移只响应活动指针，失焦/页面隐藏立即取消惯性，卸载时清理 `dsh-middle-panning` 与事件；viewport 轻量补丁（`current.json`/`boards/<id>.json` 的 viewport/选中项，不重渲 PNG/SVG）失败时重试，不给旧内容刷新鲜度。
  - 墨迹引擎：未完成笔迹实时包围盒参与 band 重叠判定（空白便签/矩形上落笔不再被遮到抬笔）；非墨迹改尺寸/样式（x/y 不变）清除 boundsCache；仅视口内待建瓦片参与矢量兜底、带遮罩笔迹绝不无遮罩兜底、半透明笔迹避免重复叠加；换档重建中途缩回原档直接复用旧档瓦片；band 重绘跳过去掉 hotSet 条件恢复生效；纯 `dshSeq` 补写不再整库清瓦片；关窗/切板 flush 未落盘序号；小地图恢复尺寸 atom 订阅（容器 resize 后重绘）。
  - 背景：切板 hydration 期间暂停 `isGridMode→BG_KEY` 回写，本地快照加载完成后按全局背景重新 applyBg，全局背景不再被板内旧快照覆盖。
  - 回归新增：`verify-band-zorder` 增 4 项（共 14），`verify-board-bg` 增 2 项（共 8）；全量 18 套 354 项。

## v1.4.1（2027-01-02）· 第六轮：背景叠层修复、惯性加大与缩放低帧深度优化
- **修复重进白板后背景出现两份错位点阵**：grid/plain 模式下 `.dsh-dots` 在编辑器挂载时未被隐藏（`applyBg` 先于 `setupDots` 执行、查询不到节点，点阵层以默认 block 残留），与 tldraw 自带网格叠加成两层；手动切一次背景重新调用 `applyBg` 才恢复。现在 `setupDots` 创建时按 `loadBg()` 初始化显隐，且挂载顺序改为先 `setupDots` 后 `applyBg`；新增 `tests/verify-board-bg.mjs` 覆盖 grid/plain/dots 及切板重进后的层互斥（6 项；发布前扩至 8 项，增跨板全局背景保持）。
- **惯性加大一丢丢**：`INERTIA_GAIN` 0.16→0.24、`INERTIA_TAU` 80→95ms，快速松手约多滑 40~50px，自动停稳与滚轮/按下取消逻辑不变。
- **消除平移/缩放停稳后的百毫秒导出卡顿**：Agent 画布导出原先把相机与选择算进触发签名，每次平移/缩放/选择停稳 1.5s 后都会对整板 2400+ 形状重新 `toImage` + `getSvgString`（实测单次 95~361ms，tldraw 为所有 draw 形状生成 SVG）。现在只有内容（docVersion）变化才触发导出，相机/选择变化只延后导出；纯平移/缩放/选择不再整板重渲，内容编辑后的 AI 导出保留。
- **缩放动画期间跳过悬停命中检测**：滚轮缩放时 tldraw 状态机仍会在 tick 中触发 `getShapeAtPoint`（整板渲染列表 2400+ 形状，一次 5~10ms，正好对应约 30 个 14~18ms 慢帧）。`setupWheelZoom` 在缩放动画期间置 `__dshZooming` 并清除旧悬停，补丁 `updateHoveredShapeId` 据此与 `__dshMiddlePanning` 一起短路；收敛/打断/卸载时复位。
- **低缩放带遮罩瓦片不再同帧强制同步多张**：视口内带擦除遮罩瓦片仍无条件同步建出（防闪回）；换档预构建阶段与视口外 pad 瓦片现在可安全延后（旧画布继续显示 / 不可见区域不画），低缩放缩放时不再因多张带遮罩重瓦片同帧强制重建产生 20~35ms 尖峰。`verify-zoom-erase-mask` 扩至 12 项（新增可见视口内带遮罩瓦片强制同步 + 普通瓦片延后走矢量兜底场景）。
- **真实白板副本实测（约 2420 形状/9.3 万点）**：放大 0.305→8 共 455 帧，>10ms 帧 28→4、p95 10.7→8.2ms、p99 14.9→9.6ms、max 19.7ms；缩小 0.305→0.05 共 440 帧，>10ms 帧 24→14、>20ms 7→3、p95 10.7→8.9ms、p99 26.7→18.4ms（剩余尖峰为极低缩放单张密集瓦片首次栅格化 + 首次建路径 200~300 misses）。全量回归扩至 17 套 332 项。

## v1.4.1（2027-01-02）· 第五轮：缩放清晰化提速 + 平移每帧合并提交与短惯性
- **缩放更快变清晰**：换档触发从「停稳 140ms 或跨档比例 ≥2.01」提前为「停稳 70ms 或跨档比例 ≥1.45/≤0.689」，新档瓦片构建预算由约 3ms/帧提高到约 5ms/帧；换档重建先建**与当前视口相交的瓦片**，视口内全部就绪立刻一帧切换到清晰新档，视口外 pad 瓦片随后带预算后台补齐，不再等整圈瓦片才清晰。实测缩放放大途中桶 0.354→0.707 在 z=0.507 完成切换（旧→新）、0.707→1.414 在 z=1.056、1.414→2.5 在 z=2.073、2.5→4 在 z=3.159，缩放过程中就完成清晰化；真实白板副本放大 0.305→8（含停手后 240 帧，共 432 帧）实测 p90 8.2ms、p95 12.8ms、max 24.3ms。
- **待建瓦片矢量兜底只看视口内**：位于视口外 pad 预取带的待建瓦片不再逐帧矢量补画（不可见，纯粹浪费主线程）；视口内待建笔迹仍矢量兜底。
- **平移每帧合并提交**：`setupMiddlePan` 把一帧内多个 pointermove 的位移累加后只提交一次 `setCamera`，避免真实高频鼠标下一帧触发多次 store/React 更新造成的 low 帧与僵硬感。
- **一点惯性**：松手按 EMA 速度短暂滑行（初速度增益 0.16、时间常数 80ms、低于 0.025px/ms 停止，快速拖动只多滑约 20~30px），滚轮缩放/任意 pointerdown/失焦立即取消。
- **平移进入新区域也走分帧预算**：相机移动后 350ms 内新进入视口的瓦片按预算逐帧构建，视口内待建笔迹矢量兜底，避免一次同步建多张瓦片。真实白板副本（约 2420 形状/9.3 万点）实测：1 次/帧与 4 次/帧高频 pointermove 平移（含松手惯性 70 帧，共 330 帧）p90 8.1~8.2ms、p95 8.3~8.5ms、>10ms 帧 4~5/330，进入新区域时的大瓦片重建峰值被拆为 14~21ms 后逐帧补齐；`verify-middlepan-cursor` 扩至 19 项、`verify-zoom-erase-mask` 7 项，全量 16 套 321 项通过。

## v1.4.1（2027-01-02）· 第四轮低帧平滑（平移悬停检测/band 重绘跳过/缩放分帧重建）
- **修复缩放时被擦除部分闪回**：缩放期间待建瓦片的矢量兜底不应用擦除遮罩，会把带擦除目标绑定的笔迹完整画出，短暂露出被擦掉的部分。现在含带遮罩笔迹的瓦片无视帧预算强制同步整张构建（走带遮罩瓦片路径），只有不含遮罩笔迹的待建瓦片才可矢量兜底；新增 `verify-zoom-erase-mask.mjs` 确定性回归（强制耗尽预算，断言带遮罩目标 0 次无遮罩矢量直绘、普通待建瓦片确有矢量兜底）。全量回归扩至 16 套。
- **平移期间跳过 tldraw 悬停命中检测**：`patch-tldraw.mjs` 在 `updateHoveredShapeId.mjs` 中对中键平移标记短路；`main.tsx` 维护 `__dshMiddlePanning` 并清除旧悬停。Canvas 模式渲染列表含全部笔迹，原先每 32ms 一次 `getShapeAtPoint(renderingOnly:true)` 对大板做全板几何/遮罩求值（2434 形状、120 帧内 29 次），是平移低帧主因之一。
- **`notVisibleShapes` 非墨迹列表缓存**：按页面形状 ID Set 实例缓存非墨迹形状列表，相机变化不再每次重建 2400+ 形状数组。
- **band 画布重绘跳过**：`Tile.version` + `bandDrawn` 布局签名/瓦片版本序列，纯平移且瓦片布局未变时跳过清屏与全幅 `drawImage`（每帧原需重贴 12~20 张 768² 瓦片 ≈1.3ms 引擎耗时及大量 GPU 上传）。
- **缩放路径缓存与缩放无关**：移除 `forceSolid`/`dotAdjustment` 引起的缩放阈值 Path2D 重建，跨 0.5/0.2/笔宽阈值时不再整批重算（原先一次 400~1100 miss、单帧 20~108ms）。
- **缩放延迟换档 + 后台分帧构建**：缩放进行中保持旧档瓦片显示（浏览器随相机缩放），停稳 ≈140ms 后进入换档重建：旧画布保持不动不重绘，新档瓦片按约 3ms/帧预算后台构建，全部可见瓦片就绪后一帧切换并丢弃旧档；缩放中视口变化新增的瓦片同样预算构建，只对未建出瓦片里的笔迹做矢量兜底。
- **真实大板副本实测（2434 形状 / 2428 笔迹 / 9.3 万点）**：中键平移均值 7.56→7.03ms、p90 13.2→8.3ms、p95 14.9→8.4ms、>10ms 帧 64/345→3/305，平移期间 `getShapeAtPoint` 29→2 次；放大 0.305→8 平均 8.34→7.52ms、p95 20.1→16.8ms、最大峰值 63→32.5ms、无 >33ms 帧；缩小方向 p90/p95 与改动前基本持平（极低缩放下单张瓦片首次栅格化仍会带来偶发 20~30ms 帧）。全量 15 套回归 306 项通过。

## v1.4.1（2027-01-02）· tldraw 渲染层攻坚与高频交互优化（三轮）
- **Canvas 模式跳过笔迹 DOM 包装层（tldraw 渲染层补丁）**：用 tldraw `atom` 信号驱动，Canvas 模式下 `getUnorderedRenderingShapes(true)` 不为瓦片引擎接管的 draw 形状创建 `.tl-shape` 包装与逐形状 Reactor；扁平页走 `getCurrentPageShapes()` 直接过滤非墨迹 DOM 形状的快速路径；导出路径（false）与 SVG 模式不受影响。
- **消除 culling 全板轮询**：`notVisibleShapes` 在 Canvas 模式只算非墨迹 DOM 形状；`BackToContent` 的 Reactor 在 Canvas 模式短路（不再每次落笔/平移遍历全部形状）。修复补丁初版在 computed 中引用未初始化 Set 的 TDZ 首屏竞态（启动稳定性 4/4 验证）。
- **小地图节流**：MinimapManager 只订阅 `store.history` 单信号，120ms 节流渲染；落笔/擦除按住期间延后，松手再刷新；不再订阅全部形状记录（原先 2400 笔大板每帧约 1700+ 次 `getShape`）。
- **`computeBands` 扁平页排序优化**：`getPageShapesInBandOrder` 用 `getCurrentPageShapes()` + index 字符串排序替代逐形状 `getShape` 的 `getCurrentPageShapesSorted()`，落笔每帧再省 ~1ms。
- **中键平移与橡皮光圈修复**：中键按住统一平移（grabbing 光标 + 隐藏橡皮光圈），松开/取消后在真实光标位置恢复光圈；光圈改用 window 捕获阶段原始 clientX/clientY 定位，不再被中键平移拦截 tldraw 事件导致停在原地。新增 `verify-middlepan-cursor.mjs`（11 项）。
- **实测（2400 笔大板，隔离 144Hz 刷新环境）**：落笔平均帧间隔 19.7ms → **7.0ms**（≈143fps，rAF 已触及 144Hz 上限）；平移 **6.9–7.0ms**（≈144fps 封顶）；`getUnorderedRenderingShapes` 全程 350ms → ≈13ms。全量回归扩至 15 套（新增中键光圈 11 项）。


## v1.4.1（2027-01-02）· 引擎级高频操作与长时使用优化
- **修复墨迹与便签/图形的真实 z 序**：发现 CSS z-index 不接受小数导致 band 画布 z-index 被丢弃；在 `patch-tldraw.mjs` 增加第三项补丁把 tldraw 形状 z-index 间距 ×4，band 画布改用整数 `Math.floor((zLo+zHi)/2)` 精确插在相邻形状之间；新增像素级测试 `tests/verify-band-zorder.mjs`（初始 10 项，覆盖矩形在墨迹上/下/交错/动态移入移出；发布前扩至 14 项，增未完成笔迹层级与改尺寸缓存失效）。
- **擦痕查询索引缓存**：`applicableEraseShapesForDraw` 用 `store.history` 同步版本号缓存按目标分桶的擦痕索引 + 旧式擦痕列表，消除每条笔迹每次瓦片重绘的全页 `getCurrentPageShapes()` 扫描；笔迹局部包围盒按 props 缓存。
- **band 空间过滤与重叠合并**：只把视口附近、且与墨迹包围盒有空间重叠的非墨迹形状作为 band 边界；不与墨迹重叠的便签/文字/图片以及视口外形状不再切分会话；带 40 个空白区便签 + 300 擦痕的大板 band 数由 41 降为 1。边界信息按记录引用签名缓存，绘制中的未完成笔迹不触发重建。
- **消除首次擦除 ~300ms 尖峰**：`ensureBoardSeq` 首次初始化改为内存分配 + 每批 150 条空闲分块落盘（`requestIdleCallback`），不再一次性同步更新全板形状；实测 2400 笔大板首次局部擦除最大帧 322.9ms → 34.3~46.3ms，平均 7.8~8.2ms。
- **跟手与长时优化**：`clearTiles` 保留与缩放无关的 `boundsCache`（缩放峰值 ~217ms → ~123ms）；大量更新的批量瓦片失效区分真实渲染变化（纯 meta 更新不清瓦片）；自动备份延后到交互空闲 ≥1.2s 并在 `requestIdleCallback` 中取整板快照。
- 实测（隔离 1440×900 Chromium，3000 笔 + 300 擦痕 + 40 便签）：冷打开 ~2.0~2.4s；广角 0.12 平移 58~66 fps；中距 0.5 平移 70~84 fps；32 档滚轮缩放 64 fps；2400 笔大板落笔平均 14.5ms/帧（p95 27.5ms）；局部擦除平均 7.8ms/帧（p95 21.8ms）。全量回归扩至 14 套（含新增 band z 序 10 项）。


## v1.4.0 · 大板性能优化（修复重载双份渲染与多 band 瓦片风暴）
- **修复重载后 SVG DOM 残留双份渲染**：`useCanvasMode` 快照恢复为 `isInkCanvasActive() && isInkCanvasEnabled()`（引擎挂载后才隐藏 DOM 笔迹）；此前重载恢复的大白板每条笔迹 SVG 永久残留在 DOM 中与瓦片叠加，1000 笔实测 svgPaths 7→1008、帧耗时约翻倍。修复后 1000 笔重载帧耗时 10.9ms→8.2ms。
- **修复交错便签多 band 的瓦片风暴（4fps → 120fps+）**：band 画布改为按实际可见墨迹范围裁剪（空 band 隐藏），空白瓦片不创建 canvas；1000 笔+20 交错便签（20 band）从平均 252ms/帧（30 帧建 10748 张瓦片、GC 21.8%）降至 ~8ms/帧（建 57 张瓦片）。
- **网格/索引/缓存优化**：band 空间网格按记录引用每帧同步校验（不依赖异步 `handleDiff` 时序，修复长笔自动分段瞬间的空窗闪帧）；z-index 按需查询缓存替代每帧全页 DOM 扫描；缓存淘汰不再丢当帧可见瓦片；`MAX_TILE_BYTES` 96MB→128MB。
- 压测（1440×900 隔离）：3000 笔纯墨迹 51.8→85 fps、3000 笔+300 擦痕 58.7→75 fps、1000 笔+20 交错便签 4→126 fps；重载冷打开 3000 笔约 2.0~2.6s（含页面加载），缩放平均 12~15ms/帧。


## v1.4.0 · 便携数据目录与旧 HTML 白板便捷导入
- **默认数据目录改为软件目录便携模式**：打包版默认 `userData` / `sessionData` 重定向至 `<exeDir>/data`，IndexedDB、白板列表、自动备份与插件全部离开 C 盘、跟随软件目录；首次启动自动从旧 `%APPDATA%/离线白板` 非破坏复制旧数据（原文件完整保留），识别 `--user-data-dir` / `WB_USER_DATA_DIR` 测试隔离最高优先级不覆盖。
- **数据位置可视化与可调**：设置面板新增「数据存放位置」分区，支持更改目录（原生选文件夹对话框 + 刷盘 + 自动迁移 + `relaunch/quit` 正常重启）、恢复默认软件目录、打开数据/旧目录与回退原因提示。
- **便捷导入旧白板**：支持多选导入本软件 `.json` 备份、纯画布快照、tldraw `.tldr` 与多板合并迁移包（`scripts/import-parser.cjs`），严格串行挂载落盘、同名自动加 `（2）`、只新建不覆盖、失败自动清理残缺板；内置「一键提取迁移」辅助页（`scripts/browser-migrate-page.mjs`）直接从浏览器 IndexedDB 读取旧 HTML 版白板并保留中文板名导出单个合并 JSON。
- **修复快照载入稳定性**：快照载入与备份恢复统一改用官方 `editor.loadSnapshot`（外层 atomic 保存回填会话与相机状态），彻底解决裸 `store.loadStoreSnapshot` 清空相机记录导致的 `getZoomLevel` 崩溃与画布卸载问题。
- 新增测试 `tests/verify-import-data.mjs`（16 项）与 `tests/verify-browser-migrate.mjs`（5 项），默认回归套件扩至 13 套。

## v1.4.0 · GUI 去重、一致性整理、双主题与可选本地离线识字
- **GUI 去重**：移除「白板与备份」中重复的橡皮加速开关，橡皮属性（模式/大小/快速滑动放大）只留在橡皮工具悬浮面板；合并双套互不相通的专注模式（与 tldraw 原生 `isFocusMode` 同步，单退出按钮）；背景与原生 `isGridMode` 双向同步。
- **弹窗一致性与互斥**：白板设置、帮助、协同、插件、命令面板统一为同一套居中弹窗语言与层级；打开任一面板自动关闭其它全部面板，Esc 由单一监听统一关闭；帮助文档重写为结构化小节并同步最新功能。
- **双主题体系**：修复 tldraw 主题类/变量只在 `.tl-container` 导致自定义面板深色补丁失效的根因，`.dsh-app` 同步挂 `tl-theme__light/dark`；新增「浅色 / 深色 / 跟随系统」分段选择器（与原生偏好主题同源）。
- **本地离线识字（可选下载）**：绿色包零膨胀；设置面板新增本地离线识字组件下载/进度/卸载/启用开关与外部 OpenAI 兼容视觉接口配置；本地组件纯离线 WASM 识别中文文字（空闲 3 分钟自动释放内存），识别配置由桥实时读取。
- **代码与测试卫生**：8 个根目录临时调试脚本归档至 `tests/legacy-quarantine/`；同步更新 `verify-plugins`（58 项）并新增 `tests/verify-local-ocr.mjs`（9 项）。


## v1.4.0 · 多代理联合代码审查整改（P2P 协同 + AI 实时接口）
- P2P：邀请码换行/空格容错与中文报错；快照载入窗口暂存增量防丢开局笔迹；全链路 sessionGen 防取消后复活；UTF-8 字节 16KB 分块与重组超时/合法性保护；结束释放旧 editor 引用；快照创建失败 reject 与超时；runMaintain 不误完成在画笔迹。
- 主进程/AI：启动清理残留端点令牌；`/ai-live` UTF-8 跨包解码与 413 顺序修复；关 AI 协作主动广播收光标；AI 事件 boardId 归属防串板；live 超时收尾与 clear 先收尾；capture 串行超时与尺寸上限。
- 桥/MCP：修复客户端断开孤儿长轮询丢用户消息（断连不消费 + 未认领缓存回放 + 单飞保护）；`companion_next` 默认 25s（上限 55s）兼容 MCP 60s 超时；OCR 退出即释放挂起请求与防双发；鉴权前移到读 body 前；测试总入口默认 fail-fast 与失败恢复。


## v1.4.0 · 全面代码质量审计整改

> 状态：已随 **v1.4.0** 发布（`v1.4.0` tag / commit `3daea7b`）。

### 新增：AI 实时白板对话伙伴（在白板上直接跟 AI 聊天，AI 有光标、实时回答）
- 用户在白板上直接手写/打字给 AI 看：AI 光标（P2P 同款紫色箭头 +「AI 伙伴」名牌）常驻画布，用户停笔约 0.65 秒本地立即滑到字迹处扫视（「AI 正在看…」）；后台桥接在停笔静默 0.85 秒后回传高清笔迹 PNG 并用常驻 Windows `zh-Hans-CN` OCR（约百毫秒）识别手写，画图时走视觉模型看图，全程实测抬笔到感知完成约 **1.1~1.5 秒**。
- AI 的回答**现场生成、逐字打出**在画布上（光标紧跟刚打出的字后面移动），也可附带自由手绘圈选/箭头/简图；回答期间用户一落笔立即停笔转头看用户新写的内容；AI 回答与笔迹不进用户 `Ctrl+Z` 且自动持久化到本地。CLI 工具 `scripts/ai-companion.mjs`（`start/next/reply/state/status/stop`）供 DSH Agent 驱动对话。
- 新增 `tests/verify-ai-companion.mjs`（19 项端到端断言），纳入 `tests/run-all.mjs`。

### 新增：AI 实时共画（live_draw，AI 与用户真正同时落笔，本地验证通过）
- 新增本机 127.0.0.1 回环 HTTP 实时事件通道（随机 token 鉴权，只在「AI 协作」开关开启时开放；关闭开关或退出立即关闭端口并删除 `ai-live-endpoint.json`），渲染层新增 `src/aiLivePainter.ts` 实时播放 AI 流式笔画。
- MCP `whiteboard_canvas` 新增 `action:"live_draw"`：传入 `strokes` 数组后按小批次连续流式写点（支持 `pace_ms`、`step_ms`、`stroke_gap_ms`、`parallel` 并发多笔、`clear_first` 只清旧 AI 实时笔迹），像真人执笔一样一笔笔出现，而不是一次性凭空出现整条线。
- 与旧 `write` 队列的区别：旧 `write` 为避免打断用户落笔会等用户抬笔间隙执行；`live_draw` 在 `store.mergeRemoteChanges` 内写独立 shape id（`meta.dshAgent.source='ai-live'`），**用户正在落笔时 AI 也能同时画，互不等待**，且 AI 笔迹不进用户 `Ctrl+Z`；每笔结束自动持久化到 IndexedDB。Canvas 瓦片与 SVG 两种模式均支持。
- 验收：新增 `tests/verify-ai-live.mjs`（16 项），验证 MCP 流式画 2 条笔迹的同时用户真实鼠标并发画出自己的笔迹、AI 像素上屏、用户 `Ctrl+Z` 只撤自己的笔、SVG 模式可见、`clear_first` 不伤用户内容、AI 开关关闭即关闭本机端口并清理端点文件。

### 新增：双人异地多人协同（零服务器 P2P，本地验证通过）
- 三横杠菜单新增第 8 个自定义入口「多人协同…」面板，支持昵称修改、房主创建邀请码、朋友粘贴邀请码生成应答码、房主粘贴应答码连接；代码使用 gzip 压缩 + base64url（邀请码约 880 字符、应答码约 710 字符，微信/QQ 直接复制粘贴）。
- 使用 Chromium 原生 `RTCPeerConnection` DataChannel 可靠有序通道（分块收发支持大快照），公共 STUN（Cloudflare/Google）仅用于 NAT 打洞，白板数据点对点直连不经任何服务器。
- 开局与同步：房主当前画面作为初始快照发给朋友；朋友端**自动新建一块独立的「协同 · …」本地白板**载入快照，不覆盖朋友原有白板；之后双向按 rAF 合并增量 diff 实时同步笔迹、局部擦痕（`dsh-erase`）与便签/图形，各自 `Ctrl+Z` 只撤销自己的操作（远端 diff 通过 `store.mergeRemoteChanges` 合入不进本地撤销栈，并用 suppressCount 防回声）。
- 体验与持久化：显示对方彩色光标与昵称（可开关），光标随本机相机移动缩放；关闭面板不中断协同；房主切换离开共享板会保护性结束并保留画面；一方结束或掉线另一方自动收到结束状态并保留当前画面，远端合入内容自动持久化到本地 IndexedDB 并写一份文件备份，另支持「另存为本地白板」生成独立副本。
本条目汇总三批代码质量审计的整改（数据安全与备份 / 擦除模型正确性 / 渲染与性能 / 交互与数位笔 / Electron·MCP·AI 安全 / 工程化与测试卫生）。

### 离线自足与额外加固
- **离线内联资源（新增 `src/offlineAssetUrls.ts` 与生成器 `scripts/build-offline-assets.mjs`）**：tldraw 默认工具栏图标/嵌入图标/16 个字型字体/中文翻译原先全部走在线 CDN（`cdn.tldraw.com`），断网丢图标且预加载报 `EncodingError`，也会被 CSP 拦截。现已一次性固化为内联 `data:` URI 传入 `<Tldraw assetUrls>`（161/161 图标 + 18 嵌入图标 + 16 字体 + `zh-cn` 中文翻译），断网完整显示、界面按钮提示中文、启动 0 错误 0 警告。
- **挂载孤儿笔迹自愈**：极速切板（<50ms）可能让最后一笔在 store 中尚留 `isComplete:false` 时落盘——挂载空闲维护自动将不在落笔状态下的残留 `isComplete:false` 笔迹标为完成（`history:'ignore'`），保证正常入瓦片不游离。
- **删白板同步清理备份**：新增 `dsh:delete-board-backups` IPC，用户删除白板（已确认不可恢复）时同步删除该板的 `.json/.prev.json/.prev2.json` 备份文件，测试临时板也不再污染备份目录。

### 本地验证结果（真实 Electron + CDP 像素测试）
- `tsc --noEmit`（开启 `noUnusedLocals`、`noUnusedParameters`）**0 错误**，已固化进 `pnpm build` 前置关卡；`tldraw` 精确锁 `3.15.6`。
- `tests/run-all.mjs` 六套全部通过（合计 **162 项断言**）：
  - 双模式局部+整笔擦除 `25/25`；1250 点长笔分段不闪 + 缩放不抖 `6/6`（Canvas 1250 点切 3 段 `drops=0`、终态墨点像素 15156 与峰值一致）；数位笔钢笔模式/`pointercancel`/小地图 `19/19`；界面与插件 `48/48`；审计新回归 `48/48`；备份/三代/恢复清撤销栈/快速切板不丢末笔 `16/16`。
- 额外手工实测：**单实例锁**（第二实例 exitCode=0 退出，原实例 PID 不变）；**关窗前 <150ms 落笔立即关窗**（`CloseMainWindow` 3 秒内 0 进程退出，重开后 31 个采样点完整保留且 `isComplete:true`）；**删除临时白板后备份目录 0 残留**；测试前后 `dsh-boards-v1` 与 `v1` 形状数/ID 完全一致。
- 第三批说明（诚实边界）：擦除模型根修采用**目标绑定（`dshTargets`/`dshTf`）+ 逻辑序号 `dshSeq` + 独立 scratch 挖洞**（未采用“切分为多个 draw 形状”，因为 tldraw `getPointsFromSegments` 会首尾连接 segments，拆成多形状会导致形状数爆炸）；本地插件同步调用 DOM/Editor API，无法直接放进 Web Worker 而不破坏同步语义，改用**启动死循环看门狗 + id 冲突保护 + 重载串行队列**防止启动即卡死与互相覆盖。巨型文件已拆出 `geometry.ts`、`offlineAssetUrls.ts` 并清理全部死代码，核心逻辑收敛仍有进一步细化空间，留作后续可选优化。

### 数据安全与备份
- 自动备份升级为三代保留：`backups/<id>.json`（最新）+ `<id>.prev.json` + `<id>.prev2.json`，原子写（唯一 `.tmp` 名，避免并发 / 崩溃写坏）。
- 主进程新增**空快照保护**：原备份含非擦痕形状而新快照为 0 个内容对象时拒绝覆盖，返回 `{ ok:false, skipped:true }`，防止白板异步加载空窗把好备份清掉。
- 「白板与备份」面板新增**恢复上一代备份**（`data-testid="dsh-restore-prev-backup"`）；恢复确认弹窗写明备份保存时间与包含的对象数量；恢复前先另存当前内容保护备份，恢复后 `clearHistory()` 避免旧撤销栈污染恢复的文档。
- 切板 / 关窗前先 flush tldraw 节流持久化队列（防丢最后约 350ms 的笔迹）；切板期间立即清空 `editorRef` 并绑定 boardId，备份 / AI 导出 / AI 命令轮询都校验当前板一致，杜绝旧板内容写进新板备份或 AI 导出。
- 文档如实说明：JSON 备份包含笔迹与形状结构快照，但嵌入图片素材二进制保存在 IndexedDB，不随 JSON 备份复制；换电脑恢复时外链 / 图片素材可能需要重新插入。

### 擦除模型正确性
- 新擦痕（`dsh-erase`）带**目标绑定与逻辑序号**：`meta.dshTargets`（只擦当时手势真正擦到的 draw id）、`meta.dshTf`（目标擦除时的页面变换矩阵）、`meta.dshSeq`（单调逻辑时间序号，不受置顶 / 置底 z 序调整影响）。
- 后画的新笔迹不再被老擦痕误擦（即使穿过老擦痕区域）；移动 / 缩放 / 旋转被擦笔迹时，擦除洞按相对变换跟随笔迹，屏幕与导出 SVG / PNG 中都保持已擦区域不再出现，也不会在新位置误挖别的笔迹。
- 兼容无 `dshTargets` 的旧擦痕 / 手工裸 `dsh-erase`：按不裁剪视口的页面 z 序 + 逻辑序号判定，笔迹与擦痕平移缩放到视口外仍作用于导出与小地图，绝不因视口裁剪漏擦；瓦片逐笔遮罩用共享 scratch 单独打洞再合成，不再整张瓦片统一打洞穿透下层笔迹。
- 局部橡皮**单击（不移动直接松开）也能擦**掉圆环下的墨迹；整笔橡皮可命中**实心填充形状（geo / 便签等）内部**；完全被擦光的原 draw 在松手提交时删除并与新增擦痕同一事务，一步 `Ctrl+Z` 同时恢复原笔迹并去掉擦痕。
- 移除后台每 1.5 秒、`history:'ignore'` 强删原笔迹的 sweep；启动维护只做空闲时迁移旧 `meta.dshMasks`、清理空擦痕壳等非破坏清理，跳过正在落笔手势与 `dsh-live-preview-*` 临时预览形状，彻底消除误删正在画的笔与不可撤销删除。
- SVG 模式局部擦除实时预览使用非锁定临时 `dsh-erase` 预览形状，且不会被后台定时器删掉。

### 渲染与性能
- 双渲染模式：**Canvas 瓦片（默认，`dsh-render-mode-v1='canvas'`）与 SVG 矢量（`'svg'`）**，原生三横杠菜单项 `id="dsh-render-mode"`（标签「墨迹引擎：Canvas 瓦片（点击切到 SVG 矢量）」/「墨迹引擎：SVG 矢量（点击切到 Canvas）」）切换，无需刷新页面；两种模式下局部与整笔擦除均像素级过关。
- 瓦片引擎防闪三不变量：**逐瓦片精确烘焙校验 + 互补矢量层（exact-once）**（`vectorOnly` 只由矢量画、瓦片严格不画；`buildTile` 逐张校验 `shapeProps` 集合与 `props` 引用完全匹配才复用缓存，不依赖异步 `store.listen` 时序）、热矢量层 `hotSet` 在擦除开始时精确并入瓦片、band 画布按整数瓦片网格对齐并 1:1 直贴；1250 点长笔画自动分段全程无掉墨帧、缩放不抖。
- 窗口 `backgroundThrottling: false`，窗口被遮挡 / 副屏失焦时不被 Chromium 停掉 rAF。
- 自定义 `DshMinimap` 只画可见墨段、不画 `dsh-erase`。
- 构建期 tldraw 补丁（`scripts/patch-tldraw.mjs`）改为动态发现 `node_modules/.pnpm` 下 `tldraw@3.15.6*` 与所有 `@tldraw+utils@*`，补丁后做生效断言（`streamline: 0.28` / `targetFps = 240` 且无原版残留），失败直接 `process.exit(1)` 终止 build；保持幂等。

### 交互与数位笔
- 自定义左上工具条为 **3 个按钮**：背景（点阵 / 网格 / 素白循环）、专注模式、FPS 表；原生三横杠菜单含 **7 个自定义入口**：白板与备份…、插件管理…、命令面板…（Ctrl+K）、专注模式、切换背景、墨迹引擎切换、帮助…。
- 数位笔钢笔模式：禁止在 `pointermove`/`pointerleave` 上因 `pointerType==='mouse'` 退出 `isPenMode`，只在鼠标左键按下且无手势时退出；`pointercancel` 正常收笔不卡住；笔离板补发 mouse move 不触发 `bailToMark` 重画。
- 橡皮面板（选中橡皮时出现，`data-testid="dsh-eraser-panel"`）：局部 / 整笔两个模式按钮、4 档尺寸（`s|m|l|xl`）、快速滑动放大开关（`dsh-eraser-speed-panel-toggle`）。
- 插件运行时：`registerToolbarButton` 标 `@deprecated`（不再渲染），统一引导 `registerCommand`；本地插件有 id 冲突保护（不能覆盖内置或别的插件已注册的 id）与加载死循环看门狗（上次加载中途异常退出则下次跳过自动加载并提示手动重载）；`registerTemplate` 保留给自制插件（`plugins-examples/my-template.js`、`stamp-time.js` 继续可用，`Ctrl+Z` 一步撤销）。

### Electron / MCP / AI 安全
- 外部链接只交系统默认浏览器打开（`window.open` 全部拒绝并经 `shell.openExternal` 仅放行 http/https），页面 `will-navigate` 禁止跳转外部 URL；IPC 校验发送者为窗口主框架；单实例锁；退出即删 `app-heartbeat.json`；`index.html` 新增 CSP meta。
- MCP `whiteboard_canvas`（服务器版本 `1.3.0`）：`action:"write"` 支持可选 `boardId`（默认绑定入队时当前白板 id）；命令队列由主进程原子认领到 `processing/`，超时撤回写 `cancelled/<id>` 标记防止已认领未执行的命令晚到执行。
- **AI 写入权限边界**：`update` / `delete` 默认只允许操作带 `meta.dshAgent` 的 AI 自建形状；修改 / 删除用户手动形状必须在该 item 显式传 `allowUserShapes: true`；锁定（`isLocked`）形状任何情况 AI 都不能改 / 删。帮助提示与 `docs/AI与DSH集成.md` 已同步写明。
- `current.json` 中 `dsh-erase` 不再污染 `shapes` / `counts` / `totalBounds` / `regions`；`ink` 给出可见墨迹范围与 `erasedFraction` / `maskCount` 等字段（`units.note` 有说明）。
- AI 协作开关默认关；关闭时文案改为如实写「AI 协作已关闭（不导出画布、不执行 AI 写入指令）」，不再宣称「零后台开销」。

### 工程化与测试卫生
- 接入 `tsconfig.json` 与 `typescript`：`pnpm build` 依次执行 `scripts/patch-tldraw.mjs` → `tsc --noEmit` → `vite build` → `scripts/sync-software.mjs`，类型错误直接阻止打包；新增 `pnpm typecheck`。
- `package.json` 将 `tldraw` 精确锁定为 `3.15.6`（不用 `^`/`~`），避免内部未导出 ESM 路径随版本 / lockfile 变化。
- 新增正式测试目录 `tests/`（入口 `pnpm test` / `node tests/run-all.mjs`，支持 `--only <关键字>`）：
  - 公共 `tests/helpers/cdp.mjs`：连接调试端口（`WB_DEBUG_PORT`，默认 9223）、所有 CDP 调用带超时 reject、SIGINT/SIGTERM / 未捕获异常 / 退出时自动补发 pen + mouse `mouseReleased` 释放指针、`withTempBoard` 封装临时白板生命周期并在结束时切回原板、恢复 localStorage、删除临时板 IndexedDB、核验白板列表与运行前一致；
  - 4 个核心用例迁入 `tests/` 并改造为全程临时白板：`verify-dual-eraser.mjs`、`verify-longstroke-noflash.mjs`、`verify-pen-and-minimap.mjs`、`verify-plugins.mjs`（插件用例对用户插件目录做同名文件备份 / 恢复 / 删除并重载，避免残留示例插件）；
  - 新增 `tests/verify-audit-regressions.mjs`，覆盖 7 项审计回归（局部橡皮单击生效、后画笔迹不被老擦痕误擦、擦洞跟随笔迹移动、视口外擦痕导出 SVG 不丢失、逻辑序号不受 z 序影响、整笔橡皮命中实心填充内部、Ctrl+Z 恢复后无残留擦痕）；
  - 15 个旧 `verify-*.mjs` 以普通 mv 归档至 `tests/legacy-quarantine/`（附危险行为警告 README，不被 `npm test` 执行）；根目录不再保留 `verify-*.mjs`；
  - `scripts/png-decode.mjs` 移至 `tests/helpers/png-decode.mjs` 并在原位保留兼容重导出；4 个早期 Neutralino 时代脚本移至 `scripts/legacy-neutralino/` 归档。

## v1.4.0 · 瓦片引擎长笔闪烁/缩放抖动与数位笔钢笔模式修复（已随 v1.4.0 发布）

- **彻底根治瓦片引擎下「连画每隔几秒闪一段、松笔闪一下」与「缩放字迹抖动」**（默认引擎切回流畅的 Canvas 瓦片）：
  - **长笔分段闪烁根因**：tldraw `Drawing` 在点数超过 `maxPointsPerShape`（600 点）时，会自动把前半段标记 `isComplete: true` 并新建形状继续画；同时 tldraw 的 `store.listen` diff 回调为异步派发，当某帧 rAF 绘制先于回调执行时，前半段已变 `isComplete: true`（矢量层跳过它），但既不在 `hotSet` 也未烘进旧瓦片缓存——**该段笔迹在这一帧既不在瓦片也不在矢量层，凭空消失一帧，下一帧又恢复**。用 1250 点连续笔画在真实屏幕录像中精确复现：两次切分瞬间分别掉墨 `7358→26` 与 `14780→7389`。
  - **三重防线根治**：
    1) 新完成笔段进入**热矢量直绘队列**（容量 40 段，超出队列再交还瓦片；擦除开始时自动 flush 入瓦片保证擦除实时生效），刚写完的笔迹始终与原矢量直绘一致，不立刻切位图；
    2) 每张瓦片记录其实际包含的 `shapeIds`，`drawFrame` 以**本帧瓦片实画集合**为准做兜底：凡本帧瓦片未画的笔迹一律在矢量层补画——彻底不受 `store.listen` 异步时序影响，绝不漏一帧；
    3) 修复 `indicator` 的 Hook 顺序（`super.indicator` 先于条件 return 无条件调用，消除 Hooks 数量变化触发 React 报错的隐患）。
  - **缩放抖动根治**：band 画布改为按整数瓦片网格对齐（backing 像素尺寸与 CSS 尺寸在同一像素档位内恒定，不随缩放逐帧取整重分配）；瓦片以 `drawImage(tile.canvas, ix*TILE_PX, iy*TILE_PX)` **1:1 原图像素直贴**（不做 CPU 双线性重采样，浏览器 GPU 用与 SVG 一致的 CSS 矩阵统一缩放）。实测缩放笔迹位置残差与 SVG 完全一致（无来回跳变）。
  - `main.js` 增加 `backgroundThrottling: false`：窗口被部分遮挡或副屏切焦点时不被 Chromium 停掉 rAF。
  - 默认墨迹引擎恢复为 **Canvas 瓦片**（用户实测比 SVG 流畅），SVG 矢量仍可在原生菜单切换。
  - 验证：`verify-longstroke-noflash.mjs` **6/6**（1250 点长笔连画自动切 3 段全过程屏幕录像 **0 掉墨帧**，缩放抖动与 SVG 一致）；`verify-dual-eraser.mjs` **26/26**；`verify-pen-and-minimap.mjs` **20/20**；`verify-plugins.mjs` **46/46**。

- **默认墨迹引擎切换为「SVG 矢量」（消除松笔闪跳、缩放字迹抖动与细白网格缝）**：
  - 用户实测与合成帧测量证实：Canvas 瓦片模式在松笔切到瓦片位图瞬间墨迹像素面积一次性跳变约 +3.5%（SVG 仅逐帧 +1~2px 自然收笔）；缩放时 Canvas 因瓦片重采样+CSS 二次缩放+React/CSS transform 帧不同步，笔迹位置与线宽呈非单调来回抖动（SVG 每帧单调平滑）；768px 瓦片在非整数缩放比下相邻拼接产生极细网格白线。
  - 因此默认渲染引擎改为 tldraw 原生 SVG 矢量（新用户与当前配置均默认 `svg`），纯矢量 DOM 由浏览器直接光栅化，从架构上消除上述三类伪影；原生菜单仍保留「墨迹引擎」一键切换 Canvas 瓦片，且局部/整笔擦除在两种模式下均像素级过关（26/26）。
  - Canvas 瓦片模式同步修复拼接白线：相邻瓦片按共享整数目标像素边界绘制，消除双线性重采样的分数边界缝隙。

- **数位笔「钢笔模式」闪烁 / 写完一笔笔迹被刷新重画（根因修复）**：
  - 根因：旧 `setupPenModeRelease` 在 window 捕获阶段监听 `pointermove`，数位笔抬起/离板瞬间驱动补发的 `pointerType === 'mouse'` 移动事件会立刻把 tldraw 自动开启的 `isPenMode` 关掉；tldraw 随即不再拦截该 mouse move，`inputs.isPen` 变 false，触发 `Drawing` 的 `this.isPen && !inputs.isPen` → `bailToMark`（删掉刚写的整条笔迹）+ `startShape`（用鼠标点重起一笔）——这就是“每写完一笔闪一下、笔一离开数位板就退出钢笔模式、偶尔少一笔”的真凶。
  - 修复：只在真正的**鼠标左键按下且无进行中的手势**时退出 `isPenMode`（保留鼠标随手可切换的便利，笔离板/悬停永不误退）；新增 `setupPenGestureGuard` 锁定手势进行中 `isPen` 一致并过滤非起手 pointerId 的移动/抬起事件；补上 tldraw 原生未监听的 **`pointercancel` 正常收笔**与游离 `isComplete:false` 笔迹兜底烘焙。
  - 永久 CSS 隐藏 tldraw 的 `.tl-hit-test-blocker` 透明遮挡层（页面失焦/被遮挡时 tick 暂停会使 `cameraState` 卡在 `moving` 导致其永久盖住画布）。
  - 修复 `PartialDrawShapeUtil.component` 的 React Hooks 顺序：把 `useValue` 与 `super.component` 移到条件 `return null` 之前，避免 Canvas ↔ SVG 切换时触发 React #300 崩溃。
- **左下角小地图不再残留擦过的字或灰块**：新增自定义 `DshMinimap`（`src/dshMinimap.tsx`），替换 tldraw 原生小地图——跳过所有 `dsh-erase` 擦痕形状本身；对 draw 笔迹按「未被适用擦痕覆盖的连续线段」逐段绘制包围盒矩形；小地图内容包围盒只统计可见墨迹与视口。擦掉的线段立即在小地图消失，擦光后小地图完全干净（Canvas 与 SVG 两模式一致）。

- **Canvas / SVG 双渲染模式均可开关、两种擦除全部过关**：在原生三横杠菜单新增「墨迹引擎：Canvas 瓦片 / SVG 矢量」切换（默认 Canvas 瓦片）。局部擦除（仿真擦除）与整笔擦除在两种模式下都支持实时预览、撤销/重做、空擦无痕、全盖自动清理、新笔迹不被老擦痕误擦（SVG 模式按创建顺序过滤适用擦痕并用响应式 `useValue` 驱动遮罩刷新；SVG 预览临时形状不锁定并忽略历史清理，杜绝预览残留）。
- **左下角小地图灰区彻底清除**：「整条完全擦光」判定改为合并「作用于该笔迹的历史擦痕 + 本次轨迹」——分多次擦光一条线也会在真正看不见时删除原笔迹（`Ctrl+Z` 可恢复）；启动时自动清扫历史中已经完全不可见的原笔迹和不再碰到任何笔迹的空擦痕。
- **专注模式与切换背景按钮恢复显示**：左上角保留三个简洁按钮「∷ 背景切换（点阵/网格/素白）」「◎ 专注模式（Ctrl+Shift+F，开启高亮）」「FPS 帧率」；原生气泡菜单内同样保留全部入口。

- **空擦不再产生任何痕迹**：修复“橡皮在空白处擦，小地图左下角灰色区域不断增大”——只有真正擦到存活笔迹墨迹的连续轨迹段才生成擦除痕（按约 1/4 橡皮宽细分轨迹逐段判定，拖在空气里的段自动丢弃）；空擦手势结束时恢复临时打洞的瓦片、不创建任何形状。
- **后写的笔迹不再在缩放后消失**：修复“在老擦痕上写字，缩放后部分笔迹消失”——瓦片重建改为按形状真实创建顺序交错重放「画笔迹 / 施加擦除痕」，新写的笔迹始终画在老擦痕之后，瓦片增量叠加与全量重建结果一致。
- **命中判定改为纯欧氏距离**：绕开 tldraw `hitTestLineSegment` 线段分支用平方距离、点分支用非平方距离的量纲不一致问题，避免单击擦除误选远处笔迹。
- **项目规则**：新增 `AGENTS.md`，明确未经用户本地体验确认不得 push 或发布 GitHub Release。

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
