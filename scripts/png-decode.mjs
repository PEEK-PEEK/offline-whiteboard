// 纯 Node PNG 解码（8-bit RGB / RGBA 非隔行），用于直接读取 Page.captureScreenshot 的真实屏幕像素
import zlib from 'node:zlib'
export function decodePng(buf) {
  let pos = 8
  let w = 0, h = 0, colorType = 6
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); colorType = data[9]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += 12 + len
  }
  const bpp = colorType === 2 ? 3 : 4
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
      let v
      if (filter === 0) v = val
      else if (filter === 1) v = val + a
      else if (filter === 2) v = val + b
      else if (filter === 3) v = val + ((a + b) >> 1)
      else {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c)
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
        v = val + pr
      }
      cur[x] = v & 255
    }
    for (let x = 0; x < w; x++) {
      out[(y * w + x) * 4] = cur[x * bpp]
      out[(y * w + x) * 4 + 1] = cur[x * bpp + 1]
      out[(y * w + x) * 4 + 2] = cur[x * bpp + 2]
      out[(y * w + x) * 4 + 3] = bpp === 4 ? cur[x * bpp + 3] : 255
    }
    prev.set(cur)
  }
  return { w, h, data: out }
}

export function makeCounter(buf, clipX, clipY, clipW, clipH) {
  const img = decodePng(buf)
  return (sx, sy, rad = 2) => {
    const lx = Math.round(sx - clipX), ly = Math.round(sy - clipY)
    // 只认连续垂直厚度 >=3px 的深色墨迹（忽略点阵/细网格线等 1px 干扰）
    let count = 0
    const radY = Math.max(rad, 6)
    for (let y = Math.max(0, ly - radY); y <= Math.min(img.h - 1, ly + radY - 2); y++) {
      for (let x = Math.max(0, lx - rad); x <= Math.min(img.w - 1, lx + rad); x++) {
        const i0 = (y * img.w + x) * 4
        const i1 = ((y + 1) * img.w + x) * 4
        const i2 = ((y + 2) * img.w + x) * 4
        if (img.data[i0] + img.data[i0+1] + img.data[i0+2] < 640 && img.data[i1] + img.data[i1+1] + img.data[i1+2] < 640 && img.data[i2] + img.data[i2+1] + img.data[i2+2] < 640) count++
      }
    }
    return { dark: count, area: 1 }
  }
}
