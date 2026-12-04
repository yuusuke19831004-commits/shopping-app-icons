/**
 * 家族 買い物リスト（GitHub Pages版フロントエンド）
 *
 * Apps Script側（Code.gs）のJSON APIに fetch() で接続する。
 * google.script.run は使用しない（GitHub Pagesのような外部オリジンからは使えないため）。
 *
 * 構成
 *  ・sync.js … 買い物リストの同期エンジン（楽観的UI・未送信キュー・競合/二重送信対策）
 *  ・app.js  … 画面描画、API通信（タイムアウト・計測付き）、メモ、Service Worker更新の制御
 *
 * 保存先（localStorage）
 *  shopping_app_user         … この端末の利用者
 *  shopping_app_items_cache  … 買い物リストのキャッシュ（起動直後の即時表示用）
 *  shopping_app_outbox       … 未送信の操作（アプリを閉じても失われない）
 *  shopping_app_memos_cache  … メモのキャッシュ
 *  shopping_app_debug        … 計測表示のON/OFF（?debug=1 / ?debug=0）
 */

// ここにApps ScriptのWebアプリURL（.../exec）を設定する
var API_BASE_URL = 'https://script.google.com/macros/s/AKfycbxCxp6jADyEQkEO8OJwA-i80PKwLSapbhgEVWwtYZ3UvhzM0YLvmjwVT1WKBalBQpERjw/exec';

// タブの並び順（サーバー Code.gs の CATEGORIES と同じ）
var CATEGORIES = ['スーパー', 'ホームセンター', '100均', 'ドラッグストア', 'コストコ', 'その他'];
var MEMO_TAB = 'メモ';
var ALL_TABS = CATEGORIES.concat([MEMO_TAB]);
var CATEGORY_ICONS = {
  'スーパー': '🛒',
  'ホームセンター': '🔨',
  '100均': '🏷️',
  'ドラッグストア': '💊',
  'コストコ': '📦',
  'その他': '🗂️',
  'メモ': '📝'
};
// サーバー側 AISLE_CATEGORIES と同じ並び（① スーパーの売り場順）
var AISLE_CATEGORIES = [
  '野菜', '果物', '卵・納豆・豆腐', '精肉', '鮮魚', '調味料',
  '常温食品', '飲料・お菓子', '日用品', '乳製品', 'その他', '冷凍食品・アイス・氷'
];
var STORAGE_KEY = 'shopping_app_user';
var MEMOS_CACHE_KEY = 'shopping_app_memos_cache';
var DEBUG_KEY = 'shopping_app_debug';

var GET_TIMEOUT_MS = 30000;
var POST_TIMEOUT_MS = 45000;   // サーバー側のロック待ち(最大30秒)＋処理を見込む
var RETRY_DELAYS_MS = [800, 2500];
var RESUME_SYNC_MIN_MS = 20000; // アプリに戻ったとき、前回の同期からこれ以上経っていれば再取得する

// ---------------- 計測（?debug=1 で画面に表示） ----------------
var debugOn = false;
try {
  var debugParam = new URLSearchParams(location.search).get('debug');
  if (debugParam === '1') localStorage.setItem(DEBUG_KEY, '1');
  else if (debugParam === '0') localStorage.removeItem(DEBUG_KEY);
  debugOn = localStorage.getItem(DEBUG_KEY) === '1';
} catch (e) {}

var perfEntries = [];
function nowMs() {
  return (window.performance && performance.now) ? performance.now() : Date.now();
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function recordPerf(line) {
  var d = new Date();
  perfEntries.push(pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + ' ' + line);
  if (perfEntries.length > 14) perfEntries.shift();
  if (debugOn) renderDebugPanel();
}
function renderDebugPanel() {
  var el = document.getElementById('debugPanel');
  if (!el) return;
  el.classList.remove('hidden');
  el.textContent = perfEntries.join('\n');
}

// ---------------- API通信（タイムアウト・計測・エラー種別つき） ----------------
// エラーの種別 err.kind:
//   'server'  … サーバーが ok:false を返した（処理が拒否された）
//   'timeout' … 制限時間内に応答が無かった（サーバー側で処理済みの可能性がある）
//   'network' … 通信できなかった
//   'http' / 'parse' … 想定外の応答
var serverApiVersion = 0; // 0=未確認 / 1=旧サーバー(metaなし) / 2以上=新サーバー

function apiRequest(method, action, payload, timeoutMs) {
  var url = API_BASE_URL + '?action=' + encodeURIComponent(action);
  var opts = { method: method };
  if (method === 'POST') {
    // Content-Type は text/plain にする（application/json だとブラウザが
    // CORSプリフライト(OPTIONS)を送り、Apps ScriptはOPTIONSに応答しないため失敗する）。
    opts.headers = { 'Content-Type': 'text/plain;charset=utf-8' };
    opts.body = JSON.stringify(payload || {});
  }
  var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  if (ctrl) opts.signal = ctrl.signal;
  var timedOut = false;
  var timer = setTimeout(function () { timedOut = true; if (ctrl) ctrl.abort(); }, timeoutMs);
  var t0 = nowMs();

  function label() { return method + ' ' + action; }

  return fetch(url, opts)
    .then(function (res) {
      if (!res.ok) {
        var httpErr = new Error('通信エラー (HTTP ' + res.status + ')');
        httpErr.kind = 'http';
        throw httpErr;
      }
      return res.json().catch(function () {
        var parseErr = new Error('サーバーの応答を解釈できませんでした');
        parseErr.kind = 'parse';
        throw parseErr;
      });
    })
    .then(function (json) {
      clearTimeout(timer);
      var total = Math.round(nowMs() - t0);
      var meta = (json && json.meta) || {};
      serverApiVersion = meta.apiVersion || 1;
      var detail = '総' + total + 'ms';
      if (typeof meta.serverMs === 'number') {
        detail += ' | サーバー' + meta.serverMs + 'ms(ロック待' + (meta.lockWaitMs || 0) + ')' +
          ' | 通信等' + Math.max(0, total - meta.serverMs) + 'ms';
      }
      recordPerf(label() + ' ' + detail);
      if (!json || json.ok !== true) {
        var serverErr = new Error((json && json.error) || 'APIエラー(' + action + ')');
        serverErr.kind = 'server';
        throw serverErr;
      }
      return { data: json.data, meta: meta, ms: total };
    }, function (err) {
      clearTimeout(timer);
      if (!err.kind) {
        err.kind = timedOut ? 'timeout' : 'network';
        if (timedOut) err.message = '通信がタイムアウトしました';
      }
      recordPerf(label() + ' 失敗(' + err.kind + ') ' + Math.round(nowMs() - t0) + 'ms');
      throw err;
    });
}

function apiPost(action, payload) {
  return apiRequest('POST', action, payload, POST_TIMEOUT_MS);
}

/** 読み取りは副作用が無いので、通信系エラーなら少し待って自動で再試行する */
function apiGetRetry(action, retries) {
  var attempt = 0;
  function run() {
    return apiRequest('GET', action, null, GET_TIMEOUT_MS).catch(function (err) {
      if (err.kind === 'server' || attempt >= retries) throw err;
      var delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
      attempt++;
      return new Promise(function (resolve) { setTimeout(resolve, delay); }).then(run);
    });
  }
  return run();
}

// ---------------- localStorage ----------------
var storageAdapter = {
  get: function (key) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  },
  set: function (key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  },
  remove: function (key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }
};

function getUser() {
  try { return localStorage.getItem(STORAGE_KEY); } catch (e) { return null; }
}
function setUser(name) {
  try { localStorage.setItem(STORAGE_KEY, name); } catch (e) {}
  state.user = name;
}

// ---------------- 状態・同期エンジン ----------------
var state = {
  currentCategory: CATEGORIES[0],
  memos: [],
  memosLoaded: false,
  user: null,
  aisleTargetId: null,
  memoEditId: null,
  itemEditId: null,
  itemEditCategory: null
};

function newClientId() {
  try {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  } catch (e) {}
  var s = '';
  for (var i = 0; i < 4; i++) s += Math.random().toString(36).slice(2, 10);
  return 'c' + Date.now().toString(36) + s.slice(0, 24);
}

/** 端末の現在時刻を、サーバーと同じ "yyyy/MM/dd HH:mm:ss" 形式で返す（楽観表示用。確定後はサーバーの値に置き換わる） */
function formatLocalNow() {
  var d = new Date();
  return d.getFullYear() + '/' + pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + ' ' +
    pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

var engine = ShoppingSync.create({
  categories: CATEGORIES,
  aisleOrder: AISLE_CATEGORIES,
  supermarket: 'スーパー',
  api: {
    post: function (action, payload) { return apiPost(action, payload); },
    get: function (action) { return apiGetRetry(action, 2); }
  },
  storage: storageAdapter,
  now: function () { return Date.now(); },
  setTimeout: function (fn, ms) { return setTimeout(fn, ms); },
  newId: newClientId,
  formatNow: formatLocalNow,
  serverVersion: function () { return serverApiVersion; },
  onNotice: function (msg) { showToast(msg, 3200); },
  onChange: function () { if (state.currentCategory !== MEMO_TAB) renderList(); },
  onStatus: function () { renderSyncStatus(); }
});

function showLoading(show) {
  document.getElementById('loadingOverlay').classList.toggle('hidden', !show);
}

function showErrorBanner(err) {
  showLoading(false);
  var banner = document.getElementById('errorBanner');
  var detail = document.getElementById('errorDetail');
  var message = (err && (err.message || (err.toString && err.toString()))) || String(err);
  detail.textContent = message;
  banner.classList.remove('hidden');
}
function hideErrorBanner() {
  document.getElementById('errorBanner').classList.add('hidden');
}
document.getElementById('errorRetryBtn').addEventListener('click', function () {
  hideErrorBanner();
  if (state.currentCategory === MEMO_TAB && !state.memosLoaded) {
    refreshMemos();
    return;
  }
  showLoading(true);
  engine.sync().then(function () { showLoading(false); }).catch(showErrorBanner);
});

var toastTimer = null;
function showToast(msg, ms) {
  var toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { toast.classList.remove('show'); }, ms || 1600);
}

/** 未送信の操作があるときだけ、画面の隅に小さく表示する（タップで再送を試みる） */
function renderSyncStatus() {
  var el = document.getElementById('syncStatus');
  if (!el) return;
  var st = engine.status();
  if (st.pending === 0) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');
  el.classList.toggle('stalled', st.stalled);
  el.textContent = st.stalled
    ? '⚠️ 未送信 ' + st.pending + '件（タップで再送）'
    : '⏳ 送信中 ' + st.pending + '件';
}
document.getElementById('syncStatus').addEventListener('click', function () { engine.resume(); });

// ---------------- タブ ----------------
function renderTabs() {
  var tabsEl = document.getElementById('tabs');
  tabsEl.innerHTML = '';
  ALL_TABS.forEach(function (cat) {
    var btn = document.createElement('button');
    btn.className = 'tab' + (cat === state.currentCategory ? ' active' : '');
    btn.textContent = cat;
    btn.addEventListener('click', function () { onSelectTab(cat); });
    tabsEl.appendChild(btn);
  });
  // 入力欄はヘッダーのすぐ下に固定する（ヘッダーの高さは画面幅で変わるため実測する）
  var header = document.querySelector('header');
  if (header && header.offsetHeight) document.documentElement.style.setProperty('--header-h', header.offsetHeight + 'px');
  document.getElementById('appTitle').textContent = CATEGORY_ICONS[state.currentCategory] + ' ' + state.currentCategory;
  document.getElementById('shoppingSection').classList.toggle('hidden', state.currentCategory === MEMO_TAB);
  document.getElementById('memoSection').classList.toggle('hidden', state.currentCategory !== MEMO_TAB);
}

function onSelectTab(cat) {
  var t0 = nowMs();
  state.currentCategory = cat;
  renderTabs();
  if (cat === MEMO_TAB) {
    showMemoTab();
  } else {
    renderList();
  }
  if (debugOn) recordPerf('タブ切替(' + cat + ') 描画' + (nowMs() - t0).toFixed(1) + 'ms');
}

// ---------------- 買い物リスト ----------------
/**
 * サーバーの登録日時（"yyyy/MM/dd HH:mm:ss" 形式）を、
 * カード表示用の "M/D HH:mm"（年・秒なし）へ変換する。
 * 想定外の形式の場合は空文字を返す（表示を壊さないための防御）。
 */
function formatRegisteredAt(registeredAt) {
  if (!registeredAt) return '';
  var m = String(registeredAt).match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/);
  if (!m) return '';
  return Number(m[2]) + '/' + Number(m[3]) + ' ' + m[4] + ':' + m[5];
}

function formatMeta(item) {
  var by = item.registeredBy || '';
  var at = formatRegisteredAt(item.registeredAt);
  if (by && at) return by + ' ・ ' + at;
  return by || at || '';
}

function renderList() {
  var t0 = nowMs();
  var listEl = document.getElementById('list');
  var items = engine.getItems(state.currentCategory);
  var pendingIds = engine.pendingItemIds();
  var frag = document.createDocumentFragment();
  if (items.length === 0) {
    var empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = '買い物リストは空です。<br>上の「＋」から商品を追加してください。';
    frag.appendChild(empty);
  }
  items.forEach(function (item) {
    var card = document.createElement('div');
    card.className = 'item-card' + (pendingIds[item.id] ? ' pending-sync' : '');
    card.dataset.id = item.id;

    var checkBtn = document.createElement('button');
    checkBtn.className = 'check-btn';
    checkBtn.textContent = '✓';
    checkBtn.addEventListener('click', function () { onPurchase(item); });

    var info = document.createElement('div');
    info.className = 'item-info';
    var name = document.createElement('div');
    name.className = 'item-name';
    name.textContent = item.name;
    // 商品名タップでも編集モーダルを開けるようにする（鉛筆アイコンと同じ動作）
    name.addEventListener('click', function () { openItemEditModal(item); });
    var meta = document.createElement('div');
    meta.className = 'item-meta';
    meta.textContent = formatMeta(item);
    info.appendChild(name);
    info.appendChild(meta);

    // 売り場カテゴリ（スーパーのみ item.aisle が入っている）。
    // タップで手動修正できるようにする。
    if (item.aisle) {
      var aisleBadge = document.createElement('div');
      aisleBadge.className = 'item-aisle';
      aisleBadge.textContent = item.aisle;
      aisleBadge.addEventListener('click', function () { openAisleModal(item); });
      info.appendChild(aisleBadge);
    }

    var qty = document.createElement('div');
    qty.className = 'item-qty';
    qty.textContent = '×' + item.qty;

    var editBtn = document.createElement('button');
    editBtn.className = 'edit-btn';
    editBtn.textContent = '✏️';
    editBtn.addEventListener('click', function () { openItemEditModal(item); });

    var delBtn = document.createElement('button');
    delBtn.className = 'delete-btn';
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', function () { onDelete(item); });

    card.appendChild(checkBtn);
    card.appendChild(info);
    card.appendChild(qty);
    card.appendChild(editBtn);
    card.appendChild(delBtn);
    frag.appendChild(card);
  });
  listEl.innerHTML = '';
  listEl.appendChild(frag);
  if (debugOn) recordPerf('描画 renderList ' + (nowMs() - t0).toFixed(1) + 'ms (' + items.length + '件)');
}

/** 手動の更新ボタン。未送信の操作があれば先にそれを送る。 */
function refreshData(showSpin) {
  if (showSpin) {
    var fab = document.getElementById('refreshBtn');
    fab.classList.add('spinning');
    setTimeout(function () { fab.classList.remove('spinning'); }, 700);
  }
  engine.resume();
  if (state.currentCategory === MEMO_TAB) {
    refreshMemos();
    return;
  }
  engine.sync().then(function (r) {
    hideErrorBanner();
    if (r && r.deferred) showToast('未送信の操作を送信してから更新します');
  }).catch(function (err) {
    console.error(err);
    showToast('更新に失敗しました（' + (err.message || '通信エラー') + '）', 2600);
  });
}

function onAdd() {
  if (!state.user) { openUserModal(false); return; }
  var nameInput = document.getElementById('itemNameInput');
  var qtyInput = document.getElementById('itemQtyInput');
  var name = nameInput.value.trim();
  if (!name) return;
  var qty = qtyInput.value ? Number(qtyInput.value) : 1;
  if (!qty || qty <= 0) qty = 1;

  nameInput.value = '';
  qtyInput.value = '';
  nameInput.focus();

  var t0 = nowMs();
  engine.addItem(state.currentCategory, name, qty, state.user); // 画面には即反映。送信は裏で行う
  renderList();
  showToast(name + ' を追加しました');
  if (debugOn) recordPerf('追加 タップ→描画 ' + (nowMs() - t0).toFixed(1) + 'ms');
}

function onPurchase(item) {
  if (!state.user) { openUserModal(false); return; }
  var t0 = nowMs();
  if (!engine.purchaseItem(state.currentCategory, item.id, state.user)) return;
  renderList();
  showToast(item.name + ' を購入済みにしました');
  if (debugOn) recordPerf('購入 タップ→描画 ' + (nowMs() - t0).toFixed(1) + 'ms');
}

function onDelete(item) {
  if (!confirm(item.name + ' を削除しますか？')) return;
  var t0 = nowMs();
  if (!engine.deleteItem(state.currentCategory, item.id)) return;
  renderList();
  showToast(item.name + ' を削除しました');
  if (debugOn) recordPerf('削除 タップ→描画 ' + (nowMs() - t0).toFixed(1) + 'ms');
}

// ---------------- 売り場カテゴリ選択モーダル（スーパーのみ） ----------------
function openAisleModal(item) {
  state.aisleTargetId = item.id;
  var listEl = document.getElementById('aisleOptionList');
  listEl.innerHTML = '';
  AISLE_CATEGORIES.forEach(function (cat) {
    var btn = document.createElement('button');
    btn.className = 'aisle-option' + (cat === item.aisle ? ' selected' : '');
    btn.textContent = cat;
    btn.addEventListener('click', function () { onSelectAisle(cat); });
    listEl.appendChild(btn);
  });
  document.getElementById('aisleModal').classList.remove('hidden');
}
function closeAisleModal() {
  document.getElementById('aisleModal').classList.add('hidden');
  state.aisleTargetId = null;
}
function onSelectAisle(aisle) {
  var id = state.aisleTargetId;
  if (!id) return;
  closeAisleModal();
  if (!engine.setAisle(id, aisle)) return;
  renderList();
  showToast('売り場カテゴリを「' + aisle + '」に変更しました');
}
document.getElementById('aisleModalClose').addEventListener('click', closeAisleModal);

// ---------------- 商品編集モーダル（商品名・数量のみ） ----------------
// 登録日時・登録者・IDは編集対象外（サーバー側 updateItem() も名前・数量以外は変更しない）。
function openItemEditModal(item) {
  state.itemEditId = item.id;
  state.itemEditCategory = state.currentCategory;
  document.getElementById('itemEditNameInput').value = item.name;
  document.getElementById('itemEditQtyInput').value = item.qty;
  document.getElementById('itemEditModal').classList.remove('hidden');
}
function closeItemEditModal() {
  document.getElementById('itemEditModal').classList.add('hidden');
  state.itemEditId = null;
  state.itemEditCategory = null;
}
function onSaveItemEdit() {
  var id = state.itemEditId;
  var category = state.itemEditCategory;
  if (!id || !category) return;
  var name = document.getElementById('itemEditNameInput').value.trim();
  if (!name) return;
  var qtyInput = document.getElementById('itemEditQtyInput').value;
  var qty = qtyInput ? Number(qtyInput) : 1;
  if (!qty || qty <= 0) qty = 1;
  closeItemEditModal();
  var t0 = nowMs();
  if (!engine.editItem(category, id, name, qty)) {
    showToast('この商品は見つかりませんでした（他の端末で変更された可能性があります）');
    return;
  }
  renderList();
  showToast(name + ' を更新しました');
  if (debugOn) recordPerf('編集 タップ→描画 ' + (nowMs() - t0).toFixed(1) + 'ms');
}
document.getElementById('itemEditCancelBtn').addEventListener('click', closeItemEditModal);
document.getElementById('itemEditSaveBtn').addEventListener('click', onSaveItemEdit);

// ---------------- メモタブ ----------------
// 買い物リストと違い、メモは件数が少なく更新も少ないため、
// 「キャッシュ即時表示 → 裏で最新取得（自動リトライ付き）」と「書き込み完了待ちの安全策」だけを入れている。
var memoSync = { loading: false, writing: 0, seq: 0, lastAt: 0 };

function formatMemoMeta(memo) {
  var by = memo.registeredBy || '';
  var at = memo.registeredAt || '';
  if (by && at) return by + 'さんが登録・' + at;
  return by || at || '';
}

function renderMemoList() {
  var listEl = document.getElementById('memoList');
  var memos = state.memos || [];
  listEl.innerHTML = '';
  if (memos.length === 0) {
    var empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = 'メモはまだありません。<br>価格比較や購入判断のメモを追加してください。';
    listEl.appendChild(empty);
    return;
  }
  memos.forEach(function (memo) {
    var card = document.createElement('div');
    card.className = 'memo-card';

    var info = document.createElement('div');
    info.className = 'memo-info';
    info.addEventListener('click', function () { openMemoEditModal(memo); });

    var title = document.createElement('div');
    title.className = 'memo-title';
    title.textContent = memo.title;

    var detail = document.createElement('div');
    detail.className = 'memo-detail-preview';
    detail.textContent = memo.detail || '';

    var meta = document.createElement('div');
    meta.className = 'memo-meta';
    meta.textContent = formatMemoMeta(memo);

    info.appendChild(title);
    info.appendChild(detail);
    info.appendChild(meta);

    var delBtn = document.createElement('button');
    delBtn.className = 'delete-btn';
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      onDeleteMemo(memo);
    });

    card.appendChild(info);
    card.appendChild(delBtn);
    listEl.appendChild(card);
  });
}

function renderMemoPlaceholder(text, withRetry) {
  var listEl = document.getElementById('memoList');
  listEl.innerHTML = '';
  var el = document.createElement('div');
  el.className = 'empty-state';
  el.textContent = text;
  if (withRetry) {
    var btn = document.createElement('button');
    btn.className = 'memo-retry-btn';
    btn.textContent = '再読み込み';
    btn.addEventListener('click', function () { renderMemoPlaceholder('メモを読み込み中…'); refreshMemos(); });
    el.appendChild(document.createElement('br'));
    el.appendChild(btn);
  }
  listEl.appendChild(el);
}

/** メモタブを開いたとき: キャッシュがあれば即表示し、裏で最新を取得する（全画面ローディングは出さない） */
function showMemoTab() {
  if (!state.memosLoaded) {
    var cached = storageAdapter.get(MEMOS_CACHE_KEY);
    if (cached && Array.isArray(cached.memos)) {
      state.memos = cached.memos;
      state.memosLoaded = true;
    }
  }
  if (state.memosLoaded) {
    renderMemoList();
    if (Date.now() - memoSync.lastAt > RESUME_SYNC_MIN_MS) refreshMemos();
  } else {
    renderMemoPlaceholder('メモを読み込み中…');
    refreshMemos();
  }
}

/**
 * 最新のメモを取得して反映する（自動リトライ付き）。
 * 書き込み中に始まった取得の結果は、古い可能性があるので捨てる。
 */
function refreshMemos() {
  if (memoSync.loading) return;
  memoSync.loading = true;
  var seq = memoSync.seq;
  apiGetRetry('getAllMemos', 2).then(function (res) {
    memoSync.loading = false;
    if (memoSync.writing > 0 || seq !== memoSync.seq) return;
    var memos = Array.isArray(res.data) ? res.data : [];
    var changed = !state.memosLoaded || JSON.stringify(memos) !== JSON.stringify(state.memos);
    state.memos = memos;
    state.memosLoaded = true;
    memoSync.lastAt = Date.now();
    storageAdapter.set(MEMOS_CACHE_KEY, { memos: memos, savedAt: Date.now() });
    hideErrorBanner();
    if (changed && state.currentCategory === MEMO_TAB) renderMemoList();
  }).catch(function (err) {
    memoSync.loading = false;
    console.error(err);
    if (state.memosLoaded) {
      // 表示中のメモはそのまま維持し、通信失敗だけ小さく知らせる
      showToast('メモの更新に失敗しました（前回の内容を表示中）', 2400);
    } else if (state.currentCategory === MEMO_TAB) {
      renderMemoPlaceholder('メモを読み込めませんでした', true);
    }
  });
}

function setMemoWriting(delta) {
  memoSync.writing += delta;
  memoSync.seq++;
  document.getElementById('memoAddBtn').disabled = memoSync.writing > 0;
}

function adoptMemos(data) {
  state.memos = Array.isArray(data) ? data : [];
  state.memosLoaded = true;
  memoSync.lastAt = Date.now();
  storageAdapter.set(MEMOS_CACHE_KEY, { memos: state.memos, savedAt: Date.now() });
  renderMemoList();
}

function onAddMemo() {
  if (!state.user) { openUserModal(false); return; }
  if (memoSync.writing > 0) return; // 二重送信防止
  var titleInput = document.getElementById('memoTitleInput');
  var detailInput = document.getElementById('memoDetailInput');
  var title = titleInput.value.trim();
  if (!title) return;
  var detail = detailInput.value;

  titleInput.value = '';
  detailInput.value = '';
  titleInput.focus();

  // clientId を付けて送るので、通信が不安定で再送しても二重登録にならない
  var payload = { title: title, detail: detail, user: state.user, clientId: newClientId() };
  setMemoWriting(1);
  apiPost('addMemo', payload)
    .then(function (res) {
      adoptMemos(res.data);
      showToast(title + ' を追加しました');
    })
    .catch(function (err) {
      if (err.kind === 'server') throw err;
      // 保存されたか分からない → 最新のメモと照合し、無ければ同じIDで1回だけ再送する
      return apiGetRetry('getAllMemos', 1).then(function (res) {
        var found = Array.isArray(res.data) && res.data.some(function (m) { return m.id === payload.clientId; });
        if (found) { adoptMemos(res.data); showToast(title + ' を追加しました'); return; }
        return apiPost('addMemo', payload).then(function (res2) {
          adoptMemos(res2.data);
          showToast(title + ' を追加しました');
        });
      });
    })
    .catch(function (err) {
      console.error(err);
      // 失敗した内容は入力欄に戻す（消えてしまわないように）
      if (!titleInput.value && !detailInput.value) {
        titleInput.value = title;
        detailInput.value = detail;
      }
      showToast('追加に失敗しました。もう一度お試しください', 2600);
    })
    .then(function () { setMemoWriting(-1); });
}

function openMemoEditModal(memo) {
  state.memoEditId = memo.id;
  document.getElementById('memoEditTitleInput').value = memo.title;
  document.getElementById('memoEditDetailInput').value = memo.detail || '';
  document.getElementById('memoEditModal').classList.remove('hidden');
}
function closeMemoEditModal() {
  document.getElementById('memoEditModal').classList.add('hidden');
  state.memoEditId = null;
}
function onSaveMemo() {
  var id = state.memoEditId;
  if (!id) return;
  var title = document.getElementById('memoEditTitleInput').value.trim();
  if (!title) return;
  var detail = document.getElementById('memoEditDetailInput').value;
  closeMemoEditModal();
  setMemoWriting(1);
  apiPost('updateMemo', { id: id, title: title, detail: detail })
    .then(function (res) {
      adoptMemos(res.data);
      showToast('メモを更新しました');
    })
    .catch(function (err) {
      console.error(err);
      showToast('更新に失敗しました。最新の内容を確認してください', 2600);
    })
    .then(function () { setMemoWriting(-1); refreshMemos(); });
}
function onDeleteMemo(memo) {
  if (!confirm(memo.title + ' を削除しますか？')) return;
  setMemoWriting(1);
  apiPost('deleteMemo', { id: memo.id })
    .then(function (res) {
      adoptMemos(res.data);
      showToast(memo.title + ' を削除しました');
    })
    .catch(function (err) {
      console.error(err);
      showToast('削除に失敗しました。最新の内容を確認してください', 2600);
    })
    .then(function () { setMemoWriting(-1); refreshMemos(); });
}

document.getElementById('memoAddBtn').addEventListener('click', onAddMemo);
document.getElementById('memoTitleInput').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') { e.preventDefault(); onAddMemo(); }
});
document.getElementById('memoEditCancelBtn').addEventListener('click', closeMemoEditModal);
document.getElementById('memoEditSaveBtn').addEventListener('click', onSaveMemo);

// ---------------- ユーザー選択モーダル ----------------
function openUserModal(isSettings) {
  var modal = document.getElementById('userModal');
  var title = document.getElementById('userModalTitle');
  var closeBtn = document.getElementById('userModalClose');
  title.textContent = isSettings ? '利用者を変更' : 'この端末を使う人は？';
  closeBtn.classList.toggle('hidden', !isSettings);
  updateUserOptionStyles();
  modal.classList.remove('hidden');
}
function closeUserModal() {
  document.getElementById('userModal').classList.add('hidden');
}
function updateUserOptionStyles() {
  var opts = document.querySelectorAll('.user-option');
  opts.forEach(function (opt) {
    opt.classList.toggle('selected', opt.dataset.user === state.user);
  });
}

document.querySelectorAll('.user-option').forEach(function (opt) {
  opt.addEventListener('click', function () {
    setUser(opt.dataset.user);
    updateUserOptionStyles();
    closeUserModal();
    showToast('利用者を「' + opt.dataset.user + '」に設定しました');
  });
});
document.getElementById('userModalClose').addEventListener('click', closeUserModal);
document.getElementById('settingsBtn').addEventListener('click', function () { openUserModal(true); });
document.getElementById('addBtn').addEventListener('click', onAdd);
document.getElementById('itemNameInput').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') { e.preventDefault(); onAdd(); }
});
document.getElementById('refreshBtn').addEventListener('click', function () { refreshData(true); });
// 画面上部のタイトルを素早く5回タップすると、計測表示のON/OFFを切り替えられる
// （ホーム画面アプリではURLに ?debug=1 を付けられないため）
var titleTapCount = 0;
var titleTapTimer = null;
function setDebug(on) {
  debugOn = on;
  try {
    if (on) localStorage.setItem(DEBUG_KEY, '1'); else localStorage.removeItem(DEBUG_KEY);
  } catch (e) {}
  if (on) {
    recordPerf('計測表示をONにしました（タイトル5回タップでOFF）');
  } else {
    document.getElementById('debugPanel').classList.add('hidden');
  }
  showToast(on ? '計測表示 ON' : '計測表示 OFF');
}
document.getElementById('appTitle').addEventListener('click', function () {
  titleTapCount++;
  clearTimeout(titleTapTimer);
  titleTapTimer = setTimeout(function () { titleTapCount = 0; }, 1500);
  if (titleTapCount >= 5) {
    titleTapCount = 0;
    setDebug(!debugOn);
  }
});
document.getElementById('debugPanel').addEventListener('click', function () {
  perfEntries = [];
  renderDebugPanel();
});

// ---------------- 端末間の同期（アプリに戻ったとき・オンラインに戻ったとき） ----------------
function syncOnResume() {
  if (document.visibilityState && document.visibilityState !== 'visible') return;
  engine.resume(); // 通信待ちで止まっていた未送信の操作を再開
  if (Date.now() - engine.lastSyncAt() >= RESUME_SYNC_MIN_MS) {
    engine.sync().catch(function (err) { console.error(err); });
  }
  if (state.currentCategory === MEMO_TAB && Date.now() - memoSync.lastAt >= RESUME_SYNC_MIN_MS) {
    refreshMemos();
  }
  checkServiceWorkerUpdate();
}
document.addEventListener('visibilitychange', syncOnResume);
window.addEventListener('online', syncOnResume);
window.addEventListener('pageshow', function (e) { if (e.persisted) syncOnResume(); });

// ---------------- Service Worker（更新の確実な反映） ----------------
// ・静的ファイルは sw.js が「バージョン単位でまとめて」端末に保存する（版が混ざらない）
// ・新しい版が入ったら、未送信の操作・入力途中の文字・開いている画面が無い安全なタイミングで
//   1回だけ再読み込みして新版に切り替える（保存中の操作が失われない）
var swRegistration = null;
var swUpdateReady = false;
var swLastCheckAt = 0;
var swReloadTimer = null;

function reloadPage() {
  location.reload();
}

function canReloadNow() {
  if (engine.isBusy() || engine.status().running) return false;
  if (memoSync.writing > 0) return false;
  if (document.querySelector('.modal-overlay:not(.hidden)')) return false;
  var typed = ['itemNameInput', 'itemQtyInput', 'memoTitleInput', 'memoDetailInput'].some(function (id) {
    var el = document.getElementById(id);
    return el && el.value;
  });
  return !typed;
}

function scheduleSafeReload() {
  if (swReloadTimer) return;
  swReloadTimer = setInterval(function () {
    if (!swUpdateReady || !canReloadNow()) return;
    clearInterval(swReloadTimer);
    swReloadTimer = null;
    try {
      // 万一の再読み込みループを防ぐ（1分以内に再度は行わない）
      var last = Number(sessionStorage.getItem('shopping_app_reload_at') || 0);
      if (Date.now() - last < 60000) return;
      sessionStorage.setItem('shopping_app_reload_at', String(Date.now()));
    } catch (e) {}
    reloadPage();
  }, 2000);
}

function checkServiceWorkerUpdate() {
  if (!swRegistration || Date.now() - swLastCheckAt < 30 * 60 * 1000) return;
  swLastCheckAt = Date.now();
  swRegistration.update().catch(function () {});
}

function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  var hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (!hadController) { hadController = true; return; } // 初回インストールでは再読み込み不要
    swUpdateReady = true;
    scheduleSafeReload();
  });
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('./sw.js').then(function (reg) {
      swRegistration = reg;
      swLastCheckAt = Date.now();
      reg.update().catch(function () {});
    }).catch(function (err) {
      console.warn('Service Workerの登録に失敗しました（アプリ動作には影響しません）:', err);
    });
  });
}

// ---------------- 初期化 ----------------
function init() {
  renderTabs();
  state.user = getUser();

  var loaded = engine.load(); // 前回のキャッシュと、未送信の操作を読み込む
  if (loaded.restoredOps > 0) {
    showToast('未送信の操作 ' + loaded.restoredOps + ' 件を送信します', 2400);
    engine.resume();
  }
  renderSyncStatus();

  if (loaded.hasCache) {
    // キャッシュがあれば即座に前回の一覧を表示し、ローディング表示なしで裏から最新データを取得する
    renderList();
    if (!state.user) openUserModal(false);
    engine.sync().catch(function (err) {
      console.error(err);
      showToast('最新データの取得に失敗しました（前回の内容を表示中）', 2600);
    });
    return;
  }

  // キャッシュが無い（壊れている場合も含む）初回起動時は、これまでどおり取得完了後に表示する
  showLoading(true);
  engine.sync().then(function () {
    renderList();
    showLoading(false);
    hideErrorBanner();
    if (!state.user) openUserModal(false);
  }).catch(function (err) {
    console.error(err);
    showErrorBanner(err);
  });
}

setupServiceWorker();
init();
window.__appBooted = true; // index.html の起動チェック用（これが立たなければ白画面とみなして自己修復する）
