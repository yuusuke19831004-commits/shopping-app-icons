/**
 * 買い物リストの同期エンジン（楽観的UI＋未送信キュー）。
 *
 * DOMにも fetch にも依存しない（依存は deps として外から渡す）ので、Node上で単体テストできる。
 *   → tests/sync.test.js
 *
 * 考え方
 *  ・操作（追加/編集/購入/削除/売り場変更）は、まず手元の一覧に即反映し（楽観的更新）、
 *    「未送信キュー（outbox）」に積む。キューは localStorage にも保存し、アプリを閉じても失われない。
 *  ・キューは1件ずつ順番に送る（二重送信・順序入れ替わりを防ぐ）。
 *  ・サーバーからの全件スナップショットは、キューが空で、かつ取得中に手元の変更が無かったときだけ反映する
 *    （古いスナップショットで楽観的な表示が巻き戻らない）。
 *  ・通信がタイムアウトした場合は「サーバー側で保存済み」の可能性があるので、すぐには再送しない。
 *    先に最新データを取得して照合し、効果が既に反映されていれば完了扱い、反映されていなければ再送する。
 *    再送しても二重にならないよう、サーバー側が冪等（追加は clientId、購入/削除は行が無ければ何もしない、
 *    編集は現在値が同じなら noop）になっている。
 *  ・サーバーが「エラー」を明示して返した場合（入力不正など）は再送せず、手元の表示をサーバーの最新状態へ戻す。
 */
(function (root) {
  'use strict';

  var CACHE_KEY = 'shopping_app_items_cache';
  var OUTBOX_KEY = 'shopping_app_outbox';
  var OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000; // これより古い未送信操作は破棄する
  var MAX_AUTO_ATTEMPTS = 6;                   // 自動再試行の上限（超えたら手動/復帰時の再開待ち）
  // サーバーが返す一時的な不調のメッセージ（Lock timeout / Service ... timed out / Internal error / タイムアウト など）
  var TRANSIENT_SERVER_ERROR = /lock|timed? ?out|timeout|service|internal|try again|temporar|unavailable|タイムアウト|一時的|しばらく/i;
  var BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];

  function create(deps) {
    var categories = deps.categories;
    var aisleOrder = deps.aisleOrder || [];
    var supermarket = deps.supermarket || 'スーパー';

    var items = emptyItems();
    var outbox = [];
    var running = false;
    var stalled = false;
    var mutationSeq = 0;        // 手元の変更や操作完了のたびに増える（古いスナップショットの破棄判定用）
    var nextAllowedAt = 0;
    var pumpTimer = null;
    var syncTimer = null;
    var syncPromise = null;
    var needSync = false;
    var lastSyncAt = 0;
    var idleWaiters = [];

    // ---------------- 基本ユーティリティ ----------------
    function emptyItems() {
      var o = {};
      categories.forEach(function (c) { o[c] = []; });
      return o;
    }

    function normalize(data) {
      var o = {};
      categories.forEach(function (c) {
        var v = data && data[c];
        o[c] = Array.isArray(v) ? v : [];
      });
      return o;
    }

    function clone(x) { return JSON.parse(JSON.stringify(x)); }

    function findItem(category, id) {
      var list = items[category] || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === id) return list[i];
      }
      return null;
    }

    function removeItem(category, id) {
      var list = items[category] || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === id) { list.splice(i, 1); return true; }
      }
      return false;
    }

    // サーバーの sortItemsByAisle_ と同じ並び（売り場順。同じ売り場の中は元の並びを維持）
    function sortSupermarket() {
      var list = items[supermarket];
      if (!list) return;
      var idx = function (it) {
        var n = aisleOrder.indexOf(it.aisle);
        return n === -1 ? aisleOrder.length : n;
      };
      // サーバーの topRank_ と同じ: キャベツ・レタス → バナナ → ほかの野菜 → それ以外
      var low = function (it) {
        var has = function (k) { return String(it.name).indexOf(k) !== -1; };
        if (it.aisle === '野菜') return ['キャベツ', 'きゃべつ', 'レタス'].some(has) ? 0 : 2;
        if (it.aisle === '果物' && (has('バナナ') || has('ばなな'))) return 1;
        return 3;
      };
      items[supermarket] = list
        .map(function (it, i) { return { it: it, i: i }; })
        .sort(function (a, b) { return (low(a.it) - low(b.it)) || (idx(a.it) - idx(b.it)) || (a.i - b.i); })
        .map(function (e) { return e.it; });
    }

    function notify(msg) { if (deps.onNotice) deps.onNotice(msg); }
    function changed() { if (deps.onChange) deps.onChange(); }
    function statusChanged() { if (deps.onStatus) deps.onStatus(status()); }

    function status() {
      return { pending: outbox.length, running: running, stalled: stalled };
    }

    function isBusy() { return outbox.length > 0; }

    // ---------------- 保存 / 読み込み ----------------
    function persist() {
      deps.storage.set(CACHE_KEY, { items: items, savedAt: deps.now() });
      if (outbox.length > 0) {
        deps.storage.set(OUTBOX_KEY, { ops: outbox, savedAt: deps.now() });
      } else {
        deps.storage.remove(OUTBOX_KEY);
      }
    }

    /** 起動時: キャッシュと未送信キューを読み込む。戻り値は { hasCache, restoredOps } */
    function load() {
      var cache = deps.storage.get(CACHE_KEY);
      var hasCache = !!(cache && typeof cache === 'object' && cache.items && typeof cache.items === 'object');
      if (hasCache) items = normalize(cache.items);

      var restored = 0;
      var box = deps.storage.get(OUTBOX_KEY);
      if (box && Array.isArray(box.ops)) {
        var now = deps.now();
        var dropped = 0;
        box.ops.forEach(function (op) {
          if (op && op.kind && op.ts && (now - op.ts) <= OUTBOX_MAX_AGE_MS) {
            op.attempts = 0;
            outbox.push(op);
            restored++;
          } else {
            dropped++;
          }
        });
        if (dropped > 0) notify('古い未送信の操作 ' + dropped + ' 件は破棄しました');
        if (dropped > 0) persist();
      }
      return { hasCache: hasCache, restoredOps: restored };
    }

    // ---------------- 操作（楽観的に反映してキューへ） ----------------
    function enqueue(op) {
      op.opId = deps.newId();
      op.ts = deps.now();
      op.attempts = 0;
      outbox.push(op);
      mutationSeq++;
      stalled = false; // 新しい操作は「今つながるか」を試すきっかけにする
      persist();
      changed();
      statusChanged();
      pump();
    }

    function addItem(category, name, qty, user) {
      var id = deps.newId();
      var item = { id: id, name: name, qty: qty, registeredAt: deps.formatNow(), registeredBy: user };
      if (category === supermarket) item.aisle = 'その他'; // 正式な売り場はサーバーが判定して返す
      items[category].push(item);
      if (category === supermarket) sortSupermarket();
      enqueue({ kind: 'add', category: category, itemId: id, name: name, qty: qty, user: user });
      return item;
    }

    function editItem(category, id, name, qty) {
      var item = findItem(category, id);
      if (!item) return false;
      var base = { name: item.name, qty: item.qty };
      item.name = name;
      item.qty = qty;
      enqueue({ kind: 'edit', category: category, itemId: id, name: name, qty: qty, base: base });
      return true;
    }

    function purchaseItem(category, id, user) {
      if (!removeItem(category, id)) return false;
      enqueue({ kind: 'purchase', category: category, itemId: id, user: user });
      return true;
    }

    function deleteItem(category, id) {
      if (!removeItem(category, id)) return false;
      enqueue({ kind: 'delete', category: category, itemId: id });
      return true;
    }

    function setAisle(id, aisle) {
      var item = findItem(supermarket, id);
      if (!item) return false;
      item.aisle = aisle;
      sortSupermarket();
      enqueue({ kind: 'aisle', category: supermarket, itemId: id, aisle: aisle });
      return true;
    }

    // ---------------- キューの送信 ----------------
    function requestFor(op) {
      switch (op.kind) {
        case 'add':
          return { action: 'addItem', payload: { category: op.category, name: op.name, qty: op.qty, user: op.user, clientId: op.itemId, snapshot: false } };
        case 'edit':
          return { action: 'updateItem', payload: { category: op.category, id: op.itemId, name: op.name, qty: op.qty, base: op.base, snapshot: false } };
        case 'purchase':
          return { action: 'purchaseItem', payload: { category: op.category, id: op.itemId, user: op.user, snapshot: false } };
        case 'delete':
          return { action: 'deleteItem', payload: { category: op.category, id: op.itemId, snapshot: false } };
        case 'aisle':
          return { action: 'updateItemAisle', payload: { id: op.itemId, aisle: op.aisle, snapshot: false } };
      }
      throw new Error('unknown op kind: ' + op.kind);
    }

    // サーバーが冪等な追加（clientId）に対応しているか。不明(0)のときは対応済みとみなす。
    function serverIdempotent() {
      var v = deps.serverVersion ? deps.serverVersion() : 0;
      return v === 0 || v >= 2;
    }

    // 'definite' = サーバーが処理を拒否した（再送しても同じ）/ 'unknown' = 保存されたか分からない
    function classify(err) {
      if (err && err.kind === 'server') {
        // Apps Script/スプレッドシート側の一時的な不調（ロック待ち・タイムアウト・内部エラー）は、入力が悪いわけではないので
        // 「保存されたか不明」として扱い、最新データで照合してから安全に再試行する。
        return TRANSIENT_SERVER_ERROR.test(String(err.message)) ? 'unknown' : 'definite';
      }
      return 'unknown';
    }

    function pump() {
      if (running || stalled) return;
      if (outbox.length === 0) { onIdle(); return; }
      var wait = nextAllowedAt - deps.now();
      if (wait > 0) {
        if (!pumpTimer) pumpTimer = deps.setTimeout(function () { pumpTimer = null; pump(); }, wait);
        return;
      }
      running = true;
      statusChanged();
      attempt(outbox[0]).then(function () { running = false; statusChanged(); pump(); });
    }

    // 1件を送る。成功・失敗にかかわらず resolve する（reject しない）。
    function attempt(op) {
      var req;
      try {
        req = requestFor(op);
      } catch (e) {
        // 壊れた操作がキューの先頭に居座って後続を止めないよう、捨てて先へ進む
        outbox.shift();
        mutationSeq++;
        persist();
        return Promise.resolve();
      }
      return deps.api.post(req.action, req.payload).then(
        function (res) { onSucceeded(op, res); },
        function (err) {
          if (classify(err) === 'definite') { onRejected(op, err); return; }
          if (op.kind === 'add' && !serverIdempotent()) {
            // 旧サーバー（clientId非対応）は再送すると二重登録になり得る。再送せず、一覧で確認してもらう。
            outbox.shift();
            mutationSeq++;
            needSync = true;
            notify('通信が不安定でした。追加できたか一覧を確認してください');
            persist();
            changed();
            statusChanged();
            return;
          }
          // 保存されたか分からない → 先に最新データで照合してから判断する
          return reconcile(op).then(function (verdict) {
            if (verdict === 'done') onSucceeded(op, null);
            else onUncertain(op, err);
          });
        }
      );
    }

    // サーバーの最新データを見て、この操作の効果が既に反映されているかを判定する。
    function reconcile(op) {
      return deps.api.get('getAllItems').then(function (res) {
        var data = normalize(res.data);
        var list = data[op.category] || [];
        var found = null;
        for (var i = 0; i < list.length; i++) { if (list[i].id === op.itemId) { found = list[i]; break; } }
        switch (op.kind) {
          case 'add': return found ? 'done' : 'retry';
          case 'purchase':
          case 'delete': return found ? 'retry' : 'done';
          case 'edit':
            if (!found) return 'done'; // 他端末で削除済み
            return (found.name === op.name && found.qty === op.qty) ? 'done' : 'retry';
          case 'aisle':
            if (!found) return 'done';
            return found.aisle === op.aisle ? 'done' : 'retry';
        }
        return 'retry';
      }, function () { return 'unknown'; });
    }

    function onSucceeded(op, res) {
      var data = res && res.data;
      var light = data && data._light === true;
      outbox.shift();
      mutationSeq++;

      if (light) {
        var r = data.result;
        if (op.kind === 'add') {
          var it = findItem(op.category, op.itemId);
          if (it) {
            if (data.aisle) { it.aisle = data.aisle; sortSupermarket(); }
            if (data.registeredAt) it.registeredAt = data.registeredAt;
          }
        } else if (op.kind === 'edit') {
          if (r === 'conflict') {
            notify('他の端末で先に変更されていたため、最新の内容を表示します');
            needSync = true;
          } else if (r === 'notfound') {
            notify('この商品は他の端末で削除または購入されていました');
            removeItem(op.category, op.itemId);
            needSync = true;
          }
        }
      } else if (data && outbox.length === 0) {
        // 旧サーバー（snapshot:false を解釈しない）は全件スナップショットを返す。
        // キューが空なら、それが最新の正しい状態なので採用する。
        items = normalize(data);
      }
      nextAllowedAt = 0;
      persist();
      changed();
      statusChanged();
    }

    function onRejected(op, err) {
      outbox.shift();
      mutationSeq++;
      var label = { add: '追加', edit: '編集', purchase: '購入', delete: '削除', aisle: '売り場の変更' }[op.kind] || '処理';
      notify(label + 'に失敗しました: ' + (err && err.message ? err.message : ''));
      if (op.kind === 'add') removeItem(op.category, op.itemId); // 作れなかった商品は表示から外す
      needSync = true; // 残りは最新データで置き換えて整合させる
      nextAllowedAt = 0;
      persist();
      changed();
      statusChanged();
    }

    function onUncertain(op, err) {
      op.attempts = (op.attempts || 0) + 1;
      if (op.attempts >= MAX_AUTO_ATTEMPTS) {
        stalled = true;
        notify('通信できないため、未送信の操作が ' + outbox.length + ' 件あります。つながると自動で送信します');
      } else {
        nextAllowedAt = deps.now() + BACKOFF_MS[Math.min(op.attempts - 1, BACKOFF_MS.length - 1)];
      }
      persist();
      statusChanged();
    }

    /** 復帰・オンライン・手動更新のとき: 自動再試行の停止を解除してもう一度送る */
    function resume() {
      stalled = false;
      nextAllowedAt = 0;
      outbox.forEach(function (op) { op.attempts = 0; });
      statusChanged();
      pump();
    }

    function onIdle() {
      var waiters = idleWaiters; idleWaiters = [];
      if (needSync && !syncTimer) scheduleSync(600);
      waiters.forEach(function (fn) { fn(); });
    }

    /** キューが空になるまで待つ（テスト・更新リロード判定用） */
    function whenIdle() {
      return new Promise(function (resolve) {
        if (!running && outbox.length === 0) resolve(); else idleWaiters.push(resolve);
      });
    }

    // ---------------- サーバーとの同期（全件スナップショット） ----------------
    function applySnapshot(data, meta, seqAtStart) {
      if (isBusy() || running || seqAtStart !== mutationSeq) return false;
      var next = normalize(data);
      var failed = (meta && meta.failed) || [];
      // 読み取りに失敗したカテゴリは「空になった」のではなく、前回の表示を保持する
      failed.forEach(function (c) { if (items[c]) next[c] = items[c]; });
      var differs = JSON.stringify(next) !== JSON.stringify(items);
      items = next;
      needSync = false;
      persist();
      if (differs) changed();
      return true;
    }

    function scheduleSync(ms) {
      if (syncTimer) return;
      syncTimer = deps.setTimeout(function () { syncTimer = null; sync(); }, ms);
    }

    /** サーバーの最新状態を取得して反映する。未送信の操作がある間は取得しない（終わってから行う）。 */
    function sync() {
      if (isBusy() || running) { needSync = true; return Promise.resolve({ applied: false, deferred: true }); }
      if (syncPromise) return syncPromise;
      var seq = mutationSeq;
      syncPromise = deps.api.get('getAllItems').then(function (res) {
        syncPromise = null;
        lastSyncAt = deps.now();
        var applied = applySnapshot(res.data, res.meta, seq);
        if (!applied) scheduleSync(300); // 取得中に手元が変わった → 落ち着いてからもう一度
        return { applied: applied };
      }, function (err) {
        syncPromise = null;
        throw err;
      });
      return syncPromise;
    }

    return {
      load: load,
      addItem: addItem,
      editItem: editItem,
      purchaseItem: purchaseItem,
      deleteItem: deleteItem,
      setAisle: setAisle,
      sync: sync,
      resume: resume,
      whenIdle: whenIdle,
      isBusy: isBusy,
      status: status,
      getItems: function (category) { return items[category] || []; },
      getAllItems: function () { return items; },
      findItem: findItem,
      lastSyncAt: function () { return lastSyncAt; },
      pendingItemIds: function () {
        var ids = {};
        outbox.forEach(function (op) { ids[op.itemId] = true; });
        return ids;
      },
      // テスト用
      _outbox: function () { return clone(outbox); }
    };
  }

  var api = { create: create, CACHE_KEY: CACHE_KEY, OUTBOX_KEY: OUTBOX_KEY };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ShoppingSync = api;
})(typeof window !== 'undefined' ? window : this);
