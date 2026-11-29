/**
 * xiangqiboard.js - 中国象棋 DOM 棋盘渲染与菜单交互器
 *
 * @author Chris Oakman & lengyanyu258
 * @license MIT License
 * @see https://github.com/lengyanyu258/xiangqiboardjs
 *
 * Copyright (c) 2017-2023 Chris Oakman & lengyanyu258
 * Released under the MIT license
 */

(function (global) {
  'use strict';

  // 棋子汉字映射表
  const PIECE_NAMES = {
    'k': { 'r': '帅', 'b': '将' },
    'a': { 'r': '仕', 'b': '士' },
    'b': { 'r': '相', 'b': '象' },
    'n': { 'r': '马', 'b': '馬' },
    'r': { 'r': '车', 'b': '車' },
    'c': { 'r': '炮', 'b': '砲' },
    'p': { 'r': '兵', 'b': '卒' }
  };

  function XiangqiBoard(containerId, options) {
    this.container = document.getElementById(containerId);
    this.options = options || {};
    this.selectedSq = null;
    this.onMoveCallback = this.options.onMove || null;
    
    this.initDOM();
    this.bindMenuEvents();
  }

  // 初始化 DOM 结构
  //
  // ⚠️ 坐标模型（改之前先读，改错就变成"棋在方框里"了）
  //
  // 中国象棋的棋子落在**线的交点**上，不是格子里 —— 那是国际象棋。
  // 传统棋盘 = 9 条竖线 × 10 条横线，围出 8×9 个格距；
  // 最外圈还要各留半个格距的边，所以整块棋盘的宽高比必须是 9:10。
  //
  // 于是：设格距为 s，总宽 9s、总高 10s。用 9 列 × 10 行的等分网格，
  // 每格恰好是 s×s 的正方形，格子中心自然就是交点 —— 棋子居中摆放即可。
  // 线条单独画一层 SVG（viewBox 0 0 9 10），坐标以「格」为单位：
  //   竖线 x = 0.5 + i (i=0..8)，横线 y = 0.5 + j (j=0..9)。
  //
  // 历史坑：原来容器是正方形（宽=高=--board-size），格子因此被压成扁的，
  // 加上每格还有 1px 边框，看起来就是一格一格的方框，棋子像摆在方框里。
  XiangqiBoard.prototype.initDOM = function () {
    if (!this.container) return;
    this.container.innerHTML = '';

    // ① 线条层：先插入，绘制在棋子下面
    const lines = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    lines.setAttribute('class', 'xiangqi-lines');
    lines.setAttribute('viewBox', '0 0 9 10');
    lines.setAttribute('aria-hidden', 'true');

    const seg = [];
    // 10 条横线：贯通
    for (let j = 0; j < 10; j++) {
      const y = 0.5 + j;
      seg.push('<line x1="0.5" y1="' + y + '" x2="8.5" y2="' + y + '"/>');
    }
    // 9 条竖线：最左最右贯通，中间 7 条在河界处断开（楚河汉界本来是空的）
    for (let i = 0; i < 9; i++) {
      const x = 0.5 + i;
      if (i === 0 || i === 8) {
        seg.push('<line x1="' + x + '" y1="0.5" x2="' + x + '" y2="9.5"/>');
      } else {
        seg.push('<line x1="' + x + '" y1="0.5" x2="' + x + '" y2="4.5"/>');
        seg.push('<line x1="' + x + '" y1="5.5" x2="' + x + '" y2="9.5"/>');
      }
    }
    // 九宫斜线（上下各两条），仕/士只能走这两条对角
    seg.push('<line x1="3.5" y1="0.5" x2="5.5" y2="2.5"/>');
    seg.push('<line x1="5.5" y1="0.5" x2="3.5" y2="2.5"/>');
    seg.push('<line x1="3.5" y1="7.5" x2="5.5" y2="9.5"/>');
    seg.push('<line x1="5.5" y1="7.5" x2="3.5" y2="9.5"/>');

    lines.innerHTML = seg.join('');
    this.container.appendChild(lines);

    // ② 点击层：9×10 等分网格，格子本身不画任何边框
    const boardGrid = document.createElement('div');
    boardGrid.className = 'xiangqi-board-grid';
    boardGrid.style.cssText = 'position:relative; z-index:1; width:100%; height:100%; display:grid; grid-template-columns: repeat(9, 1fr); grid-template-rows: repeat(10, 1fr);';

    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 9; c++) {
        const sqIndex = r * 9 + c;
        const cell = document.createElement('div');
        cell.className = 'xiangqi-cell';
        cell.dataset.sq = sqIndex;
        // 不再有 border —— 边框会把"交点式棋盘"画成"方格棋盘"
        cell.style.cssText = 'position:relative; display:flex; align-items:center; justify-content:center; cursor:pointer; user-select:none;';

        cell.addEventListener('click', this.onCellClick.bind(this, sqIndex));
        boardGrid.appendChild(cell);
      }
    }

    this.container.appendChild(boardGrid);

    // ③ 楚河汉界：位于第 4 条与第 5 条横线之间，即 45%~55% 高度
    const riverLayer = document.createElement('div');
    riverLayer.className = 'xiangqi-river-layer';
    riverLayer.style.cssText = `
      position: absolute;
      top: 45%;
      left: 0;
      width: 100%;
      height: 10%;
      display: flex;
      align-items: center;
      justify-content: space-around;
      pointer-events: none;
      z-index: 2;
      font-family: "Kaiti SC", "STKaiti", "KaiTi", serif;
      font-size: 26px;
      font-weight: 900;
      color: rgba(100, 60, 20, 0.45);
      letter-spacing: 12px;
      user-select: none;
    `;

    const riverLeft = document.createElement('div');
    riverLeft.textContent = '楚 河';
    const riverRight = document.createElement('div');
    riverRight.textContent = '漢 界';

    riverLayer.appendChild(riverLeft);
    riverLayer.appendChild(riverRight);
    this.container.appendChild(riverLayer);
  };

  // 根据 Xiangqi 实例数据更新渲染棋盘
  XiangqiBoard.prototype.render = function (game, lastMove) {
    if (!game || !this.container) return;
    // 记住最近一次渲染的局面对象。onCellClick 用它而不是全局
    // window.gameInstance —— 否则"悔棋后换了 game 对象但棋盘还在读旧的"
    // 这类错位会非常难查。
    this.game = game;
    if (lastMove !== undefined) this.lastMove = lastMove;

    const selectedPiece = (this.selectedSq !== null) ? game.board[this.selectedSq] : null;
    const isCurrentTurn = selectedPiece && (selectedPiece.color === game.turn);

    const cells = this.container.querySelectorAll('.xiangqi-cell');
    cells.forEach((cell, idx) => {
      cell.innerHTML = '';
      cell.classList.remove('selected', 'selected-own', 'selected-opp', 'highlight', 'last-move');

      /*
       * 高亮一律用 class，不写内联方形色块。
       *
       * 原来这里是 cell.style.backgroundColor + inset boxShadow —— 那会在
       * 交点周围画出一个**正方形**色块，正好和"棋子该在线交点上"的直觉打架，
       * 看起来就像棋子被放进一个方格里。现在改由 CSS 的圆形伪元素画环
       * （见 styles/components/board.css 的 .xiangqi-cell::before）。
       */
      if (this.selectedSq === idx) {
        cell.classList.add('selected');
        cell.classList.add(isCurrentTurn ? 'selected-own' : 'selected-opp');
      } else if (this.lastMove && (this.lastMove.from === idx || this.lastMove.to === idx)) {
        cell.classList.add('last-move');
      }

      // 如果当前有选中的起子，高亮合法落子目标点 (己方绿色，敌方红色)。
      // 用 isLegalMoveFull 而非 isLegalMove —— 后者只判基本走法，
      // 会把"白脸将"和"自杀着"也画成可落子点，误导玩家。
      if (this.selectedSq !== null && game.isLegalMoveFull) {
        if (game.isLegalMoveFull(this.selectedSq, idx)) {
          const hintDot = document.createElement('div');
          hintDot.className = this.selectedSq === idx
            ? 'move-hint-dot is-source'
            : 'move-hint-dot';
          const dotColor = isCurrentTurn ? 'rgba(39, 174, 96, 0.85)' : 'rgba(231, 76, 60, 0.85)';
          /*
           * 必须显式给 left/top + translate 居中。
           * 绝对定位子元素在 flex 容器里的 static position 是内容框左上角，
           * 不是居中 —— 原来只写 position:absolute，提示点会偏到格子左上，
           * 看起来像"点旁边才能落子"。
           */
          hintDot.style.cssText = `position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); width: 14px; height: 14px; border-radius: 50%; background: ${dotColor}; box-shadow: 0 0 6px ${dotColor}; z-index: 4;`;
          cell.appendChild(hintDot);
        }
      }

      const piece = game.board[idx];
      if (piece) {
        const pieceEl = document.createElement('div');
        pieceEl.className = 'xiangqi-piece ' + (piece.color === 'r' ? 'piece-red' : 'piece-black');
        const name = PIECE_NAMES[piece.type] ? PIECE_NAMES[piece.type][piece.color] : piece.type;
        pieceEl.textContent = name;
        pieceEl.style.cssText = `
          width: 88%;
          height: 88%;
          border-radius: 50%;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 20px;
          font-weight: 700;
          box-shadow: 0 3px 6px rgba(0,0,0,0.3);
          background: ${piece.color === 'r' ? '#fff0f0' : '#2b2b2b'};
          color: ${piece.color === 'r' ? '#c0392b' : '#ffffff'};
          border: 2px solid ${piece.color === 'r' ? '#c0392b' : '#111111'};
          position: relative;
          z-index: 5;
        `;
        cell.appendChild(pieceEl);
      }
    });
  };

  // 点击落子交互处理
  XiangqiBoard.prototype.onCellClick = function (sqIndex) {
    const game = this.game;
    if (!game) return;

    if (this.selectedSq === null) {
      if (game.board[sqIndex]) {
        /*
         * 可选性钩子：棋盘层本身不知道"谁执哪一方"（它也给人人对战用），
         * 所以由上层注入判断。
         *
         * 不加这个钩子的话，点对方棋子会**正常选中并高亮** ——
         * 老人看到高亮以为点中了，接着点目标却毫无反应（上层静默拒绝），
         * 结论就是"这软件坏了"。宁可一开始就不给选中，并说明原因。
         */
        if (this.canSelectPiece && !this.canSelectPiece(game.board[sqIndex])) {
          if (this.onRejectSelect) this.onRejectSelect(game.board[sqIndex]);
          return;
        }
        this.selectedSq = sqIndex;
        this.render(game);
      }
    } else {
      if (this.selectedSq === sqIndex) {
        this.selectedSq = null;
        this.render(game);
      } else {
        const from = this.selectedSq;
        const to = sqIndex;
        this.selectedSq = null;

        if (this.onMoveCallback) {
          this.onMoveCallback(from, to);
        }
      }
    }
  };

  // 清空选中态并重绘。悔棋、重开、换档之后都要调，
  // 否则会残留"选中格 + 落子提示点"的幻影。
  XiangqiBoard.prototype.clearSelection = function () {
    this.selectedSq = null;
    if (this.game) this.render(this.game);
  };

  // 绑定多级开局遮罩菜单事件 (完全对应 ui_example 交互)
  //
  // 适老化改造说明：首屏已改为「和电脑下棋 / 挑战过去的自己 / 我的成绩 /
  // 和家里人下」四个大按钮，菜单接线改由 js/elder.js 的 bindHomeButtons 负责。
  // 底座原逻辑依赖 #menu-mode（模式选择层），该层在适老结构里不存在，
  // 这里检测到就整体跳过，避免两套逻辑抢同一批 DOM 元素的事件。
  XiangqiBoard.prototype.bindMenuEvents = function () {
    const menuMain = document.getElementById('menu');
    const menuMode = document.getElementById('menu-mode');
    const menuModePve = document.getElementById('menu-mode-pve');
    const menuLevel = document.getElementById('menu-level');
    const boardOptions = document.getElementById('board-options');

    if (!menuMode) return;   // 适老结构：交给 elder.js 接管

    const startBtn = document.getElementById('startbtn');
    const returnToMain = document.getElementById('return-to-main');
    const returnToMode = document.getElementById('return-to-mode');
    const returnFromLevel = document.getElementById('return-from-level');
    const pveBtn = document.getElementById('pvebtn');
    const pvpBtn = document.getElementById('pvpbtn');
    const eveBtn = document.getElementById('evebtn');
    const pfBtn = document.getElementById('pfbtn');
    const efBtn = document.getElementById('efbtn');

    if (startBtn) {
      startBtn.addEventListener('click', function () {
        menuMain.classList.add('hide');
        menuMode.classList.remove('hide');
      });
    }

    const helpBtn = document.getElementById('helpbtn');
    if (helpBtn) {
      helpBtn.addEventListener('click', function () {
        alert(
          "【中国象棋对弈规则与系统说明】\n\n" +
          "1. 对局模式：\n" +
          "   - 本机双人：两位玩家在同一设备轮流落子对决。\n" +
          "   - 人机对战：玩家与 WebAssembly 引擎对弈（可选执红/执黑）。\n" +
          "   - 机机对决：自动开启 AI 对 AI 算法自我连贯演练。\n\n" +
          "2. 行棋规则：\n" +
          "   - 马走日（受别马腿阻断限制）。\n" +
          "   - 相/象走田（不可过河，受塞象眼限制）。\n" +
          "   - 车走直线无障碍；炮移动无障碍，吃子需隔一棋子。\n" +
          "   - 兵/卒未过河只能直走一格，过河后可横走，不可倒退。\n" +
          "   - 仕/士与帅/将限定在九宫格范围内移动。\n\n" +
          "3. 交互提示：\n" +
          "   - 选中己方棋子显示【绿色】落子点，选中敌方显示【警示红色】（只看不可动）。\n" +
          "   - 落子后起点与终点显示【橙金发光框】着法轨迹。"
        );
      });
    }

    if (returnToMain) {
      returnToMain.addEventListener('click', function () {
        menuMode.classList.add('hide');
        menuMain.classList.remove('hide');
      });
    }

    if (pveBtn) {
      pveBtn.addEventListener('click', function () {
        menuMode.classList.add('hide');
        menuModePve.classList.remove('hide');
      });
    }

    if (returnToMode) {
      returnToMode.addEventListener('click', function () {
        menuModePve.classList.add('hide');
        menuMode.classList.remove('hide');
      });
    }

    // 开始对局：隐藏遮罩层
    function startGameMode(mode, side, level) {
      if (boardOptions) boardOptions.classList.add('hide');
      if (window.onGameStart) {
        window.onGameStart(mode, side, level);
      }
    }

    // 进入难度选择；levelBackTo 记住该退回哪一层菜单
    let levelBackTo = menuMode;
    // 人机对战里玩家是否执红先走，由先手菜单的两个按钮决定
    let playerFirst = true;

    function showLevelMenu(backTo) {
      levelBackTo = backTo;
      if (menuMain) menuMain.classList.add('hide');
      if (menuMode) menuMode.classList.add('hide');
      if (menuModePve) menuModePve.classList.add('hide');
      if (menuLevel) menuLevel.classList.remove('hide');
    }

    if (pfBtn) pfBtn.addEventListener('click', function () { playerFirst = true; showLevelMenu(menuModePve); });
    if (efBtn) efBtn.addEventListener('click', function () { playerFirst = false; showLevelMenu(menuModePve); });

    if (pvpBtn) pvpBtn.addEventListener('click', function () { startGameMode('pvp', 'r'); });
    if (eveBtn) eveBtn.addEventListener('click', function () { showLevelMenu(menuMode); });

    if (returnFromLevel) {
      returnFromLevel.addEventListener('click', function () {
        if (menuLevel) menuLevel.classList.add('hide');
        if (levelBackTo === menuModePve) {
          if (menuModePve) menuModePve.classList.remove('hide');
        } else {
          if (menuMode) menuMode.classList.remove('hide');
        }
      });
    }

    // 六个难度按钮。人机先手在进入难度菜单前就已确定，这里从菜单可见性反推：
    // 从先手菜单进来的，说明是 pve；从模式菜单进来的，是 eve。
    document.querySelectorAll('.level-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const level = parseInt(btn.dataset.level, 10);
        if (levelBackTo === menuModePve) {
          startGameMode('pve', playerFirst ? 'r' : 'b', level);
        } else {
          startGameMode('eve', 'r', level);
        }
      });
    });
  };

  global.XiangqiBoard = XiangqiBoard;
})(typeof window !== 'undefined' ? window : this);
