/* 校园事务台 · Domain / Life services
 *
 * 饮水、洗浴、洗衣等生活服务的本机会话与短缓存。
 * 敏感令牌优先走原生 save/load；没有原生桥时才落到 HY.store。
 * 这里不发起网络请求、不渲染页面。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};
  HY.domains = HY.domains || {};

  var DRINK_SESSION_KEY = 'hy_drink_session';
  var DRINK_CACHE_KEY = 'hy_drink_cache_v1';
  var DRINK_HIDDEN_PREFIX = 'hy_drink_hidden_v1:';
  var BATH_LAST_KEY = 'hy_bath_last_v1';
  var BATH_HAS_SESSION_KEY = 'hy_bath_has_session';
  var BATH_KEEPALIVE_KEY = 'hy_bath_keepalive';

  function bridge() { return HY.bridge; }

  /* 原生安全存储是主副本，HY.store 是升级/换壳时的兜底副本。
   * 只写原生会导致 App 升级后原生读失败时被当成“未登录”，
   * 所以两边都写；读取时原生为空再回退本机副本。 */
  function drinkSaveSessionRaw(text) {
    var v = String(text || '');
    try { HY.store.setItem(DRINK_SESSION_KEY, v); } catch (e) {}
    if (bridge() && bridge().has) {
      return bridge().call('save', 'drink_session', v).then(function () { return true; }, function () { return true; });
    }
    return Promise.resolve(true);
  }

  function drinkLoadSessionRaw() {
    var local = '';
    try { local = String(HY.store.getItem(DRINK_SESSION_KEY) || ''); } catch (e) {}
    if (bridge() && bridge().has) {
      return bridge().call('load', 'drink_session').then(function (r) {
        var native = String((r && r.value) || '');
        if (native && native !== '{}') {
          try { HY.store.setItem(DRINK_SESSION_KEY, native); } catch (e) {}
          return native;
        }
        return local;
      }, function () { return local; });
    }
    return Promise.resolve(local);
  }

  function drinkClearSessionRaw() {
    return drinkSaveSessionRaw('{}');
  }

  function drinkCacheLoad() { return HY.store.getJSON(DRINK_CACHE_KEY, null); }
  function drinkCacheSave(obj) { return HY.store.setJSON(DRINK_CACHE_KEY, obj || {}); }
  function drinkCacheClear() { HY.store.removeItem(DRINK_CACHE_KEY); }

  function hiddenKey(owner) {
    return DRINK_HIDDEN_PREFIX + String(owner || 'local');
  }
  function hiddenIds(owner) {
    var a = HY.store.getJSON(hiddenKey(owner), []);
    return Array.isArray(a) ? a.map(String) : [];
  }
  function saveHidden(owner, ids) {
    var out = Array.from(new Set((ids || []).map(String)));
    HY.store.setJSON(hiddenKey(owner), out);
    return out;
  }

  function bathHasSession() { return HY.store.getItem(BATH_HAS_SESSION_KEY) === '1'; }
  function bathMarkSession() { HY.store.setItem(BATH_HAS_SESSION_KEY, '1'); }
  function bathClearSession() { HY.store.removeItem(BATH_HAS_SESSION_KEY); }
  function bathLastNo() { return HY.store.getItem(BATH_LAST_KEY) || ''; }
  function bathSaveLastNo(v) { HY.store.setItem(BATH_LAST_KEY, String(v || '')); }
  function bathKeepalive() { return HY.store.getItem(BATH_KEEPALIVE_KEY) !== '0'; }
  function bathSetKeepalive(on) { HY.store.setItem(BATH_KEEPALIVE_KEY, on ? '1' : '0'); }

  HY.domains.life = {
    KEYS: {
      drinkSession: DRINK_SESSION_KEY,
      drinkCache: DRINK_CACHE_KEY,
      bathLast: BATH_LAST_KEY,
      bathHasSession: BATH_HAS_SESSION_KEY,
      bathKeepalive: BATH_KEEPALIVE_KEY
    },
    drink: {
      saveSessionRaw: drinkSaveSessionRaw,
      loadSessionRaw: drinkLoadSessionRaw,
      clearSessionRaw: drinkClearSessionRaw,
      cacheLoad: drinkCacheLoad,
      cacheSave: drinkCacheSave,
      cacheClear: drinkCacheClear,
      hiddenKey: hiddenKey,
      hiddenIds: hiddenIds,
      saveHidden: saveHidden
    },
    bath: {
      hasSession: bathHasSession,
      markSession: bathMarkSession,
      clearSession: bathClearSession,
      lastNo: bathLastNo,
      saveLastNo: bathSaveLastNo,
      keepalive: bathKeepalive,
      setKeepalive: bathSetKeepalive
    }
  };
})();
