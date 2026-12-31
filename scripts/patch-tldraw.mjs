// 构建前补丁:降低 tldraw 自由笔迹的 streamline 参数(笔尖滞后元凶)
// 原始: realPressureSettings streamline 0.62 / simulatePressure 0.64-0.74 / highlight 0.5
// 调低后: 笔尖更跟手(渲染端点滞后减小),曲线仍由 perfect-freehand 平滑
// 幂等: 重复执行不会再次替换(匹配不到原值就跳过)
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// ---- 1) 笔迹滞后:降低 streamline ----
const target = 'node_modules/tldraw/dist-esm/lib/shapes/draw/getPath.mjs'
const alt = 'node_modules/.pnpm/tldraw@3.15.6_react@19.3.1_react-dom@19.3.1_zustand@5.0.11_/node_modules/tldraw/dist-esm/lib/shapes/draw/getPath.mjs'

function patch(file) {
  let src = readFileSync(file, 'utf8')
  const before = src
  // 真实压感路径(笔):0.62 → 0.28
  src = src.replace(/streamline: 0\.62,/g, 'streamline: 0.28,')
  // 模拟压感路径(鼠标 / 无压感笔)与 solid:0.64~0.74 → 0.28~0.38
  src = src.replace(
    /streamline: modulate\(strokeWidth, \[9, 16\], \[0\.64, 0\.74\], true\),/g,
    'streamline: modulate(strokeWidth, [9, 16], [0.28, 0.38], true),',
  )
  // 荧光笔 highlight:0.5 → 0.3
  src = src.replace(/streamline: 0\.5,/g, 'streamline: 0.3,')
  if (src !== before) {
    writeFileSync(file, src)
    return true
  }
  return false
}

const candidates = [target, alt].filter((f) => existsSync(f))
if (candidates.length === 0) {
  console.warn('[patch-tldraw] tldraw getPath.mjs 未找到,跳过(可能依赖未安装)')
} else {
  let changed = false
  for (const f of candidates) changed = patch(f) || changed
  console.log(changed ? '[patch-tldraw] streamlined tuned: 0.62→0.28, 0.64-0.74→0.28-0.38, highlight 0.5→0.3' : '[patch-tldraw] already patched (or original not matched)')
}

// ---- 2) 笔迹刷新率:tldraw 内部把 tick 节流到 60fps 预算(14ms),
//         在 144Hz 屏上实际每 2-3 帧才刷一次(实测 ~39Hz,体感 30 帧)。
//         把 targetFps 提到 240,让每次 rAF 都能刷新。
try {
  const pnpmDir = 'node_modules/.pnpm'
  const utilsEntries = readdirSync(pnpmDir).filter((d) => d.startsWith('@tldraw+utils@'))
  let throttled = false
  for (const d of utilsEntries) {
    const file = join(pnpmDir, d, 'node_modules/@tldraw/utils/dist-esm/lib/throttle.mjs')
    if (!existsSync(file)) continue
    let src = readFileSync(file, 'utf8')
    if (src.includes('const targetFps = 60;')) {
      src = src.replace('const targetFps = 60;', 'const targetFps = 240; // dsh: 60→240, 让高刷屏每帧刷新笔迹')
      writeFileSync(file, src)
      throttled = true
    }
  }
  console.log(throttled ? '[patch-tldraw] throttle targetFps 60→240' : '[patch-tldraw] throttle already 240 or not found')
} catch (err) {
  console.warn('[patch-tldraw] throttle patch failed:', err)
}
