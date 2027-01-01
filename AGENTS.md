# 离线白板 · 项目铁律与维护约定（给所有维护者 / Agent）

## 发布铁律（最高优先级）
1. **未经用户本地体验并明确同意，禁止执行任何发布动作**：
   - 不得 `git push`（或只推送代码不得发 Release 也须先问；默认连 push 也等用户点头）；
   - 不得创建、更新、覆盖 GitHub Release / tag，也不得上传 Release 附件；
   - 不得打 tag。
2. 本地迭代完成后，只做：
   - `pnpm build`（同步到 `software/离线白板/resources/app/`）；
   - 正常重启本地软件（无调试端口），告诉用户改了什么、让他亲手试用；
   - 用户确认满意并明确说“发布”后，再打包 zip / 生成校验和 / 推送 / 发 Release。
3. 用户反馈优先于架构执念：模板、Markdown 整理、工具条按钮曾被用户否掉——不要在没有用户明确要求时加回去。

## 当前架构要点（v1.3.1+）
- 手绘 `draw` 笔迹统一由 `src/inkCanvas.ts` 的 Canvas 瓦片引擎渲染（不再逐条走 DOM/SVG）；只有特殊填充（如 pattern）回退 DOM。
- 局部擦除（非破坏）用**页面级擦除痕形状**（`dsh-erase`，`src/eraseShape.ts`）：
  - **空擦不生成擦除痕**（只保留真正擦到墨迹的连续段），避免小地图灰区增大和留下隐形擦痕。
  - 擦除痕属于纸张位置（`dsh-erase` 不参与形状选中框，不画 indicator）。
- 瓦片重建（`buildTile`）必须按 tldraw 形状渲染顺序（`orderMap`）交错重放「画笔迹 / 施加擦除痕」，**不能先画全部笔迹再统一擦除**——否则后写在新擦痕上的笔迹在缩放重建后会消失。
- **瓦片绘制绝不依赖异步 store.listen 时序决定「画不画某条笔迹」**：tldraw `store.listen` diff 晚于 rAF 绘制时，若形状刚变 `isComplete:true` 而瓦片缓存又旧，会掉一帧。必须以本帧瓦片实际绘制的 `tile.shapeIds` 为准补画矢量（`hotSet` 热层直绘只是防抖体验优化）。`buildTile` 必须跳过 `hotSet` 成员。`indicator` 也必须先无条件调 `super.indicator`（含 useValue Hook）再做条件 return。
- **数位笔与钢笔模式铁律**：禁止在 `pointermove`/`pointerleave` 上因 `pointerType==='mouse'` 退出 `isPenMode`（笔离板驱动会补发 mouse move，进而触发 tldraw `Drawing` 的 `bailToMark` 删笔重画）；只能在鼠标左键 `pointerdown` 且无进行中手势时退出。`editor.dispatch` 已被 `setupPenGestureGuard` 包裹保护手势中 `isPen` 一致性与 pointerId，勿绕过。小地图用自定义 `DshMinimap`（只画可见墨段矩形、不画擦痕）。组件内所有 Hook 必须在条件 return 之前调用。
- 渲染模式支持 **Canvas 瓦片（默认）与 SVG 矢量**双模式（`dsh-render-mode-v1`，原生菜单可切）：**局部擦除和整笔擦除在两种模式下都必须过关**（运行 `node verify-dual-eraser.mjs` 做真实屏幕像素验证）。
- 完全不可见的原 draw 笔迹要删除（合并历史擦痕 + 本次轨迹判断），否则小地图按原包围盒画灰块；SVG 临时预览形状**不要设 isLocked: true**（否则 updateShape/deleteShapes 会跳过锁定形状）。
- 测试脚本只在**临时新建白板**或空白区测试，结束后删除临时白板及其 IndexedDB（库名 `TLDRAW_DOCUMENT_v2offline-whiteboard-<boardId>`）并核对用户白板形状数不变。
