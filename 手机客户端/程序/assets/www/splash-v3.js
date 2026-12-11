/* V3 山河入卷 · 启动覆盖层控制 + 自定义照片（仅保存在本机） */
(function () {
  var el = document.getElementById('hySplash3');
  if (!el) return;
  var skip = document.getElementById('hySplash3Skip');
  var timers = [];
  var finished = false;
  var MODE_KEY = 'hy_splash_mode_v1';
  var PHOTO_KEY = 'hy_splash_photo_v1';
  var RECENT_KEY = 'hy_splash_quote_recent_v1';
  var LEGACY_HISTORY_KEY = 'hy_splash_quote_history_v1';
  // 每次开机都要换一句；优先避开最近 7 天，硬保证最近 3 天不重复。
  var RECENT_DAYS = 7;
  var MIN_DAYS = 3;
  var MAX_RECENT = 300;
  var currentQuote = null;
  var lumaToken = 0;

  var FALLBACK_QUOTE = { id: 'W4', cat: 'warm', text: '慢一点没关系，方向对就好。', source: '校园日常' };
  var CATS = ['ancient', 'classic', 'warm'];
  var WEIGHTS = {
    morning: { ancient: 40, classic: 45, warm: 15 },
    day: { ancient: 45, classic: 45, warm: 10 },
    evening: { ancient: 30, classic: 45, warm: 25 },
    night: { ancient: 20, classic: 55, warm: 25 }
  };

  function clearTimers() {
    timers.forEach(function (t) { clearTimeout(t); });
    timers = [];
  }

  function readJson(key, fallback) {
    try {
      var raw = HY.store.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function writeJson(key, value) {
    try { HY.store.setItem(key, JSON.stringify(value)); return true; }
    catch (e) { return false; }
  }

  function photoUrl() {
    try {
      var mode = HY.store.getItem(MODE_KEY) || 'default';
      var url = HY.store.getItem(PHOTO_KEY) || '';
      return mode === 'photo' && url ? url : '';
    } catch (e) { return ''; }
  }

  function quoteData() {
    return (window.HY_SPLASH_QUOTES && typeof window.HY_SPLASH_QUOTES === 'object')
      ? window.HY_SPLASH_QUOTES : {};
  }

  function hashStr(s) {
    var h = 2166136261;
    s = String(s || '');
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function slotOfHour(h) {
    if (h >= 5 && h < 9) return 'morning';
    if (h >= 9 && h < 17) return 'day';
    if (h >= 17 && h < 21) return 'evening';
    return 'night';
  }

  function poolFor(cat) {
    var d = quoteData();
    return (d[cat] && d[cat].length) ? d[cat] : [];
  }

  function hasFresh(pool, used) {
    for (var i = 0; i < pool.length; i++) {
      if (!used[pool[i].id]) return true;
    }
    return false;
  }

  // 固定权重由应用决定；用户不能改类别，也不能换句。
  // 某类最近七天都用过时直接让位，避免小类别（温馨关切）在三天内重复。
  function REDACTEDCat(seed, hour, used) {
    var w = WEIGHTS[slotOfHour(hour)] || WEIGHTS.day;
    var total = 0, items = [];
    CATS.forEach(function (cat) {
      var pool = poolFor(cat);
      if (!pool.length || !hasFresh(pool, used)) return;
      var weight = Math.max(1, Number(w[cat]) || 0);
      total += weight;
      items.push({ cat: cat, weight: weight });
    });
    if (!items.length) return '';
    var pick = seed % total;
    for (var i = 0; i < items.length; i++) {
      if (pick < items[i].weight) return items[i].cat;
      pick -= items[i].weight;
    }
    return items[items.length - 1].cat;
  }

  function loadRecent() {
    var raw = readJson(RECENT_KEY, null);
    var cutoff = Date.now() - RECENT_DAYS * 86400000;
    var byId = {};
    if (Array.isArray(raw)) {
      raw.forEach(function (e) {
        if (e && e.id && Number(e.at) >= cutoff) {
          byId[e.id] = { id: e.id, cat: e.cat || '', at: Number(e.at) };
        }
      });
    }
    if (!Object.keys(byId).length) {
      // 从 beta.2 的按天历史迁移，避免升级后第一次开机撞上昨天那句。
      var legacy = readJson(LEGACY_HISTORY_KEY, null);
      if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
        Object.keys(legacy).forEach(function (k) {
          var e = legacy[k];
          if (!e || !e.id) return;
          var at = new Date(k + 'T12:00:00').getTime();
          if (isFinite(at) && at >= cutoff) {
            byId[e.id] = { id: e.id, cat: e.cat || '', at: at };
          }
        });
      }
    }
    var out = Object.keys(byId).map(function (k) { return byId[k]; });
    out.sort(function (a, b) { return a.at - b.at; });
    if (out.length > MAX_RECENT) out = out.slice(-MAX_RECENT);
    return out;
  }

  function usedSince(recent, days) {
    var cutoff = Date.now() - days * 86400000;
    var used = {};
    recent.forEach(function (e) {
      if (Number(e.at) >= cutoff) used[e.id] = 1;
    });
    return used;
  }

  // 每次开机都重新抽一句：同一次启动内保持稳定，下一次启动必须换。
  function pickLaunchQuote() {
    if (currentQuote) { renderQuote(currentQuote); return currentQuote; }
    var recent = loadRecent();
    var used7 = usedSince(recent, RECENT_DAYS);
    var used3 = usedSince(recent, MIN_DAYS);
    var now = Date.now();
    var seed = hashStr(String(now) + '|' + photoSeed() + '|' + recent.length);
    var hour = new Date().getHours();
    var cat = REDACTEDCat(seed, hour, used7);
    var fresh = cat ? poolFor(cat).filter(function (q) { return !used7[q.id]; }) : [];
    if (!fresh.length) {
      // 7 天池被用光时退回“三天内不重复”的硬约束。
      cat = REDACTEDCat(seed + 1, hour, used3);
      fresh = cat ? poolFor(cat).filter(function (q) { return !used3[q.id]; }) : [];
    }
    if (!fresh.length) {
      // 极端兜底：至少不能和上一次开机同一句。
      var lastId = recent.length ? recent[recent.length - 1].id : '';
      CATS.some(function (k) {
        fresh = poolFor(k).filter(function (q) { return q.id !== lastId; });
        if (fresh.length) { cat = k; return true; }
        return false;
      });
    }
    if (!fresh.length) { currentQuote = FALLBACK_QUOTE; renderQuote(FALLBACK_QUOTE); return FALLBACK_QUOTE; }
    var q = fresh[seed % fresh.length] || fresh[0];
    recent.push({ id: q.id, cat: q.cat, at: now });
    if (recent.length > MAX_RECENT) recent = recent.slice(-MAX_RECENT);
    writeJson(RECENT_KEY, recent);
    currentQuote = q;
    renderQuote(q);
    return q;
  }

  function photoSeed() {
    var url = photoUrl();
    if (!url) return '0';
    return hashStr(String(url.length) + '|' + url.slice(0, 64) + '|' + url.slice(-64));
  }

  function renderQuote(q) {
    if (!el || !q) return;
    var text = el.querySelector('.custom-quote-text');
    var source = el.querySelector('.custom-quote-source span');
    if (text) text.textContent = q.text || '';
    if (source) source.textContent = q.source || '';
  }

  function quoteForPreview() {
    if (currentQuote) { renderQuote(currentQuote); return currentQuote; }
    return pickLaunchQuote();
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  // 分区采样：顶部品牌、底部语录、最底部状态分别算亮度和方差。
  // 方差越大说明背景越碎越花，文字底衬就加得越重。
  function regionStats(data, w, y0, y1) {
    var sum = 0, sum2 = 0, n = 0;
    var a = Math.floor(y0 * 32), b = Math.ceil(y1 * 32);
    for (var y = a; y < b; y++) {
      for (var x = 0; x < w; x++) {
        var i = (y * w + x) * 4;
        var l = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
        sum += l;
        sum2 += l * l;
        n++;
      }
    }
    var mean = n ? sum / n : 0.5;
    return { mean: mean, sd: n ? Math.sqrt(Math.max(0, sum2 / n - mean * mean)) : 0 };
  }

  function setLumaVars(brightness, topScrim, midScrim, bottomScrim) {
    el.style.setProperty('--hy-photo-brightness', brightness.toFixed(3));
    el.style.setProperty('--hy-top-scrim', topScrim.toFixed(3));
    el.style.setProperty('--hy-mid-scrim', midScrim.toFixed(3));
    el.style.setProperty('--hy-bottom-scrim', bottomScrim.toFixed(3));
  }

  function defaultLuma() {
    setLumaVars(1, 0.62, 0.52, 0.86);
  }

  function applyLuma(url) {
    var token = ++lumaToken;
    defaultLuma();
    if (!url) return;
    var img = new Image();
    img.onload = function () {
      if (token !== lumaToken) return;
      try {
        var c = document.createElement('canvas');
        c.width = 32; c.height = 32;
        var ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, 32, 32);
        var data = ctx.getImageData(0, 0, 32, 32).data;
        var sum = 0, n = 0;
        for (var i = 0; i < data.length; i += 4) {
          sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
          n++;
        }
        var luma = n ? (sum / n) / 255 : 0.5;
        var top = regionStats(data, 32, 0, 0.26);
        var quote = regionStats(data, 32, 0.56, 0.88);
        var foot = regionStats(data, 32, 0.86, 1);
        var brightness = clamp(1 + (0.46 - luma) * 0.55, 1, 1.14);
        // 不用矩形底板，改用整屏渐变：顶部和底部自然压暗，中间保持照片原亮度。
        var topScrim = clamp(0.38 + top.mean * 0.45 + top.sd * 0.40, 0.38, 0.82);
        var midScrim = clamp(0.30 + quote.mean * 0.30 + quote.sd * 0.55, 0.30, 0.62);
        var bottomScrim = clamp(0.62 + Math.max(quote.mean, foot.mean) * 0.28
          + Math.max(quote.sd, foot.sd) * 0.20, 0.62, 0.96);
        setLumaVars(brightness, topScrim, midScrim, bottomScrim);
      } catch (e) {
        if (token === lumaToken) defaultLuma();
      }
    };
    img.onerror = function () {
      if (token === lumaToken) defaultLuma();
    };
    img.src = url;
  }

  function applyPhoto() {
    var url = photoUrl();
    var photo = el.querySelector('.photo');
    if (!photo) return;
    if (url) {
      el.classList.add('has-photo');
      photo.style.backgroundImage = 'url("' + url + '")';
      if (!currentQuote) pickLaunchQuote();
      applyLuma(url);
    } else {
      el.classList.remove('has-photo');
      photo.style.backgroundImage = '';
      currentQuote = null;
      applyLuma('');
    }
  }

  function finish() {
    if (finished) return;
    finished = true;
    clearTimers();
    // 先把正式页面放出来，但启动页仍然完整盖在上面；等首页真正完成一次绘制，
    // 再淡出。这样绝不会在中间露出深蓝/米色空屏。
    try { document.body.classList.add('app-ready'); } catch (e) {}
    try { if (window.Android && Android.bootMark) Android.bootMark('appReady'); } catch (e) {}
    try { if (window.Android && Android.bootSnapshotHide) Android.bootSnapshotHide(); } catch (e) {}
    timers.push(setTimeout(function () {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          el.classList.add('exit');
          timers.push(setTimeout(function () {
            el.classList.add('done');
            try {
              document.dispatchEvent(new Event('hy-splash-done'));
            } catch (e) {}
          }, 520));
        });
      });
    }, 120));
  }

  // 正式内容还没画出来时不要撤掉启动页，否则会露出一片空白米色页面。
  function appReady() {
    try {
      var gate = document.getElementById('privacyConsent');
      if (gate && gate.offsetParent !== null) return true;
      var on = document.querySelector('.page.on');
      if (!on) return false;
      if (on.id === 'page-bottle') return true;
      return (on.textContent || '').trim().length >= 24;
    } catch (e) { return true; }
  }
  function finishWhenReady(n) {
    if (finished) return;
    if (appReady() || n >= 12) { finish(); return; }
    timers.push(setTimeout(function () { finishWhenReady(n + 1); }, 150));
  }

  function play() {
    clearTimers();
    finished = false;
    el.classList.remove('play', 'exit', 'done');
    applyPhoto();
    // 自动化浏览器（navigator.webdriver）不阻塞测试；?splash=1 可强制播放
    var force = /[?&]splash=1(?:&|$)/.test(location.search);
    if (navigator.webdriver && !force) {
      finished = true;
      el.classList.add('done');
      try { document.dispatchEvent(new Event('hy-splash-done')); } catch (e) {}
      return;
    }
    void el.offsetWidth;
    el.classList.add('play');
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    timers.push(setTimeout(function () { finishWhenReady(0); }, reduce ? 1200 : 2400));
  }

  function setPhoto(url) {
    try {
      if (url) {
        HY.store.setItem(PHOTO_KEY, String(url));
        HY.store.setItem(MODE_KEY, 'photo');
      } else {
        HY.store.removeItem(PHOTO_KEY);
        HY.store.setItem(MODE_KEY, 'default');
      }
      applyPhoto();
      return true;
    } catch (e) {
      return false;
    }
  }

  if (skip) skip.addEventListener('click', finish);
  applyPhoto();
  window.HY_Splash3 = {
    play: play,
    finish: finish,
    setPhoto: setPhoto,
    applyPhoto: applyPhoto,
    photoUrl: photoUrl,
    quoteForPreview: quoteForPreview,
    currentQuote: function () { return currentQuote || quoteForPreview(); }
  };
  play();
})();
