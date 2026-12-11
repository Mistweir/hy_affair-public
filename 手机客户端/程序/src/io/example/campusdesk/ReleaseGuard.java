package io.example.campusdesk;

import android.content.Context;

/**
 * 源码开放包：原始发布证书校验、调试器检测和 ptrace 检测实现已删除。
 *
 * 保留方法签名，不再执行启动阻断或签名比对。
 */
final class ReleaseGuard {
    private ReleaseGuard() {}

    static boolean verify(Context ctx) {
        return true;
    }

    static boolean signatureMatches(Context ctx) {
        return true;
    }

    static int tracerPid() {
        return 0;
    }

    static String signatureSha256(Context ctx) {
        return "";
    }
}
