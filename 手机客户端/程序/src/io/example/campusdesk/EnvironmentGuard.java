package io.example.campusdesk;

import android.content.Context;

import org.json.JSONObject;

/**
 * 源码展示版：原始运行环境/反调试/反 Hook 检测实现已删除。
 *
 * 保留这个类和方法签名，供上层了解“这里曾经有一个环境检查入口”，
 * 但不再扫描 Root、调试器、Frida/Xposed 或模拟器。
 */
final class EnvironmentGuard {
    private EnvironmentGuard() {}

    static void prefetch(Context ctx) {
        /* 源码展示版：不执行环境预检。 */
    }

    static synchronized JSONObject status(Context ctx) {
        try {
            return new JSONObject()
                    .put("ok", true)
                    .put("risk", false)
                    .put("redacted", true)
                    .put("msg", "源码展示版已删除运行环境检测");
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    static String findHookArtifact() {
        return "";
    }
}
