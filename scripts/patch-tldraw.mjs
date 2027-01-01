// 构建前补丁（pnpm build 前置步骤：patch-tldraw → tsc --noEmit → vite build → sync-software）
//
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
      const { changed, src } = patchEditorZIndex(f)
      if (changed) patchedFiles++
      verifyEditorZIndex(f, src)
      verifiedFiles++
      console.log(`[patch-tldraw] Editor.mjs ${changed ? '已补丁 z-index ×4' : '已是 ×4'} · 校验通过: ${f}`)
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
  console.log(`[patch-tldraw] ✓ 全部生效: streamline 0.62→0.28、0.64-0.74→0.28-0.38、highlight 0.5→0.3；throttle targetFps 60→240；形状 z-index ×4 间距`)
  console.log(`[patch-tldraw] ✓ 本次新补丁 ${patchedFiles} 个文件，校验通过 ${verifiedFiles} 个文件（幂等：重复执行安全）`)
}
