package io.example.campusdesk;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

/**
 * 后台同步：应用退到后台后保持一个低优先级前台服务，每 2 分钟让
 * WebView 里的同步逻辑跑一次；网络恢复时也会补一次。
 * 教务课表、成绩与缴费属于“即时提醒”类别，轮询间隔比学工更短。
 *
 * 只做「拉取 + 本机比对 + 发通知」，不执行选课/缴费等写操作；
 * 通知开关由「我的 → 通知设置」里的后台同步控制，关闭即停。
 */
public class BackgroundSyncService extends Service {

    private static final String CHANNEL_ID = "student_center_sync";
    private static final int NOTI_ID = 4201;
    private static final long INTERVAL_MS = 2 * 60 * 1000L;
    private static final long FIRST_DELAY_MS = 20 * 1000L;
    private static final long WAKE_MS = 2 * 60 * 1000L;

    private Handler handler;
    private Runnable tick;
    private boolean scheduled = false;
    private ConnectivityManager cm;
    private ConnectivityManager.NetworkCallback netCallback;
    private long lastSyncAt = 0L;

    @Override
    public void onCreate() {
        super.onCreate();
        handler = new Handler(Looper.getMainLooper());
        tick = new Runnable() {
            @Override
            public void run() {
                doSync();
                handler.postDelayed(this, INTERVAL_MS);
            }
        };
        registerNetworkCallback();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            startInForeground();
        } catch (Throwable ignored) {
            // 通知权限刚被撤销等情况：服务退出，不打扰用户
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!scheduled) {
            scheduled = true;
            handler.removeCallbacks(tick);
            handler.postDelayed(tick, FIRST_DELAY_MS);
        }
        return START_STICKY;
    }

    private void startInForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "后台同步", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("退到后台后每 2 分钟检查教务课表、成绩和缴费状态");
            ch.setShowBadge(false);
            ch.enableLights(false);
            ch.enableVibration(false);
            ch.setSound(null, null);
            nm.createNotificationChannel(ch);
        }

        Intent open = MainActivity.openAppIntent(this);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, piFlags);

        int icon = R.drawable.ic_stat_app;
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            b = new Notification.Builder(this, CHANNEL_ID);
        } else {
            b = new Notification.Builder(this);
            b.setPriority(Notification.PRIORITY_LOW);
        }
        b.setSmallIcon(icon)
                .setContentTitle("校园事务台正在后台同步")
                .setContentText("每 2 分钟检查一次课表、成绩与缴费状态")
                .setContentIntent(pi)
                .setOngoing(true)
                .setShowWhen(false);
        Notification n = b.build();

        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTI_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTI_ID, n);
        }
    }

    private void doSync() {
        MainActivity activity = MainActivity.getRunning();
        if (activity == null) return;
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        PowerManager.WakeLock lock = null;
        try {
            if (pm != null) {
                lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "student:bgSync");
                lock.setReferenceCounted(false);
                lock.acquire(WAKE_MS);
            }
            lastSyncAt = System.currentTimeMillis();
            activity.performBackgroundSync();
        } catch (Throwable ignored) {
        } finally {
            if (lock != null) {
                final PowerManager.WakeLock held = lock;
                handler.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            if (held.isHeld()) held.release();
                        } catch (Throwable ignored) {}
                    }
                }, WAKE_MS - 5000L);
            }
        }
    }

    @SuppressWarnings("deprecation")
    private void registerNetworkCallback() {
        if (Build.VERSION.SDK_INT < 24) return;
        try {
            cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return;
            netCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    // 断网恢复后补一次，避免等到下一个 2 分钟
                    if (System.currentTimeMillis() - lastSyncAt > 60 * 1000L) {
                        handler.post(new Runnable() {
                            @Override
                            public void run() {
                                doSync();
                            }
                        });
                    }
                }
            };
            cm.registerDefaultNetworkCallback(netCallback);
        } catch (Throwable ignored) {
        }
    }

    private void unregisterNetworkCallback() {
        try {
            if (cm != null && netCallback != null) {
                cm.unregisterNetworkCallback(netCallback);
            }
        } catch (Throwable ignored) {
        }
        netCallback = null;
    }

    @Override
    public void onDestroy() {
        if (handler != null && tick != null) handler.removeCallbacks(tick);
        unregisterNetworkCallback();
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // 用户划掉任务后不留在后台；下次打开再按开关启动
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
