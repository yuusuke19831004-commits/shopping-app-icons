/**
 * 家族 買い物リスト - Service Worker
 *
 * 目的: 静的ファイル（HTML/CSS/JS/アイコン）を端末に保存して、起動を速くする。
 *
 * 【方針】
 * ・Apps ScriptのAPI通信（データ取得・追加・購入・削除など）は一切キャッシュしない（素通し）。
 *   買い物データの鮮度は app.js / sync.js 側（localStorage＋裏での同期）で担保する。
 * ・静的ファイルは「バージョン単位でまとめて」保存する。
 *     install : 全ファイルをネットワークから取り直して（HTTPキャッシュを無視）新しいキャッシュへ保存。
 *               1つでも取得に失敗したらインストール全体を失敗させる＝古い版のまま動き続ける
 *               （index.html だけ新しく app.js は古い、という版の混在で白画面になる事故を防ぐ）。
 *     fetch   : 現在のバージョンのキャッシュから返す（cache-first）。バックグラウンドでの個別更新はしない。
 *     activate: 古いバージョンのキャッシュを削除し、すぐに新しいSWが制御を引き継ぐ。
 * ・新しい版への切り替えは、ページ側(app.js)が「未送信の操作が無い安全なタイミング」で
 *   1回だけ再読み込みして行う。
 *
 * 【更新の手順（app.js 等を変更したとき）】
 *   CACHE_VERSION をファイル内容から自動で書き換えるスクリプトを使う:
 *       node tools/bump-sw-version.js
 *   （CACHE_VERSION が変わらないと、端末は古い版を使い続ける。必ず実行してからアップロードする）
 */

var CACHE_VERSION = 'h-2eddb5686c';
var CACHE_PREFIX = 'shopping-app-static-';
var CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

// キャッシュ対象は「同一オリジンの静的ファイルのみ」。Apps ScriptのURLは含めない。
var STATIC_ASSETS = [
  './',
  './index.html',
  './style.css',
  './sync.js',
  './app.js',
  './manifest.json',
  './icon-touch.png',
  './favicon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(function (cache) {
        return Promise.all(STATIC_ASSETS.map(function (url) {
          // cache:'reload' … ブラウザのHTTPキャッシュ（GitHub Pagesは約10分）を使わず、必ず最新を取得する
          return fetch(new Request(url, { cache: 'reload' })).then(function (res) {
            if (!res || !res.ok) throw new Error('取得に失敗: ' + url + ' (' + (res && res.status) + ')');
            return cache.put(url, res);
          });
        }));
      })
      .then(function () {
        return self.skipWaiting();
      })
      .catch(function (err) {
        // 失敗したら、作りかけのキャッシュを捨ててインストールを失敗させる（旧版のまま動き続ける）
        return caches.delete(CACHE_NAME).then(function () { throw err; });
      })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys()
      .then(function (names) {
        return Promise.all(
          names
            .filter(function (name) { return name.indexOf(CACHE_PREFIX) === 0 && name !== CACHE_NAME; })
            .map(function (name) { return caches.delete(name); })
        );
      })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;

  // GET以外（Apps Scriptへの書き込みPOSTなど）はService Workerで一切介入しない
  if (request.method !== 'GET') return;

  var url = new URL(request.url);

  // 同一オリジン以外（Apps Script Web API = script.google.com など）は素通し（キャッシュしない）
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(request, { cacheName: CACHE_NAME, ignoreSearch: true }).then(function (cached) {
      if (cached) return cached;
      // キャッシュに無いもの（api-test.html 等）はネットワークへ。保存はしない。
      return fetch(request).catch(function (err) {
        if (request.mode === 'navigate') {
          // オフラインでの画面遷移は、保存済みの index.html を返す
          return caches.match('./index.html', { cacheName: CACHE_NAME }).then(function (fallback) {
            if (fallback) return fallback;
            throw err;
          });
        }
        throw err;
      });
    })
  );
});
