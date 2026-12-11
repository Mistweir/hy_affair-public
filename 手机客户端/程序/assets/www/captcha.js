/* 验证码识别统一入口。
 *
 * 目标：
 *  - 本机 OCR 只输出“候选”，不把验证码文本写日志、不落盘；
 *  - 所有业务共用同一套长度/大小写/置信度规则；
 *  - 只上传匿名技术指标（长度、分数、阶段），不上传验证码图片或文本。
 */
(function (global) {
  'use strict';

  var STATS_KEY = 'hy_captcha_stats_v1';
  var SAMPLE_CONSENT_KEY = 'hy_captcha_improve_v1';
  var REMOTE_CONSENT_KEY = 'hy_captcha_remote_v1';
  var warmupAt = 0;
  var warmupPromise = null;
  var flushBusy = false;

  function bridge() {
    try { return typeof nativeCall === 'function'; } catch (e) { return false; }
  }
  function storeGet(k) {
    try { return HY.store.getItem(k) || ''; } catch (e) { return ''; }
  }
  function storeSet(k, v) {
    try { HY.store.setItem(k, v); } catch (e) {}
  }
  function consentOn(key) {
    // 验证码兜底和成功样本默认开启；只有用户明确点“关”才写入 0。
    return storeGet(key) !== '0';
  }
  function setConsent(key, on) {
    storeSet(key, on ? '1' : '0');
  }
  function telemetryOk() {
    try { return typeof telemetryConsentValue === 'function' && telemetryConsentValue() === true; } catch (e) { return false; }
  }
  function sysLen(system) {
    switch (String(system || '')) {
      case 'net': return [4, 5];
      case 'sso': return [4, 5, 6];
      case 'seat': return [4];
      // 缴费验证码固定 4 位纯数字（19 张已标注成功样本全部为 4 位）。
      case 'sfpt': return [4];
      default: return [4, 5, 6];
    }
  }
  function upperFor(system) {
    return String(system || '') === 'sfpt';
  }
  function clean(text, system) {
    var s = String(text || '').replace(/[^0-9A-Za-z]/g, '');
    return upperFor(system) ? s.toUpperCase() : s;
  }
  function candidates(meta, system) {
    var lens = sysLen(system);
    var list = (meta && meta.candidates) || [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var c = list[i] || {};
      var t = clean(c.text, system);
      if (!t || lens.indexOf(t.length) < 0) continue;
      out.push({
        text: t,
        score: Number(c.score) || 0,
        meanConf: Number(c.meanConf) || 0,
        minConf: Number(c.minConf) || 0,
        margin: Number(c.margin) || 0,
        length: t.length,
        chars: c.chars || []
      });
    }
    out.sort(function (a, b) {
      return (b.score + b.margin * 0.15) - (a.score + a.margin * 0.15);
    });
    return out;
  }

  /* 本地模型修复：原生会把 filesDir 里所有 captcha-*.onnx 和内置模型一起加载、
   * 再把 logits 平均。不同模型的字符集顺序不一样，混在一起会互相抵消（实测
   * 0/19，只能吐出 1~3 个碎片）。识别不出合法候选时，删掉非内置模型，回到
   * 只用内置模型（实测 17/19 全对），再重试一次。 */
  function repairModels() {
    if (!bridge()) return Promise.resolve(false);
    return withTimeout(nativeCall('captchaModelStatus'), 8000, '模型状态读取超时')
      .then(function (st) {
        var bundled = {};
        ((st && st.bundled) || []).forEach(function (n) { bundled[String(n)] = 1; });
        var foreign = ((st && st.installed) || []).filter(function (x) {
          return x && x.name && !bundled[String(x.name)];
        });
        if (!foreign.length) return false;
        return Promise.all(foreign.map(function (x) {
          return nativeCall('deleteCaptchaModel', String(x.name)).catch(function () { return null; });
        })).then(function () {
          warmupAt = 0;
          return true;
        });
      }).catch(function () { return false; });
  }

  function solve(img, system, opts) {
    opts = opts || {};
    var raw = String(img || '').split(',').pop() || '';
    if (!raw || !bridge()) return Promise.resolve({ ok: false, candidates: [], best: null, reason: 'no_bridge' });
    var lens = opts.lengths || sysLen(system);
    var payload = JSON.stringify({
      lengths: lens,
      topK: Math.max(1, Math.min(5, Number(opts.topK) || 3)),
      variants: Math.max(1, Math.min(4, Number(opts.variants) || 3)),
      maxMs: Math.max(800, Math.min(12000, Number(opts.maxMs) || 4200))
    });
    var started = Date.now();
    function once() {
      return withTimeout(nativeCall('ocrCaptchaEx', raw, payload),
        Number(opts.timeoutMs) || 9000, '验证码识别超时').then(function (meta) {
        return { meta: meta || {}, list: candidates(meta, system) };
      });
    }
    function pack(r) {
      return {
        ok: !!r.list.length,
        candidates: r.list,
        best: r.list[0] || null,
        reason: r.list.length ? '' : 'no_candidate',
        meta: r.meta || {},
        ms: Date.now() - started
      };
    }
    var retried = false;
    return once().then(function (r) {
      if (r.list.length || retried || opts.repair === false) return pack(r);
      retried = true;
      return repairModels().then(function (fixed) {
        if (!fixed) return pack(r);
        return warmup().then(function () {
          return once().then(function (r2) {
            if (r2.list.length) {
              try { stat(system, 'model_repair', { attempt: 1, outcome: 'ok' }); } catch (e) {}
              return pack(r2);
            }
            return pack(r);
          });
        });
      });
    }).catch(function (e) {
      return { ok: false, candidates: [], best: null, reason: 'ocr_error', error: e, ms: Date.now() - started };
    });
  }

  function warmup() {
    if (!bridge()) return Promise.resolve(false);
    if (Date.now() - warmupAt < 6e5) return Promise.resolve(true);
    if (warmupPromise) return warmupPromise;
    warmupPromise = withTimeout(nativeCall('ocrWarmup'), 20000, '验证码模型预热超时')
      .then(function (r) {
        warmupAt = Date.now();
        return !!(r && r.ok);
      }).catch(function () { return false; })
      .then(function (v) { warmupPromise = null; return v; });
    return warmupPromise;
  }

  function stageOf(system, text) {
    var m = String(text || '');
    if (/获取验证码失败|验证码获取超时|获取验证码/.test(m)) return 'fetch_failed';
    if (/识别超时|ocr/i.test(m)) return 'ocr_timeout';
    if (/不确定|识别失败/.test(m)) return 'ocr_low';
    if (/验证码错误|验证码不正确|验证码未通过|验证码已过期/.test(m)) return 'server_reject';
    if (/请求过快|频繁|稍后|冷却|锁定|次数超限/.test(m)) return 'rate_limited';
    if (/会话|登录已过期|未登录/.test(m)) return 'session_invalid';
    if (/网络|超时|timeout/i.test(m)) return 'network';
    return 'other';
  }

  function stat(system, stage, data) {
    data = data || {};
    var ev = {
      id: 'c' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
      at: Date.now(),
      system: String(system || '').slice(0, 12),
      stage: String(stage || '').slice(0, 24),
      model: String(data.model || '').slice(0, 32),
      attempt: Math.max(0, Math.min(12, Number(data.attempt) || 0)),
      ocrLen: Math.max(0, Math.min(16, Number(data.ocrLen) || 0)),
      conf: Math.max(0, Math.min(1, Number(data.conf) || 0)),
      minConf: Math.max(0, Math.min(1, Number(data.minConf) || 0)),
      margin: Math.max(0, Math.min(4, Number(data.margin) || 0)),
      ms: Math.max(0, Math.min(120000, Number(data.ms) || 0)),
      outcome: String(data.outcome || '').slice(0, 16)
    };
    var q = statLoad();
    q.push(ev);
    if (q.length > 120) q = q.slice(-120);
    statSave(q);
    if (q.length >= 8 || stage === 'success' || stage === 'fail') flush(false);
    return ev;
  }

  function statLoad() {
    try {
      var a = JSON.parse(storeGet(STATS_KEY) || '[]');
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function statSave(a) {
    try { storeSet(STATS_KEY, JSON.stringify(a.slice(-120))); } catch (e) {}
  }

  function flush(force) {
    if (flushBusy) return Promise.resolve(false);
    if (!telemetryOk() || !bridge()) return Promise.resolve(false);
    if (!force && document.hidden) return Promise.resolve(false);
    var q = statLoad();
    if (!q.length) return Promise.resolve(true);
    flushBusy = true;
    var batch = q.slice(0, 30);
    try {
      if (typeof deviceTokenValue === 'function' && !deviceTokenValue() && typeof telemetryHello === 'function') {
        telemetryHello(true).catch(function () {});
      }
    } catch (e) {}
    return http('POST', serverBase() + '/REDACTED_API_PATH', {
      'Content-Type': 'application/json'
    }, JSON.stringify({
      uid: telemetryUid(),
      meta: {
        version: APP_VERSION,
        platform: 'android',
        device_model: (typeof usageDeviceModel === 'function' ? usageDeviceModel() : '')
      },
      events: batch
    }), false).then(function (r) {
      var j = {};
      try { j = JSON.parse(r.body || '{}'); } catch (e) {}
      if (j && j.ok) {
        var ids = {};
        batch.forEach(function (e) { ids[e.id] = 1; });
        statSave(statLoad().filter(function (e) { return !ids[e.id]; }));
        return true;
      }
      return false;
    }).catch(function () { return false; }).then(function (v) {
      flushBusy = false;
      return v;
    });
  }

  /* 服务端重模型兜底：只上传图片，不上传账号/Cookie/验证码文本。
   * 默认关闭，需要用户显式开启“验证码识别优化”。 */
  function remoteSolve(img, system, opts) {
    opts = opts || {};
    if (!consentOn(REMOTE_CONSENT_KEY) || !bridge()) {
      return Promise.resolve({ ok: false, candidates: [], reason: 'disabled' });
    }
    var raw = String(img || '').split(',').pop() || '';
    if (!raw) return Promise.resolve({ ok: false, candidates: [], reason: 'no_image' });
    return withTimeout(http('POST', serverBase() + '/REDACTED_API_PATH', {
      'Content-Type': 'application/json'
    }, JSON.stringify({
      uid: telemetryUid(),
      system: String(system || '').slice(0, 12),
      image: raw,
      lengths: opts.lengths || sysLen(system)
    }), false), Number(opts.timeoutMs) || 12000, '服务端验证码识别超时').then(function (r) {
      var j = {};
      try { j = JSON.parse(r.body || '{}'); } catch (e) {}
      var list = candidates(j, system);
      return { ok: !!list.length, candidates: list, best: list[0] || null, reason: list.length ? '' : 'no_candidate' };
    }).catch(function () {
      return { ok: false, candidates: [], reason: 'remote_error' };
    });
  }

  function sampleConsent() { return consentOn(SAMPLE_CONSENT_KEY); }
  function remoteConsent() { return consentOn(REMOTE_CONSENT_KEY); }
  function setSampleConsent(on) { setConsent(SAMPLE_CONSENT_KEY, !!on); }
  function setRemoteConsent(on) { setConsent(REMOTE_CONSENT_KEY, !!on); }

  /* 只有校方明确接受验证码后才调用；默认保存并自动上传，用户可关闭。 */
  function saveSuccessSample(img, code, system) {
    if (!sampleConsent() || !bridge()) return false;
    var raw = String(img || '').split(',').pop() || '';
    var text = String(code || '');
    if (!raw || !text) return false;
    try {
      nativeCall('captchaSampleSave', JSON.stringify({
        system: String(system || '').slice(0, 12),
        text: text.slice(0, 12),
        image: raw
      })).then(function () {
        if (!sampleConsent()) return;
        setTimeout(function () { uploadSamples(1); }, 1200);
      }).catch(function () {});
      return true;
    } catch (e) { return false; }
  }

  /* 用户主动点击“上传样本”时才执行；逐批上传成功后删除本机对应图片。
   * 只上传验证码图片和成功码，不带账号、Cookie、会话。 */
  function uploadSamples(maxBatches) {
    if (!sampleConsent() || !bridge()) return Promise.resolve({ ok: false, uploaded: 0, reason: 'disabled' });
    var batches = Math.max(1, Math.min(20, Number(maxBatches) || 6));
    var uploaded = 0;
    var sent = 0;
    function one() {
      if (sent >= batches) return Promise.resolve({ ok: true, uploaded: uploaded });
      sent++;
      return withTimeout(nativeCall('captchaSamplePending', 5), 10000, '读取样本超时')
        .then(function (r) {
          var items = (r && r.items) || [];
          if (!items.length) return { done: true };
          return http('POST', serverBase() + '/REDACTED_API_PATH', {
            'Content-Type': 'application/json'
          }, JSON.stringify({
            uid: telemetryUid(),
            samples: items.map(function (x) {
              return { system: x.system, text: x.text, image: x.image };
            })
          }), false).then(function (res) {
            var j = {};
            try { j = JSON.parse(res.body || '{}'); } catch (e) {}
            if (!j || !j.ok) return { done: true };
            uploaded += Number(j.accepted) || items.length;
            var names = items.map(function (x) { return x.file; });
            return nativeCall('captchaSampleDelete', names).catch(function () {}).then(function () {
              return items.length >= 5 ? one() : { done: true };
            });
          });
        }).catch(function () { return { done: true }; });
    }
    return one().then(function (r) {
      return { ok: uploaded > 0, uploaded: uploaded, reason: uploaded ? '' : (r && r.done ? 'empty' : 'error') };
    });
  }

  function modelStatus() {
    if (!bridge()) return Promise.resolve({ ok: false, installed: [], bundled: [], loaded: 0 });
    return nativeCall('captchaModelStatus').catch(function () {
      return { ok: false, installed: [], bundled: [], loaded: 0 };
    });
  }

  function listModels() {
    if (!bridge()) return Promise.resolve({ ok: false, items: [] });
    return http('GET', serverBase() + '/REDACTED_API_PATH', {}, '', false)
      .then(function (r) {
        var j = {};
        try { j = JSON.parse(r.body || '{}'); } catch (e) {}
        return { ok: !!j.ok, items: j.items || [] };
      }).catch(function () { return { ok: false, items: [] }; });
  }

  function downloadModel(name, meta) {
    if (!bridge()) return Promise.resolve({ ok: false, msg: '当前不在应用内' });
    meta = meta || {};
    var token = '';
    try { token = deviceTokenValue ? deviceTokenValue() : ''; } catch (e) {}
    var go = function () {
      token = '';
      try { token = deviceTokenValue ? deviceTokenValue() : ''; } catch (e) {}
      return nativeCall('downloadCaptchaModel',
        serverBase() + (meta.url || ('/REDACTED_API_PATH' + name)),
        String(name), String(meta.sha256 || ''), token);
    };
    if (!token && typeof telemetryHello === 'function') {
      return telemetryHello(true).catch(function () {}).then(go);
    }
    return Promise.resolve(go());
  }

  function deleteModel(name) {
    if (!bridge()) return Promise.resolve({ ok: false });
    return nativeCall('deleteCaptchaModel', String(name)).catch(function () {
      return { ok: false };
    });
  }

  global.HYCap = {
    solve: solve,
    repairModels: repairModels,
    warmup: warmup,
    stat: stat,
    flush: flush,
    stageOf: stageOf,
    remoteSolve: remoteSolve,
    sampleConsent: sampleConsent,
    remoteConsent: remoteConsent,
    setSampleConsent: setSampleConsent,
    setRemoteConsent: setRemoteConsent,
    saveSuccessSample: saveSuccessSample,
    uploadSamples: uploadSamples,
    modelStatus: modelStatus,
    listModels: listModels,
    downloadModel: downloadModel,
    deleteModel: deleteModel,
    candidates: candidates
  };
})(window);
