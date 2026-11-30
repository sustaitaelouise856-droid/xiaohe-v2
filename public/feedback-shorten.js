'use strict';
/* 小禾英语 batch2-interface · 答错反馈折叠（显示层 only）
 * 规范来源（live-baseline，真站版 2026-11-28）：
 *   - 服务端 server-index.js feedbackFor() 约 3226–3265 行：verdict 分支一个字不改，
 *     本文件只处理它返回的 feedback 文本（选择题一行；填空题多段用 \n 拼起来）。
 *   - 前端落点 lesson.html:1891（wrong / wrong_retry 分支）：
 *       fb.innerHTML = escapeHtml(b.feedback || '再想一想。') + nudgeHtml;
 *     改法：把 escapeHtml(b.feedback || '再想一想。') 换成 renderWrongFeedback(b.feedback).html，
 *     nudgeHtml 保持原样缀在后面（不进折叠区）。
 *   - lesson.html:1880 是 typo/chinese 分支，不动；答对分支不动。
 * 本文件是纯函数：Node 可 require，浏览器可 <script> 引入后用 window.XhFeedback。
 * 不读 DOM、不发请求、不碰数据库。 */

var MAX_VISIBLE_LINES = 2;
var EMPTY_FALLBACK = '再想一想。';

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 按 \n 切行：去首尾空白、丢空行。服务端用 '\n' 拼段，前端原来直接 innerHTML，\n 会被 HTML 折掉。
function splitFeedbackLines(feedback) {
  if (feedback == null) return [];
  return String(feedback).split('\n').map(function (l) { return l.trim(); })
    .filter(function (l) { return l.length > 0; });
}

// BEGIN-SHARED:shortenWrongFeedback
// 核心纯函数：输入服务端原样 feedback 文本，输出折叠状态。
//   空 / 全空白 → 一行 fallback「再想一想。」；1–2 行照常；3 行以上只露前 2 行。
function shortenWrongFeedback(feedback, maxLines) {
  var max = (typeof maxLines === 'number' && maxLines >= 1) ? Math.floor(maxLines) : MAX_VISIBLE_LINES;
  var lines = splitFeedbackLines(feedback);
  if (!lines.length) lines = [EMPTY_FALLBACK];
  var shown = Math.min(max, lines.length);
  return {
    lines: lines,
    shown: shown,
    total: lines.length,
    folded: lines.length > shown,
    hiddenCount: lines.length - shown,
    visibleLines: lines.slice(0, shown),
    hiddenLines: lines.slice(shown)
  };
}

// 折叠状态机：点一次“再看一句”多露一行；露完即止，多点无操作；不改动原 state。
function expandOne(state) {
  if (!state || typeof state.shown !== 'number' || !Array.isArray(state.lines)) return state;
  var shown = Math.min(state.shown + 1, state.total);
  return {
    lines: state.lines,
    shown: shown,
    total: state.total,
    folded: state.total > shown,
    hiddenCount: state.total - shown,
    visibleLines: state.lines.slice(0, shown),
    hiddenLines: state.lines.slice(shown)
  };
}
// END-SHARED:shortenWrongFeedback

// 渲染：每行先转义再拼 <br>；折叠时末尾加“再看一句（还剩 N 句）”按钮。
// 返回 { html, state, folded }。调用方把 html 塞进 .fb 容器；
// 按钮用事件委托接管（原型与 lesson.html 补丁都用这一招，不给每行绑 onclick）。
// 注意：转义在切行之后、拼 <br> 之前做，<br> 与 <button> 是本函数自己生成的标记，
// 用户文本里的 <script> 之类只会变成 &lt;script&gt;，不会执行。
function renderWrongFeedback(feedback, maxLines) {
  var st = shortenWrongFeedback(feedback, maxLines);
  var html = st.visibleLines.map(escapeHtml).join('<br>');
  if (st.folded) {
    html += '<br><button type="button" class="fb-more" data-fb-more="1">再看一句（还剩 '
      + st.hiddenCount + ' 句）</button>';
  }
  return { html: html, state: st, folded: st.folded };
}

// 事件委托示例（供 lesson.html 补丁与原型共用）：
//   fb.addEventListener('click', function (e) {
//     var btn = e.target.closest('[data-fb-more]');
//     if (!btn) return;
//     var st = expandOne(window._fbState); window._fbState = st;
//     fb.innerHTML = renderWrongFeedbackFromState(st).html + nudgeHtml;
//   });
// 为此另给一个“从 state 直接渲染”的版本，避免点一次就丢 hidden 行：
// renderWrongFeedback 每次都从原文本重算，expandOne 之后应改调 renderState。
function renderState(state) {
  if (!state || !Array.isArray(state.lines)) return { html: escapeHtml(EMPTY_FALLBACK), state: state, folded: false };
  var html = state.visibleLines.map(escapeHtml).join('<br>');
  if (state.folded) {
    html += '<br><button type="button" class="fb-more" data-fb-more="1">再看一句（还剩 '
      + state.hiddenCount + ' 句）</button>';
  }
  return { html: html, state: state, folded: state.folded };
}

var api = {
  MAX_VISIBLE_LINES: MAX_VISIBLE_LINES,
  EMPTY_FALLBACK: EMPTY_FALLBACK,
  escapeHtml: escapeHtml,
  splitFeedbackLines: splitFeedbackLines,
  shortenWrongFeedback: shortenWrongFeedback,
  expandOne: expandOne,
  renderWrongFeedback: renderWrongFeedback,
  renderState: renderState
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.XhFeedback = api;
