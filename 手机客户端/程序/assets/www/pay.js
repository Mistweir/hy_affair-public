/* 源码开放包：缴费业务流程、字段结构、会话框架与支付适配已删除。
 * 只保留页面入口所需的空壳，不包含任何真实请求。 */
(function () {
    'use strict';

    function render(boxId, text) {
        var box = document.getElementById(boxId);
        if (box) box.innerHTML = '<div class="empty"><b>缴费功能已移除</b><p>' + text + '</p></div>';
    }

    window.__hyPayReady = true;
    window.onPayPage = function () {
        render('payBox', '缴费业务流程、字段结构与会话框架不在源码开放包中。');
    };
    window.openPayRecords = function () {
        window.onPayPage();
    };
})();
