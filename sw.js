/**
 * sw.js - 跨源隔离 + 离线缓存（单一 Service Worker）
 *
 * 为什么合并成一个：
 *   浏览器同一 scope 下只能有一个 active Service Worker，后注册的会顶掉先注册的。
 *   早期版本让 coi-serviceworker.js 单独注册负责 COOP/COEP、sw.js 负责缓存，
 *   结果 sw.js 一装上就把 coi 顶掉，下一次打开页面隔离头没了 →
 *   crossOriginIsolated=false → SharedArrayBuffer 不可用 → 4~6 档引擎彻底失效。
 *   所以隔离头和缓存必须由同一个 Worker 一起提供。
 *
 * 职责：
 *   1. 给「导航请求」注入 COOP/COEP —— SAB / WASM pthread 的前提。
 *   2. 给「所有同源子资源」补 Cross-Origin-Resource-Policy —— 见下方长注释，
 *      漏了这一条线上会整个引擎起不来。
 *   3. 离线缓存：只缓存图标这种不变资源。
 */

const CACHE_NAME = 'xiangqi-elder-v4';

/*
 * ⚠️ 为什么每个子资源都要补 CORP（2026-11-29 事故，必读）
 *
 * 症状：线上（GitHub Pages）"电脑一步不走"，状态条写「引擎加载失败：引擎 Worker 出错」，
 *       而本地 python server.py 一切正常，冒烟测试全绿。
 *
 * 根因：COEP: require-corp 是这里靠 Service Worker **合成响应**注入的。
 *       一旦文档的隔离策略来自 SW 合成响应，同源的 Worker 脚本就不再被默认信任，
 *       必须在响应上显式声明 Cross-Origin-Resource-Policy，否则：
 *         new Worker('js/engines/wukong/wukong.worker.js')
 *       会在**约 2 毫秒**内同步失败，ErrorEvent 的 message / filename 全是空字符串 ——
 *       看起来像"引擎 Worker 出错"，实际连请求都没发出去。
 *
 * 对照实验（真 Chrome，同一页面）：
 *   · SW 接管中，crossOriginIsolated=true  → Worker 2ms 失败
 *   · 注销 SW，  crossOriginIsolated=false → Worker 96ms 正常 READY
 *   本地测不出来，是因为 server.py 用**真实 HTTP 响应头**发 COOP/COEP，
 *   文档没有经过 SW 合成，不需要 CORP。
 *
 * 结论：隔离头由 SW 注入时，子资源必须自己声明同源可用。
 * 代价为零，漏了就是线上瘫痪。别删这三行。
 */

/*
 * 只预缓存「不会变」的东西：图标。
 * HTML/CSS/JS 一律不缓存 —— 见 fetch 处理器里的说明。
 */
const SHELL_ASSETS = [
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

/** 拿同一个 body 重建响应，只换头（保持流式，不把内容读进内存）。 */
function rebuild(response, headers) {
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: headers
  });
}

/** 给响应补上跨源隔离头。顶层文档用。 */
function withIsolationHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return rebuild(response, headers);
}

/**
 * 给同源子资源补 CORP。
 * 不补的话 COEP 会拒绝 Worker 脚本（见文件顶部事故说明）。
 */
function withCorp(response) {
  // opaque / error 响应改不了头，原样返回
  if (!response || response.type === 'opaque' || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return rebuild(response, headers);
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      // 单个资源失败不应该让整个安装失败
      return Promise.all(SHELL_ASSETS.map(function (url) {
        return cache.add(url).catch(function () { return null; });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        /*
         * 只清理**本应用自己的**旧版本缓存。
         * 绝不能无条件删掉所有非当前缓存 —— 引擎把 49MB NNUE 权重存在
         * 独立的 'pikafish-nnue-v1' 里，一旦被这里清掉，用户下次玩 4~6 档
         * 就要重新下载 49MB。老人手机上这是几十分钟的干等，还可能吃掉流量。
         */
        if (k !== CACHE_NAME && k.indexOf('xiangqi-elder-') === 0) {
          return caches.delete(k);
        }
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  /*
   * 导航请求：拿到 HTML 后补隔离头。
   * 这是 SharedArrayBuffer 能不能用的唯一开关，也是本文件存在的首要原因。
   * 断网时回落到缓存的首页，同样要补头 —— 否则离线打开就没有高档位。
   */
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then(function (res) {
        return withIsolationHeaders(res);
      }).catch(function () {
        return caches.match('./index.html').then(function (cached) {
          if (cached) return withIsolationHeaders(cached);
          return Response.error();
        });
      })
    );
    return;
  }

  // 权重与 wasm 不走这里的缓存 —— 由底座自己的三层查找负责
  if (url.pathname.endsWith('.nnue')) return;

  /*
   * HTML / CSS / JS / JSON 一律**不缓存**。
   * 这个应用会频繁迭代，把它们缓存住会导致「改了代码但页面还是旧的」，
   * 而且没有任何手段让用户强制刷新。对老人来说这尤其致命 ——
   * 他们不会知道要清缓存，只会以为应用坏了。
   *
   * 但**必须经过这里补 CORP**：Worker 脚本、importScripts 加载的引擎、
   * 页面脚本都在这一批里，少了 CORP 线上引擎直接起不来。
   * 不落缓存不影响离线能力：浏览器自己的 HTTP 缓存仍会生效。
   */
  if (url.pathname.endsWith('.html')
      || url.pathname.endsWith('.css')
      || url.pathname.endsWith('.js')
      || url.pathname.endsWith('.json')
      || url.pathname.endsWith('.wasm')) {
    event.respondWith(
      fetch(req).then(withCorp).catch(function () {
        return caches.match(req).then(function (cached) {
          return cached ? withCorp(cached) : Response.error();
        });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(req).then(function (cached) {
      const network = fetch(req).then(function (res) {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(req, copy).catch(function () { /* 配额不足时忽略 */ });
          });
        }
        return res;
      }).catch(function () {
        return Response.error();
      });
      return Promise.resolve(cached || network).then(withCorp);
    })
  );
});
