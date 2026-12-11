/* 校园事务台 · Core / Router
 *
 * 导航深链与页面别名。Core 不直接操作业务视图：
 * app.js 通过 HY.nav.bind({ openPage, current, exists }) 注入视图能力。
 *
 * 支持：
 *   #/home              首页
 *   #/timetable         课表
 *   #/pay              缴费
 *   #/notifications    通知中心
 *   #/me               我的
 *   #/services         学工服务
 *   #/drink #/bath #/laundry
 *   #/page/<page-id>   任意已存在页面（受 exists 校验）
 *
 * 依赖：无（可选 core/runtime.js）。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};
  var ALIAS = {
    home: 'home',
    index: 'home',
    tt: 'tt',
    timetable: 'tt',
    schedule: 'tt',
    pay: 'pay',
    payment: 'pay',
    notif: 'notif',
    notifications: 'notif',
    me: 'me',
    profile: 'me',
    xgxt: 'xgxt',
    services: 'xgxt',
    drink: 'drink',
    water: 'drink',
    bath: 'bath',
    shower: 'bath',
    laundry: 'laundry',
    map: 'campus-map',
    'campus-map': 'campus-map'
  };
  var PAGE_TO_ROUTE = {
    home: 'home', tt: 'timetable', pay: 'pay', notif: 'notifications',
    me: 'me', xgxt: 'services', drink: 'drink', bath: 'bath',
    laundry: 'laundry', 'campus-map': 'map'
  };
  var view = null;
  var started = false;
  var suppressSync = false;

  function parse(hash) {
    var raw = String(hash == null ? '' : hash);
    if (raw.charAt(0) === '#') raw = raw.slice(1);
    if (raw.indexOf('/') === 0) raw = raw.slice(1);
    if (!raw) return { page: '', params: {}, raw: '' };
    var q = '';
    var qi = raw.indexOf('?');
    if (qi >= 0) { q = raw.slice(qi + 1); raw = raw.slice(0, qi); }
    var segs = raw.split('/').filter(Boolean);
    var page = '';
    var params = {};
    if (segs[0] === 'page' && segs[1]) page = decodeURIComponent(segs[1]);
    else page = ALIAS[String(segs[0] || '').toLowerCase()] || '';
    if (q) {
      q.split('&').forEach(function (kv) {
        if (!kv) return;
        var i = kv.indexOf('=');
        var k = decodeURIComponent(i < 0 ? kv : kv.slice(0, i));
        var v = i < 0 ? '' : decodeURIComponent(kv.slice(i + 1));
        if (k) params[k] = v;
      });
    }
    return { page: page, params: params, raw: raw };
  }

  function routeForPage(page) {
    return PAGE_TO_ROUTE[String(page || '')] || ('page/' + encodeURIComponent(String(page || '')));
  }

  function bind(opts) {
    view = opts || null;
    return true;
  }

  function exists(page) {
    if (!page) return false;
    try { if (view && typeof view.exists === 'function') return !!view.exists(page); } catch (e) {}
    return true;
  }

  function navigate(page, opts) {
    if (!page) return false;
    if (view && typeof view.openPage === 'function') {
      try {
        view.openPage(page, opts);
        return true;
      } catch (e) {
        try { if (HY.runtime) HY.runtime.fail('nav.navigate', e); } catch (e2) {}
        return false;
      }
    }
    return false;
  }

  function apply(hash) {
    var r = parse(hash == null ? location.hash : hash);
    if (!r.page || !exists(r.page)) return false;
    return navigate(r.page, { source: 'deeplink', params: r.params });
  }

  function sync(page) {
    if (suppressSync || !page) return;
    try {
      var route = routeForPage(page);
      var h = '#/' + route;
      if (location.hash === h) return;
      if (window.history && history.replaceState) {
        history.replaceState(null, '', h);
      } else {
        location.hash = h;
      }
    } catch (e) {}
  }

  function start() {
    if (started) return;
    started = true;
    window.addEventListener('hashchange', function () {
      var r = parse(location.hash);
      if (!r.page || !exists(r.page)) return;
      var cur = '';
      try { cur = view && typeof view.current === 'function' ? String(view.current() || '') : ''; } catch (e) {}
      if (cur === r.page) return;
      navigate(r.page, { source: 'deeplink', params: r.params });
    });
  }

  function applyInitial() {
    if (location.hash && parse(location.hash).page) apply(location.hash);
  }

  HY.nav = {
    parse: parse,
    routeForPage: routeForPage,
    bind: bind,
    start: start,
    navigate: navigate,
    apply: apply,
    applyInitial: applyInitial,
    sync: sync,
    _suppress: function (on) { suppressSync = !!on; }
  };
  window.__hyNav = HY.nav;
})();
