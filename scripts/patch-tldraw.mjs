// 构建前补丁（pnpm build 前置步骤：patch-tldraw → tsc --noEmit → vite build → sync-software）
//
// 0) 笔锋与跟手（2027-01-02 平衡版）：真实压感笔 thinning 0.80、压感×1.4、压力响应率 0.6、
//    压力下限 pressureFloor 0.16（轻压不缩成发丝）、起笔 taper strokeWidth×0.45、收笔 taper strokeWidth×2.4；
//    移除 tldraw「短笔画不套 taper、压力强制抬到 0.5」的提前返回分支，单点/极短笔画也按实际压力套起收锋，
//    并设最小尖端半径 0.35px：按笔小点 = 拖出笔画起点（WYSIWYG 不闪），起笔/收笔笔锋同时保留。
//    鼠标模拟压感路径不变。注：pressureRate 曾试 2.5，噪声下会鼓成球/糖葫芦，故 0.6。
// 1) 笔迹滞后：降低 tldraw 自由笔迹的 streamline 参数（笔尖滞后元凶）
//    原始: realPressureSettings streamline 0.62 / simulatePressure 0.64-0.74 / highlight 0.5
//    调低后: 笔尖更跟手（渲染端点滞后减小），曲线仍由 perfect-freehand 平滑
// 2) 笔迹刷新率：tldraw 内部把 tick 节流到 60fps 预算（14ms），高刷屏上每 2-3 帧才刷一次。
//    把 targetFps 提到 240，让每次 rAF 都能刷新。
//
// 鲁棒性（审计整改）：
//   - 不再硬编码 pnpm 的 hash 目录名：用 readdirSync('node_modules/.pnpm') 查找
//     `tldraw@3.15.6*` 与所有 `@tldraw+utils@*`，同时保留 node_modules 直接路径作为候选，按 realpath 去重。
//   - 补丁后逐文件做【生效断言】：任何文件仍是原版数值/未替换成目标值，就打印醒目错误并
//     process.exit(1)，让 build 失败（绝不静默打出未打补丁的包）。
//   - 幂等：已打过补丁的文件替换不到原值，但断言仍会通过；重复执行安全。
//   - 找不到候选文件同样视为失败（依赖未安装或 tldraw 版本变化；此时 `pnpm build` 应停下而不是产出未补丁包）。
import { readFileSync, writeFileSync, existsSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

const PNPM_DIR = 'node_modules/.pnpm'
const TLDRAW_VERSION_PREFIX = 'tldraw@3.15.6'
const GET_PATH_REL = 'dist-esm/lib/shapes/draw/getPath.mjs'
const THROTTLE_REL = 'dist-esm/lib/throttle.mjs'
const EDITOR_REL = 'dist-esm/lib/editor/Editor.mjs'
const SVG_INK_REL = 'dist-esm/lib/shapes/shared/freehand/svgInk.mjs'
const STROKE_RADII_REL = 'dist-esm/lib/shapes/shared/freehand/setStrokePointRadii.mjs'
const GET_STROKE_POINTS_REL = 'dist-esm/lib/shapes/shared/freehand/getStrokePoints.mjs'
const problems = []

function fail(msg) {
  problems.push(msg)
}

function logErr(line) {
  // 醒目错误横幅（build 日志里一眼可见）
  console.error('\n' + '='.repeat(72))
  console.error(line)
  console.error('='.repeat(72) + '\n')
}

function readPnpmEntries() {
  try {
    return readdirSync(PNPM_DIR)
  } catch (err) {
    console.warn(`[patch-tldraw] 无法读取 ${PNPM_DIR}: ${err?.message || err}`)
    return []
  }
}

/** 只保留存在且 realpath 不重复的候选（保留原候选路径用于日志） */
function dedupeExisting(paths) {
  const seen = new Set()
  const out = []
  for (const p of paths) {
    if (!existsSync(p)) continue
    let key = p
    try { key = realpathSync(p) } catch {}
    if (seen.has(key)) continue
    seen.add(key)
    out.push(p)
  }
  return out
}

/* ---------------- 1) getPath.mjs：降低 streamline ---------------- */
function findGetPathCandidates() {
  const paths = ['node_modules/tldraw/' + GET_PATH_REL]
  for (const d of readPnpmEntries()) {
    if (d.startsWith(TLDRAW_VERSION_PREFIX)) paths.push(join(PNPM_DIR, d, 'node_modules/tldraw', GET_PATH_REL))
  }
  return dedupeExisting(paths)
}

const REAL_PRESSURE_BLOCK = `const realPressureSettings = (strokeWidth) => {
  return {
    size: 1 + strokeWidth * 1.2,
    thinning: 0.8,
    streamline: 0.28,
    smoothing: 0.62,
    simulatePressure: false,
    easing: PEN_EASING,
    pressureScale: 1.4,
    pressureRate: 0.6,
    pressureFloor: 0.16,
    start: { taper: strokeWidth * 0.45 },
    end: { taper: strokeWidth * 2.4 }
  };
};`

function patchGetPath(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  // 真实压感路径(笔): 0.62 → 0.28
  src = src.replace(/streamline: 0\.62,/g, 'streamline: 0.28,')
  // 模拟压感路径(鼠标 / 无压感笔)与 solid: 0.64~0.74 → 0.28~0.38
  src = src.replace(
    /streamline: modulate\(strokeWidth, \[9, 16\], \[0\.64, 0\.74\], true\),/g,
    'streamline: modulate(strokeWidth, [9, 16], [0.28, 0.38], true),',
  )
  // 荧光笔 highlight: 0.5 → 0.3
  src = src.replace(/streamline: 0\.5,/g, 'streamline: 0.3,')
  // 真实压感笔：增强提按对比与起收笔收锋（taper 随笔宽缩放；现有数据无需迁移，仅渲染参数变化）
  src = src.replace(/const realPressureSettings = \(strokeWidth\) => \{[\s\S]*?\n\};/, REAL_PRESSURE_BLOCK)
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyGetPath(file, src) {
  if (!src.includes('streamline: 0.28,')) {
    fail(`${file}: 补丁后未找到目标值 "streamline: 0.28,"（tldraw 源码结构可能已变化）`)
  }
  // 明确的原版残留
  if (/streamline:\s*0\.62\b/.test(src)) fail(`${file}: 仍存在未替换的原版 streamline: 0.62`)
  if (/streamline:\s*0\.64\b/.test(src) || /\[0\.64,\s*0\.74\]/.test(src)) fail(`${file}: 仍存在未替换的原版模拟压感区间 [0.64, 0.74]`)
  if (/streamline:\s*0\.5\s*,/.test(src)) fail(`${file}: 仍存在未替换的原版 highlight streamline: 0.5`)
  // 通用兜底：getPath.mjs 里任何 streamline 数值都不应大于 0.4（补丁后的合法值：0.28 / 0.3 / [0.28,0.38]）
  let scanned = 0
  for (const m of src.matchAll(/streamline:\s*[^\n]+/g)) {
    scanned++
    for (const n of m[0].matchAll(/0\.\d+/g)) {
      if (Number(n[0]) > 0.4) fail(`${file}: streamline 数值仍偏大（${n[0]} > 0.4）: ${m[0].trim().slice(0, 120)}`)
    }
  }
  if (scanned === 0) fail(`${file}: 未扫描到任何 streamline 设置，源码结构可能已变化`)
  // 笔锋参数（真实压感笔路径）
  if (!src.includes('pressureScale: 1.4,')) fail(`${file}: 未找到 pressureScale: 1.4（笔锋补丁未生效）`)
  if (!src.includes('pressureRate: 0.6,')) fail(`${file}: 未找到 pressureRate: 0.6（笔锋补丁未生效）`)
  if (!src.includes('pressureFloor: 0.16,')) fail(`${file}: 未找到 pressureFloor: 0.16（轻压下限补丁未生效）`)
  if (!src.includes('start: { taper: strokeWidth * 0.45 },')) fail(`${file}: 未找到起笔 taper 参数（起笔笔锋补丁未生效）`)
  if (!src.includes('end: { taper: strokeWidth * 2.4 }')) fail(`${file}: 未找到收笔 taper 参数（笔锋补丁未生效）`)
  if (src.includes('pressureRate: 2.5,')) fail(`${file}: 仍残留旧的 pressureRate: 2.5（糖葫芦球状伪影）`)
  if (!/const realPressureSettings = \(strokeWidth\) => \{[\s\S]*?thinning: 0\.8,[\s\S]*?\n\};/.test(src)) fail(`${file}: realPressureSettings 的 thinning 不是 0.8`)
  if (/thinning:\s*0\.62\b/.test(src)) fail(`${file}: 仍存在原版真实压感 thinning: 0.62`)
}

/* ---------------- 1b) svgInk.mjs：放开 start/end.taper 断言（起收笔收锋） ---------------- */
function findTldrawFreehandCandidates(rel) {
  const paths = ['node_modules/tldraw/' + rel]
  for (const d of readPnpmEntries()) {
    if (d.startsWith(TLDRAW_VERSION_PREFIX)) paths.push(join(PNPM_DIR, d, 'node_modules/tldraw', rel))
  }
  return dedupeExisting(paths)
}

function patchSvgInk(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  src = src.replace(/  assert\(!start\.taper && !end\.taper, "cap taper not supported here"\);\n/, '')
  src = src.replace(/  assert\(!start\.easing && !end\.easing, "cap easing not supported here"\);\n/, '')
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifySvgInk(file, src) {
  if (!src.includes('setStrokePointRadii(points, options);')) fail(`${file}: 未找到 setStrokePointRadii 调用，源码结构可能已变化`)
  if (!src.includes('getStrokeOutlineTracks(strokePoints, options);')) fail(`${file}: 未找到 getStrokeOutlineTracks 调用，源码结构可能已变化`)
  if (src.includes('cap taper not supported here')) fail(`${file}: 仍存在禁止 taper 的断言（笔锋补丁未生效）`)
  if (src.includes('cap easing not supported here')) fail(`${file}: 仍存在禁止 taper easing 的断言`)
}

/* ---------------- 1c) setStrokePointRadii.mjs：真实压感响应率/压力放大 ---------------- */
function patchSetStrokePointRadii(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  // 1) 解构与 readPressure：新增可选 pressureFloor（默认 0 保持鼠标/高亮原行为）；
  //    真实压感笔在 getPath 里设 pressureFloor=0.22，轻压不会缩成发丝，但收笔 taper 仍能收到尖端。
  const headRe = /  const \{\n    size = 16,[\s\S]*?const \{ easing: taperStartEase = EASINGS\.easeOutQuad \} = start;/
  const newHead = `  const {
    size = 16,
    thinning = 0.5,
    simulatePressure = true,
    easing = (t) => t,
    start = {},
    end = {},
    pressureRate = RATE_OF_PRESSURE_CHANGE,
    pressureScale = 1,
    pressureFloor = 0
  } = options;
  const readPressure = (pressure) => Math.min(1, pressureFloor + (1 - pressureFloor) * Math.min(1, Math.max(0, pressure * pressureScale)));
  const { easing: taperStartEase = EASINGS.easeOutQuad } = start;`
  src = src.replace(headRe, newHead)
  // 2) 移除 tldraw 对真实压感短笔画/单点的提前返回分支（不套 taper、压力强制抬到 0.5）：
  //    让单点与极短笔画同长笔画一样按实际压力 + 起收笔 taper 计算半径，按笔小点与拖出笔画起点一致（WYSIWYG）。
  src = src.replace(/  if \(!simulatePressure && totalLength < size\) \{[\s\S]*?\n  \} else \{/, '  {')
  // 3) 尖端最小半径 0.01 → 0.35px：极小但可见，点一下不会完全消失，也不会有大黑点一拖就缩没的闪动。
  src = src.replace('strokePoint.radius = Math.max(0.01, strokePoint.radius * Math.min(ts, te));', 'strokePoint.radius = Math.max(0.35, strokePoint.radius * Math.min(ts, te));')
  src = src.replace('let prevPressure = strokePoints[0].pressure;', 'let prevPressure = readPressure(strokePoints[0].pressure);')
  src = src.replace('p = min(1, prevPressure + (strokePoint.pressure - prevPressure) * 0.5);', 'p = min(1, prevPressure + (readPressure(strokePoint.pressure) - prevPressure) * 0.5);')
  src = src.replace('let { pressure } = strokePoint;', 'let pressure = simulatePressure ? strokePoint.pressure : readPressure(strokePoint.pressure);')
  src = src.replace(/\(sp \* RATE_OF_PRESSURE_CHANGE\)/g, '(sp * pressureRate)')
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifySetStrokePointRadii(file, src) {
  if (!src.includes('pressureRate = RATE_OF_PRESSURE_CHANGE,')) fail(`${file}: 未找到 pressureRate 参数（笔锋补丁未生效）`)
  if (!src.includes('pressureScale = 1,')) fail(`${file}: 未找到 pressureScale 参数（笔锋补丁未生效）`)
  if (!src.includes('pressureFloor = 0')) fail(`${file}: 未找到 pressureFloor 参数（轻压下限补丁未生效）`)
  if (!src.includes('const readPressure = (pressure) => Math.min(1, pressureFloor +')) fail(`${file}: 未找到含 pressureFloor 的 readPressure 映射`)
  if (src.includes('if (!simulatePressure && totalLength < size)')) fail(`${file}: 仍残留短笔画/单点跳过 taper 的提前返回分支`)
  if (!src.includes('Math.max(0.35, strokePoint.radius * Math.min(ts, te))')) fail(`${file}: 尖端最小半径 0.35 补丁未生效`)
  const rateUses = (src.match(/\(sp \* pressureRate\)/g) || []).length
  if (rateUses < 2) fail(`${file}: pressureRate 使用点数不足（${rateUses}/2）`)
  if (src.includes('(sp * RATE_OF_PRESSURE_CHANGE)')) fail(`${file}: 仍存在未替换的 RATE_OF_PRESSURE_CHANGE 计算`)
  if (src.includes('let { pressure } = strokePoint;')) fail(`${file}: 仍存在未放大的原始 pressure 解构`)
  if (src.includes('Math.max(max2, curr.pressure)')) fail(`${file}: 短笔画分支仍使用未放大 pressure`)
  if (src.includes('let prevPressure = strokePoints[0].pressure;')) fail(`${file}: 初始 prevPressure 未做压力映射`)
}

/* ---------------- 1d) getStrokePoints.mjs：单点压力不再强制抬到 0.5（按笔黑点与拖出笔画起点一致） ---------------- */
function patchGetStrokePoints(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  src = src.replace('const maxPressureAmongPoints = Math.max(0.5, ...strokePoints.map((s) => s.pressure));', 'const maxPressureAmongPoints = Math.max(...strokePoints.map((s) => s.pressure));')
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}
function verifyGetStrokePoints(file, src) {
  if (!src.includes('const maxPressureAmongPoints = Math.max(...strokePoints.map((s) => s.pressure));')) {
    fail(`${file}: 单点压力不再强制抬到 0.5 的补丁未生效（按笔黑点会一拖就收缩/消失）`)
  }
  if (src.includes('Math.max(0.5, ...strokePoints.map')) fail(`${file}: 仍残留单点压力强制 0.5 下限`)
}

/* ---------------- 2) throttle.mjs：targetFps 60 → 240 ---------------- */
function findThrottleCandidates() {
  const paths = [
    'node_modules/@tldraw/utils/' + THROTTLE_REL,
    'node_modules/tldraw/node_modules/@tldraw/utils/' + THROTTLE_REL,
  ]
  for (const d of readPnpmEntries()) {
    if (d.startsWith('@tldraw+utils@')) paths.push(join(PNPM_DIR, d, 'node_modules/@tldraw/utils', THROTTLE_REL))
  }
  return dedupeExisting(paths)
}

function patchThrottle(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  if (src.includes('const targetFps = 60;')) {
    src = src.replace('const targetFps = 60;', 'const targetFps = 240; // dsh: 60→240, 让高刷屏每帧刷新笔迹')
  }
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyThrottle(file, src) {
  if (!src.includes('targetFps = 240')) fail(`${file}: 补丁后未找到 "targetFps = 240"（tldraw/utils 源码结构可能已变化）`)
  if (/targetFps\s*=\s*60\b/.test(src)) fail(`${file}: 仍存在未替换的 "targetFps = 60"`)
}

/* ---------------- 3) Editor.mjs：放大形状 z-index 间距（×4），为墨迹 band 画布留出整数插槽 ---------------- */
// tldraw 原本给相邻形状分配连续整数 z-index（8000、8001...），自定义 Canvas 瓦片引擎需要把墨迹 band 画布
// 用合法整数 z-index 精确插在两个相邻形状之间；连续整数没有空隙（8000.5 会被浏览器丢弃）。
// 将所有形状 z-index 乘以 4 后，任意相邻形状之间都有整数空档（如 32000 与 32004 之间可放 32002）。
function findEditorCandidates() {
  const paths = [
    'node_modules/@tldraw/editor/' + EDITOR_REL,
    'node_modules/tldraw/node_modules/@tldraw/editor/' + EDITOR_REL,
  ]
  for (const d of readPnpmEntries()) {
    if (d.startsWith('@tldraw+editor@3.15.6')) paths.push(join(PNPM_DIR, d, 'node_modules/@tldraw/editor', EDITOR_REL))
  }
  return dedupeExisting(paths)
}

function patchEditorZIndex(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  const origBlock = '        index: nextIndex,\n        backgroundIndex: nextBackgroundIndex,\n'
  const patchedBlock = '        index: nextIndex * 4, // dsh: 放大 z-index 间距×4，为墨迹 band 画布留出合法整数插槽\n        backgroundIndex: nextBackgroundIndex * 4,\n'
  if (src.includes(origBlock)) src = src.replace(origBlock, patchedBlock)
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyEditorZIndex(file, src) {
  if (!src.includes('index: nextIndex * 4,')) fail(`${file}: 补丁后未找到 "index: nextIndex * 4,"（tldraw Editor.mjs 结构可能已变化）`)
  if (!src.includes('backgroundIndex: nextBackgroundIndex * 4,')) fail(`${file}: 补丁后未找到 "backgroundIndex: nextBackgroundIndex * 4,"`)
  if (/\bindex: nextIndex,\s*\n\s*backgroundIndex: nextBackgroundIndex,/.test(src)) fail(`${file}: 仍存在未放大的原版连续 z-index 分配`)
}

function patchEditorRenderFilter(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  const anchor1 = '  getUnorderedRenderingShapes(useEditorState) {\n    const renderingShapes = [];\n'
  const insert1 = '    // dsh: Canvas 瓦片模式下由自定义引擎绘制的 draw 笔迹不进入 DOM 渲染列表（不创建 Shape 包装层与逐形状 Reactor）；导出(false)不受影响\n    const dshCanvasMode = !!useEditorState && typeof globalThis !== "undefined" && !!(globalThis.__dshCanvasModeAtom && globalThis.__dshCanvasModeAtom.get() && typeof globalThis.__dshIsCanvasInkShape === "function");\n'
  if (src.includes(anchor1) && !src.includes('const dshCanvasMode =')) src = src.replace(anchor1, anchor1 + insert1)
  const anchor2 = '    const addShapeById = (id, opacity, isAncestorErasing) => {\n      const shape = this.getShape(id);\n      if (!shape) return;\n'
  const skipLine = '      if (dshCanvasMode && globalThis.__dshIsCanvasInkShape(shape)) return; // dsh: Canvas 瓦片模式跳过笔迹 DOM 形状\n'
  if (src.includes(anchor2) && !src.includes(skipLine)) src = src.replace(anchor2, anchor2 + skipLine)
  const anchor3 = '    const erasingShapeIds = this.getErasingShapeIds();\n    const addShapeById = (id, opacity, isAncestorErasing) => {\n'
  const fastPath = [
    '    const erasingShapeIds = this.getErasingShapeIds();',
    '    // dsh: Canvas 瓦片模式 + 扁平页面（全部形状都在页面顶层，无 Frame/Group 嵌套）快速路径：',
    '    // 直接遍历缓存好的页面形状数组，只为非墨迹 DOM 形状生成渲染项，跳过逐形状 getShape() 遍历与排序开销。',
    '    if (dshCanvasMode) {',
    '      const dshAll = this.getCurrentPageShapes();',
    '      const dshPageId = this.getCurrentPageId();',
    '      let dshFlat = true;',
    '      for (let dshI = 0; dshI < dshAll.length; dshI++) { if (dshAll[dshI].parentId !== dshPageId) { dshFlat = false; break; } }',
    '      if (dshFlat) {',
    '        const dshDom = [];',
    '        const dshIsInk = globalThis.__dshIsCanvasInkShape;',
    '        for (let dshJ = 0; dshJ < dshAll.length; dshJ++) {',
    '          const dshShape = dshAll[dshJ];',
    '          if (!dshIsInk(dshShape)) dshDom.push(dshShape);',
    '        }',
    '        dshDom.sort(sortByIndex);',
    '        for (let dshJ = 0; dshJ < dshDom.length; dshJ++) {',
    '          const dshShape = dshDom[dshJ];',
    '          if (this.isShapeHidden(dshShape)) continue;',
    '          const dshOpacity = dshShape.opacity * (erasingShapeIds.includes(dshShape.id) ? 0.32 : 1);',
    '          renderingShapes.push({ id: dshShape.id, shape: dshShape, util: this.getShapeUtil(dshShape), index: nextIndex * 4, backgroundIndex: nextBackgroundIndex * 4, opacity: dshOpacity });',
    '          nextIndex += 1;',
    '          nextBackgroundIndex += 1;',
    '        }',
    '        return renderingShapes;',
    '      }',
    '    }',
    '    const addShapeById = (id, opacity, isAncestorErasing) => {',
  ].join('\n')
  if (src.includes(anchor3) && !src.includes('dshFlat')) src = src.replace(anchor3, fastPath)
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyEditorRenderFilter(file, src) {
  if (!src.includes('const dshCanvasMode = !!useEditorState')) fail(`${file}: 补丁后未找到 dshCanvasMode 渲染过滤标记（tldraw Editor.mjs 结构可能已变化）`)
  if (!src.includes('if (dshCanvasMode && globalThis.__dshIsCanvasInkShape(shape)) return;')) fail(`${file}: 补丁后未找到跳过 Canvas 笔迹 DOM 形状的语句`)
  if (!src.includes('dshFlat') || !src.includes('const dshDom = []')) fail(`${file}: 补丁后未找到扁平页 DOM 渲染快速路径（dshFlat/dshDom）`)
}

/* ---------------- 5) notVisibleShapes.mjs：Canvas 模式跳过笔迹形状的可见性逐形状计算 ---------------- */
function findNotVisibleCandidates() {
  const paths = []
  for (const f of findEditorCandidates()) {
    const dir = f.slice(0, Math.max(f.lastIndexOf('/'), f.lastIndexOf('\\')))
    paths.push(dir + '/derivations/notVisibleShapes.mjs')
  }
  return dedupeExisting(paths)
}

function patchNotVisibleShapes(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  const anchor = '  const shapesIds = editor.getCurrentPageShapeIds();\n  const viewportPageBounds = editor.getViewportPageBounds();\n'
  const branch = [
    '  if (dshCanvasActive) {',
    '    const dshIds = editor.getCurrentPageShapeIds();',
    '    const dshCache = dshG.__dshNotVisibleNonInk || (dshG.__dshNotVisibleNonInk = new WeakMap());',
    '    let dshNonInk = dshCache.get(dshIds);',
    '    if (!dshNonInk) {',
    '      dshNonInk = [];',
    '      for (const dshId of dshIds) {',
    '        const dshShape = editor.getShape(dshId);',
    '        if (dshShape && !dshG.__dshIsCanvasInkShape(dshShape)) dshNonInk.push(dshShape);',
    '      }',
    '      dshCache.set(dshIds, dshNonInk);',
    '    }',
    '    const dshNotVisible = new Set();',
    '    for (let dshI = 0; dshI < dshNonInk.length; dshI++) {',
    '      const dshShape = dshNonInk[dshI];',
    '      const dshBounds = editor.getShapePageBounds(dshShape.id);',
    '      if (dshBounds === void 0 || !viewportPageBounds.includes(dshBounds)) dshNotVisible.add(dshShape.id);',
    '    }',
    '    return dshNotVisible;',
    '  }',
  ].join('\n')
  const header = [
    '  const dshG = typeof globalThis !== "undefined" ? globalThis : null;',
    '  const dshCanvasActive = !!(dshG && dshG.__dshCanvasModeAtom && dshG.__dshCanvasModeAtom.get() && typeof dshG.__dshIsCanvasInkShape === "function");',
    '  const viewportPageBounds = editor.getViewportPageBounds();',
  ].join('\n') + '\n'
  const inject = header + branch + '\n  const shapesIds = editor.getCurrentPageShapeIds();\n'
  const oldBranch = '  if (dshCanvasActive) {\n    const dshNotVisible = /* @__PURE__ */ new Set();\n    const dshPageShapes = editor.getCurrentPageShapes();\n    for (let dshI = 0; dshI < dshPageShapes.length; dshI++) {\n      const dshShape = dshPageShapes[dshI];\n      if (dshG.__dshIsCanvasInkShape(dshShape)) continue;\n      const dshBounds = editor.getShapePageBounds(dshShape.id);\n      if (dshBounds === void 0 || !viewportPageBounds.includes(dshBounds)) dshNotVisible.add(dshShape.id);\n    }\n    return dshNotVisible;\n  }\n'
  if (src.includes(oldBranch) && !src.includes('__dshNotVisibleNonInk')) src = src.replace(oldBranch, branch + '\n')
  if (src.includes(anchor) && !src.includes('dshCanvasActive')) src = src.replace(anchor, inject)
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyNotVisibleShapes(file, src) {
  if (!src.includes('const dshCanvasActive =')) fail(`${file}: 补丁后未找到 dshCanvasActive 可见性过滤（tldraw notVisibleShapes.mjs 结构可能已变化）`)
  if (!src.includes('__dshNotVisibleNonInk')) fail(`${file}: 补丁后未找到非墨迹形状列表缓存（__dshNotVisibleNonInk）`)
  if (!src.includes('if (dshShape && !dshG.__dshIsCanvasInkShape(dshShape)) dshNonInk.push(dshShape);')) fail(`${file}: 补丁后未找到跳过笔迹可见性计算的语句`)
}

/* ---------------- 5b) updateHoveredShapeId.mjs：中键平移期间跳过悬停命中检测 ---------------- */
function findUpdateHoveredCandidates() {
  const rel = 'dist-esm/lib/tools/selection-logic/updateHoveredShapeId.mjs'
  const paths = ['node_modules/tldraw/' + rel]
  for (const d of readPnpmEntries()) {
    if (d.startsWith(TLDRAW_VERSION_PREFIX)) paths.push(join(PNPM_DIR, d, 'node_modules/tldraw', rel))
  }
  return dedupeExisting(paths)
}

function patchUpdateHoveredShape(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  const anchor = 'function _updateHoveredShapeId(editor) {\n  const hitShape = editor.getShapeAtPoint('
  const inject = 'function _updateHoveredShapeId(editor) {\n  // dsh: 中键平移/滚轮缩放动画期间跳过悬停命中检测——Canvas 模式下渲染列表含全部笔迹，getShapeAtPoint 每次会遍历/求值大量几何；\n  // 平移/缩放中悬停结果不需要更新，跳过并清除旧悬停态即可。\n  const dshG = typeof globalThis !== "undefined" ? globalThis : null;\n  if (dshG && (dshG.__dshMiddlePanning === true || dshG.__dshZooming === true)) {\n    if (editor.getHoveredShapeId() !== null) { try { editor.setHoveredShape(null); } catch {} }\n    return;\n  }\n  const hitShape = editor.getShapeAtPoint('
  // 升级旧版仅平移短路的补丁
  if (src.includes('if (dshG && dshG.__dshMiddlePanning === true) {')) src = src.replace('if (dshG && dshG.__dshMiddlePanning === true) {', 'if (dshG && (dshG.__dshMiddlePanning === true || dshG.__dshZooming === true)) {')
  if (src.includes(anchor) && !src.includes('dshG.__dshMiddlePanning')) src = src.replace(anchor, inject)
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyUpdateHoveredShape(file, src) {
  if (!src.includes('dshG.__dshMiddlePanning === true || dshG.__dshZooming === true')) fail(`${file}: 补丁后未找到平移/缩放跳过悬停命中检测（dshMiddlePanning/dshZooming）`)
}

/* ---------------- 5c) TLLocalSyncClient.mjs：桌面端跳过跨标签 BroadcastChannel 广播 ---------------- */
function findTLLocalSyncCandidates() {
  const rel = 'dist-esm/lib/utils/sync/TLLocalSyncClient.mjs'
  const paths = ['node_modules/@tldraw/editor/' + rel]
  for (const d of readPnpmEntries()) {
    if (d.startsWith('@tldraw+editor@3.15.6')) paths.push(join(PNPM_DIR, d, 'node_modules/@tldraw/editor', rel))
  }
  return dedupeExisting(paths)
}

function patchTLLocalSync(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  const anchor = [
    '          this.diffQueue.push(changes);',
    '          this.channel.postMessage(',
    '            msg({',
    '              type: "diff",',
    '              storeId: this.store.id,',
    '              changes,',
    '              schema: this.serializedSchema',
    '            })',
    '          );',
    '          this.schedulePersist();',
  ].join('\n')
  const inject = [
    '          this.diffQueue.push(changes);',
    '          // dsh: 桌面端（window.dshDesktop）是单窗口应用，没有第二个标签页在听同源 BroadcastChannel；',
    '          // 整板拖动 2400+ 形状时每帧 postMessage 的结构化克隆会同步占用大量主线程并制造 GC（实测约 600ms/3s + GC 244ms）。',
    '          // 仍保留 diffQueue 与 schedulePersist，IndexedDB 持久化不受影响；浏览器单文件版保留跨标签同步。',
    '          if (!(typeof window !== "undefined" && window.dshDesktop)) {',
    '            this.channel.postMessage(',
    '              msg({',
    '                type: "diff",',
    '                storeId: this.store.id,',
    '                changes,',
    '                schema: this.serializedSchema',
    '              })',
    '            );',
    '          }',
    '          this.schedulePersist();',
  ].join('\n')
  if (src.includes(anchor) && !src.includes('window.dshDesktop')) src = src.replace(anchor, inject)
  // 本地会话快照加载完成信号：应用据此在 hydration 之后用全局 BG_KEY 覆盖板的旧 isGridMode（避免切板背景跳变）
  const loadAnchor = '      onLoad(this);\n'
  const loadInject = '      this.__dshLocalLoaded = true;\n      try { if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("dsh-tl-local-loaded")); } catch {}\n      onLoad(this);\n'
  if (src.includes(loadAnchor) && !src.includes('__dshLocalLoaded')) src = src.replace(loadAnchor, loadInject)
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyTLLocalSync(file, src) {
  if (!src.includes('if (!(typeof window !== "undefined" && window.dshDesktop)) {')) fail(`${file}: 补丁后未找到桌面端跳过 BroadcastChannel 广播的分支（TLLocalSyncClient.mjs 结构可能已变化）`)
  if (!src.includes('this.__dshLocalLoaded = true;') || !src.includes('dsh-tl-local-loaded')) fail(`${file}: 补丁后未找到本地会话快照加载完成信号（TLLocalSyncClient.mjs 结构可能已变化）`)
}

/* ---------------- 6) BackToContent.mjs：Canvas 模式停止全板可见性轮询 ---------------- */
function findBackToContentCandidates() {
  const rel = 'dist-esm/lib/ui/components/HelperButtons/BackToContent.mjs'
  const paths = ['node_modules/tldraw/' + rel]
  for (const d of readPnpmEntries()) {
    if (d.startsWith(TLDRAW_VERSION_PREFIX)) paths.push(join(PNPM_DIR, d, 'node_modules/tldraw', rel))
  }
  return dedupeExisting(paths)
}

function patchBackToContent(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  const anchor = '    () => {\n      const showBackToContentPrev = rIsShowing.current;\n'
  const inject = '    () => {\n      const dshG = typeof globalThis !== "undefined" ? globalThis : null;\n      if (dshG && dshG.__dshCanvasModeAtom && dshG.__dshCanvasModeAtom.get()) {\n        if (rIsShowing.current) { rIsShowing.current = false; setShowBackToContent(false); }\n        return;\n      }\n      const showBackToContentPrev = rIsShowing.current;\n'
  if (src.includes(anchor) && !src.includes('dshG.__dshCanvasModeAtom')) src = src.replace(anchor, inject)
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyBackToContent(file, src) {
  if (!src.includes('if (dshG && dshG.__dshCanvasModeAtom && dshG.__dshCanvasModeAtom.get())')) fail(`${file}: 补丁后未找到 Canvas 模式 BackToContent 轮询短路（tldraw BackToContent.mjs 结构可能已变化）`)
}

/* ---------------- 7) MinimapManager.mjs：小地图响应式重绘节流（不再订阅每个形状记录） ---------------- */
function findMinimapManagerCandidates() {
  const rel = 'dist-esm/lib/ui/components/Minimap/MinimapManager.mjs'
  const paths = ['node_modules/tldraw/' + rel]
  for (const d of readPnpmEntries()) {
    if (d.startsWith(TLDRAW_VERSION_PREFIX)) paths.push(join(PNPM_DIR, d, 'node_modules/tldraw', rel))
  }
  return dedupeExisting(paths)
}

function patchMinimapManager(file) {
  const before = readFileSync(file, 'utf8')
  let src = before
  const oldLine = '    this.disposables.push(this._listenForCanvasResize(), react("minimap render", this.render));\n'
  const newLines = [
    '    this.disposables.push(this._listenForCanvasResize(), react("minimap render", () => {',
    '      // dsh: 小地图节流——同时订阅 store.history 与画布尺寸 atom（resize 不属于 store 变化），变化后 120ms 再在非响应式上下文渲染；',
    '      // 落笔/擦除按住期间（inputs.isPointing）完全跳过渲染，松手后再刷新，避免大板落笔时周期性丢帧。',
    '      this.canvasBoundingClientRect.get();',
    '      this.editor.store.history.get();',
    '      if (this.__dshRenderTimer) return;',
    '      const dshMinimapTick = () => {',
    '        this.__dshRenderTimer = null;',
    '        if (this.editor.inputs.isPointing) {',
    '          this.__dshRenderTimer = setTimeout(dshMinimapTick, 150);',
    '          return;',
    '        }',
    '        try { this.render(); } catch {}',
    '      };',
    '      this.__dshRenderTimer = setTimeout(dshMinimapTick, 120);',
    '    }));',
    '    this.disposables.push(() => { if (this.__dshRenderTimer) { clearTimeout(this.__dshRenderTimer); this.__dshRenderTimer = null; } });',
    '',
  ].join('\n')
  if (src.includes(oldLine)) src = src.replace(oldLine, newLines)
  // 升级：早期补丁只订阅 store.history，窗口/容器 resize 后小地图不再重绘；补上尺寸 atom 订阅
  if (src.includes('__dshRenderTimer') && !src.includes('this.canvasBoundingClientRect.get();\n      this.editor.store.history.get();')) {
    const m = '      this.editor.store.history.get();\n'
    if (src.includes(m)) src = src.replace(m, '      this.canvasBoundingClientRect.get();\n' + m)
  }
  const changed = src !== before
  if (changed) writeFileSync(file, src)
  return { changed, src }
}

function verifyMinimapManager(file, src) {
  if (!src.includes('if (this.__dshRenderTimer) return;') || !src.includes('this.editor.store.history.get();') || !src.includes('this.canvasBoundingClientRect.get();')) {
    fail(`${file}: 补丁后未找到小地图节流标记（tldraw MinimapManager.mjs 结构可能已变化）`)
  }
}

/* ---------------- 执行 ---------------- */
let patchedFiles = 0
let verifiedFiles = 0

const getPathCandidates = findGetPathCandidates()
if (getPathCandidates.length === 0) {
  fail('未找到 tldraw getPath.mjs 候选文件（请确认 pnpm install 已完成，且 tldraw 版本仍为 3.15.6）')
} else {
  for (const f of getPathCandidates) {
    try {
      const { changed, src } = patchGetPath(f)
      if (changed) patchedFiles++
      verifyGetPath(f, src)
      verifiedFiles++
      console.log(`[patch-tldraw] getPath.mjs ${changed ? '已补丁' : '已是补丁状态'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

const throttleCandidates = findThrottleCandidates()
if (throttleCandidates.length === 0) {
  fail('未找到 @tldraw/utils throttle.mjs 候选文件（请确认 pnpm install 已完成，且 @tldraw/utils 版本存在）')
} else {
  for (const f of throttleCandidates) {
    try {
      const { changed, src } = patchThrottle(f)
      if (changed) patchedFiles++
      verifyThrottle(f, src)
      verifiedFiles++
      console.log(`[patch-tldraw] throttle.mjs ${changed ? '已补丁 60→240' : '已是 240'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

const editorCandidates = findEditorCandidates()
if (editorCandidates.length === 0) {
  fail('未找到 @tldraw/editor Editor.mjs 候选文件（请确认 pnpm install 已完成，且 tldraw 版本仍为 3.15.6）')
} else {
  for (const f of editorCandidates) {
    try {
      const z = patchEditorZIndex(f)
      const rf = patchEditorRenderFilter(f)
      if (z.changed || rf.changed) patchedFiles++
      verifyEditorZIndex(f, z.src)
      verifyEditorRenderFilter(f, rf.src)
      verifiedFiles++
      console.log(`[patch-tldraw] Editor.mjs ${z.changed ? '已补丁 z-index ×4' : '已是 ×4'} / ${rf.changed ? '已补丁 Canvas 笔迹 DOM 过滤' : '已是 Canvas 笔迹过滤'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

const notVisibleCandidates = findNotVisibleCandidates()
if (notVisibleCandidates.length === 0) {
  fail('未找到 tldraw notVisibleShapes.mjs 候选文件（请确认 pnpm install 已完成，且 tldraw 版本仍为 3.15.6）')
} else {
  for (const f of notVisibleCandidates) {
    try {
      const r = patchNotVisibleShapes(f)
      if (r.changed) patchedFiles++
      verifyNotVisibleShapes(f, r.src)
      verifiedFiles++
      console.log(`[patch-tldraw] notVisibleShapes.mjs ${r.changed ? '已补丁 Canvas 笔迹跳过' : '已是跳过状态'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

const backToContentCandidates = findBackToContentCandidates()
if (backToContentCandidates.length === 0) {
  fail('未找到 tldraw BackToContent.mjs 候选文件（请确认 pnpm install 已完成，且 tldraw 版本仍为 3.15.6）')
} else {
  for (const f of backToContentCandidates) {
    try {
      const r = patchBackToContent(f)
      if (r.changed) patchedFiles++
      verifyBackToContent(f, r.src)
      verifiedFiles++
      console.log(`[patch-tldraw] BackToContent.mjs ${r.changed ? '已补丁 Canvas 模式短路' : '已是短路状态'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

const minimapCandidates = findMinimapManagerCandidates()
if (minimapCandidates.length === 0) {
  fail('未找到 tldraw MinimapManager.mjs 候选文件（请确认 pnpm install 已完成，且 tldraw 版本仍为 3.15.6）')
} else {
  for (const f of minimapCandidates) {
    try {
      const r = patchMinimapManager(f)
      if (r.changed) patchedFiles++
      verifyMinimapManager(f, r.src)
      verifiedFiles++
      console.log(`[patch-tldraw] MinimapManager.mjs ${r.changed ? '已补丁 120ms 节流（落笔期间延后）' : '已是节流状态'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

const hoveredCandidates = findUpdateHoveredCandidates()
if (hoveredCandidates.length === 0) {
  fail('未找到 tldraw updateHoveredShapeId.mjs 候选文件（请确认 pnpm install 已完成，且 tldraw 版本仍为 3.15.6）')
} else {
  for (const f of hoveredCandidates) {
    try {
      const r = patchUpdateHoveredShape(f)
      if (r.changed) patchedFiles++
      verifyUpdateHoveredShape(f, r.src)
      verifiedFiles++
      console.log(`[patch-tldraw] updateHoveredShapeId.mjs ${r.changed ? '已补丁 平移期跳过悬停检测' : '已是跳过状态'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

const tlSyncCandidates = findTLLocalSyncCandidates()
if (tlSyncCandidates.length === 0) {
  fail('未找到 @tldraw/editor TLLocalSyncClient.mjs 候选文件（请确认 pnpm install 已完成，且 tldraw 版本仍为 3.15.6）')
} else {
  for (const f of tlSyncCandidates) {
    try {
      const r = patchTLLocalSync(f)
      if (r.changed) patchedFiles++
      verifyTLLocalSync(f, r.src)
      verifiedFiles++
      console.log(`[patch-tldraw] TLLocalSyncClient.mjs ${r.changed ? '已补丁 桌面端跳过跨标签广播' : '已是跳过状态'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

const freehandPatches = [
  { rel: SVG_INK_REL, patch: patchSvgInk, verify: verifySvgInk, label: 'svgInk.mjs 放开起收笔 taper 断言' },
  { rel: STROKE_RADII_REL, patch: patchSetStrokePointRadii, verify: verifySetStrokePointRadii, label: 'setStrokePointRadii.mjs 真实压感响应率/压力放大/轻压下限' },
  { rel: GET_STROKE_POINTS_REL, patch: patchGetStrokePoints, verify: verifyGetStrokePoints, label: 'getStrokePoints.mjs 单点按实际压力（所见即所得）' },
]
for (const item of freehandPatches) {
  const candidates = findTldrawFreehandCandidates(item.rel)
  if (candidates.length === 0) {
    fail(`未找到 tldraw freehand 候选文件 ${item.rel}（请确认 pnpm install 已完成，且 tldraw 版本仍为 3.15.6）`)
    continue
  }
  for (const f of candidates) {
    try {
      const r = item.patch(f)
      if (r.changed) patchedFiles++
      item.verify(f, r.src)
      verifiedFiles++
      console.log(`[patch-tldraw] ${item.label} ${r.changed ? '已补丁' : '已是补丁状态'} · 校验通过: ${f}`)
    } catch (err) {
      fail(`${f}: 处理异常 ${err?.message || err}`)
    }
  }
}

if (problems.length > 0) {
  logErr('[patch-tldraw] ✗✗✗ 补丁校验失败，终止构建（防止产出未打补丁的 tldraw 包）✗✗✗')
  for (const p of problems) console.error('  ✗ ' + p)
  console.error('\n可能原因：tldraw 升级导致源码结构/路径变化，或依赖未安装。')
  console.error('请人工核对 tldraw 的 getPath.mjs / @tldraw/utils throttle.mjs 并同步修正 scripts/patch-tldraw.mjs。')
  process.exit(1)
} else {
  console.log(`[patch-tldraw] ✓ 全部生效: 真实压感笔笔锋（thinning 0.80、压感×1.4、pressureRate 0.6、轻压下限 0.16、起收笔 taper、单点按实际压力）与 streamline 0.62→0.28、0.64-0.74→0.28-0.38、highlight 0.5→0.3；throttle targetFps 60→240；形状 z-index ×4 间距；Canvas 模式跳过笔迹 DOM 渲染列表；notVisibleShapes 仅算非墨迹形状；BackToContent Canvas 模式短路；平移/缩放期跳过悬停检测；桌面端跳过跨标签广播；小地图 120ms 节流（落笔期间延后）`)
  console.log(`[patch-tldraw] ✓ 本次新补丁 ${patchedFiles} 个文件，校验通过 ${verifiedFiles} 个文件（幂等：重复执行安全）`)
}
