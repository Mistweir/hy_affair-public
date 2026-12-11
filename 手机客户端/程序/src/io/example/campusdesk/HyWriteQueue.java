package io.example.campusdesk;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * 安全写的持久队列（仅遥测/使用事件/公示缓存这类可重复提交的写）。
 *
 * 支付、洗浴开关阀、饮水等资金/设备写操作绝不能走这里：
 * 失败必须让用户看到并保持 fail-closed，不能后台偷偷重放。
 * 每条请求必须带 idempotency key；同 key 只保留一条。
 */
final class HyWriteQueue {
    private static final String TAG = "HyWriteQueue";
    private static final int MAX_ENTRIES = 50;
    private static final long MAX_BODY = 256L * 1024;
    private static final long MAX_AGE_MS = 24L * 60L * 60L * 1000L;
    private static final String[] ALLOWED_PATHS = {
            "/REDACTED_API_PATH",
            "/REDACTED_API_PATH",
            "/REDACTED_API_PATH",
            "/REDACTED_API_PATH",
    };

    interface Sender {
        JSONObject send(String method, String url, JSONObject headers, String body)
                throws Exception;
    }

    private static HyWriteQueue instance;

    private final Context app;
    private volatile Sender sender;
    private final File file;
    private final Object lock = new Object();
    private final JSONArray items = new JSONArray();
    private Thread worker;
    private volatile boolean running;
    private volatile long lastErrorAt;
    private volatile String lastError = "";

    private HyWriteQueue(Context c, Sender sender) {
        this.app = c.getApplicationContext();
        this.sender = sender;
        this.file = new File(app.getFilesDir(), "hy-write-queue.json");
        load();
    }

    static synchronized HyWriteQueue start(Context c, Sender sender) {
        if (instance == null) instance = new HyWriteQueue(c, sender);
        else instance.sender = sender;
        instance.ensureWorker();
        return instance;
    }

    static synchronized HyWriteQueue get() { return instance; }

    JSONObject enqueue(String method, String url, JSONObject headers, String body,
                       String idempotencyKey) throws Exception {
        JSONObject out = new JSONObject();
        String m = method == null ? "POST" : method.toUpperCase();
        if (!"POST".equals(m) && !"PUT".equals(m) && !"PATCH".equals(m)) {
            return out.put("ok", false).put("msg", "只接受安全写方法");
        }
        if (!allowed(url)) {
            return out.put("ok", false).put("msg", "该地址不允许排队");
        }
        String key = idempotencyKey == null ? "" : idempotencyKey.trim();
        if (key.length() < 12 || key.length() > 96
                || !key.matches("[0-9A-Za-z_.:-]+")) {
            return out.put("ok", false).put("msg", "缺少有效的幂等键");
        }
        String payload = body == null ? "" : body;
        if (payload.length() > MAX_BODY) {
            return out.put("ok", false).put("msg", "请求体过大");
        }
        synchronized (lock) {
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it != null && key.equals(it.optString("id"))) {
                    return out.put("ok", true).put("queued", items.length())
                            .put("deduped", true);
                }
            }
            if (items.length() >= MAX_ENTRIES) {
                // 丢最老的一条，避免本地无限增长。
                items.remove(0);
            }
            JSONObject it = new JSONObject();
            it.put("id", key);
            it.put("method", m);
            it.put("url", url);
            it.put("headers", headers == null ? new JSONObject() : headers);
            it.put("body", payload);
            it.put("attempts", 0);
            it.put("nextAt", System.currentTimeMillis() + 1500L);
            it.put("createdAt", System.currentTimeMillis());
            items.put(it);
            saveLocked();
            out.put("ok", true).put("queued", items.length()).put("deduped", false);
        }
        ensureWorker();
        return out;
    }

    JSONObject state() {
        JSONObject out = new JSONObject();
        synchronized (lock) {
            long oldest = 0;
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null) continue;
                long at = it.optLong("createdAt", 0);
                if (oldest == 0 || (at > 0 && at < oldest)) oldest = at;
            }
            try {
                out.put("ok", true).put("pending", items.length())
                        .put("oldestAt", oldest)
                        .put("lastErrorAt", lastErrorAt)
                        .put("lastError", lastError);
            } catch (Throwable ignored) {}
        }
        return out;
    }

    private boolean allowed(String url) {
        try {
            java.net.URL u = new java.net.URL(String.valueOf(url));
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase();
            if (!(host.equals("app.invalid") || host.endsWith(".app.invalid"))) return false;
            String path = u.getPath() == null ? "" : u.getPath();
            for (String p : ALLOWED_PATHS) {
                if (path.equals(p) || path.startsWith(p + "/")) return true;
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private void ensureWorker() {
        synchronized (lock) {
            if (running) return;
            running = true;
            worker = new Thread(new Runnable() {
                @Override public void run() {
                    while (running) {
                        try { drain(); } catch (Throwable t) { Log.w(TAG, "drain", t); }
                        try { Thread.sleep(15000L); } catch (InterruptedException e) {
                            return;
                        }
                    }
                }
            }, "hy-write-queue");
            worker.setDaemon(true);
            worker.start();
        }
    }

    private void drain() {
        List<JSONObject> due = new ArrayList<>();
        long now = System.currentTimeMillis();
        synchronized (lock) {
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null) continue;
                if (it.optLong("createdAt", now) + MAX_AGE_MS < now) {
                    items.remove(i);
                    i--;
                    continue;
                }
                if (it.optLong("nextAt", 0) <= now) due.add(it);
            }
            if (!due.isEmpty()) saveLocked();
        }
        for (JSONObject it : due) {
            String id = it.optString("id", "");
            try {
                JSONObject res = sender.send(it.optString("method", "POST"),
                        it.optString("url", ""), it.optJSONObject("headers"),
                        it.optString("body", ""));
                int status = res == null ? 0 : res.optInt("status", 0);
                if (res != null && res.optBoolean("ok", false) && status >= 200 && status < 300) {
                    remove(id);
                    continue;
                }
                if (status >= 400 && status < 500 && status != 408 && status != 425
                        && status != 429) {
                    remove(id); // 业务拒绝，重试也不会成功
                    continue;
                }
                retryLater(id, status == 0 ? "network" : ("http " + status));
            } catch (Throwable t) {
                retryLater(id, t.getClass().getSimpleName() + ":" + t.getMessage());
            }
        }
    }

    private void remove(String id) {
        synchronized (lock) {
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it != null && id.equals(it.optString("id"))) {
                    items.remove(i);
                    saveLocked();
                    return;
                }
            }
        }
    }

    private void retryLater(String id, String why) {
        synchronized (lock) {
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null || !id.equals(it.optString("id"))) continue;
                int n = it.optInt("attempts", 0) + 1;
                try {
                    it.put("attempts", n);
                    long base = 30000L;
                    long delay = Math.min(30L * 60L * 1000L,
                            base * (1L << Math.min(6, n)));
                    it.put("nextAt", System.currentTimeMillis() + delay);
                } catch (Throwable ignored) {}
                lastErrorAt = System.currentTimeMillis();
                lastError = why == null ? "" : why;
                saveLocked();
                return;
            }
        }
    }

    private void load() {
        try {
            if (!file.isFile() || file.length() <= 0) return;
            byte[] buf = new byte[(int) file.length()];
            FileInputStream in = new FileInputStream(file);
            try {
                int off = 0;
                while (off < buf.length) {
                    int n = in.read(buf, off, buf.length - off);
                    if (n <= 0) break;
                    off += n;
                }
            } finally {
                in.close();
            }
            JSONArray arr = new JSONArray(new String(buf, StandardCharsets.UTF_8));
            synchronized (lock) {
                for (int i = 0; i < arr.length() && items.length() < MAX_ENTRIES; i++) {
                    JSONObject it = arr.optJSONObject(i);
                    if (it != null && allowed(it.optString("url", ""))) items.put(it);
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "load", t);
        }
    }

    private void saveLocked() {
        File tmp = new File(file.getAbsolutePath() + ".tmp");
        try {
            FileOutputStream out = new FileOutputStream(tmp);
            try {
                out.write(items.toString().getBytes(StandardCharsets.UTF_8));
            } finally {
                out.close();
            }
            if (file.exists()) file.delete();
            if (!tmp.renameTo(file)) tmp.delete();
        } catch (Throwable t) {
            try { tmp.delete(); } catch (Throwable ignored) {}
        }
    }
}
