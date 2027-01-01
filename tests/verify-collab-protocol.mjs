// P2P 协同协议层纯 Node 单元测试（不依赖 Electron/CDP，秒级完成）
// 覆盖：邀请码含换行/空格/前后散文粘贴、错误类型识别、中文错误提示、UTF-8 字节分块与乱序/重复重组、畸形参数不崩、diff 合并。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(__dirname)
const require = createRequire(import.meta.url)
const ts = require('typescript')

const outFile = path.join(os.tmpdir(), `dsh-collab-protocol-${process.pid}-${Date.now()}.mjs`)
const tsSource = fs.readFileSync(path.join(ROOT, 'src', 'collab', 'protocol.ts'), 'utf8')
const jsOut = ts.transpileModule(tsSource, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText
fs.writeFileSync(outFile, jsOut, 'utf8')

let pass = 0, fail = 0
function expect(name, cond, detail = '') {
  if (cond) { pass++; console.log(`✓ ${name}`) }
  else { fail++; console.log(`✗ ${name} ${detail}`) }
}

try {
  const P = await import(pathToFileURL(outFile).href)

  // 1. 邀请码与应答码编码解码往返 + 模拟微信折行/空格/前后中文散文粘贴
  const sdp = 'v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' + 'a= candidate:测试候选行 example\r\n'.repeat(40)
  const code = await P.encodeSignal({ type: 'offer', sdp })
  expect('encodeSignal 生成 WBI1 前缀邀请码', code.startsWith('WBI1'), code.slice(0, 20))

  const body = code.slice(6)
  const messy = `房主发给你啦：\nWBI1Z-\n${body.slice(0, 120)}\n  ${body.slice(120, 310)}\n${body.slice(310)}  （点上面复制）`
  const dec = await P.decodeSignal(messy, 'offer')
  expect('含换行/空格/前后中文说明的粘贴码仍能完整解码出 SDP', dec.sdp === sdp)

  // 全角连字符与全角空格容错
  const fullwidthMessy = `　${code.slice(0, 5).replace('-', '－')}${code.slice(5, 200)}　${code.slice(200)}`
  const dec2 = await P.decodeSignal(fullwidthMessy, 'offer')
  expect('含全角空格与全角连字符的代码也能解码', dec2.sdp === sdp)

  // 2. 错误类型与畸形代码给中文提示
  let errKind = ''
  try { await P.decodeSignal(code, 'answer') } catch (e) { errKind = e.message }
  expect('把邀请码当应答码解析时给明确中文类型提示', errKind.includes('应答码') && errKind.includes('WBA1'), errKind)

  let errBad = ''
  try { await P.decodeSignal('WBI1Z-not-valid-base64-gzip!!!', 'offer') } catch (e) { errBad = e.message }
  expect('损坏代码抛中文提示而非英文 DOMException 原文', /[\u4e00-\u9fff]/.test(errBad) && !/atob|base64/i.test(errBad), errBad)

  // 3. 分块按 UTF-8 字节切分：大段中文+引号转义时每条线上消息都 <20KB，乱序+重复仍能准确重组
  const bigObj = { t: 'diff', sessionId: 'sess-test', payload: ('汉字内容"带引号"\\反斜杠与🎨emoji'.repeat(1000)) }
  const sent = []
  const mockCh = {
    readyState: 'open',
    send(s) {
      const bytes = Buffer.byteLength(s, 'utf8')
      if (bytes >= 20000) throw new Error('wire message exceeds safe byte limit: ' + bytes)
      sent.push(s)
    },
  }
  const okSend = P.sendCollabJson(mockCh, bigObj)
  expect('大段中文 JSON 发送成功且拆分为多片', okSend === true && sent.length > 3, `sent=${sent.length}`)

  // 乱序 + 重复分片投递给重组器
  let received = null
  const receive = P.createInboundReassembler((m) => { received = m })
  const shuffled = sent.map((s, i) => ({ s, r: Math.random() })).sort((a, b) => a.r - b.r).map(x => x.s)
  for (const s of shuffled) receive(s)
  // 重复发一遍所有分片（已完成后也应忽略或安全忽略）
  for (const s of sent) receive(s)
  expect('乱序 + 重复分片下重组出完全一致的原始消息', received && JSON.stringify(received) === JSON.stringify(bigObj))

  // 4. 畸形重组参数不抛未捕获异常、不触发回调
  let threw = false
  try {
    receive(JSON.stringify({ t: '__chunk', id: 'bad1', n: 2.5, i: 0, p: 'aa' }))
    receive(JSON.stringify({ t: '__chunk', id: 'bad2', n: 3, i: -1, p: 'aa' }))
    receive(JSON.stringify({ t: '__chunk', id: 'bad3', n: 99999999, i: 0, p: 'aa' }))
    receive(JSON.stringify({ t: '__chunk', id: 'bad4', n: 3, i: 1.5, p: 'aa' }))
    receive('not json at all')
  } catch { threw = true }
  expect('非整数/负数/超大分片参数与垃圾字符串均不抛异常', threw === false)
  receive.dispose()

  // 5. 未打开通道 sendCollabJson 返回 false
  const okClosed = P.sendCollabJson({ readyState: 'closed', send() { throw new Error('should not send') } }, bigObj)
  expect('通道关闭时 sendCollabJson 返回 false 而不抛异常', okClosed === false)

  // 6. mergeLooseDiffs 合并语义
  const m1 = P.mergeLooseDiffs(
    { added: { a: { v: 1 } }, updated: {}, removed: {} },
    { updated: { a: [{ v: 1 }, { v: 2 }] }, added: {}, removed: {} },
  )
  expect('mergeLooseDiffs 新增后再修改保持单条 added 最新值', m1.added?.a?.v === 2 && Object.keys(m1.updated || {}).length === 0)
} catch (e) {
  fail++
  console.error('协议测试未捕获异常:', e)
} finally {
  try { fs.unlinkSync(outFile) } catch {}
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
process.exit(fail ? 1 : 0)
