/* 校园事务台 · Core / Bridge
 *
 * 原生桥是唯一的系统能力入口。这里只负责：
 *  - 识别 Android / iOS 桥；
 *  - 请求 id 与 Promise 配对；
 *  - 超时、异常、返回格式错误的统一错误边界。
 *
 * 业务代码不允许直接访问 window.Android / window.HYNative。
 * 依赖：无。必须先于 runtime.js / store.js / app.js 加载。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};
  var NATIVE = (typeof window.HYNative !== 'undefined' && window.HYNative) ||
    (typeof window.Android !== 'undefined' && window.Android) || null;

  // 兼容旧代码：HAS_BRIDGE / IS_IOS 在 app.js 中被大量引用。
  var IS_IOS = !!(window.HYNative && window.HYNative.platform === 'ios');
  var HAS_BRIDGE = !!(NATIVE && NATIVE.call);
  window.IS_IOS = IS_IOS;
  window.HAS_BRIDGE = HAS_BRIDGE;

  var pending = Object.create(null);
  var seq = 0;
  var MAX_PENDING = 80;
  var CALL_TIMEOUT = 60000;

  function rejectPending(id, err) {
    var p = pending[id];
    if (!p) return;
    delete pending[id];
    try { p.reject(err); } catch (e) {}
  }

  function call(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new Promise(function (resolve, reject) {
      if (!HAS_BRIDGE) { reject(new Error('当前不在应用内')); return; }
      var count = 0;
      for (var k in pending) { if (Object.prototype.hasOwnProperty.call(pending, k)) count++; }
      if (count >= MAX_PENDING) { reject(new Error('系统繁忙，请稍后再试')); return; }
      var id = 'c' + (++seq);
      // 大模型/安装包下载是长任务，不能按普通桥调用 60 秒超时；
      // 56MB APK 在校园网/4G 很容易超过 60 秒，之前会被误报“系统操作超时”。
      var timeoutMs = (name === 'downloadCaptchaModel' || name === 'downloadApk')
        ? 600000 : CALL_TIMEOUT;
      var timer = setTimeout(function () {
        rejectPending(id, new Error('系统操作超时'));
      }, timeoutMs);
      pending[id] = {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); }
      };
      try { NATIVE.call(id, String(name), JSON.stringify(args)); }
      catch (e) { delete pending[id]; clearTimeout(timer); reject(e); }
    });
  }

  window.__bridgeResolve = function (id, payload) {
    var p = pending[id];
    if (!p) return;
    delete pending[id];
    var r;
    try { r = typeof payload === 'string' ? JSON.parse(payload) : payload; }
    catch (e) { p.reject(new Error('桥返回格式异常')); return; }
    if (r && r.ok === false) p.reject(new Error(r.msg || '操作失败'));
    else p.resolve(r);
  };

  // 兼容旧代码里的原生调用入口。
  window.nativeCall = call;

  function withTimeout(p, ms, msg) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error(msg || '请求超时')); }, Math.max(1000, Number(ms) || 45000));
      Promise.resolve(p).then(function (v) { clearTimeout(t); resolve(v); },
        function (e) { clearTimeout(t); reject(e); });
    });
  }

  // 少数 Java 方法不经过 call(id,name,args) 协议，而是直接暴露为命名方法
  // （触感、地图预览）。业务层仍不允许直接摸 window.Android，统一走这里。
  function hasDirect(name) {
    return !!(NATIVE && typeof NATIVE[String(name || '')] === 'function');
  }

  function direct(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    var n = String(name || '');
    if (!NATIVE || typeof NATIVE[n] !== 'function') return false;
    try { NATIVE[n].apply(NATIVE, args); return true; }
    catch (e) { return false; }
  }

  HY.bridge = {
    call: call,
    has: HAS_BRIDGE,
    ios: IS_IOS,
    withTimeout: withTimeout,
    hasDirect: hasDirect,
    direct: direct,
    pending: function () {
      var n = 0;
      for (var k in pending) { if (Object.prototype.hasOwnProperty.call(pending, k)) n++; }
      return n;
    }
  };
})();
