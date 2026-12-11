/* 校园事务台 · 缴费模块（按需加载）
 *
 * 首屏只保留缴费状态读取和账号/命名小工具；学杂费、生活缴费、
 * 空调电费、订单记录等页面在用户真正进入缴费时才加载本文件。
 * 本文件与 app.js 共享全局作用域，发行构建由 build.ps1 一起压缩。
 */
'use strict';
/* ---------------- 缴费 ---------------- */
function payHdr() {
  return {
    'userToken': S.pay.token || S.pay.anon || '',
    'version': '1.0.0', 'timestamp': String(Date.now()), 'nonce': rand16(),
    'X-Guest-Key': payGuestId(), 'X-Device-Id': payDeviceId(), 'agencyNm': PAY_AGENCY,
    'Content-Type': 'application/json;charset=UTF-8',
    'Origin': 'https://finance.campus.invalid', 'Referer': 'https://finance.campus.invalid/REDACTED/'
  };
}
async function payReq(method, path, body, params) {
  let url = PAY_BASE + path;
  if (params) {
    const q = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    }).join('&');
    if (q) url += '?' + q;
  }
  const r = await http(method, url, payHdr(),
    method === 'POST' ? JSON.stringify(body || {}) : '', false);
  try { return JSON.parse(r.body || '{}'); }
  catch (e) { throw new Error('缴费平台返回异常'); }
}
/* 非税平台把“时间戳过期/请求重复”也放在 code 里返回，界面只给一句
   “URL请求过期”用户无法判断原因。这里换成可执行的提示。 */
function payFailMsg(j, fallback) {
  const code = String((j && j.code) || '');
  if (code === '2004114') {
    return '缴费平台提示请求已过期。请把手机时间设为“自动”后再试';
  }
  if (code === '2004113') {
    return '缴费请求重复，请等几秒再试（不要连续点）';
  }
  return (j && (j.msg || j.message)) || fallback || '缴费平台返回异常';
}
async function payAnon() {
  if (S.pay.anon) return;
  const j = await payReq('POST', '/REDACTED_API_PATH', {});
  if (!j.userToken) throw new Error(payFailMsg(j, '缴费会话初始化失败'));
  S.pay.anon = j.userToken;
  savePayState();
}
async function payCaptcha() {
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await payAnon();
      const j = await payReq('GET', '/REDACTED_API_PATH', null,
        { type: 'h5_login', firstRequired: 'true' });
      const id = j && j.data && j.data.id;
      if (!id) throw new Error(payFailMsg(j, '获取验证码失败'));
      const img = await http('GET', PAY_BASE + '/REDACTED_API_PATH' + id + '.gif', payHdr(), '', true);
      return { id: id, img: 'data:' + ((img.type || 'image/gif').split(';')[0]) + ';base64,' + (img.b64 || '') };
    } catch (e) {
      last = e;
      // 匿名令牌也会过期：清掉重新拿一次
      S.pay.anon = '';
      savePayState();
      await new Promise(function (r) { setTimeout(r, 500); });
    }
  }
  throw last || new Error('获取验证码失败');
}
async function payLogin(capId, code, captchaVerification) {
  requirePayIdentity();
  const body = {
    agencyNm: PAY_AGENCY, openid: '',
    username: sm2.doEncrypt(payAccount(), PAY_PUB, 1),
    xm: sm2.doEncrypt(payName(), PAY_PUB, 1),
    captchaId: capId, captchaCode: code
  };
  if (captchaVerification) body.captchaVerification = captchaVerification;
  const j = await payReq('POST', '/REDACTED_API_PATH', body);
  // 成功时校方返回 HTTP 201 + userToken，不带 success 字段；
  // 失败才带 success:false。判据用 userToken。
  if (!j.userToken) {
    /* 校方风控要求补充滑块验证（2302008/2302009）。这里不能在后台
       或别的页面突然弹窗；可见登录流程会拉出滑块，完成后带
       captchaVerification 重新提交同一份验证码。 */
    if (!captchaVerification && paySliderRequired(j) &&
        !S.pay.silentBusy && !S.pay.openidBusy) {
      paySliderShow(capId, code);
      const err = new Error('请完成安全验证');
      err.slider = true;
      throw err;
    }
    throw new Error(payFailMsg(j, '查询失败'));
  }
  S.pay.token = j.userToken;
  S.pay.openid = j.openid || '';
  S.pay.user = { name: j.xm || payName(), account: j.xh || payAccount(),
    clazz: j.bjmc || '', dorm: '' };
  savePayState();
  try { paySaveSession(); } catch (e) {}
  try { payFetchBankCard(true); } catch (e) {}
  scheduleSaveCookies();
  try { autoLoginNoteOk('pay'); } catch (e) {}
  try { if (typeof accountRememberCurrent === 'function') accountRememberCurrent(); } catch (e) {}
  return paySummary();
}

/* ---------------- 学杂费 7 天会话复用 ----------------
 * 校方登录返回的 userToken/openid 只在加密的原生存储里保存 7 天，
 * 不写普通 localStorage；同一学号下次启动直接恢复，避免重复登录
 * 和重复验证码请求触发风控。身份变化、退出、会话失效时立即删除。
 */
const PAY_SESSION_TTL = 7 * 24 * 3600 * 1000;
function paySessionKey() {
  const sid = String(payAccount() || '').replace(/[^0-9A-Za-z_-]/g, '');
  return sid ? 'pay_session_' + sid : '';
}
async function paySaveSession() {
  if (S.demo || !HAS_BRIDGE || !S.pay || !S.pay.token) return;
  const key = paySessionKey();
  if (!key) return;
  try {
    await nativeCall('save', key, JSON.stringify({
      v: 1,
      sid: String(payAccount() || ''),
      token: S.pay.token,
      openid: S.pay.openid || '',
      user: S.pay.user || {},
      at: Date.now()
    }));
  } catch (e) {}
}
async function payRestoreSession() {
  if (S.demo || !HAS_BRIDGE || !S.pay || S.pay.token) return !!S.pay && !!S.pay.token;
  if (!payHasIdentity()) return false;
  const key = paySessionKey();
  if (!key) return false;
  try {
    const r = await nativeCall('load', key);
    const d = JSON.parse(r && r.value || '{}');
    if (!d || !d.token || String(d.sid || '') !== String(payAccount() || '')) return false;
    if (!d.at || Date.now() - Number(d.at) > PAY_SESSION_TTL) {
      payClearSession();
      return false;
    }
    S.pay.token = String(d.token);
    S.pay.openid = String(d.openid || '');
    S.pay.user = d.user && typeof d.user === 'object' ? d.user : {
      name: payName(), account: payAccount(), clazz: '', dorm: ''
    };
    return true;
  } catch (e) {
    return false;
  }
}
function payClearSession() {
  if (!HAS_BRIDGE) return;
  const key = paySessionKey();
  if (key) try { nativeCall('save', key, '').catch(function () {}); } catch (e) {}
  payBankCardClear();
}
/* paystep 直接进入时先验一次会话；网络异常不误删，只有校方明确说失效才清。 */
async function payRestoreSessionForOpen() {
  if (!await payRestoreSession()) return false;
  try {
    const j = await payReq('POST', '/REDACTED_API_PATH',
      { payStatus: '2', openid: S.pay.openid });
    if (j && j.success) return true;
    const msg = payFailMsg(j, '登录已过期');
    if (!/登录|过期|失效|token|未授权|认证|重新登录|验证码/i.test(msg)) return true;
  } catch (e) {
    // 网络异常视为暂时无法验证，保留会话让后续页面重试。
    return true;
  }
  S.pay.token = '';
  S.pay.openid = '';
  savePayState();
  payClearSession();
  return false;
}

/* ---------------- 校方滑块安全验证 ----------------
 * 学杂费登录连续失败/触发风控后，doQuery 会返回 2302008/2302009
 * “请完成安全验证”。官方 H5 用 AES-ECB(secretKey) 加密滑块坐标，
 * check 成功后再把 token---pointJson 加密成 captchaVerification 重交。
 */
let paySliderState = null;

function paySliderRequired(j) {
  const code = String((j && j.code) || '');
  if (code === '2302008' || code === '2302009') return true;
  return /安全验证/.test(String((j && (j.msg || j.detailMsg)) || ''));
}
async function paySliderReq(method, path, body) {
  await payAnon();
  const hdr = payHdr();
  // 登录阶段优先用匿名令牌；过期 token 会让 slider/create 直接失败。
  hdr.userToken = S.pay.anon || S.pay.token || '';
  const r = await http(method, PAY_BASE + path, hdr,
    method === 'POST' ? JSON.stringify(body || {}) : '', false);
  try { return JSON.parse(r.body || '{}'); }
  catch (e) { throw new Error('安全验证服务返回异常'); }
}
function paySliderEncrypt(text, key) {
  if (!window.CryptoJS || !CryptoJS.AES) throw new Error('安全验证组件未加载，请重试');
  return CryptoJS.AES.encrypt(text, CryptoJS.enc.Utf8.parse(key), {
    mode: CryptoJS.mode.ECB, padding: CryptoJS.pad.Pkcs7
  }).toString();
}
function paySliderSetMsg(text, ok) {
  const el = $('psMsg');
  if (el) { el.textContent = text || ''; el.className = 'ps-msg' + (ok ? ' ok' : ''); }
}
function paySliderUnbind(st) {
  (st && st.handlers || []).forEach(function (h) {
    try { h[0].removeEventListener(h[1], h[2], h[3]); } catch (e) {}
  });
  if (st) st.handlers = [];
}
function paySliderPaint() {
  const st = paySliderState;
  if (!st || !st.challenge || !st.track || !st.handle || !st.piece) return;
  const travel = Math.max(0, st.track.clientWidth - st.handle.offsetWidth);
  st.handle.style.transform = 'translateX(' + st.position + 'px)';
  const wrap = $('psImage');
  const imgW = wrap && wrap.clientWidth || st.challenge.imageWidth;
  const pieceW = imgW * st.challenge.jigsawWidth / st.challenge.imageWidth;
  const maxLeft = Math.max(0, imgW - pieceW);
  st.piece.style.width = (st.challenge.jigsawWidth / st.challenge.imageWidth * 100) + '%';
  st.piece.style.left = (travel > 0 ? st.position / travel * maxLeft : 0) + 'px';
}
function paySliderBind(st) {
  let dragging = false, startX = 0, startPos = 0, lastTouchAt = 0;
  const add = function (target, ev, fn, opt) {
    target.addEventListener(ev, fn, opt);
    st.handlers.push([target, ev, fn, opt]);
  };
  const down = function (clientX, e) {
    if (!st.challenge || st.loading || st.checking) return;
    if (e && e.cancelable) e.preventDefault();
    dragging = true; startX = clientX; startPos = st.position;
  };
  const move = function (clientX, e) {
    if (!dragging) return;
    const travel = Math.max(0, st.track.clientWidth - st.handle.offsetWidth);
    st.position = Math.max(0, Math.min(travel, startPos + clientX - startX));
    if (e && e.cancelable) e.preventDefault();
    paySliderPaint();
  };
  const up = function () {
    if (!dragging) return;
    dragging = false;
    if (st.position > 2) paySliderCheck();
    else paySliderSetMsg('请拖动滑块到缺口位置');
  };
  add(st.handle, 'touchstart', function (e) {
    lastTouchAt = Date.now();
    if (e.touches && e.touches[0]) down(e.touches[0].clientX, e);
  }, { passive: false });
  add(st.handle, 'mousedown', function (e) {
    if (Date.now() - lastTouchAt < 500) return;
    down(e.clientX, e);
  });
  add(document, 'touchmove', function (e) {
    if (e.touches && e.touches[0]) move(e.touches[0].clientX, e);
  }, { passive: false });
  add(document, 'mousemove', function (e) {
    if (Date.now() - lastTouchAt < 500) return;
    move(e.clientX, e);
  });
  add(document, 'touchend', function () { up(); });
  add(document, 'mouseup', function () {
    if (Date.now() - lastTouchAt < 500) return;
    up();
  });
}
function paySliderClose() {
  const st = paySliderState;
  paySliderUnbind(st);
  const el = $('psOverlay');
  if (el) el.remove();
  paySliderState = null;
}
function paySliderCancel() {
  paySliderClose();
  toast('已取消安全验证');
}
function paySliderRefresh() {
  if (!paySliderState || paySliderState.checking) return;
  paySliderLoad('');
}
async function paySliderLoad(msg) {
  const st = paySliderState;
  if (!st) return;
  paySliderUnbind(st);
  st.challenge = null; st.position = 0; st.loading = true; st.checking = false;
  st.handlers = [];
  const stage = $('psStage');
  if (stage) stage.innerHTML = '<div class="ps-spin"><i></i>正在加载验证图片…</div>';
  paySliderSetMsg(msg || '拖动滑块完成拼图，验证通过后自动继续登录');
  try {
    const j = await paySliderReq('POST', '/REDACTED_API_PATH', {});
    const d = j && j.data || {};
    if (!j.success || !d.token || !d.secretKey || !d.originalImageBase64 ||
        !d.jigsawImageBase64 || !(Number(d.imageWidth) > Number(d.jigsawWidth))) {
      throw new Error(j.msg || '验证图片加载失败');
    }
    if (paySliderState !== st) return;
    st.challenge = d; st.loading = false;
    stage.innerHTML = '<div class="ps-image" id="psImage">' +
      '<img class="ps-bg" alt="" src="data:image/png;base64,' + d.originalImageBase64 + '">' +
      '<img class="ps-piece" id="psPiece" alt="" src="data:image/png;base64,' + d.jigsawImageBase64 + '">' +
      '</div><div class="ps-track" id="psTrack"><span>拖动滑块完成拼图</span>' +
      '<button class="ps-handle" id="psHandle" type="button" aria-label="拖动滑块">»</button></div>';
    st.track = $('psTrack'); st.handle = $('psHandle'); st.piece = $('psPiece');
    paySliderBind(st);
    paySliderPaint();
  } catch (e) {
    if (paySliderState !== st) return;
    st.loading = false;
    if (stage) stage.innerHTML = '<div class="ps-spin">验证图片加载失败，请点下方刷新</div>';
    paySliderSetMsg(e.message || '验证图片加载失败，请刷新重试');
  }
}
async function paySliderCheck() {
  const st = paySliderState;
  if (!st || !st.challenge || st.checking || st.loading) return;
  const travel = Math.max(0, st.track.clientWidth - st.handle.offsetWidth);
  if (!travel) return;
  if (st.position < 2) { paySliderSetMsg('请拖动滑块到缺口位置'); return; }
  st.checking = true;
  if (st.handle) st.handle.disabled = true;
  paySliderSetMsg('正在验证…');
  const c = st.challenge;
  const x = Number((st.position / travel * (c.imageWidth - c.jigsawWidth)).toFixed(2));
  const point = JSON.stringify({ x: x, y: 5 });
  try {
    const pointJson = paySliderEncrypt(point, c.secretKey);
    const j = await paySliderReq('POST', '/REDACTED_API_PATH',
      { token: c.token, pointJson: pointJson });
    if (!j.success) throw new Error(j.msg || '验证失败，请重新拖动');
    const verification = paySliderEncrypt(c.token + '---' + point, c.secretKey);
    const capId = st.capId, code = st.code;
    paySliderClose();
    payLoginAfterSlider(capId, code, verification);
  } catch (e) {
    if (paySliderState !== st) return;
    st.checking = false;
    if (st.handle) st.handle.disabled = false;
    await paySliderLoad((e.message || '验证失败') + '，请重新拖动');
  }
}
async function payLoginAfterSlider(capId, code, verification) {
  if (!S.pay) return;
  S.pay.loginBusy = true;
  S.pay.loginAt = Date.now();
  try {
    await payLogin(capId, code, verification);
    toast('缴费数据已更新');
    try { await netAirResumeAfterPay(); } catch (e) {}
    try {
      if (typeof netElecResumeAfterPay === 'function') await netElecResumeAfterPay();
    } catch (e) {}
  } catch (e) {
    toast('安全验证后登录失败：' + (e.message || '请重试'));
    try { await payRefreshCaptcha(); } catch (x) {}
  } finally {
    S.pay.loginBusy = false;
    S.pay.loginAt = 0;
  }
}
function paySliderShow(capId, code) {
  paySliderClose();
  paySliderState = {
    capId: capId, code: code, challenge: null, position: 0,
    loading: true, checking: false, handlers: []
  };
  const el = document.createElement('div');
  el.className = 'ps-overlay';
  el.id = 'psOverlay';
  el.innerHTML = '<div class="ps-sheet" role="dialog" aria-modal="true" aria-label="安全验证">' +
    '<div class="ps-head"><strong>请完成安全验证</strong>' +
    '<button class="ps-close" type="button" onclick="paySliderCancel()" aria-label="关闭安全验证">×</button></div>' +
    '<div id="psStage"></div><div class="ps-msg" id="psMsg"></div>' +
    '<div class="ps-foot"><button class="ps-refresh" type="button" onclick="paySliderRefresh()">刷新验证图片</button></div></div>';
  document.body.appendChild(el);
  paySliderLoad('');
}
async function paySummary() {
  const unpaid = await payReq('POST', '/REDACTED_API_PATH',
    { payStatus: '2', openid: S.pay.openid });
  if (!unpaid.success) {
    const msg = payFailMsg(unpaid, '登录已过期');
    /* 只有真正的登录/会话问题才清 token；网络抖动、请求过快、时钟偏差
       不应把仍然有效的会话清掉，否则会反复重登触发校方风控。 */
    if (/登录|过期|失效|token|未授权|认证|重新登录|验证码/i.test(msg)) {
      S.pay.token = ''; savePayState(); payClearSession();
    }
    throw new Error(msg);
  }
  const paid = await payReq('POST', '/REDACTED_API_PATH',
    { payStatus: '1', openid: S.pay.openid });
  let cats = [];
  try {
    const c = await payReq('GET', '/REDACTED_API_PATH');
    cats = (c.data || []).map(function (x) { return { dm: x.sflxdm, name: x.sflxmc }; });
  } catch (e) {}
  function norm(x) {
    return { code: x.nonTaxPayCode, due: Number(x.dueAmt || 0), paid: Number(x.paidAmt || 0),
      status: x.payStatus, time: x.sqsj || '' };
  }
  const ul = ((unpaid.data || {}).list || []).map(norm);
  const pl = ((paid.data || {}).list || []).map(norm);
  const d = {
    user: S.pay.user, unpaid: ul, paid: pl,
    unpaid_total: ul.reduce(function (a, x) { return a + x.due; }, 0),
    paid_total: pl.reduce(function (a, x) { return a + x.paid; }, 0),
    categories: cats, kjnd: new Date().getFullYear(),
    updated: new Date().toLocaleString('zh-CN', { hour12: false })
  };
  S.pay.data = d;
  // 记录必须落盘：下次进入学杂费页直接显示上次记录，不再先转圈等网络。
  savePayState();
  renderPay(); renderStats();
  return d;
}
/* 学杂费首页：进入后直接读取并显示记录，不再让用户先点“查询学杂费”。
   读取期间只在校方卡片内显示加载；失败也留在卡片内并给“重新查询”。 */
function renderSfHome(msg, loading) {
  const box = $('payBox');
  if (!box) return;
  const nm = payName() || '同学';
  const meta = [maskAccount(payAccount()), (S.profile && S.profile.clazz) || '']
    .filter(Boolean).join(' · ');
  box.innerHTML =
    '<div class="net-id-strip"><div class="nid-main">' +
    '<span class="k">缴费账户</span><b class="secret">' + esc(nm) + '</b>' +
    '<small class="secret">' + esc(meta || '登录后读取学杂费记录') + '</small>' +
    '</div><button class="net-refresh" onclick="onPayOpen()">刷新</button></div>' +
    '<div class="card"><div class="card-head"><h3>学杂费</h3>' +
    '<span class="cap">学费 · 住宿费 · 教材费</span></div>' +
    (loading
      ? '<div class="sf-loading"><i aria-hidden="true"></i><span>正在读取学杂费记录…</span></div>'
      : '') +
    '<p class="tip" id="sfHomeMsg">' + (loading ? '' :
      esc(msg || '暂时没有读到学杂费记录。')) + '</p>' +
    '<div class="row"><button class="btn' + (loading ? '' : ' pri') +
      '" id="sfQueryBtn" onclick="payQueryNow()"' + (loading ? ' disabled' : '') + '>' +
      (loading ? '正在读取…' : '重新查询') + '</button></div></div>';
  renderStats();
}
async function payQueryNow() {
  if (S.pay.homeLoading) return;
  await onPayOpen();
}
/* 缴费卡片是否已经有可显示的内容。切换生活缴费/学杂费会先清空 payBox，
 * 如果此时后台查询还在跑，不能直接 return，否则页面会变成一片空白。 */
function payBoxRendered() {
  const box = $('payBox');
  if (!box) return false;
  return !!(box.querySelector('.pay-hero, #payCapImg, #sfQueryBtn, .net-id-strip'));
}
function payRenderRunningState() {
  // 自动登录期间不暴露验证码图片和输入框。
  renderPayAutoProgress('正在自动验证并读取缴费记录…');
}
async function onPayOpen() {
  // token 过期时只要有缴费姓名/学号仍直接进入查询流程，不退回未登录页。
  if (!payLoggedIn() && !payHasIdentity()) { renderPayGuest(); return; }
  if (S.pay.data) {
    const cachedAcc = String((S.pay.data.user && S.pay.data.user.account) || '');
    if (cachedAcc && cachedAcc === String(payAccount() || '')) { renderPay(); return; }
    // 本机缴费账号变了：旧记录不能继续显示给新账号。
    S.pay.data = null; S.pay.token = ''; S.pay.openid = ''; S.pay.cap = null;
    savePayState();
  }
  if (S.pay.homeLoading) {
    if (!payBoxRendered()) payRenderRunningState();
    return;
  }
  // 已经有一次可见的缴费查询在跑：保住正在显示的验证码；如果卡片被
  // 模式切换清空了，就补回验证码或加载卡，绝不能留空白。
  if (S.pay.loginBusy) {
    // 旧缓存曾把 loginBusy=true 落盘；这种没有本次运行起始时间的 busy
    // 是遗留标志，直接清掉，否则永远不会有异步任务来重置它。
    if (!S.pay.loginAt || Date.now() - Number(S.pay.loginAt) > 120000) {
      S.pay.loginBusy = false;
      S.pay.loginAt = 0;
    } else {
      if (!payBoxRendered()) payRenderRunningState();
      return;
    }
  }
  const modeAt = S.payMode;
  S.pay.homeLoading = true;
  renderSfHome('', true);
  try {
    // 先尝试恢复加密保存的 7 天会话；有效就直接读记录，不再登录取码。
    if (!S.pay.token) {
      try { await payRestoreSession(); } catch (e) {}
    }
    if (S.pay.token) {
      try {
        await paySummary();
        return;
      } catch (e) {
        const m = netFriendlyErr(e) || e.message || '';
        if (!/登录|过期|失效|token|未授权|认证|重新登录|验证码/i.test(m)) throw e;
        S.pay.token = '';
        S.pay.openid = '';
        savePayState();
        payClearSession();
      }
    }
    // 后台静默续期（paySilentLogin）不再占用 loginBusy，也不再让用户
    // 等它结束：进入学杂费立刻走可见的验证码流程，图片一拿到就显示。
    await payAutoLogin();
  } catch (e) {
    if (S.payMode !== modeAt || currentPageId() !== 'pay') return;
    const msg = netFriendlyErr(e);
    if (/登录|过期|失效|token|未授权|认证|重新登录|验证码/i.test(msg)) {
      S.pay.token = '';
      savePayState();
      payClearSession();
    }
    renderSfHome(msg, false);
  } finally { S.pay.homeLoading = false; }
}

function payListHtml() {
  const d = S.pay.data;
  if (!d) return '';
  const ul = d.unpaid || [], pl = d.paid || [];
  const list = (S.pay.tab === 'unpaid' ? ul : pl).map(function (x) {
    // 待缴记录直接进确认单：原来“记录 → 明细 → 再去缴费”多了一屏，
    // 明细已经包含在确认单里，取消那一跳。
    const tap = Number(x.status) === 1
      ? "payDetail('" + esc(x.code) + "')"
      : "payOpenFlow('" + esc(x.code) + "')";
    return '<div class="pay-rec" onclick="' + tap + '">' +
      '<div><div class="when">' + esc(x.time) + '</div><div class="code">' + esc(x.code) + '</div></div>' +
      '<span class="pay-st ' + (x.status == 1 ? 'ok' : 'wait') + '">' + (x.status == 1 ? '已缴' : '待缴') + '</span>' +
      '<div class="amt">¥' + money(x.status == 1 ? x.paid : x.due) + '</div></div>';
  }).join('');
  return list || ('<div class="card"><div class="empty">' +
    (S.pay.tab === 'unpaid' ? '当前没有待缴项目' : '还没有缴费记录') +
    '<div class="empty-actions"><button class="btn pri" onclick="refreshPayData()">刷新缴费数据</button>' +
    (S.pay.tab === 'unpaid' ? '<button class="btn" onclick="paySetTab(\'paid\')">看缴费记录</button>' : '') +
    '</div></div></div>');
}
function renderPay() {
  const d = S.pay.data;
  if (!d) return;
  const ul = d.unpaid || [], pl = d.paid || [];
  const box = $('payBox');
  box.innerHTML =
    '<div class="pay-hero"><div class="k">已缴合计</div><div class="big secret">¥' + money(d.paid_total) + '</div>' +
    '<div class="who secret">' + esc(d.user.name) + ' · ' + esc(maskAccount(d.user.account)) + '<br>' +
    esc([d.user.clazz, d.user.dorm].filter(Boolean).join(' · ')) + '</div>' +
    '<div class="done">' + (ul.length ? '待缴 ' + ul.length + ' 笔 · ¥' + money(d.unpaid_total) : '✓ 本学年已结清') + '</div></div>' +
    '<div class="pay-tabs"><button class="pay-tab ' + (S.pay.tab === 'unpaid' ? 'on' : '') +
    '" onclick="paySetTab(\'unpaid\')">待缴 ' + ul.length + '</button>' +
    '<button class="pay-tab ' + (S.pay.tab === 'paid' ? 'on' : '') +
    '" onclick="paySetTab(\'paid\')">记录 ' + pl.length + '</button></div>' +
    '<div class="pay-cats">' + (d.categories || []).map(function (c) {
      return '<span class="pay-cat">' + esc(c.name) + '</span>';
    }).join('') + '</div>' +
    '<div class="pay-list" id="payList">' + payListHtml() + '</div>';
  motionSwapContent(box);
}
// 待缴/记录切换只换列表，不重建整块内容：滑块才能真的从左边滑到右边。
function paySetTab(kind) {
  if (!S.pay.data || S.pay.tab === kind) return;
  S.pay.tab = kind;
  const box = $('payBox');
  const tabs = box && box.querySelector('.pay-tabs');
  const host = box && box.querySelector('#payList');
  if (!tabs || !host) { renderPay(); return; }
  [].slice.call(tabs.querySelectorAll('.pay-tab')).forEach(function (b, i) {
    b.classList.toggle('on', (i === 0) === (kind === 'unpaid'));
  });
  host.innerHTML = payListHtml();
  motionSwapContent(host);
  scheduleSlidingTabs();
}
async function refreshPayData() {
  loading(true, '正在刷新缴费数据…');
  try { await paySummary(); toast('缴费数据已刷新'); }
  catch (e) { toast('刷新失败：' + e.message); }
  finally { loading(false); }
}

function renderPayLogin(cap, msg, manual) {
  const showCap = !!(manual && cap && cap.img);
  const ready = !!payName().trim() && !!payAccount().trim();
  $('payBox').innerHTML =
    '<div class="card"><h3>查询校内缴费</h3>' +
    '<p class="tip secret">缴款人 ' + esc(payName() || '未填写') + ' · 学号 ' + esc(payAccount() || '未填写') + '</p>' +
    (ready ? '<p class="tip">' + (showCap
      ? '自动识别没有通过，请照图片输入 4 位验证码；看不清就点图片换一张。验证码只提交给校方。'
      : '验证码由校方生成并校验。应用会先尝试本机自动识别；识别不确定时会显示图片让你手动输入。') + '</p>'
      : '<p class="tip" style="color:#b46a00">还没有填写缴费姓名和学号。请先到「我的 → 账号 → 缴费账号」填写，再回来查询。</p>') +
    (showCap ? '<div class="cap-row pay-cap-row"><input id="payCapCode" maxlength="6" inputmode="text" ' +
      'autocomplete="off" placeholder="图片验证码"><img id="payCapImg" src="' + esc(cap.img) + '" ' +
      'onclick="payRefreshCaptcha()" alt="验证码"></div>' : '') +
    '<div class="tip" style="color:#b46a00" id="payLoginMsg">' + esc(msg || (cap ? '正在后台自动识别…' : '')) + '</div>' +
    '<div class="row">' + (!ready
      ? '<button class="btn pri" onclick="openPage(\'me-account\')">去填写缴费账号</button>'
      : (showCap
        ? '<button class="btn pri" id="payLoginBtn" onclick="payManualLogin()">提交验证码</button>' +
          '<button class="btn" onclick="payRefreshCaptcha()">换一张</button>'
        : '<button class="btn pri" id="payLoginBtn" onclick="payAutoLogin()">自动查询</button>')) +
    '<button class="btn" onclick="onPayOpen()">重新进入</button></div></div>';
  S.pay.cap = cap || null;
}
async function payRefreshCaptcha() {
  await payStopSilentLogin();
  if (S.pay.loginBusy) return;
  loading(true, '正在获取验证码…');
  try {
    const cap = await payCaptcha();
    renderPayLogin(cap, '请输入图片中的验证码', true);
    const inp = $('payCapCode'); if (inp) setTimeout(function () { try { inp.focus(); } catch (e) {} }, 120);
  } catch (e) {
    toast('验证码获取失败：' + e.message);
  } finally { loading(false); }
}
async function payManualLogin() {
  await payStopSilentLogin();
  const cap = S.pay.cap;
  const inp = $('payCapCode');
  const code = String((inp && inp.value) || '').trim();
  if (!cap || !cap.id) { toast('验证码已过期，请换一张'); return; }
  if (!/^[A-Za-z0-9]{4,6}$/.test(code)) { toast('请输入图片中的验证码'); return; }
  if (S.pay.loginBusy) return;
  S.pay.loginBusy = true;
  S.pay.loginAt = Date.now();
  loading(true, '正在向校方提交验证码…');
  try {
    await payLogin(cap.id, code);
    toast('缴费数据已更新');
    await netAirResumeAfterPay();
    try { await netElecResumeAfterPay(); } catch (e) {}
  } catch (e) {
    if (e && e.slider) return;
    if (!/验证码/.test(e.message || '')) {
      flowFail('pay_login', '缴费登录失败：' + (e.message || '请检查姓名、学号或验证码'),
        { phase: 'captcha-submit' });
    }
    toast('登录失败：' + (e.message || '请检查姓名、学号或验证码'));
    S.pay.loginBusy = false;
    await payRefreshCaptcha();
  } finally {
    S.pay.loginBusy = false;
    S.pay.loginAt = 0;
    loading(false);
  }
}
async function refreshPayCap() { return payAutoLogin(); }
async function submitPayLogin() { return payAutoLogin(); }
/* OCR 只清掉空格、标点和大小写差异，不做“猜字符”。
 * 校方验证码 4 位字母数字，大小写不敏感；识别结果带噪声时直接不提交。 */
function payNormalizeOcr(raw) {
  return String(raw || '').replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}
/* 自动识别只在“整体置信度、最弱字符、候选差距”都足够高时才提交。
 * 置信度不够就换一张继续识别，宁可多取一两张，也不拿猜的答案去校方试，
 * 避免错误验证码累积触发风控滑块。 */
const PAY_OCR_HIGH_MEAN = 0.80;
const PAY_OCR_HIGH_MIN = 0.55;
const PAY_OCR_HIGH_MARGIN = 0.10;
const PAY_OCR_MAX_IMAGES = 3;
function payOcrVerdict(ocr) {
  const o = ocr || {};
  const cand = (o.candidates || [])[0] || null;
  const code = payNormalizeOcr(cand ? cand.text : o.code);
  const pick = function (v, d) {
    const n = Number(v);
    return isFinite(n) && n > 0 ? n : d;
  };
  const mean = cand ? pick(cand.meanConf, pick(cand.score, Number(o.conf) || 0)) : (Number(o.conf) || 0);
  const min = cand ? pick(cand.minConf, mean) : mean;
  const margin = cand && cand.margin != null ? Math.max(0, Number(cand.margin) || 0) : 1;
  if (!/^[A-Z0-9]{4,6}$/.test(code)) {
    return { ok: false, code: code, mean: mean, min: min, margin: margin, reason: 'format' };
  }
  const ok = mean >= PAY_OCR_HIGH_MEAN && min >= PAY_OCR_HIGH_MIN && margin >= PAY_OCR_HIGH_MARGIN;
  return { ok: ok, code: code, mean: mean, min: min, margin: margin, reason: ok ? 'high' : 'low' };
}
async function payOcrCode(cap, timeoutMs, system) {
  if (!HAS_BRIDGE || !window.HYCap) return { code: '', conf: 0, candidates: [] };
  // 原生 OCR 可能因为模型加载异常一直不回调；必须给它硬超时，
  // 否则缴费页会停在“正在后台自动识别…”永远不动。
  // 第一次调用要加载 ONNX 模型，低端机可能超过 6 秒，单独放宽。
  const r = await HYCap.solve(cap && cap.img, system || 'sfpt', { timeoutMs: timeoutMs || 8000 }) || {};
  const best = r.best || null;
  return {
    code: best ? best.text : '',
    conf: best ? best.meanConf : 0,
    candidates: r.candidates || [],
    meta: r.meta || {},
    ms: r.ms || 0,
    reason: r.reason || ''
  };
}
/* 本地候选置信度低时，可选调用自有服务端重模型；只上传图片。 */
async function payCandidates(cap, system, timeoutMs) {
  let r = await payOcrCode(cap, timeoutMs, system) || {};
  r.candidates = Array.isArray(r.candidates) ? r.candidates : [];
  const low = !r.candidates.length || Number(r.candidates[0].score || 0) < 0.55;
  if (low && window.HYCap && HYCap.remoteConsent()) {
    try {
      const rr = await HYCap.remoteSolve(cap && cap.img, system, { timeoutMs: 12000 });
      if (rr && rr.candidates && rr.candidates.length) {
        const seen = {};
        const merged = [];
        (r.candidates || []).concat(rr.candidates).forEach(function (c) {
          if (!c || !c.text || seen[c.text]) return;
          seen[c.text] = 1;
          merged.push(c);
        });
        merged.sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
        r = Object.assign({}, r, { candidates: merged, code: merged[0].text, conf: merged[0].meanConf });
      }
    } catch (e) {}
  }
  return r;
}
function payCapHasInput() {
  const inp = $('payCapCode');
  return !!(inp && String(inp.value || '').trim());
}
function paySetLoginMsg(text) {
  const el = $('payLoginMsg');
  if (el) el.textContent = text || '';
}
/* 全程自动：验证码只在内存里交给 OCR，不渲染图片、不显示输入框。
 * 进度卡和失败卡都只给“自动查询/重新自动查询”，不暴露人工验证码。 */
function payAutoIdentityHtml() {
  return '<p class="tip secret">缴款人 ' + esc(payName() || '未填写') +
    ' · 学号 ' + esc(payAccount() || '未填写') + '</p>';
}
function renderPayAutoProgress(msg) {
  const box = $('payBox');
  if (!box) return;
  box.innerHTML = '<div class="card"><h3>查询校内缴费</h3>' + payAutoIdentityHtml() +
    '<div class="sf-loading"><i aria-hidden="true"></i><span>' +
    esc(msg || '正在自动验证并读取缴费记录…') + '</span></div>' +
    '<p class="tip">验证码由应用在本机自动识别后直接提交，不需要手动输入。</p></div>';
}
function renderPayAutoFailed(msg) {
  const box = $('payBox');
  if (!box) return;
  box.innerHTML = '<div class="card"><h3>查询校内缴费</h3>' + payAutoIdentityHtml() +
    '<p class="tip" style="color:#b46a00">自动查询没有完成：' +
    esc(msg || '校方验证码暂时无法自动识别') + '。应用已停止本次自动尝试。</p>' +
    '<div class="row"><button class="btn pri" id="payLoginBtn" onclick="payAutoLogin()">重新自动查询</button>' +
    '<button class="btn" onclick="onPayOpen()">重新进入</button></div></div>';
}
async function payStopSilentLogin() {
  // 可见查询开始时让后台静默续期先退出：两边同时向校方要验证码，
  // 校方会返回“重复发送请求”，用户侧表现为缴费一直查不出来。
  if (!S.pay.silentBusy) return;
  S.pay.silentStop = true;
  // 没有本次运行的起始时间，说明只是遗留的 busy 标志（旧缓存/测试），
  // 直接清掉，不能让可见验证码卡在等待里。
  if (!S.pay.silentAt || Date.now() - Number(S.pay.silentAt) > 30000) {
    S.pay.silentBusy = false;
    return;
  }
  // 最多让出 600ms 给静默任务退出；验证码优先给用户看到。
  const t0 = Date.now();
  while (S.pay.silentBusy && Date.now() - t0 < 600) {
    await new Promise(function (r) { setTimeout(r, 50); });
  }
}
/* 校方在不同入口会返回“图形验证码输入不正确”“请完成安全验证”等文案；
   这些都属于验证码流程，必须退回手动输入，不能只显示“重新自动查询”。 */
function payCaptchaTrouble(msg) {
  const s = String(msg || '');
  return !s || /验证码|图形验证|安全验证|输入不正确|识别|超时|重复|频繁|稍后/.test(s);
}

async function payAutoLogin() {
  /* 源码展示版：缴费自动验证码登录已删除。 */
  return false;
  await payStopSilentLogin();
  if (S.pay.loginBusy) return false;
  S.pay.loginBusy = true;
  S.pay.loginAt = Date.now();
  const btn = $('payLoginBtn');
  if (btn) btn.disabled = true;
  let last = '', submitted = false, lastCap = null;
  // 切换账号、重新 loadPayState 或换缴费模式时 S.pay 会被换成新对象；
  // 这时旧的重试循环必须立即收手，不能把新页面重新画成验证码卡。
  const payRef = S.pay;
  try {
    requirePayIdentity();
    renderPayAutoProgress('正在自动获取并识别校方验证码…');
    // 第一次识别先预热模型，避免低端机把“加载模型”算进识别超时。
    if (window.HYCap) { try { await HYCap.warmup(); } catch (e) {} }
    /* 自动 OCR 先判断置信度：均值、最弱字符、候选差距都高才提交。
     * 置信度不够不提交，换一张继续识别；最多取 3 张，仍不够就转手输。
     * 高置信度同样只提交一次，失败不拿第二个猜测去试，避免触发风控。 */
    for (let attempt = 0; attempt < PAY_OCR_MAX_IMAGES; attempt++) {
      if (S.pay !== payRef) return false;
      if (attempt) {
        renderPayAutoProgress('识别置信度不够，正在换一张验证码重新识别…');
        await new Promise(function (r) { setTimeout(r, 400); });
        if (S.pay !== payRef) return false;
      }
      let cap;
      try {
        cap = await withTimeout(payCaptcha(), 15000, '验证码获取超时');
      } catch (e) {
        last = e.message || '验证码获取失败';
        continue;
      }
      lastCap = cap;
      let ocr = { code: '', conf: 0, candidates: [] };
      try {
        ocr = await payCandidates(cap, 'sfpt', attempt === 0 ? 15000 : 8000) || { code: '', conf: 0, candidates: [] };
      } catch (e) {
        last = e.message || '验证码识别超时';
        if (window.HYCap) HYCap.stat('sfpt', 'ocr_timeout', { attempt: attempt, ms: 0 });
        continue;
      }
      const verdict = payOcrVerdict(ocr);
      if (!verdict.ok) {
        last = verdict.reason === 'format' ? '验证码自动识别不确定' : '验证码自动识别置信度不够';
        if (window.HYCap) HYCap.stat('sfpt', 'ocr_low', {
          attempt: attempt, ocrLen: verdict.code.length, conf: verdict.mean,
          minConf: verdict.min, margin: verdict.margin, reason: verdict.reason,
          model: (ocr.meta && ocr.meta.modelVersion) || '', ms: ocr.ms
        });
        continue;
      }
      if (window.HYCap) HYCap.stat('sfpt', 'ocr', {
        attempt: attempt, ocrLen: verdict.code.length,
        conf: verdict.mean, minConf: verdict.min, margin: verdict.margin,
        model: (ocr.meta && ocr.meta.modelVersion) || '', ms: ocr.ms
      });
      submitted = true;
      try {
        await payLogin(cap.id, verdict.code);
        if (window.HYCap) {
          HYCap.stat('sfpt', 'success', { attempt: attempt, ocrLen: verdict.code.length, outcome: 'ok' });
          try { HYCap.saveSuccessSample(cap.img, verdict.code, 'sfpt'); } catch (e) {}
        }
        toast('缴费数据已更新');
        await netAirResumeAfterPay();
        return true;
      } catch (e) {
        if (e && e.slider) { last = ''; break; }
        last = e.message || '查询失败';
        if (window.HYCap) HYCap.stat('sfpt', HYCap.stageOf('sfpt', last), { attempt: attempt, ocrLen: verdict.code.length });
        // 已经提交过一次：无论失败原因都不再自动提交第二个猜测。
        break;
      }
    }
    if (S.pay !== payRef) return false;
    // 已拉起滑块验证：保持登录码不变，等用户完成后自动重交。
    if (paySliderState) return false;
    if (window.HYCap) HYCap.stat('sfpt', 'fail', { outcome: last ? 'fail' : 'empty' });
    /* 全部图片都低置信度时直接转手动，不把猜的答案提交给校方。
       直接复用最后一张图，避免再向校方多要一次验证码。 */
    if (!submitted) {
      try {
        const cap = lastCap || await withTimeout(payCaptcha(), 15000, '验证码获取超时');
        if (S.pay !== payRef) return false;
        renderPayLogin(cap, '自动识别置信度不够，请照图片手动输入；输入后如校方要求安全验证会继续提示。', true);
        toast('自动识别置信度不够，已换成手动输入');
        setTimeout(function () {
          const inp = $('payCapCode');
          if (inp) { try { inp.focus(); } catch (e) {} }
        }, 120);
        return false;
      } catch (e) {
        last = e.message || '验证码获取失败';
      }
    }
    /* 验证码类失败：换一张新图，交给用户手输（旧版兜底）。
     * 姓名/学号或网络类失败时手输也没用，仍然显示失败卡。 */
    const captchaTrouble = payCaptchaTrouble(last);
    if (captchaTrouble) {
      try {
        const cap = await withTimeout(payCaptcha(), 15000, '验证码获取超时');
        if (S.pay !== payRef) return false;
        renderPayLogin(cap, '自动识别没有通过，请照图片输入 4 位验证码；看不清就点图片换一张。', true);
        toast('自动识别未通过，已换成手动输入验证码');
        setTimeout(function () {
          const inp = $('payCapCode');
          if (inp) { try { inp.focus(); } catch (e) {} }
        }, 120);
        return false;
      } catch (e) {}
    }
    renderPayAutoFailed(netFriendlyErr(last || '校方验证码暂时无法自动识别'));
    toast('自动查询未完成，可点“重新自动查询”');
    return false;
  } catch (e) {
    if (S.pay !== payRef) return false;
    renderPayAutoFailed(netFriendlyErr(e) || e.message || '自动查询失败');
    return false;
  } finally {
    if (S.pay === payRef) {
      S.pay.loginBusy = false;
      S.pay.loginAt = 0;
    }
    if (btn) btn.disabled = false;
    loading(false);
  }
}
/*
 * 后台静默续期缴费会话：进入“我的”时如果缴费显示未登录，按同一套校方
 * 验证码流程自动查询一次。不弹 loading、不 toast，失败就保持“未登录”，
 * 用户仍可进入缴费页手动触发。
 */
async function paySilentLogin() {
  /* 源码展示版：缴费静默登录已删除。 */
  return false;
  if (S.suppressAutoLogin) return false;
  if (S.pay.loginBusy || S.pay.silentBusy || (S.pay && S.pay.token)) return false;
  if (!payName().trim() || !payAccount().trim() || !HAS_BRIDGE) return false;
  // 后台静默登录使用独立状态，绝不能占用可见流程的 loginBusy，
  // 否则用户进入学杂费页时会被它锁在“正在读取…”卡片上。
  S.pay.silentBusy = true;
  S.pay.silentAt = Date.now();
  S.pay.silentStop = false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      // 用户已经打开学杂费页 / 可见流程要求停止时，让出验证码请求。
      if (S.pay.silentStop || currentPageId() === 'pay') return false;
      const cap = await withTimeout(payCaptcha(), 12000, '验证码获取超时');
      if (S.pay.silentStop || currentPageId() === 'pay') return false;
      let ocr = { code: '', conf: 0, candidates: [] };
      try { ocr = await payOcrCode(cap, 8000, 'sfpt') || { code: '', conf: 0, candidates: [] }; } catch (e) {}
      if (S.pay.silentStop || currentPageId() === 'pay') return false;
      const cand = (ocr.candidates || [])[0];
      const ocrCode = cand ? cand.text : payNormalizeOcr(ocr.code);
      const ocrConf = cand ? cand.meanConf : ocr.conf;
      if (!/^[A-Z0-9]{4,6}$/.test(ocrCode) || ocrConf < 0.12) continue;
      try {
        await payLogin(cap.id, ocrCode);
        if (window.HYCap) {
          HYCap.stat('sfpt_silent', 'success', { attempt: attempt, ocrLen: ocrCode.length, outcome: 'ok' });
          try { HYCap.saveSuccessSample(cap.img, ocrCode, 'sfpt'); } catch (e) {}
        }
        return true;
      } catch (e) {
        if (window.HYCap) HYCap.stat('sfpt_silent', HYCap.stageOf('sfpt', e.message || ''), { attempt: attempt });
        if (!/验证码/.test(e.message || '')) break;
      }
    }
  } catch (e) {
  } finally {
    S.pay.silentBusy = false;
    S.pay.silentAt = 0;
    S.pay.silentStop = false;
  }
  return false;
}
/* 空调 / 照明 / 自来水充值需要校方非税登录返回的 openid。
 * 用户此刻不在学杂费页，所以这里在后台静默完成一次验证码登录：
 * 不重绘缴费页、不弹 toast；失败只返回空字符串，由调用页面给可操作按钮。 */
async function paySilentOpenid(refresh) {
  /* 源码展示版：支付静默授权已删除。 */
  return false;
  const cached = String((S.pay && S.pay.openid) || '').trim();
  if (cached && !refresh) return cached;
  if (!payName().trim() || !payAccount().trim()) return '';
  // 学杂费页正在跑可见流程时不要再抢验证码请求。
  if (S.pay.loginBusy || S.pay.silentBusy || S.pay.openidBusy) return '';
  if (currentPageId() === 'pay') return '';
  S.pay.openidBusy = true;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) {
        if (S.pay.openid) break;
        await new Promise(function (r) { setTimeout(r, 550); });
      }
      let cap;
      try { cap = await withTimeout(payCaptcha(), 15000, '验证码获取超时'); }
      catch (e) { break; }
      let ocr = { code: '', conf: 0, candidates: [] };
      try { ocr = await payOcrCode(cap, attempt === 0 ? 15000 : 8000, 'sfpt') || { code: '', conf: 0, candidates: [] }; } catch (e) {}
      const cand = (ocr.candidates || [])[0];
      const code = cand ? cand.text : payNormalizeOcr(ocr.code);
      const conf = cand ? cand.meanConf : ocr.conf;
      if (!/^[A-Z0-9]{4,6}$/.test(code) || conf < 0.12) continue;
      try {
        await payLogin(cap.id, code);
        if (window.HYCap) {
          HYCap.stat('sfpt_openid', 'success', { attempt: attempt, ocrLen: code.length, outcome: 'ok' });
          try { HYCap.saveSuccessSample(cap.img, code, 'sfpt'); } catch (e) {}
        }
        const openid = String((S.pay && S.pay.openid) || '').trim();
        if (openid) return openid;
      } catch (e) {
        if (window.HYCap) HYCap.stat('sfpt_openid', HYCap.stageOf('sfpt', e.message || ''), { attempt: attempt });
        // 验证码、频率类错误换一张再试；姓名/学号错误直接停。
        if (!payCaptchaTrouble(e.message)) break;
      }
    }
  } catch (e) {
  } finally {
    S.pay.openidBusy = false;
  }
  return String((S.pay && S.pay.openid) || '').trim();
}
function payStepBox() { return $('payStepBox'); }
function setPayStepHeader(title, sub, badge, active, backLabel) {
  const t = $('payStepTitle'), s = $('payStepSub'), b = $('payStepBadge');
  if (t) t.textContent = title;
  if (s) s.textContent = sub;
  if (b) {
    b.textContent = badge || '';
    b.style.display = badge ? '' : 'none';
  }
  const bb = $('payStepBackBtn');
  if (bb) {
    // 返回按钮统一短标签，目的地放进 title/无障碍描述，避免长标签挤压标题。
    const dest = backLabel || '返回';
    bb.textContent = '‹ 返回';
    bb.setAttribute('title', /^返回/.test(dest) ? dest : '返回' + dest);
    bb.setAttribute('aria-label', /^返回/.test(dest) ? dest : '返回' + dest);
  }
  const p = $('payProgress');
  if (p) {
    [].slice.call(p.querySelectorAll('span')).forEach(function (x, i) {
      x.classList.toggle('on', i < active);
    });
  }
}
function renderPayStep() {
  if (!S.payStep) { window._navBack = true; openPage('pay'); return; }
  if (S.payStep.type === 'sfpt-detail') renderSfptDetailStep();
  else if (S.payStep.type === 'sfpt-confirm') renderPayFlow();
  else if (S.payStep.type === 'net') renderNetStep();
  else if (S.payStep.type === 'netflow') renderNetFlow();
  else if (S.payStep.type === 'netrecord') renderNetRecordStep();
  else if (S.payStep.type === 'nethistory') renderNetCategoryHistory();
  else if (S.payStep.type === 'banklife') renderBankLifeStep();
  const stepBox = payStepBox();
  if (stepBox) motionSwapContent(stepBox);
}
function payStepBack() {
  if (!S.payStep) {
    if (!navBack()) { window._navBack = true; openPage('pay'); }
    return;
  }
  if (S.payStep.type === 'sfpt-confirm') { payDetail(S.payStep.code); return; }
  if (S.payStep.type === 'banklife') {
    S.payStep = null;
    if (!navBack()) { window._navBack = true; openPage('pay'); }
    return;
  }
  if (S.payStep.type === 'netflow') {
    // 空调充值金额页的左上角返回：直接回到“空调电费 · 选择校区”第一页，
    // 不再一层层退回房间/楼层。金额页底部的“返回房间”仍走 netFlowBack。
    if (S.net.flow && S.net.flow.mode === 'air' && S.net.flow.step === 'amount') {
      netAirResetToCampus();
      return;
    }
    // 照明金额页的左上角返回（含系统返回键）直接回到第一页“照明电费查询”，
    // 不再退回中间的电费账户列表；金额页底部“返回账户列表”仍走 netFlowBack。
    if (S.net.flow && S.net.flow.mode === 'elec' && S.net.flow.step === 'amount') {
      S.net.flow.step = 'query';
      S.net.flow.msg = '';
      renderNetFlow();
      return;
    }
    netFlowBack();
    return;
  }
  if (S.payStep.type === 'net') { netStepBack(); return; }
  if (S.payStep.type === 'netrecord') {
    if (S.payStep.fromKey) {
      S.payStep = { type: 'nethistory', key: S.payStep.fromKey };
      renderPayStep();
      openPage('paystep');
      return;
    }
    S.payStep = { type: 'net', step: 'record' };
    netRefresh();
    return;
  }
  if (S.payStep.type === 'nethistory') {
    const backFlow = S.payStep.fromFlow && S.net.flow;
    S.payStep = backFlow ? { type: 'netflow' } : null;
    if (backFlow) { openPage('paystep'); renderNetFlow(); return; }
    window._navBack = true;
    openPage('pay');
    if (S.net.data) renderNet(); else onNetOpen();
    return;
  }
  S.payStep = null;
  S.net.stack = [];
  window._navBack = true;
  openPage('pay');
  if (S.payMode === 'netsf') onNetOpen(); else onPayOpen();
}
function payTokenExpired(j, e) {
  const s = String((j && (j.msg || j.message || j.code)) || (e && e.message) || '');
  return /令牌过期|令牌.*失效|登录已过期|登录失效|会话已过期|未登录|token.*(expired|invalid)/i.test(s);
}
/* 学杂费（非税平台）的 userToken 会过期；记录列表是本机缓存，
 * 点开详情时才真正请求校方。这里先清掉旧 token，尝试一次静默续期，
 * 成功后再重发原请求，不能把校方返回的“令牌过期”直接甩给用户。 */
async function payRenewForDetail() {
  S.pay.token = '';
  savePayState();
  if (S.pay.silentBusy || S.pay.loginBusy) return false;
  try {
    const ok = await withTimeout(paySilentLogin(), 22000, '缴费登录自动续期超时');
    return !!(ok && S.pay.token);
  } catch (e) { return false; }
}
async function payReqRenew(method, path, body, params) {
  let j = await payReq(method, path, body, params);
  if (!j || j.success || !payTokenExpired(j)) return j;
  const ok = await payRenewForDetail();
  if (ok) {
    try { j = await payReq(method, path, body, params); } catch (e) {}
  }
  return j;
}
function payReloginFromStep() {
  S.payStep = null;
  S.pay.data = null;
  S.pay.token = '';
  savePayState();
  window._navBack = true;
  openPage('pay');
  S.payMode = 'sfpt';
  try { syncPayModeButtons(); } catch (e) {}
  onPayOpen();
}
async function payDetail(code) {
  S.payStep = { type: 'sfpt-detail', code: code, data: null };
  setPayStepHeader('账单详情', '核对项目与金额', '1 / 2', 1);
  openPage('paystep');
  const box = payStepBox();
  if (box) box.innerHTML = '<div class="pay-step-card"><div class="empty">读取明细…</div></div>';
  try {
    let j = await payReq('GET', '/REDACTED_API_PATH', null, { nonTaxPayCode: code });
    if (!j.success && payTokenExpired(j)) {
      if (box) box.innerHTML = '<div class="pay-step-card"><div class="empty">缴费登录已过期，正在自动续期…</div></div>';
      const ok = await payRenewForDetail();
      if (ok) j = await payReq('GET', '/REDACTED_API_PATH', null, { nonTaxPayCode: code });
    }
    if (!j.success) {
      if (payTokenExpired(j)) throw new Error('缴费登录已过期，请重新登录后再查看这笔记录');
      throw new Error(payFailMsg(j, '读取失败'));
    }
    S.payStep.data = j.data || {};
    renderSfptDetailStep();
  } catch (e) {
    const expired = payTokenExpired(null, e);
    if (box) box.innerHTML = '<div class="pay-step-card"><div class="empty">' +
      esc(expired ? '缴费登录已过期，请重新登录后再查看这笔记录' : e.message) + '</div>' +
      '<div class="pay-step-actions">' + (expired
        ? '<button class="btn pri" onclick="payReloginFromStep()">重新登录</button>'
        : '') +
      '<button class="btn" onclick="payStepBack()">返回</button></div></div>';
  }
}
/* 学杂费账单里的 pcExtendDataList 是校方真实扩展字段（缴费卡号、渠道、
 * 收款账户/户名等）。按字段名归位显示，缺失时才用本机绑定卡/学校公账兜底。 */
function sfptExtendList(d) {
  const a = d && d.pcExtendDataList;
  if (Array.isArray(a)) {
    return a.map(function (x) {
      const name = String(x && (x.fieldName || x.name || x.key) || '').trim();
      const value = String(x && (x.fieldValue != null ? x.fieldValue :
        (x.value != null ? x.value : '')) || '').trim();
      return { name: name, value: value };
    }).filter(function (x) { return x.name && x.value; });
  }
  if (a && typeof a === 'object') {
    return Object.keys(a).map(function (k) {
      return { name: String(k), value: String(a[k] == null ? '' : a[k]).trim() };
    }).filter(function (x) { return x.name && x.value; });
  }
  return [];
}
function sfptExtendPick(list, re, used) {
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (!used[x.name] && re.test(x.name)) {
      used[x.name] = 1;
      return x;
    }
  }
  return null;
}
function sfptMaskExt(name, value) {
  const n = String(name || ''), v = String(value || '');
  if (!v) return '';
  if (/卡号|账号|账户/.test(n)) return payMaskBankCard(v);
  if (/手机|电话/.test(n)) return netMaskAccountValue(v);
  if (/身份证|证件号码|证件号/.test(n)) {
    return v.replace(/^(.{3}).+(.{4})$/, '$1********$2');
  }
  return v;
}
function sfptCardRow(label, masked, full) {
  const v = String(masked || '').trim();
  if (!v) return '';
  return '<div class="pf-row"><span>' + esc(label) + '</span><b class="secret">' +
    payCardRevealBtn(v, full) + '</b></div>';
}
function sfptTextRow(label, value) {
  const v = String(value || '').trim();
  return v ? '<div class="pf-row"><span>' + esc(label) + '</span><b>' + esc(v) + '</b></div>' : '';
}
function sfptPayInfoHtml(d, pay) {
  const src = d.noticeData || d.notice || d;
  const ext = sfptExtendList(src);
  const used = {};
  const extCard = sfptExtendPick(ext, /交易卡号|付款.*卡号|缴费.*卡号|银行卡号|付款.*账号|缴费.*账号/, used);
  const extPayeeCard = sfptExtendPick(ext, /对方.*(卡号|账户|账号)|收款.*(卡号|账户|账号)/, used);
  const extPayeeName = sfptExtendPick(ext, /对方.*(户名|名称)|收款.*(户名|名称)|收款人/, used);
  const extBank = sfptExtendPick(ext, /开户行|所属银行|银行名称|发卡行|收款银行/, used);
  const extChannel = sfptExtendPick(ext, /缴费渠道|支付渠道|缴费方式|支付方式|缴费银行|交易渠道|收款渠道/, used);
  const extRoute = sfptExtendPick(ext, /缴费途径|支付途径|途径|通道/, used);
  const extTrade = sfptExtendPick(ext, /交易类型/, used);
  const memo = _payBankCardMemo;
  const directCard = src.payerBankCard || src.bankCard || src.payCardNo ||
    src.payerCardNo || d.payerBankCard || '';
  const directPayeeCard = src.payeeBankCard || src.payeeAccount ||
    src.payeeAccountNo || d.payeeBankCard || '';
  const directPayeeName = src.payeeName || src.payeeAccountName || d.payeeName || '';
  const directBank = src.payeeBankName || src.bankName || d.bankName || '';
  const directChannel = src.jsfsmc || src.payChannel || src.payWayName ||
    d.jsfsmc || '';
  const directRoute = src.payRoute || src.payChannelType || d.payRoute || '';
  const directTrade = src.tradeType || d.tradeType || '';
  const last4 = function (v) { return String(v || '').replace(/\D/g, '').slice(-4); };

  let cardMasked = '', cardFull = '';
  if (extCard) {
    cardMasked = sfptMaskExt(extCard.name, extCard.value);
    cardFull = /[*＊]/.test(extCard.value) ? '' : extCard.value;
  } else if (directCard) {
    cardMasked = sfptMaskExt('卡号', directCard);
    cardFull = /[*＊]/.test(directCard) ? '' : directCard;
  } else if (memo && memo.masked) {
    cardMasked = memo.masked;
    cardFull = _payBankCardFull;
  }
  if (!cardFull && cardMasked && last4(cardMasked) === last4(_payBankCardFull)) {
    cardFull = _payBankCardFull;
  }

  let payeeMasked = '', payeeFull = '';
  if (extPayeeCard) {
    payeeMasked = sfptMaskExt(extPayeeCard.name, extPayeeCard.value);
    payeeFull = /[*＊]/.test(extPayeeCard.value) ? '' : extPayeeCard.value;
  } else if (directPayeeCard) {
    payeeMasked = sfptMaskExt('对方账户', directPayeeCard);
    payeeFull = /[*＊]/.test(directPayeeCard) ? '' : directPayeeCard;
  } else {
    payeeMasked = PAY_SCHOOL_ACCOUNT_MASK;
    payeeFull = PAY_SCHOOL_ACCOUNT_FULL;
  }
  const payeeName = (extPayeeName && extPayeeName.value) || directPayeeName || PAY_SCHOOL_NAME;
  const bank = (extBank && extBank.value) || directBank || PAY_SCHOOL_BANK;
  const channel = (extChannel && extChannel.value) || directChannel ||
    (pay && (pay.acqName || pay.payWayCode)) || '';
  const route = (extRoute && extRoute.value) || directRoute || '';
  const trade = (extTrade && extTrade.value) || directTrade || '';

  let h = '';
  if (cardMasked) h += sfptCardRow('交易卡号', cardMasked, cardFull);
  h += sfptTextRow('缴费渠道', channel);
  h += sfptTextRow('缴费途径', route);
  h += sfptTextRow('对方户名', payeeName);
  h += sfptCardRow(extPayeeCard && /卡号/.test(extPayeeCard.name) ? '对方卡号' : '对方账户',
    payeeMasked, payeeFull);
  h += sfptTextRow('开户行', bank);
  h += sfptTextRow('交易类型', trade);
  ext.forEach(function (x) {
    if (used[x.name]) return;
    const masked = sfptMaskExt(x.name, x.value);
    if (/卡号|账号|账户/.test(x.name)) {
      h += sfptCardRow(x.name, masked, /[*＊]/.test(x.value) ? '' : x.value);
    } else {
      h += '<div class="pf-row"><span>' + esc(x.name) + '</span><b class="secret">' +
        esc(masked) + '</b></div>';
    }
  });
  return h;
}
function renderSfptDetailStep() {
  const st = S.payStep, box = payStepBox();
  if (!st || !box) return;
  const pp = $('payProgress');
  if (pp) pp.style.display = '';
  const d = st.data || {};
  const items = (d.jktzdMx || []).map(function (x) {
    return '<div class="pay-step-item"><span>' + esc(x.sfndmc || '') + ' · ' +
      esc(x.sfxmmc || x.nonTaxName || '') + (x.payNumber > 1 ? ' × ' + x.payNumber : '') +
      '</span><b>¥' + money(x.dueAmt) + '</b></div>';
  }).join('');
  const pay = (d.jktzdJk || [{}])[0] || {};
  setPayStepHeader('账单详情', '核对项目与金额', '1 / 2', 1);
  let h = '<div class="pay-step-card"><h3>缴费明细</h3>' +
    '<div class="pay-step-identity"><span class="ri"><svg aria-hidden="true"><use href="#i-user"></use></svg></span><div><b class="secret">' +
    esc(d.payerName || payName()) + '</b><small class="secret">' +
    esc(maskAccount(d.payerPartyCode || payAccount())) + '</small></div></div>' +
    sfptPayInfoHtml(d, pay) +
    '<div class="pay-step-items">' + items + '</div>' +
    '<div class="pf-row"><span>收费单</span><b>' + esc(st.code) + '</b></div>' +
    '<div class="pf-row"><span>申请时间</span><b>' + esc(d.sqsj || '—') + '</b></div>' +
    '<div class="pay-step-total"><span>' + (d.payStatus == 1 ? '实缴合计' : '应缴合计') +
    '</span><b class="secret">¥' + money(d.payStatus == 1 ? d.paidAmt : d.dueAmt) + '</b></div>';
  if (Number(d.payStatus) === 1) {
    h += '<div class="pay-step-note">这笔已缴清，不需要再次支付。</div>';
  } else {
    h += '<div class="pay-step-actions"><button class="btn pri" onclick="payOpenFlow(\'' +
      esc(st.code) + '\')">去缴费</button><button class="btn" onclick="payStepBack()">返回账单列表</button></div>';
  }
  h += '<div class="pay-step-note">下一步才选择支付方式；最后一步才打开校方/微信/支付宝收银台。</div></div>';
  box.innerHTML = h;
  payBankCardEnsure(function () {
    if (S.payStep === st) { try { renderSfptDetailStep(); } catch (e) {} }
  });
}

/* ---------- 学杂费：从“查询”走到“收银台前” ---------- */
function payMethodLabel(m) {
  return m.name + (m.wayName ? ' · ' + m.wayName : '');
}
function payTypeFor(m, d) {
  // 校方 H5 的规则：财政非税(1) 用 001 时给 5，其余给 zffsdm；
  // 其他收款方(2) 直接用 zffsdm。这里不猜，照前端逻辑走。
  if (Number(d.sfqd) === 2) return m.way;
  if (m.code === '001') return '5';
  return m.way;
}
async function payOpenFlow(code) {
  S.payStep = { type: 'sfpt-confirm', code: code };
  setPayStepHeader('确认支付', '选择校方支付方式', '2 / 2', 2);
  openPage('paystep');
  const box = payStepBox();
  if (!box) return;
  box.innerHTML = '<div class="pay-flow"><div class="empty">正在读取缴费单与可用支付方式…</div></div>';
  try {
    const j = await payReqRenew('GET', '/REDACTED_API_PATH', null, { nonTaxPayCode: code });
    if (!j.success) {
      if (payTokenExpired(j)) throw new Error('缴费登录已过期，请重新登录后再缴费');
      throw new Error(payFailMsg(j, '读取缴费单失败'));
    }
    const d = j.data || {};
    if (Number(d.payStatus) === 1) { toast('这笔已经缴清'); payDetail(code); return; }
    const sfx = d.sfxmlxdm || ((d.jktzdMx || [])[0] || {}).sflb || '';
    const sfqd = String(d.sfqd == null ? '' : d.sfqd);
    let methods = [];
    if (sfx) {
      const g = await payReq('GET', '/REDACTED_API_PATH', null, { sfxmlxdm: sfx });
      const seen = {};
      (g.data || []).forEach(function (grp) {
        (grp.payDataList || []).forEach(function (m) {
          // H5 会按收费渠道 sfqd 过滤；混用其他渠道的方式会生成订单失败。
          const type = String(m.type == null ? (grp.type == null ? '' : grp.type) : m.type);
          if (sfqd && type && type !== sfqd) return;
          const key = String(m.zflxdm) + '_' + String(m.zffsdm);
          if (seen[key]) return;
          seen[key] = 1;
          methods.push({ code: m.zflxdm, way: m.zffsdm, type: type,
            name: m.zflxmc || '支付', wayName: m.zffsmc || '',
            icon: m.icon || '', color: m.color || '', group: grp.groupName || '' });
        });
      });
    }
    S.payFlow = { code: code, d: d, methods: methods, idx: 0, launched: false, timer: null };
    renderPayFlow();
  } catch (e) {
    box.innerHTML = '<div class="pay-flow"><div class="empty">' + esc(e.message) +
      '</div><div class="row"><button class="btn" onclick="payDetail(\'' + esc(code) + '\')">返回明细</button></div></div>';
  }
}
function renderPayFlow() {
  const f = S.payFlow, box = payStepBox();
  if (!f || !box) return;
  const pp = $('payProgress');
  if (pp) pp.style.display = '';
  setPayStepHeader('确认支付', '核对姓名、金额与支付方式', '2 / 2', 2);
  const d = f.d;
  const items = (d.jktzdMx || []).map(function (x) {
    return '<div class="pf-line"><span>' + esc(x.sfndmc || '') + ' · ' +
      esc(x.sfxmmc || x.nonTaxName || '') + '</span><b>¥' + money(x.dueAmt) + '</b></div>';
  }).join('');
  let h = '<div class="pay-flow"><div class="pf-head"><span>缴费确认单</span><small>NO. ' +
    esc(String(d.nonTaxPayCode || f.code).slice(-8)) + '</small></div>' +
    '<div class="pf-row"><span>缴款人</span><b>' + esc(d.payerName || payName()) + '</b></div>' +
    '<div class="pf-row"><span>学号</span><b>' + esc(maskAccount(d.payerPartyCode || payAccount())) + '</b></div>' +
    '<div class="pf-row"><span>收费单</span><b>' + esc(f.code) + '</b></div>' +
    '<div class="pf-items">' + items + '</div>' +
    '<div class="pf-total"><span>应缴合计</span><b>¥' + money(d.dueAmt) + '</b></div>';
  if (!f.methods.length) {
    h += '<div class="tip" style="color:#b46a00">当前收款方暂未开通在线支付方式，不能在本应用内继续。</div>';
  } else {
    h += '<div class="pf-label">选择支付方式</div><div class="pf-methods">' +
      f.methods.map(function (m, i) {
        return '<button class="pf-method ' + (i === f.idx ? 'on' : '') + '" data-i="' + i +
          '" onclick="payFlowSelect(this.dataset.i)"><b>' + esc(payMethodLabel(m)) +
          '</b><small>' + esc(m.group || '校方收银台') + '</small></button>';
      }).join('') + '</div>';
    h += '<label class="pf-confirm"><input id="pfConfirm" type="checkbox" onchange="payFlowToggle()"> ' +
      '我已核对姓名、学号和金额</label>' +
      '<button class="btn pri block" id="payFlowPayBtn" onclick="payFlowPay()" disabled>确认并去支付</button>' +
      '<div class="tip sm">收银台在应用内打开，页面跳到银行 scheme 时会唤起对应 App（如示例银行）；应用不保存支付密码，也不伪造支付结果。</div>';
  }
  h += '<div class="row"><button class="btn" onclick="payDetail(\'' + esc(f.code) + '\')">返回明细</button>' +
    '<button class="btn" onclick="payFlowCheck()">刷新支付状态</button></div>' +
    '<div class="tip" id="payFlowState">' + (f.launched ? '已打开收银台；支付完成后回到这里刷新。' : '') + '</div></div>';
  box.innerHTML = h;
}
function payFlowSelect(i) {
  if (!S.payFlow) return;
  S.payFlow.idx = Number(i) || 0;
  renderPayFlow();
  const cb = $('pfConfirm'); if (cb) cb.checked = false;
}
function payFlowToggle() {
  const cb = $('pfConfirm'), btn = $('payFlowPayBtn');
  if (btn && cb) btn.disabled = !cb.checked;
}
async function openWeChat(url) {
  // 不再把用户先丢进一个空白的“微信授权”页。
  // 普通校方页面先在应用内打开；只有页面自己跳到 weixin:// 时，
  // 才由 WebViewActivity 交给微信。应用不伪造 openid，也不假装授权成功。
  if (/^weixin:\/\//i.test(url)) {
    try { await nativeCall('openUrl', url); return true; } catch (e) { return false; }
  }
  await openInApp(url, '校方页面', false);
  return true;
}
async function openPayUrl(url) {
  if (!url) return;
  // 银行 App 的 scheme 直接交给系统；普通收银台放进应用内 WebView，
  // 页面跳到占位深链时由 WebViewActivity 处理；真实银行 App 已桩化。
  if (/^(examplebank|com\.android\.bank):/i.test(url)) {
    await openExternal(url);
    return;
  }
  const wx = /weixin|tenpay|wx\./i.test(url);
  await openInApp(url, wx ? '支付' : '收银台', wx);
}
async function payFlowPay() {
  /* 源码展示版：支付下单/拉起收银台实现已删除，只保留流程 UI。 */
  throw new Error('源码展示版已删除支付下单与收银台拉起');
}

async function payFlowCheck() {
  const f = S.payFlow;
  if (!f) return;
  try {
    const st = await payReq('GET', '/REDACTED_API_PATH', null, { nonTaxPayCode: f.code });
    const d = st.data || st;
    const ps = (d && d.payStatus != null) ? d.payStatus : d;
    if (String(ps) === '1') {
      toast('已支付，正在刷新记录');
      if (f.timer) clearTimeout(f.timer);
      S.payFlow = null;
      await paySummary();
      await payDetail(f.code);
      return;
    }
    const el = $('payFlowState');
    if (el) el.textContent = '校方尚未确认支付（状态：待支付）。完成支付后稍等再刷新。';
  } catch (e) {
    const el = $('payFlowState');
    if (el) el.textContent = '刷新失败：' + e.message;
  }
}
function payWatch(code) {
  if (!S.payFlow || S.payFlow.code !== code) return;
  if (S.payFlow.timer) clearTimeout(S.payFlow.timer);
  let tries = 0;
  const tick = async function () {
    if (!S.payFlow || S.payFlow.code !== code) return;
    tries++;
    try {
      const st = await payReq('GET', '/REDACTED_API_PATH', null, { nonTaxPayCode: code });
      const d = st.data || st;
      const ps = (d && d.payStatus != null) ? d.payStatus : d;
      if (String(ps) === '1') {
        toast('支付成功，记录已刷新');
        S.payFlow = null;
        await paySummary();
        await payDetail(code);
        return;
      }
      const el = $('payFlowState');
      if (el) el.textContent = '等待校方确认…（' + tries + '/24）';
    } catch (e) { /* 网络波动时继续等 */ }
    if (tries < 24 && S.payFlow && S.payFlow.code === code) {
      S.payFlow.timer = setTimeout(tick, 5000);
    }
  };
  S.payFlow.timer = setTimeout(tick, 3000);
}

/* ==================================================================
   其他缴费：网络自助缴费平台（REDACTED）
   姓名 + 学号 + 验证码，无密码；与 SFPT 非税平台分开。
   ================================================================== */
function syncPayModeButtons() {
  // 学杂费（非税平台）与生活缴费并列；页面没有对应按钮时才回退。
  if (!$('mpmSfpt')) S.payMode = 'netsf';
  const m = S.payMode === 'sfpt' ? 'sfpt' : 'netsf';
  const a = $('mpmSfpt'), b = $('mpmNet');
  if (a) a.classList.toggle('on', m === 'sfpt');
  if (b) b.classList.toggle('on', m === 'netsf');
}
function switchPayModeMobile(m) {
  S.payMode = m;
  S.net.pending = null;
  if (S.payFlow && S.payFlow.timer) clearTimeout(S.payFlow.timer);
  S.payFlow = null;
  S.payStep = null;
  S.net.stack = [];
  syncPayModeButtons();
  const box = $('payBox'); if (box) box.innerHTML = '';
  if (m === 'netsf') onNetOpen();
  else onPayOpen();
}

function onPayPage() {
  syncPayModeButtons();
  if (S.payMode === 'netsf') onNetOpen();
  else onPayOpen();
}
/* 从其他页面直接点进缴费步骤（paystep）时，先把已有会话恢复出来。
 * 有本机缴费身份就不要把用户甩到 6 步登录引导；引导只在身份信息缺失时出现。
 * 先走一次 MyOrderList 快速判断 NetSf 会话，再尝试静默自动登录。 */
async function payRestoreForOpen() {
  if (payLoggedIn()) return true;
  if (!payHasIdentity()) return false;
  // 学杂费 7 天会话：先恢复并验证，有效就不再走验证码登录。
  try { if (await payRestoreSessionForOpen()) return true; } catch (e) {}
  // 学杂费（SFPT）需要自己的 token；NetSf 会话恢复不能替代它，交给缴费中心登录。
  if (S.payStep && /^sfpt/.test(String(S.payStep.type || '')) &&
      !(S.pay && (S.pay.token || S.pay.openid))) return false;
  try {
    if (typeof netFetchOrderListFast === 'function') {
      const f = await netFetchOrderListFast();
      if (f && f.ok) {
        if (!S.net.data) S.net.data = { orders: f.rows || [] };
        return true;
      }
    }
  } catch (e) {}
  try {
    if (typeof netAutoLogin === 'function') {
      const ok = await Promise.race([
        netAutoLogin({ silent: true }).catch(function () { return false; }),
        new Promise(function (r) { setTimeout(function () { r(false); }, 6000); })
      ]);
      if (ok && payLoggedIn()) return true;
    }
  } catch (e) {}
  return false;
}
function openPayRecords() {
  // 首页“缴费记录”直接落到网络自助缴费的记录卡，不再进入已下线的非税平台。
  S.payMode = 'netsf';
  openPage('pay');
  let tries = 0;
  const go = function () {
    const box = $('payBox');
    if (box) {
      const hs = box.querySelectorAll('h3');
      for (let i = 0; i < hs.length; i++) {
        if ((hs[i].textContent || '').indexOf('缴费记录') >= 0) {
          const card = hs[i].closest('.card') || hs[i];
          try { card.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {
            card.scrollIntoView();
          }
          return;
        }
      }
    }
    if (tries++ < 40) setTimeout(go, 300);
  };
  setTimeout(go, 350);
}

/* 未登录缴费：保留项目框架和入口说明，不请求校方、不自动登录、不展示假账单。 */
function renderPayGuest() {
  const box = $('payBox');
  if (!box) return;
  const go = 'openOnboardStep(\'xg\')';
  const tiles = [
    ['学杂费', '学费 · 住宿费 · 教材费', 'i-receipt', 'warm'],
    ['照明电费', '本寝室与楼栋充值', 'i-bolt', 'amber'],
    ['空调电费', '按楼栋 · 房间 · 电表', 'i-ac', 'blue'],
    ['热水充值', '手机号绑定账户', 'i-hot', 'warm'],
    ['直饮水充值', '手机号绑定账户', 'i-drop', 'blue'],
    ['生活缴费', '团费 · 校园卡 · 其他', 'i-card', 'jade']
  ];
  box.innerHTML = '<section class="pay-guest-hero">' +
    '<div class="pgh-kicker">CAMPUS PAY</div>' +
    '<h3>一次登录，常用缴费都在这里</h3>' +
    '<p>学杂费、照明、空调、热水、直饮水与生活缴费集中在同一处；账单由校方平台同步。</p>' +
    '<button class="btn pri pgh-cta" onclick="' + go + '">登录统一认证</button>' +
    '<div class="pgh-points"><span>校方直连</span><span>不保存支付密码</span><span>记录自动同步</span></div>' +
    '</section>' +
    '<div class="card pay-guest-card">' +
    '<div class="pay-guest-head"><span class="pg-ic"><svg aria-hidden="true"><use href="#i-card"></use></svg></span>' +
    '<div><b>登录后查看缴费项目</b><small>登录后读取校方账户与账单；未登录不显示真实金额。</small></div></div>' +
    '<div class="pay-guest-grid">' + tiles.map(function (x) {
      return '<button class="tone-' + x[3] + '" onclick="' + go + '"><span><svg aria-hidden="true"><use href="#' + x[2] +
        '"></use></svg></span><b>' + esc(x[0]) + '</b><small>' + esc(x[1]) +
        '</small><em>登录</em></button>';
    }).join('') + '</div>' +
    '<p class="tip sm pay-guest-note">本机只保存校方会话，不保存支付密码。</p></div>' +
    '<div class="card pay-rec-preview"><div class="card-head"><h3>缴费记录</h3><span class="cap">登录后同步</span></div>' +
    '<div class="pay-rec-empty"><span><svg aria-hidden="true"><use href="#i-receipt"></use></svg></span>' +
    '<div><b>登录后自动汇总</b><small>订单号、金额和支付状态会在这里同步。</small></div></div>' +
    '<div class="pay-rec-chips"><span>订单号</span><span>金额</span><span>支付状态</span></div></div>';
}
function netB64Url(s) {
  try {
    return btoa(unescape(encodeURIComponent(s || '')))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
  } catch (e) {
    return '';
  }
}

async function netCaptcha() {
  await http('GET', NET_LOGIN, {
    'User-Agent': NET_UA, 'Cache-Control': 'no-cache', 'Pragma': 'no-cache'
  }, '', false);
  const r = await http('GET', NET_BASE + '/REDACTED_API_PATH' + Date.now(),
    { 'Accept': 'image/*', 'User-Agent': NET_UA, 'Referer': NET_LOGIN,
      'Cache-Control': 'no-cache', 'Pragma': 'no-cache' }, '', true);
  if (!r || !r.b64) throw new Error('获取验证码失败');
  return 'data:' + ((r.type || 'image/gif').split(';')[0]) + ';base64,' + r.b64;
}

/* 生活缴费首页：先用本机已知身份渲染完整分类，不把校方平台的连接过程
   变成整页加载/报错。平台数据拿到后再原地升级为完整账户页。 */
function payCatGridHtml() {
  return NET_CATS.filter(function (c) {
    return featureOn(CAT_FEATURE[c.key]);
  }).map(function (c) {
    return '<div class="net-cat net-cat-' + esc(c.key) + '">' +
      '<button class="net-cat-main" onclick="' + esc(c.action) + '">' +
      '<span class="nd-ic">' + netCatSvg(c.key) + '</span>' +
      '<span class="net-cat-text"><b>' + esc(c.label) + '</b><small>' + esc(c.sub) + '</small></span>' +
      '<i>›</i></button></div>';
  }).join('');
}
function renderPayHome() {
  const box = $('payBox');
  if (!box) return;
  const nm = payName() || '同学';
  const meta = [maskAccount(payAccount()), (S.profile && S.profile.clazz) || '']
    .filter(Boolean).join(' · ');
  let h = '<div class="net-id-strip"><div class="nid-main">' +
    '<span class="k">缴费账户</span>' +
    '<b class="secret">' + esc(nm) + '</b>' +
    '<small class="secret">' + esc(meta || '打开项目后自动同步校方账户') + '</small>' +
    '</div><button class="net-refresh" onclick="netRefresh()">刷新</button></div>';
  h += '<div class="card daily-pay"><div class="card-head"><h3>校内缴费</h3></div>' +
    '<div class="net-cat-grid">' + payCatGridHtml() + '</div></div>';
  h += jccNoticesHtml();
  box.innerHTML = h;
  renderStats();
}
async function onNetOpen(userAction) {
  // 只要本机有缴费姓名/学号就应该进入 NetSf 登录，而不是因为非税平台的
  // token 为空就显示“未登录”框架。校方两条缴费通道的会话互不相通。
  if (!payLoggedIn() && !payHasIdentity()) {
    renderPayGuest();
    if (userAction) toast('请先在「我的 → 缴费账号」填写姓名和学号');
    return;
  }
  if (S.net.data) { renderNet(); runNetPending(); return; }
  renderPayHome();
  if (_netAutoLoginPromise) {
    if (userAction) toast('正在登录缴费平台，请稍候…');
    return;
  }
  if (S.net.loading) {
    if (userAction) toast('正在重新进入缴费平台，请稍候…');
    return;
  }
  const reBtn = $('netReenterBtn');
  if (reBtn) btnBusy(reBtn, true, '进入中…');
  if (userAction) toast('正在重新连接缴费平台…');
  const modeAt = S.payMode;
  S.net.loading = true;
  try {
    const h = await netHome();
    // 加载途中用户切到学杂费/离开缴费页时，旧响应不能把页面改回网络缴费。
    if (S.payMode !== modeAt || currentPageId() !== 'pay') return;
    if (h.needLogin) {
      // 没有 NetSf 会话：直接用本机姓名+学号跑后台验证码登录。
      // 成功会 renderNet，失败会显示验证码/重试页。
      if (payHasIdentity()) { await netAutoLogin({ userAction: !!userAction }); return; }
      renderNetLogin('请先在「我的 → 缴费账号」填写姓名和学号');
      return;
    }
    S.net.data = h.data;
    renderNet();
    loadJccNotices(false);
    runNetPending();
    if (userAction) toast('已重新进入缴费平台');
  } catch (e) {
    // 校方平台不可达时保持分类首页；具体项目页会给出可重试的友好提示。
    if (userAction) toast('重新进入失败：' + (e.message || '校方平台无响应'));
  } finally {
    S.net.loading = false;
    if (reBtn) btnBusy(reBtn, false);
  }
}

async function netParseHome(r) {
  if (!r || !r.body) return null;
  const raw = String(r.body || '');
  // 登录页本身也常返回 200，不能只看状态码。
  if ((r.url || '').indexOf('/REDACTED') >= 0) return null;
  const looksLogin = /id=["']valicode["']|GetValidateCode|name=["']valicode["']|id=["']btnLogOn["']/i.test(raw) ||
    /Account\/LogOn/i.test(String(r.url || ''));
  if (looksLogin) return null;
  const doc = xgDoc(raw);
  const text = (doc.body ? doc.body.textContent : '').replace(/\s+/g, ' ');
  // 2026-11 校方页面改版后，“学生信息”不一定原样出现。
  // 用“退出/注销”或登录后专属入口共同判断真实会话；只认“退出”
  // 会在改版后把已经登录的首页误判成未登录。
  const hasLogout = /退出|注销|LogOff|Logout/i.test(text) ||
    /\/REDACTED\/Account\/(LogOff|Logout)/i.test(raw);
  const hasHomeShell = /REDACTED\/(Home\/|Home\b|OtherItems|MyOrderList|Account\/(LogOff|Logout))/i.test(raw) ||
    /学生信息|个人中心|退出登录|安全退出|我的缴费|缴费记录|我的订单|缴费项目/.test(text);
  // 登录页没有“退出/注销”；只要出现登录后专属入口就按已登录处理，
  // 即使校方改版后不再显示“学生信息”或项目链接，也不能误判成未登录。
  if (!hasLogout && !hasHomeShell) return null;
  const sid = (/学号[:：]\s*([0-9A-Za-z]+)/.exec(text) || [])[1] || payAccount();
  const name = (/学生信息\s+(\S+)\s+退出/.exec(text) || [])[1] ||
    (/姓名[:：]\s*(\S+)/.exec(text) || [])[1] || payName();
  const major = ((/专业[:：]\s*(\S+)/.exec(text) || [])[1] || '').replace(/退出.*$/, '');
  const clazz = ((/班级[:：]\s*(\S+)/.exec(text) || [])[1] || '').replace(/退出.*$/, '');
  const cats = [];
  const seen = {};
  doc.querySelectorAll('a[href]').forEach(function (a) {
    const href = (a.getAttribute('href') || '').trim();
    const label = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (!href || !label || href.charAt(0) === '#') return;
    let full;
    try { full = new URL(href, r.url).href; } catch (e) { return; }
    if (!(full.indexOf('/REDACTED_API_PATH') >= 0 ||
          full.indexOf('/REDACTED_API_PATH') >= 0)) return;
    if (seen[full]) return;
    seen[full] = 1;
    cats.push({ name: label, url: full });
  });
  let others = [], otherSeen = {};
  try {
    const o = await http('GET', NET_BASE + '/REDACTED_API_PATH', { 'User-Agent': NET_UA }, '', false);
    const od = xgDoc(o.body);
    od.querySelectorAll('a[href]').forEach(function (a) {
      const href = (a.getAttribute('href') || '').trim();
      const label = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (!href || !label || /退出|返回|首页|登录/.test(label)) return;
      let full;
      try { full = new URL(href, o.url).href; } catch (e) { return; }
      if (!/OtherItems\/GetOtherItems|OtherItems_ele/.test(full)) return;
      if (otherSeen[full]) return;
      otherSeen[full] = 1;
      // 校方 OtherItems 的页面在浏览器里会先跳微信；应用内会先按已登录的
      // NetSf 会话读取表单，能解析就直接在本系统填写。只有真正跳回
      // 微信授权页时，才在二级页说明平台限制。
      const wx = false;
      others.push({ name: label, url: full, external: full.indexOf(NET_BASE) !== 0, wechat: wx });
    });
  } catch (e) {}
  let orders = [];
  try {
    const o = await http('GET', NET_BASE + '/REDACTED_API_PATH', { 'User-Agent': NET_UA }, '', false);
    const ot = (xgDoc(o.body).body.textContent || '').replace(/\s+/g, ' ');
    const re = /订单：\s*(HHXY\d+)\s*(已支付|未支付)\s*金额：\s*¥\s*([\d.]+)\s*时间：\s*([\d\-: ]+)/g;
    let m;
    while ((m = re.exec(ot))) {
      orders.push({ id: m[1], status: m[2], amount: parseFloat(m[3]), time: m[4].trim() });
    }
    const re2 = /收费单号：\s*(\d+)\s*金额：\s*¥\s*([\d,]+\.\d+)\s*时间：\s*([\d\-: ]+)/g;
    while ((m = re2.exec(ot))) {
      orders.push({ id: m[1], status: '收费单',
        amount: parseFloat(m[2].replace(/,/g, '')), time: m[3].trim() });
    }
    // 订单详情链接里带 idmac；没有它，校方详情页打不开。
    const idmac = {};
    const lre = /MyOrderDetails\/([A-Za-z0-9_-]+)\?idmac=([0-9A-Fa-f]+)/g;
    while ((m = lre.exec(o.body || ''))) idmac[m[1]] = m[2];
    orders.forEach(function (x) { x.idmac = idmac[x.id] || ''; });
  } catch (e) {}
  return { ok: true, data: { user: { name: name, sid: sid, major: major, clazz: clazz },
    categories: cats, others: others, orders: orders.slice(0, 50),
    updated: new Date().toLocaleString('zh-CN', { hour12: false }) } };
}

async function netHome() {
  // 先读根地址；再读登录后明确设置的 Home/Index，兼容校方首页改版或
  // 登录后只放行 returnurl 页面的情况。
  const urls = [NET_BASE + '/REDACTED_API_PATH', NET_BASE + '/REDACTED_API_PATH'];
  const headers = {
    'User-Agent': NET_UA,
    'Referer': NET_BASE + '/REDACTED_API_PATH',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache'
  };
  for (let i = 0; i < urls.length; i++) {
    try {
      const r = await http('GET', urls[i], headers, '', false);
      const parsed = await netParseHome(r);
      if (parsed && parsed.ok) return { ok: true, needLogin: false, data: parsed.data };
    } catch (e) {}
  }
  return { ok: false, needLogin: true };
}

/* 登录接口返回 1 后，校方首页偶尔还没同步出“学生信息/退出”。
   这里只判断会话本身是否已经建立，不再要求首页必须包含某个旧版标记。 */
async function netSessionAlive() {
  const urls = [
    NET_BASE + '/REDACTED_API_PATH',
    NET_BASE + '/REDACTED_API_PATH',
    NET_BASE + '/REDACTED_API_PATH'
  ];
  const headers = {
    'User-Agent': NET_UA,
    'Referer': NET_BASE + '/REDACTED_API_PATH',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache'
  };
  for (let i = 0; i < urls.length; i++) {
    try {
      const r = await http('GET', urls[i], headers, '', false);
      if (!r || !(r.status >= 200 && r.status < 400)) continue;
      const raw = String((r && r.body) || '');
      if (netWechatRedirect(r)) return false;
      const login = /id=["']valicode["']|GetValidateCode|id=["']btnLogOn["']|Account\/LogOn/i.test(raw) ||
        String((r && r.url) || '').indexOf('/REDACTED') >= 0;
      if (login) return false;
      const shell = /REDACTED\/(OtherItems|MyOrderList|Home)|退出|注销|LogOff|个人中心|缴费项目|缴费记录|我的订单|学生信息/i.test(raw);
      if (shell && raw.length > 80) return true;
    } catch (e) {}
  }
  return false;
}

/* 登录接口返回 1 后，等校方会话真正建立；成功返回首页数据，失败返回 null。 */
async function netWaitSession() {
  let h = { needLogin: true };
  await new Promise(function (r) { setTimeout(r, 250); });
  for (let i = 0; i < 6; i++) {
    if (i) await new Promise(function (r) { setTimeout(r, 350 + i * 300); });
    h = await netHome();
    if (h && h.data) break;
  }
  if (!h || !h.data) {
    const alive = await netSessionAlive();
    if (alive) h = netLocalHome();
  }
  return (h && h.data) ? h : null;
}

/* 校方登录已返回 1，但首页结构变了：先用本机身份进入分类页，
   后续项目页仍使用真实校方会话；不要把已登录用户挡在登录页。 */
function netLocalHome() {
  return {
    ok: true,
    needLogin: false,
    soft: true,
    data: {
      user: {
        name: payName() || '同学',
        sid: payAccount() || '',
        major: '',
        clazz: (S.profile && S.profile.clazz) || ''
      },
      categories: [],
      others: [],
      orders: [],
      updated: new Date().toLocaleString('zh-CN', { hour12: false })
    }
  };
}

function renderNetLogin(msg) {
  const box = $('payBox');
  if (!box) return;
  const can = !!(payName() && payAccount());
  box.innerHTML = '<div class="card"><div class="card-head"><h3>网络自助缴费</h3>' +
    '<span class="cap">后台自动识别</span></div>' +
    '<p class="tip">缴费平台仍需校方验证码。应用会在后台自动识别并提交，验证码仍由校方校验；' +
    '识别不确定时自动换一张重试。</p>' +
    '<div class="kv"><span>姓名</span><b class="secret">' + esc(payName() || '未填写') + '</b></div>' +
    '<div class="kv"><span>学号</span><b class="secret">' + esc(maskAccount(payAccount()) || '未填写') + '</b></div>' +
    '<div class="tip" style="color:#b46a00" id="netMsg">' + esc(msg || (can ? '正在自动登录…' : '请先补全缴费姓名和学号')) + '</div>' +
    '<div class="row">' +
    (can ? '<button class="btn pri" id="netLoginBtn" onclick="netAutoLogin()">自动登录</button>' :
      '<button class="btn pri" onclick="openPage(\'me-account\')">去补全账号</button>') +
    '<button class="btn" id="netReenterBtn" onclick="onNetOpen(true)">重新进入</button></div></div>';
}

async function netNewCaptcha() {
  // 保留旧入口：先走后台自动识别；连续失败会切换成手动输入。
  return netAutoLogin();
}

/* ---------- 缴费平台手动验证码（自动识别连续失败后的兜底） ---------- */
function renderNetLoginManual() {
  const box = $('payBox');
  if (!box) return;
  const m = S.net.manual || {};
  box.innerHTML = '<div class="card"><div class="card-head"><h3>网络自助缴费</h3>' +
    '<span class="cap">手动输入验证码</span></div>' +
    '<p class="tip">自动识别没有通过，请照图片输入 4 位验证码；看不清就点图片换一张。</p>' +
    '<div class="kv"><span>姓名</span><b class="secret">' + esc(payName() || '未填写') + '</b></div>' +
    '<div class="kv"><span>学号</span><b class="secret">' + esc(maskAccount(payAccount()) || '未填写') + '</b></div>' +
    '<div class="cap-row"><input id="netCapCode" type="text" inputmode="latin" autocomplete="off" ' +
    'maxlength="6" placeholder="输入验证码" ' +
    'onkeydown="if(event.key===\'Enter\')netManualLogin()">' +
    (m.img ? '<img id="netCapImg" src="' + esc(m.img) + '" alt="验证码" onclick="netManualRefresh()">' : '') +
    '</div>' +
    (m.msg ? '<div class="tip" style="color:#b46a00">' + esc(m.msg) + '</div>' : '') +
    '<div class="row"><button class="btn pri" id="netManualBtn" onclick="netManualLogin()">登录</button>' +
    '<button class="btn" onclick="netManualRefresh()">换一张</button></div></div>';
  setTimeout(function () {
    const i = $('netCapCode'); if (i) { try { i.focus(); } catch (e) {} }
  }, 100);
}
async function netManualStart(msg) {
  S.net.manual = { img: '', msg: msg || '' };
  renderNetLoginManual();
  try { S.net.manual.img = await netCaptcha(); }
  catch (e) { S.net.manual.msg = '验证码获取失败，请点“换一张”重试'; }
  renderNetLoginManual();
}
async function netManualRefresh() {
  const m = S.net.manual || { msg: '' };
  m.img = '';
  S.net.manual = m;
  renderNetLoginManual();
  try { S.net.manual.img = await netCaptcha(); }
  catch (e) { S.net.manual.msg = '验证码获取失败，请重试'; }
  renderNetLoginManual();
}
async function netManualLogin() {
  if (!S.net.manual) return;
  const inp = $('netCapCode');
  const code = String((inp && inp.value) || '').replace(/[^0-9A-Za-z]/g, '');
  if (!/^[A-Za-z0-9]{4,6}$/.test(code)) { toast('请输入图片里的验证码'); return; }
  const btn = $('netManualBtn');
  if (btn) { btn.disabled = true; btnBusy(btn, true, '登录中…'); }
  try {
    const out = await netSubmitLogin(code);
    if (out !== '1') {
      S.net.manual.msg = '校方未接受：' + (out.slice(0, 40) || '验证码错误');
      await netManualRefresh();
      toast('验证码不正确，已换一张');
      return;
    }
    const h = await netWaitSession();
    if (!h) {
      S.net.manual.msg = '登录成功但校方会话没建立，请重试';
      await netManualRefresh();
      return;
    }
    S.net.data = h.data; S.net.cap = null; S.net.loginAt = Date.now(); S.net.manual = null;
    renderNet(); loadJccNotices(false); runNetPending();
    toast('已登录缴费平台');
    scheduleSaveCookies();
    if (S.net.pendingElec) {
      S.net.pendingElec = false;
      try { await netStartElec(); } catch (e) {}
    }
  } catch (e) {
    S.net.manual.msg = (e && e.message) || '登录失败';
    renderNetLoginManual();
  } finally {
    if (btn) { btnBusy(btn, false); btn.disabled = false; }
  }
}

async function netSubmitLogin(code) {
  const body = 'userid=' + netB64Url(payAccount()) +
    '&username=' + netB64Url(payName()) +
    '&valicode=' + encodeURIComponent(code);
  const r = await http('POST', NET_BASE + '/REDACTED_API_PATH',
    { 'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest', 'Referer': NET_LOGIN,
      'Origin': NET_BASE, 'Accept': '*/*',
      'User-Agent': NET_UA }, body, false);
  return (r.body || '').trim();
}

let _netAutoLoginPromise = null;

async function netAutoLoginOnce(opts) {
  /* 源码展示版：网费自动验证码登录已删除。 */
  return false;
  opts = opts || {};
  const silent = !!opts.silent;
  // force：调用方已经确认会话失效（请求被校方打回登录页），不再相信
  // “复用已有会话”的判断，直接做一次真实验证码登录。
  const force = !!opts.force;
  S.net.lastLoginError = '';
  // 新的一轮登录从头开始；上次残留的手动验证码卡片不再生效。
  S.net.manual = null;
  try { requirePayIdentity(); } catch (e) {
    S.net.lastLoginError = e.message;
    if (!silent) renderNetLogin(e.message);
    return false;
  }
  // 先复用已有会话。上一次登录可能已经成功，只是首页结构变化导致没解析出来；
  // 这时再跑一次验证码登录会无谓地作废旧会话，还可能触发校方风控。
  // force 时不走这段：上一请求已经被打回登录页，这里的“成功”判断不可信。
  if (!force) try {
    const pre = await netHome();
    if (pre && pre.data) {
      S.net.data = pre.data;
      if (!silent) {
        renderNet();
        loadJccNotices(false);
        runNetPending();
        toast('已恢复缴费会话');
      }
      scheduleSaveCookies();
      return true;
    }
    if (await netSessionAlive()) {
      S.net.data = netLocalHome().data;
      if (!silent) {
        renderNet();
        loadJccNotices(false);
        runNetPending();
        toast('已恢复缴费会话');
      }
      scheduleSaveCookies();
      return true;
    }
  } catch (ePre) {}
  const btn = $('netLoginBtn');
  if (btn) { btn.disabled = true; btnBusy(btn, true, '登录中…'); }
  if (!silent) toast('正在识别验证码并登录缴费平台…');
  if (window.HYCap) { try { await HYCap.warmup(); } catch (e) {} }
  let last = '';
  let badOcr = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const cap = await netCaptcha();
      let code = '', conf = 0, cand = null;
      if (HAS_BRIDGE && window.HYCap) {
        // 原生 OCR 可能一直不回调，和生活缴费一样必须有硬超时。
        let r = await HYCap.solve(cap, 'net', { timeoutMs: 6000, topK: 3, variants: 3 });
        if ((!r.candidates.length || Number(r.candidates[0].score || 0) < 0.55) && HYCap.remoteConsent()) {
          try {
            const rr = await HYCap.remoteSolve(cap, 'net', { timeoutMs: 12000 });
            if (rr.candidates.length) {
              const seen = {};
              const merged = [];
              r.candidates.concat(rr.candidates).forEach(function (c) {
                if (!c || !c.text || seen[c.text]) return;
                seen[c.text] = 1; merged.push(c);
              });
              merged.sort(function (a, b) { return (b.score || 0) - (a.score || 0); });
              r = Object.assign({}, r, { candidates: merged });
            }
          } catch (e) {}
        }
        cand = r.candidates[0] || null;
        code = cand ? cand.text : '';
        conf = cand ? cand.meanConf : 0;
        HYCap.stat('net', cand ? 'ocr' : 'ocr_low', {
          attempt: attempt, ocrLen: code.length, conf: conf,
          minConf: cand ? cand.minConf : 0, margin: cand ? cand.margin : 0,
          model: (r.meta && r.meta.modelVersion) || '', ms: r.ms || 0
        });
      }
      if (!/^[A-Za-z0-9]{4,6}$/.test(code) || conf < 0.18) {
        last = '验证码自动识别不确定';
        badOcr++;
        // 可见流程里连续两次自动识别没结果，就和学杂费一样改成手动输入，
        // 不再让用户只能反复点“自动登录”。
        if (!silent && badOcr >= 2) {
          try { await netManualStart('自动识别没有通过，请照图片输入验证码'); } catch (e) {}
          return false;
        }
        continue;
      }
      const out = await netSubmitLogin(code);
      if (out !== '1') {
        last = out.slice(0, 60) || '校方未接受登录';
        if (window.HYCap) HYCap.stat('net', HYCap.stageOf('net', last), { attempt: attempt, ocrLen: code.length });
        if (!payCaptchaTrouble(last)) break;
        continue;
      }
      if (window.HYCap) {
        HYCap.stat('net', 'success', { attempt: attempt, ocrLen: code.length, outcome: 'ok' });
        try { HYCap.saveSuccessSample(cap, code, 'net'); } catch (e) {}
      }
      // 校方登录成功后 Cookie 写入/会话初始化可能慢半拍；连续读几次，
      // 不要刚登录 450ms 就判失败。改版首页可能不再出现“学生信息/退出”，
      // 所以最后再用 OtherItems/MyOrderList 验证会话，成功后允许本地身份兜底。
      const h = await netWaitSession();
      if (!h) throw new Error('登录成功，但校方会话没有建立；已自动重试');
      S.net.data = h.data; S.net.cap = null; S.net.loginAt = Date.now(); S.net.manual = null;
      if (!silent) {
        renderNet();
        loadJccNotices(false);
        runNetPending();
        toast(h.soft ? '已进入缴费平台' : '已自动进入网络自助缴费');
      }
      await netSaveCookiesNow();
      scheduleSaveCookies();
      return true;
    } catch (e) {
      last = e.message || '网络异常';
      // 验证码错误、或已返回登录成功但会话还没建立，都值得换一张验证码再试。
      if (!payCaptchaTrouble(last) && !/会话没有建立|首页没有返回学生信息/.test(last)) break;
      if (/会话没有建立|首页没有返回学生信息/.test(last)) {
        await new Promise(function (r) { setTimeout(r, 600); });
      }
    }
  }
  S.net.lastLoginError = last || '请检查缴费姓名和学号';
  if (window.HYCap) HYCap.stat('net', 'fail', { outcome: 'fail' });
  if (btn) { btnBusy(btn, false); btn.disabled = false; }
  if (!silent) {
    if (!S.net.manual) {
      renderNetLogin('自动登录失败：' + S.net.lastLoginError + '。可点“自动登录”重试。');
      toast('自动登录失败：' + S.net.lastLoginError);
    } else {
      toast('自动登录未通过，请手动输入验证码');
    }
  }
  return false;
}

/* 页面自动登录和用户手点“自动登录”可能同时发生；只允许一个登录流程，
   避免两次验证码请求互相把对方的会话/验证码作废。 */
function netAutoLogin(opts) {
  if (_netAutoLoginPromise) return _netAutoLoginPromise;
  _netAutoLoginPromise = netAutoLoginOnce(opts).catch(function (e) {
    S.net.lastLoginError = (e && e.message) || '登录异常';
    return false;
  }).then(function (ok) {
    _netAutoLoginPromise = null;
    return ok;
  });
  return _netAutoLoginPromise;
}

/* 缴费平台自己的登录页标记。不能借用教务的 looksLogin（loginForm /
 * verifycode.servlet），那套标记在 REDACTED 登录页上根本不出现。 */
function netLooksLogin(r) {
  if (!r) return false;
  if ((r.url || '').indexOf('/REDACTED') >= 0) return true;
  const raw = String(r.body || '');
  return /id=["']valicode["']|name=["']valicode["']|GetValidateCode|id=["']btnLogOn["']/i.test(raw);
}
/* 缴费会话过期时先静默重登一次，再重试原请求；绝不无限重试。 */
function netNeedsLogin(r) { return netLooksLogin(r); }
let _netSilentLoginPromise = null;
/* 走到这里说明上一个请求已经被校方打回登录页，“复用已有会话”的判断不可信，
 * 必须真的用验证码登录一次；否则会出现“重登成功但重试仍是登录页”的死循环。 */
async function netSilentRelogin() {
  /* 源码展示版：网费静默续登录已删除。 */
  return false;
  if (S.suppressAutoLogin) return false;
  if (_netSilentLoginPromise) return _netSilentLoginPromise;
  _netSilentLoginPromise = netAutoLogin({ silent: true, force: true }).catch(function () {
    return false;
  }).then(function (ok) {
    _netSilentLoginPromise = null;
    // 成功的静默重登不是错误；只记录失败，避免每天都往错误中心写一条“ok”。
    try { if (!ok) errLogAdd('elec_diag', 'AUTH silent_relogin fail', '', false, 'paystep'); } catch (e) {}
    return ok;
  });
  return _netSilentLoginPromise;
}
async function netSaveCookiesNow() {
  try { if (typeof saveSessionCookies === 'function') await saveSessionCookies(); } catch (e) {}
}
async function netRestoreCookiesNow() {
  try { if (typeof restoreSessionCookies === 'function') await restoreSessionCookies(); } catch (e) {}
}
async function netFetchAuthed(method, url, headers, body, wantB64, timeoutMs) {
  const r = await http(method, url, headers, body, wantB64, timeoutMs);
  if (!netNeedsLogin(r)) return r;
  const ok = await netSilentRelogin();
  if (!ok) {
    /* 进程重启后能恢复，说明已保存的 Cookie 快照可能比当前会话更完整。
       自动重登失败时先模拟一次“重进软件”的 Cookie 恢复，再重试原请求。 */
    await netRestoreCookiesNow();
    await new Promise(function (x) { setTimeout(x, 400); });
    const revived = await http(method, url, headers, body, wantB64, timeoutMs);
    if (!netNeedsLogin(revived)) return revived;
    throw new Error('缴费会话已过期，自动重登失败，请点“重新登录缴费平台”');
  }
  // 登录成功后立刻保存一次 Cookie，不要只依赖延迟 1.2 秒的定时保存；
  // 重登失败时下一次恢复才能拿到这次的新会话。
  await netSaveCookiesNow();
  await new Promise(function (x) { setTimeout(x, 500); });
  let again = await http(method, url, headers, body, wantB64, timeoutMs);
  if (netNeedsLogin(again)) {
    // 仍然回到登录页：再给会话落盘一次时间，只多试一次，避免无限重试。
    await new Promise(function (x) { setTimeout(x, 900); });
    again = await http(method, url, headers, body, wantB64, timeoutMs);
  }
  if (netNeedsLogin(again)) {
    /* 仍然回登录页时，再恢复一次保存的 Cookie 快照并重试；
       这正是“重进软件后就好了”的路径，不再要求用户杀进程。 */
    await netRestoreCookiesNow();
    await new Promise(function (x) { setTimeout(x, 400); });
    again = await http(method, url, headers, body, wantB64, timeoutMs);
  }
  if (netNeedsLogin(again)) {
    // 同一页面 10 分钟内只记录一次诊断，避免同一用户反复产生重复错误。
    var now = Date.now();
    if (!S.net.retryStillAt || now - S.net.retryStillAt > 600000) {
      S.net.retryStillAt = now;
      try { errLogAdd('elec_diag', 'AUTH retry_still_login', '', false, 'paystep'); } catch (e) {}
    }
    throw new Error('缴费会话已过期，自动重登后仍未恢复，请点“重新登录缴费平台”');
  }
  return again;
}

/* 校方电费子页偶尔会把“缴费会话没建立”表现成微信 OAuth 跳转，
   这不是要用户去微信授权。先恢复/重建 NetSf 会话，再用同一个页面重试；
   只有会话确实恢复不了才让用户手动登录，不能再拿 openid 当借口。 */
function netWechatRedirect(r) {
  return !!r && ((String(r.url || '').indexOf('open.wechat.invalid') >= 0) ||
    /请在微信客户端打开/i.test(String(r.body || '')));
}
async function netRecoverNetSessionForPage(url, headers) {
  await netRestoreCookiesNow();
  await new Promise(function (r) { setTimeout(r, 300); });
  let r = null;
  try { r = await http('GET', url, headers, '', false); } catch (e) {}
  if (r && !netWechatRedirect(r) && !netNeedsLogin(r)) return r;
  let ok = false;
  try { ok = await netSilentRelogin(); } catch (e) {}
  if (ok) {
    await netSaveCookiesNow();
    await new Promise(function (x) { setTimeout(x, 500); });
    try { r = await http('GET', url, headers, '', false); } catch (e) {}
  }
  return r;
}

async function netLogin() { return netAutoLogin(); }

/* ---------- 日常缴费：校方 REDACTED 原生流程 ---------- */
const NET_RECHARGE = {
  xl: {
    label: '热水充值', icon: '热', setup: '/REDACTED_API_PATH',
    query: '/REDACTED_API_PATH', ok: ['1'],
    hint: '输入热水账户绑定的手机号', inputMode: 'tel',
    account: function (j) {
      return { id: j.msg || '', name: '', balance: j.data, extra: '' };
    }
  },
  qz: {
    label: '示例楼栋热水', icon: '热', setup: '/REDACTED_API_PATH',
    query: '/REDACTED_API_PATH', ok: ['0'],
    hint: '输入示例楼栋热水账户绑定的手机号', inputMode: 'tel',
    account: function (j) {
      return { id: j.data_telphone || '', name: j.data_name || '',
        balance: j.data_accountMoney, extra: j.data_accountMoney_given };
    }
  },
  zhys: {
    label: '直饮水充值', icon: '饮', setup: '/REDACTED_API_PATH',
    query: '/REDACTED_API_PATH', ok: ['1'],
    hint: '输入直饮水账户绑定的手机号', inputMode: 'tel',
    account: function (j) {
      return { id: j.msg || '', name: j.name || '', balance: j.data, extra: '' };
    }
  },
  // 自来水充值：校方官方入口要求微信授权，和空调电费一样用已登录拿到的
  // openid 作为 code 直接打开；查询用用户号或水表号，提交走 SubmitOrder_ele。
  fn: {
    label: '自来水充值', icon: '水', setup: '/REDACTED_API_PATH',
    query: '/REDACTED_API_PATH', ok: ['0'],
    hint: '输入用户号或水表号查询（不带空格）', inputMode: 'text', tel: false,
    needsOpenid: true, maxAmount: 1000, inputLabel: '用户号 / 水表号',
    placeholder: '用户号或水表号',
    account: function (j) {
      return { id: j.data_meterNo || j.data_userNo || '', name: j.data_name || '',
        balance: j.data_accountMoney, extra: j.data_address || '',
        address: j.data_address || '', acctOrgId: j.data_acctOrgId || '',
        userNo: j.data_userNo || '', meterNo: j.data_meterNo || '' };
    }
  }
};
/* 用缴费平台当前登录 Cookie 查询“热水充值”账户余额。
 * 这是校方水控账户的权威余额，单位是元；不要拿示例服务商/示例洗浴 App 的钱包
 * 分值来顶替，否则 4.84 元会被按“分”显示成 48.44 元。
 * 查询接口与官方充值流程 netFlowQuery() 完全一致。 */
async function netRechargeBalance(kind, phone) {
  const cfg = NET_RECHARGE[kind];
  if (!cfg) throw new Error('未知热水账户类型');
  const v = String(phone || '').replace(/\D/g, '');
  if (cfg.tel !== false && !/^1\d{10}$/.test(v)) {
    throw new Error('缺少热水账户绑定的11位手机号');
  }
  const r = await netFetchAuthed('POST', NET_BASE + cfg.query,
    { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
      'Referer': NET_BASE + cfg.setup, 'User-Agent': NET_UA },
    'id=' + encodeURIComponent(v), false);
  const j = netJson(r);
  if (!j || cfg.ok.indexOf(String(j.code)) < 0) {
    throw new Error((j && (j.msg || j.Msg)) || '校方热水账户查询失败');
  }
  const a = cfg.account(j);
  const n = Number(a && a.balance);
  if (!isFinite(n)) throw new Error('校方热水账户没有返回余额');
  return {
    kind: kind, id: a.id || '', name: a.name || '', balance: n,
    extra: a.extra == null ? '' : a.extra, source: 'cookie', at: Date.now()
  };
}
/* 校内缴费分类与各自的历史记录。
 * 分类来源是校方 MyOrderList + 每笔订单的校方详情页（订单明细里的项目名）。
 * 包含用户以前在官方平台产生的订单，不再只记录本应用生成的订单。
 * 未返回项目名的订单不猜金额/时间，保留在“未分类”里，等校方返回后再归类。 */
const NET_CAT_HISTORY_KEY = 'hy_net_cat_history_v1';
const NET_OFFICIAL_HISTORY_KEY = 'hy_net_official_history_v2';
const NET_CATS = [
  { key: 'elec', label: '照明电费', sub: '房间号 · 校方余额', icon: '照', action: 'netStartElec()' },
  { key: 'air', label: '空调电费', sub: '校区 · 楼栋 · 房间 · 电表', icon: '空', action: 'netStartAir()' },
  { key: 'fn', label: '自来水充值', sub: '用户号 / 水表号 · 校方账户', icon: '水', action: "netStartRecharge('fn')" },
  { key: 'xl', label: '热水充值', sub: '手机号绑定账户', icon: '热', action: "netStartRecharge('xl')" },
  { key: 'zhys', label: '直饮水充值', sub: '手机号绑定账户', icon: '饮', action: "netStartRecharge('zhys')" },
  { key: 'qz', label: '示例楼栋热水', sub: '单独水控账户', icon: '16', action: "netStartRecharge('qz')" },
  { key: 'dues', label: '团费', sub: '示例银行 · 姓名 / 学工号', icon: '团', action: "netStartBankItem('dues')" },
  { key: 'card', label: '校园卡充值', sub: '示例银行 · 一卡通账户', icon: '卡', action: "netStartBankItem('card')" }
];
/* 示例银行缴费项目代码来自银行 App“扫码缴费”二维码；项目仅允许银行 App渠道打开。
 * 应用把二维码和预填信息一起交给银行 App，打不开时退回扫二维码。 */
const BANK_LIFE_ITEMS = {
  // 示例项目：正式接入时请替换为自己的项目代码。
  dues: { code: 'JF-EPAY-PLACEHOLDER-1', name: '团费',
    project: '示例高校示例学院团费', qr: 'img/bank_dues_qr.png' },
  card: { code: 'JF-EPAY-PLACEHOLDER-2', name: '校园卡充值',
    project: '示例高校校园卡充值', qr: 'img/bank_card_qr.png' }
};
const BANK_CARD_NO_KEY = 'hy_ecard_no_v1';
const PAY_BANK_VAULT_PREFIX = 'pay_bank_card_';
const PAY_BANK_CARD_TTL = 24 * 3600 * 1000;
const PAY_SCHOOL_NAME = '某高校';
const PAY_SCHOOL_ACCOUNT_FULL = 'BANK_ACCOUNT_PLACEHOLDER';
const PAY_SCHOOL_ACCOUNT_MASK = 'BANK_ACCOUNT_MASK_PLACEHOLDER';
const PAY_SCHOOL_BANK = '示例银行示例分行营业部';
let _payBankCardMemo = null;
let _payBankCardFull = '';
let _payBankCardFetchAt = 0;
function bankCardNo() {
  try { return String(HY.store.getItem(BANK_CARD_NO_KEY) || ''); } catch (e) { return ''; }
}
/* 校方绑定的银行卡：myBankCardList 返回 eyhzh 密文，官方用 AES-CBC
 * (key/iv 固定) 解密后只显示打码卡号。这里同样只在内存/加密存储里
 * 保留打码结果，不用完整卡号做任何请求或展示。 */
function payBankCardVaultKey() {
  const sid = String(payAccount() || '').replace(/[^0-9A-Za-z_-]/g, '');
  return sid ? PAY_BANK_VAULT_PREFIX + sid : '';
}
function payMaskBankCard(raw) {
  const s = String(raw || '').replace(/\s+/g, '');
  if (!s) return '';
  if (/[*＊]/.test(s)) return s;
  const d = s.replace(/\D/g, '');
  if (d.length >= 12) return d.slice(0, 4) + '****' + d.slice(-6);
  if (d.length >= 7) return d.slice(0, 2) + '****' + d.slice(-4);
  return s;
}
function payFormatFullCard(raw) {
  const d = String(raw || '').replace(/[^\d]/g, '');
  return d ? d.replace(/(\d{4})(?=\d)/g, '$1 ') : String(raw || '');
}
let _payCardFullMap = {};
let _payCardSeq = 0;
function payCardRevealBtn(masked, full) {
  const v = String(masked || '').trim();
  if (!v) return '';
  let key = '';
  const f = String(full || '').replace(/\s+/g, '');
  if (f && !/[*＊]/.test(f) && f.replace(/\D/g, '').length >= 12) {
    key = 'pc' + (++_payCardSeq);
    _payCardFullMap[key] = f;
  }
  return '<button type="button" class="card-reveal" data-masked="' + esc(v) +
    (key ? '" data-card-key="' + key : '') +
    '" data-revealed="0" title="点击显示完整卡号" onclick="payBankCardReveal(this)">' +
    esc(v) + '</button>';
}
async function payBankCardReveal(btn) {
  if (!btn) return;
  const masked = String(btn.getAttribute('data-masked') || '').trim();
  if (!masked) return;
  if (btn.getAttribute('data-revealed') === '1') {
    btn.textContent = masked;
    btn.setAttribute('data-revealed', '0');
    return;
  }
  const key = btn.getAttribute('data-card-key') || '';
  let full = key ? _payCardFullMap[key] : _payBankCardFull;
  if (!full) {
    try { await payFetchBankCard(true); } catch (e) {}
    full = _payBankCardFull;
  }
  const digits = String(full || '').replace(/\D/g, '');
  const last4 = masked.replace(/\D/g, '').slice(-4);
  if (!digits || (last4 && digits.slice(-4) !== last4)) {
    toast('校方只返回了打码卡号');
    return;
  }
  btn.textContent = payFormatFullCard(full);
  btn.setAttribute('data-revealed', '1');
  setTimeout(function () {
    if (btn.getAttribute('data-revealed') === '1') {
      btn.textContent = masked;
      btn.setAttribute('data-revealed', '0');
    }
  }, 15000);
}
function payDecryptBankCard(enc) {
  /* 源码展示版：银行卡密文解密实现已删除。 */
  return '';
  if (!enc || !window.CryptoJS || !CryptoJS.AES) return '';
  try {
    const keyText = 'REDACTED_AES_KEY_PLACEHOLDER';
    const key = CryptoJS.enc.Utf8.parse(keyText);
    const iv = CryptoJS.enc.Utf8.parse(keyText.slice(0, 16));
    const dec = CryptoJS.AES.decrypt(
      { ciphertext: CryptoJS.enc.Base64.parse(String(enc)) },
      key, { iv: iv, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.ZeroPadding });
    return dec.toString(CryptoJS.enc.Utf8).replace(/\0/g, '');
  } catch (e) { return ''; }
}
function payBankNameFromCard(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  if (/^(6228|6229|9559)/.test(d)) return '示例银行';
  if (/^6222/.test(d)) return '中国工商银行';
  if (/^(6217|6227|4367)/.test(d)) return '中国建设银行';
  return '';
}
function payBankNameFromCode(code) {
  const c = String(code || '').toUpperCase();
  const map = { ABC: '示例银行', ICBC: '中国工商银行', CCB: '中国建设银行',
    BOC: '中国银行', BOCOM: '交通银行', PSBC: '中国邮政储蓄银行',
    CMB: '招商银行', CITIC: '中信银行', CMBC: '中国民生银行' };
  return map[c] || '';
}
/* 校方绑定银行卡的后四位就是一卡通后四位：读取后自动带入校园卡号。 */
function paySyncCampusLast4(masked) {
  const last4 = String(masked || '').replace(/\D/g, '').slice(-4);
  if (last4.length !== 4) return '';
  try { HY.store.setItem(BANK_CARD_NO_KEY, last4); } catch (e) {}
  return last4;
}
async function payBankCardSave(card) {
  _payBankCardMemo = card;
  if (card && card.masked) paySyncCampusLast4(card.masked);
  if (!HAS_BRIDGE || !card || !card.masked) return;
  const key = payBankCardVaultKey();
  if (!key) return;
  try {
    await nativeCall('save', key, JSON.stringify({
      masked: card.masked, bank: card.bank || '', at: card.at || Date.now()
    }));
  } catch (e) {}
}
function payBankCardClear() {
  _payBankCardMemo = null;
  _payBankCardFull = '';
  _payBankCardFetchAt = 0;
  _payCardFullMap = {};
  _payCardSeq = 0;
  if (!HAS_BRIDGE) return;
  const key = payBankCardVaultKey();
  if (!key) return;
  try { nativeCall('save', key, '').catch(function () {}); } catch (e) {}
}
async function payBankCardLoad() {
  if (_payBankCardMemo) return _payBankCardMemo;
  if (!HAS_BRIDGE) return null;
  const key = payBankCardVaultKey();
  if (!key) return null;
  try {
    const r = await nativeCall('load', key);
    const d = JSON.parse(r && r.value || '{}');
    if (d && d.masked) {
      _payBankCardMemo = d;
      paySyncCampusLast4(d.masked);
    }
  } catch (e) {}
  return _payBankCardMemo;
}
async function payFetchBankCard(force) {
  let memo = _payBankCardMemo;
  if (!memo) memo = await payBankCardLoad();
  if (!S.pay || !S.pay.token) return memo;
  if (!force && memo && memo.at && Date.now() - Number(memo.at) < PAY_BANK_CARD_TTL) return memo;
  if (!force && Date.now() - _payBankCardFetchAt < 60 * 1000) return memo;
  _payBankCardFetchAt = Date.now();
  try {
    const j = await payReq('GET', '/REDACTED_API_PATH');
    if (!j || !j.success) return memo;
    let d = j.data;
    if (Array.isArray(d)) d = d[0];
    if (!d || typeof d !== 'object') return memo;
    const plain = payDecryptBankCard(d.eyhzh) || String(d.yhzh || '');
    const masked = payMaskBankCard(plain);
    if (!masked) return memo;
    // 完整卡号只放内存，供用户点按临时查看；不写原生存储。
    _payBankCardFull = /[*＊]/.test(plain) ? '' : String(plain || '');
    const bank = String(d.bankmc || '') || payBankNameFromCode(d.bank) ||
      payBankNameFromCard(plain);
    const out = { masked: masked, bank: bank, at: Date.now() };
    await payBankCardSave(out);
    return out;
  } catch (e) {
    return memo;
  }
}
function payBankCardEnsure(rerender) {
  const memo = _payBankCardMemo;
  if (memo && memo.at && Date.now() - Number(memo.at) < PAY_BANK_CARD_TTL) return;
  payFetchBankCard(false).then(function (card) {
    if (card && typeof rerender === 'function') {
      try { rerender(); } catch (e) {}
    }
  }).catch(function () {});
}
function saveBankCardNo() {
  const el = $('bankCardNo');
  const v = String(el ? el.value : '').replace(/\D/g, '').slice(-4);
  try { HY.store.setItem(BANK_CARD_NO_KEY, v); } catch (e) {}
  toast('校园卡后四位已保存');
  renderBankLifeStep();
}
function bankGradeYear() {
  const sid = String(payAccount() || S.acc || '').replace(/\D/g, '');
  const y = parseInt(sid.slice(0, 4), 10);
  if (y >= 2000 && y <= 2100) return String(y);
  return String(new Date().getFullYear());
}
function bankLifeUrl(kind) {
  const it = BANK_LIFE_ITEMS[kind] || BANK_LIFE_ITEMS.dues;
  const inp = {};
  if (kind === 'card') {
    // 校园卡充值页只认卡号后四位，传完整卡号反而会填错。
    const last4 = String(bankCardNo() || '').replace(/\s+/g, '').slice(-4);
    if (last4) inp.input1 = last4;
    if (payName()) inp.input2 = payName();
  } else {
    // 团费页的字段顺序是 input1=姓名、input2=学工号、input3=所在年级。
    // 之前把姓名/学工号放反：银行 App自动带入后“姓名”显示学号、“学工号”显示姓名。
    if (payName()) inp.input1 = payName();
    if (payAccount()) inp.input2 = payAccount();
    inp.input3 = bankGradeYear();
  }
  let u = 'https://enjoy.bank.invalid/REDACTED?code=' + encodeURIComponent(it.code);
  if (Object.keys(inp).some(function (k) { return inp[k]; })) {
    u += '&userInput=' + encodeURIComponent(JSON.stringify(inp));
  }
  return u;
}
function netCatSvg(key) {
  const map = { elec: 'i-bolt', air: 'i-ac', fn: 'i-drop',
    xl: 'i-hot', zhys: 'i-drop', qz: 'i-building',
    dues: 'i-card', card: 'i-card' };
  return '<svg aria-hidden="true"><use href="#' + (map[key] || 'i-card') + '"></use></svg>';
}
/* 缴费流程页左侧图标：和外层分类网格使用同一套线性图标，
   不再用“电/水/热”这类单字方块。 */
function netFlowSvg(key) {
  return netCatSvg(key || 'card');
}
function netCatDef(key) {
  return NET_CATS.filter(function (x) { return x.key === key; })[0] || null;
}
function netCatStore() {
  try {
    const d = JSON.parse(HY.store.getItem(NET_CAT_HISTORY_KEY) || '{}');
    return d && typeof d === 'object' ? d : {};
  } catch (e) { return {}; }
}
function netCatSaveStore(d) {
  try { HY.store.setItem(NET_CAT_HISTORY_KEY, JSON.stringify(d)); } catch (e) {}
}
function netOfficialStore() {
  try {
    const d = JSON.parse(HY.store.getItem(NET_OFFICIAL_HISTORY_KEY) || '{}');
    return d && d.rows && typeof d.rows === 'object' ? d : { updatedAt: 0, rows: {} };
  } catch (e) { return { updatedAt: 0, rows: {} }; }
}
function netOfficialSaveStore(d) {
  try { HY.store.setItem(NET_OFFICIAL_HISTORY_KEY, JSON.stringify(d)); } catch (e) {}
}
function netOfficialRows(key) {
  const store = netOfficialStore();
  return Object.keys(store.rows || {}).map(function (k) { return store.rows[k]; })
    .filter(function (x) { return x && (!key || x.catKey === key); })
    .sort(function (a, b) { return String(b.time || '').localeCompare(String(a.time || '')); });
}
function netLocalCatFor(order) {
  const d = netCatStore();
  let hit = '';
  Object.keys(d).forEach(function (k) {
    if (hit) return;
    if ((Array.isArray(d[k]) ? d[k] : []).some(function (x) { return String(x.order) === String(order); })) hit = k;
  });
  return hit;
}
async function netOfficialDetail(order, idmac) {
  if (!order || !idmac) return null;
  try {
    const url = NET_BASE + '/REDACTED_API_PATH' +
      encodeURIComponent(order) + '?idmac=' + encodeURIComponent(idmac);
    const r = await http('GET', url, { 'User-Agent': NET_UA,
      'Referer': NET_BASE + '/REDACTED_API_PATH' }, '', false);
    if ((r.url || '').indexOf('/REDACTED') >= 0) return null;
    const d = netParseDetail(r.body || '');
    if (!d || (!d.orderNo && !d.amount && !d.items.length)) return null;
    let itemName = String(d.category || '').replace(/订单明细|查询支付结果|开始查询/g, '').trim();
    if (!itemName && d.items && d.items.length) {
      itemName = d.items.map(function (x) { return x.name; }).join(' ').trim();
    }
    return { itemName: itemName, catKey: netCatKeyFromLabel(itemName), detail: d };
  } catch (e) { return null; }
}
async function netSyncOfficialHistory(force) {
  if (S.net.officialSync) return S.net.officialSync;
  const orders = (S.net.data && S.net.data.orders) || [];
  if (!orders.length) return false;
  const store = netOfficialStore();
  const rows = store.rows || {};
  // 最近同步过且订单状态未变时，不重复打校方详情页。
  if (!force && store.updatedAt && Date.now() - Number(store.updatedAt) < 5 * 60 * 1000) return true;
  S.net.officialSync = (async function () {
    const work = orders.filter(function (o) {
      const old = rows[o.id];
      const needCat = !old || !old.catKey;
      const changed = !old || old.status !== o.status || String(old.amount) !== String(o.amount) ||
        old.time !== o.time || old.idmac !== (o.idmac || '');
      // force 用于用户主动刷新/支付结果回查：重新读取详情，顺便修正旧缓存里的项目名。
      return !!o.idmac && (force || needCat || changed);
    });
    let idx = 0;
    async function worker() {
      while (idx < work.length) {
        const o = work[idx++];
        const d = await netOfficialDetail(o.id, o.idmac || '');
        const old = rows[o.id] || {};
        rows[o.id] = {
          id: o.id, status: o.status, amount: o.amount, time: o.time,
          idmac: o.idmac || '', catKey: (d && d.catKey) || old.catKey || netLocalCatFor(o.id) || '',
          itemName: (d && d.itemName) || old.itemName || '',
          items: (d && d.detail && d.detail.items) || old.items || [],
          paid: /已支付/.test(String(o.status || '')) || !!(d && d.detail && d.detail.paid)
        };
      }
    }
    const workers = [];
    for (let i = 0; i < Math.min(4, work.length); i++) workers.push(worker());
    await Promise.all(workers);
    // 没 idmac 的订单也保留状态，只是无法读取分类。
    orders.forEach(function (o) {
      if (!rows[o.id]) {
        rows[o.id] = { id: o.id, status: o.status, amount: o.amount, time: o.time,
          idmac: o.idmac || '', catKey: '', itemName: '', items: [], paid: /已支付/.test(String(o.status || '')) };
      }
    });
    store.rows = rows;
    store.updatedAt = Date.now();
    netOfficialSaveStore(store);
    return true;
  })();
  try { return await S.net.officialSync; }
  finally { S.net.officialSync = null; }
}
function netCatRows(key) {
  const a = netCatStore()[key];
  return Array.isArray(a) ? a.slice().sort(function (x, y) {
    return String(y.time || '').localeCompare(String(x.time || ''));
  }) : [];
}
/* 同一房间/电表 24 小时内已有未支付订单时，不再生成第二笔。
 * 订单号在生成后即写入本地，因此 App 被杀掉/重启后仍然能拦住重复提交。 */
function netPendingOrderFor(kind, match) {
  const m = match || {};
  const now = Date.now();
  const rows = netCatRows(kind);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const st = String(r.status || '');
    if (r.credited || /已支付|已退款|已作废/.test(st)) continue;
    const t = Number(r.createdAt) || Date.parse(r.time) || 0;
    if (t && now - t > 24 * 3600 * 1000) continue;
    const meter = String(r.meter || r.guid || r.query || '');
    const room = String(r.room || '');
    if (m.meter && meter && meter === String(m.meter)) return r;
    if (m.guid && String(r.guid || '') === String(m.guid)) return r;
    if (m.query && String(r.query || '') === String(m.query)) return r;
    if (m.room && room && room === String(m.room)) return r;
  }
  return null;
}
function netCatAdd(key, rec) {
  if (!netCatDef(key) || !rec || !rec.order) return;
  const d = netCatStore();
  const list = Array.isArray(d[key]) ? d[key] : [];
  const hit = list.filter(function (x) { return String(x.order) === String(rec.order); })[0];
  if (hit) Object.assign(hit, rec);
  else list.unshift(Object.assign({ status: '未支付', time: new Date().toLocaleString('zh-CN', { hour12: false }) }, rec));
  d[key] = list.slice(0, 40);
  netCatSaveStore(d);
  // 使用记录只记分类与订单尾号；订单对账字段走独立上报通道。
  usageAddAction('pay', 'order', key + ' ' + usageMaskOrder(rec.order));
  // 订单对账走独立通道：只上报核对必需字段，不受“使用日志不含金额”限制。
  try { payOrderEnqueue(key, rec); } catch (e) {}
}
function netCatUpdate(order, patch) {
  if (!order) return;
  const d = netCatStore();
  let changed = false;
  Object.keys(d).forEach(function (k) {
    (Array.isArray(d[k]) ? d[k] : []).forEach(function (r) {
      if (String(r.order) !== String(order)) return;
      Object.assign(r, patch || {});
      changed = true;
      try { payOrderEnqueue(k, r); } catch (e) {}
    });
  });
  if (changed) netCatSaveStore(d);
}
/* 支付结果回写本地记录：只更新/补一条，不再记一次“生成订单”的使用事件。 */
function netCatEnsure(key, rec) {
  if (!netCatDef(key) || !rec || !rec.order) return;
  const d = netCatStore();
  const list = Array.isArray(d[key]) ? d[key] : [];
  const hit = list.filter(function (x) { return String(x.order) === String(rec.order); })[0];
  if (hit) Object.assign(hit, rec);
  else list.unshift(Object.assign({ status: '未支付',
    time: new Date().toLocaleString('zh-CN', { hour12: false }) }, rec));
  d[key] = list.slice(0, 40);
  netCatSaveStore(d);
  try { payOrderEnqueue(key, rec); } catch (e) {}
}
function netCatSync(orders) {
  const list = orders || [];
  if (!list.length) return;
  const d = netCatStore();
  let changed = false;
  const changedRecs = [];
  Object.keys(d).forEach(function (k) {
    (Array.isArray(d[k]) ? d[k] : []).forEach(function (r) {
      const o = list.filter(function (x) { return String(x.id) === String(r.order); })[0];
      if (!o) return;
      const officialPaid = /已支付/.test(String(o.status || ''));
      const localPending = !!(r.pending || r.gatewayPaid ||
        /待.*对账|待入账|已扣款/.test(String(r.status || '')));
      const localCredited = !!r.credited;
      let recChanged = false;
      if (o.status) {
        // 校方已支付时以校方为准；校方仍显示未支付但网关已扣款时，
        // 本地必须保留“待对账”，不能被同步覆盖成普通的“未支付”。
        const nextStatus = (officialPaid || !(localPending || localCredited))
          ? o.status : (localCredited ? '已支付' : '待对账');
        if (nextStatus !== r.status) { r.status = nextStatus; recChanged = true; }
      }
      if (officialPaid && r.pending) { r.pending = false; recChanged = true; }
      if (officialPaid && r.gatewayPaid) { r.gatewayPaid = false; recChanged = true; }
      if (o.time && r.time !== o.time) { r.time = o.time; recChanged = true; }
      if (o.amount && Number(r.amount) !== Number(o.amount)) { r.amount = o.amount; recChanged = true; }
      if (o.idmac && r.idmac !== o.idmac) { r.idmac = o.idmac; recChanged = true; }
      if (recChanged) {
        changed = true;
        changedRecs.push([k, r]);
      }
    });
  });
  if (changed) netCatSaveStore(d);
  changedRecs.forEach(function (x) {
    try { payOrderEnqueue(x[0], x[1]); } catch (e) {}
  });
}
/* 生活缴费的“对方户名/对方账户”按表单实际提交的项目和账号生成：
 * 电费看房间/电表，热水看手机号，自来水看用户号/水表号，不统一写成学校公账。 */
function netMaskAccountValue(v) {
  const s = String(v || '').replace(/\s+/g, '');
  if (/^1\d{10}$/.test(s)) return s.slice(0, 3) + '****' + s.slice(-4);
  if (s.length > 14) return s.slice(0, 4) + '****' + s.slice(-4);
  return s;
}
function netPayeeForKind(kind, src) {
  const def = netCatDef(kind) || NET_RECHARGE[kind] || {};
  const label = def.label || '';
  const f = src || {};
  const acct = f.account || {};
  let account = '';
  if (kind === 'elec') {
    account = f.room || f.query || '';
  } else if (kind === 'air') {
    const room = f.room && typeof f.room === 'object' ? (f.room.name || f.room.id) : f.room;
    account = [f.campusName, f.building && f.building.name, room, f.meter]
      .filter(Boolean).join(' · ');
  } else if (kind === 'fn') {
    account = acct.meterNo || acct.userNo || f.meter || f.query || '';
  } else if (kind === 'xl' || kind === 'qz' || kind === 'zhys') {
    account = acct.id || acct.userNo || f.query || '';
  } else {
    account = f.room || f.meter || f.query || acct.id || '';
  }
  return {
    payeeName: label ? '某高校 · ' + label : '某高校',
    payeeAccount: String(account || ''),
    payeeKind: label
  };
}
function netCatRecordFor(order) {
  const d = netCatStore();
  const keys = Object.keys(d);
  for (let i = 0; i < keys.length; i++) {
    const list = Array.isArray(d[keys[i]]) ? d[keys[i]] : [];
    const rec = list.filter(function (x) { return String(x.order) === String(order); })[0];
    if (rec) return { key: keys[i], rec: rec };
  }
  return null;
}
function netCatKeyFromLabel(label) {
  const s = String(label || '');
  if (/空调/.test(s)) return 'air';
  if (/照明|电费/.test(s)) return 'elec';
  if (/学杂/.test(s)) return 'tuition';
  if (/直饮水|饮水/.test(s)) return 'zhys';
  if (/16|十六/.test(s) && /热水/.test(s)) return 'qz';
  if (/热水/.test(s)) return 'xl';
  if (/自来水|水表/.test(s)) return 'fn';
  return '';
}
function netCatAdopt(order, idmac, detail) {
  const key = netCatKeyFromLabel(detail && detail.category);
  if (!key || !order) return;
  netCatAdd(key, {
    order: String(order), idmac: idmac || '',
    amount: Number(String((detail && detail.amount) || '').replace(/[^\d.]/g, '')) || 0,
    status: detail && detail.paid ? '已支付' : '未支付',
    time: (detail && (detail.payTime || detail.orderTime)) || ''
  });
}
function netCatLatest(key) {
  return netCatRows(key)[0] || null;
}
/* 校方“我的记录”分类结果 + 本机刚生成、还没来得及同步的订单。
 * 只按订单号合并，不按金额/时间猜，避免把别的项目算进来。 */
function netCatDisplayRows(key) {
  const map = {};
  netOfficialRows(key).forEach(function (r) {
    if (r && r.id) map[String(r.id)] = r;
  });
  netCatRows(key).forEach(function (r) {
    const id = String(r.order || '');
    if (!id) return;
    const old = map[id] || {};
    const officialPaid = !!(old.paid || /已支付/.test(String(old.status || '')));
    const localPending = !!(r.pending || r.gatewayPaid ||
      /待.*对账|待入账|已扣款/.test(String(r.status || '')));
    const localCredited = r.credited === true || (
      r.balanceAfter != null && r.balanceBefore != null && r.amount != null &&
      (Number(r.balanceAfter) - Number(r.balanceBefore)) >= (Number(r.amount) - 0.01));
    let status = officialPaid ? '已支付' : (old.status || r.status || '未支付');
    if (localCredited) status = '已支付';
    else if (localPending && !officialPaid) status = '待对账';
    map[id] = Object.assign({}, old, {
      id: id,
      status: status,
      amount: Number(old.amount) > 0 ? old.amount : (r.amount || old.amount || 0),
      time: old.time || r.time || '',
      idmac: old.idmac || r.idmac || '',
      itemName: old.itemName || '',
      paid: officialPaid || localCredited,
      pending: localPending && !officialPaid && !localCredited,
      gatewayPaid: !!(old.gatewayPaid || r.gatewayPaid),
      credited: localCredited,
      room: old.room || r.room || '',
      guid: old.guid || r.guid || '',
      query: old.query || r.query || '',
      meter: old.meter || r.meter || '',
      payeeName: old.payeeName || r.payeeName || '',
      payeeAccount: old.payeeAccount || r.payeeAccount || '',
      payeeKind: old.payeeKind || r.payeeKind || '',
      balanceBefore: old.balanceBefore != null ? old.balanceBefore : r.balanceBefore,
      balanceAfter: old.balanceAfter != null ? old.balanceAfter : r.balanceAfter
    });
  });
  return Object.keys(map).map(function (k) { return map[k]; })
    .sort(function (a, b) { return String(b.time || '').localeCompare(String(a.time || '')); });
}
function netHistoryRowHtml(r, focus, key) {
  const st = netCatStatusText(r.status);
  const paid = st === '已支付';
  const pending = st === '待对账';
  const click = r.idmac ? ' onclick="netOpenRecord(\'' + esc(r.id) + '\',\'' + esc(r.idmac) +
    '\',\'' + esc(key || netLocalCatFor(r.id)) + '\')"' : '';
  return '<div class="pay-history-row' + (r.idmac ? ' clickable' : '') + (focus ? ' focus' : '') + '"' + click + '>' +
    '<span class="pay-st ' + (paid ? 'ok' : 'wait') + '">' + esc(st) + '</span>' +
    '<div><b class="secret">' + esc(r.id) + '</b><small>' + esc(r.time || '') +
      (r.itemName ? ' · ' + esc(r.itemName) : '') +
      (pending ? ' · 银行已扣款，等待校方入账' : '') + (focus ? ' · 本次查询' : '') + '</small></div>' +
    '<em>¥' + money(r.amount) + '</em></div>';
}
/* 每个缴费项目二级页内嵌的历史记录。 */
function netCatHistoryBlock(key, opts) {
  const cfg = netCatDef(key);
  if (!cfg) return '';
  const rows = netCatDisplayRows(key);
  // 流程首屏只保留“充值记录”入口；列表与同步放到独立二级页，返回时保留填写内容。
  return '<div class="nf-history nf-history-entry" role="button" tabindex="0" ' +
    'onclick="netOpenCategoryHistory(\'' + esc(key) + '\')">' +
    '<div class="nf-history-head"><b>充值记录</b><span class="nf-entry-arrow">›</span></div></div>';
}
async function netFlowSyncHistory() {
  loading(true, '正在同步校方缴费记录…');
  try {
    let h = await netHome();
    if (h && h.needLogin) {
      const ok = await netAutoLogin();
      if (!ok) throw new Error(S.net.lastLoginError || '缴费会话过期');
      h = await netHome();
    }
    if (!h || !h.ok) throw new Error(h && h.needLogin ? '缴费会话已过期' : '校方没有返回记录');
    S.net.data = h.data;
    netCatSync(h.data.orders || []);
    await netSyncOfficialHistory(true);
    if (S.net.flow && currentPageId() === 'paystep') renderNetFlow();
    else renderNet();
    toast('校方缴费记录已同步');
  } catch (e) {
    toast('同步失败：' + (e.message || '请稍后重试'));
  } finally { loading(false); }
}
function netCatStatusText(status) {
  const s = String(status || '');
  if (/已支付/.test(s)) return '已支付';
  if (/待.*对账|待入账|处理中|已扣款/.test(s)) return '待对账';
  return '未支付';
}
function netOpenCategoryHistory(key) {
  const cfg = netCatDef(key);
  if (!cfg) return;
  // 从某个缴费流程里点“全部”时记住来源，返回时回到原流程而不是丢掉填写内容。
  S.payStep = { type: 'nethistory', key: key,
    fromFlow: !!(S.net && S.net.flow) };
  openPage('paystep');
}
/* 缴费记录筛选：状态 + 关键字。只过滤当前项目已经同步下来的校方记录，
 * 不改写订单状态，也不为了筛选再向校方发请求。 */
function netRecordFilterState() {
  const st = S.payStep || {};
  const f = String(st.filter || 'all');
  return {
    filter: ['all', 'paid', 'pending', 'unpaid'].indexOf(f) >= 0 ? f : 'all',
    q: String(st.q || '').slice(0, 40)
  };
}
function netRecordFilterRows(rows) {
  const f = netRecordFilterState();
  const q = f.q.trim().toLowerCase();
  return (rows || []).filter(function (r) {
    const s = netCatStatusText(r.status);
    if (f.filter === 'paid' && s !== '已支付') return false;
    if (f.filter === 'pending' && s !== '待对账') return false;
    if (f.filter === 'unpaid' && s !== '未支付') return false;
    if (!q) return true;
    const hay = [r.id, r.itemName, r.room, r.guid, money(r.amount), r.time]
      .join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  });
}
function netRecordListHtml(rows, key) {
  const st = S.payStep || {};
  if (!rows.length) {
    return '<div class="pay-rec-empty"><b>没有符合条件的记录</b>' +
      '<small>换个状态或关键字试试</small>' +
      '<button class="btn sm" onclick="netRecordClearFilter()">清除筛选</button></div>';
  }
  return '<div class="pay-history-list" role="list">' + rows.map(function (r) {
    const focus = st.focus && String(st.focus) === String(r.id);
    return netHistoryRowHtml(r, focus, key);
  }).join('') + '</div>';
}
function netRecordRenderList() {
  const st = S.payStep;
  const cfg = st && netCatDef(st.key);
  const list = $('netRecordList');
  if (!st || !cfg || !list) return;
  const all = netCatDisplayRows(cfg.key);
  const rows = netRecordFilterRows(all);
  list.innerHTML = netRecordListHtml(rows, cfg.key);
  const num = $('netRecordCount');
  if (num) num.textContent = rows.length + ' / ' + all.length + ' 条';
  const exp = $('netRecordExport');
  if (exp) exp.disabled = !rows.length;
  document.querySelectorAll('.pay-rec-chip').forEach(function (b) {
    b.classList.toggle('on', b.getAttribute('data-f') === netRecordFilterState().filter);
  });
}
function netRecordFilterSet(f) {
  if (!S.payStep) return;
  S.payStep.filter = ['all', 'paid', 'pending', 'unpaid'].indexOf(f) >= 0 ? f : 'all';
  netRecordRenderList();
}
function netRecordFilterInput(v) {
  if (!S.payStep) return;
  S.payStep.q = String(v || '').slice(0, 40);
  netRecordRenderList();
}
function netRecordClearFilter() {
  if (!S.payStep) return;
  S.payStep.filter = 'all';
  S.payStep.q = '';
  const inp = $('netRecordSearch');
  if (inp) inp.value = '';
  netRecordRenderList();
}
function netRecordCsvText(rows, label) {
  const q = function (v) {
    return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  };
  const lines = [['订单号', '状态', '金额(元)', '项目', '时间', '房间', '电表', '校方已入账'].map(q).join(',')];
  rows.forEach(function (r) {
    lines.push([r.id, netCatStatusText(r.status), money(r.amount), r.itemName || label,
      r.time || '', r.room || '', r.guid || '', r.credited ? '是' : '否'].map(q).join(','));
  });
  return '﻿' + lines.join('\r\n') + '\r\n';
}
async function netExportRecords() {
  const st = S.payStep;
  const cfg = st && netCatDef(st.key);
  if (!cfg) return;
  const rows = netRecordFilterRows(netCatDisplayRows(cfg.key));
  if (!rows.length) { toast('没有可导出的记录'); return; }
  const csv = netRecordCsvText(rows, cfg.label);
  const d = new Date();
  const pad = function (n) { return (n < 10 ? '0' : '') + n; };
  const name = 'pay-records-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
    '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.csv';
  try {
    const r = await nativeCall('shareFile', name, csv, 'text/csv', '导出缴费记录');
    if (r && r.ok === false) throw new Error(r.msg || '导出失败');
    toast('已生成 ' + rows.length + ' 条缴费记录');
  } catch (e) {
    // 浏览器/不支持分享的桥：退回复制 CSV，用户可粘贴到表格软件。
    copyText(csv, '导出内容已复制');
  }
}
function netReceiptText() {
  const st = S.payStep || {};
  const d = st.data;
  if (!d) return '';
  const cat = String(d.category || (d.items && d.items.length && d.items[0].name) || '校方缴费')
    .replace(/\(/g, '（').replace(/\)/g, '）');
  const paid = !!d.paid;
  const amt = String(d.amount || '').replace(/[¥￥\s]/g, '') || '—';
  const lines = [
    '某高校 · 缴费回执',
    '订单编号：' + (d.orderNo || st.order || '—'),
    '金额：¥' + amt,
    '项目：' + cat,
    '状态：' + String(d.payStatus || (paid ? '已支付' : '未支付')).trim()
  ];
  if (d.payTime) lines.push('支付时间：' + d.payTime);
  if (d.orderTime) lines.push('订单时间：' + d.orderTime);
  lines.push('支付结果以校方和示例银行为准。');
  return lines.join('\n');
}
async function netShareReceipt() {
  const text = netReceiptText();
  if (!text) { toast('回执还没有加载完成'); return; }
  try {
    const r = await nativeCall('shareText', text, '分享缴费回执');
    if (r && r.ok === false) throw new Error(r.msg || '分享失败');
  } catch (e) {
    copyText(text, '回执已复制，可粘贴分享');
  }
}
function renderNetCategoryHistory() {
  const st = S.payStep;
  const box = payStepBox();
  const cfg = st && netCatDef(st.key);
  if (!box || !cfg) return;
  const pp = $('payProgress');
  if (pp) pp.style.display = 'none';
  const store = netOfficialStore();
  const rows = netCatDisplayRows(cfg.key);
  const shown = netRecordFilterRows(rows);
  const all = netOfficialRows('');
  const unclassified = all.filter(function (x) { return !x.catKey; }).length;
  const syncing = !!S.net.officialSync;
  const f = netRecordFilterState();
  const count = function (k) {
    if (k === 'all') return rows.length;
    return rows.filter(function (r) { return netCatStatusText(r.status) === k; }).length;
  };
  const chip = function (k, label, n) {
    return '<button type="button" class="pay-rec-chip' + (f.filter === k ? ' on' : '') +
      '" data-f="' + k + '" onclick="netRecordFilterSet(\'' + k + '\')">' +
      esc(label) + '<i>' + n + '</i></button>';
  };
  setPayStepHeader(cfg.label + ' · 历史记录', '校方全部记录分类后的结果', '历史', 1, '返回缴费中心');
  let h = '<div class="pay-step-card"><div class="pay-history-head">' +
    '<div><b>' + esc(cfg.label) + '</b><small>' + esc(cfg.sub) + '</small></div>' +
    '<button class="btn pri sm" onclick="' + esc(cfg.action) + '">去充值</button></div>';
  if (st.result) {
    h += '<div class="net-history-result ' + (st.result.paid ? 'ok' : 'wait') + '">' +
      '<b>' + esc(st.result.title || '校方查询结果') + '</b><span>' + esc(st.result.text || '') + '</span></div>';
    if (st.result.copyText) {
      h += '<div class="pay-step-actions"><button class="btn sm" onclick="netCopyPendingInfo()">复制对账信息</button></div>';
    }
  }
  h += '<div class="tip sm">这里显示校方“我的记录”中属于“' + esc(cfg.label) +
    '”的全部订单，包括以前在官方平台完成的记录；不是本应用另造的历史。' +
    (syncing ? ' 正在同步校方详情…' : '') + (unclassified ? ' 另有 ' + unclassified + ' 条校方订单暂未返回项目名，未强行归类。' : '') + '</div>';
  // 筛选 / 搜索 / 导出：不额外发请求，只过滤已同步的校方记录。
  h += '<div class="pay-rec-tools" role="group" aria-label="缴费记录筛选">' +
    '<div class="pay-rec-chips">' +
    chip('all', '全部', count('all')) +
    chip('paid', '已支付', count('已支付')) +
    chip('pending', '待对账', count('待对账')) +
    chip('unpaid', '未支付', count('未支付')) +
    '</div>' +
    '<div class="pay-rec-search"><input id="netRecordSearch" type="search" inputmode="search" ' +
    'autocomplete="off" placeholder="搜订单号、房间或金额" aria-label="搜索缴费记录" ' +
    'value="' + esc(f.q) + '" oninput="netRecordFilterInput(this.value)" ' +
    'onkeydown="if(event.key===\'Escape\')netRecordClearFilter()"></div>' +
    '<div class="pay-rec-meta"><span id="netRecordCount">' + shown.length + ' / ' + rows.length +
    ' 条</span><button type="button" class="btn sm" id="netRecordExport" ' +
    'onclick="netExportRecords()"' + (shown.length ? '' : ' disabled') + '>导出 CSV</button></div>' +
    '</div>';
  if (!rows.length) {
    if (syncing) {
      h += skHtml('list');
    } else {
      h += '<div class="empty">校方记录中还没有这个项目的订单' +
        '<div class="empty-actions"><button class="btn" onclick="netCatRefreshHistory()">同步校方记录</button>' +
        '<button class="btn pri" onclick="' + esc(cfg.action) + '">去充值</button></div></div>';
    }
  } else {
    h += '<div id="netRecordList" aria-live="polite">' +
      netRecordListHtml(shown, cfg.key) + '</div>';
  }
  h += '<div class="pay-step-actions"><button class="btn" onclick="netCatRefreshHistory()" ' +
    (syncing ? 'disabled' : '') + '>同步校方全部记录</button>' +
    '<button class="btn" onclick="payStepBack()">返回缴费中心</button></div></div>';
  box.innerHTML = h;
  if (!store.updatedAt || Date.now() - Number(store.updatedAt) > 5 * 60 * 1000) {
    setTimeout(function () { if (!S.net.officialSync) netCatRefreshHistory(true); }, 40);
  }
}
function netCopyPendingInfo() {
  const st = S.payStep;
  const text = st && st.result && st.result.copyText;
  if (!text) { toast('没有可复制的对账信息'); return; }
  copyText(text, '对账信息已复制');
}
async function netCatRefreshHistory(silent) {
  if (!silent) loading(true, '正在同步校方商品记录…');
  try {
    const h = await netHome();
    if (!h || !h.ok) throw new Error(h && h.needLogin ? '缴费会话已过期，请重新进入缴费中心' : '校方没有返回订单记录');
    S.net.data = h.data;
    netCatSync(h.data.orders || []);
    await netSyncOfficialHistory(true);
    renderNetCategoryHistory();
    if (!silent) toast('已同步校方全部记录并重新分类');
  } catch (e) {
    if (!silent) toast('同步失败：' + (e.message || '请稍后重试'));
    renderNetCategoryHistory();
  } finally { if (!silent) loading(false); }
}
function payDormValue() {
  let v = String(S.payDorm || S.profile.dorm ||
    (S.pay && S.pay.user && S.pay.user.dorm) || '').trim();
  if (!v) {
    const d = S.me && S.me.dorm;
    if (d && d.building && d.room) {
      v = (d.area === 'west' ? '示例区' : '示例区') + String(d.building) + '栋' +
        (d.section ? String(d.section) + '座' : '') +
        (d.floor ? String(d.floor) + '层' : '') + String(d.room);
    }
  }
  return v;
}
function payDormRoom() {
  const v = payDormValue();
  const m = /([A-Za-z]?\d{3,4})\s*(?:室|房)?\s*$/.exec(v);
  return m ? m[1] : '';
}
function netHistory(key) {
  try {
    const a = JSON.parse(HY.store.getItem(key) || '[]');
    return Array.isArray(a) ? a.slice(0, 6) : [];
  } catch (e) { return []; }
}
function netPushHistory(key, value) {
  value = String(value || '').trim();
  if (!value) return;
  const a = netHistory(key).filter(function (x) { return x !== value; });
  a.unshift(value);
  try { HY.store.setItem(key, JSON.stringify(a.slice(0, 6))); } catch (e) {}
}
function netHistoryChips(key, label) {
  const a = netHistory(key);
  if (!a.length) return '';
  return '<div class="nf-history"><span>' + esc(label || '最近使用') + '</span>' +
    a.map(function (x) {
      const shown = /^1\d{10}$/.test(x) ? x.slice(0, 3) + '****' + x.slice(-4) : x;
      return '<button data-v="' + esc(x) + '" onclick="netFillInput(this.dataset.v)">' +
        esc(shown) + '</button>';
    }).join('') + '</div>';
}
function netFillInput(value) {
  const el = $('nfInput');
  if (el) { el.value = value; el.focus(); }
}
function netJson(r) {
  try { return JSON.parse((r && r.body) || '{}'); } catch (e) { return null; }
}
/* 校方返回的订单号不是裸的 HHXY：
 *   "HHXY20261021000048?MAC=8b7f..."
 * 这个 MAC 是 PreviewOrder 的查询参数，必须保留在 URL 的 ? 后面。
 * 之前把整串 encodeURIComponent 成一个路径段，才会出现“请求参数异常”。
 */
function netParseOrder(msg) {
  const raw = String(msg || '').trim();
  let m = /^(HHXY\d+)\s*[?\r\n]+\s*(?:MAC=)?([0-9A-Fa-f]{16,64})/i.exec(raw.replace(/\r/g, '\n'));
  if (!m) m = /^(HHXY\d+)/i.exec(raw);
  if (!m) return { order: raw, mac: '', raw: raw };
  return { order: m[1], mac: (m[2] || '').toLowerCase(), raw: raw };
}
function netPreviewUrl(order, mac) {
  const p = netParseOrder(order);
  const o = p.order || order;
  const k = mac || p.mac;
  if (!/^HHXY\d+$/i.test(String(o))) return '';
  return NET_BASE + '/REDACTED_API_PATH' + o + (k ? '?MAC=' + k : '');
}
function netMaskPhone(v) {
  const s = String(v || '');
  if (s.length === 11) return s.slice(0, 3) + ' **** ' + s.slice(-4);
  return s;
}
function netBaseFields(m) {
  const fm = (m && m.forms && m.forms[0]) || { fields: [] };
  const out = {};
  (fm.fields || []).forEach(function (f) {
    if (f.name) out[f.name] = f.value || '';
  });
  return out;
}
function netFlowExit() {
  S.net.flow = null;
  S.payStep = null;
  window._navBack = true;
  openPage('pay');
  if (S.net.data) renderNet(); else onNetOpen();
}
function netFlowBack() {
  const f = S.net.flow;
  if (!f) { netFlowExit(); return; }
  if (f.mode === 'air') {
    if (f.step === 'confirm') { f.step = 'amount'; f.msg = ''; renderNetFlow(); return; }
    if (f.step === 'amount') { f.step = 'room'; f.msg = ''; renderNetFlow(); return; }
    if (f.step === 'room') { f.step = 'level'; f.room = null; f.msg = ''; renderNetFlow(); return; }
    if (f.step === 'level') {
      f.level = ''; f.room = null; f.msg = '';
      f.step = (f.sections && f.sections.length > 1) ? 'section' : 'building';
      if (f.step === 'building') { f.buildingGroup = null; f.sections = []; f.section = ''; }
      renderNetFlow(); return;
    }
    if (f.step === 'section') {
      f.section = ''; f.levels = []; f.level = ''; f.rooms = []; f.room = null; f.msg = '';
      f.step = 'building'; f.buildingGroup = null; f.sections = [];
      renderNetFlow(); return;
    }
    if (f.step === 'building') {
      f.step = 'campus'; f.buildingGroup = null; f.building = null;
      f.rooms = []; f.floors = []; f.levels = []; f.level = ''; f.floorItem = null;
      f.sections = []; f.section = '';
      f.msg = ''; renderNetFlow(); return;
    }
    if (f.step === 'done') { f.step = 'amount'; f.msg = ''; renderNetFlow(); return; }
    netFlowExit(); return;
  }
  if (f.mode === 'tuition') {
    if (f.step === 'done') { f.step = 'items'; f.msg = ''; renderNetFlow(); return; }
    netFlowExit(); return;
  }
  if (f.mode === 'elec') {
    if (f.step === 'confirm') { f.step = 'amount'; f.msg = ''; renderNetFlow(); return; }
    if (f.step === 'amount') { f.step = 'elec'; f.msg = ''; renderNetFlow(); return; }
    if (f.step === 'done') { f.step = 'elec'; f.msg = ''; renderNetFlow(); return; }
    if (f.step === 'elec') { f.step = 'query'; f.msg = ''; renderNetFlow(); return; }
    netFlowExit();
    return;
  }
  if (f.step === 'confirm') { f.step = 'amount'; f.msg = ''; renderNetFlow(); return; }
  if (f.step === 'amount') { f.step = 'query'; f.msg = ''; renderNetFlow(); return; }
  if (f.step === 'elec' || f.step === 'done') { f.step = 'query'; f.msg = ''; renderNetFlow(); return; }
  netFlowExit();
}
function netFlowLoading(text) {
  const box = payStepBox();
  if (box) box.innerHTML = '<div class="pay-step-card"><div class="empty">' + esc(text) + '</div></div>';
}
function netFlowHelp() {
  return '<details class="nf-help"><summary>充值须知</summary>' +
    '<div class="nf-step"><b>01</b><span>查询只读校方余额，不会产生订单</span></div>' +
    '<div class="nf-step"><b>02</b><span>金额 1–500 元，支付在校方收银台完成</span></div>' +
    '<p class="tip">退款、发票与到账由校方平台处理；应用不代收资金。</p></details>';
}
async function netOpenAcExternal() {
  try {
    await openWeChat(NET_BASE + '/REDACTED_API_PATH');
    toast('已尝试在微信中打开空调电费入口');
  } catch (e) { toast(e.message); }
}
async function netOpenWeChatSetup() {
  const f = S.net.flow;
  if (!f || !f.cfg || !f.cfg.setup) return;
  try {
    await openWeChat(NET_BASE + f.cfg.setup);
    toast('已尝试在微信中打开校方充值页');
  } catch (e) { toast(e.message); }
}
async function netStartRecharge(kind) {
  const cfg = NET_RECHARGE[kind];
  if (!cfg) return;
  S.payStep = { type: 'netflow' };
  // 新用户优先带入学工“学生信息”里的手机号（S.me.phone），历史手机号只作兜底；
  // 输入框仍可编辑，不把学工手机号锁死。
  const firstPhone = function () {
    const vs = [S.me && S.me.phone, S.profile && S.profile.phone,
      S.drink && S.drink.phone];
    for (let i = 0; i < vs.length; i++) {
      if (/^1\d{10}$/.test(String(vs[i] || ''))) return String(vs[i]);
    }
    return '';
  };
  const phonePref = firstPhone() || (netHistory('hy_water_history')[0] || '');
  S.net.flow = { kind: kind, mode: 'recharge', cfg: cfg, step: 'query',
    base: null, account: null, amount: 0, msg: '',
    input: cfg.tel === false ? '' : phonePref };
  openPage('paystep');
  setPayStepHeader(cfg.label, (cfg.tel === false ? '账户 → ' : '手机号 → ') + '账户 → 金额', '1 / 3', 1, '返回缴费中心');
  netFlowLoading('正在读取校方账户页…');
  try {
    let setupUrl = NET_BASE + cfg.setup;
    if (cfg.needsOpenid) {
      const openid = await netAirEnsureOpenid(false);
      if (!openid) throw new Error('自来水充值需要先完成一次校内缴费登录');
      setupUrl += (setupUrl.indexOf('?') >= 0 ? '&' : '?') + 'code=' + encodeURIComponent(openid);
    }
    const r = await netFetchAuthed('GET', setupUrl,
      { 'User-Agent': NET_UA, 'Referer': NET_BASE + '/REDACTED_API_PATH' }, '', false);
    if ((r.url || '').indexOf('open.wechat.invalid') >= 0) {
      throw new Error('这个入口要求微信授权，无法在应用内打开');
    }
    S.net.flow.base = netBaseFields(xgPageModel(r.body, r.url));
    renderNetFlow();
  } catch (e) {
    S.net.flow.msg = netFriendlyErr(e);
    renderNetFlow();
  }
}
// 缴费平台在应用层挂起时，原生/JS 超时给出的英文或技术错误统一转成
// 学生能看懂的提示，并让页面一定有机会展示“重新读取”。
function netFriendlyErr(e) {
  const s = String((e && e.message) || e || '');
  if (/软件停服整顿|service_shutdown/i.test(s)) {
    return '软件停服整顿期间，校方缴费接口暂停使用；恢复服务后再试';
  }
  if (/timeout|timed out|无响应|abort|连接|不可达|unreachable|Socket|ECONN|ETIMEDOUT/i.test(s)) {
    return '校方缴费服务器暂时无响应（平台可能正在维护），请稍后重试；其他功能不受影响';
  }
  return s || '校方电费服务返回异常';
}
/* 维护窗口内排查照明电费绑定用：只上报字段名和关键项目代码，
 * 不上报 openid / AC_GUID 原文，也不影响正常支付流程。 */
function netElecDiag(stage, obj) {
  try {
    const keys = ['appID', 'appid', 'jflb', 'sfxmdm', 'Wx_openID', 'openid',
      'AC_GUID', 'ac_guid', 'ac_name', 'AC_NAME', 'cjq_ID', 'cjq_Name',
      'eleName', 'eleNum', 'jfje', 'AC_SUM'];
    const parts = [];
    keys.forEach(function (k) {
      if (!obj || obj[k] == null) return;
      const v = obj[k];
      const secret = k === 'AC_GUID' || k === 'ac_guid' || k === 'openid' ||
        k === 'Wx_openID' || k === 'ac_name' || k === 'AC_NAME' ||
        k === 'eleName' || k === 'eleNum';
      parts.push(k + '=' + (secret ? (v ? 'len' + String(v).length : '') : String(v)));
    });
    errLogAdd('elec_diag', stage + ' ' + parts.join('&'), '', false, 'paystep');
  } catch (e) {}
}
/* 电费页被校方打回登录页时的处理：先静默强制重登一次；不行就在本页
 * 直接显示验证码让用户手输，成功后自动回到电费查询。 */
async function netElecRelogin() {
  /* 源码展示版：电费自动登录已删除。 */
  return false;
  const f = S.net.flow;
  if (!f) return;
  /* 用户已经看到“自动重登后仍未恢复”，不要在这里再跑一轮静默 OCR：
     直接给验证码输入，少一次失败等待，也避免连续自动登录触发校方风控。 */
  toast('请手动输入验证码登录缴费平台');
  await netElecNewCaptcha('自动重登没有恢复，请照图片输入验证码');
}
async function netElecNewCaptcha(msg) {
  const f = S.net.flow;
  if (!f) return;
  f.step = 'query';
  f.loadFailed = false;
  f.auth = { img: '', msg: msg || '' };
  renderNetFlow();
  try { f.auth.img = await netCaptcha(); }
  catch (e) { f.auth.msg = '验证码获取失败，请点“换一张”'; }
  renderNetFlow();
  setTimeout(function () {
    const i = $('nfCapCode'); if (i) { try { i.focus(); } catch (e) {} }
  }, 100);
}
async function netElecSubmitCaptcha() {
  const f = S.net.flow;
  if (!f || !f.auth) return;
  const inp = $('nfCapCode');
  const code = String((inp && inp.value) || '').replace(/[^0-9A-Za-z]/g, '');
  if (!/^[A-Za-z0-9]{4,6}$/.test(code)) {
    f.auth.msg = '请输入图片里的验证码';
    renderNetFlow();
    return;
  }
  const btn = $('nfCapBtn');
  if (btn) { btn.disabled = true; btnBusy(btn, true, '登录中…'); }
  try {
    const out = await netSubmitLogin(code);
    if (out !== '1') {
      await netElecNewCaptcha('校方未接受：' + (out.slice(0, 40) || '验证码错误'));
      return;
    }
    const h = await netWaitSession();
    if (!h) { await netElecNewCaptcha('登录成功但校方会话没建立，请重试'); return; }
    S.net.data = h.data; S.net.cap = null; S.net.loginAt = Date.now();
    await netSaveCookiesNow();
    scheduleSaveCookies();
    toast('已登录缴费平台，正在读取电费…');
    if (f.mode === 'air') await netStartAir();
    else await netStartElec();
  } catch (e) {
    await netElecNewCaptcha((e && e.message) || '登录失败');
  } finally {
    if (btn) { btnBusy(btn, false); btn.disabled = false; }
  }
}

async function netStartElec() {
  S.payStep = { type: 'netflow' };
  S.net.flow = { kind: 'elec', mode: 'elec', step: 'query', base: null,
    items: [], selected: null, msg: '', input: payDormRoom(), loadFailed: false };
  openPage('paystep');
  setPayStepHeader('照明电费查询', '输入房间号 → 模糊查询结果', '1 / 3', 1, '返回缴费中心');
  netFlowLoading('正在读取校方电费账户页…');
  try {
    const setupHeaders = { 'User-Agent': NET_UA };
    let r = await netFetchAuthed('GET', NET_BASE + '/REDACTED_API_PATH',
      setupHeaders, '', false);
    if (netWechatRedirect(r)) {
      r = await netRecoverNetSessionForPage(NET_BASE + '/REDACTED_API_PATH',
        setupHeaders);
    }
    if (netWechatRedirect(r)) throw new Error('缴费会话没有建立，请重新登录生活缴费后再试，不需要微信授权');
    const m = xgPageModel(r.body, r.url);
    S.net.flow.base = netBaseFields(m);
    netElecDiag('BASE', S.net.flow.base);
    const d = xgDoc(r.body);
    try {
      const diagInputs = Array.from(d.querySelectorAll('input[name]')).map(function (i) { return i.name; });
      errLogAdd('elec_diag', 'PAGE inputs=' + JSON.stringify(diagInputs), '', false, 'paystep');
    } catch (e) {}
    const inp = d.querySelector('input[name="ac_name"], #ac_name, input[name="room"], #room');
    S.net.flow.hint = inp ? (inp.getAttribute('placeholder') || '') : '';
    renderNetFlow();
  } catch (e) {
    const rawMsg = String((e && e.message) || e || '');
    S.net.flow.loadFailed = true;
    S.net.flow.msg = netFriendlyErr(e);
    /* 会话过期时直接把验证码登录卡片亮出来，不再让用户先看到
       “重新读取/重新登录”两个按钮再点一次。 */
    if (/缴费会话已过期|自动重登|缴费会话没有建立/.test(rawMsg)) {
      await netElecNewCaptcha('缴费会话没有建立，请手动输入验证码登录；不需要微信授权');
      return;
    }
    renderNetFlow();
  }
}
/* ---------- 空调电费：官方 REDACTED 楼栋 → 房间 → 电表 → 金额 ---------- */
function netAirCampusMeta(name) {
  const s = String(name || '');
  if (/示例区|东校区|东院|\(东\)|（东）/.test(s)) return { id: 'east', name: '示例区' };
  if (/示例区|西校区|西院|\(西\)|（西）/.test(s)) return { id: 'west', name: '示例区' };
  return { id: 'other', name: '其他楼栋' };
}
function netAirCampuses(buildings) {
  const map = {}, seen = {};
  (buildings || []).forEach(function (b) {
    const m = netAirCampusMeta(b.name);
    if (!map[m.id]) { map[m.id] = { id: m.id, name: m.name, count: 0 }; seen[m.id] = {}; }
    // 同一栋可能被校方拆成“示例楼 / 示例楼1-3层 / 示例楼4-6层”，
    // 校区数量按合并后的楼栋算，不能把楼层段当楼栋重复计数。
    const base = netAirParseName(b.name).base || b.name;
    if (!seen[m.id][base]) { seen[m.id][base] = 1; map[m.id].count++; }
  });
  const order = { east: 0, west: 1, other: 2 };
  return Object.keys(map).map(function (k) { return map[k]; })
    .sort(function (a, b) { return order[a.id] - order[b.id]; });
}
async function netStartAir() {
  S.payStep = { type: 'netflow' };
  S.net.flow = { kind: 'air', mode: 'air', step: 'campus', campuses: [], campus: '', campusName: '',
    buildings: [], building: null, buildingGroup: null, sections: [], section: '',
    rooms: [], room: null, levels: [], level: '', base: null, amount: 0,
    msg: '', airQuery: '', loading: false, autoMyDorm: false, loadFailed: false };
  openPage('paystep');
  setPayStepHeader('空调电费 · 选择校区', '校区 → 楼栋 → 楼层 → 房间 → 金额', '1 / 6', 1);
  netFlowLoading('正在读取校方空调电费楼栋…');
  try {
    const airHeaders = { 'User-Agent': NET_UA, 'Referer': NET_BASE + '/REDACTED_API_PATH' };
    let r = await netFetchAuthed('GET', NET_BASE + '/REDACTED_API_PATH',
      airHeaders, '', false);
    if (netWechatRedirect(r)) {
      r = await netRecoverNetSessionForPage(NET_BASE + '/REDACTED_API_PATH', airHeaders);
    }
    if ((r.url || '').indexOf('/REDACTED') >= 0 || netWechatRedirect(r)) {
      throw new Error('缴费会话没有建立，请重新登录生活缴费后再试，不需要微信授权');
    }
    const d = xgDoc(r.body);
    const seen = {};
    d.querySelectorAll('a[href*="/REDACTED_API_PATH/"]').forEach(function (a) {
      const href = a.getAttribute('href') || '';
      const m = /\/InputItemNum\/(\d+)/.exec(href);
      if (!m || seen[m[1]]) return;
      seen[m[1]] = 1;
      const name = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (name) S.net.flow.buildings.push({ id: m[1], name: name,
        campus: netAirCampusMeta(name).id });
    });
    if (!S.net.flow.buildings.length) throw new Error('校方没有返回空调电费楼栋');
    S.net.flow.campuses = netAirCampuses(S.net.flow.buildings);
    S.net.flow.step = 'campus';
  } catch (e) {
    S.net.flow.loadFailed = true;
    S.net.flow.msg = netFriendlyErr(e);
    S.net.flow.step = 'campus';
    S.net.flow.buildings = [];
    S.net.flow.campuses = [];
    if (/缴费会话没有建立|缴费会话已过期|自动重登/.test(String(e && e.message || e))) {
      S.net.flow.needPayLogin = true;
      S.net.flow.needNetLogin = true;
    }
  }
  renderNetFlow();
}
function netAirResetToCampus() {
  const f = S.net.flow;
  if (!f || f.mode !== 'air') return;
  f.step = 'campus';
  f.campus = ''; f.campusName = '';
  f.buildingGroup = null; f.building = null;
  f.sections = []; f.section = '';
  f.rooms = []; f.room = null;
  f.levels = []; f.level = '';
  f.amount = 0; f.msg = ''; f.airQuery = '';
  f.loading = false; f.autoMyDorm = false;
  renderNetFlow();
}
function netAirPickCampus(id) {
  const f = S.net.flow;
  if (!f) return;
  const c = (f.campuses || []).filter(function (x) { return x.id === id; })[0];
  if (!c) return;
  f.campus = c.id;
  f.campusName = c.name;
  f.step = 'building';
  f.msg = '';
  f.airQuery = '';
  f.buildingGroup = null; f.building = null; f.floors = []; f.floorItem = null;
  f.sections = []; f.section = ''; f.levels = []; f.level = ''; f.rooms = []; f.room = null;
  f.autoMyDorm = false;
  renderNetFlow();
}
async function netAirEnsureOpenid(force) {
  let openid = force ? '' : String((S.pay && S.pay.openid) || '').trim();
  if (openid) return openid;
  // 校方空调房间页要求带一个已绑定的 openid；它是校方非税缴费登录返回的，
  // 不需要打开微信客户端。这里只在后台静默登录，不重绘缴费页、不弹 toast，
  // 避免用户正在空调页时被整个缴费登录卡片顶掉。
  // force 只表示“旧 openid 被校方拒绝，换一次”，不能提前清掉还能用的会话：
  // 静默登录失败时保留 token/openid，用户回到缴费页仍可直接重试。
  try { openid = await paySilentOpenid(!!force); } catch (e) {}
  return openid;
}
function netAirFloorOf(name) {
  const nums = String(name || '').match(/\d{3,4}/g);
  const num = nums && nums.length ? nums[nums.length - 1] : '';
  return num ? (num.charAt(0) + '楼') : '其他';
}
function netAirSegmentLabel(name) {
  const m = /(\d+\s*[-—–~至]\s*\d+\s*楼|\d+\s*楼)\s*$/.exec(String(name || ''));
  return m ? m[1].replace(/\s+/g, '') : '整栋';
}
function netAirGroupName(name) {
  return String(name || '')
    .replace(/\s*\d+\s*[-—–~至]\s*\d+\s*楼\s*$/, '')
    .replace(/\s*\d+\s*楼\s*$/, '').trim();
}
/* 校方楼栋名形如“示例楼栋A座1-4楼”“示例区示例楼328室”。
 * 拆成楼栋 + 座 + 楼层段；座和楼层段都不能当成独立楼栋显示。 */
function netAirCanonBase(raw) {
  // 校方名称可能带楼层段、座号、尾随横线：示例楼负1楼-、示例楼A座1—、示例楼A座西头。
  // 统一压回“N栋”，让同一栋只出现一次；座号仍在 sectionList 里保留。
  let s = String(raw || '').replace(/\s+/g, '').replace(/[-—–~]+$/, '');
  const m = /^(.*?[0-9]+栋)/.exec(s);
  return (m && m[1].length >= 2) ? m[1] : s;
}
function netAirParseName(name) {
  const raw = String(name || '').replace(/\s+/g, ' ').trim().replace(/[-—–~]+\s*$/, '');
  // 校方同一栋会拆成“示例楼”“示例楼1-3层”“示例楼4-6层”“示例楼负一楼”。
  // 楼层段（含“层”/“负一楼”）必须从楼栋名里剥离，否则会被当成独立楼栋重复显示。
  const segM = /^(.*?)(\d+\s*[-—–~至]\s*\d+\s*[楼层]|负[一二三四五六七八九十\d]+\s*[楼层]|\d+\s*[楼层])\s*$/.exec(raw);
  const segLabel = (segM && segM[1].trim()) ? segM[2].replace(/\s+/g, '') : '';
  let baseRaw = (segM && segM[1].trim()) ? segM[1].trim() : raw;
  const secM = /^(.*?)([A-Za-z甲乙])座/.exec(baseRaw);
  const section = secM ? secM[2].toUpperCase() + '座' : '';
  let base = netAirCanonBase(secM ? secM[1] : baseRaw);
  base = base.replace(/^(示例区|示例区|东校区|西校区|东院|西院|学生宿舍|学生公寓|宿舍|公寓)+/, '').trim() || base;
  return { base: base, section: section, segLabel: segLabel };
}
function netAirCampusBuildings(campus) {
  const f = S.net.flow;
  if (!f) return [];
  const raw = (f.buildings || []).filter(function (x) {
    return !campus || x.campus === campus;
  });
  const map = {};
  raw.forEach(function (b) {
    const p = netAirParseName(b.name);
    const key = p.base || b.name;
    if (!map[key]) map[key] = { key: key, name: key, items: [], campus: b.campus, sections: {}, hasPlain: false };
    map[key].items.push(b);
    if (p.section) map[key].sections[p.section] = 1;
    else map[key].hasPlain = true;
  });
  return Object.keys(map).map(function (k) {
    const g = map[k];
    const list = Object.keys(g.sections);
    g.sectionList = (g.hasPlain && list.length ? [''] : []).concat(list);
    if (!g.sectionList.length) g.sectionList = [''];
    return g;
  }).sort(function (a, b) {
    return (parseInt(a.name, 10) || 999) - (parseInt(b.name, 10) || 999) ||
      a.name.localeCompare(b.name, 'zh');
  });
}
function netAirSectionLabel(sec) { return sec || '主楼'; }
const CN_FLOOR_NUM = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6,
  '七': 7, '八': 8, '九': 9, '十': 10 };
function netAirSegmentFloors(label) {
  const s = String(label || '').replace(/\s+/g, '');
  if (!s) return null;
  // 负一楼 / 负1楼
  let m = /^负([一二三四五六七八九十\d]+)/.exec(s);
  if (m) {
    const n = CN_FLOOR_NUM[m[1]] || parseInt(m[1], 10);
    return isFinite(n) ? [-n] : null;
  }
  // 1-4楼 / 1-4层：是连续区间，展开成 1、2、3、4。
  m = /^(\d+)[-—–~至](\d+)/.exec(s);
  if (m) {
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    if (!isFinite(a) || !isFinite(b)) return null;
    const out = [], step = a <= b ? 1 : -1;
    for (let i = a; step > 0 ? i <= b : i >= b; i += step) out.push(i);
    return out.length ? out : null;
  }
  m = /^(\d+)/.exec(s);
  return m ? [parseInt(m[1], 10)] : null;
}
function netAirAllowedFloors(items) {
  let all = false;
  const set = {};
  (items || []).forEach(function (b) {
    const fl = netAirSegmentFloors(netAirParseName(b.name).segLabel);
    if (!fl) all = true;
    else fl.forEach(function (n) { set[n] = 1; });
  });
  return all ? null : Object.keys(set).map(Number);
}
function netAirLevelOfRoom(name) {
  // 校方电表选项形如“示例区示例楼328室”：3 位取首位，4 位取前两位作楼层。
  const s = String(name || '');
  // 负一楼 / B1 / -101
  const neg = /负([一二三四五六七八九十]|\d)/.exec(s);
  if (neg) {
    const n = CN_FLOOR_NUM[neg[1]] || parseInt(neg[1], 10);
    if (isFinite(n)) return '-' + n + '楼';
  }
  const bm = /(?:^|[^A-Za-z])B(\d{1,2})(?=\d{2,3}(?:\D|$))/i.exec(s);
  if (bm) {
    const n = parseInt(bm[1], 10);
    if (isFinite(n)) return '-' + n + '楼';
  }
  let m = /(\d{3,4})\s*(?:室|$)/.exec(s);
  if (!m) m = /(\d{3,4})/.exec(s);
  if (!m) return '';
  const num = m[1];
  return (num.length >= 4 ? num.slice(0, 2) : num.charAt(0)) + '楼';
}
function netAirLevelsOfRooms(rooms) {
  const seen = {};
  (rooms || []).forEach(function (r) {
    const lv = netAirLevelOfRoom(r.name);
    if (lv) seen[lv] = 1;
  });
  return Object.keys(seen).sort(function (a, b) {
    return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0);
  });
}
function netAirSameAsMyDorm(f) {
  const d = S.me && S.me.dorm;
  if (!f || !d || !d.building) return false;
  const area = d.area === 'west' ? 'west' : 'east';
  if (f.campus && f.campus !== area) return false;
  if (d.section && f.section &&
      String(d.section).toUpperCase().replace(/座$/, '') !==
      String(f.section).toUpperCase().replace(/座$/, '')) return false;
  const want = String(d.building).replace(/\D/g, '');
  if (!want) return false;
  const name = String((f.buildingGroup && f.buildingGroup.name) || '');
  const nums = name.match(/\d+/g) || [];
  return nums.indexOf(want) >= 0;
}
function netAirBalanceFrom(text, opt) {
  try {
    for (let i = 0; i < (opt && opt.attributes ? opt.attributes.length : 0); i++) {
      const a = opt.attributes[i];
      if (!/balance|sum|amount|money|ye/i.test(a.name)) continue;
      const n = netElecSum(a.value);
      if (n != null) return n;
    }
  } catch (e) {}
  const m = /(?:余额|剩余|可用)[：:\s]*¥?\s*([\d,]+(?:\.\d+)?)/.exec(String(text || ''));
  return m ? netElecSum(m[1]) : null;
}
function netAirRoomNameClean(text) {
  return String(text || '')
    .replace(/[（(]?\s*(?:余额|剩余|可用)[：:\s]*¥?\s*[\d,]+(?:\.\d+)?\s*元?\s*[)）]?/g, '')
    .replace(/\s+/g, ' ').trim();
}
function netAirBalanceText(r) {
  return r && r.balance != null ? '余额 ¥' + money(r.balance) : '余额未提供';
}
function netAirRoomLabel(name) {
  let s = String(name || '').replace(/\s+/g, '');
  s = s.replace(/^(示例区|示例区|东校区|西校区|东院|西院)/, '');
  s = s.replace(/^\d+(?:-\d+)?栋/, '');
  s = s.replace(/^[A-Za-z甲乙]座/, '');
  return s || String(name || '');
}
function netAirRoomNum(name) {
  const s = String(name || '');
  const m = /(\d{3,4})\s*(?:室|$)/.exec(s) || /(\d{1,4})\s*室/.exec(s);
  return m ? parseInt(m[1], 10) : NaN;
}
function netAirVisibleRooms() {
  const f = S.net.flow;
  if (!f) return [];
  const level = String(f.level || '');
  const list = (f.rooms || []).filter(function (r) {
    if (!level) return true;
    const lv = netAirLevelOfRoom(r.name);
    // 认不出楼层的电表保留在当前楼层，避免被误过滤后无法充值。
    return !lv || lv === level;
  });
  return list.slice().sort(function (a, b) {
    const na = netAirRoomNum(a.name), nb = netAirRoomNum(b.name);
    const va = isFinite(na) ? na : 99999, vb = isFinite(nb) ? nb : 99999;
    if (va !== vb) return va - vb;
    return netAirRoomLabel(a.name).localeCompare(netAirRoomLabel(b.name), 'zh', { numeric: true });
  });
}
async function netAirLoadBuildingRooms(selectRoom) {
  const f = S.net.flow;
  if (!f || !f.buildingGroup) return;
  const g = f.buildingGroup;
  // 一个楼栋可能有多个楼层段（“1-4楼”“5-6楼”），合并后才能按 1、2、3 楼选择。
  const segs = (g.items || []).filter(function (b) {
    return netAirParseName(b.name).section === (f.section || '');
  });
  const useSegs = segs.length ? segs : (g.items || []);
  f.step = 'level';
  f.loading = true;
  f.rooms = []; f.levels = []; f.level = ''; f.room = null;
  f.building = null; f.airQuery = ''; f.msg = ''; f.needPayLogin = false;
  f.needNetLogin = false;
  renderNetFlow();
  try {
    // 先按校方缴费会话直接请求房间页。校方偶尔把“会话没建立”表现成
    // 微信 OAuth 跳转；这不是要用户去微信授权，先恢复 NetSf 会话再重试。
    const acUrl = function (b, code) {
      return NET_BASE + '/REDACTED_API_PATH' + encodeURIComponent(b.id) +
        '?name=' + encodeURIComponent(b.name) +
        (code ? '&code=' + encodeURIComponent(code) : '');
    };
    const airHeaders = { 'User-Agent': NET_UA,
      'Referer': NET_BASE + '/REDACTED_API_PATH' };
    let airDiagDone = false;
    for (let i = 0; i < useSegs.length; i++) {
      const b = useSegs[i];
      let r = await netFetchAuthed('GET', acUrl(b, ''), airHeaders, '', false);
      if (netWechatRedirect(r)) {
        /* 与照明电费 YK_Setup2 相同：校方 InputItemNum 地址在普通浏览器里
           会先跳微信 OAuth，但带 code 查询参数就直接返回“选择房间/电表”
           表单。先走 code 分支，不把 OAuth 当成会话失败。 */
        const viaCode = await netFetchAuthed('GET', acUrl(b, 'STATE'), airHeaders, '', false);
        if (!netWechatRedirect(viaCode) && !netNeedsLogin(viaCode)) r = viaCode;
      }
      if (netWechatRedirect(r)) {
        r = await netRecoverNetSessionForPage(acUrl(b, 'STATE'), airHeaders);
      }
      if (netWechatRedirect(r) || netNeedsLogin(r)) {
        f.needPayLogin = true;
        f.needNetLogin = true;
        throw new Error('缴费会话没有建立，已停止读取空调电费；请点“重新登录生活缴费”后再试，不需要微信授权。');
      }
      if (!f.base) f.base = netBaseFields(xgPageModel(r.body, r.url));
      const d = xgDoc(r.body);
      if (!airDiagDone) {
        airDiagDone = true;
        try {
          const bodyText = (d.body ? d.body.textContent : '').replace(/\s+/g, ' ');
          const balMatches = bodyText.match(/余额[^0-9]{0,6}[\d,]+(?:\.\d+)?/g) || [];
          const hints = [];
          d.querySelectorAll('[id],[class]').forEach(function (el) {
            const id = String(el.id || ''), cls = String(el.className || '');
            if (!/amount|balance|sum|ye|余额/i.test(id + ' ' + cls)) return;
            hints.push({ id: id.slice(0, 40), cls: cls.slice(0, 60),
              len: (el.textContent || '').length, val: String(el.value || '').length });
          });
          const scripts = Array.from(d.querySelectorAll('script')).map(function (s) {
            return s.textContent || '';
          }).filter(function (s) {
            return /余额|balance|eleAmount|eleNum|ajax|\.post|\.get|Get[A-Z]/i.test(s);
          }).join('\n');
          const srcs = Array.from(d.querySelectorAll('script[src]')).map(function (s) {
            return String(s.getAttribute('src') || '').slice(0, 240);
          }).filter(Boolean).slice(0, 20);
          errLogAdd('air_diag', 'AIR_PAGE hints=' + JSON.stringify(hints).slice(0, 1500) +
            ' balanceTexts=' + JSON.stringify(balMatches.map(function (x) {
              return x.replace(/[^\d.,]/g, '');
            }).slice(0, 10)) + ' srcs=' + JSON.stringify(srcs), '', false, 'paystep');
          if (scripts) errLogAdd('air_diag', 'AIR_SCRIPT', scripts.slice(0, 14000), true, 'paystep');
        } catch (e) {}
      }
      d.querySelectorAll('select#eleName option, select[name="eleName"] option').forEach(function (o) {
        const v = (o.getAttribute('value') || '').trim();
        const raw = (o.textContent || '').replace(/\s+/g, ' ').trim();
        const t = netAirRoomNameClean(raw) || raw;
        if (!v || !t || /请选择/.test(t)) return;
        if (f.rooms.some(function (x) { return x.id === v && x.name === t; })) return;
        f.rooms.push({ id: v, name: t, balance: netAirBalanceFrom(raw, o),
          rawId: b.id, rawName: b.name });
      });
    }
    if (!f.rooms.length) throw new Error('该楼栋暂无可充电表');
    errLogAdd('air_diag', 'ROOMS total=' + f.rooms.length + ' withBalance=' +
      f.rooms.filter(function (r) { return r.balance != null; }).length, '', false, 'paystep');
    const allowed = netAirAllowedFloors(useSegs);
    const allLevels = netAirLevelsOfRooms(f.rooms);
    f.levels = allowed ? allLevels.filter(function (lv) {
      return allowed.indexOf(parseInt(lv, 10)) >= 0;
    }) : allLevels;
    if (!f.levels.length) f.levels = allLevels;
    let picked = false;
    if (selectRoom) {
      const dm = S.me && S.me.dorm;
      const wantFloor = dm && dm.floor ? (String(dm.floor).replace(/\D/g, '') + '楼') : '';
      const wantNo = String(selectRoom).replace(/\D/g, '');
      // 先按“房号 + 楼层”精确匹配；校方房号格式偶有差异时再按纯数字匹配，
      // 楼层只作为优先项，不再因为 floor 缺失/写法不同就把正确房间漏掉。
      const hit = function (strictFloor) {
        return f.rooms.filter(function (x) {
          const name = String(x.name || '');
          const noHit = name.indexOf(String(selectRoom)) >= 0 ||
            (!!wantNo && name.replace(/\D/g, '').indexOf(wantNo) >= 0);
          if (!noHit) return false;
          return !strictFloor || !wantFloor || netAirLevelOfRoom(name) === wantFloor;
        })[0];
      };
      const room = hit(true) || hit(false);
      if (room) {
        f.level = netAirLevelOfRoom(room.name);
        netAirPickRoom(room.id);
        picked = true;
      } else if (f.autoMyDorm) {
        toast('没找到寝室 ' + selectRoom + '，请手动选择');
      }
    }
    if (!picked) f.step = f.levels.length ? 'level' : 'room';
  } catch (e) {
    f.msg = netFriendlyErr(e);
    if (/缴费会话没有建立|缴费会话已过期|自动重登/.test(String(e && e.message || e))) {
      f.needPayLogin = true;
      f.needNetLogin = true;
    }
  } finally {
    f.loading = false;
    f.autoMyDorm = false;
    renderNetFlow();
  }
}
function netAirPickLevel(level) {
  const f = S.net.flow;
  if (!f) return;
  f.level = String(level || '');
  f.room = null;
  f.airQuery = '';
  f.step = 'room';
  renderNetFlow();
}
async function netAirPickBuilding(key) {
  const f = S.net.flow;
  if (!f) return;
  const groups = netAirCampusBuildings(f.campus);
  const g = groups.filter(function (x) { return x.key === key || x.name === key; })[0];
  if (!g) return;
  f.buildingGroup = g;
  f.sections = (g.sectionList || []).slice();
  f.section = '';
  f.building = null; f.room = null; f.rooms = []; f.levels = []; f.level = '';
  f.airQuery = ''; f.msg = ''; f.autoMyDorm = false;
  // 有 A/B 座就先选座；只有一座时直接进入楼层。
  if (f.sections.length > 1) {
    f.step = 'section';
    renderNetFlow();
    return;
  }
  f.section = f.sections[0] || '';
  await netAirLoadBuildingRooms();
}
async function netAirPickSection(sec) {
  const f = S.net.flow;
  if (!f) return;
  f.section = String(sec || '');
  await netAirLoadBuildingRooms();
}
async function netAirMyDorm() {
  const dm0 = S.me && S.me.dorm;
  if (!dm0 || !dm0.building || !dm0.room) {
    toast('先在登录引导或“账号 → 本机资料”里填写寝室');
    return;
  }
  // 老资料可能只填了楼栋和房间号；楼层可以直接从房号首位推出来，不再要求手填。
  const d = {
    area: dm0.area, building: dm0.building,
    floor: dm0.floor || (String(dm0.room).replace(/\D/g, '').charAt(0) || ''),
    room: dm0.room, section: dm0.section
  };
  const f = S.net.flow;
  if (!f || f.mode !== 'air') return;
  const area = d.area === 'west' ? 'west' : 'east';
  netAirPickCampus(area);
  const bnum = String(d.building).replace(/\D/g, '') || String(d.building);
  const groups = netAirCampusBuildings(area).filter(function (g) {
    return g.name.indexOf(bnum + '栋') >= 0 || g.name.indexOf(bnum) >= 0;
  });
  if (!groups.length) {
    toast('没有在空调电费里找到 ' + d.building + ' 栋，请手动选择');
    return;
  }
  f.autoMyDorm = true;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    f.buildingGroup = g;
    f.sections = (g.sectionList || []).slice();
    let secs = f.sections.slice();
    if (d.section) {
      const want = String(d.section).toUpperCase().replace(/座$/, '') + '座';
      const hit = secs.filter(function (x) { return x === want; });
      if (hit.length) secs = hit;
    }
    for (let j = 0; j < secs.length; j++) {
      f.section = secs[j];
      await netAirLoadBuildingRooms(String(d.room));
      if (f.room) return;
      // 房间页根本没打开（缺少缴费 openid / 网络失败）时，真实原因已经写在
      // f.msg 里，不能再说“没找到寝室楼层”，否则用户会一直以为是自己填错了。
      if (f.needPayLogin) {
        f.autoMyDorm = false;
        f.step = 'level';
        renderNetFlow();
        return;
      }
    }
  }
  f.autoMyDorm = false;
  if (f.buildingGroup) {
    f.step = 'level';
    renderNetFlow();
  }
  // 楼栋/楼层确实读到了，只是房间号对不上，这时才提示“请手动选择”。
  if (f.msg && !(f.levels || []).length) return;
  toast('没有在空调电费里找到 ' + d.building + ' 栋 ' + d.floor + ' 楼，请手动选择');
}
var _netAirResume = false;
/* 空调房间页遇到 OAuth/会话丢失时，优先在当前流程内重建生活缴费会话；
 * 失败就让用户在当前页手动输入验证码，不再跳学杂费去拿 openid。 */
async function netAirToPayLogin() {
  const f = S.net.flow;
  if (f) { f.needPayLogin = false; f.needNetLogin = false; f.msg = ''; }
  /* 旧的“去学杂费拿 openid”入口不再使用；直接在当前缴费流程里
     用生活缴费（NetSf）验证码重新登录，不需要微信授权。 */
  return await netElecRelogin();
  S.payStep = null;
  S.net.stack = [];
  S.payMode = 'sfpt';
  _netAirResume = true;
  window._navBack = true;
  openPage('pay');
  try { await onPayOpen(); } catch (e) {}
  await netAirResumeAfterPay();
}
async function netAirResumeAfterPay() {
  if (!_netAirResume) return;
  if (!String((S.pay && S.pay.openid) || '').trim()) return;
  _netAirResume = false;
  S.net.flow = null;
  S.payStep = null;
  S.payMode = 'netsf';
  toast('缴费登录完成，正在回到空调电费…');
  try {
    await netStartAir();
    if (S.net.flow && !S.net.flow.loadFailed) await netAirMyDorm();
  } catch (e) {}
}
var _netElecResume = null;
/* 照明电费遇到 OAuth/会话丢失时，在当前流程内手动输入验证码重建会话；
 * 不再跳学杂费/SFPT 获取 openid。 */
async function netElecToPayLogin() {
  const f = S.net.flow;
  if (f) { f.needNetLogin = false; f.msg = ''; }
  /* 不再跳学杂费/SFPT 去拿 openid；电费会话没建立就直接用生活缴费
     的验证码重新登录。 */
  return await netElecRelogin();
  _netElecResume = {
    input: (f && f.input) || payDormRoom() || '',
    guid: String((f && f.selected && f.selected.AC_GUID) || '')
  };
  S.payStep = null;
  S.net.stack = [];
  S.payMode = 'sfpt';
  window._navBack = true;
  openPage('pay');
  try { await onPayOpen(); } catch (e) {}
  // 旧 token 还在时 onPayOpen 不会重新登录，必须显式补一次。
  if (!String((S.pay && S.pay.openid) || '').trim()) {
    try { await payAutoLogin(); } catch (e) {}
  }
  await netElecResumeAfterPay();
}
async function netElecResumeAfterPay() {
  if (!_netElecResume) return;
  if (!String((S.pay && S.pay.openid) || '').trim()) return;
  const st = _netElecResume;
  _netElecResume = null;
  S.payStep = null;
  S.net.flow = null;
  S.payMode = 'netsf';
  toast('缴费登录完成，正在回到照明电费…');
  try {
    await netStartElec();
    const f = S.net.flow;
    if (!f || !st.input) return;
    f.input = st.input;
    await netElecQuery(st.input);
    const nf = S.net.flow;
    if (!nf || !nf.items || !st.guid) return;
    const i = nf.items.findIndex(function (x) {
      return String((x && x.AC_GUID) || '') === st.guid;
    });
    if (i >= 0) await netElecPick(i);
  } catch (e) {}
}
function netAirFilter(v) {
  const q = String(v || '').replace(/\s+/g, '').toLowerCase();
  const f = S.net.flow;
  if (!f) return;
  f.airQuery = q;
  const box = $('nfAirRooms');
  if (!box) return;
  let shown = 0;
  const cells = box.querySelectorAll('[data-room]');
  cells.forEach(function (el) {
    const hit = !q || String(el.getAttribute('data-room') || '').toLowerCase().indexOf(q) >= 0;
    el.style.display = hit ? '' : 'none';
    if (hit) shown++;
  });
  const tip = $('nfAirCount');
  if (tip) tip.textContent = shown + ' / ' + cells.length + ' 个电表';
}
function netAirPickRoom(id) {
  const f = S.net.flow;
  if (!f) return;
  f.room = (f.rooms || []).filter(function (x) { return x.id === id; })[0] || null;
  if (!f.room) return;
  // 校方提交按“楼层段”定位：记下这个电表实际来自哪个 InputItemNum 页面。
  const raw = ((f.buildingGroup && f.buildingGroup.items) || []).filter(function (b) {
    return b.id === f.room.rawId;
  })[0];
  f.building = raw ? { id: raw.id, name: raw.name } : { id: f.room.rawId, name: f.room.rawName };
  f.step = 'amount'; f.amount = 0; f.msg = ''; renderNetFlow();
}
function netAirAmountNext() {
  const f = S.net.flow;
  if (!f) return;
  if (f.order) { toast('订单已经生成，不能再改金额；请先完成支付或查询结果'); return; }
  const v = Number((($('nfAmount') || {}).value || '').trim());
  if (!isFinite(v) || v < 1 || v > 1000) { f.msg = '充值金额请填 1–1000 元'; renderNetFlow(); return; }
  f.amount = Math.round(v * 100) / 100; f.msg = ''; f.step = 'confirm'; renderNetFlow();
}
function netAirToggle() {
  const cb = $('nfConfirm'), btn = $('nfSubmitBtn');
  if (cb && btn) btn.disabled = !cb.checked;
}
async function netAirSubmit() {
  /* 源码展示版：空调电费下单实现已删除。 */
  throw new Error('源码展示版已删除电费下单');
  const f = S.net.flow;
  if (!f || !f.room || !f.building) return;
  // 已经生成过订单就绝不能再生成第二笔。
  if (f.order) {
    f.step = f.bound ? 'done' : 'unbound';
    renderNetFlow();
    toast('这笔订单已经生成，请勿重复提交');
    return;
  }
  const cb = $('nfConfirm');
  if (!cb || !cb.checked) { toast('请先核对楼栋、房间和金额'); return; }
  const payMaint = netPayMaintBlocked();
  if (payMaint) {
    f.msg = '缴费系统正在维护' + (payMaint.endText ? '（预计 ' + payMaint.endText + ' 恢复）' : '') +
      '，已停止生成订单。维护期间支付可能无法入账。';
    f.step = 'confirm';
    renderNetFlow();
    toast('缴费维护中，已停止生成订单');
    return;
  }
  // 订单落盘后即使 App 被系统杀掉、重新进来点同一电表，也不能再生成第二笔。
  const pendingAir = netPendingOrderFor('air', {
    meter: f.room.id, room: f.room.name
  });
  if (pendingAir) {
    f.order = pendingAir.order;
    f.mac = pendingAir.mac || '';
    f.amount = Number(pendingAir.amount) || f.amount;
    f.bound = true;
    f.step = 'done';
    f.msg = '已恢复这笔未支付订单，请先继续支付或查询结果；不要重复充值。';
    renderNetFlow();
    toast('已有未支付订单，已为你恢复');
    return;
  }
  const base = Object.assign({}, f.base || {});
  // 不再猜 appID/jflb/sfxmdm：必须使用 InputItemNum 官方表单字段。
  if (!base.appID || !base.jflb || !base.sfxmdm) {
    f.msg = '校方空调充值页缺少项目字段，已停止生成订单';
    f.step = 'confirm';
    renderNetFlow();
    toast(f.msg);
    return;
  }
  base.Wx_openID = base.Wx_openID || 'Wx_openID';
  base.cjq_ID = f.building.id;
  base.cjq_Name = f.building.name;
  base.eleName = f.room.id;
  base.eleNum = f.room.id;
  if (!base.cjq_ID || !base.eleName || !base.eleNum) {
    f.msg = '校方空调充值页缺少楼栋或电表字段，已停止生成订单';
    f.step = 'confirm';
    renderNetFlow();
    toast(f.msg);
    return;
  }
  base.jfje = Number(f.amount).toFixed(2);
  const btn = $('nfSubmitBtn'); if (btn) btn.disabled = true;
  netFlowLoading('正在生成校方空调电费订单…');
  try {
    const r = await netFetchAuthed('POST', NET_BASE + '/REDACTED_API_PATH',
      { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
        'Referer': NET_BASE + '/REDACTED_API_PATH' + f.building.id,
        'User-Agent': NET_UA }, xgFormBody(base), false, 30000);
    const j = netJson(r);
    if (!j || String(j.Code) !== '1' || !j.Msg) {
      throw new Error((j && (j.Msg || j.msg)) || '校方没有返回订单号');
    }
    const po = netParseOrder(j.Msg);
    f.rawOrder = j.Msg; f.order = po.order; f.mac = po.mac;
    // 关键闸门：先确认订单真的绑定了“空调电费”，再拉起示例银行。
    netFlowLoading('订单已生成，正在核对校方入账账户…');
    const bound = await netVerifyAirBinding(f);
    if (!bound || !bound.ok) {
      f.bound = false;
      f.step = 'unbound';
      f.msg = (bound && bound.needLogin)
        ? '缴费会话已过期，无法确认订单绑定；请返回缴费中心重新进入后再核对'
        : '校方订单已生成，但没有返回“空调电费”项目/电表绑定；已停止拉起支付';
      if (f.order) usageAddAction('pay', 'order_unbound', 'air ' + usageMaskOrder(f.order));
      renderNetFlow();
      toast('未确认订单绑定，已停止支付');
      return;
    }
    f.bound = true;
    f.step = 'done';
    f.msg = '';
    netCatAdd('air', Object.assign({ order: f.order, idmac: bound.idmac || '', mac: po.mac, amount: f.amount,
      status: '未支付', room: f.room ? f.room.name : '', meter: f.room ? f.room.id : '',
      createdAt: Date.now(), time: new Date().toLocaleString('zh-CN', { hour12: false }) },
      netPayeeForKind('air', f)));
    renderNetFlow();
    setTimeout(function () { if (f.order && f.mac) netOpenPreview(f.order, f.mac); }, 700);
  } catch (e) {
    if (f.order) {
      // 订单已经生成，绝不能回到“确认”页让用户再点一次生成第二笔。
      f.step = 'unbound';
      f.msg = '订单已生成，但核对绑定失败：' + e.message;
      usageAddAction('pay', 'order_unbound', 'air ' + usageMaskOrder(f.order));
      renderNetFlow();
      toast('订单已生成但未确认绑定，请勿重复支付');
      return;
    }
    f.msg = e.message; f.step = 'confirm'; renderNetFlow();
    toast('生成空调电费订单失败：' + e.message);
  }
}
function renderNetAir() {
  const f = S.net.flow, box = payStepBox();
  if (!f || !box) return;
  if (f.auth) {
    setPayStepHeader('登录缴费平台', '校方会话已过期，输入验证码继续', '登录', 1, '返回缴费中心');
    box.innerHTML = '<div class="pay-step-card"><div class="nf-head"><span class="nf-ic nf-ic-svg">' +
      netFlowSvg('air') + '</span><div><b>登录缴费平台</b>' +
      '<small>登录成功后回到空调电费，不需要微信授权</small></div></div>' +
      '<div class="cap-row"><input id="nfCapCode" type="text" inputmode="latin" autocomplete="off" ' +
      'maxlength="6" placeholder="输入图片验证码" ' +
      'onkeydown="if(event.key===\'Enter\')netElecSubmitCaptcha()">' +
      (f.auth.img ? '<img id="nfCapImg" src="' + esc(f.auth.img) + '" alt="验证码" onclick="netElecNewCaptcha()">' : '') +
      '</div>' +
      (f.auth.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.auth.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" id="nfCapBtn" onclick="netElecSubmitCaptcha()">登录并继续</button>' +
      '<button class="btn" onclick="netElecNewCaptcha()">换一张</button>' +
      '<button class="btn" onclick="netStartAir()">返回空调电费</button></div></div>';
    setTimeout(function () {
      const i = $('nfCapCode'); if (i) { try { i.focus(); } catch (e) {} }
    }, 100);
    return;
  }
  if (f.step === 'campus') {
    setPayStepHeader('空调电费 · 选择校区', '校区 → 楼栋 → 楼层 → 房间 → 电表', '1 / 7', 1, '返回缴费中心');
    const dormArea = String((S.me && S.me.dorm && S.me.dorm.area) || 'east');
    const recommend = dormArea === 'west' ? 'west' : 'east';
    const dm = S.me && S.me.dorm;
    const dormText = dm && dm.building
      ? (campusLocText((dm.area === 'west' ? '示例区' : '示例区') + dm.building + '栋' +
          dm.floor + '层' + dm.room) || (dm.building + '栋')) : '未填写';
    let h = '<div class="pay-step-card"><h3>我的寝室</h3>' +
      '<button class="nf-air-item nf-air-mine" onclick="netAirMyDorm()">' +
      '<span>★</span><b>我的寝室</b><small>' + esc(dormText) + ' · 自动带入</small><i>›</i></button>' +
      '<h3 style="margin-top:14px">选择校区</h3>' +
      '<p class="tip sm">先选校区，下一步只显示该校区的楼栋；进楼栋后再选座（如有）、楼层和房间。</p>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    if (f.needPayLogin || f.needNetLogin) {
      h += '<div class="row"><button class="btn pri" onclick="netElecRelogin()">重新登录生活缴费</button>' +
        '<button class="btn" onclick="netStartAir()">重试</button></div>';
    }
    h += '<div class="nf-air-list">' + (f.campuses || []).map(function (c, i) {
      return '<button class="nf-air-item" onclick="netAirPickCampus(\'' + esc(c.id) + '\')">' +
        '<span>' + String(i + 1).padStart(2, '0') + '</span><b>' + esc(c.name) +
        (c.id === recommend ? '<em class="nf-recommend">我的校区</em>' : '') + '</b>' +
        '<small>' + c.count + ' 个楼栋</small><i>›</i></button>';
    }).join('') + '</div>';
    if (!(f.campuses || []).length) h += '<div class="empty">没有读取到校区<div class="empty-actions">' +
      '<button class="btn pri" onclick="netStartAir()">重新读取</button></div></div>';
    h += netCatHistoryBlock('air');
    h += '<div class="pay-step-actions"><button class="btn" onclick="netFlowExit()">返回缴费中心</button></div></div>';
    box.innerHTML = h;
    return;
  }
  if (f.step === 'building') {
    const list = netAirCampusBuildings(f.campus);
    setPayStepHeader('空调电费 · ' + (f.campusName || '选择楼栋'), '选择楼栋 → 楼层 → 房间', '2 / 7', 2, '返回校区');
    let h = '<div class="pay-step-card"><div class="nf-air-head"><button onclick="netFlowBack()">‹ 校区</button>' +
      '<b>' + esc(f.campusName || '') + ' · 选择楼栋</b></div>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    h += '<div class="nf-air-list">' + list.map(function (g, i) {
      return '<button class="nf-air-item" onclick="netAirPickBuilding(\'' + esc(g.key) + '\')">' +
        '<span>' + String(i + 1).padStart(2, '0') + '</span><b>' + esc(g.name) + '</b>' +
        '<small>' + (g.sectionList && g.sectionList.length > 1
          ? g.sectionList.length + ' 个座' : '选择楼层') + '</small><i>›</i></button>';
    }).join('') + '</div>';
    if (!list.length) h += '<div class="empty">该校区暂无可充电楼栋<div class="empty-actions">' +
      '<button class="btn" onclick="netFlowBack()">换个校区</button></div></div>';
    h += '<div class="pay-step-actions"><button class="btn" onclick="netFlowExit()">返回缴费中心</button></div></div>';
    box.innerHTML = h;
    return;
  }
  if (f.step === 'section') {
    const g = f.buildingGroup;
    const items = g ? (g.items || []) : [];
    setPayStepHeader('空调电费 · ' + (g ? g.name : '选择座'),
      '选择座 → 楼层 → 房间', '3 / 7', 3, '返回楼栋');
    let h = '<div class="pay-step-card"><div class="nf-air-head"><button onclick="netFlowBack()">‹ 楼栋</button>' +
      '<b>' + esc((g ? g.name : '') + ' · 选择座') + '</b></div>' +
      '<div class="nf-air-list">' + (f.sections || []).map(function (sec, i) {
        const n = items.filter(function (b) {
          return netAirParseName(b.name).section === sec;
        }).length;
        return '<button class="nf-air-item" onclick="netAirPickSection(\'' + esc(sec) + '\')">' +
          '<span>' + String(i + 1).padStart(2, '0') + '</span><b>' + esc(netAirSectionLabel(sec)) + '</b>' +
          '<small>' + n + ' 个楼层段</small><i>›</i></button>';
      }).join('') + '</div>' +
      '<div class="pay-step-actions"><button class="btn" onclick="netFlowExit()">返回缴费中心</button></div></div>';
    box.innerHTML = h;
    return;
  }
  if (f.step === 'level') {
    const levels = f.levels || [];
    const bname = f.buildingGroup ? f.buildingGroup.name : '';
    setPayStepHeader('空调电费 · ' + ([bname, f.section].filter(Boolean).join(' · ') || '选择楼层'),
      '选择楼层 → 房间 → 电表 → 金额', '4 / 7', 4,
      (f.sections && f.sections.length > 1) ? '返回选择座' : '返回楼栋');
    let h = '<div class="pay-step-card"><div class="nf-air-head"><button onclick="netFlowBack()">‹ ' +
      ((f.sections && f.sections.length > 1) ? '选择座' : '楼栋') + '</button>' +
      '<b>' + esc([bname, f.section].filter(Boolean).join(' · ')) + ' · 选择楼层</b></div>';
    if (f.loading) {
      h += skHtml('pay') + '</div>';
      box.innerHTML = h; return;
    }
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    if (f.needPayLogin || f.needNetLogin) {
      h += '<div class="row"><button class="btn pri" onclick="netElecRelogin()">重新登录生活缴费</button>' +
        '<button class="btn" onclick="netAirLoadBuildingRooms()">重试</button></div>';
    }
    const dormFloor = String((S.me && S.me.dorm && S.me.dorm.floor) || '').replace(/\D/g, '');
    h += '<div class="nf-air-list">' + levels.map(function (lv, i) {
      const n = (f.rooms || []).filter(function (r) { return netAirLevelOfRoom(r.name) === lv; }).length;
      const mine = netAirSameAsMyDorm(f) && dormFloor && String(parseInt(lv, 10)) === dormFloor;
      return '<button class="nf-air-item" onclick="netAirPickLevel(\'' + esc(lv) + '\')">' +
        '<span>' + String(i + 1).padStart(2, '0') + '</span><b>' + esc(lv) +
        (mine ? '<em class="nf-recommend">我的寝室</em>' : '') + '</b>' +
        '<small>' + n + ' 个电表</small><i>›</i></button>';
    }).join('') + '</div>';
    if (!levels.length) h += '<div class="empty">没有识别到楼层<div class="empty-actions">' +
      '<button class="btn" onclick="netAirPickLevel(\'\')">查看全部电表</button></div></div>';
    h += '<div class="pay-step-actions"><button class="btn" onclick="netFlowExit()">返回缴费中心</button></div></div>';
    box.innerHTML = h;
    return;
  }
  if (f.step === 'room') {
    const rooms = netAirVisibleRooms();
    setPayStepHeader('空调电费 · ' + ([f.section, f.level].filter(Boolean).join(' · ') || '选择房间'),
      '选择房间 → 电表 → 金额', '5 / 7', 5, '返回楼层');
    let h = '<div class="pay-step-card"><div class="nf-air-head"><button onclick="netFlowBack()">‹ 楼层</button>' +
      '<b>' + esc([f.buildingGroup ? f.buildingGroup.name : '', f.section, f.level].filter(Boolean).join(' · ')) + '</b></div>';
    if (f.loading) {
      h += skHtml('pay') + '</div>';
      box.innerHTML = h; return;
    }
    h += '<div class="field"><label>搜索房间号（如 101、225）</label>' +
      '<input id="nfAirSearch" autocomplete="off" inputmode="numeric" placeholder="输入房间号筛选" ' +
      'oninput="netAirFilter(this.value)" value="' + esc(f.airQuery || '') + '"></div>' +
      '<div class="tip sm" id="nfAirCount">' + rooms.length + ' / ' + rooms.length + ' 个电表</div>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    h += '<div class="nf-air-rooms" id="nfAirRooms">' + rooms.map(function (r) {
      const label = netAirRoomLabel(r.name);
      return '<button class="nf-air-room" data-room="' + esc(label) + '" onclick="netAirPickRoom(\'' +
        esc(r.id) + '\')"><b>' + esc(label) + '</b><small>电表 ' + esc(r.id) +
        (r.balance != null ? ' · 余额 ¥' + esc(money(r.balance)) : '') +
        '</small><i>›</i></button>';
    }).join('') + '</div><div class="pay-step-actions"><button class="btn" onclick="netFlowExit()">返回缴费中心</button></div></div>';
    box.innerHTML = h;
    if (f.airQuery) netAirFilter(f.airQuery);
    return;
  }
  if (f.step === 'amount') {
    setPayStepHeader('空调电费 · 充值金额', '填写金额 → 核对 → 校方订单', '6 / 7', 6, '返回校区');
    let h = '<div class="pay-step-card"><div class="pay-step-identity"><span class="ri"><svg aria-hidden="true"><use href="#i-ac"></use></svg></span><div><b>' +
      esc(f.room ? f.room.name : '') + '</b><small>' +
      esc([f.campusName, f.buildingGroup ? f.buildingGroup.name : '',
        f.section].filter(Boolean).join(' · ')) +
      ' · 电表 ' + esc(f.room ? f.room.id : '') +
      ' · ' + esc(netAirBalanceText(f.room)) + '</small></div></div>' +
      '<div class="field"><label>充值金额（1–1000 元）</label><input id="nfAmount" type="number" ' +
      'inputmode="decimal" min="1" max="1000" step="1" placeholder="例如 50"></div>' +
      '<div class="nf-chips">' + [20, 50, 100, 200].map(function (n) {
        return '<button onclick="netAmountChip(' + n + ')">' + n + ' 元</button>';
      }).join('') + '</div>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    h += '<div class="pay-step-actions"><button class="btn pri" onclick="netAirAmountNext()">下一步</button>' +
      '<button class="btn" onclick="netFlowBack()">返回房间</button></div></div>';
    box.innerHTML = h;
    return;
  }
  if (f.step === 'confirm') {
    setPayStepHeader('确认空调电费', '核对校区、楼栋、楼层、房间与金额', '7 / 7', 7, '返回修改');
    let h = '<div class="pay-step-card"><h3>充值确认单</h3>' +
      '<div class="pay-step-identity"><span class="ri"><svg aria-hidden="true"><use href="#i-ac"></use></svg></span><div><b>' + esc(f.room ? f.room.name : '') +
      '</b><small>' + esc([f.campusName, f.buildingGroup ? f.buildingGroup.name : '',
        f.section].filter(Boolean).join(' · ')) +
      ' · 电表 ' + esc(f.room ? f.room.id : '') +
      ' · ' + esc(netAirBalanceText(f.room)) +
      '</small></div></div><div class="pay-step-items"><div class="pay-step-item"><span>空调电费</span><b>¥' +
      esc(money(f.amount)) + '</b></div></div><div class="pay-step-total"><span>本次充值</span><b class="secret">¥' +
      esc(money(f.amount)) + '</b></div><label class="pay-step-check"><input id="nfConfirm" type="checkbox" ' +
      'onchange="netAirToggle()"> 我已核对楼栋、房间和金额</label>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    h += '<div class="pay-step-actions"><button class="btn pri" id="nfSubmitBtn" disabled ' +
      'onclick="netAirSubmit()">确认并生成校方订单</button>' +
      '<button class="btn" onclick="netFlowBack()">返回修改</button></div>' +
      '<div class="pay-step-note">订单确认页最后一步仍使用示例银行银行 App支付。</div></div>';
    box.innerHTML = h;
    return;
  }
  if (f.step === 'unbound') {
    setPayStepHeader('订单已生成', '未确认绑定，已停止支付', '完成', 4);
    box.innerHTML = '<div class="pay-step-card"><div class="nf-done" style="background:#fff4e5;color:#b46a00">!</div>' +
      '<h3 style="text-align:center">空调电费订单已生成</h3>' +
      '<div class="pf-row"><span>订单号</span><b>' + esc(f.order || '—') + '</b></div>' +
      '<div class="pf-row"><span>房间</span><b>' + esc(f.room ? f.room.name : '') + '</b></div>' +
      '<div class="pf-row"><span>充值金额</span><b>¥' + esc(money(f.amount)) + '</b></div>' +
      (f.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netAirRecheck()">重新核对绑定</button>' +
      '<button class="btn" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">校方订单已生成，但没有返回“空调电费”项目/电表绑定；请勿支付，也不要重复生成订单。</div></div>';
    return;
  }
  if (f.step === 'done') {
    setPayStepHeader('订单已生成', '正在打开校方确认页', '完成', 4);
    box.innerHTML = '<div class="pay-step-card"><div class="nf-done">✓</div>' +
      '<h3 style="text-align:center">空调电费订单已生成</h3>' +
      '<div class="pf-row"><span>订单号</span><b>' + esc(f.order || '—') + '</b></div>' +
      '<div class="pf-row"><span>房间</span><b>' + esc(f.room ? f.room.name : '') + '</b></div>' +
      '<div class="pf-row"><span>充值金额</span><b>¥' + esc(money(f.amount)) + '</b></div>' +
      (f.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netOpenPreview(\'' +
      esc(f.order) + '\',\'' + esc(f.mac || '') + '\')">去示例银行支付</button>' +
      '<button class="btn" onclick="netQueryOrder(\'' + esc(f.order) + '\')">手动核对</button>' +
      '<button class="btn" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">支付完成后会自动核对校方记录；如没有跳转银行，点上面的按钮。</div></div>';
  }
}

/* ---------- 学杂费：官方 REDACTED 项目勾选 ---------- */
async function netStartTuition() {
  S.payStep = { type: 'netflow' };
  S.net.flow = { kind: 'tuition', mode: 'tuition', step: 'items', items: [], base: null,
    msg: '', sel: {}, loading: true };
  openPage('paystep');
  setPayStepHeader('学杂费', '校方收费项目 · 勾选后提交', '1 / 2', 1);
  netFlowLoading('正在读取校方学杂费项目…');
  try {
    const r = await netFetchAuthed('GET', NET_BASE + '/REDACTED_API_PATH',
      { 'User-Agent': NET_UA, 'Referer': NET_BASE + '/REDACTED_API_PATH' }, '', false);
    if ((r.url || '').indexOf('/REDACTED') >= 0) throw new Error('缴费会话已过期，请重新进入缴费');
    const d = xgDoc(r.body);
    const f = S.net.flow;
    f.base = netBaseFields(xgPageModel(r.body, r.url));
    const seen = {};
    d.querySelectorAll('input[name="ids"]').forEach(function (inp) {
      const id = String(inp.value || '').trim();
      if (!id || seen[id]) return;
      seen[id] = 1;
      const li = inp.closest('li') || inp.parentElement;
      const je = li ? li.querySelector('input[name="jfje"]') : null;
      const qf = li ? li.querySelector('input[name="qfje"]') : null;
      const min = li ? li.querySelector('input[name="minje"]') : null;
      let name = '';
      if (li) {
        const t = li.querySelector('.item-title, .item-subtitle, .item-title-row');
        name = (t ? t.textContent : li.textContent || '').replace(/\s+/g, ' ').trim();
      }
      name = name.replace(/¥\s*[\d.]+/g, '').trim().slice(0, 80) || ('收费项目 ' + id);
      f.items.push({ id: id, name: name, amount: Number((je && je.value) || 0),
        qfje: (qf && qf.value) || (je && je.value) || '', minje: (min && min.value) || '' });
    });
    f.items.forEach(function (x, i) { f.sel[x.id] = true; });
    f.loading = false;
    renderNetFlow();
  } catch (e) {
    S.net.flow.msg = e.message; S.net.flow.loading = false; renderNetFlow();
  }
}
function netTuitionToggle(el) {
  const f = S.net.flow;
  if (!f || !el) return;
  f.sel[el.getAttribute('data-id')] = !!el.checked;
  netTuitionSum();
}
function netTuitionSum() {
  const f = S.net.flow;
  if (!f) return;
  let total = 0;
  (f.items || []).forEach(function (x) { if (f.sel[x.id]) total += Number(x.amount) || 0; });
  const el = $('nfTuitionSum');
  if (el) el.textContent = '¥' + money(total);
  const btn = $('nfTuitionBtn');
  if (btn) btn.disabled = total <= 0;
}
async function netTuitionSubmit() {
  /* 源码展示版：学杂费下单实现已删除。 */
  throw new Error('源码展示版已删除学杂费下单');
  const f = S.net.flow;
  if (!f) return;
  if (f.order) {
    f.step = 'done';
    try { renderNetFlow(); } catch (e) {}
    toast('学杂费订单已经生成，请先完成支付或查询结果，不要重复提交');
    return;
  }
  const picked = (f.items || []).filter(function (x) { return f.sel[x.id]; });
  if (!picked.length) { toast('请至少选择一个缴费项目'); return; }
  let body = [];
  Object.keys(f.base || {}).forEach(function (k) {
    body.push(encodeURIComponent(k) + '=' + encodeURIComponent(f.base[k] == null ? '' : f.base[k]));
  });
  picked.forEach(function (x) {
    body.push('ids=' + encodeURIComponent(x.id));
    body.push('jfje=' + encodeURIComponent(x.amount));
    body.push('qfje=' + encodeURIComponent(x.qfje));
    body.push('minje=' + encodeURIComponent(x.minje));
  });
  const btn = $('nfTuitionBtn'); if (btn) btn.disabled = true;
  netFlowLoading('正在向校方提交学杂费订单…');
  try {
    const r = await netFetchAuthed('POST', NET_BASE + '/REDACTED_API_PATH',
      { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
        'Referer': NET_BASE + '/REDACTED_API_PATH', 'User-Agent': NET_UA },
      body.join('&'), false);
    const j = netJson(r);
    if (!j || String(j.Code) !== '1' || !j.Msg) {
      throw new Error((j && (j.Msg || j.msg)) || '校方没有返回订单号');
    }
    const po = netParseOrder(j.Msg);
    f.rawOrder = j.Msg; f.order = po.order; f.mac = po.mac; f.step = 'done';
    let sum = 0;
    picked.forEach(function (x) { sum += Number(x.amount) || 0; });
    netCatAdd('tuition', { order: f.order, idmac: '', mac: po.mac, amount: sum,
      status: '未支付', time: new Date().toLocaleString('zh-CN', { hour12: false }) });
    renderNetFlow();
    setTimeout(function () { if (f.order && f.mac) netOpenPreview(f.order, f.mac); }, 700);
  } catch (e) {
    f.msg = e.message; f.step = 'items'; renderNetFlow();
    toast('生成学杂费订单失败：' + e.message);
  }
}
function renderNetTuition() {
  const f = S.net.flow, box = payStepBox();
  if (!f || !box) return;
  if (f.step === 'items') {
    setPayStepHeader('学杂费', '校方收费项目 · 勾选后提交', '1 / 2', 1);
    if (f.loading) { box.innerHTML = '<div class="pay-step-card"><div class="empty">正在读取学杂费项目…</div></div>'; return; }
    let h = '<div class="pay-step-card"><div class="pay-step-total"><span>已选金额</span><b id="nfTuitionSum">¥0.00</b></div>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    h += '<div class="nf-tuition-list">' + (f.items || []).map(function (x, i) {
      return '<label class="nf-tuition-item"><input type="checkbox" data-id="' + esc(x.id) +
        '" ' + (f.sel[x.id] ? 'checked' : '') + ' onchange="netTuitionToggle(this)">' +
        '<span><b>' + esc(x.name) + '</b><small>项目代码 ' + esc(x.id) + '</small></span>' +
        '<em>¥' + esc(money(x.amount)) + '</em></label>';
    }).join('') + '</div>';
    if (!(f.items || []).length) {
      h += '<div class="empty">当前没有待缴学杂费<div class="empty-actions">' +
        '<button class="btn pri" onclick="netStartTuition()">重新读取</button>' +
        '<button class="btn" onclick="switchPayModeMobile(\'sfpt\')">打开非税平台</button></div></div>';
    }
    h += netCatHistoryBlock('tuition');
    h += '<div class="pay-step-actions"><button class="btn pri" id="nfTuitionBtn" ' +
      ((f.items || []).length ? '' : 'disabled ') + 'onclick="netTuitionSubmit()">提交校方订单</button>' +
      '<button class="btn" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">学杂费由校方平台按项目结算；生成订单后最后一步使用示例银行银行 App支付。</div></div>';
    box.innerHTML = h;
    netTuitionSum();
    return;
  }
  if (f.step === 'done') {
    setPayStepHeader('订单已生成', '正在打开校方确认页', '完成', 2);
    box.innerHTML = '<div class="pay-step-card"><div class="nf-done">✓</div>' +
      '<h3 style="text-align:center">学杂费订单已生成</h3>' +
      '<div class="pf-row"><span>订单号</span><b>' + esc(f.order || '—') + '</b></div>' +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netOpenPreview(\'' +
      esc(f.order) + '\',\'' + esc(f.mac || '') + '\')">去示例银行支付</button>' +
      '<button class="btn" onclick="netQueryOrder(\'' + esc(f.order) + '\')">手动核对</button>' +
      '<button class="btn" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">支付完成后会自动核对校方记录；如没有跳转银行，点上面的按钮。</div></div>';
  }
}

function renderNetFlow() {
  const f = S.net.flow, box = payStepBox();
  if (!f || !box) return;
  const pp = $('payProgress');
  // 旧的三段进度条只适用于非税平台；网络缴费各流程步数不同，用标题右侧的 x / n。
  if (pp) pp.style.display = 'none';
  if (f.mode === 'elec') { renderNetElec(); return; }
  if (f.mode === 'air') { renderNetAir(); return; }
  if (f.mode === 'tuition') { renderNetTuition(); return; }
  const cfg = f.cfg || {};
  if (f.step === 'query') {
    const isTel = cfg.tel !== false;
    setPayStepHeader(cfg.label, (isTel ? '手机号' : '账户') + ' → 账户 → 金额', '1 / 3', 1, '返回缴费中心');
    let h = '<div class="pay-step-card"><div class="nf-head"><span class="nf-ic nf-ic-svg">' +
      netFlowSvg(f.kind) + '</span><div><b>' + esc(cfg.label) +
      '</b><small>' + esc(cfg.hint) + '</small></div></div>' +
      '<div class="field"><label>' + esc(cfg.inputLabel || (isTel ? '绑定手机号' : '账户')) + '</label>' +
      '<input id="nfInput" type="' + (isTel ? 'tel' : 'text') + '" inputmode="' +
      (isTel ? 'numeric' : 'text') + '" ' + (isTel ? 'maxlength="11" ' : '') +
      'placeholder="' + esc(isTel ? '11 位手机号' : (cfg.placeholder || '账户号')) + '" value="' +
      esc(f.input || '') + '"></div>' +
      (isTel ? netHistoryChips('hy_water_history', '最近手机号') : '');
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    h += netCatHistoryBlock(f.kind);
    h += '<div class="pay-step-actions"><button class="btn pri" id="nfQueryBtn" onclick="netFlowQuery()">查询账户</button>' +
      '<button class="btn" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">手机号只用于本次向校方查询，不写入本机缓存。</div></div>' +
      netFlowHelp();
    box.innerHTML = h;
    return;
  }
  if (f.step === 'amount') {
    const a = f.account || {};
    setPayStepHeader(cfg.label, '核对账户 → 填写金额', '2 / 3', 2, '返回查询');
    let h = '<div class="pay-step-card"><div class="nf-account"><span class="nf-check">✓</span><div>' +
      '<b class="secret">' + esc(a.name || '已绑定账户') + '</b>' +
      '<small class="secret">' + esc(cfg.tel === false ? (a.extra || a.id) : netMaskPhone(a.id)) +
      ' · 当前余额 ¥' + esc(money(a.balance)) + '</small></div></div>' +
      '<div class="field"><label>充值金额（1–' + esc(String(cfg.maxAmount || 500)) + ' 元）</label>' +
      '<input id="nfAmount" type="number" inputmode="decimal" min="1" max="' +
      esc(String(cfg.maxAmount || 500)) + '" step="1" value="' +
      esc(f.amount ? String(f.amount) : '') + '" placeholder="例如 50"></div>' +
      '<div class="nf-chips">' + [10, 20, 50, 100].map(function (n) {
        return '<button onclick="netAmountChip(' + n + ')">' + n + ' 元</button>';
      }).join('') + '</div>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    h += '<div class="pay-step-actions"><button class="btn pri" onclick="netFlowAmountNext()">下一步</button>' +
      '<button class="btn" onclick="netFlowBack()">返回查询</button></div>' +
      '<div class="pay-step-note">1–' + esc(String(cfg.maxAmount || 500)) +
      ' 元；金额由你在本页填写，提交前还会再核对一次。</div></div>' +
      netFlowHelp();
    box.innerHTML = h;
    return;
  }
  if (f.step === 'confirm') {
    const a = f.account || {};
    setPayStepHeader('确认' + cfg.label, '核对账户与金额', '3 / 3', 3, '返回修改');
    let h = '<div class="pay-step-card"><h3>充值确认单</h3>' +
      '<div class="pay-step-identity"><span class="ri"><svg aria-hidden="true"><use href="#i-user"></use></svg></span><div><b class="secret">' +
      esc(a.name || '已绑定账户') + '</b><small class="secret">' +
      esc(cfg.tel === false ? (a.extra || a.id) : netMaskPhone(a.id)) +
      ' · 余额 ¥' + esc(money(a.balance)) + '</small></div></div>' +
      '<div class="pay-step-items"><div class="pay-step-item"><span>' + esc(cfg.label) +
      '</span><b>¥' + esc(money(f.amount)) + '</b></div></div>' +
      '<div class="pay-step-total"><span>本次充值</span><b class="secret">¥' + esc(money(f.amount)) + '</b></div>' +
      '<label class="pay-step-check"><input id="nfConfirm" type="checkbox" onchange="netFlowToggle()"> ' +
      '我已核对账户和金额</label>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    h += '<div class="pay-step-actions"><button class="btn pri" id="nfSubmitBtn" disabled ' +
      'onclick="netFlowSubmit()">确认并生成校方订单</button>' +
      '<button class="btn" onclick="netFlowBack()">返回修改</button></div>' +
      '<div class="pay-step-note">生成订单后进入校方确认页；最后一步的去支付仍由校方收银台完成。</div></div>' +
      netFlowHelp();
    box.innerHTML = h;
    return;
  }
  if (f.step === 'done') {
    setPayStepHeader('订单已生成', '去校方确认页完成支付', '完成', 3);
    box.innerHTML = '<div class="pay-step-card"><div class="nf-done">✓</div>' +
      '<h3 style="text-align:center">校方订单已生成</h3>' +
      '<div class="pf-row"><span>订单号</span><b>' + esc(f.order || '—') + '</b></div>' +
      '<div class="pf-row"><span>充值金额</span><b>¥' + esc(money(f.amount)) + '</b></div>' +
      (f.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netOpenPreview(\'' +
      esc(f.order) + '\',\'' + esc(f.mac || '') + '\')">去支付</button>' +
      '<button class="btn" onclick="netQueryOrder(\'' + esc(f.order) + '\')">手动核对</button></div>' +
      '<div class="bf-actions"><button class="btn" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">订单 30 分钟内有效；支付完成后会自动核对校方记录。</div></div>';
  }
}
function netAmountChip(n) {
  const el = $('nfAmount');
  if (el) { el.value = String(n); el.focus(); }
}
function netFlowToggle() {
  const cb = $('nfConfirm'), btn = $('nfSubmitBtn');
  if (cb && btn) btn.disabled = !cb.checked;
}
async function netFlowQuery() {
  const f = S.net.flow;
  if (!f) return;
  const el = $('nfInput');
  const v = (el && el.value || '').trim();
  if (f.mode === 'elec') return netElecQuery(v);
  if (f.cfg && f.cfg.tel === false) {
    if (!v) { f.msg = '请输入' + (f.cfg.inputLabel || '账户号'); renderNetFlow(); return; }
  } else if (!/^1\d{10}$/.test(v)) {
    f.msg = '请输入 11 位手机号'; renderNetFlow(); return;
  }
  f.input = v; f.msg = '';
  const btn = $('nfQueryBtn'); if (btn) btn.disabled = true;
  netFlowLoading('正在向校方查询账户…');
  try {
    const r = await netFetchAuthed('POST', NET_BASE + f.cfg.query,
      { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
        'Referer': NET_BASE + f.cfg.setup, 'User-Agent': NET_UA },
      'id=' + encodeURIComponent(v), false);
    const j = netJson(r);
    if (!j || f.cfg.ok.indexOf(String(j.code)) < 0) {
      const why = j && (j.msg || j.Msg);
      throw new Error(why || '该手机号未绑定水账户，请核对手机号或先在校方平台绑定');
    }
    f.account = f.cfg.account(j);
    if (!f.account.id) throw new Error('校方没有返回账户标识');
    if (f.cfg.tel !== false) netPushHistory('hy_water_history', v);
    f.step = 'amount';
    renderNetFlow();
  } catch (e) {
    f.msg = e.message;
    f.step = 'query';
    renderNetFlow();
  }
}
function netFlowAmountNext() {
  const f = S.net.flow;
  if (!f) return;
  const v = Number((($('nfAmount') || {}).value || '').trim());
  const maxA = Number((f.cfg && f.cfg.maxAmount) || 500);
  if (!isFinite(v) || v < 1 || v > maxA) {
    f.msg = '充值金额请填 1–' + maxA + ' 元'; renderNetFlow(); return;
  }
  f.amount = Math.round(v * 100) / 100;
  f.msg = '';
  f.step = 'confirm';
  renderNetFlow();
}
async function netFlowSubmit() {
  /* 源码展示版：充值下单实现已删除。 */
  throw new Error('源码展示版已删除充值下单');
  const f = S.net.flow;
  if (!f || !f.account) return;
  const cb = $('nfConfirm');
  if (!cb || !cb.checked) { toast('请先核对账户和金额'); return; }
  const amt = Number(f.amount).toFixed(2);
  if (f.kind === 'elec') {
    const pendingElec = netPendingOrderFor('elec', {
      guid: f.guid, query: f.query, room: f.room
    });
    if (pendingElec) {
      f.order = pendingElec.order;
      f.mac = pendingElec.mac || '';
      f.amount = Number(pendingElec.amount) || f.amount;
      f.bound = true;
      f.step = 'done';
      f.msg = '已恢复这笔未支付订单，请先继续支付或查询结果；不要重复充值。';
      renderNetFlow();
      toast('已有未支付订单，已为你恢复');
      return;
    }
  }
  /* 订单已生成后从“完成”页返回再提交，不得再调用校方下单接口。 */
  if (f.order) {
    f.step = f.bound ? 'done' : 'unbound';
    renderNetFlow();
    toast('订单已经生成，请先完成支付或查询结果，不要重复提交');
    return;
  }
  const base = Object.assign({}, f.base || {});
  if (f.kind === 'xl') {
    base.xl_userid = f.account.id;
    base.xl_amount = f.account.balance == null ? '' : f.account.balance + ' 元';
    base.jfje = amt;
  } else if (f.kind === 'qz') {
    base.qz_userid = f.account.id;
    base.qz_name = f.account.name || '';
    base.qz_amount = f.account.balance == null ? '' : f.account.balance + ' 元';
    base.qz_amount_given = f.account.extra == null ? '' : f.account.extra + ' 元';
    base.jfje = amt;
  } else if (f.kind === 'zhys') {
    base.ydl_userid = f.account.id;
    base.ydl_username = f.account.name || '';
    base.ydl_amount = f.account.balance == null ? '' : f.account.balance + ' 元';
    base.jfje = amt;
  } else if (f.kind === 'fn') {
    base.appID = base.appID || 'NetSFH5_FN';
    base.jflb = base.jflb || '04';
    base.sfxmdm = base.sfxmdm || '9818';
    base.Wx_openID = base.Wx_openID || 'Wx_openID';
    base.fn_acctOrgId = f.account.acctOrgId || '';
    base.fn_userNo = f.account.userNo || '';
    base.fn_meterNo = f.account.meterNo || '';
    base.fn_name = f.account.name || '';
    base.fn_address = f.account.address || '';
    base.fn_amount = f.account.balance == null ? '' : f.account.balance + ' 元';
    base.jfje = amt;
  }
  const btn = $('nfSubmitBtn'); if (btn) btn.disabled = true;
  netFlowLoading('正在生成校方订单…');
  try {
    const r = await netFetchAuthed('POST', NET_BASE + '/REDACTED_API_PATH',
      { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
        'Referer': NET_BASE + f.cfg.setup, 'User-Agent': NET_UA }, xgFormBody(base), false, 30000);
    if ((r.url || '').indexOf('open.wechat.invalid') >= 0) {
      throw new Error('校方要求微信授权，请在校方页面完成');
    }
    const j = netJson(r);
    if (!j || String(j.Code) !== '1' || !j.Msg) {
      throw new Error((j && (j.Msg || j.msg)) || '校方没有返回订单号');
    }
    const po = netParseOrder(j.Msg);
    f.rawOrder = j.Msg;
    f.order = po.order;
    f.mac = po.mac;
    f.step = 'done';
    netCatAdd(f.kind, Object.assign({ order: f.order, idmac: '', mac: po.mac, amount: f.amount,
      status: '未支付', time: new Date().toLocaleString('zh-CN', { hour12: false }) },
      netPayeeForKind(f.kind, f)));
    renderNetFlow();
    // 订单已经生成，直接进入校方确认页，少一次“去支付”点击。
    setTimeout(function () {
      if (f.order && f.mac) netOpenPreview(f.order, f.mac);
    }, 700);
  } catch (e) {
    f.msg = e.message;
    f.step = 'confirm';
    renderNetFlow();
    toast('生成订单失败：' + e.message);
  }
}
function elecQueryVariants(q) {
  const out = [];
  const add = function (x) { x = String(x || '').trim(); if (x && out.indexOf(x) < 0) out.push(x); };
  const raw = String(q || '').trim();
  // 校方页面就是按“房间号”模糊查询：输入 328 会返回
  // d-10-328 / d-11-328 / d-13-328 等全部候选，再由本人选择。
  // 先按房间号查，和官方页面完全一致；楼栋写法只作为后续补充。
  const rm = /(?:^|[^\d])([A-Za-z]?\d{3,4})(?:$|[^\d])/.exec(raw);
  const room = rm ? rm[1] : '';
  if (room) add(room);
  add(raw);
  const bm = /(\d{1,2})\s*(?:栋|舍|号楼)/.exec(raw);
  if (bm) { add(bm[1] + '栋'); add(bm[1]); }
  if (bm && room) {
    add('d-' + bm[1] + '-' + room);
    add('x-' + bm[1] + '-' + room);
    add(bm[1] + '-' + room);
    add(bm[1] + '栋-' + room);
    add(bm[1] + '#' + room);
  }
  return out;
}
async function netElecQueryOne(q) {
  const f = S.net.flow;
  const base = f.base || {};
  const body = 'jflb=' + encodeURIComponent(base.jflb || '') +
    '&ac_name=' + encodeURIComponent(q);
  const r = await netFetchAuthed('POST', NET_BASE + '/REDACTED_API_PATH',
    { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
      'Referer': NET_BASE + '/REDACTED_API_PATH', 'User-Agent': NET_UA }, body, false);
  const j = netJson(r);
  if (!j || String(j.code) !== '1') throw new Error((j && j.msg) || '没有查到电费账户');
  let arr = [];
  try { arr = JSON.parse(j.data || '[]'); } catch (e) { arr = []; }
  return Array.isArray(arr) ? arr : [];
}
/* 校方列表接口只返回 AC_GUID/AC_NAME，不返回余额；余额在
 * YK_GetAcountInfoDetail（POST ac_guid）里。旧代码把列表缺失的 AC_SUM
 * 当成 0，导致所有房间都显示“余额 ¥0.00”。 */
async function netElecAccountDetail(guid, opts) {
  if (!guid) return null;
  const url = NET_BASE + '/REDACTED_API_PATH';
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'X-Requested-With': 'XMLHttpRequest',
    'Referer': NET_BASE + '/REDACTED_API_PATH' + encodeURIComponent(guid),
    'User-Agent': NET_UA
  };
  const body = 'ac_guid=' + encodeURIComponent(guid);
  let r;
  if (opts && opts.noLogin) {
    // 支付结果后台核对时不要触发自动登录/验证码。
    r = await http('POST', url, headers, body, false);
    if (netNeedsLogin(r)) return null;
  } else {
    r = await netFetchAuthed('POST', url, headers, body, false);
  }
  const j = netJson(r);
  if (!j || String(j.code) !== '1') return null;
  let d = j.data;
  if (typeof d === 'string') {
    try { d = JSON.parse(d); } catch (e) { return null; }
  }
  return (d && typeof d === 'object') ? d : null;
}
function netElecSum(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  return isFinite(n) ? n : null;
}
function netElecBalanceText(x, prefix) {
  const n = netElecSum(x && x.AC_SUM);
  const p = prefix || '余额';
  if (n == null) return p + '待读取';
  return p + ' ¥' + money(n);
}
async function netElecQuery(q) {
  const f = S.net.flow;
  if (!f) return;
  if (!q || q.length < 2) { f.msg = '请输入房间号'; renderNetFlow(); return; }
  f.input = q; f.msg = '';
  f.needNetLogin = false;
  netFlowLoading('正在查询电费账户…');
  const variants = elecQueryVariants(q);
  let lastErr = null;
  try {
    for (let i = 0; i < variants.length; i++) {
      try {
        const arr = await netElecQueryOne(variants[i]);
        if (arr.length) {
          // 用“我的寝室”查询时，按 楼栋+房间 给候选打分：
          // 只有唯一最高分才自动选中，避免替用户在 d-10-328 / d-11-328 里猜。
          if (f.prefDorm) {
            const want = dormMatchParts(f.prefDorm);
            arr.sort(function (a, b) {
              return dormNameScore(b.AC_NAME, want) - dormNameScore(a.AC_NAME, want);
            });
            f.picked = netElecPickMine(arr, want);
          }
          netElecDiag('ACCOUNT', arr[0] || {});
          f.items = arr;
          f.usedQuery = variants[i];
          netPushHistory('hy_elec_history', variants[i]);
          f.step = 'elec';
          if (f.autoMine && f.picked) {
            f.autoMine = false;
            const idx = arr.indexOf(f.picked);
            renderNetFlow();
            netElecPick(idx >= 0 ? idx : 0);
            return;
          }
          if (f.autoMine) {
            f.autoMine = false;
            toast('没找到和寝室完全匹配的账户，请手动选择');
          }
          renderNetFlow();
          return;
        }
      } catch (e) { lastErr = e; }
    }
    // 全部变体都真的查过且为空，才显示“未查询到”，并把试过的写法告诉用户。
    f.items = [];
    f.usedQuery = variants.join(' / ');
    f.step = 'elec';
    f.msg = lastErr ? lastErr.message : '未查询到数据';
    renderNetFlow();
  } catch (e) {
    f.msg = e.message; f.step = 'query'; renderNetFlow();
  }
}
function renderNetElec() {
  const f = S.net.flow, box = payStepBox();
  if (!f || !box) return;
  if (f.step === 'query' && f.auth) {
    setPayStepHeader('登录缴费平台', '校方会话已过期，输入验证码继续', '1 / 3', 1, '返回缴费中心');
    box.innerHTML = '<div class="pay-step-card"><div class="nf-head"><span class="nf-ic nf-ic-svg">' +
      netFlowSvg('elec') + '</span><div><b>登录缴费平台</b>' +
      '<small>缴费会话已过期，登录成功后自动回到电费查询</small></div></div>' +
      '<div class="cap-row"><input id="nfCapCode" type="text" inputmode="latin" autocomplete="off" ' +
      'maxlength="6" placeholder="输入图片验证码" ' +
      'onkeydown="if(event.key===\'Enter\')netElecSubmitCaptcha()">' +
      (f.auth.img ? '<img id="nfCapImg" src="' + esc(f.auth.img) + '" alt="验证码" onclick="netElecNewCaptcha()">' : '') +
      '</div>' +
      (f.auth.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.auth.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" id="nfCapBtn" onclick="netElecSubmitCaptcha()">登录并继续</button>' +
      '<button class="btn" onclick="netElecNewCaptcha()">换一张</button>' +
      '<button class="btn" onclick="netStartElec()">返回查询</button></div></div>';
    setTimeout(function () {
      const i = $('nfCapCode'); if (i) { try { i.focus(); } catch (e) {} }
    }, 100);
    return;
  }
  if (f.step === 'query') {
    setPayStepHeader('照明电费查询', '按房间号查找电费账户', '1 / 3', 1, '返回缴费中心');
    const dv = payDormValue();
    const dormText = dv ? campusLocText(dv) : '还没有填写寝室';
    box.innerHTML = '<div class="pay-step-card">' +
      '<button class="nf-mine-dorm" onclick="netElecFindMine()">' +
        '<span class="nm-ic"><svg aria-hidden="true"><use href="#i-home-dorm"></use></svg></span>' +
        '<span><b>我的寝室</b><small>' + esc(dormText) +
        (dv ? ' · 自动带入' : ' · 先在“账号 / 本机资料”里填写') + '</small></span><i>›</i></button>' +
      '<div class="field"><label>房间号</label><input id="nfInput" type="text" inputmode="text" ' +
      'autocomplete="off" enterkeyhint="search" onkeydown="if(event.key===\'Enter\')netFlowQuery()" ' +
      'placeholder="例如 328" value="' + esc(f.input || '') + '"></div>' +
      netHistoryChips('hy_elec_history', '最近查询') +
      (f.loadFailed ? '<div class="nf-loadfail"><b>校方电费账户页没有响应</b><p>' + esc(f.msg) +
        '</p><div class="pay-step-actions"><button class="btn sm pri" onclick="netStartElec()">重新读取</button>' +
        '<button class="btn sm" onclick="netElecRelogin()">重新登录缴费平台</button></div></div>' :
        (f.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>' : '')) +
      netCatHistoryBlock('elec') +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netFlowQuery()">查询</button>' +
      '<button class="btn" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">同一房间号可能对应多个楼栋，选中后再读取余额。</div>' +
      netFlowHelp() + '</div>';
    return;
  }
  if (f.step === 'elec') {
    setPayStepHeader('选择电费账户', '核对房间与余额', '2 / 3', 2, '返回查询');
    let h = '<div class="pay-step-card"><h3>查询结果</h3>';
    if (f.msg) h += '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>';
    if (f.needNetLogin || /openid|会话没有建立|微信授权|缴费会话/i.test(String(f.msg || ''))) {
      h += '<div class="pay-step-actions"><button class="btn pri" onclick="netElecRelogin()">重新登录生活缴费</button></div>';
    }
    if (!f.items.length) {
      h += '<div class="empty">未查询到数据<br>已尝试：' + esc(f.usedQuery || f.input || '') +
        '<br>换一个房间号再试，例如只输入 328。</div>';
    } else {
      if (f.usedQuery) h += '<div class="tip sm">查询房间号：' + esc(f.usedQuery) + '（校方返回 ' + f.items.length + ' 个候选）</div>';
      if (f.prefDorm && f.picked) h += '<div class="tip sm">已把你的宿舍 <b class="secret">' + esc(f.picked.AC_NAME || '') + '</b> 排在最前，请核对楼栋后再选。</div>';
      h += '<div class="pay-step-list">' + f.items.slice(0, 40).map(function (x, i) {
        return '<div class="row-item" onclick="netElecPick(' + i + ')"><span class="ri"><svg aria-hidden="true"><use href="#i-building"></use></svg></span>' +
          '<div><b>' + esc(x.AC_NAME || '电费账户') + '</b><small>' +
          esc(netElecBalanceText(x)) + (x.ErrorMessage ? ' · ' + esc(x.ErrorMessage) : '') +
          '</small></div><i>›</i></div>';
      }).join('') + '</div>';
    }
    h += '<div class="pay-step-actions"><button class="btn" onclick="netFlowBack()">重新查询</button>' +
      '<button class="btn" onclick="netFlowExit()">缴费中心</button></div></div>';
    box.innerHTML = h;
    return;
  }
  if (f.step === 'amount') {
    const x = f.selected || {};
    setPayStepHeader('照明电费充值', '核对账户 → 填写金额', '3 / 3', 3, '返回查询');
    box.innerHTML = '<div class="pay-step-card"><div class="nf-account"><span class="nf-check">✓</span>' +
      '<div><b>' + esc(x.AC_NAME || '电费账户') + '</b><small>' +
      esc(netElecBalanceText(x, '当前余额')) + '</small></div></div>' +
      '<div class="field"><label>充值金额（1–500 元）</label><input id="nfAmount" type="number" ' +
      'inputmode="decimal" min="1" max="500" step="1" value="' +
      esc(f.amount ? String(f.amount) : '') + '" placeholder="例如 50"></div>' +
      '<div class="nf-chips">' + [10, 20, 50, 100].map(function (n) {
        return '<button onclick="netAmountChip(' + n + ')">' + n + ' 元</button>';
      }).join('') + '</div>' +
      (f.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netElecAmountNext()">下一步</button>' +
      '<button class="btn" onclick="netFlowBack()">返回账户列表</button></div>' +
      '<div class="pay-step-note">生成订单后直接进入校方收银台，全程不跳微信授权。</div></div>';
    return;
  }
  if (f.step === 'confirm') {
    const x = f.selected || {};
    setPayStepHeader('确认电费充值', '核对账户与金额', '3 / 3', 3, '返回修改');
    box.innerHTML = '<div class="pay-step-card"><h3>充值确认单</h3>' +
      '<div class="pay-step-identity"><span class="ri"><svg aria-hidden="true"><use href="#i-building"></use></svg></span><div><b>' +
      esc(x.AC_NAME || '电费账户') + '</b><small>' + esc(netElecBalanceText(x)) + '</small></div></div>' +
      '<div class="pay-step-items"><div class="pay-step-item"><span>照明电费</span><b>¥' +
      esc(money(f.amount)) + '</b></div></div>' +
      '<div class="pay-step-total"><span>本次充值</span><b class="secret">¥' +
      esc(money(f.amount)) + '</b></div>' +
      '<label class="pay-step-check"><input id="nfConfirm" type="checkbox" onchange="netElecToggle()"> ' +
      '我已核对房间和金额</label>' +
      (f.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" id="nfSubmitBtn" disabled ' +
      'onclick="netElecSubmit()">确认并生成校方订单</button>' +
      '<button class="btn" onclick="netFlowBack()">返回修改</button></div>' +
      '<div class="pay-step-note">订单由校方平台生成；支付只走示例银行银行 App，不要求微信授权。</div></div>';
    return;
  }
  if (f.step === 'maint') {
    setPayStepHeader('缴费维护中', '已停止生成订单', '维护', 3);
    box.innerHTML = '<div class="pay-step-card">' +
      '<div class="nf-done" style="background:#F8EEDC;color:#9A6714">!</div>' +
      '<h3 style="text-align:center">缴费系统维护中</h3>' +
      '<div class="tip" style="color:#b46a00">' + esc(f.msg || '校方缴费系统正在维护，暂不生成订单。') + '</div>' +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">维护期间即使能拉起银行，校方也可能收单但不入账。请等维护结束后再充值。</div></div>';
    return;
  }
  if (f.step === 'unbound') {
    setPayStepHeader('订单待核对', '未确认绑定，已停止支付', '结果', 3);
    const x = f.selected || {};
    box.innerHTML = '<div class="pay-step-card">' +
      '<div class="nf-done" style="background:#F8EEDC;color:#9A6714">!</div>' +
      '<h3 style="text-align:center">订单已生成，但未确认入账账户</h3>' +
      '<div class="pf-row"><span>订单号</span><b>' + esc(f.order || '—') + '</b></div>' +
      '<div class="pf-row"><span>充值金额</span><b>¥' + esc(money(f.amount)) + '</b></div>' +
      (x.AC_NAME ? '<div class="pf-row"><span>选择账户</span><b>' + esc(x.AC_NAME) + '</b></div>' : '') +
      '<div class="tip" style="color:#b46a00">校方订单已经生成，但没有返回“照明电费”项目/房间绑定。' +
      '为避免出现“银行已扣款、电表没加钱”，应用没有拉起示例银行支付。' +
      '请先点“重新核对绑定”；仍然失败时，把订单号发给计财处/水电科核对。</div>' +
      (f.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netElecRecheck()">重新核对绑定</button>' +
      '<button class="btn" onclick="netElecNativePage()">打开校方官方页面</button>' +
      '<button class="btn" onclick="netFlowExit()">返回缴费中心</button></div>' +
      '<div class="pay-step-note">不要在其他页面重复支付这笔金额；订单号已生成，重复下单会多一笔待对账订单。</div></div>';
    return;
  }
  if (f.step === 'done') {
    setPayStepHeader('订单已生成', '正在打开示例银行收银台', '完成', 3);
    box.innerHTML = '<div class="pay-step-card"><div class="nf-done">✓</div>' +
      '<h3 style="text-align:center">校方订单已生成</h3>' +
      '<div class="pf-row"><span>订单号</span><b>' + esc(f.order || '—') + '</b></div>' +
      '<div class="pf-row"><span>充值金额</span><b>¥' + esc(money(f.amount)) + '</b></div>' +
      (f.msg ? '<div class="tip" style="color:#b46a00">' + esc(f.msg) + '</div>' : '') +
      '<div class="pay-step-actions"><button class="btn pri" onclick="netOpenPreview(\'' +
      esc(f.order) + '\',\'' + esc(f.mac || '') + '\')">去示例银行支付</button>' +
      '<button class="btn" onclick="netQueryOrder(\'' + esc(f.order) + '\')">手动核对</button></div>' +
      '<div class="pay-step-note">支付完成后会自动核对校方记录；如没有跳转银行，点上面的按钮。</div></div>';
  }
}
function netElecAmountNext() {
  const f = S.net.flow;
  if (!f) return;
  if (f.order) { toast('订单已经生成，不能再改金额；请先完成支付或查询结果'); return; }
  const v = Number((($('nfAmount') || {}).value || '').trim());
  if (!isFinite(v) || v < 1 || v > 500) { f.msg = '充值金额请填 1–500 元'; renderNetFlow(); return; }
  f.amount = Math.round(v * 100) / 100;
  f.msg = '';
  f.step = 'confirm';
  renderNetFlow();
}
function netElecToggle() {
  const cb = $('nfConfirm'), btn = $('nfSubmitBtn');
  if (cb && btn) btn.disabled = !cb.checked;
}
async function netElecSubmit() {
  /* 源码展示版：照明电费下单实现已删除。 */
  throw new Error('源码展示版已删除照明电费下单');
  const f = S.net.flow;
  if (!f || !f.selected) return;
  const cb = $('nfConfirm');
  if (!cb || !cb.checked) { toast('请先核对房间和金额'); return; }
  // 已经生成过订单就绝不能再生成第二笔；回到确认页也走这里。
  if (f.order) {
    f.step = f.bound ? 'done' : 'unbound';
    renderNetFlow();
    toast('这笔订单已经生成，请勿重复提交');
    return;
  }
  /* 杀进程/重进 App 后内存里的 f.order 会丢；从本地待支付记录恢复同一笔，
     避免同一电表生成第二笔待支付订单。 */
  const pendingElec = netPendingOrderFor('elec', {
    guid: f.guid, query: f.query, room: f.room
  });
  if (pendingElec) {
    f.order = pendingElec.order;
    f.mac = pendingElec.mac || '';
    f.amount = Number(pendingElec.amount) || f.amount;
    f.bound = true;
    f.step = 'done';
    f.msg = '已恢复这笔未支付订单，请先继续支付或查询结果；不要重复充值。';
    renderNetFlow();
    toast('已有未支付订单，已为你恢复');
    return;
  }
  const payMaint = netPayMaintBlocked();
  if (payMaint) {
    f.step = 'maint';
    f.msg = '缴费系统正在维护' + (payMaint.endText ? '（预计 ' + payMaint.endText + ' 恢复）' : '') +
      '，已停止生成订单。维护期间支付可能无法入账，请恢复后再充值。';
    renderNetFlow();
    toast('缴费维护中，已停止生成订单');
    return;
  }
  const x = f.selected;
  // 真正的充值表单在 YK_Setup2/{AC_GUID}，不是 YK_Setup1 的查询表单。
  const base = Object.assign({}, f.setupBase || f.base || {});
  if (!f.setupBase || !Object.keys(f.setupBase).length) {
    f.step = 'elec';
    f.msg = '没有读取到校方充值页，请返回重新选择账户';
    renderNetFlow();
    toast(f.msg);
    return;
  }
  // 必须使用 YK_Setup2 返回的字段，不能再自己猜 appID/jflb/sfxmdm。
  // 猜错会让校方生成“没有项目名”的订单，银行扣款后也无法入账。
  if (!base.appID && !base.appid) {
    f.step = 'elec';
    f.msg = '校方充值页缺少 appID，已停止生成订单';
    renderNetFlow();
    toast(f.msg);
    return;
  }
  if (!base.jflb || !base.sfxmdm) {
    f.step = 'elec';
    f.msg = '校方充值页缺少缴费项目代码，已停止生成订单';
    renderNetFlow();
    toast(f.msg);
    return;
  }
  base.AC_GUID = x.AC_GUID || base.AC_GUID || '';
  base.ac_guid = x.AC_GUID || base.ac_guid || '';
  base.ac_name = x.AC_NAME || base.ac_name || '';
  base.AC_NAME = x.AC_NAME || base.AC_NAME || '';
  // 校方 YK_Setup2 表单用 eleNum/eleName，不是 AC_GUID/AC_NAME；
  // 缺 eleName 时 SubmitOrder_ele 直接返回“房间名称不允许为空值”。
  base.eleNum = x.AC_GUID || base.eleNum || '';
  base.eleName = x.AC_NAME || base.eleName || '';
  const sumNow = netElecSum(x.AC_SUM);
  const sumKnown = sumNow != null;
  // 余额没读到就留空，不要把“未知”写成 0.00 元。
  base.eleAmount = sumKnown ? sumNow.toFixed(2) + ' 元' : '';
  // 校方列表返回的账户字段一并带上，避免只传 AC_GUID 丢失房间/项目绑定。
  Object.keys(x || {}).forEach(function (k) {
    if (k === 'ErrorMessage' || k === 'AC_SUM') return;
    const v = x[k];
    if (v == null) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') base[k] = v;
  });
  base.jfje = Number(f.amount).toFixed(2);
  f.balanceBefore = sumKnown ? sumNow : 0;
  f.balanceKnown = sumKnown;
  f.guid = x.AC_GUID || '';
  f.room = x.AC_NAME || '';
  f.query = f.usedQuery || f.input || '';
  const btn = $('nfSubmitBtn'); if (btn) btn.disabled = true;
  netFlowLoading('正在生成校方电费订单…');
  try {
    netElecDiag('SUBMIT', base);
    const r = await netFetchAuthed('POST', NET_BASE + '/REDACTED_API_PATH',
      { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
        'Referer': NET_BASE + '/REDACTED_API_PATH', 'User-Agent': NET_UA },
      xgFormBody(base), false, 30000);
    const j = netJson(r);
    if (!j || String(j.Code) !== '1' || !j.Msg) {
      throw new Error((j && (j.Msg || j.msg)) || '校方没有返回订单号');
    }
    const po = netParseOrder(j.Msg);
    f.rawOrder = j.Msg;
    f.order = po.order;
    f.mac = po.mac;
    S.net.lastPayMeta = {
      kind: 'elec', order: f.order, guid: f.guid, room: f.room,
      query: f.query, balanceBefore: f.balanceBefore, balanceKnown: f.balanceKnown,
      amount: Number(f.amount) || 0, at: Date.now()
    };
    // 关键闸门：先确认这笔校方订单真的绑定了“照明电费”，再拉起示例银行。
    // 确认不了就停在待核对页，宁可这次不付，也不能再生成一笔无法入账的订单。
    netFlowLoading('订单已生成，正在核对校方入账账户…');
    const bound = await netVerifyElecBinding(f);
    if (!bound || !bound.ok) {
      f.bound = false;
      f.step = 'unbound';
      f.msg = (bound && bound.needLogin)
        ? '缴费会话已过期，无法确认订单绑定；请返回缴费中心重新进入后再核对'
        : '校方订单已生成，但没有返回“照明电费”项目/房间绑定；已停止拉起支付';
      if (f.order) usageAddAction('pay', 'order_unbound', 'elec ' + usageMaskOrder(f.order));
      renderNetFlow();
      toast('未确认订单绑定，已停止支付');
      return;
    }
    f.bound = true;
    f.step = 'done';
    f.msg = '';
    netCatAdd('elec', Object.assign({
      order: f.order, idmac: bound.idmac || '', mac: po.mac, amount: f.amount,
      status: '未支付', createdAt: Date.now(),
      time: new Date().toLocaleString('zh-CN', { hour12: false }),
      guid: f.guid, room: f.room, query: f.query, balanceBefore: f.balanceBefore
    }, netPayeeForKind('elec', f)));
    renderNetFlow();
    setTimeout(function () {
      if (f.order && f.mac) netOpenPreview(f.order, f.mac);
    }, 700);
  } catch (e) {
    if (f.order) {
      // 订单已经生成，绝不能回到“确认”页让用户再点一次生成第二笔。
      f.step = 'unbound';
      f.msg = '订单已生成，但核对绑定失败：' + e.message;
      usageAddAction('pay', 'order_unbound', 'elec ' + usageMaskOrder(f.order));
      renderNetFlow();
      toast('订单已生成但未确认绑定，请勿重复支付');
      return;
    }
    f.msg = e.message;
    f.step = 'confirm';
    renderNetFlow();
    toast('生成电费订单失败：' + e.message);
  }
}
/* 读取校方订单详情，确认新订单的项目名确实是照明电费。
 * 只认校方详情/分类结果；不按金额或房间名猜测。 */
async function netVerifyElecBinding(f) {
  const order = f && f.order;
  if (!order) return { ok: false };
  for (let i = 0; i < 4; i++) {
    let rec = null;
    try {
      const h = await netHome();
      if (h && h.needLogin) return { ok: false, needLogin: true };
      if (h && h.ok) {
        S.net.data = h.data;
        rec = (h.data.orders || []).filter(function (x) {
          return String(x.id) === String(order);
        })[0] || null;
      }
    } catch (e) {}
    // 必须直接读这一笔订单的最新详情，不能依赖本地缓存的旧分类。
    let d = null;
    if (rec && rec.idmac) d = await netOfficialDetail(order, rec.idmac);
    try {
      errLogAdd('elec_diag', 'BIND order=' + usageMaskOrder(order) +
        ' rec=' + JSON.stringify(rec ? { id: usageMaskOrder(rec.id), status: rec.status,
          amount: rec.amount, idmac: !!rec.idmac } : null) +
        ' detail=' + JSON.stringify(d ? { catKey: d.catKey, itemName: d.itemName,
          category: (d.detail && d.detail.category) || '',
          items: (d.detail && d.detail.items) || [] } : null), '', false, 'paystep');
    } catch (e) {}
    if (d && d.catKey === 'elec') {
      return { ok: true, idmac: rec.idmac };
    }
    if (i < 3) await netSleep(1400);
  }
  return { ok: false };
}
/* 空调电费订单同样先确认校方详情里有“空调电费”项目绑定，
 * 再拉起示例银行；字段一旦不对，也不能让银行先扣款。 */
async function netVerifyAirBinding(f) {
  const order = f && f.order;
  if (!order) return { ok: false };
  for (let i = 0; i < 4; i++) {
    let rec = null;
    try {
      const h = await netHome();
      if (h && h.needLogin) return { ok: false, needLogin: true };
      if (h && h.ok) {
        S.net.data = h.data;
        rec = (h.data.orders || []).filter(function (x) {
          return String(x.id) === String(order);
        })[0] || null;
      }
    } catch (e) {}
    let d = null;
    if (rec && rec.idmac) d = await netOfficialDetail(order, rec.idmac);
    try {
      errLogAdd('air_diag', 'BIND order=' + usageMaskOrder(order) +
        ' rec=' + JSON.stringify(rec ? { id: usageMaskOrder(rec.id), status: rec.status,
          amount: rec.amount, idmac: !!rec.idmac } : null) +
        ' detail=' + JSON.stringify(d ? { catKey: d.catKey, itemName: d.itemName,
          category: (d.detail && d.detail.category) || '',
          items: (d.detail && d.detail.items) || [] } : null), '', false, 'paystep');
    } catch (e) {}
    if (d && d.catKey === 'air') return { ok: true, idmac: rec.idmac };
    if (i < 3) await netSleep(1400);
  }
  return { ok: false };
}
async function netAirRecheck() {
  const f = S.net.flow;
  if (!f || !f.order) return;
  netFlowLoading('正在向校方核对空调订单绑定…');
  const v = await netVerifyAirBinding(f);
  if (!v || !v.ok) {
    f.step = 'unbound';
    f.msg = (v && v.needLogin)
      ? '缴费会话已过期，请返回缴费中心重新进入后再核对'
      : '校方仍未返回“空调电费”项目/电表绑定；已继续停止支付';
    renderNetFlow();
    toast('仍未确认绑定，请勿支付');
    return;
  }
  f.step = 'done';
  f.msg = '';
  if (!netCatRows('air').filter(function (x) {
    return String(x.order) === String(f.order);
  }).length) {
    netCatAdd('air', Object.assign({
      order: f.order, idmac: v.idmac || '', mac: f.mac, amount: f.amount,
      status: '未支付', room: f.room ? f.room.name : '', meter: f.room ? f.room.id : '',
      createdAt: Date.now(), time: new Date().toLocaleString('zh-CN', { hour12: false })
    }, netPayeeForKind('air', f)));
  }
  renderNetFlow();
  toast('已确认校方空调电费绑定');
  setTimeout(function () {
    if (f.order && f.mac) netOpenPreview(f.order, f.mac);
  }, 600);
}
async function netElecRecheck() {
  const f = S.net.flow;
  if (!f || !f.order) return;
  netFlowLoading('正在向校方核对订单绑定…');
  const v = await netVerifyElecBinding(f);
  if (!v || !v.ok) {
    f.step = 'unbound';
    f.msg = (v && v.needLogin)
      ? '缴费会话已过期，请返回缴费中心重新进入后再核对'
      : '校方仍未返回“照明电费”项目/房间绑定；已继续停止支付';
    renderNetFlow();
    toast('仍未确认绑定，请勿支付');
    return;
  }
  f.step = 'done';
  f.msg = '';
  if (!netCatRows('elec').filter(function (x) {
    return String(x.order) === String(f.order);
  }).length) {
    netCatAdd('elec', Object.assign({
      order: f.order, idmac: v.idmac || '', mac: f.mac, amount: f.amount,
      status: '未支付', createdAt: Date.now(),
      time: new Date().toLocaleString('zh-CN', { hour12: false }),
      guid: f.guid, room: f.room, query: f.query, balanceBefore: f.balanceBefore
    }, netPayeeForKind('elec', f)));
  }
  renderNetFlow();
  setTimeout(function () {
    if (f.order && f.mac) netOpenPreview(f.order, f.mac);
  }, 700);
}
function dormMatchParts(v) {
  const s = String(v || '').replace(/\s+/g, '');
  const b = /(\d{1,2})\s*(?:栋|舍|号楼)/.exec(s);
  const f = /(\d{1,2})\s*(?:层|楼)/.exec(s);
  const r = /([A-Za-z]?\d{3,4})\s*(?:室|房)?$/.exec(s);
  return {
    building: b ? b[1] : '', floor: f ? f[1] : '',
    room: r ? r[1].toLowerCase() : '', area: dormAreaKey(s)
  };
}
/* 某区各有一个“示例楼栋 406”这种情况很常见；只按楼栋+房间打分会出现两个
 * 同分候选，旧逻辑就判定“没找到”。这里把校区也算进去。 */
function dormAreaKey(v) {
  const s = String(v || '');
  if (/东[区校]/.test(s)) return 'east';
  if (/西[区校]/.test(s)) return 'west';
  if (/南[区校]/.test(s)) return 'south';
  if (/北[区校]/.test(s)) return 'north';
  return '';
}
function elecAreaKey(name) {
  const s = String(name || '');
  if (/示例区/.test(s)) return 'east';
  if (/示例区/.test(s)) return 'west';
  // 校方候选编号：d- 示例区，x- 示例区。
  if (/^\s*d-/i.test(s)) return 'east';
  if (/^\s*x-/i.test(s)) return 'west';
  return '';
}
function dormNameScore(name, want) {
  const s = String(name || '').toLowerCase().replace(/\s+/g, '');
  if (!s || !want) return 0;
  let score = 0;
  if (want.room && s.indexOf(want.room) >= 0) score += 4;
  if (want.building && (s.indexOf(want.building + '-') >= 0 ||
      s.indexOf('-' + want.building + '-') >= 0 ||
      s.indexOf(want.building + '栋') >= 0)) score += 3;
  if (want.floor && (s.indexOf('- ' + want.floor + '-') >= 0 ||
      s.indexOf('-' + want.floor + '-') >= 0 ||
      s.indexOf(want.floor + '层') >= 0)) score += 1;
  if (want.area) {
    const a = elecAreaKey(name);
    if (a === want.area) score += 2;
    else if (a) score -= 4; // 东示例区不符的候选压到后面，不参与自动选中
  }
  return score;
}
/* 全部候选一起打分，唯一最高分才自动选中；避免“前两名同分”直接放弃。 */
function netElecPickMine(arr, want) {
  if (!arr || !arr.length || !want) return null;
  let best = -1, second = -1, bestItem = null;
  arr.forEach(function (x) {
    const sc = dormNameScore(x && x.AC_NAME, want);
    if (sc > best) { second = best; best = sc; bestItem = x; }
    else if (sc > second) second = sc;
  });
  return (best >= 7 && best > second) ? bestItem : null;
}
function netElecFindMine() {
  const f = S.net.flow;
  if (!f) return;
  const v = payDormValue();
  if (!v) { toast('先在「我的 → 账号 / 本机资料」填写寝室'); return; }
  // 官方页面按房间号模糊查询。这里只取房间号（如 328），
  // 让校方返回 d-10-328 / d-11-328 等候选；楼栋+房间唯一匹配时自动选中。
  const parts = dormMatchParts(v);
  const room = parts.room || String(v).replace(/[^\dA-Za-z-]/g, '');
  if (!room) { toast('没有从寝室信息里识别出房间号'); return; }
  f.prefDorm = v;
  f.autoMine = true;
  f.picked = null;
  const inp = $('nfInput'); if (inp) inp.value = room;
  netElecQuery(room);
}
function netElecNativePage() {
  openInApp(NET_BASE + '/REDACTED_API_PATH', '照明电费', false).catch(function (e) {
    toast(e.message || '无法打开校方页面');
  });
}

/* 官方照明电费是两段页面：
 *   YK_Setup1（jflb/ac_name 查询）→ YK_GetAcountInfoList → YK_Setup2/{AC_GUID}（真正的充值表单）
 * 之前客户端跳过 YK_Setup2，自己拼 appid/sfxmdm，订单可能没有绑定照明电费账户。
 * 这里按官方路径读取 YK_Setup2，提交时使用它返回的字段。 */
async function netElecLoadSetup2(f, x) {
  const guid = (x && x.AC_GUID) || '';
  if (!guid) throw new Error('校方没有返回电费账户标识');
  const baseUrl = NET_BASE + '/REDACTED_API_PATH' + encodeURIComponent(guid);
  const headers = { 'User-Agent': NET_UA,
    'Referer': NET_BASE + '/REDACTED_API_PATH' };
  /* 实测校方 YK_Setup2 在普通浏览器里无论是否已登录，都会先 302 到
     open.wechat.invalid 的 OAuth；但同一地址只要带一个 code 查询参数，
     就直接返回真正的“电费（照明用电）”充值表单（appID=NetSFH5_YK、
     jflb=04、sfxmdm=9802、Wx_openID 仍是占位符）。这不是猜字段，
     是校方页面在 code 分支下自己的行为。先用原地址兼容旧行为，
     遇到 OAuth 再用 code 分支取表单；仍然失败才走会话恢复。 */
  const codeUrl = baseUrl + (baseUrl.indexOf('?') >= 0 ? '&' : '?') + 'code=STATE';
  let url = baseUrl;
  let r = await netFetchAuthed('GET', url, headers, '', false);
  if (netNeedsLogin(r)) throw new Error('缴费会话已过期，请重新进入缴费中心');
  if (netWechatRedirect(r)) {
    const viaCode = await netFetchAuthed('GET', codeUrl, headers, '', false);
    if (!netWechatRedirect(viaCode) && !netNeedsLogin(viaCode)) {
      r = viaCode;
      url = codeUrl;
    }
  }
  if (netWechatRedirect(r)) {
    r = await netRecoverNetSessionForPage(codeUrl, headers);
  }
  if (netWechatRedirect(r) || netNeedsLogin(r)) {
    f.needNetLogin = true;
    throw new Error('缴费会话没有建立，已停止读取电费；请点“重新登录生活缴费”后再试，不需要微信授权');
  }
  const m = xgPageModel(r.body, r.url);
  const d = xgDoc(r.body);
  f.setupBase = netBaseFields(m);
  f.setupUrl = url;
  f.setupRedirected = netWechatRedirect(r);
  try {
    const inputs = Array.from(d.querySelectorAll('input[name]')).map(function (i) { return i.name; });
    errLogAdd('elec_diag', 'SETUP2_PAGE status=' + (r.status || 0) +
      ' path=' + String(r.url || '').split('?')[0].slice(0, 160) +
      ' len=' + String(r.body || '').length +
      ' inputs=' + JSON.stringify(inputs) +
      ' redirected=' + !!f.setupRedirected, '', false, 'paystep');
  } catch (e) {}
  if (!Object.keys(f.setupBase || {}).length) {
    throw new Error(f.setupRedirected
      ? '缴费会话没有建立，已停止生成订单；请重新登录生活缴费后再试，不需要微信授权'
      : '校方充值页没有返回可提交字段；已停止生成订单');
  }
  f.needNetLogin = false;
  return f.setupBase;
}
async function netElecPick(i) {
  const f = S.net.flow;
  if (!f || !f.items[i]) return;
  f.selected = f.items[i];
  f.msg = '';
  f.needNetLogin = false;
  netFlowLoading('正在读取校方余额与充值页面…');
  // 列表接口不返回 AC_SUM，必须单独读 YK_GetAcountInfoDetail。
  try {
    const d = await netElecAccountDetail(f.selected.AC_GUID);
    if (d) {
      if (d.AC_NAME) f.selected.AC_NAME = d.AC_NAME;
      if (d.AC_SUM != null && d.AC_SUM !== '') f.selected.AC_SUM = d.AC_SUM;
      netElecDiag('BALANCE', d);
    }
  } catch (e) {}
  try {
    await netElecLoadSetup2(f, f.selected);
    f.step = 'amount';
    renderNetFlow();
  } catch (e) {
    f.step = 'elec';
    f.msg = e.message || '读取校方充值页面失败';
    renderNetFlow();
    toast(f.msg);
  }
}
async function netElecOpen() {
  const f = S.net.flow;
  if (!f || !f.selected) return;
  const url = NET_BASE + '/REDACTED_API_PATH' +
    encodeURIComponent(f.selected.AC_GUID || '');
  try {
    await openWeChat(url);
    toast('已尝试在微信中打开电费充值页');
  } catch (e) { toast(e.message); }
}
function netAttr(tag, name) {
  try {
    const m = new RegExp(name + '\\s*=\\s*["\\\']([^"\\\']*)', 'i').exec(tag || '');
    return m ? m[1] : '';
  } catch (e) { return ''; }
}
// 示例银行 openTag 页面本身不直接给出支付参数：页面 JS 会 POST 这个接口，
// 返回 result.appUrl（bankexamplebank://{"method":"invokePayFromBrowser",...}）。
// 直接调用它，省掉“打开APP”按钮和微信 JS-SDK，也避免只打开银行 App首页。
async function netBankDeepLink(bankUrl) {
  /* 源码展示版：银行深链交换实现已删除。 */
  return '';
}
async function netPayBankDirect(order, mac) {
  /* 源码展示版：银行直连支付实现已删除。 */
  throw new Error('源码展示版已删除银行直连支付');
}
async function netOpenPreview(order, mac) {
  const url = netPreviewUrl(order, mac);
  if (!url) { toast('订单号异常，请重新生成订单'); return; }
  const amt = (S.net.flow && S.net.flow.amount) || S.net.pendingAmount || 0;
  S.net.flow = null;
  S.net.pendingAmount = 0;
  // 订单已经生成：先挂上支付结果监听，用户从银行 App回来后自动查询并写正式记录。
  netArmPendingPay(order, amt);
  // 直接拉起示例银行银行 App。失败才退回校方确认页，避免停在微信中间页。
  try {
    const direct = await netPayBankDirect(order, mac);
    if (direct) { toast('已打开示例银行银行 App，请在银行 App内完成支付'); return; }
  } catch (e) {}
  try {
    await openInApp(url, '确认支付', false);
  } catch (e) {
    toast(e.message || '无法打开校方收银台');
  }
}
function openPayDaily(kind) {
  S.payMode = 'netsf';
  S.net.pending = kind;
  syncPayModeButtons();
  openPage('pay');
  if (S.net.data) { renderNet(); runNetPending(); }
  else onNetOpen();
}
function runNetPending() {
  const k = S.net.pending;
  if (!k || !S.net.data) return;
  S.net.pending = null;
  setTimeout(function () {
    if (k === 'elec') netStartElec();
    else if (k === 'air') netStartAir();
    else if (k === 'tap') netStartRecharge('fn');
    else if (k === 'water') netStartRecharge('xl');
    else if (k === 'hot16') netStartRecharge('qz');
    else if (k === 'drink') netStartRecharge('zhys');
  }, 60);
}

const JCC_READ_KEY = 'hy_jcc_read_v1';
const JCC_LIST_CACHE_KEY = 'hy_jcc_list_v1';
const JCC_DETAIL_CACHE_KEY = 'hy_jcc_detail_v1';
function jccSrvBase() {
  try { return String(serverBase() || '').replace(/\/+$/, ''); } catch (e) { return ''; }
}
function jccSrvUrl(path) {
  const b = jccSrvBase();
  return b ? b + path : '';
}
function jccAssetUrl(u) {
  const s = String(u || '');
  if (!s) return '';
  if (/^https?:/i.test(s)) return s;
  const b = jccSrvBase();
  return b ? b + (s.charAt(0) === '/' ? s : '/' + s) : s;
}
function jccReadList() {
  try {
    const a = JSON.parse(HY.store.getItem(JCC_READ_KEY) || '[]');
    return Array.isArray(a) ? a : [];
  } catch (e) { return []; }
}
function jccListCacheLoad() {
  try {
    const d = JSON.parse(HY.store.getItem(JCC_LIST_CACHE_KEY) || '{}');
    if (!d || !Array.isArray(d.items)) return { items: [], at: 0 };
    if (Date.now() - Number(d.at || 0) > 24 * 3600 * 1000) return { items: [], at: 0 };
    return { items: d.items.slice(0, 20), at: Number(d.at || 0) };
  } catch (e) { return { items: [], at: 0 }; }
}
function jccListCacheSave(items) {
  try {
    HY.store.setItem(JCC_LIST_CACHE_KEY, JSON.stringify({
      at: Date.now(), items: (items || []).slice(0, 20)
    }));
  } catch (e) {}
}
function jccDetailCacheLoad(url) {
  if (!url) return null;
  try {
    const d = JSON.parse(HY.store.getItem(JCC_DETAIL_CACHE_KEY) || '{}');
    const hit = d && d[url];
    if (!hit || Date.now() - Number(hit.at || 0) > 7 * 24 * 3600 * 1000) return null;
    return hit;
  } catch (e) { return null; }
}
function jccDetailCacheSave(url, data) {
  if (!url || !data) return;
  try {
    const d = JSON.parse(HY.store.getItem(JCC_DETAIL_CACHE_KEY) || '{}');
    d[url] = {
      at: Date.now(), title: data.title || '', date: data.date || '',
      text: String(data.text || '').slice(0, 30000),
      images: (data.images || []).slice(0, 40),
      pdf: data.pdf || '', pdfSource: data.pdfSource || '', source: data.source || url
    };
    const keys = Object.keys(d).sort(function (a, b) {
      return Number(d[b].at || 0) - Number(d[a].at || 0);
    });
    keys.slice(20).forEach(function (k) { delete d[k]; });
    HY.store.setItem(JCC_DETAIL_CACHE_KEY, JSON.stringify(d));
  } catch (e) {}
}
function jccProxyOk(p) {
  const s = String(p || '');
  return s.indexOf('/REDACTED_API_PATH') >= 0;
}
function jccImageSrc(x) {
  if (!x) return '';
  if (typeof x === 'string') return jccAssetUrl(x);
  if (x.proxy) return jccProxyOk(x.proxy) ? jccAssetUrl(x.proxy) : '';
  const src = String(x.src || '');
  return /^https?:/i.test(src) ? src : '';
}
/* WebView 有时不触发 <img> 的 load，或直连服务器图片被证书/缓存拦住。
 * 这里用原生 http(..., true) 取回二进制，转成 data: 图片再显示；
 * 仍失败才退回校方原图地址，最后才标记失败，避免一直停在透明占位。 */
function jccImgMark(img, ok) {
  if (!img) return;
  img.classList.toggle('ok', !!ok);
  img.classList.toggle('err', !ok);
  if (img.parentNode) {
    img.parentNode.classList.add('ok');
    img.parentNode.classList.toggle('bad', !ok);
  }
}
function jccImgFinalFail(img) {
  if (!img) return;
  img._jccFbDone = 1;
  jccImgMark(img, false);
  img.alt = '图片加载失败';
}
function jccImgFallback(img) {
  if (!img || img._jccFbDone) return;
  const raw = String(img.getAttribute('data-raw') || '');
  const proxy = String(img.getAttribute('data-src') || img.getAttribute('src') || '');
  if (!img._jccFb) {
    img._jccFb = 1;
    const url = /^https?:/i.test(proxy) ? proxy : jccAssetUrl(proxy);
    if (url && typeof http === 'function') {
      http('GET', url, { 'Accept': 'image/*' }, '', true, 20000).then(function (r) {
        if (!r || !r.b64 || !(Number(r.status) >= 200 && Number(r.status) < 300)) {
          throw new Error('image fetch failed');
        }
        const type = String(r.type || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
        img.onerror = null;
        img.onload = function () { jccImgMark(img, true); img._jccFbDone = 1; };
        img.src = 'data:' + type + ';base64,' + r.b64;
        jccImgMark(img, true);
        img._jccFbDone = 1;
      }).catch(function () {
        if (raw && img.src !== raw) {
          img.onerror = function () { jccImgFinalFail(img); };
          img.src = raw;
          setTimeout(function () {
            if (!(img.complete && img.naturalWidth > 0)) jccImgFinalFail(img);
          }, 3500);
        } else {
          jccImgFinalFail(img);
        }
      });
      return;
    }
  }
  jccImgFinalFail(img);
}
// 兼容旧缓存里没清掉的 VSB PDF 脚本，避免把 JS 当正文显示。
function jccCleanText(t) {
  return String(t || '')
    .replace(/var\s+vsb_pdf_image_data\s*=\s*\[[\s\S]*?\]\s*;?/gi, ' ')
    .replace(/showVsbpdfIframe\([\s\S]*?\)\s*;?/gi, ' ')
    .split(/\r?\n/)
    .map(function (s) { return s.replace(/\s+/g, ' ').trim(); })
    .filter(Boolean).join('\n');
}
function jccBindImgs(box) {
  if (!box) return;
  const mark = function (img) {
    if (!img) return;
    img._jccFbDone = 1;
    jccImgMark(img, true);
  };
  const fail = function (img) {
    if (!img || img._jccFbDone) return;
    jccImgFallback(img);
  };
  box.querySelectorAll('.jcc-doc-img').forEach(function (img) {
    if (img.complete) {
      if (img.naturalWidth > 0) mark(img); else fail(img);
      return;
    }
    img.addEventListener('load', function () { mark(img); }, { once: true });
    img.addEventListener('error', function () { fail(img); }, { once: true });
    // 部分 WebView 从缓存恢复图片时不会再触发 load；超时后改走原生取图。
    setTimeout(function () {
      if (img.complete && img.naturalWidth > 0) mark(img);
      else if (!img.complete || !img.naturalWidth) fail(img);
    }, 2200);
  });
}
function jccSyncHtml(text) {
  return '<div class="sf-loading jcc-sync"><i aria-hidden="true"></i><span>' +
    esc(text || '正在从服务器读取…') + '</span></div>';
}
function jccIsNew(url) {
  return !!url && jccReadList().indexOf(url) < 0;
}
function jccMarkRead(url) {
  if (!url) return;
  const a = jccReadList().filter(function (x) { return x !== url; });
  a.unshift(url);
  try { HY.store.setItem(JCC_READ_KEY, JSON.stringify(a.slice(0, 200))); } catch (e) {}
}
function openJccNotice(idx, el) {
  const x = (S.jcc && S.jcc.items || [])[idx];
  if (!x || !x.url) return;
  jccMarkRead(x.url);
  S.jcc.view = { title: x.title, date: x.date, url: x.url, text: '', images: [],
    pdf: '', loading: true, err: '' };
  const cached = jccDetailCacheLoad(x.url);
  if (cached) {
    S.jcc.view.title = cached.title || x.title;
    S.jcc.view.date = cached.date || x.date;
    S.jcc.view.text = cached.text || '';
    S.jcc.view.images = (cached.images || []).filter(function (x) {
      return x && jccProxyOk(x.proxy);
    });
    S.jcc.view.pdf = jccProxyOk(cached.pdf) ? cached.pdf : '';
    S.jcc.view.pdfSource = cached.pdfSource || '';
    S.jcc.view.fromCache = true;
    /* 旧缓存里的 ?u= 超长地址在手机上会被截断，打开时不直接显示，
     * 先强制向服务器要一次短 token 版本。 */
    S.jcc.view.needRefresh = (cached.images || []).some(function (x) {
      return x && x.proxy && !jccProxyOk(x.proxy);
    }) || !!(cached.pdf && !jccProxyOk(cached.pdf));
  }
  S.jcc.seq = (S.jcc.seq || 0) + 1;
  if (el) sharedPageOpen(el, 'jcc-detail', '#page-jcc-detail .sub-head');
  else openPage('jcc-detail');
  loadJccDetail();
}
function parseJccDetail(rawBody, baseUrl) {
  const raw = String(rawBody || '').replace(/​/g, '');
  const d = xgDoc(raw);
  const node = d.querySelector('.v_news_content') || d.querySelector('.content') ||
    d.querySelector('#content') || d.querySelector('.article') || d.querySelector('.news_content') ||
    d.querySelector('article') || d.body;
  let text = String(node ? node.textContent : '').replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  // 计财处很多通知不是正文，而是 VSB 的 PDF 查看器：
  // var vsb_pdf_image_data = ["/__local/...jpg", ...]; showVsbpdfIframe("...pdf",...)
  // 以前把这段 JS 当正文显示。这里提取图片和 PDF，按“可读内容”渲染。
  const arrM = /vsb_pdf_image_data\s*=\s*(\[[\s\S]*?\])\s*;/.exec(raw);
  let imgs = [];
  if (arrM) {
    try { imgs = JSON.parse(arrM[1]); }
    catch (e) { imgs = (arrM[1].match(/["']([^"']+\.(?:jpe?g|png|gif|webp))["']/gi) || [])
      .map(function (x) { return x.slice(1, -1); }); }
  }
  const abs = function (u) {
    u = String(u || '').trim();
    if (!u) return '';
    try { return new URL(u, baseUrl).href; } catch (e) { return u; }
  };
  const images = (imgs || []).map(abs).filter(Boolean).slice(0, 40);
  const pdfM = /showVsbpdfIframe\(\s*["']([^"']+\.pdf)["']/i.exec(raw);
  const pdf = pdfM ? abs(pdfM[1]) : '';
  text = text.replace(/var\s+vsb_pdf_image_data\s*=\s*\[[\s\S]*?\]\s*;?/i, ' ')
    .replace(/showVsbpdfIframe\([\s\S]*?\)\s*;?/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  return { text: text, images: images, pdf: pdf };
}
async function loadJccDetail(force) {
  const v = S.jcc && S.jcc.view;
  if (!v) return;
  const seq = Number(S.jcc.seq || 0);
  if (force) {
    v.loading = true;
    v.err = '';
    v.needRefresh = true;
    try { renderJccDetail(); } catch (e) {}
  } else {
    try { renderJccDetail(); } catch (e) {}
  }
  let serverOk = false;
  try {
    const forceQs = (force || v.needRefresh) ? '&force=1' : '';
    const srv = jccSrvUrl('/REDACTED_API_PATH' + encodeURIComponent(v.url) + forceQs);
    if (!srv) throw new Error('服务器地址未配置');
    const r = await http('GET', srv, { 'User-Agent': NET_UA }, '', false, 20000);
    const j = JSON.parse(String(r.body || '{}'));
    if (!j.ok) throw new Error(j.msg || '服务器读取失败');
    if (seq !== Number(S.jcc.seq || 0)) return;
    v.title = j.title || v.title;
    v.date = j.date || v.date;
    v.text = jccCleanText(j.text || '');
    v.images = j.images || [];
    v.pdf = j.pdf || '';
    v.pdfSource = j.pdfSource || '';
    v.source = j.source || v.url;
    v.err = '';
    v.fromCache = !!j.cached;
    v.needRefresh = false;
    v.serverCachedAt = j.cachedAt || 0;
    jccDetailCacheSave(v.url, v);
    serverOk = true;
  } catch (e) {
    v.err = e.message || '读取失败';
  }
  if (!serverOk) {
    // 服务端暂时不可用时退回校方原页；正文仍会被本机缓存。
    try {
      const r = await http('GET', v.url, { 'User-Agent': NET_UA }, '', false, 20000);
      if (seq !== Number(S.jcc.seq || 0)) return;
      const parsed = parseJccDetail(String(r.body || ''), r.url || v.url);
      if (!parsed.images.length && !parsed.pdf && parsed.text.length < 20) {
        throw new Error('校方页面没有可读正文');
      }
      v.text = parsed.text;
      v.images = parsed.images;
      v.pdf = parsed.pdf;
      v.pdfSource = parsed.pdf;
      v.err = '';
      v.fromCache = false;
      jccDetailCacheSave(v.url, v);
    } catch (e2) {
      if (!v.text && !(v.images || []).length && !v.pdf) {
        v.err = v.err || e2.message || '读取失败';
      }
    }
  }
  if (seq !== Number(S.jcc.seq || 0)) return;
  v.loading = false;
  renderJccDetail();
}
function jccDetailSkeleton() {
  let s = '<div class="jcc-skel">';
  for (let i = 0; i < 3; i++) s += '<span class="jcc-skel-line w' + (90 - i * 15) + '"></span>';
  s += '<span class="jcc-skel-box"></span><span class="jcc-skel-box"></span>';
  s += '<span class="jcc-skel-line w70"></span><span class="jcc-skel-line w45"></span></div>';
  return s;
}
function jccRefreshDetail() {
  try { loadJccDetail(true); } catch (e) {
    toast('重新读取失败：' + (e && e.message || e));
  }
}
function jccOpenPdf() {
  const v = S.jcc && S.jcc.view;
  const u = v && jccAssetUrl(v.pdf);
  if (!u) { toast('PDF 还没有加载完成'); return; }
  try {
    openExternal(u).catch(function (e) {
      toast('无法打开 PDF：' + (e && e.message || e));
    });
  } catch (e) {
    toast('无法打开 PDF：' + (e && e.message || e));
  }
}
function renderJccDetail() {
  const box = $('jccDetailBox');
  const v = S.jcc && S.jcc.view;
  if (!box) return;
  if (!v) { box.innerHTML = '<div class="card"><div class="empty">通知不存在</div></div>'; return; }
  const at = $('jccDetailAt');
  if (at) at.textContent = v.date || '通知详情';
  const ps = jccCleanText(v.text).split(/\n+/).map(function (s) { return s.trim(); })
    .filter(Boolean).slice(0, 240);
  const allImgs = v.images || [];
  const imgs = allImgs.filter(function (x) { return !!jccImageSrc(x); });
  if (v.loading && !ps.length && !imgs.length && !v.pdf) {
    box.innerHTML = '<div class="card notice-detail"><div class="notice-detail-head"><h3>' +
      esc(v.title || '计财处通知') + '</h3><small>' + esc(v.date || '') + '</small></div>' +
      jccSyncHtml('正在从服务器读取通知…') + jccDetailSkeleton() + '</div>';
    return;
  }
  let h = '<div class="card notice-detail"><div class="notice-detail-head"><h3>' +
    esc(v.title || '计财处通知') + '</h3><small>' + esc(v.date || '') + '</small></div>';
  if (v.loading) h += jccSyncHtml(v.fromCache ? '已显示缓存，正在从服务器更新…' : '正在从服务器读取通知…');
  if (imgs.length) {
    h += '<div class="jcc-doc-imgs">' + imgs.map(function (x, i) {
      const s = jccImageSrc(x).replace(/'/g, '%27');
      const raw = /^https?:/i.test(String(x.src || '')) ? jccAssetUrl(x.src) : '';
      return '<div class="jcc-doc-page"><span class="jcc-page-tag">第 ' + (i + 1) + ' 页</span>' +
        '<img class="jcc-doc-img" src="' + esc(s) + '" data-src="' + esc(s) + '"' +
        (raw ? ' data-raw="' + esc(raw) + '"' : '') +
        ' alt="通知正文第 ' + (i + 1) + ' 页" onload="this.classList.add(\'ok\');this.parentNode.classList.add(\'ok\')"' +
        ' onerror="jccImgFallback(this)" onclick="openUsageViewer(this.src' +
        (raw ? ',\'' + esc(raw).replace(/'/g, '%27') + '\'' : '') + ')"></div>';
    }).join('') + '</div>';
  }
  if (ps.length) {
    h += '<div class="jcc-article-text">' + ps.map(function (p) {
      return '<p>' + esc(p) + '</p>';
    }).join('') + '</div>';
  } else if (!imgs.length && !v.pdf && !v.loading) {
    h += '<div class="empty">' + esc(v.err || '没有可读正文') +
      '<div class="empty-actions"><button class="btn" onclick="openInApp(\'' +
      esc(v.url).replace(/'/g, '%27') + '\',\'计财处通知\',false)">在应用内打开原文</button></div></div>';
  }
  if (imgs.length) {
    h += '<p class="tip sm jcc-note">正文已按校方 PDF 页面图片显示；图片经我们的服务器缓存后加载。</p>';
  } else if (allImgs.length && !v.loading) {
    h += '<div class="tip sm jcc-note">旧缓存里的图片地址已失效，正在等待服务器重新生成短地址。' +
      '<button class="link" onclick="jccRefreshDetail()">重新读取</button></div>';
  }
  h += '<div class="row" style="margin-top:12px"><button class="btn" onclick="navBack()">返回</button>' +
    (v.pdf ? '<button class="btn pri" onclick="jccOpenPdf()">下载 PDF 原文</button>' : '') +
    '<button class="btn" onclick="openInApp(\'' + esc(v.url).replace(/'/g, '%27') +
    '\',\'计财处通知\',false)">查看原文</button></div></div>';
  box.innerHTML = h;
  jccBindImgs(box);
}
function jccNoticesHtml() {
  const j = S.jcc || { items: [], at: 0, loading: false, err: '' };
  let h = '<div class="card"><div class="card-head"><h3>计划财务处通知</h3>' +
    '<button class="link" onclick="loadJccNotices(true)">刷新</button></div>';
  if (j.loading && !(j.items || []).length) {
    h += jccSyncHtml('正在从服务器读取通知列表…') + skHtml('mail');
  } else if ((j.items || []).length) {
    if (j.loading) h += jccSyncHtml('正在从服务器更新通知列表…');
    h += '<div class="rows">' + j.items.slice(0, 3).map(function (x, i) {
      return '<div class="row-item" onclick="openJccNotice(' + i + ',this)">' +
        '<span class="ri"><svg aria-hidden="true"><use href="#i-bell"></use></svg></span>' +
        '<div><b>' + esc(x.title) + '</b><small>' + esc(x.date || '') + '</small></div>' +
        (jccIsNew(x.url) ? '<span class="cap new">新</span>' : '') + '<i>›</i></div>';
    }).join('') + '</div>';
  } else {
    h += '<div class="empty">' + esc(j.err || '暂无通知') +
      '<div class="empty-actions"><button class="btn" onclick="loadJccNotices(true)">重新读取</button></div></div>';
  }
  h += '</div>';
  if (!j.at && !j.loading) setTimeout(function () { loadJccNotices(false); }, 30);
  return h;
}
async function loadJccNotices(force) {
  const j = S.jcc = S.jcc || { items: [], at: 0, loading: false, err: '' };
  if (j.loading) return;
  if (!force && j.at && Date.now() - j.at < 5 * 60000) return;
  if (!(j.items || []).length) {
    const cached = jccListCacheLoad();
    if (cached.items.length) {
      j.items = cached.items;
      j.at = cached.at;
      if (S.net && S.net.data) { try { renderNet(); } catch (e) {} }
    }
  }
  j.loading = true;
  if (S.net && S.net.data) { try { renderNet(); } catch (e) {} }
  let ok = false;
  try {
    const srv = jccSrvUrl('/REDACTED_API_PATH' + (force ? '?force=1' : ''));
    if (!srv) throw new Error('服务器地址未配置');
    const r = await http('GET', srv, { 'User-Agent': NET_UA }, '', false, 20000);
    const d = JSON.parse(String(r.body || '{}'));
    if (!d.ok || !Array.isArray(d.items) || !d.items.length) {
      throw new Error(d.msg || '服务器没有返回通知列表');
    }
    j.items = d.items.filter(function (x) { return x && x.url && x.title; }).slice(0, 20);
    if (!j.items.length) throw new Error('通知列表为空');
    j.at = Date.now();
    j.err = '';
    j.serverCached = !!d.cached;
    jccListCacheSave(j.items);
    ok = true;
  } catch (e) {
    j.err = e.message || '读取失败';
  }
  if (!ok) {
    // 服务端暂不可用时退回校方原页；列表仍会写入本机缓存。
    try {
      const r = await http('GET', 'https://notice.campus.invalid/tzgg.htm?_=' + Date.now(),
        { 'User-Agent': NET_UA }, '', false, 20000);
      const d = xgDoc(r.body || '');
      const items = [];
      d.querySelectorAll('li.bbottom').forEach(function (li) {
        const a = li.querySelector('a[href]');
        if (!a) return;
        let u = a.getAttribute('href') || '';
        if (!/^https?:/i.test(u)) u = 'https://notice.campus.invalid/' + u.replace(/^\/+/, '');
        const title = (a.getAttribute('title') || a.textContent || '').replace(/\s+/g, ' ').trim();
        const dateEl = li.querySelector('.date');
        if (title) items.push({ title: title, url: u,
          date: (dateEl ? dateEl.textContent : '').replace(/[\[\]]/g, '').trim() });
      });
      if (!items.length) throw new Error('页面中没有可读取的通知');
      j.items = items;
      j.at = Date.now();
      j.err = '';
      jccListCacheSave(items);
    } catch (e2) {
      j.err = j.err || e2.message || '读取失败';
      // 失败也记录时间，避免 renderNet 反复自动重试造成请求风暴。
      if (!j.items.length) j.at = Date.now();
    }
  }
  j.loading = false;
  if (S.net && S.net.data) { try { renderNet(); } catch (e2) {} }
}

function renderNet() {
  const d = S.net.data;
  if (!d) return;
  const u = d.user || {};
  const orders = d.orders || [];
  netCatSync(orders);
  let h = '<div class="net-id-strip"><div class="nid-main">' +
    '<span class="k">缴费账户</span>' +
    '<b class="secret">' + esc(u.name || '同学') + '</b>' +
    '<small class="secret">' + esc([maskAccount(u.sid), u.clazz].filter(Boolean).join(' · ')) +
    '</small></div><button class="net-refresh" onclick="netRefresh()">刷新</button></div>';
  h += '<div class="card daily-pay"><div class="card-head"><h3>校内缴费</h3></div>' +
    '<div class="net-cat-grid">' + payCatGridHtml() + '</div></div>';
  // 团费、校园卡充值并进上面的“校内缴费”网格；它们由示例银行银行 App项目提供，
  // 点开会先尝试直接交给银行 App，失败再显示官方缴费二维码。
  h += jccNoticesHtml();
  // 5.0.8 起不再展示校方 GetOtherItems 的“其他缴费”卡片：
  // 实测这些项目统一走微信 snsapi_base 授权，应用内无法完成，入口只会增加误触。
  // 缴费页只保留能真正走通的分类。解析逻辑保留在 netOpenOther 里，未接入入口。
  $('payBox').innerHTML = h;
  renderStats();
}
async function netStartBankItem(kind) {
  /* 源码展示版：银行缴费码/拉起实现已删除。 */
  throw new Error('源码展示版已删除银行缴费码/拉起');
}

async function bankQrOpenApp(explicitKind) {
  /* 源码展示版：银行缴费码/拉起实现已删除。 */
  throw new Error('源码展示版已删除银行缴费码/拉起');
}

function bankCopyQrUrl(explicitKind) {
  const kind = (explicitKind === 'card' || explicitKind === 'dues') ? explicitKind :
    ((S.payStep && S.payStep.kind) || (S.net && S.net.bankKind) || 'dues');
  copyText(bankLifeUrl(kind), '缴费链接已复制');
}
async function bankSaveQr(silent, explicitKind) {
  /* 源码展示版：银行缴费码/拉起实现已删除。 */
  throw new Error('源码展示版已删除银行缴费码/拉起');
}

async function netBankLifeOpen(app) {
  const url = 'https://enjoy.bank.invalid/REDACTED/';
  if (app && HAS_BRIDGE) {
    try {
      const r = await nativeCall('openBank', '', '', url);
      if (r && r.ok) { toast('已打开示例银行银行 App'); return; }
    } catch (e) {}
  }
  try { await openInApp(url, '示例银行生活缴费', false); }
  catch (e) { toast(e.message || '无法打开示例银行缴费中心'); }
}
async function netOpenOther(url, name, wx, ext) {
  if (!url) return;
  // 先尝试把校方 OtherItems 页面解析成原生表单；能解析就不外跳。
  try {
    loading(true, '正在读取“' + (name || '缴费项目') + '”…');
    const headers = { 'User-Agent': NET_UA, 'Referer': NET_BASE + '/REDACTED_API_PATH' };
    let r = await http('GET', url, headers, '', false);
    if ((r.url || '').indexOf('/REDACTED') >= 0) throw new Error('校方缴费会话已过期，请先重新进入缴费');
    // 校方 OtherItems 在服务端强制走微信 snsapi_base。过去这里塞过伪造的
    // code/state，靠校方不校验它的漏洞把表单骗出来——那是在绕过校方的
    // 授权控制，也拿不到真实 openid，已删除。
    // 现在只做两件事：能按正常会话读出表单就原生填写；读不出就如实说明。
    if ((r.url || '').indexOf('open.wechat.invalid/connect/oauth2/authorize') >= 0 ||
        /请在微信客户端打开|snsapi_base/i.test(r.body || '')) {
      S.net.other = { url: url, name: name || '校方缴费', oauth: true, msg: '' };
      renderNetOtherForm();
      return;
    }
    const doc = xgDoc(r.body || '');
    let form = null;
    doc.querySelectorAll('form').forEach(function (f) {
      if (!form && f.querySelector('input,select,textarea')) form = f;
    });
    if (form) {
      const otherItems = /SubmitOrder_OtherItems/i.test(form.innerHTML + (r.body || ''));
      const action = otherItems
        ? NET_BASE + '/REDACTED_API_PATH'
        : new URL(form.getAttribute('action') || r.url, r.url).href;
      const method = otherItems ? 'POST' : String(form.getAttribute('method') || 'GET').toUpperCase();
      const fields = [];
      form.querySelectorAll('input,select,textarea').forEach(function (el) {
        const type = String(el.getAttribute('type') || el.tagName).toLowerCase();
        if (type === 'submit' || type === 'button' || type === 'image' || type === 'file') return;
        // 校方把“数量”等字段放在 display:none 的 li 里，不能当成可见输入框。
        if (el.closest('li[style*="display:none"],li[style*="display: none"],div[style*="display:none"],div[style*="display: none"]')) return;
        const nm = el.getAttribute('name');
        if (!nm) return;
        let val = el.getAttribute('value') || '';
        if (el.tagName.toLowerCase() === 'select') {
          const op = el.querySelector('option[selected]') || el.querySelector('option');
          val = op ? (op.getAttribute('value') || op.textContent || '') : '';
        }
        if (el.tagName.toLowerCase() === 'textarea') val = el.textContent || '';
        const box = el.closest('.item-inner');
        const title = box ? box.querySelector('.item-title') : null;
        let label = el.getAttribute('data-vname') ||
          (title ? title.textContent : '') || el.getAttribute('placeholder') || nm;
        label = String(label).replace(/\s+/g, ' ').replace(/\*/g, '').trim();
        if (nm === 'jf_jkr' && !val) val = payName() || '';
        if (nm === 'jf_jkr_telcode' && !val) val = S.profile.phone || '';
        fields.push({ name: nm, label: label,
          type: type === 'hidden' ? 'hidden' : (type === 'tel' ? 'tel' : 'text'),
          required: el.classList.contains('required') || el.hasAttribute('required') ||
            el.getAttribute('aria-required') === 'true',
          value: val, hidden: type === 'hidden' });
      });
      if (fields.filter(function (x) { return !x.hidden; }).length) {
        S.net.other = { url: url, name: name || '校方缴费', action: action, method: method,
          fields: fields, msg: '', otherItems: otherItems, displayUrl: r.url };
        renderNetOtherForm();
        return;
      }
    }
    // 没有可解析表单：仍然在应用内打开，但不能谎称已经原生接入。
    await openInApp(url, name || '校方缴费', false);
    toast('该项目是校方动态页面，已在应用内打开');
  } catch (e) {
    toast(e.message || '读取缴费项目失败');
  } finally { loading(false); }
}
async function openOtherInWeChat() {
  const o = S.net.other;
  if (!o || !o.url) return;
  if (!HAS_BRIDGE) { toast('请在应用内使用微信授权入口'); return; }
  try {
    const r = await nativeCall('openWeChatUrl', o.url);
    if (r && r.ok) {
      toast(r.wechat ? '已交给微信打开，请完成校方授权' : '未安装微信，已用浏览器打开');
    } else {
      toast((r && r.msg) || '打开失败');
    }
  } catch (e) { toast(e.message || '打开失败'); }
}
function renderNetOtherForm() {
  const o = S.net.other;
  if (!o) return;
  if (o.oauth) {
    $('payBox').innerHTML = '<div class="card"><div class="card-head"><button class="link" ' +
      'onclick="S.net.other=null;renderNet()">‹ 返回</button><h3>' + esc(o.name) +
      '</h3><span class="cap">校方微信入口</span></div>' +
      '<div class="tip sm">校方把这一项绑定到微信 openid：进入时必须由你本人在微信里完成 ' +
      'snsapi_base 授权，校方才渲染缴费表单。应用不伪造 code/openid，也不把“打开过页面”说成“已接入”。</div>' +
      '<div class="pay-step-note">这不是本应用能替校方决定的事：其余可解析的项目仍在本系统内直接填写；' +
      '这一项只能完成微信授权后在校方页面缴费，缴完回到本应用即可刷新记录。</div>' +
      '<div class="row"><button class="btn pri" onclick="openOtherInWeChat()">在微信中打开并授权</button>' +
      '<button class="btn" onclick="S.net.other=null;renderNet()">返回缴费中心</button></div></div>';
    return;
  }
  let h = '<div class="card"><div class="card-head"><button class="link" onclick="S.net.other=null;renderNet()">‹ 返回</button>' +
    '<h3>' + esc(o.name) + '</h3><span class="cap">校方表单</span></div>' +
    '<p class="tip sm">' + (o.otherItems
      ? '表单来自校方缴费平台。提交后生成校方订单，下一步直接走示例银行银行 App，不再跳微信。'
      : '已从校方页面解析出字段，直接在本系统提交，不再跳到外部浏览器。') + '</p>';
  const main = [], invoice = [];
  o.fields.forEach(function (f, i) {
    if (f.hidden) return;
    const block = '<div class="field"><label>' + esc(netFieldLabel(f)) +
      (f.required ? '<span class="net-req">必填</span>' : '') + '</label>' +
      netFieldInput(f, 'netOtherF' + i) + '</div>';
    if (/^fp_/.test(f.name || '')) invoice.push(block); else main.push(block);
  });
  h += main.join('');
  if (main.length) {
    h += '<div class="net-form-note">缴款人和手机号已按“本机资料”预填，可修改；提交前会再核对一次。</div>';
  }
  if (invoice.length) {
    h += '<details class="net-invoice"' + (S.net.invoiceOpen ? ' open' : '') + '>' +
      '<summary>发票信息（校方表单要求填写）</summary>' +
      '<p class="tip sm">校方把发票抬头/证件号也设为必填；不开票也需按学校要求填写。信息只随本次表单提交给校方。</p>' +
      invoice.join('') + '</details>';
  }
  if (o.msg) h += '<div class="tip" style="color:#b46a00">' + esc(o.msg) + '</div>';
  h += '<button class="btn pri block" onclick="netOtherSubmit()">提交到校方</button></div>';
  $('payBox').innerHTML = h;
}
async function netOtherSubmit() {
  const o = S.net.other;
  if (!o) return;
  const payMaint = netPayMaintBlocked();
  if (payMaint) {
    o.msg = '缴费系统正在维护' + (payMaint.endText ? '（预计 ' + payMaint.endText + ' 恢复）' : '') +
      '，已停止生成订单。维护期间支付可能无法入账。';
    renderNetOtherForm();
    toast('缴费维护中，已停止提交');
    return;
  }
  const pairs = [];
  const vals = {};
  o.fields.forEach(function (f, i) {
    if (f.hidden) { vals[f.name] = f.value; return; }
    const el = $('netOtherF' + i);
    vals[f.name] = (el && el.value) || '';
  });
  if (!vals.fp_swID && vals.jf_bz) vals.fp_swID = vals.jf_bz;
  if (!vals.fp_dwmc && vals.jf_jkr) vals.fp_dwmc = vals.jf_jkr;
  Object.keys(vals).forEach(function (k) {
    pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(vals[k]));
  });
  loading(true, '正在提交到校方…');
  try {
    const q = pairs.join('&');
    let r;
    if (o.method === 'POST') {
      r = await http('POST', o.action, { 'Content-Type': 'application/x-www-form-urlencoded',
        'X-Requested-With': 'XMLHttpRequest', 'Referer': o.displayUrl || o.url,
        'User-Agent': NET_UA }, q, false);
    } else {
      r = await http('GET', o.action + (o.action.indexOf('?') >= 0 ? '&' : '?') + q,
        { 'Referer': o.displayUrl || o.url, 'User-Agent': NET_UA }, '', false);
    }
    if (o.otherItems) {
      const j = netJson(r);
      if (!j || String(j.Code) !== '1' || !j.Msg) {
        throw new Error((j && (j.Msg || j.msg)) || '校方没有返回订单号');
      }
      const po = netParseOrder(j.Msg);
      if (!po.order) throw new Error('校方订单号格式异常');
      let amt = 0;
      o.fields.forEach(function (f, i) {
        if (f.name === 'jf_jfje') {
          const el = $('netOtherF' + i);
          amt = Number((el && el.value) || f.value) || 0;
        }
      });
      S.net.pendingAmount = amt;
      S.net.other = null;
      toast('校方订单已生成，正在打开示例银行银行 App…');
      loading(false);
      await netOpenPreview(po.order, po.mac);
      return;
    }
    const txt = (xgDoc(r.body || '').body ? xgDoc(r.body || '').body.textContent : (r.body || ''))
      .replace(/\s+/g, ' ').trim().slice(0, 300);
    o.msg = txt || '已提交，请刷新记录查看校方结果';
    renderNetOtherForm();
    toast('已提交到校方');
  } catch (e) {
    o.msg = e.message || '提交失败';
    renderNetOtherForm();
  } finally { loading(false); }
}

function renderNetOrderFallback(url) {
  const box = payStepBox();
  if (!box) return;
  const mm = /\/PreviewOrder\/([^/?#&]+)/.exec(url || '');
  const order = mm ? decodeURIComponent(mm[1]) : '';
  const idmac = netIdmacFor(order);
  const f = S.net.flow || {};
  setPayStepHeader('校方订单', '订单已生成，在本系统内查看', '结果', 2);
  box.innerHTML = '<div class="pay-step-card"><div class="nf-done">✓</div>' +
    '<h3 style="text-align:center">校方订单已生成</h3>' +
    '<div class="pf-row"><span>订单号</span><b>' + esc(order || '—') + '</b></div>' +
    (f.amount ? '<div class="pf-row"><span>本次充值</span><b>¥' + esc(money(f.amount)) + '</b></div>' : '') +
    '<div class="pay-step-note">校方确认页这次返回了“请求参数异常/无内容”，订单本身已经生成。' +
    '支付完成后会自动核对校方记录，也可以手动核对；应用不会伪造支付完成。</div>' +
    '<div class="pay-step-actions"><button class="btn pri" onclick="netQueryOrder(\'' +
    esc(order) + '\')">手动核对</button>' +
    '<button class="btn" onclick="netOpenRecord(\'' + esc(order) + '\',\'' + esc(idmac) + '\')">查看订单详情</button></div>' +
    '<div class="bf-actions"><button class="btn" onclick="netFlowExit()">返回缴费中心</button>' +
    '<button class="btn" onclick="netRefresh()">刷新记录</button></div>' +
    (idmac ? '' : '<div class="row"><button class="btn" onclick="openExternal(\'' + esc(url) +
      '\')">校方详情仍打不开时，打开原页</button></div>') +
    '<div id="netOrderMsg" class="pay-step-note"></div></div>';
}
/* ---------------- 支付结果 → 正式缴费记录 ----------------
 * QueryResultBank 实测返回：
 *   code=200 已支付；code=0 msg=未支付；code=500 查询失败。
 * 支付成功后重新拉 MyOrderList，把校方订单号/金额/状态/时间/idmac
 * 写进 S.net.data.orders，并在缴费页显示“正式缴费记录”。
 */
function netArmPendingPay(order, amount) {
  if (!order) return;
  const old = S.net.pendingPay;
  if (old && String(old.order) === String(order)) {
    old.amount = Number(amount) || old.amount || 0;
    if (!old.timer && !old.checking) netSchedulePendingPay(600);
    return;
  }
  if (old) clearTimeout(old.timer);
  S.net.pendingPay = { order: String(order), amount: Number(amount) || 0,
    at: Date.now(), tries: 0, timer: null, checking: false };
  netSchedulePendingPay(600);
}
function netSleep(ms) {
  return new Promise(function (r) { setTimeout(r, Math.max(0, Number(ms) || 0)); });
}
function netPayMetaFor(order) {
  const m = S.net.lastPayMeta;
  return (m && String(m.order) === String(order)) ? m : null;
}
/* 订单列表只读一次 MyOrderList，不再先读首页分类页；支付回查只需要这笔订单。 */
function netParseOrderRows(html) {
  const orders = [];
  try {
    const text = (xgDoc(html || '').body.textContent || '').replace(/\s+/g, ' ');
    const re = /订单：\s*(HHXY\d+)\s*(已支付|未支付)\s*金额：\s*¥\s*([\d.]+)\s*时间：\s*([\d\-: ]+)/g;
    let m;
    while ((m = re.exec(text))) {
      orders.push({ id: m[1], status: m[2], amount: parseFloat(m[3]), time: m[4].trim() });
    }
    const re2 = /收费单号：\s*(\d+)\s*金额：\s*¥\s*([\d,]+\.\d+)\s*时间：\s*([\d\-: ]+)/g;
    while ((m = re2.exec(text))) {
      orders.push({ id: m[1], status: '收费单',
        amount: parseFloat(m[2].replace(/,/g, '')), time: m[3].trim() });
    }
    const idmac = {};
    const lre = /MyOrderDetails\/([A-Za-z0-9_-]+)\?idmac=([0-9A-Fa-f]+)/g;
    while ((m = lre.exec(html || ''))) idmac[m[1]] = m[2];
    orders.forEach(function (x) { x.idmac = idmac[x.id] || ''; });
  } catch (e) {}
  return orders;
}
async function netFetchOrderListFast() {
  try {
    const r = await http('GET', NET_BASE + '/REDACTED_API_PATH', {
      'User-Agent': NET_UA,
      'Referer': NET_BASE + '/REDACTED_API_PATH',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache'
    }, '', false, 8000);
    if (!r || netNeedsLogin(r) || netWechatRedirect(r)) {
      return { ok: false, needLogin: true, rows: [] };
    }
    const rows = netParseOrderRows(r.body || '');
    if (S.net.data) S.net.data.orders = rows.slice(0, 50);
    return { ok: true, needLogin: false, rows: rows };
  } catch (e) {
    return { ok: false, needLogin: false, error: e, rows: [] };
  }
}
/* 只更新目标订单的校方状态；只有缺分类时才读这一笔的详情。
 * 旧逻辑强制同步全部历史详情，订单多时会拖到几十秒。 */
async function netSyncOfficialRow(order, row) {
  const store = netOfficialStore();
  const old = store.rows[order] || {};
  const hit = {
    id: String(order),
    status: (row && row.status) || old.status || '',
    amount: row && null != row.amount && '' !== row.amount ? row.amount : old.amount,
    time: (row && row.time) || old.time || '',
    idmac: (row && row.idmac) || old.idmac || '',
    catKey: old.catKey || netLocalCatFor(order) || '',
    itemName: old.itemName || '',
    items: old.items || [],
    paid: /已支付/.test(String((row && row.status) || '')) || !!old.paid
  };
  if (!hit.catKey && hit.idmac) {
    try {
      const d = await netOfficialDetail(order, hit.idmac);
      if (d) {
        hit.catKey = d.catKey || hit.catKey;
        hit.itemName = d.itemName || hit.itemName;
        hit.items = (d.detail && d.detail.items) || hit.items;
        hit.paid = hit.paid || !!(d.detail && d.detail.paid);
      }
    } catch (e) {}
  }
  store.rows[order] = hit;
  store.updatedAt = Date.now();
  netOfficialSaveStore(store);
  return hit;
}
/* 支付网关说已扣款不等于校方已经入账。
 * 只查这笔订单的校方状态，不再全量同步历史。 */
async function netOfficialRowFor(order, tries) {
  const n = Math.max(1, Number(tries) || 1);
  let hit = null;
  for (let i = 0; i < n; i++) {
    const f = await netFetchOrderListFast();
    if (f.needLogin) return null;
    const row = (f.rows || []).filter(function (x) {
      return String(x.id) === String(order);
    })[0] || null;
    if (row) {
      hit = await netSyncOfficialRow(order, row);
      if (hit && (hit.paid || /已支付/.test(String(hit.status || '')))) return hit;
    }
    if (i + 1 < n) await netSleep(800);
  }
  return hit;
}
/* 支付结果接口只作为并行信号；成功与否仍以校方记录为准。 */
async function netQueryPayResult(order) {
  try {
    const r = await http('POST', NET_BASE + '/REDACTED_API_PATH',
      { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
        'Referer': NET_BASE + '/REDACTED_API_PATH', 'User-Agent': NET_UA },
      'id=' + encodeURIComponent(order), false, 6000);
    let j = null;
    try { j = JSON.parse(r.body || '{}'); } catch (e) {}
    if (!j) { try { j = JSON.parse(JSON.parse(r.body || '""')); } catch (e) {} }
    return { ok: true,
      code: String((j && (j.code != null ? j.code : j.Code)) || ''),
      msg: (j && (j.msg || j.Msg || j.message)) || '', json: j || null };
  } catch (e) {
    return { ok: false, code: '', msg: '', error: e };
  }
}
/* 用校方最新账户余额做第二道确认：网关已扣款但历史还没刷新时，
 * 电表余额确实增加了，才算真正到账。 */
async function netElecBalanceAfter(meta) {
  if (!meta || !meta.guid) return null;
  try {
    // 列表接口没有 AC_SUM；直接按 AC_GUID 读官方账户详情。
    // noLogin: 后台核对失败时不要触发自动登录/验证码。
    const d = await netElecAccountDetail(meta.guid, { noLogin: true });
    return netElecSum(d && d.AC_SUM);
  } catch (e) { return null; }
}
function netDetailShowing(order) {
  return !!(S.payStep && S.payStep.type === 'netrecord' &&
    String(S.payStep.order) === String(order) && S.payStep.data);
}
function netMarkDetailPaid(hit) {
  if (!S.payStep || S.payStep.type !== 'netrecord' || !S.payStep.data) return false;
  const d = S.payStep.data;
  d.paid = true;
  d.payStatus = '已支付';
  if (hit) {
    if (!d.payTime && hit.time) d.payTime = hit.time;
    if (hit.itemName && !d.category) d.category = hit.itemName;
  }
  S.payStep.loading = false;
  try { renderPayStep(); } catch (e) {}
  return true;
}
async function netApplyPaid(order, j, amount, meta, gatewayConfirmed, officialHit) {
  const pending = S.net.pendingPay;
  if (!amount) {
    if (pending && String(pending.order) === String(order)) amount = pending.amount;
    else amount = S.net.pendingAmount;
  }
  meta = meta || netPayMetaFor(order);
  if (!amount && meta && meta.amount) amount = meta.amount;
  // 第一步：以校方记录为准。网关 200 只代表“已扣款”，不能直接写成已支付。
  // 已经拿到的校方“已支付”行直接复用；否则只做很短的目标订单复核。
  const hit = officialHit && (officialHit.paid || /已支付/.test(String(officialHit.status || '')))
    ? officialHit
    : await netOfficialRowFor(order, gatewayConfirmed === false ? 1 : 4);
  const officialPaid = !!(hit && (hit.paid || /已支付/.test(String(hit.status || ''))));
  // 第二步：网关已扣款但校方历史还没刷新时，核对电表余额是否真的增加。
  let balanceAfter = null;
  let balanceCredited = false;
  if (!officialPaid && meta && meta.kind === 'elec' && meta.balanceKnown !== false &&
      (meta.guid || meta.room) && meta.balanceBefore != null) {
    balanceAfter = await netElecBalanceAfter(meta);
    if (balanceAfter != null) {
      balanceCredited = (Number(balanceAfter) - Number(meta.balanceBefore)) >=
        (Number(amount) - 0.01);
    }
  }
  const list = (S.net.data && S.net.data.orders) || [];
  const rec = list.filter(function (x) { return String(x.id) === String(order); })[0];
  const idmac = (rec && rec.idmac) || (hit && hit.idmac) || '';
  const credited = officialPaid || balanceCredited;
  if (credited) {
    if (pending) clearTimeout(pending.timer);
    S.net.pendingPay = null;
  }
  const rowTime = (hit && hit.time) || (rec && rec.time) ||
    new Date().toLocaleString('zh-CN', { hour12: false });
  const rowAmount = Number(amount) || Number(hit && hit.amount) || 0;
  S.net.lastPaid = {
    id: String(order), status: credited ? '已支付' : '待对账',
    amount: rowAmount, time: rowTime,
    idmac: (rec && rec.idmac) || (hit && hit.idmac) || '',
    gatewayPaid: gatewayConfirmed !== false, credited: credited, balanceAfter: balanceAfter,
    paidAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    rawMsg: (j && (j.msg || j.Msg)) || ''
  };
  const key = (hit && hit.catKey) || (meta && meta.kind) || netLocalCatFor(order) || '';
  const baseText = '订单 ' + order +
    (rowAmount ? '，金额 ¥' + money(rowAmount) : '') + '，时间 ' + rowTime + '。';
  if (credited) {
    netCatUpdate(order, {
      status: '已支付', amount: rowAmount, time: rowTime,
      idmac: (rec && rec.idmac) || (hit && hit.idmac) || '',
      gatewayPaid: gatewayConfirmed !== false, pending: false, credited: true, balanceAfter: balanceAfter
    });
    if (key) netCatEnsure(key, {
      order: String(order), status: '已支付', amount: rowAmount, time: rowTime,
      idmac: (rec && rec.idmac) || (hit && hit.idmac) || '',
      gatewayPaid: gatewayConfirmed !== false, pending: false, credited: true, balanceAfter: balanceAfter
    });
    try { renderNet(); } catch (e) {}
    toast(officialPaid ? '支付成功，校方记录已更新' : '电表余额已增加，充值已到账');
    // 校方已支付时直接进入订单详情回执，不再落到缴费记录列表加高亮框。
    if (officialPaid && idmac) {
      // 已经在同一笔订单详情页时只更新状态，不再拉一次详情骨架屏。
      if (netDetailShowing(order) && netMarkDetailPaid(hit)) return;
      await netLoadRecordDetail(order, idmac, key || '');
      return;
    }
    if (key) {
      S.payStep = { type: 'nethistory', key: key, focus: String(order),
        result: { paid: true,
          title: officialPaid ? '校方查询结果：已支付' : '校方电表已到账',
          text: baseText + (officialPaid ? '校方记录已显示已支付。' :
            '校方历史可能还没刷新，但电表余额已增加 ¥' + money(rowAmount) + '。') } };
      openPage('paystep');
      return;
    }
    if (rec && rec.idmac) { await netLoadRecordDetail(order, rec.idmac, ''); return; }
    try { window._navBack = true; openPage('pay'); } catch (e) {}
    return;
  }
  // 网关已扣款、校方仍显示未支付/余额未增加：明确进入“待校方对账”，
  // 绝不能继续显示“校方查询结果：已支付”，也不能诱导用户再充一次。
  const pendingText = baseText + (balanceAfter != null
    ? '银行已扣款，但校方订单仍显示未支付、电表余额未增加（当前 ¥' + money(balanceAfter) + '）。'
    : '银行已扣款，但校方订单仍显示未支付。') +
    '请勿重复充值；请把订单号发给计财处/水电科对账。';
  netCatUpdate(order, {
    status: '待对账', amount: rowAmount, time: rowTime,
    idmac: (rec && rec.idmac) || (hit && hit.idmac) || '',
    gatewayPaid: gatewayConfirmed !== false, pending: true, credited: false, balanceAfter: balanceAfter
  });
  if (key) netCatEnsure(key, {
    order: String(order), status: '待对账', amount: rowAmount, time: rowTime,
    idmac: (rec && rec.idmac) || (hit && hit.idmac) || '',
    gatewayPaid: gatewayConfirmed !== false, pending: true, credited: false,
    room: (meta && meta.room) || '', guid: (meta && meta.guid) || '',
    balanceBefore: (meta && meta.balanceBefore), balanceAfter: balanceAfter
  });
  try { renderNet(); } catch (e) {}
  toast('银行已扣款，校方尚未入账；请勿重复充值');
  const copyLabel = ((netCatDef(key) || {}).label || '缴费') + '未到账对账';
  const copyBody = copyLabel + '\n订单号：' + order +
    '\n金额：¥' + money(rowAmount) + '\n订单时间：' + rowTime +
    (meta && meta.room ? '\n房间：' + meta.room : '') +
    '\n银行支付网关：支付成功\n校方记录：未支付' +
    (balanceAfter != null ? '\n电表余额：¥' + money(balanceAfter) : '') +
    '\n请勿重复充值，请按订单号核对支付回调并入账。';
  if (key) {
    S.payStep = { type: 'nethistory', key: key, focus: String(order),
      result: { paid: false, pending: true,
        title: '银行已扣款，校方待对账', text: pendingText, copyText: copyBody } };
    openPage('paystep');
    return;
  }
  if (rec && rec.idmac) { await netLoadRecordDetail(order, rec.idmac, ''); return; }
  try { window._navBack = true; openPage('pay'); } catch (e) {}
  toast('请把订单号发给计财处对账，不要重复充值');
}
function netPendingCredited(order) {
  const p = S.net.lastPaid;
  return !!(p && String(p.id) === String(order) && p.credited);
}
function netSchedulePendingPay(delay) {
  const p = S.net.pendingPay;
  if (!p) return;
  clearTimeout(p.timer);
  p.timer = setTimeout(function () {
    p.timer = null;
    netCheckPendingPay();
  }, Math.max(0, Number(delay) || 0));
}
/* 一次核对 = 校方订单列表 + 支付结果接口并行。校方记录优先；
 * 同一订单同时只跑一个核对，避免手动点查询和后台轮询互相叠加。 */
function netCheckOrderCore(order, opts) {
  order = String(order || '');
  opts = opts || {};
  if (!order) return Promise.resolve({ ok: false, status: 'empty' });
  if (S.net.payCheck && String(S.net.payCheck.order) === order) return S.net.payCheck.promise;
  const state = S.net.pendingPay && String(S.net.pendingPay.order) === order
    ? S.net.pendingPay : null;
  const amount = Number(opts.amount || (state && state.amount) || S.net.pendingAmount) || 0;
  const meta = opts.meta || netPayMetaFor(order);
  let promise;
  promise = (async function () {
    const listTask = netFetchOrderListFast();
    const gwTask = netQueryPayResult(order);
    // 校方列表是主通道：它一旦显示已支付，不等支付结果接口，直接进入回执。
    const list = (await listTask) || { rows: [] };
    const row = (list.rows || []).filter(function (x) {
      return String(x.id) === order;
    })[0] || null;
    const hit = row ? await netSyncOfficialRow(order, row) : null;
    const officialPaid = !!(hit && (hit.paid || /已支付/.test(String(hit.status || ''))));
    if (officialPaid) {
      gwTask.catch(function () {});
      await netApplyPaid(order, { code: '200', msg: '校方记录已支付' },
        amount, meta, undefined, hit);
      return { ok: true, official: true, gateway: false, paid: netPendingCredited(order),
        status: netPendingCredited(order) ? 'paid' : 'pending', row: hit, gatewayResult: null };
    }
    const gw = (await gwTask) || { ok: false, code: '', msg: '' };
    const gatewayPaid = gw.code === '200';
    if (gatewayPaid) {
      await netApplyPaid(order, gw.json || { code: '200', msg: '银行已扣款' },
        amount, meta, true, null);
      const credited = netPendingCredited(order);
      return { ok: true, official: false, gateway: true, paid: credited,
        status: credited ? 'paid' : 'pending', row: hit, gatewayResult: gw };
    }
    if (gw.code === '0' && /未支付/.test(gw.msg || '')) {
      return { ok: true, paid: false, status: 'unpaid', row: hit, gatewayResult: gw };
    }
    return { ok: true, paid: false, status: hit ? 'pending' : 'unknown',
      row: hit, gatewayResult: gw };
  })().finally(function () {
    if (S.net.payCheck && S.net.payCheck.promise === promise) S.net.payCheck = null;
  });
  S.net.payCheck = { order: order, promise: promise };
  return promise;
}
async function netCheckPendingPay() {
  const p = S.net.pendingPay;
  if (!p || p.checking) return false;
  p.checking = true;
  p.tries = (p.tries || 0) + 1;
  try {
    const r = await netCheckOrderCore(p.order, { amount: p.amount, background: true });
    if (r && (r.status === 'paid' || netPendingCredited(p.order))) {
      clearTimeout(p.timer);
      p.timer = null;
      return true;
    }
    if (p.tries < 24) {
      const delays = [ 1200, 2000, 3000, 4500, 6000, 8000 ];
      netSchedulePendingPay(delays[Math.min(delays.length - 1, p.tries - 1)]);
    }
    return false;
  } catch (e) {
    if (p.tries < 24) netSchedulePendingPay(5000);
    return false;
  } finally {
    p.checking = false;
  }
}
async function netHistoryJump(order, fallbackMsg) {
  // 查询接口可能只返回 500，但校方“我的记录”里已经有结果。
  // 只读目标订单，不再全量同步历史详情。
  const list = await netFetchOrderListFast();
  const row = (list.rows || []).filter(function (x) {
    return String(x.id) === String(order);
  })[0];
  if (!row) return false;
  const hit = await netSyncOfficialRow(order, row);
  if (hit.idmac) {
    if (netDetailShowing(order) && netMarkDetailPaid(hit)) return true;
    await netLoadRecordDetail(order, hit.idmac, hit.catKey || '');
    if (S.payStep && S.payStep.type === 'netrecord' && S.payStep.data) return true;
  }
  const paid = !!hit.paid || /已支付/.test(String(hit.status || ''));
  const text = '订单 ' + order + '：校方历史显示' + (paid ? '已支付' : '未支付') +
    (hit.amount ? '，金额 ¥' + money(hit.amount) : '') + (hit.time ? '，时间 ' + hit.time : '') + '。';
  if (hit.catKey) {
    S.payStep = { type: 'nethistory', key: hit.catKey, focus: String(order),
      result: { paid: paid, title: paid ? '校方历史：已支付' : '校方历史：未支付',
        text: text + (fallbackMsg ? '（' + fallbackMsg + '）' : '') } };
    openPage('paystep');
    return true;
  }
  return false;
}
async function netQueryOrder(order) {
  if (!order) { toast('没有订单号'); return; }
  const msgEl = $('netOrderMsg');
  if (msgEl) msgEl.textContent = '正在核对校方记录…';
  const btn = Array.prototype.filter.call(
    document.querySelectorAll('#payStepBox .pay-step-actions .btn'),
    function (b) { return (b.textContent || '').trim() === '手动核对'; })[0] || null;
  if (btn) btnBusy(btn, true, '核对中');
  const amount = (S.net.pendingPay && String(S.net.pendingPay.order) === String(order))
    ? S.net.pendingPay.amount : S.net.pendingAmount;
  try {
    const r = await netCheckOrderCore(order, { amount: amount, manual: true });
    if (r && r.paid) {
      if (msgEl) msgEl.textContent = '校方记录已更新';
      return;
    }
    const j = r && r.gatewayResult && r.gatewayResult.json;
    if (j && String(j.Code) === '1' && j.Msg && /^https?:/.test(j.Msg)) {
      await openExternal(j.Msg);
      if (msgEl) msgEl.textContent = '已打开校方返回的支付地址。';
      return;
    }
    if (r && r.status === 'unpaid') {
      if (msgEl) msgEl.textContent = '校方状态：未支付。支付完成后会自动核对，不需要反复点查询。';
      else toast('尚未支付');
      if (!S.net.pendingPay) netArmPendingPay(order, amount || 0);
      else if (!S.net.pendingPay.timer) netSchedulePendingPay(1500);
      return;
    }
    if (msgEl) msgEl.textContent = '校方暂未返回本次支付结果，已在后台自动核对；完成后会直接打开订单详情。';
    else toast('校方暂未返回结果，正在后台继续核对');
    if (!S.net.pendingPay) netArmPendingPay(order, amount || 0);
    else netSchedulePendingPay(800);
  } catch (e) {
    if (msgEl) msgEl.textContent = '核对暂时失败：' + (e.message || '网络错误') + '；后台会继续重试。';
    if (!S.net.pendingPay) netArmPendingPay(order, amount || 0);
    else netSchedulePendingPay(2500);
  } finally {
    if (btn) btnBusy(btn, false);
  }
}

async function netRefreshRecords() {
  if (!S.net.data) { await onNetOpen(); return; }
  loading(true, '正在刷新校方缴费记录…');
  try {
    const h = await netHome();
    if (!h.ok) throw new Error('校方没有返回记录');
    S.net.data = h.data;
    if (S.net.lastPaid) {
      const rec = (h.data.orders || []).filter(function (x) {
        return String(x.id) === String(S.net.lastPaid.id);
      })[0];
      if (rec && rec.status === '已支付') S.net.lastPaid = Object.assign(S.net.lastPaid, rec);
    }
    renderNet();
    toast('校方缴费记录已刷新');
  } catch (e) {
    toast('刷新记录失败：' + (e.message || '请稍后重试'));
  } finally { loading(false); }
}
function netIdmacFor(order) {
  const list = (S.net.data && S.net.data.orders) || [];
  const hit = list.filter(function (x) { return String(x.id) === String(order); })[0];
  return (hit && hit.idmac) || '';
}
function netOpenRecord(order, idmac, fromKey) {
  if (!order) { toast('这条记录没有校方详情参数'); return; }
  netLoadRecordDetail(order, idmac || netIdmacFor(order), fromKey);
}
function netDetailText(html) {
  try {
    const doc = xgDoc(html || '');
    return (doc.body ? doc.body.textContent : '').replace(/\s+/g, ' ').trim();
  } catch (e) { return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }
}
function netDetailTake(text, label, stops) {
  const stop = stops.join('|');
  const re = new RegExp(label + '\\s+(.+?)(?=\\s+(?:' + stop + ')|$)');
  const m = re.exec(text);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}
function netDetailTakeAny(text, labels, stops) {
  for (let i = 0; i < labels.length; i++) {
    const v = netDetailTake(text, labels[i], stops);
    if (v) return v;
  }
  return '';
}
function netParseDetail(html) {
  const text = netDetailText(html);
  const stops = ['支付状态', '支付方式', '支付时间', '订单编号', '订单时间', '订单金额',
    '学号姓名', '缴费类别', '订单明细', '订单详情', '查询支付结果', '开始查询',
    '交易卡号', '银行卡号', '付款卡号', '交易账号', '卡号', '对方账户', '收款账户',
    '付款账户', '对方户名', '收款户名', '户名', '开户行', '所属银行', '交易类型',
    '缴费账号', '用户号', '水表号', '电表号', '户号', '手机号码', '手机号',
    '联系电话', '房间号', '房间名称', '房间', '宿舍', '用户姓名', '账户名称',
    'Copyright'];
  const d = {
    payStatus: netDetailTake(text, '支付状态', stops),
    payMethod: netDetailTake(text, '支付方式', stops),
    payTime: netDetailTake(text, '支付时间', stops),
    orderNo: netDetailTake(text, '订单编号', stops) || '',
    orderTime: netDetailTake(text, '订单时间', stops),
    amount: netDetailTake(text, '订单金额', stops),
    student: netDetailTake(text, '学号姓名', stops),
    category: netDetailTake(text, '缴费类别', stops),
    bankCard: netDetailTakeAny(text, ['交易卡号', '银行卡号', '付款卡号', '交易账号'], stops),
    bankAccount: netDetailTakeAny(text, ['对方账户', '收款账户', '付款账户'], stops),
    bankUser: netDetailTakeAny(text, ['对方户名', '收款户名', '付款户名'], stops),
    bankName: netDetailTakeAny(text, ['开户行', '所属银行'], stops),
    tradeType: netDetailTake(text, '交易类型', stops),
    accountNo: netDetailTakeAny(text, ['缴费账号', '用户号', '水表号', '电表号', '户号'], stops),
    phoneNo: netDetailTakeAny(text, ['手机号码', '手机号', '联系电话'], stops),
    roomNo: netDetailTakeAny(text, ['房间号', '房间名称', '房间', '宿舍'], stops),
    accountName: netDetailTakeAny(text, ['用户姓名', '账户名称'], stops),
    items: []
  };
  // 校方原页在时间后面紧跟“订单详情”链接文字，别把它当成时间的一部分。
  ['payTime', 'orderTime'].forEach(function (k) {
    d[k] = String(d[k] || '').replace(/\s*订单详情\s*$/, '').trim();
  });
  const mi = text.indexOf('订单明细');
  if (mi >= 0) {
    const tail = text.slice(mi + 4).split(/Copyright/)[0];
    const re = /([^¥\/]{1,60}?)\s*(?:\/\s*)?¥\s*([\d,]+\.?\d*)/g;
    let m;
    while ((m = re.exec(tail))) {
      const name = m[1].replace(/订单明细/g, '').replace(/\s+/g, ' ').trim();
      if (name && !/^[\d.,]+$/.test(name)) d.items.push({ name: name, amount: m[2] });
    }
  }
  if (/订单明细|查询支付结果|开始查询/.test(d.category || '')) d.category = '';
  d.paid = /已支付|支付成功/.test(d.payStatus);
  return d;
}
async function netLoadRecordDetail(order, idmac, fromKey) {
  S.payStep = { type: 'netrecord', order: order, idmac: idmac || '',
    fromKey: fromKey || '', loading: true, data: null, msg: '', rawHtml: '' };
  openPage('paystep');
  renderPayStep();
  try {
    const url = NET_BASE + '/REDACTED_API_PATH' +
      encodeURIComponent(order) + (idmac ? '?idmac=' + encodeURIComponent(idmac) : '');
    const r = await http('GET', url, { 'User-Agent': NET_UA,
      'Referer': NET_BASE + '/REDACTED_API_PATH' }, '', false);
    if ((r.url || '').indexOf('/REDACTED') >= 0) throw new Error('缴费会话已过期，请返回缴费中心重新进入');
    const d = netParseDetail(r.body || '');
    if (!d.orderNo && !d.amount) throw new Error('校方详情页没有可识别的订单字段');
    netCatAdopt(order, idmac, d);
    let itemName = String(d.category || '').replace(/订单明细|查询支付结果|开始查询/g, '').trim();
    if (!itemName && d.items && d.items.length) itemName = d.items.map(function (x) { return x.name; }).join(' ').trim();
    const catKey = netCatKeyFromLabel(itemName);
    if (catKey) {
      const store = netOfficialStore();
      store.rows[order] = {
        id: order, status: d.payStatus || (d.paid ? '已支付' : '未支付'),
        amount: Number(String(d.amount || '').replace(/[^\d.]/g, '')) || 0,
        time: d.payTime || d.orderTime || '', idmac: idmac || '',
        catKey: catKey, itemName: itemName, items: d.items || [], paid: !!d.paid
      };
      store.updatedAt = Date.now();
      netOfficialSaveStore(store);
    }
    S.payStep.loading = false;
    S.payStep.data = d;
    S.payStep.rawHtml = r.body || '';
    renderPayStep();
  } catch (e) {
    S.payStep.loading = false;
    S.payStep.msg = e.message || '读取校方订单失败';
    renderPayStep();
  }
}
function nrIcon(id) {
  return '<svg aria-hidden="true"><use href="#' + id + '"></use></svg>';
}
function nrRow(label, value, cls) {
  const c = String(cls || '').split(/\s+/).filter(Boolean);
  return '<div class="nr-row"><dt>' + esc(label) + '</dt><dd' +
    (c.length ? ' class="' + c.join(' ') + '"' : '') + '>' + esc(value) + '</dd></div>';
}
function nrCardRow(label, masked) {
  const v = payMaskBankCard(masked);
  if (!v) return '';
  return '<div class="nr-row"><dt>' + esc(label) + '</dt>' +
    '<dd class="mono secret">' + payCardRevealBtn(v) + '</dd></div>';
}
function renderNetRecordStep() {
  const st = S.payStep;
  const box = payStepBox();
  if (!box || !st) return;
  const pp = $('payProgress');
  if (pp) pp.style.display = 'none';
  setPayStepHeader('校方缴费记录', '校方回执 · 在本系统内查看', '', 2);
  if (st.loading) {
    box.innerHTML = '<div class="pay-step-card nr-card nr-loading" aria-busy="true">' +
      '<div class="nr-skel nr-skel-pill"></div>' +
      '<div class="nr-skel nr-skel-amt"></div>' +
      '<div class="nr-skel nr-skel-sub"></div>' +
      '<div class="nr-skel nr-skel-row"></div>'.repeat(4) + '</div>';
    return;
  }
  if (!st.data) {
    const rawUrl = NET_BASE + '/REDACTED_API_PATH' +
      encodeURIComponent(st.order) + (st.idmac ? '?idmac=' + encodeURIComponent(st.idmac) : '');
    box.innerHTML = '<div class="pay-step-card nr-error">' +
      '<span class="nr-error-ic" aria-hidden="true">' + nrIcon('i-receipt') + '</span>' +
      '<h3>订单详情没有打开</h3><p>' + esc(st.msg || '读取失败，请重试。') + '</p>' +
      '<div class="nr-actions"><button class="nr-btn pri" onclick="netLoadRecordDetail(\'' +
      esc(st.order) + '\',\'' + esc(st.idmac || '') + '\')">重试</button>' +
      '<button class="nr-btn soft" onclick="payStepBack()">返回缴费记录</button></div>' +
      '<button type="button" class="link nr-link" onclick="openInApp(\'' + esc(rawUrl) +
      '\',\'校方订单\',false)">在应用内打开校方原页</button></div>';
    return;
  }
  const d = st.data;
  const paid = !!d.paid;
  const amtNum = String(d.amount || '').replace(/[¥￥\s]/g, '') || '—';
  // 校方没给缴费类别时，用订单明细的第一项作标题，避免只剩“校方缴费”这种空话。
  const cat = String(d.category ||
    (d.items && d.items.length && d.items[0].name) || '校方缴费')
    .replace(/\(/g, '（').replace(/\)/g, '）');
  const student = String(d.student || '').replace(/\s*\/\s*/g, ' / ');
  const statusText = String(d.payStatus || (paid ? '已支付' : '未支付'))
    .replace(/\s+/g, ' ').trim();
  let h = '<div class="pay-step-card nr-card">' +
    '<div class="nr-head">' +
    '<svg class="nr-mark" aria-hidden="true"><use href="#i-receipt"></use></svg>' +
    '<span class="nr-status ' + (paid ? 'ok' : 'wait') + '">' + esc(statusText) + '</span>' +
    '<div class="nr-amount"><small>¥</small>' + esc(amtNum) + '</div>' +
    '<div class="nr-cat">' + esc(cat) + '</div></div>' +
    '<div class="nr-tear" aria-hidden="true"></div>' +
    '<dl class="nr-meta">' +
    nrRow('订单编号', d.orderNo || st.order, 'mono secret');
  if (student) h += nrRow('学号 / 姓名', student, 'secret');
  if (d.orderTime) h += nrRow('订单时间', d.orderTime);
  if (d.payMethod) h += nrRow('支付方式', d.payMethod);
  if (d.payTime) h += nrRow('支付时间', d.payTime);
  const cardMemo = _payBankCardMemo;
  if (d.bankCard) h += nrCardRow('交易卡号', d.bankCard);
  else if (cardMemo && cardMemo.masked) h += nrCardRow('交易卡号', cardMemo.masked);
  const cardBank = payBankNameFromCard(d.bankCard) || (cardMemo && cardMemo.bank) || '';
  if (cardBank) h += nrRow('发卡行', cardBank);
  /* 生活缴费按表单实际提交的项目/账号显示对方户名和对方账户。 */
  const localHit = netCatRecordFor(st.order);
  const localRec = localHit && localHit.rec || {};
  const kindKey = (localHit && localHit.key) || st.fromKey ||
    netLocalCatFor(st.order) || netCatKeyFromLabel(cat) || '';
  const flowNow = (S.net.flow && String(S.net.flow.order || '') === String(st.order))
    ? S.net.flow : null;
  const derivedPayee = netPayeeForKind(kindKey, flowNow || localRec);
  const lifeKind = /^(elec|air|fn|xl|qz|zhys)$/.test(kindKey);
  const officialAccount = d.accountNo || d.phoneNo || d.roomNo || '';
  const payeeName = lifeKind
    ? (localRec.payeeName || derivedPayee.payeeName || '') : '';
  const formAccount = lifeKind
    ? (localRec.payeeAccount || derivedPayee.payeeAccount || officialAccount) : '';
  const shownName = payeeName || d.bankUser || '';
  if (lifeKind) {
    // 手机号/房间号/水表号是本次充值账号，不是学校收款账户，不能混在一起。
    if (formAccount) h += nrRow('缴费账号', netMaskAccountValue(formAccount), 'mono secret');
    else h += nrRow('缴费账号', '本机旧记录未保存缴费账号');
    if (shownName) h += nrRow('对方户名', shownName);
    if (d.bankAccount) {
      h += nrRow('对方账户', payMaskBankCard(d.bankAccount), 'mono secret');
    } else {
      h += nrRow('对方账户', '校方未返回收款账户');
    }
    if (d.bankName) h += nrRow('开户行', d.bankName);
    h += '<p class="tip sm">“缴费账号”是本次充值的房间/手机号/水表账号，不是学校收款账户。</p>';
  } else {
    const shownAccount = d.bankAccount || '';
    if (shownAccount) h += nrRow('对方账户', payMaskBankCard(shownAccount), 'mono secret');
    if (shownName) h += nrRow('对方户名', shownName);
    if (d.bankName) h += nrRow('开户行', d.bankName);
    /* 学杂费回执常常不返回收款方账户；用校方公开的收款信息补齐。 */
    const schoolPay = /学费|住宿|学杂|教材|军训|收费/.test(cat);
    if (!shownName && schoolPay) h += nrRow('对方户名', PAY_SCHOOL_NAME);
    if (!shownAccount && schoolPay) {
      h += nrRow('对方账户', PAY_SCHOOL_ACCOUNT_MASK, 'mono secret');
    }
    if (!d.bankName && schoolPay) h += nrRow('开户行', PAY_SCHOOL_BANK);
  }
  if (d.tradeType) h += nrRow('交易类型', d.tradeType);
  h += '</dl>';
  payBankCardEnsure(function () {
    if (S.payStep === st) { try { renderNetRecordStep(); } catch (e) {} }
  });
  if (d.items && d.items.length) {
    h += '<div class="nr-items"><div class="nr-sec"><b>订单明细</b><span>¥' + esc(amtNum) +
      '</span></div>' + d.items.map(function (x) {
        return '<div class="nr-item"><i aria-hidden="true"></i><span>' +
          esc(String(x.name || '').replace(/\(/g, '（').replace(/\)/g, '）')) +
          '</span><b>¥' + esc(x.amount) + '</b></div>';
      }).join('') + '</div>';
  }
  h += '<div class="nr-foot">校方订单详情 · 支付结果以校方和示例银行为准</div></div>';
  const refresh = 'netLoadRecordDetail(\'' + esc(st.order) + '\',\'' + esc(st.idmac || '') + '\')';
  h += '<div class="nr-actions">';
  if (paid) {
    h += '<button class="nr-btn pri" onclick="payStepBack()">' + nrIcon('i-back') +
      '返回记录</button>';
    h += '<button class="nr-btn soft" onclick="netShareReceipt()">' +
      '<svg aria-hidden="true"><use href="#i-share"></use></svg>分享回执</button>';
    h += '<button class="nr-btn soft" onclick="' + refresh + '">' + nrIcon('i-refresh') +
      '刷新</button>';
  } else {
    h += '<button class="nr-btn pri" onclick="netCheckRecordPay()">' + nrIcon('i-clock') +
      '查询结果</button>';
    h += '<button class="nr-btn soft" onclick="' + refresh + '">' + nrIcon('i-refresh') +
      '刷新详情</button>';
  }
  h += '</div>';
  const rawUrl = NET_BASE + '/REDACTED_API_PATH' +
    encodeURIComponent(st.order) + (st.idmac ? '?idmac=' + encodeURIComponent(st.idmac) : '');
  h += '<button type="button" class="link nr-link" onclick="openInApp(\'' +
    esc(rawUrl) + '\',\'校方订单\',false)">校方原页核对</button>';
  box.innerHTML = h;
}
async function netCheckRecordPay() {
  const st = S.payStep;
  if (!st || !st.order) return;
  const btn = document.querySelector('#payStepBox .nr-actions .nr-btn.pri');
  if (btn) btnBusy(btn, true, '核对中');
  const amount = (S.net.pendingPay && String(S.net.pendingPay.order) === String(st.order))
    ? S.net.pendingPay.amount : S.net.pendingAmount;
  try {
    const r = await netCheckOrderCore(st.order, { amount: amount, manual: true });
    if (r && r.paid) return;
    if (r && r.status === 'unpaid') {
      toast('校方状态：未支付');
      if (!S.net.pendingPay) netArmPendingPay(st.order, amount || 0);
      else if (!S.net.pendingPay.timer) netSchedulePendingPay(1500);
      return;
    }
    if (r && r.status === 'pending' && r.gateway) {
      // netApplyPaid 已经提示“银行已扣款，校方尚未入账”，不再叠加一条。
      if (!S.net.pendingPay) netArmPendingPay(st.order, amount || 0);
      else if (!S.net.pendingPay.timer) netSchedulePendingPay(800);
      return;
    }
    toast('校方暂未返回支付结果，已在后台继续核对');
    if (!S.net.pendingPay) netArmPendingPay(st.order, amount || 0);
    else netSchedulePendingPay(800);
  } catch (e) {
    toast('查询失败：' + e.message);
  } finally {
    if (btn) btnBusy(btn, false);
  }
}
/* 后台每 3 分钟同步时顺带比对缴费记录：新增待缴或状态变成已支付，
 * 立即生成本机通知并走系统横幅，不再等用户手动进缴费页。 */
async function netPollChanges() {
  if (!S.loggedIn || !S.net.data || !payAccount()) return;
  try {
    const h = await netHome();
    if (!h || h.needLogin || !h.ok || !h.data) return;
    const old = (S.net.data.orders || []);
    const oldMap = {};
    old.forEach(function (o) {
      const k = String(o.id || o.orderNo || o.order || '');
      if (k) oldMap[k] = String(o.status || '');
    });
    const fresh = (h.data.orders || []).filter(function (o) {
      const k = String(o.id || o.orderNo || o.order || '');
      if (!k) return false;
      if (!oldMap[k]) return true;
      return String(o.status || '') !== oldMap[k] && /已支付|支付完成|已缴费/.test(String(o.status || ''));
    });
    S.net.data = h.data;
    if (fresh.length) {
      addLocalNotif('缴费记录已更新',
        fresh.length + ' 条新记录或支付状态变化，打开缴费页查看', 'pay');
      buildNotifs();
      if (S._curPage === 'pay') renderNet();
    }
  } catch (e) {}
}
async function netRefresh() {
  S.net.data = null; S.net.page = null; S.net.cap = null;
  S.net.stack = []; S.payStep = null;
  await onNetOpen();
}
function netFeeItems(html) {
  const doc = xgDoc(html);
  const out = [];
  doc.querySelectorAll('input[name="ids"]').forEach(function (cb) {
    const li = cb.closest ? cb.closest('li') : cb.parentElement;
    if (!li) return;
    const jf = li.querySelector('input[name="jfje"]');
    if (!jf) return;
    const nameEl = li.querySelector('.item-title, .item-inner');
    let name = (nameEl ? nameEl.textContent : li.textContent || '').replace(/\s+/g, ' ').trim();
    name = name.replace(/^[\s¥￥\d.,]+/, '').slice(0, 60);
    out.push({ id: cb.value, name: name || '缴费项目', amount: Number(jf.value || 0) });
  });
  return out;
}
function netFeeTotal() {
  let total = 0;
  document.querySelectorAll('#netFeeList input[name="ids"]').forEach(function (cb) {
    if (cb.checked) total += Number(cb.getAttribute('data-amount') || 0);
  });
  const el = $('netFeeTotal');
  if (el) el.textContent = '¥' + money(total);
}
function renderNetStep() {
  S.net.stack = S.net.stack || [];
  if (!S.net.stack.length) { window._navBack = true; openPage('pay'); onNetOpen(); return; }
  if (S.net.navBusy) return;
  const cur = S.net.stack[S.net.stack.length - 1];
  netOpen(cur.url, cur.title, true);
}
async function netOpen(url, title, replace) {
  if (!url) return;
  S.payStep = { type: 'net' };
  S.net.stack = S.net.stack || [];
  const top = S.net.stack[S.net.stack.length - 1];
  if (replace && top) { top.url = url; top.title = title || top.title || ''; }
  else if (!top || top.url !== url) S.net.stack.push({ url: url, title: title || '' });
  setPayStepHeader(title || '网络自助缴费', '选择项目 → 核对 → 收银台', '1 / 2', 1);
  S.net.navBusy = true;
  openPage('paystep');
  const box = payStepBox();
  if (box) box.innerHTML = '<div class="net-page"><div class="empty">读取页面…</div></div>';
  try { await netRenderPage(url); }
  finally { S.net.navBusy = false; }
}
function netStepBack() {
  S.net.stack = S.net.stack || [];
  if (S.net.stack.length > 1) {
    S.net.stack.pop();
    const cur = S.net.stack[S.net.stack.length - 1];
    netOpen(cur.url, cur.title, true);
  } else {
    S.net.stack = [];
    S.payStep = null;
    window._navBack = true;
    openPage('pay');
    onNetOpen();
  }
}
async function netRenderPage(url) {
  const box = payStepBox();
  if (!box || !url) return;
  if (url.indexOf(NET_BASE) !== 0) {
    box.innerHTML = '<div class="net-page"><h3>学校外部通道</h3><div class="tip">' +
      '该项目不在网络自助缴费平台内，需在学校指定的应用/网站完成。</div>' +
      '<div class="row"><button class="btn pri" onclick="openExternal(\'' + esc(url) +
      '\')">打开校方入口</button></div></div>';
    return;
  }
  box.innerHTML = '<div class="net-page"><div class="empty">读取页面…</div></div>';
  let r = null;
  try { r = await http('GET', url, { 'User-Agent': NET_UA }, '', false); }
  catch (e) { box.innerHTML = '<div class="net-page"><div class="empty">' + esc(e.message) + '</div></div>'; return; }
  if ((r.url || '').indexOf('open.wechat.invalid') >= 0) {
    box.innerHTML = '<div class="net-page"><h3>学校要求微信授权</h3><div class="tip">' +
      '这个缴费项目在页面层就要求微信授权（openid），不是最后一步支付。' +
      '应用不会伪造微信身份；可以打开校方页面，在微信中完成。</div>' +
      '<div class="row"><button class="btn pri" onclick="openExternal(\'' + esc(url) +
      '\')">用微信打开</button></div></div>';
    return;
  }
  const pageText = ((xgDoc(r.body).body || {}).textContent || '').replace(/\s+/g, '');
  if (/请求参数异常|参数异常|订单不存在|未找到订单|订单已失效/.test(pageText)) {
    renderNetOrderFallback(url);
    return;
  }
  const m = xgPageModel(r.body, r.url);
  S.net.forms = m.forms || [];
  const items = netFeeItems(r.body || '');
  if (url.indexOf('/REDACTED_API_PATH') >= 0 && !items.length &&
      !(m.links || []).length && !(m.tables || []).length &&
      !(m.forms || []).some(function (f) {
        return (f.fields || []).some(function (x) { return !x.hidden; });
      })) {
    renderNetOrderFallback(url);
    return;
  }
  const top = S.net.stack && S.net.stack.length ? S.net.stack[S.net.stack.length - 1] : {};
  S.net.current = { url: url, title: top.title || m.title || '网络自助缴费', model: m, items: items };
  const preview = url.indexOf('/REDACTED_API_PATH') >= 0;
  setPayStepHeader(preview ? '校方订单确认' : (top.title || m.title || '网络自助缴费'),
    preview ? '核对校方订单，最后一步去收银台' : '选择项目 → 核对 → 收银台',
    preview ? '2 / 2' : '1 / 2', preview ? 2 : 1);
  let h = '<div class="net-page">';
  if (items.length) {
    // 学杂费：先在本应用内选项目、核对金额，再提交订单。
    h += '<div class="pf-head" style="margin-top:8px"><span>待缴项目</span><small>可多选</small></div>' +
      '<div id="netFeeList">' + items.map(function (x, i) {
        return '<label class="net-fee-item"><input type="checkbox" name="ids" value="' + esc(x.id) +
          '" data-amount="' + esc(x.amount) + '" onchange="netFeeTotal()">' +
          '<span><b>' + esc(x.name) + '</b><small>' + esc(x.id) + '</small></span>' +
          '<em>¥' + money(x.amount) + '</em></label>';
      }).join('') + '</div>' +
      '<div class="pf-total"><span>已选合计</span><b id="netFeeTotal">¥0.00</b></div>' +
      '<button class="btn pri block" onclick="netSubmitFeeOrder()">提交订单，进入确认页</button>' +
      '<div class="tip sm">提交订单只是生成校方待支付订单；最后的收银台仍由学校平台打开。</div>';
    const hidden = ((m.forms || [])[0] || {}).fields || [];
    const jflb = (hidden.filter(function (f) { return f.name === 'jflb'; })[0] || {}).value || '';
    S.net.jflb = jflb;
    h += '<input type="hidden" id="netJflb" value="' + esc(jflb) + '">';
  } else {
    const links = (m.links || []).filter(function (l) {
      return l.url.indexOf('/REDACTED_API_PATH') < 0;
    });
    links.sort(function (a, b) {
      return (b.text.indexOf('示例楼') >= 0 ? 1 : 0) - (a.text.indexOf('示例楼') >= 0 ? 1 : 0);
    });
    if (links.length) {
      h += '<h3>选择项目</h3>';
      h += links.slice(0, 120).map(function (l) {
        return '<div class="row-item" data-url="' + esc(l.url) +
          '" data-name="' + esc(l.text) + '" onclick="netOpen(this.dataset.url,this.dataset.name)"><span class="ri">' +
          (l.url.indexOf('http') === 0 && l.url.indexOf(NET_BASE) !== 0 ? '↗' : '🏢') +
          '</span><div><b>' + esc(l.text) + '</b></div><i>›</i></div>';
      }).join('');
    }
    (m.tables || []).forEach(function (rows) {
      h += '<div class="xg-table-wrap" style="margin-top:10px"><table class="xg-table">' +
        rows.slice(0, 100).map(function (row) {
          return '<tr>' + row.map(function (c) { return '<td>' + esc(c) + '</td>'; }).join('') + '</tr>';
        }).join('') + '</table></div>';
    });
    const visibleForms = (m.forms || []).filter(function (f) {
      return (f.fields || []).some(function (x) { return !x.hidden; });
    });
    const tableCount = (m.tables || []).filter(function (r) { return r.length; }).length;
    if (!items.length && !links.length && !tableCount && !visibleForms.length) {
      h += '<div class="empty">当前页面没有返回待缴项目或可填写项。<br>' +
        '可能是本批次未开放，或校方页面还要再切一层。' +
        '<div class="empty-actions"><button class="btn pri" onclick="netRefresh()">刷新</button>' +
        '<button class="btn" onclick="payStepBack()">返回缴费首页</button></div></div>';
    }
    (m.forms || []).forEach(function (f, fi) {
      const fields = f.fields || [];
      if (!fields.some(function (x) { return !x.hidden; })) return;
      h += '<div class="net-form"><h3>填写信息</h3>' +
        netFormFieldsHtml(fields, 'netf-', fi) +
        '<button class="btn pri block" onclick="netSubmitForm(' + fi + ',\'netf-\')">提交</button>' +
        '<div class="tip sm">本页由校方平台处理；提交前会再次确认，最终支付仍走校方收银台。</div></div>';
    });
  }
  h += '</div>';
  box.innerHTML = h;
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function netFieldLabel(x) {
  const map = {
    jf_jfje: '缴费金额（元）', jf_sl: '数量', jf_jkr: '缴款人', jf_bz: '身份证号',
    jf_jkr_telcode: '手机号码', fp_dwmc: '发票抬头 / 姓名',
    fp_swID: '纳税人识别号 / 身份证号', fp_address: '地址', fp_telcode: '发票联系电话',
    fp_bankname: '开户银行', fp_bankcardNO: '银行账号'
  };
  return map[x.name] || x.label || x.name || '填写项';
}
function netFieldValue(x) {
  if (x.value != null && String(x.value) !== '') return String(x.value);
  if (x.name === 'jf_jkr' || x.name === 'fp_dwmc') return payName() || '';
  if (x.name === 'jf_jkr_telcode' || x.name === 'fp_telcode') return S.profile.phone || '';
  if (x.name === 'jf_sl') return '1';
  return '';
}
function netFieldInput(x, id) {
  if (x.type === 'select') {
    return '<select id="' + id + '">' + (x.options || []).map(function (o) {
      return '<option value="' + esc(o.value) + '"' +
        (String(o.value) === String(x.value) ? ' selected' : '') + '>' +
        esc(o.text) + '</option>';
    }).join('') + '</select>';
  }
  const isPhone = /telcode|phone|mobile/i.test(x.name || '');
  let attrs = ' type="' + (x.type === 'password' ? 'password' : (isPhone ? 'tel' : 'text')) +
    '" autocomplete="off"';
  if (x.name === 'jf_jfje') attrs += ' inputmode="decimal"';
  else if (x.name === 'jf_sl') attrs += ' inputmode="numeric" maxlength="5"';
  else if (isPhone) attrs += ' inputmode="numeric" maxlength="11"';
  else if (x.name === 'jf_bz' || x.name === 'fp_swID') attrs += ' maxlength="18"';
  else if (x.name === 'fp_bankcardNO') attrs += ' maxlength="30"';
  const ph = x.placeholder || (x.name === 'jf_jfje' ? '校方默认金额' : '');
  return '<input id="' + id + '"' + attrs + ' value="' + esc(netFieldValue(x)) + '"' +
    (ph ? ' placeholder="' + esc(ph) + '"' : '') + '>';
}
function netFormFieldsHtml(fields, prefix, fi) {
  const main = [], invoice = [];
  (fields || []).forEach(function (x, oi) {
    if (x.hidden) return;
    const id = prefix + fi + '-' + oi;
    const block = '<div class="field"><label>' + esc(netFieldLabel(x)) +
      (x.required ? '<span class="net-req">必填</span>' : '') + '</label>' +
      netFieldInput(x, id) + '</div>';
    if (/^fp_/.test(x.name || '')) invoice.push(block);
    else main.push(block);
  });
  let h = main.join('');
  if (main.length) {
    h += '<div class="net-form-note">缴款人和手机号会按“本机资料”预填，可修改；提交前会再核对一次。</div>';
  }
  if (invoice.length) {
    h += '<details class="net-invoice"' + (S.net.invoiceOpen ? ' open' : '') + '>' +
      '<summary>发票信息（校方表单要求填写）</summary>' +
      '<p class="tip sm">校方把发票抬头/证件号也设为必填；不开票也需按学校要求填写。信息只随本次表单提交给校方。</p>' +
      invoice.join('') + '</details>';
  }
  return h;
}
function netFormHtml(forms, prefix) {
  let h = '';
  (forms || []).forEach(function (f, fi) {
    const fields = (f.fields || []);
    if (!fields.some(function (x) { return !x.hidden; })) return;
    h += '<div class="net-form"><h3>填写信息</h3>' +
      netFormFieldsHtml(fields, prefix, fi) +
      '<button class="btn pri block" onclick="netSubmitForm(' + fi + ',\'' + prefix + '\')">提交</button>' +
      '<div class="tip sm">本页由校方平台处理；提交前会再次确认，最终支付仍走校方收银台。</div></div>';
  });
  return h;
}
async function netSubmitForm(fi, prefix) {
  const fm = (S.net.forms || [])[fi];
  if (!fm) return;
  prefix = prefix || 'netf-';
  const data = {};
  (fm.fields || []).forEach(function (x, j) {
    if (x.hidden) { data[x.name] = x.value || ''; return; }
    const el = $(prefix + fi + '-' + j);
    if (!el) { data[x.name] = x.value || ''; return; }
    if (x.type === 'checkbox' || x.type === 'radio') {
      if (el.checked) data[x.name] = el.value;
    } else {
      data[x.name] = el.value;
    }
  });
  // 发票证件号与缴款人身份证一致时自动补齐，减少重复填写；不改变用户已填内容。
  if (!data.fp_swID && data.jf_bz) data.fp_swID = data.jf_bz;
  if (!data.fp_dwmc && data.jf_jkr) data.fp_dwmc = data.jf_jkr;
  S.net.pendingForm = { fi: fi, fm: fm, data: data,
    title: (S.net.current && S.net.current.title) || '缴费' };
  renderNetFormConfirm();
}
function renderNetFormConfirm() {
  const p = S.net.pendingForm, box = payStepBox();
  if (!p || !box) return;
  setPayStepHeader('确认提交', '核对填写内容，提交后才向校方发起', '2 / 2', 2);
  const u = (S.net.data && S.net.data.user) || {};
  const fields = (p.fm.fields || []).filter(function (x) { return !x.hidden; }).map(function (x) {
    const v = p.data[x.name];
    return '<div class="pay-step-item"><span>' + esc(x.label || x.name) +
      '</span><b>' + esc(v == null || v === '' ? '—' : v) + '</b></div>';
  }).join('');
  box.innerHTML = '<div class="pay-step-card"><h3>确认填写内容</h3>' +
    '<div class="pay-step-identity"><span class="ri"><svg aria-hidden="true"><use href="#i-user"></use></svg></span><div><b class="secret">' +
    esc(u.name || payName()) + '</b><small class="secret">' +
    esc(maskAccount(u.sid || payAccount())) + '</small></div></div>' +
    '<div class="pay-step-items">' + fields + '</div>' +
    '<label class="pay-step-check"><input id="netFormConfirm" type="checkbox"> ' +
    '我已核对填写内容，确认提交给校方</label>' +
    '<div class="pay-step-actions"><button class="btn pri" id="netFormConfirmBtn" disabled ' +
    'onclick="netPostForm()">确认提交</button>' +
    '<button class="btn" onclick="netOpen(S.net.current.url,S.net.current.title,true)">返回修改</button></div>' +
    '<div class="pay-step-note">提交后校方可能返回账单、查询结果或订单；支付仍只在最后一步打开校方收银台。</div></div>';
  const cb = $('netFormConfirm'), btn = $('netFormConfirmBtn');
  if (cb && btn) cb.onchange = function () { btn.disabled = !cb.checked; };
}
async function netPostForm() {
  const p = S.net.pendingForm;
  if (!p) return;
  const cb = $('netFormConfirm');
  if (!cb || !cb.checked) { toast('请先核对填写内容'); return; }
  const fm = p.fm, data = p.data;
  loading(true, '正在提交…');
  try {
    let r;
    if ((fm.method || 'GET').toUpperCase() === 'POST') {
      r = await http('POST', fm.action,
        { 'Content-Type': 'application/x-www-form-urlencoded', 'Referer': NET_BASE + '/REDACTED_API_PATH',
          'User-Agent': NET_UA }, xgFormBody(data), false);
    } else {
      r = await http('GET', fm.action + (fm.action.indexOf('?') >= 0 ? '&' : '?') +
        xgFormBody(data), { 'Referer': NET_BASE + '/REDACTED_API_PATH', 'User-Agent': NET_UA }, '', false);
    }
    if ((r.url || '').indexOf('open.wechat.invalid') >= 0) {
      setPayStepHeader('微信授权', '学校要求先授权，最后一步去微信', '外部', 1);
      payStepBox().innerHTML = '<div class="pay-step-card"><h3>学校要求微信授权</h3>' +
        '<div class="tip">提交后进入微信授权页。授权不是支付；账单和确认仍在这里显示。</div>' +
        '<div class="pay-step-actions"><button class="btn pri" onclick="openExternal(\'' +
        esc(fm.action) + '\')">去微信授权</button>' +
        '<button class="btn" onclick="payStepBack()">返回</button></div></div>';
      return;
    }
    let j = null;
    try { j = JSON.parse(r.body || '{}'); } catch (e) {}
    if (j && (j.Code != null || j.code != null)) {
      const ok = String(j.Code != null ? j.Code : j.code) === '1' ||
        String(j.Code != null ? j.Code : j.code) === '200';
      setPayStepHeader('校方返回', '核对校方结果', ok ? '完成' : '失败', 2);
      payStepBox().innerHTML = '<div class="pay-step-card"><h3>校方返回</h3>' +
        '<div class="tip">' + esc(j.Msg || j.msg || (ok ? '提交成功' : '提交未成功')) + '</div>' +
        (j.Msg && /^https?:/.test(j.Msg) ?
          '<div class="pay-step-actions"><button class="btn pri" onclick="openExternal(\'' + esc(j.Msg) +
          '\')">打开校方收银台</button><button class="btn" onclick="payStepBack()">返回</button></div>' : '') +
        '</div>';
      return;
    }
    const m = xgPageModel(r.body || '', r.url);
    S.net.forms = m.forms || [];
    let h = '<div class="net-page"><h3>' + esc(m.title || '校方返回页面') + '</h3>' +
      '<div class="tip">已提交；请核对下方校方返回内容。支付仍走校方收银台。</div>';
    const links = (m.links || []).filter(function (l) {
      return l.url.indexOf('/REDACTED_API_PATH') < 0;
    });
    if (links.length) {
      h += links.slice(0, 80).map(function (l) {
        return '<div class="row-item" data-url="' + esc(l.url) +
          '" data-name="' + esc(l.text) + '" onclick="netOpen(this.dataset.url,this.dataset.name)"><span class="ri"><svg aria-hidden="true"><use href="#i-page"></use></svg></span><div><b>' +
          esc(l.text) + '</b></div><i>›</i></div>';
      }).join('');
    }
    (m.tables || []).forEach(function (rows) {
      h += '<div class="xg-table-wrap"><table class="xg-table">' +
        rows.slice(0, 100).map(function (row) {
          return '<tr>' + row.map(function (c) { return '<td>' + esc(c) + '</td>'; }).join('') + '</tr>';
        }).join('') + '</table></div>';
    });
    h += netFormHtml(m.forms || [], 'netr-');
    if (!links.length && !(m.tables || []).length && !(m.forms || []).length) {
      h += '<div class="tip" style="white-space:pre-wrap">' +
        esc((m.text || '校方没有返回可显示内容').slice(0, 1500)) + '</div>';
    }
    h += '</div>';
    setPayStepHeader(m.title || '校方返回', '核对结果；支付仍走最后一步', '结果', 2);
    payStepBox().innerHTML = h;
    S.net.pendingForm = null;
  } catch (e) {
    toast('提交失败：' + e.message);
  } finally { loading(false); }
}
function netSubmitFeeOrder() {
  const selected = [];
  document.querySelectorAll('#netFeeList input[name="ids"]').forEach(function (cb) {
    if (cb.checked) {
      const item = (S.net.current && S.net.current.items || []).filter(function (x) {
        return String(x.id) === String(cb.value);
      })[0];
      selected.push({ id: cb.value, amount: cb.getAttribute('data-amount') || '0',
        name: item ? item.name : '缴费项目' });
    }
  });
  if (!selected.length) { toast('请选择至少一个缴费项目'); return; }
  const total = selected.reduce(function (a, x) { return a + Number(x.amount); }, 0);
  S.net.fee = { items: selected, total: total,
    jflb: ($('netJflb') || {}).value || S.net.jflb || '01' };
  renderNetFeeConfirm();
}
function renderNetFeeConfirm() {
  const fee = S.net.fee, box = payStepBox();
  if (!fee || !box) return;
  setPayStepHeader('确认缴费', '核对项目与金额', '2 / 2', 2);
  const u = (S.net.data && S.net.data.user) || {};
  let h = '<div class="pay-step-card"><h3>缴费确认单</h3>' +
    '<div class="pay-step-identity"><span class="ri"><svg aria-hidden="true"><use href="#i-user"></use></svg></span><div><b class="secret">' +
    esc(u.name || payName()) + '</b><small class="secret">' +
    esc(maskAccount(u.sid || payAccount())) + '</small></div></div>' +
    '<div class="pay-step-items">' + fee.items.map(function (x) {
      return '<div class="pay-step-item"><span>' + esc(x.name) + '</span><b>¥' +
        money(x.amount) + '</b></div>';
    }).join('') + '</div>' +
    '<div class="pay-step-total"><span>合计</span><b class="secret">¥' + money(fee.total) + '</b></div>' +
    '<label class="pay-step-check"><input id="netFeeConfirm" type="checkbox"> ' +
    '我已核对姓名、学号和项目金额</label>' +
    '<div class="pay-step-actions"><button class="btn pri" id="netFeeConfirmBtn" disabled ' +
    'onclick="netConfirmFeeOrder()">确认并生成校方订单</button>' +
    '<button class="btn" onclick="netOpen(S.net.current.url,S.net.current.title,true)">返回项目</button></div>' +
    '<div class="pay-step-note">这一步只生成校方待支付订单；生成后会进入校方订单确认页，最后一步才打开收银台。</div></div>';
  box.innerHTML = h;
  const cb = $('netFeeConfirm'), btn = $('netFeeConfirmBtn');
  if (cb && btn) cb.onchange = function () { btn.disabled = !cb.checked; };
}
async function netConfirmFeeOrder() {
  const fee = S.net.fee;
  if (!fee || !fee.items.length) return;
  const cb = $('netFeeConfirm');
  if (!cb || !cb.checked) { toast('请先核对姓名、学号和项目金额'); return; }
  loading(true, '正在生成校方订单…');
  try {
    let body = 'jflb=' + encodeURIComponent(fee.jflb || '01');
    fee.items.forEach(function (x) {
      body += '&ids=' + encodeURIComponent(x.id) + '&jfje=' + encodeURIComponent(money(x.amount));
    });
    const r = await http('POST', NET_BASE + '/REDACTED_API_PATH',
      { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest',
        'Referer': NET_BASE + '/REDACTED_API_PATH', 'User-Agent': NET_UA }, body, false);
    let j = null;
    try { j = JSON.parse(r.body || '{}'); } catch (e) {}
    if (!j || String(j.Code) !== '1' || !j.Msg) {
      throw new Error((j && j.Msg) || '校方没有返回订单号');
    }
    const po = netParseOrder(j.Msg);
    toast('订单已生成');
    // 直接进入校方收银台：?MAC=... 必须原样保留，不能再整串编码。
    await netOpenPreview(po.order, po.mac);
  } catch (e) {
    const box = payStepBox();
    if (box) {
      const tip = document.createElement('div');
      tip.className = 'tip';
      tip.style.color = '#b46a00';
      tip.textContent = e.message;
      box.insertBefore(tip, box.firstChild);
    }
    toast('提交订单失败：' + e.message);
  } finally { loading(false); }
}
