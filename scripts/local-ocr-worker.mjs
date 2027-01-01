#!/usr/bin/env node
// 本地离线文字识别 Worker（PP-OCRv4 mobile rec + ONNX Runtime Web WASM 单线程）
// 仅在用户主动下载安装本地识字组件后，由桥守护进程按需拉起；空闲由守护进程回收，零常驻开销。
// 通信：stdin 每行 JSON {"id":"...","path":"C:/abs/tile.png"}；stdout 每行 JSON {"id":"...","text":"..."}
// 仅用 Node 内置模块（zlib 解 PNG + 自带 onnxruntime WASM 包），无任何原生 ABI 依赖。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const args = process.argv.slice(2)
const dirIdx = args.indexOf('--dir')
const ocrDir = dirIdx >= 0 && args[dirIdx + 1] ? args[dirIdx + 1] : ''
if (!ocrDir || !fs.existsSync(ocrDir)) {
  process.stderr.write('local-ocr dir missing\n')
  process.exit(2)
}

// ---------- 纯 JS PNG 解码（8-bit RGB/RGBA/RGB-palette 非隔行，兼容 canvas.toDataURL 输出） ----------
function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}
function decodePng(buf) {
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') throw new Error('not a png')
  let pos = 8, w = 0, h = 0, colorType = 6, bitDepth = 8, interlace = 0
  const idat = []
  let palette = null
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12]
    } else if (type === 'PLTE') palette = Buffer.from(data)
    else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`unsupported png format depth=${bitDepth} interlace=${interlace}`)
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : colorType === 3 ? 1 : 0
  if (!bpp) throw new Error(`unsupported colorType ${colorType}`)
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = w * bpp
  const out = new Uint8Array(w * h * 4)
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  let p = 0
  for (let y = 0; y < h; y++) {
    const filter = raw[p++]
    for (let x = 0; x < stride; x++) {
      const val = raw[p++]
      const a = x >= bpp ? cur[x - bpp] : 0
      const b = prev[x]
      const c = x >= bpp ? prev[x - bpp] : 0
      let v = val
      if (filter === 1) v = val + a
      else if (filter === 2) v = val + b
      else if (filter === 3) v = val + ((a + b) >> 1)
      else if (filter === 4) v = val + paeth(a, b, c)
      cur[x] = v & 0xff
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4
      if (colorType === 6) { out[o] = cur[x * 4]; out[o + 1] = cur[x * 4 + 1]; out[o + 2] = cur[x * 4 + 2]; out[o + 3] = cur[x * 4 + 3] }
      else if (colorType === 2) { out[o] = cur[x * 3]; out[o + 1] = cur[x * 3 + 1]; out[o + 2] = cur[x * 3 + 2]; out[o + 3] = 255 }
      else if (colorType === 0) { const g = cur[x]; out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = 255 }
      else if (colorType === 3 && palette) { const pi = cur[x] * 3; out[o] = palette[pi] || 0; out[o + 1] = palette[pi + 1] || 0; out[o + 2] = palette[pi + 2] || 0; out[o + 3] = 255 }
    }
    prev.set(cur)
  }
  return { w, h, data: out }
}

// ---------- 预处理：按亮度找墨迹包围盒 → 白底裁边留白 → 等比缩放到高 48（超宽分段） ----------
function toLineSegments(img) {
  const { w, h, data } = img
  let minX = w, minY = h, maxX = -1, maxY = -1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      // alpha 混合到白底后的等效亮度（防透明像素误判）
      const a = data[i + 3] / 255
      const lum = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) * a + 255 * (1 - a)
      if (lum < 215) {
        if (x < minX) minX = x; if (x > maxX) maxX = x
        if (y < minY) minY = y; if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < minX || maxY < minY) return []
  const pad = Math.max(6, Math.round((maxY - minY + 1) * 0.12))
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad)
  maxX = Math.min(w - 1, maxX + pad); maxY = Math.min(h - 1, maxY + pad)
  const bw = maxX - minX + 1, bh = maxY - minY + 1
  const H = 48
  const fullW = Math.round(H * (bw / bh))
  const MAX_W = 960
  if (fullW <= MAX_W) return [{ x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1, H, W: fullW }]
  // 超宽行按保持字高比例切为重叠段，分别识别后拼接
  const segs = []
  const stepPx = Math.floor(bw * 0.62)
  for (let sx = minX; sx <= maxX + 1; sx += Math.max(1, stepPx)) {
    const ex = Math.min(maxX + 1, sx + Math.ceil(MAX_W * (bh / H)))
    if (ex - sx < 24) continue
    const sw = ex - sx
    segs.push({ x0: sx, y0: minY, x1: ex, y1: maxY + 1, H, W: Math.max(16, Math.round(H * (sw / bh))) })
    if (ex >= maxX + 1) break
  }
  return segs
}

function segmentToTensor(seg, img, TensorCtor) {
  const { w, h, data } = img
  const { x0, y0, x1, y1, H, W } = seg
  const sh = y1 - y0, sw = x1 - x0
  const chw = new Float32Array(3 * H * W)
  for (let y = 0; y < H; y++) {
    const sy = Math.min(h - 1, y0 + Math.min(sh - 1, Math.floor((y + 0.5) * sh / H)))
    for (let x = 0; x < W; x++) {
      const sx = Math.min(w - 1, x0 + Math.min(sw - 1, Math.floor((x + 0.5) * sw / W)))
      const idx = (sy * w + sx) * 4
      const a = data[idx + 3] / 255
      for (let c = 0; c < 3; c++) {
        const pix = data[idx + c] * a + 255 * (1 - a)
        chw[c * H * W + y * W + x] = (pix / 255 - 0.5) / 0.5
      }
    }
  }
  return new TensorCtor('float32', chw, [1, 3, H, W])
}

// CTC greedy decode（PP-OCR 字典：index 0 为 blank，1..N 为字典字，末位 N+1 为空格）
function ctcDecode(data, dims, dict) {
  const C = dims[dims.length - 1], T = dims[dims.length - 2]
  let out = '', prev = -1, confSum = 0, confN = 0
  for (let t = 0; t < T; t++) {
    let best = 0, bv = -Infinity, sumExp = 0
    const rowOff = t * C
    for (let c = 0; c < C; c++) { const v = data[rowOff + c]; if (v > bv) { bv = v; best = c } }
    // 数值稳定的 softmax 置信度（近似：只对最大值附近求和太费，直接估算 max 概率）
    for (let c = 0; c < C; c++) { const d = data[rowOff + c] - bv; if (d > -40) sumExp += Math.exp(d) }
    const approxConf = 1 / Math.max(1, sumExp)
    if (best !== 0 && best !== prev) {
      if (best >= 1 && best <= dict.length) { out += dict[best - 1]; confSum += approxConf; confN++ }
      else if (best === dict.length + 1) out += ' '
    }
    prev = best
  }
  return { text: out.replace(/\s+/g, ' ').trim(), conf: confN ? confSum / confN : 0 }
}

let ort = null, session = null, dict = []

async function ensureSession() {
  if (session) return
  const ortPath = path.join(ocrDir, 'ort.node.cjs')
  const wasmPath = path.join(ocrDir, 'ort-wasm-simd.wasm')
  const modelPath = path.join(ocrDir, 'rec.onnx')
  const dictPath = path.join(ocrDir, 'ppocr_keys_v1.txt')
  for (const p of [ortPath, wasmPath, modelPath, dictPath]) {
    if (!fs.existsSync(p)) throw new Error('local-ocr files incomplete: ' + path.basename(p))
  }
  const require = createRequire(path.join(ocrDir, 'worker.cjs'))
  ort = require(ortPath)
  ort.env.wasm.wasmPaths = pathToFileURL(ocrDir + path.sep).href
  ort.env.wasm.numThreads = 1
  ort.env.wasm.proxy = false
  ort.env.logLevel = 'error'
  session = await ort.InferenceSession.create(new Uint8Array(fs.readFileSync(modelPath)), { executionProviders: ['wasm'] })
  dict = fs.readFileSync(dictPath, 'utf8').split(/\r?\n/).filter((l) => l.length > 0 || false)
}

async function recognizePng(filePath) {
  await ensureSession()
  const img = decodePng(fs.readFileSync(filePath))
  const segs = toLineSegments(img)
  if (!segs.length) return { text: '', conf: 0 }
  const parts = []
  let cSum = 0
  for (const s of segs) {
    const tensor = segmentToTensor(s, img, ort.Tensor)
    const out = await session.run({ [session.inputNames[0]]: tensor })
    const res = out[session.outputNames[0]]
    const r = ctcDecode(res.data, res.dims, dict)
    if (r.text) parts.push(r.text)
    cSum += r.conf
  }
  // 分段拼接去重重叠首字
  let merged = ''
  for (const p of parts) {
    if (!merged) { merged = p; continue }
    let overlap = 0
    for (let k = Math.min(3, merged.length, p.length); k >= 1; k--) {
      if (merged.endsWith(p.slice(0, k))) { overlap = k; break }
    }
    merged += p.slice(overlap)
  }
  return { text: merged.trim(), conf: parts.length ? cSum / parts.length : 0 }
}

process.stdout.write(JSON.stringify({ ready: true }) + '\n')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    void (async () => {
      let id = ''
      try {
        const req = JSON.parse(line)
        id = String(req.id || '')
        const r = await recognizePng(String(req.path || ''))
        process.stdout.write(JSON.stringify({ id, text: r.text, conf: Number(r.conf.toFixed(3)) }) + '\n')
      } catch (e) {
        process.stdout.write(JSON.stringify({ id, text: '', error: String(e?.message || e).slice(0, 160) }) + '\n')
      }
    })()
  }
})
process.stdin.on('end', () => process.exit(0))
