package io.example.campusdesk;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.ArrayList;
import java.util.List;

/**
 * 即时消息：
 *   · 应用在前台时用一条 SSE 长连接（/api/client/push/stream）接收服务器事件；
 *   · 退到后台后关闭长连接，每 60 秒做一次短轮询；
 *   · 本地时间 02:00–05:00 暂停后台轮询；
 *   · 进程被系统清理后，只能依靠 PushPollJob 的 15 分钟兜底。
 *
 * 这里仍然不是前台服务：Android 8+ 的前台服务必须常驻一条通知，
 * 作者明确要求通知栏不能出现任何常驻提示。白名单/自启动只能提高
 * 后台存活率，不能保证；真后台实时需要厂商推送或前台服务。
 */
public class PushService extends Service {

    public static final String PREF = "hy_secure";
    public static final String KEY_UID = "push_uid";
    public static final String KEY_TOKEN = "push_token";
    public static final String KEY_ENABLED = "push_enabled";
    public static final String KEY_SINCE = "push_since";
    public static final String KEY_SEEN = "push_seen";

    private static final String TAG = "HyPush";
    private static final String BASE = "https://app.invalid";
    private static final String STREAM_PATH = "/REDACTED_API_PATH";
    private static final String ALERT_CHANNEL = "student_center_push_v2";
    private static final int MAX_SEEN = 80;
    private static final long FIRST_SYNC_LOOKBACK = 3600L;
    private static final long BG_POLL_MS = 60 * 1000L;
    private static final long JOB_THROTTLE_MS = 55 * 1000L;
    private static final long SSE_CONNECT_TIMEOUT_MS = 12 * 1000L;
    private static final long SSE_READ_TIMEOUT_MS = 45 * 1000L;

    private static final Object WAKE_LOCK = new Object();
    private static final Object EVENT_LOCK = new Object();
    private static volatile boolean running = false;
    private static volatile boolean appForeground = false;
    private static volatile int modeVersion = 0;
    private static volatile HttpURLConnection activeConn = null;
    private static volatile InputStream activeStream = null;
    private static volatile long lastPollAt = 0L;

    private Thread worker;
    private SharedPreferences prefs;

    public static void start(Context ctx) {
        try {
            if (!enabled(ctx)) return;
            if (!notificationsEnabled(ctx)) return;
            ctx.startService(new Intent(ctx, PushService.class));
            wakeWorker();
        } catch (Throwable ignored) {
            // Android 8+ 在后台调用 startService 会抛 IllegalStateException；
            // 这时交给后台任务，不要影响调用方。
        }
    }

    public static void stop(Context ctx) {
        try { ctx.stopService(new Intent(ctx, PushService.class)); } catch (Throwable ignored) {}
        try { PushPollJob.cancel(ctx); } catch (Throwable ignored) {}
        running = false;
        disconnectActive();
        wakeWorker();
    }

    public static void setSession(Context ctx, String uid, String token, boolean enabled) {
        SharedPreferences p = ctx.getSharedPreferences(PREF, MODE_PRIVATE);
        p.edit().putString(KEY_UID, uid == null ? "" : uid)
                .putString(KEY_TOKEN, token == null ? "" : token)
                .putBoolean(KEY_ENABLED, enabled).apply();
        if (enabled) start(ctx);
        else stop(ctx);
        wakeWorker();
    }

    /** 由 MainActivity 的 onResume/onPause 调用，立即切换长连接/后台轮询。 */
    public static void setAppForeground(Context ctx, boolean foreground) {
        if (appForeground != foreground) {
            appForeground = foreground;
            modeVersion++;
        }
        if (foreground) {
            start(ctx);
        } else {
            disconnectActive();
        }
        wakeWorker();
    }

    public static boolean enabled(Context ctx) {
        try {
            return ctx.getSharedPreferences(PREF, MODE_PRIVATE).getBoolean(KEY_ENABLED, false);
        } catch (Throwable e) {
            return false;
        }
    }

    private static boolean notificationsEnabled(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager)
                    ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            return nm != null && nm.areNotificationsEnabled();
        } catch (Throwable e) {
            return false;
        }
    }

    private static void wakeWorker() {
        synchronized (WAKE_LOCK) {
            WAKE_LOCK.notifyAll();
        }
    }

    private static void disconnectActive() {
        InputStream in = activeStream;
        activeStream = null;
        if (in != null) {
            try { in.close(); } catch (Throwable ignored) {}
        }
        HttpURLConnection c = activeConn;
        activeConn = null;
        if (c != null) {
            try { c.disconnect(); } catch (Throwable ignored) {}
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = getSharedPreferences(PREF, MODE_PRIVATE);
        ensureAlertChannel(this);
    }

    /** 只创建“即时消息”通知通道，不再有服务常驻通道。 */
    static void ensureAlertChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < 26) return;
        try {
            NotificationManager nm = (NotificationManager)
                    ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel alert = new NotificationChannel(
                    ALERT_CHANNEL, "即时消息", NotificationManager.IMPORTANCE_HIGH);
            alert.setDescription("定向通知与管理员回复");
            alert.setShowBadge(true);
            alert.enableVibration(true);
            nm.createNotificationChannel(alert);
        } catch (Throwable ignored) {}
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (prefs == null) prefs = getSharedPreferences(PREF, MODE_PRIVATE);
        if (!prefs.getBoolean(KEY_ENABLED, false)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            running = true;
            Log.i(TAG, "service start");
            worker = new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        loop();
                    } catch (Throwable t) {
                        running = false;
                        stopSelf();
                    }
                }
            }, "hy-push");
            worker.setDaemon(true);
            worker.start();
        }
        wakeWorker();
        return START_STICKY;
    }

    private void loop() {
        int backoff = 2;
        boolean sseUnsupported = false;
        while (running) {
            if (!notificationsEnabled(this)) {
                Log.i(TAG, "notifications disabled; stop service");
                stopSelf();
                return;
            }
            String uid = prefs.getString(KEY_UID, "");
            String token = prefs.getString(KEY_TOKEN, "");
            if (uid == null || uid.length() < 8 || token == null || token.length() < 16) {
                waitFor(3000);
                continue;
            }

            if (!appForeground) {
                long now = System.currentTimeMillis();
                if (PushSchedule.isNightAt(now)) {
                    long ms = PushSchedule.millisUntilNightEnd(now);
                    // waitFor 内部会因前后台切换提前返回，这里直接睡到 05:00。
                    waitFor(Math.max(1000L, ms + 1000L));
                    continue;
                }
                long started = System.currentTimeMillis();
                long since = prefs.getLong(KEY_SINCE, 0L);
                if (since <= 0L) since = (started / 1000L) - 10L;
                String seen = prefs.getString(KEY_SEEN, "");
                try {
                    JSONArray events = poll(this, uid, token, since, seen, 0);
                    lastPollAt = System.currentTimeMillis();
                    handleEvents(this, prefs, events);
                    backoff = 5;
                    Log.i(TAG, "background poll ok");
                } catch (PushAuthException e) {
                    Log.w(TAG, "push token rejected; waiting for re-register");
                    waitFor(30000);
                    continue;
                } catch (PushBlockedException e) {
                    Log.w(TAG, "client version blocked");
                    waitFor(10 * 60 * 1000L);
                    continue;
                } catch (RetryAfterException e) {
                    waitFor(e.millis);
                    continue;
                } catch (Throwable e) {
                    lastPollAt = System.currentTimeMillis();
                    Log.w(TAG, "background poll failed: " + e.getClass().getSimpleName());
                    waitFor(Math.min(60, backoff) * 1000L);
                    backoff = Math.min(60, backoff * 2);
                    continue;
                }
                long left = BG_POLL_MS - (System.currentTimeMillis() - started);
                waitFor(left);
                continue;
            }

            // 前台：优先 SSE；服务端还没升级时降级为原来的长轮询。
            try {
                if (sseUnsupported) {
                    long since = prefs.getLong(KEY_SINCE, 0L);
                    if (since <= 0L) since = (System.currentTimeMillis() / 1000L) - 10L;
                    String seen = prefs.getString(KEY_SEEN, "");
                    JSONArray events = poll(this, uid, token, since, seen, 25);
                    lastPollAt = System.currentTimeMillis();
                    handleEvents(this, prefs, events);
                    backoff = 2;
                } else {
                    long delay;
                    try {
                        delay = runSse(this, uid, token);
                    } catch (SseUnsupportedException e) {
                        Log.i(TAG, "SSE unavailable; fallback to long poll");
                        sseUnsupported = true;
                        waitFor(500);
                        continue;
                    }
                    backoff = 2;
                    waitFor(delay);
                }
            } catch (PushAuthException e) {
                Log.w(TAG, "push token rejected; waiting for re-register");
                waitFor(30000);
            } catch (PushBlockedException e) {
                Log.w(TAG, "client version blocked");
                waitFor(10 * 60 * 1000L);
            } catch (RetryAfterException e) {
                waitFor(e.millis);
            } catch (Throwable e) {
                Log.w(TAG, "foreground push failed: " + e.getClass().getSimpleName());
                waitFor(backoff * 1000L);
                backoff = Math.min(30, backoff * 2);
            }
        }
    }

    /**
     * 前台 SSE：阻塞读取服务器事件，直到断线、换 token、
     * 服务器要求轮换（30 分钟）或 App 退到后台。
     *
     * @return 下一次重连前要等待的毫秒数
     */
    private long runSse(Context ctx, String uid, String token) throws Exception {
        long since = prefs.getLong(KEY_SINCE, 0L);
        if (since <= 0L) since = (System.currentTimeMillis() / 1000L) - 10L;
        String seen = prefs.getString(KEY_SEEN, "");
        StringBuilder url = new StringBuilder(BASE).append(STREAM_PATH)
                .append("?uid=").append(enc(uid))
                .append("&token=").append(enc(token))
                .append("&since=").append(since)
                .append("&wait=0");
        if (seen != null && !seen.isEmpty()) {
            url.append("&seen=").append(enc(seen));
        }
        HttpURLConnection c = null;
        InputStream stream = null;
        BufferedReader reader = null;
        try {
            c = (HttpURLConnection) new URL(url.toString()).openConnection();
            activeConn = c;
            c.setConnectTimeout((int) SSE_CONNECT_TIMEOUT_MS);
            c.setReadTimeout((int) SSE_READ_TIMEOUT_MS);
            c.setRequestMethod("GET");
            c.setRequestProperty("Accept", "text/event-stream");
            c.setRequestProperty("Cache-Control", "no-cache");
            c.setRequestProperty("Accept-Encoding", "identity");
            c.setRequestProperty("User-Agent", "HuaYuanStudent/Push");
            String ver = appVersion(ctx);
            if (ver != null && !ver.isEmpty()) {
                c.setRequestProperty("X-App-Version", ver);
            }
            int code = c.getResponseCode();
            if (code == 403) throw new PushAuthException();
            if (code == 404 || code == 405 || code == 501) {
                String body = read(code >= 400 ? c.getErrorStream() : c.getInputStream());
                if (body.contains("user not found")) throw new PushAuthException();
                throw new SseUnsupportedException();
            }
            if (code == 429 || code == 503) {
                throw new RetryAfterException(retryAfter(c));
            }
            if (code != 200) throw new Exception("http " + code);
            String ctype = c.getHeaderField("Content-Type");
            if (ctype == null || ctype.indexOf("text/event-stream") < 0) {
                String body = read(c.getInputStream());
                if (body.contains("client_version_blocked")) {
                    throw new PushBlockedException();
                }
                throw new SseUnsupportedException();
            }

            stream = c.getInputStream();
            activeStream = stream;
            reader = new BufferedReader(new InputStreamReader(stream, "UTF-8"));
            String event = "";
            StringBuilder data = new StringBuilder();
            while (running) {
                if (!appForeground) return 1000L;
                String line = reader.readLine();
                if (line == null) return 1000L;
                if (line.isEmpty()) {
                    if (data.length() > 0) {
                        if ("close".equals(event)) return 30000L;
                        if ("reconnect".equals(event)) return 0L;
                        if (event.isEmpty() || "push".equals(event)) {
                            try {
                                JSONObject ev = new JSONObject(data.toString());
                                JSONArray arr = new JSONArray();
                                arr.put(ev);
                                handleEvents(ctx, prefs, arr);
                            } catch (Exception ignored) {}
                        }
                    }
                    event = "";
                    data.setLength(0);
                    continue;
                }
                if (line.charAt(0) == ':') continue;
                if (line.startsWith("event:")) {
                    event = line.substring(6).trim();
                    continue;
                }
                if (line.startsWith("data:")) {
                    String d = line.substring(5).trim();
                    if (data.length() > 0) data.append('\n');
                    data.append(d);
                }
                // id:/retry: 等字段目前不需要，事件 JSON 自带 id。
            }
            return 1000L;
        } finally {
            activeStream = null;
            if (activeConn == c) activeConn = null;
            try { if (reader != null) reader.close(); } catch (Throwable ignored) {}
            try { if (stream != null) stream.close(); } catch (Throwable ignored) {}
            try { if (c != null) c.disconnect(); } catch (Throwable ignored) {}
        }
    }

    private static long retryAfter(HttpURLConnection c) {
        long sec = 10;
        try {
            String h = c.getHeaderField("Retry-After");
            if (h != null && !h.trim().isEmpty()) sec = Long.parseLong(h.trim());
        } catch (Throwable ignored) {}
        return Math.max(5000L, Math.min(60000L, sec * 1000L));
    }

    /**
     * 后台任务入口：拉一次、发通知、立刻返回。
     *
     * @return 是否真的发出了至少一条系统通知
     */
    public static boolean runOnce(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(PREF, MODE_PRIVATE);
        if (!p.getBoolean(KEY_ENABLED, false)) return false;
        if (appForeground) return false;
        long now = System.currentTimeMillis();
        if (PushSchedule.isNightAt(now)) return false;
        if (now - lastPollAt < JOB_THROTTLE_MS) return false;
        if (!notificationsEnabled(ctx)) return false;
        String uid = p.getString(KEY_UID, "");
        String token = p.getString(KEY_TOKEN, "");
        if (uid == null || uid.length() < 8 || token == null || token.length() < 16) {
            return false;
        }
        long since = p.getLong(KEY_SINCE, 0L);
        if (since <= 0L) since = (System.currentTimeMillis() / 1000L) - FIRST_SYNC_LOOKBACK;
        String seen = p.getString(KEY_SEEN, "");
        JSONArray events;
        try {
            events = poll(ctx, uid, token, since, seen, 0);
            lastPollAt = System.currentTimeMillis();
        } catch (Throwable e) {
            lastPollAt = System.currentTimeMillis();
            return false;
        }
        return handleEvents(ctx, p, events);
    }

    /** 事件去重、推进 since、按前后台决定站内还是系统通知。 */
    private static boolean handleEvents(Context ctx, SharedPreferences p, JSONArray events) {
        if (events == null) return false;
        synchronized (EVENT_LOCK) {
            boolean posted = false;
            long since = p.getLong(KEY_SINCE, 0L);
            for (int i = 0; i < events.length(); i++) {
                JSONObject ev = events.optJSONObject(i);
                if (ev == null) continue;
                String id = ev.optString("id", "");
                if (id.isEmpty() || isSeen(p, id)) continue;
                rememberSeen(p, id);
                long at = ev.optLong("at", 0L);
                if (at > since) {
                    since = at;
                    p.edit().putLong(KEY_SINCE, at).apply();
                }
                if (!deliver(ctx, ev)) posted = true;
                Log.i(TAG, "event " + ev.optString("kind", "?") + " " + id);
            }
            return posted;
        }
    }

    private static JSONArray poll(Context ctx, String uid, String token,
                                  long since, String seen, int wait) throws Exception {
        String url = BASE + "/REDACTED_API_PATH" + enc(uid) +
                "&token=" + enc(token) + "&since=" + since + "&wait=" + Math.max(0, wait) +
                (seen == null || seen.isEmpty() ? "" : "&seen=" + enc(seen));
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(12000);
            c.setReadTimeout(wait > 0 ? 35000 : 20000);
            c.setRequestMethod("GET");
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("User-Agent", "HuaYuanStudent/Push");
            String ver = appVersion(ctx);
            if (ver != null && !ver.isEmpty()) {
                c.setRequestProperty("X-App-Version", ver);
            }
            int code = c.getResponseCode();
            if (code == 403) throw new PushAuthException();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = read(in);
            if (body.contains("user not found")) throw new PushAuthException();
            if (body.contains("client_version_blocked")) throw new PushBlockedException();
            if (code < 200 || code >= 300) throw new Exception("http " + code);
            JSONObject j = new JSONObject(body);
            return j.optJSONArray("events");
        } finally {
            if (c != null) c.disconnect();
        }
    }

    /** @return true 表示交给了应用内页面，false 表示发了系统通知。 */
    private static boolean deliver(Context ctx, JSONObject ev) {
        String title = ev.optString("title", "校内通知");
        String body = ev.optString("body", "");
        String page = ev.optString("page", "notif");
        MainActivity act = MainActivity.getRunning();
        if (act != null && MainActivity.isAppForeground() && act.deliverPushEvent(ev.toString())) {
            return true;
        }
        postAlert(ctx, title, body, page, ev.optString("id", ""));
        return false;
    }

    private static void postAlert(Context ctx, String title, String body, String page, String id) {
        try {
            NotificationManager nm = (NotificationManager)
                    ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            ensureAlertChannel(ctx);
            Intent open = MainActivity.openAppIntent(ctx);
            open.putExtra("push_page", page);
            int pf = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) pf |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getActivity(ctx, id.hashCode(), open, pf);
            Notification.Builder b;
            if (Build.VERSION.SDK_INT >= 26) {
                b = new Notification.Builder(ctx, ALERT_CHANNEL);
            } else {
                // Android 6/7 没有通知渠道，必须显式给声音/震动默认值。
                b = new Notification.Builder(ctx)
                        .setPriority(Notification.PRIORITY_HIGH)
                        .setDefaults(Notification.DEFAULT_ALL);
            }
            b.setSmallIcon(R.drawable.ic_stat_app)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setContentIntent(pi)
                    .setAutoCancel(true)
                    .setCategory(Notification.CATEGORY_MESSAGE)
                    .setShowWhen(true);
            if (Build.VERSION.SDK_INT >= 26) b.setChannelId(ALERT_CHANNEL);
            nm.notify(5000 + Math.abs(id.hashCode() % 100000), b.build());
        } catch (Throwable ignored) {
        }
    }

    private static boolean isSeen(SharedPreferences p, String id) {
        String s = p.getString(KEY_SEEN, "");
        if (s == null || s.isEmpty()) return false;
        for (String x : s.split(",")) if (id.equals(x)) return true;
        return false;
    }

    private static void rememberSeen(SharedPreferences p, String id) {
        String s = p.getString(KEY_SEEN, "");
        List<String> list = new ArrayList<>();
        if (s != null && !s.isEmpty()) {
            for (String x : s.split(",")) if (!x.isEmpty()) list.add(x);
        }
        if (list.contains(id)) return;
        list.add(id);
        while (list.size() > MAX_SEEN) list.remove(0);
        StringBuilder sb = new StringBuilder();
        for (String x : list) {
            if (sb.length() > 0) sb.append(',');
            sb.append(x);
        }
        p.edit().putString(KEY_SEEN, sb.toString()).apply();
    }

    private static String appVersion(Context ctx) {
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return pi.versionName == null ? "" : pi.versionName;
        } catch (Throwable e) {
            return "";
        }
    }

    /** 等待一段时长；前后台切换/启停时立即返回，不在这里查库。 */
    private static void waitFor(long ms) {
        if (ms <= 0) return;
        long end = System.currentTimeMillis() + ms;
        int version = modeVersion;
        synchronized (WAKE_LOCK) {
            while (running) {
                long left = end - System.currentTimeMillis();
                if (left <= 0) return;
                if (modeVersion != version) return;
                try {
                    WAKE_LOCK.wait(Math.min(left, 5000L));
                } catch (InterruptedException e) {
                    return;
                }
            }
        }
    }

    private static String enc(String s) {
        try { return URLEncoder.encode(s == null ? "" : s, "UTF-8"); }
        catch (Exception e) { return ""; }
    }

    private static String read(InputStream in) throws Exception {
        if (in == null) return "";
        StringBuilder sb = new StringBuilder();
        BufferedReader r = new BufferedReader(new InputStreamReader(in, "UTF-8"));
        String line;
        while ((line = r.readLine()) != null) {
            sb.append(line);
            if (sb.length() > 1024 * 1024) break;
        }
        r.close();
        return sb.toString();
    }

    private static class PushAuthException extends Exception {}

    private static class PushBlockedException extends Exception {}

    private static class SseUnsupportedException extends Exception {}

    private static class RetryAfterException extends Exception {
        final long millis;

        RetryAfterException(long millis) {
            this.millis = millis;
        }
    }

    @Override
    public void onDestroy() {
        running = false;
        disconnectActive();
        wakeWorker();
        if (worker != null) worker.interrupt();
        worker = null;
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // 划掉任务后仍有后台任务兜底；这里不再拉起前台服务。
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
