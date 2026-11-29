/**
 * bridge.js - 引擎可插拔层（主线程门面）
 *
 * 把"两个完全不同的引擎"（纯 JS 的 wukong、WASM 的 Pikafish）收敛成同一套
 * 异步接口，app.js 只跟这一层打交道，不需要知道底下是 Worker、WASM 还是
 * 纯 JS 搜索，也不需要知道 Pikafish 要额外下载 49MB 权重。
 *
 * 关键机制：
 *
 * · **seq 请求-响应配对**。每次 search 分配一个自增 seq，只认带匹配 seq 的回包。
 *   这一条同时解决两件事：
 *     1) 引擎来不及处理时会有过期回包，靠 seq 丢弃；
 *     2) pikafish-engine.js 自带的处理器会**主动**往主线程发不带 seq 的
 *        `BEST_MOVE` / `INFO`（它在收到 bestmove 时抢先发一次），这里只认
 *        带 seq 的，天然把它过滤掉，否则档位采样会被绕过。
 *
 * · **懒加载 + 切换即销毁**。wukong 只有 57KB，页面加载时就预热，切档瞬时；
 *   Pikafish 带 49MB 权重，只在用户真的选到高档位时才创建 Worker。
 *
 * · **超时兜底**。加载 90s、搜索按档位 movetime 推算。超时不静默 ——
 *   一律 reject 并带上可读原因，让上层能提示用户而不是卡住。
 *
 * @license GPL-3.0
 */

(function (global) {
  'use strict';

  var ENGINES = {
    wukong: {
      id: 'wukong',
      label: '内置 JS 引擎',
      workerUrl: 'js/engines/wukong/wukong.worker.js',
      weightBytes: 0
    },
    pikafish: {
      id: 'pikafish',
      label: 'Pikafish (WASM + NNUE)',
      workerUrl: 'js/worker/pikafish.worker.js',
      weightBytes: 51585654
    }
  };

  var LOAD_TIMEOUT_MS = 90000;

  // 搜索超时。产物没有 asyncify，`go` 一旦开始就无法中断，所以这个值必须
  // 明显大于引擎自己的时间上限（档位的 maxMs），只作为"引擎真的没反应"的
  // 兜底 —— 设得太紧会把首次搜索（线程池冷启动、置换表为空）误判成失败。
  var SEARCH_TIMEOUT_SLACK_MS = 30000;
  var MIN_SEARCH_TIMEOUT_MS = 45000;

  /*
   * 内置 JS 引擎（1~3 档）超时。它的 maxMs 只有 1~3 秒，冷启动也几乎为 0，
   * 所以不需要 Pikafish 那种宽松的超时 —— 沿用一个 45 秒的常量意味着：
   * 一旦它卡住，老人要盯着一动不动的棋盘等 45 秒。
   * 对第 1 档来说超过 10 秒就已经等于"坏掉了"，早点失败、早点重试才有意义。
   */
  var WUKONG_TIMEOUT_MS = 10000;

  function timeoutFor(engineId, level) {
    if (engineId === 'wukong') {
      return Math.max(WUKONG_TIMEOUT_MS, (level.maxMs || 0) + 5000);
    }
    return Math.max(MIN_SEARCH_TIMEOUT_MS, (level.maxMs || 0) + SEARCH_TIMEOUT_SLACK_MS);
  }

  // 每个引擎的运行时状态
  var runtimes = {};

  // 事件回调
  var handlers = {
    onProgress: null,  // ({engine, loaded, total, ratio})
    onStage: null,     // ({engine, stage})  stage: 'weights' | 'engine' | 'handshake' | 'ready'
    onError: null      // ({engine, message})
  };

  var seqCounter = 0;

  function nextSeq() {
    seqCounter += 1;
    return seqCounter;
  }

  function runtimeOf(engineId) {
    if (!runtimes[engineId]) {
      runtimes[engineId] = {
        id: engineId,
        worker: null,
        ready: false,
        loadPromise: null,
        loadResolve: null,
        loadReject: null,
        blobTried: false, // 是否已经用 Blob 方式重试过（只试一次，避免死循环）
        pending: {}      // seq -> {resolve, reject, timer}
      };
    }
    return runtimes[engineId];
  }

  /** 订阅进度/阶段/错误事件 */
  function configure(options) {
    options = options || {};
    if (options.onProgress) handlers.onProgress = options.onProgress;
    if (options.onStage) handlers.onStage = options.onStage;
    if (options.onError) handlers.onError = options.onError;
  }

  function emit(name, payload) {
    if (handlers[name]) handlers[name](payload);
  }

  // ---------------------------------------------------------------------------
  // Worker 生命周期
  // ---------------------------------------------------------------------------

  /*
   * ⚠️ Worker 被「跨源隔离」拒绝 —— 线上瘫痪过第三次，必读
   *
   * 背景：4~6 档的 Pikafish 是 pthread 构建（-sPTHREAD_POOL_SIZE），必须有
   * SharedArrayBuffer，必须有 COOP+COEP 跨源隔离。而 GitHub Pages 不能发送
   * 自定义响应头，隔离只能由 sw.js 合成导航响应来注入。
   *
   * 症状：一旦隔离生效（crossOriginIsolated === true）且文档由 SW 服务，
   * `new Worker('js/engines/wukong/wukong.worker.js')` 会在 **3 毫秒内**
   * 触发 error，ErrorEvent 的 message / filename 全是空字符串 ——
   * 连网络请求都没发出去。界面表现为「引擎加载失败：引擎 Worker 出错」，
   * 电脑一步不走。
   *
   * 试过但没用的办法：给子资源补 Cross-Origin-Resource-Policy: same-origin。
   * 实测该头确实到达浏览器（fetch 能读到），Worker 仍然被拒。
   *
   * 有效的办法：把脚本内容取下来，importScripts 的相对路径重写成绝对 URL，
   * 装进 Blob 再建 Worker。Blob URL 被视为同源，COEP 直接放行 ——
   * 线上实测 74ms 就回 READY。
   *
   * 策略：先直连（本地开发、无隔离环境走这条，零额外开销）。
   * 直连「秒失败且没有任何错误信息」= 被策略拒绝，此时才改用 Blob 重试一次。
   * 这个判据不会误伤真正的脚本报错 —— 那种一定有 message。
   */
  var BOOT_REJECT_MS = 1500;

  /** 把源码里 importScripts 的相对路径改成基于 base 的绝对路径 */
  function rewriteImportScripts(src, base) {
    return src.replace(/importScripts\s*\(([^)]*)\)/g, function (whole, args) {
      var parts = args.split(',').map(function (raw) {
        var path = raw.trim().replace(/^['"]|['"]$/g, '');
        if (!path || /^(https?:|blob:|data:)/i.test(path)) return JSON.stringify(path);
        return JSON.stringify(new URL(path, base).href);
      });
      return 'importScripts(' + parts.join(', ') + ')';
    });
  }

  function spawn(engineId) {
    var runtime = runtimeOf(engineId);
    var meta = ENGINES[engineId];
    if (!meta) throw new Error('未知引擎: ' + engineId);

    runtime.ready = false;
    runtime.loadPromise = new Promise(function (resolve, reject) {
      runtime.loadResolve = resolve;
      runtime.loadReject = reject;
    });

    attachWorker(engineId, meta, meta.workerUrl, false);
    return runtime;
  }

  /**
   * 用给定 URL 拉起 Worker 并接好事件。
   * viaBlob=true 表示这已经是兜底路径，失败时不再重试。
   */
  function attachWorker(engineId, meta, url, viaBlob) {
    var runtime = runtimeOf(engineId);
    var startedAt = Date.now();
    var worker;

    try {
      worker = new Worker(url);
    } catch (err) {
      if (!viaBlob) {
        bootViaBlob(engineId, meta);
        return;
      }
      failLoad(engineId, '引擎 Worker 无法创建：' + (err && err.message));
      return;
    }

    runtime.worker = worker;

    worker.onmessage = function (event) {
      handleMessage(engineId, event.data);
    };

    worker.onerror = function (event) {
      var message = (event && event.message) ? event.message : '';
      var elapsed = Date.now() - startedAt;

      /*
       * ① 秒失败 + 没有任何错误信息 = 被隔离策略拒绝（不是脚本内部报错）。
       *    换 Blob 再拉起一次。只试一次，避免无限循环。
       */
      if (!viaBlob && !message && !runtime.ready && elapsed < BOOT_REJECT_MS) {
        bootViaBlob(engineId, meta);
        return;
      }

      var readable = message || '引擎 Worker 出错';
      /*
       * ⚠️ 曾经的死锁：这里只调 failLoad，而 failLoad 开头有一句
       * `if (runtime.ready) return;` —— Worker 在**就绪之后**崩溃时它直接返回，
       * 于是 pending 里正在等回包的搜索永远不会 settle：
       * 界面既不报错也不走子，一直卡到 45 秒超时才吐一句"响应超时"。
       * 玩家看到的正是"电脑一步不走"。
       *
       * 现在：崩溃即当作错误抛给上层（触发重试/人话提示），并把 Worker 卸掉，
       * 让下一次 load 重新拉起一个干净的。
       */
      if (runtime.ready) {
        emit('onError', { engine: engineId, message: readable });
        settleAll(runtime, new Error(readable));
        unload(engineId);
        return;
      }
      failLoad(engineId, readable);
    };

    // 兜底：长时间没就绪就判失败，避免界面无限等待
    if (runtime.loadTimer) {
      clearTimeout(runtime.loadTimer);
      runtime.loadTimer = null;
    }
    runtime.loadTimer = setTimeout(function () {
      failLoad(engineId, '引擎加载超时（' + Math.round(LOAD_TIMEOUT_MS / 1000) + ' 秒未就绪）');
    }, LOAD_TIMEOUT_MS);

    worker.postMessage({ type: 'INIT_ENGINE' });
  }

  /**
   * 兜底：把 Worker 脚本取回来装进 Blob 再建 Worker。
   * 绕开「隔离文档拒绝同源 Worker 脚本」这条策略。
   */
  function bootViaBlob(engineId, meta) {
    var runtime = runtimeOf(engineId);
    if (runtime.blobTried) {
      failLoad(engineId, '浏览器拒绝了引擎 Worker');
      return;
    }
    runtime.blobTried = true;

    if (runtime.worker) {
      try { runtime.worker.terminate(); } catch (e) { /* 忽略 */ }
      runtime.worker = null;
    }
    if (runtime.loadTimer) {
      clearTimeout(runtime.loadTimer);
      runtime.loadTimer = null;
    }

    var base = new URL(meta.workerUrl, location.href).href;

    fetch(base, { credentials: 'same-origin' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      })
      .then(function (src) {
        var blob = new Blob([rewriteImportScripts(src, base)], {
          type: 'application/javascript'
        });
        attachWorker(engineId, meta, URL.createObjectURL(blob), true);
      })
      .catch(function (err) {
        failLoad(engineId, '引擎脚本读取失败：' + (err && err.message));
      });
  }

  function failLoad(engineId, message) {
    var runtime = runtimeOf(engineId);
    if (runtime.ready) return;
    if (runtime.loadTimer) {
      clearTimeout(runtime.loadTimer);
      runtime.loadTimer = null;
    }
    emit('onError', { engine: engineId, message: message });
    if (runtime.loadReject) {
      var reject = runtime.loadReject;
      runtime.loadResolve = null;
      runtime.loadReject = null;
      reject(new Error(message));
    }
  }

  function handleMessage(engineId, data) {
    data = data || {};
    var runtime = runtimeOf(engineId);

    if (data.type === 'LOAD_PROGRESS') {
      emit('onProgress', {
        engine: engineId,
        loaded: data.loaded,
        total: data.total,
        ratio: data.total ? (data.loaded / data.total) : 0
      });
      return;
    }

    if (data.type === 'LOAD_STAGE') {
      emit('onStage', { engine: engineId, stage: data.stage });
      return;
    }

    if (data.type === 'READY') {
      if (runtime.ready) return;   // 内建层与包装层各会发一条 READY，只处理第一条
      runtime.ready = true;
      if (runtime.loadTimer) {
        clearTimeout(runtime.loadTimer);
        runtime.loadTimer = null;
      }
      emit('onStage', { engine: engineId, stage: 'ready' });
      if (runtime.loadResolve) {
        var resolve = runtime.loadResolve;
        runtime.loadResolve = null;
        runtime.loadReject = null;
        resolve(runtime);
      }
      return;
    }

    if (data.type === 'ERROR') {
      var message = data.message || '引擎报错';
      if (!runtime.ready) {
        failLoad(engineId, message);
      } else {
        emit('onError', { engine: engineId, message: message });
      }
      // 出错也要把正在等这个回包的请求放掉，否则上层会一直挂着
      settleAll(runtime, new Error(message));
      return;
    }

    if (data.type === 'BEST_MOVE') {
      // 只认带 seq 的（内建层发的那条不带 seq，必须丢弃，见文件头）
      if (data.seq === undefined || data.seq === null) return;
      var best = take(runtime, data.seq);
      if (!best) return;
      best.resolve({
        move: data.move,
        info: data.info || null,
        legalMoves: (typeof data.legalMoves === 'number') ? data.legalMoves : null,
        engine: engineId
      });
      return;
    }

    if (data.type === 'VALIDATION_RESULT') {
      if (data.seq === undefined || data.seq === null) return;
      var check = take(runtime, data.seq);
      if (!check) return;
      check.resolve(!!data.legal);
      return;
    }

    if (data.type === 'POSITION_STATUS_RESULT') {
      if (data.seq === undefined || data.seq === null) return;
      var status = take(runtime, data.seq);
      if (!status) return;
      status.resolve((typeof data.count === 'number') ? data.count : null);
      return;
    }

    // 内建层不带 seq 的 INFO 等杂音一律忽略
  }

  function take(runtime, seq) {
    var entry = runtime.pending[seq];
    if (!entry) return null;
    delete runtime.pending[seq];
    if (entry.timer) clearTimeout(entry.timer);
    return entry;
  }

  function settleAll(runtime, error) {
    var seqs = Object.keys(runtime.pending);
    for (var i = 0; i < seqs.length; i++) {
      var entry = runtime.pending[seqs[i]];
      delete runtime.pending[seqs[i]];
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  /** 确保引擎已加载并返回 {worker, ready} 的 Promise */
  function load(engineId) {
    var runtime = runtimeOf(engineId);
    if (runtime.ready) return Promise.resolve(runtime);
    if (!runtime.worker) spawn(engineId);
    return runtime.loadPromise;
  }

  /** 销毁引擎 Worker，释放它的内存（Pikafish 的 Hash + 权重相当可观） */
  function unload(engineId) {
    var runtime = runtimeOf(engineId);
    if (!runtime.worker) return;
    settleAll(runtime, new Error('引擎已被卸载'));
    runtime.worker.terminate();
    runtime.worker = null;
    runtime.ready = false;
    runtime.blobTried = false;
    runtime.loadPromise = null;
    runtime.loadResolve = null;
    runtime.loadReject = null;
    if (runtime.loadTimer) {
      clearTimeout(runtime.loadTimer);
      runtime.loadTimer = null;
    }
  }

  function isReady(engineId) {
    return runtimeOf(engineId).ready;
  }

  function isLoaded(engineId) {
    return !!runtimeOf(engineId).worker;
  }

  // ---------------------------------------------------------------------------
  // 请求
  // ---------------------------------------------------------------------------

  function request(engineId, payload, timeoutMs) {
    var runtime = runtimeOf(engineId);
    var seq = nextSeq();
    return new Promise(function (resolve, reject) {
      runtime.pending[seq] = {
        resolve: resolve,
        reject: reject,
        timer: setTimeout(function () {
          delete runtime.pending[seq];
          reject(new Error('引擎响应超时（' + Math.round(timeoutMs / 1000) + ' 秒）'));
        }, timeoutMs)
      };
      payload.seq = seq;
      payload.type = payload.type || 'SEARCH_LEVEL';
      runtime.worker.postMessage(payload);
    });
  }

  /**
   * 让引擎在给定局面下按档位出一个着法。
   * @param {string} engineId
   * @param {{fen:string, startFen?:string, level:number, moves?:string[]}} options
   *        startFen + moves 用来让引擎重建完整的重复局面历史（只给当前 FEN
   *        的话引擎没有记忆，会主动走进重复循环）
   * @returns {Promise<{move:string, info:object|null, legalMoves:number|null}>}
   */
  function search(engineId, options) {
    var level = global.Difficulty.getLevel(options.level);
    var timeoutMs = timeoutFor(engineId, level);

    return load(engineId).then(function () {
      return request(engineId, {
        type: 'SEARCH_LEVEL',
        fen: options.fen,
        startFen: options.startFen || null,
        moves: options.moves || [],
        level: level.level
      }, timeoutMs);
    });
  }

  /**
   * 查一个局面下"行棋方"还有多少合法着法。返回 0 即该方被将死或困毙。
   * 象棋里无着可走即判负，所以这个数就是终局判定的依据 ——
   * xiangqi.js 里并没有 in_checkmate/in_stalemate 这类判定，全靠它。
   * @returns {Promise<number|null>} null 表示引擎没能算出来
   */
  function status(engineId, fen) {
    return load(engineId).then(function () {
      return request(engineId, {
        type: 'POSITION_STATUS',
        fen: fen
      // 这只是数合法着法个数，比搜索便宜得多；内置引擎同样不该等 45 秒。
      }, engineId === 'wukong' ? WUKONG_TIMEOUT_MS : MIN_SEARCH_TIMEOUT_MS);
    });
  }

  // ---------------------------------------------------------------------------
  // 能力探测
  // ---------------------------------------------------------------------------

  /**
   * Pikafish 走的是 pthread + SharedArrayBuffer 多线程路径，必须在
   * 跨源隔离（crossOriginIsolated）环境下才能构造共享内存。静态托管时这个
   * 环境由 sw.js 注入 COOP/COEP 提供，首次注册后会 reload 一次 ——
   * 在那之前选高档位必然失败。这里给出可查询的状态，让 UI 能提前禁用并解释原因。
   */
  function supportsThreadedWasm() {
    return typeof SharedArrayBuffer === 'function' && global.crossOriginIsolated === true;
  }

  var EngineBridge = {
    ENGINES: ENGINES,
    configure: configure,
    load: load,
    unload: unload,
    isReady: isReady,
    isLoaded: isLoaded,
    search: search,
    status: status,
    supportsThreadedWasm: supportsThreadedWasm
  };

  global.EngineBridge = EngineBridge;

})(typeof window !== 'undefined' ? window : this);
