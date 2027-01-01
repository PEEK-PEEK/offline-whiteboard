// 构建后同步到 Electron 软件目录(本机开发用;软件目录不存在则跳过)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const appDir = path.join(root, 'software', '离线白板', 'resources', 'app')
if (!fs.existsSync(appDir)) {
  console.log('[sync-software] 未找到软件资源目录,跳过(仅构建 dist)')
  process.exit(0)
}
fs.copyFileSync(path.join(root, 'dist', 'index.html'), path.join(appDir, 'index.html'))
fs.copyFileSync(path.join(root, 'main.js'), path.join(appDir, 'main.js'))
fs.copyFileSync(path.join(root, 'preload.js'), path.join(appDir, 'preload.js'))
fs.mkdirSync(path.join(appDir, 'agent'), { recursive: true })
fs.copyFileSync(path.join(root, 'agent', 'whiteboard-mcp.mjs'), path.join(appDir, 'agent', 'whiteboard-mcp.mjs'))
fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true })
for (const f of ['ai-companion-daemon.mjs', 'win-ocr-worker.ps1', 'ai-companion.mjs', 'local-ocr-installer.mjs', 'local-ocr-worker.mjs', 'browser-migrate-page.mjs', 'import-parser.cjs']) {
  fs.copyFileSync(path.join(root, 'scripts', f), path.join(appDir, 'scripts', f))
}
// 发布合规与用户文档(软件目录内保留一份,便于直接出库)
const swDir = path.join(root, 'software', '离线白板')
for (const [src, dst] of [
  [path.join(root, 'NOTICE.md'), path.join(swDir, 'NOTICE.md')],
  [path.join(root, 'LICENSE'), path.join(swDir, 'LICENSE-离线白板.txt')],
  [path.join(root, 'docs', '使用说明书.md'), path.join(swDir, '使用说明书.md')],
]) {
  if (fs.existsSync(src)) fs.copyFileSync(src, dst)
}
console.log('[sync-software] 已同步 index.html / main.js / preload.js / agent/whiteboard-mcp.mjs 与 scripts/ai-companion*、win-ocr-worker.ps1 到', appDir)
