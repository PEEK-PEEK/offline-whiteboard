// 生成「从浏览器旧 HTML 版迁移数据」辅助页 HTML（纯本地、无网络请求、原生 IndexedDB 只读）
// 工作原理：桌面端把该页写到 userData/agent/browser-migrate.html 并用系统默认浏览器打开。
// 由于本地 HTML（file://）在 Chrome/Edge 中共享同一 IndexedDB 与 localStorage 命名空间，
// 该页可直接枚举旧 HTML 版写入的 TLDRAW_DOCUMENT_* 数据库与 dsh-boards-v1 板名列表，合并导出为单个多板迁移包 JSON。
export function buildBrowserMigrateHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>提取旧版 HTML 白板数据 → 导入桌面版</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #f5f6f8; color: #1b1d21; font: 14px/1.6 system-ui, "Microsoft YaHei", sans-serif; padding: 32px 16px; }
  .wrap { max-width: 760px; margin: 0 auto; }
  .card { background: #fff; border: 1px solid rgba(15,23,42,.09); border-radius: 12px; padding: 22px 24px; box-shadow: 0 4px 16px rgba(15,23,42,.06); margin-bottom: 16px; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  h2 { font-size: 15px; margin: 18px 0 8px; color: #2f6fed; }
  p, li { color: #454952; margin: 6px 0; }
  code { background: #f1f3f7; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
  button { font: 600 14px system-ui, "Microsoft YaHei", sans-serif; padding: 10px 18px; border-radius: 8px; border: 1px solid rgba(15,23,42,.15); background: #fff; color: #1b1d21; cursor: pointer; }
  button.primary { background: #2f6fed; color: #fff; border-color: #2f6fed; }
  button:disabled { opacity: .5; cursor: default; }
  .row { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid rgba(15,23,42,.09); border-radius: 8px; margin-top: 8px; background: #fafbfc; flex-wrap: wrap; }
  .row input[type="text"] { flex: 1; min-width: 180px; padding: 6px 10px; border: 1px solid rgba(15,23,42,.18); border-radius: 6px; font-size: 13px; }
  .meta { font-size: 12px; color: #6e7380; }
  .ok { color: #128a46; font-weight: 600; }
  .err { color: #d93025; font-weight: 600; }
  textarea { width: 100%; height: 120px; font: 11px/1.4 monospace; border-radius: 6px; border: 1px solid rgba(15,23,42,.15); padding: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>从旧版 HTML 白板提取数据</h1>
    <p>本页只读取你浏览器本地保存的 IndexedDB 白板数据（不会上传任何内容）。如果在列表里看到了你以前画的内容，勾选后点击下方导出，会下载<strong>一个合并的 <code>.json</code> 迁移文件</strong>。</p>
    <p>下载完成后回到「离线白板」桌面版，打开左上角三横杠 →「白板与备份…」→ 点击「导入文件…」选中刚下载的这个文件，所有选中的白板就会作为<strong>新白板</strong>导入（不会覆盖你桌面版现有的白板）。</p>
    <div style="margin-top:14px; display:flex; gap:10px;">
      <button onclick="scan()" id="scanBtn">重新扫描浏览器中的旧白板</button>
      <button class="primary" onclick="exportSelected()" id="exportBtn" disabled>导出选中的白板为一个 .json 文件</button>
    </div>
    <p id="status" class="meta" style="margin-top:10px;">正在扫描…</p>
    <div id="list"></div>
  </div>

  <div class="card">
    <h2>如果上面列表是空的？</h2>
    <p>如果你以前打开 HTML 用的是另一个浏览器（例如以前用 Chrome，现在默认浏览器是 Edge），数据库存在当时那个浏览器里。两种最简单的办法：</p>
    <ol>
      <li><strong>办法 A（推荐）</strong>：把这个文件路径复制到<strong>以前用的那个浏览器</strong>地址栏里回车打开，再点「重新扫描」：<br><code id="selfPath"></code></li>
      <li><strong>办法 B（粘贴一小段代码）</strong>：用以前那个浏览器打开你原来的 HTML 白板文件，按 <code>F12</code> → 选「控制台 / Console」，粘贴下面这段代码回车，它会直接导出下载全部旧白板到一个 <code>.json</code> 文件：</li>
    </ol>
    <textarea id="consoleCode" readonly></textarea>
    <button onclick="copyCode()" id="copyBtn" style="margin-top:6px;">复制这段控制台导出代码</button>
    <p id="copyTip" class="meta"></p>
  </div>
</div>
<script>
(function () {
  document.getElementById('selfPath').textContent = location.href;

  function reqP(r) { return new Promise(function (res, rej) { r.onsuccess = function () { res(r.result) }; r.onerror = function () { rej(r.error) } }) }
  function txDone(tx) { return new Promise(function (res, rej) { tx.oncomplete = res; tx.onerror = function () { rej(tx.error) }; tx.onabort = function () { rej(tx.error || new Error('aborted')) } }) }

  var items = [];
  window.__items = items;

  function getBoardNameMap() {
    var map = {};
    try {
      var arr = JSON.parse(localStorage.getItem('dsh-boards-v1') || '[]');
      if (Array.isArray(arr)) for (var i = 0; i < arr.length; i++) if (arr[i] && arr[i].id) map['offline-whiteboard-' + arr[i].id] = arr[i].name || '';
    } catch (e) {}
    return map;
  }

  async function readDb(name) {
    var db = await reqP(indexedDB.open(name));
    try {
      var names = Array.prototype.slice.call(db.objectStoreNames || []);
      if (!names.includes('records')) return null;
      var tx = db.transaction(names, 'readonly');
      var storeP = reqP(tx.objectStore('records').getAll());
      var schemaP = names.includes('schema') ? reqP(tx.objectStore('schema').get('schema')) : Promise.resolve(null);
      var sessP = names.includes('session_state') ? reqP(tx.objectStore('session_state').getAll()) : Promise.resolve([]);
      var rs = await storeP, schema = await schemaP, sess = await sessP;
      await txDone(tx);
      if (!Array.isArray(rs) || !rs.length) return null;
      var store = {};
      for (var i = 0; i < rs.length; i++) if (rs[i] && rs[i].id) store[rs[i].id] = rs[i];
      var pageId = null;
      if (Array.isArray(sess) && sess.length) {
        sess.sort(function (a, b) { return (a.updatedAt || 0) - (b.updatedAt || 0) });
        var last = sess[sess.length - 1];
        pageId = (last && last.snapshot && last.snapshot.currentPageId) || null;
      }
      return { store: store, schema: schema || undefined, pageId: pageId };
    } finally {
      try { db.close() } catch (e) {}
    }
  }

  window.scan = async function () {
    items = []; window.__items = items;
    var status = document.getElementById('status');
    var list = document.getElementById('list');
    document.getElementById('exportBtn').disabled = true;
    list.innerHTML = '';
    status.textContent = '正在扫描 IndexedDB…';
    try {
      var dbs = [];
      if (indexedDB.databases) {
        var infos = await indexedDB.databases();
        dbs = infos.map(function (d) { return d.name }).filter(Boolean);
      }
      if (!dbs.length) {
        try {
          var idxNames = JSON.parse(localStorage.getItem('TLDRAW_DB_NAME_INDEX_v2') || '[]');
          if (Array.isArray(idxNames)) dbs = idxNames.slice();
        } catch (e) {}
      }
      var docDbs = dbs.filter(function (n) { return n.indexOf('TLDRAW_DOCUMENT_') === 0 });
      var nameMap = getBoardNameMap();
      for (var i = 0; i < docDbs.length; i++) {
        try {
          var snap = await readDb(docDbs[i]);
          if (!snap) continue;
          var pk = docDbs[i].replace(/^TLDRAW_DOCUMENT_v2/, '').replace(/^TLDRAW_DOCUMENT_/, '');
          var objCount = Object.keys(snap.store).filter(function (k) { return k.indexOf('shape:') === 0 }).length;
          if (!objCount) continue; // 空板不列出
          var boardIdShort = pk.replace(/^offline-whiteboard-/, '');
          var guessedName = nameMap[pk] || ('导入的旧白板 ' + (i + 1));
          items.push({ id: docDbs[i], name: guessedName, shapeCount: objCount, totalRecords: Object.keys(snap.store).length, snapshot: snap });
          void boardIdShort;
        } catch (e) {}
      }
      if (!items.length) {
        status.innerHTML = '<span class="err">当前浏览器的本地数据库里没有找到旧 HTML 版的笔迹。</span> 请按下方「办法 A / 办法 B」操作。';
      } else {
        status.innerHTML = '<span class="ok">找到 ' + items.length + ' 块有内容的旧白板！</span> 可修改名字后勾选导出。';
        document.getElementById('exportBtn').disabled = false;
        items.forEach(function (it, idx) {
          var div = document.createElement('div');
          div.className = 'row';
          var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true; cb.dataset.idx = idx;
          var inp = document.createElement('input'); inp.type = 'text'; inp.value = it.name; inp.dataset.nameIdx = idx;
          var meta = document.createElement('span'); meta.className = 'meta'; meta.textContent = it.shapeCount + ' 个可见对象 / ' + it.totalRecords + ' 条记录（' + it.id.slice(0, 28) + '…）';
          div.appendChild(cb); div.appendChild(inp); div.appendChild(meta);
          list.appendChild(div);
        });
      }
    } catch (e) {
      status.innerHTML = '<span class="err">扫描出错：' + String(e && e.message || e) + '</span>';
    }
  }

  window.exportSelected = function () {
    var cbs = document.querySelectorAll('input[type="checkbox"][data-idx]');
    var nameInputs = document.querySelectorAll('input[type="text"][data-name-idx]');
    var names = {};
    for (var i = 0; i < nameInputs.length; i++) names[nameInputs[i].dataset.nameIdx] = nameInputs[i].value.trim();
    var outItems = [];
    for (var j = 0; j < cbs.length; j++) {
      if (!cbs[j].checked) continue;
      var it = items[Number(cbs[j].dataset.idx)];
      if (it) outItems.push({ name: names[cbs[j].dataset.idx] || it.name, snapshot: it.snapshot, pageId: it.snapshot.pageId || null });
    }
    if (!outItems.length) { alert('请先勾选至少一块白板'); return }
    var payload = { format: 'dsh-whiteboard-multi-export-v1', savedAt: new Date().toISOString(), items: outItems };
    var blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '离线白板-旧版迁移-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove() }, 1000);
    document.getElementById('status').innerHTML = '<span class="ok">已开始下载 ' + outItems.length + ' 块白板的合并 .json 文件（通常在「下载」文件夹）。现在回到桌面版点「导入文件…」选中它即可。</span>';
  }

  // 独立自包含版控制台脚本（不依赖页面 DOM 按钮，直接读库并下载）
  var standalone = '(' + (function () {
    function reqP(r) { return new Promise(function (res, rej) { r.onsuccess = function () { res(r.result) }; r.onerror = function () { rej(r.error) } }) }
    (async function () {
      var dbs = indexedDB.databases ? (await indexedDB.databases()).map(function (d) { return d.name }) : [];
      dbs = dbs.filter(function (n) { return n && n.indexOf('TLDRAW_DOCUMENT_') === 0 });
      var out = [];
      for (var i = 0; i < dbs.length; i++) {
        var db = await reqP(indexedDB.open(dbs[i]));
        try {
          if (!db.objectStoreNames.contains('records')) continue;
          var tx = db.transaction(db.objectStoreNames, 'readonly');
          var rs = await reqP(tx.objectStore('records').getAll());
          var schema = db.objectStoreNames.contains('schema') ? await reqP(tx.objectStore('schema').get('schema')) : null;
          var store = {}; for (var j = 0; j < rs.length; j++) if (rs[j] && rs[j].id) store[rs[j].id] = rs[j];
          var cnt = Object.keys(store).filter(function (k) { return k.indexOf('shape:') === 0 }).length;
          if (cnt > 0) out.push({ name: '浏览器导出的白板 ' + (out.length + 1), pageId: null, snapshot: { store: store, schema: schema || undefined } });
        } finally { try { db.close() } catch (e) {} }
      }
      if (!out.length) { alert('当前页面同源下没有找到旧白板数据'); return; }
      var blob = new Blob([JSON.stringify({ format: 'dsh-whiteboard-multi-export-v1', items: out })], { type: 'application/json' });
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = '离线白板-旧版迁移.json'; document.body.appendChild(a); a.click();
      alert('已导出 ' + out.length + ' 块白板，请到「下载」文件夹找到 json 文件后到桌面版导入');
    })();
  }).toString() + ')()';
  document.getElementById('consoleCode').value = standalone;

  window.copyCode = function () {
    var ta = document.getElementById('consoleCode');
    ta.select(); document.execCommand('copy');
    if (navigator.clipboard) navigator.clipboard.writeText(ta.value).catch(function () {});
    document.getElementById('copyTip').textContent = '已复制！去旧 HTML 页面按 F12 粘贴回车即可。';
  }

  void txDone;
  scan();
})();
</script>
</body>
</html>`
}
