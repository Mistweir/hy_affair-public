/* 校园事务台 · Core / Store
 *
 * 数据层唯一入口。所有 WebView 本机数据都通过 HY.store 读写：
 *  - 同步层：localStorage（保持旧代码的同步语义与启动速度）；
 *  - 持久层：原生 SQLite（`hy_store.db`，异步写穿，WebView 数据被清理后可恢复）；
 *  - 迁移层：schema 版本、坏数据修剪、限额保护；
 *  - 错误边界：配额满/隐私模式/存储被禁用时不抛异常，降级到内存并留诊断。
 *
 * 不存密码、令牌、支付凭据；这些仍走原生 save/load。
 * 依赖：core/bridge.js、core/runtime.js。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};
  var SCHEMA = 2;
  var SCHEMA_KEY = 'hy_storage_schema';
  var PREFIX = 'hy_';
  var MIRROR_MAX = 480 * 1024;
  var MEMORY_MAX = 2 * 1024 * 1024;
  var memory = Object.create(null);
  var memoryBytes = 0;
  var mirrorQueue = Object.create(null);
  var mirrorTimer = 0;
  var mirrorBusy = false;
  var clearBusy = false;
  var mirrorSkipped = 0;
  var lastError = '';
  var lastHydrateAt = 0;
  var hydrateBusy = false;
  var quotaBroken = false;
  var writes = 0;
  var reads = 0;
  var scope = '';

  /* 每台设备共享的键：账号登录状态、同意记录、外观与更新、设备身份。
   * 其余 hy_* 全部按账号命名空间保存（hy_acc:<scope>:<key>），
   * 切换账号只切 scope，不会读到另一个账号的本机数据。 */
  var GLOBAL_KEYS = {
    'hy_storage_schema': 1,
    'hy_active_scope_v1': 1,
    'hy_scope_migrated_v1': 1,
    'hy_accounts_v1': 1,
    'hy_account_profiles_v1': 1,
    'hy_admin_accounts_v1': 1,
    'hy_demo_mode_v1': 1,
    'hy_policy_agree_v1': 1,
    'hy_terms_agree_v1': 1,
    'hy_privacy_consent_v2': 1,
    'hy_privacy_version_v1': 1,
    'hy_privacy_account_v1': 1,
    'hy_prefs_v1': 1,
    'hy_server_base_v1': 1,
    'hy_server_config_v1': 1,
    'hy_patch_last_check_v1': 1,
    'hy_update_skip_v1': 1,
    'hy_update_badge_v1': 1,
    'hy_announce_cache_v1': 1,
    'hy_announce_url_v1': 1,
    'hy_device_token_v1': 1,
    'hy_device_uid_v1': 1,
    'hy_device_id_v1': 1,
    'hy_apns_token_v1': 1,
    'hy_push_token_v1': 1,
    'hy_push_event_seen_v1': 1,
    'hy_app_alive_v1': 1,
    'hy_auto_login_guard_v2': 1,
    'hy_capture_owner_v1': 1,
    'hy_campus_last_fix_v1': 1,
    'hy_campus_map_state_v1': 1,
    'hy_kick_ack_v1': 1,
    'hy_hero_tip_seen_v1': 1,
    'hy_font_kai_once_v1': 1,
    'hy_sys_seen': 1,
    'hy_notify_asked_v1': 1,
    'hy_exact_alarm_asked_v1': 1,
    'hy_stability_opt_in_v1': 1,
    'hy_pilot_access_v1': 1,
    'hy_maint_notice_v1': 1,
    'hy_server_msg_seen_v1': 1,
    'hy_admin_publish_seen_v1': 1,
    'hy_console_alert_seen_v1': 1,
    'hy_splash_mode_v1': 1,
    'hy_splash_photo_v1': 1,
    'hy_splash_crop_meta_v1': 1,
    'hy_onboard_done': 1,
    'hy_onboard_force': 1,
    'hy_weather_v1': 1,
    'hy_empty_room_meta_v1': 1
  };

  function normScope(v) {
    return String(v == null ? '' : v).replace(/[^0-9A-Za-z_-]/g, '').slice(0, 48);
  }

  function logicalKey(k) {
    var s = String(k == null ? '' : k);
    var prefix = 'hy_acc:' + scope + ':';
    return scope && s.indexOf(prefix) === 0 ? s.slice(prefix.length) : s;
  }

  function mapKey(k) {
    var s = String(k == null ? '' : k);
    if (!scope || !s) return s;
    if (s.indexOf('hy_acc:') === 0) return s;
    if (GLOBAL_KEYS[s]) return s;
    return 'hy_acc:' + scope + ':' + s;
  }

  function setScope(v) {
    scope = normScope(v);
    return scope;
  }

  function getScope() { return scope; }

  /* 首次升级：把旧版未分目录的数据归到指定账号，避免升级后丢失。 */
  function adoptLegacy(target) {
    var dest = normScope(target);
    if (!dest) return 0;
    var moved = 0;
    try {
      var ls = window.localStorage;
      var names = [];
      for (var i = 0; i < ls.length; i++) {
        var k = ls.key(i) || '';
        if (k.indexOf(PREFIX) === 0 && k.indexOf('hy_acc:') !== 0 && !GLOBAL_KEYS[k]) names.push(k);
      }
      names.forEach(function (k) {
        var v = rawGet(k);
        if (v == null) return;
        var nk = 'hy_acc:' + dest + ':' + k;
        if (rawGet(nk) == null) {
          rawSet(nk, v);
          scheduleMirror(nk, v);
          moved++;
        }
        rawRemove(k);
      });
    } catch (e) {}
    return moved;
  }

  function clearScope(target) {
    var s = normScope(target);
    if (!s) return 0;
    var prefix = 'hy_acc:' + s + ':';
    var names = [];
    try {
      var ls = window.localStorage;
      for (var i = 0; i < ls.length; i++) {
        var k = ls.key(i) || '';
        if (k.indexOf(prefix) === 0) names.push(k);
      }
    } catch (e) {
      for (var mk in memory) {
        if (Object.prototype.hasOwnProperty.call(memory, mk) && mk.indexOf(prefix) === 0) names.push(mk);
      }
    }
    names.forEach(function (k) {
      rawRemove(k);
      scheduleMirror(k, null);
    });
    return names.length;
  }

  function scopes() {
    var out = [], seen = {};
    try {
      var ls = window.localStorage;
      for (var i = 0; i < ls.length; i++) {
        var k = ls.key(i) || '';
        var m = /^hy_acc:([^:]+):/.exec(k);
        if (m && !seen[m[1]]) { seen[m[1]] = 1; out.push(m[1]); }
      }
    } catch (e) {}
    return out;
  }

  function runtime() { return HY.runtime; }

  function warn(evt, data) {
    try { if (runtime()) runtime().warn(evt, data); } catch (e) {}
  }

  function okKey(k) {
    var s = String(k == null ? '' : k);
    return s.length > 0 && s.length <= 200 && s.indexOf(PREFIX) === 0 &&
      /^[A-Za-z0-9_.:-]+$/.test(s);
  }

  function rawGet(k) {
    reads++;
    try {
      var v = window.localStorage.getItem(k);
      if (v == null && Object.prototype.hasOwnProperty.call(memory, k)) return memory[k];
      return v;
    } catch (e) {
      lastError = 'read:' + String(e && e.name || e);
      return Object.prototype.hasOwnProperty.call(memory, k) ? memory[k] : null;
    }
  }

  function rawSet(k, v) {
    writes++;
    var s = String(v == null ? '' : v);
    try {
      window.localStorage.setItem(k, s);
      if (Object.prototype.hasOwnProperty.call(memory, k)) {
        memoryBytes -= (memory[k] || '').length;
        delete memory[k];
      }
      quotaBroken = false;
      return true;
    } catch (e) {
      lastError = 'write:' + String(e && e.name || e);
      quotaBroken = true;
      // localStorage 不可用时至少保证本次会话内可读，不能把页面打崩。
      if (s.length <= MEMORY_MAX && memoryBytes + s.length <= MEMORY_MAX) {
        if (!Object.prototype.hasOwnProperty.call(memory, k)) memoryBytes += s.length;
        memory[k] = s;
      }
      return false;
    }
  }

  function rawRemove(k) {
    writes++;
    try { window.localStorage.removeItem(k); } catch (e) { lastError = 'remove:' + String(e && e.name || e); }
    if (Object.prototype.hasOwnProperty.call(memory, k)) {
      memoryBytes -= (memory[k] || '').length;
      delete memory[k];
    }
  }

  function getItem(k) {
    var key = String(k == null ? '' : k);
    if (!key) return null;
    var real = mapKey(key);
    var v = rawGet(real);
    /* 未登录/引导阶段兼容旧版本直接写在本机根目录的数据；
     * 真实账号和演示账号绝不回退到根目录，避免跨账号串数据。 */
    if (scope === 'guest' && real !== key) {
      var legacy = rawGet(key);
      if (legacy != null) {
        rawSet(real, legacy);
        scheduleMirror(real, legacy);
        rawRemove(key);
        v = legacy;
      }
    }
    return v;
  }

  function setItem(k, v) {
    var key = String(k == null ? '' : k);
    if (!okKey(key)) {
      warn('store.invalid_key', { k: key.slice(0, 40) });
      return false;
    }
    var real = mapKey(key);
    var s = String(v == null ? '' : v);
    var ok = rawSet(real, s);
    if (real !== key) rawRemove(key);
    scheduleMirror(real, s);
    return ok;
  }

  function removeItem(k) {
    var key = String(k == null ? '' : k);
    if (!key) return;
    var real = mapKey(key);
    rawRemove(real);
    if (scope === 'guest' && real !== key) rawRemove(key);
    scheduleMirror(real, null);
  }

  function getJSON(k, fallback) {
    try {
      var raw = getItem(k);
      if (raw == null || raw === '') return fallback;
      var v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) { return fallback; }
  }

  function setJSON(k, v) {
    var s;
    try { s = JSON.stringify(v); } catch (e) { warn('store.json', { k: String(k) }); return false; }
    return setItem(k, s);
  }

  /* 退出登录/清除本机数据：localStorage 与 SQLite 镜像一起清空。
   * 调用方必须已经完成服务端注销或用户确认，Core 不做业务判断。 */
  function clear() {
    mirrorQueue = Object.create(null);
    if (mirrorTimer) { clearTimeout(mirrorTimer); mirrorTimer = 0; }
    try { window.localStorage.clear(); } catch (e) { lastError = 'clear:' + String(e && e.name || e); }
    memory = Object.create(null);
    memoryBytes = 0;
    try {
      if (HY.bridge && HY.bridge.has) {
        clearBusy = true;
        HY.bridge.call('storeClear').then(function () {
          clearBusy = false;
          setTimeout(flushMirror, 80);
        }, function () {
          clearBusy = false;
          setTimeout(flushMirror, 80);
        });
      }
    } catch (e) { clearBusy = false; }
    try { rawSet(SCHEMA_KEY, String(SCHEMA)); } catch (e) {}
  }

  function keys(prefix) {
    var p = String(prefix == null ? '' : prefix);
    var out = [];
    var scopedPrefix = scope ? 'hy_acc:' + scope + ':' : '';
    try {
      var ls = window.localStorage;
      for (var i = 0; i < ls.length && out.length < 500; i++) {
        var k = ls.key(i) || '';
        if (!k) continue;
        if (scopedPrefix && k.indexOf(scopedPrefix + p) === 0) out.push(k.slice(scopedPrefix.length));
        else if (k.indexOf(p) === 0 && k.indexOf('hy_acc:') !== 0) out.push(k);
      }
      return out;
    } catch (e) {
      for (var mk in memory) {
        if (!Object.prototype.hasOwnProperty.call(memory, mk)) continue;
        if (scopedPrefix && mk.indexOf(scopedPrefix + p) === 0) out.push(mk.slice(scopedPrefix.length));
        else if (mk.indexOf(p) === 0 && mk.indexOf('hy_acc:') !== 0) out.push(mk);
      }
      return out;
    }
  }

  /* ---------- SQLite 写穿镜像 ---------- */
  function scheduleMirror(k, v) {
    if (!HY.bridge || !HY.bridge.has || !okKey(k)) return;
    if (v != null && String(v).length > MIRROR_MAX) { mirrorSkipped++; return; }
    mirrorQueue[k] = v == null ? null : String(v);
    if (mirrorTimer) return;
    mirrorTimer = setTimeout(function () {
      mirrorTimer = 0;
      flushMirror();
    }, 900);
  }

  function flushMirror() {
    if (clearBusy) return Promise.resolve(false);
    if (mirrorBusy || !HY.bridge || !HY.bridge.has) return Promise.resolve(false);
    var names = Object.keys(mirrorQueue).slice(0, 24);
    if (!names.length) return Promise.resolve(true);
    mirrorBusy = true;
    var chain = Promise.resolve(true);
    names.forEach(function (k) {
      var v = mirrorQueue[k];
      delete mirrorQueue[k];
      chain = chain.then(function () {
        var p = v == null ? HY.bridge.call('storeDel', k) : HY.bridge.call('storePut', k, v);
        return p.then(function (r) {
          if (r && r.ok === false && r.msg === 'too_large') mirrorSkipped++;
          return true;
        }, function () { return false; });
      });
    });
    return chain.then(function (r) {
      mirrorBusy = false;
      if (Object.keys(mirrorQueue).length) {
        setTimeout(flushMirror, 400);
      }
      return r;
    }, function () {
      mirrorBusy = false;
      return false;
    });
  }

  /* WebView 数据被系统清理后，从 SQLite 补回“本地没有”的键。
   * 只补缺失键，不覆盖 localStorage 中更新鲜的数据。 */
  function hydrate() {
    if (hydrateBusy || !HY.bridge || !HY.bridge.has) return Promise.resolve(0);
    hydrateBusy = true;
    return HY.bridge.call('storeList').then(function (r) {
      var list = (r && r.keys) || [];
      var missing = [];
      for (var i = 0; i < list.length && missing.length < 120; i++) {
        var k = String((list[i] && list[i].k) || list[i] || '');
        if (!okKey(k)) continue;
        if (rawGet(k) == null) missing.push(k);
      }
      var restored = 0;
      var chain = Promise.resolve();
      missing.forEach(function (k) {
        chain = chain.then(function () {
          return HY.bridge.call('storeGet', k).then(function (g) {
            if (g && typeof g.value === 'string' && g.value !== '') {
              if (rawSet(k, g.value)) restored++;
            }
          }, function () {});
        });
      });
      return chain.then(function () {
        lastHydrateAt = Date.now();
        hydrateBusy = false;
        return restored;
      });
    }, function () {
      hydrateBusy = false;
      return 0;
    });
  }

  function storeInfo() {
    if (!HY.bridge || !HY.bridge.has) return Promise.resolve(null);
    return HY.bridge.call('storeInfo').then(function (r) { return r || null; }, function () { return null; });
  }

  /* ---------- schema 迁移 ---------- */
  function migrate() {
    var from = 0;
    try { from = Number(getItem(SCHEMA_KEY) || 0) || 0; } catch (e) {}
    if (from >= SCHEMA) return { from: from, to: SCHEMA, changed: false };

    // v1：缴费订单队列只保留 60 条、30 天内的合法订单。
    try {
      var q = getJSON('hy_pay_orders_v1', null);
      if (Array.isArray(q)) {
        var now = Date.now();
        var seen = {};
        var clean = [];
        q.forEach(function (x) {
          if (!x || typeof x !== 'object') return;
          var order = String(x.order || '');
          if (!/^[0-9A-Za-z_-]{6,64}$/.test(order) || seen[order]) return;
          if (now - Number(x.at || 0) > 30 * 86400000) return;
          seen[order] = 1;
          clean.push(x);
        });
        clean = clean.slice(0, 60);
        if (clean.length !== q.length) setJSON('hy_pay_orders_v1', clean);
      }
    } catch (e) {}

    // v1：本机通知去掉坏编码与非法项。
    try {
      var n = getJSON('hy_local_notifs', null);
      if (Array.isArray(n)) {
        var keep = n.filter(function (x) {
          if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
          var t = String(x.title || '');
          if (!t || /�/.test(t) || /^\d+(?:\.\d+){1,3}\s*\?{3,}/.test(t)) return false;
          return true;
        }).slice(0, 40);
        if (keep.length !== n.length) setJSON('hy_local_notifs', keep);
      }
    } catch (e) {}

    // v1：已读表只保留最近 400 条，避免无限增长。
    try {
      var r = getJSON('hy_notif_read', null);
      if (r && typeof r === 'object' && !Array.isArray(r)) {
        var rk = Object.keys(r);
        if (rk.length > 400) {
          var out = {};
          rk.slice(-400).forEach(function (k) { out[k] = 1; });
          setJSON('hy_notif_read', out);
        }
      }
    } catch (e) {}

    // v1：旧键 pay_state 没有 hy_ 前缀，迁移到统一的 hy_pay_state_v2。
    try {
      var legacyPay = rawGet('pay_state');
      if (legacyPay && rawGet('hy_pay_state_v2') == null) rawSet('hy_pay_state_v2', legacyPay);
      if (legacyPay != null) rawRemove('pay_state');
    } catch (e) {}

    setItem(SCHEMA_KEY, String(SCHEMA));
    return { from: from, to: SCHEMA, changed: true };
  }

  function stats() {
    var bytes = 0;
    var n = 0;
    try {
      var ls = window.localStorage;
      for (var i = 0; i < ls.length; i++) {
        var k = ls.key(i) || '';
        var v = ls.getItem(k) || '';
        bytes += k.length + v.length;
        n++;
      }
    } catch (e) {}
    return {
      schema: SCHEMA,
      keys: n,
      kb: Math.round(bytes / 102.4) / 10,
      quotaBroken: quotaBroken,
      mirrorPending: Object.keys(mirrorQueue).length,
      mirrorSkipped: mirrorSkipped,
      memoryKeys: Object.keys(memory).length,
      reads: reads, writes: writes,
      lastError: lastError,
      lastHydrateAt: lastHydrateAt
    };
  }

  HY.store = {
    schema: SCHEMA,
    getItem: getItem,
    setItem: setItem,
    removeItem: removeItem,
    getJSON: getJSON,
    setJSON: setJSON,
    keys: keys,
    migrate: migrate,
    hydrate: hydrate,
    flushMirror: flushMirror,
    info: storeInfo,
    stats: stats,
    // 账号分目录：切换 scope 即切换整套本机数据，全局键不受影响。
    setScope: setScope,
    getScope: getScope,
    adoptLegacy: adoptLegacy,
    clearScope: clearScope,
    scopes: scopes,
    // 仅核心/测试使用：不经过镜像层直接读底层值。
    _rawGet: function (k) { return rawGet(String(k)); },
    _mapKey: mapKey
  };

  window.__hyStore = HY.store;

  // 迁移同步执行：旧代码在 boot 前可能已经读过若干键。
  try { window.__hySchemaMigration = migrate(); }
  catch (e) { warn('store.migrate', { msg: String(e && e.message || e) }); }
})();
