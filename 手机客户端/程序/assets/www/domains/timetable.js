/* 校园事务台 · Domain / Timetable
 *
 * 课表域纯逻辑：教学周计算、周日期范围、网格 HTML 的 LRU 缓存。
 * 不生成业务 DOM、不读 S、不请求接口；应用层只负责把结果拼进页面。
 */
(function () {
  'use strict';

  var HY = window.HY = window.HY || {};
  HY.domains = HY.domains || {};

  // 返回 { week, start }；week1 必须是 YYYY-MM-DD，非周一自动回退到周一。
  function currentWeek(week1, total, today) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(week1 || ''));
    if (!m) return null;
    var start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (isNaN(start.getTime())) return null;
    start.setHours(0, 0, 0, 0);
    while (start.getDay() !== 1) start.setDate(start.getDate() - 1);
    var d = today ? new Date(today.getTime()) : new Date();
    d.setHours(0, 0, 0, 0);
    var cur = Math.floor((d - start) / 86400000 / 7) + 1;
    var t = Number(total || cur) || cur;
    cur = Math.max(1, Math.min(t, cur));
    return { week: cur, start: start };
  }

  // 指定周的 7 个日期（M/D），base 为任意一天，cur 为当前教学周。
  function weekDates(base, cur, show) {
    var out = [];
    if (!base) return out;
    var b = new Date(base.getTime());
    var w = Number(show);
    var c = Number(cur);
    if (!isFinite(w)) w = c;
    var monday = new Date(b.getTime());
    monday.setDate(b.getDate() - ((b.getDay() + 6) % 7) + (w - c) * 7);
    for (var i = 0; i < 7; i++) {
      var d = new Date(monday.getTime() + i * 86400000);
      out.push((d.getMonth() + 1) + '/' + d.getDate());
    }
    return out;
  }

  // 按“根键”失效的 LRU：根键包含课表对象、当前周、今天；
  // 预取下一周不会把上一周清掉。容量固定 8 周。
  function createCache(limit) {
    var cap = Number(limit) || 8;
    var map = new Map();
    var root = '';
    return {
      get size() { return map.size; },
      root: function (r) {
        var k = String(r || '');
        if (k !== root) { root = k; map.clear(); }
      },
      get: function (k) {
        var key = String(k);
        var hit = map.get(key);
        if (hit !== undefined) {
          map.delete(key);
          map.set(key, hit);
        }
        return hit;
      },
      set: function (k, v) {
        map.set(String(k), v);
        while (map.size > cap) map.delete(map.keys().next().value);
        return v;
      },
      delete: function (k) { return map.delete(String(k)); },
      clear: function () { map.clear(); root = ''; }
    };
  }

  HY.domains.timetable = {
    currentWeek: currentWeek,
    weekDates: weekDates,
    createCache: createCache
  };
})();
