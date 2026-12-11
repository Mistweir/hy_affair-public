/* 校园事务台 · Core / UI primitives
 *
 * 统一状态语言与少量无状态组件：加载、空、错误、离线、徽标、骨架。
 * 只生成 HTML 字符串或写入指定容器，不读业务状态、不发请求。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function icon(kind) {
    if (kind === 'error') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8v5M12 17h.01"/>' +
        '<path d="M10.3 4.6 3.2 17a2 2 0 0 0 1.7 3h14.2a2 2 0 0 0 1.7-3L13.7 4.6a2 2 0 0 0-3.4 0Z"/></svg>';
    }
    if (kind === 'offline') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9a13 13 0 0 1 16 0"/>' +
        '<path d="M7 13a9 9 0 0 1 10 0"/><path d="M10 17a4 4 0 0 1 4 0"/>' +
        '<path d="m3 3 18 18"/></svg>';
    }
    if (kind === 'loading') {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9"/>' +
        '<animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur=".9s" repeatCount="indefinite"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M4 12h9M4 17h6"/>' +
      '<path d="M17 9v6M14 12h6"/></svg>';
  }

  function state(kind, opts) {
    var o = opts || {};
    var k = String(kind || 'empty');
    var title = String(o.title || (k === 'error' ? '加载失败' : k === 'offline' ? '当前网络不可用'
      : k === 'loading' ? '正在读取' : '暂时没有内容'));
    var text = o.text ? '<p>' + esc(o.text) + '</p>' : '';
    var actions = '';
    if (o.action) {
      actions = '<div class="ds-state-actions"><button type="button" class="btn pri"' +
        (o.actionName ? ' onclick="' + esc(o.actionName) + '"' : '') + '>' +
        esc(o.action) + '</button></div>';
    }
    return '<div class="ds-state ds-state-' + esc(k) + (o.inline ? ' ds-state-inline' : '') +
      '" role="' + (k === 'error' ? 'alert' : 'status') + '">' +
      '<span class="ds-state-icon">' + icon(k) + '</span>' +
      '<div><b>' + esc(title) + '</b>' + text + '</div>' + actions + '</div>';
  }

  function badge(label, tone) {
    var t = tone ? ' ds-badge-' + String(tone) : '';
    return '<span class="ds-badge' + esc(t) + '">' + esc(label) + '</span>';
  }

  function skeleton(w, h, radius) {
    return '<div class="ds-skeleton" aria-hidden="true" style="width:' +
      esc(w || '100%') + ';height:' + esc(h || '12px') +
      (radius ? ';border-radius:' + esc(radius) : '') + '"></div>';
  }

  function render(el, kind, opts) {
    if (!el) return null;
    el.innerHTML = state(kind, opts);
    return el.firstChild;
  }

  // 让读屏播报一次短消息，不改变视觉。
  function announce(text) {
    try {
      var d = document.getElementById('hyDsLive');
      if (!d) {
        d = document.createElement('div');
        d.id = 'hyDsLive';
        d.className = 'ds-sr-only';
        d.setAttribute('aria-live', 'polite');
        d.setAttribute('aria-atomic', 'true');
        document.body.appendChild(d);
      }
      d.textContent = String(text || '');
    } catch (e) {}
  }

  HY.ui = HY.ui || {};
  HY.ui.esc = esc;
  HY.ui.state = state;
  HY.ui.badge = badge;
  HY.ui.skeleton = skeleton;
  HY.ui.renderState = render;
  HY.ui.announce = announce;
})();
