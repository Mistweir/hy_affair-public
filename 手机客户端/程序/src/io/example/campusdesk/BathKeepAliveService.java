package io.example.campusdesk;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;

/**
 * 洗浴蓝牙前台保活。
 *
 * 只做进程保活和 GATT 状态观测，不发任何开阀/关阀/计费命令；
 * 业务状态机仍然只有 JS 一份，避免原生和 WebView 双 owner。
 */
public class BathKeepAliveService extends Service {
    private static final String TAG = "BathKeepAlive";
    private static final String CHANNEL = "bath_keepalive";
    private static final int NOTIF_ID = 9101;
    private static final long MAX_MS = 2L * 60 * 60 * 1000;
    private static final String PREF = "bath_keepalive_v1";
    private static final String K_ADDR = "address";
    private static final String K_SVC = "service";
    private static final java.util.concurrent.atomic.AtomicBoolean RECONNECTING =
            new java.util.concurrent.atomic.AtomicBoolean(false);
    private static volatile String lastState = "";
    private static volatile long lastConnectedAt = 0;
    private static volatile long lastDisconnectedAt = 0;
    private static volatile int reconnectCount = 0;

    private Handler handler;
    private long startedAt;
    private String address = "";
    private String serviceUuid = "";
    private int disconnectedTicks = 0;
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            try {
                if (SystemClock.elapsedRealtime() - startedAt > MAX_MS) {
                    stopSelf();
                    return;
                }
                try {
                    org.json.JSONObject st = BleShower.get(BathKeepAliveService.this).state();
                    boolean connected = st.optBoolean("connected");
                    address = st.optString("address", address);
                    lastState = connected ? "connected" : "disconnected";
                    if (connected) {
                        lastConnectedAt = SystemClock.elapsedRealtime();
                        disconnectedTicks = 0;
                    } else {
                        if (lastDisconnectedAt == 0) lastDisconnectedAt = SystemClock.elapsedRealtime();
                        disconnectedTicks++;
                    }
                    Log.i(TAG, "conn=" + connected + " addr=" + address.length()
                            + " ticks=" + disconnectedTicks);
                    if (!connected && disconnectedTicks >= 2 && address.length() > 0) {
                        reconnectInBackground();
                    }
                } catch (Throwable t) {
                    Log.w(TAG, "state failed", t);
                }
            } catch (Throwable ignored) {}
            if (handler != null) handler.postDelayed(this, 30000);
        }
    };

    public static void start(Context c) { start(c, "", ""); }

    public static void start(Context c, String address, String serviceUuid) {
        if (c == null) return;
        try {
            if (address != null && address.length() > 0) {
                c.getSharedPreferences(PREF, MODE_PRIVATE).edit()
                        .putString(K_ADDR, address)
                        .putString(K_SVC, serviceUuid == null ? "" : serviceUuid)
                        .apply();
            }
            Intent i = new Intent(c, BathKeepAliveService.class);
            i.putExtra(K_ADDR, address == null ? "" : address);
            i.putExtra(K_SVC, serviceUuid == null ? "" : serviceUuid);
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i);
            else c.startService(i);
        } catch (Throwable t) {
            Log.w(TAG, "start failed", t);
        }
    }

    /** 原生监督状态：只报告连接情况，不参与开阀/关阀/计费决策。 */
    static org.json.JSONObject supervisorState(Context c) {
        org.json.JSONObject out = new org.json.JSONObject();
        try {
            String addr = "";
            if (c != null) {
                addr = c.getSharedPreferences(PREF, MODE_PRIVATE)
                        .getString(K_ADDR, "");
            }
            out.put("ok", true)
                    .put("address", addr.length() > 0 ? "set" : "")
                    .put("lastState", lastState)
                    .put("lastConnectedAt", lastConnectedAt)
                    .put("lastDisconnectedAt", lastDisconnectedAt)
                    .put("reconnectCount", reconnectCount)
                    .put("reconnecting", RECONNECTING.get());
        } catch (Throwable ignored) {}
        return out;
    }

    private void reconnectInBackground() {
        if (!RECONNECTING.compareAndSet(false, true)) return;
        final String addr = address;
        final String svc = serviceUuid;
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    BleShower sh = BleShower.get(BathKeepAliveService.this);
                    // 和 JS 的 connect/write/close 共用同一把锁；连接前再确认一次，
                    // 避免 JS 刚连上又被原生重连打断。
                    synchronized (sh) {
                        if (sh.state().optBoolean("connected")) return;
                        Log.i(TAG, "native reconnect attempt");
                        sh.connect(addr, 10000, svc);
                    }
                    reconnectCount++;
                    lastConnectedAt = SystemClock.elapsedRealtime();
                } catch (Throwable t) {
                    Log.w(TAG, "native reconnect failed", t);
                } finally {
                    RECONNECTING.set(false);
                }
            }
        }, "bath-native-reconnect").start();
    }

    public static void stop(Context c) {
        if (c == null) return;
        try { c.stopService(new Intent(c, BathKeepAliveService.class)); } catch (Throwable ignored) {}
    }

    @Override public void onCreate() {
        super.onCreate();
        handler = new Handler(Looper.getMainLooper());
        createChannel();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        startedAt = SystemClock.elapsedRealtime();
        if (intent != null) {
            String a = intent.getStringExtra(K_ADDR);
            String s = intent.getStringExtra(K_SVC);
            if (a != null && a.length() > 0) address = a;
            if (s != null && s.length() > 0) serviceUuid = s;
        }
        if (address == null || address.length() == 0) {
            address = getSharedPreferences(PREF, MODE_PRIVATE).getString(K_ADDR, "");
            serviceUuid = getSharedPreferences(PREF, MODE_PRIVATE).getString(K_SVC, "");
        }
        try {
            startForeground(NOTIF_ID, buildNotification());
        } catch (Throwable t) {
            Log.w(TAG, "startForeground failed", t);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (handler != null) {
            handler.removeCallbacks(tick);
            // 先等 20 秒，避开启动时 JS 自己的首轮连接。
            handler.postDelayed(tick, 20000);
        }
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        if (handler != null) handler.removeCallbacks(tick);
        handler = null;
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    private void createChannel() {
        try {
            if (Build.VERSION.SDK_INT < 26) return;
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm == null || nm.getNotificationChannel(CHANNEL) != null) return;
            NotificationChannel ch = new NotificationChannel(CHANNEL, "洗浴蓝牙保活",
                    NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("洗浴期间保持蓝牙连接与后台进程");
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        } catch (Throwable ignored) {}
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, flags);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        b.setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("洗浴进行中")
                .setContentText("保持蓝牙连接，结束后会自动关闭")
                .setContentIntent(pi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setVisibility(Notification.VISIBILITY_PRIVATE);
        if (Build.VERSION.SDK_INT >= 21) b.setShowWhen(false);
        return b.build();
    }
}
