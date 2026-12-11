/**
 * e2e.test.js - 适老化 UI 的端到端交互验证
 *
 * 用 jsdom 加载真实页面，模拟真实点击，断言 DOM 状态。
 * 比浏览器手动点击更可靠 —— 每个断言都可复现。
 *
 * 运行：node test/e2e.test.js
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const APP_DIR = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, msg) {
  if (cond) { pass++; console.log('  PASS  ' + msg); }
  else { fail++; failures.push(msg); console.log('  FAIL  ' + msg); }
}

function section(title) {
  console.log('\n=== ' + title + ' ===');
}

function readFile(rel) {
  return fs.readFileSync(path.join(APP_DIR, rel), 'utf8');
}

async function main() {
  const html = readFile('index.html');
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => {
    // Worker / WASM 在 jsdom 里不可用，这些是预期的
    const msg = String(e && e.message || e);
    if (/Worker|WebAssembly|not implemented/i.test(msg)) return;
    console.log('  [jsdom] ' + msg.slice(0, 160));
  });

  /*
   * 起一个本地静态服务器，让 JSDOM 用 resources:'usable' 真实去拉
   * index.html 里的 <script src>。这样脚本的加载与执行顺序、
   * DOMContentLoaded 的触发时机，都与真实浏览器一致 ——
   * 比手工注入脚本可靠得多。
   */
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]);
    const file = path.join(APP_DIR, rel === '/' ? 'index.html' : rel);
    if (!file.startsWith(APP_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end('not found'); return;
    }
    const ext = path.extname(file);
    const type = ext === '.js' ? 'text/javascript'
      : ext === '.css' ? 'text/css'
      : ext === '.html' ? 'text/html'
      : ext === '.json' ? 'application/json'
      : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
    res.end(fs.readFileSync(file));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:' + port + '/index.html',
    virtualConsole: vc,
    beforeParse(window) {
      // jsdom 没有布局引擎，给几个 API 打桩
      window.HTMLCanvasElement.prototype.getContext = () => null;
      window.navigator.vibrate = () => true;
      window.scrollTo = () => {};
      window.Element.prototype.scrollIntoView = function () {};

      /*
       * jsdom 没有 Web Worker。bridge.js 在 Worker 缺失时会抛 ReferenceError，
       * 而这个异常发生在 app.js 的 DOMContentLoaded 回调里 ——
       * 一旦抛出，后面的初始化（棋盘渲染、菜单绑定）全部不执行。
       * 所以这里给一个最小可用的 Worker 桩。
       */
      class FakeWorker {
        constructor() {
          this.onmessage = null;
          this.onerror = null;
          this.postMessage = () => {};
          this.terminate = () => {};
        }
        addEventListener() {}
        removeEventListener() {}
      }
      window.Worker = FakeWorker;
      window.SharedArrayBuffer = window.SharedArrayBuffer || function () { return new ArrayBuffer(0); };

    }
  });

  const { window } = dom;
  const doc = window.document;

  // 等 DOM 完全就绪（body 存在）
  await new Promise((resolve) => {
    if (doc.body) return resolve();
    window.addEventListener('DOMContentLoaded', resolve);
    setTimeout(resolve, 3000);
  });

  await new Promise((r) => setTimeout(r, 200));

  const $ = (id) => doc.getElementById(id);
  /*
   * 可见性判定。
   * jsdom 没有布局引擎，offsetParent 恒为 null，所以不能用它。
   * 改用：元素存在 + 计算样式里没有 display:none / visibility:hidden。
   * 另加一条「祖先链上没有 .hide」，等价于实际可见。
   */
  const visible = (el) => {
    if (!el) return false;
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    // 祖先链上不能有 .hide（底座的 .hide 是 display:none !important）
    let p = el;
    while (p && p !== doc.body) {
      if (p.classList && p.classList.contains('hide')) return false;
      p = p.parentElement;
    }
    return true;
  };

  // ---------------------------------------------------------------------
  section('1. 首屏结构');
  // ---------------------------------------------------------------------
  ok(visible($('pvebtn')), '首屏「和电脑下棋」按钮可见');
  ok(visible($('elder-pastbtn')), '首屏「挑战过去的自己」按钮可见');
  ok(visible($('elder-scoresbtn')), '首屏「我的成绩」按钮可见');
  ok(visible($('pvpbtn')), '首屏「和家里人下」按钮可见');
  ok(visible($('board-container')), '棋盘可见');
  ok($('menu-mode-pve').classList.contains('hide'), '先手菜单初始隐藏');
  ok($('menu-level').classList.contains('hide'), '难度菜单初始隐藏');
  ok($('ai-panel').classList.contains('collapsed'), '引擎数据面板默认折叠');

  section('2. 棋盘渲染');
  // ---------------------------------------------------------------------
  // 底座 app.js 在 DOMContentLoaded 时才 new XiangqiBoard()，
  // 这里再等一拍，确保渲染完成。
  await new Promise((r) => setTimeout(r, 300));
  const cells = doc.querySelectorAll('.xiangqi-cell');
  const pieces = doc.querySelectorAll('.xiangqi-piece');
  ok(cells.length === 90, '棋盘渲染 90 格（实际 ' + cells.length + '）');
  ok(pieces.length === 32, '棋子渲染 32 颗（实际 ' + pieces.length + '）');
  // 棋子文字应为中文
  const pieceTexts = Array.from(pieces).map((p) => p.textContent);
  ok(pieceTexts.indexOf('帅') >= 0 && pieceTexts.indexOf('車') >= 0,
     '棋子用汉字显示（帅/車）');

  section('3. 菜单流转');
  // ---------------------------------------------------------------------
  /*
   * 这里必须用 visible()（查计算样式）而不是 classList.contains('hide')。
   *
   * 上一版只断言类名，于是放过了主功能走不下去的缺陷：.board-option-type 的
   * 基础规则是 display:none，只有 #menu 另写了 display:flex。类名去掉了、
   * 元素仍然隐形，测试全绿而真人点「和电脑下棋」后菜单一片空白、无处可点。
   * 「类名改了」不等于「用户看得见」——这条以后所有显隐断言都按此办理。
   */
  $('pvebtn').click();
  ok(visible($('menu-mode-pve')), '点「和电脑下棋」→ 先手菜单真的显示出来');
  ok(!visible($('menu')), '主菜单已隐藏');

  $('pfbtn').click();
  ok(visible($('menu-level')), '点「我先走」→ 难度菜单真的显示出来');
  ok(!visible($('menu-mode-pve')), '先手菜单已隐藏');
  ok(visible(doc.querySelector('.level-btn[data-level="3"]')), '难度按钮真的可见（看得见才点得着）');

  section('4. 中文记谱');
  // ---------------------------------------------------------------------
  const N = window.Notation;
  ok(typeof N === 'object', '记谱模块已加载');
  if (N) {
    const g = new window.Xiangqi();
    ok(N.moveToChinese(g.board, 7 * 9 + 7, 7 * 9 + 4) === '炮二平五', '红底炮 → 炮二平五');
    ok(N.moveToChinese(g.board, 0 * 9 + 7, 2 * 9 + 6) === '马8进7', '黑马 → 马8进7');
    ok(N.moveToChinese(g.board, 9 * 9 + 7, 7 * 9 + 6) === '马二进三', '红马 → 马二进三');
    ok(N.moveToChinese(g.board, 7 * 9 + 1, 7 * 9 + 4) === '炮八平五', '红左炮 → 炮八平五');
    ok(N.moveToChinese(g.board, 9 * 9 + 3, 8 * 9 + 4) === '仕六进五', '红仕 → 仕六进五');
  }

  section('5. 适老模块挂载');
  // ---------------------------------------------------------------------
  const E = window.Elder;
  ok(typeof E === 'object', '适老模块已加载');
  if (E) {
    ok(typeof E.feedbackMove === 'function', '落子反馈（触觉+音效）已实现');
    ok(typeof E.saveGame === 'function', '战绩存储已实现');
    ok(typeof E.listGames === 'function', '战绩读取已实现');
    ok(typeof E.updateDifficulty === 'function', '自动升降档已实现');
    ok(typeof E.renderReview === 'function', '复盘卡渲染已实现');
    ok(typeof E.renderScores === 'function', '成绩页已实现');
    ok(typeof E.exportScores === 'function', '成绩导出已实现');
    ok(typeof E.showHome === 'function', '回到首页已实现');
  }
  ok(typeof window.Review === 'object', '复盘引擎已加载');

  section('6. 难度表完整性');
  // ---------------------------------------------------------------------
  const D = window.Difficulty;
  ok(D && D.LEVELS.length === 6, '六档难度定义完整');
  if (D) {
    ok(D.LEVELS.slice(0, 3).every((l) => l.engine === 'wukong'), '档 1-3 用内置 JS 引擎（零下载）');
    ok(D.LEVELS.slice(3).every((l) => l.engine === 'pikafish'), '档 4-6 用 Pikafish WASM');
    ok(D.getLevel(4).temperature === 120, '档 4 温度参数保留原作者实测值 120');
  }

  section('7. 复盘卡文案（无数字、无术语）');
  // ---------------------------------------------------------------------
  if (E) {
    const html2 = E.renderReview({
      title: '这盘有进步的地方',
      goodMove: '炮二平五',
      goodText: '第 1 步你走炮二平五，这一步很到位。',
      badMove: '马八进七',
      badText: '这步之后你的马就被吃了，当时应该走炮五进七，那样就不会丢子。',
      tip: '你第 1 步走的炮二平五就挺好，下盘遇到类似局面可以再来一次。'
    });
    ok(html2.indexOf('👍') >= 0, '复盘卡包含「做对了」的肯定');
    ok(html2.indexOf('👉') >= 0, '复盘卡包含「可以更好」的指引');
    ok(html2.indexOf('💡') >= 0, '复盘卡包含下一步建议');
    ok(html2.indexOf('厘分') < 0 && html2.indexOf('NPS') < 0, '复盘卡不含专业术语');
  }

  section('8. PWA 资源');
  // ---------------------------------------------------------------------
  const manifest = JSON.parse(readFile('manifest.json'));
  ok(manifest.name.length > 0, 'manifest 有应用名：' + manifest.name);
  ok(manifest.display === 'standalone', 'manifest 为独立窗口模式（添加到桌面后像 App）');
  ok(manifest.icons.length >= 2, 'manifest 有 ' + manifest.icons.length + ' 个图标');
  for (const icon of manifest.icons) {
    ok(fs.existsSync(path.join(APP_DIR, icon.src)), '图标文件存在：' + icon.src);
  }
  ok(fs.existsSync(path.join(APP_DIR, 'sw.js')), 'Service Worker 存在');
  // 版本号只增不减：只要 >= 当前基线即可，避免每次递增都要改测试
  var swSrc = readFile('sw.js');
  var cacheVer = (swSrc.match(/CACHE_NAME\s*=\s*'xiangqi-elder-v(\d+)'/) || [])[1];
  ok(cacheVer && Number(cacheVer) >= 3,
     'SW 缓存版本已递增（强制淘汰旧缓存）：v' + (cacheVer || '未找到'));

  /*
   * 以下三项是踩过的坑，必须由测试守住：
   *   1. 跨源隔离头必须由 SW 给导航响应注入，否则 SharedArrayBuffer 不可用
   *   2. 隔离与缓存必须是**同一个** SW —— 同 scope 下后注册的会顶掉先注册的，
   *      拆成两个会导致「第一次能玩高难度，之后永远不行」
   *   3. activate 不能无差别删缓存 —— 会把 49MB NNUE 权重缓存一起清掉
   */
  ok(/req\.mode\s*===\s*'navigate'/.test(swSrc) &&
     /Cross-Origin-Opener-Policy/.test(swSrc) &&
     /Cross-Origin-Embedder-Policy/.test(swSrc),
     'SW 给导航响应注入 COOP/COEP（SharedArrayBuffer 前提）');
  ok(/indexOf\('xiangqi-elder-'\)/.test(swSrc),
     'SW 只清理自己的旧缓存，不误删 NNUE 权重缓存');
  var htmlSrc = readFile('index.html');
  ok(htmlSrc.indexOf('coi-serviceworker') < 0,
     'index.html 不再单独加载 coi-serviceworker（避免双 SW 互相顶掉）');

  /*
   * 品牌一致性：「老将」是产品名，但首屏大标题必须保留「中国象棋」——
   * 老人靠这四个字识别"这是什么"，换成品牌名会让他们认不出。
   * 品牌名只能以小字标记的形式存在。
   */
  ok(htmlSrc.indexOf('老将') >= 0, '首屏有品牌标记「老将」');
  ok(htmlSrc.indexOf('中国象棋</title>') >= 0 || /title[^>]*>老将 · 中国象棋/.test(htmlSrc),
     '页面标题含「中国象棋」关键词（便于浏览器标签识别）');
  ok(htmlSrc.indexOf('title-brand') >= 0, '品牌标记使用独立样式类，不占大标题位置');
  // 升级路径：旧 Worker 换新后要自动刷新，否则老用户永远卡在「高档位不可用」
  var regSrc = readFile('js/sw-register.js');
  ok(/updateViaCache:\s*'none'/.test(regSrc),
     'SW 注册绕过 HTTP 缓存（否则升级要等 10 分钟才生效）');
  ok(/controllerchange/.test(regSrc) && /!window\.crossOriginIsolated/.test(regSrc),
     'SW 升级后自动刷新一次，恢复跨源隔离');

  // ---------------------------------------------------------------------
  section('9. 挑战过去的自己（复用过去的档位）');
  // ---------------------------------------------------------------------
  /*
   * 曾经的真实缺陷：首屏「挑战过去的自己」是卖点按钮，但点击回调里引用的
   * `global.elderStartPastSelf` 全局从未定义，所以任何情况下都只显示
   * 「还没有可以挑战的旧棋局」—— 有历史棋局也一样。点了没反应，属于死按钮。
   */
  ok(typeof E.startPastSelf === 'function',
     '「挑战过去的自己」已实现（此前是死按钮）');
  var elderSrc = readFile('js/elder.js');
  ok(elderSrc.indexOf('global.elderStartPastSelf') < 0,
     '按钮不再依赖未定义的 elderStartPastSelf 全局');

  // 无历史记录时（jsdom 没有 IndexedDB，listGames 会回落为空数组）
  $('elder-pastbtn').click();
  await new Promise((r) => setTimeout(r, 60));
  ok(/还没有可以挑战的旧棋局/.test($('elder-status').textContent),
     '没有旧棋局时给出人话提示，而不是静默无反应');
  ok(!$('board-options').classList.contains('hide'),
     '没有旧棋局时不收起菜单（否则用户以为界面坏了）');

  // 有历史记录时：桩掉 listGames，验证取的是「最早那一局」
  var started = [];
  var realOnGameStart = window.onGameStart;
  window.onGameStart = function (mode, side, level) {
    started.push({ mode: mode, side: side, level: level });
  };
  var origListGames = E.listGames;
  E.listGames = function () {
    return Promise.resolve([
      // 最新的在前（与真实 listGames 的排序一致）
      { time: Date.now() - 2 * 86400000, level: 5, side: 'r', result: 'win' },
      { time: Date.now() - 90 * 86400000, level: 2, side: 'b', result: 'loss' }
    ]);
  };

  $('elder-pastbtn').click();
  await new Promise((r) => setTimeout(r, 60));
  ok(started.length === 1, '有旧棋局时会真的开局');
  ok(started[0] && started[0].mode === 'pve', '走人机对战');
  ok(started[0] && started[0].level === 2,
     '用最早那一局的档位（2 档），不是最近一局（5 档）');
  ok(started[0] && started[0].side === 'b', '沿用当时的执子方（黑方）');
  ok($('board-options').classList.contains('hide'),
     '确认开局后才收起菜单面板');
  /*
   * 「跟谁下」必须是常驻说明条，不能走状态条。
   * 状态条会被"轮到X方走子""引擎思考中"这类高频消息瞬间覆盖 ——
   * 之前就是塞在状态条里，实测被顶掉，玩家根本不知道自己在下什么局。
   */
  var banner = $('elder-past-banner');
  ok(banner && !banner.classList.contains('hide'), '常驻说明条已显示');
  ok(banner && /三个月前/.test(banner.textContent),
     '明确告知是多久以前的水平（不能谎称三个月）');
  ok(banner && /第 2 档/.test(banner.textContent),
     '说明条带上档位，否则赢了第 2 档会误以为自己进步了');
  ok(banner && /初级/.test(banner.textContent),
     '档位同时给中文名，不只给数字');

  E.listGames = origListGames;
  window.onGameStart = realOnGameStart;

  // ---------------------------------------------------------------------
  section('10. 执子方标签与「点了不走」的反馈');
  // ---------------------------------------------------------------------
  /*
   * 真实事故（Jay 报「黑棋直接不走」）：玩家执黑时，两个徽标写成
   * 「黑方=AI 先手 / 红方=玩家」，左右颠倒。玩家以为自己是红棋，
   * 去点红子，而那些子属于电脑 —— 点击被静默忽略，一步都不动。
   */
  const appSrc = readFile('js/app.js');
  ok(/playerSide === COLOR_RED\)[\s\S]{0,80}blackEl\.textContent = '电脑'/.test(appSrc),
     '玩家执红时：黑方标「电脑」');
  ok(/else \{[\s\S]{0,120}blackEl\.textContent = '您'[\s\S]{0,80}redEl\.textContent = '电脑先走'/.test(appSrc),
     '玩家执黑时：黑方标「您」、红方标「电脑先走」（不能左右颠倒）');

  try { window.onGameStart('pve', 'b', 1); } catch (e) { /* jsdom 无 Worker，徽标已先写好 */ }
  ok($('black-score').textContent === '您', '执黑：黑方徽标是「您」');
  ok(/电脑/.test($('red-score').textContent), '执黑：红方徽标是电脑');

  try { window.onGameStart('pve', 'r', 1); } catch (e) { /* 同上 */ }
  ok($('red-score').textContent === '您', '执红：红方徽标是「您」');
  ok(/电脑/.test($('black-score').textContent), '执红：黑方徽标是电脑');

  // 点对方的棋子必须给话，不能静默 —— 而且根本不该选中
  const cells2 = doc.querySelectorAll('.xiangqi-cell');
  cells2[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  ok(/这是电脑的棋/.test($('elder-status').textContent),
     '点电脑的棋子会明确提示（此前是静默无反应）');
  ok(/下面/.test($('elder-status').textContent),
     '提示里说清自己的棋在哪半边（棋盘不翻转，执黑时在上方）');
  ok(!doc.querySelector('.xiangqi-cell.selected'),
     '电脑的棋子不会被选中高亮（避免"点了有反应但棋不走"）');

  // ---------------------------------------------------------------------
  section('11. 引擎异常不再造成死局');
  // ---------------------------------------------------------------------
  const bridgeSrc = readFile('js/engines/bridge.js');
  /*
   * 曾经的死锁：worker.onerror 只调 failLoad，而 failLoad 开头
   * `if (runtime.ready) return;` —— 就绪后崩溃时直接返回，
   * pending 里的搜索永不 settle，界面卡到 45 秒超时才有反应。
   */
  ok(/runtime\.ready\)[\s\S]{0,260}settleAll\(runtime, new Error\(readable\)\)/.test(bridgeSrc),
     'Worker 就绪后崩溃会 settle 挂起请求（否则静默死锁）');
  ok(/settleAll\(runtime, new Error\(readable\)\)[\s\S]{0,120}unload\(engineId\)/.test(bridgeSrc),
     'Worker 崩溃后卸载，下次 load 重新拉起');
  /*
   * 电脑走不出有效着法时，以前每个分支只 setStatus 然后 return，
   * 形成"轮到电脑走、它走不出来、玩家也走不了"的永久死局。
   */
  ok(typeof appSrc === 'string' && /function aiFailed/.test(appSrc),
     '电脑走子失败有统一兜底处理');
  ok(/aiFailCount <= 2/.test(appSrc), '失败会先自动重试两次');
  ok(/重新开始/.test(appSrc) && /悔棋/.test(appSrc),
     '彻底失败时给出人话出路（重新开始 / 悔棋），不留死局');
  ok(!/引擎返回了无法解析的着法/.test(appSrc),
     '不再把技术错误原文丢给用户');
  // 内置引擎不该让用户等 45 秒
  ok(/WUKONG_TIMEOUT_MS/.test(bridgeSrc) && /timeoutFor/.test(bridgeSrc),
     '超时按引擎分级（内置引擎不再沿用 45 秒）');

  /*
   * 12. 跨源隔离由 SW 注入时，子资源必须声明 CORP
   *
   * 2026-11-29 线上瘫痪：GitHub Pages 不发 COOP/COEP，隔离头只能由 sw.js
   * 合成响应注入。一旦文档的隔离策略来自 SW，同源 Worker 脚本就必须带
   * Cross-Origin-Resource-Policy，否则被 COEP 拒绝 —— 症状是 2 毫秒报错、
   * message 为空，界面显示「引擎 Worker 出错」，电脑一步不走。
   *
   * 本地 python server.py 会直接发 COOP/COEP，所以本地测不出来。
   * 这一节是唯一能在本地拦住回归的地方。
   */
  console.log('\n=== 12. Service Worker 的 CORP 守卫（线上瘫痪过的根因） ===');
  ok(/Cross-Origin-Resource-Policy['"]\s*,\s*['"]same-origin['"]/.test(swSrc),
     'sw.js 会设置 Cross-Origin-Resource-Policy: same-origin');
  ok(/function withCorp/.test(swSrc), '有 withCorp() 统一补头函数');
  ok(/endsWith\('\.js'\)[\s\S]{0,400}respondWith/.test(swSrc),
     'JS 请求经过 respondWith 补头（不能直接 return 放过）');
  ok(/endsWith\('\.wasm'\)/.test(swSrc), 'WASM 也在补头范围内');
  ok(/url\.pathname\.endsWith\('\.nnue'\)\) return;/.test(swSrc),
     '49MB 权重仍原样放过（不参与重包装，避免拖慢与范围请求问题）');
  ok(/withCorp\(response\)|withIsolationHeaders\(response\)/.test(swSrc),
     '子资源补头逻辑确实被调用，不是只定义函数');
  ok(/Cross-Origin-Opener-Policy/.test(swSrc) && /Cross-Origin-Embedder-Policy/.test(swSrc),
     '导航仍注入 COOP/COEP（4~6 档 SAB 的前提）');
  ok(/if \(!response \|\| response\.type === 'opaque' \|\| response\.status === 0\) return response;/.test(swSrc),
     'opaque 响应不改头（new Response 遇到 status 0 会抛错）');

  /*
   * 13. 隔离环境下 Worker 的 Blob 兜底
   *
   * 实测结论：CORP 头补上后 Worker 仍被 COEP 拒绝（3ms 无 message 的 error），
   * 而同一页面里 Blob URL 建的 Worker 74ms 就 READY。
   * 所以引擎桥必须有这条兜底，否则线上 1~3 档全废。
   */
  console.log('\n=== 13. 引擎 Worker 的 Blob 兜底 ===');
  ok(/function bootViaBlob/.test(bridgeSrc), '有 bootViaBlob() 兜底路径');
  ok(/function rewriteImportScripts/.test(bridgeSrc),
     'importScripts 相对路径会被改写成绝对 URL（Blob 里相对路径会解析失败）');
  ok(/elapsed < BOOT_REJECT_MS/.test(bridgeSrc) && /!message/.test(bridgeSrc),
     '只在「秒失败且无错误信息」时判定为被策略拒绝');
  ok(/BOOT_REJECT_MS\s*=\s*1500/.test(bridgeSrc), '判定窗口 1.5 秒（真脚本报错一定带 message）');
  ok(/if \(runtime\.blobTried\)/.test(bridgeSrc) && /runtime\.blobTried = false/.test(bridgeSrc),
     'Blob 兜底只试一次，且卸载后可重置');
  ok(/new Blob\(\[rewriteImportScripts\(src, base\)\]/.test(bridgeSrc),
     'Blob 内容确实经过路径重写');

  /*
   * 14. 棋盘必须是「交点式」，不是「方格棋盘」
   *
   * 中国象棋的棋子落在线的交点上（国际象棋才在格子里）。
   * 传统棋盘 = 9 竖线 × 10 横线，围出 8×9 个格距，两端各留半格，
   * 所以整块棋盘宽高比必须是 9:10，且格子必须是正方形 ——
   * 只有这样 9×10 网格的格子中心才等于交点。
   *
   * 历史坑：容器曾用正方形（宽高都 = --board-size），格子被压扁；
   * 外加每格 1px 边框，看起来就是一格一格的方框，棋子像摆在方框里。
   * 这几条断言就是防它回来。
   */
  console.log('\n=== 14. 棋盘是交点式（9:10 + 圆形高亮） ===');
  const boardSrc = readFile('js/xiangqiboard.js');
  const tokensSrc = readFile('styles/tokens.css');
  const elderCss = readFile('styles/elder.css');
  const boardCss = readFile('styles/components/board.css');

  ok(/--board-height:\s*calc\(var\(--board-size\)\s*\*\s*10\s*\/\s*9\)/.test(tokensSrc),
     'tokens.css 定义 board-height = board-size × 10/9');
  ok(/--board-height:\s*calc\(var\(--board-size\)\s*\*\s*10\s*\/\s*9\)/.test(elderCss),
     'elder.css 同样定义 board-height（两处都要，后者覆盖前者）');
  ok(/#board-container\s*\{[^}]*height:\s*var\(--board-height\)/.test(boardCss),
     '#board-container 高度用 board-height（不是 board-size）');
  ok(/#board-container\s*\{[^}]*height:\s*var\(--board-height\)/.test(elderCss),
     'elder.css 的 #board-container 也用 board-height');
  ok(!/#board-container\s*\{[^}]*height:\s*var\(--board-size\)/.test(elderCss),
     '没有残留「高度 = board-size」的写法（那会压扁格子）');
  ok(/--board-size:\s*min\([^)]*vh\)/.test(elderCss),
     'board-size 有 vh 约束（高度是宽度的 10/9，矮屏不加会顶出视口）');

  // 线条层：单独一层 SVG，viewBox 9×10，坐标以格为单位
  ok(/viewBox',\s*'0 0 9 10'/.test(boardSrc) || /viewBox="0 0 9 10"/.test(boardSrc),
     '线条层 viewBox 是 9 0 0 9 10（以格为单位，宽 9 高 10）');
  ok(/class',\s*'xiangqi-lines'/.test(boardSrc), '存在独立的线条层 .xiangqi-lines');
  ok(/i === 0 \|\| i === 8/.test(boardSrc),
     '最左最右竖线贯通、中间竖线在河界断开（楚河汉界本来是空的）');
  ok(/3\.5" y1="0\.5" x2="5\.5" y2="2\.5"/.test(boardSrc),
     '画了上九宫斜线（仕/士只能走对角）');
  ok(/3\.5" y1="7\.5" x2="5\.5" y2="9\.5"/.test(boardSrc), '画了下九宫斜线');

  // 格子不能有边框
  ok(!/border:\s*1px solid/.test(boardSrc), '格子不再有 1px 边框（边框会把交点棋盘画成方格棋盘）');
  ok(!/\.xiangqi-cell\s*\{[^}]*border:\s*1px/.test(boardCss), 'board.css 没给格子加边框');

  // 高亮必须是圆
  ok(/\.xiangqi-cell::before[\s\S]{0,200}border-radius:\s*50%/.test(boardCss),
     '交点高亮用圆形伪元素（方形色块会被误读成"棋在方格里"）');
  ok(/\.xiangqi-cell\.selected-own::before/.test(boardCss) &&
     /\.xiangqi-cell\.selected-opp::before/.test(boardCss),
     '选中态分己方（绿）/敌方（红）两套圆环');
  ok(!/cell\.style\.backgroundColor\s*=/.test(boardSrc),
     '不再用内联方形背景色做高亮');
  ok(/left:50%; top:50%; transform:translate\(-50%,-50%\)/.test(boardSrc),
     '落子提示点显式居中（flex 容器里绝对定位的 static position 是左上角，不居中）');

  // 运行时：90 格 + 线条层真的挂上了
  const cellsNow = doc.querySelectorAll('.xiangqi-cell');
  ok(cellsNow.length === 90, '运行时 90 个交点（9 列 × 10 行）');
  const lineSvg = doc.querySelector('.xiangqi-lines');
  ok(!!lineSvg, '线条层已挂到 DOM');
  ok(lineSvg && lineSvg.querySelectorAll('line').length === 30,
     '30 条线 = 10 横 + 16 竖段（左右 2 条贯通 + 中间 7 条被河界切成 2 段）+ 4 斜线');
  ok(lineSvg && lineSvg.closest('#board-container'), '线条层在 #board-container 内');


  // ---------------------------------------------------------------------
  console.log('\n' + '='.repeat(52));
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  if (failures.length) {
    console.log('\n失败项：');
    failures.forEach((f) => console.log('  - ' + f));
  }
  console.log('='.repeat(52));

  dom.window.close();
  server.close();
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('测试执行异常：', e);
  process.exit(1);
});
