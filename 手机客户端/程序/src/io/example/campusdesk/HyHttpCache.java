package io.example.campusdesk;

import android.content.Context;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

/**
 * 弱网/断网时的只读响应缓存。
 *
 * 只存 H5 已成功拿到的 GET 响应体，不参与登录、支付、洗浴写操作；
 * 缓存按账号 scope 隔离，登出/换号不会串数据。
 */
final class HyHttpCache {
    private static final long MAX_BODY = 2L * 1024 * 1024;
    private static final int MAX_FILES = 80;
    private static final long MAX_TOTAL = 12L * 1024 * 1024;

    private HyHttpCache() {}

    private static File dir(Context c) {
        File d = new File(c.getCacheDir(), "hy-http-cache");
        if (!d.isDirectory()) d.mkdirs();
        return d;
    }

    private static String key(String scope, String url) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest((String.valueOf(scope) + "\n" + String.valueOf(url))
                    .getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(d.length * 2);
            for (byte b : d) {
                int v = b & 0xff;
                if (v < 16) sb.append('0');
                sb.append(Integer.toHexString(v));
            }
            return sb.toString();
        } catch (Throwable t) {
            return Integer.toHexString((String.valueOf(scope) + "\n" + String.valueOf(url)).hashCode());
        }
    }

    static synchronized void put(Context c, String scope, String url, String body) {
        if (c == null || body == null || body.length() == 0) return;
        if (body.length() > MAX_BODY || url == null || url.length() == 0) return;
        File f = new File(dir(c), key(scope, url));
        File tmp = new File(f.getAbsolutePath() + ".tmp");
        try {
            FileOutputStream out = new FileOutputStream(tmp);
            try {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            } finally {
                out.close();
            }
            if (f.exists()) f.delete();
            if (!tmp.renameTo(f)) {
                tmp.delete();
                return;
            }
            cleanup(c);
        } catch (Throwable t) {
            try { tmp.delete(); } catch (Throwable ignored) {}
        }
    }

    /** 原生条件 GET 的元数据：ETag / Last-Modified / Content-Type。 */
    static synchronized void putMeta(Context c, String scope, String url,
                                     String etag, String lastModified, String type) {
        if (c == null || url == null || url.length() == 0) return;
        File f = new File(dir(c), key(scope, url));
        File mf = new File(f.getAbsolutePath() + ".meta");
        File tmp = new File(mf.getAbsolutePath() + ".tmp");
        try {
            JSONObject meta = new JSONObject();
            meta.put("etag", etag == null ? "" : etag);
            meta.put("lastModified", lastModified == null ? "" : lastModified);
            meta.put("type", type == null ? "" : type);
            meta.put("at", System.currentTimeMillis());
            FileOutputStream out = new FileOutputStream(tmp);
            try {
                out.write(meta.toString().getBytes(StandardCharsets.UTF_8));
            } finally {
                out.close();
            }
            if (mf.exists()) mf.delete();
            if (!tmp.renameTo(mf)) tmp.delete();
        } catch (Throwable t) {
            try { tmp.delete(); } catch (Throwable ignored) {}
        }
    }

    static synchronized JSONObject getMeta(Context c, String scope, String url) {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", false);
            if (c == null || url == null || url.length() == 0) return out;
            File f = new File(dir(c), key(scope, url));
            File mf = new File(f.getAbsolutePath() + ".meta");
            if (!mf.isFile() || mf.length() <= 0 || mf.length() > 16384) return out;
            byte[] buf = new byte[(int) mf.length()];
            FileInputStream in = new FileInputStream(mf);
            try {
                int off = 0;
                while (off < buf.length) {
                    int n = in.read(buf, off, buf.length - off);
                    if (n <= 0) break;
                    off += n;
                }
                if (off <= 0) return out;
            } finally {
                in.close();
            }
            JSONObject meta = new JSONObject(new String(buf, StandardCharsets.UTF_8));
            out.put("ok", true);
            out.put("etag", meta.optString("etag", ""));
            out.put("lastModified", meta.optString("lastModified", ""));
            out.put("type", meta.optString("type", ""));
            out.put("at", meta.optLong("at", 0));
        } catch (Throwable t) {
            try { out.put("ok", false); } catch (Throwable ignored) {}
        }
        return out;
    }

    static synchronized JSONObject get(Context c, String scope, String url) {
        JSONObject out = new JSONObject();
        try {
            // 缓存未命中是正常结果，不是原生调用失败。以前这里返回 ok=false，
            // 会让 JS 桥把每一次首次请求/缓存淘汰都记成 high 级 native 错误。
            out.put("ok", true);
            out.put("hit", false);
            out.put("body", "");
            if (c == null || url == null || url.length() == 0) return out;
            File f = new File(dir(c), key(scope, url));
            if (!f.isFile() || f.length() <= 0 || f.length() > MAX_BODY) return out;
            FileInputStream in = new FileInputStream(f);
            byte[] buf;
            try {
                buf = new byte[(int) f.length()];
                int off = 0;
                while (off < buf.length) {
                    int n = in.read(buf, off, buf.length - off);
                    if (n <= 0) break;
                    off += n;
                }
                if (off <= 0) return out;
                if (off < buf.length) buf = Arrays.copyOf(buf, off);
            } finally {
                in.close();
            }
            out.put("hit", true);
            out.put("body", new String(buf, StandardCharsets.UTF_8));
            out.put("at", f.lastModified());
            out.put("age", Math.max(0, System.currentTimeMillis() - f.lastModified()));
        } catch (Throwable t) {
            try {
                out.put("ok", true);
                out.put("hit", false);
                out.put("body", "");
            } catch (Throwable ignored) {}
        }
        return out;
    }

    static synchronized void clear(Context c) {
        try {
            File[] files = dir(c).listFiles();
            if (files == null) return;
            for (File f : files) {
                try { f.delete(); } catch (Throwable ignored) {}
            }
        } catch (Throwable ignored) {}
    }

    private static void cleanup(Context c) {
        try {
            File[] files = dir(c).listFiles();
            if (files == null) return;
            List<File> list = new ArrayList<>();
            long total = 0;
            for (File f : files) {
                if (!f.isFile()) continue;
                // .meta 跟着正文走，不单独计入文件数和大小。
                if (f.getName().endsWith(".meta")) continue;
                list.add(f);
                total += f.length();
            }
            if (list.size() <= MAX_FILES && total <= MAX_TOTAL) return;
            list.sort(new Comparator<File>() {
                @Override public int compare(File a, File b) {
                    return Long.compare(a.lastModified(), b.lastModified());
                }
            });
            int drop = Math.max(0, list.size() - MAX_FILES);
            long remain = total;
            for (int i = 0; i < list.size(); i++) {
                if (i < drop || remain > MAX_TOTAL) {
                    File victim = list.get(i);
                    remain -= victim.length();
                    try { victim.delete(); } catch (Throwable ignored) {}
                    try { new File(victim.getAbsolutePath() + ".meta").delete(); }
                    catch (Throwable ignored) {}
                }
            }
        } catch (Throwable ignored) {}
    }
}
