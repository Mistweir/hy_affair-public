/* 校园洗浴二（示例设备）网络模式客户端。
 *
 * 只做数据：登录、设备、下单、轮询、消费、余额。
 * 不碰 DOM，不存明文令牌，不接 MQTT。
 * 网络传输默认走应用的 http 桥，可用 setTransport() 在测试里替换。
 */
(function (root) {
  'use strict';

  var BASE = 'https://bath-vendor.invalid/';
  var SESSION_KEY = 'vendor_bath_session';
  var COOKIE_KEY = 'vendor_bath_cookie_v1';
  var VERSION = '0.0.0';
  var CONFIG_KEYS = 'REDACTED';

  var state = {
    session: null,
    loaded: false,
    transport: null,
    last: null,
    onExpire: null
  };

  function safeJson(text, fallback) {
    try { return JSON.parse(String(text || '')); } catch (e) { return fallback; }
  }

  function formEnc(obj) {
    var out = [];
    Object.keys(obj || {}).forEach(function (k) {
      var v = obj[k];
      if (v === undefined || v === null) return;
      out.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    });
    return out.join('&');
  }

  function qs(obj) {
    return formEnc(obj);
  }

  function callSave(key, value) {
    try {
      if (typeof root.nativeCall !== 'function') return Promise.resolve(false);
      return Promise.resolve(root.nativeCall('save', key, value)).then(function (r) {
        return !!(r && r.ok !== false);
      }).catch(function () { return false; });
    } catch (e) { return Promise.resolve(false); }
  }

  function callLoad(key) {
    try {
      if (typeof root.nativeCall !== 'function') return Promise.resolve('');
      return Promise.resolve(root.nativeCall('load', key)).then(function (r) {
        if (!r) return '';
        return typeof r.value === 'string' ? r.value : '';
      }).catch(function () { return ''; });
    } catch (e) { return Promise.resolve(''); }
  }

  function markStore(on) {
    try {
      if (root.HY && root.HY.store) {
        if (on) root.HY.store.setItem('hy_bath_qz_has_session', '1');
        else root.HY.store.removeItem('hy_bath_qz_has_session');
      }
    } catch (e) {}
  }

  var cookieRestoreP = null, cookieSaved = '';

  /* 示例服务端除了 loginCode 还会下发 Cookie。WebView 的 CookieManager 本身会落盘，
   * 但系统清理/重装/升级后可能丢；这里再把 Cookie 作为本机安全存储快照保存，
   * 启动时先写回 CookieManager，再发请求，避免一上来就被判未登录。 */
  function restoreCookies() {
    if (cookieRestoreP) return cookieRestoreP;
    cookieRestoreP = callLoad(COOKIE_KEY).then(function (v) {
      if (!v || typeof root.nativeCall !== 'function') return false;
      return Promise.resolve(root.nativeCall('setCookies', BASE, v)).then(function (r) {
        return !!(r && r.ok !== false);
      }).catch(function () { return false; });
    }).catch(function () { return false; });
    return cookieRestoreP;
  }

  function saveCookies() {
    try {
      if (typeof root.nativeCall !== 'function') return;
      Promise.resolve(root.nativeCall('getCookies', BASE)).then(function (r) {
        var v = r && typeof r.value === 'string' ? r.value : '';
        if (!v || v === cookieSaved) return;
        cookieSaved = v;
        return callSave(COOKIE_KEY, v);
      }).catch(function () {});
    } catch (e) {}
  }

  function loadSession() {
    restoreCookies();
    if (state.loaded) return Promise.resolve(state.session);
    return callLoad(SESSION_KEY).then(function (raw) {
      var s = safeJson(raw, null);
      state.session = (s && s.loginCode) ? s : null;
      state.loaded = true;
      return state.session;
    });
  }

  function sessionSync() {
    return state.session;
  }

  /* 会话可能在启动时没读到（原生存储慢、或上一个页面刚写入）：
   * 强制重读一次，避免“刚登录完又显示未登录”。 */
  function ensureSession() {
    if (state.session && state.session.loginCode) return Promise.resolve(state.session);
    state.loaded = false;
    return loadSession();
  }

  /* 切换账号时原生存储刚被改写，内存里的旧会话必须丢掉重读。 */
  function reloadSession() {
    state.session = null;
    state.loaded = false;
    return loadSession();
  }

  function hasSession() {
    if (root.__hyDemo === true) return true;
    if (state.session && state.session.loginCode) return true;
    // 已经读过本地存储却仍没有会话：说明会话确实不在了。
    // 不能再拿“曾经登录过”的标记冒充已登录，否则界面显示已登录、
    // 一请求就 errorCode=8，用户会被反复弹回登录。
    if (state.loaded) return false;
    try {
      return !!(root.HY && root.HY.store && root.HY.store.getItem('hy_bath_qz_has_session') === '1');
    } catch (e) { return false; }
  }

  function setSession(s) {
    state.session = s || null;
    state.loaded = true;
    state.authFailAt = 0;
    state.authFailCount = 0;
    if (!s) {
      markStore(false);
      return callSave(SESSION_KEY, '');
    }
    markStore(true);
    return callSave(SESSION_KEY, JSON.stringify(s));
  }

  function clearSession() {
    state.session = null;
    state.loaded = true;
    markStore(false);
    cookieSaved = '';
    cookieRestoreP = null;
    try {
      if (typeof root.nativeCall === 'function') root.nativeCall('clearCookies', BASE).catch(function () {});
    } catch (e) {}
    callSave(COOKIE_KEY, '');
    return callSave(SESSION_KEY, '');
  }

  function expired() {
    clearSession();
    if (typeof state.onExpire === 'function') {
      try { state.onExpire(); } catch (e) {}
    }
  }

  function QzError(code, message, extra) {
    this.name = 'QzError';
    this.code = code === undefined ? -1 : code;
    this.message = message || '示例楼服务请求失败';
    this.httpStatus = (extra && extra.status) || 0;
    this.path = (extra && extra.path) || '';
  }
  QzError.prototype = Object.create(Error.prototype);

  function commonParams() {
    var s = state.session || {};
    return {
      projectId: s.projectId,
      accountId: s.accountId,
      userId: s.userId,
      telephone: s.telephone,
      telPhone: s.telephone,
      loginCode: s.v3LoginCode || s.loginCode,
      phoneSystem: 'android',
      version: VERSION
    };
  }

  function headers(projectId) {
    var h = {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'okhttp/4.9.3',
      'Config-Keys': CONFIG_KEYS
    };
    if (projectId) h['Config-Project'] = String(projectId);
    return h;
  }

  function request(method, path, params, opts) {
    opts = opts || {};
    // 先恢复本机 Cookie 快照，再等 loginCode 读出来，绝不能带着空会话发请求：
    // 空 loginCode 会被服务端判成 errorCode=8，反过来把有效会话清掉。
    var ready = opts.skipCommon ? restoreCookies() : loadSession().then(function () {
      return restoreCookies();
    });
    return Promise.resolve(ready).then(function () {
      var m = String(method || 'GET').toUpperCase();
      var body = Object.assign({}, opts.skipCommon ? {} : commonParams(), params || {});
      var hadAuth = !!body.loginCode;
      var url = BASE + String(path || '').replace(/^\/+/, '');
      var payload = '';
      if (m === 'GET') {
        var q = qs(body);
        if (q) url += (url.indexOf('?') >= 0 ? '&' : '?') + q;
      } else {
        payload = qs(body);
      }
      var projectId = body.projectId || (state.session && state.session.projectId) || '';
      var req = {
        method: m,
        url: url,
        path: path,
        params: body,
        headers: headers(projectId),
        body: payload,
        timeout: opts.timeout || 15000
      };
      state.last = req;
      var run = state.transport || defaultTransport;
      return Promise.resolve(run(req)).then(function (res) {
        var status = (res && (res.status || res.httpStatus)) || 0;
        var text = res && (res.body !== undefined ? res.body : res.text);
        var j = safeJson(text, null);
        if (!j || typeof j !== 'object') {
          if (status >= 400) throw new QzError(-2, '示例楼服务暂时不可用，请稍后再试', { status: status, path: path });
          throw new QzError(-1, '示例楼服务返回异常，请稍后再试', { status: status, path: path });
        }
        var code = j.errorCode !== undefined ? Number(j.errorCode)
          : (j.code !== undefined ? Number(j.code) : (j.success === false ? -1 : 0));
        var rawMsg = String(j.errorMessage || j.msg || '');
        // 上游把“另一台设备登录”直接当普通错误返回；这里清会话并换成用户能懂的说法。
        if (/其他.{0,6}登录|异地登录|顶号|另一台|其他设备/.test(rawMsg)) {
          expired();
          throw new QzError(8, '这个账号刚刚在另一台设备登录，本机需要重新登录',
            { status: status, path: path });
        }
        if (code === 8) {
          // 单次 8 可能是服务端短暂未认到 Cookie/loginCode；先保留会话，
          // 5 分钟内连续两次才真正清掉，避免“自己把用户退出登录”。
          var now = Date.now();
          state.authFailCount = state.authFailAt && now - state.authFailAt < 300000
            ? (state.authFailCount || 1) + 1 : 1;
          state.authFailAt = now;
          if (state.authFailCount >= 2) expired();
          throw new QzError(8, state.authFailCount >= 2
            ? '示例楼账号登录已失效，请重新登录'
            : '示例楼登录状态暂时未确认，已保留登录，请重试',
            { status: status, path: path });
        }
        if (code !== 0) {
          var msg = rawMsg || ('示例楼服务暂时不可用（' + code + '）');
          msg = msg.replace(/校园洗浴二/g, '示例楼');
          throw new QzError(code, msg, { status: status, path: path });
        }
        state.authFailAt = 0;
        state.authFailCount = 0;
        saveCookies();
        return j;
      });
    });
  }

  function defaultTransport(req) {
    if (typeof root.http !== 'function') {
      return Promise.reject(new QzError(-1, '当前环境没有网络桥'));
    }
    return Promise.resolve(root.http(req.method, req.url, req.headers, req.body || '', false, req.timeout));
  }

  function setTransport(fn) {
    state.transport = typeof fn === 'function' ? fn : null;
  }

  function sendCode(phone) {
    /* 源码展示版：短信验证码发送实现已删除。 */
    return Promise.reject(new QzError(-1, '源码展示版已删除短信验证码发送'));
    var tel = String(phone || '').replace(/\D/g, '');
    if (!/^1\d{10}$/.test(tel)) return Promise.reject(new QzError(-1, '请输入 11 位手机号'));
    var secret = 'REDACTED_SIGN_SALT';
    return request('GET', 'REDACTED_API_PATH', {
      secret: secret,
      typeId: 3,
      telephone: tel,
      platform: 1,
      phoneSystem: 'android',
      version: VERSION
    }, { skipCommon: true, timeout: 15000 });
  }

  function login(phone, smsCode) {
    /* 源码展示版：手机号/验证码登录实现已删除。 */
    return Promise.reject(new QzError(-1, '源码展示版已删除洗浴账号登录'));
    var tel = String(phone || '').replace(/\D/g, '');
    var code = String(smsCode || '').trim();
    if (!/^1\d{10}$/.test(tel)) return Promise.reject(new QzError(-1, '请输入 11 位手机号'));
    if (!/^\d{4,8}$/.test(code)) return Promise.reject(new QzError(-1, '请输入短信验证码'));
    return request('POST', 'REDACTED_API_PATH', {
      type: 5,
      telephone: tel,
      smsCode: code,
      phoneSystem: 'android',
      version: VERSION
    }, { skipCommon: true, timeout: 20000 }).then(function (j) {
      var d = j.data || {};
      var acc = d.userAccount || d.account || {};
      var s = {
        telephone: d.telephone || tel,
        userId: d.userId || d.id,
        projectId: acc.projectId || d.projectId,
        accountId: acc.accountId || d.accountId,
        loginCode: d.loginCode || d.v3LoginCode || '',
        v3LoginCode: d.v3LoginCode || d.loginCode || '',
        balance: acc.accountRealMoney,
        loginAt: Date.now()
      };
      if (!s.loginCode || !s.projectId || !s.accountId) {
        throw new QzError(-1, '登录成功但返回缺少账号信息');
      }
      return setSession(s).then(function () { saveCookies(); return s; });
    });
  }

  function normalizeMac(v) {
    var s = String(v || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    return /^[0-9A-F]{12}$/.test(s) ? s : '';
  }

  function device(mac) {
    var sn = normalizeMac(mac);
    if (!sn) return Promise.reject(new QzError(-1, '设备号格式不正确'));
    return request('GET', 'REDACTED_API_PATH', {
      isHaier: 0,
      macAddress: sn,
      isNew: 1
    }, { timeout: 15000 }).then(function (j) { return j.data; });
  }

  function using(mac) {
    var sn = normalizeMac(mac);
    return request('POST', 'REDACTED_API_PATH', {
      snCode: sn, xfModel: 0
    }, { timeout: 12000 }).then(function (j) { return j.data || null; });
  }

  function start(mac) {
    /* 源码展示版：洗浴下单/开阀实现已删除。 */
    return Promise.reject(new QzError(-1, '源码展示版已删除洗浴下单开阀'));
    var sn = normalizeMac(mac);
    return request('POST', 'REDACTED_API_PATH', {
      snCode: sn, xfModel: 0
    }, { timeout: 20000 });
  }

  function openResult(mac) {
    var sn = normalizeMac(mac);
    return request('POST', 'REDACTED_API_PATH', {
      snCode: sn, xfModel: 0
    }, { timeout: 12000 }).then(function (j) { return j.data || null; });
  }

  function close(mac, orderNo) {
    /* 源码展示版：洗浴关阀/结束订单实现已删除。 */
    return Promise.reject(new QzError(-1, '源码展示版已删除洗浴关阀'));
    var sn = normalizeMac(mac);
    if (!orderNo) return Promise.reject(new QzError(-1, '缺少订单号，不能结束'));
    return request('POST', 'REDACTED_API_PATH', {
      snCode: sn, orderNo: String(orderNo)
    }, { timeout: 20000 });
  }

  function closeResult(mac, orderNo) {
    var sn = normalizeMac(mac);
    return request('POST', 'REDACTED_API_PATH', {
      snCode: sn, orderNo: String(orderNo)
    }, { timeout: 12000 }).then(function (j) { return j.data || null; });
  }

  function consume(orderNo) {
    return request('POST', 'REDACTED_API_PATH', {
      orderNo: String(orderNo || '')
    }, { timeout: 15000 }).then(function (j) { return j.data || null; });
  }

  function wallet() {
    return request('GET', 'REDACTED_API_PATH', {}, { timeout: 12000 }).then(function (j) {
      var d = j.data || {};
      return {
        cents: Number(d.accountRealMoney) || 0,
        text: d.accountRealMoneyStr || ''
      };
    });
  }

  function orderNoOf(row) {
    if (!row) return '';
    return String(row.orderNo || row.timeIds || row.orderId || '');
  }

  root.HYQZ = {
    BASE: BASE,
    request: request,
    setTransport: setTransport,
    loadSession: loadSession,
    ensureSession: ensureSession,
    reloadSession: reloadSession,
    session: sessionSync,
    hasSession: hasSession,
    clearSession: clearSession,
    onExpire: function (fn) { state.onExpire = typeof fn === 'function' ? fn : null; },
    sendCode: sendCode,
    login: login,
    device: device,
    using: using,
    start: start,
    openResult: openResult,
    close: close,
    closeResult: closeResult,
    consume: consume,
    wallet: wallet,
    normalizeMac: normalizeMac,
    orderNoOf: orderNoOf,
    __state: state
  };
})(typeof window !== 'undefined' ? window : this);
