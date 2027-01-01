// 一次性资产生成脚本（正常 pnpm build 不需要运行它，也不访问网络）：
// 从 tldraw 3.15.6 官方资源拉取图标精灵 / 嵌入图标 / 字体 / 中文翻译，转成内联 data: URI 写入 src/offlineAssetUrls.ts。
// 作用：离线白板断网也拥有完整工具栏图标、中文提示与字体，不依赖 https://cdn.tldraw.com，也不触发预加载 decode 异常。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { iconTypes } from '../node_modules/tldraw/dist-esm/lib/ui/icon-types.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const BASE = 'https://cdn.tldraw.com/3.15.6'

async function fetchBuf(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`下载失败 ${res.status}: ${url}`)
  return Buffer.from(await res.arrayBuffer())
}

/** 从 0_merged.svg 中提取根下某个 id 对应的完整顶层元素（自闭合不入栈，正确处理嵌套 <g>） */
function extractById(svg, id) {
  const rootStart = svg.indexOf('>')
  const rootEnd = svg.lastIndexOf('</svg>')
  const body = svg.slice(rootStart + 1, rootEnd)
  const tagRe = /<(\/?)([a-zA-Z][\w:-]*)\b([^>]*)>/g
  let m
  while ((m = tagRe.exec(body))) {
    const closing = m[1] === '/'
    if (closing) continue
    const attrs = m[3] || ''
    const selfClose = /\/\s*>$/.test(m[0])
    const idMatch = /\bid="([^"]+)"/.exec(attrs)
    if (idMatch && idMatch[1] === id) {
      if (selfClose) return m[0]
      const startPos = m.index
      const sub = body.slice(startPos)
      let depth = 0
      const subRe = /<([a-zA-Z][\w:-]*)(\b[^>]*)>|<\/(\w+)\s*>/g
      let sm
      while ((sm = subRe.exec(sub))) {
        if (sm[1]) {
          if (!/\/\s*>$/.test(sm[0])) depth++
        } else {
          depth--
          if (depth === 0) return sub.slice(0, subRe.lastIndex)
        }
      }
      return null
    }
    // 非目标顶层节点：跳到它的结束标签之后（若成对）
    if (!selfClose) {
      const closeTag = `</${m[2]}>`
      const closeIdx = body.indexOf(closeTag, tagRe.lastIndex)
      if (closeIdx !== -1) tagRe.lastIndex = closeIdx + closeTag.length
    }
  }
  return null
}

console.log('1/4 拉取图标精灵 ...')
const mergedBuf = await fetchBuf(`${BASE}/icons/icon/0_merged.svg`)
const merged = mergedBuf.toString('utf8')
const icons = {}
let missing = []
for (const name of iconTypes) {
  const frag = extractById(merged, name)
  if (!frag) { missing.push(name); continue }
  const single = `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 30 30" fill="none">${frag}</svg>`
  icons[name] = 'data:image/svg+xml;utf8,' + encodeURIComponent(single)
}
if (missing.length) console.warn('未匹配到的图标（将回退默认）：', missing)
console.log(`图标 ${Object.keys(icons).length}/${iconTypes.length} 个已转为独立 data URI`)

console.log('2/4 拉取嵌入图标 ...')
const embedTypes = ['tldraw', 'figma', 'google_maps', 'val_town', 'codesandbox', 'codepen', 'scratch', 'youtube', 'google_calendar', 'google_slides', 'github_gist', 'replit', 'felt', 'spotify', 'vimeo', 'excalidraw', 'observable', 'desmos']
const embedIcons = {}
for (const t of embedTypes) {
  try {
    const buf = await fetchBuf(`${BASE}/embed-icons/${t}.png`)
    embedIcons[t] = 'data:image/png;base64,' + buf.toString('base64')
  } catch (e) {
    console.warn('嵌入图标跳过', t, String(e.message || e))
  }
}
console.log(`嵌入图标 ${Object.keys(embedIcons).length} 个`)

console.log('3/4 拉取字体 ...')
const fontFiles = {
  tldraw_mono: 'IBMPlexMono-Medium.woff2',
  tldraw_mono_italic: 'IBMPlexMono-MediumItalic.woff2',
  tldraw_mono_bold: 'IBMPlexMono-Bold.woff2',
  tldraw_mono_italic_bold: 'IBMPlexMono-BoldItalic.woff2',
  tldraw_serif: 'IBMPlexSerif-Medium.woff2',
  tldraw_serif_italic: 'IBMPlexSerif-MediumItalic.woff2',
  tldraw_serif_bold: 'IBMPlexSerif-Bold.woff2',
  tldraw_serif_italic_bold: 'IBMPlexSerif-BoldItalic.woff2',
  tldraw_sans: 'IBMPlexSans-Medium.woff2',
  tldraw_sans_italic: 'IBMPlexSans-MediumItalic.woff2',
  tldraw_sans_bold: 'IBMPlexSans-Bold.woff2',
  tldraw_sans_italic_bold: 'IBMPlexSans-BoldItalic.woff2',
  tldraw_draw: 'Shantell_Sans-Informal_Regular.woff2',
  tldraw_draw_italic: 'Shantell_Sans-Informal_Regular_Italic.woff2',
  tldraw_draw_bold: 'Shantell_Sans-Informal_Bold.woff2',
  tldraw_draw_italic_bold: 'Shantell_Sans-Informal_Bold_Italic.woff2',
}
const fonts = {}
for (const [key, file] of Object.entries(fontFiles)) {
  try {
    const buf = await fetchBuf(`${BASE}/fonts/${file}`)
    fonts[key] = 'data:font/woff2;base64,' + buf.toString('base64')
  } catch (e) {
    console.warn('字体跳过', key, String(e.message || e))
  }
}
console.log(`字体 ${Object.keys(fonts).length}/16 个`)

console.log('4/4 拉取简体中文翻译 ...')
const translations = { en: 'data:application/json,{}' }
try {
  const zh = await fetchBuf(`${BASE}/translations/zh-cn.json`)
  JSON.parse(zh.toString('utf8'))
  const uri = 'data:application/json;base64,' + zh.toString('base64')
  translations['zh-cn'] = uri
  translations['zh-CN'] = uri
  console.log('zh-cn 翻译已内联')
} catch (e) {
  console.warn('zh-cn 翻译拉取失败，保持默认英文回退：', String(e.message || e))
}

const out = `// 本文件由 scripts/build-offline-assets.mjs 自动生成（请勿手改）
// 所有图标 / 嵌入图标 / 字体 / 中文翻译均为内联 data: URI，软件离线断网可完整显示，不请求外部 CDN。
export const offlineAssetUrls = ${JSON.stringify({ icons, embedIcons, fonts, translations }, null, 2)}
`
fs.writeFileSync(path.join(root, 'src/offlineAssetUrls.ts'), out)
console.log('已写出 src/offlineAssetUrls.ts，大小', (out.length / 1024).toFixed(1), 'KB')
