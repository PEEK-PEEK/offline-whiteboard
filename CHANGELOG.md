# 更新记录

## v1.2.0（2026-01-01）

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

### 验证
- `verify-eraser.mjs`：32/32（实时遮罩、原数据不变、SVG/PNG 导出遮罩像素验证、撤销/重做、二次擦除、非笔迹整块擦除+撤销、用户内容指纹不变、清理还原）。
- `verify-agent-toggle.mjs`：9/9。
- `bench-mask.mjs`：遮罩渲染开销基准（需软件带 `--remote-debugging-port=9223` 启动）。
