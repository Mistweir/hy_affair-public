package io.example.campusdesk;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/**
 * BLE 命令串行队列（内存态，不落盘、跨进程不重放）。
 *
 * 只给 JS 显式 enqueue 的命令用；开阀/关阀/计费这类命令仍必须由 JS
 * 同步执行并拿到结果，不能后台重放。队列只保证同一时刻只有一个
 * GATT 写操作，避免并发写把协议时序打乱。
 */
final class BleCommandQueue {
    private static final String TAG = "BleCmdQueue";
    private static final int MAX_PENDING = 20;
    private static final int MAX_DONE = 20;

    private static BleCommandQueue instance;

    private final Context app;
    private final Object lock = new Object();
    private final ArrayDeque<JSONObject> pending = new ArrayDeque<>();
    private final ArrayDeque<JSONObject> done = new ArrayDeque<>();
    private final List<String> recentKeys = new ArrayList<>();
    private Thread worker;
    private volatile boolean running;
    private int seq = 0;
    private long lastErrorAt = 0;
    private String lastError = "";

    private BleCommandQueue(Context c) {
        this.app = c.getApplicationContext();
    }

    static synchronized BleCommandQueue get(Context c) {
        if (instance == null) instance = new BleCommandQueue(c);
        return instance;
    }

    JSONObject enqueue(String hex, boolean noResponse, int timeoutMs,
                       String idempotencyKey, String purpose) throws Exception {
        /* 源码开放包：BLE 命令队列写入已删除。 */
        try { return new JSONObject().put("ok", false)
                .put("msg", "源码开放包已删除 BLE 命令队列写入"); }
        catch (Exception e) { return new JSONObject(); }
    }

    JSONObject state() {
        JSONObject out = new JSONObject();
        synchronized (lock) {
            try {
                JSONArray arr = new JSONArray();
                for (JSONObject it : done) arr.put(it);
                out.put("ok", true).put("pending", pending.size())
                        .put("done", arr)
                        .put("lastErrorAt", lastErrorAt)
                        .put("lastError", lastError);
            } catch (Throwable ignored) {}
        }
        return out;
    }

    private void ensureWorker() {
        synchronized (lock) {
            if (running) return;
            running = true;
            worker = new Thread(new Runnable() {
                @Override public void run() {
                    while (running) {
                        JSONObject it;
                        synchronized (lock) {
                            it = pending.pollFirst();
                        }
                        if (it == null) {
                            try { Thread.sleep(500L); } catch (InterruptedException e) {
                                return;
                            }
                            continue;
                        }
                        JSONObject res = new JSONObject();
                        try {
                            JSONObject r = BleShower.get(app).write(
                                    it.optString("hex"),
                                    it.optBoolean("noResponse"),
                                    it.optInt("timeoutMs"));
                            res.put("id", it.optInt("id"))
                                    .put("key", it.optString("key"))
                                    .put("purpose", it.optString("purpose"))
                                    .put("ok", r == null || r.optBoolean("ok", true))
                                    .put("result", r == null ? new JSONObject() : r);
                        } catch (Throwable t) {
                            lastErrorAt = System.currentTimeMillis();
                            lastError = t.getClass().getSimpleName();
                            try {
                                res.put("id", it.optInt("id"))
                                        .put("key", it.optString("key"))
                                        .put("purpose", it.optString("purpose"))
                                        .put("ok", false)
                                        .put("msg", String.valueOf(t.getMessage()));
                            } catch (Throwable ignored) {}
                            Log.w(TAG, "write failed", t);
                        }
                        synchronized (lock) {
                            done.addLast(res);
                            while (done.size() > MAX_DONE) done.removeFirst();
                        }
                    }
                }
            }, "hy-ble-queue");
            worker.setDaemon(true);
            worker.start();
        }
    }
}
