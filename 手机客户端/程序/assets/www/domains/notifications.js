/* 校园事务台 · Domain / Notifications
 *
 * 通知域只负责“本机通知条目 + 已读状态”的数据语义：
 *  - 坏编码/损坏条目在写入与读取时都清理；
 *  - 更新/补丁提醒不参与已读；
 *  - 分类标签只有一套口径。
 *
 * 边界：只依赖 HY.store；不构建列表 DOM、不请求接口。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};
  HY.domains = HY.domains || {};

  var LOCAL_KEY = 'hy_local_notifs';
  var READ_KEY = 'hy_notif_read';
  var MAX_LOCAL = 40;
  var MAX_READ = 400;

  function broken(title) {
    var t = String(title || '').trim();
    if (!t) return false;
    if (/�/.test(t)) return true;
    return /^\d+(?:\.\d+){1,3}\s*\?{3,}/.test(t);
  }

  function loadLocal() {
    var a = HY.store.getJSON(LOCAL_KEY, []);
    if (!Array.isArray(a)) return [];
    var clean = a.filter(function (x) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
      return !broken(x.title);
    }).slice(0, MAX_LOCAL);
    // 启动读取时顺手修复磁盘，避免坏条目一直留在本机。
    if (clean.length !== a.length) HY.store.setJSON(LOCAL_KEY, clean);
    return clean;
  }

  function saveLocal(list) {
    var a = (list || []).filter(function (x) {
      return x && typeof x === 'object' && !Array.isArray(x) && !broken(x.title);
    }).slice(0, MAX_LOCAL);
    HY.store.setJSON(LOCAL_KEY, a);
    return a;
  }

  function loadRead() {
    var r = HY.store.getJSON(READ_KEY, {});
    if (!r || typeof r !== 'object' || Array.isArray(r)) return {};
    var keys = Object.keys(r);
    if (keys.length <= MAX_READ) return r;
    var out = {};
    keys.slice(-MAX_READ).forEach(function (k) { out[k] = 1; });
    return out;
  }

  function saveRead(map) {
    var r = (map && typeof map === 'object' && !Array.isArray(map)) ? map : {};
    var keys = Object.keys(r);
    if (keys.length > MAX_READ) {
      var out = {};
      keys.slice(-MAX_READ).forEach(function (k) { out[k] = 1; });
      r = out;
    }
    HY.store.setJSON(READ_KEY, r);
    return r;
  }

  function id(title, time) {
    var s = String(title || '') + '|' + String(time || '');
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return 'n-' + Math.abs(h).toString(36);
  }

  // flags: { update: true, patchDone: true/false }；不传时按消息类型判断。
  function unread(n, readMap, flags) {
    if (!n) return false;
    if (n.kind === 'update') return true;
    if (n.kind === 'patch') {
      if (flags && typeof flags.patchDone === 'boolean') return !flags.patchDone;
      return true;
    }
    return !(readMap && readMap[n.id]);
  }

  function catLabel(cat) {
    return cat === 'xg' ? '学工' : cat === 'edu' ? '教务' : cat === 'announce' ? '公告'
      : (cat === 'system' || cat === 'pay') ? '本机' : '全部';
  }

  function markAllRead(items, readMap) {
    var r = readMap || {};
    (items || []).forEach(function (n) {
      if (n && n.id && n.kind !== 'update') r[n.id] = 1;
    });
    return saveRead(r);
  }

  HY.domains.notifications = {
    LOCAL_KEY: LOCAL_KEY,
    READ_KEY: READ_KEY,
    MAX_LOCAL: MAX_LOCAL,
    broken: broken,
    loadLocal: loadLocal,
    saveLocal: saveLocal,
    loadRead: loadRead,
    saveRead: saveRead,
    id: id,
    unread: unread,
    catLabel: catLabel,
    markAllRead: markAllRead
  };
})();
