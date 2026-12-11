# AGENTS.md · 老将（xiangqi-elder）

给 AI Agent 和未来的自己看的项目地图 + 硬规则。**动手前先读这一页。**

---

## 1. 这是什么

一个无广告的中国象棋网页应用，目标用户是不太会用智能手机的长辈。纯静态、无后端、
无账号，战绩存本地 IndexedDB。核心引擎是 Pikafish（GPL-3.0），前 3 档用纯 JS 的 Wukong。

## 2. 文件地图

| 关心什么 | 去哪看 |
|---|---|
| 页面结构、首屏四个按钮 | `index.html` |
| 主装配、回合驱动、开局、悔棋、终局 | `js/app.js` |
| 适老层：状态文案、战绩存储、复盘卡、自动升降档、首屏接线 | `js/elder.js` |
| 中文记谱（UCCI → 炮二平五） | `js/notation.js` |
| 复盘点评逻辑（模板版） | `js/review.js` |
| 六档难度表、失误概率、温度采样 | `js/difficulty.js` |
| 引擎桥（Worker 生命周期、请求、超时） | `js/engines/bridge.js` |
| 棋盘渲染与点击 | `js/xiangqiboard.js` |
| 跨源隔离头 + 离线缓存 | `sw.js`（**只有一个 SW，别拆**） |
| 适老样式（字号/触控尺寸/常驻说明条） | `styles/elder.css` |
| 自动化测试（jsdom） | `test/e2e.test.js`、`test/notation.test.js` |
| 真机冒烟测试（真浏览器 + 真引擎） | `test/smoke.html` |
| 方案、使用说明、曝光策划、长文 | `docs/` |

## 3. 验证规则（硬性）

### 3.1 交付前必须跑两层，缺一不可

```bash
# 第 1 层：单元 + DOM（快，jsdom）
bash test/run_tests.sh          # 期望：32 + 120 全通过

# 第 2 层：真机冒烟（真浏览器 + 真 Web Worker + 真引擎）
cd app && python server.py      # 或任意静态服务
# 浏览器打开 http://127.0.0.1:6324/test/smoke.html → 期望标题显示 PASS 26
```

**只跑第 1 层就宣布"修好了"= 违规。**

原因写在事故记录里：jsdom 没有 Web Worker、没有 IndexedDB，
所以「电脑到底会不会走子」这件事**从来没被第一层测到**。
2026-11-29 那次「黑棋不走」，116 项断言全绿，真人点下去棋盘一动不动。

### 3.1.1 部署后必须在**线上地址**再跑一次 smoke.html

```
https://dong-jay.github.io/xiangqi-elder/test/smoke.html
```

**本地全绿不算数。** 本地 `server.py` 用真实 HTTP 响应头发 COOP/COEP，
而 GitHub Pages 不支持自定义响应头，跨源隔离只能由 `sw.js` 合成响应注入。
两条路径在浏览器看来不等价：SW 合成隔离会把同源子资源置于 COEP 审查之下，
Worker 脚本少了 `Cross-Origin-Resource-Policy` 就被拒。

这就是 2026-11-29 第二次事故：本地 16 项全过，线上引擎 2 毫秒起不来。
`smoke.html` 第 0 节是这条的守门员，**它只有在线上跑才有意义**。

### 3.1.2 smoke.html 的 iframe 拿不到隔离环境

在线上地址跑 smoke.html 时，iframe 里 `crossOriginIsolated` 是 **false**
（SW 的 reload 逻辑在 iframe 里不生效，拿不到隔离头）。
所以「smoke.html 全绿」证明的是**无隔离路径**可用，
不等于真实用户那条「有隔离」路径可用。

**隔离路径必须直接打开首页验**，判据是：

```js
self.crossOriginIsolated === true
  && navigator.serviceWorker.controller
  && 状态条出现「轮到黑方走子」
```

两边都要绿才算完：smoke.html 覆盖交互与文案，首页直开覆盖隔离环境下的引擎启动。

### 3.1.3 显隐断言必须验「真的看得见」，不能只验类名

`classList.contains('hide')` **证明不了任何事**。元素可能是
`display:none`（自己没被藏，但基础样式就藏着）、可能 `height:0`、
可能被祖先 `.hide` 罩住、可能被别的浮层盖在每个像素上。

- jsdom 层：用 `visible(el)`（查 `getComputedStyle` + 走祖先链找 `.hide`）
- 真浏览器层：用 `shown(d, el)`（`display` + 真实 `getBoundingClientRect` 有尺寸）
- 位置类问题再加 `overlap(a, b)` 判相交

**合成点击骗得过测试，骗不过用户**：`dispatchEvent` / `el.click()`
对 `display:none` 的元素照样触发处理器，真实鼠标点不到。所以
「点得到」必须用真实布局盒证明，而不是「点了之后状态变了」。

### 3.2 改完资源记得升版本号

`index.html` 里所有 `?vN` 一起加一。SW 不缓存 JS/CSS，靠这个参数让老用户拿到新代码。
不升版本，线上用户会继续跑旧文件 —— 而且没有任何办法让他强制刷新。

### 3.3 动 Service Worker 前必须知道的三条

1. **隔离头和缓存必须在同一个 SW 里。** 同一 scope 只能有一个 active Worker，
   拆成两个会互相顶掉：症状是 `crossOriginIsolated === false`、4~6 档永久不可用。
2. **`activate` 里清理缓存只能删 `xiangqi-elder-*` 前缀。**
   删到 `pikafish-nnue-v1` 会让用户重下 49MB（`nnue/*.nnue` 约 51,585,654 字节）。
3. **所有同源子资源必须补 `Cross-Origin-Resource-Policy: same-origin`。**
   隔离头是 SW 合成的，子资源就得自己声明同源可用；漏了 Worker 脚本会被 COEP
   拒绝，表现是「引擎 Worker 出错」+ 电脑一步不走。`.nnue` 例外（原样放过，
   避免重包装影响 49MB 的范围请求）。

三条都有断言守着（`test/e2e.test.js` 第 8、12 节）。

## 4. 设计规则（不是审美偏好，是已经踩过的坑）

| 规则 | 踩过的坑 |
|---|---|
| **棋子落在线的交点上，不是格子里** | 中国象棋 = 9 竖线 × 10 横线，围出 8×9 个格距、两端各留半格 → 棋盘宽高比必须 9:10，格子必须是正方形。曾经把容器做成正方形（`height: var(--board-size)`），格子被压扁，再加每格 1px 边框，看起来就是一格一格的方框 —— 用户直接指出「和传统棋盘不一样」 |
| 交点高亮用圆环，不用方形色块 | 方形高亮 + 方格边框会强化「棋在方框里」的错觉。改 `::before` + `border-radius:50%` |
| 徽标写"这一侧是谁"，不是"谁先走" | 执黑时写成「黑方=AI 先手 / 红方=玩家」，左右颠倒 → 玩家以为自己是红棋，点红子被静默忽略 → 报「黑棋不走」 |
| 任何"点了没反应"都必须给一句话 | 静默拒绝是这类界面最伤的失败模式；老人会判断成"软件坏了"，不是"我点错边了" |
| 自己的棋子在哪半边要主动说 | 棋盘不翻转，执黑时自己的子在上方，反直觉 |
| 「跟谁下」这类背景信息用常驻条，不用状态条 | 状态条会被「轮到X方走子」「引擎思考中」瞬间覆盖 |
| 电脑走子失败不许留死局 | 以前各分支只 `setStatus` 后 return → 轮到电脑走、它走不出来、玩家也走不了 |
| 技术术语不进主界面 | 深度/节点/NPS/评估分 一律藏进折叠面板 |
| 菜单层显示靠 `.hide` 类 + CSS 兜底，两处必须成对 | `.board-option-type` 基础是 `display:none`，只给 `#menu` 开了 `display:flex`；其余层去掉 `.hide` 仍是隐形 → 点「和电脑下棋」后一片空白、主功能走不下去 |
| 绝对定位的浮层在改成流式布局后必须一并改 | `.returnbtn` 的 `position:absolute; top/right` 是给旧「菜单=全屏遮罩」写的；面板改成 `static` 后它跑到页面右上角，压住「您」徽标 |

## 5. 事故记录（别重复）

| 日期 | 事故 | 根因 | 现在的防线 |
|---|---|---|---|
| 2026-11-28 | 首屏「挑战过去的自己」是死按钮 | 回调引用了从未定义的 `global.elderStartPastSelf`，永远走 else 分支 | e2e 第 9 节 11 项断言 |
| 2026-11-29 | 「黑棋不走」 | ①执黑徽标左右颠倒 ②点对方棋子被静默拒绝且仍高亮 ③Worker 就绪后崩溃时 `failLoad` 直接 return，挂起请求永不 settle，卡满 45 秒 ④电脑走子失败留死局 | e2e 第 10、11 节；`test/smoke.html` |
| 2026-11-29 | 线上"引擎 Worker 出错"、电脑一步不走（本地全绿） | GitHub Pages 不发 COOP/COEP，隔离由 SW 合成响应注入；SW 合成的隔离使同源子资源处于 COEP 审查下，Worker 脚本没有 CORP 头 → **2 毫秒同步失败，ErrorEvent.message 为空**。`server.py` 用真实响应头发头，所以本地永远复现不了 | `sw.js` 的 `withCorp()`；e2e 第 12 节 8 项断言；`smoke.html` 第 0 节（**必须线上跑**） |
| 2026-11-29 | 补了 CORP 后 Worker 仍被拒（第二次尝试失败） | 实测 CORP 头确实到达浏览器（fetch 能读到），但 Worker 照样 3ms 被拒。真正被拒的是「从网络地址加载 Worker 脚本」这件事本身。同一页面里 Blob URL 建的 Worker 74ms 就 READY | `bridge.js` 的 `bootViaBlob()`：直连秒失败且 message 为空时，改走 Blob（importScripts 重写为绝对 URL）；e2e 第 13 节 6 项断言 |
| 2026-11-29 | 棋盘画成方格，棋子像摆在方框里（用户指出"和传统棋盘不一样"） | ①`#board-container` 宽高都取 `--board-size`（正方形），但里面是 9×10 网格 → 格子被压扁、不再是正方形，「交点」也就不在格子中心 ②每格还画 `border:1px solid` ③高亮用内联方形背景色 ④落子提示点 `position:absolute` 没给 left/top，在 flex 容器里落到格子左上角 | 棋盘改 9:10（新增 `--board-height`）、线条独立 SVG 层（30 条线：10 横 + 16 竖段 + 4 九宫斜线）、格子去边框、高亮改圆形伪元素、提示点显式居中；e2e 第 14 节 21 项断言 |
| 2026-12-11 | **「和电脑下棋」点下去卡死，主功能完全走不下去**（线上 v8，从 11-27 第一版起就存在） | `.board-option-type{display:none}` 把全部菜单层默认藏死，只有 `#menu` 另写了 `display:flex`。`#menu-mode-pve`（选先手）与 `#menu-level`（选难度）永远是 `none`：JS 的 `classList.remove('hide')` 只改类名。点「和电脑下棋」把 `#menu` 收起后，该出现的面板一片空白 → 没菜单可点、也没有下一步 | `elder.css` 加 `.board-option-type:not(.hide){display:flex}`；e2e 第 3 节改用 `visible()`；`smoke.html` 新增 `shown()`/`overlap()` 共 8 项真布局断言 |
| 2026-12-11 | 返回按钮跑到页面右上角，压住「您」徽标（上一行的修复把它暴露出来的旧问题） | `.returnbtn` 是 `position:absolute; top:12px; right:12px`，给旧「菜单=全屏遮罩」写的；`#board-options` 改成 `static` 流式面板后，绝对定位找不到面板当参照物 | 改成 `position:static` + `margin:12px auto 0`，作面板内最后一项居中排在选项卡片下方；`smoke.html` 用 `overlap()` 断言不压徽标 |

## 6. 已知未做的事

- 49MB 权重仍要整包下载（LFS 走不通：Pages 不展开指针）。方案是选到第 4 档才拉。
- 执黑时棋盘不翻转，自己的子在上方。翻盘要动渲染和点击映射，评估后暂缓。
- 复盘是模板拼句，会重复。接语言模型意味联网 + 成本，对本项目不划算。
- 只有中文。英文要重写而非翻译。
