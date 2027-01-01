// 本地离线识字组件安装器（可选下载，默认不随软件打包）
// - 纯 Node 内置模块实现：zlib 解 tgz + 20 行 tar 解析（拒绝路径穿越），事务式 staging 目录原子替换安装。
// - 源地址全部固定白名单（npmmirror 官方 npm 镜像与 hf-mirror 开源模型镜像），不接受调用方传入任意 URL（防 SSRF）。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export const LOCAL_OCR_VERSION = '1.0.0-ppocrv4-ort1.17.3'

export const LOCAL_OCR_SOURCES = Object.freeze({
  ortWebTgz: 'https://registry.npmmirror.com/onnxruntime-web/-/onnxruntime-web-1.17.3.tgz',
  ortCommonTgz: 'https://registry.npmmirror.com/onnxruntime-common/-/onnxruntime-common-1.17.3.tgz',
  recModelOnnx: 'https://hf-mirror.com/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx',
  dictTxt: 'https://hf-mirror.com/pitapo/rapidocr/resolve/main/paddle/PP-OCRv4/rec/ch_PP-OCRv4_rec_infer/ppocr_keys_v1.txt',
})

export const LOCAL_OCR_REQUIRED_FILES = Object.freeze([
  'ort.node.cjs',
  'ort-wasm-simd.wasm',
  'rec.onnx',
  'ppocr_keys_v1.txt',
  'node_modules/onnxruntime-common/package.json',
])

export function isLocalOcrInstalled(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) return false
  for (const rel of LOCAL_OCR_REQUIRED_FILES) {
    try {
      const p = path.join(targetDir, rel)
      if (!fs.existsSync(p) || fs.statSync(p).size <= 0) return false
    } catch { return false }
  }
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(targetDir, 'install.json'), 'utf8'))
    if (meta.version !== LOCAL_OCR_VERSION) return false
  } catch { return false }
  return true
}

async function fetchBuffer(url, expectedMinBytes, expectedMaxBytes, onProgress, timeoutMs = 90000) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}: ${url.split('/')[2]}`)
  const totalHeader = Number(res.headers.get('content-length') || 0)
  const total = totalHeader > 0 ? totalHeader : 0
  const chunks = []
  let received = 0
  const reader = res.body.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(Buffer.from(value))
        received += value.length
        if (received > expectedMaxBytes) throw new Error('下载体积超出安全上限')
        if (onProgress) onProgress(received, total)
      }
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  const buf = Buffer.concat(chunks, received)
  if (buf.length < expectedMinBytes) throw new Error(`下载文件不完整（${buf.length} 字节）`)
  return buf
}

/** 事务式安装到 targetDir：先完整下载解压到同级 staging 目录，全部校验通过后原子替换 */
export async function installLocalOcr(targetDir, onProgress) {
  const parent = path.dirname(targetDir)
  fs.mkdirSync(parent, { recursive: true })
  const staging = path.join(parent, `.local-ocr-staging-${process.pid}-${Date.now()}`)
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(path.join(staging, 'node_modules', 'onnxruntime-common'), { recursive: true })

  const report = (phase, percent, message) => { try { onProgress?.({ phase, percent, message }) } catch {} }

  try {
    report('runtime', 2, '下载本地推理运行时（1/3）…')
    const ortWebTgz = await fetchBuffer(LOCAL_OCR_SOURCES.ortWebTgz, 1 * 1024 * 1024, 60 * 1024 * 1024, (r, t) => {
      report('runtime', Math.min(24, Math.round((r / Math.max(1, t || 15 * 1048576)) * 24)), '下载本地推理运行时（1/3）…')
    })
    report('extract', 26, '解压 WASM 推理引擎…')
    const rawWeb = zlib.gunzipSync(ortWebTgz, { maxOutputLength: 200 * 1024 * 1024 })
    // 精确提取到固定文件名，避免目录层级混淆
    extractSingleFile(rawWeb, 'package/dist/ort.node.min.js', path.join(staging, 'ort.node.cjs'))
    extractSingleFile(rawWeb, 'package/dist/ort-wasm-simd.wasm', path.join(staging, 'ort-wasm-simd.wasm'))

    report('common', 30, '下载运行时依赖库（2/3）…')
    const ortCommonTgz = await fetchBuffer(LOCAL_OCR_SOURCES.ortCommonTgz, 5000, 5 * 1024 * 1024, null)
    const rawCommon = zlib.gunzipSync(ortCommonTgz, { maxOutputLength: 50 * 1024 * 1024 })
    const cmDir = path.join(staging, 'node_modules', 'onnxruntime-common')
    fs.mkdirSync(cmDir, { recursive: true })
    extractTarEntriesToPackage(rawCommon, cmDir)

    report('model', 35, '下载本地文字识别模型（3/3，约 10MB）…')
    const modelBuf = await fetchBuffer(LOCAL_OCR_SOURCES.recModelOnnx, 5 * 1024 * 1024, 30 * 1024 * 1024, (r, t) => {
      report('model', Math.min(92, Math.round(35 + (r / Math.max(1, t || 10857958)) * 57)), '下载本地文字识别模型（3/3，约 10MB）…')
    })
    fs.writeFileSync(path.join(staging, 'rec.onnx'), modelBuf)

    report('dict', 94, '下载字符字典…')
    const dictRes = await fetch(LOCAL_OCR_SOURCES.dictTxt, { signal: AbortSignal.timeout(30000) })
    if (!dictRes.ok) throw new Error('字典下载失败 HTTP ' + dictRes.status)
    const dictText = await dictRes.text()
    const dictLines = dictText.split(/\r?\n/).filter(Boolean)
    if (dictLines.length !== 6623) throw new Error('字典格式校验失败（行数 ' + dictLines.length + '）')
    fs.writeFileSync(path.join(staging, 'ppocr_keys_v1.txt'), dictLines.join('\n') + '\n', 'utf8')

    fs.writeFileSync(path.join(staging, 'install.json'), JSON.stringify({
      version: LOCAL_OCR_VERSION,
      installedAt: new Date().toISOString(),
      license: { model: 'PaddleOCR Apache-2.0', runtime: 'onnxruntime MIT' },
    }, null, 2), 'utf8')

    if (!isLocalOcrInstalled(staging)) throw new Error('安装自检未通过（关键文件缺失）')

    report('finalize', 98, '正在启用本地离线识字…')
    // 原子切换：先备份旧目录名，替换后删除旧目录；失败尽力还原
    const backupOld = targetDir + '.old-' + Date.now()
    let hadOld = false
    try {
      if (fs.existsSync(targetDir)) { fs.renameSync(targetDir, backupOld); hadOld = true }
      fs.renameSync(staging, targetDir)
      if (hadOld) fs.rmSync(backupOld, { recursive: true, force: true })
    } catch (swapErr) {
      if (hadOld && !fs.existsSync(targetDir) && fs.existsSync(backupOld)) {
        try { fs.renameSync(backupOld, targetDir) } catch {}
      }
      throw swapErr
    }

    report('done', 100, '本地离线识字已安装完成')
    return { ok: true, version: LOCAL_OCR_VERSION, dir: targetDir }
  } catch (err) {
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch {}
    const msg = String(err?.message || err)
    report('error', 0, '安装失败：' + msg)
    return { ok: false, error: msg }
  }
}

function extractSingleFile(tarBuf, exactName, destPath) {
  let off = 0
  while (off + 512 <= tarBuf.length) {
    const h = tarBuf.subarray(off, off + 512)
    if (h[0] === 0) break
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const size = parseInt(h.subarray(124, 136).toString('utf8').trim() || '0', 8) || 0
    const type = String.fromCharCode(h[156])
    if ((type === '0' || type === '\0') && name === exactName) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true })
      fs.writeFileSync(destPath, tarBuf.subarray(off + 512, off + 512 + size))
      return true
    }
    off += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error('tar 包内缺少预期文件：' + exactName)
}

function extractTarEntriesToPackage(tarBuf, pkgDestDir) {
  let off = 0
  let count = 0
  while (off + 512 <= tarBuf.length) {
    const h = tarBuf.subarray(off, off + 512)
    if (h[0] === 0) break
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const size = parseInt(h.subarray(124, 136).toString('utf8').trim() || "0", 8) || 0
    const type = String.fromCharCode(h[156])
    const body = tarBuf.subarray(off + 512, off + 512 + size)
    off += 512 + Math.ceil(size / 512) * 512
    if (type !== '0' && type !== '\0') continue
    if (name !== 'package/package.json' && !name.startsWith('package/dist/cjs/')) continue
    const rel = name.slice('package/'.length)
    if (!rel || rel.includes('..') || rel.includes('\\')) continue
    const out = path.join(pkgDestDir, rel)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    fs.writeFileSync(out, body)
    count++
  }
  if (!count) throw new Error('onnxruntime-common 包解压为空')
}

export function removeLocalOcr(targetDir) {
  fs.rmSync(targetDir, { recursive: true, force: true })
  return { ok: true }
}
