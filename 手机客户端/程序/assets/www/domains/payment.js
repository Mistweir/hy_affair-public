/* 校园事务台 · Domain / Payment
 *
 * 缴费订单对账队列（纯数据域）：
 *  - 只处理订单核对字段，不接触支付凭据；
 *  - 同订单号状态只升不降；
 *  - 30 天/60 条上限，超限与坏数据在入队/读取时修剪。
 *
 * 边界：只依赖 HY.store；不访问 S、DOM、网络、toast、openPage。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};
  HY.domains = HY.domains || {};

  var KEY = 'hy_pay_orders_v1';
  var MAX = 60;
  var TTL = 30 * 86400000;

  function rank(status) {
    var s = String(status || '');
    /* 终态必须高于“待对账”，否则已支付/已退款永远覆盖不了早到的待对账。 */
    if (/已退款|已作废/.test(s)) return 5;
    if (/已入账/.test(s)) return 4;
    if (/已支付/.test(s)) return 3;
    if (/待.*对账/.test(s)) return 2;
    return 0;
  }

  function load(now) {
    var t = Number(now) || Date.now();
    var a = HY.store.getJSON(KEY, []);
    if (!Array.isArray(a)) return [];
    var seen = {};
    var out = [];
    for (var i = 0; i < a.length && out.length < MAX; i++) {
      var x = a[i];
      if (!x || typeof x !== 'object') continue;
      var order = String(x.order || '');
      if (!/^[0-9A-Za-z_-]{6,64}$/.test(order) || seen[order]) continue;
      if (t - Number(x.at || 0) >= TTL) continue;
      seen[order] = 1;
      out.push(x);
    }
    return out;
  }

  function save(list) {
    return HY.store.setJSON(KEY, (list || []).slice(0, MAX));
  }

  function enqueue(kind, rec, now) {
    if (!rec || !rec.order) return null;
    var t = Number(now) || Date.now();
    var order = String(rec.order);
    if (!/^[0-9A-Za-z_-]{6,64}$/.test(order)) return null;
    var item = {
      order: order,
      kind: /^(elec|air)$/.test(String(kind || '')) ? String(kind) : 'other',
      amount: Number(rec.amount) || 0,
      room: String(rec.room || '').slice(0, 80),
      meter: String(rec.meter || rec.guid || '').slice(0, 80),
      query: String(rec.query || '').slice(0, 80),
      status: String(rec.status || '').slice(0, 24),
      gatewayPaid: !!rec.gatewayPaid,
      credited: !!rec.credited,
      balanceBefore: rec.balanceBefore == null ? null : Number(rec.balanceBefore),
      balanceAfter: rec.balanceAfter == null ? null : Number(rec.balanceAfter),
      time: String(rec.time || '').slice(0, 40),
      paidAt: String(rec.paidAt || '').slice(0, 40),
      createdAt: Number(rec.createdAt) || t,
      at: t
    };
    var list = load(t);
    var hit = null;
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].order) === order) { hit = list[i]; break; }
    }
    if (hit) {
      // 晚到的“未支付”不能覆盖已经确认的“已支付/待对账”。
      if (rank(hit.status) > rank(item.status)) item.status = hit.status;
      item.gatewayPaid = item.gatewayPaid || !!hit.gatewayPaid;
      item.credited = item.credited || !!hit.credited;
      if (!item.amount) item.amount = Number(hit.amount) || 0;
      if (!item.room) item.room = hit.room || '';
      if (!item.meter) item.meter = hit.meter || '';
      if (!item.query) item.query = hit.query || '';
      if (!item.time) item.time = hit.time || '';
      if (!item.paidAt) item.paidAt = hit.paidAt || '';
      if (item.balanceBefore == null) item.balanceBefore = hit.balanceBefore;
      if (item.balanceAfter == null) item.balanceAfter = hit.balanceAfter;
      item.createdAt = Math.min(Number(hit.createdAt) || item.createdAt, item.createdAt);
    }
    var out = [item];
    for (var j = 0; j < list.length && out.length < MAX; j++) {
      if (String(list[j].order) !== order) out.push(list[j]);
    }
    save(out);
    return item;
  }

  function removeMany(ids) {
    var drop = ids || {};
    var list = load().filter(function (x) { return !drop[x.order]; });
    save(list);
    return list;
  }

  function prune(now) {
    var list = load(now);
    save(list);
    return list;
  }

  HY.domains.payment = {
    KEY: KEY,
    MAX: MAX,
    TTL: TTL,
    rank: rank,
    queue: {
      load: load,
      save: save,
      enqueue: enqueue,
      removeMany: removeMany,
      prune: prune
    }
  };
})();
