/* 洗浴 V3：蓝牙 / 联网双入口 + 我的寝室 + 校园洗浴二。
 *
 * 设计原则：
 * 1. 只重做入口、导航与呈现；蓝牙会话、云端订单、结算、恢复全部复用 app.js
 *    里已经踩过坑的数据面，不在这个文件里重写开阀/结算逻辑。
 * 2. 任何真实订单页优先于首页，绝不被新导航盖住。
 * 3. 校园洗浴二只走 HTTP 轮询，不接 MQTT；下单超时只查不重发。
 *
 * 本文件在 app.js 之后加载，直接使用 S / $ / esc / bathV2* / HYQZ。
 */
(function () {
  'use strict';

  var ROOMS_KEY = 'hy_bath_rooms_v2';
  var MIG_KEY = 'hy_bath_rooms_v2_migrated';
  var HISTORY_KEY = 'hy_bath_history_v1';
  var QZ_HISTORY_KEY = 'hy_bath_qz_history_v1';
  var QZ_ORDER_KEY = 'bathvendor_order_v1';
  var TICK = null;

  function ui() {
    if (!S.bathV3) {
      S.bathV3 = {
        screen: 'deck',
        provider: 'xl',
        netShowList: false,
        busy: '',
        bleTask: 0,
        msg: '',
        qrPending: '',
        qz: null,
        openedAt: 0,
        walletBusy: false,
        balBusy: false,
        balTried: {},
        rechargeBusy: '',
        recharge: {},
        rechargeAt: 0,
        bgBalAt: 0,
        starting: false,
        autoStartToken: 0,
        card: '',
        cardRect: null,
        animating: false,
        helpOpen: false,
        transition: null,
        initTask: 0,
        initTimer: null,
        billDismissed: false,
        flow: [],
        flowAt: 0
      };
    }
    return S.bathV3;
  }

  function qzUI() {
    var u = ui();
    if (!u.qz) {
      u.qz = {
        phase: 'idle', room: null, dev: null, order: null,
        balance: null, msg: '', busy: false, openedAt: 0
      };
    }
    return u.qz;
  }

  function esc2(v) {
    try { return esc(v == null ? '' : String(v)); } catch (e) {
      return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }
  }

  function fmtClock(ms) {
    var s = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r;
  }

  function yuan(cents) {
    var n = Number(cents || 0) / 100;
    return '¥' + n.toFixed(n >= 10 ? 2 : 3).replace(/0+$/, '').replace(/\.$/, '');
  }

  function tail(v, n) {
    var s = String(v || '');
    return s.length > (n || 6) ? s.slice(-(n || 6)) : s;
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  /* ---------------- 我的寝室仓库 ---------------- */

  function roomsLoad() {
    try {
      var s = HY.store.getItem(ROOMS_KEY);
      var a = s ? JSON.parse(s) : [];
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }

  function roomsSave(list) {
    try { HY.store.setItem(ROOMS_KEY, JSON.stringify(list || [])); } catch (e) {}
  }

  function roomsFor(system) {
    return roomsLoad().filter(function (r) { return r && r.system === system; });
  }

  function roomKey(r) {
    if (!r) return '';
    if (r.system === 'bathvendor') return 'bathvendor|' + String(r.snCode || '');
    return 'xl|' + String(r.REDACTEDId || (r.buildingName + '|' + r.roomName));
  }

  function roomsUpsert(room) {
    if (!room || !room.system) return null;
    var list = roomsLoad();
    var key = roomKey(room);
    var idx = -1;
    for (var i = 0; i < list.length; i++) {
      if (roomKey(list[i]) === key) { idx = i; break; }
    }
    room.lastUsedAt = Date.now();
    if (idx >= 0) {
      list[idx] = Object.assign({}, list[idx], room, {
        createdAt: list[idx].createdAt || room.createdAt || Date.now()
      });
      room = list[idx];
    } else {
      room.id = room.id || key;
      room.createdAt = room.createdAt || Date.now();
      list.push(room);
    }
    roomsSave(list);
    return room;
  }

  function roomsRemove(id) {
    var list = roomsLoad().filter(function (r) { return r && r.id !== id; });
    roomsSave(list);
  }

  function roomsFind(id) {
    return roomsLoad().filter(function (r) { return r && r.id === id; })[0] || null;
  }

  function roomFromXl(room, ctrl) {
    var r = room || {};
    return {
      id: 'xl|' + String(r.REDACTEDId || (r.REDACTEDName || r.raw || '')),
      system: 'xl',
      title: r.REDACTEDName || r.raw || '示例楼浴室',
      areaName: r.areaName || r.area || '',
      buildingName: r.buildingName || r.building || '',
      floorName: r.floorName || r.floor || '',
      roomName: r.roomName || r.room || '',
      REDACTEDId: r.REDACTEDId || '',
      controllerAddress: (ctrl && ctrl.address) || r.controllerAddress || '',
      deviceName: (ctrl && ctrl.name) || '',
      deviceId: (ctrl && ctrl.deviceId) || '',
      lastRaw: r.lastRaw || '',
      source: r.source || 'migrated'
    };
  }

  function roomFromQz(dev, mac) {
    var d = dev || {};
    var sn = HYQZ.normalizeMac(mac || d.snCode || d.macAddress);
    return {
      id: 'bathvendor|' + sn,
      system: 'bathvendor',
      title: d.deviceName || [d.areaName, d.buildingName, d.floorName, d.roomName].filter(Boolean).join(' · '),
      areaName: d.areaName || '',
      buildingName: d.buildingName || '',
      floorName: d.floorName || '',
      roomName: d.roomName || '',
      roomId: d.roomId || '',
      deviceId: d.deviceId || d.DevID || '',
      macAddress: d.macAddress || '',
      snCode: sn,
      online: d.onlineStatusId === 1,
      usable: d.isUse === 1,
      source: 'scan'
    };
  }

  function migrateRooms() {
    try {
      if (HY.store.getItem(MIG_KEY) === '1') return;
      var room = null;
      try { room = bathSelectedRoom(); } catch (e) {}
      if (room && room.REDACTEDId) {
        var ctrl = null;
        try { ctrl = bathController(); } catch (e2) {}
        roomsUpsert(roomFromXl(room, ctrl));
      }
      HY.store.setItem(MIG_KEY, '1');
    } catch (e) {}
  }

  /* ---------------- 登录态 ---------------- */

  function loggedIn() {
    if (typeof HYQZ !== 'undefined' && HYQZ.hasSession()) return true;
    return !!(S.bath && S.bath.token);
  }

  function xlLogged() { return !!(S.bath && S.bath.token); }
  function qzLogged() { return !!S.demo || (typeof HYQZ !== 'undefined' && HYQZ.hasSession()); }
  function v6On() { return window.__HY_BATH_V6__ !== false; }

  /* 未登录时不要只弹一句“请先登录”：直接进登录引导的洗浴步骤，
   * 并记住回来后要去哪，登录成功自动跳回。 */
  function requireLogin(system) {
    var u = ui();
    var sys = system === 'bathvendor' ? 'bathvendor' : 'xl';
    // 调用方可能已经记下更精确的去处（比如刚点开的具体寝室），
    // 这里只在同一系统时合并，不能被默认值覆盖。
    var keep = (u.afterLogin && u.afterLogin.system === sys) ? u.afterLogin : null;
    u.afterLogin = {
      system: sys,
      screen: (keep && keep.screen) || u.screen,
      provider: (keep && keep.provider) || u.provider,
      card: (keep && keep.card) || u.card || '',
      roomId: (keep && keep.roomId) || (u.qz && u.qz.room && u.qz.room.id) || '',
      at: Date.now()
    };
    S.onboard = S.onboard || { step: 0, busy: false };
    S.onboard.bathProvider = system === 'bathvendor' ? 'bathvendor' : 'xl';
    try { openOnboardStep('bath'); }
    catch (e) { try { openPage('onboard'); } catch (e2) {} }
    return false;
  }

  // 蓝牙页/示例服务商页上的“去登录”：带着当前所在页一起进登录引导，登录完回来。
  function bleLogin() { requireLogin('xl'); }

  function qzLoginNow() {
    var q = qzUI();
    var u = ui();
    u.afterLogin = {
      system: 'bathvendor',
      screen: 'net',
      provider: 'bathvendor',
      roomId: (q.room && q.room.id) || '',
      at: Date.now()
    };
    requireLogin('bathvendor');
  }

  function resumeAfterLogin() {
    var u = ui();
    var a = u.afterLogin;
    if (!a || Date.now() - Number(a.at || 0) > 10 * 60 * 1000) {
      u.afterLogin = null;
      render();
      return;
    }
    u.afterLogin = null;
    if (u.pendingScan) {
      var raw = u.pendingScan;
      u.pendingScan = '';
      scanText(raw);
      return;
    }
    u.provider = a.system;
    if (a.card) {
      u.screen = 'card';
      u.card = a.card;
      u.msg = '';
      render();
      return;
    }
    if (a.system === 'bathvendor' && qzLogged()) {
      var rooms = roomsFor('bathvendor');
      var room = (a.roomId && roomsFind(a.roomId)) ||
        (rooms.length === 1 ? rooms[0] : null);
      if (room) { openQzRoom(room); return; }
    }
    u.screen = 'net';
    u.netShowList = true;
    render();
  }

  /* 手机返回键：先退内部一级，不直接回首页。
   * 顺序按“最上层覆盖最下层”排：进行中的真实订单最优先，其次是弹层，
   * 再是二级页面，最后才回到洗浴首页。 */
  function back() {
    var u = ui();
    var q = qzUI();
    var b = bathBle();
    /* 帮助抽屉在最上层：只关抽屉，不动下面的卡片/登录页。 */
    if (document.getElementById('bx6HelpMask')) { bxHelpClose(); return true; }
    /* 等待层在最上层：返回键先不弹“请先结束”，让用户用层里的中止按钮。 */
    if (u.transition) return true;
    if (bxLiveKind()) { toast('正在洗浴，请先结束'); return true; }
    if (u.screen === 'card') { bxCloseCard(); return true; }
    if (u.screen === 'recList' || u.screen === 'recDetail') {
      u.screen = 'deck';
      render();
      return true;
    }
    if (u.screen === 'deck') return false;
    if (q.phase === 'using' || q.phase === 'opening' ||
        q.phase === 'stopping' || q.phase === 'settling') {
      toast('正在洗浴，请先结束');
      return true;
    }
    if (b.view === 'session') { toast('正在洗浴，请先结束'); return true; }
    if (S.bath.roomPicker && S.bath.roomPicker.open) {
      try { bathCloseRoomPicker(); } catch (e) {}
      render();
      return true;
    }
    if (b.view === 'result' || b.view === 'bills') {
      b.view = 'home';
      render();
      return true;
    }
    if (u.screen === 'recDetail') {
      u.screen = 'home';
      render();
      return true;
    }
    if (u.screen === 'recList') {
      u.screen = u.recBack === 'detail' && recordsAll().length ? 'recDetail' : 'home';
      render();
      return true;
    }
    if (u.screen === 'qrPick') { cancelQr(); return true; }
    if (q.phase && q.phase !== 'idle') {
      q.phase = 'idle';
      u.screen = 'net';
      u.netShowList = true;
      render();
      return true;
    }
    if (u.screen === 'ble' || u.screen === 'net' || u.screen === 'room') {
      u.screen = 'home';
      u.netShowList = true;
      render();
      return true;
    }
    return false;
  }

  /* ---------------- 登录卡 ---------------- */

  function renderLogin(box) {
    if (!box) return;
    box.classList.add('b3', 'b3-card-flat');
    var loginPage = document.getElementById('page-bath');
    if (loginPage) loginPage.classList.add('hs-on');
    var phone = (S.me && S.me.phone) || '';
    var xlPhone = S.bathAcc || phone;
    var u = ui();
    var payInfo = null;
    try { payInfo = payDormInfo(); } catch (eP) {}
    var sys = u.loginSys || (payInfo && payInfo.system === 'bathvendor' ? 'bathvendor' : 'xl');
    var h = '<div class="b3">' +
      topBar('', '登录', true) +
      '<div class="b3-hero"><div class="b3-hero-copy">' +
      '<span class="b3-kicker">两套账号</span>' +
      '<h1 class="b3-display sm">洗浴账号</h1>' +
      '<p class="b3-sub">两套账号互不相通。示例楼用 示例楼账号；示例楼栋热水表用 示例楼账号。</p>' +
      '</div>' + arcSvg() + '</div>' +
      '<div class="b3-ruler">' + '<i></i>'.repeat(12) + '</div>' +
      '<div class="b3-seg" role="tablist">' +
      '<button role="tab" aria-selected="' + (sys === 'xl') + '" class="' + (sys === 'xl' ? 'on' : '') +
      '" onclick="bathV3LoginSys(\'xl\')">示例楼账号</button>' +
      '<button role="tab" aria-selected="' + (sys === 'bathvendor') + '" class="' +
      (sys === 'bathvendor' ? 'on pine' : '') + '" onclick="bathV3LoginSys(\'bathvendor\')">示例楼账号</button>' +
      '</div>' +

      '<div class="b3-sys" id="b3SysXl"' + (sys === 'xl' ? '' : ' hidden') + '>' +
      '<div class="b3-sys-head"><b>示例楼账号</b><span class="b3-flag">联网洗浴 · 示例楼</span></div>' +
      '<div class="b3-field"><label>手机号</label>' +
      '<input id="b3XlPhone" inputmode="tel" autocomplete="username" value="' + esc2(xlPhone) + '" placeholder="示例楼账号手机号"></div>' +
      '<div class="b3-field"><label>密码</label>' +
      '<input id="b3XlPwd" type="password" autocomplete="current-password" placeholder="示例楼账号密码"></div>' +
      '<button class="b3-act primary" onclick="bathV3XlLogin()">登录 示例楼账号</button>' +
      '<button class="b3-act quiet" onclick="forgotStart(\'bath\')">忘记密码</button>' +
      '</div>' +

      '<div class="b3-sys" id="b3SysQz"' + (sys === 'bathvendor' ? '' : ' hidden') + '>' +
      '<div class="b3-sys-head"><b>示例楼账号</b><span class="b3-flag pine">联网洗浴 · 示例楼</span></div>' +
      '<p class="b3-note" style="margin:2px 2px 0">示例楼热水表 · 网络模式 · 不需要蓝牙</p>' +
      '<div class="b3-field"><label>手机号</label>' +
      '<input id="b3QzPhone" inputmode="tel" autocomplete="tel" value="' + esc2(phone) + '" placeholder="示例楼账号手机号"></div>' +
      '<div class="b3-field"><label>短信验证码</label><div class="b3-inline">' +
      '<input id="b3QzCode" inputmode="numeric" autocomplete="one-time-code" placeholder="6 位验证码">' +
      '<button id="b3QzSend" onclick="bathV3QzSend()">获取验证码</button></div></div>' +
      '<button class="b3-act primary pine" onclick="bathV3QzLogin()">登录 示例楼账号</button>' +
      '</div>' +

      '<p class="b3-note">只登录自己住的楼栋即可，另一步可以以后再补。账号保存在本机安全存储，不写日志。</p>' +
      '</div>';
    box.innerHTML = h;
  }

  function loginSys(system) {
    ui().loginSys = system === 'bathvendor' ? 'bathvendor' : 'xl';
    renderBathLogin();
  }

  function xlLogin() {
    var phone = ((($('b3XlPhone') || {}).value) || '').replace(/\D/g, '');
    var pwd = (($('b3XlPwd') || {}).value) || '';
    if (!/^1\d{10}$/.test(phone)) { toast('请输入 11 位手机号'); return; }
    if (!pwd) { toast('请输入 示例楼账号密码'); return; }
    S.bathAcc = phone;
    S.bathPwd = pwd;
    ui().loginSys = 'xl';
    try { persistSecrets(); } catch (e) {}
    Promise.resolve(bathLogin()).then(function () {
      try { renderBathLogin(); } catch (e) {}
    }).catch(function (e) {
      toast((e && e.message) || '登录失败');
    });
  }

  function qzSend() {
    var btn = $('b3QzSend');
    var phone = ((($('b3QzPhone') || {}).value) || '').replace(/\D/g, '');
    if (!/^1\d{10}$/.test(phone)) { toast('请输入 11 位手机号'); return; }
    if (btn) { btn.disabled = true; btn.textContent = '发送中'; }
    HYQZ.sendCode(phone).then(function () {
      toast('验证码已发送');
      var left = 60;
      if (btn) btn.textContent = left + 's';
      var t = setInterval(function () {
        left -= 1;
        if (!btn) { clearInterval(t); return; }
        if (left <= 0) { clearInterval(t); btn.disabled = false; btn.textContent = '获取验证码'; return; }
        btn.textContent = left + 's';
      }, 1000);
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = '获取验证码'; }
      toast((e && e.message) || '发送失败');
    });
  }

  function qzLogin() {
    var phone = ((($('b3QzPhone') || {}).value) || '').replace(/\D/g, '');
    var code = ((($('b3QzCode') || {}).value) || '').trim();
    if (!/^1\d{10}$/.test(phone)) { toast('请输入 11 位手机号'); return; }
    if (!/^\d{4,8}$/.test(code)) { toast('请输入短信验证码'); return; }
    HYQZ.login(phone, code).then(function () {
      toast('示例楼账号登录成功');
      ui().provider = 'bathvendor';
      ui().loginSys = 'bathvendor';
      try { renderBathLogin(); } catch (e) {}
      if (ui().afterLogin) { resumeAfterLogin(); return; }
      try { onBathOpen(); } catch (e2) {}
    }).catch(function (e) {
      toast((e && e.message) || '登录失败');
    });
  }

  /* ---------------- 页面外壳 ---------------- */

  function topBar(back, kicker, help) {
    return '<div class="b3-top">' +
      (back ? '<button class="b3-back" onclick="' + back + '">‹ 返回</button>' : '<span class="b3-kicker">' + esc2(kicker) + '</span>') +
      '<span class="b3-spacer"></span>' +
      (help ? '<button class="b3-help" onclick="bathV3Help()">?</button>' : '') +
      '</div>';
  }

  function arcSvg(kind) {
    var pine = kind === 'pine';
    return '<svg class="b3-arc' + (pine ? ' pine' : '') + '" viewBox="0 0 100 100" aria-hidden="true">' +
      '<circle class="tick" cx="50" cy="50" r="45" fill="none" stroke="currentColor" stroke-width="1"/>' +
      '<path d="M10 63 A44 44 0 0 1 90 37" fill="none" stroke="currentColor" stroke-width="1.2" opacity=".5"/>' +
      '<path class="needle" d="M50 50 L82 30" stroke-width="1.6" stroke-linecap="round"/>' +
      '<circle cx="50" cy="50" r="2.2" fill="currentColor"/>' +
      '<circle cx="82" cy="30" r="2.6" fill="' + (pine ? 'var(--b3-pine)' : 'var(--b3-amber)') + '"/>' +
      '</svg>';
  }

  function mistArt() {
    return '<svg class="hx-mist" viewBox="0 0 150 96" fill="none" aria-hidden="true">' +
      '<path d="M8 64c22-26 36 10 58-10s32 8 54-18" stroke="currentColor" stroke-width="1.3" opacity=".55"/>' +
      '<path d="M2 78c26-16 40 9 62-7s36 7 56-13" stroke="currentColor" stroke-width="1" opacity=".36"/>' +
      '<path d="M24 44c10-12 20-2 28-12s16 2 24-8" stroke="currentColor" stroke-width="1" opacity=".24"/>' +
      '</svg>';
  }

  function showerArt() {
    return '<svg class="hx-art" viewBox="0 0 132 150" fill="none" aria-hidden="true">' +
      '<path d="M110 6v15c0 8-6 14-14 14h-6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" opacity=".5"/>' +
      '<path d="M90 35c-9 0-16 7-16 16v6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" opacity=".5"/>' +
      '<path d="M58 57h48c8 0 12 7 9 14l-3 8c-17-6-43-6-60 0l-3-8c-3-7 1-14 9-14Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" opacity=".62"/>' +
      '<path d="M57 72c17-5 41-5 58 0" stroke="currentColor" stroke-width="1" stroke-linecap="round" opacity=".35"/>' +
      '<path d="M64 90v30" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="1 8" opacity=".6"/>' +
      '<path d="M76 88v46" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="1 9" opacity=".42"/>' +
      '<path d="M88 90v34" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="1 8" opacity=".55"/>' +
      '<path d="M100 89v26" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-dasharray="1 9" opacity=".38"/>' +
      '<path d="M22 118c17-9 27 7 43-3s28 6 45-5" stroke="currentColor" stroke-width="1" stroke-linecap="round" opacity=".22"/>' +
      '<path d="M12 132c20-8 32 5 50-3s30 5 52-4" stroke="currentColor" stroke-width="1" stroke-linecap="round" opacity=".14"/>' +
      '</svg>';
  }

  function dropGlyph() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 3.2c3.4 4.1 5.8 7.1 5.8 9.8a5.8 5.8 0 0 1-11.6 0c0-2.7 2.4-5.7 5.8-9.8Z"/>' +
      '<path d="M9.6 13.6c0 1.3 1.1 2.4 2.4 2.4"/></svg>';
  }

  function meterGlyph() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="8"/><path d="M12 12l3.2-3.2"/>' +
      '<path d="M7.2 15.2h1.6M15.2 15.2h1.6M12 6.4v1.2"/></svg>';
  }

  function btGlyph() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M7.2 7.2 16.8 16.8 12 21V3l4.8 4.2L7.2 16.8"/></svg>';
  }

  function recSystem(t) {
    return t && t.system === 'bathvendor' ? 'bathvendor' : 'xl';
  }

  function historyKey(t) {
    return recSystem(t) + '|' + recTime(t) + '|' + recDesc(t) + '|' +
      String(Number(t && t.accountDelta) || 0);
  }

  function historyLoad() {
    try {
      var s = HY.store.getItem(HISTORY_KEY);
      var a = s ? JSON.parse(s) : [];
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }

  function historySave(list) {
    try { HY.store.setItem(HISTORY_KEY, JSON.stringify((list || []).slice(0, 100))); } catch (e) {}
  }

  function qzHistoryLoad() {
    try {
      var s = HY.store.getItem(QZ_HISTORY_KEY);
      var a = s ? JSON.parse(s) : [];
      return Array.isArray(a)
        ? a.map(function (x) { return Object.assign({}, x, { system: 'bathvendor' }); })
        : [];
    } catch (e) { return []; }
  }

  function qzHistorySave(list) {
    try { HY.store.setItem(QZ_HISTORY_KEY, JSON.stringify((list || []).slice(0, 100))); } catch (e) {}
  }

  /* 一些旧版本/旧账单对象没有 accountDelta，只有 amount/money。统一换算成
   * 负数扣费，避免升级后旧账单被“金额不是负数”过滤掉。 */
  function recDelta(t) {
    if (!t) return 0;
    var n = 0;
    if (t.accountDelta != null && t.accountDelta !== '') {
      n = Number(t.accountDelta);
    } else if (t.delta != null && t.delta !== '') {
      n = Number(t.delta);
    } else if (t.amount != null && t.amount !== '') {
      n = -Math.abs(Number(t.amount));
    } else if (t.money != null && t.money !== '') {
      n = -Math.abs(Number(t.money));
    } else if (t.consumeMoney != null && t.consumeMoney !== '') {
      n = -Math.abs(Number(t.consumeMoney));
    }
    if (!isFinite(n)) n = 0;
    if (n > 0 && t.accountDelta == null) n = -n;
    return n;
  }

  function historyLegacyLoad() {
    var out = [];
    var keys = ['hy_bath_history', 'hy_bath_bills_v1', 'hy_bath_tx_v1'];
    keys.forEach(function (k) {
      try {
        var s = HY.store.getItem(k);
        var a = s ? JSON.parse(s) : [];
        if (Array.isArray(a)) out = out.concat(a);
      } catch (e) {}
    });
    try {
      ['history', 'bills', 'billList', 'tx'].forEach(function (k) {
        if (Array.isArray(S.bath && S.bath[k])) out = out.concat(S.bath[k]);
      });
    } catch (e) {}
    return out;
  }

  /* 示例楼历史继续写旧键，示例楼单独一份，绝不混在一起。 */
  function historyMerge() {
    var out = [], seen = {};
    var old = historyLoad().concat(historyLegacyLoad());
    /* bathWallet() 把校方账单写在 S.bath.ble.tx，旧 V3 页面读的也是这里；
     * 之前只读 S.bath.tx，真实账单一直进不来，只剩 recentOrder 兜底的一条。 */
    try {
      if (S.bath) {
        if (Array.isArray(S.bath.tx)) old = old.concat(S.bath.tx);
        /* bathWallet() 写入的是校方账单；标记来源，详情里才能如实说明。 */
        if (S.bath.ble && Array.isArray(S.bath.ble.tx)) {
          old = old.concat(S.bath.ble.tx.map(function (x) {
            return Object.assign({}, x, { source: x && x.source || 'school' });
          }));
        }
      }
    } catch (e0) {}
    function add(t) {
      var delta = recDelta(t);
      if (!t || delta >= 0) return;
      var rec = Object.assign({}, t, { system: 'xl', accountDelta: delta });
      var k = historyKey(rec);
      if (seen[k]) return;
      seen[k] = 1;
      out.push(rec);
    }
    for (var i = 0; i < old.length; i += 1) add(old[i]);
    if (!out.length) {
      var one = recentOrder();
      if (one) add(one);
    }
    if (out.length) historySave(out);
    return out;
  }

  function recSortKey(t) {
    var s = recTime(t);
    var m = /(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(s);
    if (m) {
      return Number(m[1]) * 1000000 + Number(m[2]) * 10000 +
        Number(m[3]) * 100 + Number(m[4]);
    }
    var n = Date.parse(s);
    return isFinite(n) ? n : 0;
  }

  function mergeRecords(lists) {
    var out = [], seen = {};
    (lists || []).forEach(function (list) {
      (list || []).forEach(function (t) {
        var delta = recDelta(t);
        if (!t || delta >= 0) return;
        var rec = Object.assign({}, t, { system: recSystem(t), accountDelta: delta });
        var k = historyKey(rec);
        if (seen[k]) return;
        seen[k] = 1;
        out.push(rec);
      });
    });
    out.sort(function (a, b) { return recSortKey(b) - recSortKey(a); });
    return out;
  }

  function recordsFor(system) {
    return system === 'bathvendor' ? qzHistoryLoad().slice() : historyMerge();
  }

  function recordsAll() {
    return mergeRecords([historyMerge(), qzHistoryLoad()]);
  }

  function recStamp(v) {
    if (v == null || v === '') {
      var d = new Date();
      return ('0' + (d.getMonth() + 1)).slice(-2) + '-' +
        ('0' + d.getDate()).slice(-2) + ' ' +
        ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    }
    if (typeof v === 'number') {
      var nd = new Date(v);
      if (!isNaN(nd.getTime())) return recStamp(nd);
    }
    if (v instanceof Date && !isNaN(v.getTime())) {
      return ('0' + (v.getMonth() + 1)).slice(-2) + '-' +
        ('0' + v.getDate()).slice(-2) + ' ' +
        ('0' + v.getHours()).slice(-2) + ':' + ('0' + v.getMinutes()).slice(-2);
    }
    var s = String(v).replace('T', ' ');
    var m = /^\d{4}-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(s);
    if (m) {
      return ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2) + ' ' +
        ('0' + m[3]).slice(-2) + ':' + m[4];
    }
    return s.slice(0, 11);
  }

  function qzAddHistory(q, cons) {
    if (!cons) return;
    var no = (q && q.order && q.order.orderNo) || cons.orderNo || '';
    var cents = Math.abs(Number(cons.consumeMoney) || 0);
    var room = (q && q.room) || {};
    var rec = {
      system: 'bathvendor',
      desc: '示例楼热水',
      accountDelta: -cents,
      createTime: recStamp(cons.consumeTime),
      statusMsg: '已完成',
      source: 'school',
      orderNo: no,
      roomId: room.id || '',
      roomName: room.roomName || room.title || ''
    };
    var list = qzHistoryLoad();
    var key = no || historyKey(rec);
    var found = false;
    list.forEach(function (x) { if ((x.orderNo && x.orderNo === no) || historyKey(x) === key) found = true; });
    if (!found) list.unshift(rec);
    qzHistorySave(list);
  }

  function recentList(limit) {
    return recordsAll().slice(0, limit || 3);
  }

  function recMoney(t) {
    return Math.abs(recDelta(t));
  }

  function recTime(t) {
    return String((t && (t.createTime || t.time || t.createdAt)) || '');
  }

  function recDesc(t) {
    return String((t && t.desc) || '洗浴消费');
  }

  function recStatus(t) {
    return String((t && t.statusMsg) || '已完成');
  }

  /* 账单详情里的状态要说明来源：校方接口返回的写“校方账单”，
   * 只有本机会话记录的写“待校方核对”，不假装已经由服务器核对。 */
  function recStatusFull(t) {
    var s = recStatus(t);
    var note = '';
    if (t && (t.serverVerified === true || t.verified === true)) note = '服务端已核对';
    else if (t && (t.source === 'school' || t.system === 'bathvendor' ||
        (t.orderNo && t.statusMsg))) note = '校方账单';
    else note = '本机记录，待校方核对';
    return s + '（' + note + '）';
  }

  function recRow(t, index) {
    return '<button class="hx-rec-row" onclick="bathV3RecDetail(' + index + ')">' +
      '<span class="hx-rec-date">' + esc2(recTime(t)) + '</span>' +
      '<b>' + esc2(recDesc(t)) + '</b>' +
      '<span class="hx-rec-amt">¥' + bathMoney(recMoney(t)) + '</span>' +
      '<i class="hx-rec-go">›</i></button>';
  }

  /* ---------------- 水文剖面：页壳与图形 ---------------- */

  function pageShell(cls, idx, inner, foot, next) {
    return '<section class="hs-page ' + cls + '" data-index="' + idx + '">' +
      '<div class="hs-inner">' + inner + '</div>' +
      '<footer class="hs-foot"><b>' + foot + '</b><span>' + (next || '') + '</span></footer>' +
      '</section>';
  }

  function latestRoom(system) {
    var list = roomsFor(system).slice().sort(function (a, b) {
      return (Number(b.lastUsedAt) || 0) - (Number(a.lastUsedAt) || 0);
    });
    return list[0] || null;
  }

  /* 热水充值账户余额来自缴费平台 Cookie 查询，单位是元。
   * 示例服务商 App 的 accountRealMoney 是另一套钱包，不能拿来当热水余额，
   * 否则 4.84 元会被按“分”显示成 48.44 元。 */
  function bxRecharge(kind) {
    try { return (ui().recharge || {})[kind] || null; } catch (e) { return null; }
  }

  function bxRechargeYuan(kind) {
    var r = bxRecharge(kind);
    if (!r || r.balance == null) return null;
    var n = Number(r.balance);
    return isFinite(n) ? n : null;
  }

  function bxRechargeText(kind, empty) {
    var r = bxRecharge(kind);
    if (r && r.loading) return '读取中';
    var n = bxRechargeYuan(kind);
    if (n != null) return '¥' + n.toFixed(2);
    if (r && r.error) return '未读取';
    return empty || '未读取';
  }

  function qzBalanceCents() {
    var yuan = bxRechargeYuan('qz');
    return yuan == null ? null : Math.round(yuan * 100);
  }

  function qzBalText() {
    var cents = qzBalanceCents();
    return cents == null ? '未读取' : '¥' + bathMoney(cents);
  }

  /* 我的寝室只认缴费/本机资料里填的那一间。 */
  function payDormText() {
    var text = '';
    try {
      if (typeof payDormValue === 'function') text = String(payDormValue() || '');
    } catch (e) {}
    if (!text) {
      text = String(S.payDorm || (S.profile && S.profile.dorm) ||
        (S.pay && S.pay.user && S.pay.user.dorm) || '').trim();
    }
    if (!text) {
      var d = S.me && S.me.dorm;
      if (d && d.building && d.room) {
        text = (d.area === 'west' ? '示例区' : '示例区') + String(d.building) + '栋' +
          (d.section ? String(d.section) + '座' : '') +
          (d.floor ? String(d.floor) + '层' : '') + String(d.room);
      }
    }
    return text;
  }

  function dormBuilding(v) {
    var m = /(\d{1,2})\s*栋/.exec(String(v || ''));
    return m ? String(Number(m[1])) : '';
  }
  function dormFloor(v) {
    var m = /(\d{1,2})\s*层/.exec(String(v || ''));
    return m ? String(Number(m[1])) : '';
  }
  function dormSection(v) {
    var m = /(\d{1,2})\s*座/.exec(String(v || ''));
    return m ? String(Number(m[1])) : '';
  }
  function dormRoom(v) {
    var m = /(?:^|[^\dA-Za-z])([A-Za-z]?\d{3,4})(?:\s*(?:房|室))?/.exec(String(v || ''));
    return m ? m[1].toUpperCase() : '';
  }

  function payDormInfo() {
    var text = payDormText();
    if (!text) return null;
    var m = /(\d{1,2})\s*栋\s*(?:(\d{1,2})\s*座)?\s*(?:(\d{1,2})\s*层)?\s*([A-Za-z]?\d{3,4})/.exec(text);
    if (!m) return null;
    return {
      text: text,
      building: String(Number(m[1])),
      section: m[2] ? String(Number(m[2])) : '',
      floor: m[3] ? String(Number(m[3])) : '',
      room: m[4].toUpperCase(),
      system: String(Number(m[1])) === '16' ? 'bathvendor' : 'xl'
    };
  }

  function roomMatchesDorm(r, info) {
    if (!r || !info) return false;
    var hay = [r.buildingName, r.floorName, r.roomName, r.title, r.sectionName].join(' ');
    var b = dormBuilding(hay);
    if (info.building && b && b !== info.building) return false;
    var f = dormFloor(hay);
    if (info.floor && f && f !== info.floor) return false;
    var s = dormSection(hay);
    if (info.section && s && s !== info.section) return false;
    var room = dormRoom(r.roomName || r.title || hay);
    return !!room && room === info.room;
  }

  function payRoomEntry() {
    var info = payDormInfo();
    if (!info) return null;
    var list = roomsFor(info.system);
    for (var i = 0; i < list.length; i += 1) {
      if (roomMatchesDorm(list[i], info)) {
        return Object.assign({}, list[i], { source: 'pay', roomNo: info.room });
      }
    }
    return {
      id: 'pay|' + info.system + '|' + info.building + '|' +
        (info.section || '') + '|' + (info.floor || '') + '|' + info.room,
      system: info.system,
      title: info.room + '房',
      buildingName: info.building + '栋',
      floorName: info.floor ? info.floor + '层' : '',
      sectionName: info.section ? info.section + '座' : '',
      roomName: info.room + '房',
      roomNo: info.room,
      source: 'pay',
      virtual: true
    };
  }

  function surfaceSvg(list) {
    var vals = list.slice(0, 8).map(recMoney).reverse();
    if (!vals.length) {
      return '<svg viewBox="0 0 308 64" fill="none" aria-hidden="true">' +
        '<path d="M4 50H304" stroke="var(--hs-line)" stroke-width="1"/>' +
        '<text x="154" y="34" text-anchor="middle" fill="var(--hs-faint)" ' +
        'font-size="11" font-family="inherit">还没有消费记录</text></svg>';
    }
    var max = 1;
    vals.forEach(function (v) { if (v > max) max = v; });
    var x0 = 4, x1 = 304, y0 = 10, y1 = 48;
    var pts = vals.map(function (v, i) {
      var x = x0 + (x1 - x0) * (vals.length === 1 ? 0.5 : i / (vals.length - 1));
      var y = y1 - (y1 - y0) * (v / max);
      return [x, y];
    });
    var line = '';
    for (var i = 0; i < pts.length; i += 1) {
      line += (i ? 'L' : 'M') + pts[i][0].toFixed(1) + ' ' + pts[i][1].toFixed(1) + ' ';
    }
    var last = pts[pts.length - 1];
    var area = line + 'L' + last[0].toFixed(1) + ' 56 L' + pts[0][0].toFixed(1) + ' 56 Z';
    return '<svg viewBox="0 0 308 64" fill="none" aria-hidden="true">' +
      '<path d="M4 50H304" stroke="var(--hs-line)" stroke-width="1"/>' +
      '<path d="' + area + '" fill="url(#hsWash)" opacity=".55"/>' +
      '<path d="' + line + '" stroke="var(--hs-blue)" stroke-width="2" stroke-linejoin="round"/>' +
      '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="3" fill="var(--hs-blue)"/>' +
      '<defs><linearGradient id="hsWash" x1="0" y1="0" x2="0" y2="1">' +
      '<stop stop-color="var(--hs-blue)" stop-opacity=".16"/>' +
      '<stop offset="1" stop-color="var(--hs-blue)" stop-opacity="0"/></linearGradient></defs></svg>';
  }

  function layerRow(t, index, max) {
    var amt = recMoney(t);
    var w = Math.max(10, Math.round(amt / (max || 1) * 100));
    return '<button class="hs-layer" style="--w:' + w + '%" onclick="bathV3RecDetail(' + index + ')">' +
      '<span class="hs-layer-date">' + esc2(recTime(t).slice(0, 11)) + '</span>' +
      '<b>' + esc2(recDesc(t)) + '</b>' +
      '<span class="hs-layer-amt">¥' + bathMoney(amt) + '</span>' +
      '<i>›</i></button>';
  }

  function renderHome() {
    var all = recordsAll();
    var u = ui();
    var list = all.slice(0, 3);
    var max = 1;
    all.slice(0, 12).forEach(function (t) { if (recMoney(t) > max) max = recMoney(t); });
    var sum = all.slice(0, 12).reduce(function (n, t) { return n + recMoney(t); }, 0);
    var bal = null;
    try { bal = bathBalanceTotal(); } catch (e) {}
    var qb = qzBalanceCents();
    var frozen = '';
    try { frozen = bathFrozenText(); } catch (e2) {}
    var room = payRoomEntry();
    var primary = room && room.system === 'bathvendor'
      ? 'bathvendor' : (bal != null ? 'xl' : (qb != null ? 'bathvendor' : (room ? room.system : 'xl')));
    var displayBal = primary === 'bathvendor' ? qb : bal;
    var parts = [];
    parts.push('示例楼 ' + (bal == null ? '未读取' : '¥' + bathMoney(bal)));
    parts.push('示例楼 ' + (qb == null ? '未读取' : '¥' + bathMoney(qb)));
    var balNote = parts.join(' · ');
    if (frozen) balNote += ' · ' + frozen;
    var dis = u.rechargeBusy ? ' disabled' : '';
    var ledger = list.length
      ? list.map(function (t) { return layerRow(t, all.indexOf(t), max); }).join('')
      : '<div class="hs-rec-empty"><b>还没有记录</b><small>完成第一次洗浴后，账单会留在这里。</small></div>';
    var inner =
      '<header class="hs-mast">' +
      '<span class="hs-kicker">示例楼 · 示例楼</span>' +
      '<h1>洗浴</h1>' +
      '<p>水已经热了，今天也辛苦了。</p>' +
      '</header>' +
      '<section class="hs-balance">' +
      '<div class="hs-balance-top"><span>账户余额</span>' +
      '<button class="hs-refresh" type="button" onclick="bathV3RefreshWallet()"' +
      (u.walletBusy ? ' disabled' : '') + '>' + (u.walletBusy ? '刷新中' : '刷新') + '</button></div>' +
      '<div class="hs-balance-row"><div>' +
      '<b class="hs-balance-value">' + (displayBal == null ? '—' : '¥' + bathMoney(displayBal)) +
      '<small>元</small></b>' +
      '<p class="hs-balance-note">' + esc2(balNote) + '</p></div>' +
      '<button class="hs-scan" onclick="bathV3ScanFab()" aria-label="扫一扫">' + qrGlyph() + '<span>扫一扫</span></button>' +
      '</div>' +
      '<div class="hs-recharge">' +
      '<button' + dis + ' onclick="bathV3Recharge(\'xl\')" aria-label="示例楼热水充值">示例楼</button>' +
      '<button class="pine"' + dis + ' onclick="bathV3Recharge(\'qz\')" aria-label="示例楼热水充值">示例楼</button>' +
      '</div></section>' +
      '<div class="hs-profile">' +
      '<div class="hs-profile-head"><span>最近消费</span><span>最近 ' +
      Math.min(all.length, 12) + ' 笔 · ¥' + bathMoney(sum) + '</span></div>' +
      surfaceSvg(all) +
      '</div>' +
      '<section class="hs-ledger"><div class="hs-sec-head"><b>最近记录</b>' +
      '<button onclick="bathV3RecList()">全部</button></div>' + ledger + '</section>';
    return pageShell('hs-page-surface', 0, inner, '01 / 04 · 概览', '上滑');
  }

  function renderRecDetail() {
    var all = recordsAll();
    var u = ui();
    var t = all[Number(u.recIndex) || 0];
    if (!t) return renderHome();
    return '<div class="b3 hs-rec-page">' +
      '<div class="b3-top"><button class="b3-back" onclick="bathV3RecBack()">‹ 返回</button>' +
      '<span class="b3-spacer"></span><span class="b3-kicker">结算记录</span></div>' +
      '<header class="hs-rec-heading"><span class="hs-kicker">这一笔</span>' +
      '<h1>这次洗浴</h1></header>' +
      '<div class="hs-receipt">' +
      '<div class="hs-receipt-status"><i></i>' + esc2(recStatus(t)) + '</div>' +
      '<div class="hs-receipt-amt">¥' + bathMoney(recMoney(t)) + '<small>元</small></div>' +
      '<div class="hs-receipt-desc">' + esc2(recDesc(t)) + '</div>' +
      '<div class="hs-receipt-rows">' +
      '<div><span>时间</span><b>' + esc2(recTime(t) || '—') + '</b></div>' +
      '<div><span>状态</span><b>' + esc2(recStatus(t)) + '</b></div>' +
      '<div><span>金额</span><b>¥' + bathMoney(recMoney(t)) + '</b></div>' +
      '</div>' +
      '<p class="hs-receipt-foot">金额以校方账单为准</p></div>' +
      '<button class="hs-btn" onclick="bathV3RecList()">查看全部记录<i>→</i></button>' +
      '<button class="hs-btn ghost" onclick="bathV3RecHome()">返回洗浴<i>←</i></button>' +
      '</div>';
  }

  function renderRecList() {
    var all = recordsAll();
    var sum = all.reduce(function (n, t) { return n + recMoney(t); }, 0);
    var max = 1;
    all.forEach(function (t) { if (recMoney(t) > max) max = recMoney(t); });
    var rows = all.length
      ? all.map(function (t, i) { return layerRow(t, i, max); }).join('')
      : '<div class="hs-rec-empty"><b>还没有记录</b>' +
        '<small>完成第一次洗浴后，账单会留在这里。</small></div>';
    return '<div class="b3 hs-rec-page">' +
      '<div class="b3-top"><button class="b3-back" onclick="bathV3RecBack()">‹ 返回</button>' +
      '<span class="b3-spacer"></span><span class="b3-kicker">共 ' + all.length + ' 笔</span></div>' +
      '<header class="hs-rec-heading"><span class="hs-kicker">全部记录</span>' +
      '<h1>洗浴账单</h1></header>' +
      (all.length ? '<div class="hs-rec-total"><span>共 ' + all.length + ' 笔</span>' +
        '<b>¥' + bathMoney(sum) + '</b></div>' : '') +
      '<div class="hs-ledger">' + rows + '</div>' +
      '<button class="hs-btn ghost" onclick="bathV3RecHome()">返回洗浴<i>←</i></button>' +
      '</div>';
  }

  function currentRoomLabel() {
    var room = null;
    try { room = bathSelectedRoom(); } catch (e) {}
    if (room && room.REDACTEDName) return room.REDACTEDName;
    var L = S.bath.location || {};
    return L.raw || (S.bath.user && S.bath.user.REDACTEDName) || '尚未选择寝室';
  }

  function roomTitle(r) {
    if (!r) return '本寝室';
    var t = String(r.roomName || r.title || '').trim();
    if (!t || /未命名/.test(t)) {
      var full = String(r.REDACTEDName || r.REDACTEDFullName || r.title || '');
      var m = /([A-Za-z]?\d{3,4})\s*(?:房|室)?\s*$/.exec(full);
      if (m) t = m[1].toUpperCase() + '房';
      if (!t) {
        var loc = '';
        try { loc = String((S.bath && S.bath.location && S.bath.location.raw) || ''); } catch (e) {}
        var m2 = /([A-Za-z]?\d{3,4})\s*(?:房|室)?\s*$/.exec(loc);
        if (m2) t = m2[1].toUpperCase() + '房';
      }
    }
    if (!t) t = [r.buildingName, r.floorName].filter(Boolean).join(' ');
    return t || '本寝室';
  }

  function roomSub(r) {
    if (!r) return '';
    var bits = [];
    if (r.system !== 'bathvendor') bits.push(r.areaName);
    bits.push(r.buildingName, r.floorName);
    bits = bits.filter(Boolean);
    if (bits.length) return bits.join(' · ');
    return r.system === 'bathvendor' ? '扫码即用' : '扫码洗浴';
  }

  function roomStateText(r) {
    if (!r) return '';
    if (r.system === 'bathvendor') {
      if (!qzLogged()) return '未登录';
      var q = qzUI();
      if (q.room && q.room.id === r.id) {
        if (q.phase === 'using' || q.phase === 'opening' || q.phase === 'starting') return '使用中';
        if (q.phase === 'stopping' || q.phase === 'settling') return '结算中';
        if (q.phase === 'done') return '已结算';
        if (q.phase === 'loading') return '查询中';
        if (q.phase === 'error') return '查询失败';
        if (q.phase === 'ready') return '可开始';
      }
      if (r.online === false || (q.room && q.room.id === r.id && q.dev && Number(q.dev.onlineStatusId) === 0)) {
        return '离线';
      }
      return '待查询';
    }
    if (!xlLogged()) return '未登录';
    var b = bathBle();
    if (b.reconnectPending && !b.ownerVerified) return '重连中';
    if (b.miniSession || b.startedAt) {
      if (b.endRequestedAt || b.handoff || b.safetyClosePending) return '结束中';
      if (b.ownerVerified === false) return '待确认';
      return '使用中';
    }
    if (b.state === 'ready') return '已连接';
    var sel = null, ctrl = null;
    try { sel = bathSelectedRoom(); } catch (e) {}
    try { ctrl = bathController(); } catch (e2) {}
    if (!sel && !(ctrl && (ctrl.address || ctrl.name))) return '需选择控制器';
    return '可开始';
  }

  function roomRowHtml(r, withRemove) {
    var sys = r.system === 'bathvendor' ? 'bathvendor' : 'xl';
    var main = '<button class="hs-roomrow" onclick="bathV3OpenRoom(\'' + esc2(r.id) + '\')">' +
      '<span><b>' + esc2(roomTitle(r)) + '</b>' +
      '<small>' + esc2(roomSub(r)) + ' · ' + esc2(roomStateText(r)) + '</small></span>' +
      '<em class="' + (sys === 'bathvendor' ? 'pine' : '') + '">开始 →</em></button>';
    if (!withRemove) return main;
    return '<div class="hs-roomwrap">' + main +
      '<button class="hs-remove" onclick="bathV3DeleteRoom(\'' + esc2(r.id) +
      '\')" aria-label="移除寝室">移除</button></div>';
  }

  function roomSysBlock(system) {
    var pine = system === 'bathvendor';
    var list = roomsFor(system);
    var logged = pine ? qzLogged() : xlLogged();
    var h = '<div class="hs-sysblock"><div class="hs-syshead">' +
      '<b>' + (pine ? '示例楼 · 热水表' : '示例楼 · 扫码浴室') + '</b>' +
      '<span>' + (logged ? '账号已登录' : '账号未登录') + ' · 只保留最近一间</span></div>';
    if (!list.length) {
      h += '<div class="hs-emptyrow"><span class="mark">—</span><div>' +
        '<b>还没有保存寝室</b><p>扫码一次就会保存；下次进来直接开始。</p></div></div>';
    } else {
      h += list.slice(0, 3).map(function (r) { return roomRowHtml(r); }).join('');
    }
    return h + '</div>';
  }

  function renderRoomPage() {
    var room = payRoomEntry();
    var info = payDormInfo();
    var qzB = qzBalanceCents();
    var xlB = null;
    try { xlB = bathBalanceTotal(); } catch (e) {}
    var roomBal = !room ? null : (room.system === 'bathvendor' ? qzB : xlB);
    var bal = roomBal != null ? '¥' + bathMoney(roomBal) : '未读取';
    var last = room ? recordsFor(room.system)[0] : null;
    var lastText = last ? recTime(last).slice(0, 11) : '—';
    var sys = room ? (room.system === 'bathvendor' ? '示例楼热水表' : '示例楼校园洗浴') : '—';
    var devText = room && room.system === 'bathvendor'
      ? (room.online === false ? '离线' : (room.virtual ? '未绑定' :
        '热水表 ' + tail(room.snCode || '', 6)))
      : (room ? '寝室控制器' : '—');
    var state = !room ? '未填写' : (room.virtual ? '未绑定设备' : roomStateText(room));
    var stateOn = state === '可开始' || state === '已连接' || state === '使用中';
    var disabled = !room || !!room.virtual;
    var msg = !info
      ? '先在账号 / 本机资料里填写寝室'
      : (!room ? '还没有填写寝室' :
        (room.virtual ? '还没有绑定设备，请回概览页扫码绑定' :
          (!room.system || room.system === 'bathvendor' ? (qzLogged() ? '' : '先登录示例楼账号；右滑会带你去登录')
            : (xlLogged() ? '' : '先登录示例楼账号；右滑会带你去登录'))));
    if (!msg && room && !room.virtual) {
      var stForMsg = roomStateText(room);
      if (stForMsg === '查询失败') msg = '设备查询失败，右滑可以重试';
      else if (stForMsg === '离线') msg = '设备当前离线，稍后再试';
      else if (stForMsg === '需选择控制器') msg = '先在概览页选择这台寝室控制器';
    }
    var slide =
      '<div class="hs-slide' + (disabled ? ' is-disabled' : '') + '" id="hsRoomSlide" data-disabled="' +
      (disabled ? 1 : 0) + '" data-msg="' + esc2(msg) + '">' +
      '<div class="hs-slide-head"><span>右滑开始洗浴</span><span>→</span></div>' +
      '<div class="hs-slide-track" id="hsRoomSlideTrack" role="slider" tabindex="0" ' +
      'aria-label="向右滑动开始洗浴" aria-valuemin="0" aria-valuemax="100" ' +
      'aria-valuenow="0" aria-valuetext="0%" aria-disabled="' + (disabled ? 'true' : 'false') + '">' +
      '<span class="hs-slide-hint">向右滑动</span>' +
      '<span class="hs-slide-fill"></span><span class="hs-slide-knob">→</span></div>' +
      (msg ? '<div class="hs-slide-reason">' + esc2(msg) + '</div>' : '') + '</div>';
    var change = room && !room.virtual
      ? '<button class="hs-linkrow" onclick="openPage(\'me-account\')">' +
        '<span>修改缴费寝室</span><i>→</i></button>'
      : '<button class="hs-linkrow" onclick="bathV3PagerTo(0)">' +
        '<span>回概览页扫码绑定设备</span><i>→</i></button>';
    var body;
    if (!room) {
      body = '<div class="hs-emptyrow"><span class="mark">—</span><div>' +
        '<b>还没有填写寝室</b><p>洗浴按缴费 / 本机资料填写的寝室使用。</p></div></div>' +
        '<button class="hs-btn" onclick="openPage(\'me-account\')">去账号信息填写寝室<i>→</i></button>' +
        '<button class="hs-linkrow" onclick="bathV3PagerTo(0)">' +
        '<span>回概览页扫码绑定设备</span><i>→</i></button>';
    } else {
      body = '<section class="hs-room-summary">' +
        '<div class="hs-room-status"><span class="hs-dot' + (stateOn ? ' on' : '') + '"></span>' +
        '<b>当前寝室</b><span class="hs-state' + (stateOn ? ' on' : '') + '">' + esc2(state) + '</span></div>' +
        '<div class="hs-specs">' +
        '<div><span>系统</span><b>' + sys + '</b></div>' +
        '<div><span>设备</span><b>' + devText + '</b></div>' +
        '<div><span>余额</span><b>' + bal + '</b></div>' +
        '<div><span>最近</span><b>' + esc2(lastText) + '</b></div></div></section>' +
        slide +
        '<div class="hs-recent-line"><span>最近记录</span><b>' +
        (last ? esc2(recTime(last).slice(0, 11) + ' · ¥' + bathMoney(recMoney(last))) : '还没有记录') +
        '</b><button onclick="bathV3RecList()">全部</button></div>' + change;
    }
    var inner =
      '<header class="hs-room-head"><div>' +
      '<span class="hs-kicker">我的寝室</span>' +
      '<h1>' + esc2(room ? roomTitle(room) : '未填写') + '</h1>' +
      '<p>' + esc2(room ? roomSub(room) : '按缴费 / 本机资料确定') + '</p>' +
      '</div><div class="hs-room-coord">' + esc2(info ? '缴费寝室' : '未填写') + '</div></header>' +
      body;
    return pageShell('hs-page-room', 1, inner, '02 / 04 · 我的寝室', '上滑');
  }

  /* 统一显示云端订单和本地账本的核对结果；冲突时以云端/有订单的一侧为准。
     mode 由实时页阶段传入：结束中/重连中只展示状态，不展示“当前洗浴使用中”
     和会诱导重复点击的“刷新核对”。 */
  function bxVerifyLine(mode) {
    var p = null;
    try { p = (bathBle() || {}).preflight || (typeof S !== 'undefined' && S.bath ? S.bath.preflight : null); } catch (e) {}
    var ending = mode === 'ending';
    var pending = mode === 'reconnect' || mode === 'preparing';
    if (!p) {
      var label = ending ? '结束处理中' : pending ? '等待重连' : '自动核对中';
      return '<div class="bx6-verify is-' + (ending ? 'warn' : 'unknown') + '"><div><span>' +
        (ending ? '核对' : '开阀核对') + '</span><b>' + label + '</b></div>' +
        '</div>';
    }
    var cloud = p.cloud;
    var inSession = p.action === 'in_session' || !!(cloud && cloud.active);
    var cloudText = cloud ? (inSession
      ? '当前洗浴使用中' + (cloud.order_id ? ' · ' + String(cloud.order_id).slice(-6) : '')
      : cloud.exist
      ? '有未结算' + (cloud.order_id ? ' · ' + String(cloud.order_id).slice(-6) : '') +
        (cloud.label ? ' · ' + cloud.label : '')
      : '无未结算') : '未取得';
    var sv = p.server;
    var serverText = sv ? (Number(sv.open_count || 0)
      ? Number(sv.open_count) + ' 笔待核' : '一致') : '未取得';
    var tone = (p.action === 'continue' || p.action === 'in_session') ? 'ok' :
      p.action === 'settle_required' ? 'warn' : 'unknown';
    var localLive = false, liveOrder = '';
    try {
      var lb = bathBle() || {};
      localLive = !!lb.startedAt;
      var lm = lb.miniSession || {};
      liveOrder = String(lm.orderId || lm.lastOrderId || lb.lastBillOrderId || '');
    } catch (e) {}
    var note = p.msg;
    if (localLive && p.action === 'settle_required') {
      /* 蓝牙洗浴的云端订单在“使用中”阶段也会显示成未结算；
         不能据此告诉用户“云端已结束”，否则会诱导提前结束。 */
      var sameLive = !!(cloud && liveOrder &&
        String(cloud.order_id || '') === liveOrder);
      if (sameLive || !cloud || !cloud.order_id) {
        tone = 'ok';
        note = '云端已记录这笔洗浴订单，结束洗浴时会核对并结算。';
      } else {
        note = '云端还有一笔不同的未结算订单，结束本次洗浴后会一起核对。';
      }
    }
    if (ending) {
      cloudText = '结束处理中';
      serverText = '已记录结束';
      tone = 'warn';
      note = '';
    } else if (pending) {
      cloudText = '重连后核对';
      serverText = '等待连接';
      tone = 'unknown';
      note = '';
    }
    return '<div class="bx6-verify is-' + tone + '"><div><span>云端</span><b>' +
      esc2(cloudText) + '</b></div><div><span>本地账本</span><b>' + esc2(serverText) +
      '</b></div></div>' +
      (note && p.action !== 'continue' && p.action !== 'in_session'
        ? '<p class="bx6-verify-note">' + esc2(note) + '</p>' : '');
  }

  function renderBlePage() {
    var b = bathBle();
    var ctrl = null;
    try { ctrl = bathController(); } catch (e) {}
    var u = ui();
    var stateText = (typeof bathBleStateText === 'function') ? bathBleStateText() : (b.state || '待机');
    var actions = '';
    if (!xlLogged()) {
      actions = '<div class="hs-warn">示例楼账号还没有登录。登录后会回到这里。</div>' +
        '<button class="hs-btn" onclick="bathV3BleLogin()">登录 示例楼账号<i>→</i></button>';
    } else if (u.busy === 'connect') {
      actions = '<div class="hs-load"><i></i><span>正在连接寝室控制器</span></div>' +
        '<button class="hs-btn ghost" onclick="bathV3BleCancel()">取消连接<i>取消</i></button>';
    } else if (u.busy === 'start') {
      actions = '<div class="hs-load"><i></i><span>正在建立会话并开阀</span></div>';
    } else {
      actions = '<button class="hs-btn" onclick="bathV3BleStartUse()">' +
        (b.state === 'ready' ? '开阀并使用' : '连接并开阀') + '<i>→</i></button>';
    }
    if (u.msg) actions += '<div class="hs-warn">' + esc2(u.msg) + '</div>';
    var inner =
      '<header class="hs-mast hs-mast-sm">' +
      '<span class="hs-kicker">蓝牙洗浴</span>' +
      '<h1>寝室控制器</h1>' +
      '<p>本机直连，不用扫码；连接后直接开阀。</p>' +
      '</header>' +
      '<section class="hs-card hs-ble-card">' +
      '<div class="hs-status"><i class="hs-dot' + (ctrl ? ' on' : '') + '"></i>' +
      '<span>' + esc2(stateText) + '</span></div>' +
      '<div class="hs-specs">' +
      '<div><span>寝室</span><b>' + esc2(currentRoomLabel()) + '</b></div>' +
      '<div><span>控制器</span><b>' + (ctrl ? esc2(tail(ctrl.address || ctrl.name, 6)) : '未绑定') + '</b></div>' +
      '</div></section>' +
      (function () {
        var po = null, frozen = 0;
        try { po = bathPendingOrderGet(); } catch (e) {}
        try { frozen = Number(((bathBle().balance || {}).frozenAccount) || 0); } catch (e) {}
        var hasPo = !!(po && po.orderId &&
          /blocked|failed|processing|waiting|unknown/.test(String(po.state || '')));
        if (hasPo) {
          return '<section class="hs-card"><div class="hs-status"><i class="hs-dot"></i>' +
            '<span>上一笔订单未完成结算</span></div>' +
            '<p class="hs-note">订单尾号 ' + esc2(String(po.orderId).slice(-6)) +
            '，可能仍冻结预授权。先确认浴室面板已停止出水，再点下面核对关阀并释放。</p>' +
            '<button class="hs-btn" onclick="bathRetryBlockedSettle()">确认关阀并释放预授权<i>→</i></button></section>';
        }
        if (frozen > 1e-3) {
          return '<section class="hs-card"><div class="hs-status"><i class="hs-dot"></i>' +
            '<span>钱包仍有冻结余额</span></div>' +
            '<p class="hs-note">当前冻结 ¥' + esc2(frozen.toFixed(2)) +
            '，但本机暂时没有订单号。先点下面让 App 向示例洗浴找回订单；找不到时请到官方 App 查看进行中订单。</p>' +
            '<button class="hs-btn" onclick="bathRecoverFrozen()">找回订单并释放预授权<i>→</i></button></section>';
        }
        return '';
      })() +
      bxVerifyLine() +
      '<div class="hs-actions">' + actions + '</div>' +
      '<button class="hs-linkrow" onclick="bathV3BleChangeRoom()">' +
      '<span>换寝室 / 更换控制器</span><i>→</i></button>' +
      '<p class="hs-note">连接只对本次使用有效；离开页面会中断未完成的连接。</p>';
    return pageShell('hs-page-ble', 2, inner, '03 / 04 · 蓝牙洗浴', '上滑');
  }

  function branchHtml(system) {
    var pine = system === 'bathvendor';
    var list = roomsFor(system);
    var logged = pine ? qzLogged() : xlLogged();
    var h = '<div class="hs-branch" data-sys="' + system + '"' +
      (ui().provider === system ? '' : ' hidden') + '>' +
      '<div class="hs-branch-head"><b>' + (pine ? '示例楼栋' : '示例楼 / 校园洗浴') + '</b>' +
      '<span>' + (pine ? '热水表 · 无需蓝牙' : '扫码开阀 · 云端计费') + '</span></div>' +
      '<p class="hs-branch-meta">' + (logged ? '账号已登录' : '账号未登录') +
      ' · ' + list.length + ' 间寝室</p>';
    if (!list.length) {
      h += '<div class="hs-emptyrow"><span class="mark">—</span><div>' +
        '<b>还没有寝室</b><p>回概览页添加一次就会保存，下次直接开始。</p></div></div>';
    } else {
      h += list.map(function (r) { return roomRowHtml(r, true); }).join('');
    }
    h += '<button class="hs-linkrow" onclick="bathV3PagerTo(0)">' +
      '<span>扫码添加寝室</span><i>→</i></button>';
    if (!pine) {
      h += '<button class="hs-linkrow" onclick="bathV3ManualRoom()">' +
        '<span>手动选择楼栋与寝室</span><i>→</i></button>';
    } else if (!qzLogged()) {
      h += '<p class="hs-note">示例楼账号未登录；点寝室时会先带你去登录。</p>';
    }
    return h + '</div>';
  }

  function renderNetPage() {
    var p = ui().provider === 'bathvendor' ? 'bathvendor' : 'xl';
    var inner =
      '<header class="hs-mast hs-mast-sm">' +
      '<span class="hs-kicker">联网洗浴</span>' +
      '<h1>选择寝室系统</h1>' +
      '<p>示例楼扫码开阀，示例楼热水表。</p>' +
      '</header>' +
      '<div class="hs-seg" role="tablist">' +
      '<button role="tab" aria-selected="' + (p === 'xl') + '" data-sys="xl" onclick="bathV3Branch(\'xl\')" class="' +
      (p === 'xl' ? 'on' : '') + '">示例楼 · 扫码</button>' +
      '<button role="tab" aria-selected="' + (p === 'bathvendor') + '" data-sys="bathvendor" onclick="bathV3Branch(\'bathvendor\')" class="' +
      (p === 'bathvendor' ? 'on pine' : '') + '">示例楼 · 热水表</button>' +
      '</div>' +
      branchHtml('xl') + branchHtml('bathvendor') +
      '<p class="hs-note">有进行中的订单或蓝牙会话时，不能更换寝室。寝室只保存在本机。</p>';
    return pageShell('hs-page-net', 3, inner, '04 / 04 · 联网洗浴', '左侧圆点切换');
  }

  function switchBranch(p) {
    var sys = p === 'bathvendor' ? 'bathvendor' : 'xl';
    var u = ui();
    u.provider = sys;
    u.screen = 'net';
    var page = document.querySelector('.hs-page-net');
    if (!page) { render(); return; }
    var branches = page.querySelectorAll('.hs-branch');
    for (var i = 0; i < branches.length; i += 1) {
      branches[i].hidden = branches[i].getAttribute('data-sys') !== sys;
    }
    var tabs = page.querySelectorAll('.hs-seg button');
    for (var j = 0; j < tabs.length; j += 1) {
      var on = tabs[j].getAttribute('data-sys') === sys;
      tabs[j].classList.toggle('on', on);
      tabs[j].classList.toggle('pine', on && sys === 'bathvendor');
      tabs[j].setAttribute('aria-selected', on ? 'true' : 'false');
    }
  }

  function qrGlyph() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="1.7" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>' +
      '<path d="M9 9h2v2H9zM14 9h1.5v1.5H14zM9 14h1.5v1.5H9zM14 14h2v2h-2zM16.5 16.5H18V18h-1.5z"/></svg>';
  }

  function emptyArt(pine) {
    return '<svg class="pg-art' + (pine ? ' pine' : '') + '" viewBox="0 0 160 150" fill="none" ' +
      'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">' +
      '<path d="M80 14v24"/><path d="M44 50c0-9 16-16 36-16s36 7 36 16v7H44z"/>' +
      '<path d="M53 68v9M67 68v15M80 68v21M93 68v15M107 68v9" stroke-dasharray="1 7"/>' +
      '<circle cx="80" cy="28" r="3"/></svg>';
  }

  function recentOrder() {
    try {
      if (typeof bathRecentTx === 'function') {
        var t = bathRecentTx();
        if (t) return t;
      }
    } catch (e) {}
    try {
      var list = (S.bath && S.bath.tx) || [];
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && Number(list[i].accountDelta) < 0) return list[i];
      }
    } catch (e2) {}
    return null;
  }

  /* ---------------- 水文剖面纵向分页 ----------------
   * 四页：01 概览 / 02 我的寝室 / 03 蓝牙 / 04 联网。
   * 原生 scroll-snap，不做横向 transform；左侧深度尺跟着滚动走。
   */
  var pagerResizeBound = false;

  function pagerIndex() {
    var u = ui();
    if (u.screen === 'room') return 1;
    if (u.screen === 'ble') return 2;
    if (u.screen === 'net') return 3;
    return 0;
  }

  function railHtml(idx) {
    var stops = ['概览', '我的寝室', '蓝牙洗浴', '联网洗浴'].map(function (label, i) {
      return '<button class="hs-stop' + (i === idx ? ' on' : '') + '" data-index="' + i +
        '" onclick="bathV3PagerTo(' + i + ')" aria-label="' + label + '"><i></i></button>';
    }).join('');
    return '<aside class="hs-rail" aria-label="洗浴页面切换">' +
      '<span class="hs-axis"></span>' + stops + '</aside>';
  }

  function pagerHtml() {
    var idx = pagerIndex();
    return '<div class="hs" id="hxBathPager">' + railHtml(idx) +
      '<div class="hs-pager" id="hxBathTrack">' +
      renderHome() + renderRoomPage() + renderBlePage() + renderNetPage() +
      '</div></div>';
  }

  function pageOffset(sc, index) {
    var pages = sc.querySelectorAll('.hs-page');
    var p = pages[Math.max(0, Math.min(pages.length - 1, index))];
    return p ? p.offsetTop : index * sc.clientHeight;
  }

  function nearestPage(sc) {
    var pages = sc.querySelectorAll('.hs-page');
    var probe = sc.scrollTop + 1;
    for (var i = 0; i < pages.length; i += 1) {
      var top = pages[i].offsetTop;
      if (probe >= top && probe < top + pages[i].offsetHeight) return i;
    }
    var best = 0, bestD = Infinity;
    for (var j = 0; j < pages.length; j += 1) {
      var d = Math.abs(pages[j].offsetTop - sc.scrollTop);
      if (d < bestD) { bestD = d; best = j; }
    }
    return best;
  }

  function fitPager() {
    var pager = $('hxBathPager');
    if (!pager) return;
    var top = document.querySelector('.top-wrap');
    var tab = document.querySelector('.tabbar');
    var topH = top ? top.getBoundingClientRect().height : 64;
    var tabH = tab ? tab.getBoundingClientRect().height : 64;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    pager.style.height = Math.max(420, vh - topH - tabH) + 'px';
    var sc = $('hxBathTrack');
    if (sc) sc.scrollTop = pageOffset(sc, pagerIndex());
    updateRail(pagerIndex());
  }

  function updateRail(index) {
    var pager = $('hxBathPager');
    if (!pager) return;
    var rail = pager.querySelector('.hs-rail');
    var sc = $('hxBathTrack');
    if (!rail || !sc) return;
    var pages = sc.querySelectorAll('.hs-page');
    var maxOffset = Math.max(1, sc.scrollHeight - sc.clientHeight);
    var axisTop = 14, axisBottom = 24;
    var axisH = Math.max(60, rail.clientHeight - axisTop - axisBottom);
    var stops = rail.querySelectorAll('.hs-stop');
    for (var i = 0; i < stops.length; i += 1) {
      var off = pages[i] ? pages[i].offsetTop : i * sc.clientHeight;
      var frac = Math.max(0, Math.min(1, off / maxOffset));
      stops[i].style.top = (axisTop + axisH * frac) + 'px';
      stops[i].classList.toggle('on', i === index);
    }
    var f = Math.max(0, Math.min(1, sc.scrollTop / maxOffset));
    var marker = pager.querySelector('.hs-marker');
    if (marker) marker.style.top = (axisTop + axisH * f) + 'px';
    var u = ui();
    if (index === 0) u.screen = 'home';
    else if (index === 1) u.screen = 'room';
    else if (index === 2) u.screen = 'ble';
    else u.screen = 'net';
  }

  function pagerSetIndex(index) {
    var i = Math.max(0, Math.min(3, Number(index) || 0));
    var u = ui();
    u.msg = '';
    u.netShowList = true;
    u.autoStartQz = '';
    u.autoStartToken = (u.autoStartToken || 0) + 1;
    if (i === 0) u.screen = 'home';
    else if (i === 1) u.screen = 'room';
    else if (i === 2) u.screen = 'ble';
    else u.screen = 'net';
    updateRail(i);
    if (i === 1) ensureRoomBalance();
  }

  function pagerTo(index) {
    var i = Math.max(0, Math.min(3, Number(index) || 0));
    var pager = $('hxBathPager');
    var sc = $('hxBathTrack');
    if (!pager || !sc) {
      pagerSetIndex(i);
      render();
      return;
    }
    if (ui().busy && ui().screen === 'ble' && i !== 2 && interruptBle() === 'hold') return;
    pagerSetIndex(i);
    sc.scrollTo({ top: pageOffset(sc, i), behavior: 'auto' });
  }

  function bindPagerSwipe() { /* 纵向分页改用原生滚动，保留旧导出名兼容测试。 */ }

  function scanFab() {
    if (ui().screen !== 'home') {
      toast('扫一扫只在洗浴概览页；请先回到概览');
      return;
    }
    scan();
  }

  function pagerBind() {
    var pager = $('hxBathPager');
    if (!pager) return;
    var sc = $('hxBathTrack');
    if (!sc) return;
    fitPager();
    bindRoomSlide();
    ensureRoomBalance();
    if (!pager._hsScroll) {
      pager._hsScroll = true;
      // 剖面自己处理纵向滚动，不让页面下拉刷新/侧滑返回抢手势。
      ['touchstart', 'touchmove'].forEach(function (type) {
        sc.addEventListener(type, function (e) { e.stopPropagation(); }, { passive: true });
      });
      var pending = false;
      sc.addEventListener('scroll', function () {
        if (pending) return;
        pending = true;
        var run = function () {
          pending = false;
          var idx = nearestPage(sc);
          var prev = ui().screen;
          if (prev === 'ble' && idx !== 2 && ui().busy) {
            sc.scrollTop = pageOffset(sc, 2);
            toast('正在连接，请先取消或等待完成');
            return;
          }
          updateRail(idx);
          if (ui().screen !== prev) {
            ui().autoStartQz = '';
            ui().autoStartToken = (ui().autoStartToken || 0) + 1;
            if (ui().screen === 'room') ensureRoomBalance();
          }
        };
        if (window.requestAnimationFrame) window.requestAnimationFrame(run);
        else setTimeout(run, 16);
      }, { passive: true });
    }
    if (!pagerResizeBound) {
      pagerResizeBound = true;
      window.addEventListener('resize', function () {
        var p = $('hxBathPager');
        if (p) fitPager();
      });
    }
    setTimeout(fitPager, 40);
  }

  function qzTitle(q) {
    if (!q || !q.room) return '示例楼热水表';
    return q.room.title || q.room.roomName || '示例楼热水表';
  }

  function renderQz() {
    var q = qzUI();
    var h = '<div class="b3">' + topBar('bathV3QzBack()', '示例楼热水表', true) +
      '<div class="b3-hero"><div class="b3-hero-copy">' +
      '<span class="b3-kicker">热水表</span>' +
      '<h1 class="b3-display sm">' + esc2(qzTitle(q)) + '</h1>' +
      '<p class="b3-sub">示例楼栋 · 无需蓝牙</p>' +
      '</div>' + arcSvg('pine') + '</div>' +
      '<div class="b3-ruler">' + '<i></i>'.repeat(12) + '</div>';

    if (q.phase === 'login') {
      h += '<div class="b3-warn">示例楼账号还没有登录。登录后会自动回到这个寝室继续。</div>' +
        '<button class="b3-act primary pine" onclick="bathV3QzLoginNow()">登录 示例楼账号' +
        '<small>示例楼栋单独账号，不影响示例楼</small></button>' +
        '<button class="b3-act quiet" onclick="bathV3QzBack()">返回我的寝室</button>';
      return h + '</div>';
    }

    if (q.phase === 'loading') {
      return h + '<div class="b3-load"><i></i><span>正在查询设备…</span></div></div>';
    }

    if (q.phase === 'error') {
      h += '<div class="b3-warn b3-danger">' + esc2(q.msg || '设备查询失败') + '</div>' +
        '<button class="b3-act quiet" onclick="bathV3QzRefresh()">重新查询</button>' +
        '<button class="b3-act quiet" onclick="bathV3Go(\'net\')">返回我的寝室</button>';
      return h + '</div>';
    }

    var dev = q.dev || {};
    var online = dev.onlineStatusId === 1;
    var usable = dev.isUse === 1;
    h += '<div class="b3-kv"><span>位置</span><b>' + esc2(roomSub(q.room) || '示例楼栋') + '</b></div>' +
      '<div class="b3-kv"><span>状态</span><b>' + (online ? '在线' : '离线') + ' · ' + (usable ? '可用' : '不可用') + '</b></div>' +
      '<div class="b3-kv"><span>计费</span><b>' + (dev.chargeMode ? '按量计费' : '—') + '</b></div>';

    if (q.phase === 'ready') {
      h += '<button class="b3-act primary pine" onclick="bathV3QzStart()">开始使用' +
        '<small>开阀后按实际用量扣费</small></button>' +
        '<button class="b3-act quiet" onclick="bathV3QzRefresh()">刷新状态</button>';
      if (!online || !usable) {
        h += '<div class="b3-warn">设备当前不可下单。请确认水表通电，或稍后重试。</div>';
      }
      if (qzBalanceCents() != null) h += '<p class="b3-note">可用余额 ' + qzBalText() + '（热水充值账户）</p>';
      return h + '</div>';
    }

    if (q.phase === 'opening' || q.phase === 'starting') {
      return h + '<div class="b3-load"><i></i><span>已下发开阀命令，正在等待云端确认</span></div>' +
        '<p class="b3-note">请不要重复开启。若超时没有订单号，会停在“状态待核对”，只允许查询。</p></div>';
    }

    if (q.phase === 'using') {
      var ms = q.order && q.order.startedAt ? Date.now() - q.order.startedAt : 0;
      h += '<div class="b3-panel"><div class="b3-readout" id="b3Timer">' + fmtClock(ms) + '</div>' +
        '<div class="b3-read-label">本次已用时间</div></div>' +
        '<div class="b3-kv"><span>本次消费</span><b>以云端结算为准</b></div>' +
        (qzBalanceCents() != null ? '<div class="b3-kv"><span>可用余额</span><b class="strong">' + qzBalText() + '</b></div>' : '') +
        '<div class="b3-kv"><span>订单</span><b>…' + esc2(tail(q.order && q.order.orderNo, 6)) + '</b></div>' +
        '<button class="b3-act primary pine" onclick="bathV3QzStop()">结束洗浴</button>' +
        '<button class="b3-act quiet" onclick="bathV3QzRefresh()">刷新状态</button>' +
        '<p class="b3-note">离开本页不会停止出水，请在这里结束。</p>';
      return h + '</div>';
    }

    if (q.phase === 'stopping' || q.phase === 'settling') {
      return h + '<div class="b3-load"><i></i><span>' +
        (q.phase === 'stopping' ? '正在提交结束…' : '已提交结束，正在查询云端消费…') +
        '</span></div>' +
        '<p class="b3-note">结束只会提交一次；查询消费不会重复扣费。</p></div>';
    }

    if (q.phase === 'done') {
      var o = q.order || {};
      var cons = o.consume || {};
      var used = o.endedAt && o.startedAt ? o.endedAt - o.startedAt : (o.startedAt ? Date.now() - o.startedAt : 0);
      h += '<div class="b3-panel"><div class="b3-readout">' + yuan(cons.consumeMoney || 0) + '</div>' +
        '<div class="b3-read-label">本次消费（云端回传）</div></div>' +
        '<div class="b3-kv"><span>用时</span><b>' + fmtClock(used) + '</b></div>' +
        '<div class="b3-kv"><span>余额</span><b>' + qzBalText() + '</b></div>' +
        '<div class="b3-kv"><span>订单</span><b>…' + esc2(tail(o.orderNo, 6)) + '</b></div>' +
        '<button class="b3-act primary" onclick="bathV3Go(\'net\')">完成</button>' +
        '<button class="b3-act quiet" onclick="bathV3QzRefresh()">刷新结算状态</button>';
      return h + '</div>';
    }

    if (q.phase === 'unknown') {
      h += '<div class="b3-warn">' + esc2(q.msg || '状态待核对，请勿重复开启。') + '</div>' +
        '<button class="b3-act primary" onclick="bathV3QzRefresh()">查询云端状态</button>' +
        '<button class="b3-act quiet" onclick="bathV3Go(\'net\')">返回我的寝室</button>';
      return h + '</div>';
    }

    return h + '<button class="b3-act quiet" onclick="bathV3Go(\'net\')">返回我的寝室</button></div>';
  }

  /* ---------------- 渲染入口 ---------------- */

  function mustDelegate() {
    var b = bathBle();
    var n = bathNet();
    if (n && n.view && n.view !== 'home' && n.view !== 'cloudConfirm') return true;
    /* 用户主动把结束流程放到后台时，仍用 V6 总览页显示常驻提示；
       不要退回报错式的旧页面。真实关阀重试仍在后台继续。 */
    if (b.safetyClosePending && !b.endDismissed) return true;
    if (b.view === 'session' || b.view === 'result' || b.view === 'bills') return true;
    if (S.bath.roomPicker && S.bath.roomPicker.open) return true;
    return false;
  }

  /* ================= V6 四卡片入口 ================= */

  var LIVE_TIMER = null, FLOW_TIMER = null;
  var HOT_WINDOWS = [
    [400, 480, '06:40–08:00'],
    [700, 800, '11:40–13:20'],
    [1050, 1410, '17:30–23:30']
  ];

  function bxPad(n) { return (n < 10 ? '0' : '') + n; }

  function bxMinutesNow() {
    var d = new Date();
    return d.getHours() * 60 + d.getMinutes();
  }

  function bxHotTip() {
    var now = bxMinutesNow();
    var wins = HOT_WINDOWS;
    try {
      if (typeof BATH_SERVICE_WINDOWS !== 'undefined' && BATH_SERVICE_WINDOWS.length) {
        wins = BATH_SERVICE_WINDOWS;
      }
    } catch (e) {}
    for (var i = 0; i < wins.length; i += 1) {
      if (now >= wins[i][0] && now < wins[i][1]) {
        return '水已经热了，欢迎使用 · 本时段 ' + wins[i][2];
      }
    }
    for (var j = 0; j < wins.length; j += 1) {
      if (wins[j][0] > now) {
        var gap = wins[j][0] - now;
        return (gap <= 30 ? '水快热了 · ' : '水还没热 · 下一时段 ') + wins[j][2];
      }
    }
    return '水还没热 · 明天的时段 ' + wins[0][2];
  }

  function bxIcon(kind) {
    if (kind === 'overview') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19V5M4 19h16"/><path d="M7 15l3.4-4 3.2 2.4L18 8"/><circle cx="18" cy="8" r="1.4" fill="currentColor" stroke="none"/></svg>';
    }
    if (kind === 'ble') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7.5l10 9L12 21V3l5 4.5-10 9"/></svg>';
    }
    if (kind === 'xl15') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17a4 4 0 0 1-.4-8A5.2 5.2 0 0 1 16.7 8 3.6 3.6 0 0 1 17 17"/><path d="M9 20c1.2-1.7 1.2-3.3 0-5M13 20c1.2-1.7 1.2-3.3 0-5M17 20c1.2-1.7 1.2-3.3 0-5"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="3.5" width="14" height="17" rx="3"/><path d="M8 7h8M8 17h8"/><path d="M10 11.5a2 2 0 1 0 4 0 2 2 0 0 0-4 0Z"/><path d="M12 13.5V15"/></svg>';
  }

  function bxCardName(kind) {
    if (kind === 'ble') return '蓝牙洗浴';
    if (kind === 'xl15') return '示例区示例楼联网';
    if (kind === 'qz16') return '示例楼栋联网';
    return '概览';
  }

  function bxPageTitle(kind) {
    if (kind === 'ble') return '蓝牙洗浴';
    if (kind === 'xl15') return '示例区示例楼联网洗浴';
    if (kind === 'qz16') return '示例楼栋联网洗浴';
    return '概览';
  }

  function bxCardDesc(kind) {
    if (kind === 'ble') return '其他楼栋 · 校园洗浴';
    if (kind === 'xl15') return '校园洗浴 · 扫码联网';
    if (kind === 'qz16') return '校园洗浴二 · 热水表';
    return '我的账单 · 最近洗浴';
  }

  function bxCardMeta(kind) {
    if (kind === 'ble') return '本机直连';
    if (kind === 'xl15') return '联网计费';
    if (kind === 'qz16') return '联网计费';
    return '全部账单';
  }

  function bxRoomHay(r) {
    if (!r) return '';
    return [r.buildingName, r.floorName, r.roomName, r.title,
      r.REDACTEDName, r.sectionName, r.raw].filter(Boolean).join(' ');
  }

  function bxRoomBuilding(r) { return dormBuilding(bxRoomHay(r)); }

  function bxSelectedRoomSafe() {
    try { return bathSelectedRoom(); } catch (e) { return null; }
  }

  /* 换寝室后 bathSelectedRoom 已经是新寝室，缴费资料里的旧寝室只能作为
   * 没有手动选择时的兜底。所有“我的寝室/系统/设备”都必须先看这里。 */
  function bxCurrentInfo() {
    var sel = bxSelectedRoomSafe();
    var b = sel ? bxRoomBuilding(sel) : '';
    var kind = b === '16' ? 'qz16' : b === '15' ? 'xl15' : 'ble';
    if (sel && (sel.REDACTEDId || sel.title || sel.roomName)) {
      return { room: sel, kind: kind, building: b, source: 'selected' };
    }
    var info = null;
    try { info = payDormInfo(); } catch (e) {}
    if (info && info.building) {
      return {
        room: null,
        kind: info.building === '16' ? 'qz16' : info.building === '15' ? 'xl15' : 'ble',
        building: info.building,
        source: 'pay'
      };
    }
    return { room: null, kind: 'ble', building: '', source: '' };
  }

  function bxKindRoom(kind) {
    var sel = bxSelectedRoomSafe();
    var selBuilding = sel ? bxRoomBuilding(sel) : '';
    var info = null;
    try { info = payDormInfo(); } catch (e) {}
    if (kind === 'qz16') {
      var q = qzUI();
      if (q.room && q.room.snCode) return q.room;
      var qzSaved = roomsFor('bathvendor').filter(function (r) {
        return bxRoomBuilding(r) === '16';
      }).sort(function (a, b) {
        return Number(b.lastUsedAt || 0) - Number(a.lastUsedAt || 0);
      })[0];
      if (qzSaved) return qzSaved;
      if (info && info.building === '16') {
        try { return payRoomEntry(); } catch (e0) {}
      }
      return roomsFor('bathvendor').sort(function (a, b) {
        return Number(b.lastUsedAt || 0) - Number(a.lastUsedAt || 0);
      })[0] || null;
    }
    if (kind === 'xl15') {
      if (sel && selBuilding === '15') return sel;
      var n = bathNet();
      if (n && (n.view === 'cloudConfirm' || n.row)) {
        var scanned = roomsFor('xl').filter(function (r) { return r.lastRaw; })
          .sort(function (a, b) {
            return Number(b.lastUsedAt || 0) - Number(a.lastUsedAt || 0);
          })[0];
        if (scanned) return scanned;
      }
      if (info && info.building === '15') {
        try { return payRoomEntry(); } catch (e1) {}
      }
      return roomsFor('xl').filter(function (r) {
        return bxRoomBuilding(r) === '15';
      }).sort(function (a, b) {
        return Number(b.lastUsedAt || 0) - Number(a.lastUsedAt || 0);
      })[0] || null;
    }
    /* 蓝牙页只看当前选中的非示例楼栋寝室；不要再把缴费资料里的旧房号
     * 顶到前面，否则换到示例区 9 栋后页面仍然显示 示例寝室。 */
    if (sel && selBuilding !== '15' && selBuilding !== '16') return sel;
    if (info && info.building && info.building !== '15' && info.building !== '16') {
      try { return payRoomEntry(); } catch (e2) {}
    }
    return roomsFor('xl').filter(function (r) {
      var b = bxRoomBuilding(r);
      return b && b !== '15' && b !== '16';
    }).sort(function (a, b) {
      return Number(b.lastUsedAt || 0) - Number(a.lastUsedAt || 0);
    })[0] || null;
  }

  function bxWrongDorm(kind) {
    var room = bxKindRoom(kind);
    var cur = bxCurrentInfo();
    var q = qzUI();
    var n = bathNet();
    var building = '';
    if (kind === 'qz16' && q.room && q.room.snCode) {
      /* 扫码得到的 示例楼热水表就是本页当前设备，不受缴费/旧寝室影响。 */
      building = bxRoomBuilding(q.room);
    } else if (kind === 'xl15' && room && (room.lastRaw ||
        (n && (n.row || n.view === 'cloudConfirm' || n.deviceId)))) {
      building = bxRoomBuilding(room);
    } else if (kind === 'ble' && room) {
      /* 蓝牙页以实际选中的蓝牙寝室为准，不被 示例楼栋的临时选择带偏。 */
      building = bxRoomBuilding(room);
    } else if (cur.source === 'selected' && cur.room) {
      building = cur.building;
    } else if (room) {
      building = bxRoomBuilding(room);
    }
    if (kind === 'ble' && (building === '15' || building === '16')) {
      return '当前寝室在' + building + '栋，请使用' +
        (building === '15' ? '示例区示例楼联网' : '示例楼栋联网') + '洗浴。';
    }
    if (kind === 'xl15' && building && building !== '15') {
      return '当前寝室不在示例楼；示例楼页面只用于示例区示例楼联网设备。';
    }
    if (kind === 'qz16' && building && building !== '16') {
      return '当前寝室不在示例楼；示例楼页面只用于示例楼栋热水表。';
    }
    if (cur.source === 'selected' && cur.room) return '';
    if (room) return '';
    /* 还没有选中任何寝室时，才用缴费资料给用户一个方向。 */
    var info = null;
    try { info = payDormInfo(); } catch (e) {}
    if (!info || !info.building) return '';
    if (kind === 'ble' && (info.building === '15' || info.building === '16')) {
      return '你填写的寝室在' + info.building + '栋，请使用' +
        (info.building === '15' ? '示例区示例楼联网' : '示例楼栋联网') + '洗浴。';
    }
    if (kind === 'xl15' && info.building !== '15') {
      return '你填写的寝室不在示例楼；示例楼页面只用于示例区示例楼联网设备。';
    }
    if (kind === 'qz16' && info.building !== '16') {
      return '你填写的寝室不在示例楼；示例楼页面只用于示例楼栋热水表。';
    }
    return '';
  }

  function bxSystemText(kind) {
    if (kind === 'qx16' || kind === 'qz16') return '校园洗浴二 · 联网';
    if (kind === 'xl15') return '校园洗浴 · 联网';
    return '校园洗浴 · 蓝牙';
  }

  function bxDeviceText(kind, room) {
    if (kind === 'qz16') {
      if (!room) return '未绑定';
      return room.online === false ? '离线' : ('热水表 ' + tail(room.snCode || '', 6));
    }
    if (kind === 'xl15') {
      if (!room) return '未绑定';
      return room.lastRaw ? ('设备 ' + tail(room.lastRaw, 6)) : '未扫码';
    }
    var ctrl = null;
    try { ctrl = bathController(); } catch (e) {}
    if (!ctrl) return '未绑定';
    var addr = String(ctrl.address || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
    if (addr) return '…' + tail(addr, 4);
    return tail(ctrl.deviceNo || ctrl.realDeviceNo || ctrl.name || '', 6) || '已绑定';
  }

  function bxRoomBalance(kind) {
    return bxRechargeText(kind === 'qz16' ? 'qz' : 'xl');
  }

  function bxRoomRecent(kind) {
    var last = recordsFor(kind === 'qz16' ? 'bathvendor' : 'xl')[0];
    if (!last) return '暂无';
    var s = recTime(last);
    var full = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
    if (full) return full[2] + '-' + full[3];
    var short = /(\d{1,2}-\d{1,2})/.exec(s);
    return short ? short[1] : (s ? s.slice(0, 5) : '暂无');
  }

  /* 初始化状态只认本机保存的控制器记录（hy_bath_ctrl_v1）。
   * 同一寝室且控制器地址一致 → 已初始化，后续直接右滑使用；
   * 只有没有记录、寝室变了、或地址确实对不上时，才要求初始化。 */
  function bxBleInitState(room) {
    if (!room) return { ready: false, reason: 'room', ctrl: null };
    var ctrl = null;
    try { ctrl = bathController(); } catch (e) {}
    if (!ctrl || !(ctrl.address || ctrl.name)) {
      return { ready: false, reason: 'missing', ctrl: null };
    }
    var roomRes = String(room.REDACTEDId || '').trim();
    var ctrlRes = String(ctrl.REDACTEDId || '').trim();
    if (roomRes && ctrlRes && roomRes === ctrlRes) {
      return { ready: true, reason: 'REDACTED', ctrl: ctrl };
    }
    var roomAddr = bxInitMac(room.controllerAddress || '');
    var ctrlAddr = bxInitMac(ctrl.address || '');
    if (roomAddr && ctrlAddr && roomAddr !== ctrlAddr) {
      return { ready: false, reason: 'address', ctrl: ctrl };
    }
    /* 校方寝室列表没有给出 deviceId 时会标记 virtual；只要已经绑定并连上
     * 本寝室控制器，就不该再要求初始化。 */
    return { ready: true, reason: 'bound', ctrl: ctrl };
  }

  function bxNeedsInit(room) {
    return !bxBleInitState(room).ready;
  }

  /* 老版本只写了控制器地址、没同步写回寝室记录时，页面会误判“未初始化”。
   * 这里在已就绪状态下把寝室记录的控制器地址补齐，避免每次进来都要求初始化。 */
  function bxRepairInitRecord(room, st) {
    if (!room || !st || !st.ready || !st.ctrl) return;
    var addr = String(st.ctrl.address || '');
    if (!addr) return;
    var old = String(room.controllerAddress || '');
    if (old && bxInitMac(old) === bxInitMac(addr)) return;
    try {
      roomsUpsert(Object.assign({}, room, {
        system: room.system || 'xl',
        id: room.id || ('xl|' + String(room.REDACTEDId || '')),
        controllerAddress: addr,
        REDACTEDId: room.REDACTEDId || st.ctrl.REDACTEDId || '',
        virtual: false,
        lastUsedAt: Number(room.lastUsedAt || 0) || Date.now()
      }));
    } catch (e) {}
  }

  /* 重新初始化的回滚快照：只有成功才提交，取消或失败都恢复旧记录。 */
  function bxInitBackupSave() {
    var u = ui();
    if (u.initBackup) return u.initBackup;
    var ctrlRaw = '', roomRaw = '';
    try { ctrlRaw = HY.store.getItem(BATH_CTRL_KEY) || ''; } catch (e) {}
    try { roomRaw = HY.store.getItem(BATH_ROOM_KEY) || ''; } catch (e2) {}
    u.initBackup = {
      ctrlRaw: ctrlRaw,
      roomRaw: roomRaw,
      ctrl: S.bath && S.bath.controller ? Object.assign({}, S.bath.controller) : null,
      room: S.bath && S.bath.selectedRoom ? Object.assign({}, S.bath.selectedRoom) : null,
      hadOld: !!(ctrlRaw || (S.bath && S.bath.controller && S.bath.controller.address)),
      at: Date.now()
    };
    return u.initBackup;
  }

  function bxInitBackupDrop() {
    var u = ui();
    u.initBackup = null;
  }

  function bxInitBackupRestore() {
    var u = ui();
    var b = u.initBackup;
    if (!b) return false;
    u.initBackup = null;
    try {
      if (b.ctrlRaw) {
        HY.store.setItem(BATH_CTRL_KEY, b.ctrlRaw);
        S.bath.controller = JSON.parse(b.ctrlRaw);
        S.bath.savedAddr = S.bath.controller && S.bath.controller.address || '';
      } else if (b.ctrl && b.ctrl.address) {
        /* 旧记录只在内存里（例如升级后还没落盘）也要恢复，不能直接清空。 */
        S.bath.controller = b.ctrl;
        S.bath.savedAddr = b.ctrl.address;
        HY.store.setItem(BATH_CTRL_KEY, JSON.stringify(b.ctrl));
      } else {
        HY.store.removeItem(BATH_CTRL_KEY);
        S.bath.controller = null;
        S.bath.savedAddr = '';
      }
    } catch (e) {}
    try {
      if (b.roomRaw) {
        HY.store.setItem(BATH_ROOM_KEY, b.roomRaw);
        S.bath.selectedRoom = JSON.parse(b.roomRaw);
      } else if (b.room) {
        S.bath.selectedRoom = b.room;
      }
    } catch (e2) {}
    return !!b.hadOld;
  }

  function bxInitRestoreWithMsg(hadOldBefore) {
    var hadOld = bxInitBackupRestore();
    return hadOld || hadOldBefore ?
      '已取消初始化。原来的初始化记录保留，之后仍可直接右滑使用；需要重试时再点“重新初始化”。' :
      '已取消初始化，没有开阀；靠近浴室后可以重新初始化。';
  }

  function bxInitFailMsg(base, hadOldBefore) {
    var hadOld = bxInitBackupRestore();
    return base + (hadOld || hadOldBefore ? ' 原来的初始化记录已保留，不受本次失败影响。' : '');
  }

  function bxScanGlyph() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/><path d="M9 9h2v2H9zM14 9h1.5v1.5H14zM9 14h1.5v1.5H9zM14 14h2v2h-2zM16.5 16.5H18V18h-1.5z"/></svg>';
  }

  function bxScanBtn() {
    return '<button class="bx6-scan" onclick="bathV3ScanHere()" aria-label="扫一扫">' +
      bxScanGlyph() + '</button>';
  }

  function bxHelpItemsHtml() {
    return '<div class="bx6-help-list">' +
      '<div><b>水还没热 / 没有热水</b><span>供水时段 ' +
      HOT_WINDOWS.map(function (w) { return w[2]; }).join('、') +
      '。不在时段内先等等；时段内仍没热水，请确认浴室面板是否显示故障。</span></div>' +
      '<div><b>蓝牙连不上控制器</b><span>靠近浴室 2 米内，打开手机蓝牙和附近设备权限，确认官方 App 没有占用这台控制器。回到蓝牙洗浴点“初始化”重新识别。</span></div>' +
      '<div><b>示例楼扫码后没有开阀</b><span>扫码只识别设备，不会自动扣费。确认余额和最低预授权；云端没有返回订单号时不要重复扫码，先刷新状态。</span></div>' +
      '<div><b>示例楼热水表离线</b><span>确认水表通电、屏幕有显示。设备离线时不能下单，稍后再试或联系宿管。</span></div>' +
      '<div><b>结束后账单没更新</b><span>关阀不等于账单已结算。账单会在后台自动核对；超过 15 分钟仍未更新，请联系管理员，不要重复结束。</span></div>' +
      '<div><b>关阀未确认 / 水还在流</b><span>立即在浴室面板关阀，再回本页重试结束。不要离开现场。</span></div>' +
      '<div><b>中途断网或蓝牙断开</b><span>服务端会保留这次洗浴会话；恢复网络后重新进入洗浴页会自动核对，发现订单仍在会自动补关阀。不要重复开始新的洗浴。</span></div>' +
      '</div>';
  }

  function bxHelpSheet() { return ''; }

  function bxHelpOpen() {
    var old = document.getElementById('bx6HelpMask');
    if (old) return;
    var mask = document.createElement('div');
    mask.id = 'bx6HelpMask';
    mask.className = 'hy-select-mask';
    mask.innerHTML = '<div class="hy-select-sheet bx6-help-sheet" role="dialog" aria-modal="true" aria-label="洗浴常见问题">' +
      '<div class="hy-select-grab"></div>' +
      '<div class="hy-select-title">洗浴常见问题</div>' +
      '<div class="hy-select-list bx6-help-list-wrap">' +
      '<p class="bx6-help-intro">先看水温和设备状态，再决定要不要重试。不要反复开阀或重复提交结算。</p>' +
      bxHelpItemsHtml() + '</div>' +
      '<button type="button" class="btn ghost block bx6-help-ok" onclick="bathV3HelpClose()">知道了</button>' +
      '</div>';
    mask.addEventListener('click', function (e) {
      if (e.target === mask) bxHelpClose();
    });
    document.body.appendChild(mask);
    if (typeof motionAttachSheetDrag === 'function') {
      try {
        motionAttachSheetDrag(mask, mask.querySelector('.hy-select-sheet'), bxHelpClose);
      } catch (e) {}
    }
    requestAnimationFrame(function () { mask.classList.add('on'); });
  }

  function bxCloseStageIndex() {
    var es = '';
    try { es = String((bathBle() || {}).endStage || ''); } catch (e) {}
    if (/核对|结算|账单|消费|余额/.test(es)) return 2;
    if (/回执|等待控制器|确认关阀|连接控制器|关闭阀门|自动连回/.test(es)) return 1;
    return 0;
  }

  /* 连接过程里原生桥偶尔先回“订阅失败/尚未连接蓝牙设备”，随后自动重连成功。
     过渡页只展示用户能理解的阶段，不把这类瞬时底层错误直接摆到页面上。 */
  function bxTransFriendly(s) {
    var t = String(s || '');
    if (/订阅|尚未连接蓝牙|not connected/i.test(t)) {
      return '正在确认蓝牙连接，请保持手机靠近浴室';
    }
    if (/失败|错误|异常|超时/.test(t)) {
      return '连接正在自动重试，请保持手机靠近浴室';
    }
    return t;
  }

  function bxTransitionCard(u, kind, mode) {
    var kicker = mode === 'close' ? '关阀中' : (mode === 'init' ? '准备中' : '开阀中');
    var pageName = kind === 'xl15' ? '示例区示例楼洗浴' :
      kind === 'qz16' ? '示例楼栋洗浴' : '蓝牙洗浴';
    var steps = mode === 'close'
      ? ['发送关阀', '控制器回执', '核对账单']
      : mode === 'init'
        ? ['检查蓝牙', '识别控制器', '保存绑定']
        : (kind === 'xl15' || kind === 'qz16'
          ? ['连接设备', '云端开阀', '开始计费']
          : ['检查网络', '连接控制器', '确认开阀']);
    var title = String(u.transition.title || '');
    var active = 0;
    if (mode === 'close') active = bxCloseStageIndex();
    else if (mode === 'init') {
      if (/初始化|连接|识别/.test(title)) active = 1;
    } else {
      if (/连接|建立|检查蓝牙/.test(title)) active = 1;
      if (/开阀|确认|计费/.test(title)) active = 2;
    }
    var stepHtml = steps.map(function (s, i) {
      return '<span class="bx6-trans-step' + (i === active ? ' on' : '') +
        (i < active ? ' done' : '') + '">' + esc2(s) + '</span>';
    }).join('');
    return '<div class="bx6-trans-page">' +
      '<header class="bx6-trans-top">' +
      '<span class="bx6-trans-page-name">' + esc2(pageName) + '</span>' +
      '<span class="bx6-trans-badge">' + esc2(kicker) + '</span>' +
      '</header>' +
      '<main class="bx6-trans-main">' +
      '<div class="bx6-trans-orb"><div class="bx6-valve" aria-hidden="true">' +
      '<span class="bx6-valve-body"></span><span class="bx6-valve-handle"></span>' +
      '<span class="bx6-valve-drop"></span></div></div>' +
      '<h2 class="bx6-trans-title">' + esc2(u.transition.title || '正在处理') + '</h2>' +
      '<p class="bx6-trans-sub" id="bxTransSub">' + esc2(bxTransFriendly(u.transition.sub) || '请稍候') + '</p>' +
      '<div class="bx6-trans-steps">' + stepHtml + '</div>' +
      '<div class="bx6-trans-progress"><div class="bx6-trans-bar"><i></i></div>' +
      '<span class="bx6-trans-wait" id="bxTransWait">已等待 0 秒</span></div>' +
      (u.transition.tip ? '<p class="bx6-trans-tip">' + esc2(u.transition.tip) + '</p>' : '') +
      '</main>' +
      '<footer class="bx6-trans-foot">' +
      (u.transition.cancel ? '<button type="button" class="bx6-trans-cancel" onclick="bathV3CancelTransition()">' +
        esc2(u.transition.cancelText || '取消') + '</button>' : '') +
      '<p class="bx6-trans-footnote">' +
      (mode === 'close' ? '关闭热水后会进入账单核对' :
        mode === 'init' ? '初始化不会开阀' : '开阀完成后会自动进入计时页') +
      '</p></footer></div>';
  }

  /* 过渡层放在 body 上，不随 bathBleBox 的每次 render 重建；
     否则阀门动画会被反复重置，看起来像卡住/坏了。 */
  function bxMountTransition() {
    var u = ui();
    var old = document.getElementById('bx6TransLayer');
    if (!u.transition) {
      if (old && !old._bxLeaving) {
        old._bxLeaving = true;
        old.classList.add('is-out');
        setTimeout(function () {
          if (old && old.parentNode) old.parentNode.removeChild(old);
        }, 220);
      }
      return;
    }
    if (old && old._bxLeaving) {
      if (old.parentNode) old.parentNode.removeChild(old);
      old = null;
    }
    var kind = String(u.transition.kind || '');
    var mode = kind === 'end' ? 'close' : (kind === 'init' ? 'init' : 'open');
    var sig = [
      kind,
      u.transition.title || '',
      u.transition.sub || '',
      u.transition.tip || '',
      u.transition.cancel ? '1' : '0',
      u.transition.cancelText || ''
    ].join('|');
    if (!old) {
      old = document.createElement('div');
      old.id = 'bx6TransLayer';
      document.body.appendChild(old);
      old._bxSig = '';
    }
    old.className = 'bx6-trans ' + mode;
    if (old._bxSig !== sig) {
      old.innerHTML = bxTransitionCard(u, kind, mode);
      old._bxSig = sig;
    }
  }

  function bxDeckCards() {
    var cards = ['overview', 'ble', 'xl15', 'qz16'];
    return cards.map(function (k) {
      var cls = k === 'overview' ? 'c-overview' : k === 'ble' ? 'c-ble' :
        k === 'xl15' ? 'c-x15' : 'c-qz16';
      var data = k === 'ble' ? 'ble' : k === 'xl15' ? 'xl15' : k === 'qz16' ? 'qz16' : 'overview';
      var ret = ui().returnCard === data ? ' bx6-card-return' : '';
      return '<button class="bx6-card ' + cls + ret + '" data-bx-card="' + data +
        '" onclick="bathV3OpenCard(\'' + data + '\')" aria-label="' + esc2(bxCardName(k)) + '">' +
        '<span class="bx6-card-ic">' + bxIcon(k) + '</span>' +
        '<h2>' + bxCardName(k) + '</h2>' +
        '<p>' + bxCardDesc(k) + '</p>' +
        '<span class="bx6-card-meta"><span>' + bxCardMeta(k) + '</span><em>›</em></span>' +
        '</button>';
    }).join('');
  }

  function bxDeckHtml() {
    var b = bathBle();
    var reconnecting = b && b.reconnectPending && !b.ownerVerified;
    var dismissedEnd = !!(b && b.endDismissed && b.view !== 'result' &&
      (b.endRequestedAt || b.ending || b.safetyClosePending || b.handoff ||
        b.startedAt || (b.miniSession && !b.miniSession.finished)));
    return '<div class="bx6"><div class="bx6-deck">' +
      '<header class="bx6-top"><div class="bx6-title"><h1>洗浴</h1>' +
      '<p class="bx6-hot">' + esc2(bxHotTip()) + '</p></div>' +
      '<button class="bx6-help" onclick="bathV3Help()" aria-label="洗浴帮助">?</button></header>' +
      (dismissedEnd ? '<div class="bx6-warn"><b>上一笔洗浴正在结束处理中</b><br>' +
        esc2(b.safetyClosePending
          ? '关阀指令已发出，云端核对在后台继续；控制器还没有确认关阀。如果浴室仍在出水，请立即在浴室面板关阀。'
          : '关阀指令已发出，云端核对和结算在服务器后台继续，可以先使用其他页面。') +
        '<div style="margin-top:10px"><button class="bx6-btn ghost" type="button" onclick="bathV3ShowEnding()">查看结束进度</button></div>' +
        '</div>' : '') +
      (reconnecting ? '<div class="bx6-warn"><b>重连中</b><br>' +
        esc2(b.msg || '正在核对上次洗浴的会话归属和阀门状态；确认属于当前账号前不会恢复计时。') +
        '</div>' : '') +
      '<div class="bx6-cards">' + bxDeckCards() + '</div>' +
      bxScanBtn() + bxHelpSheet() + '' +
      '</div></div>';
  }

  function bxPageHead(kind) {
    var scan = (kind === 'xl15' || kind === 'qz16')
      ? '<button class="bx6-help" onclick="bathV3ScanHere()" aria-label="扫一扫">' +
        bxScanGlyph() + '</button>' : '';
    return '<div class="bx6-pagehead">' +
      '<button class="bx6-back" onclick="bathV3CloseCard()" aria-label="返回">‹</button>' +
      '<h1 class="bx6-pagetitle">' + esc2(bxPageTitle(kind)) + '</h1>' +
      '<span class="bx6-spacer"></span>' + scan +
      '<button class="bx6-help" onclick="bathV3Help()" aria-label="洗浴帮助">?</button>' +
      '</div>';
  }

  function bxNetExclusive(kind) {
    if (kind !== 'xl15' && kind !== 'qz16') return '';
    return '<p class="bx6-note" style="margin:4px 0 0 39px"><b>专属</b> · ' +
      (kind === 'qz16' ? '校园洗浴二热水表' : '校园洗浴联网设备') + '</p>';
  }

  function bxRecRow(t, index) {
    return '<button class="bx6-rec" onclick="bathV3RecDetail(' + index + ')">' +
      '<span class="bx6-rec-main"><b>' + esc2(recDesc(t)) + '</b>' +
      '<small>' + esc2(recTime(t).slice(0, 16)) + ' · ' + esc2(recStatus(t)) + '</small></span>' +
      '<span class="bx6-rec-amt">¥' + bathMoney(recMoney(t)) + '</span>' +
      '<span class="bx6-rec-go">›</span></button>';
  }

  function bxBalanceRows() {
    function row(kind, logged, card, label, sub, rechargeKind) {
      var pine = kind === 'qz';
      var amount = bxRechargeText(kind);
      var r = bxRecharge(kind);
      var state = r && r.loading ? '读取中' :
        (bxRechargeYuan(kind) != null ? '热水账户余额' : '未读取');
      var act = '<button class="bx6-bal-act" onclick="event.stopPropagation();' +
        (logged ? 'bathV3Recharge(\'' + rechargeKind + '\')' : 'bathV3OpenCard(\'' + card + '\')') +
        '">' + (logged ? '充值' : '去登录') + '</button>';
      return '<div class="bx6-balrow ' + (pine ? 'pine' : '') + '">' +
        '<button class="bx6-bal-pick" onclick="bathV3OpenCard(\'' + card + '\')">' +
        '<span class="bx6-bal-ic"></span><span class="bx6-bal-main">' +
        '<b>' + label + '</b><small>' + sub + (logged ? '' : ' · 未登录') + '</small></span>' +
        '<span class="bx6-bal-amt"><b>' + amount + '</b><small>' + state +
        '</small></span></button>' + act + '</div>';
    }
    return row('xl', xlLogged(), 'ble', '蓝牙洗浴/示例区示例楼联网',
        '校园洗浴 · 热水充值账户共用', 'xl') +
      row('qz', qzLogged(), 'qz16', '示例楼栋联网',
        '校园洗浴二 · 示例楼栋热水账户', 'qz');
  }

  function bxOverviewHtml() {
    bxRepairBluetoothSelection();
    var all = recordsAll();
    /* 概览只放最近 20 条，并收进固定高度的框里滚动；
     * 更早的账单走“全部账单”。 */
    var list = all.slice(0, 20);
    var recent = list.length ? '<div class="bx6-recent-box"><div class="bx6-recent-list">' +
      list.map(function (t) {
        return bxRecRow(t, all.indexOf(t));
      }).join('') + '</div></div>' :
      '<div class="bx6-empty"><b>还没有洗浴记录</b><small>完成第一次洗浴后，账单会留在这里；旧账单会在读取校方账单后自动继承。</small></div>';
    var cur = bxCurrentInfo();
    var kind = cur.room ? cur.kind : '';
    var rechargeErr = '';
    ['xl', 'qz'].forEach(function (k) {
      var r = bxRecharge(k);
      if (!rechargeErr && r && r.error) rechargeErr = r.error;
    });
    return '<div class="bx6"><div class="bx6-page p-overview bx6-fixed">' +
      bxPageHead('overview') +
      '<div class="bx6-pagebody">' +
      '<section class="bx6-section"><div class="bx6-section-head"><b>我的账单</b>' +
      '<button onclick="bathV3RefreshWallet()">刷新</button></div>' + bxBalanceRows() +
      (rechargeErr ? '<p class="bx6-note">热水账户核对：' + esc2(rechargeErr) + '</p>' : '') + '</section>' +
      '<section class="bx6-section"><div class="bx6-section-head"><b>我的寝室</b>' +
      (kind ? '<button onclick="bathV3OpenCard(\'' + kind + '\')">进入 ›</button>' : '') +
      '</div>' +
      (cur.room ? '<div class="bx6-balrow"><span class="bx6-bal-ic"></span>' +
        '<span class="bx6-bal-main"><b>' + esc2(roomTitle(cur.room)) + '</b>' +
        '<small>' + esc2(roomSub(cur.room)) + ' · ' + bxSystemText(kind) +
        '</small></span></div>' :
        '<div class="bx6-empty"><b>还没有选择寝室</b><small>到洗浴页选择本寝室后，会自动出现在这里。</small></div>') +
      '</section>' +
      '<section class="bx6-section bx6-recent-section"><div class="bx6-section-head"><b>最近洗浴</b>' +
      '<button onclick="bathV3RecList()">全部账单 ›</button></div>' +
      recent + '</section>' +
      '<p class="bx6-note">余额来自校方热水充值账户（缴费平台 Cookie 核对）；账单金额以校方最终结算为准。</p>' +
      '</div>' + bxHelpSheet() + '' + '</div></div>';
  }

  function bxRoomCard(kind, room, wrong) {
    var title = room ? roomTitle(room) : '未识别寝室';
    var sub = room ? roomSub(room) : '点击下方按钮识别或绑定';
    return '<section class="bx6-room" style="--room-orb:radial-gradient(circle,' +
      (kind === 'qz16' ? 'rgba(47,107,94,.20)' : kind === 'xl15' ? 'rgba(171,87,63,.18)' : 'rgba(60,109,134,.18)') +
      ',transparent 68%);--room-dot:' +
      (kind === 'qz16' ? 'var(--bx-pine)' : kind === 'xl15' ? 'var(--bx-coral)' : 'var(--bx-blue)') + '">' +
      '<div class="bx6-room-kicker"><i></i>我的寝室</div>' +
      '<h2>' + esc2(title) + '</h2>' +
      '<p class="bx6-room-sub">' + esc2(sub) + '</p>' +
      '<span class="bx6-room-sys">' + bxSystemText(kind) + '</span>' +
      (wrong ? '<div class="bx6-warn" style="margin-bottom:0">' + esc2(wrong) + '</div>' : '') +
      '<div class="bx6-vals">' +
      '<div><span>设备</span><b>' + esc2(bxDeviceText(kind, room)) + '</b></div>' +
      '<div><span>余额</span><b>' + bxRoomBalance(kind) + '</b></div>' +
      '<div><span>最近</span><b>' + esc2(bxRoomRecent(kind)) + '</b></div>' +
      '</div></section>';
  }

  function bxSlideHtml(kind, disabled, msg) {
    var color = kind === 'qz16' ? ' pine' :
      kind === 'xl15' ? '' : kind === 'end' ? ' coral' : ' blue';
    var label = kind === 'end' ? '右滑结束洗浴' : '右滑开始洗浴';
    return '<div class="bx6-slide' + color + (disabled ? ' is-disabled' : '') +
      '" data-kind="' + kind + '" data-disabled="' + (disabled ? '1' : '0') +
      '" data-msg="' + esc2(msg || '') + '">' +
      '<div class="bx6-slide-h"><span>' + label + '</span><span>→</span></div>' +
      '<div class="bx6-slide-track" role="slider" tabindex="0" aria-label="' + label + '" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">' +
      '<span class="bx6-slide-fill"></span><span class="bx6-slide-hint">向右滑动</span>' +
      '<span class="bx6-slide-knob">→</span></div>' +
      (msg ? '<div class="bx6-slide-reason">' + esc2(msg) + '</div>' : '') + '</div>';
  }

  /* 曾经用 示例楼栋时会把全局“当前寝室”改成 示例楼栋，导致蓝牙页
   * 把 示例寝室 当成错寝室。进入蓝牙页时自动恢复最近使用的非示例楼栋寝室。 */
  function bxRepairBluetoothSelection() {
    var sel = bxSelectedRoomSafe();
    if (!sel) return;
    var b = bxRoomBuilding(sel);
    if (b !== '15' && b !== '16') return;
    var alt = roomsFor('xl').filter(function (r) {
      var rb = bxRoomBuilding(r);
      return rb && rb !== '15' && rb !== '16' &&
        (r.REDACTEDId || r.title || r.roomName);
    }).sort(function (a, c) {
      return Number(c.lastUsedAt || 0) - Number(a.lastUsedAt || 0);
    })[0];
    if (!alt) return;
    try { bathSaveSelectedRoom(alt); } catch (e) {}
  }

  function bxBleHtml() {
    bxRepairBluetoothSelection();
    var room = bxKindRoom('ble');
    var wrong = bxWrongDorm('ble');
    var u = ui();
    var b = bathBle();
    var reconnecting = !!(b.reconnectPending && !b.ownerVerified);
    var initState = bxBleInitState(room);
    var need = !initState.ready;
    if (room && initState.ready) bxRepairInitRecord(room, initState);
    var body = bxRoomCard('ble', room, wrong);
    if (reconnecting) {
      body += '<div class="bx6-warn"><b>重连中</b><br>' +
        esc2(b.msg || '正在核对上次洗浴的会话归属和阀门状态；确认属于当前账号前不会恢复计时。') +
        '</div><button type="button" class="bx6-btn ghost" onclick="bathBleEnd()">结束上一笔（会先确认阀门）</button>';
    } else if (wrong) {
      body += '<button class="bx6-btn ghost" onclick="bathV3OpenCard(\'' +
        bxCurrentInfo().kind + '\')">去对应的洗浴入口<i>→</i></button>';
    } else if (!room) {
      body += '<button class="bx6-btn" onclick="bathV3BleInit()">初始化<i>→</i></button>' +
        '<p class="bx6-note">第一次使用先绑定本寝室控制器；换寝室后也需要重新初始化。</p>';
    } else if (need) {
      body += '<button class="bx6-btn" onclick="bathV3BleInit()">初始化<i>→</i></button>' +
        '<p class="bx6-note">还没有识别到本寝室控制器。靠近浴室，打开蓝牙后点初始化。</p>' +
        '<div class="bx6-subactions">' +
        '<button type="button" onclick="bathV3BleChangeRoom()">换寝室</button></div>';
    } else {
      body += bxSlideHtml('ble', false, '');
      body += '<p class="bx6-note">开阀后才会开始计时。开始前会自动检查网络、手机蓝牙和初始化记录；连接、续租、关阀都由本机蓝牙完成。</p>';
      /* 低频操作收成一行文字按钮，放在页面底部，避免两条大色块喧宾夺主。 */
      body += '<div class="bx6-subactions">' +
        '<button type="button" onclick="bathV3BleChangeRoom()">换寝室</button>' +
        '<button type="button" onclick="bathV3BleInit()">重新初始化</button></div>';
    }
    if (u.msg) body = '<div class="bx6-warn">' + esc2(u.msg) + '</div>' + body;
    if (!reconnecting && b.msg && (b.valveState === 'foreign' || b.state === 'error')) {
      body = '<div class="bx6-warn">' + esc2(b.msg) + '</div>' + body;
    }
    return '<div class="bx6"><div class="bx6-page p-ble">' + bxPageHead('ble') +
      '<div class="bx6-pagebody">' + body + '</div>' +
      bxHelpSheet() + '' + '</div></div>';
  }

  function bxNetHtml(kind) {
    var room = bxKindRoom(kind);
    var wrong = bxWrongDorm(kind);
    /* 没有本系统的寝室时，优先提示扫码绑定，而不是提示“寝室不在示例楼”。 */
    if (!room) wrong = false;
    var body = bxRoomCard(kind, room, wrong);
    var ready = false, disabled = true, reason = '';
    if (wrong) {
      reason = '';
    } else if (!room) {
      reason = '还没有保存寝室。点右下角的“扫一扫”，扫描浴室二维码绑定设备。';
    } else if (kind === 'xl15') {
      ready = !!room.lastRaw && !room.virtual;
      disabled = !ready;
      reason = ready ? '' : '还没有绑定示例楼设备。点右下角的“扫一扫”，扫描浴室二维码绑定设备。';
    } else {
      var q = qzUI();
      var devOnline = true;
      if (q.dev && q.room && q.room.id === room.id) {
        devOnline = q.dev.onlineStatusId == null || Number(q.dev.onlineStatusId) !== 0;
      }
      var online = room.online !== false && devOnline;
      ready = !!room.snCode && !room.virtual && online;
      disabled = !ready;
      reason = !room.snCode || room.virtual ? '还没有绑定示例楼热水表。点右下角的“扫一扫”，扫描水表二维码绑定设备。' :
        (!online ? '热水表当前离线，稍后再试' : '');
    }
    if (!wrong && ready) body += bxSlideHtml(kind, false, '');
    else if (!wrong) {
      body += bxSlideHtml(kind, true, reason);
      body += '<button class="bx6-btn ' + (kind === 'qz16' ? 'pine' : '') +
        '" onclick="bathV3ScanHere()">扫一扫绑定设备<i>→</i></button>';
    }
    if (wrong) {
      body += '<button class="bx6-btn ghost" onclick="bathV3OpenCard(\'' +
        bxCurrentInfo().kind + '\')">去对应的洗浴入口<i>→</i></button>';
    }
    body += '<p class="bx6-note">联网洗浴不需要初始化蓝牙；右滑后云端才会开阀并开始计费。</p>';
    return '<div class="bx6"><div class="bx6-page p-' +
      (kind === 'xl15' ? 'x15' : kind) + '">' + bxPageHead(kind) +
      bxNetExclusive(kind) + '<div class="bx6-pagebody">' + body + '</div>' +
      bxScanBtn() + bxHelpSheet() + '' + '</div></div>';
  }

  function bxCardHtml(kind) {
    if (kind === 'overview') return bxOverviewHtml();
    if (kind === 'ble') return bxBleHtml();
    return bxNetHtml(kind);
  }

  function bxRecListHtml() {
    var all = recordsAll();
    var rows = all.length ? all.map(function (t, i) {
      return bxRecRow(t, i);
    }).join('') : '<div class="bx6-empty"><b>还没有洗浴记录</b><small>完成第一次洗浴后，账单会留在这里。</small></div>';
    return '<div class="bx6"><div class="bx6-page p-overview">' +
      '<div class="bx6-pagehead"><button class="bx6-back" onclick="bathV3CloseRec()">‹</button>' +
      '<h1 class="bx6-pagetitle">洗浴账单</h1><span class="bx6-spacer"></span></div>' +
      '<div class="bx6-pagebody"><section class="bx6-section">' + rows + '</section>' +
      '<p class="bx6-note">金额以校方最终账单为准。</p></div></div></div>';
  }

  function bxRecDetailHtml() {
    var all = recordsAll();
    var t = all[Number(ui().recIndex) || 0];
    if (!t) return bxRecListHtml();
    return '<div class="bx6"><div class="bx6-page p-overview">' +
      '<div class="bx6-pagehead"><button class="bx6-back" onclick="bathV3RecList()">‹</button>' +
      '<h1 class="bx6-pagetitle">这次洗浴</h1><span class="bx6-spacer"></span></div>' +
      '<div class="bx6-pagebody"><section class="bx6-bill-card">' +
      '<div class="bx6-bill-status"><i></i>' + esc2(recStatusFull(t)) + '</div>' +
      '<div class="bx6-bill-amt">¥' + bathMoney(recMoney(t)) + '<small>元</small></div>' +
      '<div class="bx6-bill-desc">' + esc2(recDesc(t)) + '</div>' +
      '<div class="bx6-bill-rows"><div><span>时间</span><b>' + esc2(recTime(t)) + '</b></div>' +
      '<div><span>状态</span><b>' + esc2(recStatusFull(t)) + '</b></div>' +
      '<div><span>金额</span><b>¥' + bathMoney(recMoney(t)) + '</b></div></div>' +
      '</section><p class="bx6-note">金额以校方最终账单为准。</p></div></div></div>';
  }

  function bxLiveKind() {
    var n = bathNet(), q = qzUI(), b = bathBle();
    if (n && (n.view === 'cloudLive' ||
        (n.orderId && !n.endedAt && n.view !== 'cloudResult' && n.view !== 'cloudPending'))) return 'xl15';
    if (q && (q.phase === 'using' || q.phase === 'opening' || q.phase === 'starting' ||
      q.phase === 'stopping' || q.phase === 'settling')) return 'qz16';
    /* 重连中也留在同一张“使用中”页面里显示“重连中”，
       不要退回旧的深绿实时页：既避免两套界面跳变，也避免在
       归属/阀门状态确认前展示计时和“使用中”。 */
    /* 用户已经明确“先返回，后台继续核对”：不要再把他按回结束页。
       后台的关阀重试、云端 watcher 和结算都不受影响。 */
    if (b && b.endDismissed && b.view !== 'result') return '';
    if (b && (b.startedAt ||
        (b.miniSession && !b.miniSession.finished && b.view !== 'result' &&
          (b.miniSession.orderId || b.miniSession.lastOrderId ||
           b.miniSession.openConfirmed || b.miniSession.closeReady ||
           b.miniSession.startedAt)))) return 'ble';
    return '';
  }

  /* 同一张实时页的三种真实阶段：active / ending / reconnect(preparing)。
     界面文案和可用操作必须跟着阶段走，不能出现“结束中还能右滑结束”
     或“重连中却显示计费中”。 */
  function bxLivePhase(kind) {
    kind = kind || bxLiveKind();
    if (!kind) return '';
    if (kind === 'qz16') {
      var q = qzUI();
      if (q.phase === 'stopping' || q.phase === 'settling') return 'ending';
      if (q.phase === 'opening' || q.phase === 'starting') return 'preparing';
      return 'active';
    }
    if (kind === 'xl15') {
      var n = bathNet();
      if (n && (n.ending || n.settlePending ||
          (n.settle && /waiting|submitting|timeout/.test(String(n.settle.phase || ''))))) return 'ending';
      return 'active';
    }
    var b = bathBle();
    /* 已经明确点过结束：先显示结束流程，即使蓝牙也正在重连。 */
    if (b.endRequestedAt || b.ending || b.autoClosing || b.handoff || b.safetyClosePending) return 'ending';
    if (b.reconnectPending && !b.ownerVerified) return 'reconnect';
    if (!b.startedAt && !b.openConfirmed &&
        !(b.miniSession && (b.miniSession.startedAt || b.miniSession.openConfirmed))) return 'preparing';
    return 'active';
  }

  function bxLiveStartedAt(kind) {
    var now = Date.now();
    var v = 0;
    if (kind === 'qz16') {
      var q = qzUI();
      v = Number((q.order || {}).startedAt || q.startedAt || 0);
    } else if (kind === 'xl15') {
      var n = bathNet();
      v = Number(n.startedAt || (n.detail || {}).startedAt || n.orderStartedAt || 0);
    } else {
      var b = bathBle();
      /* 重连完成前不展示计时：先把“重连中”摆出来，避免用旧快照
         冒充“正在洗浴”。确认归属和阀门后自然会重新渲染计时。 */
      if (b.reconnectPending && !b.ownerVerified) return 0;
      var ms = b.miniSession || {};
      /* 只认真实开始时间；缺失时返回 0，页面显示“—”，
         不要用当前时间兜底伪造 00:00 开始。 */
      v = Number(b.startedAt || ms.startedAt || 0);
    }
    if (!v || v <= 0 || v > now + 60000) return 0;
    return v;
  }

  function bxBalancePair(kind) {
    var bal = null, frozen = null;
    if (kind === 'qz16') {
      var qb = qzBalanceCents();
      if (qb != null) bal = qb;
    } else {
      var b = bathBle();
      var w = b.balance || {};
      if (w.trueBalance != null) bal = Number(w.trueBalance);
      else { try { bal = bathBalanceTotal(); } catch (e) {} }
      if (w.frozenAccount != null) frozen = Number(w.frozenAccount);
    }
    return {
      bal: bal == null ? '—' : '¥' + bathMoney(bal),
      frozen: frozen == null ? '—' : '¥' + bathMoney(frozen)
    };
  }

  function bxFlowSvg(vals) {
    var w = 320, h = 82, max = 15, min = 4;
    var pts = vals.map(function (v, i) {
      var x = vals.length <= 1 ? w / 2 : (w * i / (vals.length - 1));
      var y = h - (h - 12) * ((v - min) / (max - min));
      return [x, Math.max(6, Math.min(h - 4, y))];
    });
    var line = pts.map(function (p, i) {
      return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1);
    }).join(' ');
    var area = line + ' L' + w + ' ' + h + ' L0 ' + h + ' Z';
    return '<svg viewBox="0 0 320 82" preserveAspectRatio="none" aria-hidden="true">' +
      '<defs><linearGradient id="bxFlowG" x1="0" y1="0" x2="0" y2="1">' +
      '<stop stop-color="var(--bx-blue)" stop-opacity=".22"/>' +
      '<stop offset="1" stop-color="var(--bx-blue)" stop-opacity="0"/></linearGradient></defs>' +
      '<path d="M0 68H320" stroke="rgba(27,31,30,.08)" stroke-width="1"/>' +
      '<path id="bxFlowArea" d="' + area + '" fill="url(#bxFlowG)"/>' +
      '<path id="bxFlowLine" d="' + line + '" fill="none" stroke="var(--bx-blue)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<circle id="bxFlowDot" cx="' + (pts.length ? pts[pts.length - 1][0] : 0) + '" cy="' +
      (pts.length ? pts[pts.length - 1][1] : 40) + '" r="3" fill="var(--bx-blue)"/></svg>';
  }

  function bxLiveOrderTail(kind) {
    var id = '';
    if (kind === 'qz16') id = String((qzUI().order || {}).orderNo || '');
    else if (kind === 'xl15') id = String(bathNet().orderId || '');
    else {
      var b = bathBle();
      id = String((b.miniSession || {}).orderId || (b.miniSession || {}).lastOrderId || '');
    }
    return id ? '…' + tail(id, 6) : '—';
  }

  function bxLiveStateHtml(kind, phase, started, bh) {
    var u = ui();
    if (phase === 'active') return '';
    if (phase === 'ending') {
      var waitAt = Number((bh && (bh.endingAt || bh.endRequestedAt)) || 0);
      var waitText = waitAt ? '已等待 ' + Math.max(0, Math.round((Date.now() - waitAt) / 1000)) + ' 秒' : '';
      var handoff = !!(bh && bh.handoff);
      var timedOut = !!(bh && bh.endTimedOut);
      var stillEnding = !!(bh && (bh.ending || bh.autoClosing));
      /* 云端 watcher 还在核对时，即使本机关阀回执没到、甚至 endTimedOut，
         也不能先闪一个“关阀还没有确认 + 重新结束洗浴”。否则往往 1 秒后
         云端就收口进账单，用户在这 1 秒里点了按钮就是重复结束。 */
      var verifying = !!(bh && (Number(bh.cloudEndWatchUntil || 0) > Date.now() ||
        bh.cloudEndWatchBusy || bh.cloudEndWatchTimer));
      var canRetry = !!(bh && !verifying && (handoff || timedOut ||
        (!stillEnding && bh.endRequestedAt)));
      var stage = '';
      var note = '';
      if (bh) {
        if (canRetry && !stillEnding) {
          stage = handoff ? '已交给服务端核对' : '关阀还没有确认';
          note = handoff
            ? '本机关阀没有确认，已交给服务端核对。如果浴室面板还在出水，请先在面板关阀。'
            : '没有收到控制器关阀回执。请靠近浴室控制器后重试；如果水还在流，请先在浴室面板关阀。';
        } else {
          stage = verifying
            ? '正在确认关阀与云端订单'
            : (bh.endStage || '正在关闭热水');
          note = '关闭热水后会进入账单核对；不要重复右滑，也不要重复提交结算。';
        }
      } else if (kind === 'qz16') {
        stage = '正在结束并查询云端消费';
        note = '已提交结束，正在等待云端返回本次消费；不会重复扣费。';
      } else {
        stage = '正在结束并核对云端订单';
        note = '已提交结束，正在等待云端确认；账单可能落后几秒。';
      }
      var action = '';
      if (bh && canRetry) {
        action = '<button class="bx6-btn" type="button" onclick="' +
          (handoff ? 'bathEndRetry()' : 'bathV3EndNow()') + '">' +
          (handoff ? '再试一次关阀' : '重新结束洗浴') + '</button>';
      }
      /* 云端核对/结算在服务器后台做，没必要把用户锁在结束页。
         返回后关阀重试、云端 watcher 和结算都继续跑。 */
      action += '<button class="bx6-btn ghost" type="button" onclick="bathV3LeaveEnding()">先返回，后台继续核对</button>';
      return '<div class="bx6-live-state is-ending" role="status" aria-live="polite">' +
        '<div class="bx6-live-state-head"><i class="bx6-state-pulse"></i><b>' + esc2(stage) +
        '</b>' + (waitText ? '<span id="bxEndWait">' + esc2(waitText) + '</span>' : '') + '</div>' +
        '<p>' + esc2(note) + '</p>' +
        '<p class="bx6-live-note">云端核对与结算在服务器后台进行，可以先返回；本机仍会在后台确认关阀。</p>' +
        '<div class="bx6-live-state-actions">' + action + '</div></div>';
    }
    if (phase === 'reconnect') {
      var hint = (bh && bh.msg) || '正在重新连接本寝室控制器，并核对上次洗浴的会话归属和阀门状态。';
      return '<div class="bx6-live-state is-reconnect" role="status" aria-live="polite">' +
        '<div class="bx6-live-state-head"><i class="bx6-state-pulse"></i><b>正在重连控制器</b></div>' +
        '<p>' + esc2(hint) + ' 连上后会自动继续核对，不需要手动操作。</p>' +
        '</div>';
    }
    if (phase === 'preparing') {
      return '<div class="bx6-live-state is-preparing" role="status" aria-live="polite">' +
        '<div class="bx6-live-state-head"><i class="bx6-state-pulse"></i><b>正在确认开阀</b></div>' +
        '<p>控制器确认开阀后才会开始计时；请不要重复右滑。</p></div>';
    }
    return '';
  }

  function bxLiveHtml() {
    var kind = bxLiveKind() || 'ble';
    var phase = bxLivePhase(kind);
    var started = bxLiveStartedAt(kind);
    var u = ui();
    var bh = kind === 'ble' ? bathBle() : null;
    var endAt = Number((bh && bh.endRequestedAt) || 0);
    var handoff = !!(bh && bh.handoff);
    var ending = phase === 'ending';
    var pending = phase === 'reconnect' || phase === 'preparing';
    var money = bxBalancePair(kind);
    /* 结束开始后不再刷新余额数字：后台解冻/结算会让数字来回跳，
       用户看到“冻结 ¥10.00 → ¥0.00”会以为重复扣费。账单页再显示最终值。 */
    if (ending) {
      var endKey = kind + '|' + String(endAt || started || bxLiveOrderTail(kind));
      if (!u.endMoney || u.endMoney.key !== endKey) u.endMoney = { key: endKey, money: money };
      else money = u.endMoney.money;
    }
    var flow = u.flow;
    if (!flow || flow.length < 2) {
      flow = [];
      for (var i = 0; i < 22; i += 1) flow.push(9.2 + Math.sin(i / 3) * 0.8 + (i % 4 === 0 ? 0.7 : 0));
      u.flow = flow;
    }
    var title = kind === 'qz16' ? '示例楼栋联网洗浴' : kind === 'xl15' ? '示例区示例楼联网洗浴' : '蓝牙洗浴';
    var clockEnd = endAt > 0 ? Math.min(Date.now(), endAt) : Date.now();
    if (kind === 'qz16') {
      var qEnd = Number((qzUI().order || {}).endedAt || 0);
      if (ending && qEnd > 0) clockEnd = Math.min(clockEnd, qEnd);
    } else if (kind === 'xl15') {
      var nEnd = Number(bathNet().endedAt || 0);
      if (ending && nEnd > 0) clockEnd = Math.min(clockEnd, nEnd);
    }
    var badgeText = phase === 'reconnect' ? '重连中' :
      phase === 'ending' ? '结束中' : phase === 'preparing' ? '准备中' : '使用中';
    var badgeInk = (pending || ending) ? 'var(--bx-warn,#8a5a1f)' : 'var(--bx-blue)';
    var badgeBg = (pending || ending) ? 'rgba(176,122,48,.14)' : 'rgba(60,109,134,.12)';
    var timeLabel = phase === 'reconnect' ? '重连后继续计时' :
      phase === 'preparing' ? '确认开阀后开始计时' :
        ending ? '结束前用时' : '本次已用时间';
    var swap = '';
    if (u.livePhase && u.livePhase !== phase) swap = ' is-swap';
    u.livePhase = phase;
    var flowHtml = phase === 'active'
      ? '<div class="bx6-flow"><div class="bx6-flow-head"><b>出水流量</b>' +
        '<span id="bxFlowNow">— L/min</span></div>' + bxFlowSvg(flow) +
        '<p class="bx6-flow-note">流量为模拟展示（约 4–15 L/min），不代表真实流量；余额以水表和最终使用为准，不显示实时扣费。</p></div>'
      : '';
    var foot = '';
    if (phase === 'active') {
      foot = handoff
        ? '<p class="bx6-live-note">本机关阀两次没有确认，已交给服务端核对。请确认浴室面板是否已停止出水；也可以再试一次。</p>' +
          '<div class="row" style="margin-top:8px"><button class="btn" type="button" onclick="bathV3EndNow()">再试一次关阀</button></div>'
        : bxSlideHtml('end', false, '') + '<p class="bx6-live-note">结束后会先关阀，再进入账单核对。</p>';
    } else if (phase === 'ending') {
      foot = '<p class="bx6-live-note">先关阀，再核对账单；不要重复右滑或重复提交结算。</p>';
    } else if (phase === 'reconnect') {
      foot = '<p class="bx6-live-note">连上后会先核对会话归属和阀门状态，再决定继续计时还是结束。</p>';
    } else if (phase === 'preparing') {
      foot = '<p class="bx6-live-note">正在等待控制器确认，请保持手机靠近浴室。</p>';
    }
    return '<div class="bx6"><div class="bx6-live is-' + phase +
      (kind === 'qz16' ? ' p-pine' : '') + (swap ? ' is-swap' : '') + '">' +
      '<div class="bx6-pagehead"><span class="bx6-pagetitle">' + title + '</span>' +
      '<span class="bx6-badge" style="--badge-bg:' + badgeBg + ';--badge-ink:' + badgeInk + '">' + badgeText + '</span>' +
      '<span class="bx6-spacer"></span></div>' +
      '<div class="bx6-live-timebox"><div class="bx6-live-time" id="bxLiveTime">' +
      (started ? fmtClock(Math.max(0, clockEnd - started)) : '—') + '</div>' +
      '<div class="bx6-live-label">' + timeLabel + '</div></div>' +
      '<div class="bx6-live-grid">' +
      '<div><span>' + (ending ? '结束前余额' : '当前余额') + '</span><b id="bxLiveBal">' + money.bal + '</b></div>' +
      '<div><span>冻结余额</span><b id="bxLiveFrozen">' + money.frozen + '</b></div></div>' +
      bxLiveStateHtml(kind, phase, started, bh) + flowHtml +
      '<div class="bx6-live-rows">' +
      '<div><span>系统</span><b>' + esc2(kind === 'qz16' ? '校园洗浴二' : '校园洗浴') + '</b></div>' +
      '<div><span>订单</span><b>' + esc2(bxLiveOrderTail(kind)) + '</b></div>' +
      '<div><span>开始</span><b>' + (started ? new Date(started).toTimeString().slice(0, 5) : '—') + '</b></div>' +
      '</div>' + bxVerifyLine(phase) +
      '<div class="bx6-live-foot">' + foot + '</div>' +
      bxHelpSheet() + '' + '</div></div>';
  }

  function bxBillData() {
    var b = bathBle(), n = bathNet(), q = qzUI();
    if (q.phase === 'done' || q.phase === 'unknown') {
      var o = q.order || {};
      var cons = o.consume || {};
      var amount = cons.consumeMoney != null ? Number(cons.consumeMoney) : null;
      var used = o.endedAt && o.startedAt ? o.endedAt - o.startedAt :
        (o.startedAt ? Date.now() - o.startedAt : 0);
      return {
        kind: 'qz16', title: '示例楼栋联网洗浴',
        amount: amount == null ? '—' : '¥' + bathMoney(amount),
        desc: '示例楼栋联网洗浴 · 校园洗浴二热水表',
        status: q.phase === 'done' ? '已完成' : '待云端确认',
        rows: [['用时', fmtClock(used)], ['余额', qzBalText()],
          ['订单', '…' + tail(o.orderNo, 6)]],
        note: '金额以云端最终账单为准。'
      };
    }
    /* 蓝牙会话结束后通常也会走云端结算，bathNet().view 会变成 cloudResult。
       这时账单页仍然是“蓝牙洗浴”，金额/订单沿用云端这笔订单，不能因为
       结算走的是示例洗浴通道就改叫“示例区示例楼联网洗浴”。 */
    var bleSource = b.lastKind === 'ble' ||
      !!(b.miniSession && (b.miniSession.orderId || b.miniSession.lastOrderId));
    if (bleSource && (b.view === 'result' || b.lastEndAck || b.lastDuration)) {
      var cloudBill = n && (n.view === 'cloudResult' || n.view === 'cloudPending') ? n : null;
      var bleAmount = null;
      if (cloudBill) { try { bleAmount = bathNetCostText(); } catch (e) {} }
      if (!bleAmount || bleAmount === '计费中') {
        var tx2 = null;
        try { tx2 = typeof bathSessionTx === 'function' ? bathSessionTx() : null; } catch (e2) {}
        var amt2 = tx2 && Number(tx2.accountDelta) < 0 ? -Number(tx2.accountDelta) : null;
        bleAmount = amt2 != null ? '¥' + bathMoney(amt2) :
          (b.lastSettled && null != b.lastSettled.amount
            ? '¥' + bathMoney(b.lastSettled.amount) : '—');
      }
      var bleOrder = String((cloudBill && cloudBill.orderId) ||
        (b.miniSession && (b.miniSession.orderId || b.miniSession.lastOrderId)) ||
        b.lastBillOrderId || '');
      var bleDur = Number(b.lastDuration || (cloudBill && cloudBill.lastDuration) || 0);
      var bleSettleText = String(b.settleStatus || b.settlePhase || '');
      var bleSettled = /已完成|已结算|settled|无需结算|服务端已核对/i.test(bleSettleText) ||
        b.settlePhase === 'settled';
      var bleStatus = bleSettled ? '已完成' :
        (b.settleBlocked ? '待人工核对' : b.settlePayRequired ? '订单待支付' :
          b.lastEndAck ? '已关阀 · 云端核对中' :
            (b.settleStatus || b.settlePhase || '正在核对'));
      var bleRows = [['用时', bleDur ? fmtClock(bleDur) : '—'],
        ['余额', bxBalancePair('ble').bal],
        ['订单', bleOrder ? '…' + tail(bleOrder, 6) : '—']];
      if (b.lastEndAck) bleRows.push(['控制器回执', b.lastEndAck]);
      return {
        kind: 'ble', title: '蓝牙洗浴',
        amount: bleAmount,
        desc: '蓝牙洗浴 · 校园洗浴控制器',
        status: bleStatus,
        rows: bleRows,
        leave: bleSettled ? '现在可以离开本页面了' : '可以离开，账单会在后台继续核对',
        note: bleSettled
          ? '云端订单已完成结算，金额与余额以云端账单为准。'
          : b.lastEndAck
            ? '蓝牙已确认关阀；云端账单仍在后台核对，金额以校方结算为准。'
            : '还在核对关阀和云端账单；请不要重复结束。'
      };
    }
    if (n && (n.view === 'cloudResult' || n.view === 'cloudPending')) {
      var d = n.detail || {};
      var st = n.settle || {};
      return {
        kind: 'xl15', title: '示例区示例楼联网洗浴',
        amount: bathNetCostText ? bathNetCostText() : '—',
        desc: '示例区示例楼联网洗浴 · 校园洗浴',
        status: st.statusText || st.phase || (n.view === 'cloudResult' ? '已结束' : '处理中'),
        rows: [['用时', n.lastDuration ? fmtClock(n.lastDuration) : '—'],
          ['余额', bxBalancePair('xl15').bal],
          ['订单', '…' + tail(n.orderId, 6)]],
        note: '关阀后账单可能仍在后台核对，不要重复结束。'
      };
    }
    var tx = null;
    try { tx = typeof bathSessionTx === 'function' ? bathSessionTx() : null; } catch (e) {}
    var amt = tx && Number(tx.accountDelta) < 0 ? -Number(tx.accountDelta) : null;
    var settleText = String(b.settleStatus || b.settlePhase || '');
    var settled = /已完成|已结算|settled|无需结算|服务端已核对/i.test(settleText) ||
      b.settlePhase === 'settled';
    var status = settled ? '已完成' :
      (b.settleBlocked ? '待人工核对' : b.settlePayRequired ? '订单待支付' :
        b.lastEndAck ? '已关阀 · 云端核对中' : '正在核对关阀');
    var rows = [['用时', b.lastDuration ? fmtClock(b.lastDuration) : '—'],
      ['余额', bxBalancePair('ble').bal]];
    if (b.lastBillOrderId || (b.miniSession && (b.miniSession.orderId || b.miniSession.lastOrderId))) {
      rows.push(['订单', '…' + tail(b.lastBillOrderId ||
        (b.miniSession && (b.miniSession.orderId || b.miniSession.lastOrderId)), 6)]);
    }
    /* 没有控制器回执时不摆一行“结束回执 —”，避免“已完成”和空回执同屏。 */
    if (b.lastEndAck) rows.push(['控制器回执', b.lastEndAck]);
    return {
      kind: 'ble', title: '蓝牙洗浴',
      amount: amt == null ? '—' : '¥' + bathMoney(amt),
      desc: '蓝牙洗浴 · 校园洗浴控制器',
      status: status,
      rows: rows,
      leave: settled ? '现在可以离开本页面了' : '可以离开，账单会在后台继续核对',
      note: settled
        ? '云端订单已完成结算，金额与余额以云端账单为准。'
        : b.lastEndAck
          ? '蓝牙已确认关阀；云端账单仍在后台核对，金额以校方结算为准。'
          : '还在核对关阀和云端账单；请不要重复结束。'
    };
  }

  function bxBillHtml() {
    var d = bxBillData();
    var rows = d.rows.map(function (r) {
      return '<div><span>' + esc2(r[0]) + '</span><b>' + esc2(r[1]) + '</b></div>';
    }).join('');
    return '<div class="bx6"><div class="bx6-bill">' +
      '<div class="bx6-pagehead"><button class="bx6-back" onclick="bathV3BillDone()" aria-label="返回">‹</button>' +
      '<h1 class="bx6-pagetitle">本次洗浴账单</h1><span class="bx6-spacer"></span></div>' +
      '<div class="bx6-bill-card">' +
      '<div class="bx6-bill-status"><i></i>' + esc2(d.status) + '</div>' +
      '<div class="bx6-bill-amt">' + esc2(d.amount).replace(/^¥/, '') + '<small>元</small></div>' +
      '<div class="bx6-bill-desc">' + esc2(d.desc) + '</div>' +
      '<div class="bx6-bill-rows">' + rows + '</div>' +
      '<p class="bx6-leave">' + esc2(d.leave || '现在可以离开本页面了') + '</p>' +
      '<p class="bx6-note">' + esc2(d.note) + '</p></div>' +
      '<div class="bx6-bill-foot"><button class="bx6-btn" onclick="bathV3BillDone()">完成<i>→</i></button>' +
      (function () {
        var need = false;
        try { var bb = bathBle(); need = !!(bb.settleBlocked || bb.settlePhase === 'blocked'); } catch (e) {}
        return need ? '<button class="bx6-btn" onclick="bathRetryBlockedSettle()">确认关阀并释放预授权<i>→</i></button>' : '';
      })() + '</div>' +
      bxHelpSheet() + '' + '</div></div>';
  }

  /* 等待层显示当前蓝牙阶段，避免十几秒里一直只写“正在连接控制器”，
   * 让人以为页面卡住。 */
  function bxTransitionStage() {
    var u = ui();
    if (!u.transition || u.transition.kind !== 'ble') return '';
    var b = bathBle();
    if (!b) return '';
    if (b.state === 'scanning') return '正在扫描附近的浴室控制器…';
    if (b.state === 'connecting' || b.state === 'reconnecting') {
      return bxTransFriendly(b.msg) || '正在连接本寝室控制器…';
    }
    if (b.state === 'error') return bxTransFriendly(b.msg) || '连接失败，正在整理原因…';
    if (b.starting || b.state === 'working') {
      return bxTransFriendly(b.msg) || '正在建立会话并确认开阀，请保持手机靠近浴室…';
    }
    return '';
  }

  var TRANS_TICK = setInterval(function () {
    var u = ui();
    var el = $('bxTransWait');
    if (!el) return;
    if (!u.transition) return;
    if (!u.transition._at) u.transition._at = Date.now();
    var sec = Math.max(0, Math.floor((Date.now() - u.transition._at) / 1000));
    el.textContent = '已等待 ' + sec + ' 秒' + (sec >= 8 ? ' · 可以中止' : '');
    var sub = $('bxTransSub'), stage = bxTransitionStage();
    if (sub && stage && sub.textContent !== stage) sub.textContent = stage;
    /* 关阀阶段会从“发送关阀”推进到“控制器回执/核对账单”；
       过渡层不重建时，步骤高亮也要跟着真实 endStage 走。 */
    if (u.transition.kind === 'end') {
      var idx = bxCloseStageIndex(), steps = document.querySelectorAll('#bx6TransLayer .bx6-trans-step');
      for (var i = 0; i < steps.length; i++) {
        if (i === idx) steps[i].classList.add('on');
        else steps[i].classList.remove('on');
      }
    }
  }, 1000);

  function bxStopLiveTimers() {
    if (LIVE_TIMER) { clearInterval(LIVE_TIMER); LIVE_TIMER = null; }
    if (FLOW_TIMER) { clearInterval(FLOW_TIMER); FLOW_TIMER = null; }
  }

  function bxStartLiveTimers() {
    bxStopLiveTimers();
    var kind = bxLiveKind();
    if (!kind) return;
    try { bxBackgroundBalance(); } catch (e0) {}
    LIVE_TIMER = setInterval(function () {
      var el = $('bxLiveTime');
      if (!el) { bxStopLiveTimers(); return; }
      var nowKind = bxLiveKind();
      if (!nowKind) { bxStopLiveTimers(); return; }
      var nowPhase = bxLivePhase(nowKind);
      var startedNow = bxLiveStartedAt(nowKind);
      /* 重连/准备阶段不跑计时：先让用户看到“重连中”，
         归属和阀门确认后再恢复。 */
      if (!startedNow || nowPhase === 'reconnect' || nowPhase === 'preparing') {
        el.textContent = '—';
      } else {
        var nowMs = Date.now();
        if (nowPhase === 'ending' && nowKind === 'qz16') {
          var qe = Number((qzUI().order || {}).endedAt || 0);
          if (qe > 0) nowMs = Math.min(nowMs, qe);
        } else if (nowPhase === 'ending' && nowKind === 'xl15') {
          var ne = Number(bathNet().endedAt || 0);
          if (ne > 0) nowMs = Math.min(nowMs, ne);
        } else {
          var b0 = bathBle(), eAt = Number((b0 && b0.endRequestedAt) || 0);
          if (eAt > 0) nowMs = Math.min(nowMs, eAt);
        }
        el.textContent = fmtClock(Math.max(0, nowMs - startedNow));
      }
      var waitEl = $('bxEndWait');
      if (waitEl && nowPhase === 'ending') {
        var b1 = bathBle();
        var waitAt = Number((b1 && (b1.endingAt || b1.endRequestedAt)) || 0);
        if (waitAt) waitEl.textContent = '已等待 ' + Math.max(0, Math.round((Date.now() - waitAt) / 1000)) + ' 秒';
      }
    }, 1000);
    var last = 10;
    FLOW_TIMER = setInterval(function () {
      var u = ui();
      var nowKind = bxLiveKind();
      if (!nowKind || bxLivePhase(nowKind) !== 'active') return;
      var vals = u.flow && u.flow.length ? u.flow.slice() : [];
      if (vals.length > 26) vals.shift();
      var base = 9.5 + Math.sin(Date.now() / 8000) * 1.0;
      var v = base + (Math.random() - 0.5) * 2.2;
      if (Math.random() < 0.06) v = 12 + Math.random() * 2.6;
      if (Math.random() < 0.04) v = 4.4 + Math.random() * 1.5;
      v = Math.max(4.2, Math.min(14.8, v));
      vals.push(v);
      u.flow = vals;
      last = v;
      var now = $('bxFlowNow');
      if (now) now.textContent = last.toFixed(1) + ' L/min';
      var line = $('bxFlowLine'), area = $('bxFlowArea'), dot = $('bxFlowDot');
      if (line && area && dot) {
        var w = 320, h = 82;
        var pts = vals.map(function (x, i) {
          var px = vals.length <= 1 ? w / 2 : w * i / (vals.length - 1);
          var py = h - (h - 12) * ((x - 4) / 11);
          return [px, Math.max(6, Math.min(h - 4, py))];
        });
        var path = pts.map(function (p, i) {
          return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1);
        }).join(' ');
        line.setAttribute('d', path);
        area.setAttribute('d', path + ' L' + w + ' ' + h + ' L0 ' + h + ' Z');
        var lp = pts[pts.length - 1];
        dot.setAttribute('cx', lp[0]); dot.setAttribute('cy', lp[1]);
      }
    }, 1200);
  }

  function bxBindSlide() {
    var slide = document.querySelector('.bx6-slide');
    if (!slide || slide._bxBound) return;
    slide._bxBound = true;
    var track = slide.querySelector('.bx6-slide-track');
    var knob = slide.querySelector('.bx6-slide-knob');
    if (!track || !knob) return;
    var disabled = slide.getAttribute('data-disabled') === '1';
    var msg = slide.getAttribute('data-msg') || '';
    var dragging = false, active = false, sx = 0, sy = 0, p = 0;
    function setP(v) {
      p = Math.max(0, Math.min(1, v));
      var max = Math.max(0, track.clientWidth - 54);
      /* 用同一个 p 同时更新填充条和滑块；滑块直接改 left，不再依赖 transform
       * 的自身宽度百分比，避免填充条和滑块看起来分开。 */
      knob.style.transform = 'none';
      knob.style.left = (6 + p * max) + 'px';
      slide.style.setProperty('--p', p);
      track.setAttribute('aria-valuenow', String(Math.round(p * 100)));
    }
    function reset() {
      dragging = false; active = false;
      slide.classList.remove('is-drag');
      setP(0); slide.classList.remove('is-done');
    }
    function commit() {
      if (disabled) { toast(msg || '现在不能开始'); reset(); return; }
      /* 松手后不再跟随手指，让 knob/填充条用 CSS 平滑滑到终点。 */
      slide.classList.remove('is-drag');
      setP(1); slide.classList.add('is-done');
      var kind = slide.getAttribute('data-kind');
      setTimeout(function () { reset(); bxStartKind(kind); }, 180);
    }
    track.addEventListener('pointerdown', function (e) {
      if (disabled) { toast(msg || '现在不能开始'); return; }
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      dragging = true; active = false; sx = e.clientX; sy = e.clientY;
      slide.classList.add('is-drag');
      try { track.setPointerCapture(e.pointerId); } catch (err) {}
      if (e.cancelable) e.preventDefault();
    });
    track.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (!active) {
        if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
        if (Math.abs(dy) > Math.abs(dx) * 1.2) { dragging = false; reset(); return; }
        active = true;
      }
      setP(dx / Math.max(40, track.clientWidth - 54));
      if (p >= 0.86) { dragging = false; commit(); }
    });
    function up() { if (!dragging) return; if (active && p > 0.35) commit(); else reset(); }
    track.addEventListener('pointerup', up);
    track.addEventListener('pointercancel', reset);
    track.addEventListener('lostpointercapture', function () { if (dragging) up(); });
    track.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); commit();
      }
    });
    setP(0);
  }

  /* 连接超时的统一收尾：让仍在等待的连接链失效、清忙状态、断开蓝牙，
   * 并把页面恢复到可以再次操作的提示。绝不能只关掉等待层。 */
  function bxBleStartTimeout() {
    var u = ui();
    u.bleTask = Number(u.bleTask || 0) + 1;
    u.busy = '';
    var bb = bathBle();
    if (bb) bb.startCanceled = Date.now();
    try { if (typeof bathBleAbortAuto === 'function') bathBleAbortAuto(); } catch (eAbort) {}
    try { if (typeof bathV2CancelConnect === 'function') bathV2CancelConnect(); } catch (eCancel) {}
    u.msg = '连接超时：没有连上本寝室控制器。请确认浴室设备已通电、手机靠近浴室、官方 App 没有占用连接；仍然失败可以点“重新初始化”。';
    return u.msg;
  }

  function bxStartKind(kind) {
    var u = ui();
    if (u.busy || u.transition) return;
    if (kind !== 'end') u.billDismissed = false;
    if (kind === 'ble') {
      if (S.demo) {
        u.transition = { title: '演示洗浴', sub: '模拟连接本寝室控制器并开阀', cancel: false, kind: 'ble' };
        render();
        setTimeout(function () {
          u.transition = null;
          try { bathV2Start(); } catch (eD) {}
          try { render(); } catch (eR) {}
        }, 520);
        return;
      }
      if (!xlLogged()) { bxCardLogin('ble'); return; }
      var room = bxKindRoom('ble');
      if (!room) {
        u.msg = '还没有选择本寝室。先扫码或选择寝室，并完成初始化后才能开始使用。';
        render();
        toast(u.msg);
        try { bathOpenRoomPicker(); } catch (eRoom) {}
        return;
      }
      if (bxNeedsInit(room)) {
        u.msg = '还没有初始化本寝室控制器。先完成初始化，才能右滑开始使用。';
        render();
        toast('请先初始化本寝室控制器');
        setTimeout(function () {
          try { bxBleInit(); } catch (eInit) {}
        }, 60);
        return;
      }
      u.transition = {
        title: '正在检查网络和蓝牙',
        sub: '确认网络正常、手机蓝牙已打开，并且已有初始化记录',
        cancel: true, cancelText: '中止连接', kind: 'ble'
      };
      var tid = (u.transitionId = Number(u.transitionId || 0) + 1);
      render();
      bxBleUsePreflight().then(function (pre) {
        if (u.transitionId !== tid) return null;
        if (!pre || !pre.ok) {
          u.transition = null;
          u.msg = (pre && pre.msg) || '开始前检查没有通过';
          render();
          toast(u.msg);
          if (pre && pre.init) {
            setTimeout(function () {
              try { bxBleInit(); } catch (eInit) {}
            }, 80);
          }
          return null;
        }
        u.transition = {
          title: '正在连接控制器', sub: '网络和蓝牙已就绪，请靠近浴室',
          cancel: true, cancelText: '中止连接', kind: 'ble'
        };
        render();
        return Promise.resolve().then(function () {
          if (u.transitionId !== tid) return null;
          return bleStartUse();
        }).then(function () {
          if (u.transitionId !== tid) return null;
          return bxWaitFor(function () {
            return !!bxLiveKind() || (!u.busy && !!u.msg);
          }, 30000);
        }).then(function (done) {
          if (u.transitionId !== tid) return;
          u.transition = null;
          /* 超时兜底：让仍在等待的连接链失效，清掉忙状态。
           * 之前这里只关掉等待层，u.busy 还会保持“连接中”，
           * 页面看起来像卡死，右滑也没有反应。 */
          if (!done && !bxLiveKind()) bxBleStartTimeout();
          render();
        });
      }).catch(function (e) {
        if (u.transitionId !== tid) return;
        u.transition = null;
        u.msg = (e && e.message) || '连接失败';
        render();
      });
      return;
    }
    if (kind === 'xl15') {
      if (S.demo) {
        u.transition = { title: '演示联网洗浴', sub: '模拟云端开阀并开始计费', cancel: false, kind: 'xl15' };
        render();
        setTimeout(function () {
          u.transition = null;
          try { bathDemoNetStart(); } catch (eD) {}
          try { render(); } catch (eR) {}
        }, 520);
        return;
      }
      if (!xlLogged()) { bxCardLogin('xl15'); return; }
      var r = bxKindRoom('xl15');
      if (!r || !r.lastRaw) { toast('先扫一扫绑定示例楼设备'); scan(); return; }
      u.transition = {
        title: '正在连接示例楼设备', sub: '云端开阀后会开始计费',
        cancel: true, cancelText: '中止等待', kind: 'xl15'
      };
      var tid15 = (u.transitionId = Number(u.transitionId || 0) + 1);
      render();
      bxNetStart15(r).then(function () {
        if (u.transitionId !== tid15) return;
        u.transition = null;
        render();
      }).catch(function (e) {
        if (u.transitionId !== tid15) return;
        u.transition = null;
        u.msg = (e && e.message) || '开阀失败';
        render();
      });
      return;
    }
    if (kind === 'qz16') {
      if (S.demo) {
        var qrDemo = bxKindRoom('qz16') || {
          id: 'bathvendor|DEMOQZ00000001', system: 'bathvendor', snCode: 'DEMOQZ00000001',
          title: '演示 示例楼 302 房', buildingName: '示例楼栋', roomName: '302', demo: true
        };
        u.transition = { title: '演示联网洗浴', sub: '模拟热水表开阀', cancel: false, kind: 'qz16' };
        render();
        setTimeout(function () {
          u.transition = null;
          try { openQzRoom(qrDemo); } catch (eO) {}
          try { qzStart(); } catch (eS) {}
          try { render(); } catch (eR) {}
        }, 520);
        return;
      }
      if (!qzLogged()) { bxCardLogin('qz16'); return; }
      var qr = bxKindRoom('qz16');
      if (!qr || !qr.snCode || qr.virtual) { toast('先扫一扫绑定示例楼热水表'); scan(); return; }
      u.transition = {
        title: '正在连接示例楼热水表', sub: '云端确认开阀后开始计费',
        cancel: true, cancelText: '中止等待', kind: 'qz16'
      };
      var tid16 = (u.transitionId = Number(u.transitionId || 0) + 1);
      render();
      u.autoStartQz = qr.id;
      openQzRoom(qr);
      bxWaitFor(function () {
        var q = qzUI();
        return q.phase === 'using' || q.phase === 'done' || q.phase === 'unknown' ||
          q.phase === 'error' || q.phase === 'idle' || q.phase === 'ready';
      }, 25000).then(function () {
        if (u.transitionId !== tid16) return;
        u.transition = null;
        render();
      });
      return;
    }
    if (kind === 'end') { bxEndLive(); return; }
  }

  function bxNetStart15(room) {
    var n0 = bathNet();
    if (n0.view === 'cloudConfirm' && n0.deviceId) {
      return Promise.resolve(bathNetStart()).then(function () {
        return bxWaitFor(function () {
          var n = bathNet();
          return n.view === 'cloudLive' || n.view === 'cloudResult';
        }, 20000);
      });
    }
    /* 示例楼开阀需要临时把“当前寝室”指到 示例楼，但这次操作结束后必须恢复
     * 用户原来的寝室（例如 1号宿舍328），否则蓝牙页会被 示例楼覆盖而无法使用。 */
    var prevRoom = null;
    try { prevRoom = bathSelectedRoom(); } catch (ePrev) {}
    var restoreRoom = function () {
      if (!prevRoom || !(prevRoom.REDACTEDId || prevRoom.title || prevRoom.roomName)) return;
      try { bathSaveSelectedRoom(prevRoom); } catch (eRestore) {}
    };
    try {
      bathSaveSelectedRoom({
        REDACTEDId: String(room.REDACTEDId || ''),
        buildingId: String(room.buildingId || ''),
        floorId: String(room.floorId || ''),
        REDACTEDName: room.REDACTEDName || room.title || '',
        roomName: room.REDACTEDName || room.title || '',
        source: 'scan'
      });
    } catch (e) {}
    return Promise.resolve().then(function () {
      return bathV2ScanText(room.lastRaw);
    }).then(function () {
      if (bathNet().view === 'cloudConfirm') return bathNetStart();
    }).then(function () {
      return bxWaitFor(function () {
        var n = bathNet();
        return n.view === 'cloudLive' || n.view === 'cloudResult';
      }, 20000);
    }).then(function (ok) {
      restoreRoom();
      return ok;
    }, function (err) {
      restoreRoom();
      throw err;
    });
  }

  function bxEndLive() {
    var u = ui();
    if (u.transition) return;
    var kind = bxLiveKind();
    var balNow = '—';
    try { balNow = (bxBalancePair(kind) || {}).bal || '—'; } catch (eBal) {}
    var task = (u.endTask = Number(u.endTask || 0) + 1);
    u.transition = {
      title: '正在结束洗浴',
      sub: '先关阀，再核对本次消费和余额 · 当前余额 ' + balNow,
      tip: '保持靠近浴室控制器；响应慢可以随时中止等待。',
      cancel: true, cancelText: '中止等待', kind: 'end'
    };
    render();
    var finished = false;
    var stale = function () { return Number(u.endTask || 0) !== task; };
    /* 4 秒还没回执就明确提示靠近控制器，而不是让用户干等几十秒。 */
    var hintTimer = setTimeout(function () {
      if (finished || stale()) return;
      var sub = $('bxTransSub');
      if (!sub) return;
      sub.textContent = kind === 'ble'
        ? '蓝牙响应慢，请靠近浴室控制器；可随时中止等待'
        : '云端响应慢，正在核对订单；可随时中止等待';
    }, 4000);
    /* 蓝牙根本没连上时不要干等到 18 秒：7 秒还没有连接就结束等待，
       直接给出“靠近控制器重试/面板关阀”，避免卡在中间步骤。 */
    var stuckTimer = setTimeout(function () {
      if (kind !== 'ble' || finished || stale()) return;
      var bb = null;
      try { bb = bathBle(); } catch (x) {}
      if (bb && bb.state === 'ready' && bb.address) return;
      fail(new Error('蓝牙还没有连接，无法向控制器发送关阀指令。请靠近浴室控制器后重试，或直接在浴室面板关阀'));
    }, 7000);
    /* 关阀成功后多停几秒显示“返回中”，让用户看到本次消费/余额正在取回；
     * 取不回也先强制回到账单页，不把用户卡在加载页。 */
    var showBill = function (failed) {
      if (finished || stale()) return;
      finished = true;
      clearTimeout(hintTimer);
      clearTimeout(stuckTimer);
      u.transition = {
        kind: 'end',
        title: failed ? '返回失败' : '正在返回账单',
        sub: failed ? '没有收到完整账单，已强制返回' : '已经关阀，正在读取本次消费和余额'
      };
      render();
      setTimeout(function () {
        if (stale()) return;
        u.transition = null;
        u.billDismissed = false;
        u.forceBill = true;
        try { toastClearAll(); } catch (eToast) {}
        if (failed) u.msg = '返回失败，已先显示本机记录；稍后可在账单里刷新。';
        render();
      }, failed ? 2200 : 2600);
    };
    var fail = function (e) {
      if (finished || stale()) return;
      finished = true;
      clearTimeout(hintTimer);
      clearTimeout(stuckTimer);
      u.msg = (e && e.message) || '';
      try { bathCheckUnsettled(true).then(function () { render(); }).catch(function () {}); } catch (e2) {}
      try { bathWalletPoll(2); } catch (e3) {}
      if (kind === 'ble') {
        var b = bathBle();
        /* 两次没确认时 app.js 已经停止连续重试并交给服务端核对，
         * 这里只回到使用页展示真实状态，绝不显示“已经关阀”。 */
        if (b.handoff) {
          u.transition = null;
          u.msg = b.msg || '本机关阀两次没有确认，已交给服务端核对。';
          render();
          return;
        }
        u.transition = null;
        u.msg = '没有确认关阀' + (u.msg ? '：' + u.msg : '') +
          '。请靠近浴室控制器后重新结束；如果水还在流，请先在浴室面板关阀。';
        render();
        return;
      }
      showBill(true);
    };
    var done = function () { showBill(false); };
    if (kind === 'qz16') {
      qzStop();
      bxWaitFor(function () {
        var q = qzUI();
        return q.phase === 'done' || q.phase === 'unknown' || q.phase === 'error';
      }, 25000).then(function () {
        return bxSyncRecharge(true);
      }).then(done, fail);
      return;
    }
    if (kind === 'xl15') {
      Promise.resolve(bathNetStop(true)).then(function () {
        return bxWaitFor(function () {
          return bathNet().view === 'cloudResult' || bathNet().view === 'cloudPending';
        }, 22000);
      }).then(function (ok) {
        if (!ok) throw new Error('云端没有返回结束结果');
      }).then(done, fail);
      return;
    }
    Promise.resolve(bathBleEnd()).then(function () {
      var waitMs = 18000;
      try {
        var bb = bathBle();
        /* 已启动云端自动核对时，弹层等云端收口，不要 18 秒就掉回实时页。 */
        if (bb && (bb.cloudEndWatchTimer || bb.cloudEndWatchUntil)) waitMs = 60000;
      } catch (e) {}
      return bxWaitFor(function () {
        var b = bathBle();
        return b.view === 'result' || b.state === 'error' || !!b.handoff;
      }, waitMs);
    }).then(function () {
      var b = bathBle();
      if (b.handoff) throw new Error(b.msg || '关阀未确认，已交给服务端核对');
      /* 只有真正进入账单页才算关阀成功；不能因为等待结束就默认“已经关阀”。 */
      if (b.view !== 'result') throw new Error(b.msg || '控制器没有确认关阀');
      /* 蓝牙关阀回执不等于账单已回；再向服务端核一次，作为本机记录的后备。 */
      return bathCheckUnsettled(true).catch(function () {});
    }).then(function () {
      try { bathWalletPoll(2); } catch (e) {}
      done();
    }, fail);
  }

  /* 原生蓝牙检查必须带超时：桥接异常时不能让“正在检查”永远转圈。 */
  function bxBleNativeWait(name, ms) {
    var p;
    try {
      if (typeof nativeCall !== 'function') return Promise.resolve(null);
      p = Promise.resolve(nativeCall(name));
    } catch (e) { return Promise.resolve(null); }
    return Promise.race([
      p.catch(function () { return null; }),
      new Promise(function (r) { setTimeout(function () { r(null); }, ms || 2500); })
    ]);
  }

  /* 初始化前的真实检查：手机蓝牙是否打开、附近设备权限是否允许。 */
  function bxBleInitPreflight() {
    return bxBleNativeWait('bleState', 2500).then(function (st) {
      if (st && st.ok && st.enabled === false) {
        return {
          ok: false,
          msg: '手机蓝牙没有打开。请先打开蓝牙，再回到这里点初始化；初始化不会开阀。'
        };
      }
      return bxBleNativeWait('blePermissionStatus', 2500).then(function (ps) {
        if (!ps || ps.granted !== false) return { ok: true };
        return bxBleNativeWait('requestBlePermissions', 15000).then(function () {
          return new Promise(function (r) { setTimeout(r, 700); });
        }).then(function () {
          return bxBleNativeWait('blePermissionStatus', 2500);
        }).then(function (ps2) {
          if (ps2 && ps2.granted === false) {
            return {
              ok: false,
              msg: '没有获得“附近设备/蓝牙”权限。请到系统设置允许本机扫描和连接附近设备，再点初始化。'
            };
          }
          return { ok: true };
        });
      });
    }).catch(function () { return { ok: true }; });
  }

  /* 右滑开始前的统一检查：初始化记录 → 网络 → 手机蓝牙 → 附近设备权限。
   * 任何一项不满足都停在提示，不会静默失败或直接开阀。 */
  function bxBleUsePreflight() {
    var room = bxKindRoom('ble');
    if (!xlLogged()) {
      return Promise.resolve({
        ok: false, login: true,
        msg: '还没有登录校园洗浴。登录后才能读取余额和创建洗浴订单。'
      });
    }
    if (!room) {
      return Promise.resolve({
        ok: false, room: true,
        msg: '还没有选择本寝室。先扫码或选择寝室并完成初始化，才能开始使用。'
      });
    }
    var st = bxBleInitState(room);
    if (!st.ready) {
      return Promise.resolve({
        ok: false, init: true,
        msg: '还没有初始化本寝室控制器。必须先完成初始化，才能右滑开始使用。'
      });
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return Promise.resolve({
        ok: false, net: true,
        msg: '当前网络未连接。洗浴需要联网核对余额和云端订单，请连接网络后重试。'
      });
    }
    return bxBleNativeWait('bleState', 2500).then(function (bt) {
      if (bt && bt.ok && bt.enabled === false) {
        return {
          ok: false, ble: true,
          msg: '手机蓝牙没有打开。请先打开蓝牙，再回来右滑开始；开始前不会开阀。'
        };
      }
      return bxBleNativeWait('blePermissionStatus', 2500).then(function (ps) {
        if (!ps || ps.granted !== false) return { ok: true };
        return bxBleNativeWait('requestBlePermissions', 15000).then(function () {
          return new Promise(function (r) { setTimeout(r, 700); });
        }).then(function () {
          return bxBleNativeWait('blePermissionStatus', 2500);
        }).then(function (ps2) {
          if (ps2 && ps2.granted === false) {
            return {
              ok: false, ble: true,
              msg: '没有获得“附近设备/蓝牙”权限。请到系统设置允许本机扫描和连接附近设备，再回来右滑开始。'
            };
          }
          return { ok: true };
        });
      });
    }).catch(function () { return { ok: true }; });
  }

  function bxInitMac(v) {
    return String(v || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  }

  /* 设备占用：优先看校方设备列表里与当前控制器/设备编号匹配的 openStatus=2，
   * 再尝试云端设备状态。没有设备编号或接口不可用时放行，让初始化自己连。 */
  function bxBleInitOccupied(room) {
    var ctrl = null;
    try { ctrl = bathController(); } catch (e) {}
    var macs = [room && room.controllerAddress, ctrl && ctrl.address]
      .map(bxInitMac).filter(Boolean);
    var devs = [room && room.deviceNo, room && room.realDeviceNo,
      ctrl && ctrl.deviceNo, ctrl && ctrl.realDeviceNo]
      .map(function (v) { return String(v || '').trim(); }).filter(Boolean);
    var list = [];
    try { list = S.bath.devices || []; } catch (e2) {}
    for (var i = 0; i < list.length; i += 1) {
      var d = list[i] || {};
      if (Number(d.openStatus) !== 2) continue;
      var dMac = bxInitMac(d.macAddress || d.deviceMacAddress || d.address);
      var dNo = String(d.deviceNo || d.device_no || d.dispNo || d.displayNo || '').trim();
      var hit = false;
      if (dMac) macs.forEach(function (m) { if (m === dMac) hit = true; });
      if (!hit && dNo) devs.forEach(function (n) { if (n === dNo) hit = true; });
      if (hit) {
        return Promise.resolve({
          occupied: true,
          text: '当前寝室的设备正在使用中（openStatus=2），可能被室友或官方 App 占用。请等设备空闲后再初始化；初始化本身不会开阀。'
        });
      }
    }
    var devNo = '';
    try { devNo = String(bathDeviceNoShort() || ''); } catch (e3) {}
    if (!devNo && room) {
      var cand = String(room.deviceNo || room.realDeviceNo || '').trim();
      if (!cand && /^[A-Za-z0-9]{5,32}$/.test(String(room.lastRaw || ''))) cand = String(room.lastRaw);
      if (cand && S.bath) {
        S.bath.deviceNoShort = cand;
        devNo = cand;
      }
    }
    if (!devNo || !xlLogged()) return Promise.resolve(null);
    return Promise.resolve(bathCloudCheck(true)).then(function (c) {
      if (c && Number(c.openStatus) === 2) {
        return {
          occupied: true,
          text: '云端显示这台设备正在使用中（openStatus=2），可能被室友或官方 App 占用。请等设备空闲后再初始化。'
        };
      }
      return null;
    }).catch(function () { return null; });
  }

  /* “初始化”就是以前换寝室后的第一次连接：
   * 读取本寝室卫浴设备 → 扫描/直连控制器 → 绑定并保持连接。
   * 初始化成功后，只要还在信号范围内，以后直接右滑就能使用。 */
  function bxBleInit() {
    var u = ui();
    if (u.transition) return;
    if (u.busy) {
      u.msg = '正在处理上一个操作，请稍后再初始化。';
      render();
      return;
    }
    if (!xlLogged()) { bxCardLogin('ble'); return; }
    var room = bxKindRoom('ble');
    if (!room) {
      toast('先扫码或选择本寝室，再初始化控制器');
      try { bathOpenRoomPicker(); } catch (e) {}
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      u.msg = '当前网络未连接。初始化需要读取校方寝室设备，请连接网络后再点初始化。';
      render();
      toast('网络未连接，暂时不能初始化');
      return;
    }
    /* 重新初始化是“暂存”流程：先把旧控制器和旧寝室记录存快照，
     * 只有新初始化成功才提交；中途取消或失败一律恢复旧记录。 */
    var hadOldBefore = !!bxInitBackupSave().hadOld;
    try {
      bathSaveSelectedRoom({
        schoolId: (S.bath.user || {}).schoolId || '',
        campusId: room.campusId || (S.bath.user || {}).campusId || '',
        buildingId: room.buildingId || '',
        floorId: room.floorId || '',
        REDACTEDId: room.REDACTEDId || '',
        buildingName: room.buildingName || '',
        floorName: room.floorName || '',
        REDACTEDName: room.title || room.REDACTEDName || room.roomName || '',
        manual: true,
        source: 'manual'
      });
    } catch (eS) {}
    var task = Number(u.initTask || 0) + 1;
    u.initTask = task;
    if (u.initTimer) { clearTimeout(u.initTimer); u.initTimer = null; }
    u.transition = {
      title: '正在检查蓝牙设备',
      sub: '检查手机蓝牙、附近设备权限和本寝室设备占用',
      cancel: true,
      cancelText: '取消初始化',
      init: true
    };
    render();
    bxBleInitPreflight().then(function (pre) {
      if (u.initTask !== task) return;
      if (!pre || !pre.ok) {
        u.transition = null;
        u.msg = bxInitFailMsg((pre && pre.msg) || '初始化前检查没有通过', hadOldBefore);
        render();
        return;
      }
      return bxBleInitOccupied(room).then(function (occ) {
        if (u.initTask !== task) return;
        if (occ && occ.occupied) {
          u.transition = null;
          u.msg = bxInitFailMsg(occ.text, hadOldBefore);
          render();
          return;
        }
        u.transition = {
          title: '正在初始化蓝牙设备',
          sub: '识别并连接本寝室控制器，不会开阀',
          cancel: true,
          cancelText: '取消初始化',
          init: true
        };
        render();
        u.initTimer = setTimeout(function () {
          if (u.initTask !== task || !u.transition) return;
          u.transition.tip = '初始化时间有点长，请检查：手机蓝牙已打开；附近设备权限已允许；控制器已通电、指示灯正常；官方 App 没有占用该设备；手机离浴室 2 米内。';
          render();
        }, 6000);
        var finish = function (ok) {
          if (u.initTask !== task) return;
          if (u.initTimer) { clearTimeout(u.initTimer); u.initTimer = null; }
          u.transition = null;
          if (!ok) {
            try { if (typeof bathBleAbortAuto === 'function') bathBleAbortAuto(); } catch (eAbort) {}
            /* 失败不提交本次识别结果，恢复进入初始化前的旧记录。 */
            bxInitBackupRestore();
          } else {
            bxInitBackupDrop();
          }
          var ctrl = null;
          try { ctrl = bathController(); } catch (e2) {}
          if (ok && ctrl) {
            try {
              if (room.REDACTEDId && !ctrl.REDACTEDId) {
                ctrl = Object.assign({}, ctrl, {
                  REDACTEDId: String(room.REDACTEDId),
                  roomName: room.title || room.REDACTEDName || room.roomName || ''
                });
                bathSaveController(ctrl);
              }
              /* 初始化后把本寝室记录里的控制器地址更新为这次真正连上的控制器，
               * 否则旧记录里的地址会让页面继续判定“未初始化”。 */
              roomsUpsert(Object.assign({}, room, {
                controllerAddress: ctrl.address || '',
                REDACTEDId: room.REDACTEDId || ctrl.REDACTEDId || '',
                virtual: false,
                lastUsedAt: Date.now()
              }));
            } catch (e3) {}
          }
          u.msg = ok
            ? '初始化完成并已保存。以后在浴室附近直接右滑就能使用' +
              (ctrl && ctrl.address ? '（控制器 …' + tail(String(ctrl.address).replace(/[^0-9A-Fa-f]/g, ''), 4) + '）' : '')
            : '没有识别到本寝室控制器。请确认控制器通电、手机蓝牙和附近设备权限已打开，并靠近浴室后重试。' +
              (hadOldBefore ? ' 原来的初始化记录已保留，不受本次失败影响。' : '');
          render();
          if (ok) toast('设备初始化完成');
        };
        /* 老版本初始化只是一次识别/连接；不能把过渡层挂在 35 秒甚至重连循环上。
         * 这里最多等 12 秒，超时就退出转圈并给出可检查项；真正的自动重连仍由
         * bathBle 自己的重试机制处理。 */
        return new Promise(function (resolve) {
          var settled = false;
          var timer = setTimeout(function () {
            if (settled) return;
            settled = true;
            resolve({ timeout: true });
          }, 12000);
          Promise.resolve().then(function () {
            if (typeof bathV2Connect === 'function') return bathV2Connect();
            return bathReloadRoomDevice();
          }).then(function (v) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ value: v });
          }, function (e) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ error: e });
          });
        }).then(function (res) {
          if (u.initTask !== task) return;
          if (u.initTimer) { clearTimeout(u.initTimer); u.initTimer = null; }
          var picker = false;
          try { picker = !!(S.bath.roomPicker && S.bath.roomPicker.open); } catch (eP) {}
          if (picker) {
            u.transition = null;
            u.msg = bxInitFailMsg('请在列表中选择本寝室控制器；这一步只识别，不会开阀。', hadOldBefore);
            render();
            return;
          }
          if (res && res.timeout) {
            try { if (typeof bathBleAbortAuto === 'function') bathBleAbortAuto(); } catch (eT) {}
            u.transition = null;
            u.msg = bxInitFailMsg('初始化在 12 秒内没有完成。请确认手机蓝牙已打开、控制器通电、官方 App 没有占用，并靠近浴室后重试。', hadOldBefore);
            render();
            return;
          }
          if (res && res.error) {
            u.transition = null;
            u.msg = bxInitFailMsg('初始化失败：' + ((res.error && res.error.message) || '请靠近浴室后重试'), hadOldBefore);
            render();
            return;
          }
          var b = bathBle();
          if (b.state === 'ready' && b.address) { finish(true); return; }
          return waitReady(3000).then(function (ok) {
            if (u.initTask !== task) return;
            finish(!!ok);
          });
        }).catch(function (e) {
          if (u.initTask !== task) return;
          if (u.initTimer) { clearTimeout(u.initTimer); u.initTimer = null; }
          u.transition = null;
          u.msg = bxInitFailMsg((e && e.message) || '初始化失败，请重试', hadOldBefore);
          render();
        });
      });
    }).catch(function (e) {
      if (u.initTask !== task) return;
      if (u.initTimer) { clearTimeout(u.initTimer); u.initTimer = null; }
      u.transition = null;
      u.msg = bxInitFailMsg((e && e.message) || '初始化失败，请重试', hadOldBefore);
      render();
    });
  }

  function bxBleInitCancel() {
    var u = ui();
    u.initTask = Number(u.initTask || 0) + 1;
    if (u.initTimer) { clearTimeout(u.initTimer); u.initTimer = null; }
    u.transition = null;
    u.msg = bxInitRestoreWithMsg(false);
    try { if (typeof bathBleAbortAuto === 'function') bathBleAbortAuto(); } catch (e) {}
    try { if (typeof bathV2CancelConnect === 'function') bathV2CancelConnect(); } catch (e2) {}
    render();
  }

  /* 全屏等待层（连接/开阀）允许随时中止。中止只停止本机等待与蓝牙连接，
   * 不伪造“已开阀/已关阀”；如果订单已经建立，明确提示去使用页处理。 */
  function bxCancelTransition() {
    var u = ui();
    var t = u.transition;
    if (!t || !t.cancel) return;
    if (t.init) { bxBleInitCancel(); return; }
    var kind = t.kind || '';
    if (kind === 'ble' && bxLiveKind()) {
      u.transition = null;
      u.msg = '连接已经完成，正在进入使用页。';
      render();
      return;
    }
    u.transitionId = Number(u.transitionId || 0) + 1;
    u.transition = null;
    if (kind === 'end') {
      /* 中止只停止本机的等待层，不伪造“已关阀”，也不打断正在进行的
       * 蓝牙写指令和回执确认；后台确认完会自动打开账单。 */
      u.endTask = Number(u.endTask || 0) + 1;
      var bb = bathBle();
      if (bb.view === 'result') {
        u.billDismissed = false;
        u.forceBill = true;
        u.msg = '关阀已经确认，正在打开账单。';
      } else {
        u.msg = '已停止等待。关阀确认仍在后台继续；如果水还在流，请先在浴室面板关阀。可以回到这里重新结束。';
        var tries = 0;
        var watch = setInterval(function () {
          tries += 1;
          var b2 = bathBle();
          if (tries > 20 || !b2) { clearInterval(watch); return; }
          if (b2.view === 'result') {
            clearInterval(watch);
            u.billDismissed = false;
            u.forceBill = true;
            u.transition = null;
            u.msg = '关阀已经确认，正在打开账单。';
            render();
            return;
          }
          if (b2.handoff) {
            clearInterval(watch);
            u.transition = null;
            u.msg = b2.msg || '本机关阀两次没有确认，已交给服务端核对。';
            render();
          }
        }, 1000);
      }
      render();
      return;
    }
    if (kind === 'ble') {
      var b = bathBle();
      var hasOrder = !!(b.miniSession && (b.miniSession.orderId || b.miniSession.lastOrderId)) ||
        !!(S.bath && S.bath.unsettled && S.bath.unsettled.exist);
      // 让仍在跑的 bleStartUse 链失效，并清掉“正在处理上一个操作”的忙状态。
      u.bleTask = Number(u.bleTask || 0) + 1;
      u.busy = '';
      /* 没有订单时明确标记“本次启动已取消”，防止稍后异步返回的会话
       * 被当成一次完成的洗浴，弹出一张 0.00 元的账单。 */
      if (!hasOrder) b.startCanceled = Date.now();
      try { if (typeof bathBleAbortAuto === 'function') bathBleAbortAuto(); } catch (e) {}
      try { if (typeof bathV2CancelConnect === 'function') bathV2CancelConnect(); } catch (e2) {}
      u.msg = hasOrder ?
        '已停止等待。订单已经建立，请到使用页结束或稍后刷新。' :
        '已中止连接，没有开阀。';
    } else {
      u.msg = t.cancelMsg || '已停止等待。如果云端已经下单，请到使用页结束。';
    }
    render();
  }

  /* 结束页不再强制占屏：用户可以先返回，关阀重试/云端 watcher/结算继续。 */
  function bxLeaveEnding() {
    var b = bathBle();
    if (!b) return;
    b.endDismissed = true;
    /* 回到洗浴总览，顶部会显示“上一笔正在结束处理中”的常驻提示；
       原来的蓝牙卡片页/旧错误页没有这块位置，容易让人以为已经彻底结束。 */
    b.view = 'home';
    try {
      var u = ui();
      u.screen = 'deck';
      u.card = '';
    } catch (eU) {}
    try { render(); } catch (eR) {}
    try {
      toast('已转到后台核对；如果浴室仍在出水，请先在浴室面板关阀。');
    } catch (eT) {}
  }

  function bxShowEnding() {
    var b = bathBle();
    if (!b) return;
    b.endDismissed = false;
    try { render(); } catch (eR) {}
  }

  function bxWaitFor(fn, ms) {
    var until = Date.now() + (ms || 10000);
    return new Promise(function (resolve) {
      (function loop() {
        var ok = false;
        try { ok = !!fn(); } catch (e) {}
        if (ok || Date.now() > until) return resolve(ok);
        setTimeout(loop, 260);
      })();
    });
  }

  function bxCardLogin(card) {
    var sys = card === 'qz16' ? 'bathvendor' : 'xl';
    var u = ui();
    u.card = card;
    u.screen = 'card';
    u.afterLogin = {
      system: sys, card: card, screen: 'card',
      provider: sys, roomId: '', at: Date.now()
    };
    requireLogin(sys);
  }

  function bxOpenCard(card) {
    var u = ui();
    if (u.animating) return;
    if (card === 'ble' || card === 'xl15') {
      if (!xlLogged()) { bxCardLogin(card); return; }
    } else if (card === 'qz16') {
      if (!qzLogged()) { bxCardLogin(card); return; }
    }
    u.card = card;
    u.screen = 'card';
    u.msg = '';
    u.helpOpen = false;
    var el = document.querySelector('.bx6-card[data-bx-card="' + card + '"]');
    var rect = el ? el.getBoundingClientRect() : null;
    u.cardRect = rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null;
    if (el && rect) {
      u.animating = true;
      var deck = document.querySelector('.bx6-deck');
      if (deck) deck.classList.add('bx6-deck-out');
      var page = document.getElementById('page-bath');
      var pr = page ? page.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      var clone = el.cloneNode(true);
      clone.className = el.className + ' bx6-clone';
      clone.removeAttribute('onclick');
      clone.style.left = rect.left + 'px';
      clone.style.top = rect.top + 'px';
      clone.style.width = rect.width + 'px';
      clone.style.height = rect.height + 'px';
      clone.style.borderRadius = '24px';
      clone.style.transform = 'none';
      document.body.appendChild(clone);
      requestAnimationFrame(function () {
        clone.style.left = pr.left + 'px';
        clone.style.top = pr.top + 'px';
        clone.style.width = pr.width + 'px';
        clone.style.height = pr.height + 'px';
        clone.style.borderRadius = '0px';
      });
      setTimeout(function () {
        try { document.body.removeChild(clone); } catch (e) {}
        u.animating = false;
        render();
      }, 350);
    } else {
      render();
    }
  }

  /* 卡片页/账单页缩回四卡片入口：先把当前页面克隆到最上层，
   * 再把底层换成入口卡片，最后让克隆缩小落到原来那张卡片的位置。
   * 这样缩回过程中底层已经有卡片，不会出现“缩到空白处再闪现”的断层。 */
  function bxShrinkToDeck(done, targetHint) {
    var u = ui();
    var page = document.querySelector('.bx6-bill') || document.querySelector('.bx6-page');
    var wrap = page ? page.closest('.bx6') : null;
    var target = u.cardRect;
    var targetCard = u.card || targetHint || '';
    if (!page || !wrap) {
      done();
      return false;
    }
    var wr = wrap.getBoundingClientRect();
    var clone = wrap.cloneNode(true);
    clone.classList.add('bx6-pageclone');
    clone.style.left = wr.left + 'px';
    clone.style.top = wr.top + 'px';
    clone.style.width = wr.width + 'px';
    clone.style.height = wr.height + 'px';
    document.body.appendChild(clone);
    u.animating = true;
    done();
    /* 没有保存过卡片位置（例如后台恢复后直接结束）时，
     * 从刚渲染出来的入口卡片取位置，仍然按卡片缩回。 */
    if (!target && targetCard) {
      var card = document.querySelector('.bx6-card[data-bx-card="' + targetCard + '"]');
      if (card) {
        var cr = card.getBoundingClientRect();
        target = { left: cr.left, top: cr.top, width: cr.width, height: cr.height };
      }
    }
    if (!target) {
      try { document.body.removeChild(clone); } catch (eR) {}
      u.animating = false;
      return false;
    }
    var sx = Math.max(.08, target.width / Math.max(1, wr.width));
    var sy = Math.max(.06, target.height / Math.max(1, wr.height));
    var dx = target.left - wr.left;
    var dy = target.top - wr.top;
    var finish = function () {
      try { document.body.removeChild(clone); } catch (e) {}
      var card = document.querySelector('.bx6-card[data-bx-card="' + targetCard + '"]');
      if (card) {
        card.style.visibility = '';
        card.classList.add('bx6-card-return');
      }
      u.animating = false;
      u.returnCard = '';
      setTimeout(function () { ui().animating = false; }, 30);
    };
    try { clone.style.transformOrigin = '0 0'; } catch (e0) {}
    try {
      var anim = clone.animate([
        { transform: 'translate(0,0) scale(1,1)', opacity: 1, borderRadius: '0px' },
        { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')', opacity: .35, borderRadius: '24px' }
      ], { duration: 330, easing: 'cubic-bezier(.22,.9,.24,1)', fill: 'forwards' });
      anim.onfinish = finish;
    } catch (e) {
      setTimeout(finish, 340);
    }
    return true;
  }

  function bxCloseCard() {
    var u = ui();
    if (u.animating) return;
    if (u.transition) return;
    if (bxLiveKind()) { toast('正在洗浴，请先结束'); return; }
    bxShrinkToDeck(function () {
      u.screen = 'deck';
      u.card = '';
      u.cardRect = null;
      u.returnCard = '';
      render();
    });
  }

  function bxBillDone() {
    var u = ui();
    if (u.animating) return;
    u.billDismissed = true;
    u.forceBill = false;
    u.msg = '';
    u.flow = [];
    bxStopLiveTimers();
    var kind = '';
    try { kind = (bxBillData() || {}).kind || ''; } catch (e) {}
    bxShrinkToDeck(function () {
      u.screen = 'deck';
      u.card = '';
      u.cardRect = null;
      render();
    }, kind);
  }

  function bxToggleHelp(force) {
    var open = typeof force === 'boolean' ? force : !document.getElementById('bx6HelpMask');
    if (open) bxHelpOpen();
    else bxHelpClose();
  }

  function bxHelpClose(e) {
    if (e && e.target && e.currentTarget && e.target !== e.currentTarget) return;
    var mask = document.getElementById('bx6HelpMask');
    if (!mask) return;
    mask.classList.remove('on');
    setTimeout(function () {
      if (mask.parentNode) mask.parentNode.removeChild(mask);
    }, 220);
  }

  function bxScanHere() {
    scan();
  }

  function bxOpenRecList() {
    ui().screen = 'recList';
    render();
  }

  function bxCloseRec() {
    ui().screen = 'deck';
    render();
  }

  function bxPickHtml() {
    var mac = String(ui().qrPending || '');
    return '<div class="bx6"><div class="bx6-page bx6-pickpage">' +
      '<div class="bx6-pagehead"><button class="bx6-back" onclick="bathV3PickCancel()" aria-label="返回">‹</button>' +
      '<h1 class="bx6-pagetitle">扫码结果</h1><span class="bx6-spacer"></span>' +
      '<button class="bx6-help" onclick="bathV3Help()" aria-label="洗浴帮助">?</button></div>' +
      '<div class="bx6-pickcard"><span class="bx6-pickmac">' + esc2(mac) + '</span>' +
      '<b>这是哪一套热水设备？</b><small>这个码没有写明系统，请按楼栋选择。</small>' +
      '<button class="bx6-pickopt pine" onclick="bathV3Pick(\'bathvendor\')">' +
      '<span><b>示例楼栋 · 校园洗浴二</b><small>热水表 · 联网</small></span><i>›</i></button>' +
      '<button class="bx6-pickopt" onclick="bathV3Pick(\'xl15\')">' +
      '<span><b>示例区示例楼 · 校园洗浴</b><small>需要扫设备上的完整二维码</small></span><i>›</i></button>' +
      '</div></div></div>';
  }

  function bxInstallScrollGuard() {
    if (window.__bx6ScrollGuard) return;
    window.__bx6ScrollGuard = true;
    document.addEventListener('touchmove', function (e) {
      var pg = document.getElementById('page-bath');
      if (!pg || !pg.classList.contains('on') || !pg.classList.contains('bx6-on')) return;
      var target = e.target;
      if (target && target.closest && target.closest('.hy-select-mask')) return;
      var sc = target && target.closest ?
        target.closest('.bx6-recent-list, .bx6-pagebody, .hy-select-list') : null;
      /* 内层框（最近洗浴）没有超出时，让手势落到外层页面滚动。 */
      if (sc && sc.scrollHeight <= sc.clientHeight + 2 && sc.parentElement &&
          sc.parentElement.closest) {
        var up = sc.parentElement.closest('.bx6-pagebody, .hy-select-list');
        if (up) sc = up;
      }
      if (sc && sc.scrollHeight > sc.clientHeight + 2) return;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
  }

  function bxRender() {
    var box = $('bathBleBox');
    if (!box) return false;
    bxMountTransition();
    bxInstallScrollGuard();
    /* V6 是独立视觉层，不能再挂旧 V3 的 .b3：旧规则里的 .b3 button
     * 会把主按钮文字重新染成黑色，出现“黑底黑字”的空按钮。 */
    box.classList.remove('b3', 'b3-card-flat');
    var pg = document.getElementById('page-bath');
    if (pg) {
      pg.classList.add('hs-on');
      /* 换寝室/兼容错误页由旧 V3/V2 渲染，按旧页面自己的滚动方式走；
       * 只有 V6 的入口、卡片、使用中、账单才锁外层滚动。 */
      if (S.bath.roomPicker && S.bath.roomPicker.open) pg.classList.remove('bx6-on');
      else pg.classList.add('bx6-on');
    }
    var u = ui();
    if (u.screen === 'home' || !u.screen) u.screen = 'deck';
    var viewKey = String(u.screen || '') + '|' + String(u.card || '');
    if (u.bxViewKey !== viewKey) {
      u.bxViewKey = viewKey;
      try { window.scrollTo(0, 0); } catch (eS) {}
      try {
        var main = document.getElementById('main');
        if (main) main.scrollTop = 0;
        if (pg) pg.scrollTop = 0;
      } catch (eS2) {}
    }
    if (u.screen === 'card' && ((u.card === 'ble' || u.card === 'xl15') && !xlLogged() ||
        (u.card === 'qz16' && !qzLogged()))) {
      u.screen = 'deck';
      u.card = '';
    }
    if (u.screen === 'deck') bxBackgroundBalance();
    if (u.screen === 'card' && u.card === 'overview') bxSyncWallet();
    if (bxLiveKind()) {
      bxStopLiveTimers();
      bathSetHtml(box, bxLiveHtml());
      bxBindSlide();
      bxStartLiveTimers();
      return true;
    }
    bxStopLiveTimers();
    if (bxBillData && (u.forceBill || bathBle().view === 'result' ||
        bathNet().view === 'cloudResult' || bathNet().view === 'cloudPending' ||
        qzUI().phase === 'done' || qzUI().phase === 'unknown') && !u.billDismissed) {
      bathSetHtml(box, bxBillHtml());
      return true;
    }
    if (mustDelegate() && !u.billDismissed) {
      try { bathRenderV2(box); } catch (e) {}
      return true;
    }
    if (u.screen === 'recList') {
      bathSetHtml(box, bxRecListHtml());
      return true;
    }
    if (u.screen === 'recDetail') {
      bathSetHtml(box, bxRecDetailHtml());
      return true;
    }
    if (u.screen === 'qrPick') {
      bathSetHtml(box, bxPickHtml());
      bxBindNewUi();
      return true;
    }
    if (u.screen === 'card' && u.card) {
      bathSetHtml(box, bxCardHtml(u.card));
      bxBindSlide();
      bxBindNewUi();
      return true;
    }
    if (u.screen === 'card' && !u.card) u.screen = 'deck';
    bathSetHtml(box, bxDeckHtml());
    bxBindNewUi();
    return true;
  }

  function bxBindNewUi() {
    var u = ui();
    if (u.returnCard) {
      setTimeout(function () { ui().returnCard = ''; }, 420);
    }
    if (u.screen === 'deck' && !u.returnCard) {
      // deck 没有额外绑定，保持轻量
    }
  }

  function render() {
    var box = $('bathBleBox');
    if (!box) return false;
    if (window.__HY_BATH_V6__ !== false) return bxRender();
    box.classList.add('b3');
    var pg = document.getElementById('page-bath');
    if (pg) pg.classList.add('hs-on');
    if (!loggedIn()) { box.innerHTML = ''; return true; }
    if (mustDelegate()) {
      try { bathRenderV2(box); } catch (e) {}
      return true;
    }
    var u = ui();
    if (u.screen === 'deck') u.screen = 'home';
    var html = '';
    var q = qzUI();
    if (q.phase && q.phase !== 'idle') html = renderQz();
    else if (u.screen === 'qrPick') html = renderQrPick();
    else if (u.screen === 'recDetail' && recordsAll().length) html = renderRecDetail();
    else if (u.screen === 'recList') html = renderRecList();
    else if (u.screen === 'home' || u.screen === 'room' || u.screen === 'ble' || u.screen === 'net') {
      html = pagerHtml();
    } else html = renderHome();
    bathSetHtml(box, html);
    return true;
  }

  /* ---------------- 导航 ---------------- */

  function bxBathPhone(kind) {
    var phone = '';
    if (kind === 'qz') {
      phone = S.qzAcc ||
        (typeof HYQZ !== 'undefined' && HYQZ.__state && HYQZ.__state.session &&
          HYQZ.__state.session.telephone) || '';
    } else {
      phone = S.bathAcc || (S.bath && S.bath.user && S.bath.user.mobile) || '';
    }
    phone = String(phone || S.me && S.me.phone || '').replace(/\D/g, '');
    return /^1\d{10}$/.test(phone) ? phone : '';
  }

  /* 热水充值余额只用缴费平台 Cookie 查询（netRechargeBalance），
   * 不再拿示例洗浴/示例服务商钱包的分值冒充。 */
  function bxSyncRecharge(force) {
    var u = ui();
    var now = Date.now();
    if (!force && u.rechargeAt && now - Number(u.rechargeAt) < 45000) {
      return Promise.resolve();
    }
    u.rechargeAt = now;
    var tasks = [];
    function one(kind) {
      var phone = bxBathPhone(kind);
      if (!phone) {
        u.recharge[kind] = { error: '未绑定热水账户手机号' };
        return Promise.resolve();
      }
      u.recharge[kind] = { loading: true };
      return Promise.resolve().then(function () {
        if (typeof hyPayEnsure === 'function') return hyPayEnsure();
        return null;
      }).then(function () {
        if (typeof netRechargeBalance !== 'function') {
          throw new Error('缴费模块尚未加载，无法核对热水账户');
        }
        return netRechargeBalance(kind, phone);
      }).then(function (r) {
        u.recharge[kind] = r;
      }).catch(function (e) {
        u.recharge[kind] = {
          error: (e && e.message) || '热水账户读取失败',
          at: Date.now()
        };
      });
    }
    if (xlLogged()) tasks.push(one('xl'));
    if (qzLogged()) tasks.push(one('qz'));
    if (!tasks.length) return Promise.resolve();
    return Promise.all(tasks).then(function () {
      if (ui().screen === 'card' && ui().card === 'overview') render();
    });
  }

  /* 一进洗浴就在后台预热热水余额：不等用户点概览，也不挡页面动画。
   * 45 秒内不重复请求；未登录的账号不会发请求。 */
  function bxBackgroundBalance() {
    var u = ui();
    var now = Date.now();
    if (u.bgBalAt && now - Number(u.bgBalAt) < 45000) return;
    u.bgBalAt = now;
    setTimeout(function () {
      try { bxSyncRecharge(); } catch (e) {}
    }, 200);
  }

  /* 概览打开时自动补一次热水余额和校方账单。 */
  function bxSyncWallet(force) {
    var u = ui();
    var now = Date.now();
    if (!force && u.bxWalletAt && now - Number(u.bxWalletAt) < 45000) return;
    u.bxWalletAt = now;
    bxSyncRecharge(force);
    var b = bathBle();
    if (xlLogged() && !u.bxXlBusy && (!b.txAt || now - Number(b.txAt) > 60000)) {
      u.bxXlBusy = true;
      Promise.resolve(bathWallet()).then(function () {
        historyMerge();
      }).catch(function () {}).then(function () {
        u.bxXlBusy = false;
        if (ui().screen === 'card' && ui().card === 'overview') render();
      });
    }
  }

  function refreshWallet() {
    var u = ui();
    if (u.walletBusy) return;
    u.balTried = {};
    var tasks = [], firstErr = '';
    if (xlLogged() || qzLogged()) tasks.push(bxSyncRecharge(true));
    if (xlLogged()) {
      tasks.push(Promise.resolve(bathWallet()).then(function () { historyMerge(); }));
    }
    if (!tasks.length) { toast('两个洗浴账号都还没有登录'); return; }
    u.walletBusy = true;
    render();
    Promise.all(tasks.map(function (p) {
      return p.catch(function (e) { if (!firstErr) firstErr = (e && e.message) || '账单刷新失败'; });
    })).then(function () {
      u.walletBusy = false;
      render();
      if (firstErr) toast(firstErr);
    });
  }

  function ensureRoomBalance() {
    var u = ui();
    if (u.balBusy || u.walletBusy) return;
    var r = payRoomEntry();
    if (!r || r.virtual) return;
    if (r.system === 'bathvendor') {
      if (!qzLogged() || qzBalanceCents() != null) return;
    } else {
      if (!xlLogged()) return;
      try { if (bathBalanceTotal() != null) return; } catch (e0) {}
    }
    var balKey = r.system + '|' + r.id;
    if (u.balTried[balKey] && Date.now() - u.balTried[balKey] < 60000) return;
    u.balTried[balKey] = Date.now();
    u.balBusy = true;
    var p = r.system === 'bathvendor' ? bxSyncRecharge(true) :
      Promise.all([
        bxSyncRecharge(true),
        Promise.resolve(bathWallet()).then(function () { historyMerge(); })
      ]);
    Promise.resolve(p).catch(function () {}).then(function () {
      u.balBusy = false;
      if (ui().screen === 'room' || ui().screen === 'home') render();
    });
  }

  /* 演示账号的“充值”只改本机模拟余额，不打开任何真实缴费页。 */
  function demoRecharge(kind) {
    var u = ui();
    if (u.rechargeBusy) return;
    u.rechargeBusy = kind;
    render();
    try {
      hyConfirm('演示模式：模拟为' + (kind === 'qz' ? '示例楼栋' : '蓝牙/示例楼') +
        '热水账户充值 20 元？\n\n只修改本机模拟余额，不会发生真实支付。',
        { title: '模拟充值', ok: '模拟充值' }).then(function (ok) {
        u.rechargeBusy = '';
        if (!ok) { render(); return; }
        var cur = bxRechargeYuan(kind);
        if (cur == null) cur = kind === 'qz' ? 11.6 : 7.9;
        u.recharge[kind] = {
          balance: Math.round((cur + 20) * 100) / 100,
          at: Date.now(), demo: true
        };
        if (kind === 'xl' && S.bath && S.bath.balance) {
          S.bath.balance.trueBalance =
            Math.round(((Number(S.bath.balance.trueBalance) || 0) + 20) * 100) / 100;
        }
        toast('演示：模拟充值 20 元成功');
        render();
      });
    } catch (e) {
      u.rechargeBusy = '';
      render();
    }
  }

  function recharge(kind) {
    var u = ui();
    if (S.demo) { demoRecharge(kind); return; }
    if (u.rechargeBusy) return;
    if (kind === 'qz' && !qzLogged()) { toast('先登录示例楼账号'); return; }
    if (kind !== 'qz' && !xlLogged()) { toast('先登录示例楼账号'); return; }
    /* 记住是从概览点的充值；从缴费页返回洗浴时恢复到概览，而不是四卡片。 */
    u.rechargeBack = Date.now();
    u.rechargeBusy = kind;
    render();
    var done = function (err) {
      u.rechargeBusy = '';
      try { render(); } catch (e) {}
      if (err) toast((err && err.message) || '打开充值页失败');
    };
    var step = function () {
      if (typeof netStartRecharge !== 'function') {
        done(new Error('缴费模块还没有准备好，请稍后再试'));
        return;
      }
      Promise.resolve(netStartRecharge(kind)).then(function () { done(); }, function (e) { done(e); });
    };
    try {
      if (typeof hyPayEnsure === 'function') {
        hyPayEnsure().then(step, function (e) { done(e || new Error('缴费模块加载失败')); });
      } else {
        step();
      }
    } catch (e) {
      done(e);
    }
  }

  function openRecDetail(index) {
    var u = ui();
    var all = recordsAll();
    var i = Number(index) || 0;
    if (!all.length || i < 0 || i >= all.length) return;
    u.recIndex = i;
    u.recBack = 'home';
    u.screen = 'recDetail';
    u.msg = '';
    render();
  }

  function openRecList() {
    var u = ui();
    u.recBack = u.screen === 'recDetail' ? 'detail' : 'home';
    u.screen = 'recList';
    u.msg = '';
    render();
  }

  function recHome() {
    var u = ui();
    u.screen = 'home';
    u.recBack = '';
    u.msg = '';
    render();
  }

  function go(screen) {
    var u = ui();
    if (u.busy) { toast('正在处理，请稍候'); return; }
    u.msg = '';
    if (screen === 'net') {
      // 当前系统没有寝室、另一个系统有记录时，默认切到有记录的那个，
      // 避免只住 示例楼的用户进来先看到空的校园洗浴页。
      if (!roomsFor(u.provider).length) {
        var other = u.provider === 'xl' ? 'bathvendor' : 'xl';
        if (roomsFor(other).length) u.provider = other;
      }
      u.screen = 'net';
      u.netShowList = true;
    } else if (screen === 'room') {
      u.screen = 'room';
    } else if (screen === 'ble') {
      u.screen = 'ble';
    } else {
      u.screen = 'home';
    }
    render();
  }

  function setProvider(p) {
    switchBranch(p);
  }

  function manualRoom() {
    if (!xlLogged()) { requireLogin('xl'); return; }
    try { bathOpenRoomPicker(); } catch (e) {
      toast('手动选择暂时不可用，请回概览页添加');
    }
  }

  function openRoom(id) {
    var r = roomsFind(id);
    if (!r) { ui().msg = '这个寝室记录不存在'; render(); return; }
    if (r.system === 'bathvendor') {
      if (!qzLogged()) {
        ui().afterLogin = { system: 'bathvendor', roomId: id, at: Date.now() };
        requireLogin('bathvendor');
        return;
      }
      openQzRoom(r);
      return;
    }
    /* 校园洗浴扫码寝室：只有存过原始二维码才能重新查设备 */
    if (r.lastRaw) {
      if (!xlLogged()) { requireLogin('xl'); return; }
      ui().provider = 'xl';
      ui().netShowList = true;
      if (v6On()) {
        ui().screen = 'card';
        ui().card = 'xl15';
      } else {
        ui().screen = 'net';
        ui().card = '';
      }
      try { bathV2ScanText(r.lastRaw); } catch (e) { toast('无法恢复这个寝室，请重新扫码'); }
      return;
    }
    ui().msg = '这个寝室没有保存设备码，请重新扫一扫';
    render();
  }

  function deleteRoom(id) {
    var r = roomsFind(id);
    if (!r) return;
    var b = bathBle();
    var q = qzUI();
    if (r.system === 'xl' && (b.miniSession || b.startedAt)) {
      toast('正在使用这个寝室，请先结束洗浴');
      return;
    }
    if (r.system === 'bathvendor' && q.phase && q.phase !== 'idle' && q.room && q.room.id === id) {
      toast('正在使用这个寝室，请先结束洗浴');
      return;
    }
    var doIt = function () {
      roomsRemove(id);
      toast('已移除，需要时重新扫码绑定');
      render();
    };
    if (typeof hyConfirm === 'function') {
      return hyConfirm('移除后需要重新扫码绑定；缴费寝室仍会显示，但会变成未绑定设备。',
        { title: '移除寝室', ok: '移除', danger: true })
        .then(function (ok) { if (ok) doIt(); });
    }
    doIt();
  }

  /* ---------------- 蓝牙：连接 + 使用 ---------------- */

  function hasBleOrder() {
    var b = bathBle();
    if (b.miniSession && b.miniSession.orderId) return true;
    if (b.startedAt) return true;
    if (S.bath.unsettled && S.bath.unsettled.exist) return true;
    return false;
  }

  function waitReady(ms) {
    var b = bathBle();
    var until = Date.now() + Math.max(3000, Number(ms) || 35000);
    return new Promise(function (resolve) {
      (function loop() {
        if (b.state === 'ready' && b.address) return resolve(true);
        if (Date.now() > until) return resolve(false);
        setTimeout(loop, 300);
      })();
    });
  }

  function bleStartUse() {
    var u = ui();
    if (S.demo) { try { bathV2Start(); } catch (eD) {} return; }
    if (u.busy) return;
    if (!xlLogged()) { requireLogin('xl'); return; }
    if (hasBleOrder()) {
      toast('已有进行中的洗浴，请先结束');
      render();
      return;
    }
    var room = null;
    try { room = bathSelectedRoom(); } catch (e) {}
    if (!room || !room.REDACTEDId) { bathOpenRoomPicker(); return; }
    if (bxNeedsInit(room)) {
      u.msg = '还没有初始化本寝室控制器。先完成初始化，才能开始使用。';
      render();
      toast('请先初始化本寝室控制器');
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      u.msg = '当前网络未连接。洗浴需要联网核对余额和云端订单，请连接网络后重试。';
      render();
      toast('网络未连接，暂时不能开始洗浴');
      return;
    }
    var b = bathBle();
    var task = Number(u.bleTask || 0) + 1;
    u.bleTask = task;
    u.busy = 'connect';
    u.msg = '';
    render();
    return Promise.resolve().then(function () {
      return bathReloadRoomDevice();
    }).then(function () {
      if (u.bleTask !== task) return 'aborted';
      if (!bathController()) throw new Error('没有找到本寝室的浴室控制器');
      if (b.state !== 'ready' || !b.address) {
        /* 已经有一条连接链在跑就只等它，不再 force 一次：
           force 会先 bleClose 再重连，用户看到的就是“连到一半又断开”。 */
        if (typeof bathBleLinkBusy === 'function' && bathBleLinkBusy(b)) {
          b.msg = b.state === 'reconnecting'
            ? '正在重新连接已绑定的控制器，连上后自动开始…'
            : '正在连接本寝室控制器，连上后自动开始…';
          try { renderBathBle(); } catch (eR) {}
        } else {
          try { bathBleAuto(true); } catch (e) {}
        }
      }
      return waitReady(35000);
    }).then(function (ok) {
      if (u.bleTask !== task) return 'aborted';
      if (!ok) throw new Error('没有连上浴室控制器，请靠近设备后重试');
      if (hasBleOrder()) return null;
      u.busy = 'start';
      /* 连接完成后过渡页要跟着换阶段，不能一直停在“正在连接控制器”。 */
      if (u.transition && u.transition.kind === 'ble') {
        u.transition.title = '正在开始洗浴';
        u.transition.sub = '蓝牙已连接，正在建立会话并确认开阀';
        u.transition.cancel = true;
        u.transition.cancelText = '中止开始';
      }
      render();
      return bathV2Start();
    }).then(function () {
      if (u.bleTask !== task) {
        if (hasBleOrder()) render();
        return;
      }
      u.busy = '';
      render();
    }).catch(function (e) {
      if (u.bleTask !== task) return;
      u.busy = '';
      u.msg = (e && e.message) || '连接失败';
      render();
    });
  }

  /* 滑动切页时中断“连接并使用”：
   * - 还在连接阶段：取消连接；已 ready 就停在已连接页。
   * - 已经进入开阀/会话阶段：不能取消真实订单，直接让会话页接管。
   * 返回 'hold' 表示这次滑动不切页，'cancelled' 表示可以继续滑走。 */
  function interruptBle() {
    var u = ui();
    if (u.screen !== 'ble' || !u.busy) return 'none';
    var b = bathBle();
    var connected = !!(b && b.state === 'ready' && b.address);
    var session = hasBleOrder() || !!(b && b.miniSession && b.miniSession.orderId);
    u.bleTask = Number(u.bleTask || 0) + 1;
    u.busy = '';
    try { bathBleAbortAuto(); } catch (e) {}
    if (!connected && !session) {
      if (b && b.state && b.state !== 'idle' && b.state !== 'ready') {
        try { bathV2CancelConnect(); } catch (e2) {}
      } else {
        try { b.state = 'idle'; b.msg = '已取消连接'; } catch (e3) {}
        u.msg = '';
        render();
      }
      return 'cancelled';
    }
    if (!session) {
      render();
      toast('已停止开始流程，当前保持已连接');
      return 'hold';
    }
    render();
    toast('洗浴已经开始，已进入当前会话');
    return 'hold';
  }

  function bleCancel() {
    var u = ui();
    u.bleTask = Number(u.bleTask || 0) + 1;
    u.busy = '';
    try { bathBleAbortAuto(); } catch (e) {}
    try { bathV2CancelConnect(); } catch (e2) {}
    render();
  }

  function bleChangeRoom() {
    var u = ui();
    if (u.busy) { u.msg = '正在处理上一个操作，请稍候再换寝室。'; render(); return; }
    var b = bathBle();
    var liveBle = (b.miniSession && !b.miniSession.finished) ||
      (b.startedAt && b.view !== 'result');
    if (liveBle) {
      u.msg = '正在洗浴，请先结束这一笔再换寝室。';
      render();
      return;
    }
    var unsettled = !!(S.bath && S.bath.unsettled && S.bath.unsettled.exist);
    if (unsettled || (typeof bathSessionActive === 'function' && bathSessionActive())) {
      u.msg = '云端还有未结束的订单，请先结束这笔订单，再更换寝室或控制器。';
      render();
      return;
    }
    try { bathBleAbortAuto(); } catch (e) {}
    try { bathOpenRoomPicker(); } catch (e2) {
      u.msg = '换寝室没有打开，请稍后重试。';
      render();
      return;
    }
    /* 换寝室仍是老版本列表页；如果状态被会话/权限拦下，至少给用户一个明确
     * 提示，而不是按钮点了没有反应。 */
    setTimeout(function () {
      var open = false;
      try { open = !!(S.bath.roomPicker && S.bath.roomPicker.open); } catch (e3) {}
      if (!open && !u.msg) {
        u.msg = '换寝室没有打开。请确认当前没有进行中的洗浴，或退出蓝牙页后重进再试。';
        render();
      }
    }, 350);
  }

  /* ---------------- 校园洗浴二：流程 ---------------- */

  function qzPersistOrder(o) {
    try {
      Promise.resolve(nativeCall('save', QZ_ORDER_KEY, JSON.stringify(o || {})))
        .catch(function () {});
    } catch (e) {}
  }

  function qzLoadOrder() {
    try {
      return Promise.resolve(nativeCall('load', QZ_ORDER_KEY)).then(function (r) {
        var s = r && r.value;
        return s ? JSON.parse(s) : null;
      }).catch(function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }

  function qzClearOrder() {
    try { Promise.resolve(nativeCall('save', QZ_ORDER_KEY, '')).catch(function () {}); } catch (e) {}
  }

  function qzMacFromQr(raw) {
    var s = String(raw || '').trim();
    if (!/^KLCXKJ/i.test(s)) return '';
    var parts = s.split(/[,\/]+/).map(function (x) { return x.trim(); });
    for (var i = parts.length - 1; i >= 0; i--) {
      var m = parts[i].replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
      if (/^[0-9A-F]{12}$/.test(m)) return m;
    }
    return '';
  }

  function startTick() {
    stopTick();
    TICK = setInterval(function () {
      var q = qzUI();
      if (q.phase !== 'using') { stopTick(); return; }
      var el = $('b3Timer');
      if (!el || !q.order || !q.order.startedAt) return;
      el.textContent = fmtClock(Date.now() - q.order.startedAt);
    }, 1000);
  }

  function stopTick() {
    if (TICK) { clearInterval(TICK); TICK = null; }
  }

  function openQzRoom(room, token) {
    var q = qzUI();
    var u = ui();
    var startToken = Number(token) || u.autoStartToken || 0;
    u.provider = 'bathvendor';
    if (v6On()) {
      u.screen = 'card';
      u.card = 'qz16';
    } else {
      u.screen = 'net';
      u.card = '';
    }
    u.netShowList = true;
    q.phase = 'loading';
    q.room = room;
    q.dev = null;
    q.order = null;
    q.msg = '';
    q.balance = null;
    render();
    withTimeout(HYQZ.ensureSession ? HYQZ.ensureSession() : null, 1500).then(function () {
      if (!qzLogged()) {
        q.phase = 'idle';
        ui().afterLogin = { system: 'bathvendor', roomId: room.id, at: Date.now() };
        requireLogin('bathvendor');
        return null;
      }
      return HYQZ.device(room.snCode).then(function (dev) {
        q.dev = dev || {};
        roomsUpsert(Object.assign({}, room, { online: dev && dev.onlineStatusId === 1 }));
        return HYQZ.using(room.snCode);
      }).then(function (use) {
        var no = HYQZ.orderNoOf(use);
        if (no) {
          q.order = { orderNo: no, snCode: room.snCode, startedAt: Date.now() };
          q.phase = 'using';
          startTick();
        } else {
          q.phase = 'ready';
        }
        return bxSyncRecharge(true);
      }).catch(function (e) {
        q.phase = 'error';
        q.msg = (e && e.message) || '设备查询失败';
      });
    }).then(function () {
      render();
      if (q.phase === 'ready' && u.autoStartQz === room.id) {
        u.autoStartQz = '';
        setTimeout(function () {
          var now = qzUI();
          if (ui().autoStartToken !== startToken) return;
          if (now.phase !== 'ready' || !now.room || now.room.id !== room.id) return;
          qzStart();
        }, 280);
      } else if (q.phase !== 'login' && q.phase !== 'loading') {
        u.autoStartQz = '';
      }
    });
  }

  function sameRoom(a, b) {
    if (!a || !b) return false;
    if (a.REDACTEDId && b.REDACTEDId) {
      return String(a.REDACTEDId) === String(b.REDACTEDId);
    }
    var ah = [a.buildingName, a.floorName, a.roomName, a.REDACTEDName, a.title].join(' ');
    var bh = [b.buildingName, b.floorName, b.roomName, b.REDACTEDName, b.title].join(' ');
    var ab = dormBuilding(ah), bb = dormBuilding(bh);
    var ar = dormRoom(a.roomName || a.REDACTEDName || a.title);
    var br = dormRoom(b.roomName || b.REDACTEDName || b.title);
    if (!ar || !br || ar !== br) return false;
    if (ab && bb && ab !== bb) return false;
    var af = dormFloor(ah), bf = dormFloor(bh);
    return !af || !bf || af === bf;
  }

  function roomSlideStart() {
    var r = payRoomEntry();
    var u = ui();
    if (!r) { toast('还没有填写寝室'); return; }
    if (r.virtual) {
      toast('这个寝室还没有绑定设备，请回概览页扫码绑定');
      return;
    }
    if (u.busy || u.starting) { toast('正在处理，请稍候'); return; }
    u.starting = true;
    setTimeout(function () { u.starting = false; }, 1200);
    var token = ++u.autoStartToken;
    if (r.system === 'bathvendor') {
      if (!qzLogged()) {
        u.starting = false;
        u.autoStartQz = r.id;
        requireLogin('bathvendor');
        return;
      }
      var q = qzUI();
      if (q.phase === 'using' || q.phase === 'opening' || q.phase === 'starting' ||
          q.phase === 'stopping' || q.phase === 'settling' || q.phase === 'loading') {
        u.starting = false;
        toast(q.phase === 'loading' ? '正在查询设备，请稍候' : '这个寝室正在使用，请先结束');
        return;
      }
      u.autoStartQz = r.id;
      if (q.room && q.room.id === r.id && q.phase === 'ready') {
        u.autoStartQz = '';
        qzStart();
        return;
      }
      openQzRoom(r, token);
      return;
    }
    if (!xlLogged()) {
      u.starting = false;
      requireLogin('xl');
      return;
    }
    var sel = null;
    try { sel = bathSelectedRoom(); } catch (e) {}
    if (sameRoom(sel, r)) {
      u.screen = 'ble';
      render();
      setTimeout(function () {
        if (ui().autoStartToken !== token) return;
        var now = null;
        try { now = bathSelectedRoom(); } catch (e2) {}
        if (!sameRoom(now, r)) return;
        try { bleStartUse(); } catch (e3) {}
      }, 260);
      return;
    }
    u.starting = false;
    openRoom(r.id);
  }

  function bindRoomSlide() {
    var slide = $('hsRoomSlide');
    if (!slide || slide._bound) return;
    slide._bound = true;
    var track = $('hsRoomSlideTrack');
    if (!track) return;
    var disabled = slide.getAttribute('data-disabled') === '1';
    var msg = slide.getAttribute('data-msg') || '';
    var dragging = false, active = false, sx = 0, sy = 0, p = 0;
    function setP(v) {
      p = v;
      slide.style.setProperty('--p', v);
      var pct = Math.round(v * 100);
      track.setAttribute('aria-valuenow', String(pct));
      track.setAttribute('aria-valuetext', pct + '%');
    }
    function reset() {
      dragging = false; active = false;
      setP(0); slide.classList.remove('is-done');
    }
    function commit() {
      if (disabled) { toast(msg || '现在不能开始洗浴'); return; }
      setP(1);
      slide.classList.add('is-done');
      setTimeout(function () { roomSlideStart(); reset(); }, 180);
    }
    track.addEventListener('pointerdown', function (e) {
      if (disabled) { toast(msg || '现在不能开始洗浴'); return; }
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      dragging = true; active = false; sx = e.clientX; sy = e.clientY;
    });
    track.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (!active) {
        if (Math.abs(dx) < 8) return;
        if (Math.abs(dy) > Math.abs(dx)) { dragging = false; return; }
        active = true;
        try { track.setPointerCapture(e.pointerId); } catch (err) {}
      }
      var rect = track.getBoundingClientRect();
      setP(Math.max(0, Math.min(1, (e.clientX - rect.left - 22) / Math.max(1, rect.width - 44))));
    });
    function end() {
      if (!dragging) return;
      var was = active;
      dragging = false; active = false;
      if (was && p >= 0.86) commit();
      else setP(0);
    }
    track.addEventListener('pointerup', end);
    track.addEventListener('pointercancel', end);
    track.addEventListener('lostpointercapture', end);
    track.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowRight' || e.key === 'End' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        commit();
      } else if (e.key === 'ArrowLeft' || e.key === 'Home') {
        e.preventDefault();
        setP(0);
      }
    });
  }

  function qzRefresh() {
    var q = qzUI();
    if (!q.room) { render(); return; }
    var sn = q.room.snCode;
    if (q.phase === 'done' || q.phase === 'unknown') {
      var no = q.order && q.order.orderNo;
      if (no) {
        HYQZ.consume(no).then(function (cons) {
          if (cons && (cons.consumeTime || cons.consumeMoney !== undefined)) {
            q.order.consume = cons;
            q.phase = 'done';
            qzAddHistory(q, cons);
            qzClearOrder();
          }
          render();
        }).catch(function () { render(); });
      } else { render(); }
      return;
    }
    q.phase = 'loading';
    render();
    HYQZ.device(sn).then(function (dev) {
      q.dev = dev || {};
      return HYQZ.using(sn);
    }).then(function (use) {
      var no = HYQZ.orderNoOf(use);
      if (no) {
        q.order = q.order || { orderNo: no, snCode: sn, startedAt: Date.now() };
        q.order.orderNo = no;
        q.phase = 'using';
        startTick();
      } else if (q.phase !== 'using') {
        q.phase = 'ready';
      }
      return bxSyncRecharge(true);
    }).catch(function (e) {
      q.msg = (e && e.message) || '查询失败';
      q.phase = q.order ? 'unknown' : 'ready';
    }).then(function () { render(); });
  }

  function qzPollOpen(sn) {
    var tries = 0;
    function step() {
      if (tries >= 20) return Promise.resolve('');
      tries += 1;
      return HYQZ.openResult(sn).then(function (row) {
        if (!row) return sleep(1500).then(step);
        var result = Number(row.result);
        var no = HYQZ.orderNoOf(row);
        if ((result === 0 || result === 36) && no) return no;
        if (result === 2) throw new Error('余额不足，未开阀');
        if (result !== 0 && result !== 36 && result !== 2 && row.result !== undefined) {
          throw new Error('开阀失败（' + result + '）');
        }
        return sleep(1500).then(step);
      }).catch(function (e) {
        if (e && e.message && e.message.indexOf('余额') >= 0) throw e;
        return sleep(1500).then(step);
      });
    }
    return step();
  }

  function qzStart() {
    var q = qzUI();
    if (S.demo) {
      q.busy = false;
      q.msg = '';
      q.phase = 'using';
      q.order = { orderNo: 'DEMOQZ' + String(Date.now()).slice(-6), snCode: (q.room && q.room.snCode) || 'DEMOQZ00000001', startedAt: Date.now(), demo: true };
      startTick();
      render();
      toast('演示模式：已模拟 示例楼热水表开阀');
      return;
    }
    if (q.busy || q.phase !== 'ready' || !q.room) return;
    if (!qzLogged()) { q.phase = 'login'; render(); return; }
    q.busy = true;
    q.msg = '';
    q.phase = 'starting';
    render();
    var sn = q.room.snCode;
    HYQZ.using(sn).then(function (use) {
      var no = HYQZ.orderNoOf(use);
      if (no) {
        q.order = { orderNo: no, snCode: sn, startedAt: Date.now() };
        q.phase = 'using';
        startTick();
        return null;
      }
      qzPersistOrder({ phase: 'ordering', snCode: sn, roomId: q.room.roomId, at: Date.now() });
      q.phase = 'opening';
      render();
      return HYQZ.start(sn).then(function () {
        return qzPollOpen(sn);
      }).then(function (orderNo) {
        if (!orderNo) {
          q.phase = 'unknown';
          q.msg = '已下发开阀命令，但没有拿到订单号。请勿重复开启，先查询云端状态。';
          qzPersistOrder({ phase: 'ordering', snCode: sn, at: Date.now() });
          return null;
        }
        q.order = { orderNo: orderNo, snCode: sn, startedAt: Date.now() };
        q.phase = 'using';
        qzPersistOrder({ phase: 'using', orderNo: orderNo, snCode: sn, startedAt: q.order.startedAt, at: Date.now() });
        startTick();
        return bxSyncRecharge(true);
      });
    }).catch(function (e) {
      q.msg = (e && e.message) || '开阀失败';
      q.phase = 'ready';
    }).then(function () {
      q.busy = false;
      render();
    });
  }

  function qzStop() {
    var q = qzUI();
    if (S.demo) {
      if (!q.order) return;
      var now = Date.now();
      q.order.endedAt = now;
      q.order.consume = { consumeMoney: 0.36, consumeTime: Math.max(60, Math.round((now - (q.order.startedAt || now)) / 1000)), demo: true };
      q.busy = false;
      q.phase = 'done';
      q.msg = '演示模式：本次热水表洗浴已结束';
      render();
      return;
    }
    if (q.busy || !q.order || !q.order.orderNo) return;
    var sn = q.room && q.room.snCode;
    var no = q.order.orderNo;
    q.busy = true;
    q.phase = 'stopping';
    render();
    var closed = false;
    HYQZ.close(sn, no).then(function () {
      closed = true;
    }).catch(function () {
      return HYQZ.close(sn, no).then(function () { closed = true; }).catch(function (e2) {
        q.msg = (e2 && e2.message) || '结束请求没有成功，正在核对';
      });
    }).then(function () {
      q.phase = 'settling';
      render();
      var tries = 0;
      function step() {
        if (tries >= 20) return Promise.resolve(null);
        tries += 1;
        return HYQZ.consume(no).then(function (cons) {
          if (cons && (cons.consumeTime || cons.consumeMoney !== undefined)) return cons;
          return sleep(1800).then(step);
        }).catch(function () { return sleep(1800).then(step); });
      }
      return step();
    }).then(function (cons) {
      stopTick();
      q.order = Object.assign({}, q.order, { consume: cons, endedAt: Date.now() });
      q.phase = cons ? 'done' : 'unknown';
      if (!cons) {
        q.msg = '已提交结束，但云端还没返回消费明细。不要重复结束，稍后刷新即可。';
        qzPersistOrder({ phase: 'settling', orderNo: no, snCode: sn, startedAt: q.order.startedAt, at: Date.now() });
      } else {
        qzAddHistory(q, cons);
        qzClearOrder();
      }
    }).then(function () {
      return bxSyncRecharge(true);
    }).catch(function (e) {
      q.msg = (e && e.message) || '结束失败';
      q.phase = 'unknown';
      stopTick();
    }).then(function () {
      q.busy = false;
      render();
    });
  }

  function qzBack() {
    var q = qzUI();
    if (q.phase === 'using' || q.phase === 'opening' || q.phase === 'stopping' || q.phase === 'settling') {
      toast('正在洗浴，结束后再离开');
      return;
    }
    q.phase = 'idle';
    if (v6On()) {
      ui().screen = 'card';
      ui().card = 'qz16';
    } else {
      ui().screen = 'net';
      ui().card = '';
    }
    ui().netShowList = true;
    render();
  }

  /* ---------------- 扫码 ---------------- */

  function scan() {
    if (typeof nativeCall !== 'function') { toast('当前环境不支持扫码'); return; }
    nativeCall('scanQr').then(function (r) {
      if (!r || r.ok === false) throw new Error((r && r.msg) || '没有识别到二维码');
      var text = String(r.text || r.value || '').trim();
      if (!text) throw new Error('没有识别到二维码');
      return scanText(text);
    }).catch(function (e) {
      toast((e && e.message) || '扫码失败');
    });
  }

  async function scanText(raw) {
    var qzMac = qzMacFromQr(raw);
    if (qzMac) {
      try {
        if (HYQZ.ensureSession) await withTimeout(HYQZ.ensureSession(), 1500);
      } catch (eS) {}
      if (!qzLogged()) {
        ui().pendingScan = raw;
        requireLogin('bathvendor');
        return;
      }
      try {
        var dev = await HYQZ.device(qzMac);
        var room = roomFromQz(dev, qzMac);
        roomsUpsert(room);
        if (!v6On()) {
          ui().screen = 'net';
          ui().card = '';
        }
        openQzRoom(room);
      } catch (e) {
        toast((e && e.message) || '设备查询失败');
      }
      return;
    }
    var xlKey = '';
    try { xlKey = bathQrMac(raw); } catch (e2) {}
    if (xlKey) {
      if (!xlLogged()) {
        ui().pendingScan = raw;
        requireLogin('xl');
        return;
      }
      ui().provider = 'xl';
      if (v6On()) {
        ui().screen = 'card';
        ui().card = 'xl15';
      } else {
        ui().screen = 'net';
        ui().card = '';
      }
      ui().netShowList = true;
      try { bathV2ScanText(raw); } catch (e3) { toast('扫码处理失败'); }
      return;
    }
    var bare = String(raw || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
    if (/^[0-9A-F]{12}$/.test(bare)) {
      ui().qrPending = bare;
      ui().screen = 'qrPick';
      render();
      return;
    }
    toast('这不是洗浴设备码');
  }

  function qrPick(sys) {
    if (sys === 'bathvendor') {
      var mac = ui().qrPending;
      ui().qrPending = '';
      if (!mac) { ui().screen = 'deck'; render(); return; }
      scanText('KLCXKJ-Water,M,' + mac);
      return;
    }
    ui().msg = '示例楼请扫设备屏幕上的完整二维码';
    toast(ui().msg);
    render();
  }

  function cancelQr() {
    ui().qrPending = '';
    ui().msg = '';
    ui().screen = 'deck';
    render();
  }

  function rememberXlRoom(dev, raw) {
    try {
      var room = null;
      try { room = bathSelectedRoom(); } catch (e) {}
      if (!room || !room.REDACTEDId) return;
      var r = roomFromXl(room, null);
      r.lastRaw = String(raw || '');
      r.deviceName = (dev && (dev.deviceName || dev.name)) || r.deviceName || '';
      r.source = 'scan';
      roomsUpsert(r);
    } catch (e2) {}
  }

  /* ---------------- 生命周期 ---------------- */

  function withTimeout(p, ms) {
    return Promise.race([
      Promise.resolve(p).catch(function () { return null; }),
      sleep(ms || 1500)
    ]);
  }

  function onOpen() {
    /* 从缴费页返回：恢复到刚才点“充值”的概览页。 */
    var u0 = ui();
    u0.rechargeBusy = '';
    if (u0.rechargeBack && Date.now() - Number(u0.rechargeBack) < 600000) {
      u0.rechargeBack = 0;
      u0.screen = 'card';
      u0.card = 'overview';
    }
    /* 进入洗浴页就先在后台取余额，不等待、不打断页面。 */
    try { bxBackgroundBalance(); } catch (eBal) {}
    var tasks = [];
    try {
      tasks.push(withTimeout(HYQZ.ensureSession ? HYQZ.ensureSession() : null, 1500));
    } catch (e) {}
    try {
      if (xlLogged() && (!S.bath.txAt || Date.now() - Number(S.bath.txAt) > 60000)) {
        tasks.push(withTimeout(bathWallet(), 5000));
      }
    } catch (e2) {}
    return Promise.all(tasks).then(function () {
      try {
        HYQZ.onExpire(function () {
          try { toast('示例楼账号登录已过期，请重新登录'); } catch (e) {}
          try { renderBathLogin(); } catch (e2) {}
        });
      } catch (e) {}
      try { migrateRooms(); } catch (e) {}
      return withTimeout(qzLoadOrder(), 1200).then(function (o) {
        if (!o || !o.snCode) return null;
        var q = qzUI();
        var rooms = roomsFor('bathvendor');
        q.room = rooms.filter(function (r) { return r.snCode === o.snCode; })[0] || {
          id: 'bathvendor|' + o.snCode, system: 'bathvendor', snCode: o.snCode,
          title: '示例楼栋 ' + (o.roomId ? ('房号 ' + o.roomId) : '热水表')
        };
        ui().provider = 'bathvendor';
        ui().screen = 'net';
        ui().netShowList = true;
        if (o.phase === 'using') {
          q.order = { orderNo: o.orderNo, snCode: o.snCode, startedAt: o.startedAt || Date.now() };
          q.phase = 'using';
          startTick();
        } else {
          q.phase = 'unknown';
          q.msg = '上次的订单没有确认结束，请先查询云端状态，不要重复开启。';
          q.order = { orderNo: o.orderNo, snCode: o.snCode, startedAt: o.startedAt || 0 };
        }
        return null;
      });
    }).catch(function () {});
  }

  /* ---------------- 导出 ---------------- */

  // 可回退开关：window.__HY_BATH_V3__ = false 时走原 V2 渲染（自动化测试与线上回滚都用它）。
  window.bathV3Active = function () { return window.__HY_BATH_V3__ !== false; };
  window.bathV3LoggedIn = loggedIn;
  window.bathV3RenderLogin = function (box) {
    if (window.__HY_BATH_V6__ !== false) return render();
    return renderLogin(box || $('bathLoginBox'));
  };
  window.bathV3Render = render;
  window.bathV3OnOpen = onOpen;
  window.bathV3RememberXlRoom = rememberXlRoom;
  window.bathV3OpenCard = bxOpenCard;
  window.bathV3CloseCard = bxCloseCard;
  window.bathV3ScanHere = bxScanHere;
  window.bathV3BleInit = bxBleInit;
  window.bathV3BleInitCancel = bxBleInitCancel;
  window.bathV3CancelTransition = bxCancelTransition;
  window.bathV3LeaveEnding = bxLeaveEnding;
  window.bathV3ShowEnding = bxShowEnding;
  window.bathV3TransitionStage = bxTransitionStage;
  window.bathV3EndNow = bxEndLive;
  window.bathV3BleStartTimeout = bxBleStartTimeout;
  window.bathV3NeedsInit = bxNeedsInit;
  window.bathV3InitState = bxBleInitState;
  window.bathV3UsePreflight = bxBleUsePreflight;
  window.bathV3InitRestore = bxInitBackupRestore;
  window.bathV3HelpClose = bxHelpClose;
  window.bathV3BillDone = bxBillDone;
  window.bathV3CardStart = bxStartKind;
  window.bathV3LiveKind = bxLiveKind;
  window.bathV3BillData = bxBillData;
  window.bathV3CloseRec = bxCloseRec;

  window.bathV3Go = go;
  window.bathV3Provider = setProvider;
  window.bathV3Branch = switchBranch;
  window.bathV3ManualRoom = manualRoom;
  window.bathV3RoomStart = roomSlideStart;
  window.bathV3Recharge = recharge;
  window.bathV3OpenRoom = openRoom;
  window.bathV3DeleteRoom = deleteRoom;
  window.bathV3BleStartUse = bleStartUse;
  window.bathV3BleCancel = bleCancel;
  window.bathV3BleChangeRoom = bleChangeRoom;
  window.bathV3Scan = scan;
  window.bathV3ScanText = scanText;
  window.bathV3ScanFab = scanFab;
  window.bathV3PagerBind = pagerBind;
  window.bathV3PagerTo = pagerTo;
  window.bathV3QrPick = qrPick;
  window.bathV3Pick = qrPick;
  window.bathV3PickCancel = cancelQr;
  window.bathV3CancelQr = cancelQr;
  window.bathV3LoginSys = loginSys;
  window.bathV3XlLogin = xlLogin;
  window.bathV3QzSend = qzSend;
  window.bathV3QzLogin = qzLogin;
  window.bathV3QzStart = qzStart;
  window.bathV3QzStop = qzStop;
  window.bathV3QzRefresh = qzRefresh;
  window.bathV3QzBack = qzBack;
  window.bathV3BleLogin = bleLogin;
  window.bathV3QzLoginNow = qzLoginNow;
  window.bathV3Back = back;
  window.bathV3RecDetail = openRecDetail;
  window.bathV3RecList = bxOpenRecList;
  window.bathV3RecHome = bxCloseRec;
  window.bathV3RecBack = back;
  window.bathV3RefreshWallet = refreshWallet;
  window.bathV3ResumeAfterLogin = resumeAfterLogin;
  window.bathV3Help = bxToggleHelp;
  window.bathV3Rooms = roomsLoad;
  window.bathV3RoomsFor = roomsFor;
  window.bathV3Ui = ui;
  window.bathV3QzMac = qzMacFromQr;
})();
