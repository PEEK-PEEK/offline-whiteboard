const list = await (await fetch('http://127.0.0.1:9223/json/list')).json(); const page = list.find(t => t.type === 'page' && t.url.includes('index.html')); const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j})
let seq=0; const pend=new Map(); ws.addEventListener('message',(e)=>{const m=JSON.parse(e.data); if(m.method==='Runtime.exceptionThrown') console.log('PAGE EXC', JSON.stringify(m.params.exceptionDetails).slice(0,600)); if(m.method==='Runtime.consoleAPICalled' && (m.params.type==='error'||m.params.type==='warning'||m.params.type==='info')) console.log('CONSOLE', m.params.type, JSON.stringify(m.params.args?.slice(0,3)).slice(0,500)); if(m.method==='Inspector.targetCrashed') console.log('CRASHED'); if(m.id!=null&&pend.has(m.id)){pend.get(m.id)(m);pend.delete(m.id)}})
const send=(method,params={})=>Promise.race([new Promise(r=>{const i=++seq;pend.set(i,r);ws.send(JSON.stringify({id:i,method,params}))}),new Promise(r=>setTimeout(()=>r({timeout:true,method}),8000))])
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const ev=async(x,ap=true)=>{const m=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:ap}); return m.timeout?'TIMEOUT':(m.result?.result?.value ?? JSON.stringify(m.result?.exceptionDetails||m.error||m).slice(0,500))}
await send('Runtime.enable'); await send('Page.bringToFront'); await send('Emulation.setFocusEmulationEnabled',{enabled:true}); await sleep(500)
const savedB=await ev(`localStorage.getItem('dsh-boards-v1')`,false)
await ev(`(()=>{if(!document.querySelector('[data-testid="dsh-board-panel"]'))window.dispatchEvent(new CustomEvent('dsh-ui-action',{detail:'boards'}));return 'ok'})()`,false); await sleep(250)
await ev(`document.querySelector('[data-testid="dsh-new-board"]').click(),'ok'`,false); await sleep(2500)
const temp=JSON.parse(await ev(`localStorage.getItem('dsh-boards-v1')`,false)).slice(-1)[0]; console.log('temp', temp)
// 逐步创建
for (const batch of [20, 80, 150, 150]) {
  const r=await ev(`(()=>{const e=window.__editor;const W=1000,H=700;const vp=e.getViewportScreenBounds();const fit=Math.min(vp.w/(W+180),vp.h/(H+180));e.setCamera({x:vp.w/2-500*fit,y:vp.h/2-350*fit,z:fit},{force:true,animation:{duration:0}});let seed=${Date.now()%1000+1};const rnd=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296};const shapes=[];for(let s=0;s<${batch};s++){let x=60+rnd()*(W-120),y=60+rnd()*(H-120),ang=rnd()*Math.PI*2,turn=(rnd()-0.5)*1.4;const pts=[];let minX=1e9,minY=1e9;for(let i=0;i<70;i++){const step=9+rnd()*26;if(rnd()<0.12)turn=(rnd()-0.5)*2.6;ang+=turn*0.35+(rnd()-0.5)*0.5;x+=Math.cos(ang)*step;y+=Math.sin(ang)*step;if(x<20||x>W-20){ang=Math.PI-ang;x=Math.max(20,Math.min(W-20,x))}if(y<20||y>H-20){ang=-ang;y=Math.max(20,Math.min(H-20,y))}pts.push({x,y,z:0.25+0.6*Math.max(0,Math.sin(i/9+s))});if(x<minX)minX=x;if(y<minY)minY=y}shapes.push({type:'draw',x:minX,y:minY,props:{color:['black','blue','red'][s%3],size:s%3===0?'l':'m',dash:'draw',isPen:true,isComplete:true,isClosed:false,scale:1.3,fill:'none',segments:[{type:'free',points:pts.map(p=>({x:p.x-minX,y:p.y-minY,z:p.z}))}]}})}e.run(()=>e.createShapes(shapes),{history:'ignore'});return JSON.stringify({n:e.getCurrentPageShapes().length})})()`,false)
  console.log('batch',batch,'->',r); await sleep(800)
  console.log(' state:', await ev(`JSON.stringify({n:window.__editor.getCurrentPageShapes().length, stats:window.__inkCanvasStats?.(), canvases:document.querySelectorAll('.dsh-ink-canvas').length})`,false))
  const fps=await ev(`new Promise(res=>{const t0=performance.now();let last=t0;const gaps=[];function tick(t){gaps.push(t-last);last=t;if(t-t0<1500)requestAnimationFrame(tick);else{gaps.shift();const s=gaps.reduce((a,b)=>a+b,0);res(JSON.stringify({fps:+(1000*gaps.length/s).toFixed(1),p95:+gaps.slice().sort((a,b)=>a-b)[Math.floor(gaps.length*.95)].toFixed(1)}))}}requestAnimationFrame(tick)})`)
  console.log(' fps:', fps)
}
console.log('cleanup...')
await ev(`(()=>{const boards=JSON.parse(${JSON.stringify(savedB)});localStorage.setItem('dsh-boards-v1', JSON.stringify(boards));try{indexedDB.deleteDatabase('TLDRAW_DOCUMENT_offline-whiteboard-'+${JSON.stringify(temp.id)})}catch{};location.reload();return 'ok'})()`,false)
await sleep(2000)
ws.close(); setTimeout(()=>process.exit(0),100)
