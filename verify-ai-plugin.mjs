// 验证「离线白板 × DSH」插件:协议级(默认,隔离临时目录) + 活体端到端(--live)
//
// 默认模式(无需启动软件、不碰用户画布):
//   node verify-ai-plugin.mjs
//   在 %TEMP%\wb-ai-plugin-verify-* 建隔离 agent 目录,以 --dir 启动 MCP server,
//   验证 initialize/tools/list/read(summary/full)/revision 变更感知/写回命令队列/心跳与超时/AI 关闭报错。
//
// 活体模式(会新建并删除一块临时白板,不触碰用户真实白板;须先确认 9223 已释放):
//   $env:ELECTRON_RUN_AS_NODE=""; $env:CHROME_CRASHPAD_PIPE_NAME=""
//   & "F:\DSH\工作区\工程区\offline-whiteboard\software\离线白板\离线白板.exe" --remote-debugging-port=9223
//   node verify-ai-plugin.mjs --live
//   若 MCP 写入超时,先 read 确认是否已执行,不要盲目重试。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const LIVE = process.argv.includes('--live')
const CDP_PORT = Number(process.env.WB_CDP_PORT || 9223)
const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
const REAL_AGENT_DIR = path.join(APPDATA, '离线白板', 'agent')
// 与 DSH bundle cordis.patch.yml 指向的 MCP server 完全一致
const MCP_SERVER = path.join(__dirname, 'software', '离线白板', 'resources', 'app', 'agent', 'whiteboard-mcp.mjs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0, fail = 0
const expect = (name, got, want) => {
  let ok
  if (want instanceof RegExp) ok = want.test(String(got))
  else if (typeof want === 'function') ok = !!want(got)
  else ok = String(got) === String(want)
  ok ? pass++ : fail++
  console.log(`${ok ? '✓' : '✗'} ${name}: got=${typeof got === 'string' ? got.slice(0, 160) : JSON.stringify(got)}`)
}

// ---------- MCP stdio 客户端 ----------
function startMcp(dir) {
  const args = [MCP_SERVER]
  if (dir) args.push('--dir', dir)
  const server = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] })
  let buf = '', rpcId = 0
  const pending = new Map()
  server.stdout.on('data', (chunk) => {
    buf += chunk.toString()
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
      }
    }
  })
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++rpcId
    pending.set(id, { resolve, reject })
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const call = async (args) => {
    const res = await rpc('tools/call', { name: 'whiteboard_canvas', arguments: args })
    const text = (res.content || []).find((c) => c.type === 'text')?.text || ''
    let data = null
    try { data = JSON.parse(text) } catch {}
    return { isError: !!res.isError, text, data, raw: res }
  }
  return { server, rpc, call }
}

// ================= 协议级(隔离目录)验证 =================
async function runOffline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-ai-plugin-verify-'))
  fs.mkdirSync(path.join(dir, 'commands'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'results'), { recursive: true })
  const hbFile = path.join(dir, 'app-heartbeat.json')
  const { server, rpc, call } = startMcp(dir)
  try {
    const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-ai-plugin', version: '1.1' } })
    expect('initialize serverInfo.version', init.serverInfo?.version, '1.1.0')
    expect('initialize instructions 指向 whiteboard_canvas', init.instructions?.includes('whiteboard_canvas'), true)
    expect('initialize instructions 不含旧工具名', /whiteboard_get_canvas|whiteboard_get_image/.test(init.instructions || ''), false)
    const tl = await rpc('tools/list', {})
    expect('tools/list 单工具', tl.tools?.length, 1)
    expect('工具名', tl.tools?.[0]?.name, 'whiteboard_canvas')
    expect('工具描述含变更感知说明', tl.tools?.[0]?.description?.includes('changesSinceLastRead'), true)
    expect('工具参数向后兼容', Object.keys(tl.tools?.[0]?.inputSchema?.properties || {}).sort().join(','), 'action,include_connections,include_image,include_ink,items,mode,timeout_ms')

    const mk = (shapes, rev) => ({
      format: 'dsh-whiteboard-canvas-v1',
      revision: rev,
      exportedAt: new Date().toISOString(),
      board: { id: 'b-test', name: '测试白板' },
      viewport: { camera: { x: 0, y: 0, z: 1 } },
      summary: { totalShapes: shapes.length, texts: shapes.filter((s) => s.text) },
      shapes,
      ink: [],
      connections: [],
    })
    const s = (id, text) => ({ id, type: 'note', order: 1, bounds: { x: 0, y: 0, w: 100, h: 100 }, text })

    // 1) AI 关 / 无心跳时写回明确报错
    const offWrite = await call({ action: 'write', items: [{ op: 'note', text: 'should fail', x: 0, y: 0 }] })
    expect('AI 关/无心跳写回 isError', offWrite.isError, true)
    expect('AI 关/无心跳报错含开关提示', offWrite.text.includes('「AI 协作」开关未开启'), true)

    // 2) 无导出文件时读返回明确提示
    const noFile = await call({ mode: 'summary' })
    expect('无导出文件读报错', noFile.isError && noFile.text.includes('未找到画布导出文件'), true)

    // 3) 首次读 + 变更感知基线
    fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify(mk([s('a', 'A'), s('b', 'B'), s('c', 'C')], 'rev-aaa')))
    const r1 = await call({ mode: 'summary' })
    expect('summary 读成功', r1.isError, false)
    expect('summary 含 revision 指纹', r1.data?.revision, 'rev-aaa')
    expect('summary 含 _mcp.revision', r1.data?._mcp?.revision, 1)
    expect('首次读 bootstrap', r1.data?._mcp?.changesSinceLastRead?.bootstrap, true)
    expect('summary 不含 shapes/ink', r1.data?.shapes === undefined && r1.data?.ink === undefined, true)
    const r1b = await call({ mode: 'summary' })
    expect('同一导出重复读 revision 不变', r1b.data?._mcp?.revision, 1)
    expect('同一导出重复读 unchanged', r1b.data?._mcp?.changesSinceLastRead?.unchanged, true)

    const full = await call({})
    expect('full 含 desktop 路径 _mcp.source', full.data?._mcp?.source, path.join(dir, 'current.json'))
    expect('full 与 summary 共享 revision', full.data?._mcp?.revision, 1)

    // 4) 模拟用户删除 b、修改 a、新增 d 后重新导出
    fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify(mk([s('a', 'A2'), s('c', 'C'), s('d', 'D')], 'rev-bbb')))
    const r2 = await call({})
    expect('内容变化后 revision 递增', r2.data?._mcp?.revision, 2)
    expect('deletedShapeIds 准确', r2.data?._mcp?.changesSinceLastRead?.deletedShapeIds, ['b'])
    expect('changedShapeIds 准确', r2.data?._mcp?.changesSinceLastRead?.changedShapeIds, ['a'])
    expect('addedShapeIds 准确', r2.data?._mcp?.changesSinceLastRead?.addedShapeIds, ['d'])
    expect('previousRevision', r2.data?._mcp?.changesSinceLastRead?.previousRevision, 1)
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'mcp-revision.json'), 'utf8'))
    expect('mcp-revision.json 持久化 revision', state.revision, 2)

    // 5) 切换白板重置差异基线
    const other = mk([s('x', 'X')], 'rev-ccc')
    other.board = { id: 'b-other', name: '另一块白板' }
    fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify(other))
    const r3 = await call({ mode: 'summary' })
    expect('切换白板 revision 递增', r3.data?._mcp?.revision, 3)
    expect('切换白板重置差异基线 bootstrap', r3.data?._mcp?.changesSinceLastRead?.bootstrap, true)
    expect('切换白板 deletedShapeIds 为空', r3.data?._mcp?.changesSinceLastRead?.deletedShapeIds, [])

    // 6) 模拟 AI 开启(写心跳) + 模拟渲染层执行写回命令并回执
    fs.writeFileSync(hbFile, JSON.stringify({ pid: 99999, at: new Date().toISOString(), version: '1.2.0' }))
    const pollOnce = () => new Promise((resolve) => {
      const timer = setInterval(() => {
        const files = fs.existsSync(path.join(dir, 'commands')) ? fs.readdirSync(path.join(dir, 'commands')).filter((f) => f.endsWith('.json')) : []
        if (!files.length) return
        const cmdFile = path.join(dir, 'commands', files[0])
        try {
          const cmd = JSON.parse(fs.readFileSync(cmdFile, 'utf8'))
          const result = {
            id: cmd.id,
            ok: true,
            createdShapeIds: ['shape:mock-1'],
            updatedShapeIds: [],
            deletedShapeIds: [],
            message: '模拟写入 1 个形状',
          }
          fs.writeFileSync(path.join(dir, 'results', `${cmd.id}.json`), JSON.stringify(result))
          fs.unlinkSync(cmdFile)
          clearInterval(timer)
          resolve(cmd)
        } catch {}
      }, 60)
      setTimeout(() => { clearInterval(timer); resolve(null) }, 8000)
    })
    const writePromise = call({ action: 'write', items: [{ op: 'note', text: 'AI-NOTE', x: 10, y: 20 }] })
    const cmd = await pollOnce()
    expect('写回命令进入 commands 队列', !!cmd && cmd.action === 'write', true)
    expect('写回命令含 items', cmd?.items?.[0]?.op, 'note')
    const w1 = await writePromise
    expect('写回返回 ok', w1.isError === false && w1.data?.ok === true, true)
    expect('写回返回 createdShapeIds', w1.data?.createdShapeIds, ['shape:mock-1'])
    expect('写回 _note 提醒 Ctrl+Z 与静默导出', w1.data?._note?.includes('Ctrl+Z') && w1.data?._note?.includes('1.5'), true)

    // 7) 心跳过期后写回报错
    fs.writeFileSync(hbFile, JSON.stringify({ pid: 99999, at: new Date(Date.now() - 60000).toISOString() }))
    const stale = await call({ action: 'write', items: [{ op: 'note', text: 'stale', x: 0, y: 0 }] })
    expect('心跳过期写回报错', stale.isError && stale.text.includes('心跳年龄'), true)

    // 8) 超时路径:命令撤回(不残留 commands 文件)
    fs.writeFileSync(hbFile, JSON.stringify({ pid: 99999, at: new Date().toISOString() }))
    const timeout = await call({ action: 'write', timeout_ms: 2000, items: [{ op: 'note', text: 'timeout', x: 0, y: 0 }] })
    expect('超时报错', timeout.isError && timeout.text.includes('等待离线白板响应超时'), true)
    expect('超时后命令队列已撤回', fs.readdirSync(path.join(dir, 'commands')).filter((f) => f.endsWith('.json')).length, 0)
  } finally {
    server.kill()
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

// ================= 活体端到端(临时白板,需 9223 已释放) =================
async function runLive() {
  const hbFile = () => path.join(REAL_AGENT_DIR, 'app-heartbeat.json')
  const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && (t.url.includes('index.html') || t.url.includes('离线白板')))
  if (!page) throw new Error(`CDP ${CDP_PORT} 未找到白板页面`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let seq = 0
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id !== id) return
      ws.removeEventListener('message', onMsg)
      m.error ? reject(new Error(m.error.message)) : resolve(m.result)
    }
    ws.addEventListener('message', onMsg)
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evalJs = async (expression, awaitPromise = false) => {
    const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result?.value
  }
  const { server, rpc, call } = startMcp()

  const originalBoards = await evalJs(`localStorage.getItem('dsh-boards-v1')`)
  const originalAgent = await evalJs(`localStorage.getItem('dsh-agent-enabled-v1')`)
  console.log('原白板列表:', originalBoards, '| 原开关:', originalAgent)
  try {
    // 确保 AI 关,验证关时写回报错
    await evalJs(`localStorage.setItem('dsh-agent-enabled-v1','0'), 'ok'`)
    await evalJs(`location.reload(), 'ok'`)
    await sleep(4500)
    await evalJs(`document.querySelector('[data-testid="dsh-board-btn"]').click(), 'ok'`)
    await sleep(300)
    expect('AI 关时显示', await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.textContent`), 'AI 协作：关')
    expect('AI 关时无心跳', fs.existsSync(hbFile()), false)
    const offWrite = await call({ action: 'write', items: [{ op: 'note', text: 'should fail', x: 0, y: 0 }] })
    expect('AI 关时写回明确报错', offWrite.isError && offWrite.text.includes('「AI 协作」开关未开启'), true)

    // 新建临时测试白板(仅此板写回)
    await evalJs(`document.querySelector('[data-testid="dsh-new-board"]').click(), 'ok'`)
    await sleep(600)
    const created = JSON.parse(await evalJs(`localStorage.getItem('dsh-boards-v1')`))
    const tmpBoard = created[created.length - 1]
    console.log('临时白板:', JSON.stringify(tmpBoard))
    await evalJs(`(() => { const ed = window.__editor; if (!ed) return 'no-editor'; ed.createShape({ type: 'note', x: 0, y: 0, props: { richText: { type:'doc', content:[{type:'paragraph',content:[{type:'text',text:'USER-KEEP'}]}] } } }); return 'ok' })()`)
    await sleep(300)

    // 开启 AI 协作
    await evalJs(`(() => { if (!document.querySelector('[data-testid="dsh-board-panel"]')) document.querySelector('[data-testid="dsh-board-btn"]').click(); return 'ok' })()`)
    await sleep(200)
    await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]').click(), 'ok'`)
    await sleep(4500)
    expect('开启后心跳存在', fs.existsSync(hbFile()), true)
    expect('开关持久化', await evalJs(`localStorage.getItem('dsh-agent-enabled-v1')`), '1')

    const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-ai-plugin', version: '1.1' } })
    expect('initialize serverInfo.version', init.serverInfo?.version, '1.1.0')
    const r1 = await call({ mode: 'summary' })
    expect('summary 读临时白板', r1.data?.board?.name, tmpBoard.name)
    expect('顶层 revision 指纹', r1.data?.revision, /^rev-[0-9a-f]{16}$/)
    expect('_mcp.revision 整数', Number.isInteger(r1.data?._mcp?.revision), true)
    const rev1 = r1.data._mcp.revision

    const r1b = await call({ mode: 'summary' })
    expect('同一导出重复读 revision 不变', r1b.data?._mcp?.revision, rev1)
    expect('同一导出重复读 unchanged', r1b.data?._mcp?.changesSinceLastRead?.unchanged, true)

    const w1 = await call({
      action: 'write',
      items: [
        { op: 'note', text: 'AI-NOTE-1', x: 300, y: 100, color: 'orange' },
        { op: 'shape', shape: 'rectangle', x: 300, y: 340, w: 160, h: 80, text: 'AI-BOX' },
        { op: 'stroke', color: 'blue', size: 'm', points: [[300, 500, 0.3], [360, 470, 0.9], [420, 500, 0.3]] },
      ],
    })
    expect('写入 note/shape/stroke 成功', w1.isError === false && w1.data?.ok === true, true)
    const createdIds = w1.data?.createdShapeIds || []
    expect('返回 createdShapeIds', createdIds.length >= 3, true)
    const noteId = createdIds[0]

    await sleep(3200)
    const r2 = await call({})
    expect('写入后 revision 递增', r2.data?._mcp?.revision > rev1, true)
    expect('addedShapeIds 含新写入 id', createdIds.every((id) => r2.data?._mcp?.changesSinceLastRead?.addedShapeIds?.includes(id)), true)
    expect('full 含 AI-NOTE-1', (r2.data?.shapes || []).some((s) => s.text?.includes('AI-NOTE-1')), true)
    expect('full 含 USER-KEEP', (r2.data?.shapes || []).some((s) => s.text?.includes('USER-KEEP')), true)
    const rev2 = r2.data._mcp.revision

    const w2 = await call({ action: 'write', items: [{ op: 'update', id: noteId, text: 'AI-NOTE-UPDATED', color: 'green' }] })
    expect('update 成功', w2.isError === false && w2.data?.ok === true, true)
    await sleep(3200)
    const r3 = await call({ mode: 'summary' })
    expect('update 后 revision 递增', r3.data?._mcp?.revision > rev2, true)
    expect('changedShapeIds 含被更新 id', r3.data?._mcp?.changesSinceLastRead?.changedShapeIds?.includes(noteId), true)
    const rev3 = r3.data._mcp.revision

    const w3 = await call({ action: 'write', items: [{ op: 'delete', ids: [createdIds[1]] }] })
    expect('delete 成功', w3.isError === false && w3.data?.ok === true, true)
    await sleep(3200)
    const r4 = await call({ mode: 'summary' })
    expect('delete 后 revision 递增', r4.data?._mcp?.revision > rev3, true)
    expect('deletedShapeIds 含被删 id', r4.data?._mcp?.changesSinceLastRead?.deletedShapeIds?.includes(createdIds[1]), true)

    // clear_agent 仅用于临时白板:不删用户形状
    const w4 = await call({ action: 'write', items: [{ op: 'clear_agent' }] })
    expect('临时白板 clear_agent 成功', w4.isError === false && w4.data?.ok === true, true)
    await sleep(3200)
    const r5 = await call({})
    expect('clear_agent 保留用户形状 USER-KEEP', (r5.data?.shapes || []).some((s) => s.text?.includes('USER-KEEP')), true)
    expect('clear_agent 清掉 AI-NOTE-UPDATED', !(r5.data?.shapes || []).some((s) => s.text?.includes('AI-NOTE-UPDATED')), true)

    // Ctrl+Z 一步撤销
    const w5 = await call({ action: 'write', items: [{ op: 'note', text: 'UNDO-ME', x: 600, y: 100 }] })
    expect('撤销测试写入成功', w5.isError === false && (w5.data?.createdShapeIds?.length || 0) === 1, true)
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, modifiers: 2 })
    await sleep(3200)
    const r6 = await call({})
    expect('Ctrl+Z 一步撤销', !(r6.data?.shapes || []).some((s) => s.text?.includes('UNDO-ME')), true)

    // 关闭 AI 开关并验证心跳删除、写回报错
    await evalJs(`(() => { if (!document.querySelector('[data-testid="dsh-board-panel"]')) document.querySelector('[data-testid="dsh-board-btn"]').click(); return 'ok' })()`)
    await sleep(200)
    await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]').click(), 'ok'`)
    await sleep(1200)
    expect('关闭后心跳删除', fs.existsSync(hbFile()), false)
    const offWrite2 = await call({ action: 'write', items: [{ op: 'note', text: 'should fail 2', x: 0, y: 0 }] })
    expect('关闭后写回再次明确报错', offWrite2.isError && offWrite2.text.includes('「AI 协作」开关未开启'), true)
  } finally {
    try {
      await evalJs(`localStorage.setItem('dsh-boards-v1', ${JSON.stringify(originalBoards || '[]')}), 'ok'`)
      if (originalAgent === null) await evalJs(`localStorage.removeItem('dsh-agent-enabled-v1'), 'ok'`)
      else await evalJs(`localStorage.setItem('dsh-agent-enabled-v1', ${JSON.stringify(originalAgent)}), 'ok'`)
      await evalJs(`location.reload(), 'ok'`)
      await sleep(4500)
      await evalJs(`document.querySelector('[data-testid="dsh-board-btn"]').click(), 'ok'`)
      await sleep(200)
      console.log('复原后 AI 开关:', await evalJs(`document.querySelector('[data-testid="dsh-agent-toggle"]')?.textContent`))
    } catch (err) {
      console.error('复原失败:', String(err))
    }
    server.kill()
    ws.close()
  }
}

console.log(LIVE ? '=== 活体端到端模式(--live, 临时白板) ===' : '=== 协议级隔离模式(默认, 不依赖活实例) ===')
await (LIVE ? runLive() : runOffline())
console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
