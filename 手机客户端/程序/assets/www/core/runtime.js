/* 校园事务台 · Core / Runtime
 *
 * 统一运行时：事件总线、错误边界、轻量诊断日志、空闲调度、性能打点。
 * 这里不碰业务状态，也不直接改 DOM；业务层通过 HY.runtime 取能力。
 *
 * 依赖：core/bridge.js。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};
  var listeners = Object.create(null);
  var logRing = [];
  var LOG_MAX = 160;
  var startedAt = (window.performance && performance.now) ? performance.now() : Date.now();

  var SECRET_KEYS = {
    pwd: 1, password: 1, pass: 1, token: 1, cookie: 1, authorization: 1,
    authcode: 1, captcha: 1, card: 1, idcard: 1, phone: 1, acc: 1
  };

  function redactValue(v) {
    if (v == null) return v;
    if (typeof v === 'string') {
      if (v.length > 240) return v.slice(0, 240) + '…';
      return v;
    }
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (Array.isArray(v)) return v.slice(0, 12).map(redactValue);
    if (typeof v === 'object') {
      var out = {};
      var keys = Object.keys(v).slice(0, 20);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (SECRET_KEYS[String(k).toLowerCase()]) out[k] = '[redacted]';
        else out[k] = redactValue(v[k]);
      }
      return out;
    }
    return String(v);
  }

  function pushLog(level, event, data) {
    var item = {
      t: Date.now(),
      level: String(level || 'info'),
      event: String(event || ''),
      data: data == null ? null : redactValue(data)
    };
    logRing.push(item);
    if (logRing.length > LOG_MAX) logRing.shift();
    return item;
  }

  function on(evt, fn) {
    var k = String(evt || '');
    if (!k || typeof fn !== 'function') return function () {};
    (listeners[k] || (listeners[k] = [])).push(fn);
    return function () { off(k, fn); };
  }

  function off(evt, fn) {
    var arr = listeners[String(evt || '')];
    if (!arr) return;
    var i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }

  function emit(evt, payload) {
    var arr = listeners[String(evt || '')];
    if (!arr || !arr.length) return 0;
    var n = 0;
    for (var i = 0; i < arr.slice().length; i++) {
      var fn = arr[i];
      if (typeof fn !== 'function') continue;
      try { fn(payload); n++; } catch (e) { pushLog('error', 'listener', { evt: evt, msg: String(e && e.message || e) }); }
    }
    return n;
  }

  function reportFatal(label, err, extra) {
    var msg = String((err && err.message) || err || '未知错误');
    var stack = String((err && err.stack) || '');
    pushLog('error', label, { msg: msg, at: extra || null });
    try {
      if (window.HY && HY.bridge && HY.bridge.has) {
        HY.bridge.call('diagWrite', 'js-boundary.json', JSON.stringify({
          kind: 'boundary', label: String(label || ''), msg: msg,
          stack: stack.slice(0, 2000), at: Date.now()
        })).catch(function () {});
      }
    } catch (e) {}
    emit('error', { label: label, message: msg });
  }

  // 同步/异步统一兜底。业务层在模块入口、启动、定时任务上使用。
  function guard(label, fn, fallback) {
    try {
      var r = fn();
      if (r && typeof r.then === 'function') {
        return r.catch(function (e) {
          reportFatal(label, e);
          if (typeof fallback === 'function') return fallback(e);
          return fallback;
        });
      }
      return r;
    } catch (e) {
      reportFatal(label, e);
      if (typeof fallback === 'function') return fallback(e);
      return fallback;
    }
  }

  function idle(fn, timeout) {
    if (typeof fn !== 'function') return;
    if (window.requestIdleCallback) {
      window.requestIdleCallback(function () {
        try { fn(); } catch (e) { reportFatal('idle', e); }
      }, { timeout: Math.max(200, Number(timeout) || 1200) });
      return;
    }
    setTimeout(function () { try { fn(); } catch (e) { reportFatal('idle', e); } }, 16);
  }

  function afterFrame(fn) {
    if (typeof fn !== 'function') return;
    requestAnimationFrame(function () { try { fn(); } catch (e) { reportFatal('frame', e); } });
  }

  function now() {
    return (window.performance && performance.now) ? performance.now() : Date.now();
  }

  function mark(name) {
    var key = String(name || 'mark');
    window.__hyPerf = window.__hyPerf || {};
    window.__hyPerf[key] = now();
    pushLog('perf', key, { ms: Math.round(window.__hyPerf[key]) });
    return window.__hyPerf[key];
  }

  function log(event, data) { return pushLog('info', event, data); }
  function warn(event, data) { return pushLog('warn', event, data); }

  function snapshot() {
    return {
      startedAt: Math.round(startedAt),
      now: Math.round(now()),
      logs: logRing.slice(-40),
      events: Object.keys(listeners).map(function (k) { return { name: k, n: listeners[k].length }; })
    };
  }

  HY.runtime = {
    version: 'core-1',
    on: on, off: off, emit: emit,
    guard: guard, fail: reportFatal,
    idle: idle, afterFrame: afterFrame,
    now: now, mark: mark,
    log: log, warn: warn,
    snapshot: snapshot,
    redact: redactValue
  };

  window.__hyRuntime = HY.runtime;
})();
