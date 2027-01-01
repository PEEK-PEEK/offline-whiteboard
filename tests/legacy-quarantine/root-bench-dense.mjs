const list = await (await fetch('http://127.0.0.1:9223/json/list')).json()
const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
let seq = 0; const pend = new Map()
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.method === 'Runtime.exceptionThrown') console.log('PAGE EXC', JSON.stringify(m.params.exceptionDetails).slice(0, 400)); if (m.id != null && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } })
const send = (method, params = {}) => Promise.race([new Promise((r) => { const i = ++seq; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) }), new Promise((r) => setTimeout(() => r({ timeout: true, method }), 9000))])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function ev(expr, awaitPromise = true) {
  const m = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
  if (m.timeout) return 'TIMEOUT'
  if (!m.result) { console.log('RAW ERR', JSON.stringify(m).slice(0, 200)); return 'ERR' }
  if (m.result.exceptionDetails) { console.log('PAGE EXC', JSON.stringify(m.result.exceptionDetails).slice(0, 400)); return 'EXC' }
  return m.result.result?.value
}
const J = async (e, a = true) => { const v = await ev(e, a); try { return JSON.parse(v) } catch { console.log('BAD JSON', String(v).slice(0, 120)); return null } }
const mouse = (type, x, y, buttons = 0) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? (buttons ? 'left' : 'none') : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 })
async function focusPage() { await send('Page.bringToFront'); try { await send('Emulation.setFocusEmulationEnabled', { enabled: true }) } catch {}; await sleep(200) }
await send('Runtime.enable'); await focusPage()
const savedB = await ev(`localStorage.getItem('dsh-boards-v1')`, false)
const N = Number(process.argv[2] || 400)
await ev(`(()=>{if(!document.querySelector('[data-testid="dsh-board-panel"]'))window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'}));return 'ok'})()`, false); await sleep(250)
await ev(`document.querySelector('[data-testid="dsh-new-board"]').click(),'ok'`, false); await sleep(2500)
const temp = JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`, false)).slice(-1)[0]
console.log('temp board', temp.id)
// create dense strokes
const created = await ev(`(()=>{const e=window.__editor;const W=1000,H=700;const vp=e.getViewportScreenBounds();const fit=Math.min(vp.w/(W+180),vp.h/(H+180));e.setCamera({x:vp.w/2-500*fit,y:vp.h/2-350*fit,z:fit},{force:true,animation:{duration:0}});let seed=1234567;const rnd=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296};const shapes=[];const colors=['black','blue','red','green','orange','violet','grey','light-red','light-blue','light-green','light-violet'];for(let s=0;s<${N};s++){let x=60+rnd()*(W-120),y=60+rnd()*(H-120),ang=rnd()*Math.PI*2,turn=(rnd()-0.5)*1.4;const pts=[];let minX=1e9,minY=1e9;for(let i=0;i<70;i++){const step=9+rnd()*26;if(rnd()<0.12)turn=(rnd()-0.5)*2.6;ang+=turn*0.35+(rnd()-0.5)*0.5;x+=Math.cos(ang)*step;y+=Math.sin(ang)*step;if(x<20||x>W-20){ang=Math.PI-ang;x=Math.max(20,Math.min(W-20,x))}if(y<20||y>H-20){ang=-ang;y=Math.max(20,Math.min(H-20,y))}pts.push({x,y,z:0.25+0.6*Math.max(0,Math.sin(i/9+s))});if(x<minX)minX=x;if(y<minY)minY=y}shapes.push({type:'draw',x:minX,y:minY,props:{color:colors[s%colors.length],size:s%3===0?'l':'m',dash:'draw',isPen:true,isComplete:true,isClosed:false,scale:1.2+rnd()*0.4,fill:'none',segments:[{type:'free',points:pts.map(p=>({x:p.x-minX,y:p.y-minY,z:p.z}))}]}})}const t0=performance.now();e.run(()=>e.createShapes(shapes),{history:'ignore'});return JSON.stringify({n:e.getCurrentPageShapes().length,ms:+(performance.now()-t0).toFixed(1),zoom:+fit.toFixed(3)})})()`, false)
console.log('created', created)
await sleep(1200)
const measureRaf = `new Promise((resolve)=>{const t0=performance.now();let last=t0;const gaps=[];function tick(t){gaps.push(t-last);last=t;if(t-t0<1800)requestAnimationFrame(tick);else{gaps.shift();gaps.sort((a,b)=>a-b);const s=gaps.reduce((a,b)=>a+b,0);resolve(JSON.stringify({fps:+(1000*gaps.length/s).toFixed(1),avg:+(s/gaps.length).toFixed(2),p50:+gaps[Math.floor(gaps.length*.5)].toFixed(1),p95:+gaps[Math.floor(gaps.length*.95)].toFixed(1),max:+gaps[gaps.length-1].toFixed(1)}))}}requestAnimationFrame(tick)})`
const anim = (kind) => `new Promise((resolve)=>{const e=window.__editor;const cam0=e.getCamera();const t0=performance.now();let last=t0;const gaps=[];function tick(t){gaps.push(t-last);last=t;const dt=t-t0;if('${kind}'==='pan')e.setCamera({x:cam0.x+Math.sin(dt/240)*90,y:cam0.y,z:cam0.z},{immediate:true});else e.setCamera({x:cam0.x,y:cam0.y,z:cam0.z*(1+0.15*Math.sin(dt/240))},{immediate:true});if(dt<2000)requestAnimationFrame(tick);else{e.setCamera(cam0,{immediate:true});gaps.shift();gaps.sort((a,b)=>a-b);const s=gaps.reduce((a,b)=>a+b,0);resolve(JSON.stringify({fps:+(1000*gaps.length/s).toFixed(1),p95:+gaps[Math.floor(gaps.length*.95)].toFixed(1),max:+gaps[gaps.length-1].toFixed(1)}))}}requestAnimationFrame(tick)})`
const startRec = `(()=>{window.__rec={raf:[]};const t0=performance.now();let last=t0;function tick(t){window.__rec.raf.push(t-last);last=t;if(performance.now()-t0<20000)requestAnimationFrame(tick)}requestAnimationFrame(tick);if(window.__inkCanvasResetStats)window.__inkCanvasResetStats();return 'ok'})()`
const stopRec = `(()=>{const g=window.__rec.raf.slice();window.__rec.raf=[];if(g.length>1)g.shift();g.sort((a,b)=>a-b);const s=g.reduce((a,b)=>a+b,0);return JSON.stringify({frames:g.length,avg:+(s/g.length).toFixed(1),p50:+g[Math.floor(g.length*.5)].toFixed(1),p95:+g[Math.floor(g.length*.95)].toFixed(1),max:+g[g.length-1].toFixed(1)})})()`
const statsExpr = `(()=>{const e=window.__editor;let masked=0,eraseShapes=0,eraseStrokes=0,erasePts=0;for(const sh of e.getCurrentPageShapes()){if(sh.meta?.dshMasks?.length)masked++;if(sh.type==='dsh-erase'){eraseShapes++;try{const o=JSON.parse(sh.props.data);eraseStrokes+=o.strokes.length;for(const s of o.strokes)erasePts+=s.pts.length/2}catch{}}}return JSON.stringify({shapes:e.getCurrentPageShapes().length,masked,eraseShapes,eraseStrokes,erasePts,ink:window.__inkCanvasStats?window.__inkCanvasStats():null})})()`
const res = {}
try {
  await focusPage(); res.idle = await J(measureRaf); res.pan = await J(anim('pan')); res.zoom = await J(anim('zoom'))
  const geo = await J(`(()=>{const e=window.__editor;return JSON.stringify({a:e.pageToScreen({x:120,y:120}),b:e.pageToScreen({x:880,y:580})})})()`, false)
  const zigzag = () => { const pts = []; const x0 = geo.a.x + 60, x1 = geo.b.x - 60, y0 = geo.a.y + 40, y1 = geo.b.y - 40; const rows = 5, cols = 12; for (let rr = 0; rr < rows; rr++) { const y = y0 + (y1 - y0) * rr / (rows - 1); for (let c = 0; c < cols; c++) { const fx = rr % 2 ? (1 - c / cols) : c / cols; pts.push({ x: x0 + (x1 - x0) * fx, y: y + Math.sin(c) * 6 }) } } return pts }
  await focusPage()
  await ev(`(()=>{window.__editor.setCurrentTool('eraser');return 'ok'})()`, false); await sleep(250)
  await ev(startRec, false)
  let pts = zigzag(); let t0 = Date.now()
  await mouse('mouseMoved', pts[0].x, pts[0].y, 0); await mouse('mousePressed', pts[0].x, pts[0].y, 1)
  for (let i = 1; i < pts.length; i++) { await mouse('mouseMoved', pts[i].x, pts[i].y, 1); await sleep(14) }
  await mouse('mouseReleased', pts[pts.length - 1].x, pts[pts.length - 1].y, 0); const dur = Date.now() - t0
  await sleep(150)
  res.slowErase = { durMs: dur, ...await J(stopRec, false), ...await J(statsExpr, false) }
  console.log('after slow erase', JSON.stringify(res.slowErase))
  await ev(`(()=>{window.__editor.setCurrentTool('select');return 'ok'})()`, false); await focusPage(); await sleep(500)
  res.postIdle = await J(measureRaf); res.postPan = await J(anim('pan')); res.postZoom = await J(anim('zoom'))
  console.log('after slow erase steady:', JSON.stringify({ postIdle: res.postIdle, postPan: res.postPan, postZoom: res.postZoom }))

  // fast swipe
  await focusPage()
  await ev(`(()=>{window.__editor.setCurrentTool('eraser');return 'ok'})()`, false); await sleep(250)
  await ev(startRec, false)
  pts = []; for (let i = 0; i <= 12; i++) pts.push({ x: geo.a.x + 80 + (geo.b.x - geo.a.x - 160) * i / 12, y: geo.a.y + 70 + (geo.b.y - geo.a.y - 140) * (0.5 + 0.42 * Math.sin(i / 1.5)) })
  t0 = Date.now()
  await mouse('mouseMoved', pts[0].x, pts[0].y, 0); await mouse('mousePressed', pts[0].x, pts[0].y, 1)
  for (let i = 1; i < pts.length; i++) { await mouse('mouseMoved', pts[i].x, pts[i].y, 1); await sleep(1) }
  await mouse('mouseReleased', pts[pts.length - 1].x, pts[pts.length - 1].y, 0); const fdur = Date.now() - t0
  await sleep(150)
  res.fastErase = { durMs: fdur, ...await J(stopRec, false), ...await J(statsExpr, false) }
  console.log('after fast erase', JSON.stringify(res.fastErase))
  await ev(`(()=>{window.__editor.setCurrentTool('select');return 'ok'})()`, false); await focusPage(); await sleep(500)
  res.finalIdle = await J(measureRaf); res.finalPan = await J(anim('pan'))
  console.log('final steady:', JSON.stringify({ finalIdle: res.finalIdle, finalPan: res.finalPan }))
  // undo test
  const u = await ev(`(()=>{const e=window.__editor;let n=0;while(e.history.getNumUndos()>0&&n<10){e.undo();n++;const sh=e.getCurrentPageShapes();if(!sh.some(s=>s.type==='dsh-erase'))break}return JSON.stringify({undos:n,shapes:e.getCurrentPageShapes().length,erase:e.getCurrentPageShapes().filter(s=>s.type==='dsh-erase').length})})()`, false)
  console.log('undo', u)
  await sleep(500); await focusPage(); res.afterUndoIdle = await J(measureRaf); console.log('after undo fps', JSON.stringify(res.afterUndoIdle))
} catch (err) { console.log('ERR', err && err.stack || err) } finally {
  try {
    await ev(`(()=>{const boards=JSON.parse(${JSON.stringify(savedB)});localStorage.setItem('dsh-boards-v1', JSON.stringify(boards));try{indexedDB.deleteDatabase('TLDRAW_DOCUMENT_offline-whiteboard-${temp.id}')}catch{};location.reload();return 'ok'})()`, false)
    await sleep(2200)
  } catch (e) {}
  ws.close(); setTimeout(() => process.exit(0), 200)
}
