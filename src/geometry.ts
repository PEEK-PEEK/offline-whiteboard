// 共享的纯几何计算（无外部依赖）
// 统一原先散落在 eraseShape.ts / partialEraser.tsx / dshMinimap.tsx 中重复实现的线段距离与包围盒函数。
// 注意：一律使用纯欧氏「线段到线段」最短距离，不使用 tldraw 的 geometry.hitTestLineSegment
// （后者在线段分支比较平方距离、点分支比较非平方距离，量纲不一致会误判）。

export type Point2 = { x: number; y: number }
export type Aabb = { minX: number; minY: number; maxX: number; maxY: number }
export type Tf6 = [number, number, number, number, number, number]

export function pointSegDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax
  const dy = by - ay
  const l2 = dx * dx + dy * dy
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const qx = ax + dx * t
  const qy = ay + dy * t
  return (px - qx) * (px - qx) + (py - qy) * (py - qy)
}

export function pointSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  return Math.sqrt(pointSegDistSq(px, py, ax, ay, bx, by))
}

export function pointSegDist2(px: number, py: number, ax: number, ay: number, dx: number, dy: number, len2: number): number {
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0
  if (t < 0) t = 0
  else if (t > 1) t = 1
  const ex = px - (ax + dx * t)
  const ey = py - (ay + dy * t)
  return ex * ex + ey * ey
}

function cross2(x1: number, y1: number, x2: number, y2: number): number {
  return x1 * y2 - y1 * x2
}

/** 纯欧氏线段 AB 与线段 CD 的最短距离（相交/共线重叠为 0） */
export function segSegDist(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): number {
  const ux = bx - ax, uy = by - ay, vx = dx - cx, vy = dy - cy
  const den = cross2(ux, uy, vx, vy)
  if (den !== 0) {
    const wx = cx - ax, wy = cy - ay
    const t = cross2(wx, wy, vx, vy) / den
    const s = cross2(wx, wy, ux, uy) / den
    if (t >= 0 && t <= 1 && s >= 0 && s <= 1) return 0
  }
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy),
    pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by),
    pointSegDist(dx, dy, ax, ay, bx, by),
  )
}

export function pointRectDistSq(px: number, py: number, b: Aabb): number {
  const ex = px < b.minX ? b.minX - px : px > b.maxX ? px - b.maxX : 0
  const ey = py < b.minY ? b.minY - py : py > b.maxY ? py - b.maxY : 0
  return ex * ex + ey * ey
}

/** 线段到轴对齐矩形的最短距离（相交为 0） */
export function segAabbDistance(ax: number, ay: number, bx: number, by: number, b: Aabb): number {
  const dx = bx - ax
  const dy = by - ay
  let t0 = 0
  let t1 = 1
  let ok = true
  if (dx === 0) {
    if (ax < b.minX || ax > b.maxX) ok = false
  } else {
    let r0 = (b.minX - ax) / dx
    let r1 = (b.maxX - ax) / dx
    if (r0 > r1) { const tmp = r0; r0 = r1; r1 = tmp }
    if (r0 > t0) t0 = r0
    if (r1 < t1) t1 = r1
    if (t0 > t1) ok = false
  }
  if (ok) {
    if (dy === 0) {
      if (ay < b.minY || ay > b.maxY) ok = false
    } else {
      let r0 = (b.minY - ay) / dy
      let r1 = (b.maxY - ay) / dy
      if (r0 > r1) { const tmp = r0; r0 = r1; r1 = tmp }
      if (r0 > t0) t0 = r0
      if (r1 < t1) t1 = r1
      if (t0 > t1) ok = false
    }
  }
  if (ok) return 0
  const len2 = dx * dx + dy * dy
  let best = pointRectDistSq(ax, ay, b)
  const dEnd = pointRectDistSq(bx, by, b)
  if (dEnd < best) best = dEnd
  let d = pointSegDist2(b.minX, b.minY, ax, ay, dx, dy, len2); if (d < best) best = d
  d = pointSegDist2(b.maxX, b.minY, ax, ay, dx, dy, len2); if (d < best) best = d
  d = pointSegDist2(b.maxX, b.maxY, ax, ay, dx, dy, len2); if (d < best) best = d
  d = pointSegDist2(b.minX, b.maxY, ax, ay, dx, dy, len2); if (d < best) best = d
  return Math.sqrt(best)
}

/** 射线法判断点是否在多边形内（用于整笔擦除命中实心填充形状内部） */
export function pointInPolygonXY(x: number, y: number, pts: Array<{ x: number; y: number }>): boolean {
  if (!pts || pts.length < 3) return false
  let inside = false
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x, yi = pts[i].y, xj = pts[j].x, yj = pts[j].y
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi) inside = !inside
  }
  return inside
}

export function unionBounds(a: Aabb | null, b: Aabb | null): Aabb | null {
  if (!a) return b
  if (!b) return a
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  }
}

export function expandAabb(b: Aabb, pad: number): Aabb {
  return { minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad }
}

export function aabbIntersect(a: Aabb, b: Aabb): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY)
}

/** 6 参数仿射矩阵相乘：先应用 b，再应用 a（结果 = a ∘ b） */
export function multiplyTf(a: Tf6, b: Tf6): Tf6 {
  const [a0, a1, a2, a3, a4, a5] = a
  const [b0, b1, b2, b3, b4, b5] = b
  return [
    a0 * b0 + a2 * b1,
    a1 * b0 + a3 * b1,
    a0 * b2 + a2 * b3,
    a1 * b2 + a3 * b3,
    a0 * b4 + a2 * b5 + a4,
    a1 * b4 + a3 * b5 + a5,
  ]
}

export function invertTf(m: Tf6): Tf6 {
  const [a, b, c, d, e, f] = m
  const det = a * d - b * c
  if (!det) return [1, 0, 0, 1, 0, 0]
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det]
}

export function applyTf(m: Tf6, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

export function scaleOfTf(m: Tf6): number {
  const det = Math.abs(m[0] * m[3] - m[1] * m[2])
  return Math.sqrt(det) || 1
}

export function isIdentityTf(m: Tf6): boolean {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0
}

let nextObjRev = 1
const objRevs = new WeakMap<object, number>()

/** 为不可变对象（如 tldraw props/meta）分配稳定的单调版本号，供 O(1) 缓存签名比较 */
export function objectRev(obj: object): number {
  let r = objRevs.get(obj)
  if (!r) { r = nextObjRev++; objRevs.set(obj, r) }
  return r
}
